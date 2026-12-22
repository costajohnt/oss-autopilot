/**
 * Tests for search command
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const mockSearch = vi.fn();
const mockScoutState = {
  searchRotation: { languageOffset: 0 } as { languageOffset: number; lastRotatedAt?: string },
  preferences: { excludeRepos: ['excluded/repo'], aiPolicyBlocklist: ['matplotlib/matplotlib'] },
};

vi.mock('./scout-bridge.js', async () => {
  const actual = await vi.importActual<typeof import('./scout-bridge.js')>('./scout-bridge.js');
  return {
    ...actual,
    createAutopilotScout: vi.fn(async () => ({
      search: mockSearch,
      getState: () => mockScoutState,
    })),
  };
});

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: vi.fn(),
    maybeCheckpoint: vi.fn().mockResolvedValue(null),
  };
});

// The starred-repo refresh has its own test (starred-repos.test.ts); stub it
// here so runSearch tests stay offline and independent of the state-manager
// mock shape used per-test.
vi.mock('../core/starred-repos.js', () => ({
  refreshStarredReposIfStale: vi.fn().mockResolvedValue(0),
}));

import { getStateManager, maybeCheckpoint } from '../core/index.js';
import { ConcurrencyError } from '../core/errors.js';
import { SearchOutputSchema } from '../formatters/json.js';
import { createAutopilotScout, type ScoutBridgeDiagnostics } from './scout-bridge.js';
import {
  runSearch,
  recordSearchSeen,
  parseSearchStrategies,
  readExcludeFile,
  SEARCH_SEEN_RETENTION_DAYS,
} from './search.js';

/** Scout's own ValidationError, which it does not export; only its zero-candidate throw sets `strategiesUsed`. */
class ScoutValidationError extends Error {
  override readonly name = 'ValidationError';
  constructor(
    message: string,
    readonly strategiesUsed?: string[],
  ) {
    super(message);
  }
}

/** A scout `ProjectHealth` success snapshot for a healthy, active repo. */
function healthyProjectHealth(repo: string) {
  return {
    repo,
    isActive: true,
    lastCommitAt: '2026-09-17T00:00:00Z',
    daysSinceLastCommit: 2,
    ciStatus: 'passing' as const,
    openIssuesCount: 10,
    stargazersCount: 500,
    forksCount: 50,
    avgIssueResponseDays: 0,
    recentMergedPRCount: 9,
    recentMergeRate: 0.9,
    checkFailed: false as const,
  };
}

const mockGetStateManager = vi.mocked(getStateManager);
const mockMaybeCheckpoint = vi.mocked(maybeCheckpoint);

/** When a mock was first called, for ordering assertions. */
const firstCallOrder = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0];

/** State mock with open PRs in the last digest, for the per-repo cap tests. */
function stateWithOpenPRs(openRepos: string[], repoScores: Record<string, { mergedPRCount: number }> = {}) {
  mockGetStateManager.mockReturnValue({
    getState: vi.fn().mockReturnValue({
      repoScores,
      config: { excludeRepos: [], aiPolicyBlocklist: [], maxOpenPRsPerRepo: 0, maxOpenPRsColdRepo: 1 },
      lastDigest: { openPRs: openRepos.map((repo) => ({ repo })) },
    }),
    getRepoScore: vi.fn().mockReturnValue(null),
    getSearchSeen: vi.fn().mockReturnValue([]),
    setSearchSeen: vi.fn(),
    setSearchRotation: vi.fn(),
    reloadIfChanged: vi.fn().mockReturnValue(false),
    batch: (fn: () => void) => fn(),
  } as any);
}

function unlockCandidate(number: number, extra: object) {
  return {
    issue: {
      repo: 'owner/repo',
      number,
      title: 'Issue',
      url: `https://github.com/owner/repo/issues/${number}`,
      labels: [],
    },
    recommendation: 'approve',
    reasonsToApprove: [],
    reasonsToSkip: [],
    searchPriority: 'merged_pr',
    viabilityScore: 80,
    projectHealth: healthyProjectHealth('owner/repo'),
    ...extra,
  };
}

describe('runSearch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({
        config: {
          excludeRepos: ['excluded/repo'],
          aiPolicyBlocklist: ['matplotlib/matplotlib'],
        },
      }),
      getRepoScore: vi.fn().mockReturnValue(null),
      getSearchSeen: vi.fn().mockReturnValue([]),
      setSearchSeen: vi.fn(),
      setSearchRotation: vi.fn(),
      reloadIfChanged: vi.fn().mockReturnValue(false),
      batch: (fn: () => void) => fn(),
    } as any);
    mockScoutState.searchRotation = { languageOffset: 0 };
  });

  describe('recording the seen-set while another process writes state (#2200)', () => {
    const candidate = { issue: { url: 'https://github.com/o/r/issues/1', repo: 'o/r' } };

    it('reloads state right before recording, not before the search', async () => {
      mockSearch.mockResolvedValue({ candidates: [candidate], excludedRepos: [], aiPolicyBlocklist: [] });
      const sm = mockGetStateManager();

      await runSearch({ maxResults: 5 });

      expect(sm.reloadIfChanged).toHaveBeenCalledTimes(1);
      expect(firstCallOrder(vi.mocked(sm.reloadIfChanged))).toBeGreaterThan(firstCallOrder(mockSearch));
      expect(firstCallOrder(vi.mocked(sm.reloadIfChanged))).toBeLessThan(firstCallOrder(vi.mocked(sm.setSearchSeen)));
    });

    it('returns the candidates with seenRecordError when the save still fails, and pushes nothing', async () => {
      mockSearch.mockResolvedValue({ candidates: [candidate], excludedRepos: [], aiPolicyBlocklist: [] });
      const sm = mockGetStateManager();
      sm.batch = () => {
        throw new ConcurrencyError(1, 2);
      };

      const result = await runSearch({ maxResults: 5 });

      expect(result.candidates).toHaveLength(1);
      expect(result.seenRecordError).toMatch(/next search may show these issues again/);
      expect(result.seenRecordError).toMatch(/wrote state\.json concurrently/);
      expect(mockMaybeCheckpoint).not.toHaveBeenCalled();
    });

    it('lets an error that is not a save failure out: a bug in the mutation is not a lost seen-set', async () => {
      mockSearch.mockResolvedValue({ candidates: [candidate], excludedRepos: [], aiPolicyBlocklist: [] });
      const sm = mockGetStateManager();
      sm.batch = () => {
        throw new TypeError('setSearchSeen is not a function');
      };

      await expect(runSearch({ maxResults: 5 })).rejects.toThrow(TypeError);
    });

    it('records the seen-set and the rotation cursor in one save', async () => {
      mockSearch.mockResolvedValue({ candidates: [candidate], excludedRepos: [], aiPolicyBlocklist: [] });
      const sm = mockGetStateManager();
      const batch = vi.fn((fn: () => void) => fn());
      sm.batch = batch;

      const result = await runSearch({ maxResults: 5 });

      expect(batch).toHaveBeenCalledTimes(1);
      expect(sm.setSearchSeen).toHaveBeenCalledTimes(1);
      expect(sm.setSearchRotation).toHaveBeenCalledTimes(1);
      expect(result.seenRecordError).toBeUndefined();
    });
  });

  it('with record: false, writes no seen-set or rotation and skips the Gist checkpoint', async () => {
    mockSearch.mockResolvedValue({
      candidates: [{ issue: { url: 'https://github.com/o/r/issues/1', repo: 'o/r' } }],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    await runSearch({ maxResults: 5, full: true, record: false });

    const sm = mockGetStateManager.mock.results[0].value;
    expect(sm.setSearchSeen).not.toHaveBeenCalled();
    expect(sm.setSearchRotation).not.toHaveBeenCalled();
    expect(mockMaybeCheckpoint).not.toHaveBeenCalled();
  });

  it('lists stored bans and gives candidates from an unreviewed-ban repo the policy summary (#1953)', async () => {
    const unreviewed = {
      aiPolicy: 'banned',
      cla: 'none',
      commitRules: [],
      prGate: 'none',
      source: [],
      reviewedByUser: false,
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({
        config: { excludeRepos: [], aiPolicyBlocklist: [] },
        repoPolicies: { 'owner/repo': unreviewed },
      }),
      getRepoScore: vi.fn().mockReturnValue(null),
      getSearchSeen: vi.fn().mockReturnValue([]),
      setSearchSeen: vi.fn(),
      setSearchRotation: vi.fn(),
      reloadIfChanged: vi.fn().mockReturnValue(false),
      batch: (fn: () => void) => fn(),
    } as any);
    mockSearch.mockResolvedValue({
      candidates: [unlockCandidate(1, {})],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: [],
    });

    const result = await runSearch({ maxResults: 5, record: false });

    expect(result.policyBannedRepos).toEqual([{ repo: 'owner/repo', reviewedByUser: false }]);
    expect(result.candidates[0].policy).toMatchObject({ aiPolicy: 'banned', reviewedByUser: false });
  });

  it('hands excludeUrls to the scout factory so scout skips them before vetting', async () => {
    mockSearch.mockResolvedValue({ candidates: [], excludedRepos: [], aiPolicyBlocklist: [], strategiesUsed: [] });
    const excludeUrls = ['https://github.com/o/r/issues/7'];

    await runSearch({ maxResults: 5, excludeUrls });

    expect(vi.mocked(createAutopilotScout)).toHaveBeenCalledWith(expect.anything(), excludeUrls);
  });

  it('writes back the rotation cursor scout advanced, before the Gist checkpoint (#1630)', async () => {
    mockScoutState.searchRotation = { languageOffset: 3, lastRotatedAt: '2026-09-05T00:00:00.000Z' };
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    await runSearch({ maxResults: 5 });

    const sm = mockGetStateManager.mock.results[0].value;
    expect(sm.setSearchRotation).toHaveBeenCalledWith({ languageOffset: 3, lastRotatedAt: '2026-09-05T00:00:00.000Z' });
    expect(sm.setSearchRotation.mock.invocationCallOrder[0]).toBeLessThan(
      mockMaybeCheckpoint.mock.invocationCallOrder[0],
    );
  });

  describe('a search that finds nothing (#2139)', () => {
    const message = 'No issue candidates found across all search phases. Phase 2 (general): timed out.';

    /** What scout throws: its rotation has already moved on when the error leaves search(). */
    function scoutFindsNothing(): void {
      mockSearch.mockImplementation(() => {
        mockScoutState.searchRotation = { languageOffset: 4 };
        return Promise.reject(new ScoutValidationError(message, ['broad', 'maintained']));
      });
    }

    it.each([
      [[], ''],
      [['broad'], ' Phase 2 (general): general: timed out.'],
      [['orgs', 'broad'], ' Orgs phase (preferred orgs): timed out. Phase 2 (general): general: timed out.'],
    ])('rethrows when no phase completed (ran: %j), and saves nothing', async (strategiesUsed, details) => {
      const failure = `No issue candidates found across all search phases.${details} Try adjusting your search criteria.`;
      mockSearch.mockImplementation(() => {
        mockScoutState.searchRotation = { languageOffset: 4 };
        return Promise.reject(new ScoutValidationError(failure, strategiesUsed));
      });

      await expect(runSearch({ maxResults: 5 })).rejects.toThrow(failure);

      const sm = mockGetStateManager.mock.results[0].value;
      expect(sm.setSearchRotation).not.toHaveBeenCalled();
      expect(sm.setSearchSeen).not.toHaveBeenCalled();
      expect(mockMaybeCheckpoint).not.toHaveBeenCalled();
    });

    it('returns an empty result with the message, and saves the new rotation', async () => {
      scoutFindsNothing();

      const result = await runSearch({ maxResults: 5 });

      expect(result).toMatchObject({
        candidates: [],
        excludedRepos: ['excluded/repo'],
        aiPolicyBlocklist: ['matplotlib/matplotlib'],
        noResultsMessage: message,
      });
      expect(SearchOutputSchema.parse(result).noResultsMessage).toBe(message);
      const sm = mockGetStateManager.mock.results[0].value;
      expect(sm.setSearchRotation).toHaveBeenCalledWith({ languageOffset: 4 });
      expect(mockMaybeCheckpoint).toHaveBeenCalledTimes(1);
    });

    it('with record: false, saves nothing', async () => {
      scoutFindsNothing();

      const { noResultsMessage } = await runSearch({ maxResults: 5, record: false });
      expect(noResultsMessage).toBe(message);

      const sm = mockGetStateManager.mock.results[0].value;
      expect(sm.setSearchRotation).not.toHaveBeenCalled();
      expect(mockMaybeCheckpoint).not.toHaveBeenCalled();
    });

    it('rethrows any other validation error', async () => {
      mockSearch.mockRejectedValue(new ScoutValidationError('Invalid strategy'));
      await expect(runSearch({ maxResults: 5 })).rejects.toThrow('Invalid strategy');
    });
  });

  it('checkpoints the Gist after recording the seen-set and surfaces a failed push (#1629)', async () => {
    mockMaybeCheckpoint.mockResolvedValueOnce('Gist checkpoint push failed');
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const out = await runSearch({ maxResults: 5 });

    const sm = mockGetStateManager.mock.results[0].value;
    expect(mockMaybeCheckpoint).toHaveBeenCalledWith(sm, 'search', expect.any(Function));
    expect(sm.setSearchSeen.mock.invocationCallOrder[0]).toBeLessThan(mockMaybeCheckpoint.mock.invocationCallOrder[0]);
    expect(out.gistSyncWarning).toBe('Gist checkpoint push failed');
  });

  it('omits gistSyncWarning when the checkpoint succeeds (#1629)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const out = await runSearch({ maxResults: 5 });

    expect(mockMaybeCheckpoint).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveProperty('gistSyncWarning');
  });

  it('passes the diversity counterweight ratio to scout (#1244)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    await runSearch({ maxResults: 5 });

    expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ diversityRatio: 0.2 }));
  });

  it('forwards selected strategies to scout (#1244 selector passthrough)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    await runSearch({ maxResults: 5, strategies: ['broad'] });

    expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ strategies: ['broad'] }));
  });

  it('passes full through to scout only when set', async () => {
    mockSearch.mockResolvedValue({ candidates: [], excludedRepos: [], aiPolicyBlocklist: [], strategiesUsed: [] });

    await runSearch({ maxResults: 5, full: true });
    expect(mockSearch).toHaveBeenLastCalledWith(expect.objectContaining({ full: true }));

    await runSearch({ maxResults: 5 });
    expect(mockSearch).toHaveBeenLastCalledWith(expect.not.objectContaining({ full: expect.anything() }));
  });

  it('omits strategies from the scout call when unset (default rotation)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['merged', 'starred', 'broad', 'maintained'],
    });

    await runSearch({ maxResults: 5 });

    expect(mockSearch).toHaveBeenCalledWith(expect.not.objectContaining({ strategies: expect.anything() }));
  });

  it('surfaces diversitySlot on candidates and omits it when absent (#1244)', async () => {
    const base = {
      recommendation: 'approve',
      reasonsToApprove: [],
      reasonsToSkip: [],
      searchPriority: 'normal',
      viabilityScore: 50,
    };
    mockSearch.mockResolvedValue({
      candidates: [
        {
          ...base,
          issue: { repo: 'a/b', number: 1, title: 'slot', url: 'https://github.com/a/b/issues/1', labels: [] },
          // Scout 1.0 folded the flat boost/diversity fields into `personalization` (#158).
          personalization: { kind: 'diversity' },
        },
        {
          ...base,
          issue: { repo: 'a/b', number: 2, title: 'boosted', url: 'https://github.com/a/b/issues/2', labels: [] },
          personalization: { kind: 'boosted', score: 3, reasons: ['language match: TypeScript'] },
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const result = await runSearch({ maxResults: 5 });

    expect(result.candidates[0].diversitySlot).toBe(true);
    expect('diversitySlot' in result.candidates[1]).toBe(false);
    expect(result.candidates[1].boostReasons).toEqual(['language match: TypeScript']);
  });

  it('should pass complexityUnlocked through and omit the key when scout did not set it', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        unlockCandidate(1, { complexityUnlocked: true }),
        unlockCandidate(2, {}),
        unlockCandidate(3, { complexityUnlocked: false }),
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['merged'],
    });

    const result = await runSearch({ maxResults: 5 });

    expect(result.candidates[0].complexityUnlocked).toBe(true);
    expect('complexityUnlocked' in result.candidates[1]).toBe(false);
    expect('complexityUnlocked' in result.candidates[2]).toBe(false);
  });

  it('should search and return candidates', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'owner/repo',
            number: 5,
            title: 'Fix bug',
            url: 'https://github.com/owner/repo/issues/5',
            labels: ['bug'],
          },
          recommendation: 'approve',
          reasonsToApprove: ['Active maintainers'],
          reasonsToSkip: [],
          searchPriority: 'high',
          viabilityScore: 85,
          projectHealth: healthyProjectHealth('owner/repo'),
        },
      ],
      excludedRepos: ['excluded/repo'],
      aiPolicyBlocklist: ['matplotlib/matplotlib'],
      strategiesUsed: ['merged', 'broad'],
    });

    const result = await runSearch({ maxResults: 10 });

    expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ maxResults: 10, diversityRatio: 0.2 }));
    expect(result).toEqual(
      expect.objectContaining({
        candidates: expect.arrayContaining([
          expect.objectContaining({
            issue: {
              repo: 'owner/repo',
              repoUrl: 'https://github.com/owner/repo',
              number: 5,
              title: 'Fix bug',
              url: 'https://github.com/owner/repo/issues/5',
              labels: ['bug'],
            },
            recommendation: 'approve',
          }),
        ]),
        excludedRepos: ['excluded/repo'],
        aiPolicyBlocklist: ['matplotlib/matplotlib'],
      }),
    );
  });

  it('should include repo score when available', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'scored/repo',
            number: 1,
            title: 'Issue',
            url: 'https://github.com/scored/repo/issues/1',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'medium',
          viabilityScore: 70,
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({
        config: { excludeRepos: [], aiPolicyBlocklist: [] },
      }),
      getRepoScore: vi.fn().mockReturnValue({
        score: 8,
        mergedPRCount: 3,
        closedWithoutMergeCount: 1,
        signals: { isResponsive: true },
        lastMergedAt: '2026-01-10T00:00:00Z',
      }),
      getSearchSeen: vi.fn().mockReturnValue([]),
      setSearchSeen: vi.fn(),
      setSearchRotation: vi.fn(),
      reloadIfChanged: vi.fn().mockReturnValue(false),
      batch: (fn: () => void) => fn(),
    } as any);

    const result = await runSearch({ maxResults: 5 });

    expect(result.candidates[0].repoScore).toEqual({
      score: 8,
      mergedPRCount: 3,
      closedWithoutMergeCount: 1,
      isResponsive: true,
      lastMergedAt: '2026-01-10T00:00:00Z',
    });
  });

  it('should include rate limit warning when present', async () => {
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      rateLimitWarning: 'Rate limit is low',
      strategiesUsed: [],
    });

    const result = await runSearch({ maxResults: 10 });

    expect(result.rateLimitWarning).toBe('Rate limit is low');
  });

  it('should return empty candidates array when no results', async () => {
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: [],
    });

    const result = await runSearch({ maxResults: 10 });

    expect(result.candidates).toEqual([]);
  });

  it('surfaces skipListUnavailable when the bridge reports an unreadable skip file, and omits it otherwise (#1448)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: [],
    });

    // Clean run: flag must be absent, not false (contract goldens stay byte-identical).
    const cleanResult = await runSearch({ maxResults: 10 });
    expect('skipListUnavailable' in cleanResult).toBe(false);

    // Degraded run: bridge flags the unreadable skip file via the diagnostics out-param.
    vi.mocked(createAutopilotScout).mockImplementationOnce(async (diagnostics?: ScoutBridgeDiagnostics) => {
      if (diagnostics) diagnostics.skipListUnavailable = true;
      return { search: mockSearch, getState: () => mockScoutState } as any;
    });
    const degradedResult = await runSearch({ maxResults: 10 });
    expect(degradedResult.skipListUnavailable).toBe(true);
  });

  it('should include repoUrl derived from repo name (#789)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'facebook/react',
            number: 42,
            title: 'Some issue',
            url: 'https://github.com/facebook/react/issues/42',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'high',
          viabilityScore: 90,
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const result = await runSearch({ maxResults: 5 });

    expect(result.candidates[0].issue.repoUrl).toBe('https://github.com/facebook/react');
  });

  it('should propagate errors from search (#414)', async () => {
    mockSearch.mockRejectedValue(new Error('API rate limit exceeded'));

    await expect(runSearch({ maxResults: 5 })).rejects.toThrow('API rate limit exceeded');
  });

  // ── #1043 data-contract defenses ─────────────────────────────────────

  it('assigns a grade letter to every candidate (#1043)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'unknown/repo',
            number: 1,
            title: 'Issue',
            url: 'https://github.com/unknown/repo/issues/1',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'medium',
          viabilityScore: 70,
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const result = await runSearch({ maxResults: 5 });

    // Repo has no autopilot-tracked score, scout-side signals are treated as
    // unknown — every signal missing scores 1 per issue-grading policy.
    expect(result.candidates[0].grade.score).toBe(1);
    expect(result.candidates[0].grade.reason).toMatch(/unknown/i);
  });

  it('computes a higher grade when a healthy repoScore is known (#1043)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'healthy/repo',
            number: 1,
            title: 'Issue',
            url: 'https://github.com/healthy/repo/issues/1',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'high',
          viabilityScore: 88,
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['merged'],
    });
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { excludeRepos: [], aiPolicyBlocklist: [] } }),
      getRepoScore: vi.fn().mockReturnValue({
        score: 9,
        mergedPRCount: 20,
        closedWithoutMergeCount: 3,
        avgResponseDays: 2,
        signals: { isResponsive: true },
      }),
      getSearchSeen: vi.fn().mockReturnValue([]),
      setSearchSeen: vi.fn(),
      setSearchRotation: vi.fn(),
      reloadIfChanged: vi.fn().mockReturnValue(false),
      batch: (fn: () => void) => fn(),
    } as any);

    const result = await runSearch({ maxResults: 5 });

    // High merge rate (20/23 ≈ 87%) + fast response → at worst 4 after the
    // one-band drop for unknown commit activity. Assert it beat the floor of 1.
    expect(result.candidates[0].grade.score).toBeGreaterThan(1);
  });

  it('grades a never-contributed repo from the health scout fetched while vetting (#332)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'new/repo',
            number: 1,
            title: 'Issue',
            url: 'https://github.com/new/repo/issues/1',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'high',
          viabilityScore: 88,
          projectHealth: healthyProjectHealth('new/repo'),
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const result = await runSearch({ maxResults: 5 });

    // No repoScore (never contributed), but scout's health says 90% merge rate
    // and commits this week: 10 for both. Scout's placeholder response time costs nothing (#2170).
    expect(result.candidates[0].grade.score).toBe(10);
    expect(result.candidates[0].recommendation).toBe('approve');
  });

  it('downgrades an approve whose grade is the bottom band (#332)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'dead/repo',
            number: 1,
            title: 'Issue',
            url: 'https://github.com/dead/repo/issues/1',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'high',
          viabilityScore: 95,
          projectHealth: { ...healthyProjectHealth('dead/repo'), recentMergeRate: 0.05, daysSinceLastCommit: 200 },
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const result = await runSearch({ maxResults: 5 });

    expect(result.candidates[0].grade.score).toBe(1);
    expect(result.candidates[0].recommendation).toBe('needs_review');
  });

  it('surfaces a linkedPR slice with isStalled=true for an open PR last updated >30 days ago', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'foo/bar',
            number: 1,
            title: 'Issue with stalled linked PR',
            url: 'https://github.com/foo/bar/issues/1',
            labels: [],
          },
          recommendation: 'needs_review',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'normal',
          viabilityScore: 50,
          vettingResult: {
            linkedPR: {
              number: 88,
              author: 'someone',
              state: 'open',
              merged: false,
              url: 'https://github.com/foo/bar/pull/88',
              updatedAt: '2020-01-01T00:00:00Z',
            },
          },
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const result = await runSearch({ maxResults: 5 });

    expect(result.candidates[0].linkedPR).toEqual({
      number: 88,
      state: 'open',
      url: 'https://github.com/foo/bar/pull/88',
      updatedAt: '2020-01-01T00:00:00Z',
      isStalled: true,
    });
  });

  it('omits linkedPR from output when scout reported no linked PR', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'foo/bar',
            number: 1,
            title: 'Plain issue',
            url: 'https://github.com/foo/bar/issues/1',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'normal',
          viabilityScore: 70,
          vettingResult: { linkedPR: null },
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });

    const result = await runSearch({ maxResults: 5 });

    expect('linkedPR' in result.candidates[0]).toBe(false);
  });

  it('sanitizes an out-of-contract viabilityScore from scout (#1043)', async () => {
    mockSearch.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'sketchy/repo',
            number: 1,
            title: 'Issue',
            url: 'https://github.com/sketchy/repo/issues/1',
            labels: [],
          },
          recommendation: 'approve',
          reasonsToApprove: [],
          reasonsToSkip: [],
          searchPriority: 'medium',
          viabilityScore: 999, // out-of-contract (should be 0-100)
        },
      ],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      strategiesUsed: ['broad'],
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await runSearch({ maxResults: 5 });

    expect(result.candidates[0].viabilityScore).toBe(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('out-of-contract viabilityScore'));
    errSpy.mockRestore();
  });

  describe('own-PR filtering (#1354)', () => {
    function candidateWithLinkedPR(number: number, author: string | null, state: string, merged = false) {
      return {
        issue: {
          repo: 'foo/bar',
          number,
          title: `Issue ${number}`,
          url: `https://github.com/foo/bar/issues/${number}`,
          labels: [],
        },
        recommendation: 'approve',
        reasonsToApprove: [],
        reasonsToSkip: [],
        searchPriority: 'normal',
        viabilityScore: 50,
        vettingResult: {
          linkedPR: {
            number: number * 10,
            author,
            state,
            merged,
            url: `https://github.com/foo/bar/pull/${number * 10}`,
            updatedAt: '2026-06-01T00:00:00Z',
          },
        },
      };
    }

    function stateWithUsername(githubUsername?: string) {
      mockGetStateManager.mockReturnValue({
        getState: vi.fn().mockReturnValue({
          config: { excludeRepos: [], aiPolicyBlocklist: [], ...(githubUsername && { githubUsername }) },
        }),
        getRepoScore: vi.fn().mockReturnValue(null),
        getSearchSeen: vi.fn().mockReturnValue([]),
        setSearchSeen: vi.fn(),
        setSearchRotation: vi.fn(),
        reloadIfChanged: vi.fn().mockReturnValue(false),
        batch: (fn: () => void) => fn(),
      } as any);
    }

    it("drops candidates linked to the user's own open PR and reports the count", async () => {
      stateWithUsername('OctoCat');
      mockSearch.mockResolvedValue({
        candidates: [
          candidateWithLinkedPR(1, 'octocat', 'open'), // own (case-insensitive) → hidden
          candidateWithLinkedPR(2, 'rival', 'open'), // someone else's → visible
          candidateWithLinkedPR(3, 'octocat', 'closed'), // own but closed → visible
        ],
        excludedRepos: [],
        aiPolicyBlocklist: [],
        strategiesUsed: ['broad'],
      });

      const result = await runSearch({ maxResults: 5 });

      expect(result.hiddenOwnPRCount).toBe(1);
      expect(result.candidates.map((c) => c.issue.number)).toEqual([2, 3]);
    });

    it('hides nothing when githubUsername is not configured', async () => {
      stateWithUsername(undefined);
      mockSearch.mockResolvedValue({
        candidates: [candidateWithLinkedPR(1, 'octocat', 'open')],
        excludedRepos: [],
        aiPolicyBlocklist: [],
        strategiesUsed: ['broad'],
      });

      const result = await runSearch({ maxResults: 5 });

      expect(result.hiddenOwnPRCount).toBe(0);
      expect(result.candidates).toHaveLength(1);
    });

    it('reports hiddenOwnPRCount: 0 when no candidate has a linked PR', async () => {
      stateWithUsername('octocat');
      mockSearch.mockResolvedValue({
        candidates: [
          {
            issue: {
              repo: 'foo/bar',
              number: 1,
              title: 'Plain issue',
              url: 'https://github.com/foo/bar/issues/1',
              labels: [],
            },
            recommendation: 'approve',
            reasonsToApprove: [],
            reasonsToSkip: [],
            searchPriority: 'normal',
            viabilityScore: 50,
          },
        ],
        excludedRepos: [],
        aiPolicyBlocklist: [],
        strategiesUsed: ['broad'],
      });

      const result = await runSearch({ maxResults: 5 });

      expect(result.hiddenOwnPRCount).toBe(0);
      expect(result.candidates).toHaveLength(1);
    });
  });

  describe('per-repo open-PR cap', () => {
    it('reports the capped repos (scout excludes them via the bridge)', async () => {
      // cold/repo: 1 open, 0 merged -> at cold cap 1. warm/repo: merged -> no cap.
      stateWithOpenPRs(['cold/repo', 'warm/repo'], { 'warm/repo': { mergedPRCount: 2 } });
      mockSearch.mockResolvedValue({
        candidates: [],
        excludedRepos: [],
        aiPolicyBlocklist: [],
        strategiesUsed: ['broad'],
      });

      const result = await runSearch({ maxResults: 5 });

      expect(result.reposAtCap).toEqual(['cold/repo']);
    });

    it('reports an empty list when no repo is capped', async () => {
      stateWithOpenPRs([]);
      mockSearch.mockResolvedValue({
        candidates: [],
        excludedRepos: [],
        aiPolicyBlocklist: [],
        strategiesUsed: ['broad'],
      });

      const result = await runSearch({ maxResults: 5 });

      expect(result.reposAtCap).toEqual([]);
    });
  });
});

describe('recordSearchSeen (#1528)', () => {
  function fakeStateManager(initial: Array<{ url: string; lastSeenAt: string }>) {
    let seen = initial;
    return {
      getSearchSeen: () => seen,
      setSearchSeen: vi.fn((s: Array<{ url: string; lastSeenAt: string }>) => {
        seen = s;
      }),
      _current: () => seen,
    } as unknown as ReturnType<typeof getStateManager> & {
      _current: () => Array<{ url: string; lastSeenAt: string }>;
      setSearchSeen: ReturnType<typeof vi.fn>;
    };
  }

  const U1 = 'https://github.com/o/r/issues/1';
  const U2 = 'https://github.com/o/r/issues/2';

  it('adds newly surfaced URLs with a recent timestamp and persists', () => {
    const sm = fakeStateManager([]);
    recordSearchSeen(sm, [U1, U2]);

    const seen = (sm as unknown as { _current: () => Array<{ url: string; lastSeenAt: string }> })._current();
    expect(seen.map((e) => e.url).sort()).toEqual([U1, U2]);
    for (const e of seen) {
      expect(Date.now() - Date.parse(e.lastSeenAt)).toBeLessThan(60_000);
    }
    expect((sm as unknown as { setSearchSeen: ReturnType<typeof vi.fn> }).setSearchSeen).toHaveBeenCalledOnce();
  });

  it('refreshes the timestamp of an already-seen URL', () => {
    const old = new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString();
    const sm = fakeStateManager([{ url: U1, lastSeenAt: old }]);

    recordSearchSeen(sm, [U1]);

    const entry = (sm as unknown as { _current: () => Array<{ url: string; lastSeenAt: string }> })._current()[0];
    expect(Date.parse(entry.lastSeenAt)).toBeGreaterThan(Date.parse(old));
  });

  it('culls entries older than the retention window (empty surfaced still culls)', () => {
    const stale = new Date(Date.now() - (SEARCH_SEEN_RETENTION_DAYS + 1) * 24 * 60 * 60 * 1000).toISOString();
    const fresh = new Date(Date.now() - 1 * 24 * 60 * 60 * 1000).toISOString();
    const sm = fakeStateManager([
      { url: 'https://github.com/o/r/issues/stale', lastSeenAt: stale },
      { url: 'https://github.com/o/r/issues/fresh', lastSeenAt: fresh },
    ]);

    recordSearchSeen(sm, []);

    const urls = (sm as unknown as { _current: () => Array<{ url: string; lastSeenAt: string }> })
      ._current()
      .map((e) => e.url);
    expect(urls).toContain('https://github.com/o/r/issues/fresh');
    expect(urls).not.toContain('https://github.com/o/r/issues/stale');
  });
});

describe('parseSearchStrategies (#1244 selector)', () => {
  it('returns undefined for an absent value (default rotation)', () => {
    expect(parseSearchStrategies(undefined)).toBeUndefined();
  });

  it('returns undefined for an empty / whitespace-only value', () => {
    expect(parseSearchStrategies('')).toBeUndefined();
    expect(parseSearchStrategies('  , ,')).toBeUndefined();
  });

  it('parses a single strategy', () => {
    expect(parseSearchStrategies('broad')).toEqual(['broad']);
  });

  it('parses a comma-separated list, trimming whitespace', () => {
    expect(parseSearchStrategies('merged, starred ,broad')).toEqual(['merged', 'starred', 'broad']);
  });

  it('accepts the orgs strategy (scout 1.6.0)', () => {
    expect(parseSearchStrategies('orgs')).toEqual(['orgs']);
  });

  it('accepts the "all" sentinel', () => {
    expect(parseSearchStrategies('all')).toEqual(['all']);
  });

  it('throws with a helpful message on an unknown strategy', () => {
    expect(() => parseSearchStrategies('bogus')).toThrow(/Unknown search strategy "bogus"/);
    expect(() => parseSearchStrategies('bogus')).toThrow(expect.objectContaining({ name: 'ValidationError' }));
    expect(() => parseSearchStrategies('broad,nope')).toThrow(
      /Valid strategies: merged, orgs, starred, broad, maintained, all/,
    );
  });
});

describe('readExcludeFile', () => {
  /** A path for `name` inside a fresh temp dir. */
  function tmpFile(name: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exclude-'));
    return path.join(dir, name);
  }

  it('returns every issue URL in the file once, whatever surrounds it', () => {
    const file = tmpFile('seen.txt');
    fs.writeFileSync(
      file,
      [
        '2026-11-01 https://github.com/o/r/issues/1',
        'https://github.com/o/r/issues/2',
        '- [#1](https://github.com/o/r/issues/1) listed twice',
        'https://github.com/o/r/pull/3 is a pull request',
        'https://github.com/o.dot/r-x_y/issues/44',
        'not a url',
        '',
      ].join('\n'),
    );

    expect(readExcludeFile(file)).toEqual([
      'https://github.com/o/r/issues/1',
      'https://github.com/o/r/issues/2',
      'https://github.com/o.dot/r-x_y/issues/44',
    ]);
  });

  it('returns an empty list for an empty file without warning', () => {
    const file = tmpFile('empty.txt');
    fs.writeFileSync(file, '\n');
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(readExcludeFile(file)).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('warns when a file has content but no issue URLs', () => {
    const file = tmpFile('wrong.txt');
    fs.writeFileSync(file, 'github.com/o/r/issues/1\nhttp://github.com/o/r/issues/2\n');
    const warnSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(readExcludeFile(file)).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no GitHub issue URLs'));
    warnSpy.mockRestore();
  });

  it('throws when the file cannot be read instead of excluding nothing', () => {
    expect(() => readExcludeFile('/nonexistent/dir/seen.txt')).toThrow(/Cannot read --exclude-file/);
  });
});
