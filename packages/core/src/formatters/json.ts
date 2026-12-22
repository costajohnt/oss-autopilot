/**
 * JSON output formatter for CLI --json mode
 * Provides structured output that can be consumed by scripts and plugins
 */

import { z, type ZodType } from 'zod';
import { peekStateNotices, takeStateNotices } from '../core/state-notices.js';
import { fenceFetchedPR } from '../core/untrusted-content.js';
import type { AttentionSummary } from '../core/pr-attention.js';
import type {
  FetchedPR,
  DailyDigest,
  AgentState,
  RepoGroup,
  CommentedIssue,
  ShelvedPRRef,
  SearchPriority,
  CapacityAssessment,
  ActionableIssue,
  CompactActionableIssue,
  ActionMenu,
  WorkClaim,
  CIStatus,
  CIStatusCategorization,
} from '../core/types.js';
import { RepoPolicySchema, WorkClaimSchema } from '../core/state-schema.js';
import type { RepoPolicySummary } from '../core/repo-policy.js';
import type { ContributionStats } from '../core/stats.js';
import type { RepoCapStatus } from '../core/repo-cap.js';
import type { PacingStatus } from '../core/pacing.js';
import type { PRCheckFailure } from '../core/pr-monitor.js';
import type { ClosedPRStatusUpdate } from '../core/closed-pr-status.js';
import type { MergedPRNotes } from '../core/merged-pr-notes.js';
import type { ReviewedPRFollowUp } from '../core/reviewed-prs.js';
import type { MergedContribution } from '../core/contributor-thanks.js';
import type { CIFormatterDiagnosis, FormatterDetectionResult } from '../core/formatter-detection.js';
import type { IssueAvailabilityVerdict, IssueVerification, VerifiedLinkedPR } from '../core/issue-verification.js';

// Re-export the daily aggregation types from their canonical home in core/types.
// External consumers and downstream tests have historically imported them from
// here; the re-exports keep that surface stable while removing the cross-layer
// dependency in core/ (#1117).

export type ErrorCode =
  | 'AUTH_REQUIRED'
  /** GitHub refused the action although the login is valid (a 403), e.g. on a locked thread. */
  | 'FORBIDDEN'
  | 'RATE_LIMITED'
  | 'VALIDATION'
  | 'CONFIGURATION'
  | 'NETWORK'
  | 'NOT_FOUND'
  | 'STATE_CORRUPTED'
  | 'CONCURRENCY'
  | 'UNKNOWN';

export interface JsonOutput<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  errorCode?: ErrorCode;
  timestamp: string;
  /** Present when the process is gist-configured but running local-only
   * (#1433): machine consumers of mutating --json commands must see that
   * the mutation will not sync. Set once per process from the CLI bootstrap
   * via {@link setEnvelopeGistWarning}; envelope-level (not data-level) so
   * per-command output schemas are untouched.
   *
   * Omitted when the command's own payload already carries the same
   * condition as a structured `warnings[{phase:'gist-init'}]` entry (#1444):
   * commands that own a warnings[] array (`daily`) report gist degradation
   * exactly once, there. Consumers should check `data.warnings` first and
   * fall back to this field for commands without a warnings array. */
  gistInitWarning?: string;
  /** What happened to the user's state since the last JSON result (#2183):
   * settings restored from a backup or reset, a deleted Gist created again,
   * local choices merged into a Gist. Every JSON result carries the waiting
   * notices until `startup`, which shows them to the user, has done so. */
  stateNotices?: string[];
}

// Process-level gist degradation warning threaded into every JSON envelope
// (#1433). The CLI preAction bootstrap sets it; one-shot processes never
// clear it (the whole invocation runs degraded or it doesn't).
let envelopeGistWarning: string | null = null;

/** Set (or clear) the gist degradation warning carried by every subsequent
 * JSON envelope. Exported for the CLI bootstrap and for test isolation. */
export function setEnvelopeGistWarning(warning: string | null): void {
  envelopeGistWarning = warning;
}

// CapacityAssessment, ActionableIssue, ActionableIssueType,
// CompactActionableIssue, ActionMenuItem, and ActionMenu are now defined in
// `../core/types.ts` and re-exported above. Their definitions used to live
// here, but core/ already produces these values in daily-aggregations.ts —
// keeping the canonical type next to its producer (#1117).

/**
 * Deduplicated daily digest for JSON output (#287).
 *
 * Full PR objects live only in `openPRs`. Category arrays contain PR URLs
 * that reference into `openPRs`, reducing JSON payload size by ~60-70%.
 * Uses URLs (globally unique) instead of numbers to avoid cross-repo collisions.
 * Consumers look up full PR details via: openPRs.find(pr => pr.url === url)
 */
export interface DailyDigestCompact {
  generatedAt: string;

  /** All open PRs authored by the user — the single source of truth for full PR objects. */
  openPRs: FetchedPR[];

  // Category arrays: PR URLs referencing openPRs (each is a subset filtered by status)
  needsAddressingPRs: string[];
  waitingOnMaintainerPRs: string[];

  recentlyClosedPRs: DailyDigest['recentlyClosedPRs'];
  recentlyMergedPRs: DailyDigest['recentlyMergedPRs'];
  shelvedPRs: ShelvedPRRef[];
  autoUnshelvedPRs: ShelvedPRRef[];

  summary: DailyDigest['summary'];
}

/**
 * Compact repo group for JSON output (#287).
 * Uses PR URLs instead of full objects; look up in digest.openPRs.
 * Uses URLs (globally unique) instead of numbers to avoid cross-repo collisions.
 */
export interface CompactRepoGroup {
  repo: string;
  prUrls: string[];
}

/**
 * Phase tags for non-fatal warnings emitted during a `daily` run.
 * See `DailyWarning` and issue #1042 for the rationale — keeping this a
 * fixed union so downstream consumers can switch on it without drift.
 */
export type DailyWarningPhase =
  | 'fetch'
  | 'repo-scores'
  | 'analytics'
  | 'merge-loop'
  | 'partition'
  | 'dismiss-filter'
  | 'gist-init'
  | 'gist-checkpoint'
  | 'gist-staleness'
  | 'state-load'
  | 'closed-pr-status'
  | 'merged-pr-notes'
  | 'reviewed-prs'
  | 'contributor-thanks'
  | 'issue-list'
  | 'overnight-carry';

/**
 * A single non-fatal failure surfaced from the `daily` pipeline. Unlike
 * `PRCheckFailure` (which is scoped to per-PR fetch errors), this covers
 * ancillary fetches that previously demoted to a log-only `warn()` — repo
 * metadata, monthly analytics, Gist checkpoint, etc.
 *
 * `timestamp` and `details` are optional structured extensions added in
 * #1193 so staleness warnings can carry `lastSuccessfulRefresh` /
 * `detectedAt` without bespoke schemas. Existing producers don't need to
 * supply them.
 */
export interface DailyWarning {
  phase: DailyWarningPhase;
  operation: string;
  message: string;
  timestamp?: string;
  details?: Record<string, unknown>;
}

/**
 * Build a warning entry from a {@link StalenessInfo} marker (#1193).
 * Co-located with `DailyWarning` so every command (`daily`, `status`,
 * `comments`) builds the same shape from the same source.
 */
export interface StalenessLike {
  source: string;
  reason: string;
  lastSuccessfulRefresh: string | null;
  detectedAt: string;
}
export function buildStalenessWarning(info: StalenessLike): DailyWarning {
  return {
    phase: 'gist-staleness',
    operation: 'state refresh',
    message: `Operating on ${info.source} state — Gist refresh failed: ${info.reason}`,
    timestamp: info.detectedAt,
    details: {
      source: info.source,
      lastSuccessfulRefresh: info.lastSuccessfulRefresh,
    },
  };
}

/**
 * One curated-list entry auto-marked done because its PR merged (#1463).
 * Produced by the daily merge-loop reconciliation (commands/merge-loop.ts):
 * a recently merged PR's URL was found inside a list entry's block (the
 * entry line or an indented sub-bullet), and the entry was struck through
 * via the same transform `list-mark-done` uses.
 */
export interface MergedPRListUpdate {
  /** The merged PR whose detection triggered the auto-mark. */
  prUrl: string;
  /** URL on the struck entry line (usually the issue URL the PR resolved). */
  issueUrl: string;
  /** Curated-list file that was updated. */
  listPath: string;
  /** True if the parent `### repo/name` heading was also struck through. */
  repoHeadingStruck: boolean;
}

export interface DailyOutput {
  digest: DailyDigestCompact;
  capacity: CapacityAssessment;
  summary: string; // Pre-formatted markdown inside one `<github-content>` fence: it quotes titles and comments (#2173)
  briefSummary: string; // One-liner for action-first flow
  actionableIssues: CompactActionableIssue[]; // Structured list referencing PRs by URL
  /** Unified attention-bucket counts (#1352) — same classifier the dashboard stamps per-PR. */
  attention: AttentionSummary;
  actionMenu: ActionMenu; // Pre-computed action menu for Action Menu section
  commentedIssues: CommentedIssue[]; // Issues user commented on with conversation state
  repoGroups: CompactRepoGroup[]; // PRs grouped by repo for safe parallel dispatch (#80)
  failures: PRCheckFailure[]; // PRs that failed to fetch (e.g., rate limits, network errors)
  /**
   * Non-fatal warnings from ancillary pipeline phases (repo metadata,
   * analytics, Gist checkpoint, etc.). Always an array — empty
   * on clean runs. See #1042.
   */
  warnings: DailyWarning[];
  /**
   * Periodic contribution-strategy snapshot (#1270). Populated when the
   * cadence trigger fires AND the user has crossed the merge floor. The
   * `/oss` action menu renders this inline ahead of the action options;
   * absent or null on runs where the gate stays silent.
   */
  strategySummary?: import('../core/strategy.js').StrategyResult | null;
  /**
   * Curated-list entries auto-marked done this run because their PR merged
   * (#1463). Present only when at least one entry was actually struck —
   * merge-free runs (and runs with no curated list / no matching entry)
   * omit the field entirely so existing consumers and goldens see no change.
   */
  listUpdates?: MergedPRListUpdate[];
  /**
   * Recently merged PRs whose learnings the host extracts in the background
   * at startup (#1696). Present only in auto mode with Gist persistence and
   * at least one unextracted merge; see {@link PendingLearnings}.
   */
  pendingLearnings?: PendingLearnings;
  /**
   * Closed-unmerged PRs whose linked issue has not heard from the user since
   * the close (#1863). Drives the `closed_pr_status` action-menu item; the
   * workflow drafts a status comment per entry as a draft file.
   * Present only when at least one entry exists, so merge-free runs and
   * goldens are unchanged. See {@link ClosedPRStatusUpdate}.
   */
  closedPRStatusUpdates?: ClosedPRStatusUpdate[];
  /**
   * Recently merged PRs carrying maintainer notes (thanks, a follow-up, a
   * commit pushed on top) the user has not answered (#1861). Drives the
   * `merged_pr_notes` action-menu item; the workflow classifies each note
   * and drafts a reply as a draft file. Note excerpts are fenced
   * as untrusted GitHub content. Present only when at least one entry
   * exists, so merge-free runs and goldens are unchanged. See
   * {@link MergedPRNotes}.
   */
  mergedPRNotes?: MergedPRNotes[];
  /**
   * Open PRs the user reviewed (not authored) where the author pushed or
   * replied since the user's last review or comment (#1857). Drives the
   * `review_follow_ups` action-menu item; the workflow re-reviews the range
   * (or the commit list when `rebased`) through review-panel and answers the
   * questions in draft files. Excerpts and commit subjects are
   * fenced as untrusted GitHub content. Never counted in capacity or
   * `needsAddressingPRs`. Present only when at least one entry exists, so
   * goldens are unchanged. See {@link ReviewedPRFollowUp}.
   */
  reviewedPRs?: ReviewedPRFollowUp[];
  /**
   * Other people's PRs merged into the user's own repos in the last seven
   * days where the user has not thanked the author since their last commit.
   * Drives the `thank_contributors` action-menu item; the workflow drafts a
   * short thank-you as a draft file, posted only after approval. Titles
   * are fenced as untrusted GitHub content. Present only when at least one
   * entry exists. See {@link MergedContribution}.
   */
  contributionsToThank?: MergedContribution[];
  /**
   * Live work claims (#1856, #1852): implementations running or finished in
   * the background and PRs another session holds. The action menu shows them
   * in its header, offers `collect_implementations` when one is `finished`,
   * and treats a `pr` claim from another session as "handled in session X".
   * Present only when at least one live claim exists, so goldens are
   * unchanged. See {@link WorkClaim}.
   */
  workClaims?: WorkClaim[];
  /** New PRs and forks in the last 24 hours against the pacing caps (#1911); present only when a cap is set. */
  pacing?: PacingStatus;
}

/** Work order for the host's background learnings extraction (#1696). */
export interface PendingLearnings {
  /** `owner/repo` slugs with at least one unextracted recent merge, sorted. */
  repos: string[];
  /** Total unextracted recently merged PRs across those repos. */
  prCount: number;
  /**
   * One entry per repo in `repos` (same order) whose name matches
   * `^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$` (#2041): where its proposal
   * file goes and whether one already waits for review, on this machine or
   * another. Extract only repos whose `proposalAgeDays` is null.
   */
  proposals: GuidelineProposalStatus[];
}

/** Whether a guideline proposal for a repo is waiting for review, and where (#2041). */
export interface GuidelineProposalStatus {
  repo: string;
  /** Where this machine keeps the repo's proposal. Write it here; the file need not exist yet. */
  proposalPath: string;
  /** Whole days since the waiting proposal was written, or null when none is waiting anywhere. */
  proposalAgeDays: number | null;
  /** True when the waiting proposal is the file at `proposalPath`; false with an age means another machine holds it. */
  proposalOnThisMachine: boolean;
}

/**
 * Compact version of DailyOutput for reduced JSON payload size (#763).
 * Omits `summary` (pre-rendered markdown ~8KB that duplicates structured fields),
 * `repoGroups` (derivable from digest.openPRs), and full `failures` array.
 * Retains `commentedIssues` because downstream workflows (review-issue-replies.md,
 * action-menu.md) consume it directly.
 * Includes `failureCount` so consumers can detect partial fetch failures without
 * carrying the full error payload.
 */
export interface CompactDailyOutput {
  digest: DailyDigestCompact;
  capacity: CapacityAssessment;
  briefSummary: string;
  actionableIssues: CompactActionableIssue[];
  /** Unified attention-bucket counts (#1352), retained under --compact. */
  attention: AttentionSummary;
  actionMenu: ActionMenu;
  commentedIssues: CommentedIssue[];
  /** Number of PRs that failed to fetch. Non-zero indicates partial results. */
  failureCount: number;
  /**
   * Non-fatal warnings from ancillary pipeline phases — full list retained so
   * downstream consumers (dashboard, MCP) can surface degradation even under
   * the `--compact` payload. See #1042.
   */
  warnings: DailyWarning[];
  /** Periodic strategy snapshot, threaded through compact mode for parity. See {@link DailyOutput.strategySummary}. */
  strategySummary?: import('../core/strategy.js').StrategyResult | null;
  /** Curated-list entries auto-marked done this run (#1463). See {@link DailyOutput.listUpdates}. */
  listUpdates?: MergedPRListUpdate[];
  /** Background extraction work order (#1696). See {@link DailyOutput.pendingLearnings}. */
  pendingLearnings?: PendingLearnings;
  /** Closed-PR status nudges (#1863). See {@link DailyOutput.closedPRStatusUpdates}. */
  closedPRStatusUpdates?: ClosedPRStatusUpdate[];
  /** Merged PRs with unanswered maintainer notes (#1861). See {@link DailyOutput.mergedPRNotes}. */
  mergedPRNotes?: MergedPRNotes[];
  /** Reviewed PRs with author activity since the review (#1857). See {@link DailyOutput.reviewedPRs}. */
  reviewedPRs?: ReviewedPRFollowUp[];
  /** Merged outside contributions not thanked yet. See {@link DailyOutput.contributionsToThank}. */
  contributionsToThank?: MergedContribution[];
  /** Live work claims (#1856, #1852). See {@link DailyOutput.workClaims}. */
  workClaims?: WorkClaim[];
  /** Pacing counts (#1911). See {@link DailyOutput.pacing}. */
  pacing?: PacingStatus;
}

/**
 * Strip a full DailyOutput down to the compact subset (#763).
 * Omits summary, repoGroups, and full failures array. Retains a failureCount
 * so consumers can detect partial fetch failures.
 */
export function toCompactDailyOutput(output: DailyOutput): CompactDailyOutput {
  return {
    digest: output.digest,
    capacity: output.capacity,
    briefSummary: output.briefSummary,
    actionableIssues: output.actionableIssues,
    attention: output.attention,
    actionMenu: output.actionMenu,
    commentedIssues: output.commentedIssues,
    failureCount: output.failures.length,
    warnings: output.warnings,
    strategySummary: output.strategySummary,
    listUpdates: output.listUpdates,
    pendingLearnings: output.pendingLearnings,
    closedPRStatusUpdates: output.closedPRStatusUpdates,
    mergedPRNotes: output.mergedPRNotes,
    reviewedPRs: output.reviewedPRs,
    contributionsToThank: output.contributionsToThank,
    workClaims: output.workClaims,
    pacing: output.pacing,
  };
}

/**
 * Convert a full DailyDigest to the compact format for JSON output (#287).
 * Category arrays become PR URL arrays; full objects stay only in openPRs.
 * Uses URLs (globally unique) instead of numbers to avoid cross-repo collisions.
 */
export function deduplicateDigest(digest: DailyDigest): DailyDigestCompact {
  const toUrls = (prs: FetchedPR[]): string[] => prs.map((pr) => pr.url);

  return {
    generatedAt: digest.generatedAt,
    // lastMaintainerComment.body is attacker-controllable on any public PR;
    // fence it at this agent-facing serialization boundary (#1420). The
    // digest itself keeps the raw body for pipeline parsing and human UIs.
    openPRs: digest.openPRs.map(fenceFetchedPR),
    needsAddressingPRs: toUrls(digest.needsAddressingPRs),
    waitingOnMaintainerPRs: toUrls(digest.waitingOnMaintainerPRs),
    recentlyClosedPRs: digest.recentlyClosedPRs,
    recentlyMergedPRs: digest.recentlyMergedPRs,
    shelvedPRs: digest.shelvedPRs,
    autoUnshelvedPRs: digest.autoUnshelvedPRs,
    summary: digest.summary,
  };
}

/**
 * Convert ActionableIssue[] to CompactActionableIssue[] for JSON output (#287).
 * Replaces the full PR object with just the PR URL (globally unique).
 */
export function compactActionableIssues(issues: ActionableIssue[]): CompactActionableIssue[] {
  return issues.map((issue) => ({
    type: issue.type,
    prUrl: issue.pr.url,
    label: issue.label,
    isNewContribution: issue.isNewContribution,
  }));
}

/**
 * Convert RepoGroup[] to CompactRepoGroup[] for JSON output (#287).
 * Replaces full PR arrays with PR URL arrays.
 */
export function compactRepoGroups(groups: RepoGroup[]): CompactRepoGroup[] {
  return groups.map((group) => ({
    repo: group.repo,
    prUrls: group.prs.map((pr) => pr.url),
  }));
}

// DailyWarning schema lives here (rather than further down with the rest of
// the daily schemas) so StatusOutputSchema below can reference it directly
// without `z.lazy()`. The runtime shape is shared across daily / status /
// comments warnings — see `DailyWarning` interface above.
const DailyWarningPhaseSchema = z.enum([
  'fetch',
  'repo-scores',
  'analytics',
  'merge-loop',
  'partition',
  'dismiss-filter',
  'gist-init',
  'gist-checkpoint',
  'gist-staleness',
  'state-load',
  'closed-pr-status',
  'merged-pr-notes',
  'reviewed-prs',
  'contributor-thanks',
  'issue-list',
  'overnight-carry',
]);

const DailyWarningSchema = z.object({
  phase: DailyWarningPhaseSchema,
  operation: z.string(),
  message: z.string(),
  timestamp: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const PacingCountSchema = z.object({
  cap: z.number().int().positive(),
  count: z.number().int().nonnegative(),
  atCap: z.boolean(),
  freesAt: z.string().nullable(),
});

/** Pacing caps and counts (#1911, core/pacing.ts); present only when a cap is set. */
const PacingStatusSchema = z.object({
  prs: PacingCountSchema.optional(),
  forks: PacingCountSchema.optional(),
  countedAt: z.string().nullable(),
});

export const StatusOutputSchema = z.object({
  stats: z.object({
    mergedPRs: z.number().int().nonnegative(),
    closedPRs: z.number().int().nonnegative(),
    activeIssues: z.number().int().nonnegative(),
    trustedProjects: z.number().int().nonnegative(),
    mergeRate: z.string(),
    needsResponse: z.number().int().nonnegative(),
  }),
  /** When `daily` (or a dashboard refresh) last saved a digest; absent before the first one (#2184). */
  lastRunAt: z.string().optional(),
  offline: z.boolean().optional(),
  /** With `offline`: same time as `lastRunAt`, absent under the same condition. */
  lastUpdated: z.string().optional(),
  warnings: z.array(DailyWarningSchema).optional(),
  pacing: PacingStatusSchema.optional(),
});

export type StatusOutput = z.infer<typeof StatusOutputSchema>;

// ── Daily output schemas (#1146) ─────────────────────────────────────
//
// FetchedPR / CommentedIssue / PRCheckFailure are large heterogeneous shapes
// whose state-schema counterparts already use `z.any()` / pass-through
// validation. We mirror that here — strict on the wrapper (so drift in
// top-level keys / category arrays surfaces immediately) and tolerant on the
// opaque payload entries.

const FetchedPRPassthroughSchema = z.record(z.string(), z.unknown());
const CommentedIssuePassthroughSchema = z.record(z.string(), z.unknown());
const PRCheckFailurePassthroughSchema = z.record(z.string(), z.unknown());

const ShelvedPRRefStrictSchema = z.object({
  number: z.number(),
  url: z.string(),
  title: z.string(),
  repo: z.string(),
  daysSinceActivity: z.number(),
  status: z.string(),
});

const RecentClosedPRSchema = z.object({
  number: z.number(),
  url: z.string(),
  title: z.string(),
  closedAt: z.string(),
  /** Issue the PR closes, parsed from its body (#1824); joins to `closedPRStatusUpdates` (#1863). */
  issueUrl: z.string().optional(),
});

const RecentMergedPRSchema = z.object({
  number: z.number(),
  url: z.string(),
  title: z.string(),
  mergedAt: z.string(),
});

const DailyDigestSummarySchemaStrict = z.object({
  totalActivePRs: z.number(),
  totalNeedingAttention: z.number(),
  totalMergedAllTime: z.number(),
  mergeRate: z.number(),
});

const DailyDigestCompactSchema = z.object({
  generatedAt: z.string(),
  openPRs: z.array(FetchedPRPassthroughSchema),
  needsAddressingPRs: z.array(z.string()),
  waitingOnMaintainerPRs: z.array(z.string()),
  recentlyClosedPRs: z.array(RecentClosedPRSchema),
  recentlyMergedPRs: z.array(RecentMergedPRSchema),
  shelvedPRs: z.array(ShelvedPRRefStrictSchema),
  autoUnshelvedPRs: z.array(ShelvedPRRefStrictSchema),
  summary: DailyDigestSummarySchemaStrict,
});

const CapacityAssessmentSchema = z.object({
  hasCapacity: z.boolean(),
  activePRCount: z.number().int().nonnegative(),
  maxActivePRs: z.number().int().nonnegative(),
  shelvedPRCount: z.number().int().nonnegative(),
  criticalIssueCount: z.number().int().nonnegative(),
  reason: z.string(),
});

const ActionableIssueTypeSchema = z.enum([
  'ci_failing',
  'merge_conflict',
  'needs_response',
  'needs_changes',
  'incomplete_checklist',
]);

const CompactActionableIssueSchema = z.object({
  type: ActionableIssueTypeSchema,
  prUrl: z.string(),
  label: z.string(),
  isNewContribution: z.boolean(),
});

const ActionMenuItemSchema = z.object({
  key: z.string(),
  label: z.string(),
  description: z.string(),
  capacityWarning: z.string().optional(),
});

const ActionMenuSchema = z.object({
  items: z.array(ActionMenuItemSchema),
  context: z.object({
    hasActionableIssues: z.boolean(),
    actionableCount: z.number().int().nonnegative(),
    hasCapacity: z.boolean(),
    hasIssueResponses: z.boolean(),
    issueResponseCount: z.number().int().nonnegative(),
  }),
});

const CompactRepoGroupSchema = z.object({
  repo: z.string(),
  prUrls: z.array(z.string()),
});

// DailyWarning schemas were hoisted above StatusOutputSchema (#1193) so the
// status output can reference them without `z.lazy()`.

// Mirrors {@link StrategyResult} in core/strategy.ts. Kept passthrough on the
// inner objects so additive shape changes there don't break Zod validation
// before the schema catches up — drift on required keys still fails.
export const StrategyResultSchema = z
  .object({
    profile: z
      .object({
        style: z.enum(['maintainer', 'explorer', 'specialist', 'generalist']),
        totalPRs: z.number().int().nonnegative(),
        mergedCount: z.number().int().nonnegative(),
        mergeRate: z.number(),
        primaryLanguages: z.array(z.string()),
        favoriteRepos: z.array(z.string()),
      })
      .passthrough(),
    capacity: z
      .object({
        openPRCount: z.number().int().nonnegative(),
        dormantPRCount: z.number().int().nonnegative(),
        dormantRepoCount: z.number().int().nonnegative(),
        overExtended: z.boolean(),
        suggestedAction: z.union([
          z.literal('open_more'),
          z.literal('follow_up_dormant'),
          z.literal('wait_on_maintainers'),
          z.null(),
        ]),
      })
      .passthrough(),
    patterns: z
      .object({
        // Closed set on the six required PR-type buckets — drift on any
        // of these breaks the snapshot rendering. `.passthrough()` allows
        // additive growth (e.g., a future 'security' bucket) without a
        // schema bump, but a typo on `features` → `feauters` fails here.
        prTypeDistribution: z
          .object({
            docs: z.number(),
            fixes: z.number(),
            features: z.number(),
            refactors: z.number(),
            tests: z.number(),
            other: z.number(),
          })
          .passthrough(),
        trajectoryDirection: z.enum(['growing', 'steady', 'declining']),
        averagePRSize: z.number(),
      })
      .passthrough(),
    recommendations: z
      .object({
        languages: z.array(z.string()),
        repos: z.array(z.string()),
        issueTypes: z.array(z.string()),
        avoidPatterns: z.array(z.string()),
      })
      .passthrough(),
  })
  .passthrough();

/**
 * On-demand strategy snapshot output (#1243 step 4). Wraps the same
 * `StrategyResult` shape consumed by the daily auto-display, but is
 * always available — the cadence gate only governs the auto-display,
 * not direct CLI/MCP calls. `strategy` is null when the minimum-data
 * gate fails (fewer than `STRATEGY_MIN_PRS` merged PRs); `message`
 * carries the human-readable explanation in that case.
 */
export const StrategyOutputSchema = z.object({
  strategy: StrategyResultSchema.nullable(),
  message: z.string().optional(),
});
export type StrategyCommandOutput = z.infer<typeof StrategyOutputSchema>;

export const AttentionSummarySchema = z.object({
  needsAttention: z.number().int().nonnegative(),
  stuckCI: z.number().int().nonnegative(),
  dormantFollowup: z.number().int().nonnegative(),
  waiting: z.number().int().nonnegative(),
});

/** Mirrors {@link GuidelineProposalStatus} (#2041). */
const GuidelineProposalStatusSchema = z.object({
  repo: z.string(),
  proposalPath: z.string(),
  proposalAgeDays: z.number().int().nonnegative().nullable(),
  proposalOnThisMachine: z.boolean(),
});

/** Mirrors {@link MergedPRListUpdate} (#1463). */
const PendingLearningsSchema = z.object({
  repos: z.array(z.string()),
  prCount: z.number().int().nonnegative(),
  proposals: z.array(GuidelineProposalStatusSchema),
});

const MergedPRListUpdateSchema = z.object({
  prUrl: z.string(),
  issueUrl: z.string(),
  listPath: z.string(),
  repoHeadingStruck: z.boolean(),
});

/** Mirrors {@link ClosedPRStatusUpdate} (#1863). */
const ClosedPRStatusUpdateSchema = z.object({
  prUrl: z.string(),
  issueUrl: z.string(),
  closedAt: z.string(),
});

/** Mirrors one entry of `MergedPRNotes.notes` (#1861). */
const MergedPRNoteSchema = z.object({
  author: z.string(),
  createdAt: z.string(),
  kind: z.enum(['comment', 'review', 'review_comment', 'commit']),
  excerpt: z.string(),
});

/** Mirrors {@link MergedPRNotes} (#1861). */
const MergedPRNotesSchema = z.object({
  prUrl: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  mergedAt: z.string(),
  notes: z.array(MergedPRNoteSchema),
  maintainerCommits: z.number().int().nonnegative(),
  thanksOnly: z.boolean(),
  ackCoveredBy: z.string().optional(),
});

/** Mirrors {@link ReviewedPRQuestion} (#1857). */
const ReviewedPRQuestionSchema = z.object({
  author: z.string(),
  createdAt: z.string(),
  kind: z.enum(['comment', 'review', 'review_comment']),
  reason: z.enum(['reply', 'quote', 'mention']),
  excerpt: z.string(),
  url: z.string().optional(),
});

/** Mirrors {@link ReviewedPRCommit} (#1857). */
const ReviewedPRCommitSchema = z.object({
  sha: z.string(),
  author: z.string(),
  date: z.string(),
  subject: z.string(),
});

/** Mirrors {@link ReviewedPRFollowUp} (#1857). */
const ReviewedPRFollowUpSchema = z.object({
  prUrl: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  author: z.string(),
  reviewedAt: z.string(),
  reviewedSha: z.string().optional(),
  headSha: z.string(),
  compareRange: z.string().optional(),
  compareUrl: z.string().optional(),
  rebased: z.boolean(),
  mergedUpstream: z.boolean(),
  baseUnknown: z.boolean(),
  commits: z.array(ReviewedPRCommitSchema),
  moreCommits: z.number().int().nonnegative(),
  authorComments: z.number().int().nonnegative(),
  questions: z.array(ReviewedPRQuestionSchema),
  moreQuestions: z.number().int().nonnegative(),
  latestActivityAt: z.string(),
  latestCommentAt: z.string().optional(),
});

/** Mirrors {@link MergedContribution}. */
const MergedContributionSchema = z.object({
  prUrl: z.string(),
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  author: z.string(),
  mergedAt: z.string(),
});

export const DailyOutputSchema = z.object({
  digest: DailyDigestCompactSchema,
  capacity: CapacityAssessmentSchema,
  summary: z.string(),
  briefSummary: z.string(),
  actionableIssues: z.array(CompactActionableIssueSchema),
  attention: AttentionSummarySchema,
  actionMenu: ActionMenuSchema,
  commentedIssues: z.array(CommentedIssuePassthroughSchema),
  repoGroups: z.array(CompactRepoGroupSchema),
  failures: z.array(PRCheckFailurePassthroughSchema),
  warnings: z.array(DailyWarningSchema),
  strategySummary: StrategyResultSchema.nullable().optional(),
  listUpdates: z.array(MergedPRListUpdateSchema).optional(),
  pendingLearnings: PendingLearningsSchema.optional(),
  closedPRStatusUpdates: z.array(ClosedPRStatusUpdateSchema).optional(),
  mergedPRNotes: z.array(MergedPRNotesSchema).optional(),
  reviewedPRs: z.array(ReviewedPRFollowUpSchema).optional(),
  contributionsToThank: z.array(MergedContributionSchema).optional(),
  workClaims: z.array(WorkClaimSchema).optional(),
  pacing: PacingStatusSchema.optional(),
});

export const CompactDailyOutputSchema = z.object({
  digest: DailyDigestCompactSchema,
  capacity: CapacityAssessmentSchema,
  briefSummary: z.string(),
  actionableIssues: z.array(CompactActionableIssueSchema),
  attention: AttentionSummarySchema,
  actionMenu: ActionMenuSchema,
  commentedIssues: z.array(CommentedIssuePassthroughSchema),
  failureCount: z.number().int().nonnegative(),
  warnings: z.array(DailyWarningSchema),
  strategySummary: StrategyResultSchema.nullable().optional(),
  listUpdates: z.array(MergedPRListUpdateSchema).optional(),
  pendingLearnings: PendingLearningsSchema.optional(),
  closedPRStatusUpdates: z.array(ClosedPRStatusUpdateSchema).optional(),
  mergedPRNotes: z.array(MergedPRNotesSchema).optional(),
  reviewedPRs: z.array(ReviewedPRFollowUpSchema).optional(),
  contributionsToThank: z.array(MergedContributionSchema).optional(),
  workClaims: z.array(WorkClaimSchema).optional(),
  pacing: PacingStatusSchema.optional(),
});

// ── Search output schema (#1147) ─────────────────────────────────────

const SearchPrioritySchema = z.enum(['merged_pr', 'preferred_org', 'starred', 'normal']);

/**
 * Schema for the compact linked-PR annotation surfaced on candidate
 * outputs (#97 / scout 0.9.0). Mirrors {@link CandidateLinkedPR}.
 */
const CandidateLinkedPRSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(['open', 'closed', 'merged']),
  url: z.string(),
  updatedAt: z.string().optional(),
  isStalled: z.boolean(),
});

/** Enumerated fields of a repo's contribution policy (#1953); no quoted text, so no fence. */
export const RepoPolicySummarySchema = RepoPolicySchema.pick({
  aiPolicy: true,
  cla: true,
  prGate: true,
  commitRules: true,
  maxOpenAiPRs: true,
  aiPolicyCaution: true,
  reviewedByUser: true,
});

/** `policy get` / `policy set` (#1953). Quoted repo text arrives in `<github-content>` fences. */
export const PolicyGetOutputSchema = z.object({
  repo: z.string(),
  policy: RepoPolicySummarySchema.extend({
    updatedAt: z.string(),
    blocklisted: z.boolean(),
    disclosureText: z.string().optional(),
    gateLabel: z.string().optional(),
    sources: z.string().optional(),
  }).nullable(),
  blocklistChange: z.enum(['added', 'removed']).optional(),
  gistSyncWarning: z.string().optional(),
});

const AttestationPRSchema = z.object({ number: z.number().int(), url: z.string(), title: z.string() });
const AttestationRepoSchema = z.object({ repo: z.string(), source: z.string(), prs: z.array(AttestationPRSchema) });
/** `attestation-prs --json` (#2101). Mirrors `AttestationPRsOutput` in commands/attestation-prs.ts; `source` and `title` arrive in `<github-content>` fences. */
export const AttestationPRsOutputSchema = z.object({
  repos: z.array(AttestationRepoSchema),
  reposChecked: z.number().int().nonnegative(),
  unreadRepos: z.array(z.string()),
  warning: z.string().optional(),
});

/** `dashboard launch --json` (#2039). Mirrors `DashboardLaunchOutput` in commands/dashboard-lifecycle.ts. */
export const DashboardLaunchOutputSchema = z.object({
  status: z.enum(['launched', 'already_running']),
  url: z.string(),
  port: z.number(),
  logFile: z.string(),
});

const SearchCandidateSchema = z.object({
  issue: z.object({
    repo: z.string(),
    repoUrl: z.string(),
    number: z.number().int(),
    title: z.string(),
    url: z.string(),
    labels: z.array(z.string()),
  }),
  recommendation: z.enum(['approve', 'skip', 'needs_review']),
  reasonsToApprove: z.array(z.string()),
  reasonsToSkip: z.array(z.string()),
  searchPriority: SearchPrioritySchema,
  complexityUnlocked: z.literal(true).optional(),
  viabilityScore: z.number(),
  grade: z.object({
    score: z.number().min(1).max(10),
    reason: z.string(),
  }),
  repoScore: z
    .object({
      score: z.number(),
      mergedPRCount: z.number().int().nonnegative(),
      closedWithoutMergeCount: z.number().int().nonnegative(),
      isResponsive: z.boolean(),
      lastMergedAt: z.string().optional(),
    })
    .optional(),
  linkedPR: CandidateLinkedPRSchema.optional(),
  /**
   * Personalization sort-tier signal threaded up from oss-scout (#1244).
   * Present only when local strategy data biased the search and this
   * candidate matched. `boostReasons` is the human-readable explanation
   * (e.g. `"repo affinity: vercel/next.js"`, `"language match: TypeScript"`).
   */
  boostScore: z.number().optional(),
  boostReasons: z.array(z.string()).optional(),
  /** True when this candidate filled a diversity slot (#1244) — surfaced so
   * the user can see the counterweight working, not just its absence. */
  diversitySlot: z.boolean().optional(),
  /** The repo's stored contribution policy (#1953), when one is recorded. */
  policy: RepoPolicySummarySchema.optional(),
});

/** Per-repo open-PR cap status (core/repo-cap.ts). */
export const RepoCapStatusSchema = z.object({
  repo: z.string(),
  openPRCount: z.number().int().nonnegative(),
  countSource: z.enum(['digest', 'github']),
  mergedPRCount: z.number().int().nonnegative(),
  cold: z.boolean(),
  cap: z.number().int().nonnegative(),
  atCap: z.boolean(),
  excluded: z.boolean(),
  reason: z.string().optional(),
});

const PrPreflightCheckSchema = z.object({
  id: z.string(),
  status: z.enum(['pass', 'warn', 'fail', 'skipped']),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
  acceptKeys: z.array(z.string()).optional(),
});

/** `pr-preflight` (#1952). A later check is one more `checks` entry, so the shape does not change. */
export const PrPreflightOutputSchema = z.object({
  verdict: z.enum(['pass', 'warn', 'fail']),
  dir: z.string(),
  repo: z.string().nullable(),
  issueUrl: z.string().nullable(),
  branch: z.string().nullable(),
  remote: z.string().nullable(),
  remoteRepo: z.string().nullable(),
  base: z.string().nullable(),
  mergeBase: z.string().nullable(),
  ahead: z.number().int().nonnegative().nullable(),
  behind: z.number().int().nonnegative().nullable(),
  checks: z.array(PrPreflightCheckSchema),
});

/** `pr-create` (#2085): the PR it opened and the preflight checks it passed. */
export const PrCreateOutputSchema = z.object({
  prUrl: z.string(),
  number: z.number().int().positive(),
  repo: z.string(),
  base: z.string(),
  head: z.string(),
  draft: z.boolean(),
  alreadyExisted: z.boolean(),
  verdict: z.enum(['pass', 'warn', 'fail']),
  accepted: z.array(z.string()),
  checks: z.array(PrPreflightCheckSchema),
  templateNote: z.string().nullable(),
  recordWarning: z.string().optional(),
});

const ForkOwnBranchSchema = z.object({ name: z.string(), prStates: z.array(z.string()) });
const ForkStringsSchema = z.array(z.string());
const NullableStringSchema = z.string().nullable();
const ForkSafeBranchSchema = z.object({ name: z.string(), tipOid: NullableStringSchema, why: z.string() });

const ForkRowSchema = z.object({
  repo: z.string(),
  parent: z.string().nullable(),
  verdict: z.enum(['PRUNE', 'KEEP']),
  branchCount: z.number().int().nonnegative(),
  openPRsToFork: z.number().int().nonnegative(),
  hasOpenPRFromFork: z.boolean(),
  ownBranches: z.array(ForkOwnBranchSchema),
  safeBranches: z.array(ForkSafeBranchSchema),
  reasons: ForkStringsSchema,
});

const ForkSkipSchema = z.object({ repo: z.string(), reasons: ForkStringsSchema });

/** `fork-prune` (#1912): one row per fork, the set digest, and on apply what was deleted or skipped. */
export const ForkPruneOutputSchema = z.object({
  mode: z.enum(['dry-run', 'apply']),
  login: z.string(),
  forks: z.array(ForkRowSchema),
  prunable: z.number().int().nonnegative(),
  kept: z.number().int().nonnegative(),
  setDigest: z.string(),
  unresolvedKeepForks: ForkStringsSchema.optional(),
  unresolvedReferences: ForkStringsSchema.optional(),
  applyCommand: z.string().optional(),
  requests: z.number().int().nonnegative(),
  deleted: ForkStringsSchema.optional(),
  skipped: z.array(ForkSkipSchema).optional(),
  error: z.string().optional(),
});

const PolicyBanSchema = z.object({ repo: z.string(), reviewedByUser: z.boolean() });

export const SearchOutputSchema = z.object({
  candidates: z.array(SearchCandidateSchema),
  excludedRepos: z.array(z.string()),
  aiPolicyBlocklist: z.array(z.string()),
  hiddenOwnPRCount: z.number().int().nonnegative(),
  reposAtCap: z.array(z.string()),
  policyBannedRepos: z.array(PolicyBanSchema).optional(),
  // The seen-set did not reach the Gist (#1629), so the listed issues will come back.
  gistSyncWarning: z.string().optional(),
  rateLimitWarning: z.string().optional(),
  // The seen-set and rotation cursor could not be saved; the candidates are complete (#2200).
  seenRecordError: z.string().optional(),
  // Scout's explanation when no phase found a candidate (#2139).
  noResultsMessage: z.string().optional(),
  // Skip file unreadable — search ran with an empty skip list (#1448).
  // Optional: absent on clean runs.
  skipListUnavailable: z.boolean().optional(),
});

// ── Features output schema (scout 0.9.0 #97/#98/#99) ─────────────────
//
// `SearchCandidateSchema` augmented with the horizon literal that scout
// stamps in features mode. Reusing the search candidate keeps the two
// envelopes structurally identical apart from the bucket annotation.
const FeaturesHorizonSchema = z.enum(['quick-win', 'bigger-bet']);
const FeaturesCandidateSchema = SearchCandidateSchema.extend({
  horizon: FeaturesHorizonSchema,
});

export const FeaturesOutputSchema = z.object({
  quickWins: z.array(FeaturesCandidateSchema),
  biggerBets: z.array(FeaturesCandidateSchema),
  anchorRepos: z.array(z.string()),
  message: z.string().nullable(),
  rateLimitWarning: z.string().optional(),
});

// ── Doctor / skip-add / list-move-tier output schemas (#1148) ────────

const DoctorCheckSchema = z.object({
  name: z.string(),
  status: z.enum(['ok', 'warning', 'error']),
  message: z.string(),
  remediation: z.string().optional(),
});

export const DoctorOutputSchema = z.object({
  checks: z.array(DoctorCheckSchema),
  summary: z.object({
    ok: z.number().int().nonnegative(),
    warnings: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
  }),
});

export const SkipAddOutputSchema = z.object({
  added: z.boolean(),
  alreadyPresent: z.boolean(),
  url: z.string(),
  path: z.string(),
  date: z.string().optional(),
});

export const ListMoveTierOutputSchema = z.object({
  moved: z.boolean(),
  filePath: z.string(),
  url: z.string(),
  toTier: z.enum(['pursue', 'maybe', 'skip']),
  fromTier: z.string().optional(),
  count: z.number().int().nonnegative(),
  // #1355: not-found now throws before reaching the success envelope, so the
  // only reachable no-op reason is the idempotent one. Pinned so a new quiet
  // no-op path trips the #1105 runtime validator instead of shipping silently.
  reason: z.literal('already in target tier').optional(),
});

// list-mark-done (#1299): mirrors {@link MarkDoneOutput} from the command
// module. Strict shape — additional keys must be added here AND in the
// command output, otherwise the validator's `parse()` rejects the response
// before it reaches consumers.
export const ListMarkDoneOutputSchema = z.object({
  marked: z.boolean(),
  filePath: z.string(),
  url: z.string(),
  repoHeadingStruck: z.boolean(),
  remainingUnderRepo: z.number().int().nonnegative(),
  // #1406: not-found now throws before the success envelope, so the only
  // reachable no-op reason is the idempotent one. Pinned so a new quiet
  // no-op path trips the #1105 runtime validator instead of shipping silently.
  reason: z.literal('already marked done').optional(),
});

// verify-issue (#1353, #1354): mirrors {@link IssueVerification} from
// core/issue-verification.ts. Strict shape — additional keys must be added
// here AND in the module output, otherwise the validator rejects the
// response before it reaches consumers.
export const VerifyIssueOutputSchema = z.object({
  url: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'closed']),
  stateReason: z.enum(['completed', 'not_planned', 'reopened', 'duplicate']).nullable(),
  closedAt: z.string().nullable(),
  assignees: z.array(z.string()),
  author: z.string().nullable(),
  authorAssociation: z.string().nullable(),
  authorIsBot: z.boolean(),
  commentCount: z.number().int().nonnegative().nullable(),
  linkedPRs: z.array(
    z.object({
      number: z.number().int().positive(),
      url: z.string(),
      title: z.string(),
      state: z.enum(['open', 'closed', 'merged']),
      isDraft: z.boolean(),
      author: z.string().nullable(),
      isOwn: z.boolean(),
      linkType: z.enum(['closing', 'cross-referenced']),
      updatedAt: z.string().nullable(),
    }),
  ),
  verdict: z.enum(['closed', 'own-open-pr', 'taken', 'at-risk', 'available']),
  verdictReason: z.string(),
  userLogin: z.string(),
});

// issue-thread (#1932): one issue's title, body and comments. `title`,
// `body` and every `comments[].body` are `<github-content>`-fenced strings.
const IssueThreadCommentSchema = z.object({
  author: z.string().nullable(),
  authorAssociation: z.string().nullable(),
  createdAt: z.string(),
  body: z.string(),
});

export const IssueThreadOutputSchema = z.object({
  url: z.string(),
  owner: z.string(),
  repo: z.string(),
  number: z.number().int().positive(),
  state: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  authorAssociation: z.string().nullable(),
  createdAt: z.string(),
  body: z.string(),
  comments: z.array(IssueThreadCommentSchema),
  warnings: z.array(DailyWarningSchema).optional(),
});

export type IssueThreadOutput = z.infer<typeof IssueThreadOutputSchema>;

// ── #1155: Zod coverage for remaining CLI commands ───────────────────

export const PostOutputSchema = z.object({
  commentUrl: z.string(),
  url: z.string(),
  // Posted with --allow-script-mismatch over a script mismatch (#1909). Absent otherwise.
  scriptMismatchWarning: z.string().optional(),
});

export const ClaimOutputSchema = z.object({
  commentUrl: z.string(),
  issueUrl: z.string(),
  // Post-mutation Gist checkpoint failure (#1370). Optional: absent on clean runs.
  gistSyncWarning: z.string().optional(),
  // Claim comment posted but local state save threw — claim is live but
  // untracked (#1448). Optional: absent on clean runs.
  stateSaveWarning: z.string().optional(),
  // Claimed with --allow-script-mismatch over a script mismatch (#1909). Absent otherwise.
  scriptMismatchWarning: z.string().optional(),
});

export const InitOutputSchema = z.object({
  username: z.string(),
  message: z.string(),
  // Post-mutation Gist checkpoint failure (#1440). Optional: absent on clean runs.
  gistSyncWarning: z.string().optional(),
});

// ── #1856 / #1852: work claims ───────────────────────────────────────

export const WorkClaimOutputSchema = z.object({
  claim: WorkClaimSchema,
  outcome: z.enum(['claimed', 'renewed', 'took-over']),
  synced: z.boolean(),
  gistSyncWarning: z.string().optional(),
});

export const WorkFinishOutputSchema = z.object({
  url: z.string(),
  claim: WorkClaimSchema.nullable(),
  gistSyncWarning: z.string().optional(),
});

export const WorkReleaseOutputSchema = z.object({
  released: z.array(z.string()),
  recordedPR: z.string().optional(),
  gistSyncWarning: z.string().optional(),
});

export const WorkListOutputSchema = z.object({
  claims: z.array(WorkClaimSchema),
  expiredCount: z.number().int().nonnegative(),
  now: z.string(),
  warnings: z.array(DailyWarningSchema).optional(),
});

// ── #1190: plugin → CLI contract ─────────────────────────────────────
//
// Pinned shape, checked by cli-registry.docs.test.ts at CI time, so the bundled
// CLI keeps exposing the subcommands the markdown layer expects. Bumping
// `schemaVersion` is a breaking change to that contract.
export const ManifestOutputSchema = z.object({
  schemaVersion: z.literal(1),
  cliVersion: z.string().regex(/^\d+\.\d+\.\d+/),
  commands: z.array(
    z.object({
      name: z.string(),
      localOnly: z.boolean(),
    }),
  ),
});

export const CheckSetupOutputSchema = z.object({
  setupComplete: z.boolean(),
  username: z.string(),
});

const SetupSetOutputSchema = z.object({
  success: z.literal(true),
  settings: z.record(z.string(), z.string()),
  warnings: z.array(z.string()).optional(),
  // Post-mutation Gist checkpoint failure (#1440). Optional: absent on clean runs.
  gistSyncWarning: z.string().optional(),
});

const SetupCompleteOutputSchema = z.object({
  setupComplete: z.literal(true),
  config: z.object({
    githubUsername: z.string(),
    maxActivePRs: z.number(),
    dormantThresholdDays: z.number(),
    approachingDormantDays: z.number(),
    languages: z.array(z.string()),
    labels: z.array(z.string()),
    projectCategories: z.array(z.string()),
    preferredOrgs: z.array(z.string()),
    scope: z.array(z.string()),
    persistence: z.enum(['local', 'gist']),
  }),
});

const SetupRequiredOutputSchema = z.object({
  setupRequired: z.literal(true),
  prompts: z.array(
    z.object({
      setting: z.string(),
      prompt: z.string(),
      current: z.union([z.string(), z.number(), z.array(z.string()), z.null()]),
      required: z.boolean().optional(),
      default: z.union([z.string(), z.number(), z.array(z.string())]).optional(),
      type: z.string().optional(),
    }),
  ),
});

export const SetupOutputSchema = z.union([SetupSetOutputSchema, SetupCompleteOutputSchema, SetupRequiredOutputSchema]);

const ConfigKeyDefSchema = z.object({}).passthrough();

const ConfigGetOutputSchema = z.object({
  config: z.record(z.string(), z.unknown()),
  // Where each machine-local path shown comes from (#1950, #2010).
  machinePathSources: z.record(z.string(), z.string()).optional(),
});

const ConfigSetOutputSchema = z.object({
  success: z.literal(true),
  key: z.string(),
  value: z.string(),
  // Setup's warnings when a setup-scoped key is set through config (#1913).
  warnings: z.array(z.string()).optional(),
  // Post-mutation Gist checkpoint failure (#1440). Optional: absent on clean runs.
  gistSyncWarning: z.string().optional(),
});

const ConfigListKeysOutputSchema = z.object({
  keys: z.array(ConfigKeyDefSchema),
});

// `config <key>` with no value: one setting, null when unset (#2201).
const ConfigValueOutputSchema = z.object({
  key: z.string(),
  value: z.unknown(),
});

export const ConfigCommandOutputSchema = z.union([
  ConfigGetOutputSchema,
  ConfigSetOutputSchema,
  ConfigListKeysOutputSchema,
  ConfigValueOutputSchema,
]);

export const MoveOutputSchema = z.object({
  url: z.string(),
  target: z.enum(['attention', 'waiting', 'shelved', 'auto']),
  description: z.string(),
  // Post-mutation Gist checkpoint failure (#1370). Optional: absent on clean runs.
  gistSyncWarning: z.string().optional(),
});

const PRTemplateSchema = z.object({ source: z.string(), template: z.string() });

export const PRTemplateOutputSchema = z.object({
  template: z.string().nullable(),
  source: z.string().nullable(),
  templates: z.array(PRTemplateSchema),
  error: z.string().optional(),
});

/**
 * Output of the `repo-vet` CLI command (#1271, follow-up to #1242).
 *
 * Validates the full nested shape so a refactor that drops or
 * mis-types one of these fields trips `outputJsonValidated` rather
 * than silently shipping a broken envelope (#1245 contract pattern,
 * matching `ComplianceScoreOutputSchema` below).
 */
const RepoVetMetaSchema = z.object({
  stars: z.number(),
  forks: z.number(),
  openIssues: z.number(),
  watchers: z.number(),
  isArchived: z.boolean(),
  lastPushed: z.string(),
  createdAt: z.string(),
});
export const RepoVetOutputSchema = z.object({
  repoSlug: z.string(),
  fetchedAt: z.string(),
  repoMeta: RepoVetMetaSchema,
  prMergeTime: z.object({
    avgDays: z.number().nullable(),
    medianDays: z.number().nullable(),
    sampleSize: z.number().int().nonnegative(),
    sourceWindowDays: z.literal(90),
  }),
  mergeRate: z.object({
    merged: z.number().int().nonnegative(),
    opened: z.number().int().nonnegative(),
    percent: z.number().nullable(),
    windowDays: z.literal(90),
    /**
     * True when the repo opens more PRs in 90 days than were read (#2168):
     * the rate and `prMergeTime` then cover only PRs opened since
     * `coveredSince`, and lean low because recent PRs are often still open.
     */
    incomplete: z.boolean().optional(),
    coveredSince: z.string().optional(),
    /**
     * Why the rate and `prMergeTime` are unknown and left out of the score
     * (#2223); the verdict is then at best `proceed_with_caution`.
     */
    unknownReason: z.enum(['lands_by_closing', 'too_early']).optional(),
  }),
  maintainerActivity: z.object({
    lastCommitISO: z.string().nullable(),
    contributorsLast90d: z.number().int().nonnegative(),
    lastReleaseISO: z.string().nullable(),
    /**
     * True when the release listing failed for a non-404 reason (5xx,
     * network), so a `null` lastReleaseISO means "could not determine"
     * rather than "confirmed no releases". The release-list analogue of
     * `communityHealth.incomplete` (#1373).
     */
    releasesIncomplete: z.boolean().optional(),
  }),
  communityHealth: z.object({
    contributing: z.boolean(),
    issueTemplates: z.boolean(),
    prTemplate: z.boolean(),
    codeOfConduct: z.boolean(),
    /**
     * True when at least one community-health probe failed for a non-404
     * reason (auth, rate-limit, 5xx). The boolean flags above stay
     * `false` for unprobed paths in that case, so consumers should treat
     * the false flags as "could not determine" rather than "confirmed
     * absent" when this is set.
     */
    incomplete: z.boolean().optional(),
  }),
  rubricScore: z.number(),
  rubricVerdict: z.enum(['recommended', 'proceed_with_caution', 'avoid']),
  /**
   * Score components (#1465): two distinct 1–10 numbers share this envelope.
   * `rubricScore` above is the fresh HEALTH score (the repo's current public
   * signals, weighted per docs/repo-scores.md §Health score — the name
   * predates the split and is kept for back-compat). `historyScore` is the
   * cached HISTORY score: the user's own merge outcomes in this repo, from
   * `state.repoScores` (repo-score-manager.ts). Absent when the user has no
   * cached score for the repo. They diverge whenever repo health changed
   * since the user's last merge there — consumers must never present one as
   * the other. Deliberately unbounded like the persisted RepoScore.score
   * source (state-schema validates plain z.number(); v1-era state was
   * migrated verbatim) — bounds here would turn a legacy out-of-range
   * stored score into a hard --json contract throw (#1465 review).
   */
  historyScore: z.number().optional(),
  /**
   * The repo's contribution policy (#1953): the user's record, else what this
   * run read from CONTRIBUTING and the PR template; the blocklist reads as a
   * ban. Not stored (`vet` stores it). Absent when nothing is known.
   */
  policy: RepoPolicySummarySchema.optional(),
});
/**
 * The CLI wrapper renames the core function's `repo` metadata object to
 * `repoMeta` so the top-level slug doesn't collide with it. The TS type
 * is derived from the Zod schema so any drift between schema and type
 * fails at compile time.
 */
export type RepoVetOutput = z.infer<typeof RepoVetOutputSchema>;

const ComplianceCheckSchema = z.object({
  status: z.enum(['pass', 'warn', 'fail']),
  weight: z.number(),
  detail: z.string(),
});

export const ComplianceScoreOutputSchema = z.object({
  pr: z.object({
    repo: z.string(),
    number: z.number().int().nonnegative(),
    title: z.string(),
    url: z.string(),
  }),
  score: z.number().int().min(0).max(100),
  rating: z.enum(['ready', 'minor', 'fix_first', 'significant_work']),
  emoji: z.enum(['🌟', '✅', '⚠️', '❌']),
  checks: z.object({
    issueReference: ComplianceCheckSchema,
    description: ComplianceCheckSchema,
    focusedChanges: ComplianceCheckSchema,
    tests: ComplianceCheckSchema,
    title: ComplianceCheckSchema,
    branch: ComplianceCheckSchema,
  }),
});
export type ComplianceScoreOutput = z.infer<typeof ComplianceScoreOutputSchema>;

const ParsedIssueItemSchema = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  tier: z.string(),
  group: z.string().optional(),
  url: z.string(),
  score: z.number().optional(),
});

export const ParseIssueListOutputSchema = z.object({
  available: z.array(ParsedIssueItemSchema),
  completed: z.array(ParsedIssueItemSchema),
  blocked: z.array(ParsedIssueItemSchema),
  availableCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  blockedCount: z.number().int().nonnegative(),
});

const NewFileInfoSchema = z.object({
  path: z.string(),
  referencedBy: z.array(z.string()),
  isIntegrated: z.boolean(),
  suggestedEntryPoints: z.array(z.string()).optional(),
});

export const CheckIntegrationOutputSchema = z.object({
  newFiles: z.array(NewFileInfoSchema),
  unreferencedCount: z.number().int().nonnegative(),
});

const FormatterNameSchema = z.enum([
  'prettier',
  'eslint',
  'biome',
  'black',
  'ruff',
  'rustfmt',
  'gofmt',
  'clang-format',
  'rubocop',
  'oxfmt',
]);

const DetectedFormatterSchema = z.object({
  name: FormatterNameSchema,
  configPath: z.string(),
  fixCommand: z.string(),
  checkCommand: z.string(),
  supportsFileArgs: z.boolean(),
});

const CIFormatterDiagnosisSchema = z.object({
  isFormattingFailure: z.boolean(),
  formatter: FormatterNameSchema.optional(),
  fixCommand: z.string().optional(),
  evidence: z.array(z.string()),
});

export const DetectFormattersOutputSchema = z.object({
  formatters: z.array(DetectedFormatterSchema),
  packageJsonScripts: z.array(z.object({ name: z.string(), command: z.string() })),
  repoPath: z.string(),
  ciDiagnosis: CIFormatterDiagnosisSchema.optional(),
});

const LocalRepoInfoSchema = z.object({
  path: z.string(),
  exists: z.boolean(),
  currentBranch: z.string().nullable(),
});

export const LocalReposOutputSchema = z.object({
  repos: z.record(z.string(), LocalRepoInfoSchema),
  scanPaths: z.array(z.string()),
  cachedAt: z.string(),
  fromCache: z.boolean(),
});

/** One prepared branch as `overnight push-prep` (#1698) handled it. */
const PushPrepResultSchema = z.object({
  url: z.string(),
  branch: z.string(),
  /** `skipped`: a gate said no (nothing to fix tonight). `failed`: the push itself broke. */
  status: z.enum(['pushed', 'planned', 'skipped', 'failed']),
  remote: z.string().optional(),
  repo: z.string().optional(),
  /** Always under `refs/heads/prep/`. */
  ref: z.string().startsWith('refs/heads/prep/').optional(),
  compareUrl: z.string().optional(),
  reason: z.string().optional(),
});

/** `overnight report` (#1698): the morning report from wherever it is readable. */
export const OvernightReportOutputSchema = z.object({
  runAt: z.string(),
  reportPath: z.string(),
  source: z.enum(['local', 'gist', 'none']),
  content: z.string().nullable(),
});

export const OvernightPushPrepOutputSchema = z.object({
  dryRun: z.boolean(),
  login: z.string(),
  reportPath: z.string(),
  results: z.array(PushPrepResultSchema),
  pushed: z.number().int().nonnegative(),
  planned: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  /** Any failed push makes the CLI exit 1, so a scheduler sees it. */
  failed: z.number().int().nonnegative(),
  /** The report file was missing and has been recreated with only the prepared section. */
  reportRecreated: z.literal(true).optional(),
  /** The pushes and state are recorded, but the report file could not be rewritten. */
  reportWarning: z.string().optional(),
  gistSyncWarning: z.string().optional(),
});

/**
 * Compact summary of an issue's first linked PR, surfaced on candidate
 * outputs (#97 / scout 0.9.0). `isStalled` is `true` when the PR is open
 * and has not been updated for `STALLED_PR_THRESHOLD_DAYS` (default 30) —
 * a revive-opportunity signal callers can render or filter on.
 *
 * `state` mirrors autopilot's existing tri-state classifier (`'merged'` is
 * folded in from scout's `merged: true` boolean), not scout's raw enum.
 */
export interface CandidateLinkedPR {
  number: number;
  state: 'open' | 'closed' | 'merged';
  url: string;
  /** ISO timestamp of the PR's last update (when scout surfaces it). */
  updatedAt?: string;
  /** True when the PR is open AND `updatedAt` is more than 30 days old. */
  isStalled: boolean;
}

/**
 * One candidate row in `SearchOutput`/`FeaturesOutput`. Extracted so the
 * features command can reuse the exact contract `runSearch` already
 * publishes — keeping the two outputs structurally identical for everything
 * except the bucket-specific `horizon` annotation.
 */
export interface SearchCandidate {
  issue: {
    repo: string;
    repoUrl: string;
    number: number;
    title: string;
    url: string;
    labels: string[];
  };
  recommendation: 'approve' | 'skip' | 'needs_review';
  reasonsToApprove: string[];
  reasonsToSkip: string[];
  searchPriority: SearchPriority;
  /** Set when the `complexIssues` setting unlocked this repo: size is not a reason to pass on the issue. */
  complexityUnlocked?: true;
  /** 0-100 scale composite viability score. Sanitized on the boundary (#1043): out-of-contract values are coerced to 0 and logged. */
  viabilityScore: number;
  /**
   * Success-likelihood score (1-10) computed from the autopilot-tracked
   * repoScore. Scout's `search` does not emit per-candidate projectHealth, so
   * scout-side signals are treated as unknown; unscored repos score 1. See
   * #1043.
   */
  grade: {
    score: number;
    reason: string;
  };
  repoScore?: {
    /** 1-10 scale repository quality score */
    score: number;
    mergedPRCount: number;
    closedWithoutMergeCount: number;
    isResponsive: boolean;
    lastMergedAt?: string;
  };
  /**
   * First linked PR on the issue, when scout surfaced one. Optional —
   * absent when no linked PR exists. `isStalled` flags revive
   * opportunities (open PR + no updates for 30+ days, scout 0.9.0 #97).
   */
  linkedPR?: CandidateLinkedPR;
  /** Strategy-bias sort boost from scout (#1244); absent when unboosted. */
  boostScore?: number;
  /** Human-readable boost explanations, e.g. "repo affinity: vercel/next.js". */
  boostReasons?: string[];
  /** True when this candidate filled a diversity slot (#1244). */
  diversitySlot?: boolean;
  /** The repo's stored contribution policy (#1953), when one is recorded. */
  policy?: RepoPolicySummary;
}

export interface SearchOutput {
  candidates: SearchCandidate[];
  excludedRepos: string[];
  /** Repos filtered from search results for banning AI-assisted contributions: `config.aiPolicyBlocklist` plus bans the user confirmed with `policy set` (#108, #1953). */
  aiPolicyBlocklist: string[];
  /** Candidates dropped because the authenticated user already has an open PR
   * linked to the issue (#1354). Surfaced as a count so the filter is visible. */
  hiddenOwnPRCount: number;
  /** Repos left out of discovery because they are at the per-repo open-PR
   * cap (`maxOpenPRsColdRepo` / `maxOpenPRsPerRepo`); empty when none. */
  reposAtCap: string[];
  /**
   * Stored `banned` contribution policies (#1953). Reviewed ones are in
   * `aiPolicyBlocklist` and filtered; unreviewed ones (vet read them from the
   * docs) stay searchable, and their candidates carry `policy`. Absent when none.
   */
  policyBannedRepos?: Array<{ repo: string; reviewedByUser: boolean }>;
  /** Set when the seen-set write could not be pushed to the Gist (#1629);
   * the local cache has it but the next startup's Gist refetch will drop it. */
  gistSyncWarning?: string;
  /** Present when rate limits affected the search — either low pre-flight quota or mid-search rate limit hits (#100). */
  rateLimitWarning?: string;
  /**
   * Set when the surfaced issues and the rotation cursor could not be saved
   * (another process wrote state at that moment, a held lock, a full disk;
   * #2200). `candidates` is complete all the same; the next search may show
   * these issues again. Absent when the save worked.
   */
  seenRecordError?: string;
  /**
   * Scout's explanation when no phase found a candidate (#2139), including any
   * phase that failed. `candidates` is then empty. When no phase completed
   * the search is an error instead.
   */
  noResultsMessage?: string;
  /**
   * Set when the configured skipped-issues file exists but could not be read
   * (#1448). The search ran with an EMPTY skip list, so explicitly-skipped
   * issues may appear in `candidates`. Absent on success.
   */
  skipListUnavailable?: boolean;
}

/** Horizon classification stamped on each features-mode candidate. */
export type FeaturesHorizon = 'quick-win' | 'bigger-bet';

/** A `SearchCandidate` augmented with its features-mode horizon. */
export type FeaturesCandidate = SearchCandidate & {
  horizon: FeaturesHorizon;
};

export interface FeaturesOutput {
  /** "Quick-win" bucket: feature-scoped issues without strong commitment markers (no milestone, no roadmap, no bigger-bet labels). */
  quickWins: FeaturesCandidate[];
  /** "Bigger-bet" bucket: feature-scoped issues that carry maintainer-commitment signals (milestone, roadmap, bigger-bet label). */
  biggerBets: FeaturesCandidate[];
  /** Repos that qualified as anchors for this run (3+ merged PRs, configurable). Empty when the user has no anchor repos yet. */
  anchorRepos: string[];
  /** Human-friendly explainer shown when neither bucket has results (no anchors, or anchors but no open feature opportunities). `null` on success. */
  message: string | null;
  /** Present when rate limits affected the search. Mirrors `SearchOutput.rateLimitWarning`. */
  rateLimitWarning?: string;
}

export interface TrackOutput {
  pr: {
    repo: string;
    number: number;
    title: string;
    url: string;
    /** Aggregate CI status of the PR's head commit, as `daily` computes it. */
    ciStatus: CIStatus;
    /** Names of the failing checks (empty unless `ciStatus` is `failing`). */
    failingCheckNames: string[];
    /**
     * The 5-state CI categorization (#1272) the pr-health-checker agent reads
     * (#2164): derived from `ciStatus` and the classified failing checks by the
     * same `categorizeCIStatus()` the daily digest uses.
     */
    ciCategorization: CIStatusCategorization;
  };
  /**
   * Present when the CI lookup failed (a 5xx, a network error, unreadable
   * check runs): `ciStatus` is then `unknown` and `ciCategorization` is
   * `not_running` for that reason, not because the repo has no CI. Absent
   * when the status was read.
   */
  warnings?: string[];
}

export interface ConfigOutput {
  /** `issueListPath` and `skippedIssuesPath` are this machine's values in effect (#1950). */
  config: AgentState['config'];
  /**
   * Where each shown path comes from: `set`, `adopted` or `probe` for a value
   * in this machine's `local-config.json`, `synced` for the shared config
   * fallback. Omitted when neither path is configured.
   */
  machinePathSources?: Partial<
    Record<'issueListPath' | 'skippedIssuesPath' | 'localRepoScanPaths', 'set' | 'adopted' | 'probe' | 'synced'>
  >;
}

/** Info about a detected issue list file */
export interface IssueListInfo {
  path: string;
  source: 'configured' | 'auto-detected';
  availableCount: number;
  completedCount: number;
  /** Vetted items blocked on an outside condition; not counted in `availableCount` (#1730). */
  blockedCount: number;
  skippedIssuesPath?: string;
  /**
   * Set when the issue list file was detected but could not be read (#1448).
   * In that case `availableCount`/`completedCount` are 0 because the content
   * was unreadable, NOT because the list is empty — consumers should not
   * treat the counts as authoritative. Absent on success.
   */
  readError?: string;
}

/**
 * Output of the startup command (combines auth, setup, daily, dashboard, issue list).
 *
 * Three valid shapes:
 * 1. Setup incomplete: { version, setupComplete: false }
 * 2. Auth failure: { version, setupComplete: true, authError: "..." }
 * 3. Success: { version, setupComplete: true, daily, dashboardUrl?, issueList? }
 */
export interface StartupOutput {
  version: string;
  setupComplete: boolean;
  /** True when username was auto-detected on first run (zero-config). */
  autoDetected?: boolean;
  authError?: string;
  daily?: DailyOutput;
  /** URL of the interactive SPA dashboard server, when running (e.g., "http://127.0.0.1:3000") */
  dashboardUrl?: string;
  /**
   * Set when the dashboard launch or refresh failed (assets missing, port
   * conflict, spawn error, etc.). The dashboard is always attempted, so JSON
   * consumers — which previously saw only a missing `dashboardUrl` — now have
   * a structured signal to surface or recover from the failure.
   */
  dashboardError?: string;
  /**
   * Status of the dashboard SPA build that ran (or didn't) before this
   * startup invocation (#1293). Populated by the workflow shell via
   * `OSS_DASHBOARD_BUILD_STATUS`; absent when the CLI is invoked outside
   * the plugin workflow:
   * - `'fresh'` — built artifact was up-to-date, no rebuild attempted.
   * - `'rebuilt'` — rebuild ran and succeeded.
   * - `'failed'` — rebuild ran and failed; `dashboardUrl` may serve stale
   *    or missing assets until the build is fixed.
   * - `'missing-pnpm'` — rebuild was needed but pnpm (required for the
   *    workspace dependency) was unavailable.
   */
  dashboardBuildStatus?: 'fresh' | 'rebuilt' | 'failed' | 'missing-pnpm';
  /**
   * Last few lines of the dashboard build log when `dashboardBuildStatus`
   * is `'failed'` or `'missing-pnpm'`. Surfaced by the workflow as a
   * one-line warning so the user sees what broke without leaving `/oss`.
   */
  dashboardBuildErrorTail?: string;
  issueList?: IssueListInfo;
  /**
   * Freshness of the latest overnight run (#1574): when it ran, where the
   * morning report is, and how much it prepared or queued. Absent until the
   * first `overnight` run.
   */
  overnight?: import('../commands/overnight.js').OvernightFreshness;
  /**
   * Overnight worktrees and rejected state copies past retention under the
   * data directory (#2049), counted from directory listings. Absent when the
   * count failed. `oss-autopilot cleanup` says which worktrees are removable.
   */
  staleData?: import('../core/stale-data.js').StaleDataCounts;
}

/**
 * Compact version of StartupOutput for reduced JSON payload (#763).
 * Derived from StartupOutput with CompactDailyOutput substituted for DailyOutput.
 * Using Omit ensures new fields added to StartupOutput are automatically included.
 */
export type CompactStartupOutput = Omit<StartupOutput, 'daily'> & {
  daily?: CompactDailyOutput;
};

/**
 * Convert a full StartupOutput to the compact format (#763).
 * Uses destructuring to auto-forward any new fields added to StartupOutput.
 */
export function toCompactStartupOutput(output: StartupOutput): CompactStartupOutput {
  const { daily, ...rest } = output;
  return {
    ...rest,
    daily: daily ? toCompactDailyOutput(daily) : undefined,
    dashboardUrl: output.dashboardUrl,
    dashboardError: output.dashboardError,
    issueList: output.issueList,
  };
}

/** A single parsed issue from a markdown list (#82) */
export interface ParsedIssueItem {
  repo: string;
  number: number;
  title: string;
  tier: string;
  /** Text of a `###` heading nested under the `##` tier (repo heading, blocker note) (#1730). */
  group?: string;
  url: string;
  score?: number;
}

/** Output of the parse-issue-list command (#82) */
export interface ParseIssueListOutput {
  available: ParsedIssueItem[];
  completed: ParsedIssueItem[];
  /** Vetted but blocked on an outside condition; excluded from `availableCount` (#1730). */
  blocked: ParsedIssueItem[];
  availableCount: number;
  completedCount: number;
  blockedCount: number;
}

/** Info about a new file's integration status (#83) */
export interface NewFileInfo {
  path: string;
  referencedBy: string[];
  isIntegrated: boolean;
  suggestedEntryPoints?: string[];
}

/** Output of the check-integration command (#83) */
export interface CheckIntegrationOutput {
  newFiles: NewFileInfo[];
  unreferencedCount: number;
}

/**
 * Status of a re-vetted issue from the curated list (#764, #1494).
 *
 * As of #1494 the status is driven by the deterministic verify-issue verdict
 * (closing-vs-mention aware) rather than scout's substring heuristic:
 * - `at_risk` — verify found an open *mention* (cross-reference, not a closing
 *   PR) or a merged closing PR awaiting issue close. Previously collapsed into
 *   `claimed`/`has_pr`; the point of #1353.
 * - `own_open_pr` — the authenticated user already has an open closing PR.
 *
 * `has_pr` / `has_stalled_pr` (scout 0.9.0 #97) now only arise on the fallback
 * path when verify itself errored and we drop back to scout's heuristic; they
 * are kept for back-compat.
 */
export type VetListItemStatus =
  'still_available' | 'claimed' | 'closed' | 'has_pr' | 'has_stalled_pr' | 'at_risk' | 'own_open_pr' | 'error';

/** The deterministic verify-issue facts `vet` and `vet-list` report (#1494, #2166). */
export interface VerificationSummary {
  verdict: IssueAvailabilityVerdict;
  verdictReason: string;
  state: IssueVerification['state'];
  stateReason: IssueVerification['stateReason'];
  assignees: string[];
  linkedPRs: VerifiedLinkedPR[];
}

/** Output of the vet-list command (#764). */
export interface VetListOutput {
  results: Array<
    VetOutput & {
      listStatus: VetListItemStatus;
      errorMessage?: string;
      /**
       * Set when the deterministic verify-issue check itself failed for this
       * entry (#1494). Its presence is the explicit signal that `listStatus`
       * is NOT authoritative — it came from the scout heuristic fallback (or is
       * `error`), and the row should be re-verified before acting on it. Pairs
       * with an absent `verification`; never set when `verification` is present.
       */
      verifyError?: string;
      /**
       * The deterministic verify-issue facts behind `listStatus` (#1494).
       * Present whenever verification succeeded for the entry; absent only when
       * verify itself errored (then `listStatus` comes from the scout fallback
       * and `verifyError` records why).
       */
      verification?: VerificationSummary;
    }
  >;
  summary: {
    total: number;
    stillAvailable: number;
    claimed: number;
    closed: number;
    hasPR: number;
    /** Open linked PRs that haven't been touched in 30+ days (scout 0.9.0 #97). Surfaced as revive opportunities, not auto-dropped. */
    hasStalledPR: number;
    /** Open mention-only cross-references or a merged closing PR awaiting issue close (#1494 / #1353). */
    atRisk: number;
    /** The authenticated user already has an open closing PR (#1494 / #1354). */
    ownOpenPr: number;
    errors: number;
  };
  pruneResult?: {
    removedCount: number;
    /**
     * Set when the prune read/write failed (#1448); `removedCount` is 0 in
     * that case and the list file is unchanged. Absent on a successful prune.
     */
    error?: string;
  };
  /** Set when the vet-time predictions (#1824) could not be saved locally. */
  pickRecordError?: string;
  /** Set when the saved predictions could not be pushed to the Gist. */
  gistSyncWarning?: string;
}

/** Output of the vet command */
export interface VetOutput {
  issue: {
    repo: string;
    number: number;
    title: string;
    url: string;
    labels: string[];
  };
  recommendation: 'approve' | 'skip' | 'needs_review';
  reasonsToApprove: string[];
  reasonsToSkip: string[];
  /** Set when the `complexIssues` setting unlocked this repo: size is not a reason to pass on the issue. */
  complexityUnlocked?: true;
  projectHealth: unknown;
  vettingResult: unknown;
  /**
   * Result of scout's anti-LLM policy scan over CONTRIBUTING.md /
   * CODE_OF_CONDUCT.md / README.md (#979). When `matched` is true the issue
   * should be skipped — the project explicitly disallows AI-generated
   * contributions.
   */
  antiLLMPolicy?: {
    matched: boolean;
    matchedKeywords: string[];
    sourceFile: string | null;
  };
  /**
   * Classification of the issue's first linked PR (#978). `'none'` when
   * no linked PR exists. The other buckets distinguish whether the user
   * already has work in flight vs. a competing contributor.
   */
  linkedPRClassification?:
    'none' | 'user_open' | 'user_closed' | 'user_merged' | 'other_open' | 'other_closed' | 'other_merged';
  /**
   * Compact linked-PR summary (#97 / scout 0.9.0). Present when the issue
   * has a linked PR; absent otherwise. `isStalled` flags open PRs that
   * haven't been touched in 30+ days as revive opportunities.
   */
  linkedPR?: CandidateLinkedPR;
  /**
   * The verify-issue verdict (#2166). A `closed`, `taken` or `own-open-pr`
   * verdict makes the recommendation `skip`. Absent when the check failed
   * (`verifyError` says why) or a work claim already ruled the issue out.
   */
  verification?: VerificationSummary;
  /**
   * Why the verify-issue check failed: the recommendation then rests on scout's
   * weaker linked-PR check, so an `approve` is returned as `needs_review`.
   */
  verifyError?: string;
  /**
   * The live implementation claim on this issue (#1856), when a session is
   * already building a fix for it. The recommendation is then `skip` and
   * `reasonsToSkip` names the session; `vet-list` files the item as claimed.
   */
  workClaim?: WorkClaim;
  /**
   * Optional SLM pre-triage classification (#1122). Populated when the
   * user has set `slmTriageModel` and a local Ollama instance answered
   * within the timeout. `null` otherwise.
   */
  slmTriage?: {
    decision: 'pursue' | 'investigate' | 'skip';
    confidence: 'high' | 'medium' | 'low';
    reasons: string[];
    modelVersion: string;
  } | null;
  /** Success-likelihood score (#858, 1-10): predicts whether a PR will merge. */
  grade: {
    score: number;
    reason: string;
  };
  /**
   * Present only when the issue's repo is at the per-repo open-PR cap or is
   * in `excludeRepos`; `reason` says which.
   */
  repoCap?: RepoCapStatus;
  /**
   * The repo's contribution policy (#1953): what this vet read from its docs,
   * or the user's record when one is set, with `config.aiPolicyBlocklist`
   * read as a ban. `banned` makes the recommendation `skip`. Absent when
   * nothing is known. Quoted lines: `policy get`.
   */
  policy?: RepoPolicySummary;
  /** Set when the vet-time prediction (#1824) could not be saved locally. */
  pickRecordError?: string;
  /** Set when the saved prediction could not be pushed to the Gist. */
  gistSyncWarning?: string;
}

/** Output of the comments command */
export interface CommentsOutput {
  pr: {
    title: string;
    state: string;
    mergeable: boolean | null;
    head: string;
    base: string;
    url: string;
  };
  reviews: Array<{
    user: string | undefined;
    state: string;
    body: string | null;
    submittedAt: string | null;
  }>;
  reviewComments: Array<{
    user: string | undefined;
    body: string;
    path: string;
    createdAt: string;
  }>;
  issueComments: Array<{
    user: string | undefined;
    body: string | undefined;
    createdAt: string;
  }>;
  summary: {
    reviewCount: number;
    inlineCommentCount: number;
    discussionCommentCount: number;
  };
  /** Non-fatal warnings (e.g. stale-cache fallback, #1193). Always present; empty on clean runs. */
  warnings?: DailyWarning[];
}

/** Output of the post command */
export interface PostOutput {
  commentUrl: string;
  url: string;
  /** Posted with `--allow-script-mismatch` over a script mismatch (#1909). */
  scriptMismatchWarning?: string;
}

/** Output of the claim command */
export interface ClaimOutput {
  commentUrl: string;
  issueUrl: string;
  /** Set when the post-mutation Gist checkpoint failed; the local mutation succeeded (#1370). */
  gistSyncWarning?: string;
  /**
   * Set when the claim comment posted to GitHub but saving the tracked issue
   * to local state threw (#1448) — the claim is live but UNTRACKED, so daily
   * runs will not monitor it. Absent on success.
   */
  stateSaveWarning?: string;
  /** Claimed with `--allow-script-mismatch` over a script mismatch (#1909). */
  scriptMismatchWarning?: string;
}

/** Info about a local git clone (#84) */
export interface LocalRepoInfo {
  path: string;
  exists: boolean;
  currentBranch: string | null;
}

/** Output of the local-repos command (#84) */
export interface LocalReposOutput {
  repos: Record<string, LocalRepoInfo>;
  scanPaths: string[];
  cachedAt: string;
  fromCache: boolean;
}

/** Output of the detect-formatters command. Extends FormatterDetectionResult with optional CI diagnosis. */
export interface DetectFormattersOutput extends FormatterDetectionResult {
  ciDiagnosis?: CIFormatterDiagnosis;
}

/** Output of the stats command */
export interface StatsOutput extends ContributionStats {
  mergeRateFormatted: string;
  username: string;
}

/**
 * True when the command's own payload already reports gist-init degradation
 * as a structured `warnings[{phase:'gist-init'}]` entry (#1444). The same
 * condition used to be double-reported in a single `daily --json` payload —
 * `envelope.gistInitWarning` AND `data.warnings` carried it in two prose
 * variants — so the envelope suppresses its duplicate when the structured
 * entry is present. Keyed on the warning's phase (not its prose) so the two
 * surfaces cannot drift apart again.
 */
function dataCarriesGistInitWarning(data: unknown): boolean {
  if (data === null || typeof data !== 'object') return false;
  const warnings = (data as { warnings?: unknown }).warnings;
  return (
    Array.isArray(warnings) &&
    warnings.some((w) => w !== null && typeof w === 'object' && (w as { phase?: unknown }).phase === 'gist-init')
  );
}

/**
 * Wrap data in a standard JSON output envelope
 */
export function jsonSuccess<T>(data: T): JsonOutput<T> {
  return {
    success: true,
    data,
    timestamp: new Date().toISOString(),
    ...(envelopeGistWarning && !dataCarriesGistInitWarning(data) && { gistInitWarning: envelopeGistWarning }),
  };
}

/**
 * Create an error JSON output
 */
export function jsonError(message: string, errorCode?: ErrorCode): JsonOutput<never> {
  return {
    success: false,
    error: message,
    errorCode,
    timestamp: new Date().toISOString(),
    ...(envelopeGistWarning && { gistInitWarning: envelopeGistWarning }),
  };
}

/**
 * Print an envelope with the waiting state notices (#2183). Only a command
 * whose reader shows them to the user may clear them: a subagent or a script
 * can run any other one first and never mention what it saw.
 */
function printEnvelope(envelope: JsonOutput, shouldClearNotices = false): void {
  const stateNotices = shouldClearNotices ? takeStateNotices() : peekStateNotices();
  console.log(JSON.stringify({ ...envelope, ...(stateNotices.length > 0 && { stateNotices }) }, null, 2));
}

/**
 * Output JSON to stdout
 */
export function outputJson<T>(data: T, options: { clearStateNotices?: boolean } = {}): void {
  printEnvelope(jsonSuccess(data), options.clearStateNotices);
}

/**
 * Output error JSON to stdout (sets success: false)
 */
export function outputJsonError(message: string, errorCode?: ErrorCode): void {
  printEnvelope(jsonError(message, errorCode));
}

/**
 * Validate `data` against a Zod schema and wrap the result in the standard
 * JSON output envelope (#1105 long-term ask from #965).
 *
 * Throws a contract-drift `Error` if `data` doesn't match the schema. The
 * error's message lists the failing field paths so a developer can find the
 * drift quickly. Use this at the `--json` boundary of every CLI command —
 * whenever the producer adds, renames, or drops a field that doesn't match
 * the schema, the test harness fails immediately rather than silently
 * shipping a contract break to consumers (plugin layer, MCP server,
 * downstream scripts).
 *
 * @example
 *   import { formatJson, StatusOutputSchema } from '../formatters/json.js';
 *   const envelope = formatJson(StatusOutputSchema, await runStatus());
 *   console.log(JSON.stringify(envelope, null, 2));
 */
export function formatJson<T>(schema: ZodType<T>, data: unknown): JsonOutput<T> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.length > 0 ? i.path.join('.') : '<root>'}: ${i.message}`)
      .join('; ');
    throw new Error(`--json contract drift: command output does not match its declared schema. ${issues}`);
  }
  return jsonSuccess(result.data);
}

/**
 * `outputJson(data)` plus Zod validation. Same throwing semantics as
 * {@link formatJson}; the validated envelope is what gets printed.
 */
export function outputJsonValidated<T>(schema: ZodType<T>, data: unknown): void {
  printEnvelope(formatJson(schema, data));
}

export {
  type ActionableIssueType,
  type ActionMenuItem,
  type CapacityAssessment,
  type ActionableIssue,
  type CompactActionableIssue,
  type ActionMenu,
} from '../core/types.js';
