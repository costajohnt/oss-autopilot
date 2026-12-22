/**
 * Dashboard type definitions.
 *
 * Shared types are re-exported from @oss-autopilot/core to prevent drift.
 * Dashboard-specific types (stats, API response shape, actions) are defined here.
 */

import type {
  ShelvedPRRef,
  FetchedPR,
  CommentedIssue,
  CommentedIssueWithResponse,
  MergedPR,
  ClosedPR,
  RepoMetadataEntry,
} from '@oss-autopilot/core/types';

import type { ParseIssueListOutput, DashboardStats } from '@oss-autopilot/core/commands';

// Re-export shared types so consumers keep using `import { X } from '../types'`
export type { ClosedPR, RepoMetadataEntry, ParseIssueListOutput, DashboardStats };

/** The shape of the GET /api/data response from the dashboard server. */
export interface DashboardData {
  stats: DashboardStats;
  prsByRepo: Record<string, { active: number; merged: number; closed: number }>;
  topRepos: Array<{ repo: string; active: number; merged: number; closed: number }>;
  monthlyMerged: Record<string, number>;
  monthlyOpened: Record<string, number>;
  monthlyClosed: Record<string, number>;
  activePRs: FetchedPR[];
  shelvedPRUrls: string[];
  /** The shelved PRs the dormant rule shelves on its own; clearing a manual shelve leaves them shelved (#2151). */
  dormantShelvedPRUrls?: string[];
  recentlyMergedPRs: MergedPR[];
  recentlyClosedPRs: ClosedPR[];
  autoUnshelvedPRs: ShelvedPRRef[];
  commentedIssues: CommentedIssue[];
  issueResponses: CommentedIssueWithResponse[];
  allMergedPRs: MergedPR[];
  allClosedPRs: ClosedPR[];
  // Required (server always populates, even if empty `{}`); aligns with
  // DashboardJsonData in @oss-autopilot/core/commands. Closes #1208 M6.
  repoMetadata: Record<string, RepoMetadataEntry>;
  vettedIssues?: ParseIssueListOutput | null;
  /** ISO timestamp of the digest behind this payload: the age of the data, not of the response (#2150). */
  lastUpdated?: string;
  /**
   * Labels of non-critical sub-fetches that degraded to empty fallbacks
   * on the last refresh. Non-empty → UI should warn the user that slices
   * of the response are stale/zero'd rather than authoritative (#1035).
   */
  partialFailures?: string[];
}

export {
  type AttentionBucket,
  type FetchedPRStatus,
  type ShelvedPRRef,
  type FetchedPR,
  type CommentedIssue,
  type CommentedIssueWithResponse,
  type MergedPR,
} from '@oss-autopilot/core/types';
export { type ParsedIssueItem, type DashboardActionType, type ActionRequest } from '@oss-autopilot/core/commands';
