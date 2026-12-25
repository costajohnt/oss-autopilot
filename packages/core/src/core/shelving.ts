/**
 * When a PR counts as shelved, and when a shelved one comes back. Shared by
 * the daily run, the dashboard and `status`; free of state-manager imports so
 * the state modules can use it.
 */

import { issueRefKey } from './urls.js';
import type { ActionReason, AgentState, FetchedPR, FetchedPRStatus } from './types.js';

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

export type ShelvePartitionPR = Pick<FetchedPR, 'url'> &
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
