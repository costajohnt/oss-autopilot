/**
 * Status command
 * Shows current status and stats
 */

import { getStateManager } from '../core/index.js';
import type { StatusOutput } from '../formatters/json.js';
import { buildStalenessWarning } from '../formatters/json.js';
import { getPacingStatus } from '../core/pacing.js';

interface StatusOptions {
  offline?: boolean;
}

/**
 * Return contribution statistics from local state.
 * No API calls — reads from ~/.oss-autopilot/state.json.
 *
 * @param options - Status options
 * @param options.offline - When true, adds cache freshness metadata
 * @returns Contribution stats (merge rate, PR counts, repo breakdown)
 */
// eslint-disable-next-line @typescript-eslint/require-await -- async keeps the Promise-returning contract callers rely on; the body has no await yet
export async function runStatus(options: StatusOptions): Promise<StatusOutput> {
  const stateManager = getStateManager();
  const stats = stateManager.getStats();
  const state = stateManager.getState();

  // Status always reads from local state (no API calls), so offline mode
  // simply adds metadata about cache freshness.
  // Both times come from the last saved digest (a daily run, or a dashboard
  // refresh) and are absent before the first one. `state.lastRunAt` is no
  // substitute: it defaults to now and every save moves it (#2184).
  const lastRunAt = state.lastDigestAt;

  // Extract only the stats we want to output (exclude totalTracked)
  const { totalTracked: _totalTracked, ...outputStats } = stats as typeof stats & { totalTracked?: number };
  const output: StatusOutput = {
    stats: outputStats,
    ...(lastRunAt && { lastRunAt }),
  };
  if (options.offline) {
    output.offline = true;
    if (lastRunAt) output.lastUpdated = lastRunAt;
  }
  // Only when a pacing cap is set (#1911).
  const pacing = getPacingStatus(state);
  if (pacing) output.pacing = pacing;

  // Surface Gist staleness as a structured warning so cron / dashboard
  // consumers don't need to scrape stderr (#1193).
  const staleness = stateManager.getStateStaleness();
  if (staleness) {
    output.warnings = [buildStalenessWarning(staleness)];
  }

  return output;
}

export { type StatusOutput } from '../formatters/json.js';
