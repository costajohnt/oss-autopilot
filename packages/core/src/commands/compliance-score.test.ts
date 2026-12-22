/**
 * Tests for the compliance-score command wrapper (#1373).
 *
 * Focused on the test-infrastructure probe's error-handling contract:
 * rate-limit/auth errors abort the run; other failures keep the
 * undefined-neutral fallback but emit a warning so "couldn't look" is
 * distinguishable from "no test dir" in logs.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../core/index.js', () => ({
  getOctokit: vi.fn(),
  requireGitHubToken: vi.fn(),
}));

vi.mock('../core/logger.js', () => ({
  warn: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
}));

import { requireGitHubToken, getOctokit } from '../core/index.js';
import { warn } from '../core/logger.js';
import { runComplianceScore } from './compliance-score.js';

const mockRequireGitHubToken = vi.mocked(requireGitHubToken);
const mockGetOctokit = vi.mocked(getOctokit);
const mockWarn = vi.mocked(warn);

const TEST_PR_URL = 'https://github.com/owner/repo/pull/42';

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** Minimal octokit stub; override `getContent` (the test-dir probe) per test. */
function buildOctokit(getContent: ReturnType<typeof vi.fn>) {
  return {
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          title: 'fix: something',
          body: '',
          head: { ref: 'fix/something' },
          changed_files: 1,
          additions: 5,
          deletions: 2,
        },
      }),
      listFiles: vi.fn().mockResolvedValue({ data: [{ filename: 'src/index.ts' }] }),
      list: vi.fn().mockResolvedValue({ data: [] }),
    },
    issues: { get: vi.fn() },
    repos: { getContent },
  } as unknown as ReturnType<typeof getOctokit>;
}

const LONG_AGO = '2020-01-01T00:00:00Z';

/** A merged PR by a person, as pulls.list returns it. */
function listedPR(number: number, title: string, extra: object = {}) {
  return { title, number, merged_at: LONG_AGO, user: { login: 'dev', type: 'User' }, ...extra };
}

/** Score a PR with this title and body; `closedAt` maps each existing issue to its closed_at (null = open). */
function scorePR(pr: { title?: string; body?: string }, closedAt: Map<number, string | null>) {
  const octokit = buildOctokit(vi.fn().mockResolvedValue({ data: [] }));
  vi.mocked(octokit.pulls.get).mockResolvedValue({
    data: { title: 'fix: x', head: { ref: 'fix/x' }, changed_files: 1, additions: 5, deletions: 2, ...pr },
  } as never);
  vi.mocked(octokit.issues.get).mockImplementation((async ({ issue_number }: { issue_number: number }) => {
    const closed_at = closedAt.get(issue_number);
    if (closed_at === undefined) throw httpError(404, 'Not Found');
    return { data: { closed_at, state: closed_at === null ? 'open' : 'closed' } };
  }) as never);
  mockGetOctokit.mockReturnValue(octokit);
  const statusOf = async (check: 'issueReference' | 'title') => {
    const { checks } = await runComplianceScore({ prUrl: TEST_PR_URL });
    return checks[check].status;
  };
  return { octokit, statusOf };
}

describe('runComplianceScore references (#2167, #2195)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
  });

  it('does not look up an issue named only in a template comment or code', async () => {
    const body = 'Keeps the last page.\r\n\r\nCloses #1\r\n<!-- e.g. Fixes #123 -->\r\n`see #124`';
    const issues = new Map([1, 123, 124].map((n) => [n, n === 1 ? null : LONG_AGO]));
    const { octokit, statusOf } = scorePR({ body }, issues);

    expect(await statusOf('issueReference')).toBe('pass');
    expect(vi.mocked(octokit.issues.get).mock.calls.map(([arg]) => arg?.issue_number)).toEqual([1]);
  });

  it('fails a long-closed issue only when the PR claims to close it', async () => {
    const mention = 'Closes #1. Follow-up to https://github.com/owner/repo/pull/7';
    const issues = new Map([1, 7].map((n) => [n, n === 1 ? null : LONG_AGO]));
    const mentioned = scorePR({ body: mention }, issues);
    expect(await mentioned.statusOf('issueReference')).toBe('pass');

    const closing = scorePR({ body: 'See #7. Closes [#7](https://github.com/owner/repo/issues/7)' }, issues);
    expect(await closing.statusOf('issueReference')).toBe('fail');
  });

  it("scores the title against the repo's merged human PRs", async () => {
    const { octokit, statusOf } = scorePR({ title: 'Keep the last page', body: 'Closes #1' }, new Map([[1, null]]));
    const conventional = { user: { login: 'dependabot[bot]', type: 'Bot' } };
    const list = vi.mocked(octokit.pulls.list);
    const plain = [1, 2, 3, 4, 5].map((n) => listedPR(n, `Plain title ${n}`));
    // Bots, unmerged PRs and the PR itself use conventional titles; none of them count.
    const ignored = [6, 7, 8, 9].map((n) => listedPR(n, `chore: ${n}`, conventional));
    ignored.push(listedPR(10, 'fix: a', { merged_at: null }), listedPR(42, 'fix: b'));
    list.mockResolvedValue({ data: [...plain, ...ignored] } as never);
    expect(await statusOf('title')).toBe('pass');

    list.mockRejectedValue(httpError(500, 'Server Error'));
    expect(await statusOf('title')).toBe('warn');
    expect(mockWarn).toHaveBeenCalledWith('compliance-score', expect.stringMatching(/recent-title sample .* failed/));

    list.mockRejectedValue(httpError(429, 'API rate limit exceeded'));
    await expect(statusOf('title')).rejects.toThrow('rate limit');
  });
});

describe('runComplianceScore test-infrastructure probe (#1373)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
  });

  it('rethrows a 429 rate-limit error from the test-dir probe', async () => {
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(httpError(429, 'API rate limit exceeded'))));

    await expect(runComplianceScore({ prUrl: TEST_PR_URL })).rejects.toThrow('API rate limit exceeded');
  });

  it('keeps undefined-neutral fallback on other probe errors and warns', async () => {
    mockGetOctokit.mockReturnValue(buildOctokit(vi.fn().mockRejectedValue(httpError(500, 'Internal Server Error'))));

    const result = await runComplianceScore({ prUrl: TEST_PR_URL });

    // The run still completes and scores; the probe failure is only logged.
    expect(result.pr.repo).toBe('owner/repo');
    expect(typeof result.score).toBe('number');
    expect(mockWarn).toHaveBeenCalledWith(
      'compliance-score',
      expect.stringMatching(/test-infrastructure probe for owner\/repo failed/),
    );
  });
});
