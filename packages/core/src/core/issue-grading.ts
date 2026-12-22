/**
 * Issue success-likelihood score (#858, rescaled to 1-10 per #249 follow-up).
 *
 * Predicts the probability that a contribution to a given repo will be
 * accepted and merged, using signals already collected during vetting.
 *
 * The score is on a 1-10 scale. Each signal lands in one of four bands —
 * 10 / 7 / 4 / 1 (best→worst) — graded independently; the overall score is
 * the worst of the three, and drops one band if any signal is unknown
 * (missing data is treated as a risk, not ignored). Response time is the
 * exception: oss-scout never measures it and our own history needs three PRs
 * in the repo, so its absence says nothing about the repo and costs nothing
 * (#2170).
 */

import type { ProjectHealth } from '@oss-scout/core';

export interface GradeSignals {
  /**
   * Average maintainer response time in days; null if unknown, undefined when
   * no source measures it (then it is left out of the grade).
   */
  avgResponseDays: number | null | undefined;
  /** Fraction of recent PRs that merged (0–1); null if unknown. */
  mergeRate: number | null;
  /** Days since the most recent commit on the default branch; null if unknown. */
  daysSinceLastCommit: number | null;
}

export interface GradeResult {
  /** Success-likelihood score on a 1-10 scale (higher is better). */
  score: number;
  /** Short human-readable explanation of what drove the score. */
  reason: string;
}

/** Recommendation verdict, mirroring `@oss-scout/core`'s candidate field. */
export type IssueRecommendation = 'approve' | 'skip' | 'needs_review';

/**
 * Grade bands are 10/7/4/1. At or above this an "approve" is trustworthy;
 * below it (the bottom band, 1 — "unknown/worst") the grade and an "approve"
 * contradict each other.
 */
export const KEEP_GRADE_THRESHOLD = 4;

/**
 * Reconcile a scout recommendation with the computed grade (#1575 defect 2).
 * Scout derives "approve" from its own checks without consulting the grade, so
 * an "approve" can coexist with a bottom-band grade. Downgrade such an
 * "approve" to "needs_review" — never a hard skip — so the two signals a caller
 * sees can't flatly contradict. Any non-approve recommendation is returned
 * unchanged.
 *
 * Every surface grades from the health scout fetched while vetting (`search`
 * and `features` included since #332), so the grade is high-fidelity
 * everywhere and this applies everywhere. A `checkFailed` health (transient API
 * error) still grades the bottom band for missing data; that downgrade to
 * "needs_review" is the honest answer for an unverified repo.
 */
export function reconcileRecommendation(recommendation: IssueRecommendation, grade: GradeResult): IssueRecommendation {
  return recommendation === 'approve' && grade.score < KEEP_GRADE_THRESHOLD ? 'needs_review' : recommendation;
}

type SignalScore = { score: number; detail: string };

// Band values, best→worst. A signal always resolves to one of these, so
// degradeOneStep can step down the ladder by index.
const BANDS: readonly number[] = [10, 7, 4, 1];

function worst(scores: SignalScore[]): SignalScore {
  return scores.reduce((acc, s) => (s.score < acc.score ? s : acc));
}

function degradeOneStep(score: number): number {
  const i = BANDS.indexOf(score);
  // Unrecognized score (shouldn't happen) is treated as already-worst.
  if (i === -1) return BANDS[BANDS.length - 1];
  return BANDS[Math.min(i + 1, BANDS.length - 1)];
}

/**
 * Coerce a candidate numeric signal to `number` if it's finite and in
 * the given range, otherwise `null`. Non-finite, NaN, and out-of-range
 * values are treated as unknown (and therefore trigger the degrade
 * rule) rather than silently producing bogus grades from garbage input.
 */
function sanitize(value: number | null | undefined, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value < min || value > max) return null;
  return value;
}

function gradeResponsiveness(avgResponseDays: number): SignalScore {
  if (avgResponseDays < 3) return { score: 10, detail: `~${Math.round(avgResponseDays)}-day avg response` };
  if (avgResponseDays < 14) return { score: 7, detail: `${Math.round(avgResponseDays)}-day avg response` };
  if (avgResponseDays <= 60) return { score: 4, detail: `${Math.round(avgResponseDays)}-day avg response` };
  return { score: 1, detail: 'unresponsive maintainers' };
}

function gradeMergeRate(mergeRate: number): SignalScore {
  const pct = Math.round(mergeRate * 100);
  if (mergeRate > 0.7) return { score: 10, detail: `merges ${pct}% of PRs` };
  if (mergeRate >= 0.4) return { score: 7, detail: `merges ${pct}% of PRs` };
  if (mergeRate >= 0.1) return { score: 4, detail: `merges ${pct}% of PRs` };
  return { score: 1, detail: `merges ${pct}% of PRs` };
}

function gradeActivity(daysSinceLastCommit: number): SignalScore {
  if (daysSinceLastCommit < 7) return { score: 10, detail: 'commits in last week' };
  if (daysSinceLastCommit < 30) return { score: 7, detail: 'commits in last month' };
  if (daysSinceLastCommit < 90) return { score: 4, detail: 'commits in last 90 days' };
  return { score: 1, detail: `no commits in ${daysSinceLastCommit}+ days` };
}

/**
 * Build `GradeSignals` from a vet candidate's project health plus the
 * optional autopilot-tracked repo score.
 *
 * Notes on each signal:
 *
 * - `avgResponseDays` — `@oss-scout/core`'s `projectHealth.avgIssueResponseDays`
 *   is a hardcoded `0` placeholder (it doesn't yet make the additional API
 *   calls needed to compute a real value). We therefore prefer
 *   `repoScore.avgResponseDays`, which autopilot derives from its own PR
 *   tracking. Without one, the placeholder means "not measured" (`undefined`),
 *   not "unknown": it is the same for every repo, so it must not lower the
 *   grade (#2170). `null` (unknown) is left for a failed health check or a
 *   garbage value.
 * - `mergeRate` — derived from repoScore counts. Requires a non-empty PR
 *   history; `0/0` is `null`, not `0`.
 * - `daysSinceLastCommit` — taken from scout's `projectHealth`, but only
 *   when scout's health check succeeded (`checkFailed` means scout filled
 *   in sentinels and shouldn't be trusted).
 */
export function deriveGradeSignals(params: {
  projectHealth: {
    avgIssueResponseDays: number | null;
    daysSinceLastCommit: number | null;
    /**
     * Repo-intrinsic recent merge rate from `@oss-scout/core`'s
     * `projectHealth.recentMergeRate` (repo-wide merged / closed over 90 days).
     * Preferred over the relationship-derived rate so a healthy repo we've never
     * contributed to grades on its own merits instead of collapsing to F (#248).
     * Absent (undefined/null) until the scout release that supplies it.
     */
    recentMergeRate?: number | null;
    checkFailed?: boolean;
  };
  repoScore: {
    mergedPRCount: number;
    closedWithoutMergeCount: number;
    avgResponseDays?: number | null;
  } | null;
}): GradeSignals {
  const { projectHealth, repoScore } = params;
  const healthTrusted = !projectHealth.checkFailed;

  let avgResponseDays: number | null | undefined = sanitize(repoScore?.avgResponseDays, 0, Number.MAX_SAFE_INTEGER);
  if (avgResponseDays === null && healthTrusted) {
    const fromScout = projectHealth.avgIssueResponseDays;
    avgResponseDays = fromScout === 0 ? undefined : sanitize(fromScout, 0, Number.MAX_SAFE_INTEGER);
  }

  const daysSinceLastCommit = healthTrusted
    ? sanitize(projectHealth.daysSinceLastCommit, 0, Number.MAX_SAFE_INTEGER)
    : null;

  // Prefer scout's repo-intrinsic merge rate (#248); fall back to the
  // relationship-derived rate (our own merged/closed counts) when scout didn't
  // supply one, preserving prior behavior for repos with contribution history.
  let mergeRate: number | null = healthTrusted ? sanitize(projectHealth.recentMergeRate, 0, 1) : null;
  if (mergeRate === null && repoScore) {
    const merged = sanitize(repoScore.mergedPRCount, 0, Number.MAX_SAFE_INTEGER);
    const closed = sanitize(repoScore.closedWithoutMergeCount, 0, Number.MAX_SAFE_INTEGER);
    if (merged !== null && closed !== null) {
      const total = merged + closed;
      mergeRate = total === 0 ? null : merged / total;
    }
  }

  return { avgResponseDays, mergeRate, daysSinceLastCommit };
}

/**
 * End-to-end helper for vet callers: reads the repo score, derives
 * signals from a scout candidate, and returns the grade. Callers pass
 * the `projectHealth` straight through from `scout.vetIssue()`.
 *
 * Which "repo score" this grades from (#1465): the `getRepoScore` input is
 * the cached HISTORY record (the user's own merge outcomes, see
 * docs/repo-scores.md §History score) — NOT `repo-vet`'s fresh health
 * rubric. The fresh side enters through `projectHealth`, which scout fetches
 * per candidate on every surface (#332); `vet` re-fetches it later, so the
 * two surfaces can still disagree when the repo changed in between.
 */
export function gradeFromCandidate(params: {
  repo: string;
  // Scout 1.0 made ProjectHealth a discriminated union (success vs check-failed)
  // (#158). Accept it whole; the failure arm carries no snapshot fields, so we
  // normalize it to the minimal grade-input shape below.
  projectHealth: ProjectHealth;
  getRepoScore: (repo: string) =>
    | {
        mergedPRCount: number;
        closedWithoutMergeCount: number;
        avgResponseDays: number | null;
      }
    | undefined;
}): GradeResult {
  const repoScore = params.getRepoScore(params.repo);
  // Narrow the union into the minimal shape deriveGradeSignals expects. The
  // check-failed arm has no avgIssueResponseDays/daysSinceLastCommit, and the
  // grader already treats checkFailed as untrusted (no snapshot signals).
  const ph = params.projectHealth;
  const projectHealth = ph.checkFailed
    ? { avgIssueResponseDays: null, daysSinceLastCommit: null, checkFailed: true }
    : {
        avgIssueResponseDays: ph.avgIssueResponseDays,
        daysSinceLastCommit: ph.daysSinceLastCommit,
        // Repo-intrinsic recent merge rate (#248). Absent → null →
        // deriveGradeSignals falls back to the relationship-derived rate,
        // preserving prior behavior for repos with contribution history.
        recentMergeRate: ph.recentMergeRate ?? null,
        checkFailed: false,
      };
  return computeSuccessGrade(
    deriveGradeSignals({
      projectHealth,
      repoScore: repoScore
        ? {
            mergedPRCount: repoScore.mergedPRCount,
            closedWithoutMergeCount: repoScore.closedWithoutMergeCount,
            avgResponseDays: repoScore.avgResponseDays,
          }
        : null,
    }),
  );
}

export function computeSuccessGrade(signals: GradeSignals): GradeResult {
  const graded: SignalScore[] = [];
  const unknowns: string[] = [];

  if (signals.avgResponseDays !== undefined) {
    const resp = sanitize(signals.avgResponseDays, 0, Number.MAX_SAFE_INTEGER);
    if (resp === null) unknowns.push('maintainer responsiveness');
    else graded.push(gradeResponsiveness(resp));
  }

  const mr = sanitize(signals.mergeRate, 0, 1);
  if (mr === null) unknowns.push('merge rate');
  else graded.push(gradeMergeRate(mr));

  const act = sanitize(signals.daysSinceLastCommit, 0, Number.MAX_SAFE_INTEGER);
  if (act === null) unknowns.push('activity');
  else graded.push(gradeActivity(act));

  // No signal available at all — score the lowest band so callers see missing
  // data as a strong negative rather than a neutral score.
  if (graded.length === 0) {
    return { score: BANDS[BANDS.length - 1], reason: `unknown ${unknowns.join(', ')}` };
  }

  const worstKnown = worst(graded);
  const finalScore = unknowns.length > 0 ? degradeOneStep(worstKnown.score) : worstKnown.score;

  const reasonParts = [worstKnown.detail];
  if (unknowns.length > 0) reasonParts.push(`unknown ${unknowns.join(', ')}`);
  if (signals.avgResponseDays === undefined) reasonParts.push('response time not measured');

  return { score: finalScore, reason: reasonParts.join(', ') };
}
