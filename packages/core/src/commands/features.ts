/**
 * Features command (scout 0.9.0 #97/#98/#99)
 *
 * Wraps `scout.features()` to surface feature-scoped contribution
 * opportunities in repos where the user already has 3+ merged PRs
 * (configurable via `featuresAnchorThreshold`). Returns two ranked
 * buckets — "quick wins" and "bigger bets" — split by maintainer-
 * commitment signals (milestones, roadmap membership, label set).
 *
 * Mirrors the shape of `runSearch`: each bucket entry is a
 * {@link SearchCandidate} augmented with a `horizon` literal so callers
 * can render bucket-specific UX while reusing the search candidate
 * formatter.
 */

import { createAutopilotScout } from './scout-bridge.js';
import { toSearchCandidate } from './search-candidate.js';
import { getStateManager } from '../core/index.js';
import { type FeaturesOutput } from '../formatters/json.js';
import { storedBans } from '../core/repo-policy.js';

export { type FeaturesOutput, type FeaturesCandidate } from '../formatters/json.js';

/**
 * Hard cap on feature-search result count, matching `MAX_SEARCH_RESULTS`
 * for `runSearch`. Shared between CLI (`cli-registry.ts`) and the MCP
 * tool registration so a future adjustment lands in one place.
 */
export const MAX_FEATURES_RESULTS = 100;

interface FeaturesOptions {
  maxResults: number;
  /** Override `featuresAnchorThreshold` for this call (1-50). */
  anchorThreshold?: number;
  /** Override `featuresSplitRatio` for this call (0-1). */
  splitRatio?: number;
}

/**
 * Run feature-scoped contribution discovery via `scout.features()`.
 *
 * @param options - Feature search configuration
 * @param options.maxResults - Total candidates returned across both buckets
 * @param options.anchorThreshold - Optional per-call override for the merged-PR threshold (default: scout's `featuresAnchorThreshold`)
 * @param options.splitRatio - Optional per-call override for the quick-win split ratio (default: scout's `featuresSplitRatio`)
 * @returns Two ranked buckets (quick-wins / bigger-bets) plus anchor list and an optional human message
 * @throws {ConfigurationError} If no GitHub token is available
 *
 * @example
 * ```typescript
 * import { runFeatures } from '@oss-autopilot/core/commands';
 *
 * const result = await runFeatures({ maxResults: 10 });
 * for (const c of [...result.quickWins, ...result.biggerBets]) {
 *   console.log(`${c.issue.repo}#${c.issue.number} — ${c.horizon}`);
 * }
 * ```
 */
export async function runFeatures(options: FeaturesOptions): Promise<FeaturesOutput> {
  const scout = await createAutopilotScout();
  // Strategy bias (preferLanguages/preferRepos/avoidRepos/boostIssueTypes/
  // diversityRatio) reaches this path through the bridge-built
  // ScoutPreferences (#1464) — the same derivation `runSearch` uses per-call.
  // scout.features() in scout 1.1.0 accepts only count/anchorThreshold/
  // splitRatio/broad — do NOT pass bias knobs here; unsupported options
  // would be silently ignored. Preferences are the supported channel.
  const result = await scout.features({
    count: options.maxResults,
    anchorThreshold: options.anchorThreshold,
    splitRatio: options.splitRatio,
  });

  const stateManager = getStateManager();

  const featuresOutput: FeaturesOutput = {
    quickWins: result.quickWins.map((c) => ({ ...toSearchCandidate(c, stateManager), horizon: c.horizon })),
    biggerBets: result.biggerBets.map((c) => ({ ...toSearchCandidate(c, stateManager), horizon: c.horizon })),
    anchorRepos: result.anchorRepos,
    message: result.message,
  };
  // Unreviewed bans stay searchable (#1953); list them as search does (#2255).
  const policyBannedRepos = storedBans(stateManager.getState());
  if (policyBannedRepos.length > 0) {
    featuresOutput.policyBannedRepos = policyBannedRepos;
  }
  return featuresOutput;
}
