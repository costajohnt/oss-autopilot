/**
 * Tests for PRMonitor — CI deduplication, checklist analysis,
 * maintainer hint extraction, review decision, and comment detection
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

let mockOctokitInstance: any;

vi.mock('./github.js', () => ({
  getOctokit: vi.fn(() => mockOctokitInstance),
}));

vi.mock('./state.js', () => ({
  getStateManager: vi.fn(() => ({
    getState: () => ({ config: { githubUsername: 'testuser' } }),
  })),
}));

// The mergeability re-query waits MERGEABLE_RETRY_DELAY_MS; skip the wait.
vi.mock('./concurrency.js', async () => ({
  ...(await vi.importActual<typeof import('./concurrency.js')>('./concurrency.js')),
  sleep: vi.fn().mockResolvedValue(undefined),
}));

// Mock getHttpCache so github-stats caching doesn't leak between tests.
// Preserve the real module (cachedRequest, HttpCache) — only stub the singleton.
vi.mock('./http-cache.js', async () => {
  const actual = await vi.importActual<typeof import('./http-cache.js')>('./http-cache.js');
  return {
    ...actual,
    getHttpCache: vi.fn(() => ({
      getIfFresh: () => null,
      get: () => null,
      set: () => {},
      hasInflight: () => false,
      getInflight: () => {},
      setInflight: () => () => {},
    })),
  };
});

// Import after mocks are set up
const {
  PRMonitor,
  computeDisplayLabel,
  classifyCICheck,
  classifyFailingChecks,
  isConditionalChecklistItem,
  hasMergeConflict,
  restActivityEvents,
} = await import('./pr-monitor.js');
const { getCIStatus } = await import('./ci-analysis.js');
const { isBotAuthor, isAcknowledgmentComment } = await import('./comment-utils.js');
const { getStateManager } = await import('./state.js');
const { getOctokit } = await import('./github.js');

// Import extracted module functions (pure logic, no mocks needed)
const { analyzeChecklist } = await import('./checklist-analysis.js');
const { extractMaintainerActionHints } = await import('./maintainer-analysis.js');
const { determineReviewDecision, getLatestChangesRequestedDate, checkUnrespondedComments, isAllSelfReplies } =
  await import('./review-analysis.js');
const { makeFetchedPR, makeStateManagerMock } = await import('./test-utils.js');

describe('PRMonitor CI status deduplication', () => {
  const emptyCombinedStatus = {
    data: {
      state: 'success',
      statuses: [],
    },
  };

  it('should use latest check run when same check has multiple runs', async () => {
    // Simulate owncast scenario: "Validate PR checklist" ran 4 times,
    // 2 old failures followed by 2 newer successes
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: {
            check_runs: [
              {
                name: 'Validate PR checklist',
                status: 'completed',
                conclusion: 'failure',
                started_at: '2026-02-07T02:02:00Z',
              },
              {
                name: 'Validate PR checklist',
                status: 'completed',
                conclusion: 'failure',
                started_at: '2026-02-07T19:47:00Z',
              },
              {
                name: 'Validate PR checklist',
                status: 'completed',
                conclusion: 'success',
                started_at: '2026-02-07T19:16:00Z',
              },
              {
                name: 'Validate PR checklist',
                status: 'completed',
                conclusion: 'success',
                started_at: '2026-02-08T03:32:00Z', // Most recent
              },
            ],
          },
        }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owncast', 'owncast', 'abc123');

    expect(result.status).toBe('passing');
    expect(result.failingCheckNames).toEqual([]);
  });

  it('should see a failing check that sits beyond the first page of check runs', async () => {
    const passing = (i: number) => ({
      name: `check-${i}`,
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-02-07T02:02:00Z',
    });
    const listForRef = vi.fn().mockImplementation(({ page }: { page: number }) =>
      Promise.resolve({
        data: {
          check_runs:
            page === 1
              ? Array.from({ length: 100 }, (_, i) => passing(i))
              : [
                  {
                    name: 'late-failure',
                    status: 'completed',
                    conclusion: 'failure',
                    started_at: '2026-02-07T02:02:00Z',
                  },
                ],
        },
      }),
    );
    mockOctokitInstance = {
      repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus) },
      checks: { listForRef },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(listForRef).toHaveBeenCalledWith(expect.objectContaining({ per_page: 100, page: 2 }));
    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['late-failure']);
  });

  it('should report failing when the latest run of a check is a failure', async () => {
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: {
            check_runs: [
              {
                name: 'Build',
                status: 'completed',
                conclusion: 'success',
                started_at: '2026-02-07T10:00:00Z',
              },
              {
                name: 'Build',
                status: 'completed',
                conclusion: 'failure',
                started_at: '2026-02-07T12:00:00Z', // More recent failure
              },
            ],
          },
        }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['Build']);
  });

  it('should handle multiple different checks independently', async () => {
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: {
            check_runs: [
              // "Lint" failed then passed
              {
                name: 'Lint',
                status: 'completed',
                conclusion: 'failure',
                started_at: '2026-02-07T10:00:00Z',
              },
              {
                name: 'Lint',
                status: 'completed',
                conclusion: 'success',
                started_at: '2026-02-07T12:00:00Z',
              },
              // "Test" only has a passing run
              {
                name: 'Test',
                status: 'completed',
                conclusion: 'success',
                started_at: '2026-02-07T11:00:00Z',
              },
            ],
          },
        }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
    expect(result.failingCheckNames).toEqual([]);
  });

  it('should report failing when one check passes but another still fails (multi-check)', async () => {
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: {
            check_runs: [
              {
                name: 'Lint',
                status: 'completed',
                conclusion: 'success',
                started_at: '2026-02-07T12:00:00Z',
              },
              {
                name: 'Test',
                status: 'completed',
                conclusion: 'failure',
                started_at: '2026-02-07T12:00:00Z',
              },
            ],
          },
        }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['Test']);
  });
});

// Two `build` check runs in different check suites (1 and 2). The failing one
// started first, so a bare-name dedupe would discard it (#1917).
const SAME_NAME_CHECK_RUNS = [
  {
    name: 'build',
    status: 'completed',
    conclusion: 'failure',
    started_at: '2026-02-07T12:00:00Z',
    check_suite: { id: 1 },
  },
  {
    name: 'build',
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-02-07T12:01:00Z',
    check_suite: { id: 2 },
  },
];
const CANCELLED_THEN_PASSED_CHECK_RUNS = [
  { ...SAME_NAME_CHECK_RUNS[0], conclusion: 'cancelled' },
  SAME_NAME_CHECK_RUNS[1],
];

const workflowRun = (checkSuiteId: number, workflowId: number, event: string) => ({
  event,
  check_suite_id: checkSuiteId,
  workflow_id: workflowId,
});

const sameNameOctokit = (
  workflowRuns: unknown[],
  checkRuns: unknown[] = SAME_NAME_CHECK_RUNS,
): typeof mockOctokitInstance => {
  const combinedStatus = { data: { state: 'success', statuses: [] } };
  return {
    repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue(combinedStatus) },
    checks: { listForRef: vi.fn().mockResolvedValue({ data: { check_runs: checkRuns } }) },
    actions: { listWorkflowRunsForRepo: vi.fn().mockResolvedValue({ data: { workflow_runs: workflowRuns } }) },
  };
};

describe('getCIStatus same-named jobs across workflows (#1917)', () => {
  it('keeps a failing job when a same-named job in another workflow passes later', async () => {
    const octokit = sameNameOctokit([workflowRun(1, 100, 'pull_request'), workflowRun(2, 200, 'pull_request')]);

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['build']);
    expect(octokit.actions.listWorkflowRunsForRepo).toHaveBeenCalledWith(
      expect.objectContaining({ head_sha: 'abc123' }),
    );
  });

  it('drops a superseded run when the same workflow was re-triggered into a new check suite', async () => {
    const octokit = sameNameOctokit([workflowRun(1, 100, 'pull_request'), workflowRun(2, 100, 'pull_request')]);

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
  });

  it('collapses a cancelled push run and a later passing pull_request run of one workflow', async () => {
    const octokit = sameNameOctokit(
      [workflowRun(1, 100, 'push'), workflowRun(2, 100, 'pull_request')],
      CANCELLED_THEN_PASSED_CHECK_RUNS,
    );

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
  });

  it('keeps a check run whose suite has no workflow run apart from a same-named Actions job', async () => {
    // Suite 1 is missing from the workflow map (e.g. a third-party app's suite).
    const octokit = sameNameOctokit([workflowRun(2, 100, 'pull_request')]);

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['build']);
  });

  it('dedupes by name alone when no suite maps to a workflow run', async () => {
    const result = await getCIStatus(sameNameOctokit([]), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
  });

  it('falls back to name-only dedupe when the workflow-run lookup fails', async () => {
    const octokit = sameNameOctokit([]);
    octokit.actions.listWorkflowRunsForRepo.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
  });

  it('warns that dedupe fell back to job name when the lookup fails with a non-404 error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const octokit = sameNameOctokit([]);
    octokit.actions.listWorkflowRunsForRepo.mockRejectedValue(
      Object.assign(new Error('Server Error'), { status: 500 }),
    );

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('deduping check runs by job name only'));
    errorSpy.mockRestore();
  });

  it('propagates a rate limit from the workflow-run lookup', async () => {
    const octokit = sameNameOctokit([]);
    octokit.actions.listWorkflowRunsForRepo.mockRejectedValue(
      Object.assign(new Error('Too Many Requests'), { status: 429 }),
    );

    await expect(getCIStatus(octokit, 'owner', 'repo', 'abc123')).rejects.toMatchObject({ status: 429 });
  });
});

describe('PRMonitor analyzeChecklist', () => {
  beforeEach(() => {
    mockOctokitInstance = {};
  });

  it('should return false for empty body', () => {
    const result = analyzeChecklist('');
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toBeUndefined();
  });

  it('should return false for body with no checkboxes', () => {
    const result = analyzeChecklist('This PR adds a new feature.');
    expect(result.hasIncompleteChecklist).toBe(false);
  });

  it('should return false when all checkboxes are checked', () => {
    const body = '- [x] Tests added\n- [x] Docs updated\n- [x] Linted';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toEqual({ checked: 3, total: 3 });
  });

  it('should return true when some checkboxes are unchecked', () => {
    const body = '- [x] Tests added\n- [ ] Docs updated\n- [x] Linted';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(true);
    expect(result.checklistStats).toEqual({ checked: 2, total: 3 });
  });

  it('should return true when all checkboxes are unchecked', () => {
    const body = '- [ ] Tests added\n- [ ] Docs updated';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(true);
    expect(result.checklistStats).toEqual({ checked: 0, total: 2 });
  });

  it('should handle case-insensitive checked marks (- [X])', () => {
    const body = '- [X] Done\n- [ ] Not done';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(true);
    expect(result.checklistStats).toEqual({ checked: 1, total: 2 });
  });

  it('should not flag conditional checklist items as incomplete (#152)', () => {
    const body = [
      '- [x] PR title and summary are descriptive',
      '- [x] Docs updated or follow-up ticket created',
      '- [x] Tests included',
      '- [ ] PR Labeled with `release/backport` (if the PR is an urgent fix that needs to be backported)',
    ].join('\n');
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toEqual({ checked: 3, total: 3 });
  });

  it('should still flag non-conditional unchecked items alongside conditional ones (#152)', () => {
    const body = ['- [x] Tests included', '- [ ] Documentation updated', '- [ ] Changelog entry (if applicable)'].join(
      '\n',
    );
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(true);
    expect(result.checklistStats).toEqual({ checked: 1, total: 2 });
  });

  it('should handle multiple conditional patterns (#152)', () => {
    const body = [
      '- [x] Tests pass',
      '- [ ] Update CHANGELOG (if applicable)',
      '- [ ] Add migration (only if schema changes)',
      '- [ ] Backport label (if needed)',
    ].join('\n');
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toEqual({ checked: 1, total: 1 });
  });

  it('should handle "N/A" and "optional" patterns (#152)', () => {
    const body = [
      '- [x] Code review',
      '- [ ] Screenshots (N/A for backend changes)',
      '- [ ] Optional: update README',
    ].join('\n');
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toEqual({ checked: 1, total: 1 });
  });
});

describe('PRMonitor extractMaintainerActionHints', () => {
  beforeEach(() => {
    mockOctokitInstance = {};
  });

  it('should return changes_requested when reviewDecision is changes_requested', () => {
    const result = extractMaintainerActionHints(undefined, 'changes_requested');
    expect(result).toEqual(['changes_requested']);
  });

  it('should return empty array when no comment and no changes_requested', () => {
    const result = extractMaintainerActionHints(undefined, 'approved');
    expect(result).toEqual([]);
  });

  it('should detect demo_requested keywords', () => {
    const result = extractMaintainerActionHints('Can you show a screenshot of the before/after?', 'review_required');
    expect(result).toContain('demo_requested');
  });

  it('should detect tests_requested keywords', () => {
    const result = extractMaintainerActionHints('Please add test coverage for this feature', 'review_required');
    expect(result).toContain('tests_requested');
  });

  it('should detect docs_requested keywords', () => {
    const result = extractMaintainerActionHints(
      'Can you update the documentation for this API change?',
      'review_required',
    );
    expect(result).toContain('docs_requested');
  });

  it('should detect rebase_requested keywords', () => {
    const result = extractMaintainerActionHints('This branch is behind main, could you rebase?', 'review_required');
    expect(result).toContain('rebase_requested');
  });

  it('should detect multiple hints in one comment', () => {
    const result = extractMaintainerActionHints(
      'Please add test coverage and a screenshot of the changes',
      'changes_requested',
    );
    expect(result).toContain('changes_requested');
    expect(result).toContain('tests_requested');
    expect(result).toContain('demo_requested');
  });
});

describe('PRMonitor determineReviewDecision', () => {
  beforeEach(() => {
    mockOctokitInstance = {};
  });

  it('should return review_required when no reviews exist', () => {
    const result = determineReviewDecision([]);
    expect(result).toBe('review_required');
  });

  it('should return approved when latest review is APPROVED', () => {
    const result = determineReviewDecision([{ state: 'APPROVED', user: { login: 'reviewer1' } }]);
    expect(result).toBe('approved');
  });

  it('should return changes_requested when latest review is CHANGES_REQUESTED', () => {
    const result = determineReviewDecision([{ state: 'CHANGES_REQUESTED', user: { login: 'reviewer1' } }]);
    expect(result).toBe('changes_requested');
  });

  it('should use latest review per user', () => {
    const result = determineReviewDecision([
      { state: 'CHANGES_REQUESTED', user: { login: 'reviewer1' } },
      { state: 'APPROVED', user: { login: 'reviewer1' } }, // Same user, later approval
    ]);
    expect(result).toBe('approved');
  });

  it('should prioritize changes_requested over approved from different users', () => {
    const result = determineReviewDecision([
      { state: 'APPROVED', user: { login: 'reviewer1' } },
      { state: 'CHANGES_REQUESTED', user: { login: 'reviewer2' } },
    ]);
    expect(result).toBe('changes_requested');
  });

  it('should return review_required for COMMENTED-only reviews', () => {
    const result = determineReviewDecision([{ state: 'COMMENTED', user: { login: 'reviewer1' } }]);
    expect(result).toBe('review_required');
  });
});

describe('PRMonitor getLatestChangesRequestedDate', () => {
  beforeEach(() => {
    mockOctokitInstance = {};
  });

  it('should return undefined when no reviews', () => {
    const result = getLatestChangesRequestedDate([]);
    expect(result).toBeUndefined();
  });

  it('should return undefined when no CHANGES_REQUESTED reviews', () => {
    const result = getLatestChangesRequestedDate([{ state: 'APPROVED', submitted_at: '2026-02-07T10:00:00Z' }]);
    expect(result).toBeUndefined();
  });

  it('should return the date of the single CHANGES_REQUESTED review', () => {
    const result = getLatestChangesRequestedDate([
      { state: 'CHANGES_REQUESTED', submitted_at: '2026-02-07T10:00:00Z' },
    ]);
    expect(result).toBe('2026-02-07T10:00:00Z');
  });

  it('should return the latest date when multiple CHANGES_REQUESTED reviews', () => {
    const result = getLatestChangesRequestedDate([
      { state: 'CHANGES_REQUESTED', submitted_at: '2026-02-05T10:00:00Z' },
      { state: 'APPROVED', submitted_at: '2026-02-06T10:00:00Z' },
      { state: 'CHANGES_REQUESTED', submitted_at: '2026-02-08T10:00:00Z' },
    ]);
    expect(result).toBe('2026-02-08T10:00:00Z');
  });
});

describe('hasMergeConflict', () => {
  it('should return true when mergeable is false', () => {
    expect(hasMergeConflict(false, 'clean')).toBe(true);
  });

  it('should return true when mergeable_state is dirty', () => {
    expect(hasMergeConflict(null, 'dirty')).toBe(true);
  });

  it('should return false when mergeable is true and state is clean', () => {
    expect(hasMergeConflict(true, 'clean')).toBe(false);
  });

  it('should return null when mergeable is null and state is unknown', () => {
    expect(hasMergeConflict(null, 'unknown')).toBeNull();
  });
});

// #1915: mergeability GitHub has not computed yet is neither clean nor
// conflicted. Each transport re-queries once, then reuses the previous run's value.
function restPullResponse(mergeable: boolean | null, mergeableState: string) {
  return {
    data: {
      mergeable,
      id: 1,
      title: 'Test PR',
      created_at: '2026-02-01T00:00:00Z',
      updated_at: '2026-02-07T00:00:00Z',
      head: { sha: 'abc123' },
      mergeable_state: mergeableState,
      body: '',
    },
  };
}

function fetchWith(octokit: unknown, state: object = {}) {
  vi.mocked(getStateManager).mockReturnValue(
    makeStateManagerMock({ state, config: { excludeRepos: [], excludeOrgs: [] } }),
  );
  vi.mocked(getOctokit).mockReturnValueOnce(octokit as any);
  const monitor = new PRMonitor('fake-token');
  return monitor.fetchUserOpenPRs();
}

describe('fetchUserOpenPRs with unknown mergeability', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';
  const conflictedLastRun = { lastDigest: { openPRs: [makeFetchedPR({ url: prUrl, hasMergeConflict: true })] } as any };
  const search = () => ({
    issuesAndPullRequests: vi.fn().mockResolvedValue({
      data: { total_count: 1, items: [{ html_url: prUrl, pull_request: { html_url: prUrl } }] },
    }),
  });
  const restMocks = (get: ReturnType<typeof vi.fn>) => ({
    search: search(),
    pulls: {
      get,
      listReviews: vi.fn().mockResolvedValue({ data: [] }),
      listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
    },
    issues: { listComments: vi.fn().mockResolvedValue({ data: [] }) },
    repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue({ data: { state: 'success', statuses: [] } }) },
    checks: { listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }) },
  });

  const graphqlNode = (mergeable: string) => ({
    pr0: {
      pullRequest: {
        mergeable,
        databaseId: 1,
        number: 1,
        title: 'Test PR',
        url: prUrl,
        body: '',
        createdAt: '2026-02-01T00:00:00Z',
        updatedAt: '2026-02-07T00:00:00Z',
        comments: { totalCount: 0, nodes: [] },
        reviews: { totalCount: 0, nodes: [] },
        reviewThreads: { totalCount: 0, nodes: [] },
        forcePushes: { pageInfo: { hasPreviousPage: false }, nodes: [] },
        commits: { nodes: [] },
      },
    },
  });

  it('REST: re-queries once and reports the conflict the second answer reveals', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(restPullResponse(null, 'unknown'))
      .mockResolvedValue(restPullResponse(false, 'dirty'));

    const { prs } = await fetchWith(restMocks(get));

    expect(get).toHaveBeenCalledTimes(2);
    expect(prs[0].hasMergeConflict).toBe(true);
    expect(prs[0].status).toBe('needs_addressing');
    expect(prs[0].actionReason).toBe('merge_conflict');
  });

  it("REST: still unknown after the re-query reuses the previous run's conflict", async () => {
    const get = vi.fn().mockResolvedValue(restPullResponse(null, 'unknown'));

    const { prs } = await fetchWith(restMocks(get), conflictedLastRun);

    expect(get).toHaveBeenCalledTimes(2);
    expect(prs[0].hasMergeConflict).toBe(true);
    expect(prs[0].actionReason).toBe('merge_conflict');
  });

  it('REST: still unknown with no previous run is not a conflict', async () => {
    const get = vi.fn().mockResolvedValue(restPullResponse(null, 'unknown'));

    const { prs } = await fetchWith(restMocks(get));

    expect(prs[0].hasMergeConflict).toBe(false);
  });

  it('REST: a rate limit on the re-query fails the PR instead of guessing', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(restPullResponse(null, 'unknown'))
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }));

    const { prs, failures } = await fetchWith(restMocks(get), conflictedLastRun);

    expect(prs).toEqual([]);
    expect(failures).toEqual([{ prUrl, error: 'rate limited' }]);
  });

  it("REST: any other re-query failure keeps the PR and reuses the previous run's conflict", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce(restPullResponse(null, 'unknown'))
      .mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { status: 502 }));

    const { prs, failures } = await fetchWith(restMocks(get), conflictedLastRun);

    expect(failures).toEqual([]);
    expect(prs).toHaveLength(1);
    expect(prs[0].hasMergeConflict).toBe(true);
  });

  it("GraphQL: still UNKNOWN after the re-query reuses the previous run's conflict", async () => {
    const graphql = vi.fn().mockResolvedValue(graphqlNode('UNKNOWN'));

    const { prs } = await fetchWith({ graphql, search: search() }, conflictedLastRun);

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(prs[0].hasMergeConflict).toBe(true);
    expect(prs[0].status).toBe('needs_addressing');
    expect(prs[0].actionReason).toBe('merge_conflict');
  });

  it('GraphQL: a fresh MERGEABLE answer wins over a previous conflict', async () => {
    const graphql = vi.fn().mockResolvedValue(graphqlNode('MERGEABLE'));

    const { prs } = await fetchWith({ graphql, search: search() }, conflictedLastRun);

    expect(prs[0].hasMergeConflict).toBe(false);
  });
});

describe('PRMonitor checkUnrespondedComments', () => {
  beforeEach(() => {
    mockOctokitInstance = {};
  });

  it('should return false when no comments or reviews', () => {
    const result = checkUnrespondedComments([], [], [], 'testuser');
    expect(result.hasUnrespondedComment).toBe(false);
    expect(result.lastMaintainerComment).toBeUndefined();
  });

  it('should return false when only user comments exist', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My comment', created_at: '2026-02-07T10:00:00Z' }],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should return true when maintainer commented after user', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' },
        { user: { login: 'maintainer' }, body: 'Please fix X', created_at: '2026-02-07T12:00:00Z' },
      ],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('maintainer');
  });

  it('should return false when user replied after maintainer', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'maintainer' }, body: 'Please fix X', created_at: '2026-02-07T10:00:00Z' },
        { user: { login: 'testuser' }, body: 'Fixed', created_at: '2026-02-07T12:00:00Z' },
      ],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should skip bot comments with [bot] suffix', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' },
        { user: { login: 'dependabot[bot]' }, body: 'Dependency update', created_at: '2026-02-07T12:00:00Z' },
      ],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should skip known bot accounts without [bot] suffix', () => {
    const knownBots = ['CLAassistant', 'codecov-commenter', 'changeset-bot', 'netlify', 'sonarcloud'];
    for (const bot of knownBots) {
      const result = checkUnrespondedComments(
        [
          { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' },
          { user: { login: bot }, body: 'Automated check passed', created_at: '2026-02-07T12:00:00Z' },
        ],
        [],
        [],
        'testuser',
      );
      expect(result.hasUnrespondedComment).toBe(false);
    }
  });

  it('should still flag non-bot maintainer comments when bot comments also exist', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' },
        { user: { login: 'CLAassistant' }, body: 'CLA signed', created_at: '2026-02-07T11:00:00Z' },
        { user: { login: 'maintainer' }, body: 'Please add tests', created_at: '2026-02-07T12:00:00Z' },
      ],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('maintainer');
  });

  it('should skip comments from deleted accounts (null user)', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' },
        { user: null, body: 'Ghost comment', created_at: '2026-02-07T12:00:00Z' },
      ],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should include review comments with body text in timeline', () => {
    const result = checkUnrespondedComments(
      [],
      [{ user: { login: 'maintainer' }, body: 'Needs changes here', submitted_at: '2026-02-07T12:00:00Z' }],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('maintainer');
  });

  it('should skip reviews with empty body', () => {
    const result = checkUnrespondedComments(
      [],
      [{ user: { login: 'maintainer' }, body: '', submitted_at: '2026-02-07T12:00:00Z' }],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should truncate long comment bodies to 200 chars', () => {
    const longBody = 'x'.repeat(300);
    const result = checkUnrespondedComments(
      [{ user: { login: 'maintainer' }, body: longBody, created_at: '2026-02-07T12:00:00Z' }],
      [],
      [],
      'testuser',
    );
    expect(result.lastMaintainerComment?.body.length).toBeLessThanOrEqual(203); // 200 + "..."
  });

  it('should be case-insensitive for username matching', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'TestUser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' },
        { user: { login: 'maintainer' }, body: 'Fix this', created_at: '2026-02-07T12:00:00Z' },
      ],
      [],
      [],
      'testuser', // lowercase
    );
    expect(result.hasUnrespondedComment).toBe(true);
  });
});

describe('PRMonitor getCIStatus auth-gate filtering', () => {
  it('should filter out Vercel authorization-gate statuses', async () => {
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue({
          data: {
            state: 'failure',
            statuses: [
              {
                state: 'failure',
                description: 'Authorization required to deploy',
                context: 'Vercel',
              },
            ],
          },
        }),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: { check_runs: [] },
        }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
    expect(result.failingCheckNames).toEqual([]);
  });

  it('should still report real failures alongside auth gates', async () => {
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue({
          data: {
            state: 'failure',
            statuses: [
              {
                state: 'failure',
                description: 'Authorization required to deploy',
                context: 'Vercel',
              },
              {
                state: 'failure',
                description: 'The Travis CI build failed',
                context: 'travis-ci',
              },
            ],
          },
        }),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: { check_runs: [] },
        }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['travis-ci']);
  });

  it('should treat all-auth-gate statuses as success', async () => {
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue({
          data: {
            state: 'failure',
            statuses: [
              {
                state: 'failure',
                description: 'Please authorize this app',
                context: 'Vercel',
              },
              {
                state: 'failure',
                description: 'Authorization required',
                context: 'Netlify',
              },
            ],
          },
        }),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({
          data: { check_runs: [] },
        }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
    expect(result.failingCheckNames).toEqual([]);
  });

  it('should return unknown on 404 error', async () => {
    mockOctokitInstance = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockRejectedValue({ status: 404 }),
      },
      checks: {
        listForRef: vi.fn().mockRejectedValue({ status: 404 }),
      },
    };

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('unknown');
    expect(result.failingCheckNames).toEqual([]);
  });

  it('should return unknown when sha is empty', async () => {
    mockOctokitInstance = {};

    const result = await getCIStatus(mockOctokitInstance, 'owner', 'repo', '');

    expect(result.status).toBe('unknown');
    expect(result.failingCheckNames).toEqual([]);
  });
});

describe('PRMonitor generateDigest', () => {
  function makeDigestPR(overrides: Parameters<typeof makeFetchedPR>[0] = {}) {
    return makeFetchedPR({ reviewDecision: 'review_required', ...overrides });
  }

  beforeEach(() => {
    mockOctokitInstance = {};
    // Override the mock to include getStats
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        stats: { mergedPRs: 5, closedPRs: 2, mergeRate: '71.4', totalTracked: 7 },
      }),
    );
  });

  it('should categorize PRs by status', () => {
    const prs = [
      makeDigestPR({ status: 'needs_addressing', actionReason: 'needs_response', number: 1 }),
      makeDigestPR({ status: 'needs_addressing', actionReason: 'failing_ci', number: 2 }),
      makeDigestPR({ status: 'waiting_on_maintainer', waitReason: 'pending_review', number: 3 }),
      makeDigestPR({ status: 'waiting_on_maintainer', waitReason: 'pending_merge', number: 4 }),
      makeDigestPR({ status: 'needs_addressing', actionReason: 'merge_conflict', number: 5 }),
    ];

    const monitor = new PRMonitor('fake-token');
    const digest = monitor.generateDigest(prs);

    expect(digest.needsAddressingPRs.map((p) => p.number)).toEqual([1, 2, 5]);
    expect(digest.waitingOnMaintainerPRs.map((p) => p.number)).toEqual([3, 4]);
  });

  it('should calculate totalNeedingAttention correctly', () => {
    const prs = [
      makeDigestPR({ status: 'needs_addressing', actionReason: 'needs_response', number: 1 }),
      makeDigestPR({ status: 'needs_addressing', actionReason: 'needs_changes', number: 2 }),
      makeDigestPR({ status: 'needs_addressing', actionReason: 'failing_ci', number: 3 }),
      makeDigestPR({ status: 'needs_addressing', actionReason: 'merge_conflict', number: 4 }),
      // These should NOT count toward totalNeedingAttention
      makeDigestPR({ status: 'waiting_on_maintainer', waitReason: 'pending_review', number: 5 }),
      makeDigestPR({ status: 'waiting_on_maintainer', waitReason: 'pending_merge', number: 6 }),
    ];

    const monitor = new PRMonitor('fake-token');
    const digest = monitor.generateDigest(prs);

    expect(digest.summary.totalNeedingAttention).toBe(4);
    expect(digest.summary.totalActivePRs).toBe(6);
  });

  it('should handle empty PR list', () => {
    const monitor = new PRMonitor('fake-token');
    const digest = monitor.generateDigest([]);

    expect(digest.openPRs).toEqual([]);
    expect(digest.needsAddressingPRs).toEqual([]);
    expect(digest.waitingOnMaintainerPRs).toEqual([]);
    expect(digest.summary.totalActivePRs).toBe(0);
    expect(digest.summary.totalNeedingAttention).toBe(0);
    expect(digest.summary.totalMergedAllTime).toBe(5);
    expect(digest.summary.mergeRate).toBe(71.4);
  });

  it('should include recentlyClosedPRs', () => {
    const closedPRs: import('./types.js').ClosedPR[] = [
      {
        url: 'https://github.com/owner/repo/pull/100',
        repo: 'owner/repo',
        number: 100,
        title: 'Closed PR 1',
        closedAt: '2026-02-06T00:00:00Z',
      },
      {
        url: 'https://github.com/owner/repo/pull/101',
        repo: 'owner/repo',
        number: 101,
        title: 'Closed PR 2',
        closedAt: '2026-02-05T00:00:00Z',
      },
    ];

    const monitor = new PRMonitor('fake-token');
    const digest = monitor.generateDigest([], closedPRs);

    expect(digest.recentlyClosedPRs).toHaveLength(2);
    expect(digest.recentlyClosedPRs[0].number).toBe(100);
    expect(digest.recentlyClosedPRs[1].number).toBe(101);
  });

  it('should include recentlyMergedPRs', () => {
    const mergedPRs: import('./types.js').MergedPR[] = [
      {
        url: 'https://github.com/owner/repo/pull/200',
        repo: 'owner/repo',
        number: 200,
        title: 'Merged PR 1',
        mergedAt: '2026-02-06T00:00:00Z',
      },
      {
        url: 'https://github.com/owner/repo/pull/201',
        repo: 'owner/repo',
        number: 201,
        title: 'Merged PR 2',
        mergedAt: '2026-02-05T00:00:00Z',
      },
    ];

    const monitor = new PRMonitor('fake-token');
    const digest = monitor.generateDigest([], [], mergedPRs);

    expect(digest.recentlyMergedPRs).toHaveLength(2);
    expect(digest.recentlyMergedPRs[0].number).toBe(200);
    expect(digest.recentlyMergedPRs[1].number).toBe(201);
  });

  it('should default recentlyMergedPRs to empty array', () => {
    const monitor = new PRMonitor('fake-token');
    const digest = monitor.generateDigest([]);

    expect(digest.recentlyMergedPRs).toEqual([]);
  });
});

/** Recent-PR fetches filter on a live window, so these must stay near now. */
const isoDaysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
const RECENT_MERGED_AT = isoDaysAgo(2);
const RECENT_MERGED_AT_EARLIER = isoDaysAgo(3);
const RECENT_CLOSED_AT = isoDaysAgo(3);

describe('PRMonitor fetchRecentlyMergedPRs', () => {
  beforeEach(() => {
    mockOctokitInstance = {};
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: {},
      }),
    );
  });

  it('should fetch and return recently merged PRs', async () => {
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            items: [
              {
                html_url: 'https://github.com/owner/repo/pull/42',
                title: 'Fix the thing',
                pull_request: { merged_at: RECENT_MERGED_AT },
                closed_at: RECENT_MERGED_AT,
              },
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRecentlyMergedPRs();

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      url: 'https://github.com/owner/repo/pull/42',
      repo: 'owner/repo',
      number: 42,
      title: 'Fix the thing',
      mergedAt: RECENT_MERGED_AT,
    });
  });

  it('should skip PRs to own repos', async () => {
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            items: [
              {
                html_url: 'https://github.com/testuser/my-repo/pull/1',
                title: 'Self PR',
                pull_request: { merged_at: RECENT_MERGED_AT },
                closed_at: RECENT_MERGED_AT,
              },
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRecentlyMergedPRs();

    expect(result).toHaveLength(0);
  });

  it('should include PRs from excluded repos in merged results (#591)', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: ['excluded/repo'] },
      }),
    );
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            items: [
              {
                html_url: 'https://github.com/excluded/repo/pull/1',
                title: 'Excluded repo PR',
                pull_request: { merged_at: RECENT_MERGED_AT },
                closed_at: RECENT_MERGED_AT,
              },
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRecentlyMergedPRs();

    // excludeRepos only affects issue discovery, not PR tracking
    expect(result).toHaveLength(1);
  });

  it('should return empty array when no username configured', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: '' },
      }),
    );

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRecentlyMergedPRs();

    expect(result).toEqual([]);
  });

  it('should use merged_at from pull_request field', async () => {
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            items: [
              {
                html_url: 'https://github.com/owner/repo/pull/10',
                title: 'PR with merged_at',
                pull_request: { merged_at: RECENT_MERGED_AT_EARLIER },
                closed_at: RECENT_CLOSED_AT,
              },
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRecentlyMergedPRs();

    expect(result[0].mergedAt).toBe(RECENT_MERGED_AT_EARLIER);
  });

  it('should fall back to closed_at when merged_at is absent', async () => {
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            items: [
              {
                html_url: 'https://github.com/owner/repo/pull/10',
                title: 'PR without merged_at',
                pull_request: {},
                closed_at: RECENT_CLOSED_AT,
              },
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRecentlyMergedPRs();

    expect(result[0].mergedAt).toBe(RECENT_CLOSED_AT);
  });
});

describe('isAcknowledgmentComment (Issue #69)', () => {
  it('should detect "thanks" as acknowledgment', () => {
    expect(isAcknowledgmentComment('thanks')).toBe(true);
  });

  it('should detect "Thank you!" as acknowledgment', () => {
    expect(isAcknowledgmentComment('Thank you!')).toBe(true);
  });

  it('should detect "LGTM" as acknowledgment', () => {
    expect(isAcknowledgmentComment('LGTM')).toBe(true);
  });

  it('should detect "Looks good, will review soon" as acknowledgment', () => {
    expect(isAcknowledgmentComment('Looks good, will review soon')).toBe(true);
  });

  it('should detect "we\'ll get to this shortly" as acknowledgment', () => {
    expect(isAcknowledgmentComment("we'll get to this shortly")).toBe(true);
  });

  it('should detect "noted" as acknowledgment', () => {
    expect(isAcknowledgmentComment('noted')).toBe(true);
  });

  it('should NOT detect actionable comment as acknowledgment', () => {
    expect(isAcknowledgmentComment('Please fix linting errors')).toBe(false);
  });

  it('should NOT detect empty string as acknowledgment', () => {
    expect(isAcknowledgmentComment('')).toBe(false);
  });

  it('should NOT detect comment with question mark as acknowledgment', () => {
    expect(isAcknowledgmentComment('Thanks, can you add tests?')).toBe(false);
  });

  it('should NOT detect long comment with keyword as acknowledgment', () => {
    const longComment = 'Thanks for this PR! ' + 'x'.repeat(100);
    expect(isAcknowledgmentComment(longComment)).toBe(false);
  });

  it('should not trigger hasUnrespondedComment for acknowledgment comments', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR description', created_at: '2026-02-07T10:00:00Z' },
        { user: { login: 'maintainer' }, body: 'Thanks, will review soon', created_at: '2026-02-07T12:00:00Z' },
      ],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
    expect(result.lastMaintainerComment).toBeUndefined();
  });

  it('should still trigger hasUnrespondedComment for actionable comment after acknowledgment', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' },
        { user: { login: 'maintainer' }, body: 'Thanks, will look at this', created_at: '2026-02-07T11:00:00Z' },
        {
          user: { login: 'maintainer' },
          body: 'Please fix the linting errors in src/main.ts',
          created_at: '2026-02-07T12:00:00Z',
        },
      ],
      [],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('maintainer');
  });

  it('should detect inline-only COMMENTED reviews as unresponded (#151)', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' }],
      [
        // Review with inline comments only (no top-level body)
        { user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'COMMENTED' },
      ],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('reviewer');
  });

  it('should skip reviews with null/undefined state and no body (#151)', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' }],
      [{ user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z' }],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should include CHANGES_REQUESTED reviews with empty body as actionable (#431)', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' }],
      [{ user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'CHANGES_REQUESTED' }],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('reviewer');
  });

  it('should resolve inline comment body for CHANGES_REQUESTED reviews (#431)', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' }],
      [
        {
          user: { login: 'reviewer' },
          body: '',
          submitted_at: '2026-02-07T12:00:00Z',
          state: 'CHANGES_REQUESTED',
          id: 100,
        },
      ],
      [
        {
          id: 1,
          user: { login: 'reviewer' },
          body: 'Fix this method',
          created_at: '2026-02-07T12:00:00Z',
          pull_request_review_id: 100,
        },
      ],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.body).toBe('Fix this method');
  });

  it('should ignore user own COMMENTED reviews (#151)', () => {
    const result = checkUnrespondedComments(
      [],
      [
        // User's own inline review — should not trigger needs_response
        { user: { login: 'testuser' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'COMMENTED' },
      ],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should ignore user own CHANGES_REQUESTED reviews (#431)', () => {
    const result = checkUnrespondedComments(
      [],
      [
        // User's own CHANGES_REQUESTED review — should not trigger needs_response
        // (GitHub normally prevents this, but defense-in-depth)
        { user: { login: 'testuser' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'CHANGES_REQUESTED' },
      ],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should use synthetic body for inline-only COMMENTED reviews (#151)', () => {
    const result = checkUnrespondedComments(
      [],
      [{ user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'COMMENTED' }],
      [],
      'testuser',
    );
    expect(result.lastMaintainerComment?.body).toBe('(posted inline review comments)');
  });

  it('should use specific synthetic body for inline-only CHANGES_REQUESTED reviews (#431)', () => {
    const result = checkUnrespondedComments(
      [],
      [{ user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'CHANGES_REQUESTED' }],
      [],
      'testuser',
    );
    expect(result.lastMaintainerComment?.body).toBe('(requested changes via inline review comments)');
  });

  it('should still skip APPROVED reviews with no body (#151)', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-07T10:00:00Z' }],
      [{ user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'APPROVED' }],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should detect new inline review after commit as needs_response (#151)', () => {
    // Scenario: maintainer comments → user pushes commit → different reviewer posts inline review
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-13T00:00:00Z' },
        { user: { login: 'fregante' }, body: 'Please fix X', created_at: '2026-02-13T00:37:25Z' },
      ],
      [
        // Inline-only review posted after the user's commit
        { user: { login: 'SunsetTechuila' }, body: '', submitted_at: '2026-02-14T05:14:49Z', state: 'COMMENTED' },
      ],
      [],
      'testuser',
    );
    expect(result.hasUnrespondedComment).toBe(true);
    // The most recent maintainer comment should be the inline review, not the older comment
    expect(result.lastMaintainerComment?.author).toBe('SunsetTechuila');
    expect(result.lastMaintainerComment?.createdAt).toBe('2026-02-14T05:14:49Z');
  });
});

describe('computeDisplayLabel (#79)', () => {
  function makePR(overrides: Parameters<typeof makeFetchedPR>[0] = {}) {
    return makeFetchedPR({ displayLabel: '', displayDescription: '', reviewDecision: 'review_required', ...overrides });
  }

  it('should return [Waiting on Maintainer] for pending_review', () => {
    const { displayLabel, displayDescription } = computeDisplayLabel(
      makePR({ status: 'waiting_on_maintainer', waitReason: 'pending_review' }),
    );
    expect(displayLabel).toBe('[Waiting on Maintainer]');
    expect(displayDescription).toBe('Awaiting review');
  });

  it('should return [Needs Response] with author for needs_response', () => {
    const { displayLabel, displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'needs_response',
        lastMaintainerComment: { author: 'johndoe', body: 'Please fix', createdAt: '2026-02-07T10:00:00Z' },
      }),
    );
    expect(displayLabel).toBe('[Needs Response]');
    expect(displayDescription).toBe('@johndoe commented');
  });

  it('should return fallback description for needs_response without comment', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({ status: 'needs_addressing', actionReason: 'needs_response' }),
    );
    expect(displayDescription).toBe('Maintainer awaiting response');
  });

  it('should return [CI Failing] with actionable check count', () => {
    const { displayLabel, displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'failing_ci',
        failingCheckNames: ['Build', 'Lint', 'Vercel Deploy'],
        classifiedChecks: [
          { name: 'Build', category: 'actionable' },
          { name: 'Lint', category: 'actionable' },
          { name: 'Vercel Deploy', category: 'fork_limitation' },
        ],
      }),
    );
    expect(displayLabel).toBe('[CI Failing]');
    expect(displayDescription).toBe('2 checks failed: Build, Lint');
  });

  it('should return singular form for exactly 1 actionable check', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'failing_ci',
        failingCheckNames: ['Build'],
        classifiedChecks: [{ name: 'Build', category: 'actionable' }],
      }),
    );
    expect(displayDescription).toBe('1 check failed: Build');
  });

  it('should fall back to failingCheckNames count when all checks are non-actionable', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'failing_ci',
        failingCheckNames: ['Vercel Deploy', 'Netlify Build'],
        classifiedChecks: [
          { name: 'Vercel Deploy', category: 'fork_limitation' },
          { name: 'Netlify Build', category: 'fork_limitation' },
        ],
      }),
    );
    expect(displayDescription).toBe('2 checks failed');
  });

  it('should indicate infrastructure failures when all checks are infrastructure (#145)', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'failing_ci',
        failingCheckNames: ['Build', 'Lint'],
        classifiedChecks: [
          { name: 'Build', category: 'infrastructure', conclusion: 'cancelled' },
          { name: 'Lint', category: 'infrastructure', conclusion: 'timed_out' },
        ],
      }),
    );
    expect(displayDescription).toBe('2 checks cancelled/timed out (infrastructure)');
  });

  it('should indicate single infrastructure failure (#145)', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'failing_ci',
        failingCheckNames: ['Build'],
        classifiedChecks: [{ name: 'Build', category: 'infrastructure', conclusion: 'cancelled' }],
      }),
    );
    expect(displayDescription).toBe('1 check cancelled/timed out (infrastructure)');
  });

  it('should return generic description when no classified checks', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'failing_ci',
        failingCheckNames: [],
        classifiedChecks: [],
      }),
    );
    expect(displayDescription).toBe('One or more CI checks are failing');
  });

  it('should return [Merge Conflict] for merge_conflict', () => {
    const { displayLabel } = computeDisplayLabel(
      makePR({ status: 'needs_addressing', actionReason: 'merge_conflict' }),
    );
    expect(displayLabel).toBe('[Merge Conflict]');
  });

  it('should return [Incomplete Checklist] with stats', () => {
    const { displayLabel, displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'incomplete_checklist',
        checklistStats: { checked: 2, total: 5 },
      }),
    );
    expect(displayLabel).toBe('[Incomplete Checklist]');
    expect(displayDescription).toBe('2/5 items checked');
  });

  it('should return fallback for incomplete_checklist without stats', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'incomplete_checklist',
      }),
    );
    expect(displayDescription).toBe('PR body has unchecked required checkboxes');
  });

  it('should return [Missing Files] with file list', () => {
    const { displayLabel, displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'missing_required_files',
        missingRequiredFiles: ['CHANGELOG.md', 'LICENSE'],
      }),
    );
    expect(displayLabel).toBe('[Missing Files]');
    expect(displayDescription).toBe('Missing: CHANGELOG.md, LICENSE');
  });

  it('should return fallback for missing_required_files without file list', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'needs_addressing',
        actionReason: 'missing_required_files',
      }),
    );
    expect(displayDescription).toBe('Required files are missing');
  });

  it('should return [Waiting on Maintainer] with changes_addressed and author', () => {
    const { displayLabel, displayDescription } = computeDisplayLabel(
      makePR({
        status: 'waiting_on_maintainer',
        waitReason: 'changes_addressed',
        hasUnrespondedComment: true,
        lastMaintainerComment: { author: 'reviewer', body: 'Changes needed', createdAt: '2026-02-07T10:00:00Z' },
      }),
    );
    expect(displayLabel).toBe('[Waiting on Maintainer]');
    expect(displayDescription).toContain('@reviewer');
  });

  it('should return fallback for changes_addressed without comment', () => {
    const { displayDescription } = computeDisplayLabel(
      makePR({
        status: 'waiting_on_maintainer',
        waitReason: 'changes_addressed',
      }),
    );
    expect(displayDescription).toBe('Changes addressed — awaiting re-review');
  });

  it('should return [Waiting on Maintainer] for pending_merge', () => {
    const { displayLabel, displayDescription } = computeDisplayLabel(
      makePR({ status: 'waiting_on_maintainer', waitReason: 'pending_merge' }),
    );
    expect(displayLabel).toBe('[Waiting on Maintainer]');
    expect(displayDescription).toBe('Approved and CI passes — waiting for merge');
  });

  it('should return [Needs Changes] for needs_changes actionReason', () => {
    const { displayLabel } = computeDisplayLabel(makePR({ status: 'needs_addressing', actionReason: 'needs_changes' }));
    expect(displayLabel).toBe('[Needs Changes]');
  });

  it('should have an entry for every FetchedPRStatus', () => {
    // Ensure no status is missed — if a new status is added, this test will catch it
    const allStatuses: import('./types.js').FetchedPRStatus[] = ['needs_addressing', 'waiting_on_maintainer'];
    for (const status of allStatuses) {
      const result = computeDisplayLabel(makePR({ status }));
      expect(result.displayLabel).toBeTruthy();
      expect(result.displayDescription).toBeTruthy();
    }
  });

  it('should return fallback for needs_addressing without reason', () => {
    const pr = makePR({ status: 'needs_addressing', actionReason: undefined });
    const result = computeDisplayLabel(pr);
    expect(result.displayLabel).toBe('[Needs Addressing]');
    expect(result.displayDescription).toBe('Action required');
  });
});

describe('classifyCICheck (#81)', () => {
  it('should classify unknown check names as actionable', () => {
    expect(classifyCICheck('Build')).toBe('actionable');
    expect(classifyCICheck('Tests')).toBe('actionable');
    expect(classifyCICheck('Lint')).toBe('actionable');
    expect(classifyCICheck('CI / test (ubuntu-latest)')).toBe('actionable');
  });

  it('should classify Vercel as fork_limitation', () => {
    expect(classifyCICheck('Vercel')).toBe('fork_limitation');
    expect(classifyCICheck('Vercel Deploy')).toBe('fork_limitation');
    expect(classifyCICheck('vercel — Preview')).toBe('fork_limitation');
  });

  it('should classify Netlify as fork_limitation', () => {
    expect(classifyCICheck('Netlify')).toBe('fork_limitation');
    expect(classifyCICheck('netlify/build')).toBe('fork_limitation');
  });

  it('should classify deploy preview checks as fork_limitation', () => {
    expect(classifyCICheck('Deploy Preview')).toBe('fork_limitation');
    expect(classifyCICheck('preview deploy')).toBe('fork_limitation');
  });

  it('should classify storybook checks as fork_limitation', () => {
    expect(classifyCICheck('deploy-storybook')).toBe('fork_limitation');
    expect(classifyCICheck('Storybook')).toBe('fork_limitation');
  });

  it('should classify standalone deploy/preview as actionable', () => {
    expect(classifyCICheck('Preview')).toBe('actionable');
    expect(classifyCICheck('Deploy validation')).toBe('actionable');
  });

  it('should classify Chromatic as fork_limitation', () => {
    expect(classifyCICheck('Chromatic - Visual Tests')).toBe('fork_limitation');
  });

  it('should classify Cloudflare Pages as fork_limitation', () => {
    expect(classifyCICheck('Cloudflare Pages')).toBe('fork_limitation');
  });

  it('should classify Percy as fork_limitation', () => {
    expect(classifyCICheck('Percy')).toBe('fork_limitation');
    expect(classifyCICheck('percy/finalize')).toBe('fork_limitation');
  });

  it('should classify CLA checks as actionable (#2193)', () => {
    expect(classifyCICheck('license/cla')).toBe('actionable');
    expect(classifyCICheck('CLA Check')).toBe('actionable');
  });

  it('should classify authorization checks as auth_gate', () => {
    expect(classifyCICheck('Authorization Check')).toBe('auth_gate');
    expect(classifyCICheck('Authorize')).toBe('auth_gate');
  });

  it('should use description for classification when name is generic', () => {
    expect(classifyCICheck('status-check', 'Authorization required to deploy')).toBe('auth_gate');
    expect(classifyCICheck('some-check', 'Vercel deployment pending')).toBe('fork_limitation');
  });

  it('should prioritize auth_gate over fork_limitation when both match', () => {
    // "Vercel" matches fork_limitation, "approval" matches auth_gate — auth_gate wins
    expect(classifyCICheck('Vercel approval check')).toBe('auth_gate');
  });

  it('should classify cancelled jobs as infrastructure (#145)', () => {
    expect(classifyCICheck('pytest on macOS', undefined, 'cancelled')).toBe('infrastructure');
    expect(classifyCICheck('Build', undefined, 'cancelled')).toBe('infrastructure');
  });

  it('should classify timed_out jobs as infrastructure (#145)', () => {
    expect(classifyCICheck('CI / test (ubuntu-latest)', undefined, 'timed_out')).toBe('infrastructure');
  });

  it('should classify infrastructure-related check names (#145)', () => {
    expect(classifyCICheck('Install OS dependencies')).toBe('infrastructure');
    expect(classifyCICheck('Runner setup failed')).toBe('infrastructure');
    expect(classifyCICheck('Service unavailable')).toBe('infrastructure');
  });

  it('should not false-positive on legitimate check names containing runner/timeout/hang (#145)', () => {
    expect(classifyCICheck('Test runner')).toBe('actionable');
    expect(classifyCICheck('Jest runner')).toBe('actionable');
    expect(classifyCICheck('API timeout handling tests')).toBe('actionable');
    expect(classifyCICheck('Connection timeout tests')).toBe('actionable');
    expect(classifyCICheck('Hang detection tests')).toBe('actionable');
  });

  it('should not false-positive on check names containing setup/install substrings (#145)', () => {
    expect(classifyCICheck('Setup test to fail gracefully')).toBe('actionable');
    expect(classifyCICheck('Setup failover tests')).toBe('actionable');
    expect(classifyCICheck('Install deprecated packages')).toBe('actionable');
  });

  it('should correctly match tightened infrastructure patterns (#145)', () => {
    expect(classifyCICheck('Install dependencies')).toBe('infrastructure');
    expect(classifyCICheck('Install OS dependencies')).toBe('infrastructure');
    expect(classifyCICheck('Install deps')).toBe('infrastructure');
    expect(classifyCICheck('Setup failed')).toBe('infrastructure');
    expect(classifyCICheck('Setup failure')).toBe('infrastructure');
  });

  it('should prioritize conclusion over name patterns (#145)', () => {
    // Even if name looks actionable, cancelled conclusion means infrastructure
    expect(classifyCICheck('Tests', undefined, 'cancelled')).toBe('infrastructure');
    // But a failed conclusion with actionable name stays actionable
    expect(classifyCICheck('Tests', undefined, 'failure')).toBe('actionable');
  });
});

describe('classifyFailingChecks (#81, #145)', () => {
  it('should return empty array for no checks', () => {
    expect(classifyFailingChecks([])).toEqual([]);
  });

  it('should classify mixed checks correctly', () => {
    const result = classifyFailingChecks([
      { name: 'Build' },
      { name: 'Vercel Deploy' },
      { name: 'license/cla' },
      { name: 'Tests' },
    ]);
    expect(result).toEqual([
      { name: 'Build', category: 'actionable', conclusion: undefined },
      { name: 'Vercel Deploy', category: 'fork_limitation', conclusion: undefined },
      { name: 'license/cla', category: 'actionable', conclusion: undefined, hint: 'sign the CLA' },
      { name: 'Tests', category: 'actionable', conclusion: undefined },
    ]);
  });

  it('should use conclusion data for classification (#145)', () => {
    const result = classifyFailingChecks([
      { name: 'Build', conclusion: 'cancelled' },
      { name: 'Tests', conclusion: 'failure' },
    ]);
    expect(result).toEqual([
      { name: 'Build', category: 'infrastructure', conclusion: 'cancelled' },
      { name: 'Tests', category: 'actionable', conclusion: 'failure' },
    ]);
  });

  it('should preserve order of input checks', () => {
    const result = classifyFailingChecks([{ name: 'Vercel' }, { name: 'Build' }]);
    expect(result[0].name).toBe('Vercel');
    expect(result[1].name).toBe('Build');
  });
});

describe('isConditionalChecklistItem (#152)', () => {
  it('should detect "(if ...)" pattern', () => {
    expect(isConditionalChecklistItem('- [ ] PR Labeled with `release/backport` (if the PR is an urgent fix)')).toBe(
      true,
    );
  });

  it('should detect "if applicable"', () => {
    expect(isConditionalChecklistItem('- [ ] Update CHANGELOG (if applicable)')).toBe(true);
    expect(isConditionalChecklistItem('- [ ] Changelog entry if applicable')).toBe(true);
  });

  it('should detect "if needed" and "if necessary"', () => {
    expect(isConditionalChecklistItem('- [ ] Add migration if needed')).toBe(true);
    expect(isConditionalChecklistItem('- [ ] Update docs if necessary')).toBe(true);
  });

  it('should detect "only if"', () => {
    expect(isConditionalChecklistItem('- [ ] Add migration only if schema changes')).toBe(true);
  });

  it('should detect "N/A" and "not applicable"', () => {
    expect(isConditionalChecklistItem('- [ ] Screenshots (N/A for backend changes)')).toBe(true);
    expect(isConditionalChecklistItem('- [ ] Demo - not applicable')).toBe(true);
  });

  it('should detect "optional" in parentheses or at start of item', () => {
    expect(isConditionalChecklistItem('- [ ] Optional: update README')).toBe(true);
    expect(isConditionalChecklistItem('- [ ] Screenshots (optional)')).toBe(true);
  });

  it('should NOT flag "optional" in the middle of a meaningful item', () => {
    expect(isConditionalChecklistItem('- [ ] Add optional parameters to API')).toBe(false);
    expect(isConditionalChecklistItem('- [ ] Support optional chaining in parser')).toBe(false);
  });

  it('should detect "if required" and "when applicable"', () => {
    expect(isConditionalChecklistItem('- [ ] Update API docs if required')).toBe(true);
    expect(isConditionalChecklistItem('- [ ] Migration script when applicable')).toBe(true);
  });

  it('should NOT flag unconditional items', () => {
    expect(isConditionalChecklistItem('- [ ] Tests added')).toBe(false);
    expect(isConditionalChecklistItem('- [ ] Documentation updated')).toBe(false);
    expect(isConditionalChecklistItem('- [ ] Lint passes')).toBe(false);
  });

  it('should be case-insensitive', () => {
    expect(isConditionalChecklistItem('- [ ] IF APPLICABLE: update docs')).toBe(true);
    expect(isConditionalChecklistItem('- [ ] Optional README update')).toBe(true);
  });
});

describe('fetchUserOpenPRs does not filter by excludeRepos/excludeOrgs (#591)', () => {
  it('should use is:public in the search query to exclude private repos (#792)', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: ['excluded/repo'], excludeOrgs: ['excludedorg'] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 0, items: [] },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    await monitor.fetchUserOpenPRs();

    const searchCall = vi.mocked(mockOctokitInstance.search.issuesAndPullRequests).mock.calls[0][0];
    expect(searchCall.q).toContain('is:public');
    expect(searchCall.q).not.toContain('excludeRepos');
    expect(searchCall.q).not.toContain('excludeOrgs');
  });
});

// #1057 M25 — the GitHub Search API caps results at 1000, so a user with
// >1000 open PRs silently gets a truncated list. fetchUserOpenPRs must
// surface a warning for the caller (daily.ts) to include in the digest.
/** Search items the own-repo filter drops, so a test needs no PR detail mocks. */
const ownPRItems = (username: string, count: number, from = 1) =>
  Array.from({ length: count }, (_, i) => ({
    pull_request: {},
    html_url: `https://github.com/${username}/self/pull/${from + i}`,
  }));

const openPRsFrom = async (search: ReturnType<typeof vi.fn>) => {
  vi.mocked(getStateManager).mockReturnValue(
    makeStateManagerMock({ config: { githubUsername: 'someone', excludeRepos: [], excludeOrgs: [] } }),
  );
  vi.mocked(getOctokit).mockReturnValueOnce({
    search: { issuesAndPullRequests: search },
    users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'someone' } }) },
  } as never);
  const monitor = new PRMonitor('fake-token');
  return monitor.fetchUserOpenPRs();
};

describe('fetchUserOpenPRs surfaces a partial search (#2137)', () => {
  it.each([
    ['with items', 2, 2],
    ['with nothing at all', 0, 0],
  ])('flags results GitHub marked incomplete, %s', async (_label, total, count) => {
    const result = await openPRsFrom(
      vi.fn().mockResolvedValue({
        data: { total_count: total, incomplete_results: true, items: ownPRItems('someone', count) },
      }),
    );

    expect(result.searchTruncated).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining('GitHub returned incomplete results')]);
  });

  it('keeps the pages read when a later page fails, and flags the list as partial', async () => {
    const badGateway = Object.assign(new Error('Bad Gateway'), { status: 502 });
    const result = await openPRsFrom(
      vi
        .fn()
        .mockResolvedValueOnce({ data: { total_count: 150, items: ownPRItems('someone', 100) } })
        .mockRejectedValueOnce(badGateway),
    );

    expect(result.searchTruncated).toBe(true);
    expect(result.warnings).toEqual([expect.stringContaining('page 2 failed (HTTP 502: Bad Gateway)')]);
  });

  it('names the failed page, not the 1000-result cap, when both apply', async () => {
    const result = await openPRsFrom(
      vi
        .fn()
        .mockResolvedValueOnce({ data: { total_count: 1200, items: ownPRItems('someone', 100) } })
        .mockRejectedValueOnce(Object.assign(new Error('Bad Gateway'), { status: 502 })),
    );

    expect(result.warnings).toEqual([expect.stringContaining('page 2 failed')]);
  });

  it('reads past three pages, and past a page that came back short', async () => {
    const search = vi.fn(({ page }: { page: number }) =>
      Promise.resolve({
        data: { total_count: 450, items: ownPRItems('someone', page === 2 ? 99 : 100, (page - 1) * 100 + 1) },
      }),
    );
    await openPRsFrom(search);

    expect(search.mock.calls.map(([args]) => args.page)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('fetchUserOpenPRs surfaces 1000-cap truncation (#1057 M25)', () => {
  it('returns warnings when total_count exceeds the 1000-result search cap', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'heavyuser', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        // 1500 > 1000 → truncation warning expected.
        issuesAndPullRequests: vi.fn(({ page }: { page: number }) =>
          Promise.resolve({
            data: { total_count: 1500, items: ownPRItems('heavyuser', 100, (page - 1) * 100 + 1) },
          }),
        ),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    expect(result.warnings).toBeDefined();
    expect(result.warnings!.length).toBeGreaterThanOrEqual(1);
    expect(result.warnings![0]).toMatch(/1500/);
    expect(result.warnings![0]).toMatch(/1000/);
    expect(result.warnings![0]).toMatch(/heavyuser/);
    // Structured twin of the warning for callers that gate on it (#1863).
    expect(result.searchTruncated).toBe(true);
  });

  it('does NOT emit a warning when total_count <= 1000', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'normaluser', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 42, items: ownPRItems('normaluser', 42) },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    // No warnings (absent field or empty array both acceptable).
    expect(result.warnings ?? []).toEqual([]);
    expect(result.searchTruncated).toBeUndefined();
  });
});

// A stale githubUsername (e.g. a renamed GitHub account) silently returns
// zero Search results with no error — the dashboard then looks like a fresh
// install with no PRs. fetchUserOpenPRs must cross-check the authenticated
// viewer and surface a mismatch warning instead of silently reporting zero.
// Known placeholder strings (see KNOWN_PLACEHOLDER_USERNAMES) take a separate
// auto-repair path covered by the suite below.
describe('fetchUserOpenPRs detects username/viewer mismatch when total_count is 0', () => {
  it('warns when configured username does not match authenticated viewer', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'renamed-account', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 0, items: [] },
        }),
      },
      users: {
        getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'costajohnt' } }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    expect(result.warnings).toBeDefined();
    expect(result.warnings!.length).toBe(1);
    expect(result.warnings![0]).toMatch(/renamed-account/);
    expect(result.warnings![0]).toMatch(/costajohnt/);
    expect(result.warnings![0]).toMatch(/config username costajohnt/);
  });

  it('does not warn when configured username matches authenticated viewer (case-insensitive)', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'CostaJohnT', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 0, items: [] },
        }),
      },
      users: {
        getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'costajohnt' } }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    expect(result.warnings ?? []).toEqual([]);
  });

  it('does not perform the mismatch check when total_count > 0', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'renamed-account', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    const getAuthenticatedSpy = vi.fn();
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          // One item that the own-repo filter will drop — mirrors a real GH response shape
          // (total_count agrees with items.length) while exercising the non-zero guard path.
          data: {
            total_count: 1,
            items: [{ pull_request: {}, html_url: 'https://github.com/renamed-account/self/pull/1' }],
          },
        }),
      },
      users: { getAuthenticated: getAuthenticatedSpy },
    };

    const monitor = new PRMonitor('fake-token');
    await monitor.fetchUserOpenPRs();

    // Guardrail is strictly for the zero-result surprise; non-zero paths skip the extra API call.
    expect(getAuthenticatedSpy).not.toHaveBeenCalled();
  });

  it('swallows non-fatal getAuthenticated failures (guardrail is advisory)', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'renamed-account', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 0, items: [] },
        }),
      },
      users: {
        getAuthenticated: vi.fn().mockRejectedValue(new Error('Service timeout')),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    // No warning emitted because we couldn't confirm the mismatch, and no error thrown.
    expect(result.warnings ?? []).toEqual([]);
    expect(result.prs).toEqual([]);
  });

  it('rethrows rate-limit / auth errors from getAuthenticated', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'renamed-account', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    // 401 means the token is revoked/expired — the very failure mode this guardrail
    // should surface. The unauthenticated Search above still returns total_count: 0
    // for a bogus author, so swallowing the 401 would silently downgrade a broken
    // token to "looks like a fresh install."
    const authError = Object.assign(new Error('Bad credentials'), { status: 401 });
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 0, items: [] },
        }),
      },
      users: {
        getAuthenticated: vi.fn().mockRejectedValue(authError),
      },
    };

    const monitor = new PRMonitor('fake-token');
    await expect(monitor.fetchUserOpenPRs()).rejects.toThrow('Bad credentials');
  });
});

// Known-placeholder usernames (e.g. "example-user" from doc snippets or an
// aborted setup) silently produce zero Search results. fetchUserOpenPRs must
// auto-repair the config from the authenticated viewer *before* the search
// so the first /oss run actually surfaces the user's PRs.
describe('fetchUserOpenPRs auto-repairs known placeholder usernames', () => {
  it('repairs the config and issues the search with the viewer login', async () => {
    const updateConfigSpy = vi.fn();
    const stateManagerMock = makeStateManagerMock({
      config: { githubUsername: 'example-user', excludeRepos: [], excludeOrgs: [] },
    });
    stateManagerMock.updateConfig = updateConfigSpy;
    vi.mocked(getStateManager).mockReturnValue(stateManagerMock);

    const searchSpy = vi.fn().mockResolvedValue({ data: { total_count: 0, items: [] } });
    const getAuthenticatedSpy = vi.fn().mockResolvedValue({ data: { login: 'costajohnt' } });
    mockOctokitInstance = {
      search: { issuesAndPullRequests: searchSpy },
      users: { getAuthenticated: getAuthenticatedSpy },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    // Config was persisted to the authenticated viewer's login.
    expect(updateConfigSpy).toHaveBeenCalledWith({ githubUsername: 'costajohnt' });
    // The search used the repaired username, not the placeholder.
    expect(searchSpy).toHaveBeenCalledWith(
      expect.objectContaining({ q: expect.stringContaining('author:costajohnt') }),
    );
    expect(searchSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ q: expect.stringContaining('author:example-user') }),
    );
    // Pre-fetch repair already reconciled the usernames — the post-fetch
    // guardrail must not spend a second getAuthenticated call to re-confirm.
    expect(getAuthenticatedSpy).toHaveBeenCalledTimes(1);
    // Warning surfaces the repair so the daily digest shows what changed.
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.some((w) => /placeholder/i.test(w) && /costajohnt/.test(w))).toBe(true);
  });

  it('skips persisting when the authenticated viewer login is empty or also a placeholder', async () => {
    const updateConfigSpy = vi.fn();
    const stateManagerMock = makeStateManagerMock({
      config: { githubUsername: 'example-user', excludeRepos: [], excludeOrgs: [] },
    });
    stateManagerMock.updateConfig = updateConfigSpy;
    vi.mocked(getStateManager).mockReturnValue(stateManagerMock);

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({ data: { total_count: 0, items: [] } }),
      },
      users: {
        // Whitespace-only login — treat as unusable rather than swapping one
        // broken config for another.
        getAuthenticated: vi.fn().mockResolvedValue({ data: { login: ' '.repeat(3) } }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    expect(updateConfigSpy).not.toHaveBeenCalled();
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.some((w) => /unusable/i.test(w))).toBe(true);
  });

  it('skips repair when the username is not a known placeholder', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'real-user', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    const getAuthenticatedSpy = vi.fn().mockResolvedValue({ data: { login: 'real-user' } });
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 5, items: ownPRItems('real-user', 5) },
        }),
      },
      users: { getAuthenticated: getAuthenticatedSpy },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    // Non-placeholder + non-zero search → neither the pre-fetch repair nor the
    // post-fetch guardrail should call getAuthenticated.
    expect(getAuthenticatedSpy).not.toHaveBeenCalled();
    expect(result.warnings ?? []).toEqual([]);
  });

  it('swallows non-fatal viewer lookup failures and falls through to the normal fetch', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'example-user', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({ data: { total_count: 0, items: [] } }),
      },
      users: {
        getAuthenticated: vi.fn().mockRejectedValue(new Error('Service timeout')),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    // When repair can't run, we do NOT throw — but we DO emit a warning so
    // the daily digest shows that auto-repair was attempted and failed.
    // Without the warning, a user in this state sees zero PRs with no
    // breadcrumb to follow.
    expect(result.prs).toEqual([]);
    expect(result.warnings).toBeDefined();
    expect(result.warnings!.some((w) => /could not auto-repair/i.test(w))).toBe(true);
  });

  it('rethrows rate-limit / auth errors from viewer lookup', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'example-user', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    const authError = Object.assign(new Error('Bad credentials'), { status: 401 });
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({ data: { total_count: 0, items: [] } }),
      },
      users: {
        getAuthenticated: vi.fn().mockRejectedValue(authError),
      },
    };

    const monitor = new PRMonitor('fake-token');
    await expect(monitor.fetchUserOpenPRs()).rejects.toThrow('Bad credentials');
  });
});

// When the configured githubUsername is set to a value GitHub can't resolve
// (a stale handle, a typo, an aborted-setup leftover that isn't on the
// known-placeholder list), the Search API returns 422 "Validation Failed:
// users do not exist." Without the rewrite, that opaque string was the
// top-level error a /oss run surfaced — no mention of the configured
// username, state.json, or /setup-oss (#1323).
describe('fetchUserOpenPRs rewrites Search-API "users do not exist" errors (#1323)', () => {
  it('throws ConfigurationError naming the configured username and pointing at /setup-oss', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'stale-handle', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    const validationError = Object.assign(new Error('Validation Failed'), {
      status: 422,
      response: {
        data: {
          message: 'Validation Failed',
          errors: [
            {
              resource: 'Search',
              field: 'q',
              code: 'invalid',
              message:
                'The listed users cannot be searched either because the users do not exist or you do not have permission to view the users.',
            },
          ],
        },
      },
    });
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockRejectedValue(validationError),
      },
    };

    const monitor = new PRMonitor('fake-token');
    await expect(monitor.fetchUserOpenPRs()).rejects.toThrow(/stale-handle/);
    await expect(monitor.fetchUserOpenPRs()).rejects.toThrow(/setup-oss/);
  });

  it('does not rewrite unrelated 422 validation errors', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'real-user', excludeRepos: [], excludeOrgs: [] },
      }),
    );

    // Different validation failure shape (e.g. malformed query) must propagate
    // unchanged — only the user-not-found case maps to the actionable rewrite.
    const otherError = Object.assign(new Error('Validation Failed'), {
      status: 422,
      response: {
        data: { errors: [{ resource: 'Issue', field: 'title', code: 'missing' }] },
      },
    });
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockRejectedValue(otherError),
      },
    };

    const monitor = new PRMonitor('fake-token');
    await expect(monitor.fetchUserOpenPRs()).rejects.toThrow('Validation Failed');
    await expect(monitor.fetchUserOpenPRs()).rejects.not.toThrow(/setup-oss/);
  });
});

describe('isBotAuthor (#143)', () => {
  it('should identify [bot] suffix accounts', () => {
    expect(isBotAuthor('dependabot[bot]')).toBe(true);
    expect(isBotAuthor('github-actions[bot]')).toBe(true);
    expect(isBotAuthor('n8n-assistant[bot]')).toBe(true);
  });

  it('should identify known bot accounts without [bot] suffix', () => {
    expect(isBotAuthor('CLAassistant')).toBe(true);
    expect(isBotAuthor('codecov-commenter')).toBe(true);
    expect(isBotAuthor('changeset-bot')).toBe(true);
    expect(isBotAuthor('netlify')).toBe(true);
    expect(isBotAuthor('sonarcloud')).toBe(true);
    expect(isBotAuthor('renovate')).toBe(true);
    expect(isBotAuthor('imgbot')).toBe(true);
    expect(isBotAuthor('snyk-bot')).toBe(true);
  });

  it('should be case-insensitive for known bots', () => {
    expect(isBotAuthor('claassistant')).toBe(true);
    expect(isBotAuthor('CLAASSISTANT')).toBe(true);
    expect(isBotAuthor('Netlify')).toBe(true);
  });

  it('should not flag human users', () => {
    expect(isBotAuthor('maintainer')).toBe(false);
    expect(isBotAuthor('sindresorhus')).toBe(false);
    expect(isBotAuthor('costajohnt')).toBe(false);
  });
});

describe('getCIStatus error handling (#182)', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  /** Create an error with an HTTP status code, matching Octokit's error shape */
  function httpError(message: string, status: number): Error {
    return Object.assign(new Error(message), { status });
  }

  /** Build a mockOctokitInstance where every CI API method rejects with the same error */
  function mockBothEndpointsRejecting(error: Error): void {
    mockOctokitInstance = {
      repos: { getCombinedStatusForRef: vi.fn().mockRejectedValue(error) },
      checks: { listForRef: vi.fn().mockRejectedValue(error) },
      actions: { listWorkflowRunsForRepo: vi.fn().mockRejectedValue(error) },
    };
  }

  /** Call getCIStatus directly with the mock Octokit instance */
  async function callGetCIStatus(sha = 'abc123def'): Promise<any> {
    return getCIStatus(mockOctokitInstance, 'owner', 'repo', sha);
  }

  const emptyCombinedStatus = {
    data: { state: 'success', statuses: [] },
  };

  beforeEach(() => {
    mockOctokitInstance = {};
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it('should re-throw 401 unauthorized error (#481)', async () => {
    mockBothEndpointsRejecting(httpError('Unauthorized', 401));

    await expect(callGetCIStatus()).rejects.toThrow('Unauthorized');
  });

  it('should re-throw 403 rate limit error (#481)', async () => {
    mockBothEndpointsRejecting(httpError('Forbidden', 403));

    await expect(callGetCIStatus()).rejects.toThrow('Forbidden');
  });

  it('should re-throw 429 from listForRef even when getCombinedStatusForRef succeeds (#481)', async () => {
    mockOctokitInstance = {
      repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus) },
      checks: { listForRef: vi.fn().mockRejectedValue(httpError('rate limit exceeded', 429)) },
    };

    await expect(callGetCIStatus()).rejects.toThrow('rate limit exceeded');
  });

  it('should re-throw rate-limit 403 from listForRef even when getCombinedStatusForRef succeeds (#481)', async () => {
    mockOctokitInstance = {
      repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus) },
      checks: { listForRef: vi.fn().mockRejectedValue(httpError('API rate limit exceeded', 403)) },
    };

    await expect(callGetCIStatus()).rejects.toThrow('API rate limit exceeded');
  });

  it('should return unknown status on 404 without logging an error', async () => {
    mockBothEndpointsRejecting(httpError('Not Found', 404));

    const result = await callGetCIStatus();

    expect(result.status).toBe('unknown');
    expect(result.failingCheckNames).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('should return unknown status on 500 generic error and log CI ERROR', async () => {
    mockBothEndpointsRejecting(httpError('Internal Server Error', 500));

    const result = await callGetCIStatus();

    expect(result.status).toBe('unknown');
    expect(result.failingCheckNames).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to check CI'));
  });

  it('should return unknown status on network timeout error and log CI ERROR', async () => {
    mockBothEndpointsRejecting(new Error('connect ETIMEDOUT'));

    const result = await callGetCIStatus();

    expect(result.status).toBe('unknown');
    expect(result.failingCheckNames).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to check CI'));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('ETIMEDOUT'));
  });

  it('should log non-404 error from listForRef but continue with status check', async () => {
    mockOctokitInstance = {
      repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus) },
      checks: { listForRef: vi.fn().mockRejectedValue(httpError('Server Error', 500)) },
    };

    const result = await callGetCIStatus();

    expect(result).toBeDefined();
    expect(result.status).not.toBe('failing');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Non-404 error fetching check runs'));
  });

  it('should silently handle 404 from listForRef without logging', async () => {
    mockOctokitInstance = {
      repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue(emptyCombinedStatus) },
      checks: { listForRef: vi.fn().mockRejectedValue(httpError('Not Found', 404)) },
      actions: { listWorkflowRunsForRepo: vi.fn().mockResolvedValue({ data: { workflow_runs: [] } }) },
    };

    const result = await callGetCIStatus();

    expect(result).toBeDefined();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('should return unknown with empty sha', async () => {
    mockOctokitInstance = {
      repos: { getCombinedStatusForRef: vi.fn() },
      checks: { listForRef: vi.fn() },
    };

    const result = await callGetCIStatus('');

    expect(result.status).toBe('unknown');
    expect(result.failingCheckNames).toEqual([]);
    expect(mockOctokitInstance.repos.getCombinedStatusForRef).not.toHaveBeenCalled();
    expect(mockOctokitInstance.checks.listForRef).not.toHaveBeenCalled();
  });
});

describe('Maintainer self-reply detection (#199)', () => {
  beforeEach(() => {
    mockOctokitInstance = {};
  });

  it('should skip COMMENTED review when all inline comments are self-replies', () => {
    // Scenario from issue #199: MikeMcQuaid submits review, contributor pushes commit,
    // MikeMcQuaid self-replies to own inline comment
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-22T10:00:00Z' }],
      [
        // Original review with inline comments
        { user: { login: 'MikeMcQuaid' }, body: '', submitted_at: '2026-02-22T12:00:00Z', state: 'COMMENTED', id: 100 },
        // Self-reply review after contributor's commit
        { user: { login: 'MikeMcQuaid' }, body: '', submitted_at: '2026-02-24T08:29:00Z', state: 'COMMENTED', id: 200 },
      ],
      [
        // Original inline comment from the first review
        {
          id: 1000,
          user: { login: 'MikeMcQuaid' },
          body: 'Can you see if T.untyped can use T.anything?',
          created_at: '2026-02-22T12:00:00Z',
          pull_request_review_id: 100,
        },
        // Self-reply to own comment in the second review
        {
          id: 1001,
          user: { login: 'MikeMcQuaid' },
          body: "Unfortunately seems like they can't all be changed",
          created_at: '2026-02-24T08:29:00Z',
          in_reply_to_id: 1000,
          pull_request_review_id: 200,
        },
      ],
      'testuser',
    );

    // The self-reply review (id=200) should be skipped, but the original review (id=100)
    // which has a new comment thread (no in_reply_to_id) should still trigger needs_response
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('MikeMcQuaid');
    // The original review's inline text should be used
    expect(result.lastMaintainerComment?.body).toContain('T.untyped');
  });

  it('should not flag needs_response when only self-reply exists after user comment', () => {
    const result = checkUnrespondedComments(
      [
        { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-22T10:00:00Z' },
        // User comments again after original review
        { user: { login: 'testuser' }, body: 'Addressed the review', created_at: '2026-02-24T00:37:00Z' },
      ],
      [
        // Original review
        { user: { login: 'maintainer' }, body: '', submitted_at: '2026-02-22T12:00:00Z', state: 'COMMENTED', id: 100 },
        // Self-reply after user's response
        { user: { login: 'maintainer' }, body: '', submitted_at: '2026-02-24T08:29:00Z', state: 'COMMENTED', id: 200 },
      ],
      [
        // Original inline comment
        {
          id: 1000,
          user: { login: 'maintainer' },
          body: 'Please fix this',
          created_at: '2026-02-22T12:00:00Z',
          pull_request_review_id: 100,
        },
        // Self-reply
        {
          id: 1001,
          user: { login: 'maintainer' },
          body: 'Never mind, looks like this is fine',
          created_at: '2026-02-24T08:29:00Z',
          in_reply_to_id: 1000,
          pull_request_review_id: 200,
        },
      ],
      'testuser',
    );

    // Self-reply after user's comment should NOT trigger needs_response
    expect(result.hasUnrespondedComment).toBe(false);
  });

  it('should still flag when maintainer replies to DIFFERENT author comment', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-22T10:00:00Z' }],
      [
        // Review from reviewer-A
        { user: { login: 'reviewer-A' }, body: '', submitted_at: '2026-02-22T12:00:00Z', state: 'COMMENTED', id: 100 },
        // Review from reviewer-B replying to reviewer-A (NOT a self-reply)
        { user: { login: 'reviewer-B' }, body: '', submitted_at: '2026-02-24T08:00:00Z', state: 'COMMENTED', id: 200 },
      ],
      [
        // reviewer-A's original comment
        {
          id: 1000,
          user: { login: 'reviewer-A' },
          body: 'Looks good to me',
          created_at: '2026-02-22T12:00:00Z',
          pull_request_review_id: 100,
        },
        // reviewer-B replies to reviewer-A's comment (different author = NOT self-reply)
        {
          id: 1001,
          user: { login: 'reviewer-B' },
          body: 'Actually I disagree, needs changes',
          created_at: '2026-02-24T08:00:00Z',
          in_reply_to_id: 1000,
          pull_request_review_id: 200,
        },
      ],
      'testuser',
    );

    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('reviewer-B');
  });

  it('should still flag when review has mix of self-reply and new thread', () => {
    const result = checkUnrespondedComments(
      [{ user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-22T10:00:00Z' }],
      [
        // Original review
        { user: { login: 'maintainer' }, body: '', submitted_at: '2026-02-22T12:00:00Z', state: 'COMMENTED', id: 100 },
        // Second review with mixed content
        { user: { login: 'maintainer' }, body: '', submitted_at: '2026-02-24T08:00:00Z', state: 'COMMENTED', id: 200 },
      ],
      [
        // Original inline comment
        {
          id: 1000,
          user: { login: 'maintainer' },
          body: 'Fix this',
          created_at: '2026-02-22T12:00:00Z',
          pull_request_review_id: 100,
        },
        // Self-reply in review 200
        {
          id: 1001,
          user: { login: 'maintainer' },
          body: 'Update on this',
          created_at: '2026-02-24T08:00:00Z',
          in_reply_to_id: 1000,
          pull_request_review_id: 200,
        },
        // NEW comment thread in same review 200 (no in_reply_to_id)
        {
          id: 1002,
          user: { login: 'maintainer' },
          body: 'Also found another issue here',
          created_at: '2026-02-24T08:01:00Z',
          pull_request_review_id: 200,
        },
      ],
      'testuser',
    );

    // Mixed review (self-reply + new thread) should still flag
    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.author).toBe('maintainer');
  });

  it('should use actual inline text instead of synthetic placeholder', () => {
    const result = checkUnrespondedComments(
      [],
      [
        // COMMENTED review with no body and no review.id → falls back to synthetic
        { user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'COMMENTED' },
      ],
      [],
      'testuser',
    );

    // Without review.id, can't look up inline comments — falls back to synthetic
    expect(result.lastMaintainerComment?.body).toBe('(posted inline review comments)');
  });

  it('should use actual inline comment text when review has id and reviewComments exist', () => {
    const result = checkUnrespondedComments(
      [],
      [{ user: { login: 'reviewer' }, body: '', submitted_at: '2026-02-07T12:00:00Z', state: 'COMMENTED', id: 100 }],
      [
        {
          id: 1000,
          user: { login: 'reviewer' },
          body: 'Please add error handling here',
          created_at: '2026-02-07T12:00:00Z',
          pull_request_review_id: 100,
        },
      ],
      'testuser',
    );

    expect(result.hasUnrespondedComment).toBe(true);
    expect(result.lastMaintainerComment?.body).toBe('Please add error handling here');
  });

  it('should return false from isAllSelfReplies when review has no inline comments', () => {
    const result = isAllSelfReplies(999, []);
    expect(result).toBe(false);
  });

  it('should return false from isAllSelfReplies when comment starts a new thread', () => {
    const result = isAllSelfReplies(100, [
      // New thread (no in_reply_to_id)
      {
        id: 1000,
        user: { login: 'maintainer' },
        body: 'New issue found',
        created_at: '2026-02-07T10:00:00Z',
        pull_request_review_id: 100,
      },
    ]);
    expect(result).toBe(false);
  });

  it('should return true from isAllSelfReplies when all comments reply to same author', () => {
    const result = isAllSelfReplies(200, [
      // Parent comment from review 100
      {
        id: 1000,
        user: { login: 'maintainer' },
        body: 'Original comment',
        created_at: '2026-02-07T10:00:00Z',
        pull_request_review_id: 100,
      },
      // Self-reply in review 200
      {
        id: 1001,
        user: { login: 'maintainer' },
        body: 'Follow up',
        created_at: '2026-02-07T11:00:00Z',
        in_reply_to_id: 1000,
        pull_request_review_id: 200,
      },
    ]);
    expect(result).toBe(true);
  });

  it('should be case-insensitive when checking self-reply authors', () => {
    const result = isAllSelfReplies(200, [
      {
        id: 1000,
        user: { login: 'MikeMcQuaid' },
        body: 'Original',
        created_at: '2026-02-07T10:00:00Z',
        pull_request_review_id: 100,
      },
      {
        id: 1001,
        user: { login: 'mikemcquaid' },
        body: 'Follow up',
        created_at: '2026-02-07T11:00:00Z',
        in_reply_to_id: 1000,
        pull_request_review_id: 200,
      },
    ]);
    expect(result).toBe(true);
  });
});

describe('fetchUserMergedPRCounts — historical stats filtering', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  function makeMergedPRItem(owner: string, repo: string, mergedAt: string) {
    return {
      html_url: `https://github.com/${owner}/${repo}/pull/1`,
      pull_request: { merged_at: mergedAt },
      closed_at: mergedAt,
      created_at: mergedAt,
    };
  }

  it('leaves out untracked organisations and private repositories, for merged and closed counts (#1924)', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({ config: { githubUsername: 'scopeuser', untrackedOrgs: ['acme'] } }),
    );
    const issuesAndPullRequests = vi.fn().mockResolvedValue({
      data: {
        total_count: 2,
        items: [
          makeMergedPRItem('Acme', 'internal', '2025-06-01T00:00:00Z'),
          makeMergedPRItem('otherorg', 'normal-repo', '2025-07-01T00:00:00Z'),
        ],
      },
    });
    vi.mocked(getOctokit).mockReturnValueOnce({ search: { issuesAndPullRequests } } as never);

    const monitor = new PRMonitor('fake-token');
    const merged = await monitor.fetchUserMergedPRCounts();
    const closed = await monitor.fetchUserClosedPRCounts();

    expect(merged.repos.has('Acme/internal')).toBe(false);
    expect(merged.repos.has('otherorg/normal-repo')).toBe(true);
    expect(closed.repos.has('Acme/internal')).toBe(false);
    expect(closed.repos.has('otherorg/normal-repo')).toBe(true);
    expect(issuesAndPullRequests.mock.calls.map(([args]) => args.q)).toEqual([
      'is:pr is:merged is:public author:scopeuser -user:scopeuser -org:acme',
      'is:pr is:closed is:unmerged is:public author:scopeuser -user:scopeuser -org:acme',
    ]);
  });

  it('should count merged PRs from excluded repos', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: ['someorg/excluded-repo'], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            total_count: 2,
            items: [
              makeMergedPRItem('someorg', 'excluded-repo', '2025-06-01T00:00:00Z'),
              makeMergedPRItem('otherorg', 'normal-repo', '2025-07-01T00:00:00Z'),
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserMergedPRCounts();

    // Both PRs should be counted — excludeRepos should NOT filter historical stats
    expect(result.repos.size).toBe(2);
    expect(result.repos.get('someorg/excluded-repo')).toEqual({ count: 1, lastMergedAt: '2025-06-01T00:00:00Z' });
    expect(result.repos.get('otherorg/normal-repo')).toEqual({ count: 1, lastMergedAt: '2025-07-01T00:00:00Z' });
  });

  it('should count merged PRs from excluded orgs', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: [], excludeOrgs: ['excludedorg'] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            total_count: 2,
            items: [
              makeMergedPRItem('excludedorg', 'their-repo', '2025-06-01T00:00:00Z'),
              makeMergedPRItem('otherorg', 'normal-repo', '2025-07-01T00:00:00Z'),
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserMergedPRCounts();

    // Both PRs should be counted — excludeOrgs should NOT filter historical stats
    expect(result.repos.size).toBe(2);
    expect(result.repos.get('excludedorg/their-repo')).toEqual({ count: 1, lastMergedAt: '2025-06-01T00:00:00Z' });
    expect(result.repos.get('otherorg/normal-repo')).toEqual({ count: 1, lastMergedAt: '2025-07-01T00:00:00Z' });
  });

  it('should still filter out self-repo PRs', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            total_count: 2,
            items: [
              makeMergedPRItem('testuser', 'my-own-repo', '2025-06-01T00:00:00Z'),
              makeMergedPRItem('otherorg', 'their-repo', '2025-07-01T00:00:00Z'),
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserMergedPRCounts();

    // Self-repo PR should be filtered out, only the other one counted
    expect(result.repos.size).toBe(1);
    expect(result.repos.has('testuser/my-own-repo')).toBe(false);
    expect(result.repos.get('otherorg/their-repo')).toEqual({ count: 1, lastMergedAt: '2025-07-01T00:00:00Z' });
  });
});

describe('fetchUserClosedPRCounts — historical stats filtering', () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  function makeClosedPRItem(owner: string, repo: string, closedAt: string) {
    return {
      html_url: `https://github.com/${owner}/${repo}/pull/1`,
      closed_at: closedAt,
      created_at: closedAt,
    };
  }

  it('should count closed PRs from excluded repos', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: ['someorg/excluded-repo'], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            total_count: 2,
            items: [
              makeClosedPRItem('someorg', 'excluded-repo', '2025-06-01T00:00:00Z'),
              makeClosedPRItem('otherorg', 'normal-repo', '2025-07-01T00:00:00Z'),
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserClosedPRCounts();

    // Both PRs should be counted — excludeRepos should NOT filter historical stats
    expect(result.repos.size).toBe(2);
    expect(result.repos.get('someorg/excluded-repo')).toBe(1);
    expect(result.repos.get('otherorg/normal-repo')).toBe(1);
  });

  it('should count closed PRs from excluded orgs', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: [], excludeOrgs: ['excludedorg'] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            total_count: 2,
            items: [
              makeClosedPRItem('excludedorg', 'their-repo', '2025-06-01T00:00:00Z'),
              makeClosedPRItem('otherorg', 'normal-repo', '2025-07-01T00:00:00Z'),
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserClosedPRCounts();

    // Both PRs should be counted — excludeOrgs should NOT filter historical stats
    expect(result.repos.size).toBe(2);
    expect(result.repos.get('excludedorg/their-repo')).toBe(1);
    expect(result.repos.get('otherorg/normal-repo')).toBe(1);
  });

  it('should still filter out self-repo PRs', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: [], excludeOrgs: [] },
      }),
    );

    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            total_count: 2,
            items: [
              makeClosedPRItem('testuser', 'my-own-repo', '2025-06-01T00:00:00Z'),
              makeClosedPRItem('otherorg', 'their-repo', '2025-07-01T00:00:00Z'),
            ],
          },
        }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserClosedPRCounts();

    // Self-repo PR should be filtered out, only the other one counted
    expect(result.repos.size).toBe(1);
    expect(result.repos.has('testuser/my-own-repo')).toBe(false);
    expect(result.repos.get('otherorg/their-repo')).toBe(1);
  });
});

// ── fetchRepoMetadata (#216, #677) ──────────────────────────────────────────

describe('fetchRepoMetadata (#216, #677)', () => {
  it('should fetch star counts and language for repos', async () => {
    mockOctokitInstance = {
      repos: {
        get: vi
          .fn()
          .mockResolvedValueOnce({ data: { stargazers_count: 5000, language: 'TypeScript' } })
          .mockResolvedValueOnce({ data: { stargazers_count: 200, language: 'Python' } }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRepoMetadata(['org/big-repo', 'org/small-repo']);

    expect(result.size).toBe(2);
    expect(result.get('org/big-repo')).toEqual({ stars: 5000, language: 'TypeScript' });
    expect(result.get('org/small-repo')).toEqual({ stars: 200, language: 'Python' });
  });

  it('should return null language when repo has no language', async () => {
    mockOctokitInstance = {
      repos: {
        get: vi.fn().mockResolvedValueOnce({ data: { stargazers_count: 100, language: null } }),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRepoMetadata(['org/docs-only']);

    expect(result.get('org/docs-only')).toEqual({ stars: 100, language: null });
  });

  it('reports visibility only from a boolean in the response, and nothing for a repo that failed (#1924)', async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: { stargazers_count: 1, language: null, private: true } })
      .mockResolvedValueOnce({ data: { stargazers_count: 2, language: null, private: false } })
      .mockResolvedValueOnce({ data: { stargazers_count: 3, language: null } })
      .mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }));
    vi.mocked(getOctokit).mockReturnValueOnce({ repos: { get } } as never);

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRepoMetadata(['o/private', 'o/public', 'o/unknown', 'o/gone']);

    expect(result.get('o/private')?.isPrivate).toBe(true);
    expect(result.get('o/public')?.isPrivate).toBe(false);
    expect(result.get('o/unknown')?.isPrivate).toBeUndefined();
    expect(result.has('o/gone')).toBe(false);
  });

  it('should return empty map for empty repo list', async () => {
    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRepoMetadata([]);
    expect(result.size).toBe(0);
  });

  it('should skip repos that fail to fetch (deleted/private)', async () => {
    mockOctokitInstance = {
      repos: {
        get: vi
          .fn()
          .mockResolvedValueOnce({ data: { stargazers_count: 1000, language: 'Rust' } })
          .mockRejectedValueOnce(new Error('Not Found')),
      },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchRepoMetadata(['org/exists', 'org/deleted']);

    expect(result.size).toBe(1);
    expect(result.get('org/exists')).toEqual({ stars: 1000, language: 'Rust' });
    expect(result.has('org/deleted')).toBe(false);
  });
});

describe('review comment fetch error handling (#229)', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';

  const makeSearchItem = (url: string) => ({
    html_url: url,
    title: 'Test PR',
    pull_request: { html_url: url },
    created_at: '2026-02-01T00:00:00Z',
    updated_at: '2026-02-07T00:00:00Z',
  });

  const makeMocksWithReviewCommentError = (error: { status?: number; message?: string }) => {
    const err = Object.assign(new Error(error.message ?? 'Request failed'), { status: error.status });
    return {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 1, items: [makeSearchItem(prUrl)] },
        }),
      },
      pulls: {
        get: vi.fn().mockResolvedValue({
          data: {
            id: 1,
            title: 'Test PR',
            created_at: '2026-02-01T00:00:00Z',
            updated_at: '2026-02-07T00:00:00Z',
            head: { sha: 'abc123' },
            mergeable: true,
            mergeable_state: 'clean',
            body: '',
            draft: false,
            review_comments: 0,
            commits: 1,
          },
        }),
        listReviews: vi.fn().mockResolvedValue({ data: [] }),
        listReviewComments: vi.fn().mockRejectedValue(err),
      },
      issues: {
        listComments: vi.fn().mockResolvedValue({ data: [] }),
      },
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue({
          data: { state: 'success', statuses: [] },
        }),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }),
      },
    };
  };

  beforeEach(() => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: [], excludeOrgs: [] },
      }),
    );
  });

  it('should return empty data on 404 error (expected for some repos)', async () => {
    mockOctokitInstance = makeMocksWithReviewCommentError({ status: 404, message: 'Not Found' });

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    // PR should still be returned — 404 is gracefully degraded
    expect(prs).toHaveLength(1);
    expect(prs[0].url).toBe(prUrl);
  });

  it('should re-throw 429 rate limit error (surfaces in failures)', async () => {
    mockOctokitInstance = makeMocksWithReviewCommentError({ status: 429, message: 'rate limit exceeded' });

    const monitor = new PRMonitor('fake-token');
    const { prs, failures } = await monitor.fetchUserOpenPRs();

    // Rate limit error should propagate out of fetchPRDetails and appear in failures
    expect(prs).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0].error).toContain('rate limit exceeded');
  });

  it('should re-throw 403 rate limit error (surfaces in failures)', async () => {
    mockOctokitInstance = makeMocksWithReviewCommentError({ status: 403, message: 'API rate limit exceeded' });

    const monitor = new PRMonitor('fake-token');
    const { prs, failures } = await monitor.fetchUserOpenPRs();

    // Rate limit error should propagate out of fetchPRDetails and appear in failures
    expect(prs).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0].error).toContain('API rate limit exceeded');
  });

  it('should degrade gracefully on non-rate-limit 403 (e.g. private repo)', async () => {
    mockOctokitInstance = makeMocksWithReviewCommentError({
      status: 403,
      message: 'Resource not accessible by integration',
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    // Non-rate-limit 403 should NOT re-throw — PR still returned
    expect(prs).toHaveLength(1);
    expect(prs[0].url).toBe(prUrl);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('403 fetching review comments'));

    errorSpy.mockRestore();
  });

  it('should return empty data on 500 server error with warning', async () => {
    mockOctokitInstance = makeMocksWithReviewCommentError({ status: 500, message: 'Internal Server Error' });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    // PR should still be returned — 500 is gracefully degraded
    expect(prs).toHaveLength(1);
    expect(prs[0].url).toBe(prUrl);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch review comments'));

    errorSpy.mockRestore();
  });
});

describe('fetchPRDetails firstMaintainerResponseAt (#1461)', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';

  const makeMocks = (comments: Array<{ user: { login: string }; body: string; created_at: string }>) => ({
    search: {
      issuesAndPullRequests: vi.fn().mockResolvedValue({
        data: {
          total_count: 1,
          items: [
            {
              html_url: prUrl,
              title: 'Test PR',
              pull_request: { html_url: prUrl },
              created_at: '2026-02-01T00:00:00Z',
              updated_at: '2026-02-07T00:00:00Z',
            },
          ],
        },
      }),
    },
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          id: 1,
          title: 'Test PR',
          created_at: '2026-02-01T00:00:00Z',
          updated_at: '2026-02-07T00:00:00Z',
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean',
          body: '',
          draft: false,
          review_comments: 0,
          commits: 1,
        },
      }),
      listReviews: vi.fn().mockResolvedValue({ data: [] }),
      listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
    },
    issues: {
      listComments: vi.fn().mockResolvedValue({ data: comments }),
    },
    repos: {
      getCombinedStatusForRef: vi.fn().mockResolvedValue({
        data: { state: 'success', statuses: [] },
      }),
      getCommit: vi.fn().mockResolvedValue({
        data: { commit: { author: { date: '2026-02-01T00:00:00Z' } }, author: { login: 'testuser' } },
      }),
    },
    checks: {
      listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }),
    },
  });

  beforeEach(() => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'testuser', excludeRepos: [], excludeOrgs: [] },
      }),
    );
  });

  it('sets firstMaintainerResponseAt from the earliest maintainer comment', async () => {
    mockOctokitInstance = makeMocks([
      { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-01T10:00:00Z' },
      { user: { login: 'maintainer' }, body: 'Thanks, looking', created_at: '2026-02-02T09:00:00Z' },
      { user: { login: 'maintainer' }, body: 'One more thing', created_at: '2026-02-03T09:00:00Z' },
    ]);

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    expect(prs).toHaveLength(1);
    expect(prs[0].firstMaintainerResponseAt).toBe('2026-02-02T09:00:00Z');
  });

  it('leaves firstMaintainerResponseAt undefined when no maintainer has responded', async () => {
    mockOctokitInstance = makeMocks([
      { user: { login: 'testuser' }, body: 'My PR', created_at: '2026-02-01T10:00:00Z' },
    ]);

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    expect(prs).toHaveLength(1);
    expect(prs[0].firstMaintainerResponseAt).toBeUndefined();
  });
});

describe('fetchPRDetails review pagination', () => {
  beforeEach(() => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { githubUsername: 'testuser', excludeRepos: [], excludeOrgs: [] },
      }),
    );
  });

  it('reads a CHANGES_REQUESTED review that sits beyond the first page', async () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const commented = (i: number) => ({
      state: 'COMMENTED',
      user: { login: `bystander-${i}` },
      submitted_at: '2026-02-02T00:00:00Z',
    });
    const listReviews = vi.fn().mockImplementation(({ page }: { page: number }) =>
      Promise.resolve({
        data:
          page === 1
            ? Array.from({ length: 100 }, (_, i) => commented(i))
            : [{ state: 'CHANGES_REQUESTED', user: { login: 'maintainer' }, submitted_at: '2026-02-06T00:00:00Z' }],
      }),
    );
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: {
            total_count: 1,
            items: [
              {
                html_url: prUrl,
                title: 'Test PR',
                pull_request: { html_url: prUrl },
                created_at: '2026-02-01T00:00:00Z',
                updated_at: '2026-02-07T00:00:00Z',
              },
            ],
          },
        }),
      },
      pulls: {
        get: vi.fn().mockResolvedValue({
          data: {
            id: 1,
            title: 'Test PR',
            created_at: '2026-02-01T00:00:00Z',
            updated_at: '2026-02-07T00:00:00Z',
            head: { sha: 'abc123' },
            mergeable: true,
            mergeable_state: 'clean',
            body: '',
            draft: false,
            review_comments: 0,
            commits: 1,
          },
        }),
        listReviews,
        listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
      },
      issues: { listComments: vi.fn().mockResolvedValue({ data: [] }) },
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue({ data: { state: 'success', statuses: [] } }),
        getCommit: vi.fn().mockResolvedValue({
          data: { commit: { author: { date: '2026-02-01T00:00:00Z' } }, author: { login: 'testuser' } },
        }),
      },
      checks: { listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }) },
    };

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    expect(listReviews).toHaveBeenCalledWith(expect.objectContaining({ per_page: 100, page: 2 }));
    expect(prs).toHaveLength(1);
    expect(prs[0].reviewDecision).toBe('changes_requested');
  });
});

describe('commitDatePromise error handling (#469)', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';

  const makeSearchItem = (url: string) => ({
    html_url: url,
    title: 'Test PR',
    pull_request: { html_url: url },
    created_at: '2026-02-01T00:00:00Z',
    updated_at: '2026-02-07T00:00:00Z',
  });

  /** Build mocks where repos.getCommit fails with the given error, and reviews trigger needCommitDate */
  const makeMocksWithCommitDateError = (error: { status?: number; message?: string }) => {
    const err = Object.assign(new Error(error.message ?? 'Request failed'), { status: error.status });
    return {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 1, items: [makeSearchItem(prUrl)] },
        }),
      },
      pulls: {
        get: vi.fn().mockResolvedValue({
          data: {
            id: 1,
            title: 'Test PR',
            created_at: '2026-02-01T00:00:00Z',
            updated_at: '2026-02-07T00:00:00Z',
            head: { sha: 'abc123' },
            mergeable: true,
            mergeable_state: 'clean',
            body: '',
            draft: false,
            review_comments: 0,
            commits: 1,
          },
        }),
        // Return CHANGES_REQUESTED review to trigger needCommitDate
        listReviews: vi.fn().mockResolvedValue({
          data: [{ state: 'CHANGES_REQUESTED', user: { login: 'reviewer' }, submitted_at: '2026-02-05T00:00:00Z' }],
        }),
        listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
      },
      issues: {
        listComments: vi.fn().mockResolvedValue({ data: [] }),
      },
      repos: {
        getCombinedStatusForRef: vi.fn().mockResolvedValue({
          data: { state: 'success', statuses: [] },
        }),
        getCommit: vi.fn().mockRejectedValue(err),
      },
      checks: {
        listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }),
      },
    };
  };

  beforeEach(() => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: { excludeRepos: [], excludeOrgs: [] },
      }),
    );
  });

  it('should re-throw 429 rate limit error from getCommit (surfaces in failures)', async () => {
    mockOctokitInstance = makeMocksWithCommitDateError({ status: 429, message: 'rate limit exceeded' });

    const monitor = new PRMonitor('fake-token');
    const { prs, failures } = await monitor.fetchUserOpenPRs();

    // Rate limit error should propagate and appear in failures
    expect(prs).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0].error).toContain('rate limit exceeded');
  });

  it('should re-throw 403 rate limit error from getCommit (surfaces in failures)', async () => {
    mockOctokitInstance = makeMocksWithCommitDateError({ status: 403, message: 'API rate limit exceeded' });

    const monitor = new PRMonitor('fake-token');
    const { prs, failures } = await monitor.fetchUserOpenPRs();

    expect(prs).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0].error).toContain('API rate limit exceeded');
  });

  it('should degrade gracefully on non-rate-limit errors from getCommit', async () => {
    mockOctokitInstance = makeMocksWithCommitDateError({ status: 500, message: 'Internal Server Error' });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    // PR should still be returned — non-rate-limit error is gracefully degraded
    expect(prs).toHaveLength(1);
    expect(prs[0].url).toBe(prUrl);
    // Warn path should have been exercised (routes through console.error via logger.warn)
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to fetch commit date'));

    errorSpy.mockRestore();
  });
});

// Override auto-clear keys on the commit date (#1713). The REST fallback only
// fetches the commit when status needs it, so for an overridden PR with no
// human comments it fetches eagerly; without an override it stays lazy.
describe('fetchPRDetails commit date for overridden PRs', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';

  const makeMocks = () => ({
    search: {
      issuesAndPullRequests: vi.fn().mockResolvedValue({
        data: { total_count: 1, items: [{ html_url: prUrl, pull_request: { html_url: prUrl } }] },
      }),
    },
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          id: 1,
          title: 'Test PR',
          created_at: '2026-02-01T00:00:00Z',
          updated_at: '2026-02-07T00:00:00Z',
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean',
          body: '',
        },
      }),
      listReviews: vi.fn().mockResolvedValue({ data: [] }),
      listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
    },
    issues: { listComments: vi.fn().mockResolvedValue({ data: [] }) },
    repos: {
      getCombinedStatusForRef: vi.fn().mockResolvedValue({ data: { state: 'success', statuses: [] } }),
      getCommit: vi.fn().mockResolvedValue({
        // Amended commit (#1919): Git keeps the author date, only the committer date moves.
        data: {
          commit: { author: { date: '2026-02-01T00:00:00Z' }, committer: { date: '2026-02-03T00:00:00Z' } },
          author: { login: 'testuser' },
          committer: { login: 'testuser' },
        },
      }),
    },
    checks: { listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }) },
  });

  // The second key is another form of the same PR's URL (#2001).
  it.each([prUrl, 'https://github.com/Owner/Repo/issues/1'])(
    'records the commit date when the PR has a status override keyed %s',
    async (overrideKey) => {
      vi.mocked(getStateManager).mockReturnValue(
        makeStateManagerMock({
          config: {
            excludeRepos: [],
            excludeOrgs: [],
            statusOverrides: {
              [overrideKey]: {
                status: 'waiting_on_maintainer',
                setAt: '2026-02-04T00:00:00Z',
                lastActivityAt: '2026-02-03T00:00:00Z',
              },
            },
          },
        }),
      );
      mockOctokitInstance = makeMocks();

      const monitor = new PRMonitor('fake-token');
      const { prs } = await monitor.fetchUserOpenPRs();

      expect(mockOctokitInstance.repos.getCommit).toHaveBeenCalledTimes(1);
      expect(prs[0].latestCommitDate).toBe('2026-02-03T00:00:00Z');
    },
  );

  it('skips the commit fetch when there is no override and status does not need it', async () => {
    vi.mocked(getStateManager).mockReturnValue(makeStateManagerMock({ config: { excludeRepos: [], excludeOrgs: [] } }));
    mockOctokitInstance = makeMocks();

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    expect(mockOctokitInstance.repos.getCommit).not.toHaveBeenCalled();
    expect(prs[0].latestCommitDate).toBeUndefined();
  });
});

// #2042: the author's own rewrite counts as addressing a change request only
// when it kept the reviewed commit's parent (an amend), not after a rebase.
// Author date before the review, committer date after it: amend and rebase look the same by date.
const rewrittenHead = (parentSha: string, login: { login: string } | null) => ({
  commit: {
    author: { date: '2026-02-01T00:00:00Z', email: 'me@example.com' },
    committer: { date: '2026-02-03T00:00:00Z', email: 'me@example.com' },
  },
  author: login,
  committer: login,
  parents: [{ sha: parentSha }],
});

describe('fetchPRDetails head commit rewritten after a change request', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';
  const review = {
    id: 9,
    user: { login: 'maintainer', type: 'User' },
    author_association: 'MEMBER',
    body: '',
    state: 'CHANGES_REQUESTED',
    submitted_at: '2026-02-02T00:00:00Z',
    commit_id: 'reviewed1',
  };
  const makeMocks = (head: ReturnType<typeof rewrittenHead>) => ({
    search: {
      issuesAndPullRequests: vi.fn().mockResolvedValue({
        data: { total_count: 1, items: [{ html_url: prUrl, pull_request: { html_url: prUrl } }] },
      }),
    },
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          id: 1,
          title: 'Test PR',
          created_at: '2026-02-01T00:00:00Z',
          updated_at: '2026-02-07T00:00:00Z',
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean',
          body: '',
        },
      }),
      listReviews: vi.fn().mockResolvedValue({ data: [review] }),
      listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
    },
    issues: { listComments: vi.fn().mockResolvedValue({ data: [] }) },
    repos: {
      getCombinedStatusForRef: vi.fn().mockResolvedValue({ data: { state: 'success', statuses: [] } }),
      getCommit: vi.fn(({ ref }: { ref: string }) =>
        Promise.resolve({ data: ref === 'reviewed1' ? { parents: [{ sha: 'oldbase' }] } : head }),
      ),
    },
    checks: { listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }) },
  });

  const fetchOne = async (mocks: ReturnType<typeof makeMocks>) => {
    vi.mocked(getStateManager).mockReturnValue(makeStateManagerMock({ config: { excludeRepos: [], excludeOrgs: [] } }));
    vi.mocked(getOctokit).mockReturnValueOnce(mocks as never);
    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();
    return prs[0];
  };

  it('keeps needs_changes after a rebase onto a new base with no other change', async () => {
    const mocks = makeMocks(rewrittenHead('newbase', { login: 'testuser' }));
    const pr = await fetchOne(mocks);

    expect(mocks.repos.getCommit).toHaveBeenCalledWith(expect.objectContaining({ ref: 'reviewed1' }));
    expect(pr.latestCommitDate).toBe('2026-02-01T00:00:00Z');
    expect(pr.status).toBe('needs_addressing');
    expect(pr.actionReasons).toContain('needs_changes');
  });

  it('counts an amend on the reviewed parent as addressing the change request', async () => {
    const pr = await fetchOne(makeMocks(rewrittenHead('oldbase', { login: 'testuser' })));

    expect(pr.latestCommitDate).toBe('2026-02-03T00:00:00Z');
    expect(pr.waitReason).toBe('changes_addressed');
  });

  it('counts an amend by an author whose email is linked to no GitHub account', async () => {
    const pr = await fetchOne(makeMocks(rewrittenHead('oldbase', null)));

    expect(pr.latestCommitDate).toBe('2026-02-03T00:00:00Z');
    expect(pr.waitReason).toBe('changes_addressed');
  });
});

const day = (n: number) => `2026-02-0${n}T00:00:00Z`;
const restCommit = (sha: string, login: string, date: string, parents: string[]) => ({
  sha,
  author: { login },
  committer: { login },
  commit: { author: { date }, committer: { date } },
  parents: parents.map((parent) => ({ sha: parent })),
});

describe('fetchPRDetails with a commit list (REST path, #2135)', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';
  const fetchWith = async (state: string, commits: unknown[], getCommit = vi.fn()) => {
    vi.mocked(getStateManager).mockReturnValue(makeStateManagerMock({ config: { excludeRepos: [], excludeOrgs: [] } }));
    const review = {
      state,
      id: 9,
      user: { login: 'maintainer', type: 'User' },
      author_association: 'MEMBER',
      body: 'This misses the empty case.',
      submitted_at: day(3),
      commit_id: 'reviewed',
    };
    const data = {
      id: 1,
      title: 'Test PR',
      created_at: day(1),
      updated_at: day(5),
      head: { sha: 'head' },
      mergeable: true,
      mergeable_state: 'clean',
      body: '',
    };
    vi.mocked(getOctokit).mockReturnValueOnce({
      search: {
        issuesAndPullRequests: vi
          .fn()
          .mockResolvedValue({ data: { total_count: 1, items: [{ html_url: prUrl, pull_request: {} }] } }),
      },
      pulls: {
        get: vi.fn().mockResolvedValue({ data }),
        listReviews: vi.fn().mockResolvedValue({ data: [review] }),
        listReviewComments: vi.fn().mockResolvedValue({ data: [] }),
        listCommits: vi.fn().mockResolvedValue({ data: commits }),
      },
      issues: {
        listComments: vi.fn().mockResolvedValue({ data: [] }),
        listEventsForTimeline: vi.fn().mockResolvedValue({ data: [] }),
      },
      repos: {
        getCommit,
        getCombinedStatusForRef: vi.fn().mockResolvedValue({ data: { state: 'success', statuses: [] } }),
      },
      checks: { listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }) },
    } as never);
    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();
    return prs[0];
  };

  it('keeps needs_changes when the contributor only merged the base branch', async () => {
    const getCommit = vi.fn();
    const pr = await fetchWith(
      'CHANGES_REQUESTED',
      [
        restCommit('reviewed', 'testuser', day(2), ['base']),
        restCommit('head', 'testuser', day(4), ['reviewed', 'main']),
      ],
      getCommit,
    );
    expect(pr.actionReasons).toContain('needs_changes');
    // HEAD and the reviewed commit are both in the list, so neither costs a request.
    expect(getCommit).not.toHaveBeenCalled();
  });

  it("keeps changes_addressed when a maintainer's branch update sits on top of the fix", async () => {
    const pr = await fetchWith('CHANGES_REQUESTED', [
      restCommit('reviewed', 'testuser', day(2), ['base']),
      restCommit('fix', 'testuser', day(4), ['reviewed']),
      restCommit('head', 'maintainer', day(5), ['fix', 'main']),
    ]);
    expect(pr.waitReason).toBe('changes_addressed');
  });

  it('keeps needs_response when the branch was only rebased after a COMMENTED review', async () => {
    const rebased = restCommit('head', 'testuser', day(2), ['newbase']);
    rebased.commit.committer.date = day(4);
    const getCommit = vi.fn().mockResolvedValue({ data: { commit: {}, parents: [{ sha: 'base' }] } });
    const pr = await fetchWith('COMMENTED', [rebased], getCommit);

    expect(getCommit.mock.calls.map(([args]) => args.ref)).toEqual(['reviewed']);
    expect(pr.actionReason).toBe('needs_response');
  });
});

// Most PRMonitor tests in this file use an Octokit without `graphql`, so
// batchFetchPRDetails routes everything to REST. The batched path that real
// `daily` runs take is covered in pr-monitor.graphql-path.test.ts; this one
// checks a single assembled FetchedPR carries the batch signals.
describe('fetchUserOpenPRs assembles PRs from the batched GraphQL path', () => {
  it('builds FetchedPR from the GraphQL node without REST enrichment calls', async () => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({ config: { githubUsername: 'contributor', excludeRepos: [], excludeOrgs: [] } }),
    );
    const prUrl = 'https://github.com/upstream/project/pull/7';
    const graphql = vi.fn().mockResolvedValue({
      pr0: {
        pullRequest: {
          databaseId: 12_345,
          number: 7,
          title: 'Add feature',
          url: prUrl,
          state: 'OPEN',
          isDraft: false,
          mergeable: 'MERGEABLE',
          body: 'Fixes #1',
          createdAt: '2026-02-01T00:00:00Z',
          updatedAt: '2026-02-07T00:00:00Z',
          comments: {
            totalCount: 1,
            nodes: [{ author: { login: 'maintainer' }, body: 'see review', createdAt: '2026-02-05T00:00:00Z' }],
          },
          reviews: {
            totalCount: 1,
            nodes: [
              {
                databaseId: 900,
                state: 'CHANGES_REQUESTED',
                body: 'please fix the test',
                submittedAt: '2026-02-05T00:00:00Z',
                author: { login: 'maintainer' },
              },
            ],
          },
          reviewThreads: { totalCount: 0, nodes: [] },
          forcePushes: { pageInfo: { hasPreviousPage: false }, nodes: [] },
          commits: {
            nodes: [
              {
                commit: {
                  oid: 'sha1',
                  authoredDate: '2026-02-04T00:00:00Z',
                  author: { user: { login: 'contributor' } },
                  status: null,
                  statusCheckRollup: {
                    contexts: {
                      totalCount: 1,
                      nodes: [
                        {
                          __typename: 'CheckRun',
                          name: 'test',
                          conclusion: 'FAILURE',
                          status: 'COMPLETED',
                          startedAt: '2026-02-05T01:00:00Z',
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    });
    const pullsGet = vi.fn();
    mockOctokitInstance = {
      graphql,
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { total_count: 1, items: [{ html_url: prUrl, pull_request: {} }] },
        }),
      },
      pulls: { get: pullsGet },
    };

    const monitor = new PRMonitor('fake-token');
    const result = await monitor.fetchUserOpenPRs();

    expect(graphql).toHaveBeenCalledTimes(1);
    expect(pullsGet).not.toHaveBeenCalled();
    expect(result.failures).toEqual([]);
    expect(result.prs).toHaveLength(1);
    const pr = result.prs[0];
    expect(pr.url).toBe(prUrl);
    expect(pr.reviewDecision).toBe('changes_requested');
    expect(pr.ciStatus).toBe('failing');
    expect(pr.failingCheckNames).toEqual(['test']);
    expect(pr.hasUnrespondedComment).toBe(true);
    expect(pr.lastMaintainerComment?.author).toBe('maintainer');
    expect(pr.status).toBe('needs_addressing');
  });
});

function daysAgo(n: number): string {
  const date = new Date(Date.now() - n * 86_400_000);
  return date.toISOString();
}

describe('fetchPRDetails maintainer-activity dormancy clock (REST path)', () => {
  const prUrl = 'https://github.com/owner/repo/pull/1';

  const makeMocks = (opts: { timeline: unknown[]; commits: unknown[]; reviewComments?: unknown[] }) => ({
    search: {
      issuesAndPullRequests: vi.fn().mockResolvedValue({
        data: {
          total_count: 1,
          items: [
            {
              html_url: prUrl,
              title: 'Test PR',
              pull_request: { html_url: prUrl },
              created_at: daysAgo(120),
              updated_at: daysAgo(1),
            },
          ],
        },
      }),
    },
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          id: 1,
          title: 'Test PR',
          created_at: daysAgo(120),
          updated_at: daysAgo(1),
          head: { sha: 'abc123' },
          mergeable: true,
          mergeable_state: 'clean',
          body: '',
          draft: false,
        },
      }),
      listReviews: vi.fn().mockResolvedValue({ data: [] }),
      listReviewComments: vi.fn().mockResolvedValue({ data: opts.reviewComments ?? [] }),
      listCommits: vi.fn().mockResolvedValue({ data: opts.commits }),
    },
    issues: {
      listComments: vi.fn().mockResolvedValue({
        data: [{ user: { login: 'testuser', type: 'User' }, body: 'Any update?', created_at: daysAgo(1) }],
      }),
      listEventsForTimeline: vi.fn().mockResolvedValue({ data: opts.timeline }),
    },
    repos: {
      getCombinedStatusForRef: vi.fn().mockResolvedValue({ data: { state: 'success', statuses: [] } }),
      getCommit: vi.fn().mockResolvedValue({
        data: { commit: { author: { date: daysAgo(100) } }, author: { login: 'testuser' } },
      }),
    },
    checks: { listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }) },
  });

  beforeEach(() => {
    vi.mocked(getStateManager).mockReturnValue(
      makeStateManagerMock({
        config: {
          githubUsername: 'testuser',
          excludeRepos: [],
          excludeOrgs: [],
          dormantThresholdDays: 30,
          approachingDormantDays: 25,
        },
      }),
    );
  });

  it('counts a maintainer force-push and a maintainer commit as maintainer activity', async () => {
    vi.mocked(getOctokit).mockReturnValueOnce(
      makeMocks({
        timeline: [
          { event: 'committed', created_at: daysAgo(100) },
          { event: 'head_ref_force_pushed', actor: { login: 'maintainer', type: 'User' }, created_at: daysAgo(4) },
        ],
        commits: [
          {
            author: { login: 'maintainer', type: 'User' },
            committer: { login: 'maintainer', type: 'User' },
            commit: { author: { date: daysAgo(65) }, committer: { date: daysAgo(65) } },
          },
        ],
      }) as never,
    );

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    expect(prs).toHaveLength(1);
    expect(prs[0].daysSinceMaintainerActivity).toBeLessThanOrEqual(4);
    expect(prs[0].stalenessTier).toBe('active');
  });

  it('ignores Copilot (user.type Bot) review comments and contributor commits', async () => {
    vi.mocked(getOctokit).mockReturnValueOnce(
      makeMocks({
        timeline: [],
        commits: [
          {
            author: { login: 'testuser', type: 'User' },
            committer: { login: 'web-flow', type: 'User' },
            commit: { author: { date: daysAgo(2) }, committer: { date: daysAgo(2) } },
          },
        ],
        reviewComments: [{ id: 1, user: { login: 'Copilot', type: 'Bot' }, body: 'nit', created_at: daysAgo(3) }],
      }) as never,
    );

    const monitor = new PRMonitor('fake-token');
    const { prs } = await monitor.fetchUserOpenPRs();

    expect(prs).toHaveLength(1);
    expect(prs[0].stalenessTier).toBe('dormant');
  });
});

describe('restActivityEvents', () => {
  it('maps actor events and both commit identities, skipping other event kinds', () => {
    const events = restActivityEvents(
      [
        { event: 'labeled', actor: { login: 'triager', type: 'User' }, created_at: '2026-01-02T00:00:00Z' },
        { event: 'commented', actor: { login: 'someone' }, created_at: '2026-01-03T00:00:00Z' },
      ],
      [
        {
          author: { login: 'a' },
          committer: { login: 'c' },
          commit: { author: { date: '2026-01-04T00:00:00Z' }, committer: { date: '2026-01-05T00:00:00Z' } },
        },
      ],
    );
    expect(events).toEqual([
      { login: 'triager', type: 'User', at: '2026-01-02T00:00:00Z', isPush: false },
      { login: 'a', type: undefined, at: '2026-01-04T00:00:00Z', isPush: true },
      { login: 'c', type: undefined, at: '2026-01-05T00:00:00Z', isPush: true },
    ]);
  });
});

/** Hand the next PRMonitor an Octokit stub without reassigning the shared instance (#1863 tests). */
function useOctokit(get: ReturnType<typeof vi.fn>): void {
  vi.mocked(getOctokit).mockReturnValueOnce({ issues: { get } } as unknown as ReturnType<typeof getOctokit>);
}

describe('PRMonitor fetchPRClosedBy (#1863)', () => {
  beforeEach(() => {
    vi.mocked(getStateManager).mockReturnValue(makeStateManagerMock({ config: {} }));
  });

  it('asks issues.get for the PR and returns the closer login', async () => {
    const get = vi.fn().mockResolvedValue({ data: { closed_by: { login: 'TestUser' } } });
    useOctokit(get);
    const monitor = new PRMonitor('fake-token');
    await expect(monitor.fetchPRClosedBy('https://github.com/owner/repo/pull/42')).resolves.toBe('TestUser');
    expect(get).toHaveBeenCalledWith({ owner: 'owner', repo: 'repo', issue_number: 42 });
  });

  it('returns undefined when GitHub reports no closer', async () => {
    useOctokit(vi.fn().mockResolvedValue({ data: { closed_by: null } }));
    const monitor = new PRMonitor('fake-token');
    await expect(monitor.fetchPRClosedBy('https://github.com/owner/repo/pull/42')).resolves.toBeUndefined();
  });

  it('rejects a non-GitHub URL without calling the API and lets API errors through unchanged', async () => {
    const get = vi.fn().mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    useOctokit(get);
    const monitor = new PRMonitor('fake-token');
    await expect(monitor.fetchPRClosedBy('https://example.com/pull/1')).rejects.toThrow('Invalid PR URL');
    expect(get).not.toHaveBeenCalled();
    await expect(monitor.fetchPRClosedBy('https://github.com/owner/repo/pull/42')).rejects.toMatchObject({
      status: 404,
    });
  });
});
