/**
 * Contribution statistics computation.
 * Computes metrics from repo scores and PR data for shareable stats and badges.
 */

import { isBelowMinStars, type RepoScore } from './types.js';

export interface ContributionStats {
  totalMerged: number;
  totalClosed: number;
  mergeRate: number;
  activePRs: number;
  reposContributed: number;
  topRepos: Array<{ repo: string; mergedCount: number }>;
}

const MAX_TOP_REPOS = 10;

type OutcomeCounts = Pick<RepoScore, 'mergedPRCount' | 'closedWithoutMergeCount' | 'repo' | 'stargazersCount'>;

export interface ComputeStatsInput {
  repoScores: Record<string, OutcomeCounts>;
  activePRCount: number;
  /** Leave out repos below this star count, and repos whose star count is unknown. Unset counts every repo. */
  minStars?: number;
}

/** The one sum behind `status`, `stats` and the badge (#2253). `mergeRate` is a 0-1 fraction. */
export function sumOutcomes(
  repoScores: Record<string, OutcomeCounts>,
  minStars?: number,
): { counted: OutcomeCounts[]; totalMerged: number; totalClosed: number; mergeRate: number } {
  const counted = Object.values(repoScores).filter(
    (score) => minStars === undefined || !isBelowMinStars(score.stargazersCount, minStars),
  );
  let totalMerged = 0;
  let totalClosed = 0;
  for (const score of counted) {
    totalMerged += score.mergedPRCount;
    totalClosed += score.closedWithoutMergeCount;
  }
  const total = totalMerged + totalClosed;
  return { counted, totalMerged, totalClosed, mergeRate: total > 0 ? totalMerged / total : 0 };
}

/**
 * Compute contribution statistics from repo score data.
 * Pure function — no side effects, no API calls.
 */
export function computeContributionStats(input: ComputeStatsInput): ContributionStats {
  const { counted, totalMerged, totalClosed, mergeRate } = sumOutcomes(input.repoScores, input.minStars);
  const repoEntries = counted
    .filter((score) => score.mergedPRCount > 0)
    .map((score) => ({ repo: score.repo, mergedCount: score.mergedPRCount }))
    .sort((a, b) => b.mergedCount - a.mergedCount);

  return {
    totalMerged,
    totalClosed,
    mergeRate,
    activePRs: input.activePRCount,
    reposContributed: repoEntries.length,
    topRepos: repoEntries.slice(0, MAX_TOP_REPOS),
  };
}
