/**
 * Core module exports
 * Re-exports all core functionality for convenient imports
 */

export {
  StateManager,
  getStateManager,
  getStateManagerAsync,
  ensureGistPersistence,
  bootstrapGistBestEffort,
  unknownPersistenceModeWarning,
  type GistPersistenceStatus,
  maybeCheckpoint,
  resetStateManager,
  type Stats,
  type ReleaseIssueResult,
} from './state.js';
export {
  renderGistWarning,
  renderUnknownModeWarning,
  type GistHealth,
  type GistHealthDegradedCause,
  type GistWarningCause,
} from './gist-health.js';
export { peekStateNotices, takeStateNotices } from './state-notices.js';
export { GistStateStore } from './gist-state-store.js';
export {
  guidelinesFilename,
  repoFromGuidelinesFilename,
  GUIDELINES_FILE_PREFIX,
  GUIDELINES_MAX_BYTES,
  GuidelinesNotAvailableError,
  GuidelinesTooLargeError,
} from './guidelines-store.js';
export {
  PRMonitor,
  type PRCheckFailure,
  type FetchPRsResult,
  computeDisplayLabel,
  classifyCICheck,
  classifyFailingChecks,
} from './pr-monitor.js';
// Search/vetting now delegated to @oss-scout/core via commands/scout-bridge.ts
export {
  IssueConversationMonitor,
  MAX_DIRECT_ENGAGED_FETCHES,
  type FetchCommentedIssuesOptions,
  type FetchCommentedIssuesResult,
} from './issue-conversation.js';
export {
  isBotAuthor,
  isAcknowledgmentComment,
  isReactionOnlyComment,
  isQuoteReplyTo,
  isStatusNudge,
} from './comment-utils.js';
export {
  wrapUntrustedContent,
  fenceFetchedPR,
  fenceFetchedPRTitles,
  fenceTitlesDeep,
  labelGuidelinesContent,
  GUIDELINES_PROVENANCE_NOTE,
  extractFromFence,
  safeExtractFromFence,
  UNTRUSTED_OPEN_TAG_NAME,
  UNTRUSTED_CLOSE_TAG,
  type UntrustedContentMeta,
} from './untrusted-content.js';
export { getOctokit, checkRateLimit, type RateLimitInfo } from './github.js';
export { parseGitHubUrl, issueRefKey, splitRepo, isOwnRepo } from './urls.js';
export { daysBetween, formatRelativeTime, byDateDescending } from './dates.js';
export {
  getCLIVersion,
  getDataDir,
  resolveDataDir,
  getStatePath,
  getBackupDir,
  getCacheDir,
  stateFileExists,
} from './paths.js';
export {
  getGitHubToken,
  getGitHubTokenAsync,
  requireGitHubToken,
  resetGitHubTokenCache,
  refetchGitHubToken,
  detectGitHubUsername,
} from './auth.js';
export { DEFAULT_CONCURRENCY } from './concurrency.js';
export {
  OssAutopilotError,
  ConfigurationError,
  ValidationError,
  GistPermissionError,
  ConcurrencyError,
  StateLockTimeoutError,
  NewerStateVersionError,
  GistConcurrencyError,
  GistOverwriteError,
  GistDiscoveryError,
  GistFileSizeError,
  GIST_FILE_SIZE_REMEDY,
  assertAttended,
  errorMessage,
  getHttpStatusCode,
  isRateLimitError,
  isRateLimitOrAuthError,
  nonFatalCatch,
  resolveErrorCode,
} from './errors.js';
export { enableDebug, isDebugEnabled, debug, info, warn, timed } from './logger.js';
export { HttpCache, getHttpCache, cachedRequest, type CacheEntry } from './http-cache.js';
export {
  CRITICAL_STATUSES,
  shouldAutoUnshelve,
  shelveReasonsOf,
  withoutShelvedNeedsAddressing,
  applyStatusOverrides,
  computeRepoSignals,
  computeLedgerRepoSignals,
  groupPRsByRepo,
  assessCapacity,
  collectActionableIssues,
  computeActionMenu,
  isCoveredByDismiss,
  toShelvedPRRef,
  buildStarFilter,
  firstMaintainerResponseFromDigest,
  lastReviewStateFromDigest,
} from './daily-logic.js';
// Kept on the public entry for semver only (#1948). These printers live in
// commands/; core modules must not import them, so this re-export stays here
// rather than in daily-logic.ts.
/** @deprecated Since #1948; will be removed in the next major version. */
export { formatActionHint, formatBriefSummary, formatSummary, printDigest } from '../commands/daily-render.js';
export {
  collectEngagedIssues,
  toIssueEngagement,
  LEDGER_LINK_MAX_AGE_DAYS,
  type CollectEngagedIssuesOptions,
  type EngagedIssue,
  type EngagedIssuesInput,
  type EngagedPRLink,
} from './engaged-issues.js';
export { computeContributionStats, type ContributionStats, type ComputeStatsInput } from './stats.js';
export {
  selectClosedPRStatusCandidates,
  toClosedPRStatusUpdate,
  CLOSED_PR_STATUS_WINDOW_DAYS,
  type ClosedPRStatusUpdate,
  type ClosedPRStatusCandidate,
  type IssueLinkedPR,
} from './closed-pr-status.js';
export {
  collectMergedPRNotes,
  groupThanksOnlyAcknowledgments,
  isThanksOnlyNote,
  latestNoteAt,
  omitAcknowledgedViaCarrier,
  scanMergedPR,
  MERGED_PR_NOTES_PRE_MERGE_GRACE_MS,
  type CarrierReply,
  type MergedPRActivity,
  type MergedPRNote,
  type MergedPRNoteKind,
  type MergedPRNotes,
  type MergedPRScan,
} from './merged-pr-notes.js';
export {
  scanReviewedPR,
  REVIEWED_PR_MAX_COMMITS,
  REVIEWED_PR_MAX_QUESTIONS,
  type ReviewedPRActivity,
  type ReviewedPRActivityList,
  type ReviewedPRActor,
  type ReviewedPRCommit,
  type ReviewedPRFollowUp,
  type ReviewedPRQuestion,
  type ReviewedPRQuestionKind,
  type ReviewedPRQuestionReason,
  type ReviewedPRRef,
} from './reviewed-prs.js';
export {
  REVIEWED_PR_SEARCH_MAX_PAGES,
  type CompareStatus,
  type ReviewedPRSearchConfig,
  type ReviewedPRSearchResult,
} from './reviewed-prs-fetch.js';
export { hasThankedContributor, type MergedContribution, type MergedContributionSearch } from './contributor-thanks.js';
export { fetchPRTemplate, type PRTemplateResult } from './pr-template.js';
export {
  classifyLinkedPR,
  isLinkedPRStalled,
  STALLED_PR_THRESHOLD_DAYS,
  type LinkedPR,
  type LinkedPRClassification,
  type LinkedPRState,
} from './linked-pr-classification.js';
export {
  classifyIssueAvailability,
  fetchIssueVerification,
  verifyIssuesBatch,
  MAX_VERIFY_CONCURRENCY,
  RULED_OUT_VERDICTS,
  type BatchVerificationResult,
  type IssueAvailabilityVerdict,
  type IssueVerification,
  type LinkedPRLinkType,
  type VerifiedLinkedPR,
  type VerifyIssueParams,
} from './issue-verification.js';
export {
  classifyAttentionBucket,
  summarizeAttentionBuckets,
  shouldSuggestClose,
  STUCK_CI_THRESHOLD_DAYS,
  DORMANT_FOLLOWUP_THRESHOLD_DAYS,
  type AttentionBucket,
  type AttentionInput,
  type AttentionSummary,
} from './pr-attention.js';
export {
  scanForAntiLLMPolicy,
  type AntiLLMCategory,
  type AntiLLMMatch,
  type AntiLLMScanResult,
} from './anti-llm-policy.js';
/**
 * Formatter detection behind the deprecated detect-formatters command.
 *
 * @deprecated Since #1948; will be removed in the next major version.
 */
export {
  detectFormatters,
  diagnoseCIFormatterFailure,
  getPreferredFormatter,
  type DetectedFormatter,
  type FormatterDetectionResult,
  type CIFormatterDiagnosis,
  type FormatterName,
} from './formatter-detection.js';
export {
  CONFIG_KEY_REGISTRY,
  type ConfigKeyDef,
  type SettableVia,
  type ConfigTrust,
  isKnownKey,
  getKeyDef,
  getKeyTrust,
  getSetupKeys,
  getConfigKeys,
  suggestKey,
  formatUnknownKeyError,
} from './config-registry.js';
export {
  DashboardDataSchema,
  DashboardStatsSchema,
  validateDashboardData,
  type DashboardDataParsed,
} from './dashboard-data-schema.js';
// PR comment bundle types — wire shape consumed by the MCP extract-learnings
// prompt. Re-exported so MCP doesn't have to redeclare the interface and
// silently drift (#1208 M5).
export {
  fetchPRCommentBundle,
  fetchPRCommentBundlesBatch,
  type PRCommentBundle,
  type PRReviewEntry,
  type PRReviewCommentEntry,
  type PRIssueCommentEntry,
} from './pr-comments-fetcher.js';
export * from './types.js';
export { pickSnapshotFromVet, persistPickSnapshots, traitsFromVerification, isFirstInRepo } from './pick-snapshot.js';
export {
  WORK_CLAIM_DEFAULT_TTL_HOURS,
  WORK_CLAIM_FINISHED_TTL_HOURS,
  WORK_CLAIM_MAX_TTL_HOURS,
  workClaimKey,
  isWorkClaimActive,
  activeWorkClaims,
  findWorkClaim,
  heldByOtherSession,
  finishWorkClaim,
  finishedImplementations,
  runningImplementations,
  normalizeWorktreePath,
  checkImplementationClaim,
  workClaimAge,
  describeWorkClaim,
  workClaimVetFields,
  type ImplementationClaimConflict,
  type CheckoutLocation,
} from './work-claims.js';
export { getMachineId } from './machine-id.js';
