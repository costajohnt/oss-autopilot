/**
 * Comments, Post, and Claim commands
 * Handles GitHub comment interactions
 */

import type { Octokit } from '@octokit/rest';
import { getStateManager, getOctokit, parseGitHubUrl, requireGitHubToken, maybeCheckpoint } from '../core/index.js';
import { wrapUntrustedContent } from '../core/untrusted-content.js';
import {
  ValidationError,
  assertAttended,
  errorMessage,
  isOutcomeUnknown,
  isRateLimitOrAuthError,
} from '../core/errors.js';
import { warn } from '../core/logger.js';
import { checkRepoScript } from '../core/prose-script.js';

const MODULE = 'comments';
import { paginateAllDetailed } from '../core/pagination.js';
import { type CommentsOutput, type DailyWarning, type PostOutput, type ClaimOutput } from '../formatters/json.js';
import { buildStalenessWarning } from '../formatters/json.js';
import {
  validateUrl,
  validateMessage,
  validateGitHubUrl,
  PR_URL_PATTERN,
  ISSUE_OR_PR_URL_PATTERN,
  ISSUE_URL_PATTERN,
} from './validation.js';
import { assertSha256 } from './draft.js';

export { type CommentsOutput, type PostOutput, type ClaimOutput } from '../formatters/json.js';

interface CommentsOptions {
  prUrl: string;
  showBots?: boolean;
  /** Keep the user's own comments and reviews, and reviews with no body, for flows that read the whole thread (#2046). */
  includeOwn?: boolean;
}

interface PostOptions {
  url: string;
  message: string;
  /** When set, refuse unless `message` hashes to it: the text the user approved via `draft show` (#1930). */
  expectSha256?: string;
  /** CLI `--allow-script-mismatch` only: post despite a script mismatch, reported as a warning (#1909). */
  allowScriptMismatch?: boolean;
}

interface ClaimOptions {
  issueUrl: string;
  message?: string;
  /** When set, refuse unless the claim message hashes to it (#1930). */
  expectSha256?: string;
  /** CLI `--allow-script-mismatch` only: claim despite a script mismatch, reported as a warning (#1909). */
  allowScriptMismatch?: boolean;
}

/**
 * Fetch all comments, reviews, and inline review comments for a PR.
 * Filters out the user's own comments (unless `includeOwn`) and optionally bot comments.
 * Every body comes back fenced; `pr.title` comes back raw, because the MCP server fences titles
 * itself. The CLI fences it with {@link fenceCommentsTitle}.
 *
 * @param options - Comment fetch options
 * @param options.prUrl - Full GitHub PR URL
 * @param options.showBots - Include bot comments (default: false)
 * @param options.includeOwn - Include the user's own comments and reviews, and verdict-only reviews (default: false)
 * @returns Categorized comments with review, inline, and discussion sections
 * @throws {ValidationError} If the URL is not a valid GitHub PR URL
 */
export async function runComments(options: CommentsOptions): Promise<CommentsOutput> {
  validateUrl(options.prUrl);
  validateGitHubUrl(options.prUrl, PR_URL_PATTERN, 'PR');

  const token = requireGitHubToken();

  const stateManager = getStateManager();
  const octokit = getOctokit(token);

  // Parse PR URL
  const parsed = parseGitHubUrl(options.prUrl);
  if (!parsed || parsed.type !== 'pull') {
    throw new ValidationError('Invalid PR URL format');
  }

  const { owner, repo, number: pull_number } = parsed;

  // Get PR details
  const { data: pr } = await octokit.pulls.get({ owner, repo, pull_number });

  // Fetch review comments, issue comments, and reviews in parallel
  const [reviewCommentsResult, issueCommentsResult, reviewsResult] = await Promise.all([
    paginateAllDetailed((page) =>
      octokit.pulls.listReviewComments({
        owner,
        repo,
        pull_number,
        per_page: 100,
        page,
      }),
    ),
    paginateAllDetailed((page) =>
      octokit.issues.listComments({
        owner,
        repo,
        issue_number: pull_number,
        per_page: 100,
        page,
      }),
    ),
    paginateAllDetailed((page) =>
      octokit.pulls.listReviews({
        owner,
        repo,
        pull_number,
        per_page: 100,
        page,
      }),
    ),
  ]);
  const { items: reviewComments } = reviewCommentsResult;
  const { items: issueComments } = issueCommentsResult;
  const { items: reviews } = reviewsResult;

  // Pagination truncation is a data-quality signal, not a failure: these
  // endpoints return oldest-first, so hitting the page cap drops the NEWEST
  // comments — exactly the ones a "what needs response" consumer cares
  // about. Thread it into the structured warnings channel (#1456).
  const truncatedStreams = [
    ...(reviewsResult.truncated ? ['reviews'] : []),
    ...(reviewCommentsResult.truncated ? ['inline review comments'] : []),
    ...(issueCommentsResult.truncated ? ['discussion comments'] : []),
  ];

  // Filter out own comments, optionally show bots
  const username = stateManager.getState().config.githubUsername;

  const filterComment = (c: { user?: { login?: string; type?: string } | null }) => {
    if (!c.user) return false;
    // Lowercase both sides: GitHub logins are case-insensitive, and a
    // non-canonical-case configured username must not leak the user's own
    // comments into "needs response" (#1456). Mirrors review-analysis.ts
    // and issue-conversation.ts.
    if (!options.includeOwn && c.user.login?.toLowerCase() === username?.toLowerCase()) return false;
    if (c.user.type === 'Bot' && !options.showBots) return false;
    return true;
  };

  const relevantReviewComments = reviewComments
    .filter(filterComment)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const relevantIssueComments = issueComments
    .filter(filterComment)
    .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
  const relevantReviews = reviews
    // A verdict-only review (bare APPROVE / REQUEST_CHANGES) has no body: kept
    // with includeOwn, for flows that read the user's earlier verdict (#2046).
    .filter((r) => filterComment(r) && (options.includeOwn || r.body?.trim()))
    .sort((a, b) => new Date(b.submitted_at || 0).getTime() - new Date(a.submitted_at || 0).getTime());

  // Fence every third-party body at this boundary: the output feeds agents
  // directly (CLI --json, the MCP `comments` tool, and the `respond-to-pr`
  // MCP prompt), so raw GitHub text must never reach a prompt unfenced
  // (#1372). The CLI text display unwraps via safeExtractFromFence.
  const fenceLabel = `${owner}/${repo}#${pull_number}`;
  const fence = (body: string, source: string, author: string | undefined, association: string | undefined) =>
    wrapUntrustedContent(body, fenceLabel, { author, association, source });

  const staleness = stateManager.getStateStaleness();
  const warnings: DailyWarning[] = [];
  if (truncatedStreams.length > 0) {
    warnings.push({
      phase: 'fetch',
      operation: 'fetch PR comments (truncated)',
      message:
        `Pagination cap reached fetching ${truncatedStreams.join(', ')} for ${owner}/${repo}#${pull_number}; ` +
        `the newest entries in those streams may be missing.`,
    });
  }
  if (staleness) {
    warnings.push(buildStalenessWarning(staleness));
  }
  return {
    pr: {
      title: pr.title,
      body: pr.body == null ? null : fence(pr.body, 'pr-body', pr.user?.login, pr.author_association),
      state: pr.state,
      mergeable: pr.mergeable,
      head: pr.head.ref,
      headOwner: pr.head.repo?.owner.login ?? null,
      base: pr.base.ref,
      url: pr.html_url,
    },
    reviews: relevantReviews.map((r) => ({
      user: r.user?.login,
      state: r.state,
      body: r.body == null ? null : fence(r.body, 'pr-review', r.user?.login, r.author_association),
      submittedAt: r.submitted_at ?? null,
    })),
    reviewComments: relevantReviewComments.map((c) => ({
      user: c.user?.login,
      body: fence(c.body, 'pr-review-comment', c.user?.login, c.author_association),
      path: c.path,
      createdAt: c.created_at,
    })),
    issueComments: relevantIssueComments.map((c) => ({
      user: c.user?.login,
      body: c.body == null ? c.body : fence(c.body, 'pr-issue-comment', c.user?.login, c.author_association),
      createdAt: c.created_at,
    })),
    summary: {
      reviewCount: relevantReviews.length,
      inlineCommentCount: relevantReviewComments.length,
      discussionCommentCount: relevantIssueComments.length,
    },
    ...(warnings.length > 0 && { warnings }),
  };
}

/** Fence the PR title of a {@link runComments} result: the CLI applies this to what it prints as JSON (#2250). */
export function fenceCommentsTitle(data: CommentsOutput): CommentsOutput {
  const title = wrapUntrustedContent(data.pr.title, data.pr.url, { source: 'pr-title' });
  return { ...data, pr: { ...data.pr, title } };
}

interface Thread {
  owner: string;
  repo: string;
  issue_number: number;
}

/** GitHub times are whole seconds, rounded down. */
const TIME_ROUNDING_MS = 1000;
const normalizeText = (text: string): string => text.replaceAll('\r\n', '\n').trim();

/** URL of the user's comment with this text made since `startedAt` (a `performance.now()` value), if there is one. */
async function findPostedComment(octokit: Octokit, thread: Thread, body: string, startedAt: number) {
  const { data: me, headers } = await octokit.users.getAuthenticated();
  // Counted back from GitHub's clock, so a wrong local clock cannot hide the comment or match an older one.
  const serverNow = Date.parse(headers.date ?? '') || Date.now();
  const sinceMs = serverNow - (performance.now() - startedAt) - TIME_ROUNDING_MS;
  const since = new Date(sinceMs);
  const { data: comments } = await octokit.issues.listComments({
    ...thread,
    since: since.toISOString(),
    per_page: 100,
  });
  const text = normalizeText(body);
  // `since` filters on the update time, so an older comment edited just now comes back too.
  const isPosted = (c: (typeof comments)[number]) =>
    c.user?.id === me.id && Date.parse(c.created_at) >= sinceMs && normalizeText(c.body ?? '') === text;
  return comments.find((c) => isPosted(c))?.html_url;
}

/**
 * Post a comment once and return its URL. When the reply is lost, GitHub may
 * have stored the comment, so it is looked up instead of sent again (#2196).
 */
async function postComment(octokit: Octokit, thread: Thread, body: string, unknownNote = ''): Promise<string> {
  assertAttended('post a comment');
  const startedAt = performance.now();
  let postedUrl: string | undefined;
  // Octokit returns a reply that broke off after its headers as a success, with the text it got as data.
  let failure: unknown = new Error('the reply was cut off');
  try {
    const { data } = await octokit.issues.createComment({ ...thread, body });
    postedUrl = data.html_url;
  } catch (error) {
    if (!isOutcomeUnknown(error)) throw error;
    failure = error;
  }
  if (postedUrl) return postedUrl;

  const where = `${thread.owner}/${thread.repo}#${thread.issue_number}`;
  const failed = `Posting the comment failed (${errorMessage(failure)})`;
  try {
    postedUrl = await findPostedComment(octokit, thread, body, startedAt);
  } catch (lookupError) {
    throw new Error(
      `${failed} and the lookup for it failed too (${errorMessage(lookupError)}); it may be on ${where}: check there before posting again${unknownNote}`,
      { cause: lookupError },
    );
  }
  if (!postedUrl) {
    throw new Error(`${failed} and it was not found on ${where}; check there before posting again${unknownNote}`, {
      cause: failure,
    });
  }
  warn(MODULE, `${failed}, but GitHub stored it: ${postedUrl}`);
  return postedUrl;
}

/**
 * Post a comment on a GitHub issue or PR.
 *
 * @param options - Post options
 * @param options.url - Full GitHub issue or PR URL
 * @param options.message - Comment body text
 * @returns Object with commentUrl (the new comment's URL) and url (the original issue/PR URL)
 * @throws {ValidationError} If the URL or message is invalid
 */
export async function runPost(options: PostOptions): Promise<PostOutput> {
  assertAttended('post a comment');
  assertSha256(options.message, options.expectSha256);
  validateUrl(options.url);
  validateGitHubUrl(options.url, ISSUE_OR_PR_URL_PATTERN, 'issue or PR');

  if (!options.message.trim()) {
    throw new ValidationError('No message provided');
  }

  validateMessage(options.message);

  const token = requireGitHubToken();

  // Parse URL
  const parsed = parseGitHubUrl(options.url);
  if (!parsed) {
    throw new ValidationError('Invalid GitHub URL format');
  }

  const { owner, repo, number } = parsed;
  const octokit = getOctokit(token);
  const scriptMismatchWarning = await checkRepoScript(
    octokit,
    { owner, repo },
    options.message,
    options.allowScriptMismatch === true,
  );

  const commentUrl = await postComment(octokit, { owner, repo, issue_number: number }, options.message);

  return {
    commentUrl,
    url: options.url,
    ...(scriptMismatchWarning && { scriptMismatchWarning }),
  };
}

/** The comment `claim` posts when no message is given; the MCP approval form shows this exact text. */
export const DEFAULT_CLAIM_MESSAGE = "Hi! I'd like to work on this issue. Could you assign it to me?";

/**
 * Post a claim comment on a GitHub issue and track it locally.
 *
 * @param options - Claim options
 * @param options.issueUrl - Full GitHub issue URL
 * @param options.message - Custom claim message (default: standard claim text)
 * @returns URLs of the created comment and claimed issue
 * @throws {ValidationError} If the URL or message is invalid
 */
export async function runClaim(options: ClaimOptions): Promise<ClaimOutput> {
  assertAttended('claim an issue');
  validateUrl(options.issueUrl);
  validateGitHubUrl(options.issueUrl, ISSUE_URL_PATTERN, 'issue');

  const token = requireGitHubToken();

  const message = options.message || DEFAULT_CLAIM_MESSAGE;

  validateMessage(message);
  assertSha256(message, options.expectSha256);

  // Parse URL
  const parsed = parseGitHubUrl(options.issueUrl);
  if (!parsed || parsed.type !== 'issues') {
    throw new ValidationError('Invalid issue URL format (must be an issue, not a PR)');
  }

  const { owner, repo, number } = parsed;

  const octokit = getOctokit(token);
  const scriptMismatchWarning = await checkRepoScript(
    octokit,
    { owner, repo },
    message,
    options.allowScriptMismatch === true,
  );

  // Fetch the real issue title + labels so the tracked entry has useful metadata
  // rather than a permanent "(claimed)" placeholder that never gets backfilled
  // (#1056 M24). Best-effort: if the fetch fails, fall back to the placeholder
  // so state still records the claim.
  //
  // Ordering matters: enrichment runs BEFORE the claim comment is posted
  // (#1391). Rate-limit / auth failures rethrow here, and aborting after the
  // comment landed would leave an orphaned claim on GitHub that local state
  // never tracked — aborting before it means a clean no-op the user can retry.
  let issueTitle = '(claimed)';
  let issueLabels: string[] = [];
  let issueCreatedAt = new Date().toISOString();
  try {
    const { data: issue } = await octokit.issues.get({ owner, repo, issue_number: number });
    if (issue.title) issueTitle = issue.title;
    issueLabels = (issue.labels ?? [])
      .map((l) => (typeof l === 'string' ? l : (l.name ?? '')))
      .filter((name): name is string => Boolean(name));
    if (issue.created_at) issueCreatedAt = issue.created_at;
  } catch (error) {
    if (isRateLimitOrAuthError(error)) throw error;
    warn(
      MODULE,
      `Failed to enrich issue metadata (title/labels) for ${options.issueUrl}; claiming with placeholder: ${error instanceof Error ? error.message : error}`,
    );
  }

  const commentUrl = await postComment(
    octokit,
    { owner, repo, issue_number: number },
    message,
    '. The issue was not recorded as claimed locally',
  );

  // Add to tracked issues — non-fatal if state save fails (comment already posted)
  let gistSyncWarning: string | null = null;
  let stateSaveWarning: string | undefined;
  try {
    const stateManager = getStateManager();
    const issue = {
      id: number,
      url: options.issueUrl,
      repo: `${owner}/${repo}`,
      number,
      title: issueTitle,
      status: 'claimed' as const,
      labels: issueLabels,
      createdAt: issueCreatedAt,
      updatedAt: new Date().toISOString(),
      vetted: false,
    };
    stateManager.addIssue(issue);
    // Push state to Gist if in Gist mode. Best-effort — the warning is
    // threaded into the structured output so MCP/dashboard consumers see
    // the degraded-sync signal, not just the stderr log (#1036 audit H1, #1370).
    gistSyncWarning = await maybeCheckpoint(stateManager, MODULE, () => stateManager.addIssue(issue));
    // The shared text says to re-run the command, which here would post a second comment (#2196).
    if (gistSyncWarning) {
      gistSyncWarning += ' The claim comment is already posted: do not run claim again, it would post a second one.';
    }
  } catch (error) {
    // The claim comment is live on GitHub but local state never tracked it —
    // an otherwise-clean envelope would hide an invisible untracked claim, so
    // thread the failure into the output (#1448). Structured warning instead
    // of bare console.error so the breadcrumb shows up in the plugin's log
    // pipeline (#1056 M24).
    stateSaveWarning = `Comment posted on ${options.issueUrl} but failed to save to local state: ${error instanceof Error ? error.message : error}`;
    warn(MODULE, stateSaveWarning);
  }

  return {
    commentUrl,
    issueUrl: options.issueUrl,
    ...(gistSyncWarning && { gistSyncWarning }),
    ...(stateSaveWarning && { stateSaveWarning }),
    ...(scriptMismatchWarning && { scriptMismatchWarning }),
  };
}
