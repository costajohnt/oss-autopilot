/**
 * Shared PR assembly — turns normalized PR signals into a {@link FetchedPR}.
 *
 * Extracted from `PRMonitor.fetchPRDetails` (#1272 lineage) so the REST
 * enrichment path and the batched GraphQL enrichment path (`pr-graphql.ts`)
 * share ONE status-determination pipeline. Both paths normalize their raw
 * data into {@link PRSignals} and call {@link assembleFetchedPR}, which
 * guarantees the computed {@link FetchedPRStatus} (CI state, review decision,
 * merge conflicts, unresponded maintainer comments) is byte-for-byte identical
 * regardless of the transport used to fetch the data.
 */

import { daysBetween } from './dates.js';
import { FetchedPR, CIStatusResult } from './types.js';
import { commitDateOf, type BranchCommit } from './commit-date.js';
import { determineStatus, isContributorCommit, normalizeToEpochMs } from './status-determination.js';
import {
  type ReviewComment,
  determineReviewDecision,
  getLatestChangesRequestedDate,
  getReviewedCommitSha,
  getStandingApprovalDate,
  checkUnrespondedComments,
  getFirstMaintainerResponseAt,
  getLastMaintainerActivity,
  type ActivityEvent,
} from './review-analysis.js';
import { analyzeChecklist } from './checklist-analysis.js';
import { closingIssueUrl, mentionedIssueUrls } from './github-stats.js';
import { extractMaintainerActionHints } from './maintainer-analysis.js';
import { categorizeCIStatus, classifyFailingChecks } from './ci-analysis.js';
import { computeDisplayLabel } from './display-utils.js';

/** Issue comment in the shape `checkUnrespondedComments`/`getFirstMaintainerResponseAt` read. */
export interface AssemblyComment {
  user?: { login?: string; type?: string | null } | null;
  author_association?: string | null;
  body?: string | null;
  created_at: string;
}

/** Submitted review in the shape the review-analysis helpers read. */
export interface AssemblyReview {
  user?: { login?: string; type?: string | null } | null;
  author_association?: string | null;
  body?: string | null;
  submitted_at?: string | null;
  state?: string | null;
  id?: number;
  /** The head commit the review was submitted against. */
  commit_id?: string | null;
  /** GraphQL `authorCanPushToRepository`; unset when it could not be read (#2192). */
  author_can_push?: boolean | null;
}

/**
 * Normalized, transport-agnostic PR signals consumed by {@link assembleFetchedPR}.
 * Produced by either the REST path (from `pulls.get` + list endpoints + CI
 * analysis) or the GraphQL path (from a batched query mapped back into these
 * REST-equivalent shapes).
 */
export interface PRSignals {
  prUrl: string;
  owner: string;
  repo: string;
  number: number;
  id: number;
  title: string;
  /** PR body; empty string when absent (matches REST `body || ''`). */
  body: string;
  createdAt: string;
  updatedAt: string;
  /** True when the PR has a merge conflict (REST `mergeable === false || mergeable_state === 'dirty'`). */
  hasMergeConflict: boolean;
  comments: AssemblyComment[];
  reviews: AssemblyReview[];
  reviewComments: ReviewComment[];
  /**
   * Non-comment activity that can mark maintainer engagement: commits (by
   * author and committer), force-pushes, review requests, labels. Optional;
   * absent means comments/reviews alone drive the dormancy clock.
   */
  activityEvents?: ActivityEvent[];
  ciStatus: CIStatusResult;
  /** A status override exists for this PR; its auto-clear reads the HEAD commit date (#1713). */
  hasStatusOverride?: boolean;
}

/** Config subset the assembly needs — the fields `determineStatus` and comment analysis consume. */
export interface AssemblyConfig {
  githubUsername: string;
  dormantThresholdDays: number;
  approachingDormantDays: number;
}

/** The branch's commits, used to decide whether maintainer feedback has been addressed (#2135). */
export interface BranchHistory {
  /** Commits on the branch now, HEAD last. A long branch may be missing its oldest ones. */
  commits: BranchCommit[];
  /** First parent of commits feedback was given on, by SHA. Tells a rebase from an amend (#2042). */
  reviewedParents?: ReadonlyMap<string, string>;
  /**
   * Force-pushes, oldest first, each with the HEAD it replaced. Gives a plain
   * comment, which names no commit, the commit it was about. The REST timeline
   * does not report the replaced HEAD, so that path leaves `beforeSha` out.
   */
  forcePushes?: Array<{ at: string; beforeSha?: string }>;
  /**
   * Force-pushes older than the listed ones happened but were not fetched (the
   * GraphQL window was full). Feedback older than every listed one may have
   * been followed by an unlisted force-push, so which HEAD it was about is
   * unknown. REST lists them all.
   */
  hasOlderForcePushes?: boolean;
}

/** Fetches the history; `commentSha` is the commit the last unanswered comment was made on, if it was a review. */
export type BranchHistoryFetcher = (commentSha: string | undefined) => Promise<BranchHistory | undefined>;

/** The commit some feedback was about. */
interface FeedbackCommit {
  /** Undefined when nothing names it. */
  sha?: string;
  /** The branch was force-pushed after the feedback, and nothing says which HEAD that replaced. */
  isUnknownRewrite?: boolean;
}

/** The commit the feedback given at `at` was about: the reviewed one, else the HEAD the next force-push replaced. */
function feedbackCommit(reviews: AssemblyReview[], history: BranchHistory, at: string | undefined): FeedbackCommit {
  const reviewed = getReviewedCommitSha(reviews, at);
  if (reviewed || !at) return { sha: reviewed };
  const atMs = normalizeToEpochMs(at);
  const pushes = history.forcePushes ?? [];
  // No listed force-push is as old as the feedback, and older ones went
  // unfetched: the first one after the feedback, and the HEAD it replaced, may
  // be among the missing. A listed one from before the feedback means every
  // later one is listed (one with an unparseable date is not taken as before).
  const isBeforeFeedback = (p: { at: string }) => normalizeToEpochMs(p.at) <= atMs;
  if (history.hasOlderForcePushes && pushes.every((p) => !isBeforeFeedback(p))) return { isUnknownRewrite: true };
  const push = pushes.find((p) => normalizeToEpochMs(p.at) > atMs);
  return { sha: push?.beforeSha, isUnknownRewrite: push !== undefined && !push.beforeSha };
}

/** `commit`'s {@link commitDateOf}, given that the feedback it is compared with was about `feedback`. */
function commitDateSince(history: BranchHistory, commit: BranchCommit, feedback: FeedbackCommit): string | undefined {
  const { sha: reviewedSha, isUnknownRewrite } = feedback;
  // A rebase or an amend, no telling which: the author date keeps the feedback open rather than hide it.
  if (isUnknownRewrite) return commit.authorDate ?? commitDateOf(commit);
  // The reviewed commit still being on the branch means nothing was rewritten since.
  if (!reviewedSha || history.commits.some((c) => c.sha === reviewedSha)) return commitDateOf(commit);
  return commitDateOf({ ...commit, reviewedSha, reviewedParentSha: history.reviewedParents?.get(reviewedSha) });
}

/**
 * Whether each commit on the branch is the contributor's own (#547). A commit
 * whose author email is linked to no GitHub account has no login, and could be
 * anyone's: it counts as theirs only when its author email is one a commit
 * with their login carries, or when no commit on the branch has a login at all
 * (nothing tells the authors apart, so the unlinked author is taken to be the
 * contributor, as before the whole branch was read). Merges do not count as
 * commits with a login here: a maintainer's "Update branch" says nothing about
 * who writes the branch's own commits, and must not hide an unlinked
 * contributor's fix.
 */
function contributorCommitTest(history: BranchHistory, username: string): (commit: BranchCommit) => boolean {
  const isOwnLogin = (commit: BranchCommit) => isContributorCommit(commit.authorLogin ?? undefined, username);
  const ownEmails = new Set<string>();
  for (const c of history.commits) {
    if (isOwnLogin(c) && c.authorEmail) ownEmails.add(c.authorEmail.toLowerCase());
  }
  const hasAnyLogin = history.commits.some((c) => !c.isMerge && c.authorLogin);
  return (commit) => {
    if (commit.authorLogin) return isOwnLogin(commit);
    return !hasAnyLogin || (!!commit.authorEmail && ownEmails.has(commit.authorEmail.toLowerCase()));
  };
}

/**
 * Date of the newest commit that can answer `feedback` (#2135): the
 * contributor's own (see {@link contributorCommitTest}), and not a merge. So
 * merging the base branch answers nothing, a bot's or a stranger's commit on
 * top of that merge does not either, and a maintainer's "Update branch" or
 * push on top of a fix does not hide it.
 */
function newestContributorCommitDate(
  history: BranchHistory,
  username: string,
  feedback: FeedbackCommit,
): string | undefined {
  const isContributors = contributorCommitTest(history, username);
  let newest: string | undefined;
  let newestMs = -Infinity;
  for (const commit of history.commits) {
    if (commit.isMerge || !isContributors(commit)) continue;
    const date = commitDateSince(history, commit, feedback);
    const ms = normalizeToEpochMs(date);
    if (ms > newestMs) {
      newest = date;
      newestMs = ms;
    }
  }
  return newest;
}

/**
 * Assemble a {@link FetchedPR} from normalized signals.
 *
 * `branchHistory` is either the history already in hand (the GraphQL batch
 * carries it) or a thunk the REST path uses to avoid extra
 * `repos.getCommit` calls. The thunk is invoked only when the status logic
 * needs commit dates (an unresponded maintainer comment or a
 * changes-requested review) or a status override does. `determineStatus`
 * consults the dates only in those same branches, so status is identical
 * either way; the difference is that a known HEAD commit is always recorded
 * on the PR, which keeps `latestActivityAt` (override auto-clear, #1713) off
 * `updatedAt` for PRs with no human comments.
 */
export async function assembleFetchedPR(
  signals: PRSignals,
  config: AssemblyConfig,
  branchHistory: BranchHistory | undefined | BranchHistoryFetcher,
): Promise<FetchedPR> {
  const { comments, reviews, reviewComments } = signals;

  // Determine review decision (delegated to review-analysis module)
  const reviewDecision = determineReviewDecision(reviews);

  const mergeConflict = signals.hasMergeConflict;

  // Check if there's an unresponded maintainer comment (delegated to review-analysis module)
  const { hasUnrespondedComment, lastMaintainerComment, lastMaintainerCommentBody, unrespondedComments } =
    checkUnrespondedComments(comments, reviews, reviewComments, config.githubUsername);

  // Earliest maintainer response, computed from the comment/review timeline (#1461).
  const firstMaintainerResponseAt = getFirstMaintainerResponseAt(comments, reviews, config.githubUsername);

  // Find the date of the latest changes_requested review (delegated to review-analysis module)
  const latestChangesRequestedDate = getLatestChangesRequestedDate(reviews);

  // We need commit dates when hasUnrespondedComment is true (to distinguish
  // "needs_response" from "waiting_on_maintainer") OR when reviewDecision is
  // "changes_requested" (to detect needs_changes: review requested changes but
  // no new commits pushed). Fetched lazily so the REST path skips the calls when
  // they aren't needed.
  const needCommitDate =
    hasUnrespondedComment || reviewDecision === 'changes_requested' || signals.hasStatusOverride === true;
  let history = typeof branchHistory === 'function' ? undefined : branchHistory;
  if (typeof branchHistory === 'function' && needCommitDate) {
    history = await branchHistory(getReviewedCommitSha(reviews, lastMaintainerComment?.createdAt));
  }
  const headCommit = history?.commits.at(-1);
  // Each piece of feedback is compared against the commit it was about.
  const datesSince = (at: string | undefined) => {
    if (!history || !headCommit) return {};
    const feedback = feedbackCommit(reviews, history, at);
    return {
      head: commitDateSince(history, headCommit, feedback),
      contributor: newestContributorCommitDate(history, config.githubUsername, feedback),
    };
  };
  const sinceChangesRequested = datesSince(latestChangesRequestedDate);

  // Analyze PR body for incomplete checklists (delegated to checklist-analysis module)
  const { hasIncompleteChecklist, checklistStats } = analyzeChecklist(signals.body || '');

  // Extract maintainer action hints from the whole comment, not the display excerpt:
  // the request often comes after the first 200 characters (#2171).
  const maintainerActionHints = extractMaintainerActionHints(lastMaintainerCommentBody, reviewDecision);

  // Days since ANY activity (updatedAt). The contributor's own pings and
  // rebases reset this, so it drives follow-up timing and stale-CI demotion,
  // not dormancy.
  const now = new Date();
  const daysSinceActivity = daysBetween(new Date(signals.updatedAt), now);

  // Days since the last non-contributor, non-bot activity (or PR creation).
  // This drives stalenessTier so a PR the maintainers ignore goes dormant
  // even while the contributor keeps pinging it.
  const { lastMaintainerActivityAt, authorPingsSinceMaintainerActivity } = getLastMaintainerActivity(
    comments,
    reviews,
    reviewComments,
    signals.activityEvents ?? [],
    config.githubUsername,
    signals.createdAt,
  );
  const daysSinceMaintainerActivity = daysBetween(new Date(lastMaintainerActivityAt), now);

  const { status: ciStatus, failingCheckNames, failingChecks } = signals.ciStatus;

  // Classify failing checks (delegated to ci-analysis module)
  const classifiedChecks = classifyFailingChecks(failingChecks);

  // Aggregate 5-state CI categorization (#1272).
  const ciCategorization = categorizeCIStatus({ ciStatus, failingCheckNames, classifiedChecks });

  // Determine status
  const hasActionableCIFailure = ciStatus === 'failing' && classifiedChecks.some((c) => c.category === 'actionable');
  const { status, actionReason, waitReason, stalenessTier, actionReasons } = determineStatus({
    ciStatus,
    hasMergeConflict: mergeConflict,
    hasUnrespondedComment,
    hasIncompleteChecklist,
    reviewDecision,
    daysSinceActivity,
    daysSinceMaintainerActivity,
    dormantThreshold: config.dormantThresholdDays,
    approachingThreshold: config.approachingDormantDays,
    latestCommitDate: sinceChangesRequested.contributor,
    latestCommitDateForComment: datesSince(lastMaintainerComment?.createdAt).contributor,
    lastMaintainerCommentDate: lastMaintainerComment?.createdAt,
    latestChangesRequestedDate,
    unansweredComments: unrespondedComments.map((c) => ({
      createdAt: c.createdAt,
      authorApprovalDate: getStandingApprovalDate(reviews, c.author),
    })),
    hasActionableCIFailure,
    hasSignoffFailure: classifiedChecks.some((c) => c.hint !== undefined),
  });

  const pr: FetchedPR = {
    id: signals.id,
    url: signals.prUrl,
    repo: `${signals.owner}/${signals.repo}`,
    number: signals.number,
    title: signals.title,
    issueUrl: closingIssueUrl(signals.body, signals.prUrl),
    mentionedIssueUrls: mentionedIssueUrls(signals.title, signals.body, signals.prUrl),
    status,
    actionReason,
    waitReason,
    stalenessTier,
    actionReasons,
    createdAt: signals.createdAt,
    updatedAt: signals.updatedAt,
    firstMaintainerResponseAt,
    daysSinceActivity,
    lastMaintainerActivityAt,
    daysSinceMaintainerActivity,
    authorPingsSinceMaintainerActivity,
    ciStatus,
    failingCheckNames,
    classifiedChecks,
    ciCategorization,
    hasMergeConflict: mergeConflict,
    reviewDecision,
    hasUnrespondedComment,
    lastMaintainerComment,
    latestCommitDate: sinceChangesRequested.head,
    hasIncompleteChecklist,
    checklistStats,
    maintainerActionHints,
    displayLabel: '', // computed below
    displayDescription: '', // computed below
  };

  // Compute display labels (#79) — delegated to display-utils module
  const { displayLabel, displayDescription } = computeDisplayLabel(pr);
  pr.displayLabel = displayLabel;
  // Incomplete checklist is informational, never needs_addressing on its own
  // (see collectAllActionReasons); keep it visible as a note.
  pr.displayDescription =
    hasIncompleteChecklist && checklistStats
      ? `${displayDescription} (note: checklist ${checklistStats.checked}/${checklistStats.total})`
      : displayDescription;

  return pr;
}
