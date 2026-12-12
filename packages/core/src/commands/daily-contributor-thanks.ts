/**
 * Daily Phase 3.9: outside contributions merged into the user's own repos
 * that the user has not thanked the author for.
 *
 * Kept out of daily.ts (file-size ceiling). The search and the "already
 * thanked" check live in core/contributor-thanks.ts; this module owns the
 * dismiss check, the per-run cap, the per-PR fetch and the warnings.
 *
 * API cost per run: one search (up to three pages), then four calls for
 * each of the {@link CONTRIBUTOR_THANKS_MAX_PER_RUN} most recently merged
 * contributions that are not dismissed.
 */

import { getStateManager, hasThankedContributor, type MergedContribution, type PRMonitor } from '../core/index.js';
import { isRateLimitOrAuthError } from '../core/errors.js';
import { DEFAULT_CONCURRENCY, runWorkerPool } from '../core/concurrency.js';
import { wrapUntrustedContent } from '../core/untrusted-content.js';
import type { DailyWarning } from '../formatters/json.js';
import { fetchActivity } from './daily-merged-pr-notes.js';
import { describeError, recordWarning } from './daily-warnings.js';

const PHASE = 'contributor-thanks';
const OPERATION = 'merged contributions to thank';

/** Merged contributions checked per run, most recently merged first; the rest are named in one warning. */
export const CONTRIBUTOR_THANKS_MAX_PER_RUN = 30;

/** The two PRMonitor calls this phase makes; a structural type so tests can pass a stub. */
export type ContributorThanksSource = Pick<PRMonitor, 'fetchMergedContributions' | 'fetchMergedPRActivity'>;

/**
 * Search for other people's PRs merged into the user's own repos in the
 * last seven days and keep the ones where the user has not posted thanks
 * since the contributor's last commit (`hasThankedContributor`).
 *
 * "Only once": nothing is written to state. An entry disappears when the
 * user thanks the contributor on the PR, when they dismiss the PR URL (the
 * workflow's "skip"; any dismiss stamp hides it for good, since nothing
 * newer can make a thank-you due again), and at the latest when the PR
 * leaves the seven-day window.
 *
 * Never counted toward capacity or `needsAddressingPRs`: these are other
 * people's PRs.
 *
 * Non-fatal: a per-PR failure (fetch error, pagination cap, or an error
 * while reading the thread) drops that PR with a `contributor-thanks`
 * warning naming it; rate-limit/auth errors propagate like every other
 * phase's.
 */
async function prepareContributorThanks(
  source: ContributorThanksSource,
  warnings: DailyWarning[],
): Promise<MergedContribution[]> {
  const stateManager = getStateManager();
  const username = stateManager.getState().config.githubUsername;
  // No warning: the review follow-ups phase already says setup is missing.
  if (!username) return [];

  const search = await source.fetchMergedContributions();
  if (search.warning) recordWarning(warnings, PHASE, `search ${OPERATION} (incomplete)`, null, search.warning);

  const notDismissed = search.contributions.filter((pr) => stateManager.getIssueDismissedAt(pr.prUrl) === undefined);
  const candidates = notDismissed.slice(0, CONTRIBUTOR_THANKS_MAX_PER_RUN);
  if (notDismissed.length > candidates.length) {
    recordWarning(
      warnings,
      PHASE,
      OPERATION,
      null,
      `${notDismissed.length - candidates.length} merged contribution(s) beyond the per-run cap of ${CONTRIBUTOR_THANKS_MAX_PER_RUN} were not checked (the least recently merged)`,
    );
  }

  const owed = new Set<MergedContribution>();
  await runWorkerPool(
    candidates,
    async (pr) => {
      const activity = await fetchActivity(source, { url: pr.prUrl }, warnings, PHASE);
      if (!activity) return;
      let isThanked: boolean;
      try {
        isThanked = hasThankedContributor(activity, username);
      } catch (error) {
        recordWarning(warnings, PHASE, `read activity on ${pr.prUrl}`, error, `${describeError(error)}; dropped`);
        return;
      }
      if (!isThanked) owed.add(pr);
    },
    DEFAULT_CONCURRENCY,
  );
  // Filter the candidates so the output keeps the search order however the workers finish.
  return candidates.filter((pr) => owed.has(pr));
}

/**
 * Fence the PR title for agent-facing JSON (#1372): it is text an outside
 * contributor wrote. The internal result keeps it raw for tests.
 */
export function fenceMergedContribution(entry: MergedContribution): MergedContribution {
  const label = `${entry.repo}#${entry.number}`;
  return { ...entry, title: wrapUntrustedContent(entry.title, label, { author: entry.author, source: 'pr-title' }) };
}

/**
 * Phase 3.9 entry point: runs {@link prepareContributorThanks} and turns any
 * non-fatal failure (including a failed search) into a `contributor-thanks`
 * warning plus an empty list. Rate-limit/auth errors end the run like every
 * other phase's.
 */
export async function runContributorThanksPhase(
  source: ContributorThanksSource,
  warnings: DailyWarning[],
): Promise<MergedContribution[]> {
  try {
    return await prepareContributorThanks(source, warnings);
  } catch (error) {
    if (isRateLimitOrAuthError(error)) throw error;
    recordWarning(warnings, PHASE, `prepare ${OPERATION}`, error, describeError(error));
    return [];
  }
}
