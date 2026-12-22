/**
 * --json contract tests for the `guidelines` subcommands (#1208 M3).
 *
 * Mocks StateManager + the PR comment fetcher, then snapshots the full
 * shape that the plugin/MCP consume. Catches schema drift on the four new
 * mutating + read commands the same way comments.contract.test.ts does
 * for the `comments` flow.
 *
 * Update on intentional shape changes with:
 *   npx vitest run -u src/commands/guidelines.contract.test.ts
 */

import { describe, it, vi, expect, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  fetchPRCommentBundlesBatch: vi.fn(),
  getGuidelines: vi.fn(),
  setGuidelines: vi.fn(),
  deleteGuidelines: vi.fn(),
  isGuidelinesAvailable: vi.fn(),
  listGuidelinesRepos: vi.fn(),
  getMergedPRs: vi.fn(),
  getClosedPRs: vi.fn(),
  markPRCommentsFetched: vi.fn(),
  markGuidelinesReviewed: vi.fn(),
  getGuidelinesReview: vi.fn(),
  maybeCheckpoint: vi.fn(),
}));

vi.mock('../core/pr-comments-fetcher.js', () => ({
  fetchPRCommentBundlesBatch: mocks.fetchPRCommentBundlesBatch,
}));

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: () => ({
      getGuidelines: mocks.getGuidelines,
      setGuidelines: mocks.setGuidelines,
      deleteGuidelines: mocks.deleteGuidelines,
      isGuidelinesAvailable: mocks.isGuidelinesAvailable,
      listGuidelinesRepos: mocks.listGuidelinesRepos,
      getMergedPRs: mocks.getMergedPRs,
      getClosedPRs: mocks.getClosedPRs,
      markPRCommentsFetched: mocks.markPRCommentsFetched,
      markGuidelinesReviewed: mocks.markGuidelinesReviewed,
      getGuidelinesReview: mocks.getGuidelinesReview,
      reloadIfChanged: () => false,
      batch: (fn: () => void) => fn(),
      getState: () => ({ config: { githubUsername: 'testuser' } }),
    }),
    requireGitHubToken: () => 'fake-token',
    getOctokit: () => ({}) as never,
    maybeCheckpoint: mocks.maybeCheckpoint,
  };
});

import {
  runGuidelinesList,
  runGuidelinesView,
  runGuidelinesStore,
  runGuidelinesReset,
  runFetchCorpus,
} from './guidelines.js';

describe('guidelines --json contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isGuidelinesAvailable.mockReturnValue(true);
    mocks.getMergedPRs.mockReturnValue([]);
    mocks.getClosedPRs.mockReturnValue([]);
  });

  it('list: stored repos matches the golden shape', async () => {
    mocks.listGuidelinesRepos.mockReturnValue(['owner/repo-a', 'owner/repo-b']);
    const result = await runGuidelinesList();
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.list.json');
  });

  it('list: empty in local-unavailable mode matches the golden shape', async () => {
    mocks.listGuidelinesRepos.mockReturnValue([]);
    mocks.isGuidelinesAvailable.mockReturnValue(false);
    const result = await runGuidelinesList();
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.list-local.json');
  });

  it('view: existing guidelines matches the golden shape', async () => {
    mocks.getGuidelines.mockReturnValue(
      '# Contribution Guidelines: owner/repo\n\n## Code Style\n- Use 2-space indent.\n',
    );
    const result = await runGuidelinesView({ repo: 'owner/repo' });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.view.json');
  });

  it('view: no guidelines stored matches the golden shape', async () => {
    mocks.getGuidelines.mockReturnValue(null);
    const result = await runGuidelinesView({ repo: 'owner/repo' });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.view-empty.json');
  });

  it('view: local-unavailable mode matches the golden shape', async () => {
    mocks.getGuidelines.mockReturnValue(null);
    mocks.isGuidelinesAvailable.mockReturnValue(false);
    const result = await runGuidelinesView({ repo: 'owner/repo' });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.view-local.json');
  });

  it('store: persisted content matches the golden shape', async () => {
    const result = await runGuidelinesStore({
      repo: 'owner/repo',
      content: '# Rules\n- be nice\n',
      reviewed: true,
    });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.store.json');
  });

  it('reset: tombstoned existing file matches the golden shape', async () => {
    mocks.getGuidelines.mockReturnValue('# old guidelines');
    const result = await runGuidelinesReset({ repo: 'owner/repo' });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.reset.json');
  });

  it('reset: no-op when no guidelines existed matches the golden shape', async () => {
    mocks.getGuidelines.mockReturnValue(null);
    const result = await runGuidelinesReset({ repo: 'owner/repo' });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/guidelines.reset-noop.json');
  });

  it('fetch-corpus: returns bundles matching the golden shape', async () => {
    const recentTimestamp = new Date().toISOString();
    mocks.getMergedPRs.mockReturnValue([
      {
        url: 'https://github.com/owner/repo/pull/1',
        title: 'fix: parse edge case',
        mergedAt: recentTimestamp,
      },
    ]);
    // Bundle bodies mirror the real fetcher output, which emits them
    // `<github-content>`-fenced (#1372).
    mocks.fetchPRCommentBundlesBatch.mockResolvedValue({
      bundles: [
        {
          prUrl: 'https://github.com/owner/repo/pull/1',
          prTitle: 'fix: parse edge case',
          repo: 'owner/repo',
          mergedAt: recentTimestamp,
          reviews: [
            {
              author: 'maintainer',
              authorAssociation: 'OWNER',
              body: '<github-content label="owner/repo#1" author="maintainer" association="OWNER" source="pr-review">Looks good but please add a test.</github-content>',
              submittedAt: recentTimestamp,
            },
          ],
          reviewComments: [
            {
              author: 'maintainer',
              authorAssociation: 'OWNER',
              body: '<github-content label="owner/repo#1" author="maintainer" association="OWNER" source="pr-review-comment">Use the helper from utils instead.</github-content>',
              path: 'src/parse.ts',
              createdAt: recentTimestamp,
            },
          ],
          issueComments: [
            {
              author: 'maintainer',
              authorAssociation: 'OWNER',
              body: '<github-content label="owner/repo#1" author="maintainer" association="OWNER" source="pr-issue-comment">Thanks for the contribution!</github-content>',
              createdAt: recentTimestamp,
            },
          ],
        },
      ],
      failures: [],
    });

    const result = await runFetchCorpus({ repo: 'owner/repo', limit: 5 });
    // Replace the dynamic timestamp in the JSON before snapshotting so the
    // fixture is stable across test runs.
    const stable = JSON.stringify(result, null, 2).replaceAll(recentTimestamp, '2026-05-04T00:00:00.000Z');
    await expect(stable).toMatchFileSnapshot('./__golden__/guidelines.fetch-corpus.json');
  });

  it('fetch-corpus: empty corpus (no eligible PRs) matches the golden shape', async () => {
    mocks.getMergedPRs.mockReturnValue([]);
    mocks.getClosedPRs.mockReturnValue([]);
    const result = await runFetchCorpus({ repo: 'owner/repo' });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot(
      './__golden__/guidelines.fetch-corpus-empty.json',
    );
  });
});
