/**
 * State management for the OSS Contribution Agent.
 * Thin coordinator that delegates persistence to state-persistence.ts
 * and scoring logic to repo-score-manager.ts.
 */

import * as fs from 'node:fs';
import {
  AgentState,
  TrackedIssue,
  RepoScore,
  RepoScoreUpdate,
  DailyDigest,
  StatusOverride,
  FetchedPRStatus,
  StoredMergedPR,
  StoredClosedPR,
  SearchSeenEntry,
  PickSnapshot,
  OvernightRecord,
  SearchRotation,
  WorkClaim,
} from './types.js';
import { AgentStateSchema, GuidelinesReviewSchema, type GuidelinesReview, type RepoPolicy } from './state-schema.js';
import { activeWorkClaims, finishWorkClaim, workClaimKey } from './work-claims.js';
import { PACING_WINDOW_MS, isoAt } from './pacing.js';
import { CACHES_FILE_NAME, withCaches, withNewestCaches } from './gist-caches.js';
import { mergeStates, parseGistState } from './gist-merge.js';
import { MAX_PICK_SNAPSHOTS, serializeState } from './state-prune.js';
import {
  loadState,
  saveState,
  reloadStateIfChanged,
  createFreshState,
  atomicWriteFileSync,
  assertNotNewerVersion,
  didActOnStateFile,
  hasUsableBackup,
  migrateState,
  stateFileIdentity,
  warnMalformedWorkClaims,
  type LoadRecoveryInfo,
  type StateFileIdentity,
} from './state-persistence.js';
import * as repoScoring from './repo-score-manager.js';
import type { Stats } from './repo-score-manager.js';
import { renameRepo } from './repo-rename.js';
import { debug, warn } from './logger.js';
import {
  errorMessage,
  ConfigurationError,
  ConcurrencyError,
  NewerStateVersionError,
  StateLockTimeoutError,
  GistConcurrencyError,
  GistOverwriteError,
  GistPermissionError,
  isTransientNetworkError,
  GistDiscoveryError,
  GistFileSizeError,
  GIST_FILE_SIZE_REMEDY,
} from './errors.js';
import { queueGistPush } from './gist-push-lock.js';
import { GistStateStore, type OctokitLike } from './gist-state-store.js';
import { preserveRejected } from './stale-data.js';
import { entriesMissing, mergeLocalChoices } from './gist-adoption.js';
import {
  combineCopies,
  createGistModeState,
  inGistMode,
  readOfflineCopy,
  readStateCache,
  readUnsyncedState,
  reportUnmerged,
  saveUnsyncedState,
  setAsideUnsyncedState,
  stampAfter,
  stampOf,
  wholeCopy,
  type HeldCopy,
} from './state-copies.js';
import { recordStateNotice } from './state-notices.js';
import * as guidelinesStoreModule from './guidelines-store.js';

/** Gist file that carries the rendered overnight report across machines (#1698). */
export const OVERNIGHT_REPORT_DOCUMENT = 'overnight-report.md';
import { renderGistWarning, renderUnknownModeWarning, type GistHealth, type GistWarningCause } from './gist-health.js';
import { getStatePath, getStateCachePath, getGistIdPath } from './paths.js';
import { parseGitHubUrl, issueRefKey, findRefKey } from './urls.js';
import { setBotAccountSource } from './comment-utils.js';

export { acquireLock, releaseLock, atomicWriteFileSync } from './state-persistence.js';
export type { LoadRecoveryInfo } from './state-persistence.js';
export type { Stats } from './repo-score-manager.js';

const MODULE = 'state';

/**
 * Outcome of {@link StateManager.releaseIssue} (#1863): the claim was
 * removed, the issue was never tracked, or a claim recorded at/after the
 * cutoff was deliberately kept.
 */
export type ReleaseIssueResult = 'released' | 'not_tracked' | 'newer_claim';

/**
 * Validate stored-PR URL shape before persistence (mirror of the read-side
 * filter in dashboard-data#storedToMergedPRs/storedToClosedPRs). Bad URLs are
 * logged at warn level so operators see the drop in the daily output.
 */
function filterValidUrlEntries<T extends { url: string }>(
  entries: T[],
  kind: 'merged' | 'closed',
): { valid: T[]; dropped: number } {
  const valid: T[] = [];
  let dropped = 0;
  for (const entry of entries) {
    if (parseGitHubUrl(entry.url) === null) {
      warn(MODULE, `Dropping ${kind} PR with invalid URL: ${entry.url}`);
      dropped++;
      continue;
    }
    valid.push(entry);
  }
  return { valid, dropped };
}

/** Optional outcome-ledger fields (#1461, #1824) that a re-seen entry may fill in. */
const LEDGER_FIELDS = [
  'openedAt',
  'firstMaintainerResponseAt',
  'issueUrl',
  'pick',
  'lastReviewDecision',
  'lastCiStatus',
  'backfilledAt',
  'responseRule',
  'closeReason',
  'selfCloseReason',
] as const;
type ClosedOnlyField = 'closeReason' | 'selfCloseReason';
type LedgerFields = Partial<Pick<StoredMergedPR, Exclude<(typeof LEDGER_FIELDS)[number], ClosedOnlyField>>> &
  Partial<Pick<StoredClosedPR, ClosedOnlyField>>;

/**
 * Fill outcome-ledger fields (#1461, #1824) missing on an existing stored PR
 * from a richer re-seen entry. Only fills absent fields — never overwrites —
 * so an earlier enriched write (and stamps like commentsFetchedAt that live
 * solely on the stored entry) cannot be clobbered by a later minimal one.
 * @returns true when at least one field was filled
 */
function upgradeLedgerFields(existing: LedgerFields, incoming: LedgerFields): boolean {
  let changed = false;
  for (const key of LEDGER_FIELDS) {
    if (incoming[key] !== undefined && existing[key] === undefined) {
      (existing as Record<string, unknown>)[key] = incoming[key];
      changed = true;
    }
  }
  return changed;
}

/**
 * Push state to the backing Gist when Gist mode is active. Best-effort:
 * network/auth failures are logged via `warn()` but never propagated —
 * the caller's primary mutation has already succeeded locally and the
 * next successful push (or a daily run) will re-sync.
 *
 * Intended for state-mutating PR-flow commands (shelve / unshelve / move /
 * dismiss / undismiss / claim) so Gist-sync users don't see day-long drift
 * between machines waiting for the next `daily` checkpoint. See issue #1036.
 *
 * @returns `null` when the push succeeded (or Gist mode is off); otherwise a
 * human-readable warning the caller should surface in its structured output.
 * `checkpoint()` resolves `false` without throwing when the push failed
 * after its retry — previously that was discarded everywhere except
 * `state --sync`, so a failed cross-machine sync reported clean success
 * (#1370). stderr `warn()` alone is invisible to MCP/dashboard consumers.
 *
 * Pass `reapply` (the same mutation the caller just performed) to make a
 * `GistConcurrencyError` recoverable: the state is force-refreshed from the
 * Gist, `reapply` runs on the fresh baseline, and the push is retried once.
 *
 * The push, its re-apply and its conflict recovery run in the manager's push
 * queue ({@link StateManager.queuePush}): two tool bodies pushing at once
 * could otherwise let a conflict recovery of one drop the change the other
 * had already reported as synced. Only the push waits, not the body that made
 * the change, so bodies that depend on each other through the host cannot
 * deadlock on it.
 */
export function maybeCheckpoint(
  stateManager: StateManager,
  callerModule: string,
  reapply?: () => void,
): Promise<string | null> {
  if (!stateManager.isGistMode()) return Promise.resolve(null);
  return stateManager.queuePush(() => pushOrRecover(stateManager, callerModule, reapply));
}

/** The body of {@link maybeCheckpoint}, inside the push queue. */
async function pushOrRecover(
  stateManager: StateManager,
  callerModule: string,
  reapply?: () => void,
): Promise<string | null> {
  // Re-apply before the push, not only on conflict: a sibling mutation's
  // conflict recovery (another MCP tool body running in parallel) may have
  // swapped `this.state` since the caller mutated, orphaning its change.
  // `reapply` is an absolute set, so this is a no-op in the common case.
  reapply?.();
  try {
    return await pushOrWarn(stateManager, callerModule, reapply === undefined);
  } catch (err) {
    if (err instanceof GistConcurrencyError && reapply)
      return recoverConflict(stateManager, callerModule, reapply, err);
    return notSynced(stateManager, callerModule, err);
  }
}

/** Merges per checkpoint. Each needs another machine to write in the second or two between a read and a write. */
const MAX_MERGES = 3;

async function pushOrWarn(stateManager: StateManager, callerModule: string, canSkip = false): Promise<string | null> {
  if (await stateManager.checkpointNow({ canSkip, merges: canSkip ? MAX_MERGES : 0 })) return null;
  const msg = `Gist checkpoint push failed after retry; ${unsyncedChange(stateManager)}`;
  warn(callerModule, msg);
  return msg;
}

/**
 * What became of a change that did not reach the Gist (#2199). "Kept" only
 * when it is in the unsynced file: the cache does not count, since the next
 * process writes the Gist's copy over it.
 */
function unsyncedChange(stateManager: StateManager): string {
  if (!stateManager.isChangeKept()) return 'the change was NOT saved or synced: run the command again';
  return (
    'the change is NOT synced yet; it is kept in state-unsynced.json. ' +
    'A running MCP server or dashboard retries the push before its next Gist refresh; ' +
    'a new CLI run carries over exclusions, bans, dismissals and shelves only, so run the command again for any other change'
  );
}

/**
 * Cross-machine conflict: another machine pushed since our last fetch. The
 * in-memory mutation would otherwise be dropped by the next refresh or
 * bootstrap with nothing ever retrying it (audit 2026-10-30 H1), so re-fetch
 * (bypassing the 30s throttle), re-apply the caller's mutation on the fresh
 * baseline, and push once more. Every caller's `reapply` is an absolute set
 * operation, so re-running it is safe.
 */
async function recoverConflict(
  stateManager: StateManager,
  callerModule: string,
  reapply: () => void,
  conflict: unknown,
): Promise<string | null> {
  const older = stateManager.hasOlderUnsyncedChange() ? stateManager.getState() : null;
  let isRefreshed: boolean;
  try {
    // Inside runMutation so the refresh counts as mutation-driven: a reapply
    // follows, which is what distinguishes it from the depth-0 forced reload
    // that refreshFromGist refuses while changes are un-pushed.
    isRefreshed = await stateManager.runMutation(() => stateManager.refreshFromGist({ force: true }));
  } catch (err) {
    return notSynced(stateManager, callerModule, err);
  }
  if (!isRefreshed) return notSynced(stateManager, callerModule, conflict);
  // From here the in-memory state is the Gist's copy: a reapply failure
  // means the mutation is gone, not "saved".
  try {
    reapply();
  } catch (err) {
    const msg = `Gist conflict recovery failed; state was refreshed from the Gist and re-applying the mutation threw, so the mutation was LOST, re-run the command: ${errorMessage(err)}`;
    warn(callerModule, msg);
    return msg;
  }
  if (older) reportOlderChange(entriesMissing(stateManager.getState(), older));
  try {
    return await pushOrWarn(stateManager, callerModule);
  } catch (err) {
    return notSynced(stateManager, callerModule, err);
  }
}

/**
 * A conflict recovery re-applies only the last change. One that had failed to
 * sync before it left the state here with the refresh, after its user was told
 * that this process would push it later.
 */
function reportOlderChange(missing: string[]): void {
  const what = missing.length > 0 ? ` These entries are not in the Gist: ${missing.join('; ')}.` : '';
  recordStateNotice(
    `A change that could not be synced earlier was not added when another machine changed the state Gist.${what} ` +
      'It is kept in state-unsynced.json: the next start adds exclusions, bans, dismissals and shelves from there. ' +
      'Make any other change again.',
  );
}

function notSynced(stateManager: StateManager, callerModule: string, err: unknown): string {
  // The one failure after which the Gist does hold the change; its message says what is wrong instead.
  const msg =
    err instanceof GistOverwriteError
      ? err.message
      : `Gist checkpoint failed (${errorMessage(err)}); ${unsyncedChange(stateManager)}`;
  warn(callerModule, msg);
  return msg;
}

/**
 * Singleton manager for persistent agent state stored in ~/.oss-autopilot/state.json.
 *
 * Delegates file I/O to state-persistence.ts and scoring logic to repo-score-manager.ts.
 * Retains lightweight CRUD operations for config, issues, shelving, dismissal,
 * and status overrides.
 */
/**
 * Surfaced when the in-memory cached state is no longer in sync with the
 * canonical Gist — typically because `refreshFromGist()` failed (network
 * blip, rate limit, expired token) or because the bootstrap fell back to
 * the local cache file (#1193). Commands include this in their `--json`
 * envelope so cron/dashboard consumers can react instead of silently
 * operating on stale data.
 */
export interface StalenessInfo {
  /** Why we're operating on cached data. Forward-compatible with future sources. */
  source: 'cache';
  /** Human-readable reason from the underlying error. */
  reason: string;
  /** ISO timestamp of the most recent successful refresh, or null if never. */
  lastSuccessfulRefresh: string | null;
  /** ISO timestamp when this staleness marker was first set. */
  detectedAt: string;
}

export class StateManager {
  protected state: AgentState;
  protected inMemoryOnly: boolean;
  private lastLoadedFileId: StateFileIdentity | null = null;
  private _batching = false;
  private _batchDirty = false;
  protected gistStore: GistStateStore | null = null;
  protected gistDegraded = false;
  private staleness: StalenessInfo | null = null;
  private lastSuccessfulRefreshAt: string | null = null;
  private mutationDepth = 0;
  /** Gist mode: a mutation was saved since the last successful push. */
  private unpushed = false;
  /** Saves so far: a push resolves `unpushed` only when none was made while it ran. */
  private saveCount = 0;
  private refreshCount = 0;
  private loadRecovery: LoadRecoveryInfo | null = null;
  /**
   * This machine syncs through a Gist that this process cannot use (#2155):
   * state is read from and saved to `state-cache.json`. `state.json` is never
   * written, because one saying `local` would end Gist mode for good.
   */
  private isCacheOnly = false;
  /** The unsynced copy that `state` has taken in and the Gist has not: written here, or found at the start. */
  private held: HeldCopy | null = null;
  /** That copy was made for the change whose push failed last, and holds nothing older that is unsynced. */
  private isHoldLastChange = false;
  /** The `state.json` that was merged at bootstrap, to be moved away once a push has carried it. */
  private mergedFile: MergedStateFile | null = null;
  /** Gist machine with no readable copy of its state: the state held here is blank and must not be saved. */
  private hasNoLocalCopy = false;
  /**
   * The Gist's `state.json` that the state held here was made from: what
   * differs from it was changed here. Kept apart from the store's baseline,
   * which is this machine's own text after a push that was undone (#2197).
   */
  private syncedState: string | null = null;

  /**
   * Create a new StateManager instance.
   * @param inMemoryOnly - When true, state is held only in memory and never read from or
   *   written to disk. Useful for unit tests that need isolated state without side effects.
   *   Defaults to false (normal persistent mode).
   */
  constructor(inMemoryOnly = false) {
    this.inMemoryOnly = inMemoryOnly;
    if (inMemoryOnly) {
      this.state = createFreshState();
    } else {
      this.state = this.loadFromDisk(loadGistCopy());
      this.tryReconcilePRCounts();
    }
  }

  /** Point this manager at `copy`, or at `state.json` when there is none; returns the state to hold. */
  private loadFromDisk(copy: GistCopy | null): AgentState {
    this.isCacheOnly = copy?.isCacheOnly ?? false;
    this.gistDegraded = this.isCacheOnly;
    this.hasNoLocalCopy = copy?.isBlank ?? false;
    this.held = copy?.held ?? null;
    if (copy) {
      this.lastLoadedFileId = null;
      return copy.state;
    }
    const result = loadState();
    this.lastLoadedFileId = result.fileId;
    this.loadRecovery = result.recovery ?? null;
    return result.state;
  }

  /**
   * Async factory that creates a StateManager backed by a GitHub Gist.
   *
   * The regular constructor is synchronous (for backwards-compat), but Gist
   * bootstrapping requires network calls, so this factory is async.
   *
   * @param token - GitHub personal access token with `gist` scope
   */
  static async createWithGist(token: string): Promise<StateManager> {
    // Dynamic import to avoid circular dependencies
    const { getOctokit } = await import('./github.js');

    const octokit = getOctokit(token) as unknown as OctokitLike;
    const gistStore = new GistStateStore(octokit);

    // Local state, if any, is migrated into a new Gist or merged into an existing one.
    const leftoverId = stateFileIdentity();
    const isLeftoverDamaged = isDamagedLeftover();
    const local = leftoverId === null || isLeftoverDamaged ? null : loadState();
    const fileId = local ? local.fileId : leftoverId;
    const wasLive = isLeftoverDamaged && isStateFileNewerThanCache();
    const mergedFile = fileId && { fileId, wasLive, state: local?.state ?? null };
    const result = local ? await gistStore.bootstrapWithMigration(local.state) : await gistStore.bootstrap();
    const localRecovery = local?.recovery ?? null;
    // From here the Gist and the cache hold everything, so state.json must not
    // compete with them on a later start.
    const isMerged = !result.degraded && result.held === undefined;

    const manager = new StateManager(true); // start in-memory
    manager.state = inGistMode(result.state);
    if (result.gistId) {
      manager.state.gistId = result.gistId;
    }
    manager.gistStore = gistStore;
    manager.syncedState = gistStore.syncedState();
    // Without this the next merge takes what that write added for new here, and undoes its removal elsewhere.
    gistStore.onConfirmed = ({ content, replaced }) => {
      if (manager.syncedState === replaced) manager.syncedState = content;
    };
    // Without an ID the store cannot push: degraded, or the Gist was deleted during the merge.
    manager.gistDegraded = gistStore.getGistId() === null;
    manager.inMemoryOnly = false; // re-enable persistence
    // Surface a recovery that happened while loading the local file for Gist
    // migration — the recovered (or fresh) state is what got migrated.
    manager.loadRecovery = localRecovery;
    manager.held = result.held ?? null;
    manager.mergedFile = isMerged ? null : mergedFile;
    manager.hasNoLocalCopy = result.hasNoLocalCopy ?? false;
    // Same derived bookkeeping as refreshFromGist: repair counts a capped
    // daily run left below the ledger, without counting it as un-pushed (#1897).
    manager.tryReconcilePRCounts();
    manager.unpushed = !manager.gistDegraded && manager.held !== null;
    if (result.notice) recordStateNotice(result.notice, { isReset: result.isReset });
    // Last, with the manager complete: a state.json saved during the sync is taken in through it.
    if (isMerged && mergedFile) manager.retireMergedFile(mergedFile, result.state);

    // Seed the staleness marker if bootstrap fell back to the local cache —
    // a `daily` running on a cron right after this start needs to know.
    if (manager.gistDegraded) {
      manager.staleness = {
        source: 'cache',
        reason: 'initial Gist bootstrap fell back to local cache',
        lastSuccessfulRefresh: null,
        detectedAt: new Date().toISOString(),
      };
    }

    return manager;
  }

  /**
   * Attempt PR count reconciliation, logging a warning on failure.
   * Called after every state load and ledger addition, and by daily after it
   * overwrites counts from the pagination-capped search (#1897).
   */
  tryReconcilePRCounts(): void {
    try {
      this.reconcilePRCounts();
    } catch (err) {
      warn(MODULE, `PR count reconciliation failed (will retry on next load): ${errorMessage(err)}`);
      debug(MODULE, `Reconciliation error details: ${err instanceof Error ? err.stack : String(err)}`);
    }
  }

  /**
   * Execute multiple mutations as a single batch, deferring disk I/O until the
   * batch completes. Nested `batch()` calls are flattened — only the outermost saves.
   * When `fn` throws, the state goes back to what it was before the batch: a
   * change left in memory would be written by the next save (#2159). A failed
   * save does not undo the batch, the same as for a mutation outside one.
   * @param fn - The function containing mutations to batch
   */
  batch(fn: () => void): void {
    if (this._batching) {
      fn();
      return;
    }
    const before = structuredClone(this.state);
    const beforeFileId = this.lastLoadedFileId;
    this._batching = true;
    this._batchDirty = false;
    try {
      try {
        fn();
      } catch (err) {
        this.state = before;
        // With the identity of a file reloaded meanwhile, the next save would write the old state over it.
        this.lastLoadedFileId = beforeFileId;
        throw err;
      }
      if (this._batchDirty) this.save();
    } finally {
      this._batching = false;
      this._batchDirty = false;
    }
  }

  /**
   * Auto-persist after a mutation. Inside a `batch()`, defers to the batch boundary.
   */
  private autoSave(): void {
    if (this._batching) {
      this._batchDirty = true;
      return;
    }
    this.save();
  }

  /**
   * Check if initial setup has been completed.
   */
  isSetupComplete(): boolean {
    return this.state.config.setupComplete === true;
  }

  /**
   * Mark setup as complete and record the completion timestamp.
   */
  markSetupComplete(): void {
    this.state.config.setupComplete = true;
    this.state.config.setupCompletedAt = new Date().toISOString();
    this.autoSave();
  }

  /**
   * Initialize state with sensible defaults for zero-config onboarding.
   * No-op if setup is already complete.
   */
  initializeWithDefaults(username: string): void {
    if (this.state.config.setupComplete) {
      debug(MODULE, `Setup already complete, skipping initializeWithDefaults for "${username}"`);
      return;
    }
    this.batch(() => {
      this.updateConfig({ githubUsername: username });
      this.markSetupComplete();
      debug(MODULE, `Initialized with defaults for user "${username}"`);
    });
  }

  /**
   * Persist the current state to disk, creating a timestamped backup of the previous
   * state file first. In in-memory mode, only updates `lastRunAt` without any file I/O.
   *
   * In Gist mode, writes to a local cache file (not the main state file) so the Gist
   * remains the source of truth. Use `checkpoint()` to push state to the Gist.
   *
   * Local-file mode uses optimistic compare-and-swap: if another process has
   * written `state.json` since we last loaded/saved, `saveState` throws
   * `ConcurrencyError`. See issue #1030.
   *
   * @throws ConcurrencyError (local file mode only) when the on-disk state
   *   was modified externally between this StateManager's last load/save
   *   and now. Callers that tolerate silent merge can set
   *   `{ allowReloadAndLoseMutation: true }` to downgrade the error into a
   *   warning — but note that doing so abandons any in-memory mutation
   *   made since the last load. Fail-loud (the default) is preferred.
   * @throws ConfigurationError on a Gist machine that has no readable copy of
   *   its state: saving the blank state held here would pass it off as one (#2155).
   */
  save(options: { allowReloadAndLoseMutation?: boolean } = {}): void {
    if (this.hasNoLocalCopy && !this.inMemoryOnly) throw new ConfigurationError(NO_LOCAL_COPY);
    // Later than the last save, so two saves in one millisecond are told apart by their stamps.
    this.state.lastRunAt = stampAfter(this.state.lastRunAt);
    this.saveCount++;
    if (this.gistStore) this.unpushed = true;

    if (this.inMemoryOnly) {
      return;
    }

    // No Gist to push to: the next sync has to find this change on disk. Not
    // caught as below, and the unsynced file first: the cache alone would be
    // written over by that sync.
    if (this.isCacheOnly || this.needsGistBootstrap()) {
      this.saveWithoutGist();
      return;
    }

    if (this.gistStore) {
      // In Gist mode, write to local cache (not main state file).
      // The Gist is the source of truth; local cache is for fallback.
      // Intentionally NO compare-and-swap on this cache path — two processes
      // racing on state-cache.json can clobber each other, but the next
      // `refreshFromGist()` or `checkpoint()` re-syncs from the authoritative
      // Gist. The trade-off is a transiently-stale offline bootstrap (#1030).
      try {
        atomicWriteFileSync(getStateCachePath(), serializeState(this.state), 0o600);
      } catch (err) {
        // Cache write failure is non-fatal (Gist remains source of truth), but
        // silent failure masks degraded-mode risk on next offline bootstrap (#994).
        warn(MODULE, `Failed to write Gist local cache: ${errorMessage(err)}`);
      }
      return;
    }

    // Writing the old local state back would end Gist mode for every later process.
    if (this.isStateFileRetired()) {
      throw new ConcurrencyError(
        0,
        0,
        'Another process switched this machine to Gist sync. Nothing was saved; run the command again.',
      );
    }

    // Local file mode with optimistic compare-and-swap.
    try {
      this.lastLoadedFileId = saveState(this.state, this.lastLoadedFileId);
    } catch (err) {
      // A lock timeout is no external write: there is nothing to reload, and the mutation must not be dropped.
      const isExternalWrite = err instanceof ConcurrencyError && !(err instanceof StateLockTimeoutError);
      if (isExternalWrite && options.allowReloadAndLoseMutation) {
        warn(MODULE, `Concurrent external write detected; reloading and discarding in-memory mutation. ${err.message}`);
        this.reloadIfChanged();
        return;
      }
      throw err;
    }
  }

  /**
   * Save on a Gist machine whose Gist this process cannot use: the unsynced
   * file, which the next sync merges, and the cache. Nobody reads either once
   * another process ran `state --unlink` (#2157), so the save is refused then.
   */
  private saveWithoutGist(): void {
    if (isUnlinked()) {
      throw new ConcurrencyError(
        0,
        0,
        'Another process switched this machine off Gist sync. Nothing was saved; run the command again.',
      );
    }
    this.writeHeld();
    // A state.json saved after the cache is the live copy of a process still in
    // local mode (#2155). The cache must stay older than it, or the next sync
    // reads that file as a leftover and does not merge it; the unsynced file
    // written above carries this change to that sync all the same.
    if (!isStateFileLive()) atomicWriteFileSync(getStateCachePath(), serializeState(this.state), 0o600);
  }

  /**
   * Run `task` once every earlier push has settled, and before any later one.
   * Two pushes of this manager in flight at once can report a change as
   * synced that was never sent: the first clears the store's dirty set when
   * it lands, and the second then sends nothing. Other processes of this
   * machine wait too ({@link queueGistPush}), so a conflict recovery is not
   * overtaken by them. A task must not call {@link checkpoint}, which would
   * wait for the task itself; it calls {@link checkpointNow}.
   */
  queuePush<T>(task: () => Promise<T>): Promise<T> {
    return queueGistPush(task, this.gistStore !== null && !this.inMemoryOnly);
  }

  /**
   * Push current state to Gist (async). Call at well-defined moments (end of daily, after claim).
   * `state.json` is left out when nothing in it changed (#1957), unless `canSkip` is false.
   */
  checkpoint(options: { canSkip?: boolean } = {}): Promise<boolean> {
    return this.queuePush(() => this.checkpointNow({ canSkip: options.canSkip ?? true, merges: MAX_MERGES }));
  }

  /**
   * {@link checkpoint} for a task that runs in the push queue already ({@link queuePush}).
   *
   * @param options.canSkip - leave `state.json` out when the Gist held the same
   *   at the last read. Not for a change that can be re-applied: one that
   *   changes nothing here may still undo what another machine wrote since
   *   that read, and only comparing with the Gist again finds that out.
   * @param options.merges - how often to merge with what another machine wrote
   *   and push again, instead of throwing the conflict. 0 for a change that is
   *   re-applied: a work claim must be refused, not merged, when another
   *   machine was first.
   */
  async checkpointNow(options: { canSkip?: boolean; merges?: number } = {}): Promise<boolean> {
    if (!this.gistStore) return true; // not in Gist mode
    this.gistStore.stageState(this.state, { canSkip: options.canSkip === true && !this.gistDegraded });
    // What was staged: a save or a hold made while the push runs is not in it.
    const pushedAt = this.saveCount;
    const heldAtStart = this.held;
    const wasArmed = !this.needsGistBootstrap();
    let isPushed: boolean;
    try {
      isPushed = await this.gistStore.push();
    } catch (err) {
      const { merges = 0 } = options;
      if (err instanceof GistConcurrencyError && merges > 0 && (await this.mergeFromGist())) {
        return this.checkpointNow({ ...options, merges: merges - 1 });
      }
      // The Gist does hold this state then; only the version it replaced is missing.
      if (err instanceof GistOverwriteError) this.syncedState = this.gistStore.syncedState();
      // A file too large to sync fails every checkpoint until state shrinks,
      // so it is a degradation, not a one-off error.
      // A refused token (#2150) fails them all until it is renewed.
      if (err instanceof GistFileSizeError || err instanceof GistPermissionError) this.gistDegraded = true;
      if (wasArmed && this.needsGistBootstrap()) {
        this.markStale(errorMessage(err));
        this.holdForNewGist();
      }
      this.holdUnpushed();
      throw err;
    }
    // A push that fails after its internal retry means the Gist is no longer
    // the authoritative copy of our in-memory state — surface that as degraded
    // so `state --show`, the daily check, and doctor stop reporting healthy
    // (#1510). A later successful checkpoint clears it again: without that, a
    // single transient blip would latch a long-lived process (MCP server /
    // dashboard) into "degraded" for its whole lifetime and could trigger an
    // unnecessary re-bootstrap. A thrown GistConcurrencyError is deliberately
    // left untouched here — a concurrent remote write is recoverable (refresh +
    // retry), not a degradation of the Gist itself.
    this.gistDegraded = !isPushed;
    if (isPushed) this.syncedState = this.gistStore?.syncedState() ?? null;
    if (!isPushed) {
      this.holdUnpushed();
    } else if (this.saveCount === pushedAt && this.held === heldAtStart) {
      this.unpushed = false;
      this.finishPendingMerge();
    } else {
      // A change was saved while the push ran (another tool body, say): it is
      // not in the Gist yet, and clearing `unpushed` would drop it at the next
      // refresh, or set aside the file that holds it. The next push, which a
      // server makes before its next refresh, carries it.
    }
    return isPushed;
  }

  /**
   * Read the Gist again after a conflict and put the changes made here on top
   * ({@link mergeStates}). False when that is not possible: the state held
   * here is then as it was, and the conflict stands.
   */
  private async mergeFromGist(): Promise<boolean> {
    const store = this.gistStore;
    if (store === null || this.syncedState === null) return false;
    let refused: WorkClaim[];
    try {
      const { status } = await store.refreshFromGist({ force: true });
      const theirsJson = store.syncedState();
      if (status !== 'refreshed' || theirsJson === null) return false;
      // From here on nothing waits, so no change made meanwhile is missed.
      const theirs = parseGistState(theirsJson);
      const merge = mergeStates(parseGistState(this.syncedState), this.state, theirs);
      const withTheirs = withCaches(inGistMode(merge.state), store.cachedFiles.get(CACHES_FILE_NAME));
      this.state = withNewestCaches(withNewestCaches(withTheirs, theirs), this.state);
      // Not the stamp of either copy it is made from: files with one stamp count as one copy.
      this.state.lastRunAt = stampAfter(this.state.lastRunAt);
      this.syncedState = theirsJson;
      refused = merge.refusedClaims;
    } catch (err) {
      warn(MODULE, `Could not merge with the Gist: ${errorMessage(err)}`);
      // The state held here does not have what was just read, so the next push must not take it for known.
      store.forgetBaseline();
      return false;
    }
    if (refused.length > 0) {
      recordStateNotice(
        'These work claims could not be synced when they were made, and another session has claimed the item since, ' +
          `so they were dropped: ${refused.map((claim) => `${claim.url} (session ${claim.session})`).join(', ')}.`,
      );
    }
    repoScoring.evictClosedPRs(this.state, []);
    this.tryReconcilePRCounts();
    this.staleness = null;
    this.lastSuccessfulRefreshAt = new Date().toISOString();
    return true;
  }

  /**
   * The Gist turned out to be gone. The state held here was its copy, and the
   * cache may since have been written by a process with an older one, so the
   * next `holdUnpushed` keeps it where the bootstrap that creates the Gist
   * again finds it, whether or not a change was waiting.
   */
  private holdForNewGist(): void {
    this.unpushed = true;
  }

  /**
   * Keep a state whose push failed where the next sync finds it. In the cache
   * alone it would be gone: the next bootstrap writes the Gist's copy over it,
   * after the user was told that the change is saved. Never throws, because the
   * caller has the failed push to report; when the change could not be kept
   * either, the user is told to make it again.
   */
  private holdUnpushed(): void {
    // Without a change there is nothing to keep. That includes a blank placeholder, which save() refuses.
    if (this.inMemoryOnly || !this.unpushed) return;
    // What a store without a Gist had saved, or found at its start, is older than this change.
    const isFirst = this.held === null && !this.needsGistBootstrap();
    const before = this.state;
    try {
      this.writeHeld();
    } catch (err) {
      recordStateNotice(
        `A change could be neither synced to the Gist nor kept on this machine for the next sync ` +
          `(${errorMessage(err)}). Run the command that made it again.`,
      );
      return;
    }
    // Another object means that a different process's unsynced choices were merged in.
    this.isHoldLastChange = isFirst && this.state === before;
  }

  /** Whether the state held here, with its last change, is in the unsynced file. */
  isChangeKept(): boolean {
    return this.held !== null && this.held.isWhole && this.held.stamp === this.state.lastRunAt;
  }

  /** Whether the unsynced file holds something older than the change whose push failed last. */
  hasOlderUnsyncedChange(): boolean {
    return this.held !== null && !this.isHoldLastChange;
  }

  /** Write `state` to the unsynced file, taking in what another process left there. */
  private writeHeld(): void {
    this.isHoldLastChange = false;
    this.state = saveUnsyncedState(this.state, this.held);
    this.held = wholeCopy(this.state);
  }

  /** A later push carried what an earlier one could not: the same clean-up that one would have done. */
  private finishPendingMerge(): void {
    if (this.held === null && this.mergedFile === null) return;
    if (this.held !== null) {
      // Left in place, the next start would merge the copy again and undo what the user removed since.
      const keptPath = setAsideUnsyncedState(this.held.stamp);
      if (keptPath !== null && !this.held.isWhole) reportUnmerged();
      this.held = null;
    }
    const merged = this.mergedFile;
    this.mergedFile = null;
    // Another process ran `state --unlink` meanwhile: its state.json is the one
    // to keep, and the Gist ID must not come back; the next refresh follows it.
    if (isUnlinked()) return;
    this.gistStore?.rememberGistId();
    // What the file has that the state pushed lacks is reported: its choices
    // were merged at the start only if it was the live copy then.
    if (merged) this.retireMergedFile(merged, this.state);
  }

  /**
   * Move the `state.json` read at bootstrap out of the way, now that the Gist
   * holds the state. One saved meanwhile by a process still in local mode is
   * taken in first: left in place, that process would keep writing it, and
   * the next start would read it as older than the cache and not merge it.
   */
  private retireMergedFile(merged: MergedStateFile, synced: AgentState | null): void {
    // Not the state.json that `state --unlink` wrote meanwhile: that one is the state now.
    if (isUnlinked() || retireStateFile(merged, synced).kind !== 'changed') return;
    // The process may save again while the file is taken in; after that, the next start names what it holds.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (this.takeInChangedStateFile() !== 'changed') return;
    }
    warn(MODULE, 'state.json keeps changing during the Gist sync; it was left for the next command');
  }

  /**
   * Merge the choices of the `state.json` another process saved during the
   * sync, hold them for the next sync, and move the file away.
   */
  private takeInChangedStateFile(): RetireOutcome['kind'] | 'kept' {
    let loaded: ReturnType<typeof loadState>;
    try {
      loaded = loadState();
    } catch (err) {
      warn(MODULE, `Could not read the state.json saved during the Gist sync: ${errorMessage(err)}`);
      return 'failed';
    }
    if (loaded.fileId === null || isUnlinked()) return 'kept';
    if (loaded.recovery) {
      // Damaged: what a backup holds may be older than the Gist, so the next start decides.
      warn(MODULE, 'state.json saved during the Gist sync is damaged; it was left for the next command');
      return 'kept';
    }
    const { state, added } = mergeLocalChoices(this.state, loaded.state);
    const what = added.join('; ') || 'nothing new';
    const origin = 'state.json was saved by another process while this machine connected to the Gist.';
    this.state = state;
    // Held for the next sync first: this process may exit before its next push.
    // Not as a disposable change: a dashboard may forget those after a failed push.
    this.unpushed = true;
    try {
      this.writeHeld();
    } catch (err) {
      recordStateNotice(
        `${origin} Its entries (${what}) could not be kept for the next sync (${errorMessage(err)}); the file was ` +
          'left in place for the next start.',
      );
      return 'kept';
    }
    const outcome = retireStateFile({ fileId: loaded.fileId, state: loaded.state, wasLive: true }, this.state);
    if (outcome.kind === 'changed') return outcome.kind;
    const kept =
      outcome.kind === 'failed' ? 'it could not be moved and is left in place' : `it was kept at ${outcome.keptAt}`;
    recordStateNotice(`${origin} Added from it: ${what}. Anything else it changed was not merged; ${kept}.`);
    return outcome.kind;
  }

  /**
   * True when this process has a Gist store that cannot reach its Gist: the
   * bootstrap failed, or the Gist was deleted since. Only a new bootstrap helps.
   */
  needsGistBootstrap(): boolean {
    return this.gistStore !== null && this.gistStore.getGistId() === null;
  }

  /**
   * Go on with a renewed GitHub token (#2150). The state held here stays, with
   * every change that has not reached the Gist, so the next push carries all
   * of it; a new bootstrap would take over only the choices it merges.
   */
  async renewGistToken(token: string): Promise<void> {
    if (this.gistStore === null) return;
    const { getOctokit } = await import('./github.js');
    this.gistStore.useClient(getOctokit(token) as unknown as OctokitLike);
    // The next request says how the new token fares. Without a Gist ID only a new bootstrap helps.
    this.gistDegraded = this.needsGistBootstrap();
  }

  /**
   * The work claims in the Gist right now (#2197). The state held here is not
   * replaced: a tool body running beside this one may have changed it.
   */
  async fetchSyncedWorkClaims(): Promise<WorkClaim[]> {
    const remote = await this.gistStore?.readRemoteState();
    return remote?.workClaims ?? [];
  }

  /** The state held here can no longer be synced by this manager, for `reason`: only a new bootstrap goes on. */
  markStale(reason: string): void {
    this.gistDegraded = true;
    const now = new Date();
    this.staleness = {
      reason,
      source: 'cache',
      lastSuccessfulRefresh: this.lastSuccessfulRefreshAt,
      detectedAt: now.toISOString(),
    };
  }

  /** Whether this StateManager is backed by a Gist. */
  isGistMode(): boolean {
    return this.gistStore !== null;
  }

  /** Whether the Gist is in degraded mode (using local cache fallback). */
  isGistDegraded(): boolean {
    return this.gistDegraded;
  }

  /**
   * Single source of truth for gist persistence health (#1444). Surfaces
   * that need "is this process reliably syncing to the Gist?" (daily
   * warnings, dashboard banners/recovery gates) derive it from here instead
   * of re-combining `config.persistence` / `isGistMode()` /
   * `isGistDegraded()` at each call site.
   *
   * Composes the same primitive fields those accessors expose:
   * - no gist store + config names a mode this release does not know →
   *   `unknown-mode` (#2005)
   * - no gist store + config asks for gist → `configured-but-local`
   * - gist store attached but disarmed (#1443) → `bootstrap-degraded`
   *   (`since` comes from the staleness marker the degraded bootstrap seeds)
   * - otherwise healthy (`degraded: null`)
   */
  getGistHealth(): GistHealth {
    if (this.gistStore === null) {
      const mode = this.state.config.persistence;
      if (mode !== 'local' && mode !== 'gist') {
        return { mode: 'local', degraded: { mode, cause: 'unknown-mode', recoverable: false } };
      }
      return {
        mode: 'local',
        degraded:
          this.state.config.persistence === 'gist' ? { cause: 'configured-but-local', recoverable: true } : null,
      };
    }
    if (this.gistDegraded) {
      return {
        mode: 'gist',
        degraded: {
          cause: 'bootstrap-degraded',
          ...(this.staleness && { since: this.staleness.detectedAt }),
          recoverable: true,
        },
      };
    }
    return { mode: 'gist', degraded: null };
  }

  /**
   * Whether per-repo guidelines (#867) are available. True iff the Gist store
   * is initialized — in local-only mode, guidelines are unavailable and
   * write operations would throw {@link GuidelinesNotAvailableError}.
   */
  isGuidelinesAvailable(): boolean {
    return this.gistStore !== null;
  }

  /**
   * Read the per-repo guidelines for `repo` (#867). Returns null when in
   * local mode, when no file exists, or when the file is empty (tombstoned).
   */
  getGuidelines(repo: string): string | null {
    return guidelinesStoreModule.getGuidelines(this.gistStore, repo);
  }

  /**
   * Persist per-repo guidelines for `repo`. Throws when not in Gist mode or
   * when content exceeds the byte budget.
   */
  setGuidelines(repo: string, content: string): void {
    guidelinesStoreModule.setGuidelines(this.gistStore, repo, content);
    this.autoSave();
  }

  /**
   * Tombstone the guidelines file for `repo` so subsequent reads return null.
   * Throws when not in Gist mode. Returns the repo as its file spells it;
   * pass that with `exact` to repeat the delete on that file only.
   */
  deleteGuidelines(repo: string, options: { exact?: boolean } = {}): string {
    const stored = guidelinesStoreModule.deleteGuidelines(this.gistStore, repo, options);
    this.autoSave();
    return stored;
  }

  /** The key `repo`'s review stamp is stored under, in whatever letter case (#2179); `repo` when there is none. */
  private guidelinesReviewKey(repo: string): string {
    const keys = Object.keys(this.state.guidelinesReviews ?? {});
    if (keys.includes(repo)) return repo;
    return keys.find((key) => key.toLowerCase() === repo.toLowerCase()) ?? repo;
  }

  /** Record that the user approved the guidelines text hashing to `sha256` for `repo` (#1929). */
  markGuidelinesReviewed(repo: string, sha256: string, reviewedAt: string): void {
    const key = this.guidelinesReviewKey(repo);
    this.state.guidelinesReviews = { ...this.state.guidelinesReviews, [key]: { reviewedAt, sha256 } };
    this.autoSave();
  }

  /** The review stamp for `repo`, or undefined when none is recorded or the entry is unreadable (#1929). */
  getGuidelinesReview(repo: string): GuidelinesReview | undefined {
    const parsed = GuidelinesReviewSchema.safeParse(this.state.guidelinesReviews?.[this.guidelinesReviewKey(repo)]);
    return parsed.success ? parsed.data : undefined;
  }

  /** Store `policy` for `repo` (#1953), or delete the record when `policy` is null. Keys are lowercase. */
  setRepoPolicy(repo: string, policy: RepoPolicy | null): void {
    const key = repo.toLowerCase();
    const rest = Object.fromEntries(Object.entries(this.state.repoPolicies ?? {}).filter(([k]) => k !== key));
    this.state.repoPolicies = policy ? { ...rest, [key]: policy } : rest;
    this.autoSave();
  }

  /** List repos with non-empty guidelines stored in the Gist. */
  listGuidelinesRepos(): string[] {
    return guidelinesStoreModule.listGuidelinesRepos(this.gistStore);
  }

  /**
   * Get the current state as a read-only snapshot.
   */
  getState(): Readonly<AgentState> {
    return this.state;
  }

  /**
   * Re-read state from disk if the file has been modified since the last load/save.
   * Returns true if state was reloaded, false if unchanged or in-memory mode.
   */
  reloadIfChanged(): boolean {
    if (this.inMemoryOnly) return false;
    if (this.gistStore) return false; // Gist is the source of truth; skip local file reload
    if (this.isCacheOnly || this.isStateFileRetired()) return this.reloadCacheIfChanged();
    const result = reloadStateIfChanged(this.lastLoadedFileId);
    if (!result) return false;
    this.state = result.state;
    this.lastLoadedFileId = result.fileId;
    this.loadRecovery = result.recovery ?? null;
    this.tryReconcilePRCounts();
    return true;
  }

  /**
   * Another process switched this machine to the Gist, which moved the
   * `state.json` this manager loaded out of the way, or left none behind when
   * this manager started before there was one.
   */
  private isStateFileRetired(): boolean {
    if (fs.existsSync(getStatePath())) return false;
    return this.lastLoadedFileId === null ? peekGistArtifacts() !== 'local' : hasGistArtifacts();
  }

  /**
   * Another process ran `state --unlink` when `state.json` is back and says
   * `local`: every new process works on that file, so what this one kept
   * saving would reach only the Gist (#2157). Switch to it, with the choices
   * whose push to the Gist failed. Not for a blank `state.json` a process of
   * an older release saved beside the Gist files: new processes ignore that.
   */
  private didFollowUnlink(): boolean {
    if (this.inMemoryOnly || !isUnlinked()) return false;
    if (this.unpushed) this.holdUnpushed();
    const unpushed = this.unpushed ? this.state : null;
    const heldStamp = this.held?.stamp;
    this.state = this.loadFromDisk(null);
    this.gistStore = null;
    this.syncedState = null;
    this.mergedFile = null;
    this.unpushed = false;
    this.staleness = null;
    this.refreshCount++;
    this.tryReconcilePRCounts();
    if (unpushed) this.carryOver(unpushed, heldStamp);
    return true;
  }

  /** Take the choices of `unpushed`, the state this manager had not synced when Gist sync was switched off, into the local one. */
  private carryOver(unpushed: AgentState, heldStamp: string | undefined): void {
    const { added, state } = mergeLocalChoices(this.state, unpushed);
    const what = added.join('; ') || 'nothing';
    const origin = 'Gist sync was switched off on this machine while a running process had changes it could not sync.';
    this.state = state;
    try {
      this.save();
    } catch (err) {
      // Local mode never reads the unsynced file, so the notice is all that points to it.
      recordStateNotice(
        `${origin} They could not be added to state.json (${errorMessage(err)}): ${what}. Add them again; the whole ` +
          'copy is in state-unsynced.json.',
      );
      return;
    }
    const keptPath = setAsideUnsyncedState(heldStamp) ?? 'state-unsynced.json';
    recordStateNotice(
      `${origin} Added to state.json: ${what}. Anything else changed was not merged; the copy was kept at ${keptPath}.`,
    );
  }

  /**
   * {@link reloadIfChanged} for a cache-only manager. Every save stamps
   * `lastRunAt`, so an equal stamp is the copy held here. When another process
   * ended Gist mode meanwhile (`state --unlink`), this one follows it: nobody
   * would read what it kept saving to the cache.
   */
  private reloadCacheIfChanged(): boolean {
    const copy = loadGistCopy();
    if (copy?.isCacheOnly && (copy.isBlank || copy.state.lastRunAt === this.state.lastRunAt)) return false;
    this.state = this.loadFromDisk(copy);
    this.tryReconcilePRCounts();
    return true;
  }

  /**
   * True on a Gist machine whose state could not be read from the Gist or from
   * a local copy (#2155): the state held here is blank, not the user's.
   */
  isMissingLocalCopy(): boolean {
    return this.hasNoLocalCopy;
  }

  /**
   * Recovery details from the most recent state load, or null when the last
   * load read the state file cleanly (or no load from disk has happened,
   * e.g. in-memory mode). Set when loadState() fell back to a backup or
   * fresh state because the main file was corrupt or invalid (#1371).
   */
  getLoadRecovery(): LoadRecoveryInfo | null {
    return this.loadRecovery;
  }

  /**
   * Run `fn` as an in-flight mutation: non-forced `refreshFromGist()` calls
   * are skipped until it settles so a concurrent refresh cannot swap
   * `this.state` out from under it (audit 2026-10-30 M2).
   *
   * Deliberately a counter, not a serializing promise chain: parallel MCP
   * tool bodies from one host message may depend on each other through the
   * host, so queuing them would deadlock. The gap that leaves (a sibling's
   * *forced* conflict-recovery refresh swaps the state object mid-body) is
   * closed by `maybeCheckpoint` re-applying every mutation right before its
   * push; bodies that cannot re-apply (`daily`) watch `refreshGeneration`.
   */
  async runMutation<T>(fn: () => Promise<T>): Promise<T> {
    this.mutationDepth++;
    try {
      return await fn();
    } finally {
      this.mutationDepth--;
    }
  }

  /**
   * Number of times a Gist refresh replaced the in-memory state. A successful
   * push resolves earlier un-pushed changes only if this did not advance in
   * between (the #1443 loss-notice invariant); a long run compares it to the
   * value at its start to learn its mutations were swapped out.
   */
  get refreshGeneration(): number {
    return this.refreshCount;
  }

  /** Gist mode: whether a saved mutation has not reached the Gist yet. */
  hasUnpushedChanges(): boolean {
    return this.unpushed;
  }

  /** Gist mode: treat the current un-pushed saves as disposable, so the next
   * refresh replaces them without raising the lost-changes staleness marker.
   * Only for re-derivable data (the dashboard's GitHub fetch caches, a `daily`
   * run). What the failed push held for the next sync goes with it, unless
   * that has older changes in it. */
  forgetUnpushedChanges(): void {
    this.unpushed = false;
    if (!this.isHoldLastChange || this.held === null) return;
    setAsideUnsyncedState(this.held.stamp);
    this.held = null;
  }

  /**
   * Re-fetch state from the backing Gist (if in Gist mode).
   * Throttled to once per 30 seconds by GistStateStore unless `force` is set.
   * Returns true if state was refreshed.
   */
  async refreshFromGist(options: { force?: boolean } = {}): Promise<boolean> {
    if (!this.gistStore) return false;
    // A refresh replaces `this.state`, orphaning every mutation an in-flight
    // command (e.g. a long `daily` run in the MCP server) has made so far
    // (audit 2026-10-30 M2). Skip it while one is running; `force` is for
    // the conflict-recovery path, which the mutation itself drives.
    if (this.mutationDepth > 0 && !options.force) return false;
    if (this.didFollowUnlink()) return true;
    // A forced refresh outside any mutation (the MCP/dashboard conflict
    // retry) has nothing that will re-apply un-pushed changes afterwards, so
    // it would silently push the remote back over them: refuse, and let the
    // retried body surface the conflict honestly.
    if (options.force && this.mutationDepth === 0 && this.unpushed) {
      warn(MODULE, 'Forced Gist refresh refused: local changes are not pushed yet and nothing would re-apply them');
      return false;
    }
    // Push-before-pull (audit 2026-11-07 H1): a non-forced pull here would
    // replace un-pushed changes and nothing would ever re-push them. Retry
    // the push first. A failed push keeps them (skip the pull, retry next
    // time); a thrown conflict means nothing can re-apply them, so the pull
    // proceeds and the loss is surfaced below.
    if (!options.force && this.unpushed) {
      let why = 'push failed';
      const isPushed = await this.checkpoint().catch((err: unknown) => {
        why = errorMessage(err);
        warn(MODULE, `Push before Gist refresh failed: ${why}`);
        return isLaterPushPossible(err) ? false : null;
      });
      if (isPushed === false) {
        this.staleness = {
          source: 'cache',
          reason: `Gist refresh skipped: local changes are not pushed yet (${why}); serving local state`,
          lastSuccessfulRefresh: this.lastSuccessfulRefreshAt,
          detectedAt: new Date().toISOString(),
        };
        return false;
      }
      // A mutation may have started while the push was in flight, or a change
      // been saved that the push did not carry (`unpushed` is then still set):
      // the pull would replace it. The next refresh pushes first again.
      if (this.mutationDepth > 0 || (isPushed && this.unpushed)) return false;
    }
    const result = await this.gistStore.refreshFromGist(options);
    // StateManager keeps its boolean shape (callers rely on truthy-check
    // semantics) but consults the discriminated union internally to know
    // whether to reload state.json from the now-fresh cache (#1209 L9).
    const refreshed = result.status === 'refreshed';
    if (refreshed) {
      const raw = this.gistStore.cachedFiles.get('state.json');
      if (!raw) {
        warn(MODULE, 'Gist refreshed but state.json missing from cache');
        // HTTP fetch succeeded but the Gist body is missing state.json — we
        // still have stale in-memory data, so surface a marker rather than
        // silently returning false (#1193 review).
        this.staleness = {
          source: 'cache',
          reason: 'Gist refresh returned no state.json file',
          lastSuccessfulRefresh: this.lastSuccessfulRefreshAt,
          detectedAt: new Date().toISOString(),
        };
        return false;
      }
      const wasUnpushed = this.unpushed;
      let rawState: unknown;
      try {
        rawState = JSON.parse(raw);
        assertNotNewerVersion(rawState, 'Gist state');
        const fetched = inGistMode(AgentStateSchema.parse(rawState));
        this.state = withCaches(fetched, this.gistStore.cachedFiles.get(CACHES_FILE_NAME));
      } catch (err) {
        // Not a bad payload: staying on old in-memory state would push it over the newer Gist.
        if (err instanceof NewerStateVersionError) throw err;
        warn(MODULE, `Failed to parse refreshed Gist state: ${errorMessage(err)}`);
        // Same reasoning as the missing-file branch: parse failure leaves us
        // on stale in-memory state, so flag it.
        this.staleness = {
          source: 'cache',
          reason: `Gist refresh succeeded but payload was invalid: ${errorMessage(err)}`,
          lastSuccessfulRefresh: this.lastSuccessfulRefreshAt,
          detectedAt: new Date().toISOString(),
        };
        return false;
      }
      warnMalformedWorkClaims(rawState, this.state, 'Gist state');
      this.syncedState = raw;
      // Derived bookkeeping on the fresh copy, not a user change: it must
      // not count as un-pushed, so the flag is reset after it runs.
      this.tryReconcilePRCounts();
      this.unpushed = false;
      // The Gist's copy replaced the one held on disk, so the next start has to
      // merge that again, unless the caller now re-applies all it holds. The
      // state.json merged at bootstrap stays on record: the unsynced file has
      // its choices, so the next successful push retires it, or takes in what
      // a local-mode process saved to it since; left there, the next start
      // would read it as older than the cache and not merge that.
      if (!(options.force && this.isHoldLastChange)) this.held = null;
      // Successful refresh clears any prior staleness (#1193).
      const now = new Date();
      this.lastSuccessfulRefreshAt = now.toISOString();
      this.staleness = null;
      this.refreshCount++;
      // Only the throttled depth-0 refresh gets here with un-pushed changes
      // (a forced one is conflict recovery, which re-applies its mutation).
      // Their push already failed once; this is the moment they are gone, so
      // say so where commands and the dashboard read staleness (#1193).
      if (wasUnpushed && !options.force) {
        const reason =
          'A Gist refresh replaced local state that still had un-pushed changes; they were NOT synced. ' +
          'Re-run the command that made the change.';
        warn(MODULE, reason);
        this.staleness = {
          reason,
          source: 'cache',
          lastSuccessfulRefresh: this.lastSuccessfulRefreshAt,
          detectedAt: now.toISOString(),
        };
      }
    } else if (this.gistStore.lastRefreshError) {
      // Distinguish "fetch failed" (set marker) from "throttled" (preserve
      // any existing marker, set nothing new).
      this.staleness = {
        source: 'cache',
        reason: errorMessage(this.gistStore.lastRefreshError),
        lastSuccessfulRefresh: this.lastSuccessfulRefreshAt,
        detectedAt: new Date().toISOString(),
      };
      if (this.gistStore.lastRefreshError instanceof GistPermissionError) this.gistDegraded = true;
      if (this.needsGistBootstrap()) {
        this.gistDegraded = true;
        // This attempt found it gone (a later one has no Gist to try).
        if (result.status === 'error') {
          this.holdForNewGist();
          this.holdUnpushed();
        }
      }
    }
    return refreshed;
  }

  /**
   * Returns a staleness marker when the in-memory state diverged from the
   * canonical Gist (refresh failure or degraded bootstrap), or `null` when
   * state is current. Commands surface this via their `--json` warnings
   * envelope (#1193).
   */
  getStateStaleness(): StalenessInfo | null {
    return this.staleness;
  }

  // === Dashboard Data Setters ===

  /**
   * Store the latest daily digest and update the digest timestamp.
   * @param digest - The daily digest to store
   */
  setLastDigest(digest: DailyDigest): void {
    this.state.lastDigest = digest;
    this.state.lastDigestAt = digest.generatedAt;
    this.autoSave();
  }

  /**
   * Persist the timestamp of the most recent strategy snapshot embedded
   * in a daily run output (#1270). Called from the daily pipeline after
   * `computeStrategy()` succeeds; the cadence gate in
   * {@link shouldComputeStrategy} reads this on the next run.
   */
  setLastStrategyAt(iso: string): void {
    this.state.lastStrategyAt = iso;
    this.autoSave();
  }

  /**
   * Update monthly merged PR counts for dashboard display.
   * @param counts - Monthly merged PR counts keyed by YYYY-MM
   */
  setMonthlyMergedCounts(counts: Record<string, number>): void {
    this.state.monthlyMergedCounts = counts;
    this.autoSave();
  }

  /**
   * Update monthly closed PR counts for dashboard display.
   * @param counts - Monthly closed PR counts keyed by YYYY-MM
   */
  setMonthlyClosedCounts(counts: Record<string, number>): void {
    this.state.monthlyClosedCounts = counts;
    this.autoSave();
  }

  /**
   * Update monthly opened PR counts for dashboard display.
   * @param counts - Monthly opened PR counts keyed by YYYY-MM
   */
  setMonthlyOpenedCounts(counts: Record<string, number>): void {
    this.state.monthlyOpenedCounts = counts;
    this.autoSave();
  }

  /**
   * Drop the synced copy of the local repository cache. The cache is
   * per-machine and lives in `local-config.json` (#1950).
   */
  clearSyncedLocalRepoCache(): void {
    if (this.state.localRepoCache === undefined) return;
    delete this.state.localRepoCache;
    this.autoSave();
  }

  // === Merged PR Storage ===

  /** Returns all stored merged PRs (sorted by merge date descending via addMergedPRs). */
  getMergedPRs(): StoredMergedPR[] {
    return this.state.mergedPRs ?? [];
  }

  /**
   * Add merged PRs to storage, deduplicating by URL.
   * Entries with URLs that fail {@link parseGitHubUrl} are dropped before
   * persistence (read-side filters in dashboard-data already skip them, but
   * this prevents the bad data from reaching disk in the first place).
   *
   * Re-seen URLs are not re-added, but upgrade the stored entry in place
   * (#1461): outcome-ledger fields (`openedAt`, `firstMaintainerResponseAt`)
   * missing on the stored entry are filled from the richer incoming one.
   * Existing values are never overwritten, so stamps that live only on the
   * stored entry (commentsFetchedAt, learningsExtractedAt) and earlier
   * enriched writes stay intact.
   *
   * @param prs - Merged PRs to add (duplicates by URL upgrade in place)
   * @returns count of entries added vs. dropped (invalid URL)
   */
  addMergedPRs(prs: StoredMergedPR[]): { added: number; dropped: number } {
    if (prs.length === 0) return { added: 0, dropped: 0 };
    const { valid: unpicked, dropped } = filterValidUrlEntries(prs, 'merged');
    const valid = unpicked.map((pr) => this.withPick(pr));
    if (valid.length === 0) return { added: 0, dropped };
    if (!this.state.mergedPRs) this.state.mergedPRs = [];
    const byUrl = new Map(this.state.mergedPRs.map((pr) => [pr.url, pr]));
    const newPRs: StoredMergedPR[] = [];
    let upgraded = false;
    for (const pr of valid) {
      const existing = byUrl.get(pr.url);
      if (existing) {
        upgraded = upgradeLedgerFields(existing, pr) || upgraded;
      } else {
        newPRs.push(pr);
        byUrl.set(pr.url, pr);
      }
    }
    if (newPRs.length === 0 && !upgraded) return { added: 0, dropped };
    this.state.mergedPRs.push(...newPRs);
    this.state.mergedPRs.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
    debug(MODULE, `Added ${newPRs.length} merged PRs (total: ${this.state.mergedPRs.length})`);
    // A PR that merged after being recorded closed leaves the closed ledger (#1923).
    repoScoring.evictClosedPRs(this.state, []);
    this.tryReconcilePRCounts();
    this.autoSave();
    return { added: newPRs.length, dropped };
  }

  /**
   * Copy the vet-time prediction for the PR's closing issue onto a ledger
   * entry (#1824). Returns the entry unchanged when it has no issueUrl, already
   * carries a pick, or no snapshot was recorded for that issue.
   */
  private withPick<T extends LedgerFields>(pr: T): T {
    if (!pr.issueUrl || pr.pick) return pr;
    const key = pr.issueUrl.toLowerCase();
    const pick = this.getPickSnapshots().find((p) => p.issueUrl.toLowerCase() === key);
    return pick ? { ...pr, pick } : pr;
  }

  /** Returns the most recent merge date, used as a watermark for incremental fetching. */
  getMergedPRWatermark(): string | undefined {
    return this.state.mergedPRs?.[0]?.mergedAt || undefined;
  }

  // === Closed PR Storage ===

  /** Returns all stored closed-without-merge PRs (sorted by close date descending via addClosedPRs). */
  getClosedPRs(): StoredClosedPR[] {
    return this.state.closedPRs ?? [];
  }

  /**
   * Add closed PRs to storage, deduplicating by URL.
   * Entries with URLs that fail {@link parseGitHubUrl} are dropped before
   * persistence (read-side filters in dashboard-data already skip them, but
   * this prevents the bad data from reaching disk in the first place).
   *
   * Re-seen URLs upgrade the stored entry's missing ledger fields in place
   * (#1461) — see {@link addMergedPRs} for the full semantics. URLs already
   * in the merged ledger are skipped (#1923).
   *
   * @param prs - Closed PRs to add (duplicates by URL upgrade in place)
   * @returns count of entries added vs. dropped (invalid URL)
   */
  addClosedPRs(prs: StoredClosedPR[]): { added: number; dropped: number } {
    if (prs.length === 0) return { added: 0, dropped: 0 };
    const { valid: unpicked, dropped } = filterValidUrlEntries(prs, 'closed');
    // A merged PR is never closed-without-merge: skip it so a caller holding
    // a pre-eviction copy of the closed ledger cannot put it back (#1923).
    const mergedUrls = new Set(this.getMergedPRs().map((pr) => pr.url));
    const valid = unpicked.filter((pr) => !mergedUrls.has(pr.url)).map((pr) => this.withPick(pr));
    if (valid.length === 0) return { added: 0, dropped };
    if (!this.state.closedPRs) this.state.closedPRs = [];
    const byUrl = new Map(this.state.closedPRs.map((pr) => [pr.url, pr]));
    const newPRs: StoredClosedPR[] = [];
    let upgraded = false;
    for (const pr of valid) {
      const existing = byUrl.get(pr.url);
      if (existing) {
        upgraded = upgradeLedgerFields(existing, pr) || upgraded;
      } else {
        newPRs.push(pr);
        byUrl.set(pr.url, pr);
      }
    }
    if (newPRs.length === 0 && !upgraded) return { added: 0, dropped };
    this.state.closedPRs.push(...newPRs);
    this.state.closedPRs.sort((a, b) => b.closedAt.localeCompare(a.closedAt));
    debug(MODULE, `Added ${newPRs.length} closed PRs (total: ${this.state.closedPRs.length})`);
    this.tryReconcilePRCounts();
    this.autoSave();
    return { added: newPRs.length, dropped };
  }

  /**
   * Remove closed-ledger entries that are open again (`openUrls`) or sit in
   * the merged ledger, lowering the affected repos' closed counts with them
   * (#1923). See repoScoring.evictClosedPRs.
   * @returns the number of entries removed
   */
  evictClosedPRs(openUrls: Iterable<string>): number {
    const evicted = repoScoring.evictClosedPRs(this.state, openUrls);
    if (evicted > 0) this.autoSave();
    return evicted;
  }

  /**
   * Remove ledger rows and repoScores entries for repositories in
   * `config.untrackedOrgs` and for `privateRepos`, which must hold only
   * repositories GitHub reported private in this run (#1924). See
   * repoScoring.evictExcludedRepos.
   */
  evictExcludedRepos(privateRepos: Iterable<string>): repoScoring.EvictedRepos {
    const evicted = repoScoring.evictExcludedRepos(this.state, privateRepos);
    if (evicted.untrackedOrgRows + evicted.privateRows + evicted.repos > 0) this.autoSave();
    return evicted;
  }

  /** Returns the most recent close date, used as a watermark for incremental fetching. */
  getClosedPRWatermark(): string | undefined {
    return this.state.closedPRs?.[0]?.closedAt || undefined;
  }

  /**
   * Stamp `commentsFetchedAt` on the merged or closed PR matching `url` (#867).
   * No-op when no PR with that URL is stored.
   */
  markPRCommentsFetched(url: string, fetchedAt: string): void {
    const merged = this.state.mergedPRs?.find((pr) => pr.url === url);
    if (merged) {
      merged.commentsFetchedAt = fetchedAt;
      this.autoSave();
      return;
    }
    const closed = this.state.closedPRs?.find((pr) => pr.url === url);
    if (closed) {
      closed.commentsFetchedAt = fetchedAt;
      this.autoSave();
    }
  }

  /**
   * Overwrite the first-response lookup on the merged or closed PR matching
   * `url`. Unlike addMergedPRs/addClosedPRs, which only fill missing fields,
   * this replaces `firstMaintainerResponseAt` (clearing it when `at` is
   * undefined) so ledger-backfill can recompute values recorded under an older
   * maintainer rule. No-op when no PR with that URL is stored.
   */
  setLedgerResponse(url: string, at: string | undefined, rule: number): void {
    const entry =
      this.state.mergedPRs?.find((pr) => pr.url === url) ?? this.state.closedPRs?.find((pr) => pr.url === url);
    if (!entry) return;
    if (at === undefined) delete entry.firstMaintainerResponseAt;
    else entry.firstMaintainerResponseAt = at;
    entry.responseRule = rule;
    this.autoSave();
  }

  /**
   * Stamp `learningsExtractedAt` on the merged or closed PR matching `url` (#867).
   * No-op when no PR with that URL is stored.
   */
  markPRLearningsExtracted(url: string, extractedAt: string): void {
    const merged = this.state.mergedPRs?.find((pr) => pr.url === url);
    if (merged) {
      merged.learningsExtractedAt = extractedAt;
      this.autoSave();
      return;
    }
    const closed = this.state.closedPRs?.find((pr) => pr.url === url);
    if (closed) {
      closed.learningsExtractedAt = extractedAt;
      this.autoSave();
    }
  }

  /**
   * Stamp a written guideline proposal on the merged or closed PR matching
   * `url` (#2041). `machineId` is omitted when this machine has none.
   * No-op when no PR with that URL is stored.
   */
  markPRLearningsProposed(url: string, proposedAt: string, machineId: string | undefined): void {
    const entry =
      this.state.mergedPRs?.find((pr) => pr.url === url) ?? this.state.closedPRs?.find((pr) => pr.url === url);
    if (!entry) return;
    entry.learningsProposedAt = proposedAt;
    if (machineId === undefined) delete entry.learningsProposedOn;
    else entry.learningsProposedOn = machineId;
    this.autoSave();
  }

  // === Configuration ===

  /**
   * Merge partial config updates into the current configuration.
   * @param config - Partial config object to merge
   */
  updateConfig(config: Partial<AgentState['config']>): void {
    this.state.config = { ...this.state.config, ...config };
    this.autoSave();
  }

  // === Issue Management ===

  /**
   * Track a new issue, or refresh the claim on one already tracked.
   *
   * Matching uses {@link issueRefKey} (same normalization as
   * {@link releaseIssue}), so a re-claim through a differently cased or
   * suffixed URL updates the existing entry instead of adding a duplicate.
   * On a match only `status` and `updatedAt` are taken from `issue`:
   * `updatedAt` is the claim stamp `releaseIssue` compares against the PR's
   * close time (#1863), so a re-claim after the close must move it forward
   * or the daily run would release the new claim as if it were the old one.
   *
   * @param issue - The issue to track
   */
  addIssue(issue: TrackedIssue): void {
    const key = issueRefKey(issue.url);
    const existing = this.state.activeIssues.find((i) => (key ? issueRefKey(i.url) === key : i.url === issue.url));
    if (existing) {
      existing.status = issue.status;
      existing.updatedAt = issue.updatedAt;
      debug(MODULE, `Issue ${issue.url} already tracked; refreshed claim stamp to ${issue.updatedAt}`);
      this.autoSave();
      return;
    }

    this.state.activeIssues.push(issue);
    debug(MODULE, `Added issue: ${issue.repo}#${issue.number}`);
    this.autoSave();
  }

  /**
   * Release a claim: drop the issue from `activeIssues` (#1863). Called by
   * the daily run when the user closed their own PR for the issue unmerged.
   *
   * What changes: the issue leaves the tracked set that
   * `IssueConversationMonitor.fetchCommentedIssues` excludes, so from the
   * next run it re-enters the commented-issue monitor like any other issue
   * the user has commented on, and it stops reading as in progress wherever
   * `activeIssues` is listed. Capacity is NOT affected: `assessCapacity`
   * counts open PRs only, never tracked issues.
   *
   * Matching uses {@link issueRefKey} (case-insensitive owner/repo, trailing
   * slash and fragment ignored), falling back to the exact string for a URL
   * that does not parse. The removal cannot be undone, so with
   * `claimedBefore` set the entry is kept when its `updatedAt` is at or after
   * that instant: `updatedAt` is the claim stamp the `claim` command writes
   * (`createdAt` there is the issue's GitHub creation date), so a claim made
   * after the PR closed is a deliberate re-claim that must survive.
   * Unparseable timestamps keep the entry for the same reason.
   *
   * @param issueUrl - URL of the issue to release
   * @param claimedBefore - ISO instant (the PR's close time); only a claim
   *   recorded strictly before it is released
   */
  releaseIssue(issueUrl: string, claimedBefore?: string): ReleaseIssueResult {
    const key = issueRefKey(issueUrl);
    const index = this.state.activeIssues.findIndex((i) => (key ? issueRefKey(i.url) === key : i.url === issueUrl));
    if (index === -1) {
      debug(MODULE, `releaseIssue: ${issueUrl} is not tracked; nothing to release`);
      return 'not_tracked';
    }
    const entry = this.state.activeIssues[index];
    if (claimedBefore !== undefined) {
      const claimedMs = Date.parse(entry.updatedAt);
      const cutoffMs = Date.parse(claimedBefore);
      if (Number.isNaN(claimedMs) || Number.isNaN(cutoffMs) || claimedMs >= cutoffMs) {
        debug(
          MODULE,
          `releaseIssue: keeping ${entry.repo}#${entry.number}; claim stamp ${entry.updatedAt} is not before ${claimedBefore}`,
        );
        return 'newer_claim';
      }
    }
    this.state.activeIssues.splice(index, 1);
    debug(MODULE, `Released issue claim: ${entry.repo}#${entry.number}`);
    this.autoSave();
    return 'released';
  }

  // === Trusted Projects ===

  /**
   * Add a repository to the trusted projects list. No-op if already trusted.
   * @param repo - Repository in "owner/repo" format
   */
  addTrustedProject(repo: string): void {
    if (!this.state.config.trustedProjects.includes(repo)) {
      this.state.config.trustedProjects.push(repo);
      debug(MODULE, `Added trusted project: ${repo}`);
      this.autoSave();
    }
  }

  private static matchesExclusion(repo: string, repos: string[], orgs?: string[]): boolean {
    const repoLower = repo.toLowerCase();
    if (repos.some((r) => r.toLowerCase() === repoLower)) return true;
    if (orgs?.some((o) => o.toLowerCase() === repoLower.split('/', 1)[0])) return true;
    return false;
  }

  /**
   * Remove excluded repos/orgs from trusted projects.
   * @param repos - Repository names to exclude
   * @param orgs - Organization names to exclude
   */
  cleanupExcludedData(repos: string[], orgs: string[]): void {
    const matches = (repo: string): boolean => StateManager.matchesExclusion(repo, repos, orgs);

    const beforeTrusted = this.state.config.trustedProjects.length;
    this.state.config.trustedProjects = this.state.config.trustedProjects.filter((p) => !matches(p));
    const removedTrusted = beforeTrusted - this.state.config.trustedProjects.length;

    if (removedTrusted > 0) {
      debug(MODULE, `Removed ${removedTrusted} trusted project(s) for excluded repos/orgs`);
      this.autoSave();
    }
  }

  // === Starred Repos Management ===

  /** Returns cached starred repository names. */
  getStarredRepos(): string[] {
    return this.state.config.starredRepos || [];
  }

  /**
   * Update the cached starred repositories and timestamp.
   * @param repos - Repository names in "owner/repo" format
   */
  setStarredRepos(repos: string[]): void {
    this.state.config.starredRepos = repos;
    this.state.config.starredReposLastFetched = new Date().toISOString();
    debug(MODULE, `Updated starred repos: ${repos.length} repositories`);
    this.autoSave();
  }

  /** Returns true if starred repos cache is older than 24 hours. */
  isStarredReposStale(): boolean {
    const lastFetched = this.state.config.starredReposLastFetched;
    if (!lastFetched) {
      return true;
    }

    const staleThresholdMs = 24 * 60 * 60 * 1000; // 24 hours
    const lastFetchedDate = new Date(lastFetched);
    const now = new Date();
    return now.getTime() - lastFetchedDate.getTime() > staleThresholdMs;
  }

  // === Shelve/Unshelve ===

  /**
   * Shelve a PR URL, hiding it from daily digest and capacity.
   * @param url - The PR URL to shelve
   * @param reasons - The PR's action reasons right now (`shelveReasonsOf`), when known
   * @returns true if newly shelved, false if already shelved
   */
  shelvePR(url: string, reasons?: string[]): boolean {
    if (!this.state.config.shelvedPRUrls) {
      this.state.config.shelvedPRUrls = [];
    }
    // Record every shelve, a repeat included (#1922): the daily run compares
    // maintainer activity and the action reasons against this, so re-shelving
    // a PR acknowledges everything up to now.
    const now = new Date();
    this.state.config.shelvedPRInfo = {
      ...this.state.config.shelvedPRInfo,
      [issueRefKey(url) ?? url]: { at: now.toISOString(), reasons },
    };
    const isNew = this.shelvedIndex(url) === -1;
    if (isNew) {
      this.state.config.shelvedPRUrls.push(url);
    }
    this.autoSave();
    return isNew;
  }

  /**
   * Index of a PR in `shelvedPRUrls`, matched through {@link issueRefKey} so
   * a URL typed in different casing or with a trailing slash still finds the
   * entry (#1922). -1 when not shelved.
   */
  private shelvedIndex(url: string): number {
    const key = issueRefKey(url);
    return (this.state.config.shelvedPRUrls ?? []).findIndex((u) => (key ? issueRefKey(u) === key : u === url));
  }

  /**
   * Unshelve a PR URL, restoring it to daily digest.
   * @param url - The PR URL to unshelve
   * @returns true if removed from shelf, false if not shelved
   */
  unshelvePR(url: string): boolean {
    const index = this.shelvedIndex(url);
    if (index === -1) {
      return false;
    }
    this.state.config.shelvedPRUrls.splice(index, 1);
    if (this.state.config.shelvedPRInfo) {
      delete this.state.config.shelvedPRInfo[issueRefKey(url) ?? url];
    }
    this.autoSave();
    return true;
  }

  /**
   * Fill in the action reasons of a shelve record that has none yet (#1922):
   * the PR was not in the digest when it was shelved, so the first daily run
   * that sees it records them. Never changes reasons already recorded: a
   * reason that clears and comes back was there at shelve time and is not
   * new. No-op for a PR without a shelve record.
   */
  fillShelvedPRReasons(url: string, reasons: string[]): void {
    const info = this.state.config.shelvedPRInfo?.[issueRefKey(url) ?? url];
    if (!info || info.reasons) return;
    info.reasons = reasons;
    this.autoSave();
  }

  /**
   * Check if a PR is currently shelved.
   * @param url - The PR URL to check
   * @returns true if the PR is shelved
   */
  isPRShelved(url: string): boolean {
    return this.shelvedIndex(url) !== -1;
  }

  // === Dismiss / Undismiss Issues ===

  /**
   * Dismiss an issue's (or merged PR's, #1861) notifications. Auto-resurfaces
   * on new activity.
   * @param url - The issue or PR URL to dismiss
   * @param timestamp - ISO timestamp of dismissal
   * @param options.refresh - When set, an existing dismissal is re-stamped with
   *   `timestamp` instead of being left alone, so a second "skip" after newer
   *   activity moves the cutoff forward. Default keeps the original stamp.
   * @param options.headSha - For a reviewed PR (#1857): the head SHA the PR
   *   had when it was dismissed, recorded in `config.dismissedPRHeads` so the
   *   follow-up stays hidden until the head moves. Any head recorded earlier
   *   is replaced, or dropped when this dismiss names none.
   * @returns true if newly dismissed (or re-stamped under `refresh`), false if
   *   already dismissed
   */
  dismissIssue(url: string, timestamp: string, options: { refresh?: boolean; headSha?: string } = {}): boolean {
    if (!this.state.config.dismissedIssues) {
      this.state.config.dismissedIssues = {};
    }
    // An existing entry for the same issue or PR keeps its key (#2001).
    const existing = findRefKey(this.state.config.dismissedIssues, url);
    if (existing !== undefined && !options.refresh) {
      return false;
    }
    const key = existing ?? url;
    this.state.config.dismissedIssues[key] = timestamp;
    this.setDismissedPRHead(key, options.headSha);
    this.autoSave();
    return true;
  }

  /**
   * Restore a dismissed issue to notifications. A recorded dismiss head
   * (#1857) goes with it.
   * @param url - The issue URL to undismiss
   * @returns true if undismissed, false if not currently dismissed
   */
  undismissIssue(url: string): boolean {
    const key = findRefKey(this.state.config.dismissedIssues, url);
    if (key === undefined) {
      return false;
    }
    delete this.state.config.dismissedIssues[key];
    this.setDismissedPRHead(key, undefined);
    this.autoSave();
    return true;
  }

  /**
   * Get the timestamp when an issue was dismissed, or undefined if not dismissed.
   * @param url - The issue URL to check
   */
  getIssueDismissedAt(url: string): string | undefined {
    const dismissed = this.state.config.dismissedIssues;
    const key = findRefKey(dismissed, url);
    return key === undefined ? undefined : dismissed[key];
  }

  /**
   * The head SHA recorded when a reviewed PR's follow-up was dismissed
   * (#1857), or undefined when the PR is not dismissed or was dismissed
   * without one.
   * @param url - The PR URL to check
   */
  getDismissedPRHead(url: string): string | undefined {
    const heads = this.state.config.dismissedPRHeads;
    const key = findRefKey(heads, url);
    return key === undefined ? undefined : heads[key];
  }

  /**
   * Record or (with `undefined`) drop the dismiss head for `url`, replacing
   * any head stored under another form of the same PR's URL (#2001); no save.
   */
  private setDismissedPRHead(url: string, headSha: string | undefined): void {
    if (!this.state.config.dismissedPRHeads) {
      this.state.config.dismissedPRHeads = {};
    }
    const existing = findRefKey(this.state.config.dismissedPRHeads, url);
    if (existing !== undefined) {
      delete this.state.config.dismissedPRHeads[existing];
    }
    if (headSha !== undefined) {
      this.state.config.dismissedPRHeads[url] = headSha;
    }
  }

  // === Status Overrides ===

  /**
   * Set a manual status override for a PR. Auto-clears when the PR has new activity.
   * @param url - The PR URL
   * @param status - The overridden status
   * @param lastActivityAt - ISO timestamp of PR's last activity when override was set
   */
  /** Vet-time predictions awaiting a ledger join (#1824), oldest first. */
  getPickSnapshots(): PickSnapshot[] {
    return this.state.pickSnapshots ?? [];
  }

  /**
   * Record vet-time predictions (#1824). The first prediction for an issue
   * wins: a later re-vet (often after the user's own PR exists) must not
   * replace the one that picked it. The oldest entries are dropped past
   * {@link MAX_PICK_SNAPSHOTS}.
   *
   * ponytail: never refreshed, so an issue vetted months before it is picked
   * keeps its old grade. Replace snapshots older than N days if that skews
   * calibration.
   */
  recordPickSnapshots(snapshots: PickSnapshot[]): void {
    const known = new Set(this.getPickSnapshots().map((p) => p.issueUrl.toLowerCase()));
    const fresh = snapshots.filter((p) => {
      const key = p.issueUrl.toLowerCase();
      if (known.has(key)) return false;
      known.add(key);
      return true;
    });
    if (fresh.length === 0) return;
    this.state.pickSnapshots = [...this.getPickSnapshots(), ...fresh].slice(-MAX_PICK_SNAPSHOTS);
    this.autoSave();
  }

  /**
   * The durable search seen-set (#1528) — issue URLs surfaced by recent
   * searches, fed into oss-scout for result rotation. Returns `[]` when none
   * recorded yet.
   */
  getSearchSeen(): SearchSeenEntry[] {
    return this.state.searchSeen ?? [];
  }

  /**
   * Replace the search seen-set (#1528). Callers merge the just-surfaced URLs
   * and cull stale entries before calling this; the manager only persists.
   */
  setSearchSeen(seen: SearchSeenEntry[]): void {
    this.state.searchSeen = seen;
    this.autoSave();
  }

  /**
   * The rendered morning report as last published to the Gist (#1698), so a
   * machine other than the one that ran overnight can read it. Null in local
   * mode or before the first publish.
   */
  getOvernightReportDocument(): string | null {
    const content = this.gistStore?.getDocument(OVERNIGHT_REPORT_DOCUMENT) ?? null;
    return content === '' ? null : content;
  }

  /**
   * Stage the rendered morning report for the next Gist push (#1698).
   * Freeform document, last-write-wins like guidelines. No-op in local mode:
   * the file on disk is the only copy there, which is fine on one machine.
   */
  setOvernightReportDocument(content: string): void {
    this.gistStore?.setDocument(OVERNIGHT_REPORT_DOCUMENT, content);
  }

  /** Latest overnight run (#1574); `undefined` before the first one. */
  getLastOvernight(): OvernightRecord | undefined {
    return this.state.lastOvernight;
  }

  /** Replace the overnight record (#1574): a new run, or a run plus a recorded branch. */
  setLastOvernight(record: OvernightRecord): void {
    this.state.lastOvernight = record;
    this.autoSave();
  }

  /** Broad-phase language rotation cursor (#1630); `undefined` before the first search. */
  getSearchRotation(): SearchRotation | undefined {
    return this.state.searchRotation;
  }

  /** Persist the cursor scout advanced during a search (#1630). */
  setSearchRotation(rotation: SearchRotation): void {
    this.state.searchRotation = rotation;
    this.autoSave();
  }

  // === Work claims (#1856, #1852) ===

  /** Every stored claim, expired ones included; `getActiveWorkClaims` is the usual read. */
  getWorkClaims(): WorkClaim[] {
    return this.state.workClaims ?? [];
  }

  /** The claims still live at `nowMs`, in stored order. */
  getActiveWorkClaims(nowMs = Date.now()): WorkClaim[] {
    return activeWorkClaims(this.getWorkClaims(), nowMs);
  }

  /**
   * The live claims for a write that is about to replace the list: expired
   * claims drop out here (pruning). One with an `expiresAt` that does not
   * parse is pruned like any expired claim, but it is a data problem rather
   * than the passage of time, so it is reported.
   */
  private pruneWorkClaims(nowMs: number): WorkClaim[] {
    const stored = this.getWorkClaims();
    for (const claim of stored) {
      if (!Number.isFinite(Date.parse(claim.expiresAt))) {
        warn(
          MODULE,
          `Pruning work claim on ${claim.url} (session ${claim.session}): expiresAt "${claim.expiresAt}" is not a date`,
        );
      }
    }
    return activeWorkClaims(stored, nowMs);
  }

  /**
   * Record a claim, replacing any claim on the same item (#1856). Expired
   * claims are pruned in the same write. An absolute set: re-running it on a
   * refreshed Gist baseline keeps every other machine's claims.
   * @returns true when a live claim on the item was replaced
   */
  upsertWorkClaim(claim: WorkClaim, nowMs = Date.now()): boolean {
    const key = workClaimKey(claim.url);
    const live = this.pruneWorkClaims(nowMs);
    const isReplaced = live.some((c) => workClaimKey(c.url) === key);
    this.state.workClaims = [...live.filter((c) => workClaimKey(c.url) !== key), claim];
    this.autoSave();
    return isReplaced;
  }

  /**
   * Mark the live claim on `url` finished at `at` (#1856): the branch is ready
   * to collect, and `expiresAt` is extended so it stays collectable (see
   * {@link finishWorkClaim}). Expired claims are pruned in the same write.
   * Without a live claim nothing is written: a prune alone would mark the
   * state un-pushed and raise a sync alarm for a change nobody made.
   * @returns the updated claim, or undefined when no live claim exists
   */
  finishWorkClaim(url: string, at: string, nowMs = Date.now()): WorkClaim | undefined {
    const key = workClaimKey(url);
    const live = this.pruneWorkClaims(nowMs);
    const existing = live.find((claim) => workClaimKey(claim.url) === key);
    if (!existing) return undefined;
    const updated = finishWorkClaim(existing, at);
    this.state.workClaims = live.map((claim) => (claim === existing ? updated : claim));
    this.autoSave();
    return updated;
  }

  /**
   * Drop claims: the one on `url`, or every claim held by `session` (optionally
   * only of one `kind`). Expired claims are pruned in the same write; when
   * nothing matches, nothing is written (see {@link finishWorkClaim}).
   * @returns the URLs of the live claims released
   */
  releaseWorkClaims(selector: { url?: string; session?: string; kind?: string }, nowMs = Date.now()): string[] {
    const key = selector.url === undefined ? undefined : workClaimKey(selector.url);
    const isMatch = (claim: WorkClaim): boolean => {
      if (key !== undefined && workClaimKey(claim.url) !== key) return false;
      if (selector.session !== undefined && claim.session !== selector.session) return false;
      return selector.kind === undefined || claim.kind === selector.kind;
    };
    const live = this.pruneWorkClaims(nowMs);
    const released = live.filter((claim) => isMatch(claim)).map((claim) => claim.url);
    if (released.length > 0) {
      this.state.workClaims = live.filter((claim) => !isMatch(claim));
      this.autoSave();
    }
    return released;
  }

  /**
   * Record a PR the tool just opened (#1911) so the pacing caps count it
   * before the next `daily`. Idempotent per URL (the first open time is
   * kept); entries older than the 24-hour window are pruned in the same write.
   * @returns true when the PR was not recorded yet
   */
  recordNewPR(url: string, nowMs = Date.now()): boolean {
    const key = url.toLowerCase();
    // A stamp from a host whose clock runs ahead is stored as now, so it ages out like the others.
    const kept = (this.state.recentNewPRs ?? [])
      .map((e) => (Date.parse(e.openedAt) > nowMs ? { ...e, openedAt: isoAt(nowMs) } : e))
      .filter((e) => Date.parse(e.openedAt) > nowMs - PACING_WINDOW_MS);
    const isNew = kept.every((e) => e.url.toLowerCase() !== key);
    this.state.recentNewPRs = isNew ? [...kept, { url, openedAt: isoAt(nowMs) }] : kept;
    this.autoSave();
    return isNew;
  }

  setStatusOverride(url: string, status: FetchedPRStatus, lastActivityAt: string): void {
    if (!this.state.config.statusOverrides) {
      this.state.config.statusOverrides = {};
    }
    // An existing override for the same PR keeps its key (#2001).
    this.state.config.statusOverrides[findRefKey(this.state.config.statusOverrides, url) ?? url] = {
      status,
      setAt: new Date().toISOString(),
      lastActivityAt,
    };
    this.autoSave();
  }

  /**
   * Remove a manual status override for a PR.
   * @param url - The PR URL
   * @returns true if an override was removed, false if none existed
   */
  clearStatusOverride(url: string): boolean {
    const key = findRefKey(this.state.config.statusOverrides, url);
    if (!this.state.config.statusOverrides || key === undefined) {
      return false;
    }
    delete this.state.config.statusOverrides[key];
    this.autoSave();
    return true;
  }

  /**
   * Get the status override for a PR, auto-clearing if new activity has occurred.
   * @param url - The PR URL
   * @param currentUpdatedAt - PR's current updatedAt timestamp for staleness check
   * @returns The override if still valid, undefined otherwise
   */
  getStatusOverride(url: string, currentUpdatedAt?: string): StatusOverride | undefined {
    const overrides = this.state.config.statusOverrides;
    const key = findRefKey(overrides, url);
    const override = key === undefined ? undefined : overrides?.[key];
    if (!override) return undefined;

    // Auto-clear if the PR has new activity since the override was set
    if (currentUpdatedAt && currentUpdatedAt > override.lastActivityAt) {
      this.clearStatusOverride(url);
      return undefined;
    }
    return override;
  }

  // === Repository Scoring (delegated to repo-score-manager) ===

  /**
   * Get the score record for a repository.
   * @param repo - Repository in "owner/repo" format
   * @returns Read-only score record, or undefined if not tracked
   */
  getRepoScore(repo: string): Readonly<RepoScore> | undefined {
    return repoScoring.getRepoScore(this.state, repo);
  }

  /**
   * Update scoring data for a repository.
   * @param repo - Repository in "owner/repo" format
   * @param updates - Partial score fields to merge
   */
  updateRepoScore(repo: string, updates: RepoScoreUpdate): void {
    repoScoring.updateRepoScore(this.state, repo, updates);
    this.autoSave();
  }

  /** Record each repo's outcome evidence; see repoScoring.restoreUnchangedEvaluations. */
  snapshotRepoOutcomes(): repoScoring.OutcomeSnapshot {
    return repoScoring.snapshotOutcomes(this.state);
  }

  /**
   * Put back `lastEvaluatedAt` for repos whose outcome evidence ends where
   * `snapshot` found it, so a count written in several steps that nets to no
   * change does not count as a re-evaluation (#2045).
   */
  restoreUnchangedEvaluations(snapshot: repoScoring.OutcomeSnapshot): void {
    if (repoScoring.restoreUnchangedEvaluations(this.state, snapshot) > 0) this.autoSave();
  }

  /**
   * Returns repository names that have at least one merged PR. Read `getState().repoScores` instead.
   *
   * @deprecated Since #2256; will be removed in the next major version.
   */
  getReposWithMergedPRs(): string[] {
    return repoScoring.getReposWithMergedPRs(this.state);
  }

  /**
   * Returns repository names with open PRs but no merged PRs yet. Read `getState().repoScores` instead.
   *
   * @deprecated Since #2256; will be removed in the next major version.
   */
  getReposWithOpenPRs(): string[] {
    return repoScoring.getReposWithOpenPRs(this.state);
  }

  /**
   * Returns repos above the score threshold. Read `getState().repoScores` instead.
   * @param minScore - Minimum score (default: config.minRepoScoreThreshold)
   *
   * @deprecated Since #2256; will be removed in the next major version.
   */
  getHighScoringRepos(minScore?: number): string[] {
    return repoScoring.getHighScoringRepos(this.state, minScore);
  }

  /**
   * Returns repos below the score threshold.
   * @param maxScore - Maximum score (default: config.minRepoScoreThreshold)
   */
  getLowScoringRepos(maxScore?: number): string[] {
    return repoScoring.getLowScoringRepos(this.state, maxScore);
  }

  /** Returns aggregate contribution statistics (merge rate, PR counts, repo breakdown). */
  getStats(): Stats {
    return repoScoring.getStats(this.state);
  }

  /** Rename a transferred repo everywhere in the state, and its guidelines file with it. See repo-rename.ts. */
  renameRepo(from: string, to: string): void {
    const guidelines = this.getGuidelines(from);
    if (guidelines !== null && this.getGuidelines(to) === null) {
      guidelinesStoreModule.setGuidelines(this.gistStore, to, guidelines);
      guidelinesStoreModule.deleteGuidelines(this.gistStore, from);
      // A review of a file that is gone; the one that moves along belongs to the file just moved.
      delete this.state.guidelinesReviews?.[to];
    }
    renameRepo(this.state, from, to);
    this.autoSave();
  }

  /**
   * Reconcile repoScores merged/closed counts with the stored PR arrays.
   * Bumps counters when the array has more PRs than the counter tracks.
   */
  private reconcilePRCounts(): void {
    const merged = this.state.mergedPRs ?? [];
    const closed = this.state.closedPRs ?? [];
    if (merged.length === 0 && closed.length === 0) return;
    const updated = repoScoring.reconcilePRCounts(this.state, merged, closed);
    if (updated) this.autoSave();
  }
}

/** Whether the same changes can still be pushed after `err`: not on a conflict, or a Gist that is gone or unusable. */
function isLaterPushPossible(err: unknown): boolean {
  if (err instanceof GistPermissionError) return true;
  return !(err instanceof GistConcurrencyError || err instanceof ConfigurationError);
}

const NO_LOCAL_COPY =
  'This machine keeps its state in a Gist, but the Gist cannot be used right now and there is no readable local copy ' +
  '(state-cache.json). Nothing was saved. Check the network and that the GitHub token has the gist scope, then retry. ' +
  'To start over with empty state instead, delete the gist-id and state-cache.json files in ~/.oss-autopilot and ' +
  'restart any running dashboard or MCP server.';

/** The raw `state.json` fields {@link loadGistCopy} decides on, read before any validation. */
interface StoredModeFields {
  lastRunAt?: string;
  config?: { persistence?: string; setupComplete?: boolean };
}

/** The {@link StoredModeFields} of `state.json`; null when the file is missing or damaged. */
function readStoredModeFields(): StoredModeFields | null {
  try {
    return JSON.parse(fs.readFileSync(getStatePath(), 'utf8')) as StoredModeFields | null;
  } catch (err) {
    debug(MODULE, 'No mode to read from state.json', err);
    return null;
  }
}

/**
 * Whether `local` is a `state.json` that a process of a release before #2155
 * saved on a Gist machine: without a token it found no `state.json` (the sync
 * had renamed it away) and saved a blank one, which says `local`. Reading it
 * would take the machine out of Gist mode and drop every exclusion and ban.
 * The marks: never set up, while the Gist ID and a set-up cache are there. A
 * real `state --unlink` removes the ID and moves the cache away.
 */
function isLeftoverLocalFile(local: StoredModeFields | null): boolean {
  const mode = local?.config?.persistence ?? 'local';
  if (mode !== 'local' || local?.config?.setupComplete === true) return false;
  if (!fs.existsSync(getGistIdPath())) return false;
  return readStateCache()?.config.setupComplete === true;
}

const LEFTOVER_LOCAL_FILE =
  'state.json says this machine keeps its state locally, but was saved by a process of an older release that could ' +
  'not use the Gist, and was never set up. This machine syncs through the state Gist, so the file is ignored; ' +
  'the next sync with a token adds its exclusions and sets it aside.';

/** {@link isLeftoverLocalFile}, told to the user once. */
function isReportedLeftoverLocalFile(local: StoredModeFields | null): boolean {
  if (!isLeftoverLocalFile(local)) return false;
  recordStateNotice(LEFTOVER_LOCAL_FILE);
  return true;
}

/** The persistence mode a `state.json` asks for: `gist` for a leftover of an older release too. */
function requestedMode(local: StoredModeFields | null): string | undefined {
  return isReportedLeftoverLocalFile(local) ? 'gist' : local?.config?.persistence;
}

/**
 * Whether `state.json` is the live copy of a process in local mode on a Gist
 * machine (#2155): it asks for Gist mode and was saved after the cache.
 */
function isStateFileLive(): boolean {
  const cachedAt = stampOf(getStateCachePath());
  const local = readStoredModeFields();
  if (cachedAt === undefined || local?.lastRunAt === undefined || local.config?.persistence !== 'gist') return false;
  return Date.parse(local.lastRunAt) > Date.parse(cachedAt);
}

/**
 * Whether another process ran `state --unlink`: `state.json` says `local` and
 * the Gist ID is gone. A blank `state.json` that a process of an older release
 * saved, or one a local-mode process saved while another joined the Gist,
 * leaves the ID in place; new processes ignore the first, and the joining
 * process takes in the second.
 */
function isUnlinked(): boolean {
  return !fs.existsSync(getGistIdPath()) && readStoredModeFields()?.config?.persistence === 'local';
}

/**
 * Whether `state.json` is damaged on a machine whose Gist cache is fine
 * (#2155). Gist mode never writes `state.json`, so one older than the cache is
 * a leftover: restoring one of its backups, or starting fresh, would bring
 * back state from before the sync and could end Gist mode. A newer one was
 * the live state, and its newest backup is better than the cache; without a
 * usable backup the cache is all there is.
 */
export function isDamagedLeftover(): boolean {
  if (!fs.existsSync(getGistIdPath()) || !isStateFileDamaged() || readStateCache() === null) return false;
  return !isStateFileNewerThanCache() || !hasUsableBackup();
}

/** By file time: the stamp inside a damaged file cannot be trusted. */
function isStateFileNewerThanCache(): boolean {
  return fs.statSync(getStatePath()).mtimeMs > fs.statSync(getStateCachePath()).mtimeMs;
}

/** Unparseable, or a Gist-mode file that fails validation. */
function isStateFileDamaged(): boolean {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(getStatePath(), 'utf8'));
    // A newer release's file is not damaged; loadState refuses it with its own message.
    assertNotNewerVersion(raw, 'state file');
  } catch (err) {
    return err instanceof SyntaxError;
  }
  const isGist = (raw as StoredModeFields | null)?.config?.persistence === 'gist';
  return isGist && !AgentStateSchema.safeParse(migrateState(raw)).success;
}

/** A `state.json` a bootstrap has read: which file it was, and what it held (null when damaged). */
interface MergedStateFile {
  fileId: StateFileIdentity;
  state: AgentState | null;
  /** Damaged, but saved after the cache: not a leftover. Taken before the sync writes the cache. */
  wasLive: boolean;
}

/**
 * Move `merged` out of the way once the Gist holds the state (`synced`). Only
 * that file: one written since, by a server saving an exclusion or by
 * `state --unlink`, is left (`'changed'`), for the caller or the next start.
 * So is `merged` when the move fails (`'failed'`). Without `synced`, what the
 * Gist lacks is not reported.
 */
function retireStateFile(merged: MergedStateFile, synced: AgentState | null): RetireOutcome {
  const move = merged.state ? moveToPreGist : () => preserveRejected(getStatePath(), 'move');
  let keptPath = '';
  let didMove: boolean;
  try {
    didMove = didActOnStateFile(merged.fileId, () => {
      keptPath = move();
    });
  } catch (err) {
    warn(MODULE, `Failed to rename state.json after Gist migration: ${errorMessage(err)}`);
    return { kind: 'failed' };
  }
  if (!didMove) {
    warn(MODULE, 'state.json changed during the Gist sync; it was left for the next command');
    return { kind: 'changed' };
  }
  reportRetired(merged, synced, keptPath);
  return { kind: 'moved', keptAt: keptPath };
}

/** What {@link retireStateFile} did with `state.json`. */
type RetireOutcome = { kind: 'moved'; keptAt: string } | { kind: 'changed' } | { kind: 'failed' };

/** Rename `state.json`, without replacing the copy an earlier migration left. */
function moveToPreGist(): string {
  const first = `${getStatePath()}.pre-gist-migration`;
  const target = fs.existsSync(first) ? `${first}-${Date.now()}` : first;
  fs.renameSync(getStatePath(), target);
  return target;
}

/** Tell the user what the moved `state.json` had that the synced state lacks, if anything. */
function reportRetired(merged: MergedStateFile, synced: AgentState | null, keptPath: string): void {
  if (merged.state === null) {
    const outcome = merged.wasLive
      ? 'It was newer than the last sync and had no usable backup, so changes saved after that sync are lost. The'
      : 'It was left over from before this machine synced through a Gist. Nothing was lost: the';
    recordStateNotice(
      `state.json was damaged. ${outcome} state comes from the Gist. The damaged file was kept at ${keptPath}.`,
    );
    return;
  }
  // What the unsynced file holds reaches the Gist at the next sync, so it is not missing.
  const pending = synced && (combineCopies(synced, readUnsyncedState()) ?? synced);
  const missing = pending ? mergeLocalChoices(pending, merged.state).added : [];
  if (missing.length === 0) return;
  recordStateNotice(
    `state.json was set aside as older than the last sync, going by its time stamp, and was kept at ${keptPath}. ` +
      `It has entries that are not in the Gist and were not added: ${missing.join('; ')}. Add those you still want again.`,
  );
}

interface GistCopy {
  state: AgentState;
  /** Save to `state-cache.json`; false when the copy only seeds a local-mode `state.json`. */
  isCacheOnly: boolean;
  isBlank: boolean;
  held: HeldCopy | null;
}

/**
 * State for a process that could not use the Gist on a machine that syncs
 * through one (#2155), or null when `state.json` is the copy to load.
 *
 * - No `state.json`: creating the Gist renamed it away, so the cache is the
 *   only local copy. If the cache says local mode, its content still beats
 *   the empty state a missing `state.json` would give.
 * - `state.json` says `gist`: Gist mode never updates that file, so the cache
 *   wins unless `state.json` was saved later (sync was just switched on). One
 *   that was never set up does not win over a cache that was.
 * - `state.json` is damaged: the cache, see {@link isDamagedLeftover}.
 */
function loadGistCopy(): GistCopy | null {
  if (isDamagedLeftover()) return gistCopyFromCache();
  let local: StoredModeFields | null;
  try {
    local = JSON.parse(fs.readFileSync(getStatePath(), 'utf8')) as StoredModeFields | null;
  } catch (err) {
    // A damaged or unreadable state.json is loadState's to report and recover.
    if ((err as { code?: unknown }).code !== 'ENOENT') return null;
    if (peekGistArtifacts() !== 'local') return gistCopyFromCache();
    const cached = readStateCache();
    return cached && { state: cached, isCacheOnly: false, isBlank: false, held: null };
  }
  if (local?.config?.persistence !== 'gist') return isReportedLeftoverLocalFile(local) ? gistCopyFromCache() : null;
  const offline = readOfflineCopy();
  if (offline === null || isStateFileBetter(local, offline.state)) return null;
  return { state: inGistMode(offline.state), isCacheOnly: true, isBlank: false, held: offline.held };
}

/** `isBetterCopy` for a `state.json` that has not been validated yet. */
function isStateFileBetter(local: StoredModeFields, cached: AgentState): boolean {
  const isLocalBlank = cached.config.setupComplete && local.config?.setupComplete !== true;
  return !isLocalBlank && cached.lastRunAt < (local.lastRunAt ?? '');
}

function gistCopyFromCache(): GistCopy {
  const { state, held } = readOfflineCopy() ?? { state: null, held: null };
  return { held, state: inGistMode(state ?? createGistModeState()), isCacheOnly: true, isBlank: state === null };
}

// Singleton instance
let stateManager: StateManager | null = null;
let asyncManagerPromise: Promise<StateManager> | null = null;

// Reads the singleton without creating it: before a command loads state there is no setting to apply.
setBotAccountSource(() => stateManager?.getState().config.botAccounts ?? []);

/**
 * Get the singleton StateManager instance, creating it on first call.
 * @returns The shared StateManager instance
 *
 * @example
 * ```typescript
 * import { getStateManager } from '@oss-autopilot/core';
 *
 * const state = getStateManager();
 * const config = state.getState().config;
 * console.log(config.githubUsername);
 * ```
 */
export function getStateManager(): StateManager {
  if (!stateManager) {
    stateManager = new StateManager();
  }
  return stateManager;
}

/**
 * Get or create a StateManager with Gist-backed persistence.
 * If a StateManager already exists (from sync init), returns it.
 * If a token is provided and no manager exists, creates one with Gist backing.
 * Falls back to sync initialization if no token is provided.
 *
 * **Important:** This must be called (and awaited) before any command runs for
 * Gist mode to be active. It pre-sets the singleton so that subsequent
 * `getStateManager()` calls return the Gist-backed instance. If this is not
 * called first, `getStateManager()` will lazily create a local-only
 * StateManager and Gist checkpoints will be no-ops.
 */
export async function getStateManagerAsync(token?: string): Promise<StateManager> {
  // #1415: a LOCAL-mode singleton does not short-circuit when a token is
  // provided. The only token-bearing caller is ensureGistPersistence, which
  // already verified the config says `persistence: gist` — so a local
  // singleton here means a previous transient init failure fell back (or a
  // tool body lazily created the local manager before auth resolved), and
  // this call is the retry that must be allowed to upgrade it. The old
  // unconditional early return made every retry a dead no-op, permanently
  // latching gist-configured processes into silent local-only writes.
  //
  // #1443: a gist-DEGRADED singleton is the same latch through another door.
  // A degraded bootstrap disarms the store (null gistId) but still assigns
  // gistStore, so isGistMode() alone reported it healthy and the early
  // return made re-bootstrap impossible (refreshFromGist short-circuits
  // forever on the null gistId). A later token-bearing call must be allowed
  // to replace it with a freshly bootstrapped manager.
  if (stateManager && (!token || (stateManager.isGistMode() && !stateManager.isGistDegraded()))) {
    return stateManager;
  }
  if (asyncManagerPromise) return asyncManagerPromise;

  if (token) {
    asyncManagerPromise = StateManager.createWithGist(token)
      .then((mgr) => {
        // Upgrade note: what a fallback manager (local cache-only, or a
        // gist-DEGRADED one, #1443) saved meanwhile is in state-unsynced.json.
        // The bootstrap merged its exclusions and dismissals into the Gist and
        // recorded a notice about the rest (#2155).
        stateManager = mgr;
        asyncManagerPromise = null;
        return mgr;
      })
      .catch((err) => {
        asyncManagerPromise = null;
        // Configuration errors (e.g. GistPermissionError, GistCorruptError)
        // must surface — falling back to local-only would silently split state
        // across machines (#1202).
        if (err instanceof ConfigurationError) throw err;
        // Only fall back on actual network/server errors. Other failures
        // (auth, schema, concurrency conflicts) indicate the Gist mode is
        // broken in a way the user needs to address — silently falling back
        // would write subsequent mutations to the local file while the Gist
        // marker stays in config, causing permanent cross-machine divergence.
        if (!isTransientNetworkError(err)) throw err;
        // Intentional CLI semantics: a one-shot process warns and proceeds
        // local-only. Long-lived callers (MCP) detect this via the
        // ensureGistPersistence return status and retry on later calls.
        warn(MODULE, `Gist initialization failed (transient network error), falling back to local-only mode: ${err}`);
        return getStateManager();
      });
    return asyncManagerPromise;
  }

  return getStateManager();
}

/**
 * Bootstrap helper for processes that may run in Gist persistence mode.
 *
 * Peeks at the state file to check if Gist mode is configured. If so and a
 * valid token is provided, pre-sets the singleton via {@link getStateManagerAsync}
 * so subsequent synchronous {@link getStateManager} calls return the Gist-backed
 * instance. No-op when the state file is absent, unparseable, or not in Gist mode.
 *
 * Consolidates identical filesystem-peek + getStateManagerAsync logic that
 * was duplicated between the CLI bootstrap (`cli.ts`) and MCP tool bootstrap
 * (`mcp-server/src/tools.ts`) — #1000.
 *
 * @param token - GitHub token with `gist` scope, or `null` to skip activation
 *
 * @example
 * // CLI bootstrap
 * await ensureGistPersistence(token);
 */
export type GistPersistenceStatus =
  /** No state file yet, or config does not request gist mode. */
  | 'local-mode'
  /** The state file exists but could not be read/parsed for this attempt
   * (permissions, transient FS error, corrupt JSON). Callers must NOT
   * memoize this as "local mode chosen" — a later attempt may succeed. */
  | 'state-unreadable'
  /** As `state-unreadable`, on a machine that never synced through a Gist
   * (#2183): not to be memoized either, but Gist sync is nothing to warn about. */
  | 'local-unreadable'
  /** Gist mode is configured but no token was available for this attempt. */
  | 'no-token'
  /** Gist mode active: the singleton is gist-backed AND the store is armed
   * (the bootstrap actually verified its Gist — not a degraded fallback). */
  | 'gist'
  /** Gist mode is configured and a token was available, but this process is
   * not writing to the Gist: init either fell back to a local-only manager
   * (transient network failure) or bootstrapped DEGRADED off the local
   * cache (#1443 — gist-backed but disarmed, reads stale and pushes fail).
   * A later call may recover. */
  | 'degraded';

export async function ensureGistPersistence(token: string | null): Promise<GistPersistenceStatus> {
  let persistence: string | undefined;
  try {
    const raw = fs.readFileSync(getStatePath(), 'utf8');
    persistence = requestedMode(JSON.parse(raw) as StoredModeFields | null);
  } catch (err) {
    // Anything other than a missing file (EACCES, EMFILE, corrupt JSON) must
    // not be silently classified as a local-mode CHOICE — that would
    // re-create the #1415 latch through a third door when the caller
    // memoizes the answer.
    const isMissing = (err as { code?: unknown }).code === 'ENOENT';
    if (!isMissing && !isDamagedLeftover()) {
      warn(MODULE, `State file unreadable (will retry): ${errorMessage(err)}`);
      return hasGistArtifacts() ? 'state-unreadable' : 'local-unreadable';
    }
    // A missing state.json is NOT proof of local mode either (#1438): the
    // first-time Gist migration renames state.json away, and gist-mode
    // saves only ever write state-cache.json — so on the machine that
    // created the Gist this peek is all that stands between the user and a
    // silent fall back to fresh local state. Consult the gist-side
    // artifacts before concluding "fresh local-mode user".
    const fallback = isMissing ? peekGistArtifacts() : 'gist';
    if (fallback === 'local') return 'local-mode';
    if (fallback === 'unreadable') return 'state-unreadable';
    persistence = 'gist';
  }

  if (persistence !== 'gist') return 'local-mode';
  // #1415: report the distinction the MCP layer needs — "gist configured but
  // token missing" and "init fell back to local" both mean the process is
  // NOT writing to the Gist despite the config saying it should, and a
  // long-lived caller must keep retrying instead of memoizing the outcome.
  if (!token) return 'no-token';
  const mgr = await getStateManagerAsync(token);
  // #1443: a DEGRADED bootstrap still assigns gistStore (isGistMode() is
  // true) but the store is disarmed — reads serve the stale cache and
  // pushes fail. Reporting it 'gist' memoized the failure as success in
  // every long-lived caller (MCP init memo, dashboard recovery gate).
  return mgr.isGistMode() && !mgr.isGistDegraded() ? 'gist' : 'degraded';
}

/** Whether this machine has ever synced through a Gist: only Gist mode writes these files. */
function hasGistArtifacts(): boolean {
  return fs.existsSync(getGistIdPath()) || fs.existsSync(getStateCachePath());
}

/**
 * Decide persistence mode when `state.json` is absent (#1438).
 *
 * The local state cache is written by every successful Gist fetch and by
 * first-time Gist creation, and carries the synced config; the gist-id file
 * is written whenever a Gist is created or discovered. Either one identifies
 * a gist-configured machine whose `state.json` was renamed away by the
 * first-time migration — NOT a fresh local-mode install. A cache that says
 * `local` beside a gist-id file only means that another machine synced that
 * setting (older releases cached it as is): leaving the Gist on this machine
 * removes both files and writes `state.json`. A mode a newer release added
 * still runs local (#2005).
 */
function peekGistArtifacts(): 'gist' | 'local' | 'unreadable' {
  try {
    const raw = fs.readFileSync(getStateCachePath(), 'utf8');
    const mode = (JSON.parse(raw) as StoredModeFields | null)?.config?.persistence ?? 'local';
    return mode === 'gist' || (mode === 'local' && fs.existsSync(getGistIdPath())) ? 'gist' : 'local';
  } catch (err) {
    // Only Gist mode writes this file, so a damaged one still means Gist
    // mode, and bootstrapping from the Gist is what repairs it (#2155).
    if (err instanceof SyntaxError) return 'gist';
    if ((err as { code?: unknown }).code !== 'ENOENT') {
      warn(MODULE, `State cache unreadable during gist-persistence check (will retry): ${errorMessage(err)}`);
      return 'unreadable';
    }
  }
  try {
    return fs.existsSync(getGistIdPath()) ? 'gist' : 'local';
  } catch (err) {
    warn(MODULE, `Gist ID check failed during gist-persistence check (will retry): ${errorMessage(err)}`);
    return 'unreadable';
  }
}

/**
 * The warning for a persistence mode a newer release wrote (#2005), or null.
 * {@link ensureGistPersistence} reads such a mode as `'local-mode'`, so entry
 * points add this to their output: writes will not reach the Gist the newer
 * client syncs through. Reads state.json, or the state cache when state.json
 * is absent, as ensureGistPersistence does; any other read failure is that
 * function's to report.
 */
export function unknownPersistenceModeWarning(): string | null {
  for (const file of [getStatePath(), getStateCachePath()]) {
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') continue;
      return null;
    }
    let parsed: { config?: { persistence?: unknown } } | null;
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      return null;
    }
    const mode = parsed?.config?.persistence;
    return typeof mode === 'string' && mode !== 'local' && mode !== 'gist' ? renderUnknownModeWarning(mode) : null;
  }
  return null;
}

/**
 * Best-effort gist bootstrap for entry points WITHOUT the auth gate (#1431):
 * the CLI's localOnly commands (shelve/move/dismiss/override/config/setup/...)
 * skip token enforcement, but a gist-configured user's mutations must still
 * reach the Gist — their maybeCheckpoint calls silently no-op when the
 * singleton never bootstrapped.
 *
 * Returns a human-readable LOCAL-ONLY warning when the process will write
 * local-only despite a gist config, or null when no warning is needed
 * (local mode, or gist mode successfully activated).
 *
 * Ordering: peek first with no token (zero spawn cost for genuinely-local
 * users), fetch a token only when the config asks for gist. Hard
 * ConfigurationErrors are converted to a warning instead of thrown — the
 * localOnly set includes config/setup, the very commands needed to REPAIR a
 * broken gist setup, so they must not be bricked by it. (The auth-gated
 * path keeps throwing per #1202.)
 */
export async function bootstrapGistBestEffort(fetchToken: () => Promise<string | null>): Promise<string | null> {
  // Prose comes from the shared renderer (#1444) so this surface, the CLI
  // envelope, and the MCP injection all describe degradation identically.
  let cause: GistWarningCause | { reason: string } | null = null;
  try {
    let status = await ensureGistPersistence(null);
    if (status === 'no-token') {
      status = await ensureGistPersistence(await fetchToken());
    }
    if (status === 'no-token') cause = 'no-token';
    else if (status === 'state-unreadable') cause = 'state-unreadable';
    else if (status === 'degraded') cause = 'init-fallback';
  } catch (err) {
    let reason = `Gist initialization failed: ${errorMessage(err)}`;
    if (err instanceof GistFileSizeError) {
      reason = `Gist initialization failed (${errorMessage(err)}). To fix it, ${GIST_FILE_SIZE_REMEDY}.`;
    } else if (
      err instanceof ConfigurationError &&
      !(err instanceof GistDiscoveryError) &&
      !(err instanceof NewerStateVersionError)
    ) {
      // A GistDiscoveryError or a newer-version error carries its own remedy; the scope hint would mislead (#1926).
      reason = `Gist initialization failed (${errorMessage(err)}) — fix the Gist setup (check the token's gist scope, or run state-show / setup) before relying on sync`;
    }
    cause = { reason };
  }
  // Local mode, or a mode a newer release added, which runs local (#2005).
  if (cause === null) return unknownPersistenceModeWarning();
  return renderGistWarning(cause);
}

/**
 * Reset the singleton StateManager instance to null. Intended for test isolation.
 */
export function resetStateManager(): void {
  stateManager = null;
  asyncManagerPromise = null;
}
