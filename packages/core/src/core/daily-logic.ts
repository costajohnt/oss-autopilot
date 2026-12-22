/**
 * Domain aggregation logic extracted from src/commands/daily.ts.
 *
 * Pure or near-pure functions that operate on FetchedPR data and produce
 * the data types that the renderers / JSON output consume:
 *   - computeRepoSignals / groupPRsByRepo — per-repo aggregations
 *   - assessCapacity — capacity assessment against active PRs
 *   - collectActionableIssues — ordered list of issues needing attention
 *   - computeActionMenu — pre-computed action menu for orchestration
 *   - toShelvedPRRef — lightweight projection for digest display
 *
 * Rendering functions (formatActionHint, formatBriefSummary, formatSummary,
 * printDigest) live in src/commands/daily-render.ts (#1117).
 */

import { warn } from './logger.js';
import { errorMessage } from './errors.js';
import { getStateManager } from './state.js';
import { parseGitHubUrl, issueRefKey } from './urls.js';
import { MAINTAINER_RESPONSE_RULE } from './review-analysis.js';
import { FetchedPRStatusSchema, isKnownValue } from './state-schema.js';
import { computeDisplayLabel } from './display-utils.js';
import type { AttentionSummary } from './pr-attention.js';
import type {
  FetchedPR,
  FetchedPRStatus,
  StalenessTier,
  ActionReason,
  AgentState,
  DailyDigest,
  ShelvedPRRef,
  ComputedRepoSignals,
  RepoGroup,
  CommentedIssue,
  CommentedIssueWithResponse,
  CapacityAssessment,
  ActionableIssue,
  ActionableIssueType,
  ActionMenu,
  ActionMenuItem,
  StarFilter,
} from './types.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Statuses indicating action needed from the contributor.
 * Used for auto-unshelving shelved PRs.
 */
export const CRITICAL_STATUSES: ReadonlySet<FetchedPRStatus> = new Set(['needs_addressing']);

/**
 * The action reasons a shelve record stores and compares (#1922): every
 * reason the PR has while it needs addressing, none when it does not. A PR
 * that carries only a primary reason yields that one.
 */
export function shelveReasonsOf(pr: Pick<FetchedPR, 'status' | 'actionReason' | 'actionReasons'>): string[] {
  if (!CRITICAL_STATUSES.has(pr.status)) return [];
  if (pr.actionReasons?.length) return pr.actionReasons;
  return [pr.actionReason ?? 'needs_addressing'];
}

/**
 * Action reasons only a maintainer's comment or review creates. The recorded
 * reasons come from the last digest, which can predate the shelve, so one of
 * these missing from the record proves nothing; it is new only when the
 * maintainer activity behind it came after the shelve (#2043).
 */
const MAINTAINER_ACTION_REASONS: ReadonlySet<string> = new Set<ActionReason>(['needs_response', 'needs_changes']);

/**
 * Whether an explicitly shelved PR goes back to active (#1922). It must need
 * addressing, and something must be new since it was shelved: maintainer
 * activity after the shelve, or an action reason not among the recorded ones.
 * A PR shelved while it already needed addressing stays shelved until then,
 * also when one of its recorded reasons clears or comes back. A
 * maintainer-driven reason (needs_response, needs_changes) missing from the
 * record counts only through maintainer activity after the shelve, since the
 * digest the record came from may be older than that activity (#2043).
 * A record without reasons (the PR was not in the digest at shelve time)
 * only unshelves on maintainer activity; the daily run then fills the reasons
 * in. Without a shelve record (shelved before `config.shelvedPRInfo` existed)
 * or a known maintainer-activity time, needing addressing alone unshelves it.
 *
 * An unanswered comment counts as maintainer activity too (#2134):
 * `lastMaintainerActivityAt` leaves out issue comments from a CONTRIBUTOR,
 * which is how GitHub reports a maintainer whose membership is private, while
 * `lastMaintainerComment` (what raises needs_response) includes them.
 *
 * @param shelvedPRInfo - `config.shelvedPRInfo`, keyed by `issueRefKey`
 */
export function shouldAutoUnshelve(
  pr: Pick<
    FetchedPR,
    'url' | 'status' | 'actionReason' | 'actionReasons' | 'lastMaintainerActivityAt' | 'lastMaintainerComment'
  >,
  shelvedPRInfo: AgentState['config']['shelvedPRInfo'] | undefined,
): boolean {
  if (!CRITICAL_STATUSES.has(pr.status)) return false;
  const info = shelvedPRInfo?.[issueRefKey(pr.url) ?? pr.url];
  if (!info) return true;
  const known = info.reasons;
  const isNew = (reason: string): boolean => !MAINTAINER_ACTION_REASONS.has(reason) && !known?.includes(reason);
  if (known && shelveReasonsOf(pr).some((reason) => isNew(reason))) return true;
  const activityMs = Math.max(
    Date.parse(pr.lastMaintainerActivityAt ?? ''),
    pr.lastMaintainerComment ? Date.parse(pr.lastMaintainerComment.createdAt) : -Infinity,
  );
  const shelvedMs = Date.parse(info.at);
  // A missing or unparseable date (NaN) resurfaces the PR instead of hiding it.
  return Number.isNaN(activityMs) || Number.isNaN(shelvedMs) || activityMs > shelvedMs;
}

/**
 * A PR shelved while it needs addressing stays shelved (#1922): keep it out
 * of the Needs Addressing list the brief and --json output render.
 */
export function withoutShelvedNeedsAddressing(digest: DailyDigest, shelvedPRs: ShelvedPRRef[]): DailyDigest {
  const shelvedUrls = new Set(shelvedPRs.map((ref) => ref.url));
  return { ...digest, needsAddressingPRs: digest.needsAddressingPRs.filter((pr) => !shelvedUrls.has(pr.url)) };
}

/**
 * ActionReason values that indicate high-priority issues blocking capacity.
 * `incomplete_checklist` is excluded — it's actionable but not blocking.
 * Used in capacity assessment to determine if user can take on new work.
 */
export const CRITICAL_ACTION_REASONS: ReadonlySet<ActionReason> = new Set([
  'needs_response',
  'needs_changes',
  'failing_ci',
  'merge_conflict',
]);

/** Staleness tiers indicating staleness — maintainer comments during these tiers don't count as responsive. */
export const STALE_STATUSES: ReadonlySet<StalenessTier> = new Set(['dormant', 'approaching_dormant']);

// ---------------------------------------------------------------------------
// Status overrides
// ---------------------------------------------------------------------------

/**
 * Apply status overrides from state to the PR list.
 * Overrides are auto-cleared if the PR has new activity since the override was set.
 *
 * When an override changes the status, the contradictory reason field is cleared
 * and an appropriate default is set so downstream logic (assessCapacity, collectActionableIssues)
 * works correctly.
 *
 * @param prs - The fetched PR list to apply overrides to
 * @param state - Current agent state containing status overrides
 * @param failures - Optional collector (#1448): a message is pushed for each
 *   PR whose override lookup threw (that PR keeps its un-overridden status).
 *   Call sites surface these in warnings[]/partialFailures so the silently
 *   wrong status is visible in the envelope, not just stderr.
 * @returns New PR array with overrides applied (original array is not mutated)
 */
/**
 * When the PR last had activity a person can act on: a commit or a maintainer
 * comment/review. GitHub's `updatedAt` also moves on invisible events (merge
 * state recomputed after the base branch advances, label churn), which on a
 * busy repo cleared a fresh manual override within hours (#1713). Falls back
 * to `updatedAt` only when neither signal is present.
 */
export function latestActivityAt(
  pr: Pick<FetchedPR, 'updatedAt' | 'latestCommitDate' | 'lastMaintainerComment'>,
): string {
  const candidates = [pr.latestCommitDate, pr.lastMaintainerComment?.createdAt].filter((d): d is string => !!d);
  if (candidates.length === 0) return pr.updatedAt;
  return candidates.reduce((a, b) => (a > b ? a : b));
}

export function applyStatusOverrides(prs: FetchedPR[], state: Readonly<AgentState>, failures?: string[]): FetchedPR[] {
  const overrides = state.config.statusOverrides;
  if (!overrides || Object.keys(overrides).length === 0) return prs;

  const stateManager = getStateManager();

  // Wrap in batch: getStatusOverride may auto-clear stale overrides via clearStatusOverride,
  // which now auto-saves. Batching produces a single disk write for all auto-clears.
  let result: FetchedPR[] = [];
  stateManager.batch(() => {
    result = prs.map((pr) => {
      try {
        const override = stateManager.getStatusOverride(pr.url, latestActivityAt(pr));
        if (!override) {
          return pr;
        }
        // A newer release may write a status this one does not know (#2005).
        if (!isKnownValue(FetchedPRStatusSchema.options, override.status)) {
          warn('daily-logic', `Invalid override status "${override.status}" for ${pr.url} — ignoring`);
          return pr;
        }
        if (override.status === pr.status) return pr;

        // Clear the contradictory reason field and set an appropriate default
        const moved: FetchedPR =
          override.status === 'waiting_on_maintainer'
            ? { ...pr, status: override.status, actionReason: undefined, waitReason: 'pending_review' as const }
            : { ...pr, status: override.status, waitReason: undefined, actionReason: 'needs_response' as const };
        // The label and description describe the status, so they move with
        // it: a PR moved to waiting kept its red "Needs Response" pill (#2172).
        // The description says who moved it rather than claiming a review state.
        return {
          ...moved,
          displayLabel: computeDisplayLabel(moved).displayLabel,
          displayDescription:
            moved.status === 'waiting_on_maintainer' ? 'Moved to waiting by you' : 'Moved to need attention by you',
        };
      } catch (err) {
        const message = `Failed to apply status override for ${pr.url}: ${errorMessage(err)}`;
        warn('daily-logic', message);
        failures?.push(message);
        return pr;
      }
    });
  });

  return result;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Build a map grouping PRs by repository, skipping PRs with empty repo fields.
 * Shared by groupPRsByRepo and computeRepoSignals.
 */
function buildRepoMap(prs: FetchedPR[], label: string): Map<string, FetchedPR[]> {
  const repoMap = new Map<string, FetchedPR[]>();
  for (const pr of prs) {
    if (!pr.repo) {
      warn(label, `Skipping PR #${pr.number} (${pr.url}) with empty repo field`);
      continue;
    }
    const existing = repoMap.get(pr.repo) || [];
    existing.push(pr);
    repoMap.set(pr.repo, existing);
  }
  return repoMap;
}

// ---------------------------------------------------------------------------
// Domain functions
// ---------------------------------------------------------------------------

/**
 * Project a PR to a lightweight ShelvedPRRef for digest output.
 * Only the fields needed for display are retained, reducing JSON payload size.
 *
 * @param pr - Any object with at least the ShelvedPRRef fields
 * @returns Lightweight reference for display
 */
export function toShelvedPRRef(pr: ShelvedPRRef): ShelvedPRRef {
  return {
    number: pr.number,
    url: pr.url,
    title: pr.title,
    repo: pr.repo,
    daysSinceActivity: pr.daysSinceActivity,
    status: pr.status,
  };
}

/**
 * Build a star filter from state for use in fetchUserPRCounts.
 *
 * Returns undefined if no star data is available (first run). Pure logic
 * over `Readonly<AgentState>` — lives here in core/daily-logic.ts so the
 * dashboard layer can reuse it without importing from a sibling command
 * module (#1208 M7).
 *
 * @param state - Current agent state (read-only)
 * @returns Star filter with minimum threshold and known counts, or undefined on first run
 */
export function buildStarFilter(state: Readonly<AgentState>): StarFilter | undefined {
  const minStars = state.config.minStars ?? 50;
  const knownStarCounts = new Map<string, number>();
  for (const [repo, score] of Object.entries(state.repoScores)) {
    if (score.stargazersCount !== undefined) {
      knownStarCounts.set(repo, score.stargazersCount);
    }
  }
  if (knownStarCounts.size === 0) return undefined;
  return { minStars, knownStarCounts };
}

/**
 * Look up a just-merged/closed PR's `firstMaintainerResponseAt` from the
 * previous run's persisted digest (#1461). At detection time the PR is no
 * longer open, so it cannot be enriched without new API calls — but if it
 * was open during a prior enriched run, the persisted digest's openPRs carry
 * the timestamp. Best-effort: returns undefined when the PR never appeared
 * in a persisted digest (e.g. opened and merged between runs, or the digest
 * predates the field).
 *
 * Lives in core/daily-logic.ts so both ledger writers (daily Phase 3 and
 * dashboard-data) share one lookup. Callers must read `state.lastDigest`
 * BEFORE the current run overwrites it via setLastDigest.
 */
export function firstMaintainerResponseFromDigest(
  digest: { openPRs: FetchedPR[] } | undefined,
  url: string,
): string | undefined {
  return digest?.openPRs.find((pr) => pr.url === url)?.firstMaintainerResponseAt;
}

/**
 * Review decision and CI status from the previous run's persisted digest for
 * a just-merged/closed PR (#1824): the last state the PR was seen in while
 * open. Same best-effort lookup and read-before-overwrite contract as
 * {@link firstMaintainerResponseFromDigest}; empty when the PR never appeared.
 */
export function lastReviewStateFromDigest(
  digest: { openPRs: FetchedPR[] } | undefined,
  url: string,
): { lastReviewDecision?: string; lastCiStatus?: string } {
  const pr = digest?.openPRs.find((p) => p.url === url);
  return pr ? { lastReviewDecision: pr.reviewDecision, lastCiStatus: pr.ciStatus } : {};
}

/**
 * Group PRs by repository (#80).
 * Ensures one agent per repo during parallel dispatch, preventing branch checkout conflicts.
 *
 * @param prs - PRs to group
 * @returns Array of repo groups, each with the repo name and its PRs
 */
export function groupPRsByRepo(prs: FetchedPR[]): RepoGroup[] {
  const repoMap = buildRepoMap(prs, 'GROUP_BY_REPO');
  const groups: RepoGroup[] = [];
  for (const [repo, repoPRs] of repoMap) {
    groups.push({ repo, prs: repoPRs });
  }
  return groups;
}

/**
 * Compute per-repo maintainer signals from observed open PR data.
 * - isResponsive: true if any PR in the repo has a maintainer comment and stalenessTier is active
 * - hasActiveMaintainers: true if any non-stale PR exists in the repo (stalenessTier is 'active')
 *
 * @param prs - Open PRs to compute signals from
 * @returns Map of repo names to maintainer responsiveness signals
 */
export function computeRepoSignals(prs: FetchedPR[]): Map<string, ComputedRepoSignals> {
  const repoMap = buildRepoMap(prs, 'COMPUTE_SIGNALS');
  const result = new Map<string, ComputedRepoSignals>();
  for (const [repo, repoPRs] of repoMap) {
    const isResponsive = repoPRs.some((pr) => pr.lastMaintainerComment && !STALE_STATUSES.has(pr.stalenessTier));
    const hasActiveMaintainers = repoPRs.some((pr) => !STALE_STATUSES.has(pr.stalenessTier));
    result.set(repo, { isResponsive, hasActiveMaintainers });
  }
  return result;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** Fewer samples than this and avgResponseDays stays null (unknown). */
const MIN_RESPONSE_SAMPLES = 3;
/** Only PRs opened within this window feed avgResponseDays. */
const RESPONSE_WINDOW_DAYS = 365;
/**
 * A lower bound (unanswered PR) counts only at or above this many days: the
 * top of the 7-point band in issue-grading's gradeResponsiveness. A shorter
 * wait says nothing about the repo yet and would only pull the median fast.
 */
const CENSORED_MIN_DAYS = 14;

const toMs = (t: string | undefined) => (t ? Date.parse(t) : undefined);

/** Days from `openedAt` to `endMs`, or undefined when unusable or opened before `windowStart`. */
function responseDays(
  openedAt: string | undefined,
  endMs: number | undefined,
  windowStart: number,
): number | undefined {
  if (endMs === undefined || !openedAt) return undefined;
  const startMs = Date.parse(openedAt);
  if (startMs < windowStart) return undefined;
  const days = (endMs - startMs) / MS_PER_DAY;
  return Number.isFinite(days) && days >= 0 ? days : undefined;
}

/** Where a ledger entry's response sample ends, and whether that end is only a lower bound. */
function ledgerSampleEnd(e: {
  firstMaintainerResponseAt?: string;
  mergedAt?: string;
  closedAt?: string;
  responseRule?: number;
  closeReason?: string;
}): { endMs: number | undefined; isLowerBound: boolean } {
  // mergedAt stands in when no response was recorded; it errs slow.
  const exact = toMs(e.firstMaintainerResponseAt) ?? toMs(e.mergedAt);
  if (exact !== undefined) return { endMs: exact, isLowerBound: false };
  const isConfirmedUnanswered = e.responseRule === MAINTAINER_RESPONSE_RULE && e.closeReason !== 'self-closed';
  return { endMs: isConfirmedUnanswered ? toMs(e.closedAt) : undefined, isLowerBound: true };
}

/** Median of `values` (sorts in place), or null with fewer than `minCount`. */
function medianOf(values: number[], minCount: number): number | null {
  if (values.length < minCount) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  if (values.length % 2 === 1) return values[mid];
  return (values[mid - 1] + values[mid]) / 2;
}

/**
 * Per-repo signals derived from the outcome ledger, recomputed each daily run
 * so a corrected ledger entry corrects the score (no one-way latching):
 * - avgResponseDays: MEDIAN days to first maintainer response (name kept for
 *   the schema; median so one forgotten PR doesn't skew it). Unanswered PRs
 *   are censored, not dropped, so a repo that ignores most PRs can't grade
 *   fast off the one it answered. Each PR opened in the last 12 months gives:
 *   - answered: openedAt -> firstMaintainerResponseAt
 *   - merged with no recorded response: openedAt -> mergedAt (the merge was
 *     the response; errs slow, since any earlier reply went unrecorded)
 *   - closed and confirmed unanswered under the current maintainer rule
 *     (responseRule), except self-closes: openedAt -> closedAt, a lower bound
 *   - open and still waiting: createdAt -> now, a lower bound
 *   Lower bounds count only from 14 days (CENSORED_MIN_DAYS): a PR opened
 *   yesterday or closed within days says nothing yet and would grade fast.
 *   Null below 3 samples.
 * - hasHostileComments: any closed PR here has closeReason 'ai-policy'.
 *
 * Repos with no ledger or open PR data are absent; callers treat absent as
 * `{ avgResponseDays: null, hasHostileComments: false }`.
 */
export function computeLedgerRepoSignals(
  ledger: ReadonlyArray<{
    url: string;
    openedAt?: string;
    firstMaintainerResponseAt?: string;
    mergedAt?: string;
    closedAt?: string;
    responseRule?: number;
    closeReason?: string;
  }>,
  openPRs: ReadonlyArray<Pick<FetchedPR, 'url' | 'createdAt' | 'firstMaintainerResponseAt'>>,
  nowMs: number = Date.now(),
): Map<string, { avgResponseDays: number | null; hasHostileComments: boolean }> {
  const byRepo = new Map<string, { samples: number[]; hostile: boolean }>();
  const windowStart = nowMs - RESPONSE_WINDOW_DAYS * MS_PER_DAY;
  const add = (
    url: string,
    openedAt: string | undefined,
    endMs: number | undefined,
    isLowerBound: boolean,
    closeReason?: string,
  ) => {
    const ref = parseGitHubUrl(url);
    if (!ref) return;
    const repo = `${ref.owner}/${ref.repo}`;
    const entry = byRepo.get(repo) ?? { samples: [], hostile: false };
    byRepo.set(repo, entry);
    if (closeReason === 'ai-policy') entry.hostile = true;
    const days = responseDays(openedAt, endMs, windowStart);
    if (days !== undefined && (!isLowerBound || days >= CENSORED_MIN_DAYS)) entry.samples.push(days);
  };
  const seen = new Set<string>();
  for (const e of ledger) {
    seen.add(e.url);
    const { endMs, isLowerBound } = ledgerSampleEnd(e);
    add(e.url, e.openedAt, endMs, isLowerBound, e.closeReason);
  }
  for (const pr of openPRs) {
    if (seen.has(pr.url)) continue;
    const exact = toMs(pr.firstMaintainerResponseAt);
    add(pr.url, pr.createdAt, exact ?? nowMs, exact === undefined);
  }

  const result = new Map<string, { avgResponseDays: number | null; hasHostileComments: boolean }>();
  for (const [repo, { samples, hostile }] of byRepo) {
    const median = medianOf(samples, MIN_RESPONSE_SAMPLES);
    result.set(repo, {
      avgResponseDays: median === null ? null : Math.round(median * 10) / 10,
      hasHostileComments: hostile,
    });
  }
  return result;
}

/**
 * Assess whether user has capacity for new issues.
 * Only active (non-shelved) PRs count against the limit.
 *
 * @param activePRs - Non-shelved open PRs
 * @param maxActivePRs - User's configured PR limit
 * @param shelvedPRCount - Number of shelved PRs (for display)
 * @returns Capacity assessment with reason string
 */
export function assessCapacity(
  activePRs: FetchedPR[],
  maxActivePRs: number,
  shelvedPRCount: number,
): CapacityAssessment {
  const activePRCount = activePRs.length;
  const criticalIssueCount = activePRs.filter(
    (pr) => pr.status === 'needs_addressing' && pr.actionReason && CRITICAL_ACTION_REASONS.has(pr.actionReason),
  ).length;

  // Has capacity if: under PR limit AND no critical issues. A limit of 0 means no limit.
  const unlimited = maxActivePRs <= 0;
  const underPRLimit = unlimited || activePRCount < maxActivePRs;
  const noCriticalIssues = criticalIssueCount === 0;
  const hasCapacity = underPRLimit && noCriticalIssues;

  // Generate reason
  let reason: string;
  const shelvedNote = shelvedPRCount > 0 ? ` + ${shelvedPRCount} shelved` : '';
  const countLabel = unlimited
    ? `${activePRCount} active PRs (no limit)`
    : `${activePRCount}/${maxActivePRs} active PRs`;
  if (hasCapacity) {
    reason = `You have capacity: ${countLabel}${shelvedNote}, no critical issues`;
  } else {
    const reasons: string[] = [];
    if (!underPRLimit) {
      reasons.push(`at PR limit (${activePRCount}/${maxActivePRs}${shelvedNote})`);
    }
    if (!noCriticalIssues) {
      reasons.push(`${criticalIssueCount} critical issue${criticalIssueCount === 1 ? '' : 's'} need attention`);
    }
    reason = `No capacity: ${reasons.join(', ')}`;
  }

  return {
    hasCapacity,
    activePRCount,
    maxActivePRs,
    shelvedPRCount,
    criticalIssueCount,
    reason,
  };
}

/**
 * Collect all actionable issues across PRs for the action-first flow.
 * Order: Needs response -> Needs changes -> CI failing -> Merge conflicts -> Incomplete checklist
 *
 * Note: Recently closed PRs are informational only and excluded from this list.
 * They are available separately in digest.recentlyClosedPRs (#156).
 *
 * A maintainer question in a closing comment therefore never raises
 * needs_response — the closed PR is listed, but nobody is told it asked
 * something. ponytail: closed PRs surface in recentlyClosedPRs only; add a
 * closing-comment scan (own fetch path, own dismiss semantics) when a closing
 * comment gets missed a second time.
 *
 * @param prs - Active (non-shelved) PRs to check
 * @param lastDigestAt - ISO timestamp of previous digest (for "new contribution" detection)
 * @returns Ordered actionable issues grouped by priority
 */
export function collectActionableIssues(prs: FetchedPR[], lastDigestAt?: string): ActionableIssue[] {
  const issues: ActionableIssue[] = [];
  const actionPRs = prs.filter((pr) => pr.status === 'needs_addressing');
  const lastDigestTime = lastDigestAt ? new Date(lastDigestAt).getTime() : NaN;

  const reasonOrder: ActionReason[] = [
    'needs_response',
    'needs_changes',
    'failing_ci',
    'merge_conflict',
    'incomplete_checklist',
  ];

  // #1352: every needs_addressing PR produces exactly one entry, including
  // PRs whose actionReason is missing or outside reasonOrder (the defensive
  // default below). This keeps the CLI brief's count equal to the dashboard's
  // needs_attention bucket by construction — previously an unmapped reason
  // silently dropped the PR from the brief while the dashboard still counted
  // it. Unmapped reasons sort last.
  const sortedPRs = [...actionPRs].sort((a, b) => {
    const rank = (pr: FetchedPR) => {
      // A maintainer asking whether a person checked the change goes first (#2101).
      const isHumanAsk = pr.maintainerActionHints.includes('human_verification_requested');
      if (isHumanAsk && pr.actionReason === 'needs_response') return -1;
      const i = reasonOrder.indexOf(pr.actionReason as ActionReason);
      return i === -1 ? reasonOrder.length : i;
    };
    return rank(a) - rank(b);
  });

  for (const pr of sortedPRs) {
    if (pr.actionReason === undefined) {
      warn('daily-logic', `needs_addressing PR ${pr.url} has no actionReason — defaulting to needs_response`);
    }
    const reason: ActionReason = pr.actionReason ?? 'needs_response';

    let label: string;
    let type: ActionableIssueType;
    switch (reason) {
      case 'needs_response': {
        label = '[Needs Response]';
        type = 'needs_response';
        break;
      }
      case 'needs_changes': {
        label = '[Needs Changes]';
        type = 'needs_changes';
        break;
      }
      case 'failing_ci': {
        const checkInfo = pr.failingCheckNames.length > 0 ? ` (${pr.failingCheckNames.join(', ')})` : '';
        label = `[CI Failing${checkInfo}]`;
        type = 'ci_failing';
        break;
      }
      case 'merge_conflict': {
        label = '[Merge Conflict]';
        type = 'merge_conflict';
        break;
      }
      case 'incomplete_checklist': {
        const stats = pr.checklistStats ? ` (${pr.checklistStats.checked}/${pr.checklistStats.total})` : '';
        label = `[Incomplete Checklist${stats}]`;
        type = 'incomplete_checklist';
        break;
      }
      default: {
        // Defensive fallback for ActionReason values not explicitly handled
        // above (e.g. ci_not_running, needs_rebase, missing_required_files).
        // These aren't in reasonOrder today but this guards future additions.
        warn('daily-logic', `Unhandled ActionReason "${reason}" for PR ${pr.url} — falling back to needs_response`);
        label = `[${reason}]`;
        type = 'needs_response';
      }
    }

    // A PR is "new" if it was created after the last daily digest (first time seen).
    // If there's no previous digest (first run) or createdAt is invalid, assume new.
    const createdTime = new Date(pr.createdAt).getTime();
    let isNewContribution: boolean;
    if (isNaN(createdTime)) {
      warn('daily-logic', `Invalid createdAt "${pr.createdAt}" for PR ${pr.url}, assuming new contribution`);
      isNewContribution = true;
    } else {
      isNewContribution = isNaN(lastDigestTime) || createdTime > lastDigestTime;
    }

    issues.push({ type, pr, label, isNewContribution });
  }

  return issues;
}

/**
 * Compute the action menu from PR data and capacity.
 * The orchestration layer can insert issue-list options (e.g., "Pick from list")
 * using the context flags.
 *
 * @param actionableIssues - Issues requiring attention
 * @param capacity - Current capacity assessment
 * @param commentedIssues - Issues with comment activity
 * @param attention - Attention bucket counts; non-zero stuck-CI / dormant-followup buckets add a follow_up item
 * @param unextractedMergeCount - Recently merged PRs whose learnings have not been extracted yet (#1463); non-zero adds an extract_learnings item
 * @param closedPRStatusCount - Closed-unmerged PRs whose linked issue still needs a status update (#1863); non-zero adds a closed_pr_status item
 * @param mergedPRNotesCount - Recently merged PRs carrying maintainer notes the user has not answered (#1861); non-zero adds a merged_pr_notes item
 * @param reviewedPRCount - PRs the user reviewed where the author pushed or replied since (#1857); non-zero adds a review_follow_ups item
 * @param finishedImplementationCount - Background implementations whose branch is ready to collect (#1856); non-zero adds a collect_implementations item
 * @param contributionsToThankCount - Other people's PRs merged into the user's own repos and not thanked yet; non-zero adds a thank_contributors item
 * @returns Action menu with context flags for orchestration
 */
export function computeActionMenu(
  actionableIssues: ActionableIssue[],
  capacity: CapacityAssessment,
  commentedIssues: CommentedIssue[] = [],
  attention?: Pick<AttentionSummary, 'stuckCI' | 'dormantFollowup'> & { closeSuggested?: number },
  unextractedMergeCount?: number,
  closedPRStatusCount = 0,
  mergedPRNotesCount = 0,
  reviewedPRCount = 0,
  finishedImplementationCount = 0,
  contributionsToThankCount = 0,
): ActionMenu {
  const issueResponses = commentedIssues.filter((i): i is CommentedIssueWithResponse => i.status === 'new_response');
  const items: ActionMenuItem[] = [];
  const hasActionableIssues = actionableIssues.length > 0;
  const hasIssueResponses = issueResponses.length > 0;

  if (hasActionableIssues) {
    const isSingle = actionableIssues.length === 1;
    items.push({
      key: 'address_all',
      label: isSingle
        ? 'Address this issue (Recommended)'
        : `Work through all ${actionableIssues.length} issues (Recommended)`,
      description: isSingle
        ? 'Fix the issue blocking your PR'
        : 'Run maintenance in parallel, then address code changes one at a time',
    });
  }

  // Issue replies — positioned after address_all but before search
  if (hasIssueResponses) {
    items.push({
      key: 'issue_replies',
      label: `Review ${issueResponses.length} issue repl${issueResponses.length === 1 ? 'y' : 'ies'}`,
      description: 'Replies on issues you commented on or are working on',
    });
  }

  // Follow-up nudges (#1462) — the stuck_ci / dormant_followup buckets from
  // summarizeAttentionBuckets get a menu path to workflows/dormant-pr-follow-up.md
  // instead of only a headline count. Emitted only when a bucket is non-zero,
  // so menus without stuck/dormant PRs are unchanged.
  // closeSuggested (shouldSuggestClose) counts dormant PRs already pinged
  // twice with no reply; they are usually auto-shelved, so they would
  // otherwise never reach this menu.
  const stuckCI = attention?.stuckCI ?? 0;
  const dormantFollowup = attention?.dormantFollowup ?? 0;
  const closeSuggested = attention?.closeSuggested ?? 0;
  if (stuckCI > 0 || dormantFollowup > 0 || closeSuggested > 0) {
    const parts: string[] = [];
    if (stuckCI > 0) parts.push(`${stuckCI} stuck-CI`);
    if (dormantFollowup > 0) parts.push(`${dormantFollowup} dormant`);
    if (closeSuggested > 0) parts.push(`${closeSuggested} close-candidate`);
    const total = stuckCI + dormantFollowup + closeSuggested;
    items.push({
      key: 'follow_up',
      label: `Follow up on ${parts.join(' and ')} PR${total === 1 ? '' : 's'}`,
      description:
        closeSuggested > 0
          ? 'Waiting PRs that may need a nudge, or a close with an offer to reopen after repeated unanswered pings'
          : 'Waiting PRs that may need a nudge (pending CI or no review activity)',
    });
  }

  // Extract-learnings nudge (#1463) — recently merged PRs whose ledger
  // entries carry no learningsExtractedAt stamp get a menu path to
  // workflows/extract-learnings.md. The nudge persists across runs for the
  // recently-merged window until the extraction runs, then self-clears.
  const unextracted = unextractedMergeCount ?? 0;
  if (unextracted > 0) {
    items.push({
      key: 'extract_learnings',
      label: `Extract learnings from ${unextracted} recently merged PR${unextracted === 1 ? '' : 's'}`,
      description: 'Distill maintainer review feedback into per-repo contribution guidelines',
    });
  }

  // Closed-PR status nudge (#1863) — the user's PR closed without merge and
  // the linked issue has heard nothing from them since. Routes to
  // workflows/closed-pr-status-update.md, which drafts the comment as a draft
  // file and posts only after approval. Self-clears once the
  // user comments on the issue or the PR leaves the recently-closed window.
  if (closedPRStatusCount > 0) {
    items.push({
      key: 'closed_pr_status',
      label: `Post status update on linked issue${closedPRStatusCount === 1 ? '' : 's'} (${closedPRStatusCount})`,
      description: 'Your PR closed without merge; tell the issue what you found and whether you are stepping away',
    });
  }

  // Merged-PR notes (#1861) — a maintainer thanked the user or explained a
  // change at merge time and nobody answered. Routes to
  // workflows/merged-pr-notes.md, which classifies each note and drafts the
  // reply as a draft file, posted only after approval. Self-clears
  // once the user comments on the PR, dismisses its URL, or the PR leaves
  // the recently-merged window.
  if (mergedPRNotesCount > 0) {
    items.push({
      key: 'merged_pr_notes',
      label: `Merged PR${mergedPRNotesCount === 1 ? '' : 's'} with maintainer notes (${mergedPRNotesCount})`,
      description: 'Maintainers left thanks or a follow-up note at merge; draft a short acknowledgment or reply',
    });
  }

  // Review follow-ups (#1857) — a PR the user reviewed (not authored) where
  // the author pushed commits or replied since the user's last review or
  // comment. Routes to workflows/review-follow-ups.md, which re-reviews the
  // compare range (or the commit list after a rebase) through review-panel
  // and drafts answers as draft files; nothing posts without the user's
  // approval. Self-clears once the user reviews or comments again,
  // dismisses the PR URL, or the PR closes. Never counted in capacity.
  if (reviewedPRCount > 0) {
    items.push({
      key: 'review_follow_ups',
      label: `Review follow-ups (${reviewedPRCount})`,
      description:
        'PRs you reviewed where the author pushed or replied since; re-review the changes and answer their questions',
    });
  }

  // Someone else's PR merged into one of the user's own repos and the user
  // has not thanked them since their last commit. Routes to
  // workflows/contributor-thanks.md, which drafts a short thank-you as a
  // draft file, posted only after approval. Self-clears once the user
  // thanks them on the PR, dismisses its URL, or the PR leaves the seven-day
  // window. Never counted in capacity.
  if (contributionsToThankCount > 0) {
    items.push({
      key: 'thank_contributors',
      label: `Thank contributors (${contributionsToThankCount})`,
      description: 'Contributions merged into your repos with no thanks from you yet; draft a short thank-you',
    });
  }

  // A background implementation (#1856) reported its branch ready; collecting
  // it enters the draft-first workflow at the review step. Running ones are
  // shown in the menu header from `workClaims`, not as an item.
  if (finishedImplementationCount > 0) {
    items.push({
      key: 'collect_implementations',
      label: `Collect finished implementations (${finishedImplementationCount})`,
      description: 'Review a branch a background implementation prepared, then push and open its PR',
    });
  }

  // The orchestration layer (commands/oss.md Action Menu section) may insert issue-list
  // options before the search item when a curated list is available.

  const searchItem: ActionMenuItem = {
    key: 'search',
    label: 'Search for new issues',
    description: 'Look for new contribution opportunities',
  };
  if (!capacity.hasCapacity) {
    const atLimit = capacity.maxActivePRs > 0 && capacity.activePRCount >= capacity.maxActivePRs;
    const hasCritical = capacity.criticalIssueCount > 0;
    if (atLimit && hasCritical) {
      searchItem.capacityWarning = `You're at ${capacity.activePRCount}/${capacity.maxActivePRs} active PRs and have ${capacity.criticalIssueCount} critical issue(s). Resolve existing work before claiming new issues.`;
    } else if (atLimit) {
      searchItem.capacityWarning = `You're at ${capacity.activePRCount}/${capacity.maxActivePRs} active PRs. Claiming a new issue will exceed your limit.`;
    } else {
      searchItem.capacityWarning = `You have ${capacity.criticalIssueCount} critical issue(s) needing attention. Resolve them before claiming new issues.`;
    }
  }
  items.push(searchItem, {
    key: 'done',
    label: 'Done for now',
    description: 'End session with summary',
  });

  return {
    items,
    context: {
      hasActionableIssues,
      actionableCount: actionableIssues.length,
      hasCapacity: capacity.hasCapacity,
      hasIssueResponses,
      issueResponseCount: issueResponses.length,
    },
  };
}

/**
 * Whether a dismiss stamped at `dismissedAt` still covers the reply posted
 * at `lastResponseAt`: both parse and the dismiss is not older than the
 * reply. A reply newer than the dismiss resurfaces the issue, so the daily
 * run and the dashboard must agree on this one comparison (#1862). An
 * unreadable stamp fails open (not covered), matching the daily run's
 * dismiss filter.
 */
export function isCoveredByDismiss(dismissedAt: string, lastResponseAt: string): boolean {
  const dismissedMs = Date.parse(dismissedAt);
  const responseMs = Date.parse(lastResponseAt);
  if (Number.isNaN(dismissedMs) || Number.isNaN(responseMs)) return false;
  return dismissedMs >= responseMs;
}
