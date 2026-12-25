/**
 * Repository scoring logic for the OSS Contribution Agent.
 * Functions that operate on AgentState for scoring, querying,
 * and computing aggregate statistics. Mutation functions modify
 * the passed state object in place; query functions are pure.
 *
 * **User-facing reference:** `docs/repo-scores.md` — plain-language
 * explanation of the formula and what a given score means.
 */

import { AgentState, FetchedPRStatus, RepoScore, RepoScoreUpdate, StoredMergedPR, StoredClosedPR } from './types.js';
import { debug, warn } from './logger.js';
import { parseGitHubUrl, isUntrackedOrg } from './urls.js';
import { isShelvedForDisplay } from './shelving.js';
import { sumOutcomes } from './stats.js';
import { effectiveStatus } from './strategy.js';

const MODULE = 'scoring';

// ── Scoring constants (#1054) ─────────────────────────────────────────
// Previously inlined as magic numbers in `calculateScore`. Extracted with
// rationale comments so the formula is auditable without source spelunking.
// Changing any of these is a behavior change — update docs/repo-scores.md
// and the tests below in lockstep.

/** Starting point before any signals are applied. Deliberately optimistic so first-time repos aren't punished. */
const BASE_SCORE = 5;

/** Logarithmic merge bonus: 1 merge→+2, 2→+3, 3→+4, 4+→+5. Log instead of linear so a 20th merge doesn't dominate. */
const MERGE_BONUS_COEFFICIENT = 2;
const MERGE_BONUS_CAP = 5;

/** −1 per closed-without-merge PR, capped so a few rejections don't zero out an otherwise-healthy repo. */
const CLOSED_PENALTY_CAP = 3;

/** Repos whose most-recent merge is within this window get a +1 freshness bonus. */
const RECENCY_WINDOW_DAYS = 90;
const RECENCY_BONUS = 1;

/** +1 when the repo's signals say maintainers respond to PRs (per-PR computed; see issue-grading.ts). */
const RESPONSIVENESS_BONUS = 1;

/** −2 when hostile maintainer comments have been detected (e.g., explicit rejection of PRs without review). */
const HOSTILITY_PENALTY = 2;

/** Final clamp — scores always land in this inclusive range. */
const SCORE_MIN = 1;
const SCORE_MAX = 10;

/** A low score older than this no longer hides its repo from search (#487, #2252). */
const SCORE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Create a default repo score for a new repository.
 */
function createDefaultRepoScore(repo: string): RepoScore {
  return {
    repo,
    score: BASE_SCORE,
    mergedPRCount: 0,
    closedWithoutMergeCount: 0,
    avgResponseDays: null,
    lastEvaluatedAt: new Date().toISOString(),
    signals: {
      hasActiveMaintainers: true, // Assume positive by default
      isResponsive: false,
      hasHostileComments: false,
    },
  };
}

/**
 * Calculate a 1–10 score for a repo based on the user's PR history and the
 * repo's maintainer-health signals.
 *
 * Formula (all constants named above with rationale):
 *   BASE_SCORE
 *     + min(round(log2(merged + 1) * MERGE_BONUS_COEFFICIENT), MERGE_BONUS_CAP)
 *     − min(closedWithoutMergeCount, CLOSED_PENALTY_CAP)
 *     + (lastMergedAt within RECENCY_WINDOW_DAYS ? RECENCY_BONUS : 0)
 *     + (isResponsive ? RESPONSIVENESS_BONUS : 0)
 *     − (hasHostileComments ? HOSTILITY_PENALTY : 0)
 *   clamped to [SCORE_MIN, SCORE_MAX].
 *
 * See `docs/repo-scores.md` for user-facing intent and what a given
 * score means in practice.
 */
export function calculateScore(repoScore: RepoScore): number {
  let score = BASE_SCORE;

  if (repoScore.mergedPRCount > 0) {
    const mergedBonus = Math.min(
      Math.round(Math.log2(repoScore.mergedPRCount + 1) * MERGE_BONUS_COEFFICIENT),
      MERGE_BONUS_CAP,
    );
    score += mergedBonus;
  }

  score -= Math.min(repoScore.closedWithoutMergeCount, CLOSED_PENALTY_CAP);

  if (repoScore.lastMergedAt) {
    const lastMergedDate = new Date(repoScore.lastMergedAt);
    if (isNaN(lastMergedDate.getTime())) {
      warn(
        MODULE,
        `Invalid lastMergedAt date for ${repoScore.repo}: "${repoScore.lastMergedAt}". Skipping recency bonus.`,
      );
    } else {
      const msPerDay = 1000 * 60 * 60 * 24;
      const daysSince = Math.floor((Date.now() - lastMergedDate.getTime()) / msPerDay);
      if (daysSince <= RECENCY_WINDOW_DAYS) {
        score += RECENCY_BONUS;
      }
    }
  }

  if (repoScore.signals.isResponsive) {
    score += RESPONSIVENESS_BONUS;
  }

  if (repoScore.signals.hasHostileComments) {
    score -= HOSTILITY_PENALTY;
  }

  return Math.max(SCORE_MIN, Math.min(SCORE_MAX, score));
}

/**
 * Get the score record for a repository.
 */
export function getRepoScore(state: Readonly<AgentState>, repo: string): Readonly<RepoScore> | undefined {
  return state.repoScores[repo];
}

/**
 * The outcome evidence behind a score, as a comparable string: exactly the
 * fields {@link calculateScore} reads. Anything else (stars, language,
 * `avgResponseDays`, which grows daily while a PR waits) would re-evaluate a
 * repo whose score rests on the same evidence, so it never expired (#2141).
 */
function outcomeFingerprint(rs: RepoScore): string {
  return JSON.stringify([
    rs.mergedPRCount,
    rs.closedWithoutMergeCount,
    rs.lastMergedAt ?? null,
    rs.signals.isResponsive,
    rs.signals.hasHostileComments,
  ]);
}

/**
 * Update a repository's score with partial updates. If the repo has no existing score,
 * a default score record is created first (base score 5). After applying updates, the
 * numeric score is recalculated.
 */
export function updateRepoScore(state: AgentState, repo: string, updates: RepoScoreUpdate): void {
  const isNew = !state.repoScores[repo];
  if (isNew) {
    state.repoScores[repo] = createDefaultRepoScore(repo);
  }

  const repoScore = state.repoScores[repo];

  // The fields the score is computed from. `lastEvaluatedAt` moves only when
  // one of them actually changes value: isScoreExpired uses it to expire a
  // low score after 30 days (#487), and daily calls this for every known repo
  // on every run (star/language refresh, re-writing the same merged counts).
  // Bumping on every touch meant the expiry could never be reached.
  const outcomeBefore = outcomeFingerprint(repoScore);

  // Apply explicit field updates (skip undefined values to preserve existing data)
  if (updates.mergedPRCount !== undefined) repoScore.mergedPRCount = updates.mergedPRCount;
  if (updates.closedWithoutMergeCount !== undefined)
    repoScore.closedWithoutMergeCount = updates.closedWithoutMergeCount;
  if (updates.avgResponseDays !== undefined) repoScore.avgResponseDays = updates.avgResponseDays;
  if (updates.lastMergedAt !== undefined) repoScore.lastMergedAt = updates.lastMergedAt;
  if (updates.stargazersCount !== undefined) repoScore.stargazersCount = updates.stargazersCount;
  if (updates.language !== undefined) repoScore.language = updates.language;
  if (updates.signals) {
    repoScore.signals = { ...repoScore.signals, ...updates.signals };
  }

  // Recalculate score
  repoScore.score = calculateScore(repoScore);
  if (isNew || outcomeFingerprint(repoScore) !== outcomeBefore) {
    repoScore.lastEvaluatedAt = new Date().toISOString();
  }

  debug(MODULE, `Updated repo score for ${repo}: ${repoScore.score}/10`);
}

/** Each repo's outcome evidence and lastEvaluatedAt, as {@link snapshotOutcomes} found them. */
export type OutcomeSnapshot = ReadonlyMap<string, { fingerprint: string; lastEvaluatedAt: string }>;

/** Record every repo's outcome evidence before a run rewrites it in several steps. */
export function snapshotOutcomes(state: Readonly<AgentState>): OutcomeSnapshot {
  const snapshot = new Map<string, { fingerprint: string; lastEvaluatedAt: string }>();
  for (const [repo, rs] of Object.entries(state.repoScores)) {
    snapshot.set(repo, { fingerprint: outcomeFingerprint(rs), lastEvaluatedAt: rs.lastEvaluatedAt });
  }
  return snapshot;
}

/**
 * Put back `lastEvaluatedAt` for every repo whose outcome evidence ends where
 * `snapshot` found it (#2045). Daily writes a repo's counts in steps (a stale
 * reset or a capped search count, then the ledger reconciliation raises it
 * back), and updateRepoScore sees each step as a change. Without this a repo
 * below minStars, or one whose PRs fall outside the count search, was
 * re-evaluated on every run and its low score never expired.
 *
 * @returns how many repos had their time put back
 */
export function restoreUnchangedEvaluations(state: AgentState, snapshot: OutcomeSnapshot): number {
  let restored = 0;
  for (const [repo, before] of snapshot) {
    const rs = state.repoScores[repo];
    if (rs && rs.lastEvaluatedAt !== before.lastEvaluatedAt && outcomeFingerprint(rs) === before.fingerprint) {
      rs.lastEvaluatedAt = before.lastEvaluatedAt;
      restored++;
    }
  }
  return restored;
}

/**
 * Get repositories where the user has at least one merged PR, sorted by merged count descending.
 */
export function getReposWithMergedPRs(state: Readonly<AgentState>): string[] {
  return Object.values(state.repoScores)
    .filter((rs) => rs.mergedPRCount > 0)
    .sort((a, b) => b.mergedPRCount - a.mergedPRCount)
    .map((rs) => rs.repo);
}

/**
 * Get repositories with a score record but no merge or closure outcomes yet
 * (typically repos with only open PRs), sorted by score descending.
 */
export function getReposWithOpenPRs(state: Readonly<AgentState>): string[] {
  return Object.values(state.repoScores)
    .filter((rs) => rs.mergedPRCount === 0 && rs.closedWithoutMergeCount === 0)
    .sort((a, b) => b.score - a.score)
    .map((rs) => rs.repo);
}

/**
 * Get repositories with a score at or above the given threshold, sorted highest first.
 */
export function getHighScoringRepos(state: Readonly<AgentState>, minScore?: number): string[] {
  const threshold = minScore ?? state.config.minRepoScoreThreshold;
  return Object.values(state.repoScores)
    .filter((rs) => rs.score >= threshold)
    .sort((a, b) => b.score - a.score)
    .map((rs) => rs.repo);
}

/** Whether the evidence behind a score is older than {@link SCORE_TTL_MS}. */
function isScoreExpired(rs: RepoScore): boolean {
  const age = Date.now() - new Date(rs.lastEvaluatedAt).getTime();
  if (!Number.isFinite(age)) {
    warn(MODULE, `Invalid lastEvaluatedAt for repo ${rs.repo}: "${rs.lastEvaluatedAt}", treating as stale`);
    return true;
  }
  return age > SCORE_TTL_MS;
}

/**
 * Get repositories with a score at or below the given threshold, sorted lowest first.
 * Expired scores are left out.
 */
export function getLowScoringRepos(state: Readonly<AgentState>, maxScore?: number): string[] {
  const threshold = maxScore ?? state.config.minRepoScoreThreshold;
  return Object.values(state.repoScores)
    .filter((rs) => rs.score <= threshold && !isScoreExpired(rs))
    .sort((a, b) => a.score - b.score)
    .map((rs) => rs.repo);
}

/** The repositories whose score is low but expired, so it must not hide them from search (#2252). */
export function getExpiredLowScoringRepos(state: Readonly<AgentState>): Set<string> {
  const low = Object.entries(state.repoScores).filter(([, rs]) => rs.score <= state.config.minRepoScoreThreshold);
  return new Set(low.filter(([, rs]) => isScoreExpired(rs)).map(([repo]) => repo));
}

/**
 * Aggregate statistics returned by {@link getStats}.
 */
export interface Stats {
  /** Total merged PRs across scored repositories (above minStars threshold). */
  mergedPRs: number;
  /** Total PRs closed without merge across scored repositories (above minStars threshold). */
  closedPRs: number;
  /**
   * Always 0. No list of active issues is kept: a claim stays stored after its PR merges.
   *
   * @deprecated Since #2253; will be removed in the next major version.
   */
  activeIssues: number;
  /**
   * Number of repositories a daily run has seen a merged PR in.
   *
   * @deprecated Since #2256; will be removed in the next major version.
   */
  trustedProjects: number;
  /** Merge success rate as a percentage string (e.g. "75.0%"). */
  mergeRate: string;
  /** Number of scored repositories (above minStars threshold). */
  totalTracked: number;
  /** PRs the last digest left waiting for the user's reply (`[Needs Response]` in `daily`); 0 before the first one. */
  needsResponse: number;
}

/**
 * Count PRs per repo from an array of stored PR records.
 * Skips entries with unparseable URLs.
 */
function countByRepo(prs: ReadonlyArray<{ url: string }>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const pr of prs) {
    const parsed = parseGitHubUrl(pr.url);
    if (!parsed) {
      warn(MODULE, `Skipping PR with unparseable URL during reconciliation: "${pr.url}"`);
      continue;
    }
    const repo = `${parsed.owner}/${parsed.repo}`;
    counts.set(repo, (counts.get(repo) ?? 0) + 1);
  }
  return counts;
}

/** Why a repository's PRs are never tracked; see {@link evictExcludedRepos}. */
type ExclusionReason = 'untracked-org' | 'private';

/** What {@link evictExcludedRepos} removed. */
export interface EvictedRepos {
  /** Ledger rows removed because their owner is in `config.untrackedOrgs`. */
  untrackedOrgRows: number;
  /** Ledger rows removed because GitHub reported their repository private. */
  privateRows: number;
  /** repoScores entries deleted, for either reason. */
  repos: number;
}

/** Running result of one {@link evictExcludedRepos} pass over the ledgers. */
interface ExcludedRows {
  /** Rows dropped, per reason. */
  counts: Record<ExclusionReason, number>;
  /** Lowercased `owner/repo` of every dropped row. */
  repoKeys: Set<string>;
}

/** The ledger rows to keep; the ones dropped are tallied in `excluded`. */
function keepTrackedRows<T extends { url: string }>(
  prs: readonly T[],
  reasonFor: (repo: string) => ExclusionReason | undefined,
  excluded: ExcludedRows,
): T[] {
  return prs.filter((pr) => {
    const parsed = parseGitHubUrl(pr.url);
    if (!parsed) return true;
    const repo = `${parsed.owner}/${parsed.repo}`.toLowerCase();
    const reason = reasonFor(repo);
    if (!reason) return true;
    excluded.counts[reason]++;
    excluded.repoKeys.add(repo);
    return false;
  });
}

/**
 * Delete the repoScores entries of excluded repositories that had ledger rows
 * or carry PR counts. Returns how many were deleted.
 */
function deleteExcludedScores(
  state: AgentState,
  reasonFor: (repo: string) => ExclusionReason | undefined,
  reposWithRows: ReadonlySet<string>,
): number {
  const doomed = Object.values(state.repoScores).filter((score) => {
    const hasPRs = score.mergedPRCount > 0 || score.closedWithoutMergeCount > 0;
    return (hasPRs || reposWithRows.has(score.repo.toLowerCase())) && reasonFor(score.repo) !== undefined;
  });
  for (const score of doomed) delete state.repoScores[score.repo];
  return doomed.length;
}

/**
 * Remove what is stored about repositories whose PRs are never tracked
 * (#1924), so they are no longer counted, shown or synced:
 *
 * - repositories in `config.untrackedOrgs` (the user's employer);
 * - repositories in `privateRepos`. The caller must pass only repositories a
 *   successful GitHub read reported `private: true` in this run. A repository
 *   that could not be read (404, network error) or whose visibility is not
 *   known is not private for this purpose: a deleted, renamed or transferred
 *   repository keeps its rows.
 *
 * Earlier versions stored both kinds through the dashboard's ledger fetch and
 * counted them in the count searches. For each such repository the merged and
 * closed ledger rows go, and so does its repoScores entry when it had ledger
 * rows or carries PR counts. An entry without either was written by issue
 * discovery, which untracked organisations do not affect, and stays; deleting
 * it would only make discovery write it again.
 *
 * Idempotent; changes nothing when there are no untracked organisations and
 * no private repositories.
 */
export function evictExcludedRepos(state: AgentState, privateRepos: Iterable<string>): EvictedRepos {
  const orgs = state.config.untrackedOrgs ?? [];
  const privateSet = new Set<string>();
  for (const repo of privateRepos) privateSet.add(repo.toLowerCase());

  const reasonFor = (repo: string): ExclusionReason | undefined => {
    if (privateSet.has(repo.toLowerCase())) return 'private';
    return isUntrackedOrg(repo.split('/', 1)[0], orgs) ? 'untracked-org' : undefined;
  };

  const excluded: ExcludedRows = { counts: { 'untracked-org': 0, private: 0 }, repoKeys: new Set() };
  const keptMerged = keepTrackedRows(state.mergedPRs ?? [], reasonFor, excluded);
  const keptClosed = keepTrackedRows(state.closedPRs ?? [], reasonFor, excluded);
  if (excluded.repoKeys.size > 0) {
    state.mergedPRs = keptMerged;
    state.closedPRs = keptClosed;
  }
  return {
    untrackedOrgRows: excluded.counts['untracked-org'],
    privateRows: excluded.counts.private,
    repos: deleteExcludedScores(state, reasonFor, excluded.repoKeys),
  };
}

/**
 * Reconcile repoScores merged/closed counts with the stored PR arrays.
 * Counts PRs per repo from the arrays and bumps repoScores counters when
 * the array count is higher (never decreases). Returns true if any updates were made.
 */
export function reconcilePRCounts(
  state: AgentState,
  mergedPRs: StoredMergedPR[],
  closedPRs: StoredClosedPR[],
): boolean {
  const mergedUpdated = reconcileField(state, countByRepo(mergedPRs), 'mergedPRCount');
  const closedUpdated = reconcileField(state, countByRepo(closedPRs), 'closedWithoutMergeCount');
  return mergedUpdated || closedUpdated;
}

/**
 * Reconcile a single counter field across all repos.
 * Returns true if any repo's counter was bumped.
 */
function reconcileField(
  state: AgentState,
  countsByRepo: Map<string, number>,
  field: 'mergedPRCount' | 'closedWithoutMergeCount',
): boolean {
  let updated = false;
  for (const [repo, arrayCount] of countsByRepo) {
    const current = state.repoScores[repo]?.[field] ?? 0;
    if (arrayCount > current) {
      debug(MODULE, `Reconciling ${repo} ${field}: ${current} → ${arrayCount}`);
      updateRepoScore(state, repo, { [field]: arrayCount });
      updated = true;
    }
  }
  return updated;
}

/**
 * Drop closed-ledger entries that are no longer closed without merge (#1923):
 * every URL in the merged ledger, plus `notClosedUrls` (PRs the caller just
 * saw open). Closed entries matching neither stay, so a closed PR that is
 * simply outside the current fetch window is kept. Matching is by exact URL,
 * the same key both ledgers deduplicate on.
 *
 * A repo's `closedWithoutMergeCount` drops to its new ledger count when it was
 * at or below the old one, i.e. when the ledger could have been what held it
 * up. A higher counter was set by daily's closed-PR search and is not touched
 * here: the next daily run overwrites it with the search count while the repo
 * is still in that search, or zeroes it and re-raises it to the ledger count
 * once the repo has left an untruncated search (resetStaleClosedCounts).
 *
 * Idempotent. Returns the number of entries removed.
 */
export function evictClosedPRs(state: AgentState, notClosedUrls: Iterable<string>): number {
  const closed = state.closedPRs ?? [];
  const merged = state.mergedPRs ?? [];
  const gone = new Set(notClosedUrls);
  for (const pr of merged) gone.add(pr.url);
  const kept = closed.filter((pr) => !gone.has(pr.url));
  if (kept.length === closed.length) return 0;

  const before = countByRepo(closed);
  const after = countByRepo(kept);
  state.closedPRs = kept;
  for (const [repo, was] of before) {
    const now = after.get(repo) ?? 0;
    const current = state.repoScores[repo]?.closedWithoutMergeCount ?? 0;
    if (current > now && current <= was) {
      debug(MODULE, `Evicting reopened/merged PRs: ${repo} closedWithoutMergeCount ${current} → ${now}`);
      updateRepoScore(state, repo, { closedWithoutMergeCount: now });
    }
  }
  return closed.length - kept.length;
}

/**
 * Detect repos that GitHub now reports under a different owner/name.
 *
 * Stored PR URLs keep whatever repo name was current when they were
 * recorded. After a transfer or rename, the search API returns the same PR
 * under the new name, so the repo is scored under both keys and counted
 * twice. A stored PR whose URL the search did not return, but whose PR
 * number and title match a search hit in another repo, suggests a transfer,
 * unless the search still returns PRs under the old name: GitHub never
 * reports a renamed repo's old name (#2141).
 *
 * Only a candidate: the search is capped and titles repeat, so the caller
 * must confirm each one before rewriting any history.
 *
 * @returns map of old repo (`owner/repo`) to the repo it may be now
 */
export function findRepoTransfers(
  stored: ReadonlyArray<{ url: string; title: string }>,
  searched: ReadonlyArray<{ url: string; title: string }>,
): Map<string, string> {
  const searchedUrls = new Set(searched.map((pr) => pr.url));
  const searchedRepos = new Set<string>();
  const repoByPR = new Map<string, string>();
  for (const pr of searched) {
    const parsed = parseGitHubUrl(pr.url);
    if (!parsed) continue;
    const repo = `${parsed.owner}/${parsed.repo}`;
    searchedRepos.add(repo);
    if (pr.title) repoByPR.set(`${parsed.number}\0${pr.title}`, repo);
  }

  const transfers = new Map<string, string>();
  for (const pr of stored) {
    const parsed = searchedUrls.has(pr.url) || !pr.title ? null : parseGitHubUrl(pr.url);
    if (!parsed) continue;
    const from = `${parsed.owner}/${parsed.repo}`;
    const to = repoByPR.get(`${parsed.number}\0${pr.title}`);
    if (to && to !== from && !searchedRepos.has(from)) transfers.set(from, to);
  }
  return transfers;
}

/**
 * Count the PRs that need a response, as `daily` labels them, from the stored
 * digest. It keeps raw statuses, so the overrides and shelves in effect now
 * are applied here. A PR whose status a newer release added counts too,
 * unless it has another reason; `daily` does not list those.
 */
function countNeedsResponse(state: Readonly<AgentState>): number {
  const openPRs = state.lastDigest?.openPRs ?? [];
  return openPRs.filter((pr) => {
    const status = effectiveStatus(pr, state) as FetchedPRStatus;
    // Same reason applyStatusOverrides gives a PR the user moved to attention.
    const current = status === pr.status ? pr : { ...pr, status, actionReason: 'needs_response' as const };
    if (status === 'waiting_on_maintainer' || isShelvedForDisplay(current, state.config)) return false;
    return (current.actionReason ?? 'needs_response') === 'needs_response';
  }).length;
}

/**
 * Compute aggregate statistics from the current state.
 */
export function getStats(state: Readonly<AgentState>): Stats {
  const { counted, totalMerged, totalClosed, mergeRate } = sumOutcomes(state.repoScores, state.config.minStars ?? 50);

  return {
    mergedPRs: totalMerged,
    closedPRs: totalClosed,
    activeIssues: 0,
    trustedProjects: state.config.trustedProjects.length,
    mergeRate: (mergeRate * 100).toFixed(1) + '%',
    totalTracked: counted.length,
    needsResponse: countNeedsResponse(state),
  };
}
