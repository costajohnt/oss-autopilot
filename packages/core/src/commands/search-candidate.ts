/**
 * The candidate row `search` and `features` print, built in one place so the
 * two outputs cannot drift (#2255: `features` had lost the stored policy).
 */

import type { IssueCandidate } from '@oss-scout/core';
import { buildCandidateLinkedPR } from './scout-bridge.js';
import type { StateManager } from '../core/index.js';
import type { SearchCandidate } from '../formatters/json.js';
import { gradeFromCandidate, reconcileRecommendation } from '../core/issue-grading.js';
import { warn } from '../core/logger.js';
import { policyField, storedPolicy } from '../core/repo-policy.js';

const MODULE = 'search-candidate';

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

export function toSearchCandidate(c: IssueCandidate, stateManager: StateManager): SearchCandidate {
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
}
