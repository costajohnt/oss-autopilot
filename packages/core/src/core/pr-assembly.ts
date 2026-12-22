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
import { determineStatus } from './status-determination.js';
import {
  type ReviewComment,
  determineReviewDecision,
  getLatestChangesRequestedDate,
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
}

/** Config subset the assembly needs — the fields `determineStatus` and comment analysis consume. */
export interface AssemblyConfig {
  githubUsername: string;
  dormantThresholdDays: number;
  approachingDormantDays: number;
}

/** HEAD-commit metadata used to decide whether maintainer feedback has been addressed. */
export interface CommitInfo {
  date?: string;
  /** GitHub login of the HEAD commit author. */
  author?: string;
}

/**
 * Assemble a {@link FetchedPR} from normalized signals.
 *
 * `commitInfo` is either the HEAD commit already in hand (the GraphQL batch
 * carries it) or a thunk the REST path uses to avoid an extra
 * `repos.getCommit` call. The thunk is invoked only when the status logic
 * needs the HEAD commit date (an unresponded maintainer comment or a
 * changes-requested review). `determineStatus` consults the date only in
 * those same branches, so status is identical either way; the difference is
 * that a known commit is always recorded on the PR, which keeps
 * `latestActivityAt` (override auto-clear, #1713) off `updatedAt` for PRs
 * with no human comments.
 */
export async function assembleFetchedPR(
  signals: PRSignals,
  config: AssemblyConfig,
  commitInfo: CommitInfo | undefined | (() => Promise<CommitInfo | undefined>),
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

  // We need the commit date when hasUnrespondedComment is true (to distinguish
  // "needs_response" from "waiting_on_maintainer") OR when reviewDecision is
  // "changes_requested" (to detect needs_changes: review requested changes but
  // no new commits pushed). Fetched lazily so the REST path skips the call when
  // it isn't needed.
  const needCommitDate = hasUnrespondedComment || reviewDecision === 'changes_requested';
  let headCommit = typeof commitInfo === 'function' ? undefined : commitInfo;
  if (typeof commitInfo === 'function' && needCommitDate) headCommit = await commitInfo();
  const latestCommitDate = headCommit?.date;
  const latestCommitAuthor = headCommit?.author;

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

  // Find the date of the latest changes_requested review (delegated to review-analysis module)
  const latestChangesRequestedDate = getLatestChangesRequestedDate(reviews);

  const { status: ciStatus, failingCheckNames, failingCheckConclusions } = signals.ciStatus;

  // Classify failing checks (delegated to ci-analysis module)
  const classifiedChecks = classifyFailingChecks(failingCheckNames, failingCheckConclusions);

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
    latestCommitDate,
    latestCommitAuthor,
    contributorUsername: config.githubUsername,
    lastMaintainerCommentDate: lastMaintainerComment?.createdAt,
    latestChangesRequestedDate,
    unansweredComments: unrespondedComments.map((c) => ({
      createdAt: c.createdAt,
      authorApprovalDate: getStandingApprovalDate(reviews, c.author),
    })),
    hasActionableCIFailure,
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
    latestCommitDate,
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
