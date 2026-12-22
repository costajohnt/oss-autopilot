/**
 * Dashboard data fetching and aggregation.
 * Handles GitHub API calls, PR grouping, stats computation, and monthly chart data.
 * Consumed by the dashboard HTTP server (dashboard-server.ts) for the SPA API.
 */

import {
  getStateManager,
  PRMonitor,
  IssueConversationMonitor,
  getOctokit,
  CRITICAL_STATUSES,
  shouldAutoUnshelve,
  applyStatusOverrides,
  collectEngagedIssues,
  toShelvedPRRef,
  buildStarFilter,
  type FetchCommentedIssuesResult,
} from '../core/index.js';
import { errorMessage, isConcurrencyConflict, isRateLimitOrAuthError } from '../core/errors.js';
import { warn } from '../core/logger.js';
import {
  emptyPRCountsResult,
  type RecentListTruncation,
  CLOSED_LEDGER_TRUNCATED_MESSAGE,
  MERGED_LEDGER_TRUNCATED_MESSAGE,
  type PRsSinceResult,
} from '../core/github-stats.js';
import { parseGitHubUrl, issueRefKey, isUntrackedOrg } from '../core/urls.js';
import {
  isBelowMinStars,
  type DailyDigest,
  type AgentState,
  type ClosedPR,
  type MergedPR,
  type StoredMergedPR,
  type StoredClosedPR,
  type CommentedIssue,
  type CommentedIssueWithResponse,
  type FetchedPR,
  type ShelvedPRRef,
  type RepoMetadataEntry,
} from '../core/types.js';
import type { FetchPRsResult } from '../core/pr-monitor.js';
import type { DailyWarning, ParseIssueListOutput } from '../formatters/json.js';
import { batchOnFreshBaseline } from './daily-dismiss-filter.js';
import {
  confirmRepoTransfers,
  evictNeverTrackedRepos,
  fetchClosedLedgerGap,
  fetchMergedLedgerGap,
  storeClosedLedger,
  storeMergedLedger,
} from './daily-ledger.js';

const MODULE = 'dashboard-data';

export interface DashboardStats {
  activePRs: number;
  shelvedPRs: number;
  mergedPRs: number;
  closedPRs: number;
  mergeRate: string;
  availableIssues?: number;
}

/**
 * Shape of the JSON payload served by `GET /api/data` from the dashboard
 * HTTP server. Single source of truth (#965) — imported by
 * dashboard-server.ts, which previously redeclared this interface inline
 * and so silently drifted whenever this module changed shape.
 */
export interface DashboardJsonData {
  stats: DashboardStats;
  prsByRepo: Record<string, { active: number; merged: number; closed: number }>;
  topRepos: Array<{ repo: string; active: number; merged: number; closed: number }>;
  monthlyMerged: Record<string, number>;
  monthlyOpened: Record<string, number>;
  monthlyClosed: Record<string, number>;
  activePRs: FetchedPR[];
  shelvedPRUrls: string[];
  /**
   * The subset of `shelvedPRUrls` the dormant rule shelves on its own (#2151).
   * Clearing a manual shelve leaves these shelved, so the page offers no
   * Unshelve button for them.
   */
  dormantShelvedPRUrls?: string[];
  recentlyMergedPRs: MergedPR[];
  recentlyClosedPRs: ClosedPR[];
  autoUnshelvedPRs: ShelvedPRRef[];
  commentedIssues: CommentedIssue[];
  issueResponses: CommentedIssueWithResponse[];
  allMergedPRs: MergedPR[];
  allClosedPRs: ClosedPR[];
  repoMetadata: Record<string, RepoMetadataEntry>;
  vettedIssues?: ParseIssueListOutput | null;
  offline?: boolean;
  /** When the served digest was generated, not when this response was sent (#2150). */
  lastUpdated?: string;
  /**
   * Labels of sub-fetches that degraded to empty fallbacks during this data
   * build, plus persistence steps that failed to save (#1447). Non-empty
   * means one or more background calls failed and the corresponding sections
   * of the response are approximations (stale or zero'd) rather than
   * authoritative. The SPA surfaces this as a banner so users know the
   * dashboard is showing partial data. See #1035.
   */
  partialFailures?: string[];
}

/** Action types the dashboard can request via POST /api/action. */
export type DashboardActionType = 'move' | 'dismiss_issue_response';

/** Body shape for POST /api/action — single source for both server validation and SPA client (#998). */
export interface ActionRequest {
  action: DashboardActionType;
  url: string;
  /** Target state for move action. */
  target?: 'attention' | 'waiting' | 'shelved' | 'auto';
}

export function buildDashboardStats(
  digest: DailyDigest,
  state: Readonly<AgentState>,
  storedMergedCount?: number,
  storedClosedCount?: number,
): DashboardStats {
  const summary = digest.summary || {
    totalActivePRs: 0,
    totalMergedAllTime: 0,
    mergeRate: 0,
    totalNeedingAttention: 0,
  };
  const minStars = state.config.minStars ?? 50;
  // Merged: use the higher of stored count vs repoScores aggregate to avoid regressions
  // when the stored list hasn't caught up yet (initial fetch caps at 300 PRs)
  const mergedPRs =
    storedMergedCount === undefined
      ? summary.totalMergedAllTime
      : Math.max(storedMergedCount, summary.totalMergedAllTime);
  // Closed: same anti-regression strategy — use the higher of stored count vs repoScores aggregate
  const aggregateClosedCount = Object.values(state.repoScores || {}).reduce(
    (sum, s) => sum + (isBelowMinStars(s.stargazersCount, minStars) ? 0 : s.closedWithoutMergeCount || 0),
    0,
  );
  const closedPRs =
    storedClosedCount === undefined ? aggregateClosedCount : Math.max(storedClosedCount, aggregateClosedCount);
  return {
    activePRs: summary.totalActivePRs,
    shelvedPRs: (digest.shelvedPRs || []).length,
    mergedPRs,
    closedPRs,
    mergeRate: `${(summary.mergeRate ?? 0).toFixed(1)}%`,
  };
}

/**
 * A PR is shelved for display when the user explicitly shelved it, or the
 * dormant-auto-shelve rule applies (dormant + not needing attention). Mirrors
 * the partition built in fetchDashboardData (see the `freshShelved` filter).
 *
 * #1352: an explicitly shelved PR the daily check would auto-unshelve
 * (`shouldAutoUnshelve`: it needs addressing and a maintainer acted after the
 * shelve or the action reason is new, #1922) is NOT shelved for display, so the dashboard agrees
 * immediately rather than diverging from the CLI's headline count until the
 * next daily run.
 */
export function isShelvedForDisplay(pr: ShelvePartitionPR, config: ShelveConfig): boolean {
  const key = issueRefKey(pr.url);
  const isExplicit = (config.shelvedPRUrls || []).some((url) => (key ? issueRefKey(url) === key : url === pr.url));
  if (isExplicit) return !shouldAutoUnshelve(pr as FetchedPR, config.shelvedPRInfo);
  return isDormantShelved(pr);
}

/** The dormant-auto-shelve rule on its own: shelved with or without a manual shelve. */
export function isDormantShelved(pr: ShelvePartitionPR): boolean {
  return pr.stalenessTier === 'dormant' && !CRITICAL_STATUSES.has(pr.status as FetchedPR['status']);
}

type ShelvePartitionPR = Pick<FetchedPR, 'url'> &
  Partial<
    Pick<
      FetchedPR,
      | 'stalenessTier'
      | 'status'
      | 'actionReason'
      | 'actionReasons'
      | 'lastMaintainerActivityAt'
      | 'lastMaintainerComment'
    >
  >;
type ShelveConfig = Pick<AgentState['config'], 'shelvedPRUrls' | 'shelvedPRInfo'>;

/**
 * Re-derive `digest.shelvedPRs` and `summary.totalActivePRs` from the CURRENT
 * `state.config.shelvedPRUrls` so a shelve/unshelve issued from the dashboard
 * SPA is reflected immediately.
 *
 * Why this exists: POST /api/action → runMove only mutates
 * `state.config.shelvedPRUrls`; it never touches the cached digest.
 * buildDashboardJson derives both `shelvedPRUrls` and `stats.shelvedPRs` from
 * `digest.shelvedPRs`, so without this reconciliation a dashboard shelve/unshelve
 * appears to do nothing until the next full /api/refresh rebuilds the digest.
 *
 * Baked shelved entries that are NOT among the current open PRs (the daily-check
 * dormant partition, #981) are preserved as-is — the SPA cannot act on those —
 * while explicit shelve/unshelve of open PRs and the dormant-auto-shelve rule
 * are honored.
 */
export function reconcileShelvePartition(digest: DailyDigest, state: Readonly<AgentState>): void {
  const openPRs = (digest.openPRs || []) as ShelvePartitionPR[];
  const openByUrl = new Map(openPRs.map((pr) => [pr.url, pr]));

  // Keep baked entries that are either off the open-PR list (daily dormant
  // partition we can't recompute here) or still shelved under current state.
  const reconciled = (digest.shelvedPRs || []).filter((ref) => {
    const pr = openByUrl.get(ref.url);
    return !pr || isShelvedForDisplay(pr, state.config);
  });
  // Add open PRs that became shelved but aren't represented in the baked list yet.
  const present = new Set(reconciled.map((ref) => ref.url));
  for (const pr of openPRs) {
    if (!present.has(pr.url) && isShelvedForDisplay(pr, state.config)) {
      reconciled.push(toShelvedPRRef(pr as Parameters<typeof toShelvedPRRef>[0]));
    }
  }

  digest.shelvedPRs = reconciled;
  // Only re-derive the active count when we actually have the open-PR list;
  // some digests carry an authoritative summary with an empty openPRs fixture.
  if (openPRs.length > 0) {
    const shelvedOpen = reconciled.filter((ref) => openByUrl.has(ref.url)).length;
    digest.summary.totalActivePRs = openPRs.length - shelvedOpen;
  }
}

/**
 * Merge fresh API counts into existing stored counts.
 * Months present in the fresh data are updated; months only in the existing data are preserved.
 *
 * Anti-regression guard (#1035): when the fresh count for a given month is
 * smaller than the already-stored count for that month, we keep the larger
 * value. This matters when the fresh fetch was capped (pagination limits,
 * 1000-result Search API ceiling, or partial failures) and would otherwise
 * silently overwrite authoritative historical data with a partial window.
 * The trade-off: a month that genuinely shrinks (e.g., user deleted a merged
 * PR reference remotely) cannot be decremented via this path — but that is
 * a rare case, and the alternative is silent decay of historical analytics.
 */
export function mergeMonthlyCounts(
  existing: Record<string, number>,
  fresh: Record<string, number>,
): Record<string, number> {
  const merged = { ...existing };
  for (const [month, count] of Object.entries(fresh)) {
    const current = merged[month];
    merged[month] = current === undefined ? count : Math.max(current, count);
  }
  return merged;
}

/**
 * Persist monthly chart analytics (merged, closed, opened) to state.
 * Each metric is isolated so partial failures don't produce inconsistent state.
 * Fresh API results are merged into existing data so historical months are preserved.
 * Skips updating when fresh data is empty to avoid wiping chart data on transient API failures.
 *
 * Returns the labels of any metrics that failed to persist (#1447) so callers
 * with a partialFailures surface (fetchDashboardData) can push them into the
 * SPA banner instead of the failure living only in stderr. Callers without
 * that surface (daily.ts) may ignore the return value.
 */
export function updateMonthlyAnalytics(
  prs: Array<{ createdAt?: string }>,
  monthlyCounts: Record<string, number>,
  monthlyClosedCounts: Record<string, number>,
  openedFromMerged: Record<string, number>,
  openedFromClosed: Record<string, number>,
): string[] {
  const stateManager = getStateManager();
  const state = stateManager.getState();
  const failures: string[] = [];

  try {
    if (Object.keys(monthlyCounts).length > 0) {
      stateManager.setMonthlyMergedCounts(mergeMonthlyCounts(state.monthlyMergedCounts || {}, monthlyCounts));
    }
  } catch (error) {
    failures.push('store monthly merged counts');
    warn(MODULE, `Failed to store monthly merged counts: ${errorMessage(error)}`);
  }
  try {
    if (Object.keys(monthlyClosedCounts).length > 0) {
      stateManager.setMonthlyClosedCounts(mergeMonthlyCounts(state.monthlyClosedCounts || {}, monthlyClosedCounts));
    }
  } catch (error) {
    failures.push('store monthly closed counts');
    warn(MODULE, `Failed to store monthly closed counts: ${errorMessage(error)}`);
  }
  try {
    const combinedOpenedCounts: Record<string, number> = { ...openedFromMerged };
    for (const [month, count] of Object.entries(openedFromClosed)) {
      combinedOpenedCounts[month] = (combinedOpenedCounts[month] || 0) + count;
    }
    for (const pr of prs) {
      if (pr.createdAt) {
        const month = pr.createdAt.slice(0, 7);
        combinedOpenedCounts[month] = (combinedOpenedCounts[month] || 0) + 1;
      }
    }
    if (Object.keys(combinedOpenedCounts).length > 0) {
      stateManager.setMonthlyOpenedCounts(mergeMonthlyCounts(state.monthlyOpenedCounts || {}, combinedOpenedCounts));
    }
  } catch (error) {
    failures.push('store monthly opened counts');
    warn(MODULE, `Failed to store monthly opened counts: ${errorMessage(error)}`);
  }
  return failures;
}

export interface DashboardFetchResult {
  digest: DailyDigest;
  commentedIssues: CommentedIssue[];
  allMergedPRs: MergedPR[];
  allClosedPRs: ClosedPR[];
  /**
   * Labels of non-critical sub-fetches that degraded to empty fallbacks
   * during this run, plus persistence steps that failed to save (#1447:
   * monthly chart analytics, stored merged/closed PRs, the cached digest).
   * Empty array means every fetch and persist succeeded. Non-empty means
   * one or more slices of the returned data are approximations — callers
   * surface this to the user so "0 recently merged" does not look
   * authoritative when it is actually "fetch failed, fell back to empty",
   * and so silently-stale charts/digest are flagged. See #1035.
   */
  partialFailures: string[];
}

/**
 * The partial-data banner entries for the issue monitor's non-fatal notes
 * (#1862). Its warnings (a gone issue, a truncated thread, an engagement
 * time that does not parse, issues past the comment-fetch cap) collapse to
 * one label: the monitor already logged each one, and the banner lists
 * operations. Engaged issues whose batched lookup failed were not checked
 * at all this run, so they get their own label, and so does a comment
 * search that returned a partial list (#1928).
 */
function engagedScanLabels(
  result: Pick<FetchCommentedIssuesResult, 'warnings' | 'lookupFailures' | 'searchTruncation'>,
): string[] {
  const labels: string[] = [];
  if (result.lookupFailures > 0) labels.push('look up engaged issues');
  // A partial comment search is named on its own (#1928); its sentence is one of `warnings`.
  const { searchTruncation } = result;
  if (searchTruncation !== undefined) labels.push(searchTruncation);
  if (result.warnings.length > (searchTruncation === undefined ? 0 : 1)) labels.push('scan engaged issues');
  return labels;
}

/**
 * Name a ledger gap fetch that stored nothing on the partial-data banner
 * (#1924): `failedLabel` when it failed, `truncatedMessage` when it matched
 * more than one refresh fetches.
 */
function reportLedgerGap(
  gap: PRsSinceResult<unknown> | undefined,
  failedLabel: string,
  truncatedMessage: string,
  partialFailures: string[],
): void {
  if (!gap) {
    partialFailures.push(failedLabel);
  } else if (gap.truncated) {
    partialFailures.push(truncatedMessage);
    warn(MODULE, truncatedMessage);
  }
}

/**
 * How long a row is kept while truncated searches keep missing its PR. The
 * recent lists cover seven days, so a close or merge normally removes it
 * sooner; this is the exit for one that nothing reported.
 */
const MAX_UNSEEN_MS = 7 * 24 * 60 * 60 * 1000;

/** The open-PR part of a run's saved digest. */
interface RowsToSave {
  prs: FetchedPR[];
  /** `DailyDigest.carriedPRs`; absent when every row was loaded in this run. */
  carriedPRs?: Record<string, string>;
}

/** One key per PR, however its URL is written. */
const refOf = (url: string): string => issueRefKey(url) ?? url;

/**
 * The loaded PRs plus the previous digest's row for each open PR this run
 * could not load: an older row beats a PR that vanishes (#2148), and the
 * per-repo cap counts these rows. That is a PR whose details failed, and,
 * when the search was truncated, one it did not return and `ended` (closed
 * and merged PRs) does not name; PRs in untracked organisations are left out
 * of the fetch on purpose, so they are not carried. The daily run saves its
 * digest through this too, since the dashboard adopts it.
 */
export function withPreviousRows(
  { prs, failures, searchTruncated }: FetchPRsResult,
  { config, lastDigest: previousDigest }: Readonly<Pick<AgentState, 'config' | 'lastDigest'>>,
  ended: ReadonlyArray<{ url: string }>,
): RowsToSave {
  if (!previousDigest) return { prs };
  const now = new Date();
  const failed = new Set(failures.map((failure) => refOf(failure.prUrl)));
  const accountedFor = new Set([...prs, ...ended].map((pr) => refOf(pr.url)));
  /** When GitHub last reported the PR open, or undefined when its row has to go. */
  const lastSeenOpen = ({ url, repo }: FetchedPR): string | undefined => {
    if (failed.has(refOf(url))) return now.toISOString();
    if (!searchTruncated || accountedFor.has(refOf(url))) return undefined;
    if (isUntrackedOrg(repo.split('/', 1)[0], config.untrackedOrgs)) return undefined;
    const seen = previousDigest.carriedPRs?.[url] ?? previousDigest.generatedAt;
    return now.getTime() - Date.parse(seen) <= MAX_UNSEEN_MS ? seen : undefined;
  };
  const carriedPRs: Record<string, string> = {};
  const carried = previousDigest.openPRs.filter((pr) => {
    const seen = lastSeenOpen(pr);
    if (seen !== undefined) carriedPRs[pr.url] = seen;
    return seen !== undefined;
  });
  return carried.length > 0 ? { carriedPRs, prs: [...prs, ...carried] } : { prs };
}

/** Every PR the open-PR search reported open in this run, loaded or not. */
export function openPRRefs({ prs, failures }: FetchPRsResult): Array<{ url: string }> {
  return [...prs, ...failures.map((failure) => ({ url: failure.prUrl }))];
}

/** Rename every repo in `transfers` in the state; returns the label of a failure, which must not stop the save. */
function renameMovedRepos(
  stateManager: Pick<ReturnType<typeof getStateManager>, 'renameRepo'>,
  transfers: ReadonlyMap<string, string>,
): string[] {
  try {
    for (const [from, to] of transfers) stateManager.renameRepo(from, to);
    return [];
  } catch (error) {
    warn(MODULE, `Failed to rename moved repos: ${errorMessage(error)}`);
    return ['rename moved repos'];
  }
}

/** Run `persist`, and once more when another process wrote state first (#2149). */
function retryOnceOnConflict(persist: () => void): void {
  try {
    persist();
  } catch (error) {
    if (!isConcurrencyConflict(error)) throw error;
    warn(MODULE, `State changed while saving the refresh, retrying: ${errorMessage(error)}`);
    persist();
  }
}

/**
 * Fetch fresh dashboard data from GitHub.
 * Returns the digest and commented issues, updating state as a side effect.
 * Throws if the fetch fails entirely (caller should fall back to cached data).
 */
export async function fetchDashboardData(token: string): Promise<DashboardFetchResult> {
  const startedAt = Date.now();
  const stateManager = getStateManager();
  const prMonitor = new PRMonitor(token);
  const issueMonitor = new IssueConversationMonitor(token);
  const octokit = getOctokit(token);

  // Build star filter from cached repoScores (#576)
  const starFilter = buildStarFilter(stateManager.getState());

  // Track which non-critical sub-fetches degraded to fallbacks so the SPA
  // can surface a "partial data" banner instead of silently showing zeros.
  // Rate-limit / auth errors still rethrow via isRateLimitOrAuthError —
  // those abort the whole run, not a partial surface.
  const partialFailures: string[] = [];
  const trackingCatch = <T>(label: string, fallback: T) => {
    return (err: unknown): T => {
      if (isRateLimitOrAuthError(err)) throw err;
      partialFailures.push(label);
      warn(MODULE, `Failed to ${label}: ${errorMessage(err)}`);
      return fallback;
    };
  };

  // The ledger phases daily runs (daily-ledger.ts), so gaps, backfill and
  // eviction follow one rule (#2038). Their warnings stay out of the banner:
  // the gaps are reported from their results below, and the "ledger is
  // short, run ledger-backfill" check is the daily run's to report.
  const ledgerWarnings: DailyWarning[] = [];
  const gapOptions = { rethrowIf: isRateLimitOrAuthError };

  const recentListTruncations: RecentListTruncation[] = [];
  const mergedCounts = prMonitor
    .fetchUserMergedPRCounts(starFilter)
    .catch(trackingCatch('fetch merged PR counts', emptyPRCountsResult<{ count: number; lastMergedAt: string }>()));
  const closedCounts = prMonitor
    .fetchUserClosedPRCounts(starFilter)
    .catch(trackingCatch('fetch closed PR counts', emptyPRCountsResult<number>()));
  const [openFetch, recentlyClosedPRs, recentlyMergedPRs, mergedResult, closedResult, mergedGap, closedGap] =
    await Promise.all([
      prMonitor.fetchUserOpenPRs(),
      prMonitor
        .fetchRecentlyClosedPRs(7, recentListTruncations)
        .catch(trackingCatch('fetch recently closed PRs', [] as ClosedPR[])),
      prMonitor
        .fetchRecentlyMergedPRs(7, recentListTruncations)
        .catch(trackingCatch('fetch recently merged PRs', [] as MergedPR[])),
      mergedCounts,
      closedCounts,
      // The gap fetches wait for the counts: a ledger short of its all-time
      // count under the ceiling is fetched from the start (gapFetchWatermark,
      // #1504, #1925). Nothing else adds ledger rows before they are stored, so
      // a failed or truncated fetch leaves the watermark alone.
      mergedCounts.then((counts) =>
        fetchMergedLedgerGap(octokit, stateManager, ledgerWarnings, counts.totalCount, gapOptions),
      ),
      closedCounts.then((counts) =>
        fetchClosedLedgerGap(octokit, stateManager, ledgerWarnings, counts.totalCount, gapOptions),
      ),
    ]);
  const { prs, failures, warnings: fetchWarnings } = openFetch;

  reportLedgerGap(mergedGap, 'fetch merged PRs for storage', MERGED_LEDGER_TRUNCATED_MESSAGE, partialFailures);
  reportLedgerGap(closedGap, 'fetch closed PRs for storage', CLOSED_LEDGER_TRUNCATED_MESSAGE, partialFailures);

  // Issue conversations run after the PR lists: the engaged set (#1862)
  // needs the open, recently closed and recently merged PRs. The fetch has
  // custom messaging based on the error content, so it keeps its bespoke catch.
  // Read live: the batch below calls this again after its reload.
  const rowsToSave = () =>
    withPreviousRows(openFetch, stateManager.getState(), [
      ...recentlyClosedPRs,
      ...recentlyMergedPRs,
      ...(closedGap?.prs ?? []),
      ...(mergedGap?.prs ?? []),
      ...stateManager.getClosedPRs(),
      ...stateManager.getMergedPRs(),
    ]);
  const engaged = collectEngagedIssues({
    recentlyClosedPRs,
    recentlyMergedPRs,
    claims: stateManager.getState().activeIssues,
    openPRs: rowsToSave().prs,
    ledgerClosedPRs: stateManager.getClosedPRs(),
    ledgerMergedPRs: stateManager.getMergedPRs(),
  });
  const fetchedIssues = await issueMonitor.fetchCommentedIssues({ engaged }).catch((error) => {
    if (isRateLimitOrAuthError(error)) throw error;
    const msg = errorMessage(error);
    if (msg.includes('No GitHub username configured')) {
      warn(MODULE, `Issue conversation tracking requires setup: ${msg}`);
    } else {
      warn(MODULE, `Issue conversation fetch failed: ${msg}`);
      partialFailures.push('fetch issue conversations');
    }
    return {
      issues: [] as CommentedIssue[],
      failures: [], // already reported above
      lookupFailures: 0,
      warnings: [] as string[],
    };
  });

  const { issues: commentedIssues } = fetchedIssues;
  partialFailures.push(...engagedScanLabels(fetchedIssues));
  // Failed lookups are part of `failures` but have their own label above.
  const failedChecks = fetchedIssues.failures.length - fetchedIssues.lookupFailures;
  if (failedChecks > 0) {
    const message = `could not check ${failedChecks} issue conversation(s)`;
    partialFailures.push(message);
    warn(MODULE, message);
  }

  // The banner line for the rows kept in their place comes from the digest (buildDashboardJson).
  if (failures.length > 0) {
    // The cause goes on the banner too: for a used-up quota it says when to try again (#2180).
    const message = `could not load ${failures.length} open PR(s): ${failures[0].error}`;
    partialFailures.push(message);
    warn(MODULE, message);
  }

  // Surface search-API truncation warnings (#1057 M25) into the dashboard's
  // partialFailures banner so a user with >1000 open PRs sees the "partial
  // view" signal in the SPA rather than silently seeing an incomplete list.
  if (fetchWarnings) {
    for (const message of fetchWarnings) {
      partialFailures.push(message);
      warn(MODULE, message);
    }
  }
  // Same for a recent-list truncation (#1928): the short label here, the full sentence already logged.
  partialFailures.push(...recentListTruncations.map((truncation) => truncation.label));

  const searchedPRs = [...mergedResult.searchedPRs, ...closedResult.searchedPRs];
  const renameWarnings: DailyWarning[] = [];
  const transfers = await confirmRepoTransfers(octokit, stateManager, searchedPRs, prs, renameWarnings, gapOptions);
  if (renameWarnings.length > 0) partialFailures.push('check renamed repos');

  const openRefs = openPRRefs(openFetch);
  // Reset per attempt, so a retried batch does not report twice.
  let batchFailures: string[] = [];
  let storeWarnings: DailyWarning[] = [];

  // Wrap all state mutations in a batch for a single disk write. The batch
  // starts from the state on disk as of now: the CLI may have written while
  // the fetch above ran (#2149). It must read state live, never from a
  // snapshot taken before the reload.
  const persistRefresh = () => {
    batchFailures = [];
    storeWarnings = [];
    batchOnFreshBaseline(stateManager, () => {
      // First (#2198): the rows, overrides and digest entries below are found by URL.
      batchFailures.push(...renameMovedRepos(stateManager, transfers));
      // Previous run's digest — read BEFORE setLastDigest below replaces it.
      // Supplies the rows of open PRs that failed to load (#2148) and
      // best-effort firstMaintainerResponseAt for PRs that were enriched
      // while open, mirroring daily's Phase 3 (#1461). openedAt is already on
      // the entries (created_at from the search result).
      const previousDigest = stateManager.getState().lastDigest;
      const { carriedPRs, prs: openPRs } = rowsToSave();
      // Another run (a `daily`) saved its digest after this one began: its
      // list is the newer one, so keep it and the closed rows it stored.
      const isSuperseded = Date.parse(previousDigest?.generatedAt ?? '') > startedAt;

      // Apply status overrides BEFORE partitioning, mirroring the daily check
      // (daily.ts partitions overriddenPRs). Partitioning on raw status let a
      // dormant PR with a criticality-flipping override land in a different
      // partition here than on the CLI surface (#1416). Inside the batch
      // because getStatusOverride may auto-clear stale overrides with a save,
      // which must defer to this guarded boundary rather than throw here.
      // Per-PR override failures (#1448) land in partialFailures so the SPA
      // banner flags PRs silently showing their un-overridden status.
      const overriddenPRs = isSuperseded ? [] : applyStatusOverrides(openPRs, stateManager.getState(), batchFailures);

      // Drop closed-ledger rows that were reopened or merged (#1923) and rows
      // in untracked organisations (#1924), as the daily run does before it
      // stores. Private repositories are evicted by the daily run only: it is
      // the one that reads repository visibility. Separate guards, so one failing does not skip the other.
      if (!isSuperseded) {
        try {
          stateManager.evictClosedPRs(openRefs.map((ref) => ref.url));
        } catch (error) {
          batchFailures.push('clean up PR ledgers');
          warn(MODULE, `Failed to clean up PR ledgers: ${errorMessage(error)}`);
        }
      }
      try {
        evictNeverTrackedRepos(stateManager, []);
      } catch (error) {
        batchFailures.push('remove untracked PRs');
        warn(MODULE, `Failed to remove untracked PRs: ${errorMessage(error)}`);
      }

      // Store the gap plus the recent list, only when the gap was fetched
      // whole, as the daily run does (dedupes by URL; re-seen entries upgrade
      // missing ledger fields in place).
      try {
        const dropped = storeMergedLedger(stateManager, {
          gap: mergedGap,
          allTimeCount: mergedResult.totalCount,
          recentlyMergedPRs,
          previousDigest,
          warnings: storeWarnings,
        });
        if (dropped > 0) {
          batchFailures.push(`Dropped ${dropped} merged PR(s) with invalid URLs before persistence`);
        }
      } catch (error) {
        batchFailures.push('store merged PRs');
        warn(MODULE, `Failed to store merged PRs: ${errorMessage(error)}`);
      }

      try {
        const dropped = storeClosedLedger(stateManager, {
          gap: closedGap,
          allTimeCount: closedResult.totalCount,
          recentlyClosedPRs,
          previousDigest,
          warnings: storeWarnings,
        });
        if (dropped > 0) {
          batchFailures.push(`Dropped ${dropped} closed PR(s) with invalid URLs before persistence`);
        }
      } catch (error) {
        batchFailures.push('store closed PRs');
        warn(MODULE, `Failed to store closed PRs: ${errorMessage(error)}`);
      }

      // Store monthly chart data (opened/merged/closed) so charts have data.
      // Analytics intentionally consume RAW prs: overrides only change status,
      // never the createdAt/mergedAt dates the monthly counts key off.
      const { monthlyCounts, monthlyOpenedCounts: openedFromMerged } = mergedResult;
      const { monthlyCounts: monthlyClosedCounts, monthlyOpenedCounts: openedFromClosed } = closedResult;
      batchFailures.push(
        ...updateMonthlyAnalytics(openPRs, monthlyCounts, monthlyClosedCounts, openedFromMerged, openedFromClosed),
      );
      if (isSuperseded) return;

      // The digest keeps RAW statuses in openPRs: this digest becomes the
      // server's cached/persisted rebuild source, and baking overridden
      // statuses into it would make CLEARING an override (move target=auto) a
      // silent no-op until the next full refresh — buildDashboardJson can
      // only apply overrides that still exist, never un-apply baked ones. It
      // re-applies live overrides per request before partitioning.
      const digest = prMonitor.generateDigest(openPRs, recentlyClosedPRs, recentlyMergedPRs);
      if (carriedPRs) digest.carriedPRs = carriedPRs;

      // Apply shelve partitioning for display (auto-unshelve only runs in daily check).
      // Dormant PRs are treated as shelved unless they need addressing, and a
      // PR the daily check would auto-unshelve is never display-shelved
      // (#1352, #1922) so headline counts agree.
      // Partitioned over overriddenPRs (#1416): the shelve decision must use
      // the same post-override status the CLI partitions on.
      const shelveConfig = stateManager.getState().config;
      // Single copy of the shelve predicate (#1421): isShelvedForDisplay is
      // the same rule reconcileShelvePartition applies on rebuilds, so its
      // regression tests now guard this line too.
      const freshShelved = overriddenPRs.filter((pr) => isShelvedForDisplay(pr, shelveConfig));
      digest.shelvedPRs = freshShelved.map(toShelvedPRRef);
      // Only the daily run auto-unshelves, so this refresh has no list of its
      // own: keep the last one for PRs still open and not shelved since (#2151).
      const openUrls = new Set([...openRefs, ...openPRs].map((ref) => ref.url));
      const shelvedUrls = new Set(freshShelved.map((pr) => pr.url));
      digest.autoUnshelvedPRs = (previousDigest?.autoUnshelvedPRs ?? []).filter(
        (ref) => openUrls.has(ref.url) && !shelvedUrls.has(ref.url),
      );
      digest.summary.totalActivePRs = overriddenPRs.length - freshShelved.length;

      stateManager.setLastDigest(digest);
    });
  };
  // try-catch: save errors should not crash the dashboard data fetch.
  try {
    retryOnceOnConflict(persistRefresh);
  } catch (error) {
    batchFailures.push('persist dashboard state');
    warn(MODULE, `Failed to persist dashboard state: ${errorMessage(error)}`);
  }
  partialFailures.push(...batchFailures);
  // The short-ledger check has no banner entry, only this log line.
  for (const warning of storeWarnings) warn(MODULE, warning.message);
  warn(MODULE, `Refreshed: ${prs.length} PRs fetched`);

  // Convert stored PRs to full types (derive repo/number from URL) — read-only, outside batch
  const allMergedPRs = storedToMergedPRs(stateManager.getMergedPRs());
  const allClosedPRs = storedToClosedPRs(stateManager.getClosedPRs());
  const digest = stateManager.getState().lastDigest;
  if (!digest) {
    throw new Error('Dashboard data fetch failed: digest was not generated');
  }

  return { digest, commentedIssues, allMergedPRs, allClosedPRs, partialFailures };
}

/**
 * Convert a stored-shape PR array (StoredMergedPR[] or StoredClosedPR[]) to
 * its display-shape equivalent (MergedPR[] / ClosedPR[]) by deriving `repo`
 * and `number` from the URL. Skips entries whose URL cannot be parsed.
 * Shared by storedToMergedPRs and storedToClosedPRs (#959).
 */
function storedToPRs<
  S extends { url: string; title: string } & Record<DateField, string>,
  R extends { url: string; repo: string; number: number; title: string } & Record<DateField, string>,
  DateField extends string,
>(stored: readonly S[], dateField: DateField, label: string): R[] {
  const results: R[] = [];
  let skipped = 0;
  for (const pr of stored) {
    const parsed = parseGitHubUrl(pr.url);
    if (!parsed) {
      skipped++;
      continue;
    }
    results.push({
      url: pr.url,
      repo: `${parsed.owner}/${parsed.repo}`,
      number: parsed.number,
      title: pr.title,
      [dateField]: pr[dateField],
    } as unknown as R);
  }
  if (skipped > 0) {
    warn(MODULE, `Skipped ${skipped} stored ${label} PR(s) with unparseable URLs`);
  }
  return results;
}

/**
 * Convert StoredMergedPR[] to MergedPR[] by deriving repo and number from URL.
 * Skips entries with unparseable URLs.
 */
export function storedToMergedPRs(stored: StoredMergedPR[]): MergedPR[] {
  return storedToPRs<StoredMergedPR, MergedPR, 'mergedAt'>(stored, 'mergedAt', 'merged');
}

/**
 * Convert StoredClosedPR[] to ClosedPR[] by deriving repo and number from URL.
 * Skips entries with unparseable URLs.
 */
export function storedToClosedPRs(stored: StoredClosedPR[]): ClosedPR[] {
  return storedToPRs<StoredClosedPR, ClosedPR, 'closedAt'>(stored, 'closedAt', 'closed');
}

/**
 * Compute PRs grouped by repository from a digest and state.
 * Used for chart data in the dashboard API.
 */
export function computePRsByRepo(
  digest: DailyDigest,
  state: Readonly<AgentState>,
): Record<string, { active: number; merged: number; closed: number }> {
  const prsByRepo: Record<string, { active: number; merged: number; closed: number }> = {};

  // Count active PRs by repo from digest
  for (const pr of digest.openPRs || []) {
    if (!prsByRepo[pr.repo]) prsByRepo[pr.repo] = { active: 0, merged: 0, closed: 0 };
    prsByRepo[pr.repo].active++;
  }

  // Add merged/closed counts from repo scores (historical data), filtering by minStars (#576)
  const minStars = state.config.minStars ?? 50;
  for (const [repo, score] of Object.entries(state.repoScores || {})) {
    if (isBelowMinStars(score.stargazersCount, minStars)) continue;
    if (!prsByRepo[repo]) prsByRepo[repo] = { active: 0, merged: 0, closed: 0 };
    prsByRepo[repo].merged = score.mergedPRCount;
    prsByRepo[repo].closed = score.closedWithoutMergeCount;
  }

  return prsByRepo;
}

/**
 * Compute the top repositories sorted by total PR count.
 */
export function computeTopRepos(
  prsByRepo: Record<string, { active: number; merged: number; closed: number }>,
  limit: number = 10,
): Array<[string, { active: number; merged: number; closed: number }]> {
  return Object.entries(prsByRepo)
    .sort((a, b) => b[1].merged + b[1].active + b[1].closed - (a[1].merged + a[1].active + a[1].closed))
    .slice(0, limit);
}

/**
 * Extract monthly activity data from state.
 */
export function getMonthlyData(state: Readonly<AgentState>): {
  monthlyMerged: Record<string, number>;
  monthlyClosed: Record<string, number>;
  monthlyOpened: Record<string, number>;
} {
  return {
    monthlyMerged: state.monthlyMergedCounts || {},
    monthlyClosed: state.monthlyClosedCounts || {},
    monthlyOpened: state.monthlyOpenedCounts || {},
  };
}
