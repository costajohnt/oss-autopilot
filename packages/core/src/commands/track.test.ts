/**
 * Tests for track/untrack commands
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../core/index.js', () => ({
  getStateManager: vi.fn(),
  requireGitHubToken: vi.fn(),
  getOctokit: vi.fn(),
}));

vi.mock('../core/urls.js', () => ({
  parseGitHubUrl: vi.fn(),
}));

vi.mock('./validation.js', () => ({
  validateUrl: vi.fn(),
  PR_URL_PATTERN: /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/,
  validateGitHubUrl: vi.fn(),
}));

// The CI lookup is the network call; the classification and categorization
// stay real so the output is what `daily` would compute for the same checks.
vi.mock('../core/ci-analysis.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/ci-analysis.js')>()),
  getCIStatus: vi.fn(),
}));

import { requireGitHubToken, getOctokit } from '../core/index.js';
import { getCIStatus } from '../core/ci-analysis.js';
import { parseGitHubUrl } from '../core/urls.js';
import { runTrack } from './track.js';

const mockRequireGitHubToken = vi.mocked(requireGitHubToken);
const mockGetOctokit = vi.mocked(getOctokit);
const mockParseGitHubUrl = vi.mocked(parseGitHubUrl);
const mockGetCIStatus = vi.mocked(getCIStatus);

const TEST_PR_URL = 'https://github.com/owner/repo/pull/42';
const HEAD_SHA = 'a'.repeat(40);

describe('runTrack', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireGitHubToken.mockReturnValue('ghp_test123');
    mockParseGitHubUrl.mockReturnValue({ type: 'pull', owner: 'owner', repo: 'repo', number: 42 });
    mockGetOctokit.mockReturnValue({
      pulls: {
        get: vi.fn().mockResolvedValue({
          data: { title: 'Test PR', number: 42, head: { sha: HEAD_SHA } },
        }),
      },
    } as any);
    mockGetCIStatus.mockResolvedValue({ status: 'passing', failingCheckNames: [], failingCheckConclusions: new Map() });
  });

  it('should fetch PR info and return it with the CI state of its head commit (#2164)', async () => {
    const result = await runTrack({ prUrl: TEST_PR_URL });

    expect(result).toEqual({
      pr: {
        repo: 'owner/repo',
        number: 42,
        title: 'Test PR',
        url: TEST_PR_URL,
        ciStatus: 'passing',
        failingCheckNames: [],
        ciCategorization: { category: 'all_passing', summary: 'All checks passing', action: 'none' },
      },
    });
    expect(mockGetCIStatus).toHaveBeenCalledWith(expect.anything(), 'owner', 'repo', HEAD_SHA);
  });

  it('categorizes failing checks the way the daily digest does (#2164)', async () => {
    // One real failure and one fork-permission failure: the agent used to
    // guess this split itself because `track` returned no CI fields at all.
    mockGetCIStatus.mockResolvedValue({
      status: 'failing',
      failingCheckNames: ['test (ubuntu)', 'Vercel Preview'],
      failingCheckConclusions: new Map([
        ['test (ubuntu)', 'failure'],
        ['Vercel Preview', 'failure'],
      ]),
    });

    const result = await runTrack({ prUrl: TEST_PR_URL });

    expect(result.pr.ciStatus).toBe('failing');
    expect(result.pr.failingCheckNames).toEqual(['test (ubuntu)', 'Vercel Preview']);
    expect(result.pr.ciCategorization.category).toBe('failing');
    expect(result.pr.ciCategorization.action).toBe('investigate');
    expect(result.pr.ciCategorization.summary).toContain('test (ubuntu)');
  });

  it('reports fork-only failures as fork_limitation, not as something to fix (#2164)', async () => {
    mockGetCIStatus.mockResolvedValue({
      status: 'failing',
      failingCheckNames: ['Vercel Preview'],
      failingCheckConclusions: new Map([['Vercel Preview', 'failure']]),
    });

    const result = await runTrack({ prUrl: TEST_PR_URL });

    expect(result.pr.ciCategorization.category).toBe('fork_limitation');
    expect(result.pr.ciCategorization.action).toBe('informational');
  });

  it('says so when the CI lookup failed instead of reporting "no CI" (#2164)', async () => {
    // getCIStatus degrades a 5xx to `unknown` and only warns on stderr, which
    // an MCP host never shows the agent; the output must carry the reason.
    mockGetCIStatus.mockResolvedValue({
      status: 'unknown',
      failingCheckNames: [],
      failingCheckConclusions: new Map(),
      lookupError: 'Server Error',
    });

    const result = await runTrack({ prUrl: TEST_PR_URL });

    expect(result.pr.ciStatus).toBe('unknown');
    expect(result.pr.ciCategorization.category).toBe('not_running');
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings![0]).toContain('Server Error');
    expect(result.warnings![0]).toContain('not because owner/repo has no CI');
  });

  it('carries no warnings when the commit has no checks (#2164)', async () => {
    mockGetCIStatus.mockResolvedValue({ status: 'unknown', failingCheckNames: [], failingCheckConclusions: new Map() });

    const result = await runTrack({ prUrl: TEST_PR_URL });

    expect(result.pr.ciCategorization.category).toBe('not_running');
    expect(result.warnings).toBeUndefined();
  });

  it('should throw for invalid PR URL', async () => {
    mockParseGitHubUrl.mockReturnValue(null as any);

    await expect(runTrack({ prUrl: 'bad-url' })).rejects.toThrow('Invalid PR URL');
  });

  it('should propagate API errors from octokit (#414)', async () => {
    mockGetOctokit.mockReturnValue({
      pulls: {
        get: vi.fn().mockRejectedValue(new Error('Not Found')),
      },
    } as any);

    await expect(runTrack({ prUrl: TEST_PR_URL })).rejects.toThrow('Not Found');
  });

  it('propagates rate-limit errors from the CI lookup (#414)', async () => {
    mockGetCIStatus.mockRejectedValue(new Error('API rate limit exceeded'));

    await expect(runTrack({ prUrl: TEST_PR_URL })).rejects.toThrow('API rate limit exceeded');
  });
});

// runUntrack was removed in v4 (#1133). Use runMove (target 'shelved') to hide a PR from the
// daily digest.
