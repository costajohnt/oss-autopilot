/**
 * Bridge between oss-autopilot's AgentState and oss-scout's OssScout API.
 * Maps state fields and creates scout instances for search/vet commands.
 */

import { reposAtCap } from '../core/repo-cap.js';
import { bannedRepos } from '../core/repo-policy.js';
import { getExpiredLowScoringRepos } from '../core/repo-score-manager.js';
import { createScout, type LinkedPR as ScoutLinkedPR, type OssScout, type ScoutState } from '@oss-scout/core';
import {
  activeWorkClaims,
  getStateManager,
  isLinkedPRStalled,
  issueRefKey,
  parseGitHubUrl,
  requireGitHubToken,
} from '../core/index.js';
import type { LinkedPR } from '../core/linked-pr-classification.js';
import { IssueScopeSchema, isKnownValue, ProjectCategorySchema, SearchRotationSchema } from '../core/state-schema.js';
import { computeStrategy } from '../core/strategy.js';
import type { CandidateLinkedPR } from '../formatters/json.js';
import { getMachinePath } from '../core/local-config.js';
import { loadSkippedIssuesDetailed } from './skip-file-parser.js';
import { ISSUE_URL_PATTERN } from './validation.js';

/**
 * Fraction of search slots reserved for candidates that matched neither
 * strategy-preferred languages nor repos (#1244). Counterweight against
 * echo-chamber bias: without it, strategy-boosted searches return more of
 * what already merged, which merges more of the same, and the profile
 * narrows over time. Scout clamps to [0, 1]; 0.2 is the issue's proposal.
 *
 * Lives here (not `search.ts`, which re-exports it) since #1464: the same
 * ratio is baked into the `ScoutPreferences` built by {@link buildScoutState}
 * so every scout surface shares one policy.
 */
export const SEARCH_DIVERSITY_RATIO = 0.2;

/**
 * Degradation signals collected while building a scout state (#1448).
 * Callers pass an empty object and inspect it after the build — threading an
 * out-param keeps `buildScoutState`/`createAutopilotScout` return types
 * unchanged for the five command call sites.
 */
export interface ScoutBridgeDiagnostics {
  /**
   * Set when a configured skipped-issues file could not be loaded — either it
   * exists but is unreadable (#1448), or a path is configured but no file
   * exists at the resolved location (#1528, the relative-path-vs-CWD case). The
   * scout state was built with an EMPTY skip list, so explicitly-skipped issues
   * may resurface in results.
   */
  skipListUnavailable?: boolean;
}

/**
 * Convert scout 0.6.0's `LinkedPR` (separate `state` + `merged`) into the
 * shape `classifyLinkedPR` expects (`state` already folded with `merged`).
 *
 * Scout exposes the raw GitHub fields verbatim, but the classifier was
 * written before scout surfaced this data and uses a tri-state
 * `'open' | 'closed' | 'merged'` enum. Folding `merged` into the state
 * preserves the function's existing contract + tests.
 *
 * `updatedAt` (added in scout 0.9.0) flows through unchanged so consumers
 * can hand the result to `isLinkedPRStalled` without re-fetching.
 */
export function adaptScoutLinkedPR(scoutLinkedPR: ScoutLinkedPR | null | undefined): LinkedPR | null {
  if (!scoutLinkedPR) return null;
  const adapted: LinkedPR = {
    author: { login: scoutLinkedPR.author },
    state: scoutLinkedPR.merged ? 'merged' : scoutLinkedPR.state,
  };
  if (scoutLinkedPR.updatedAt !== undefined) {
    adapted.updatedAt = scoutLinkedPR.updatedAt;
  }
  return adapted;
}

/**
 * Build the autopilot-shaped `linkedPR` slice consumed by `SearchOutput`,
 * `VetOutput`, and `FeaturesOutput` from scout's raw `LinkedPR`
 * (#97 / scout 0.9.0). Returns `undefined` when scout reported no linked
 * PR. Computes `isStalled` from the adapted (autopilot-shape) PR so the
 * rule stays consistent with `classifyLinkedPR` and downstream consumers.
 */
export function buildCandidateLinkedPR(scoutLinkedPR: ScoutLinkedPR | null | undefined): CandidateLinkedPR | undefined {
  if (!scoutLinkedPR) return undefined;
  const adapted = adaptScoutLinkedPR(scoutLinkedPR);
  if (!adapted) return undefined;
  const linkedPR: CandidateLinkedPR = {
    number: scoutLinkedPR.number,
    state: adapted.state,
    url: scoutLinkedPR.url,
    isStalled: isLinkedPRStalled(adapted),
  };
  if (scoutLinkedPR.updatedAt !== undefined) {
    linkedPR.updatedAt = scoutLinkedPR.updatedAt;
  }
  return linkedPR;
}

/**
 * Build a ScoutState from the current AgentState.
 * Maps oss-autopilot's config and state fields to oss-scout's state format.
 *
 * @param diagnostics - Optional collector for degradation signals (#1448,
 *   #1528); `skipListUnavailable` is set when the configured skipped-issues
 *   file is unreadable or missing at its resolved path.
 * @param excludeUrls - Issue URLs the caller wants left out of this search
 *   (`search --exclude-file`). Non-issue URLs are ignored.
 */
export function buildScoutState(diagnostics?: ScoutBridgeDiagnostics, excludeUrls: readonly string[] = []): ScoutState {
  const state = getStateManager().getState();
  const { config } = state;

  // A configured skip file that is unreadable (#1448) OR missing (#1528) leaves
  // scout with an empty skip list and may resurface explicitly-skipped issues
  // — flag both so the search envelope carries the signal instead of failing
  // silently. The missing case is the common one: a relative skippedIssuesPath
  // resolves against the CWD, so running /oss outside the directory that holds
  // it found nothing and the skip list loaded empty without any warning.
  const skippedIssuesLoad = loadSkippedIssuesDetailed(getMachinePath('skippedIssuesPath', config));
  if ((skippedIssuesLoad.readError !== undefined || skippedIssuesLoad.notFound) && diagnostics) {
    diagnostics.skipListUnavailable = true;
  }

  // Dismissed issues (`/oss dismiss`, dashboard) count as skipped for scout too.
  // Without this, scout's own recently-surfaced window (7 days) was the only
  // thing keeping a dismissed issue out of `search`, so it came back once the
  // window lapsed. `undismiss` deletes the map entry, so only current
  // dismissals are merged. Scout filters by URL alone; repo/number are
  // best-effort from the URL and title is unknown, same as the skip file.
  // The same map also holds dismissed merged-PR URLs (#1861); those are not
  // issues scout could surface, so only `/issues/` URLs are forwarded.
  const skippedIssues = [...skippedIssuesLoad.issues];
  const skippedUrls = new Set(skippedIssues.map((s) => s.url));
  // One entry per issue (#2001): a dismiss key in another casing of a URL
  // already forwarded is not sent again. Scout compares URLs itself.
  const skippedRefs = new Set(skippedIssues.map((s) => issueRefKey(s.url) ?? s.url));
  for (const [url, dismissedAt] of Object.entries(config.dismissedIssues ?? {})) {
    const ref = issueRefKey(url) ?? url;
    if (skippedUrls.has(url) || skippedRefs.has(ref) || !ISSUE_URL_PATTERN.test(url)) continue;
    const parsed = parseGitHubUrl(url);
    skippedUrls.add(url);
    skippedRefs.add(ref);
    skippedIssues.push({
      url,
      repo: parsed ? `${parsed.owner}/${parsed.repo}` : '',
      number: parsed?.number ?? 0,
      title: '',
      skippedAt: dismissedAt,
      reason: 'dismissed',
      // A dismissal is a manual decision: never let scout's TTL cull age it out.
      permanent: true,
    });
  }

  // Issues under a live implementation claim (#1856) are skipped the way
  // issues with a linked PR are: a session is already building the fix, here
  // or on another machine. Only live claims are forwarded, so the issue comes
  // back once the claim is released or expires. `pr` claims sit on PR URLs,
  // which scout cannot surface.
  const liveClaims = activeWorkClaims(state.workClaims ?? []);
  for (const claim of liveClaims) {
    if (claim.kind !== 'implementation' || skippedUrls.has(claim.url) || !ISSUE_URL_PATTERN.test(claim.url)) continue;
    const parsed = parseGitHubUrl(claim.url);
    skippedUrls.add(claim.url);
    skippedIssues.push({
      url: claim.url,
      repo: parsed ? `${parsed.owner}/${parsed.repo}` : '',
      number: parsed?.number ?? 0,
      title: '',
      skippedAt: claim.startedAt,
      reason: `implementation in progress (session ${claim.session})`,
      permanent: true,
    });
  }

  // Caller-supplied exclusions (`search --exclude-file`). A scheduled search
  // run with --no-record keeps its own seen list; passing it here makes scout
  // skip those issues before vetting, where discarding them from the results
  // afterwards would hand back the same top-ranked issues every run.
  const excludedAt = new Date().toISOString();
  for (const url of excludeUrls) {
    if (skippedUrls.has(url) || !ISSUE_URL_PATTERN.test(url)) continue;
    const parsed = parseGitHubUrl(url);
    skippedUrls.add(url);
    skippedIssues.push({
      url,
      repo: parsed ? `${parsed.owner}/${parsed.repo}` : '',
      number: parsed?.number ?? 0,
      title: '',
      skippedAt: excludedAt,
      reason: 'excluded by caller',
      permanent: true,
    });
  }

  // Strategy-derived personalization (#1464). `computeStrategy` returns null
  // below the merged-PR floor — empty lists then read as "no bias" on scout's
  // side. Baking the bias into the preferences (rather than only per-call
  // search options, #1244) makes every scout surface share it: `search()`
  // falls back to these when no per-call override is passed, and `features()`
  // exposes no per-call bias knobs at all (scout 1.1.0 accepts only
  // count/anchorThreshold/splitRatio/broad), so preferences are the only
  // channel by which bias can reach the features path.
  const strategy = computeStrategy(state);

  // Repos at the per-repo open-PR cap (core/repo-cap.ts) are excluded like
  // excludeRepos, so they use no result slots or rotation entries in search
  // and features, and are dropped from the affinity bias.
  const cappedRepos = reposAtCap(state);
  const cappedSet = new Set(cappedRepos.map((r) => r.toLowerCase()));

  return {
    version: 1,
    // Scout 1.8.1 made this required on the inferred ScoutState type. Scout
    // does not schema-parse a provided initialState, so pass its current
    // revision (1) explicitly: that marks the state as already migrated.
    stateRevision: 1,
    preferences: {
      githubUsername: config.githubUsername,
      languages: config.languages,
      labels: config.labels,
      // Stored values a newer release added are not passed on (#2005).
      scope: config.scope?.filter((s) => isKnownValue(IssueScopeSchema.options, s)),
      excludeRepos: [...config.excludeRepos, ...cappedRepos],
      excludeOrgs: config.excludeOrgs ?? [],
      preferredOrgs: config.preferredOrgs ?? [],
      // The blocklist plus every `banned` policy the user confirmed (#1953).
      // Bans vet read from the docs alone stay searchable; vet still says skip.
      aiPolicyBlocklist: bannedRepos(state),
      projectCategories: (config.projectCategories ?? []).filter((c) => isKnownValue(ProjectCategorySchema.options, c)),
      minStars: config.minStars,
      maxIssueAgeDays: config.maxIssueAgeDays,
      includeDocIssues: config.includeDocIssues,
      minRepoScoreThreshold: config.minRepoScoreThreshold,
      // No inter-phase or broad-phase cooldown. Scout's broad phase runs on
      // GraphQL now (its schema default for broadPhaseDelayMs is 0), and the
      // 30s/90s pins formerly here cost ~2 minutes per search. Both must be
      // passed explicitly: scout does not schema-parse a provided initialState,
      // so an omitted field falls through to its hard-coded 30s/90s fallbacks.
      // OSS_AUTOPILOT_SCOUT_{INTER,BROAD}_PHASE_DELAY_MS (search.ts) override
      // per call for hosts that need spacing.
      interPhaseDelayMs: 0,
      broadPhaseDelayMs: 0,
      skipBroadWhenSufficientResults: config.skipBroadWhenSufficientResults,
      complexIssues: config.complexIssues === 'warm' ? 'warm' : 'off',
      persistence: config.persistence === 'gist' ? 'gist' : 'local',
      slmTriageModel: config.slmTriageModel,
      slmTriageHost: config.slmTriageHost,
      // Scout 0.9.0 made these required on `ScoutPreferences` (their schema
      // ZodDefaults still apply at parse time, but the inferred TS type now
      // demands the fields). We pass scout's documented defaults here so
      // autopilot doesn't have to introduce a new pair of user-visible
      // settings just to satisfy the type. The features CLI command
      // (#runFeatures) accepts per-call `--anchor-threshold` and
      // `--split-ratio` flags for overrides.
      featuresAnchorThreshold: 3,
      featuresSplitRatio: 0.6,
      // Personalization-bias prefs (scout #1244 / #168 / #1464).
      // preferLanguages/preferRepos mirror the strategy derivation the search
      // command uses per-call; avoidRepos/boostIssueTypes are user settings
      // (config-registry keys); diversityRatio matches the search policy.
      preferLanguages: strategy?.recommendations.languages ?? [],
      preferRepos: (strategy?.recommendations.repos ?? []).filter((r) => !cappedSet.has(r.toLowerCase())),
      diversityRatio: SEARCH_DIVERSITY_RATIO,
      avoidRepos: config.avoidRepos ?? [],
      boostIssueTypes: config.boostIssueTypes ?? [],
    },
    // CONTRACT (#1458): repoScores is passed BY REFERENCE, not copied. Scout's
    // updateRepoScore mutates entries of this shared object in place, so scout
    // calls that touch scores (e.g. search's hasActiveMaintainers feedback,
    // scout #167) write straight into the in-memory AgentState. Those writes
    // reach disk only if a later StateManager mutation triggers a save —
    // scout's own checkpoint() persists nothing under persistence:'provided'.
    // Nothing may RELY on this alias for persistence: daily's former Phase 3.5
    // did, and was deleted in #1458 (its record* calls were also dedup no-ops
    // against the ledger Phase 3 had just written; see
    // scout-bridge.repo-scores.test.ts for the pinning tests). Also note scout
    // recalculates `score` with its own formula (linear merge bonus, no
    // recency term), which differs from autopilot's repo-score-manager
    // formula; daily Phase 2 recomputes every repo it touches with the
    // autopilot formula each run, so the persisted history scores reflect
    // autopilot's model. Expired low scores are the exception: see
    // ignoreExpiredLowScores.
    repoScores: state.repoScores,
    // Scout #117 added tombstones (deletion records for gist merge). Autopilot
    // synthesizes a fresh ScoutState per operation and tracks no deletions, so
    // an empty list is correct here.
    tombstones: [],
    starredRepos: config.starredRepos,
    starredReposLastFetched: config.starredReposLastFetched,
    mergedPRs: (state.mergedPRs ?? []).map((pr) => ({
      url: pr.url,
      title: pr.title,
      mergedAt: pr.mergedAt,
    })),
    closedPRs: (state.closedPRs ?? []).map((pr) => ({
      url: pr.url,
      title: pr.title,
      closedAt: pr.closedAt,
    })),
    // Map ephemeral openPRs (regenerated each daily run) from the last digest
    // so oss-scout's Phase 0 also searches repos with active-but-unmerged PRs.
    openPRs: (state.lastDigest?.openPRs ?? []).map((pr: { url: string; title: string; createdAt: string }) => ({
      url: pr.url,
      title: pr.title,
      openedAt: pr.createdAt,
    })),
    // Seen-set for result rotation (#1528). Scout's search() excludes issues
    // whose lastSeenAt is within its rotation TTL, so consecutive searches
    // surface fresh candidates instead of the same set. Autopilot runs scout
    // in persistence:'provided', so this durable AgentState-backed list is what
    // makes the rotation survive between separate /oss invocations. Only
    // issueUrl + lastSeenAt drive the exclusion; the remaining SavedCandidate
    // fields are unused by rotation and filled with neutral placeholders.
    savedResults: (state.searchSeen ?? []).map((s) => ({
      issueUrl: s.url,
      repo: '',
      number: 0,
      title: '',
      labels: [],
      recommendation: 'skip' as const,
      viabilityScore: 0,
      searchPriority: 'normal' as const,
      firstSeenAt: s.lastSeenAt,
      lastSeenAt: s.lastSeenAt,
      lastScore: 0,
    })),
    skippedIssues,
    lastRunAt: state.lastRunAt,
    // Scout's rotation cursors (#1630): the broad-phase language cursor, the
    // capped phases' repo windows, and the round-robin strategy cursor. Scout
    // advances them in its own state after a search; under
    // persistence:'provided' that write is discarded with the process, so
    // search.ts copies it back into AgentState and it is fed in from there.
    // The schema defaults (all offsets 0) apply until the first search.
    searchRotation: state.searchRotation ?? SearchRotationSchema.parse({}),
  };
}

/**
 * Create an OssScout instance backed by the current AgentState.
 * Uses 'provided' persistence so scout reads from oss-autopilot's state.
 *
 * @param diagnostics - Optional collector for degradation signals (#1448),
 *   forwarded to {@link buildScoutState}.
 * @param excludeUrls - Issue URLs to leave out, forwarded to {@link buildScoutState}.
 */
export async function createAutopilotScout(
  diagnostics?: ScoutBridgeDiagnostics,
  excludeUrls?: readonly string[],
): Promise<OssScout> {
  const token = requireGitHubToken();
  const scout = await createScout({
    githubToken: token,
    persistence: 'provided',
    initialState: buildScoutState(diagnostics, excludeUrls),
  });
  ignoreExpiredLowScores(scout);
  return scout;
}

/**
 * Scout hides a repo with a low score and has no expiry of its own, so report
 * an expired low score to it as no score (#2252). Only the lookup changes: the
 * shared record keeps its merge and close counts, which scout reads elsewhere.
 * Scout's score feedback is skipped for these repos, because it stamps the
 * record as just evaluated and one search would hide the repo for 30 more days.
 */
function ignoreExpiredLowScores(scout: OssScout): void {
  const expired = getExpiredLowScoringRepos(getStateManager().getState());
  if (expired.size === 0) return;
  const getRepoScore = scout.getRepoScore.bind(scout);
  const updateRepoScore = scout.updateRepoScore.bind(scout);
  scout.getRepoScore = (repo) => (expired.has(repo) ? null : getRepoScore(repo));
  scout.updateRepoScore = (repo, update) => {
    if (!expired.has(repo)) updateRepoScore(repo, update);
  };
}
