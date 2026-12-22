/**
 * Deterministic issue verification (#1353, #1354).
 *
 * One GraphQL round-trip answers the two questions the issue-scout agent
 * historically hallucinated: "is this issue actually open?" and "is it
 * actually taken?". The query fetches the issue's `state`/`stateReason`,
 * its assignees, the PRs GitHub lists as closing it
 * (`closedByPullRequestsReferences`, sidebar links included, #2166), every
 * cross-referenced PR with `closingIssuesReferences`, and `viewer.login` — so
 * "is this my PR?" is derived from the same token that fetched the data
 * instead of a cached username.
 *
 * Classification is a pure function (`classifyIssueAvailability`) so the
 * verdict rules are unit-testable without network access. The distinction
 * that matters (#1353): a PR in either closing list is a real claim
 * (`closing`); a PR that merely mentions the issue in
 * its timeline is just a mention (`cross-referenced`) and must not drive a
 * "Taken" verdict.
 */

import { ValidationError } from './errors.js';
import { parseGitHubUrl } from './urls.js';
import type { Octokit } from '@octokit/rest';

/** How a PR found in the issue's timeline relates to the issue. */
export type LinkedPRLinkType = 'closing' | 'cross-referenced';

export interface VerifiedLinkedPR {
  number: number;
  url: string;
  title: string;
  /** Lowercase normalization of GraphQL's OPEN/CLOSED/MERGED union. */
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  /** PR author login; null for ghost (deleted) accounts. */
  author: string | null;
  /** True when the PR author is the authenticated user (case-insensitive). */
  isOwn: boolean;
  /** `closing` = GitHub links the PR as closing this issue, by keyword or from
   * the sidebar (a real claim). `cross-referenced` = timeline mention only (NOT a claim). */
  linkType: LinkedPRLinkType;
  updatedAt: string | null;
}

/**
 * The short-circuit signal consumers route on:
 * - `closed` — issue is not open; stop all further analysis (#1353).
 * - `own-open-pr` — the authenticated user already has an open closing PR;
 *   not a new opportunity (#1354).
 * - `taken` — someone else has an open closing PR, or the issue is assigned
 *   to someone else.
 * - `at-risk` — no hard claim, but signals competition or imminent closure
 *   (open cross-referencing PRs, or a merged closing PR awaiting issue close).
 * - `available` — open, unassigned, no claiming PRs.
 */
export type IssueAvailabilityVerdict = 'closed' | 'own-open-pr' | 'taken' | 'at-risk' | 'available';

/**
 * Verdicts that conclusively rule an issue out as a new opportunity: nothing
 * to grade, and no pick to record. Shared by `vet` and `vet-list`.
 */
export const RULED_OUT_VERDICTS: ReadonlySet<IssueAvailabilityVerdict> = new Set(['closed', 'taken', 'own-open-pr']);

export interface IssueVerification {
  url: string;
  owner: string;
  repo: string;
  number: number;
  title: string;
  /** Lowercase normalization of GraphQL's OPEN/CLOSED union. */
  state: 'open' | 'closed';
  /** Lowercase GraphQL IssueStateReason. `completed` = fixed upstream (mark
   * Done); `not_planned` = wontfix (drop permanently). Note: an OPEN issue
   * can carry `reopened` — never infer closed-ness from a non-null reason;
   * branch on `state` only. */
  stateReason: 'completed' | 'not_planned' | 'reopened' | 'duplicate' | null;
  closedAt: string | null;
  assignees: string[];
  /** Issue author login; null for ghost (deleted) accounts. */
  author: string | null;
  /** GitHub CommentAuthorAssociation of the issue author (OWNER, MEMBER, NONE, ...). */
  authorAssociation: string | null;
  /** The issue was opened by a GitHub App / bot account. */
  authorIsBot: boolean;
  commentCount: number | null;
  linkedPRs: VerifiedLinkedPR[];
  verdict: IssueAvailabilityVerdict;
  verdictReason: string;
  /** Login of the authenticated user the verdict was computed for. */
  userLogin: string;
}

/** Inputs for the pure verdict classifier — the fetched facts, no I/O. */
export interface ClassifyIssueAvailabilityInput {
  state: 'open' | 'closed';
  stateReason: IssueVerification['stateReason'];
  assignees: string[];
  linkedPRs: VerifiedLinkedPR[];
  userLogin: string;
}

function isSameLogin(a: string | null, b: string): boolean {
  return a !== null && a !== '' && b !== '' && a.toLowerCase() === b.toLowerCase();
}

/**
 * Compute the availability verdict from fetched facts. Rules in priority
 * order; the first match wins.
 */
export function classifyIssueAvailability(input: ClassifyIssueAvailabilityInput): {
  verdict: IssueAvailabilityVerdict;
  verdictReason: string;
} {
  const { state, stateReason, assignees, linkedPRs, userLogin } = input;

  if (state === 'closed') {
    const reason = stateReason ?? 'unknown';
    return {
      verdict: 'closed',
      verdictReason:
        reason === 'not_planned'
          ? 'issue closed as not planned — drop it permanently'
          : `issue closed (${reason}) — mark it done upstream`,
    };
  }

  const closingPRs = linkedPRs.filter((pr) => pr.linkType === 'closing');

  const ownOpenClaim = closingPRs.find((pr) => pr.state === 'open' && pr.isOwn);
  if (ownOpenClaim) {
    return {
      verdict: 'own-open-pr',
      verdictReason: `you already have an open PR for this issue: ${ownOpenClaim.url}`,
    };
  }

  const otherOpenClaim = closingPRs.find((pr) => pr.state === 'open' && !pr.isOwn);
  if (otherOpenClaim) {
    return {
      verdict: 'taken',
      verdictReason: `open PR by ${otherOpenClaim.author ?? 'unknown author'} closes this issue: ${otherOpenClaim.url}`,
    };
  }

  const otherAssignees = assignees.filter((login) => !isSameLogin(login, userLogin));
  if (otherAssignees.length > 0) {
    return {
      verdict: 'taken',
      verdictReason: `assigned to ${otherAssignees.join(', ')}`,
    };
  }

  const mergedClaim = closingPRs.find((pr) => pr.state === 'merged');
  if (mergedClaim) {
    return {
      verdict: 'at-risk',
      verdictReason: `a merged PR closes this issue (${mergedClaim.url}) — likely resolved, awaiting issue close`,
    };
  }

  const openMention = linkedPRs.find((pr) => pr.linkType === 'cross-referenced' && pr.state === 'open');
  if (openMention) {
    return {
      verdict: 'at-risk',
      verdictReason:
        `open PR ${openMention.url} cross-references this issue (mention only, not a claim) — ` +
        'risk of being superseded by broader work',
    };
  }

  // Self-assignment was filtered out above — don't claim "unassigned" then.
  const selfAssigned = assignees.length > 0;
  return {
    verdict: 'available',
    verdictReason: selfAssigned ? 'open, assigned to you, no claiming PRs' : 'open, unassigned, no claiming PRs',
  };
}

// ── GraphQL fetch ──────────────────────────────────────────────────────

const VERIFY_ISSUE_QUERY = /* GraphQL */ `
  query VerifyIssue($owner: String!, $repo: String!, $number: Int!, $after: String, $closingAfter: String) {
    viewer {
      login
    }
    repository(owner: $owner, name: $repo) {
      issue(number: $number) {
        number
        title
        url
        state
        stateReason
        closedAt
        authorAssociation
        author {
          __typename
          login
        }
        comments {
          totalCount
        }
        assignees(first: 10) {
          nodes {
            login
          }
        }
        closedByPullRequestsReferences(first: 100, after: $closingAfter, includeClosedPrs: true) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            number
            url
            title
            state
            isDraft
            updatedAt
            author {
              login
            }
          }
        }
        timelineItems(itemTypes: [CROSS_REFERENCED_EVENT], first: 100, after: $after) {
          pageInfo {
            hasNextPage
            endCursor
          }
          nodes {
            ... on CrossReferencedEvent {
              source {
                ... on PullRequest {
                  number
                  url
                  title
                  state
                  isDraft
                  updatedAt
                  author {
                    login
                  }
                  closingIssuesReferences(first: 50) {
                    nodes {
                      number
                      repository {
                        nameWithOwner
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
`;

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

/** PR fields both connections select. All optional: a cross-reference source can be an issue. */
interface PullRequestNode {
  number?: number;
  url?: string;
  title?: string;
  state?: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft?: boolean;
  updatedAt?: string | null;
  author?: { login: string } | null;
}

/** Raw GraphQL response shape — only the fields the query selects. */
interface VerifyIssueQueryResponse {
  viewer: { login: string };
  repository: {
    issue: {
      number: number;
      title: string;
      url: string;
      state: 'OPEN' | 'CLOSED';
      stateReason: 'COMPLETED' | 'NOT_PLANNED' | 'REOPENED' | 'DUPLICATE' | null;
      closedAt: string | null;
      authorAssociation?: string | null;
      author?: { __typename?: string; login: string } | null;
      comments?: { totalCount: number };
      assignees: { nodes: Array<{ login: string } | null> };
      /** Every PR GitHub lists as closing this issue, sidebar links included (#2166). */
      closedByPullRequestsReferences?: { pageInfo?: PageInfo; nodes: Array<PullRequestNode | null> } | null;
      timelineItems: {
        pageInfo?: PageInfo;
        nodes: Array<{
          source?:
            | (PullRequestNode & {
                closingIssuesReferences?: {
                  nodes: Array<{ number: number; repository: { nameWithOwner: string } } | null>;
                };
              })
            | null;
        } | null>;
      };
    } | null;
  } | null;
}

export interface VerifyIssueParams {
  owner: string;
  repo: string;
  number: number;
}

/**
 * Fetch + classify in one GraphQL round-trip.
 *
 * Throws `ValidationError` when the issue does not exist (or the URL points
 * at a PR — GitHub's `issue()` resolver returns null for PR numbers).
 * GraphQL/network/rate-limit errors propagate to the caller; nothing is
 * swallowed into a degraded verdict.
 */
/** True when a GraphQL error response is purely "the repo/issue we asked for
 * doesn't exist" — a caller-input problem, not an API failure. Requires every
 * error to be NOT_FOUND *and* rooted at the repository/issue path: a nested
 * NOT_FOUND (e.g. a cross-referenced source in a deleted repo) must not be
 * misdiagnosed as "issue not found". Duck-typed so we don't import octokit's
 * GraphqlResponseError class just for instanceof. */
export function isGraphqlNotFound(error: unknown): boolean {
  const errors = (error as { errors?: Array<{ type?: string; path?: unknown[] } | null> } | null)?.errors;
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return errors.every((e) => {
    if (e?.type !== 'NOT_FOUND') return false;
    const path = Array.isArray(e.path) ? e.path : [];
    return path.length <= 2 && (path.length === 0 || (path[0] === 'repository' && (path[1] ?? 'issue') === 'issue'));
  });
}

/**
 * Hard ceiling on pages (100 cross-references and 100 closing PRs each).
 * Timeline events arrive oldest-first, so silently stopping early would drop
 * the NEWEST events — exactly the ones most likely to be the active claiming
 * PR. Past the cap we fail loudly instead of returning a possibly-false
 * `available`.
 */
const MAX_TIMELINE_PAGES = 20;

/** The verified shape of a PR node; undefined for a source that is not a PR (an issue has no `state` here). */
function toLinkedPR(
  node: PullRequestNode | null | undefined,
  linkType: LinkedPRLinkType,
  userLogin: string,
): VerifiedLinkedPR | undefined {
  if (!node || typeof node.number !== 'number' || !node.url || !node.state) return undefined;
  const author = node.author?.login ?? null;
  return {
    number: node.number,
    url: node.url,
    title: node.title ?? '',
    state: node.state.toLowerCase() as VerifiedLinkedPR['state'],
    isDraft: node.isDraft ?? false,
    isOwn: isSameLogin(author, userLogin),
    updatedAt: node.updatedAt ?? null,
    author,
    linkType,
  };
}

export async function fetchIssueVerification(octokit: Octokit, params: VerifyIssueParams): Promise<IssueVerification> {
  const { owner, repo, number } = params;

  type IssuePage = NonNullable<NonNullable<VerifyIssueQueryResponse['repository']>['issue']>;
  let issue: IssuePage | undefined;
  let userLogin: string | undefined;
  const timelineNodes: IssuePage['timelineItems']['nodes'] = [];
  const closingNodes: Array<PullRequestNode | null> = [];

  let after: string | null = null;
  let closingAfter: string | null = null;
  for (let page = 0; ; page++) {
    if (page >= MAX_TIMELINE_PAGES) {
      throw new Error(
        `Issue ${owner}/${repo}#${number} has more than ${MAX_TIMELINE_PAGES * 100} cross-reference events or closing PRs; ` +
          'refusing to verify on a truncated timeline. Check the issue manually.',
      );
    }

    let response: VerifyIssueQueryResponse;
    try {
      response = await octokit.graphql<VerifyIssueQueryResponse>(VERIFY_ISSUE_QUERY, {
        owner,
        repo,
        number,
        after,
        closingAfter,
      });
    } catch (error) {
      // GitHub reports a missing repo/issue as a NOT_FOUND GraphQL error (the
      // client throws before our null check below can run). Surface it as the
      // same ValidationError; everything else (rate limits, network, auth)
      // propagates untouched.
      if (isGraphqlNotFound(error)) {
        throw new ValidationError(
          `Issue not found: ${owner}/${repo}#${number}. ` +
            'Check the URL — it may point at a pull request or a deleted/private issue.',
        );
      }
      throw error;
    }

    const pageIssue = response.repository?.issue;
    if (!pageIssue) {
      throw new ValidationError(
        `Issue not found: ${owner}/${repo}#${number}. ` +
          'Check the URL — it may point at a pull request or a deleted/private issue.',
      );
    }

    issue ??= pageIssue;
    userLogin = response.viewer.login;
    timelineNodes.push(...pageIssue.timelineItems.nodes);
    closingNodes.push(...(pageIssue.closedByPullRequestsReferences?.nodes ?? []));

    const pageInfo = pageIssue.timelineItems.pageInfo;
    const closingPageInfo = pageIssue.closedByPullRequestsReferences?.pageInfo;
    if (!pageInfo?.hasNextPage && !closingPageInfo?.hasNextPage) break;
    // A connection that is done keeps its last cursor and returns an empty page.
    after = pageInfo?.endCursor ?? after;
    closingAfter = closingPageInfo?.endCursor ?? closingAfter;
  }

  // The loop above either assigns both then breaks, or throws.
  if (!issue || userLogin === undefined) {
    throw new Error('unreachable: timeline pagination exited without an issue');
  }

  // GitHub answers a renamed repo's old name with the current one, in the issue
  // URL and in every closing reference (#2166), so take the name from the URL.
  const { owner: issueOwner, repo: issueRepoName } = parseGitHubUrl(issue.url) ?? { owner, repo };
  const issueRepo = `${issueOwner}/${issueRepoName}`.toLowerCase();

  // One entry per PR URL. GitHub's own closing list goes first: a PR linked in
  // the Development sidebar has no cross-reference event, or one whose
  // `closingIssuesReferences` does not name this issue (#2166).
  const byUrl = new Map<string, VerifiedLinkedPR>();
  const add = (pr: VerifiedLinkedPR | undefined): void => {
    if (pr && !byUrl.has(pr.url)) byUrl.set(pr.url, pr);
  };
  for (const node of closingNodes) add(toLinkedPR(node, 'closing', userLogin));
  for (const node of timelineNodes) {
    const source = node?.source;
    // A "closing" link must name THIS issue in THIS repo — closing references
    // to same-numbered issues in other repos don't count. Deliberate cap:
    // `closingIssuesReferences(first: 50)` — a PR closing 50+ issues is
    // pathological; its claim on this one would downgrade to a mention.
    const isClosing = (source?.closingIssuesReferences?.nodes ?? []).some(
      (ref) => ref !== null && ref.number === number && ref.repository.nameWithOwner.toLowerCase() === issueRepo,
    );
    add(toLinkedPR(source, isClosing ? 'closing' : 'cross-referenced', userLogin));
  }
  const linkedPRs = [...byUrl.values()];

  const state = issue.state.toLowerCase() as IssueVerification['state'];
  const stateReason = (issue.stateReason?.toLowerCase() ?? null) as IssueVerification['stateReason'];
  const assignees = issue.assignees.nodes.flatMap((n) => (n ? [n.login] : []));
  const issueAuthor = issue.author?.login ?? null;

  const { verdict, verdictReason } = classifyIssueAvailability({
    state,
    stateReason,
    assignees,
    linkedPRs,
    userLogin,
  });

  return {
    url: issue.url,
    owner: issueOwner,
    repo: issueRepoName,
    number: issue.number,
    title: issue.title,
    state,
    stateReason,
    closedAt: issue.closedAt,
    assignees,
    author: issueAuthor,
    authorAssociation: issue.authorAssociation ?? null,
    authorIsBot: issue.author?.__typename === 'Bot' || (issueAuthor?.endsWith('[bot]') ?? false),
    commentCount: issue.comments?.totalCount ?? null,
    linkedPRs,
    verdict,
    verdictReason,
    userLogin,
  };
}

// ── Batched verification ───────────────────────────────────────────────

/**
 * Hard ceiling on concurrent in-flight verifications. Each issue runs its own
 * GraphQL round-trip (point-heavy, with timeline pagination), so we never run
 * more than this many at once regardless of what the caller requests. The
 * single-issue path already leans on ThrottledOctokit's secondary-rate-limit
 * backoff — this cap keeps us from spraying enough parallel queries to trip it.
 */
export const MAX_VERIFY_CONCURRENCY = 5;

/**
 * Per-item outcome of a batched verification run. Aligned by index with the
 * input `items`. Error isolation: one item's failure lands as `{ error }` and
 * never aborts the batch, so a single NOT_FOUND (or transient network error)
 * does not poison every other entry — unlike an aliased mega-query would.
 */
export interface BatchVerificationResult {
  params: VerifyIssueParams;
  /** Present when verification succeeded for this item. */
  verification?: IssueVerification;
  /** Present when `fetchIssueVerification` threw for this item. */
  error?: unknown;
}

/**
 * Verify many issues with bounded concurrent fan-out of the single-issue
 * {@link fetchIssueVerification}.
 *
 * This is a deliberately thin worker pool, NOT one aliased GraphQL query:
 * per-issue timeline cursors make aliasing unmanageable, and all-or-nothing
 * failure (one bad issue poisoning the batch) is exactly what we want to
 * avoid. No retry layer is added here — `octokit` is expected to be a
 * ThrottledOctokit whose backoff already covers secondary rate limits.
 *
 * @param octokit - Throttled Octokit instance (see `getOctokit`).
 * @param items - Issues to verify; results align with this order.
 * @param options.concurrency - Desired parallelism; capped at
 *   {@link MAX_VERIFY_CONCURRENCY} and floored at 1.
 */
export async function verifyIssuesBatch(
  octokit: Octokit,
  items: readonly VerifyIssueParams[],
  options: { concurrency?: number } = {},
): Promise<BatchVerificationResult[]> {
  const results: BatchVerificationResult[] = new Array<BatchVerificationResult>(items.length);
  if (items.length === 0) return results;

  const requested = options.concurrency ?? MAX_VERIFY_CONCURRENCY;
  // Floor at 1 so a 0/negative/NaN request can never produce zero workers
  // (which would leave the results array full of holes).
  const concurrency = Math.max(
    1,
    Math.min(Number.isFinite(requested) ? requested : MAX_VERIFY_CONCURRENCY, MAX_VERIFY_CONCURRENCY, items.length),
  );

  let index = 0;
  async function worker(): Promise<void> {
    while (index < items.length) {
      const i = index++;
      const params = items[i];
      try {
        results[i] = { params, verification: await fetchIssueVerification(octokit, params) };
      } catch (error) {
        results[i] = { params, error };
      }
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
