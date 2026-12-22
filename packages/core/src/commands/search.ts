/**
 * Search command
 * Searches for new issues to work on via @oss-scout/core
 */

import * as fs from 'node:fs';
import {
  adaptScoutLinkedPR,
  buildCandidateLinkedPR,
  createAutopilotScout,
  SEARCH_DIVERSITY_RATIO,
  type ScoutBridgeDiagnostics,
} from './scout-bridge.js';
import { SearchStrategySchema, type SearchStrategy } from '@oss-scout/core';
import { classifyLinkedPR, getStateManager, maybeCheckpoint } from '../core/index.js';
import { ValidationError, errorMessage } from '../core/errors.js';
import { isSaveFailure } from '../core/state-persistence.js';
import { type SearchOutput } from '../formatters/json.js';
import { gradeFromCandidate, reconcileRecommendation } from '../core/issue-grading.js';
import { computeStrategy } from '../core/strategy.js';
import { refreshStarredReposIfStale } from '../core/starred-repos.js';
import { debug, warn } from '../core/logger.js';
import { reposAtCap as findReposAtCap } from '../core/repo-cap.js';
import { policyField, storedBans, storedPolicy } from '../core/repo-policy.js';
import { SCOUT_ROTATION_TTL_DAYS, SEARCH_SEEN_RETENTION_DAYS } from '../core/state-prune.js';

export { type SearchOutput } from '../formatters/json.js';

const MODULE = 'search';

/**
 * Hard cap on issue-search result count. Shared between CLI (`cli-registry.ts`),
 * MCP tool (`tools.ts`), and MCP prompt (`prompts.ts`) so a future adjustment
 * lands in one place instead of three (#1002).
 */
export const MAX_SEARCH_RESULTS = 100;

/**
 * Default issue-search result count when no count is passed (#1571). Sized to
 * leave headroom past scout's affinity phases (merged-PR + starred), which can
 * fill a small cap on their own and starve the broad/maintained phases via the
 * `allCandidates.length < maxResults` gate. Shared between CLI
 * (`cli-registry.ts`), MCP tool (`tools.ts`), and MCP prompt (`prompts.ts`).
 */
export const DEFAULT_SEARCH_RESULTS = 15;

/**
 * Diversity-counterweight ratio (#1244). Moved to `scout-bridge.ts` in #1464
 * (it is now also baked into the bridge-built `ScoutPreferences`); re-exported
 * here so existing importers keep working.
 */
export { SEARCH_DIVERSITY_RATIO } from './scout-bridge.js';

interface SearchOptions {
  maxResults: number;
  /**
   * Restrict discovery to specific scout phases (#1244 selector surface).
   * Undefined lets scout rotate through all of them, one strategy per search.
   * Passed straight through to `scout.search`.
   */
  strategies?: SearchStrategy[];
  /**
   * Run every enabled strategy in this one search instead of one per search in
   * rotation. More API calls (scout's budget tracker paces them), so it suits
   * an interactive search rather than a scheduled one.
   */
  full?: boolean;
  /**
   * Persist the seen-set and rotation cursor (default true). A headless search
   * on a second machine that shares the Gist state must pass false: otherwise
   * every issue it surfaces is hidden from the user's interactive searches for
   * the seen-set TTL. With false nothing is checkpointed, so the rotation
   * cursor does not advance either; pair it with `full`.
   */
  record?: boolean;
  /**
   * Issue URLs to leave out of this search (`--exclude-file`). Scout skips
   * them before vetting, so they use no vetting or result slots. Matching is
   * exact, against the URL as search prints it.
   */
  excludeUrls?: string[];
}

/**
 * Read the issue URLs out of an `--exclude-file`. The file can be any text
 * (one URL per line, or lines like `2026-11-01 <url>`); every GitHub issue URL
 * in it is used, each once.
 *
 * @throws {Error} If the file cannot be read. A silent miss would resurface
 *   everything the caller meant to exclude.
 */
export function readExcludeFile(path: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read --exclude-file "${path}": ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  const urls = [...new Set(text.match(/https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+/g) ?? [])];
  // An empty file is a fresh seen list. Text with no URL in it is more likely
  // the wrong file or the wrong format, and would otherwise exclude nothing
  // without a word.
  if (urls.length === 0 && text.trim() !== '') {
    warn(MODULE, `--exclude-file "${path}" has content but no GitHub issue URLs; nothing is excluded`);
  }
  return urls;
}

/**
 * Parse and validate a comma-separated `--strategy` value into scout strategies.
 *
 * Mirrors oss-scout's own CLI validation so an unknown token fails fast with a
 * clear message instead of silently running all phases. Returns `undefined`
 * for an absent/empty value so scout falls back to its default rotation.
 *
 * @throws {ValidationError} If any token is not a valid scout strategy.
 */
export function parseSearchStrategies(raw: string | undefined): SearchStrategy[] | undefined {
  if (raw === undefined) return undefined;
  const tokens = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) return undefined;
  const strategies: SearchStrategy[] = [];
  for (const token of tokens) {
    const parsed = SearchStrategySchema.safeParse(token);
    if (!parsed.success) {
      throw new ValidationError(
        `Unknown search strategy "${token}". Valid strategies: merged, orgs, starred, broad, maintained, all`,
      );
    }
    strategies.push(parsed.data);
  }
  return strategies;
}

/**
 * Search GitHub for contributable issues using multi-phase discovery.
 *
 * @param options - Search configuration
 * @param options.maxResults - Maximum number of candidates to return
 * @returns Search results with scored candidates and exclusion lists
 * @throws {ConfigurationError} If no GitHub token is available
 *
 * @example
 * ```typescript
 * import { runSearch } from '@oss-autopilot/core/commands';
 *
 * const results = await runSearch({ maxResults: 10 });
 * for (const c of results.candidates) {
 *   console.log(`${c.issue.repo}#${c.issue.number} — ${c.viabilityScore}/100`);
 * }
 * ```
 */
/**
 * Coerce scout's raw `viabilityScore` into a trustworthy 0–100 number.
 * Scout is supposed to emit a finite integer in range, but out-of-contract
 * values (NaN, Infinity, negative, >100, non-number) would otherwise flow
 * straight through to consumers. Defend at the boundary — see #1043.
 */
function sanitizeViabilityScore(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 100) {
    warn(MODULE, `Ignoring out-of-contract viabilityScore from scout: ${JSON.stringify(raw)}`);
    return 0;
  }
  return raw;
}

/**
 * Read a non-negative integer scout-delay override from an env var.
 *
 * Scout can space its multi-phase `/search/issues` calls with an inter-phase
 * delay and a broad-phase delay to stay under GitHub's secondary rate limit.
 * `buildScoutState` sets both to 0 (the broad phase runs on GraphQL now), so
 * these env vars are the knob for hosts that still need spacing, including
 * the live-API e2e suite (`search.e2e.test.ts`, nightly only, see #1452),
 * which restores a modest gap on shared CI runner IPs.
 *
 * Returns `undefined` when the var is unset/empty or not a parseable
 * non-negative integer, so scout falls back to its preference value and
 * production behavior is unchanged.
 */
function readScoutDelayOverride(envVar: string): number | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === '') {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    warn(MODULE, `Ignoring invalid ${envVar}="${raw}" (expected a non-negative integer); using scout's default delay`);
    return undefined;
  }
  return parsed;
}

// Retention for the search seen-set (#1528) lives with the persist-time prune.
export { SEARCH_SEEN_RETENTION_DAYS } from '../core/state-prune.js';

/**
 * Record the issues surfaced by a search into the durable seen-set (#1528) so
 * the next search rotates past them, and cull entries older than
 * {@link SEARCH_SEEN_RETENTION_DAYS}. Re-surfacing an issue refreshes its
 * timestamp. No-op-safe: an empty `surfacedUrls` still culls stale entries.
 */
export function recordSearchSeen(stateManager: ReturnType<typeof getStateManager>, surfacedUrls: string[]): void {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const cutoff = now - SEARCH_SEEN_RETENTION_DAYS * 24 * 60 * 60 * 1000;

  const byUrl = new Map(stateManager.getSearchSeen().map((e) => [e.url, e]));
  for (const url of surfacedUrls) {
    byUrl.set(url, { url, lastSeenAt: nowIso });
  }

  const next = [...byUrl.values()].filter((e) => {
    const seen = Date.parse(e.lastSeenAt);
    return Number.isNaN(seen) ? false : seen >= cutoff;
  });
  stateManager.setSearchSeen(next);
}

type Scout = Awaited<ReturnType<typeof createAutopilotScout>>;
type ScoutSearchOptions = NonNullable<Parameters<Scout['search']>[0]>;
type ScoutSearchResult = Awaited<ReturnType<Scout['search']>>;

/**
 * Scout's "no phase found a candidate" error. Scout does not export its
 * ValidationError; the strategies it ran are attached to this throw only.
 */
function isNoCandidatesError(error: unknown): error is Error & { strategiesUsed: unknown[] } {
  const { name, strategiesUsed } = (error ?? {}) as { name?: unknown; strategiesUsed?: unknown };
  return name === 'ValidationError' && Array.isArray(strategiesUsed);
}

/**
 * Scout's message has one entry per failed phase, each after a full stop:
 * `Phase 2 (general): ...` or `Orgs phase (preferred orgs): ...`.
 */
const FAILED_PHASE = /\. (?:Phase \d|Orgs phase) \([^)]+\): /g;

/**
 * Run scout's search, with a search that found nothing as an empty result plus
 * scout's message (#2139). Scout has already advanced its rotation when it
 * throws, so the caller must still save it or the next search repeats this one.
 * When every phase in `strategiesUsed` reports a failure, or none ran, the
 * error is rethrown so the caller saves nothing and a retry covers the same
 * slice. Scout returns, not throws, when it blames rate limits.
 */
async function searchScout(
  scout: Scout,
  options: ScoutSearchOptions,
): Promise<{ result: ScoutSearchResult; noResultsMessage?: string }> {
  try {
    return { result: await scout.search(options) };
  } catch (error) {
    if (!isNoCandidatesError(error)) throw error;
    const failedPhases = error.message.match(FAILED_PHASE)?.length ?? 0;
    if (failedPhases >= error.strategiesUsed.length) throw error;
    const { excludeRepos, aiPolicyBlocklist } = scout.getState().preferences;
    return {
      result: { aiPolicyBlocklist, candidates: [], excludedRepos: excludeRepos, strategiesUsed: [] },
      noResultsMessage: error.message,
    };
  }
}

export async function runSearch(options: SearchOptions): Promise<SearchOutput> {
  // Collect bridge-level degradation signals (#1448): an unreadable skip file
  // means scout searched with an empty skip list, so explicitly-skipped
  // issues may resurface — the envelope must say so, not just stderr.
  const bridgeDiagnostics: ScoutBridgeDiagnostics = {};
  const stateManager = getStateManager();

  // Populate the starred-repo cache before the scout is created. Scout's
  // discovery runs a starred-repo search phase, but it only fires when
  // config.starredRepos is non-empty, and createAutopilotScout snapshots that
  // config into the ScoutState. Without this refresh the starred phase is a
  // silent no-op and discovery recycles the merged-PR repos every run. Fails
  // soft, so a GitHub hiccup never blocks the search.
  await refreshStarredReposIfStale(stateManager);

  const scout = await createAutopilotScout(bridgeDiagnostics, options.excludeUrls);

  // Derive personalization from local history (#1244). `computeStrategy`
  // returns null below the merged-PR floor — in that case we pass nothing
  // and scout falls back to the bridge-built preferences, which derive the
  // same values from the same state (#1464), so the sort is identical either
  // way. The explicit per-call pass is kept for self-documentation. Once
  // strategy data is available, scout boosts language/repo matches into a
  // separate sort tier (still no filtering). avoidRepos/boostIssueTypes are
  // not passed per-call: scout reads them from the bridge-built preferences.
  const strategy = computeStrategy(stateManager.getState());
  const preferLanguages = strategy?.recommendations.languages ?? undefined;
  // Repos at the per-repo open-PR cap are excluded inside scout (scout-bridge)
  // so they use no result slots; keep the per-call bias from pulling them back.
  const reposAtCap = findReposAtCap(stateManager.getState());
  const cappedSet = new Set(reposAtCap.map((r) => r.toLowerCase()));
  const preferRepos = strategy?.recommendations.repos?.filter((r) => !cappedSet.has(r.toLowerCase()));
  if (preferLanguages?.length || preferRepos?.length) {
    debug(
      MODULE,
      `Applying strategy bias to search: preferLanguages=${JSON.stringify(preferLanguages ?? [])}, preferRepos=${JSON.stringify(preferRepos ?? [])}`,
    );
  }

  // Per-call delay override (#1452). Unset in normal use → undefined → scout
  // uses the bridge preferences (0/0, see buildScoutState).
  const interPhaseDelayMs = readScoutDelayOverride('OSS_AUTOPILOT_SCOUT_INTER_PHASE_DELAY_MS');
  const broadPhaseDelayMs = readScoutDelayOverride('OSS_AUTOPILOT_SCOUT_BROAD_PHASE_DELAY_MS');

  const { result, noResultsMessage } = await searchScout(scout, {
    maxResults: options.maxResults,
    ...(options.strategies && { strategies: options.strategies }),
    ...(options.full && { full: true }),
    preferLanguages,
    preferRepos,
    diversityRatio: SEARCH_DIVERSITY_RATIO,
    // Pinned so searchSeen's retention (state-prune.ts) always outlives it.
    recentlySurfacedTtlDays: SCOUT_ROTATION_TTL_DAYS,
    ...(interPhaseDelayMs !== undefined && { interPhaseDelayMs }),
    ...(broadPhaseDelayMs !== undefined && { broadPhaseDelayMs }),
  });

  // Record everything scout surfaced this round into the durable seen-set so
  // the next search rotates past it (#1528). Done before the own-PR filter so
  // hidden-but-surfaced issues also rotate out. Persists to AgentState.
  let gistSyncWarning: string | null = null;
  let seenRecordError: string | undefined;
  if (options.record !== false) {
    const record = (): void => {
      recordSearchSeen(
        stateManager,
        result.candidates.map((c) => c.issue.url),
      );
      // Scout advanced its broad-phase language cursor in its own (provided,
      // non-persisted) state; copy it back so the next run starts from the next
      // language slice instead of offset 0 every time (#1630).
      stateManager.setSearchRotation(scout.getState().searchRotation);
    };
    try {
      // The search took a while: a `dismiss` run meanwhile has written state,
      // and saving over the copy loaded before the search would fail (#2200).
      stateManager.reloadIfChanged();
      // One save for both writes, so a failure leaves neither half behind.
      stateManager.batch(record);
    } catch (error) {
      // The candidates cost API quota; a lost seen-set only repeats them next
      // time. Only a failure of the save itself is kept quiet this way.
      if (!isSaveFailure(error)) throw error;
      seenRecordError = `Could not save the surfaced issues and the rotation cursor, so the next search may show these issues again: ${errorMessage(error)}`;
      warn(MODULE, seenRecordError);
    }
    // In Gist mode setSearchSeen only writes the local cache; without a
    // checkpoint the seen-set never reaches the Gist and the next startup's
    // Gist refetch overwrites the cache with the empty remote copy (#1629).
    if (seenRecordError === undefined) gistSyncWarning = await maybeCheckpoint(stateManager, MODULE, record);
  }

  // #1354: never surface issues the user already has an open PR for. Uses
  // scout's structured linked-PR metadata when present; candidates without it
  // pass through (the issue-scout agent re-checks via verify-issue anyway).
  // Empty login means "can't prove any PR is the user's own" — nothing hidden.
  const userLogin = stateManager.getState().config?.githubUsername ?? '';
  if (userLogin === '') {
    warn(MODULE, 'githubUsername not configured — the own-PR filter (#1354) cannot run; hiddenOwnPRCount will be 0');
  }
  const visibleCandidates = result.candidates.filter(
    (c) => classifyLinkedPR({ linkedPR: adaptScoutLinkedPR(c.vettingResult?.linkedPR), userLogin }) !== 'user_open',
  );
  const hiddenOwnPRCount = result.candidates.length - visibleCandidates.length;
  if (hiddenOwnPRCount > 0) {
    debug(MODULE, `Hid ${hiddenOwnPRCount} candidate(s) with the user's own open PR (#1354)`);
  }

  const searchOutput: SearchOutput = {
    candidates: visibleCandidates.map((c) => {
      const repoScoreRecord = stateManager.getRepoScore(c.issue.repo);
      // Grade from the health scout fetched while vetting this candidate
      // (#332). Search used to pass a `checkFailed` sentinel and grade from
      // the user's own history alone, so every repo without a merged PR of
      // ours scored the bottom band regardless of how healthy it was, and a
      // grade-1 "approve" looked like a contradiction. `repoScore` is still
      // the cached HISTORY score (#1465); `vet` re-grades with fresh health.
      // Scout always supplies health; the fallback only serves bare fixtures.
      const grade = gradeFromCandidate({
        repo: c.issue.repo,
        projectHealth: c.projectHealth ?? {
          repo: c.issue.repo,
          checkFailed: true,
          failureReason: 'health not supplied by the caller',
        },
        getRepoScore: (repo) => {
          const score = stateManager.getRepoScore(repo);
          return score
            ? {
                mergedPRCount: score.mergedPRCount,
                closedWithoutMergeCount: score.closedWithoutMergeCount,
                avgResponseDays: score.avgResponseDays ?? null,
              }
            : undefined;
        },
      });
      const linkedPR = buildCandidateLinkedPR(c.vettingResult?.linkedPR);
      return {
        issue: {
          repo: c.issue.repo,
          repoUrl: `https://github.com/${c.issue.repo}`,
          number: c.issue.number,
          title: c.issue.title,
          url: c.issue.url,
          labels: c.issue.labels,
        },
        recommendation: reconcileRecommendation(c.recommendation, grade),
        reasonsToApprove: c.reasonsToApprove,
        reasonsToSkip: c.reasonsToSkip,
        searchPriority: c.searchPriority,
        ...(c.complexityUnlocked && { complexityUnlocked: true as const }),
        viabilityScore: sanitizeViabilityScore(c.viabilityScore),
        grade,
        repoScore: repoScoreRecord
          ? {
              score: repoScoreRecord.score,
              mergedPRCount: repoScoreRecord.mergedPRCount,
              closedWithoutMergeCount: repoScoreRecord.closedWithoutMergeCount,
              isResponsive: repoScoreRecord.signals?.isResponsive ?? false,
              lastMergedAt: repoScoreRecord.lastMergedAt,
            }
          : undefined,
        ...(linkedPR && { linkedPR }),
        // Scout 1.0 folded the boostScore/boostReasons/diversitySlot trio into a
        // single `personalization` field (#158). Derive the flat output fields
        // from it so this command's JSON shape is unchanged.
        ...(c.personalization?.kind === 'boosted' && { boostScore: c.personalization.score }),
        ...(c.personalization?.kind === 'boosted' &&
          c.personalization.reasons.length > 0 && { boostReasons: c.personalization.reasons }),
        ...(c.personalization?.kind === 'diversity' && { diversitySlot: true }),
        ...policyField(storedPolicy(stateManager.getState(), c.issue.repo)),
      };
    }),
    excludedRepos: result.excludedRepos,
    aiPolicyBlocklist: result.aiPolicyBlocklist,
    hiddenOwnPRCount,
    reposAtCap,
  };
  if (gistSyncWarning) {
    searchOutput.gistSyncWarning = gistSyncWarning;
  }
  if (seenRecordError !== undefined) {
    searchOutput.seenRecordError = seenRecordError;
  }
  // Unreviewed bans stay searchable (#1953); list them so the agent sees them.
  const policyBannedRepos = storedBans(stateManager.getState());
  if (policyBannedRepos.length > 0) {
    searchOutput.policyBannedRepos = policyBannedRepos;
  }
  if (result.rateLimitWarning) {
    searchOutput.rateLimitWarning = result.rateLimitWarning;
  }
  if (noResultsMessage) {
    searchOutput.noResultsMessage = noResultsMessage;
  }
  if (bridgeDiagnostics.skipListUnavailable) {
    searchOutput.skipListUnavailable = true;
  }
  return searchOutput;
}
