/**
 * Batched GraphQL enrichment of open-PR details.
 *
 * The REST enrichment path (`PRMonitor.fetchPRDetails`) makes ~6 REST calls per
 * PR — `pulls.get`, paginated `issues.listComments`, `pulls.listReviews`,
 * paginated `pulls.listReviewComments`, CI status (combined-status + check-runs),
 * and a conditional `repos.getCommit`. For 30 open PRs that is ~180 core-quota
 * REST requests every daily run.
 *
 * `batchFetchPRDetails` collapses that into a handful of aliased GraphQL queries
 * (one per batch of {@link BATCH_SIZE} PRs) drawn from GitHub's SEPARATE GraphQL
 * point bucket (5000 points/hr; a 10-PR batch query measured 16 points). Each
 * PR's data is mapped back into the same REST-equivalent shapes the shared
 * {@link PRSignals} pipeline consumes, so status determination is unchanged.
 *
 * Fallbacks (all route the affected PR back to the REST path):
 *  - GraphQL unavailable (no `.graphql` on the client) → every PR to REST.
 *  - A batch-level GraphQL error: fatal errors (401 / rate limit) rethrow; a
 *    partial-data error keeps the aliases that resolved and sends the rest to REST.
 *  - A PR that hit a `last:`/`first:` connection cap (comments > 100, reviews > 50,
 *    review threads > 50, or any thread's comments > 20) → REST, so pagination is
 *    complete and unresponded-comment detection stays correct.
 *  - A missing / inaccessible / malformed PR node → REST.
 */

import type { Octokit } from '@octokit/rest';
import { CIStatusResult } from './types.js';
import { computeCIStatus, type RawCheckRun, type RawCombinedStatus } from './ci-analysis.js';
import type { ActivityEvent, ReviewComment } from './review-analysis.js';
import type { BranchCommit } from './commit-date.js';
import type { AssemblyComment, AssemblyReview, BranchHistory } from './pr-assembly.js';
import { isGraphqlRateLimited, isRateLimitOrAuthError, errorMessage } from './errors.js';
import { warn } from './logger.js';
import { sleep } from './concurrency.js';

const MODULE = 'pr-graphql';

/** PRs per aliased GraphQL query. GitHub recommends modest batch sizes; ~10 keeps
 *  each query cheap (a 10-PR batch measured 16 points) and well under
 *  node/complexity limits. */
export const BATCH_SIZE = 10;

/** Connection page caps requested per PR. A PR exceeding any of these is sent to
 *  the REST path (which paginates fully) rather than silently truncated. */
export const COMMENTS_CAP = 100;
export const REVIEWS_CAP = 50;
export const REVIEW_THREADS_CAP = 50;
export const THREAD_COMMENTS_CAP = 20;
/** Status-check rollup contexts requested per commit. A PR with more distinct CI
 *  contexts than this is sent to REST so a failing check beyond the cap can't be
 *  silently dropped and mislabel the PR as passing. */
export const CI_CONTEXTS_CAP = 100;
/** Newest timeline events (commits, review requests, labels) requested per
 *  PR. Only the newest non-contributor event matters for the dormancy clock,
 *  and only the contributor's newest commit for whether feedback was
 *  addressed, so overflow is not routed to REST. A contributor commit past the
 *  cap leaves the feedback open, which is the safe side. Force-pushes are not
 *  in this window: a busy branch would push them out, and a force-push that
 *  went unseen made a rebase read as an answer, which is the unsafe side. */
export const TIMELINE_CAP = 50;
/** Newest force-pushes requested per PR, in their own window. One past the
 *  cap is reported as unfetched, and feedback older than every fetched one is
 *  then compared on author dates, which keeps it open across a rewrite. */
export const FORCE_PUSH_CAP = 20;
/** Wait before the single re-query of PRs whose mergeability GitHub had not
 *  computed yet. The first query starts the computation; it usually lands
 *  within a couple of seconds. */
export const MERGEABLE_RETRY_DELAY_MS = 2000;

/**
 * Fixed fragments of the log lines the open-PR fetch writes to stderr. The log
 * sites and the tests that read stderr (#1941) share them, so rewording a
 * message cannot silently blind a test.
 */
export const PR_FETCH_LOG = {
  /** Debug timing label, followed by ` <count> PRs`. */
  fetchDetails: 'Fetch details for',
  /** Debug suffix of the line logged for each PR enriched through REST. */
  restFallback: '(REST fallback)',
  /** Warning: one batch query failed and its PRs went to REST. */
  batchFailed: 'GraphQL batch failed',
  /** Warning: the batch fetch threw (rate limit, auth) and every PR went to REST. */
  enrichmentFailed: 'GraphQL batch enrichment failed',
  /** Warning: one node could not be normalized and that PR went to REST. */
  normalizeFailed: 'Failed to normalize',
  /** Warning: a resolved PR could not be assembled and is reported as a failure. */
  assembleFailed: 'Error assembling',
} as const;

/** A single PR to enrich. */
export interface PRRef {
  owner: string;
  repo: string;
  number: number;
  /** Original PR URL — used as the map key and to thread back into REST fallback. */
  url: string;
}

/**
 * Normalized PR data produced from a GraphQL node, in the REST-equivalent shapes
 * the {@link assembleFetchedPR} pipeline consumes. `branchHistory` is always
 * present (the batch fetches it for free).
 */
export interface NormalizedPRData {
  id: number;
  title: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  /** `null` when GitHub reported `UNKNOWN` (mergeability not computed yet). */
  hasMergeConflict: boolean | null;
  headSha: string;
  comments: AssemblyComment[];
  reviews: AssemblyReview[];
  reviewComments: ReviewComment[];
  activityEvents: ActivityEvent[];
  ciStatus: CIStatusResult;
  branchHistory: BranchHistory;
}

/** Outcome of a batched fetch: PRs resolved via GraphQL, plus the URLs that must
 *  fall back to the REST path (overflow, missing, or GraphQL-unavailable). */
export interface BatchPRResult {
  /** Keyed by {@link PRRef.url}. */
  resolved: Map<string, NormalizedPRData>;
  /** URLs the caller must enrich via the existing REST path. */
  restFallbackUrls: string[];
}

// ── GraphQL response node shapes ─────────────────────────────────────

interface GraphQLActor {
  login: string;
  __typename?: string;
}

/**
 * GraphQL reports a GitHub App as `__typename: 'Bot'` with a bare login, where
 * REST reports the same account as `login: 'name[bot]'`. Restore the REST spelling
 * so `isBotAuthor()` and every downstream consumer see one form of the login.
 */
function restLogin(actor: GraphQLActor): string {
  return actor.__typename === 'Bot' && !actor.login.endsWith('[bot]') ? `${actor.login}[bot]` : actor.login;
}

/** REST-shaped `user` (login + type) for a GraphQL actor, so REST and GraphQL agree on bots. */
function restUser(actor: GraphQLActor | null): { login: string; type?: string } | null {
  return actor ? { login: restLogin(actor), type: actor.__typename } : null;
}

type GraphQLGitActor = { email?: string | null; user: { login: string } | null } | null;

/** A commit and its first parent, as reviews and force-pushes name them. */
type GraphQLCommitRef = { oid: string; parents: { nodes: Array<{ oid: string }> } } | null;

/** The commit fields the date rules read, on timeline commits and on HEAD. */
interface GraphQLCommitFields {
  oid: string;
  authoredDate: string | null;
  committedDate: string | null;
  author: GraphQLGitActor;
  committer: GraphQLGitActor;
  /** Up to two parents: a second one marks a merge. */
  parents?: { nodes: Array<{ oid: string }> };
}

type GraphQLTimelineNode =
  | { __typename: 'PullRequestCommit'; commit: GraphQLCommitFields | null }
  | {
      __typename: 'HeadRefForcePushedEvent' | 'ReviewRequestedEvent' | 'LabeledEvent';
      createdAt: string;
      actor: GraphQLActor | null;
      /** HeadRefForcePushedEvent only. */
      beforeCommit?: GraphQLCommitRef;
    };

/** Flatten timeline nodes into activity events (commits yield author and committer). */
function toActivityEvents(nodes: GraphQLTimelineNode[]): ActivityEvent[] {
  return nodes.flatMap((n): ActivityEvent[] => {
    if (n.__typename === 'PullRequestCommit') {
      const c = n.commit;
      if (!c) return [];
      return [
        { login: c.author?.user?.login, at: c.authoredDate, isPush: true },
        { login: c.committer?.user?.login, at: c.committedDate, isPush: true },
      ];
    }
    return [
      {
        login: n.actor ? restLogin(n.actor) : null,
        type: n.actor?.__typename,
        at: n.createdAt,
        isPush: n.__typename === 'HeadRefForcePushedEvent',
      },
    ];
  });
}

function toBranchCommit(c: GraphQLCommitFields): BranchCommit {
  return {
    sha: c.oid,
    isMerge: (c.parents?.nodes.length ?? 0) > 1,
    authorDate: c.authoredDate,
    committerDate: c.committedDate,
    authorLogin: c.author?.user?.login,
    committerLogin: c.committer?.user?.login,
    authorEmail: c.author?.email,
    committerEmail: c.committer?.email,
    parentSha: c.parents?.nodes[0]?.oid,
  };
}

/** Records the first parent of a commit feedback was given on, by SHA. */
type RecordParent = (commit: GraphQLCommitRef | undefined) => void;

/** The listed force-pushes, oldest first, each recording the parent of the HEAD it replaced. */
function toForcePushes(events: GraphQLTimelineNode[], recordParent: RecordParent): BranchHistory['forcePushes'] {
  const forcePushes: NonNullable<BranchHistory['forcePushes']> = [];
  for (const event of events) {
    if (event.__typename !== 'HeadRefForcePushedEvent') continue;
    recordParent(event.beforeCommit);
    forcePushes.push({ at: event.createdAt, beforeSha: event.beforeCommit?.oid });
  }
  return forcePushes;
}

/** The branch's commits, HEAD last, and what the date rules need to tell a rebase from an amend (#2042, #2135). */
function toBranchHistory(node: GraphQLPullRequestNode, forcePushes: GraphQLForcePushes): BranchHistory {
  const head = node.commits.nodes[0]?.commit;
  const commits: BranchCommit[] = [];
  const reviewedParents = new Map<string, string>();
  const recordParent: RecordParent = (commit) => {
    const parent = commit?.parents.nodes[0]?.oid;
    if (commit && parent) reviewedParents.set(commit.oid, parent);
  };
  for (const review of node.reviews.nodes) recordParent(review.commit);
  const events = node.timelineItems?.nodes ?? [];
  for (const event of events) {
    if (event.__typename === 'PullRequestCommit' && event.commit && event.commit.oid !== head?.oid) {
      commits.push(toBranchCommit(event.commit));
    }
  }
  if (head) commits.push(toBranchCommit(head));
  return {
    commits,
    reviewedParents,
    forcePushes: toForcePushes(forcePushes.nodes, recordParent),
    hasOlderForcePushes: forcePushes.pageInfo?.hasPreviousPage ?? false,
  };
}

interface GraphQLCheckRunNode {
  __typename: 'CheckRun';
  name: string;
  conclusion: string | null;
  status: string | null;
  startedAt: string | null;
  checkSuite?: { workflowRun: { workflow: { databaseId: number | null } } | null } | null;
}

interface GraphQLStatusContextNode {
  __typename: 'StatusContext';
  context: string;
  state: string;
  description: string | null;
}

type GraphQLRollupContextNode = GraphQLCheckRunNode | GraphQLStatusContextNode | { __typename: string };

interface GraphQLCommitNode extends GraphQLCommitFields {
  status: {
    state: string;
    contexts: Array<{ context: string; state: string; description: string | null }>;
  } | null;
  statusCheckRollup: {
    contexts: { totalCount: number; nodes: GraphQLRollupContextNode[] };
  } | null;
}

interface GraphQLPullRequestNode {
  databaseId: number | null;
  number: number;
  title: string;
  url: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  body: string | null;
  createdAt: string;
  updatedAt: string;
  comments: {
    totalCount: number;
    nodes: Array<{
      author: GraphQLActor | null;
      authorAssociation?: string | null;
      body: string | null;
      createdAt: string;
    }>;
  };
  reviews: {
    totalCount: number;
    nodes: Array<{
      databaseId: number | null;
      state: string;
      body: string | null;
      submittedAt: string | null;
      author: GraphQLActor | null;
      authorAssociation?: string | null;
      authorCanPushToRepository?: boolean | null;
      commit?: GraphQLCommitRef;
    }>;
  };
  reviewThreads: {
    totalCount: number;
    nodes: Array<{
      comments: {
        totalCount: number;
        nodes: Array<{
          databaseId: number | null;
          body: string | null;
          createdAt: string;
          author: GraphQLActor | null;
          authorAssociation?: string | null;
          replyTo: { databaseId: number | null } | null;
          pullRequestReview: { databaseId: number | null } | null;
        }>;
      };
    }>;
  };
  commits: {
    nodes: Array<{ commit: GraphQLCommitNode }>;
  };
  /** Optional so nodes from older fixtures/producers still normalize. */
  timelineItems?: { nodes: GraphQLTimelineNode[] } | null;
  /**
   * The newest {@link FORCE_PUSH_CAP} force-pushes; `hasPreviousPage` says
   * older ones exist. Null when a field error dropped it from a partial
   * response, which routes the PR to REST: without it a rewrite would read as
   * an answer to a comment.
   */
  forcePushes: GraphQLForcePushes | null;
}

interface GraphQLForcePushes {
  pageInfo: { hasPreviousPage: boolean } | null;
  nodes: GraphQLTimelineNode[];
}

/** Shape of the aliased batch response: `{ pr0: { pullRequest }, pr1: { ... }, ... }`. */
type BatchResponse = Record<string, { pullRequest: GraphQLPullRequestNode | null } | null>;

const COMMIT_FIELDS = `
        oid
        authoredDate
        committedDate
        author { email user { login } }
        committer { email user { login } }
        parents(first: 2) { nodes { oid } }`;

const PR_FIELDS = `
  databaseId
  number
  title
  url
  mergeable
  body
  createdAt
  updatedAt
  comments(last: ${COMMENTS_CAP}) {
    totalCount
    nodes { author { login __typename } authorAssociation body createdAt }
  }
  reviews(last: ${REVIEWS_CAP}) {
    totalCount
    nodes { databaseId state body submittedAt author { login __typename } authorAssociation authorCanPushToRepository commit { oid parents(first: 1) { nodes { oid } } } }
  }
  reviewThreads(last: ${REVIEW_THREADS_CAP}) {
    totalCount
    nodes {
      comments(last: ${THREAD_COMMENTS_CAP}) {
        totalCount
        nodes {
          databaseId
          body
          createdAt
          author { login __typename }
          authorAssociation
          replyTo { databaseId }
          pullRequestReview { databaseId }
        }
      }
    }
  }
  timelineItems(last: ${TIMELINE_CAP}, itemTypes: [PULL_REQUEST_COMMIT, REVIEW_REQUESTED_EVENT, LABELED_EVENT]) {
    nodes {
      __typename
      ... on PullRequestCommit { commit {${COMMIT_FIELDS} } }
      ... on ReviewRequestedEvent { createdAt actor { login __typename } }
      ... on LabeledEvent { createdAt actor { login __typename } }
    }
  }
  forcePushes: timelineItems(last: ${FORCE_PUSH_CAP}, itemTypes: [HEAD_REF_FORCE_PUSHED_EVENT]) {
    pageInfo { hasPreviousPage }
    nodes {
      __typename
      ... on HeadRefForcePushedEvent { createdAt actor { login __typename } beforeCommit { oid parents(first: 1) { nodes { oid } } } }
    }
  }
  commits(last: 1) {
    nodes {
      commit {${COMMIT_FIELDS}
        status { state contexts { context state description } }
        statusCheckRollup {
          contexts(first: ${CI_CONTEXTS_CAP}) {
            totalCount
            nodes {
              __typename
              ... on CheckRun { name conclusion status startedAt checkSuite { workflowRun { workflow { databaseId } } } }
              ... on StatusContext { context state description }
            }
          }
        }
      }
    }
  }
`;

/**
 * Build a parameterized aliased GraphQL query for a batch of PRs. Owner / repo /
 * number are passed as GraphQL variables — never string-interpolated into the
 * query body — so there is no injection surface.
 */
export function buildBatchQuery(refs: PRRef[]): { query: string; variables: Record<string, string | number> } {
  const varDefs: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string | number> = {};

  refs.forEach((ref, i) => {
    varDefs.push(`$o${i}: String!, $r${i}: String!, $n${i}: Int!`);
    variables[`o${i}`] = ref.owner;
    variables[`r${i}`] = ref.repo;
    variables[`n${i}`] = ref.number;
    selections.push(
      `pr${i}: repository(owner: $o${i}, name: $r${i}) {\n  pullRequest(number: $n${i}) {${PR_FIELDS}}\n}`,
    );
  });

  const query = `query batchPRDetails(${varDefs.join(', ')}) {\n${selections.join('\n')}\n}`;
  return { query, variables };
}

/** Map GraphQL `mergeable` enum to the REST `mergeConflict` value. */
function toMergeConflict(mergeable: GraphQLPullRequestNode['mergeable']): boolean | null {
  // CONFLICTING mirrors REST `mergeable === false` / `mergeable_state === 'dirty'`.
  // UNKNOWN mirrors REST `mergeable === null` (GitHub hasn't computed it yet):
  // neither clean nor conflicted, so it stays `null` for the caller to resolve.
  if (mergeable === 'UNKNOWN') return null;
  return mergeable === 'CONFLICTING';
}

/** Map a GraphQL commit's rollup + legacy status into the CI result via the shared computer. */
function toCIStatus(commit: GraphQLCommitNode | undefined): CIStatusResult {
  // Check runs come from the rollup (mirrors `checks.listForRef`); only CheckRun
  // nodes are read here so StatusContexts aren't double-counted.
  const checkRuns: RawCheckRun[] = (commit?.statusCheckRollup?.contexts.nodes ?? [])
    .filter((n): n is GraphQLCheckRunNode => n.__typename === 'CheckRun')
    .map((n) => ({
      name: n.name,
      conclusion: n.conclusion ? n.conclusion.toLowerCase() : null,
      status: (n.status ?? '').toLowerCase(),
      started_at: n.startedAt ?? null,
      // `Workflow.databaseId` is the same id as REST `workflow_id`, so both
      // transports dedupe on an identical workflow id + job name key (#1917).
      workflowId: n.checkSuite?.workflowRun?.workflow.databaseId ?? null,
    }));

  // Combined statuses come from the legacy status object (mirrors
  // `repos.getCombinedStatusForRef`). When absent, an empty statuses list is
  // equivalent to the REST empty-combined-status response (the `state` field is
  // ignored by `analyzeCombinedStatus` when there are no statuses).
  const combinedStatus: RawCombinedStatus = commit?.status
    ? {
        state: commit.status.state.toLowerCase(),
        statuses: commit.status.contexts.map((c) => ({
          state: c.state.toLowerCase(),
          context: c.context,
          description: c.description ?? null,
        })),
      }
    : { state: 'success', statuses: [] };

  return computeCIStatus(checkRuns, combinedStatus);
}

/** Discriminated outcome of normalizing one PR node. */
type NormalizeOutcome = { kind: 'ok'; data: NormalizedPRData } | { kind: 'overflow' } | { kind: 'missing' };

/**
 * Normalize a single GraphQL pull-request node into {@link NormalizedPRData},
 * or signal that it must fall back to REST (`overflow` — a connection cap was
 * hit; `missing` — the node was absent, inaccessible, lacked a database id, or
 * lost its force-push window to a field error).
 */
export function normalizePRNode(node: GraphQLPullRequestNode | null | undefined): NormalizeOutcome {
  if (!node || node.databaseId == null) return { kind: 'missing' };
  // The force-pushes decide whether a rewrite answered a comment; without them
  // (or without the flag that says whether older ones exist) a rebase would
  // read as an answer. REST lists them all.
  const { forcePushes } = node;
  if (!forcePushes?.pageInfo) return { kind: 'missing' };

  // Any connection that hit its cap means data is incomplete — REST paginates fully.
  const rollupTotal = node.commits.nodes[0]?.commit?.statusCheckRollup?.contexts.totalCount ?? 0;
  if (
    node.comments.totalCount > COMMENTS_CAP ||
    node.reviews.totalCount > REVIEWS_CAP ||
    node.reviewThreads.totalCount > REVIEW_THREADS_CAP ||
    node.reviewThreads.nodes.some((t) => t.comments.totalCount > THREAD_COMMENTS_CAP) ||
    rollupTotal > CI_CONTEXTS_CAP
  ) {
    return { kind: 'overflow' };
  }

  const comments: AssemblyComment[] = node.comments.nodes.map((c) => ({
    user: restUser(c.author),
    author_association: c.authorAssociation,
    body: c.body,
    created_at: c.createdAt,
  }));

  // Drop PENDING reviews: REST `listReviews` only returns submitted reviews, and
  // a PENDING (draft) review has no `submittedAt`. Filtering keeps parity.
  const reviews: AssemblyReview[] = node.reviews.nodes
    .filter((r) => r.state !== 'PENDING')
    .map((r) => ({
      user: restUser(r.author),
      author_association: r.authorAssociation,
      body: r.body,
      submitted_at: r.submittedAt,
      state: r.state,
      id: r.databaseId ?? undefined,
      commit_id: r.commit?.oid ?? null,
      author_can_push: r.authorCanPushToRepository,
    }));

  const reviewComments: ReviewComment[] = node.reviewThreads.nodes.flatMap((thread) =>
    thread.comments.nodes.map((c) => ({
      id: c.databaseId ?? 0,
      user: restUser(c.author),
      author_association: c.authorAssociation,
      body: c.body,
      created_at: c.createdAt,
      in_reply_to_id: c.replyTo?.databaseId ?? undefined,
      pull_request_review_id: c.pullRequestReview?.databaseId ?? null,
    })),
  );

  const commit = node.commits.nodes[0]?.commit;

  return {
    kind: 'ok',
    data: {
      id: node.databaseId,
      title: node.title,
      body: node.body ?? '',
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      hasMergeConflict: toMergeConflict(node.mergeable),
      headSha: commit?.oid ?? '',
      comments,
      reviews,
      reviewComments,
      activityEvents: toActivityEvents([...(node.timelineItems?.nodes ?? []), ...forcePushes.nodes]),
      ciStatus: toCIStatus(commit),
      branchHistory: toBranchHistory(node, forcePushes),
    },
  };
}

const REVIEW_ACCESS_QUERY = `query reviewPushAccess($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { databaseId authorCanPushToRepository }
      }
    }
  }
}`;

interface ReviewAccessResponse {
  repository: {
    pullRequest: {
      reviews: {
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
        nodes: Array<{ databaseId: number | null; authorCanPushToRepository: boolean }>;
      };
    } | null;
  } | null;
}

/**
 * Whether each review's author can push to the repository, by review id
 * (#2192). For PRs enriched through REST, whose reviews do not say. Throws
 * when GraphQL fails; the caller decides what an unknown answer means.
 */
export async function fetchReviewPushAccess(
  octokit: Octokit,
  pr: Pick<PRRef, 'owner' | 'repo' | 'number'>,
): Promise<Map<number, boolean>> {
  const access = new Map<number, boolean>();
  let after: string | null = null;
  do {
    const response: ReviewAccessResponse = await octokit.graphql<ReviewAccessResponse>(REVIEW_ACCESS_QUERY, {
      after,
      owner: pr.owner,
      repo: pr.repo,
      number: pr.number,
    });
    const reviews = response.repository?.pullRequest?.reviews;
    if (!reviews) throw new Error('GitHub returned no reviews for the pull request');
    for (const review of reviews.nodes) {
      if (review.databaseId !== null) access.set(review.databaseId, review.authorCanPushToRepository);
    }
    after = reviews.pageInfo.hasNextPage ? reviews.pageInfo.endCursor : null;
  } while (after);
  return access;
}

/** Split an array into fixed-size chunks. Shared with the engaged-issue lookup. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Run one batch's GraphQL query and return the raw alias→node response. On a
 * partial-data GraphQL error, returns the resolved aliases attached to the
 * error's `.data`. Fatal errors (401 / auth / rate limit — REST-style OR the
 * GraphQL-native `RATE_LIMITED`) rethrow; any other error returns `null` so the
 * whole batch falls back to REST.
 */
async function runBatch(octokit: Octokit, refs: PRRef[]): Promise<BatchResponse | null> {
  const { query, variables } = buildBatchQuery(refs);
  try {
    return await octokit.graphql<BatchResponse>(query, variables);
  } catch (err) {
    // Fatal signals must propagate BEFORE the partial-data fallback, so a
    // RATE_LIMITED error that arrives alongside partial data isn't swallowed.
    if (isRateLimitOrAuthError(err) || isGraphqlRateLimited(err)) throw err;
    // octokit's GraphqlResponseError attaches the resolved aliases to `.data`
    // when only some PRs in the batch errored (e.g. one repo went private).
    const partial = (err as { data?: BatchResponse }).data;
    if (partial) return partial;
    warn(MODULE, `${PR_FETCH_LOG.batchFailed}, falling back to REST: ${errorMessage(err)}`);
    return null;
  }
}

/**
 * Enrich a set of PRs via batched GraphQL queries.
 *
 * Returns the PRs that resolved cleanly plus the URLs that must fall back to the
 * REST enrichment path. PRs whose mergeability GitHub had not computed yet
 * (`UNKNOWN`) are re-queried once after {@link MERGEABLE_RETRY_DELAY_MS}; one
 * still unknown keeps `hasMergeConflict: null` for the caller to resolve.
 */
export async function batchFetchPRDetails(octokit: Octokit, refs: PRRef[]): Promise<BatchPRResult> {
  if (refs.length === 0) return { resolved: new Map(), restFallbackUrls: [] };

  // No GraphQL client available (e.g. a stubbed Octokit in tests) — everything
  // to REST. Guards against calling a non-function `.graphql`.
  if (typeof octokit.graphql !== 'function') {
    return { resolved: new Map(), restFallbackUrls: refs.map((r) => r.url) };
  }

  const result = await fetchBatches(octokit, refs);

  const unknown = refs.filter((r) => result.resolved.get(r.url)?.hasMergeConflict === null);
  if (unknown.length > 0) {
    await sleep(MERGEABLE_RETRY_DELAY_MS);
    try {
      // Only a clean re-resolve replaces the first answer; a PR the retry could
      // not resolve keeps its first-pass data instead of moving to REST.
      const retry = await fetchBatches(octokit, unknown);
      for (const [url, data] of retry.resolved) result.resolved.set(url, data);
    } catch (err) {
      // The first pass already succeeded, so a failed re-query (even a rate
      // limit) costs only the mergeability answer, not the whole run.
      warn(MODULE, `Mergeability re-query failed, keeping first-pass data: ${errorMessage(err)}`);
    }
  }

  return result;
}

/** Run the batches sequentially (GitHub recommends serial requests); with ~3
 *  queries for 30 PRs there is no concurrency benefit. */
async function fetchBatches(octokit: Octokit, refs: PRRef[]): Promise<BatchPRResult> {
  const resolved = new Map<string, NormalizedPRData>();
  const restFallbackUrls: string[] = [];

  for (const batch of chunk(refs, BATCH_SIZE)) {
    const data = await runBatch(octokit, batch);
    if (!data) {
      // Whole-batch failure — every PR in this batch falls back to REST.
      for (const ref of batch) restFallbackUrls.push(ref.url);
      continue;
    }

    batch.forEach((ref, i) => {
      // A malformed node (unexpected null sub-connection, etc.) routes just this
      // one PR to REST rather than rejecting the whole batch and discarding the
      // siblings that resolved cleanly.
      let outcome: NormalizeOutcome;
      try {
        outcome = normalizePRNode(data[`pr${i}`]?.pullRequest);
      } catch (err) {
        warn(MODULE, `${PR_FETCH_LOG.normalizeFailed} ${ref.url}, falling back to REST: ${errorMessage(err)}`);
        outcome = { kind: 'missing' };
      }
      if (outcome.kind === 'ok') {
        resolved.set(ref.url, outcome.data);
      } else {
        restFallbackUrls.push(ref.url);
      }
    });
  }

  return { resolved, restFallbackUrls };
}
