/**
 * Tests for the batched GraphQL PR enrichment path (pr-graphql.ts) and its
 * status parity with the REST path (pr-assembly.ts).
 */

import { describe, it, expect, vi } from 'vitest';

// The UNKNOWN-mergeability re-query waits MERGEABLE_RETRY_DELAY_MS; skip the wait.
vi.mock('./concurrency.js', async () => ({
  ...(await vi.importActual<typeof import('./concurrency.js')>('./concurrency.js')),
  sleep: vi.fn().mockResolvedValue(undefined),
}));

import { buildBatchQuery, normalizePRNode, batchFetchPRDetails, BATCH_SIZE, type PRRef } from './pr-graphql.js';
import { assembleFetchedPR, type PRSignals, type AssemblyConfig, type BranchHistory } from './pr-assembly.js';
import { computeCIStatus } from './ci-analysis.js';
import { latestActivityAt } from './daily-logic.js';
import { classifyAttentionBucket } from './pr-attention.js';
import { getLastMaintainerActivity } from './review-analysis.js';

const CONFIG: AssemblyConfig = {
  githubUsername: 'contributor',
  dormantThresholdDays: 30,
  approachingDormantDays: 25,
};

/** A branch known only by its HEAD commit, authored by the contributor. */
const headOnly = (authorDate: string): BranchHistory => ({
  commits: [{ authorDate, authorLogin: 'contributor', isMerge: false }],
});

const ref = (owner: string, repo: string, number: number): PRRef => ({
  owner,
  repo,
  number,
  url: `https://github.com/${owner}/${repo}/pull/${number}`,
});

/** Minimal well-formed GraphQL PR node with sensible empty defaults. */
function makeNode(overrides: Record<string, unknown> = {}): any {
  return {
    databaseId: 12_345,
    number: 7,
    title: 'Add feature',
    url: 'https://github.com/o/r/pull/7',
    state: 'OPEN',
    isDraft: false,
    mergeable: 'MERGEABLE',
    body: '',
    createdAt: '2026-02-01T00:00:00Z',
    updatedAt: '2026-02-07T00:00:00Z',
    comments: { totalCount: 0, nodes: [] },
    reviews: { totalCount: 0, nodes: [] },
    reviewThreads: { totalCount: 0, nodes: [] },
    forcePushes: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    commits: {
      nodes: [
        {
          commit: {
            oid: 'abc123',
            authoredDate: '2026-02-06T00:00:00Z',
            author: { user: { login: 'contributor' } },
            status: null,
            statusCheckRollup: null,
          },
        },
      ],
    },
    ...overrides,
  };
}

describe('buildBatchQuery', () => {
  it('parameterizes owner/repo/number and aliases each PR', () => {
    const { query, variables } = buildBatchQuery([ref('facebook', 'react', 1), ref('vuejs', 'core', 42)]);

    // Aliases and variable references present
    expect(query).toContain('pr0: repository(owner: $o0, name: $r0)');
    expect(query).toContain('pullRequest(number: $n0)');
    expect(query).toContain('pr1: repository(owner: $o1, name: $r1)');
    expect(query).toContain('pullRequest(number: $n1)');
    expect(query).toContain('query batchPRDetails($o0: String!, $r0: String!, $n0: Int!');

    // Values travel as variables, never interpolated into the query body
    expect(variables).toEqual({
      o0: 'facebook',
      r0: 'react',
      n0: 1,
      o1: 'vuejs',
      r1: 'core',
      n1: 42,
    });
    expect(query).not.toContain('facebook');
    expect(query).not.toContain('vuejs');
  });
});

describe('normalizePRNode', () => {
  it('maps a clean node into REST-equivalent signals', () => {
    const node = makeNode({
      mergeable: 'CONFLICTING',
      body: 'Fixes #1',
      comments: {
        totalCount: 1,
        nodes: [{ author: { login: 'maintainer' }, body: 'please rebase', createdAt: '2026-02-03T00:00:00Z' }],
      },
      reviews: {
        totalCount: 1,
        nodes: [
          {
            databaseId: 900,
            state: 'CHANGES_REQUESTED',
            body: 'fix this',
            submittedAt: '2026-02-05T00:00:00Z',
            author: { login: 'maintainer' },
          },
        ],
      },
    });

    const outcome = normalizePRNode(node);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    const d = outcome.data;

    expect(d.id).toBe(12_345);
    expect(d.body).toBe('Fixes #1');
    expect(d.hasMergeConflict).toBe(true); // CONFLICTING
    expect(d.comments).toEqual([
      { user: { login: 'maintainer' }, body: 'please rebase', created_at: '2026-02-03T00:00:00Z' },
    ]);
    expect(d.reviews).toEqual([
      {
        user: { login: 'maintainer' },
        body: 'fix this',
        submitted_at: '2026-02-05T00:00:00Z',
        state: 'CHANGES_REQUESTED',
        id: 900,
        commit_id: null,
      },
    ]);
    expect(d.branchHistory.commits).toEqual([
      expect.objectContaining({
        sha: 'abc123',
        authorDate: '2026-02-06T00:00:00Z',
        authorLogin: 'contributor',
        isMerge: false,
      }),
    ]);
    expect(d.headSha).toBe('abc123');
  });

  it('maps review threads to inline review comments with review + reply ids', () => {
    const node = makeNode({
      reviewThreads: {
        totalCount: 1,
        nodes: [
          {
            comments: {
              totalCount: 2,
              nodes: [
                {
                  databaseId: 1,
                  body: 'nit',
                  createdAt: '2026-02-04T00:00:00Z',
                  author: { login: 'maintainer' },
                  replyTo: null,
                  pullRequestReview: { databaseId: 900 },
                },
                {
                  databaseId: 2,
                  body: 'ack',
                  createdAt: '2026-02-04T01:00:00Z',
                  author: { login: 'contributor' },
                  replyTo: { databaseId: 1 },
                  pullRequestReview: { databaseId: 901 },
                },
              ],
            },
          },
        ],
      },
    });

    const outcome = normalizePRNode(node);
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    expect(outcome.data.reviewComments).toEqual([
      {
        id: 1,
        user: { login: 'maintainer' },
        body: 'nit',
        created_at: '2026-02-04T00:00:00Z',
        in_reply_to_id: undefined,
        pull_request_review_id: 900,
      },
      {
        id: 2,
        user: { login: 'contributor' },
        body: 'ack',
        created_at: '2026-02-04T01:00:00Z',
        in_reply_to_id: 1,
        pull_request_review_id: 901,
      },
    ]);
  });

  it('drops PENDING (draft) reviews to match REST listReviews', () => {
    const node = makeNode({
      reviews: {
        totalCount: 2,
        nodes: [
          { databaseId: 1, state: 'PENDING', body: 'draft', submittedAt: null, author: { login: 'contributor' } },
          {
            databaseId: 2,
            state: 'APPROVED',
            body: '',
            submittedAt: '2026-02-05T00:00:00Z',
            author: { login: 'maintainer' },
          },
        ],
      },
    });
    const outcome = normalizePRNode(node);
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    expect(outcome.data.reviews).toHaveLength(1);
    expect(outcome.data.reviews[0].state).toBe('APPROVED');
  });

  it('restores the REST [bot] suffix on Bot actors so isBotAuthor() still matches', () => {
    const node = makeNode({
      comments: {
        totalCount: 2,
        nodes: [
          { author: { login: 'greptile-apps', __typename: 'Bot' }, body: 'summary', createdAt: '2026-02-03T00:00:00Z' },
          { author: { login: 'maintainer', __typename: 'User' }, body: 'ok', createdAt: '2026-02-04T00:00:00Z' },
        ],
      },
      reviews: {
        totalCount: 1,
        nodes: [
          {
            databaseId: 3,
            state: 'COMMENTED',
            body: 'no issues',
            submittedAt: '2026-02-05T00:00:00Z',
            author: { login: 'pullfrog', __typename: 'Bot' },
          },
        ],
      },
      reviewThreads: {
        totalCount: 1,
        nodes: [
          {
            comments: {
              totalCount: 1,
              nodes: [
                {
                  databaseId: 7,
                  body: 'inline',
                  createdAt: '2026-02-05T00:00:00Z',
                  author: { login: 'boring-cyborg', __typename: 'Bot' },
                  replyTo: null,
                  pullRequestReview: { databaseId: 3 },
                },
              ],
            },
          },
        ],
      },
    });
    const outcome = normalizePRNode(node);
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    expect(outcome.data.comments.map((c) => c.user?.login)).toEqual(['greptile-apps[bot]', 'maintainer']);
    expect(outcome.data.reviews[0].user?.login).toBe('pullfrog[bot]');
    expect(outcome.data.reviewComments[0].user?.login).toBe('boring-cyborg[bot]');
  });

  it('maps authorAssociation, actor type and timeline events for the dormancy clock', () => {
    const node = makeNode({
      comments: {
        totalCount: 1,
        nodes: [
          {
            author: { login: 'maintainer', __typename: 'User' },
            authorAssociation: 'MEMBER',
            body: 'ok',
            createdAt: '2026-02-04T00:00:00Z',
          },
        ],
      },
      timelineItems: {
        nodes: [
          {
            __typename: 'PullRequestCommit',
            commit: {
              authoredDate: '2026-02-02T00:00:00Z',
              committedDate: '2026-02-03T00:00:00Z',
              author: { user: { login: 'maintainer' } },
              committer: { user: null },
            },
          },
          {
            __typename: 'LabeledEvent',
            createdAt: '2026-02-06T00:00:00Z',
            actor: { login: 'labeler', __typename: 'Bot' },
          },
        ],
      },
      forcePushes: {
        pageInfo: { hasPreviousPage: false },
        nodes: [
          {
            __typename: 'HeadRefForcePushedEvent',
            createdAt: '2026-02-05T00:00:00Z',
            actor: { login: 'maintainer', __typename: 'User' },
          },
        ],
      },
    });
    const outcome = normalizePRNode(node);
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    expect(outcome.data.comments[0]).toMatchObject({
      user: { login: 'maintainer', type: 'User' },
      author_association: 'MEMBER',
    });
    expect(outcome.data.activityEvents).toEqual([
      { login: 'maintainer', at: '2026-02-02T00:00:00Z', isPush: true },
      { login: undefined, at: '2026-02-03T00:00:00Z', isPush: true },
      { login: 'labeler[bot]', type: 'Bot', at: '2026-02-06T00:00:00Z', isPush: false },
      { login: 'maintainer', type: 'User', at: '2026-02-05T00:00:00Z', isPush: true },
    ]);
    expect(outcome.data.branchHistory.forcePushes).toEqual([{ at: '2026-02-05T00:00:00Z', beforeSha: undefined }]);
    expect(outcome.data.branchHistory.hasOlderForcePushes).toBe(false);
  });

  it("sees commits pushed by a maintainer's GitHub App (sooperset/mcp-atlassian#1597 shape)", () => {
    // Live GraphQL for that PR: App-authored commits carry
    // author.user.login 'mcp-atlassian-maintainer[bot]'; the contributor's own
    // commits had user null.
    const node = makeNode({
      createdAt: '2026-07-01T00:00:00Z',
      comments: {
        totalCount: 1,
        nodes: [
          {
            author: { login: 'contributor', __typename: 'User' },
            authorAssociation: 'CONTRIBUTOR',
            body: 'Any chance to look at this?',
            createdAt: '2026-09-20T19:00:00Z',
          },
        ],
      },
      timelineItems: {
        nodes: [
          {
            __typename: 'PullRequestCommit',
            commit: {
              authoredDate: '2026-08-18T22:04:28Z',
              committedDate: '2026-08-18T22:04:28Z',
              author: { user: null },
              committer: { user: null },
            },
          },
          {
            __typename: 'PullRequestCommit',
            commit: {
              authoredDate: '2026-09-20T20:51:21Z',
              committedDate: '2026-09-20T20:51:21Z',
              author: { user: { login: 'mcp-atlassian-maintainer[bot]' } },
              committer: { user: { login: 'mcp-atlassian-maintainer[bot]' } },
            },
          },
        ],
      },
    });
    const outcome = normalizePRNode(node);
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    const d = outcome.data;
    const result = getLastMaintainerActivity(
      d.comments,
      d.reviews,
      d.reviewComments,
      d.activityEvents,
      'contributor',
      d.createdAt,
    );
    expect(result.lastMaintainerActivityAt).toBe('2026-09-20T20:51:21Z');
    expect(result.authorPingsSinceMaintainerActivity).toBe(0);
  });

  it('requests timeline items and author associations in the batch query', () => {
    const { query } = buildBatchQuery([ref('o', 'r', 1)]);
    expect(query).toContain('timelineItems(last: 50, itemTypes: [PULL_REQUEST_COMMIT, REVIEW_REQUESTED_EVENT');
    expect(query).toContain('authorAssociation');
  });

  it('requests force-pushes in their own window, so a busy branch cannot push them out', () => {
    const { query } = buildBatchQuery([ref('o', 'r', 1)]);
    expect(query).toContain('forcePushes: timelineItems(last: 20, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT])');
    expect(query).toContain('pageInfo { hasPreviousPage }');
    expect(query.match(/HEAD_REF_FORCE_PUSHED_EVENT/g)).toHaveLength(1);
  });

  it.each([
    ['dropped by a field error', null],
    ['listed without its page info', { pageInfo: null, nodes: [] }],
  ])('sends the PR to REST when the force-push window is %s', (_label, forcePushes) => {
    // Without the window a rebase would read as an answer to a comment; REST lists every force-push.
    expect(normalizePRNode(makeNode({ forcePushes })).kind).toBe('missing');
  });

  it('signals overflow when any connection exceeds its cap', () => {
    expect(normalizePRNode(makeNode({ comments: { totalCount: 101, nodes: [] } })).kind).toBe('overflow');
    expect(normalizePRNode(makeNode({ reviews: { totalCount: 51, nodes: [] } })).kind).toBe('overflow');
    expect(normalizePRNode(makeNode({ reviewThreads: { totalCount: 51, nodes: [] } })).kind).toBe('overflow');
    expect(
      normalizePRNode(
        makeNode({
          reviewThreads: { totalCount: 1, nodes: [{ comments: { totalCount: 21, nodes: [] } }] },
        }),
      ).kind,
    ).toBe('overflow');
  });

  it('signals overflow when the CI status-check rollup exceeds its cap', () => {
    // A failing check beyond the 100-context cap would otherwise be silently
    // dropped and mislabel the PR as passing — so overflow → REST.
    const node = makeNode({
      commits: {
        nodes: [
          {
            commit: {
              oid: 'abc',
              authoredDate: '2026-02-06T00:00:00Z',
              author: { user: { login: 'contributor' } },
              status: null,
              statusCheckRollup: { contexts: { totalCount: 101, nodes: [] } },
            },
          },
        ],
      },
    });
    expect(normalizePRNode(node).kind).toBe('overflow');
  });

  it('signals missing for a null node or a node without a databaseId', () => {
    expect(normalizePRNode(null).kind).toBe('missing');
    expect(normalizePRNode(undefined).kind).toBe('missing');
    expect(normalizePRNode(makeNode({ databaseId: null })).kind).toBe('missing');
  });

  it('maps check runs from the rollup and combined statuses from commit.status', () => {
    const node = makeNode({
      commits: {
        nodes: [
          {
            commit: {
              oid: 'abc',
              authoredDate: '2026-02-06T00:00:00Z',
              author: { user: { login: 'contributor' } },
              status: {
                state: 'SUCCESS',
                contexts: [{ context: 'ci/travis', state: 'SUCCESS', description: 'passed' }],
              },
              statusCheckRollup: {
                contexts: {
                  totalCount: 2,
                  nodes: [
                    {
                      __typename: 'CheckRun',
                      name: 'build',
                      conclusion: 'FAILURE',
                      status: 'COMPLETED',
                      startedAt: '2026-02-06T00:00:00Z',
                    },
                    // StatusContext entries in the rollup are ignored here (read from commit.status)
                    { __typename: 'StatusContext', context: 'ci/travis', state: 'SUCCESS', description: 'passed' },
                  ],
                },
              },
            },
          },
        ],
      },
    });
    const outcome = normalizePRNode(node);
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    // Failing check run dominates -> failing
    expect(outcome.data.ciStatus.status).toBe('failing');
    expect(outcome.data.ciStatus.failingCheckNames).toEqual(['build']);
  });
});

type RollupWorkflowRun = { workflow: { databaseId: number } } | null;
const CI_WORKFLOW: RollupWorkflowRun = { workflow: { databaseId: 100 } };
const DOCS_WORKFLOW: RollupWorkflowRun = { workflow: { databaseId: 200 } };

const buildRun = (workflowRun: RollupWorkflowRun, conclusion: string, startedAt: string) => ({
  conclusion,
  startedAt,
  __typename: 'CheckRun',
  name: 'build',
  status: 'COMPLETED',
  checkSuite: { workflowRun },
});

const ciStatusForRollup = (nodes: unknown[]) => {
  const commit = {
    oid: 'abc',
    authoredDate: '2026-02-06T00:00:00Z',
    author: { user: { login: 'contributor' } },
    status: null,
    statusCheckRollup: { contexts: { nodes, totalCount: nodes.length } },
  };
  const outcome = normalizePRNode(makeNode({ commits: { nodes: [{ commit }] } }));
  if (outcome.kind !== 'ok') throw new Error('expected ok');
  return outcome.data.ciStatus;
};

describe('normalizePRNode same-named jobs across workflows (#1917)', () => {
  it('keeps an earlier failure when a same-named job in another workflow passes later', () => {
    const ciStatus = ciStatusForRollup([
      buildRun(CI_WORKFLOW, 'FAILURE', '2026-02-06T00:00:00Z'),
      buildRun(DOCS_WORKFLOW, 'SUCCESS', '2026-02-06T00:01:00Z'),
    ]);
    expect(ciStatus.status).toBe('failing');
    expect(ciStatus.failingCheckNames).toEqual(['build']);
  });

  it('still drops a superseded failure when the same workflow is re-triggered', () => {
    const ciStatus = ciStatusForRollup([
      buildRun(CI_WORKFLOW, 'FAILURE', '2026-02-06T00:00:00Z'),
      buildRun(CI_WORKFLOW, 'SUCCESS', '2026-02-06T00:01:00Z'),
    ]);
    expect(ciStatus.status).toBe('passing');
  });

  it('collapses a cancelled earlier run of the same workflow into the later passing one', () => {
    // A push run cancelled by a shared concurrency group, then the pull_request run.
    const ciStatus = ciStatusForRollup([
      buildRun(CI_WORKFLOW, 'CANCELLED', '2026-02-06T00:00:00Z'),
      buildRun(CI_WORKFLOW, 'SUCCESS', '2026-02-06T00:01:00Z'),
    ]);
    expect(ciStatus.status).toBe('passing');
  });

  it('keeps a third-party check run (no workflow run) apart from a same-named Actions job', () => {
    const ciStatus = ciStatusForRollup([
      buildRun(null, 'FAILURE', '2026-02-06T00:00:00Z'),
      buildRun(CI_WORKFLOW, 'SUCCESS', '2026-02-06T00:01:00Z'),
    ]);
    expect(ciStatus.status).toBe('failing');
    expect(ciStatus.failingCheckNames).toEqual(['build']);
  });
});

const lintRun = (conclusion: string | null, status: string) => ({
  ...buildRun(CI_WORKFLOW, 'SUCCESS', '2026-02-06T00:00:00Z'),
  conclusion,
  status,
  name: 'lint',
});

describe('normalizePRNode CI status with no checks (#1918)', () => {
  it('reads unknown, not passing, when the commit has no check runs and no statuses', () => {
    expect(ciStatusForRollup([]).status).toBe('unknown');
  });

  it('reads unknown when the commit has no rollup at all', () => {
    const outcome = normalizePRNode(makeNode());
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    expect(outcome.data.ciStatus.status).toBe('unknown');
  });

  it('still reads passing when every check passed', () => {
    const ciStatus = ciStatusForRollup([buildRun(CI_WORKFLOW, 'SUCCESS', '2026-02-06T00:00:00Z')]);
    expect(ciStatus.status).toBe('passing');
  });

  it('still reads failing for a mix of passing and failing checks', () => {
    const ciStatus = ciStatusForRollup([
      buildRun(CI_WORKFLOW, 'SUCCESS', '2026-02-06T00:00:00Z'),
      lintRun('FAILURE', 'COMPLETED'),
    ]);
    expect(ciStatus.status).toBe('failing');
    expect(ciStatus.failingCheckNames).toEqual(['lint']);
  });

  it('still reads pending for a mix of passing and running checks', () => {
    const ciStatus = ciStatusForRollup([
      buildRun(CI_WORKFLOW, 'SUCCESS', '2026-02-06T00:00:00Z'),
      lintRun(null, 'IN_PROGRESS'),
    ]);
    expect(ciStatus.status).toBe('pending');
  });
});

describe('batchFetchPRDetails', () => {
  it('routes every PR to REST when the client has no graphql method', async () => {
    const octokit = {} as any;
    const refs = [ref('o', 'r', 1), ref('o', 'r', 2)];
    const result = await batchFetchPRDetails(octokit, refs);
    expect(result.resolved.size).toBe(0);
    expect(result.restFallbackUrls).toEqual(refs.map((r) => r.url));
  });

  it('resolves PRs returned by a successful batch query', async () => {
    const graphql = vi.fn().mockResolvedValue({
      pr0: { pullRequest: makeNode({ databaseId: 1 }) },
      pr1: { pullRequest: makeNode({ databaseId: 2 }) },
    });
    const octokit = { graphql } as any;
    const refs = [ref('o', 'r', 1), ref('o', 'r', 2)];

    const result = await batchFetchPRDetails(octokit, refs);
    expect(result.resolved.size).toBe(2);
    expect(result.resolved.get(refs[0].url)?.id).toBe(1);
    expect(result.restFallbackUrls).toEqual([]);
    expect(graphql).toHaveBeenCalledTimes(1);
  });

  it('falls back only the failed PR on a partial-data GraphQL error', async () => {
    // octokit's GraphqlResponseError attaches resolved aliases to `.data`.
    const err = Object.assign(new Error('one node errored'), {
      data: { pr0: { pullRequest: makeNode({ databaseId: 1 }) }, pr1: { pullRequest: null } },
    });
    const graphql = vi.fn().mockRejectedValue(err);
    const octokit = { graphql } as any;
    const refs = [ref('o', 'r', 1), ref('o', 'r', 2)];

    const result = await batchFetchPRDetails(octokit, refs);
    expect(result.resolved.size).toBe(1);
    expect(result.resolved.get(refs[0].url)?.id).toBe(1);
    expect(result.restFallbackUrls).toEqual([refs[1].url]);
  });

  it('falls back the whole batch on a non-partial GraphQL error', async () => {
    const graphql = vi.fn().mockRejectedValue(new Error('network blip'));
    const octokit = { graphql } as any;
    const refs = [ref('o', 'r', 1), ref('o', 'r', 2)];

    const result = await batchFetchPRDetails(octokit, refs);
    expect(result.resolved.size).toBe(0);
    expect(result.restFallbackUrls).toEqual(refs.map((r) => r.url));
  });

  it('routes cap-overflow PRs to REST while keeping clean PRs', async () => {
    const graphql = vi.fn().mockResolvedValue({
      pr0: { pullRequest: makeNode({ databaseId: 1, comments: { totalCount: 200, nodes: [] } }) },
      pr1: { pullRequest: makeNode({ databaseId: 2 }) },
    });
    const octokit = { graphql } as any;
    const refs = [ref('o', 'r', 1), ref('o', 'r', 2)];

    const result = await batchFetchPRDetails(octokit, refs);
    expect(result.resolved.size).toBe(1);
    expect(result.resolved.has(refs[1].url)).toBe(true);
    expect(result.restFallbackUrls).toEqual([refs[0].url]);
  });

  it('rethrows fatal (rate-limit / auth) errors', async () => {
    const err = Object.assign(new Error('Bad credentials'), { status: 401 });
    const graphql = vi.fn().mockRejectedValue(err);
    const octokit = { graphql } as any;

    await expect(batchFetchPRDetails(octokit, [ref('o', 'r', 1)])).rejects.toThrow('Bad credentials');
  });

  it('rethrows a GraphQL-native RATE_LIMITED error (HTTP 200, no status, errors[])', async () => {
    // GitHub's primary GraphQL rate limit: HTTP 200 with an errors[] entry and no
    // numeric status — must NOT be silently absorbed into the REST fallback.
    const err = Object.assign(new Error('API rate limit exceeded'), {
      errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for installation' }],
      data: null,
    });
    const graphql = vi.fn().mockRejectedValue(err);
    const octokit = { graphql } as any;

    await expect(batchFetchPRDetails(octokit, [ref('o', 'r', 1)])).rejects.toThrow('rate limit exceeded');
  });

  it('rethrows RATE_LIMITED even when partial data is attached', async () => {
    const err = Object.assign(new Error('rate limited mid-batch'), {
      errors: [{ type: 'RATE_LIMITED' }],
      data: { pr0: { pullRequest: makeNode({ databaseId: 1 }) }, pr1: { pullRequest: null } },
    });
    const graphql = vi.fn().mockRejectedValue(err);
    const octokit = { graphql } as any;

    await expect(batchFetchPRDetails(octokit, [ref('o', 'r', 1), ref('o', 'r', 2)])).rejects.toThrow(
      'rate limited mid-batch',
    );
  });

  it('re-queries only the UNKNOWN-mergeability PRs, once, and takes the settled answer', async () => {
    const refs = [ref('o', 'clean', 1), ref('o', 'pending', 2)];
    const graphql = vi
      .fn()
      .mockResolvedValueOnce({
        pr0: { pullRequest: makeNode({ databaseId: 1 }) },
        pr1: { pullRequest: makeNode({ databaseId: 2, mergeable: 'UNKNOWN' }) },
      })
      .mockResolvedValueOnce({ pr0: { pullRequest: makeNode({ databaseId: 2, mergeable: 'CONFLICTING' }) } });

    const result = await batchFetchPRDetails({ graphql } as any, refs);

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[1][1]).toEqual({ o0: 'o', r0: 'pending', n0: 2 });
    expect(result.resolved.get(refs[0].url)?.hasMergeConflict).toBe(false);
    expect(result.resolved.get(refs[1].url)?.hasMergeConflict).toBe(true);
    expect(result.restFallbackUrls).toEqual([]);
  });

  it('carries an explicit null when mergeability is still UNKNOWN after the re-query', async () => {
    const refs = [ref('o', 'pending', 2)];
    const graphql = vi.fn().mockResolvedValue({ pr0: { pullRequest: makeNode({ mergeable: 'UNKNOWN' }) } });

    const result = await batchFetchPRDetails({ graphql } as any, refs);

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(result.resolved.get(refs[0].url)?.hasMergeConflict).toBeNull();
  });

  it('keeps first-pass data when the re-query returns a null node', async () => {
    const refs = [ref('o', 'pending', 2)];
    const graphql = vi
      .fn()
      .mockResolvedValueOnce({ pr0: { pullRequest: makeNode({ title: 'first pass', mergeable: 'UNKNOWN' }) } })
      .mockResolvedValueOnce({ pr0: { pullRequest: null } });

    const result = await batchFetchPRDetails({ graphql } as any, refs);

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(result.resolved.get(refs[0].url)).toMatchObject({ title: 'first pass', hasMergeConflict: null });
    expect(result.restFallbackUrls).toEqual([]);
  });

  it('keeps first-pass data when the re-query fails, even on a rate limit', async () => {
    const refs = [ref('o', 'pending', 2)];
    const graphql = vi
      .fn()
      .mockResolvedValueOnce({ pr0: { pullRequest: makeNode({ mergeable: 'UNKNOWN' }) } })
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }));

    const result = await batchFetchPRDetails({ graphql } as any, refs);

    expect(result.resolved.get(refs[0].url)?.hasMergeConflict).toBeNull();
    expect(result.restFallbackUrls).toEqual([]);
  });

  it('splits large ref sets into multiple batches', async () => {
    const graphql = vi.fn().mockImplementation((_q: string, vars: Record<string, unknown>) => {
      // Echo back a node per alias present in the variables.
      const resp: Record<string, unknown> = {};
      let i = 0;
      while (`o${i}` in vars) {
        resp[`pr${i}`] = { pullRequest: makeNode({ databaseId: 1000 + i }) };
        i++;
      }
      return Promise.resolve(resp);
    });
    const octokit = { graphql } as any;
    const refs = Array.from({ length: BATCH_SIZE * 2 + 1 }, (_, i) => ref('o', 'r', i + 1));

    const result = await batchFetchPRDetails(octokit, refs);
    expect(result.resolved.size).toBe(refs.length);
    expect(graphql).toHaveBeenCalledTimes(3); // ceil(21/10)
  });
});

/**
 * Same underlying PR, expressed once as a GraphQL node and once as
 * hand-written REST-equivalent signals. Both go through assembleFetchedPR;
 * the resulting FetchedPR must be identical. This is the acceptance criterion:
 * the transport must not change the computed status.
 */
async function assembleFromGraphQL(node: any) {
  const outcome = normalizePRNode(node);
  if (outcome.kind !== 'ok') throw new Error('expected ok');
  const d = outcome.data;
  const signals: PRSignals = {
    prUrl: 'https://github.com/o/r/pull/7',
    owner: 'o',
    repo: 'r',
    number: 7,
    id: d.id,
    title: d.title === '' ? 'PR' : d.title,
    body: d.body,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    hasMergeConflict: d.hasMergeConflict ?? false,
    comments: d.comments,
    reviews: d.reviews,
    reviewComments: d.reviewComments,
    ciStatus: d.ciStatus,
  };
  return assembleFetchedPR(signals, CONFIG, async () => d.branchHistory);
}

describe('GraphQL vs REST status parity', () => {
  it('produces identical results for a changes-requested + failing-CI PR', async () => {
    const node = makeNode({
      title: 'PR',
      comments: {
        totalCount: 1,
        nodes: [{ author: { login: 'contributor' }, body: 'ready', createdAt: '2026-02-01T00:00:00Z' }],
      },
      reviews: {
        totalCount: 1,
        nodes: [
          {
            databaseId: 900,
            state: 'CHANGES_REQUESTED',
            body: 'please fix',
            submittedAt: '2026-02-05T00:00:00Z',
            author: { login: 'maintainer' },
          },
        ],
      },
      commits: {
        nodes: [
          {
            commit: {
              oid: 'sha1',
              authoredDate: '2026-02-04T00:00:00Z', // before the review -> not addressed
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
    });

    const prGraphql = await assembleFromGraphQL(node);

    // Hand-written REST-equivalent signals for the SAME PR.
    const restSignals: PRSignals = {
      prUrl: 'https://github.com/o/r/pull/7',
      owner: 'o',
      repo: 'r',
      number: 7,
      id: 12_345,
      title: 'PR',
      body: '',
      createdAt: '2026-02-01T00:00:00Z',
      updatedAt: '2026-02-07T00:00:00Z',
      hasMergeConflict: false,
      comments: [{ user: { login: 'contributor' }, body: 'ready', created_at: '2026-02-01T00:00:00Z' }],
      reviews: [
        {
          user: { login: 'maintainer' },
          body: 'please fix',
          submitted_at: '2026-02-05T00:00:00Z',
          state: 'CHANGES_REQUESTED',
          id: 900,
        },
      ],
      reviewComments: [],
      ciStatus: computeCIStatus(
        [{ name: 'test', conclusion: 'failure', status: 'completed', started_at: '2026-02-05T01:00:00Z' }],
        { state: 'success', statuses: [] },
      ),
    };
    const prRest = await assembleFetchedPR(restSignals, CONFIG, async () => headOnly('2026-02-04T00:00:00Z'));

    expect(prGraphql).toEqual(prRest);
    expect(prGraphql.status).toBe('needs_addressing');
    // The changes-requested review body also counts as an unresponded maintainer
    // comment, so needs_response is the primary reason; needs_changes/failing_ci
    // are secondary.
    expect(prGraphql.actionReason).toBe('needs_response');
    expect(prGraphql.actionReasons).toEqual(['needs_response', 'needs_changes', 'failing_ci']);
    expect(prGraphql.ciStatus).toBe('failing');
    expect(prGraphql.reviewDecision).toBe('changes_requested');
  });

  it('produces identical results for an approved + passing PR (merge conflict)', async () => {
    const node = makeNode({
      title: 'PR',
      mergeable: 'CONFLICTING',
      reviews: {
        totalCount: 1,
        nodes: [
          {
            databaseId: 5,
            state: 'APPROVED',
            body: 'lgtm',
            submittedAt: '2026-02-06T00:00:00Z',
            author: { login: 'maintainer' },
          },
        ],
      },
      commits: {
        nodes: [
          {
            commit: {
              oid: 'sha2',
              authoredDate: '2026-02-06T00:00:00Z',
              author: { user: { login: 'contributor' } },
              status: { state: 'SUCCESS', contexts: [{ context: 'ci', state: 'SUCCESS', description: null }] },
              statusCheckRollup: null,
            },
          },
        ],
      },
    });
    const prGraphql = await assembleFromGraphQL(node);

    const restSignals: PRSignals = {
      prUrl: 'https://github.com/o/r/pull/7',
      owner: 'o',
      repo: 'r',
      number: 7,
      id: 12_345,
      title: 'PR',
      body: '',
      createdAt: '2026-02-01T00:00:00Z',
      updatedAt: '2026-02-07T00:00:00Z',
      hasMergeConflict: true,
      comments: [],
      reviews: [
        { user: { login: 'maintainer' }, body: 'lgtm', submitted_at: '2026-02-06T00:00:00Z', state: 'APPROVED', id: 5 },
      ],
      reviewComments: [],
      ciStatus: computeCIStatus([], {
        state: 'success',
        statuses: [{ context: 'ci', state: 'success', description: null }],
      }),
    };
    const prRest = await assembleFetchedPR(restSignals, CONFIG, async () => {});

    expect(prGraphql).toEqual(prRest);
    // Merge conflict takes priority in the needs_addressing tree.
    expect(prGraphql.status).toBe('needs_addressing');
    expect(prGraphql.actionReason).toBe('merge_conflict');
    expect(prGraphql.hasMergeConflict).toBe(true);
  });

  // #1840: both paths ignore bot reviews. GraphQL reports an App as
  // `__typename: 'Bot'` with a bare login; REST as `name[bot]` + `type: 'Bot'`.
});

describe('GraphQL vs REST status parity: bot reviews', () => {
  const botGraphQL = {
    author: { login: 'coderabbitai', __typename: 'Bot' },
    body: 'automated review',
    databaseId: 5,
    state: 'APPROVED',
    submittedAt: '2026-02-06T00:00:00Z',
  };
  const botRest = {
    body: 'automated review',
    id: 5,
    state: 'APPROVED',
    submitted_at: '2026-02-06T00:00:00Z',
    user: { login: 'coderabbitai[bot]', type: 'Bot' },
  };
  const baseSignals: PRSignals = {
    prUrl: 'https://github.com/o/r/pull/7',
    owner: 'o',
    repo: 'r',
    number: 7,
    id: 12_345,
    title: 'PR',
    body: '',
    createdAt: '2026-02-01T00:00:00Z',
    updatedAt: '2026-02-07T00:00:00Z',
    hasMergeConflict: false,
    comments: [],
    reviews: [],
    reviewComments: [],
    ciStatus: computeCIStatus([], { state: 'success', statuses: [] }),
  };
  const commit = headOnly('2026-02-04T00:00:00Z');

  it('does not treat a PR approved only by a bot as approved', async () => {
    const node = makeNode({ title: 'PR', reviews: { totalCount: 1, nodes: [botGraphQL] } });
    const prGraphql = await assembleFromGraphQL(node);
    const prRest = await assembleFetchedPR({ ...baseSignals, reviews: [botRest] }, CONFIG, async () => commit);

    expect(prGraphql.reviewDecision).toBe('review_required');
    expect(prRest.reviewDecision).toBe('review_required');
    expect(prGraphql.waitReason).toBe('pending_review');
    expect(prRest.waitReason).toBe('pending_review');
  });

  it('reports changes_requested when a bot approves and a human requests changes', async () => {
    const human = {
      databaseId: 6,
      state: 'CHANGES_REQUESTED',
      body: 'please fix',
      submittedAt: '2026-02-05T00:00:00Z',
      author: { login: 'maintainer' },
    };
    const node = makeNode({ title: 'PR', reviews: { totalCount: 2, nodes: [botGraphQL, human] } });
    const prGraphql = await assembleFromGraphQL(node);
    const prRest = await assembleFetchedPR(
      {
        ...baseSignals,
        reviews: [
          botRest,
          {
            user: { login: 'maintainer' },
            body: 'please fix',
            submitted_at: '2026-02-05T00:00:00Z',
            state: 'CHANGES_REQUESTED',
            id: 6,
          },
        ],
      },
      CONFIG,
      async () => commit,
    );

    expect(prGraphql.reviewDecision).toBe('changes_requested');
    expect(prRest.reviewDecision).toBe('changes_requested');
  });

  it('keeps changes_addressed when a bot requests changes after the fix commit', async () => {
    const humanCR = {
      author: { login: 'maintainer' },
      body: 'please fix',
      databaseId: 6,
      state: 'CHANGES_REQUESTED',
      submittedAt: '2026-02-03T00:00:00Z',
    };
    const fixCommit = {
      commit: {
        author: { user: { login: 'contributor' } },
        authoredDate: '2026-02-04T00:00:00Z',
        oid: 'fix1',
        status: null,
        statusCheckRollup: null,
      },
    };
    const node = makeNode({
      commits: { nodes: [fixCommit] },
      reviews: { nodes: [humanCR, { ...botGraphQL, state: 'CHANGES_REQUESTED' }], totalCount: 2 },
      title: 'PR',
    });
    const prGraphql = await assembleFromGraphQL(node);
    const prRest = await assembleFetchedPR(
      {
        ...baseSignals,
        reviews: [
          {
            body: 'please fix',
            id: 6,
            state: 'CHANGES_REQUESTED',
            submitted_at: '2026-02-03T00:00:00Z',
            user: { login: 'maintainer' },
          },
          { ...botRest, state: 'CHANGES_REQUESTED' },
        ],
      },
      CONFIG,
      async () => commit,
    );

    expect(prGraphql.waitReason).toBe('changes_addressed');
    expect(prRest.waitReason).toBe('changes_addressed');
  });
});

// #1919: amend and rebase keep the author date; only the committer date moves.
describe('amended HEAD commit (author date before the review, committer date after)', () => {
  it('counts as addressing the changes request', async () => {
    const review = {
      author: { login: 'maintainer' },
      body: 'please fix',
      databaseId: 6,
      state: 'CHANGES_REQUESTED',
      submittedAt: '2026-02-03T00:00:00Z',
    };
    const amended = {
      commit: {
        author: { user: { login: 'contributor' } },
        authoredDate: '2026-02-02T00:00:00Z',
        committedDate: '2026-02-04T00:00:00Z',
        committer: { user: { login: 'contributor' } },
        oid: 'amended1',
        status: null,
        statusCheckRollup: null,
      },
    };
    const node = makeNode({ commits: { nodes: [amended] }, reviews: { nodes: [review], totalCount: 1 } });
    const pr = await assembleFromGraphQL(node);

    expect(pr.latestCommitDate).toBe('2026-02-04T00:00:00Z');
    expect(pr.waitReason).toBe('changes_addressed');
  });
});

// #2042: amend and rebase both move only the committer date. The reviewed
// commit's parent tells them apart: an amend keeps it, a rebase replaces it.
const linkedAuthor = { email: 'me@example.com', user: { login: 'contributor' } };
const rewrittenHead = (parent: string, author: { email: string; user: { login: string } | null }) => ({
  commit: {
    author,
    authoredDate: '2026-02-02T00:00:00Z',
    committedDate: '2026-02-04T00:00:00Z',
    committer: author,
    oid: 'head2',
    parents: { nodes: [{ oid: parent }] },
    status: null,
    statusCheckRollup: null,
  },
});

describe('HEAD commit rewritten by its author after a change request', () => {
  const review = {
    author: { login: 'maintainer' },
    body: '',
    databaseId: 6,
    state: 'CHANGES_REQUESTED',
    submittedAt: '2026-02-03T00:00:00Z',
    commit: { oid: 'reviewed1', parents: { nodes: [{ oid: 'oldbase' }] } },
  };
  const assemble = (head: ReturnType<typeof rewrittenHead>) =>
    assembleFromGraphQL(makeNode({ commits: { nodes: [head] }, reviews: { nodes: [review], totalCount: 1 } }));

  it('keeps needs_changes after a rebase onto a new base with no other change', async () => {
    const pr = await assemble(rewrittenHead('newbase', linkedAuthor));

    expect(pr.latestCommitDate).toBe('2026-02-02T00:00:00Z');
    expect(pr.status).toBe('needs_addressing');
    expect(pr.actionReasons).toContain('needs_changes');
  });

  it('counts an amend on the reviewed parent as addressing the change request', async () => {
    const pr = await assemble(rewrittenHead('oldbase', linkedAuthor));

    expect(pr.latestCommitDate).toBe('2026-02-04T00:00:00Z');
    expect(pr.waitReason).toBe('changes_addressed');
  });

  it('counts an amend by an author whose email is linked to no GitHub account', async () => {
    const pr = await assemble(rewrittenHead('oldbase', { email: 'me@example.com', user: null }));

    expect(pr.latestCommitDate).toBe('2026-02-04T00:00:00Z');
    expect(pr.waitReason).toBe('changes_addressed');
  });
});

// #1713 follow-up: override auto-clear keys on latestActivityAt, which falls
// back to updatedAt when latestCommitDate is absent. A PR with no human
// comments never needed the commit for status, so the GraphQL path used to
// drop the commit date it already had.
describe('assembleFetchedPR commit date for PRs without human comments', () => {
  const signals: PRSignals = {
    prUrl: 'https://github.com/o/r/pull/7',
    owner: 'o',
    repo: 'r',
    number: 7,
    id: 12_345,
    title: 'PR',
    body: '',
    createdAt: '2026-02-01T00:00:00Z',
    updatedAt: '2026-02-09T00:00:00Z',
    hasMergeConflict: false,
    comments: [],
    reviews: [],
    reviewComments: [],
    ciStatus: computeCIStatus(
      [{ name: 'test', conclusion: 'failure', status: 'completed', started_at: '2026-02-05T01:00:00Z' }],
      { state: 'success', statuses: [] },
    ),
  };
  const commit = headOnly('2026-02-04T00:00:00Z');

  it('records a commit it already has, so latestActivityAt ignores updatedAt-only bumps', async () => {
    const pr = await assembleFetchedPR(signals, CONFIG, commit);
    expect(pr.latestCommitDate).toBe('2026-02-04T00:00:00Z');
    expect(latestActivityAt(pr)).toBe('2026-02-04T00:00:00Z');
  });

  it('still skips the lazy REST fetch when status does not need the commit, with the same status', async () => {
    const fetchCommit = vi.fn().mockResolvedValue(commit);
    const lazy = await assembleFetchedPR(signals, CONFIG, fetchCommit);
    const known = await assembleFetchedPR(signals, CONFIG, commit);
    expect(fetchCommit).not.toHaveBeenCalled();
    expect(lazy.latestCommitDate).toBeUndefined();
    expect(lazy.status).toBe(known.status);
    expect(lazy.actionReason).toBe(known.actionReason);
  });
});

// A deploy job held by an environment approval is a maintainer-side gate:
// the PR must not read as passing, and must not age into the stuck-CI
// rerun bucket the contributor cannot act on.
describe('assembleFetchedPR with an environment approval gate', () => {
  it('stays waiting_on_maintainer and out of stuck_ci however long it waits', async () => {
    const pr = await assembleFetchedPR(
      {
        prUrl: 'https://github.com/o/r/pull/7',
        owner: 'o',
        repo: 'r',
        number: 7,
        id: 12_345,
        title: 'PR',
        body: '',
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
        hasMergeConflict: false,
        comments: [],
        reviews: [],
        reviewComments: [],
        ciStatus: computeCIStatus(
          [
            { name: 'test', conclusion: 'success', status: 'completed', started_at: '2026-01-01T01:00:00Z' },
            { name: 'deploy', conclusion: null, status: 'waiting', started_at: '2026-01-01T01:05:00Z' },
          ],
          { state: 'success', statuses: [] },
        ),
      },
      CONFIG,
      headOnly('2026-01-01T00:00:00Z'),
    );

    expect(pr.status).toBe('waiting_on_maintainer');
    expect(pr.ciStatus).not.toBe('passing');
    expect(pr.daysSinceActivity).toBeGreaterThan(3);
    expect(classifyAttentionBucket(pr)).not.toBe('stuck_ci');
  });
});

/** A force-push on day `day` that replaced the HEAD `beforeOid`, whose parent was `base`. */
const forcePushOnBase = (day: number, beforeOid: string) => ({
  __typename: 'HeadRefForcePushedEvent',
  createdAt: `2026-02-0${day}T00:00:00Z`,
  actor: { login: 'contributor' },
  beforeCommit: { oid: beforeOid, parents: { nodes: [{ oid: 'base' }] } },
});

describe('GraphQL branch history (#2135)', () => {
  const actor = { email: null, user: { login: 'contributor' } };
  const commitNode = (oid: string, day: number, parents: string[], committedDay = day) => ({
    oid,
    author: actor,
    committer: actor,
    authoredDate: `2026-02-0${day}T00:00:00Z`,
    committedDate: `2026-02-0${committedDay}T00:00:00Z`,
    parents: { nodes: parents.map((parent) => ({ oid: parent })) },
  });
  const timelineCommit = (commit: ReturnType<typeof commitNode>) => ({ commit, __typename: 'PullRequestCommit' });
  const headOf = (commit: ReturnType<typeof commitNode>) => ({
    nodes: [{ commit: { ...commit, status: null, statusCheckRollup: null } }],
  });
  const reviewed = commitNode('reviewed', 2, ['base']);
  const changeRequest = {
    author: { login: 'maintainer' },
    body: '',
    databaseId: 6,
    state: 'CHANGES_REQUESTED',
    submittedAt: '2026-02-03T00:00:00Z',
    commit: { oid: 'reviewed', parents: { nodes: [{ oid: 'base' }] } },
  };

  it('asks for both parents of each commit and for the HEAD a force-push replaced', () => {
    const { query } = buildBatchQuery([ref('o', 'r', 1)]);
    expect(query.match(/parents\(first: 2\)/g)).toHaveLength(2);
    expect(query).toContain('beforeCommit { oid parents(first: 1)');
  });

  it('a merge of the base branch leaves the change request open', async () => {
    const merge = commitNode('merge', 4, ['reviewed', 'main']);
    const pr = await assembleFromGraphQL(
      makeNode({
        commits: headOf(merge),
        reviews: { nodes: [changeRequest], totalCount: 1 },
        timelineItems: { nodes: [timelineCommit(reviewed), timelineCommit(merge)] },
      }),
    );
    expect(pr.actionReasons).toContain('needs_changes');
  });

  it('finds the fix under a merge, wherever HEAD sits in the timeline', async () => {
    const fix = commitNode('fix', 4, ['reviewed']);
    const merge = commitNode('merge', 5, ['fix', 'main']);
    const node = makeNode({
      commits: headOf(merge),
      reviews: { nodes: [changeRequest], totalCount: 1 },
      timelineItems: { nodes: [timelineCommit(reviewed), timelineCommit(merge), timelineCommit(fix)] },
    });
    const outcome = normalizePRNode(node);
    if (outcome.kind !== 'ok') throw new Error('expected ok');
    expect(outcome.data.branchHistory.commits.map((c) => c.sha)).toEqual(['reviewed', 'fix', 'merge']);
    const pr = await assembleFromGraphQL(node);
    expect(pr.waitReason).toBe('changes_addressed');
  });

  const plainComment = {
    totalCount: 1,
    nodes: [{ author: { login: 'maintainer' }, body: 'This misses a case.', createdAt: '2026-02-03T00:00:00Z' }],
  };

  it('a rebase after a plain comment leaves it unanswered', async () => {
    const rebased = commitNode('rebased', 2, ['newbase'], 4);
    const pr = await assembleFromGraphQL(
      makeNode({
        commits: headOf(rebased),
        comments: plainComment,
        timelineItems: { nodes: [timelineCommit(rebased)] },
        forcePushes: { pageInfo: { hasPreviousPage: false }, nodes: [forcePushOnBase(4, 'reviewed')] },
      }),
    );
    expect(pr.actionReason).toBe('needs_response');
  });

  it('a rewrite after a plain comment leaves it unanswered when the first force-push after it was not fetched', async () => {
    // The window holds only the newest force-pushes, all later than the comment:
    // the one that replaced the commented-on HEAD is unknown, so the amend
    // cannot be told from a rebase and the author date keeps the comment open.
    const amended = commitNode('amended', 2, ['base'], 5);
    const pr = await assembleFromGraphQL(
      makeNode({
        commits: headOf(amended),
        comments: plainComment,
        timelineItems: { nodes: [timelineCommit(amended)] },
        forcePushes: { pageInfo: { hasPreviousPage: true }, nodes: [forcePushOnBase(5, 'amended-once')] },
      }),
    );
    expect(pr.actionReason).toBe('needs_response');
  });
});
