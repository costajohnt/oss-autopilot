/**
 * Daily check command
 * Fetches all open PRs fresh from GitHub (v2: no PR-level state tracking),
 * generates a digest, and updates repo scores and analytics in local state.
 *
 * Domain logic lives in src/core/daily-logic.ts; this file is a thin
 * orchestration layer that wires up the phases and handles I/O.
 */

import {
  getStateManager,
  parseGitHubUrl,
  issueRefKey,
  PRMonitor,
  IssueConversationMonitor,
  requireGitHubToken,
  renderGistWarning,
  renderUnknownModeWarning,
  CRITICAL_STATUSES,
  shouldAutoUnshelve,
  shelveReasonsOf,
  withoutShelvedNeedsAddressing,
  applyStatusOverrides,
  computeRepoSignals,
  computeLedgerRepoSignals,
  GistConcurrencyError,
  groupPRsByRepo,
  assessCapacity,
  collectActionableIssues,
  computeActionMenu,
  collectEngagedIssues,
  getOctokit,
  toShelvedPRRef,
  summarizeAttentionBuckets,
  shouldSuggestClose,
  selectClosedPRStatusCandidates,
  toClosedPRStatusUpdate,
  activeWorkClaims,
  finishedImplementations,
  type WorkClaim,
  type ClosedPRStatusCandidate,
  type ClosedPRStatusUpdate,
  type MergedPRNotes,
  type ReviewedPRFollowUp,
  type MergedContribution,
  type AttentionSummary,
  type DailyDigest,
  type FetchedPR,
  type ShelvedPRRef,
  type MergedPR,
  type ClosedPR,
  type CommentedIssue,
  type CommentedIssueWithResponse,
  type FetchCommentedIssuesResult,
  type PRCheckFailure,
  type RepoGroup,
} from '../core/index.js';
import { errorMessage, isRateLimitOrAuthError } from '../core/errors.js';
import { DEFAULT_CONCURRENCY, runWorkerPool } from '../core/concurrency.js';
import { wrapUntrustedContent } from '../core/untrusted-content.js';
import { computeStrategy, shouldComputeStrategy, type StrategyResult } from '../core/strategy.js';
import { debug, warn } from '../core/logger.js';
import { emptyPRCountsResult } from '../core/github-stats.js';
import { getHttpCache } from '../core/http-cache.js';
import type { FetchPRsResult } from '../core/pr-monitor.js';
import { isShelvedForDisplay, openPRRefs, updateMonthlyAnalytics, withPreviousRows } from './dashboard-data.js';
import {
  deduplicateDigest,
  compactActionableIssues,
  compactRepoGroups,
  buildStalenessWarning,
  type DailyOutput,
  type DailyWarning,
  type CapacityAssessment,
  type ActionableIssue,
  type ActionMenu,
  type MergedPRListUpdate,
  type PendingLearnings,
} from '../formatters/json.js';
import { reconcileMergedPRsWithList } from './merge-loop.js';
import { guidelineProposalStatus, isProposalRepo } from './guidelines.js';
import {
  describeError,
  httpStatusLabel,
  isGoneError,
  nonFatalCatchWithWarning,
  recordWarning,
} from './daily-warnings.js';
import { formatBriefSummary, formatSummary } from './daily-render.js';
import { getPacingStatus, type PacingStatus } from '../core/pacing.js';
import { fenceMergedPRNotes, runMergedPRNotesPhase } from './daily-merged-pr-notes.js';
import { fetchRecentPRLists } from './daily-recent-prs.js';
import { fenceReviewedPR, runReviewedPRsPhase } from './daily-reviewed-prs.js';
import { fenceMergedContribution, runContributorThanksPhase } from './daily-contributor-thanks.js';
import { batchOnFreshBaseline, filterDismissedIssues, reloadOrWarn } from './daily-dismiss-filter.js';
import {
  applyRepoMetadata,
  confirmRepoTransfers,
  newestStamp,
  renameCounts,
  fetchClosedLedgerGap,
  fetchMergedLedgerGap,
  resetStaleClosedCounts,
  storeClosedLedger,
  storeMergedLedger,
  syncLedgersWithGitHub,
} from './daily-ledger.js';

const MODULE = 'daily';

/** Cached GitHub responses older than this are dropped at the end of a daily run (#2159). */
const HTTP_CACHE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

// Re-export domain functions so existing consumers (tests, dashboard, startup)
// can continue importing from './daily.js' without changes.
export {
  applyStatusOverrides,
  computeRepoSignals,
  groupPRsByRepo,
  assessCapacity,
  collectActionableIssues,
  computeActionMenu,
  toShelvedPRRef,
  CRITICAL_STATUSES,
} from '../core/index.js';
export { formatBriefSummary, formatSummary, printDigest } from './daily-render.js';

// buildStarFilter moved to core/daily-logic.ts so the dashboard layer can
// reuse it without crossing the commands → sibling-command boundary
// (#1208 M7). Re-exported here for backward compatibility with anyone
// importing from this module.
import { buildStarFilter } from '../core/daily-logic.js';
import { cachedForkPruneLine } from './fork-prune.js';

/**
 * Internal result of the daily check, using full (non-deduplicated) types.
 * Consumed by printDigest() (text mode) and converted to DailyOutput (JSON mode)
 * via toDailyOutput() which deduplicates PR objects.
 */
export interface DailyCheckResult {
  digest: DailyDigest;
  capacity: CapacityAssessment;
  summary: string;
  briefSummary: string;
  actionableIssues: ActionableIssue[];
  /** Unified attention-bucket counts over active PRs (#1352). */
  attention: AttentionSummary;
  actionMenu: ActionMenu;
  commentedIssues: CommentedIssue[];
  repoGroups: RepoGroup[];
  failures: PRCheckFailure[];
  /** Non-fatal warnings from ancillary pipeline phases — see #1042. */
  warnings: DailyWarning[];
  /**
   * Periodic strategy snapshot (#1270). Set when the cadence trigger
   * fires AND the user has crossed `STRATEGY_MIN_PRS`. The action-menu
   * renderer in `commands/oss.md` reads this; absent or null on runs
   * where the gate stays silent.
   */
  strategySummary?: StrategyResult | null;
  /**
   * Curated-list entries auto-marked done because their PR merged (#1463).
   * Set only when at least one entry was struck this run; merge-free runs
   * omit it so serialized output (and contract goldens) stay unchanged.
   */
  listUpdates?: MergedPRListUpdate[];
  /**
   * Recently merged PRs whose learnings the host should extract now, without
   * asking (#1696). Set only when `config.autoExtractLearnings` is on, Gist
   * persistence is available, and at least one such PR exists; otherwise
   * absent, so goldens and merge-free runs are unchanged.
   */
  pendingLearnings?: PendingLearnings;
  /**
   * Closed-unmerged PRs whose linked issue still needs a status update from
   * the user (#1863). Set only when at least one exists; see
   * {@link DailyOutput.closedPRStatusUpdates}.
   */
  closedPRStatusUpdates?: ClosedPRStatusUpdate[];
  /**
   * Recently merged PRs with maintainer notes the user has not answered
   * (#1861). Set only when at least one exists; see
   * {@link DailyOutput.mergedPRNotes}. Raw excerpts here; `toDailyOutput`
   * fences them.
   */
  mergedPRNotes?: MergedPRNotes[];
  /**
   * PRs the user reviewed where the author pushed or replied since (#1857).
   * Set only when at least one exists; see {@link DailyOutput.reviewedPRs}.
   * Raw excerpts here; `toDailyOutput` fences them.
   */
  reviewedPRs?: ReviewedPRFollowUp[];
  /**
   * Merged outside contributions the user has not thanked the author for.
   * Set only when at least one exists; see {@link DailyOutput.contributionsToThank}.
   */
  contributionsToThank?: MergedContribution[];
  /**
   * Live work claims (#1856, #1852). Set only when at least one exists; see
   * {@link DailyOutput.workClaims}.
   */
  workClaims?: WorkClaim[];
  /** Pacing counts (#1911); set only when a pacing cap is set. See {@link DailyOutput.pacing}. */
  pacing?: PacingStatus;
}

// ---------------------------------------------------------------------------
// Phase result types
// ---------------------------------------------------------------------------

interface FetchedPRData {
  openFetch: FetchPRsResult;
  mergedCounts: Map<string, { count: number; lastMergedAt: string | null }>;
  /** Which count searches hit their pagination cap, leaving `mergedCounts` / `closedCounts` partial. */
  truncatedSearches: { merged: boolean; closed: boolean };
  /** GitHub's all-time merged PR count, or undefined when the count search failed. */
  mergedTotalCount: number | undefined;
  /** GitHub's all-time closed-without-merge count, or undefined when the count search failed. */
  closedTotalCount: number | undefined;
  closedCounts: Map<string, number>;
  /** Every PR the merged/closed count searches returned, for transfer detection. */
  searchedPRs: Array<{ url: string; title: string }>;
  monthlyCounts: Record<string, number>;
  monthlyClosedCounts: Record<string, number>;
  openedFromMerged: Record<string, number>;
  openedFromClosed: Record<string, number>;
  recentlyClosedPRs: ClosedPR[];
  recentlyMergedPRs: MergedPR[];
  /** `recentlyMergedPRs` is the [] fallback of a failed fetch, not an empty result (Phases 3.6 and 3.7). */
  recentlyMergedFetchFailed: boolean;
  commentedIssues: CommentedIssue[];
  /** Where this run's view of the user's PRs may have holes; see {@link SuccessorGaps}. */
  successorGaps: SuccessorGaps;
}

/**
 * Where this run's view of the user's PRs may be partial (#1863). Phase 3.6
 * reads this: a successor PR missing from the fetched lists would make a
 * closed PR look un-superseded, and the claim release that follows cannot be
 * undone. Only conditions that can hide a successor count. Per-PR comment
 * pagination caps and username auto-repair notes also land in
 * `FetchPRsResult.warnings`, but neither drops a PR from the list, so they
 * do not gate anything here.
 */
interface SuccessorGaps {
  /**
   * Why every repo is affected, or empty when none is: the open-PR search hit
   * the Search API's 1000-result cap, or the recently-merged fetch fell back
   * to an empty list (a just-merged successor would be invisible).
   */
  everywhere: string[];
  /**
   * Lowercased `owner/repo` of each PR whose per-PR enrichment failed. A
   * successor closes the same issue, so it almost always lives in the same
   * repo as the closed PR; a failure elsewhere says nothing about it.
   */
  failedRepos: Set<string>;
}

/** Lowercased `owner/repo` of a GitHub PR or issue URL, or undefined when it does not parse. */
function repoKeyOf(url: string): string | undefined {
  const parsed = parseGitHubUrl(url);
  return parsed ? `${parsed.owner}/${parsed.repo}`.toLowerCase() : undefined;
}

/**
 * Reasons a successor of `pr` could be missing from this run's lists, or an
 * empty array when the supersede check can be trusted for it.
 */
function successorGapsFor(pr: Pick<ClosedPR, 'url' | 'repo'>, gaps: SuccessorGaps): string[] {
  const reasons = [...gaps.everywhere];
  const repoKey = repoKeyOf(pr.url) ?? pr.repo.toLowerCase();
  if (gaps.failedRepos.has(repoKey)) reasons.push(`a PR fetch in ${repoKey} failed`);
  return reasons;
}

interface PartitionedPRs {
  activePRs: FetchedPR[];
  shelvedPRs: ShelvedPRRef[];
  autoUnshelvedPRs: ShelvedPRRef[];
  digest: DailyDigest;
}

// ---------------------------------------------------------------------------
// Phase functions
// ---------------------------------------------------------------------------

/**
 * Phase 1: Fetch all PR data from GitHub.
 * Retrieves open PRs, merged/closed counts, recently closed/merged PRs, and
 * issue conversation data — all in parallel where possible.
 */
/**
 * Record the issue monitor's non-fatal notes under the fetch phase (#1862):
 * its warnings (a gone issue, a truncated thread, issues past the
 * comment-fetch cap) and, under their own operation, the engaged issues
 * whose batched lookup failed and so were not checked at all this run. The
 * per-issue detail is in `failures`; the rollup below counts them too.
 */
function recordIssueMonitorNotes(
  warnings: DailyWarning[],
  result: Pick<FetchCommentedIssuesResult, 'warnings' | 'lookupFailures'>,
): void {
  for (const message of result.warnings) {
    warnings.push({ phase: 'fetch', operation: 'fetch commented issues', message });
  }
  if (result.lookupFailures > 0) {
    warnings.push({
      phase: 'fetch',
      operation: 'look up engaged issues',
      message: `${result.lookupFailures} engaged issue lookup(s) failed; those issues were not checked this run`,
    });
  }
}

/** The open-PR rows this run saves, by the dashboard refresh's rule; see {@link withPreviousRows}. */
function rowsToSave(openFetch: FetchPRsResult, recentlyClosedPRs: ClosedPR[], recentlyMergedPRs: MergedPR[]) {
  const stateManager = getStateManager();
  return withPreviousRows(openFetch, stateManager.getState(), [
    ...recentlyClosedPRs,
    ...recentlyMergedPRs,
    ...stateManager.getClosedPRs(),
    ...stateManager.getMergedPRs(),
  ]);
}

async function fetchPRData(prMonitor: PRMonitor, token: string, warnings: DailyWarning[]): Promise<FetchedPRData> {
  // Fetch all open PRs fresh from GitHub
  const fetchResult = await prMonitor.fetchUserOpenPRs();
  const { failures } = fetchResult;

  // Log any failures (but continue with successful checks)
  if (failures.length > 0) {
    // Per-PR detail lives in `result.failures`; record a rollup warning so
    // consumers that only read `warnings[]` still see the degradation signal.
    warnings.push({
      phase: 'fetch',
      operation: 'fetch open PRs',
      message: `${failures.length} PR fetch(es) failed`,
    });
    warn(MODULE, `${failures.length} PR fetch(es) failed`);
  }

  // Surface search-API truncation warnings (#1057 M25) so daily consumers
  // see the partial-view signal in their `warnings` array rather than only
  // in server logs.
  if (fetchResult.warnings) {
    for (const message of fetchResult.warnings) {
      warnings.push({
        phase: 'fetch',
        operation: 'fetch open PRs (truncated)',
        message,
      });
    }
  }

  // Build star filter from cached repoScores so low-star repos are excluded
  // from merged/closed histograms (#576). Repos with no cached star data pass through.
  const state = getStateManager().getState();
  const starFilter = buildStarFilter(state);

  // Fetch merged PR counts, closed PR counts, recently closed PRs, recently merged PRs, and commented issues in parallel
  // All stats fetches are non-critical (cosmetic/scoring), so isolate their failure
  const issueMonitor = new IssueConversationMonitor(token);
  const [mergedResult, closedResult, recentPRs] = await Promise.all([
    prMonitor.fetchUserMergedPRCounts(starFilter).catch(
      nonFatalCatchWithWarning({
        warnings,
        phase: 'fetch',
        operation: 'fetch merged PR counts',
        fallback: emptyPRCountsResult<{ count: number; lastMergedAt: string }>(),
      }),
    ),
    prMonitor.fetchUserClosedPRCounts(starFilter).catch(
      nonFatalCatchWithWarning({
        warnings,
        phase: 'fetch',
        operation: 'fetch closed PR counts',
        fallback: emptyPRCountsResult<number>(),
      }),
    ),
    // Phase 3.6 treats a failed or partial merged list as an incomplete view
    // of the user's PRs (a just-merged successor would be invisible).
    fetchRecentPRLists(prMonitor, warnings),
  ]);
  const { recentlyClosedPRs, recentlyMergedPRs } = recentPRs;

  // Issue conversations run after the PR lists: the engaged set (#1862)
  // needs the open, recently closed and recently merged PRs. The fetch has
  // custom messaging based on the error content, so it keeps its bespoke catch.
  const engaged = collectEngagedIssues({
    recentlyClosedPRs,
    recentlyMergedPRs,
    claims: state.activeIssues,
    openPRs: rowsToSave(fetchResult, recentlyClosedPRs, recentlyMergedPRs).prs,
    ledgerClosedPRs: getStateManager().getClosedPRs(),
    ledgerMergedPRs: getStateManager().getMergedPRs(),
  });
  const issueConversationResult = await issueMonitor.fetchCommentedIssues({ engaged }).catch((error) => {
    if (isRateLimitOrAuthError(error)) throw error;
    const msg = errorMessage(error);
    const needsSetup = msg.includes('No GitHub username configured');
    const humanMessage = needsSetup
      ? `Issue conversation tracking requires setup: ${msg}`
      : `Issue conversation fetch failed: ${msg}`;
    recordWarning(warnings, 'fetch', 'fetch commented issues', error, humanMessage);
    return {
      issues: [] as CommentedIssue[],
      failures: [{ issueUrl: 'N/A', error: `Issue conversation fetch failed: ${msg}` }],
      lookupFailures: 0,
      warnings: [] as string[],
    };
  });

  const { issues: commentedIssues } = issueConversationResult;
  recordIssueMonitorNotes(warnings, issueConversationResult);
  if (issueConversationResult.failures.length > 0) {
    warnings.push({
      phase: 'fetch',
      operation: 'fetch commented issues',
      message: `${issueConversationResult.failures.length} issue conversation check(s) failed`,
    });
    warn(MODULE, `${issueConversationResult.failures.length} issue conversation check(s) failed`);
  }

  const { repos: mergedCounts, monthlyCounts, monthlyOpenedCounts: openedFromMerged } = mergedResult;
  const {
    repos: closedCounts,
    monthlyCounts: monthlyClosedCounts,
    monthlyOpenedCounts: openedFromClosed,
  } = closedResult;

  // A failed PR URL comes from the Search API, so it parses; should one not,
  // its repo is unknown and the conservative reading is "could be anywhere".
  const successorGaps: SuccessorGaps = { everywhere: [], failedRepos: new Set() };
  if (fetchResult.searchTruncated) successorGaps.everywhere.push('the open-PR search was truncated');
  successorGaps.everywhere.push(...recentPRs.successorGapReasons);
  for (const failure of failures) {
    const repoKey = repoKeyOf(failure.prUrl);
    if (repoKey) successorGaps.failedRepos.add(repoKey);
    else successorGaps.everywhere.push(`a PR fetch failed for an unparseable URL (${failure.prUrl})`);
  }

  return {
    searchedPRs: [...mergedResult.searchedPRs, ...closedResult.searchedPRs],
    recentlyMergedFetchFailed: recentPRs.recentlyMergedFetchFailed,
    truncatedSearches: { merged: mergedResult.truncated, closed: closedResult.truncated },
    mergedTotalCount: mergedResult.totalCount,
    closedTotalCount: closedResult.totalCount,
    successorGaps,
    openFetch: fetchResult,
    mergedCounts,
    closedCounts,
    monthlyCounts,
    monthlyClosedCounts,
    openedFromMerged,
    openedFromClosed,
    recentlyClosedPRs,
    recentlyMergedPRs,
    commentedIssues,
  };
}

/**
 * Phase 2: Update repo scores in local state.
 * Applies stale repo reset, updates merged/closed counts, computes and stores
 * repo signals from open PR data, refreshes star counts, and syncs trusted projects.
 */
async function updateRepoScores(
  prMonitor: PRMonitor,
  openFetch: FetchPRsResult,
  mergedCounts: Map<string, { count: number; lastMergedAt: string | null }>,
  truncatedSearches: { merged: boolean; closed: boolean },
  closedCounts: Map<string, number>,
  transfers: ReadonlyMap<string, string>,
  warnings: DailyWarning[],
): Promise<void> {
  const stateManager = getStateManager();
  const { prs } = openFetch;

  // Batch all synchronous score mutations for a single disk write.
  // Per-repo try-catch: a single corrupted repo should not prevent updates to others.
  // Outer try-catch: save failure should not crash the daily check (in-memory mutations still apply).
  try {
    batchOnFreshBaseline(stateManager, () => {
      // Counts below are written in steps (reset or search count, then the
      // ledger raise); only the net change re-evaluates a repo (#2045).
      const outcomesBefore = stateManager.snapshotRepoOutcomes();

      // Re-key transferred repos and evict reopened/merged PRs from the closed
      // ledger before anything below reads or writes repoScores (#1923).
      syncLedgersWithGitHub(stateManager, transfers, openPRRefs(openFetch));

      // Reset stale repos first (so excluded/removed repos get zeroed).
      // Guard: if the API returned zero results but we have existing repos with merged PRs,
      // skip the reset to avoid wiping scores due to transient API failures.
      const existingReposWithMerges = Object.values(stateManager.getState().repoScores).filter(
        (s) => s.mergedPRCount > 0,
      );
      if (mergedCounts.size === 0 && existingReposWithMerges.length > 0) {
        warn(
          MODULE,
          `Skipping stale repo reset: API returned 0 merged PR results but state has ${existingReposWithMerges.length} repo(s) with merges. Possible API issue.`,
        );
      } else if (truncatedSearches.merged) {
        // A repo absent from a pagination-capped search may still have merges (#1897).
        debug(MODULE, 'Skipping stale repo reset: merged PR search was truncated.');
      } else {
        for (const score of Object.values(stateManager.getState().repoScores)) {
          if (!mergedCounts.has(score.repo)) {
            stateManager.updateRepoScore(score.repo, { mergedPRCount: 0 });
          }
        }
      }

      // Update merged/closed counts
      let mergedCountFailures = 0;
      for (const [repo, { count, lastMergedAt }] of mergedCounts) {
        try {
          stateManager.updateRepoScore(repo, { mergedPRCount: count, lastMergedAt: lastMergedAt || undefined });
        } catch (error) {
          mergedCountFailures++;
          warn(MODULE, `Failed to update merged count for ${repo}: ${errorMessage(error)}`);
        }
      }
      if (mergedCountFailures > 0) {
        // Partial or total failure (#1448): the batch outer-catch sees nothing
        // because the batch itself succeeded, but individual mutations inside
        // threw. The affected repos' scores are silently stale — surface it as
        // a warning distinct from the outer catch.
        warnings.push({
          phase: 'repo-scores',
          operation: 'update merged counts',
          message: `${mergedCountFailures} of ${mergedCounts.size} merged count update(s) failed. This may indicate corrupted state.`,
        });
        warn(
          MODULE,
          `[MERGED_COUNT_UPDATES_FAILED] ${mergedCountFailures} of ${mergedCounts.size} merged count update(s) failed.`,
        );
      }

      // Populate closedWithoutMergeCount in repo scores: zero the repos that
      // left the closed search, then write the counts it returned.
      resetStaleClosedCounts(stateManager, closedCounts, truncatedSearches.closed);
      let closedCountFailures = 0;
      for (const [repo, count] of closedCounts) {
        try {
          stateManager.updateRepoScore(repo, { closedWithoutMergeCount: count });
        } catch (error) {
          closedCountFailures++;
          warn(MODULE, `Failed to update closed count for ${repo}: ${errorMessage(error)}`);
        }
      }
      if (closedCountFailures > 0) {
        warnings.push({
          phase: 'repo-scores',
          operation: 'update closed counts',
          message: `${closedCountFailures} of ${closedCounts.size} closed count update(s) failed. This may indicate corrupted state.`,
        });
        warn(
          MODULE,
          `[CLOSED_COUNT_UPDATES_FAILED] ${closedCountFailures} of ${closedCounts.size} closed count update(s) failed.`,
        );
      }

      // The search counts above are capped at 300 PRs; raise each repo back
      // to its ledger count so a prolific user's totals never drop (#1897).
      stateManager.tryReconcilePRCounts();

      // Ledger-derived signals, recomputed each run for every scored repo so a
      // corrected closeReason clears hostility and repos without samples reset to null.
      const ledgerSignals = computeLedgerRepoSignals(
        [...stateManager.getMergedPRs(), ...stateManager.getClosedPRs()],
        prs,
      );
      for (const repo of Object.keys(stateManager.getState().repoScores)) {
        const derived = ledgerSignals.get(repo);
        const update = {
          avgResponseDays: derived?.avgResponseDays ?? null,
          signals: { hasHostileComments: derived?.hasHostileComments ?? false },
        };
        try {
          stateManager.updateRepoScore(repo, update);
        } catch (error) {
          warn(MODULE, `Failed to update ledger signals for ${repo}: ${errorMessage(error)}`);
        }
      }

      // Update repo signals from observed open PR data
      const repoSignals = computeRepoSignals(prs);
      let signalUpdateFailures = 0;
      for (const [repo, signals] of repoSignals) {
        try {
          stateManager.updateRepoScore(repo, { signals });
        } catch (error) {
          signalUpdateFailures++;
          warn(MODULE, `Failed to update signals for ${repo}: ${errorMessage(error)}`);
        }
      }
      if (signalUpdateFailures > 0) {
        warnings.push({
          phase: 'repo-scores',
          operation: 'update repo signals',
          message: `${signalUpdateFailures} of ${repoSignals.size} signal update(s) failed. This may indicate corrupted state.`,
        });
        warn(
          MODULE,
          `[SIGNAL_UPDATES_FAILED] ${signalUpdateFailures} of ${repoSignals.size} signal update(s) failed. This may indicate corrupted state.`,
        );
      }

      stateManager.restoreUnchangedEvaluations(outcomesBefore);
    });
  } catch (error) {
    recordWarning(warnings, 'repo-scores', 'persist repo score updates', error);
  }

  // Fetch metadata (stars + language) for all scored repos — async, so outside the batch above
  const allRepos = Object.keys(stateManager.getState().repoScores);
  let repoMetadata: Awaited<ReturnType<PRMonitor['fetchRepoMetadata']>>;
  try {
    repoMetadata = await prMonitor.fetchRepoMetadata(allRepos);
  } catch (error) {
    if (isRateLimitOrAuthError(error)) throw error;
    recordWarning(warnings, 'repo-scores', 'fetch repo metadata', error);
    warn(
      MODULE,
      'Repos without cached metadata will be excluded from dashboard stats and metadata badges until fetched on the next successful run.',
    );
    repoMetadata = new Map();
  }
  // Batch metadata + trust sync mutations for a single disk write
  try {
    batchOnFreshBaseline(stateManager, () => {
      // Stars and languages in, then untracked and private repositories out (#1924).
      applyRepoMetadata(stateManager, repoMetadata, warnings);

      // Auto-sync trustedProjects from repos with merged PRs
      let trustSyncFailures = 0;
      for (const [repo] of mergedCounts) {
        try {
          stateManager.addTrustedProject(repo);
        } catch (error) {
          trustSyncFailures++;
          warn(MODULE, `Failed to sync trusted project ${repo}: ${errorMessage(error)}`);
        }
      }
      if (trustSyncFailures > 0) {
        warnings.push({
          phase: 'repo-scores',
          operation: 'sync trusted projects',
          message: `${trustSyncFailures} of ${mergedCounts.size} trusted project sync(s) failed. This may indicate corrupted state.`,
        });
        warn(
          MODULE,
          `[TRUST_SYNCS_FAILED] ${trustSyncFailures} of ${mergedCounts.size} trusted project sync(s) failed. This may indicate corrupted state.`,
        );
      }
    });
  } catch (error) {
    recordWarning(warnings, 'repo-scores', 'persist metadata/trust updates', error);
  }
}

/**
 * Phase 4: Partition PRs into active vs shelved buckets.
 * Auto-unshelves PRs where maintainers have engaged, generates the digest,
 * and persists state.
 */
function partitionPRs(
  prMonitor: PRMonitor,
  openFetch: FetchPRsResult,
  recentlyClosedPRs: ClosedPR[],
  recentlyMergedPRs: MergedPR[],
  warnings: DailyWarning[],
): PartitionedPRs {
  const stateManager = getStateManager();

  // Apply dashboard/CLI status overrides before partitioning.
  // This ensures PRs reclassified in the dashboard (e.g., "Need Attention" → "Waiting")
  // are respected by the CLI pipeline.
  // Override-application failures (#1448) mean a PR silently shows its
  // un-overridden status — record each into the run's warnings[].
  // Reload first: the overrides read here decide what the batch below writes
  // (unshelve, lastDigest). Reading them from the state loaded before the
  // network phases would persist decisions the dashboard already superseded.
  stateManager.reloadIfChanged();
  const withOverrides = (rows: FetchedPR[]): FetchedPR[] => {
    const overrideFailures: string[] = [];
    const overridden = applyStatusOverrides(rows, stateManager.getState(), overrideFailures);
    for (const failure of overrideFailures) {
      recordWarning(warnings, 'partition', 'apply status override', null, failure);
    }
    return overridden;
  };
  const overriddenPRs = withOverrides(openFetch.prs);

  // Partition PRs into active vs shelved, auto-unshelving when maintainers engage
  const shelvedPRs: ShelvedPRRef[] = [];
  const autoUnshelvedPRs: ShelvedPRRef[] = [];
  const activePRs: FetchedPR[] = [];

  // Wrap mutations in batch: unshelvePR calls + setLastDigest produce a single save.
  // Outer try-catch: save failure should not crash the daily check (in-memory mutations still apply).
  let digest: DailyDigest | undefined;
  try {
    batchOnFreshBaseline(stateManager, () => {
      const shelvedPRInfo = stateManager.getState().config.shelvedPRInfo;
      for (const pr of overriddenPRs) {
        if (stateManager.isPRShelved(pr.url)) {
          if (shouldAutoUnshelve(pr, shelvedPRInfo)) {
            stateManager.unshelvePR(pr.url);
            autoUnshelvedPRs.push(toShelvedPRRef(pr));
            activePRs.push(pr);
          } else {
            // Still shelved: record its reasons if the shelve could not (#1922).
            stateManager.fillShelvedPRReasons(pr.url, shelveReasonsOf(pr));
            shelvedPRs.push(toShelvedPRRef(pr));
          }
        } else if (pr.stalenessTier === 'dormant' && !CRITICAL_STATUSES.has(pr.status)) {
          // Dormant PRs are auto-shelved unless they need addressing
          // (e.g. maintainer commented on a stale PR — it should resurface)
          shelvedPRs.push(toShelvedPRRef(pr));
        } else {
          activePRs.push(pr);
        }
      }

      // Generate the in-memory digest from override-applied PRs so daily's own
      // status categories (needsAddressing/waiting partitions, counts, JSON
      // output) reflect dashboard/CLI reclassifications.
      // Note: digest.openPRs contains ALL fetched PRs (including shelved).
      // We override summary fields below to reflect active-only counts.
      digest = withoutShelvedNeedsAddressing(
        prMonitor.generateDigest(overriddenPRs, recentlyClosedPRs, recentlyMergedPRs),
        shelvedPRs,
      );

      // Attach shelve info to digest
      digest.shelvedPRs = shelvedPRs;
      digest.autoUnshelvedPRs = autoUnshelvedPRs;
      digest.summary.totalActivePRs = activePRs.length;

      // The PERSISTED digest keeps RAW statuses (#1445): it seeds the
      // dashboard server's cached rebuild source, and applyStatusOverrides
      // can only apply overrides, never un-apply baked ones — persisting the
      // override-applied digest would make CLEARING an override (move
      // target=auto) a silent no-op whenever the dashboard's background
      // refresh fails. Mirrors the raw-digest contract in dashboard-data.ts
      // (which also attaches override-derived shelve info to a raw digest).
      const saved = rowsToSave(openFetch, recentlyClosedPRs, recentlyMergedPRs);
      const rawDigest = prMonitor.generateDigest(saved.prs, recentlyClosedPRs, recentlyMergedPRs);
      if (saved.carriedPRs) rawDigest.carriedPRs = saved.carriedPRs;
      // Its totals cover the carried rows too, which come after the loaded ones.
      const carried = withOverrides(saved.prs.slice(openFetch.prs.length));
      const carriedShelved = carried.filter((pr) => isShelvedForDisplay(pr, stateManager.getState().config));
      rawDigest.shelvedPRs = [...shelvedPRs, ...carriedShelved.map((pr) => toShelvedPRRef(pr))];
      rawDigest.autoUnshelvedPRs = autoUnshelvedPRs;
      rawDigest.summary.totalActivePRs = activePRs.length + carried.length - carriedShelved.length;
      stateManager.setLastDigest(rawDigest);
    });
  } catch (error) {
    recordWarning(warnings, 'partition', 'persist partition state', error);
  }

  // If digest generation threw inside the batch, fall back to the persisted
  // digest (mirrors the previous read-back-from-state behavior). The
  // recordWarning call above already flagged the run as degraded.
  if (digest === undefined) {
    const persisted = stateManager.getState().lastDigest;
    if (!persisted) {
      // First-ever run with no persisted digest to fall back to: fail loudly
      // with the recorded reason instead of letting Phase 5 die on an
      // unrelated TypeError at `digest.summary` (#1456). Fabricating an
      // empty digest here would silently report "no PRs" — dishonest.
      const recorded = warnings.find((w) => w.phase === 'partition');
      throw new Error(
        `Daily digest generation failed and no previously persisted digest exists to fall back to` +
          (recorded ? `: ${recorded.message}` : '.'),
      );
    }
    return { activePRs, shelvedPRs, autoUnshelvedPRs, digest: withoutShelvedNeedsAddressing(persisted, shelvedPRs) };
  }
  return { activePRs, shelvedPRs, autoUnshelvedPRs, digest };
}

/**
 * Phase 5: Build the structured output for the daily command.
 * Assesses capacity, filters dismissed issues, computes actionable items,
 * and assembles the action menu.
 */
function generateDigestOutput(
  digest: DailyDigest,
  activePRs: FetchedPR[],
  shelvedPRs: ShelvedPRRef[],
  commentedIssues: CommentedIssue[],
  failures: PRCheckFailure[],
  warnings: DailyWarning[],
  previousLastDigestAt?: string,
  unextractedMergeCount?: number,
  closedPRStatusUpdates: ClosedPRStatusUpdate[] = [],
  mergedPRNotes: MergedPRNotes[] = [],
  reviewedPRs: ReviewedPRFollowUp[] = [],
  contributionsToThank: MergedContribution[] = [],
): DailyCheckResult {
  const stateManager = getStateManager();

  // Assess capacity from active PRs only (shelved PRs excluded). Reload first
  // so maxActivePRs reflects a config change made while the run was fetching.
  reloadOrWarn(stateManager, warnings);
  const capacity = assessCapacity(activePRs, stateManager.getState().config.maxActivePRs, shelvedPRs.length);

  // One nudge per issue (#1863): an issue listed under closedPRStatusUpdates
  // leaves the commented-issue list for this run unless it carries a new
  // maintainer reply. The claim Phase 3.6 just released (or never recorded)
  // means the issue is, or will be from the next run, back in
  // fetchCommentedIssues' results; without a reply it would only be listed
  // as "waiting" there, which the status nudge already covers. A reply is a
  // different ask (answer the maintainer) and must stay visible under
  // issue_replies even though the closed-PR workflow also shows the thread.
  // Once the user posts the status update the nudge drops and the issue
  // returns to the regular reply flow.
  const statusUpdateIssueKeys = new Set(closedPRStatusUpdates.map((u) => issueRefKey(u.issueUrl) ?? u.issueUrl));
  const remainingCommentedIssues = commentedIssues.filter(
    (issue) => issue.status === 'new_response' || !statusUpdateIssueKeys.has(issueRefKey(issue.url) ?? issue.url),
  );

  // Filter dismissed issues: suppress if dismissed after last response, resurface + auto-undismiss if new activity.
  const filteredCommentedIssues = filterDismissedIssues(stateManager, remainingCommentedIssues, warnings);

  const issueResponses = filteredCommentedIssues.filter(
    (i): i is CommentedIssueWithResponse => i.status === 'new_response',
  );
  // Counted over this run's digest, which may not be saved to state yet (#1911).
  const pacing = getPacingStatus({ ...stateManager.getState(), lastDigest: digest });
  // The fork line reads the last fork-prune dry run's cached count: daily makes no fork scan (#1912).
  const forkPruneLine = cachedForkPruneLine();
  const baseSummary = formatSummary(digest, capacity, issueResponses, pacing);
  const summary = forkPruneLine ? `${baseSummary}\n${forkPruneLine}\n` : baseSummary;

  // Auto-undismiss mutations are auto-saved by undismissIssue()
  const actionableIssues = collectActionableIssues(activePRs, previousLastDigestAt);
  digest.summary.totalNeedingAttention = actionableIssues.length;
  // #1352: one classifier for all attention surfaces — the dashboard stamps
  // the same buckets per-PR, so the headline counts cannot diverge.
  const attention = summarizeAttentionBuckets(activePRs);
  const briefSummary = formatBriefSummary(digest, actionableIssues.length, issueResponses.length, attention);
  // Close candidates are usually dormant and auto-shelved, so count them over
  // all open PRs (digest.openPRs includes shelved), not activePRs.
  const closeSuggested = digest.openPRs.filter(shouldSuggestClose).length;
  // Live claims (#1856): read, never written, so an expired claim stays in
  // state until the next `work` write prunes it.
  const workClaims = activeWorkClaims(stateManager.getState().workClaims ?? []);
  const actionMenu = computeActionMenu(
    actionableIssues,
    capacity,
    filteredCommentedIssues,
    { ...attention, closeSuggested },
    unextractedMergeCount,
    closedPRStatusUpdates.length,
    // One action per entry the workflow handles on its own; covered
    // thanks-only entries ride along with their carrier.
    mergedPRNotes.filter((entry) => entry.ackCoveredBy === undefined).length,
    // Other people's PRs: a menu item, never a capacity or attention count.
    reviewedPRs.length,
    finishedImplementations(workClaims).length,
    contributionsToThank.length,
  );
  const repoGroups = groupPRsByRepo(activePRs);

  // Periodic strategy snapshot (#1270 Step 2). Cadence-gated to fire every
  // 30 days OR after 5+ PRs merge since the last snapshot, whichever comes
  // first. Below STRATEGY_MIN_PRS the gate stays silent. Compute failures
  // are non-fatal — the daily run continues and the snapshot is omitted.
  let strategySummary: StrategyResult | null | undefined;
  try {
    const state = stateManager.getState();
    const nowIso = new Date().toISOString();
    if (shouldComputeStrategy(state, nowIso)) {
      strategySummary = computeStrategy(state);
      if (strategySummary) {
        stateManager.setLastStrategyAt(nowIso);
      }
    }
  } catch (error) {
    recordWarning(warnings, 'analytics', 'compute strategy snapshot', error);
  }

  return {
    digest,
    capacity,
    summary,
    briefSummary,
    actionableIssues,
    attention,
    actionMenu,
    commentedIssues: filteredCommentedIssues,
    repoGroups,
    failures,
    warnings,
    strategySummary,
    ...(workClaims.length > 0 && { workClaims }),
    ...(pacing && { pacing }),
  };
}

const CLOSED_PR_STATUS_OPERATION = 'closed-PR status updates';

/**
 * Phase 3.6: Closed-PR status updates (#1863).
 *
 * A PR of the user's that closed without merge usually leaves its write-up
 * in the PR thread while the linked issue still shows their claim as the
 * latest word. For each such PR, release the local claim and, unless the
 * user has already commented on the issue since the close, hand the pair to
 * the action menu so the workflow can draft a status comment (never
 * auto-posted).
 *
 * The release is an irreversible state write, so every guard errs toward
 * doing nothing:
 * - A candidate is withheld (one warning naming each withheld PR) when this
 *   run's PR fetch may have missed a successor for it: the open-PR search
 *   was truncated, the recently-merged fetch failed, or a per-PR fetch in
 *   the candidate's own repo failed (`SuccessorGaps`). Candidates in other
 *   repos, and closed PRs the fetched lists already supersede, are
 *   unaffected.
 * - Only PRs the configured user closed themselves count. A maintainer or
 *   bot close is neither released nor nudged (`PRMonitor.fetchPRClosedBy`).
 * - The supersede check (`selectClosedPRStatusCandidates`) treats any open
 *   PR that mentions the issue or the closed PR as a successor, closing
 *   keyword or not, and drops PRs outside the 7-day window.
 * - An issue the user dismissed at or after the close (the workflow's
 *   "skip" choice runs the existing `dismiss` command) is skipped entirely.
 * - `releaseIssue(issueUrl, closedAt)` keeps a claim recorded after the
 *   close: a re-claim inside the window is deliberate.
 * - A 404/410 from either lookup drops the candidate with a warning instead
 *   of nudging every day about something that is gone.
 *
 * Releasing does not change capacity (`assessCapacity` counts open PRs
 * only); it takes the issue out of `activeIssues`, so it stops reading as in
 * progress and re-enters the commented-issue monitor from the next run.
 *
 * "Only once": there is no posted-stamp in state. The nudge disappears when
 * the user's comment lands on the issue, when they dismiss the issue URL,
 * and at the latest when the PR leaves the 7-day window.
 *
 * Non-fatal: failures land in `warnings[]` under `closed-pr-status`, except
 * rate-limit/auth errors, which propagate like every other phase's.
 */
async function prepareClosedPRStatusUpdates(
  prMonitor: PRMonitor,
  token: string,
  input: {
    recentlyClosedPRs: ClosedPR[];
    openPRs: FetchedPR[];
    recentlyMergedPRs: MergedPR[];
    successorGaps: SuccessorGaps;
  },
  warnings: DailyWarning[],
): Promise<ClosedPRStatusUpdate[]> {
  const { recentlyClosedPRs, openPRs, recentlyMergedPRs, successorGaps } = input;
  if (recentlyClosedPRs.every((pr) => pr.issueUrl === undefined)) return [];

  const stateManager = getStateManager();
  const username = stateManager.getState().config.githubUsername;
  if (!username) {
    recordWarning(
      warnings,
      'closed-pr-status',
      CLOSED_PR_STATUS_OPERATION,
      null,
      'skipped: no GitHub username configured',
    );
    return [];
  }
  const user = username.toLowerCase();

  // recentlyMergedPRs is also in the ledger by now (Phase 3 wrote it), but
  // that write is best-effort inside a try/catch, so the fresh list stays an
  // input of its own: a successor must never go unseen because a save failed.
  const notDismissed = selectClosedPRStatusCandidates(recentlyClosedPRs, [
    ...openPRs,
    ...recentlyMergedPRs,
    ...stateManager.getMergedPRs(),
  ]).filter((pr) => {
    const dismissedAt = stateManager.getIssueDismissedAt(pr.issueUrl);
    if (dismissedAt === undefined) return true;
    // Dismissed at/after the close (or with an unreadable stamp): the user
    // declined this nudge. Dismissed before the close: unrelated, proceed.
    const dismissedMs = Date.parse(dismissedAt);
    if (Number.isNaN(dismissedMs) || dismissedMs >= Date.parse(pr.closedAt)) {
      debug(
        MODULE,
        `closed-pr-status: ${pr.issueUrl} dismissed at ${dismissedAt}, after close ${pr.closedAt}; skipping`,
      );
      return false;
    }
    return true;
  });

  // Gate after selection, per candidate: a closed PR the fetched lists
  // already supersede needs no complete view, and a per-PR failure in
  // another repo cannot hide this PR's successor. Withheld candidates are
  // named so the user can tell which release did not happen.
  const withheld: string[] = [];
  const candidates = notDismissed.filter((pr) => {
    const reasons = successorGapsFor(pr, successorGaps);
    if (reasons.length === 0) return true;
    withheld.push(`${pr.url} (${reasons.join('; ')})`);
    return false;
  });
  if (withheld.length > 0) {
    recordWarning(
      warnings,
      'closed-pr-status',
      CLOSED_PR_STATUS_OPERATION,
      null,
      `withheld, supersede check unreliable on this run's partial PR fetch: ${withheld.join(', ')}`,
    );
  }
  if (candidates.length === 0) return [];

  const issueMonitor = new IssueConversationMonitor(token);
  // Outcome per candidate that passed both lookups, keyed by candidate so
  // the output keeps `candidates` order however the workers finish.
  const verified = new Map<ClosedPRStatusCandidate, { hasCommented: boolean }>();
  await runWorkerPool(
    candidates,
    async (pr) => {
      let closedBy: string | undefined;
      try {
        closedBy = await prMonitor.fetchPRClosedBy(pr.url);
      } catch (error) {
        if (isRateLimitOrAuthError(error)) throw error;
        const detail = isGoneError(error)
          ? `PR no longer reachable (${httpStatusLabel(error)}); dropped`
          : `${describeError(error)}; cannot verify who closed it, dropped`;
        recordWarning(warnings, 'closed-pr-status', `check who closed ${pr.url}`, error, detail);
        return;
      }
      if (closedBy?.toLowerCase() !== user) {
        debug(MODULE, `closed-pr-status: ${pr.url} closed by ${closedBy ?? 'unknown'}, not ${username}; skipping`);
        return;
      }

      let hasCommented = false;
      try {
        hasCommented = await issueMonitor.hasUserCommentSince(pr.issueUrl, pr.closedAt);
      } catch (error) {
        if (isRateLimitOrAuthError(error)) throw error;
        if (isGoneError(error)) {
          recordWarning(
            warnings,
            'closed-pr-status',
            `check comments on ${pr.issueUrl}`,
            error,
            `issue no longer reachable (${httpStatusLabel(error)}); dropped`,
          );
          return;
        }
        // Unknown whether the user already posted: keep the nudge (the
        // workflow shows the issue thread before anything is drafted) and
        // say why rather than silently dropping it.
        recordWarning(
          warnings,
          'closed-pr-status',
          `check comments on ${pr.issueUrl}`,
          error,
          `${describeError(error)}; keeping the nudge`,
        );
      }
      verified.set(pr, { hasCommented });
    },
    DEFAULT_CONCURRENCY,
  );

  // Release after the lookups: only PRs the user closed themselves reach
  // this point. The user may have told the issue already (no nudge) and the
  // claim still goes: the PR is closed per GitHub either way.
  const toRelease = candidates.filter((pr) => verified.has(pr));
  if (toRelease.length > 0) {
    try {
      batchOnFreshBaseline(stateManager, () => {
        for (const pr of toRelease) {
          stateManager.releaseIssue(pr.issueUrl, pr.closedAt);
        }
      });
    } catch (error) {
      recordWarning(warnings, 'closed-pr-status', 'release issue claims', error);
    }
  }

  return toRelease.filter((pr) => verified.get(pr)?.hasCommented === false).map((pr) => toClosedPRStatusUpdate(pr));
}

/**
 * Phase 3.6 entry point: runs {@link prepareClosedPRStatusUpdates} and turns
 * any non-fatal failure into a `closed-pr-status` warning plus an empty list.
 * Rate-limit/auth errors from the per-candidate GitHub calls end the run
 * like every other phase's.
 */
async function runClosedPRStatusPhase(
  prMonitor: PRMonitor,
  token: string,
  input: Parameters<typeof prepareClosedPRStatusUpdates>[2],
  warnings: DailyWarning[],
): Promise<ClosedPRStatusUpdate[]> {
  try {
    return await prepareClosedPRStatusUpdates(prMonitor, token, input, warnings);
  } catch (error) {
    if (isRateLimitOrAuthError(error)) throw error;
    recordWarning(warnings, 'closed-pr-status', 'prepare closed-PR status updates', error);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Fence the GitHub-sourced comment excerpts in a CommentedIssue for
 * agent-facing JSON (#1372). This happens HERE — not in
 * `issue-conversation.ts` — because the producer's objects also feed the
 * dashboard SPA and the CLI text renderers (`daily-render.ts`), which must
 * not display raw fence tags, and the producer's internal classification
 * (acknowledgment / @mention matching) string-matches on raw bodies.
 *
 * `userLastCommentBody` is fenced too: it is the user's own comment, but
 * repo maintainers can edit any comment in their repos, so it is still
 * GitHub-controlled text by the time we re-fetch it.
 */
function fenceCommentedIssue(issue: CommentedIssue): CommentedIssue {
  const label = `${issue.repo}#${issue.number}`;
  if (issue.status === 'new_response') {
    return {
      ...issue,
      userLastCommentBody: wrapUntrustedContent(issue.userLastCommentBody, label, { source: 'issue-comment' }),
      lastResponseBody: wrapUntrustedContent(issue.lastResponseBody, label, {
        author: issue.lastResponseAuthor,
        source: 'issue-comment',
      }),
    };
  }
  return {
    ...issue,
    userLastCommentBody: wrapUntrustedContent(issue.userLastCommentBody, label, { source: 'issue-comment' }),
  };
}

/**
 * Convert a full DailyCheckResult to the compact DailyOutput for JSON serialization (#287).
 * Deduplicates PR objects: category arrays become PR URL references,
 * full objects live only in digest.openPRs. Reduces JSON payload size ~60-70%.
 *
 * Exported for the `daily --json` contract test (#986), which pins this
 * shape transformation without spinning up the full fetch pipeline.
 */
export function toDailyOutput(result: DailyCheckResult): DailyOutput {
  return {
    digest: deduplicateDigest(result.digest),
    capacity: result.capacity,
    // Rendered from raw titles and reply excerpts, so the whole string is data (#2173).
    summary: wrapUntrustedContent(result.summary, 'daily-summary', { source: 'daily-summary' }),
    briefSummary: result.briefSummary,
    actionableIssues: compactActionableIssues(result.actionableIssues),
    attention: result.attention,
    actionMenu: result.actionMenu,
    commentedIssues: result.commentedIssues.map(fenceCommentedIssue),
    repoGroups: compactRepoGroups(result.repoGroups),
    failures: result.failures,
    warnings: result.warnings,
    strategySummary: result.strategySummary,
    // Conditional spread (not a plain assignment) so merge-free runs carry
    // no `listUpdates` key at all — serialized output and goldens unchanged.
    ...(result.listUpdates && { listUpdates: result.listUpdates }),
    ...(result.pendingLearnings && { pendingLearnings: result.pendingLearnings }),
    ...(result.closedPRStatusUpdates && { closedPRStatusUpdates: result.closedPRStatusUpdates }),
    ...(result.mergedPRNotes && { mergedPRNotes: result.mergedPRNotes.map((entry) => fenceMergedPRNotes(entry)) }),
    ...(result.reviewedPRs && { reviewedPRs: result.reviewedPRs.map((entry) => fenceReviewedPR(entry)) }),
    ...(result.contributionsToThank && {
      contributionsToThank: result.contributionsToThank.map((entry) => fenceMergedContribution(entry)),
    }),
    ...(result.workClaims && { workClaims: result.workClaims }),
    ...(result.pacing && { pacing: result.pacing }),
  };
}

/**
 * Core daily check logic, extracted for reuse by the startup command.
 * Fetches all open PRs, updates state, and returns structured output.
 *
 * Returns a deduplicated DailyOutput where category arrays contain PR URLs
 * instead of full objects (#287). Full PR objects are in digest.openPRs only.
 *
 * Orchestrates five named phases:
 *   1. fetchPRData        — fetch open PRs, merged/closed counts, issues
 *   2. updateRepoScores   — update signals, star counts, trust in state
 *   3. updateAnalytics    — store monthly chart data
 *   4. partitionPRs       — shelve/unshelve, generate digest
 *   5. generateDigestOutput — capacity, dismiss filter, action menu assembly
 * plus the read-only side phases 3.6 (closed-PR status), 3.7 (merged-PR
 * notes) and 3.8 (review follow-ups on PRs the user reviewed, #1857).
 *
 * @param token - GitHub personal access token
 * @returns Deduplicated daily output
 * @throws {ConfigurationError} If no GitHub username is configured in state
 */
export async function executeDailyCheck(token: string): Promise<DailyOutput> {
  const result = await executeDailyCheckInternal(token);
  return toDailyOutput(result);
}

/**
 * Internal daily check returning full (non-deduplicated) result.
 * Used by runDaily for text-mode output where full PR objects are needed.
 */
async function executeDailyCheckInternal(token: string): Promise<DailyCheckResult> {
  const prMonitor = new PRMonitor(token);
  // One collector shared by every phase — threaded through explicitly so the
  // callgraph documents which phases can produce non-fatal warnings. See #1042.
  const warnings: DailyWarning[] = [];
  // This run's mutations cannot be re-applied, so if a concurrent tool's
  // conflict recovery refreshes state mid-run they are gone; say so at the end.
  const generationAtStart = getStateManager().refreshGeneration;

  // Surface gist-mode degradation in the machine-readable envelope (#1431):
  // a degraded process (local-only under a gist config, or a #1443 degraded
  // bootstrap) writes mutations that will not sync. Previously the only
  // signal was a stderr warn, invisible to --json consumers. Predicate and
  // prose both come from the one health source (#1444). When this warning
  // is present, the JSON envelope suppresses its process-level
  // `gistInitWarning` duplicate — see `jsonSuccess` in formatters/json.ts.
  const gistHealth = getStateManager().getGistHealth();
  if (gistHealth.degraded) {
    recordWarning(
      warnings,
      'gist-init',
      'Gist persistence degraded',
      null,
      gistHealth.degraded.cause === 'unknown-mode'
        ? renderUnknownModeWarning(gistHealth.degraded.mode)
        : renderGistWarning(gistHealth.degraded.cause),
    );
  }

  // Surface Gist staleness up-front so consumers see it even if Phase 1 fails (#1193).
  const staleness = getStateManager().getStateStaleness();
  if (staleness) {
    warnings.push(buildStalenessWarning(staleness));
  }

  // Surface a state-load recovery (corrupt state.json restored from backup or
  // replaced with fresh state) so it's machine-visible, not just stderr (#1371).
  const loadRecovery = getStateManager().getLoadRecovery();
  if (loadRecovery) {
    recordWarning(
      warnings,
      'state-load',
      'State file recovery',
      new Error(
        `${loadRecovery.reason}; recovered from ${loadRecovery.source}` +
          (loadRecovery.rejectedPath ? `; rejected file preserved at ${loadRecovery.rejectedPath}` : ''),
      ),
    );
  }

  // Phase 1: Fetch all PR data from GitHub
  const {
    openFetch,
    mergedCounts,
    truncatedSearches,
    mergedTotalCount,
    closedTotalCount,
    closedCounts,
    searchedPRs,
    monthlyCounts,
    monthlyClosedCounts,
    openedFromMerged,
    openedFromClosed,
    recentlyClosedPRs,
    recentlyMergedPRs,
    recentlyMergedFetchFailed,
    commentedIssues,
    successorGaps,
  } = await fetchPRData(prMonitor, token, warnings);
  const { prs, failures } = openFetch;

  // Phase 2: Update repo scores (signals, star counts, trust sync)
  const transfers = await confirmRepoTransfers(getOctokit(token), getStateManager(), searchedPRs, prs, warnings);
  // Counts from the cache can still have the old name of a moved repo, which would score it twice (#2198).
  const mergedByRepo = renameCounts(mergedCounts, transfers, (a, b) => ({
    count: a.count + b.count,
    lastMergedAt: newestStamp(a.lastMergedAt, b.lastMergedAt),
  }));
  const closedByRepo = renameCounts(closedCounts, transfers, (a, b) => a + b);
  await updateRepoScores(prMonitor, openFetch, mergedByRepo, truncatedSearches, closedByRepo, transfers, warnings);

  // Merges and closes since each ledger's newest entry, fetched before Phase 3 adds to it (#1924, #1925).
  const [mergedGap, closedGap] = await Promise.all([
    fetchMergedLedgerGap(getOctokit(token), getStateManager(), warnings, mergedTotalCount),
    fetchClosedLedgerGap(getOctokit(token), getStateManager(), warnings, closedTotalCount),
  ]);

  // Phase 3: Persist monthly analytics and store merged/closed PR history.
  // try-catch: analytics are supplementary — save failure should not crash the daily check.
  try {
    // Previous run's digest — read BEFORE Phase 4 overwrites it. If a
    // just-merged/closed PR was open during a prior enriched run, its
    // openPRs entry carries firstMaintainerResponseAt for the ledger (#1461).
    const previousDigest = getStateManager().getState().lastDigest;
    batchOnFreshBaseline(getStateManager(), () => {
      const analyticsFailures = updateMonthlyAnalytics(
        prs,
        monthlyCounts,
        monthlyClosedCounts,
        openedFromMerged,
        openedFromClosed,
      );
      // Per-metric setter failures are caught inside updateMonthlyAnalytics
      // (one bad metric must not sink the others); surface each in the run's
      // warnings[] instead of dropping the returned labels (#1447).
      for (const failure of analyticsFailures) {
        recordWarning(warnings, 'analytics', failure, null, 'persist failed');
      }

      // Store recently merged/closed PRs in the persistent arrays.
      // This ensures the mergedPRs/closedPRs ledger is populated even when
      // the dashboard is never opened (which has its own fetch path).
      // addMergedPRs/addClosedPRs deduplicate by URL (re-seen entries upgrade
      // missing ledger fields in place), so overlaps are safe. openedAt comes
      // free from the search result; firstMaintainerResponseAt is best-effort
      // from the previous run's enriched digest — zero new API calls (#1461).
      storeMergedLedger(getStateManager(), {
        gap: mergedGap,
        allTimeCount: mergedTotalCount,
        recentlyMergedPRs,
        previousDigest,
        warnings,
      });
      storeClosedLedger(getStateManager(), {
        gap: closedGap,
        allTimeCount: closedTotalCount,
        recentlyClosedPRs,
        previousDigest,
        warnings,
      });
    });
  } catch (error) {
    recordWarning(warnings, 'analytics', 'persist monthly analytics', error);
  }

  // Phase 3.5: Close the merge loop (#1463). Join detected merges against
  // the curated issue list (the PR URL recorded in an entry's sub-bullets
  // is the only deterministic PR→issue link that exists — see
  // merge-loop.ts) and auto-mark matching entries done. Safe to auto-run:
  // the PR is MERGED per GitHub, and already-marked entries are quiet
  // no-ops. Failures land in warnings[] via the shared collector.
  const listUpdates = reconcileMergedPRsWithList({ mergedPRs: recentlyMergedPRs, warnings });

  // Count freshly-merged PRs whose ledger entry has no learnings extraction
  // stamp yet (#867 plumbing). Drives the action menu's extract_learnings
  // nudge: it stays up for the whole recently-merged window (7 days) until
  // the user runs the extraction, then self-clears.
  let unextractedMergeCount = 0;
  let pendingLearnings: PendingLearnings | undefined;
  try {
    const sm = getStateManager();
    const ledger = sm.getState().mergedPRs ?? [];
    const recentUrls = new Set(recentlyMergedPRs.map((pr) => pr.url));
    const unextracted = ledger.filter((pr) => recentUrls.has(pr.url) && !pr.learningsExtractedAt);
    unextractedMergeCount = unextracted.length;
    // Auto mode (#1696): hand the repos to the host for a background
    // extraction instead of a menu item. Guidelines live in the Gist, so
    // local-only persistence gets one warning per run and no menu item —
    // the manual path would only tell the user the same thing.
    if (unextractedMergeCount > 0 && sm.getState().config.autoExtractLearnings) {
      unextractedMergeCount = 0;
      if (sm.isGistMode()) {
        const repoSet = new Set<string>();
        for (const pr of unextracted) {
          const parsed = parseGitHubUrl(pr.url);
          if (parsed) repoSet.add(`${parsed.owner}/${parsed.repo}`);
        }
        const repos = [...repoSet].sort();
        // Proposal state per repo (#2041): the host neither builds paths nor re-extracts.
        const prsOf = (repo: string) => unextracted.filter((pr) => pr.url.startsWith(`https://github.com/${repo}/`));
        const proposals = repos
          .filter((repo) => isProposalRepo(repo))
          .map((repo) => guidelineProposalStatus(repo, prsOf(repo)));
        pendingLearnings = { repos, proposals, prCount: unextracted.length };
      } else {
        warnings.push({
          phase: 'merge-loop',
          operation: 'auto-extract learnings',
          message: `${unextracted.length} recently merged PR(s) have unextracted learnings; per-repo guidelines need Gist persistence (run setup to enable Gist sync, or set autoExtractLearnings=false to hide this)`,
        });
      }
    }
  } catch (error) {
    recordWarning(warnings, 'merge-loop', 'count unextracted merged PRs', error);
  }

  // No scout pass here (#1458): the former Phase 3.5 fed recentlyMerged/ClosedPRs
  // to an oss-scout instance and called scout.checkpoint(). Both halves were dead:
  // scout's recordMergedPR/recordClosedPR deduplicate by URL against the ledger
  // that Phase 3 just wrote (buildScoutState maps state.mergedPRs/closedPRs into
  // the scout state), so they returned before touching any repo score; and under
  // persistence:'provided' checkpoint() has no gist store and no local store, so
  // it persisted nothing. Cross-tool sharing happens through buildScoutState
  // reading AgentState, not through pushing events at scout.

  // Phase 3.6: closed-PR status nudges + claim release (#1863).
  const closedPRStatusUpdates = await runClosedPRStatusPhase(
    prMonitor,
    token,
    { openPRs: prs, recentlyClosedPRs, recentlyMergedPRs, successorGaps },
    warnings,
  );

  // Phase 3.7: maintainer notes on recently merged PRs (#1861). Read-only.
  const mergedPRNotes = await runMergedPRNotesPhase(
    prMonitor,
    { recentlyMergedPRs, recentlyMergedFetchFailed },
    warnings,
  );

  // Phase 3.8: review follow-ups on PRs the user reviewed (#1857). Read-only.
  const reviewedPRs = await runReviewedPRsPhase(prMonitor, warnings);

  // Phase 3.9: merged outside contributions to thank the author for. Read-only.
  const contributionsToThank = await runContributorThanksPhase(prMonitor, warnings);

  // Capture lastDigestAt BEFORE Phase 4 overwrites it with the current run's timestamp.
  // Used by collectActionableIssues to determine which PRs are "new" (created since last digest).
  const previousLastDigestAt = getStateManager().getState().lastDigestAt;

  // Phase 4: Partition PRs, generate and save digest
  const { activePRs, shelvedPRs, digest } = partitionPRs(
    prMonitor,
    openFetch,
    recentlyClosedPRs,
    recentlyMergedPRs,
    warnings,
  );

  // Phase 5: Build structured output (capacity, dismiss filter, action menu)
  const result = generateDigestOutput(
    digest,
    activePRs,
    shelvedPRs,
    commentedIssues,
    failures,
    warnings,
    previousLastDigestAt,
    unextractedMergeCount,
    closedPRStatusUpdates,
    mergedPRNotes,
    reviewedPRs,
    contributionsToThank,
  );
  if (listUpdates) {
    result.listUpdates = listUpdates;
  }
  if (pendingLearnings) {
    result.pendingLearnings = pendingLearnings;
  }
  if (closedPRStatusUpdates.length > 0) {
    result.closedPRStatusUpdates = closedPRStatusUpdates;
  }
  if (mergedPRNotes.length > 0) {
    result.mergedPRNotes = mergedPRNotes;
  }
  if (reviewedPRs.length > 0) result.reviewedPRs = reviewedPRs;
  if (contributionsToThank.length > 0) result.contributionsToThank = contributionsToThank;

  // Checkpoint: push state to Gist if in Gist mode.
  // If getStateManagerAsync was not called before this command ran,
  // isGistMode() will be false and checkpoint is correctly skipped.
  // `warnings` is the same array referenced by `result`, so warnings
  // recorded here still reach the structured output.
  try {
    const sm = getStateManager();
    if (sm.isGistMode()) {
      if (sm.refreshGeneration !== generationAtStart) {
        recordWarning(
          warnings,
          'gist-checkpoint',
          'Gist checkpoint',
          new Error(
            'state was refreshed from the Gist while this run was in progress; its state changes were dropped, re-run daily',
          ),
        );
      }
      // checkpoint() resolves false (no throw) when the push failed after
      // its retry — previously discarded, reporting clean success while
      // cross-machine state silently drifted (#1370).
      const pushed = await sm.checkpoint();
      if (!pushed) {
        recordWarning(
          warnings,
          'gist-checkpoint',
          'Gist checkpoint',
          new Error('push failed after retry; state not synced to Gist this run'),
        );
      }
    }
  } catch (err) {
    // The checkpoint merges with what another machine wrote, so a conflict
    // here means that it could not, several times in a row. Nothing re-applies
    // a daily run: the next refresh drops this run's changes, so say that, not "retry".
    // Held for the next sync, they would bring back what the user removed
    // elsewhere during the run, and a new run finds them again.
    if (err instanceof GistConcurrencyError) getStateManager().forgetUnpushedChanges();
    const cause =
      err instanceof GistConcurrencyError
        ? new Error(
            "another machine pushed during this run; this run's state changes were NOT synced and will be dropped, re-run daily",
          )
        : err;
    recordWarning(warnings, 'gist-checkpoint', 'Gist checkpoint', cause);
  }

  // Best-effort by contract: it never throws. Longer than the default so a
  // response whose ETag still answers 304 is not thrown away every day.
  getHttpCache().evictStale(HTTP_CACHE_RETENTION_MS);

  return result;
}

/**
 * Run the daily PR check and return a deduplicated digest.
 *
 * Fetches all open PRs from GitHub, computes status for each,
 * updates repo scores, and assembles the action menu.
 *
 * @returns Deduplicated daily output with PR digest, capacity, and action menu
 * @throws {ConfigurationError} If no GitHub token is available
 *
 * @example
 * ```typescript
 * import { runDaily } from '@oss-autopilot/core/commands';
 *
 * const output = await runDaily();
 * console.log(output.briefSummary);
 * console.log(`${output.actionableIssues.length} issues need attention`);
 * ```
 */
export async function runDaily(): Promise<DailyOutput> {
  // Token is guaranteed by the preAction hook in cli.ts for non-LOCAL_ONLY_COMMANDS.
  const token = requireGitHubToken();
  return executeDailyCheck(token);
}

/**
 * Run the daily check and return the full (non-deduplicated) result.
 * Used by CLI text mode where printDigest() needs full PR objects.
 *
 * @returns Full daily check result with non-deduplicated PR objects
 * @throws {ConfigurationError} If no GitHub token is available
 */
export async function runDailyForDisplay(): Promise<DailyCheckResult> {
  const token = requireGitHubToken();
  return executeDailyCheckInternal(token);
}

export { buildStarFilter } from '../core/daily-logic.js';
