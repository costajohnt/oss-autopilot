/**
 * --json contract test for the `search` command (#965, #986).
 *
 * Mocks `@oss-scout/core`'s `search()` with a deterministic multi-candidate
 * result (covers approve + needs_review + skip recommendations) and
 * snapshots the full shape the plugin layer sees.
 *
 * Update on intentional shape changes with:
 *   npx vitest run -u src/commands/search.contract.test.ts
 *
 * Scope note: like the `vet` contract, scout's own fields passed straight
 * through (viability score, reasons, priority) are pinned to whatever the
 * mock emits. Scout-side drift must be caught by scout's own tests.
 */

import { describe, it, vi, beforeEach, expect } from 'vitest';

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  getRepoScore: vi.fn(),
  maybeCheckpoint: vi.fn(),
}));

vi.mock('./scout-bridge.js', async () => {
  const actual = await vi.importActual<typeof import('./scout-bridge.js')>('./scout-bridge.js');
  return {
    ...actual,
    createAutopilotScout: vi.fn(async () => ({
      search: mocks.search,
      getState: () => ({ searchRotation: { languageOffset: 0 } }),
    })),
  };
});

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: () => ({
      getRepoScore: mocks.getRepoScore,
      // computeStrategy reads `mergedPRs`/`closedPRs`/`repoScores`/`lastDigest`.
      // A minimal-merged-PR state ensures computeStrategy returns null and the
      // search behaves exactly as before personalization (#1244).
      getState: () => ({ mergedPRs: [], closedPRs: [], repoScores: {}, lastDigest: null }),
      getSearchSeen: () => [],
      setSearchSeen: () => {},
      setSearchRotation: () => {},
      reloadIfChanged: () => false,
      batch: (fn: () => void) => fn(),
    }),
    maybeCheckpoint: mocks.maybeCheckpoint,
  };
});

// The starred-repo refresh has its own test (starred-repos.test.ts); stub it
// here so the contract test stays offline and independent of the minimal
// state-manager mock above (which has no starred methods).
vi.mock('../core/starred-repos.js', () => ({
  refreshStarredReposIfStale: vi.fn().mockResolvedValue(0),
}));

import { runSearch } from './search.js';
import { formatJson, SearchOutputSchema } from '../formatters/json.js';
import { schemaIssues } from '../core/test-utils.js';

describe('search --json contract', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.maybeCheckpoint.mockResolvedValue(null);
    mocks.getRepoScore.mockImplementation((repo: string) => {
      if (repo === 'octocat/spoon-knife') {
        return {
          repo,
          score: 8,
          mergedPRCount: 4,
          closedWithoutMergeCount: 0,
          avgResponseDays: 2,
          lastEvaluatedAt: '2026-01-15T00:00:00.000Z',
          lastMergedAt: '2026-01-10T00:00:00.000Z',
          signals: { hasActiveMaintainers: true, isResponsive: true, hasHostileComments: false },
        };
      }
      return;
    });
  });

  it('multi-candidate results match the golden shape', async () => {
    mocks.search.mockResolvedValue({
      candidates: [
        {
          issue: {
            repo: 'octocat/spoon-knife',
            number: 101,
            title: 'Solid first pick',
            url: 'https://github.com/octocat/spoon-knife/issues/101',
            labels: ['good first issue'],
          },
          recommendation: 'approve',
          reasonsToApprove: ['Active maintainers', 'Relationship history'],
          reasonsToSkip: [],
          searchPriority: 'merged_pr',
          viabilityScore: 88,
        },
        {
          issue: {
            repo: 'unknown-org/unknown-repo',
            number: 7,
            title: 'Worth a look',
            url: 'https://github.com/unknown-org/unknown-repo/issues/7',
            labels: ['help wanted'],
          },
          recommendation: 'needs_review',
          reasonsToApprove: ['Clear scope'],
          reasonsToSkip: ['No prior relationship'],
          searchPriority: 'normal',
          viabilityScore: 60,
        },
        {
          issue: {
            repo: 'stale-org/stale-repo',
            number: 1,
            title: 'Probably dormant',
            url: 'https://github.com/stale-org/stale-repo/issues/1',
            labels: [],
          },
          recommendation: 'skip',
          reasonsToApprove: [],
          reasonsToSkip: ['Maintainer unresponsive for 120 days'],
          searchPriority: 'normal',
          viabilityScore: 12,
        },
      ],
      excludedRepos: ['excluded-org/excluded-repo'],
      aiPolicyBlocklist: ['anti-llm-org/anti-llm-repo'],
    });

    const result = await runSearch({ maxResults: 10 });

    // #1043 boundary defenses: every candidate must hold a finite score in
    // range, a valid GitHub issue URL, and a letter grade — regardless of
    // what scout emits. Asserted alongside the golden so a scout regression
    // to `null` / `NaN` / reshaped fields breaks autopilot CI here, not in
    // production.
    for (const candidate of result.candidates) {
      expect(Number.isFinite(candidate.viabilityScore)).toBe(true);
      expect(candidate.viabilityScore).toBeGreaterThanOrEqual(0);
      expect(candidate.viabilityScore).toBeLessThanOrEqual(100);
      expect(candidate.issue.url).toMatch(/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/);
      expect(Number.isFinite(candidate.grade.score)).toBe(true);
      expect(candidate.grade.score).toBeGreaterThanOrEqual(1);
      expect(candidate.grade.score).toBeLessThanOrEqual(10);
    }

    expect(schemaIssues(SearchOutputSchema, result)).toEqual([]);
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/search.json');
  });

  it('prints the warning when the seen-set did not reach the Gist (#2171)', async () => {
    mocks.maybeCheckpoint.mockResolvedValue('Gist checkpoint push failed');
    mocks.search.mockResolvedValue({ candidates: [], excludedRepos: [], aiPolicyBlocklist: [] });

    const result = await runSearch({ maxResults: 5 });
    expect(schemaIssues(SearchOutputSchema, result)).toEqual([]);
    expect(formatJson(SearchOutputSchema, result).data?.gistSyncWarning).toBe('Gist checkpoint push failed');
  });

  it('schemaIssues names a key the schema would drop, at any depth (#2171)', async () => {
    mocks.search.mockResolvedValue({ candidates: [], excludedRepos: [], aiPolicyBlocklist: [] });
    const result = await runSearch({ maxResults: 5 });

    const policyBannedRepos = [{ repo: 'up/proj', reviewedByUser: false, note: 'x' }];
    expect(schemaIssues(SearchOutputSchema, { ...result, policyBannedRepos, extra: 1 })).toEqual([
      'dropped by the schema: policyBannedRepos.0.note',
      'dropped by the schema: extra',
    ]);
  });

  it('rate-limited result matches the golden shape', async () => {
    mocks.search.mockResolvedValue({
      candidates: [],
      excludedRepos: [],
      aiPolicyBlocklist: [],
      rateLimitWarning: 'GitHub Search API rate-limited; retry in 60 seconds.',
    });

    const result = await runSearch({ maxResults: 5 });
    expect(schemaIssues(SearchOutputSchema, result)).toEqual([]);
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/search.rate-limited.json');
  });
});
