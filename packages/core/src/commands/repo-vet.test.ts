/**
 * Tests for the repo-vet command wrapper (#1373).
 *
 * Focused on the listReleases error-handling contract: rate-limit/auth
 * errors abort the run, 404 is genuine absence, and 5xx/network errors
 * degrade gracefully with the `releasesIncomplete` flag set so a vet
 * batch under throttling can't silently report "no releases".
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../core/index.js', () => ({
  getOctokit: vi.fn(),
  requireGitHubToken: vi.fn(),
  getStateManager: vi.fn(),
}));

// Contents arrive as plain text in these stubs: no base64 round trip to maintain.
const mockFetchPRTemplate = vi.fn();
vi.mock('../core/pr-template.js', () => ({
  decodeBase64: (content: string) => content,
  fetchPRTemplate: () => mockFetchPRTemplate(),
}));
const NO_TEMPLATES = { template: null, source: null, templates: [] };

vi.mock('../core/logger.js', () => ({
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
}));

import { requireGitHubToken, getOctokit, getStateManager } from '../core/index.js';
import { warn } from '../core/logger.js';
import { runRepoVet } from './repo-vet.js';
import { RepoVetOutputSchema } from '../formatters/json.js';

const mockRequireGitHubToken = vi.mocked(requireGitHubToken);
const mockGetOctokit = vi.mocked(getOctokit);
const mockGetStateManager = vi.mocked(getStateManager);
const mockWarn = vi.mocked(warn);

/**
 * Stub StateManager carrying only the repoScores surface runRepoVet reads.
 * Keyed records mimic `state.repoScores` (#1465).
 */
function stubStateManager(repoScores: Record<string, { repo: string; score: number }>) {
  return {
    getRepoScore: (repo: string) => repoScores[repo],
    getState: () => ({ repoScores }),
  } as unknown as ReturnType<typeof getStateManager>;
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

const NOT_FOUND = httpError(404, 'Not Found');

beforeEach(() => {
  mockFetchPRTemplate.mockReset().mockResolvedValue(NO_TEMPLATES);
});

/** Minimal octokit stub; override `listReleases` per test. */
function buildOctokit(listReleases: ReturnType<typeof vi.fn>) {
  return {
    repos: {
      get: vi.fn().mockResolvedValue({
        data: {
          stargazers_count: 100,
          forks_count: 10,
          open_issues_count: 5,
          subscribers_count: 8,
          archived: false,
          pushed_at: '2026-06-01T00:00:00Z',
          created_at: '2020-01-01T00:00:00Z',
        },
      }),
      listCommits: vi.fn().mockResolvedValue({ data: [] }),
      listReleases,
      // Community-health probes: every path 404s (definitive absence) so
      // the release-path behavior under test is isolated.
      getContent: vi.fn().mockRejectedValue(NOT_FOUND),
    },
    pulls: {
      list: vi.fn().mockResolvedValue({ data: [] }),
    },
  } as unknown as ReturnType<typeof getOctokit>;
}

describe('runRepoVet release handling (#1373)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
    mockGetStateManager.mockReturnValue(stubStateManager({}));
  });

  it('rethrows a 429 rate-limit error from listReleases', async () => {
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(httpError(429, 'API rate limit exceeded'))));

    await expect(runRepoVet({ repo: 'owner/repo' })).rejects.toThrow('API rate limit exceeded');
  });

  it('rethrows a 403 rate-limit error from listReleases', async () => {
    mockGetOctokit.mockReturnValue(
      buildOctokit(vi.fn().mockRejectedValue(httpError(403, 'API rate limit exceeded for installation'))),
    );

    await expect(runRepoVet({ repo: 'owner/repo' })).rejects.toThrow('rate limit');
  });

  it('treats a 404 as genuine absence: null lastReleaseISO, no incomplete flag, no warning', async () => {
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND)));

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.maintainerActivity.lastReleaseISO).toBeNull();
    expect(result.maintainerActivity.releasesIncomplete).toBe(false);
    const warnMessages = mockWarn.mock.calls.map((c) => String(c[1]));
    expect(warnMessages.some((m) => m.includes('release'))).toBe(false);
  });

  it('degrades gracefully on a 500: releasesIncomplete true, null lastReleaseISO, warning emitted', async () => {
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(httpError(500, 'Internal Server Error'))));

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.maintainerActivity.lastReleaseISO).toBeNull();
    expect(result.maintainerActivity.releasesIncomplete).toBe(true);
    expect(mockWarn).toHaveBeenCalledWith(
      'repo-vet',
      expect.stringMatching(/owner\/repo.*release-recency signal is incomplete/),
    );
  });

  it('degrades gracefully on a network error (no HTTP status)', async () => {
    mockGetOctokit.mockReturnValue(
      buildOctokit(vi.fn().mockRejectedValue(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }))),
    );

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.maintainerActivity.releasesIncomplete).toBe(true);
    expect(result.maintainerActivity.lastReleaseISO).toBeNull();
  });

  it('reports releasesIncomplete false on success and the flag survives the JSON schema', async () => {
    mockGetOctokit.mockReturnValue(
      buildOctokit(
        vi
          .fn()
          .mockResolvedValue({ data: [{ published_at: '2026-05-01T00:00:00Z', created_at: '2026-05-01T00:00:00Z' }] }),
      ),
    );

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.maintainerActivity.lastReleaseISO).toBe('2026-05-01T00:00:00Z');
    expect(result.maintainerActivity.releasesIncomplete).toBe(false);

    // formatJson validates with RepoVetOutputSchema, which strips unknown
    // keys — guard against the flag silently vanishing from --json output.
    const parsed = RepoVetOutputSchema.parse(result);
    expect(parsed.maintainerActivity.releasesIncomplete).toBe(false);
  });
});

describe('runRepoVet history score (#1465)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND)));
  });

  it('includes historyScore alongside rubricScore when a cached score exists for the slug', async () => {
    mockGetStateManager.mockReturnValue(stubStateManager({ 'owner/repo': { repo: 'owner/repo', score: 8 } }));

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.historyScore).toBe(8);
    expect(typeof result.rubricScore).toBe('number');
  });

  it('degrades to no history (not a throw) when state is unreadable (#1465 review)', async () => {
    mockGetStateManager.mockImplementation(() => {
      throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    });

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.historyScore).toBeUndefined();
    expect(typeof result.rubricScore).toBe('number');
  });

  it('omits historyScore entirely when the user has no cached score (back-compat)', async () => {
    mockGetStateManager.mockReturnValue(stubStateManager({}));

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect('historyScore' in result).toBe(false);
  });

  it('matches the cached score case-insensitively (state keys preserve URL casing)', async () => {
    mockGetStateManager.mockReturnValue(stubStateManager({ 'Owner/Repo': { repo: 'Owner/Repo', score: 6 } }));

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.historyScore).toBe(6);
  });

  it('does not attribute a different repo cached score to the vetted slug', async () => {
    mockGetStateManager.mockReturnValue(stubStateManager({ 'other/repo': { repo: 'other/repo', score: 9 } }));

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect('historyScore' in result).toBe(false);
  });

  it('historyScore survives the --json schema validation (and stays absent when absent)', async () => {
    mockGetStateManager.mockReturnValue(stubStateManager({ 'owner/repo': { repo: 'owner/repo', score: 8 } }));
    const withHistory = RepoVetOutputSchema.parse(await runRepoVet({ repo: 'owner/repo' }));
    expect(withHistory.historyScore).toBe(8);

    mockGetStateManager.mockReturnValue(stubStateManager({}));
    const withoutHistory = RepoVetOutputSchema.parse(await runRepoVet({ repo: 'owner/repo' }));
    expect(withoutHistory.historyScore).toBeUndefined();
  });
});

const times = <T>(n: number, make: () => T): T[] => Array.from({ length: n }, make);

/** Vet a repo whose PR list, newest first, is `prs`; served 100 per page like GitHub. */
async function vetWithPRs(prs: unknown[]) {
  const octokit = buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND));
  const list = vi.mocked(octokit.pulls.list);
  list.mockImplementation((async ({ page = 1 }: { page?: number }) => ({
    data: prs.slice((page - 1) * 100, page * 100),
  })) as never);
  mockGetOctokit.mockReturnValue(octokit);
  return { result: RepoVetOutputSchema.parse(await runRepoVet({ repo: 'owner/repo' })), list };
}

// The shared stub returns empty PR and commit lists, so every number above is
// the empty-input value. This feeds lists that straddle the 30/90-day windows.
describe('runRepoVet health numbers from non-empty history', () => {
  const NOW = new Date('2026-06-30T00:00:00Z');
  const daysAgo = (n: number): string => new Date(NOW.getTime() - n * 24 * 60 * 60 * 1000).toISOString();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
    mockGetStateManager.mockReturnValue(stubStateManager({}));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const PERSON = { login: 'dev', type: 'User' };
  const openPR = (age: number) => ({ created_at: daysAgo(age), merged_at: null, state: 'open', user: PERSON });
  const closedPR = (age: number) => ({ ...openPR(age), state: 'closed' });
  const mergedPR = (age: number, days: number, user = PERSON) => ({
    ...closedPR(age),
    merged_at: daysAgo(age - days),
    user,
  });

  it('counts the PRs still waiting: 9 merged, 1 closed and 200 open is about 4% (#2168)', async () => {
    const { result, list } = await vetWithPRs([
      ...times(200, () => openPR(20)),
      ...times(9, () => mergedPR(40, 1)),
      closedPR(41),
      ...times(50, () => mergedPR(100, 1)),
    ]);

    expect(result.mergeRate).toMatchObject({ merged: 9, opened: 210, incomplete: false });
    expect(result.mergeRate.percent).toBeCloseTo(4.29, 1);
    expect(result.prMergeTime.sampleSize).toBe(9);
    expect(list).toHaveBeenCalledTimes(3);
    expect(list.mock.calls[0][0]).toMatchObject({ state: 'all', sort: 'created', direction: 'desc' });
  });

  it('gives a repo that ignores every PR a merge rate of 0, not an unknown one (#2168)', async () => {
    const { result } = await vetWithPRs(times(5, () => openPR(45)));
    expect(result.mergeRate).toMatchObject({ merged: 0, opened: 5, percent: 0 });
    expect(result.rubricVerdict).toBe('avoid');
  });

  it('counts closed PRs and PR age, so neither closing PRs nor a new PR reads as never merging (#2223)', async () => {
    const landsByClosing = await vetWithPRs(times(20, () => closedPR(30)));
    // The stub has no commits, so the repo is quiet and the flag stays.
    expect(landsByClosing.result.mergeRate).toMatchObject({ merged: 0, opened: 20, percent: 0 });

    const octokit = buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND));
    vi.mocked(octokit.pulls.list).mockResolvedValue({ data: times(20, () => closedPR(30)) } as never);
    vi.mocked(octokit.repos.listCommits).mockResolvedValue({
      data: [{ commit: { author: { date: daysAgo(1) } }, author: PERSON }],
    } as never);
    mockGetOctokit.mockReturnValue(octokit);
    const active = await runRepoVet({ repo: 'owner/repo' });
    expect(active.mergeRate).toMatchObject({ percent: null, unknownReason: 'lands_by_closing' });

    expect((await vetWithPRs([openPR(13)])).result.mergeRate.unknownReason).toBe('too_early');
    expect((await vetWithPRs([openPR(14)])).result.mergeRate).toMatchObject({ percent: 0 });
  });

  it("leaves out bots' PRs, by account type or by name (#2168)", async () => {
    const bot = { login: 'renovate-runner', type: 'Bot' };
    const { result } = await vetWithPRs([
      ...times(40, () => mergedPR(10, 0, bot)),
      ...times(10, () => mergedPR(10, 0, { login: 'dependabot[bot]', type: 'User' })),
      mergedPR(10, 6),
      openPR(10),
    ]);
    expect(result.mergeRate).toMatchObject({ merged: 1, opened: 2, percent: 50 });
    expect(result.prMergeTime).toMatchObject({ sampleSize: 1, avgDays: 6 });
  });

  it('says so when a busy repo has more PRs than it reads (#2168)', async () => {
    const { result, list } = await vetWithPRs([
      ...times(999, () => mergedPR(3, 1)),
      openPR(4),
      ...times(500, () => mergedPR(5, 1)),
    ]);
    expect(list).toHaveBeenCalledTimes(10);
    expect(result.mergeRate).toMatchObject({ merged: 999, opened: 1000, incomplete: true, coveredSince: daysAgo(4) });
    expect(mockWarn).toHaveBeenCalledWith('repo-vet', expect.stringMatching(/cut short at 1000 PRs/));
  });

  it('counts merges, opens, commits, and contributors inside their windows only', async () => {
    const octokit = buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND)) as unknown as {
      pulls: { list: ReturnType<typeof vi.fn> };
      repos: { listCommits: ReturnType<typeof vi.fn> };
    };
    octokit.pulls.list.mockResolvedValue({
      data: [
        // Opened inside the window, closed unmerged.
        closedPR(5),
        // Opened and merged inside the 90-day window: 2 and 4 days to merge.
        mergedPR(10, 2),
        mergedPR(30, 4),
        // Opened before the window: ignored, whenever they merged.
        mergedPR(120, 60),
        mergedPR(200, 100),
      ],
    });
    octokit.repos.listCommits.mockResolvedValue({
      data: [
        { commit: { author: { date: daysAgo(1) } }, author: { login: 'alice' } },
        { commit: { author: { date: daysAgo(20) } }, author: { login: 'bob' } },
        { commit: { author: { date: daysAgo(10) } }, author: null },
        { commit: { author: { date: daysAgo(45) } }, author: { login: 'alice' } },
        { commit: { author: { date: daysAgo(12) } }, author: { login: 'release-app', type: 'Bot' } },
        { commit: { author: { date: daysAgo(100) } }, author: { login: 'carol' } },
        { commit: { author: null }, author: { login: 'dave' } },
      ],
    });
    mockGetOctokit.mockReturnValue(octokit as unknown as ReturnType<typeof getOctokit>);

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.mergeRate).toMatchObject({ merged: 2, opened: 3 });
    expect(result.prMergeTime).toMatchObject({ sampleSize: 2, medianDays: 3, avgDays: 3 });
    expect(result.maintainerActivity.contributorsLast90d).toBe(2);
    expect(result.maintainerActivity.lastCommitISO).toBe(daysAgo(1));
    // commitsLast30Days only reaches the output through the rubric score.
    // 4 commits in 30 days (1, 10, 12, 20 days old; a bot's counts as
    // activity) gives 4/30; with merge rate 2/3, PR speed 11/14 (3-day
    // average), no guidelines, and half stability (no release):
    // (0.1333*0.25 + 0.7857*0.25 + 0.6667*0.2 + 0.5*0.05) / 0.85 = 4.6.
    // 3 or 5 commits would give 4.5 or 4.7.
    expect(result.rubricScore).toBe(4.6);
  });
});

describe('runRepoVet contribution policy (#1953)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
    mockGetStateManager.mockReturnValue({
      getRepoScore: vi.fn(),
      getState: () => ({ repoScores: {}, config: { aiPolicyBlocklist: [] } }),
    } as unknown as ReturnType<typeof getStateManager>);
  });

  it('reads the policy from CONTRIBUTING and the PR template it already fetches, without storing it', async () => {
    const octokit = buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND));
    const files = new Map([
      ['CONTRIBUTING.md', 'Please comment on the issue and get assigned before opening a pull request.'],
    ]);
    const cla = { source: 'a.md', template: '- [ ] I have signed the Contributor License Agreement (CLA)' };
    mockFetchPRTemplate.mockResolvedValue({ ...NO_TEMPLATES, templates: [cla, { source: 'b.md', template: 'x' }] });
    vi.mocked(octokit.repos.getContent).mockImplementation((async ({ path }: { path: string }) => {
      const text = files.get(path);
      if (text === undefined) throw NOT_FOUND;
      return { data: { type: 'file', content: text } };
    }) as never);
    mockGetOctokit.mockReturnValue(octokit);

    const result = await runRepoVet({ repo: 'owner/repo' });

    expect(result.policy).toEqual({
      aiPolicy: 'unknown',
      cla: 'required',
      prGate: 'claim-first',
      commitRules: [],
      reviewedByUser: false,
    });
    expect(RepoVetOutputSchema.safeParse(result).success).toBe(true);
  });

  it('honors a stored ban like search and preflight do, whatever this run reads', async () => {
    const ban = {
      aiPolicy: 'banned',
      cla: 'none',
      commitRules: [],
      prGate: 'none',
      source: [],
      reviewedByUser: false,
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    mockGetStateManager.mockReturnValue({
      getRepoScore: vi.fn(),
      getState: () => ({ repoScores: {}, config: { aiPolicyBlocklist: [] }, repoPolicies: { 'owner/repo': ban } }),
    } as unknown as ReturnType<typeof getStateManager>);
    const octokit = buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND));
    vi.mocked(octokit.repos.getContent).mockImplementation((async ({ path }: { path: string }) => {
      if (path !== 'CONTRIBUTING.md') throw NOT_FOUND;
      return { data: { type: 'file', content: 'Run the tests before opening a pull request.' } };
    }) as never);
    mockGetOctokit.mockReturnValue(octokit);

    const result = await runRepoVet({ repo: 'owner/repo' });
    expect(result.policy?.aiPolicy).toBe('banned');
  });

  it('omits the policy when no doc was found and nothing is recorded', async () => {
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND)));
    expect('policy' in (await runRepoVet({ repo: 'owner/repo' }))).toBe(false);
  });
});

describe('runRepoVet PR template flag (#2133)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
    mockGetStateManager.mockReturnValue(stubStateManager({}));
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(NOT_FOUND)));
  });

  it('has a template when the lookup pr-template uses finds one', async () => {
    const only = { source: 'PULL_REQUEST_TEMPLATE.md', template: 'x' };
    mockFetchPRTemplate.mockResolvedValue({ ...only, templates: [only] });
    const { communityHealth } = await runRepoVet({ repo: 'owner/repo' });
    expect(communityHealth).toMatchObject({ prTemplate: true, incomplete: false });
  });

  it('keeps a template found by a lookup that may have missed others, marked incomplete', async () => {
    const only = { source: 'PULL_REQUEST_TEMPLATE.md', template: 'x' };
    mockFetchPRTemplate.mockResolvedValue({ ...only, templates: [only], error: 'there may be others' });
    const { communityHealth } = await runRepoVet({ repo: 'owner/repo' });
    expect(communityHealth).toMatchObject({ prTemplate: true, incomplete: true });
  });

  it.each([
    ['reports an error', () => mockFetchPRTemplate.mockResolvedValue({ ...NO_TEMPLATES, error: 'Server Error' })],
    ['throws', () => mockFetchPRTemplate.mockRejectedValue(httpError(429, 'rate limit'))],
  ])('marks the reading incomplete when the lookup %s', async (_label, fail) => {
    fail();
    const { communityHealth } = await runRepoVet({ repo: 'owner/repo' });
    expect(communityHealth).toMatchObject({ prTemplate: false, incomplete: true });
  });
});
