/**
 * Gist-based persistence layer for oss-autopilot state.
 *
 * Manages a single private GitHub Gist that stores `state.json` (structured state)
 * and potentially freeform markdown documents. Provides an in-memory file cache
 * for session-scoped reads and a local cache write-through for degraded-mode fallback.
 *
 * Bootstrap flow:
 *  1. Check for locally stored Gist ID file (`~/.oss-autopilot/gist-id`)
 *  2. If found, fetch that Gist directly via `GET /gists/:id`
 *  3. If there is no local ID, or that Gist is gone (404), search the user's
 *     Gists for a private one with description `oss-autopilot-state`
 *  4. If found via search, store the ID locally and fetch it
 *  5. Only when the search ran to the end of the list (a page with no
 *     `rel="next"` link) and found nothing, create a new private Gist, seeded
 *     from this machine's newest local copy when it has one (#2158), and store
 *     the ID. A failed search degrades to the local cache; an
 *     unfinished or ambiguous one (list longer than the search window, or only
 *     a public match) throws
 *     {@link GistDiscoveryError}. Neither creates a Gist (#1926). After
 *     creating, the search runs again: when another process created one at the
 *     same time, both go on with the oldest.
 *  6. Cache all Gist file contents in memory for session-scoped reads
 *  7. Write state to a local cache file for fallback
 *
 * Concurrency model (#1115, #1235, #1510):
 *
 *  Optimistic concurrency was originally enforced by replaying the fetched
 *  `ETag` as an `If-Match` header on `push()`, so the GitHub Gist API would
 *  reject a stale write with 412 Precondition Failed. That never worked
 *  against real GitHub: the Gist `PATCH` endpoint rejects conditional request
 *  headers on unsafe methods with HTTP 400 ("Conditional request headers are
 *  not allowed in unsafe requests unless supported by the endpoint"), which
 *  made every Gist write fail (#1510). The `If-Match` header is no longer
 *  sent.
 *
 *  Concurrency is now enforced client-side with a read-before-write check.
 *  Each fetch snapshots every file's content as a per-file baseline (the Gist
 *  API only exposes one ETag for the whole gist, so we cannot detect a
 *  per-file conflict from headers alone). On `push()`:
 *
 *   - `state.json` is fail-loud. When it is dirty, `push()` re-reads the Gist
 *     first and compares the remote `state.json` against the baseline from
 *     our last fetch. If it moved under us, another machine wrote it:
 *     `push()` throws {@link GistConcurrencyError} instead of overwriting,
 *     honoring the `StateManager` optimistic compare-and-swap contract
 *     (state.ts). The local mutation stays in memory so the caller can
 *     `refreshFromGist()` and reapply. The Gist API offers no atomic
 *     conditional write, so another machine can still write between the
 *     re-read and the write. The reply's version history shows that: the
 *     version replaced is then put back and reported as the same conflict
 *     (#2197). Processes of one machine take turns (gist-push-lock.ts).
 *   - Freeform documents (e.g. per-repo guidelines) keep last-write-wins.
 *     The `setDocument` / `setGuidelines` callers' intent on a manual write
 *     is "overwrite", and the Gist `files` parameter is a partial update, so
 *     a freeform-only push needs no re-read and cannot clobber another file.
 */

import * as fs from 'node:fs';
import { AgentState } from './types.js';
import { AgentStateSchema, NEWER_WRITER_HINT, unknownStateKeys } from './state-schema.js';
import { CACHES_FILE_NAME, isSameState, serializeWithoutCaches, updatedCaches, withCaches } from './gist-caches.js';
import { serializeState } from './state-prune.js';
import {
  assertNotNewerVersion,
  atomicWriteFileSync,
  migrateState,
  warnMalformedWorkClaims,
} from './state-persistence.js';
import { entriesMissing, mergeLocalChoices } from './gist-adoption.js';
import { preserveRejected } from './stale-data.js';
import {
  combineCopies,
  combineCopiesNamed,
  type CombinedCopies,
  createGistModeState,
  heldIn,
  inGistMode,
  isBetterCopy,
  preserveRejectedGistContent,
  readOfflineCopy,
  readStateCache,
  readUnsyncedState,
  saveUnsyncedState,
  setAsideUnsyncedState,
  wholeCopy,
  type HeldCopy,
} from './state-copies.js';
import { queueGistPush } from './gist-push-lock.js';
import { getGistIdPath, getStateCachePath } from './paths.js';
import { debug, warn } from './logger.js';
import { recordStateNotice } from './state-notices.js';
import {
  ConfigurationError,
  GistPermissionError,
  GistConcurrencyError,
  GistCorruptError,
  GistDiscoveryError,
  GistFileSizeError,
  GistOverwriteError,
  NewerStateVersionError,
  getHttpStatusCode,
  isOutcomeUnknown,
  isRateLimitError,
  isTransientNetworkError,
  errorMessage,
} from './errors.js';

const MODULE = 'gist-store';

const TOKEN_REJECTED =
  'GitHub rejected the token (HTTP 401), so the state Gist cannot be used: the token is expired or revoked. Run ' +
  '`gh auth login`, or set a new $GITHUB_TOKEN; the token needs the gist scope.';

/**
 * Extract the ETag header from an Octokit response, tolerating both lower-
 * and upper-case header names. Returns `null` when no ETag is present (test
 * mocks, degraded responses, etc.).
 */
function extractEtag(headers: Record<string, string | undefined> | undefined): string | null {
  if (!headers) return null;
  return headers.etag ?? headers.ETag ?? null;
}

/**
 * `stateFile` when the machine ran on it until now: never synced, or saved
 * after the last sync. Null when the cache is newer: `state.json` is then a
 * leftover, and choices the user has undone since must not come back from it.
 * Only a machine that has synced (it has the Gist ID) has a last sync: before
 * that, a process that could not reach the Gist writes the cache too, while
 * another still works on `state.json`, and neither file is a leftover.
 */
function liveStateFile(stateFile: AgentState, cached: AgentState | null): AgentState | null {
  if (cached === null || !fs.existsSync(getGistIdPath())) return stateFile;
  return stateFile.lastRunAt > cached.lastRunAt ? stateFile : null;
}

function syncingAgain(gistId: string): string {
  return `This machine syncs with the state Gist ${gistId} again; settings and history come from it.`;
}

/** A copy of the cache when a new Gist's `seed` is made from another copy, since seeding writes over it. */
function keepReplacedCache(seed: AgentState | null): void {
  const cached = readStateCache();
  if (cached === null || cached.lastRunAt === seed?.lastRunAt) return;
  warn(MODULE, `Another local copy fills the new Gist; the cache was kept at ${keepCopy(serializeState(cached))}`);
}

function keepCopy(content: string): string {
  return preserveRejected(getStateCachePath(), { content });
}

/** The state to go on with after connecting to a Gist, and what to tell the user about it. */
interface TakenIn {
  state: AgentState;
  notice: string;
}

/** The Gist's state with the choices of `local` added; `gistState` itself when it has them all. */
function addChoices(gistState: AgentState, local: AgentState): TakenIn {
  const { added, state } = mergeLocalChoices(gistState, local);
  if (added.length === 0) return { state: gistState, notice: '' };
  return { state, notice: ` Added from this machine: ${added.join('; ')}.` };
}

/** `local` in place of the Gist's state, whose choices are added and which is kept as a copy. */
function replaceGistState(gistId: string, gistState: AgentState, local: AgentState): TakenIn {
  const { added, state } = mergeLocalChoices(inGistMode({ ...local, gistId }), gistState);
  const keptPath = keepCopy(serializeState(gistState));
  const merged = added.length > 0 ? ` Added from the Gist: ${added.join('; ')}.` : '';
  const origin = ` This machine's copy is the better one, so settings and history come from it; what the Gist held was kept at ${keptPath}.`;
  return { state, notice: `${origin}${merged}` };
}

/** The notice for a state Gist that is gone and was created again (#2158). */
function recreatedNotice(goneId: string, newId: string, isSeeded: boolean): string {
  const content = isSeeded
    ? "It was filled from this machine's newest local copy."
    : 'This machine had no usable local copy, so it starts empty.';
  return (
    `The state Gist ${goneId} no longer exists, so a new one (${newId}) was created. ${content} ` +
    'Per-repo guidelines and the overnight report were stored only in the deleted Gist.'
  );
}

/**
 * The notice for a state Gist just created and kept; empty when there is
 * nothing to tell. `added` is what the seed took from an older copy on this
 * machine: one of those entries may have been removed elsewhere since.
 */
function createdNotice(id: string, goneId: string | null, isSeeded: boolean, added: string[]): string {
  const fromOlder = added.length > 0 ? ` Added from an older copy on this machine: ${added.join('; ')}.` : '';
  if (goneId !== null) return `${recreatedNotice(goneId, id, isSeeded)}${fromOlder}`;
  return fromOlder && `The new state Gist ${id} was filled from this machine's newest copy.${fromOlder}`;
}

/**
 * Whether the cache was written beside `stateFile` rather than by an earlier
 * Gist: the machine has no saved Gist ID, so a process that could not reach
 * the Gist wrote it, and it is at least as new as `stateFile`. An older one
 * without an ID is from a Gist this machine has left, and may hold what the
 * user removed since.
 */
function isCacheWrittenBeside(cached: AgentState | null, stateFile: AgentState, hasSavedId: boolean): boolean {
  return !hasSavedId && cached !== null && Date.parse(cached.lastRunAt) >= Date.parse(stateFile.lastRunAt);
}

/** The seed for a new Gist from this machine's copies, and what the merge added to the best of them. */
function seedFromCopies(
  offline: CombinedCopies | null,
  ...copies: Array<AgentState | null>
): { seed: AgentState | null; added: string[] } {
  const seed = combineCopiesNamed(offline?.state ?? null, ...copies);
  return { seed: seed?.state ?? null, added: [...(offline?.added ?? []), ...(seed?.added ?? [])] };
}

/** Well-known Gist description used for search-based discovery. */
export const GIST_DESCRIPTION = 'oss-autopilot-state';

/** Primary state file name inside the Gist. */
export const STATE_FILE_NAME = 'state.json';

/** Result of a successful bootstrap. */
export interface BootstrapResult {
  gistId: string;
  state: AgentState;
  created: boolean;
  /** True when state was loaded from local cache due to API failure. */
  degraded?: boolean;
  /** Degraded with nothing to load: `state` is a blank placeholder that must not be saved over anything. */
  hasNoLocalCopy?: boolean;
  /**
   * The unsynced copy that `state` has taken in and the Gist has not, because
   * this is degraded or the push failed. It stays until a push has carried it.
   */
  held?: HeldCopy;
  /** What the user must be told: the Gist was replaced (#2158), or local choices were merged into it (#2157). */
  notice?: string;
  /** The notice says that an existing user's state is gone, so `state` is blank although they are not new. */
  isReset?: boolean;
}

/**
 * Discriminated outcome of {@link GistStateStore.refreshFromGist} (#1209 L9).
 * Lets callers distinguish "got fresh data" from "throttled / no-op / failed"
 * without conflating them as a single boolean.
 */
export type RefreshResult =
  | { status: 'refreshed' }
  | { status: 'no-gist' }
  | { status: 'throttled'; sinceLastMs: number }
  | { status: 'error'; error: Error };

/**
 * Minimal Octokit-shaped interface for the Gist API methods we use.
 * Accepts the real ThrottledOctokit or a plain mock object in tests.
 *
 * Responses include the optional `headers` envelope (ETag-based concurrency,
 * #1115). Tests that don't care about ETags can omit the headers field — the
 * code path treats a missing ETag as "no concurrency check available, fall
 * back to last-write-wins".
 */
export interface OctokitLike {
  gists: {
    get: (params: {
      gist_id: string;
    }) => Promise<{ data: GistResponseData; headers?: Record<string, string | undefined> }>;
    list: (params: {
      per_page: number;
      page: number;
    }) => Promise<{ data: GistListItem[]; headers?: Record<string, string | undefined> }>;
    create: (params: {
      description: string;
      public: boolean;
      files: Record<string, { content: string }>;
    }) => Promise<{ data: GistResponseData; headers?: Record<string, string | undefined> }>;
    update: (params: {
      gist_id: string;
      files: Record<string, { content: string }>;
      headers?: Record<string, string>;
    }) => Promise<{ data: GistResponseData; headers?: Record<string, string | undefined> }>;
    /** One earlier version. Optional like {@link GistResponseData.history}, without which it is never called. */
    getRevision?: (params: { gist_id: string; sha: string }) => Promise<{ data: GistResponseData }>;
  };
  /**
   * Generic request, used only to fetch the `raw_url` of a file the Gist API
   * truncated. Optional so test mocks that never truncate can omit it.
   */
  request?: (route: { method: 'GET'; url: string }) => Promise<{ data: unknown }>;
}

/** Shape of a single Gist in a list response (subset). */
interface GistListItem {
  id: string;
  description: string | null;
  public: boolean;
  created_at: string;
}

/** Shape of a full Gist response (subset). */
interface GistResponseData {
  id: string;
  description: string | null;
  files: Record<string, { filename: string; content?: string; truncated?: boolean; raw_url?: string } | null>;
  /** The Gist's versions, newest first; every read and every write reply has it. Optional for test mocks. */
  history?: Array<{ version?: string }>;
}

type GistFiles = Record<string, { content: string }>;

/** The state in `raw`, `state.json` as a Gist holds it. Throws when it is damaged or a newer release wrote it. */
function parseStateJson(raw = ''): AgentState {
  const parsed: unknown = JSON.parse(raw);
  assertNotNewerVersion(parsed, 'Gist state');
  return AgentStateSchema.parse(migrateState(parsed));
}

/** One write of `state.json`, with what it was meant to replace. */
interface SentState {
  content: string;
  /** Newest version of the Gist when it was read before the write; undefined when the reply had no history. */
  readVersion: string | undefined;
  /** `state.json` in that version. */
  replaced: string | undefined;
}

/** How a write ended: `conflict` when another machine's write is in the Gist, `unknown` when nothing can say. */
type WriteOutcome = { kind: 'stored' | 'conflict'; data: GistResponseData } | { kind: 'unknown' };

/** A version of the Gist this machine wrote over without having read it (#2197). */
interface OverwrittenVersion {
  version: string;
  /** Its `state.json`; null when it could not be read back. */
  state: string | null;
}

/**
 * The Gist API returns at most 1 MB of `content` per file and sets
 * `truncated: true` past that; the full body (up to 10 MB) is only available
 * from `raw_url`. Above 10 MB even `raw_url` stops working, so `push()`
 * refuses to write a file that large and warns as it approaches 1 MB.
 */
const GIST_CONTENT_WARN_BYTES = 900 * 1024;
const GIST_RAW_MAX_BYTES = 10 * 1024 * 1024;
const GIST_RAW_HOST = 'gist.githubusercontent.com';
const SIZE_WARN_BAND_BYTES = 100 * 1024;
/** Highest size band already warned about, per filename, for this process. */
const warnedSizeBands = new Map<string, number>();

/**
 * Gist-backed state store with in-memory file cache and local write-through.
 */
export class GistStateStore {
  private gistId: string | null = null;
  readonly cachedFiles: Map<string, string> = new Map();
  readonly dirtyFiles: Set<string> = new Set();
  /**
   * Per-file content snapshot captured at fetch time (#1235, #1510). The Gist
   * API exposes a single ETag for the whole gist and rejects `If-Match` on
   * writes, so we detect a per-file conflict by content comparison instead:
   * the read-before-write check in `push()` compares this baseline against
   * the freshly re-read remote to decide whether `state.json` changed under
   * us. Updated only by `fetchAndCache` and successful `push()`; not mutated
   * by `setState` / `setDocument` so the baseline reflects the remote, not
   * local edits.
   */
  private baselineFiles: Map<string, string> = new Map();
  /**
   * ETag captured from the most recent successful Gist fetch (#1115).
   *
   * Historically replayed as `If-Match` on `update` to detect concurrent
   * writes, but the Gist `PATCH` endpoint rejects conditional headers with
   * HTTP 400 (#1510), so it is no longer sent on writes — concurrency is now
   * detected by the read-before-write content comparison in `push()`. The
   * ETag is still captured on reads (and on a successful write response) and
   * carried on {@link GistConcurrencyError} for diagnostics / rollback.
   * `null` when the SDK didn't surface the header (e.g. test mocks).
   */
  private lastFetchedEtag: string | null = null;
  /** The reply to the last fetch, for its version history. */
  private lastRead: GistResponseData | null = null;
  /** A write whose outcome is not known: finding it in the Gist later is no conflict. */
  private unconfirmed: SentState | null = null;
  /** Told of a write whose reply was lost and that the Gist turns out to have taken, replacing nobody's (#2247). */
  onConfirmed: ((sent: SentState) => void) | null = null;
  /** The state whose caches were staged last, to merge with what the Gist holds when they are sent (#1957). */
  private cachesFrom: AgentState | null = null;
  private octokit: OctokitLike;
  private lastRefreshAt = 0;
  private static readonly REFRESH_THROTTLE_MS = 30_000;
  /**
   * Most recent error from a `refreshFromGist()` attempt, or `null` when the
   * last attempt succeeded or was skipped by the throttle. Lets callers
   * (StateManager) distinguish "throttled, nothing new to see" from "fetch
   * failed, you're now operating on stale state" without changing the
   * existing boolean return contract (#1193).
   */
  lastRefreshError: Error | null = null;

  constructor(octokit: OctokitLike) {
    this.octokit = octokit;
  }

  /** Go on with another client for the same Gist, after the token was renewed (#2150). */
  useClient(octokit: OctokitLike): void {
    this.octokit = octokit;
  }

  /**
   * Bootstrap the Gist store: locate or create the backing Gist,
   * populate the in-memory cache, and write the local cache file.
   */
  async bootstrap(): Promise<BootstrapResult> {
    let goneId: string | null = null;
    try {
      await this.checkGistScope();

      // Step 1: Try loading Gist ID from local file
      const localId = this.readLocalGistId();
      if (localId) {
        debug(MODULE, `Found local Gist ID: ${localId}`);
        try {
          this.gistId = localId;
          const state = await this.fetchAndCache(localId);
          return await this.takeIn(localId, state, readUnsyncedState(), syncingAgain(localId));
        } catch (err) {
          // Only a 404 (the saved Gist is gone) falls through to search.
          // Anything else goes to the outer catch: corrupt, permission and
          // rate-limit errors surface (#1367), and a transient failure
          // degrades. Searching after a transient failure could end in
          // creating a Gist and overwriting the saved ID (#1926).
          if (getHttpStatusCode(err) !== 404) throw err;
          this.gistId = null;
          goneId = localId;
          warn(MODULE, `Saved Gist ${localId} no longer exists, searching for the state Gist`, err);
        }
      }

      // Step 2: Search user's Gists by description
      const foundId = await this.searchForGist();
      if (foundId) {
        debug(MODULE, `Found Gist via search: ${foundId}`);
        // The cache came from the Gist that is gone, so this one may lack what it holds.
        const local = combineCopies(readUnsyncedState(), goneId === null ? null : readStateCache());
        return await this.switchToFoundGist(foundId, goneId, local);
      }

      // Step 3: Create a new Gist, from this machine's copy when there is one:
      // with the Gist gone that is the newest, and creating writes over it (#2158).
      debug(MODULE, 'No existing Gist found, creating new one');
      const held = readUnsyncedState();
      const { seed, added } = seedFromCopies(null, readStateCache(), held);
      return await this.createOrJoin(seed && inGistMode(seed), goneId, held?.lastRunAt, added);
    } catch (err) {
      // Configuration errors (GistPermissionError, GistCorruptError) and rate
      // limits must surface, not degrade (#1367). A corrupt Gist especially:
      // fetchAndCache arms this.gistId/lastFetchedEtag before the parse
      // throws, so a degraded store could push() local or fresh state over
      // the corrupt remote — the exact data loss #1201 exists to prevent.
      // Rate limits propagate per the errors.ts contract; degrading would
      // present "you are rate-limited" as a stale local cache.
      if (err instanceof ConfigurationError) throw err;
      if (isRateLimitError(err)) throw err;

      // The Gist could not be reached: enter degraded mode. Disarm the remote write
      // path first: a degraded store never verified its Gist, so it must
      // never be able to push to one (#1367).
      this.gistId = null;
      this.lastFetchedEtag = null;
      warn(MODULE, 'Gist bootstrap failed, entering degraded mode', err);

      const offline = readOfflineCopy();
      if (offline) {
        debug(MODULE, 'Loaded state from local cache in degraded mode');
        return { gistId: '', state: offline.state, held: offline.held ?? undefined, created: false, degraded: true };
      }

      // No cache either — return fresh state in degraded mode
      debug(MODULE, 'No local cache found, returning fresh state in degraded mode');
      return { gistId: '', state: createGistModeState(), created: false, degraded: true, hasNoLocalCopy: true };
    }
  }

  /**
   * Use the Gist the search found, taking in `local` (this machine's copy, or
   * null when it has nothing the Gist may lack). `goneId` is the saved Gist it
   * replaces, when that one was deleted (#2158).
   */
  private async switchToFoundGist(
    foundId: string,
    goneId: string | null,
    local: AgentState | null,
  ): Promise<BootstrapResult> {
    // Before the fetch, which writes over the cache. A failure here ends in degraded mode with both copies intact.
    const held = local && saveUnsyncedState(local, wholeCopy(local));
    this.gistId = foundId;
    const gistState = await this.fetchAndCache(foundId);
    const reason =
      goneId === null
        ? `This machine now uses the existing state Gist ${foundId}; settings and history come from it.`
        : `The state Gist ${goneId} no longer exists; this machine now uses ${foundId}, found by its description.`;
    const result = await this.takeIn(foundId, gistState, held, reason, goneId !== null);
    // Until the push succeeded, the old ID is what tells the next start that its copy may be the newer one.
    if (goneId === null || result.held === undefined) this.rememberGistId();
    return result;
  }

  /** Save the ID of the Gist in use, for the next start. */
  rememberGistId(): void {
    if (this.gistId !== null) this.writeLocalGistId(this.gistId);
  }

  /**
   * Finish connecting to a Gist just fetched. `local` is what the unsynced
   * file holds: its exclusions, blocklist, dismissals and shelves are merged
   * in and pushed (#2157). Only then is the file set aside, so a failed push
   * is retried by the next sync, in this process or a later one.
   *
   * The Gist's settings and history stay, unless it was never set up or it
   * replaces one that is gone (`isReplacement`): whichever machine came first
   * filled that one, however old its copy, so there the better copy wins.
   */
  private async takeIn(
    gistId: string,
    gistState: AgentState,
    local: AgentState | null,
    reason: string,
    isReplacement = false,
  ): Promise<BootstrapResult> {
    if (local === null) return { gistId, state: gistState, created: false };
    const isOneBlank = local.config.setupComplete !== gistState.config.setupComplete;
    const isLocalBase = (isReplacement || isOneBlank) && isBetterCopy(local, gistState);
    const { state, notice } = isLocalBase ? replaceGistState(gistId, gistState, local) : addChoices(gistState, local);
    const isPushed = state === gistState || (await this.didPushState(state));
    if (!isPushed) {
      const rest = ' This could not be saved to the Gist yet; the next sync tries again.';
      const held = { stamp: local.lastRunAt, isWhole: isLocalBase };
      return { gistId, state, held, created: false, notice: `${reason}${notice}${rest}` };
    }
    const keptPath = setAsideUnsyncedState(local.lastRunAt);
    const isPartial = keptPath !== null && !isLocalBase;
    const rest = isPartial
      ? ` Anything else changed on this machine was not merged; its copy was kept at ${keptPath}.`
      : '';
    return { gistId, state, created: false, notice: `${reason}${notice}${rest}` };
  }

  /**
   * Create the state Gist from `seed`, or blank when this machine has no copy.
   * When another process created one at the same time, use the older of the
   * two, or the machines would sync through different Gists for good.
   * `heldStamp` is the unsynced copy that is part of the seed; `added` is
   * what the seed took from an older copy, which the user is told, since one
   * of those entries may have been removed elsewhere.
   */
  private async createOrJoin(
    seed: AgentState | null,
    goneId: string | null,
    heldStamp: string | undefined,
    added: string[],
  ): Promise<BootstrapResult> {
    keepReplacedCache(seed);
    const { id, state, created } = seed ? await this.createGistFromState(seed) : await this.createGist();
    // Not created: the reply was lost, and the Gist found holds another machine's state (#2196).
    const olderId = created ? await this.findOlderGist(id, seed) : id;
    if (olderId !== null) {
      const joined = await this.switchToFoundGist(olderId, goneId, seed);
      if (!created) return joined;
      const unused = `Another process created the state Gist ${olderId} at the same time; the Gist ${id} created here is not used and can be deleted.`;
      return { ...joined, notice: joined.notice ? `${joined.notice} ${unused}` : unused };
    }
    this.writeLocalGistId(id);
    setAsideUnsyncedState(heldStamp);
    const notice = createdNotice(id, goneId, seed !== null, added);
    return {
      gistId: id,
      state,
      created: true,
      ...(notice && { notice }),
      ...(goneId !== null && { isReset: seed === null }),
    };
  }

  /**
   * The state Gist to use instead of the one just created, or null to keep
   * that one. Going on with the new Gist without the answer could split the
   * machines for good. So when the search fails, the bootstrap fails too and
   * the next start checks again; until then `seed` is held for that start,
   * and the new Gist, which holds the same, is not remembered. A list that
   * does not have the new Gist yet is inconclusive as well, but another start
   * would only create one more: the user is told what to do instead.
   */
  private async findOlderGist(createdId: string, seed: AgentState | null): Promise<string | null> {
    let oldestId: string | null;
    try {
      oldestId = await this.searchForGist();
    } catch (err) {
      const unheld = seed ? this.holdSeed(seed) : '';
      recordStateNotice(
        `The state Gist ${createdId} was created, but whether another machine created one at the same time could ` +
          `not be checked (${errorMessage(err)}). This machine syncs once a later start has checked; if that ` +
          `start uses another Gist, ${createdId} can be deleted.${unheld}`,
      );
      throw err;
    }
    if (oldestId === null) {
      recordStateNotice(
        `The state Gist ${createdId} was created, but the list of this account's Gists does not have it yet, so ` +
          'whether another machine created one at the same time could not be checked. If other machines sync ' +
          `through a different state Gist, delete ${createdId}: the next start then joins the other one and ` +
          "carries this machine's exclusions over.",
      );
    }
    return oldestId === createdId ? null : oldestId;
  }

  /** Hold `seed` for the next start; returns what to tell the user when that fails (the cache still has it). */
  private holdSeed(seed: AgentState): string {
    try {
      saveUnsyncedState(seed, wholeCopy(seed));
      return '';
    } catch (err) {
      warn(MODULE, `Could not hold the new Gist's seed for the next start: ${errorMessage(err)}`);
      return ` This machine's copy could not be held for that start (${errorMessage(err)}); it is in the cache.`;
    }
  }

  /** Push merged state; on failure leave it in the cache, which then still holds this machine's exclusions. */
  private async didPushState(state: AgentState): Promise<boolean> {
    this.stageState(state);
    try {
      if (await queueGistPush(() => this.push())) return true;
    } catch (err) {
      warn(MODULE, `Could not push this machine's exclusions and dismissals to the Gist: ${errorMessage(err)}`);
    }
    this.writeLocalStateCache(state);
    return false;
  }

  /**
   * Bootstrap with migration from an existing local state.
   * If a Gist already exists (found via local ID or search), uses it, and takes in this machine's
   * exclusions and dismissals when its state.json was the live copy until now (#2157).
   * If no Gist exists, creates one seeded with this machine's newest copy (#2158).
   * @returns BootstrapResult extended with `migrated: true` if a new Gist was created from local state
   */
  async bootstrapWithMigration(existingState: AgentState): Promise<BootstrapResult & { migrated: boolean }> {
    let goneId: string | null = null;
    try {
      await this.checkGistScope();

      // Read before any fetch writes over it.
      const cached = readStateCache();
      const unsynced = readUnsyncedState();
      const live = liveStateFile(existingState, cached);
      const combined = combineCopiesNamed(live, unsynced);
      const offline = combined?.state ?? null;
      // The unsynced copy as written below, which may carry a stamp of its own.
      let held = offline;

      // Step 1: Try loading Gist ID from local file
      const localId = this.readLocalGistId();
      if (localId) {
        debug(MODULE, `bootstrapWithMigration: found local Gist ID: ${localId}`);
        try {
          held = offline && saveUnsyncedState(offline, wholeCopy(offline));
          this.gistId = localId;
          const state = await this.fetchAndCache(localId);
          return { ...(await this.takeIn(localId, state, held, syncingAgain(localId))), migrated: false };
        } catch (err) {
          // See bootstrap(): only a 404 falls through to search (#1367, #1926).
          if (getHttpStatusCode(err) !== 404) throw err;
          this.gistId = null;
          goneId = localId;
          warn(MODULE, `bootstrapWithMigration: saved Gist ${localId} no longer exists, searching`, err);
        }
      }

      // Step 2: Search user's Gists by description
      const foundId = await this.searchForGist();
      if (foundId) {
        debug(MODULE, `bootstrapWithMigration: found Gist via search: ${foundId}`);
        // The cache came from the Gist that is gone, so this one may lack what it holds.
        const local = combineCopies(offline, goneId === null ? null : cached);
        return { ...(await this.switchToFoundGist(foundId, goneId, local)), migrated: false };
      }

      // Step 3: No existing Gist found — create one seeded with this machine's newest copy
      debug(MODULE, 'bootstrapWithMigration: no existing Gist found, creating one seeded with local state');
      // A cache from an earlier Gist can hold exclusions removed since, so it
      // counts only when its Gist is the one that is gone, or state.json is
      // not the user's live state, or it was written beside state.json.
      const isCacheNeeded =
        goneId !== null || !live?.config.setupComplete || isCacheWrittenBeside(cached, existingState, localId !== null);
      const { seed, added } = seedFromCopies(combined, isCacheNeeded ? cached && inGistMode(cached) : null);
      // The saved ID was tried first, and that try saved `offline` as the unsynced copy.
      const heldStamp = goneId === null ? unsynced?.lastRunAt : held?.lastRunAt;
      const result = await this.createOrJoin(seed ?? existingState, goneId, heldStamp, added);
      return { ...result, migrated: result.created };
    } catch (err) {
      // Same surfacing contract as bootstrap() (#1367): configuration errors
      // and rate limits rethrow; only genuine API unavailability degrades.
      if (err instanceof ConfigurationError) throw err;
      if (isRateLimitError(err)) throw err;

      // The Gist could not be reached: enter degraded mode with the push
      // path disarmed (see bootstrap()).
      this.gistId = null;
      this.lastFetchedEtag = null;
      warn(MODULE, 'bootstrapWithMigration: Gist bootstrap failed, entering degraded mode', err);
      const offline = readOfflineCopy();
      const copy = offline?.state ?? null;
      const state = combineCopies(liveStateFile(existingState, copy), copy) ?? existingState;
      const held = offline?.held ? heldIn(state, offline.held.stamp) : undefined;
      return { gistId: '', state, held, created: false, degraded: true, migrated: false };
    }
  }

  /** Return the resolved Gist ID (available after bootstrap). */
  getGistId(): string | null {
    return this.gistId;
  }

  /**
   * Mark a file as dirty so it will be included in the next `push()` call.
   */
  markDirty(filename: string): void {
    this.dirtyFiles.add(filename);
  }

  /**
   * Read a freeform document from the in-memory cache.
   * Returns null if the file has not been loaded (or does not exist in the Gist).
   * Synchronous — all Gist contents are loaded into memory at bootstrap.
   */
  getDocument(filename: string): string | null {
    return this.cachedFiles.get(filename) ?? null;
  }

  /**
   * Write a freeform document into the in-memory cache and mark it dirty
   * so it will be included in the next `push()` call.
   */
  setDocument(filename: string, content: string): void {
    this.cachedFiles.set(filename, content);
    this.markDirty(filename);
  }

  /**
   * Return all filenames in the in-memory cache whose names start with `prefix`.
   * Useful for listing all guidelines files (e.g. prefix `guidelines--`).
   */
  listDocuments(prefix: string): string[] {
    const results: string[] = [];
    for (const filename of this.cachedFiles.keys()) {
      if (filename.startsWith(prefix)) {
        results.push(filename);
      }
    }
    return results;
  }

  /**
   * Stage new state JSON for the next `push()`. Updates the in-memory cache
   * for `state.json` and marks it dirty.
   */
  setState(stateJson: string): void {
    this.cachedFiles.set(STATE_FILE_NAME, stateJson);
    this.markDirty(STATE_FILE_NAME);
  }

  /**
   * Stage `state` for the next `push()`: the caches only when they changed,
   * and with `canSkip` the rest only when it differs from the Gist as last
   * read or written. See {@link StateManager.checkpointNow} for `canSkip`.
   */
  stageState(state: AgentState, options: { canSkip?: boolean } = {}): void {
    const stateJson = serializeWithoutCaches(state);
    if (options.canSkip !== true || !this.isInGist(stateJson)) this.setState(stateJson);
    const caches = updatedCaches(state, this.cachedFiles.get(CACHES_FILE_NAME));
    if (caches === null) return;
    this.cachesFrom = state;
    this.setDocument(CACHES_FILE_NAME, caches);
  }

  /** The Gist's `state.json` as last read or written; null before that. */
  syncedState(): string | null {
    return this.baselineFiles.get(STATE_FILE_NAME) ?? null;
  }

  /** Take the Gist's `state.json` for unknown, so that the next push of it is a conflict until it was read again. */
  forgetBaseline(): void {
    this.baselineFiles.delete(STATE_FILE_NAME);
  }

  /** Bring the staged caches up to date with `remote`, the file just read: another machine may have a newer digest. */
  private mergeStagedCaches(remote: string | undefined): void {
    if (this.cachesFrom === null || !this.dirtyFiles.has(CACHES_FILE_NAME)) return;
    const merged = updatedCaches(this.cachesFrom, remote) ?? remote;
    if (merged !== undefined) this.cachedFiles.set(CACHES_FILE_NAME, merged);
  }

  /**
   * Read `caches.json` before a push that leaves `state.json` out. Only its
   * own baseline moves: with that of `state.json` too, the next push would
   * not notice what another machine changed there.
   */
  private async refreshCachesBaseline(gistId: string): Promise<void> {
    let remote: string | undefined;
    try {
      const { data } = await this.octokit.gists.get({ gist_id: gistId });
      const contents = await this.readFiles(data);
      remote = contents.get(CACHES_FILE_NAME);
    } catch (err) {
      throw this.explainReadFailure(err);
    }
    if (remote !== undefined) this.baselineFiles.set(CACHES_FILE_NAME, remote);
    this.mergeStagedCaches(remote);
  }

  /** Whether the Gist holds `stateJson` already, with no earlier change still to send. */
  private isInGist(stateJson: string): boolean {
    const baseline = this.baselineFiles.get(STATE_FILE_NAME);
    if (this.gistId === null || this.unconfirmed !== null || this.dirtyFiles.has(STATE_FILE_NAME)) return false;
    return baseline !== undefined && isSameState(stateJson, baseline);
  }

  /**
   * Push all dirty files to the backing Gist.
   *
   * Behavior:
   *  - Writes are sent WITHOUT a conditional `If-Match` header (#1510). The
   *    Gist `PATCH` endpoint rejects conditional headers on unsafe methods
   *    with HTTP 400, so the server cannot enforce optimistic concurrency.
   *  - Optimistic concurrency is instead enforced client-side: when
   *    `state.json` is among the dirty files, `push()` re-reads the Gist
   *    first and compares the remote `state.json` against the baseline
   *    captured at our last fetch. If it moved under us, another machine
   *    wrote concurrently and `push()` throws {@link GistConcurrencyError}
   *    instead of clobbering — preserving the StateManager compare-and-swap
   *    contract (#1235). The local mutation stays in memory so the caller
   *    can `refreshFromGist()` and reapply. Another machine can still write
   *    between the re-read and the write; see {@link assertNothingReplaced}.
   *  - Freeform documents (guidelines, etc.) keep last-write-wins: the Gist
   *    `files` parameter is a partial update, so a freeform-only push needs
   *    no re-read and cannot clobber another file.
   *  - A failed write is sent once more, after a re-read has shown that it was
   *    not stored and that nobody else wrote; see {@link write}.
   *
   * Returns `true` on success (or when there is nothing to push).
   * Returns `false` when the write did not go through.
   * Throws {@link GistConcurrencyError} when `state.json` moved remotely
   * since our last fetch (#1235, #1510), or while this push ran (#2197).
   * Throws {@link GistOverwriteError} when this push replaced another
   * machine's version that could not be put back.
   * Throws {@link GistCorruptError} when the pre-write re-read finds a
   * corrupt remote (so the caller does not retry against it), and another
   * {@link ConfigurationError} when the Gist is gone or refused to this token.
   * Any other failure of that re-read is thrown as it is (#2199).
   * Throws if the Gist ID has not been resolved yet (bootstrap not called).
   */
  async push(): Promise<boolean> {
    if (this.dirtyFiles.size === 0) {
      return true;
    }

    if (this.gistId === null) {
      throw new Error('GistStateStore: cannot push before bootstrap — gistId is null');
    }

    this.checkPushSize();

    // ── Optimistic-concurrency check (#1510) ──────────────────────────
    // The Gist PATCH endpoint rejects conditional `If-Match` headers, so we
    // enforce optimistic concurrency client-side: re-read the Gist and
    // compare its `state.json` against the baseline captured at our last
    // fetch. If it changed under us, another machine wrote concurrently —
    // fail loud rather than clobber (#1235). We only pay the round-trip when
    // `state.json` is dirty; freeform documents (guidelines, etc.) keep
    // last-write-wins because the Gist `files` parameter is a partial update.
    if (this.dirtyFiles.has(STATE_FILE_NAME)) {
      // Snapshot the staged dirty contents before the re-read — fetchAndCache
      // clears and repopulates the cache from the remote.
      const stagedContents: Record<string, string> = {};
      for (const filename of this.dirtyFiles) {
        const content = this.cachedFiles.get(filename);
        if (content !== undefined) stagedContents[filename] = content;
      }
      // Snapshot the full cache, baseline, and ETag so a failed re-read
      // (e.g. a parse throwing after the cache was already cleared) can be
      // rolled back without leaving the store half-populated (#1235).
      const preReadCache = new Map(this.cachedFiles);
      const preReadBaseline = new Map(this.baselineFiles);
      const preReadEtag = this.lastFetchedEtag;
      const baselineStateJson = preReadBaseline.get(STATE_FILE_NAME);
      const reapplyStaged = (): void => {
        for (const [filename, content] of Object.entries(stagedContents)) {
          this.cachedFiles.set(filename, content);
        }
      };
      // Restore the pre-read cache, baseline, and ETag, then re-apply the
      // staged edits on top, so the caller sees the prior in-memory state.
      const rollBackPreRead = (): void => {
        this.cachedFiles.clear();
        for (const [filename, content] of preReadCache) {
          this.cachedFiles.set(filename, content);
        }
        this.baselineFiles = preReadBaseline;
        this.lastFetchedEtag = preReadEtag;
        reapplyStaged();
      };

      try {
        await this.fetchAndCache(this.gistId);
      } catch (readErr) {
        warn(MODULE, `Pre-write re-read failed: ${errorMessage(readErr)}`);
        // Roll back any partial mutation so the caller's retry path sees the
        // prior in-memory state with local mutations re-applied on top.
        rollBackPreRead();
        // Not a conflict: nothing says that another machine wrote (#2199).
        throw this.explainReadFailure(readErr);
      }

      const remoteStateJson = this.cachedFiles.get(STATE_FILE_NAME);
      // An earlier write of ours whose reply was lost: finding it there is no conflict.
      const earlier = this.unconfirmed;
      this.unconfirmed = null;
      const isConflict = baselineStateJson !== remoteStateJson && remoteStateJson !== earlier?.content;
      const remoteEtag = this.lastFetchedEtag;
      if (isConflict) {
        warn(
          MODULE,
          'state.json changed remotely since our last fetch; surfacing GistConcurrencyError instead of clobbering (#1235, #1510)',
        );
        // Preserve local state.json (and other staged dirty files) in memory
        // so the caller can refresh and reapply if appropriate. The baseline
        // must go back to the pre-read snapshot too: leaving it at the remote
        // we just refused to overwrite would let the next push() pass this
        // comparison and clobber the other machine's write with the same
        // stale local state.
        rollBackPreRead();
      } else {
        // No conflict — re-apply our staged dirty contents on top of the
        // refreshed remote so the write carries our edits.
        reapplyStaged();
        this.mergeStagedCaches(this.baselineFiles.get(CACHES_FILE_NAME));
      }
      // This change is not sent yet, so whatever comes of it, it has to be made again.
      if (earlier !== null && this.lastRead !== null) {
        const isStored = await this.assertNothingReplaced(this.lastRead, earlier, false);
        if (isStored || remoteStateJson === earlier.content) this.onConfirmed?.(earlier);
      }
      if (isConflict) throw new GistConcurrencyError(preReadEtag, remoteEtag);
    } else if (this.dirtyFiles.has(CACHES_FILE_NAME)) {
      await this.refreshCachesBaseline(this.gistId);
    }

    // ── Write (unconditional) ─────────────────────────────────────────
    const files: GistFiles = {};
    for (const filename of this.dirtyFiles) {
      const content = this.cachedFiles.get(filename);
      if (content !== undefined) files[filename] = { content };
    }
    const stateFile = files[STATE_FILE_NAME];
    const sent: SentState | null = stateFile
      ? {
          content: stateFile.content,
          readVersion: this.lastRead?.history?.[0]?.version,
          replaced: this.baselineFiles.get(STATE_FILE_NAME),
        }
      : null;
    // Until the outcome is known, also when `write` throws after a first attempt that may have been stored.
    this.unconfirmed = sent;
    const outcome = await this.write(this.gistId, files);
    if (outcome.kind === 'unknown') return false;
    this.unconfirmed = null;
    if (outcome.kind === 'conflict') {
      if (sent && (await this.assertNothingReplaced(outcome.data, sent))) this.onConfirmed?.(sent);
      throw new GistConcurrencyError(this.lastFetchedEtag, null);
    }

    // Success: flush dirty set and write local cache. Refresh the per-file
    // baseline to reflect what we just wrote — the next pre-write conflict
    // check compares against this.
    this.dirtyFiles.clear();
    this.baselineFiles = new Map(this.cachedFiles);
    if (sent) await this.assertNothingReplaced(outcome.data, sent);

    // Without state.json in the push, the copy the last save wrote is newer than the one here.
    if (sent) {
      try {
        const state = this.parseStateFromCache();
        this.writeLocalStateCache(state);
      } catch (err) {
        debug(MODULE, `push succeeded but local cache write failed: ${err}`);
      }
    }

    return true;
  }

  /**
   * Re-fetch the Gist and update the in-memory cache.
   * Throttled to at most once per 30 seconds — ATTEMPTS, not just successes:
   * a failed fetch stamps the throttle too (#1443), so an outage does not
   * turn every SPA poll into an immediate full re-fetch.
   *
   * Returns a discriminated union so callers can tell apart the four
   * outcomes that previously collapsed into a single boolean (#1209 L9):
   *   - `{ status: 'refreshed' }` — fresh data loaded successfully.
   *   - `{ status: 'no-gist' }` — store not in Gist mode (e.g. degraded).
   *   - `{ status: 'throttled', sinceLastMs }` — within the 30s throttle
   *     (skipped when `options.force` is set).
   *   - `{ status: 'error', error }` — fetch attempt failed.
   */
  async refreshFromGist(options: { force?: boolean } = {}): Promise<RefreshResult> {
    if (!this.gistId) return { status: 'no-gist' };
    const now = Date.now();
    const sinceLastMs = now - this.lastRefreshAt;
    // Throttle hits are not failures — preserve any previous lastRefreshError
    // for the caller to inspect. `force` bypasses the throttle for the
    // conflict-recovery path: a retry that re-reads the same stale baseline
    // fails identically (audit 2026-10-30 M1).
    if (sinceLastMs < GistStateStore.REFRESH_THROTTLE_MS && !options.force) {
      return { status: 'throttled', sinceLastMs };
    }
    // Stamp the ATTEMPT, success or failure (#1443): the success-only stamp
    // let failed refreshes bypass the throttle entirely, contradicting the
    // doc comment and hammering the API during an outage.
    this.lastRefreshAt = now;
    try {
      // Documents that wait for a push: the fetch would replace them with the Gist's.
      const staged = [...this.dirtyFiles]
        .filter((name) => name !== STATE_FILE_NAME && name !== CACHES_FILE_NAME)
        .map((name) => [name, this.cachedFiles.get(name)] as const);
      await this.fetchAndCache(this.gistId);
      for (const [name, content] of staged) if (content !== undefined) this.cachedFiles.set(name, content);
      this.lastRefreshError = null;
      return { status: 'refreshed' };
    } catch (err) {
      // Not a failed fetch: the Gist is fine and this client is too old for it (#1951).
      if (err instanceof NewerStateVersionError) throw err;
      const cause = this.explainReadFailure(err);
      const error = cause instanceof Error ? cause : new Error(String(cause));
      warn(MODULE, `refreshFromGist failed: ${error.message}`);
      this.lastRefreshError = error;
      return { status: 'error', error };
    }
  }

  // ── Private helpers ─────────────────────────────────────────────────

  /**
   * Send one update, capturing the response ETag. Deliberately does NOT send
   * an `If-Match` conditional header (#1510): GitHub rejects it on unsafe
   * methods with HTTP 400, which made every Gist write fail.
   */
  private async sendUpdate(gistId: string, files: GistFiles): Promise<GistResponseData> {
    const { data, headers } = await this.octokit.gists.update({ files, gist_id: gistId });
    const newEtag = extractEtag(headers);
    if (newEtag) this.lastFetchedEtag = newEtag;
    return data;
  }

  /**
   * Write `files`, and once more when that failed. The reply alone may have
   * been lost, and another machine may have written on top since, so the Gist
   * is read again after a failure: holding what was sent means success, and
   * anything but that or the baseline is another machine's write (#2196).
   */
  private async write(gistId: string, files: GistFiles): Promise<WriteOutcome> {
    const outcome = await this.writeOnce(gistId, files);
    if (outcome !== 'not-stored') return outcome;
    const retried = await this.writeOnce(gistId, files);
    if (retried !== 'not-stored') return retried;
    warn(MODULE, 'push failed after retry, giving up');
    return { kind: 'unknown' };
  }

  /** One attempt of {@link write}: `not-stored` when the Gist still holds the baseline, so it may be sent again. */
  private async writeOnce(gistId: string, files: GistFiles): Promise<WriteOutcome | 'not-stored'> {
    let failure: unknown;
    try {
      const data = await this.sendUpdate(gistId, files);
      return { data, kind: 'stored' };
    } catch (err) {
      failure = err;
    }
    warn(MODULE, `push attempt failed: ${errorMessage(failure)}`);
    const status = getHttpStatusCode(failure);
    const refusal = status === 401 || status === 403 ? this.explainReadFailure(failure) : null;
    if (refusal instanceof ConfigurationError) throw refusal;
    const current = await this.readAfterFailedWrite(gistId);
    if (current === null) return { kind: 'unknown' };
    const { data, contents } = current;
    // The files that do not hold what was sent, as they are now and as they were.
    const differing = Object.entries(files)
      .map(([name, { content }]) => ({ name, content, remote: contents.get(name) ?? '' }))
      .filter((file) => file.remote !== file.content);
    if (differing.length === 0) return { data, kind: 'stored' };
    if (differing.some((file) => file.remote !== (this.baselineFiles.get(file.name) ?? ''))) {
      return { data, kind: 'conflict' };
    }
    if (status !== 404) return 'not-stored';
    throw new GistPermissionError(
      `This token can read the state Gist ${gistId} but not write to it (HTTP 404). It lacks the gist scope, or ` +
        'belongs to another account: run `gh auth refresh -s gist`, or set a new $GITHUB_TOKEN.',
    );
  }

  /** The Gist after a failed write, or null when it cannot be read either. */
  private async readAfterFailedWrite(
    gistId: string,
  ): Promise<{ data: GistResponseData; contents: Map<string, string> } | null> {
    try {
      const { data } = await this.octokit.gists.get({ gist_id: gistId });
      return { data, contents: await this.readFiles(data) };
    } catch (err) {
      const cause = this.explainReadFailure(err);
      if (cause instanceof ConfigurationError) throw cause;
      warn(MODULE, `Could not check whether the failed push was stored: ${errorMessage(cause)}`);
      return null;
    }
  }

  /**
   * The version another machine wrote between the read before `sent` and
   * `sent` itself, going by the history in `current`, a reply from after the
   * write; null when there is none, or the replies had no history (#2197).
   * `isStored` says whether `sent` itself was found. Versions on top of ours
   * were made from ours or are for their own writer to settle. One that only
   * changed a document replaced nothing.
   */
  private async findOverwritten(
    current: GistResponseData,
    sent: SentState,
  ): Promise<{ isStored: boolean; overwritten: OverwrittenVersion | null }> {
    const versions = (current.history ?? []).flatMap((entry) => entry.version ?? []);
    const readAt = sent.readVersion === undefined ? 0 : versions.indexOf(sent.readVersion);
    const [head, ...before] = readAt === -1 ? versions : versions.slice(0, readAt);
    if (before.length === 0) return { isStored: false, overwritten: null };
    let isOursSeen = false;
    let isStored = false;
    for (const version of [head, ...before]) {
      const state = await this.readRevision(current.id, version);
      const isOurs = state === sent.content;
      if (isOursSeen && !isOurs) return { isStored, overwritten: state === sent.replaced ? null : { version, state } };
      if (isOurs) isStored = true;
      // An unreadable one is taken for ours: a false alarm is better than a loss nobody hears of.
      if (isOurs || state === null) isOursSeen = true;
    }
    return { isStored, overwritten: null };
  }

  /** `state.json` as it was in `version`; null when it cannot be read. */
  private async readRevision(gistId: string, version: string): Promise<string | null> {
    try {
      const response = await this.octokit.gists.getRevision?.({ gist_id: gistId, sha: version });
      if (!response) return null;
      const contents = await this.readFiles(response.data);
      return contents.get(STATE_FILE_NAME) ?? null;
    } catch (err) {
      warn(MODULE, `Could not read version ${version} of the state Gist: ${errorMessage(err)}`);
      return null;
    }
  }

  /**
   * Settle the case that `sent` replaced a version another machine had just
   * written, and was told is synced. That version is put back, so that the
   * Gist is as if this push had found it there, and the conflict the push
   * would have thrown is thrown: the caller's recovery then makes its change
   * on top. When that fails the user is told what is missing.
   *
   * Returns whether `sent` was found in the history, so that it was stored for certain.
   *
   * @param isLastChange - `sent` holds the change being pushed, not only an earlier one
   */
  private async assertNothingReplaced(
    current: GistResponseData,
    sent: SentState,
    isLastChange = true,
  ): Promise<boolean> {
    const { isStored, overwritten } = await this.findOverwritten(current, sent);
    if (overwritten === null) return isStored;
    warn(MODULE, `This push replaced version ${overwritten.version}, which another machine wrote meanwhile`);
    const { missing, isOursStored } = await this.putBack(overwritten, sent.content);
    // Whatever the Gist holds now, this change has to be compared and sent again.
    this.markDirty(STATE_FILE_NAME);
    if (missing !== null) this.reportMissing(missing, sent.content);
    if (missing !== null && isOursStored && isLastChange) throw new GistOverwriteError(missing.version);
    throw new GistConcurrencyError(this.lastFetchedEtag, null);
  }

  /**
   * Make `overwritten` the Gist's state again. `missing` is the version that
   * is not in the Gist afterwards, null when none is; `isOursStored` is false
   * once a write went out that may have replaced `ours`.
   */
  private async putBack(
    overwritten: OverwrittenVersion,
    ours: string,
  ): Promise<{ missing: OverwrittenVersion | null; isOursStored: boolean }> {
    const { state: content, version } = overwritten;
    let isOursStored = true;
    if (content === null || this.gistId === null) return { isOursStored, missing: overwritten };
    try {
      const { data } = await this.octokit.gists.get({ gist_id: this.gistId });
      const contents = await this.readFiles(data);
      // Another machine went on from our version: putting the older one back would drop its change.
      if (contents.get(STATE_FILE_NAME) !== ours) return { isOursStored, missing: overwritten };
      isOursStored = false;
      const outcome = await this.write(this.gistId, { [STATE_FILE_NAME]: { content } });
      if (outcome.kind !== 'stored') return { isOursStored, missing: overwritten };
      const readVersion = data.history?.[0]?.version;
      const putBack = { content, readVersion, replaced: ours };
      const { overwritten: missing } = await this.findOverwritten(outcome.data, putBack);
      return { missing, isOursStored };
    } catch (err) {
      warn(MODULE, `Could not put version ${version} back: ${errorMessage(err)}`);
      return { isOursStored, missing: overwritten };
    }
  }

  /** Tell the user which version of the Gist is missing, what it had, and where it is kept. */
  private reportMissing({ version, state }: OverwrittenVersion, ours: string): void {
    const parts = [
      `Two machines wrote the state Gist ${this.gistId} at the same time. Gist revision ${version} was replaced ` +
        'and could not be put back, so what it changed is missing.',
    ];
    if (state !== null) {
      try {
        const entries = entriesMissing(parseStateJson(ours), parseStateJson(state));
        if (entries.length > 0) parts.push(`It had these entries: ${entries.join('; ')}.`);
        parts.push(`That version was kept at ${keepCopy(state)}.`);
      } catch (err) {
        warn(MODULE, `Could not read or keep version ${version}: ${errorMessage(err)}`);
      }
    }
    parts.push("The Gist's revision history on GitHub has it too. Make the missing change again.");
    recordStateNotice(parts.join(' '));
  }

  /**
   * What a failed read of the Gist in use means for the user, or `err` itself
   * when it says so already. A Gist that is gone (404) also disarms the store,
   * as a failed bootstrap does, so that the next call bootstraps again instead
   * of using the deleted Gist for the life of the process.
   */
  private explainReadFailure(err: unknown): unknown {
    const status = getHttpStatusCode(err);
    if (status === 404) {
      const goneId = this.gistId;
      this.gistId = null;
      return new ConfigurationError(
        `The state Gist ${goneId} no longer exists, so nothing was synced. The state is kept on this machine; ` +
          'the next command finds or creates the state Gist and carries it over.',
      );
    }
    if (status === 401) return new GistPermissionError(TOKEN_REJECTED);
    if (status !== 403 || isRateLimitError(err)) return err;
    return new GistPermissionError(
      `GitHub refused this token access to the state Gist (HTTP ${status}). Check that the token is valid and has ` +
        'the gist scope: run `gh auth refresh -s gist`, or set a new $GITHUB_TOKEN.',
    );
  }

  /**
   * Refuse to write a file the Gist could no longer serve back (raw_url stops
   * at 10 MB), and warn once a file passes ~900 KB so growth is visible before
   * reads start depending on the truncated-file path.
   */
  private checkPushSize(): void {
    for (const filename of this.dirtyFiles) {
      const content = this.cachedFiles.get(filename);
      if (content === undefined) continue;
      const bytes = Buffer.byteLength(content, 'utf8');
      if (bytes > GIST_RAW_MAX_BYTES) {
        throw new GistFileSizeError(
          `Refusing to push Gist file ${filename}: ${bytes} bytes exceeds the ${GIST_RAW_MAX_BYTES}-byte limit ` +
            'the Gist API can serve back. The local change is kept in memory but was not synced.',
        );
      }
      if (bytes > GIST_CONTENT_WARN_BYTES) {
        // Once per file per 100 KB band per process, so a long-lived server
        // warns as the file grows instead of on every push.
        const band = Math.floor(bytes / SIZE_WARN_BAND_BYTES);
        if ((warnedSizeBands.get(filename) ?? -1) < band) {
          warnedSizeBands.set(filename, band);
          warn(
            MODULE,
            `Gist file ${filename} is ${bytes} bytes, near or past the 1 MB the Gist API returns inline. ` +
              'Reads fall back to raw_url, which works up to 10 MB; to stay well under that, trim large ' +
              'state fields (mergedPRs and repoScores are usually the biggest).',
          );
        }
      }
    }
  }

  /**
   * Preflight check: verify the token has Gist API scope.
   * Costs one cheap API call; catches permission issues early with a clear message.
   */
  private async checkGistScope(): Promise<void> {
    try {
      await this.octokit.gists.list({ per_page: 1, page: 1 });
    } catch (err) {
      if (isRateLimitError(err)) throw err;
      const status = getHttpStatusCode(err);
      if (status === 401) throw new GistPermissionError(TOKEN_REJECTED);
      if (status === 403) {
        throw new GistPermissionError();
      }
      throw err;
    }
  }

  /**
   * Fetch a Gist by ID, populate the in-memory cache, parse state,
   * and write the local cache file, unless `isCacheKept`.
   */
  private async fetchAndCache(gistId: string, options: { isCacheKept?: boolean } = {}): Promise<AgentState> {
    const response = await this.octokit.gists.get({ gist_id: gistId });
    this.gistId = gistId;

    // Resolve every file's full content before touching the cache or ETag, so
    // a truncated file we cannot read leaves the store as it was.
    const contents = await this.readFiles(response.data);
    // Not a new user: the Gist was found by its ID or description, so the file
    // was removed from it. Blank state would go over the cache and then the Gist.
    if (!contents.get(STATE_FILE_NAME)) {
      throw new ConfigurationError(
        `The state Gist ${gistId} has no ${STATE_FILE_NAME}. Nothing was changed. Restore the file from the Gist's ` +
          'revision history on GitHub, or run `state --unlink` to go on with the copy on this machine. Do not delete ' +
          'the Gist: its history is what the state can be restored from.',
      );
    }

    // Capture the ETag for optimistic-concurrency push (#1115). Header
    // names from Octokit are lower-cased; tolerate both shapes for robustness.
    this.lastFetchedEtag = extractEtag(response.headers);
    this.lastRead = response.data;

    // Populate in-memory cache with ALL files from the Gist
    this.cachedFiles.clear();
    for (const [filename, content] of contents) {
      this.cachedFiles.set(filename, content);
    }
    // Snapshot the just-fetched contents as the per-file baseline (#1235).
    // The 412 merge path uses this to detect whether a concurrent write
    // changed `state.json` between this fetch and the next push attempt.
    this.baselineFiles = new Map(this.cachedFiles);

    // Parse state.json
    const state = this.parseStateFromCache();

    // Write-through to local cache for degraded-mode fallback
    if (!options.isCacheKept) this.writeLocalStateCache(state);

    return state;
  }

  /** Every file's full content in a Gist response. Touches nothing in the store. */
  private async readFiles(data: GistResponseData): Promise<Map<string, string>> {
    const contents = new Map<string, string>();
    for (const [filename, file] of Object.entries(data.files)) {
      if (!file) continue;
      const content = file.truncated ? await this.fetchRawContent(filename, file.raw_url) : file.content;
      if (content != null) contents.set(filename, content);
    }
    return contents;
  }

  /** The state in the Gist right now. Leaves the store, its baseline and the local cache as they are. */
  async readRemoteState(): Promise<AgentState> {
    if (this.gistId === null) throw new Error('GistStateStore: cannot read before bootstrap — gistId is null');
    const { data } = await this.octokit.gists.get({ gist_id: this.gistId });
    const contents = await this.readFiles(data);
    return parseStateJson(contents.get(STATE_FILE_NAME));
  }

  /**
   * Fetch the full body of a file the Gist API truncated (>1 MB of content).
   *
   * Throws {@link GistFileSizeError} when the body cannot be read for a
   * reason a retry will not fix (no raw_url, off-host raw_url, a non-text
   * body, or a non-transient HTTP error such as 404/413). Rate limits and
   * transient network errors (5xx, ECONNRESET, timeouts) are rethrown as-is
   * so callers keep treating them as retryable: bootstrap degrades to the
   * local cache and the pre-write re-read fails the push with the error itself.
   * Either way the cache is left unchanged.
   */
  private async fetchRawContent(filename: string, rawUrl: string | undefined): Promise<string> {
    const fail = (reason: string): GistFileSizeError =>
      new GistFileSizeError(
        `Gist file ${filename} is larger than the 1 MB the Gist API returns inline and its full content ` +
          `could not be read from raw_url (${reason}). Local state was left unchanged.`,
      );
    if (!this.octokit.request) throw fail('no HTTP client available');
    if (!rawUrl) throw fail('the API returned no raw_url');
    const parsed = URL.canParse(rawUrl) ? new URL(rawUrl) : undefined;
    const host = parsed?.protocol === 'https:' ? parsed.hostname : '';
    // The request carries the GitHub token, so only send it to the Gist raw host.
    if (host !== GIST_RAW_HOST) throw fail(`unexpected raw_url host`);
    let data: unknown;
    try {
      ({ data } = await this.octokit.request({ method: 'GET', url: rawUrl }));
    } catch (err) {
      if (isRateLimitError(err) || isTransientNetworkError(err)) throw err;
      throw fail(errorMessage(err));
    }
    if (typeof data !== 'string') throw fail('response body was not text');
    return data;
  }

  /**
   * Parse `state.json` from the in-memory cache. Handles v1→v4 migration
   * by running through the Zod schema (which requires version: 4).
   *
   * Throws {@link GistCorruptError} on parse or schema-validation failure.
   * The corrupt raw content is preserved as `<state-cache-path>.rejected-<ts>`
   * so the caller can recover (#1201).
   *
   * Returning fresh state on failure (the previous behavior) is unsafe in
   * Gist mode because the next `push()` would overwrite the Gist with the
   * empty fallback, silently destroying repoScores, dismissedIssues,
   * guidelines pointers, and digest history.
   */
  private parseStateFromCache(): AgentState {
    const raw = this.cachedFiles.get(STATE_FILE_NAME) ?? '';
    try {
      const parsed: unknown = JSON.parse(raw);
      assertNotNewerVersion(parsed, 'Gist state');
      const obj = migrateState(parsed);

      const newer = unknownStateKeys(obj);
      if (newer.length > 0) warn(MODULE, `Gist state (fields: ${newer.join(', ')}) ${NEWER_WRITER_HINT}`);
      const state = AgentStateSchema.parse(obj);
      warnMalformedWorkClaims(obj, state, 'Gist state');
      return withCaches(state, this.cachedFiles.get(CACHES_FILE_NAME));
    } catch (err) {
      if (err instanceof NewerStateVersionError) throw err;
      const rejectedPath = preserveRejectedGistContent(raw, this.gistId ?? 'unknown');
      warn(
        MODULE,
        `Gist state.json failed to parse — refusing to overwrite with fresh state. ` +
          `Corrupt content preserved at: ${rejectedPath ?? '(could not preserve)'}`,
      );
      throw new GistCorruptError(this.gistId ?? 'unknown', rejectedPath, err);
    }
  }

  /**
   * Search the authenticated user's Gists for the private one with the
   * well-known description. Pages through up to 10 pages (100 Gists per page).
   * The list has ended when a response carries no `rel="next"` Link header;
   * page length is not used, since a short page need not be the last.
   *
   * Returns `null` only when the search ran to the end of the list and found
   * no Gist with the description. The callers create a new Gist on `null`, so
   * anything short of that must not read as "no Gist exists" or this machine
   * forks onto an empty one (#1926): API errors propagate, and a list longer
   * than the search window or a public-only match throws
   * {@link GistDiscoveryError}.
   */
  private async searchForGist(): Promise<string | null> {
    const maxPages = 10;
    const perPage = 100;
    let publicId: string | undefined;
    let hasReachedEnd = false;
    for (let page = 1; !hasReachedEnd && page <= maxPages; page++) {
      const { data: gists, headers } = await this.octokit.gists.list({ per_page: perPage, page });
      const matches = gists.filter((g) => g.description === GIST_DESCRIPTION);
      const [first, ...rest] = matches.filter((g) => !g.public);
      if (first) return this.pickStateGist(first, rest);
      publicId ??= matches[0]?.id;
      hasReachedEnd = !headers?.link?.includes('rel="next"');
    }
    if (hasReachedEnd && !publicId) return null;
    const idHint = `to ${getGistIdPath()}`;
    if (hasReachedEnd) {
      throw new GistDiscoveryError(
        `Found a public Gist (${publicId}) with the "${GIST_DESCRIPTION}" description. A public Gist is not ` +
          `adopted automatically. To keep using it, write its ID ${idHint}; to start fresh, delete that Gist.`,
      );
    }
    const publicNote = publicId
      ? ` A public Gist with that description (${publicId}) was seen; it is not adopted automatically, ` +
        `but writing its ID there keeps using it.`
      : '';
    throw new GistDiscoveryError(
      `Searched the first ${maxPages * perPage} Gists without finding a private "${GIST_DESCRIPTION}" Gist or ` +
        `reaching the end of the list, so no new Gist was created. Write the state Gist's ID (the last path ` +
        `segment of its URL) ${idHint}.${publicNote}`,
    );
  }

  /** Pick the oldest of the private state Gists found on a page, warning when there are several. */
  private pickStateGist(first: GistListItem, rest: GistListItem[]): string {
    let chosen = first;
    for (const g of rest) {
      // Two created in the same second: the ID decides, so that every machine picks the same one.
      const age = Date.parse(g.created_at) - Date.parse(chosen.created_at);
      if (age < 0 || (age === 0 && g.id.localeCompare(chosen.id, 'en') < 0)) chosen = g;
    }
    if (rest.length > 0) {
      const others = [first, ...rest].filter((g) => g !== chosen).map((g) => g.id);
      warn(
        MODULE,
        `Found ${others.length + 1} private "${GIST_DESCRIPTION}" Gists. Using the oldest, ${chosen.id}; ` +
          `ignoring ${others.join(', ')}. Delete the others, or write ${chosen.id} to ${getGistIdPath()}.`,
      );
    }
    return chosen.id;
  }

  /**
   * After a failed create: adopt the state Gist when GitHub made it and only
   * the reply was lost, else rethrow (#2196). `created` is false when the Gist
   * found does not hold what this machine sent: it is another machine's.
   */
  private async findLostCreate(
    createError: unknown,
    sentContent: string,
  ): Promise<{ id: string; state: AgentState; created: boolean }> {
    if (!isOutcomeUnknown(createError)) throw createError;
    const failed = `Creating the state Gist failed (${errorMessage(createError)})`;
    let id: string | null;
    try {
      id = await this.searchForGist();
    } catch (searchError) {
      warn(MODULE, `${failed} and so did the search for it; it may exist, and the next run searches again`);
      throw searchError;
    }
    if (!id) throw createError;
    warn(MODULE, `${failed}, but Gist ${id} exists; using it`);
    // Not over the cache yet: when the Gist is another machine's, the caller
    // holds this machine's copy first, and that must not fail with the cache gone.
    const state = await this.fetchAndCache(id, { isCacheKept: true });
    const isOurs = this.cachedFiles.get(STATE_FILE_NAME) === sentContent;
    if (isOurs) this.writeLocalStateCache(state);
    return { id, state, created: isOurs };
  }

  /**
   * Create a new private Gist with seed files and store it in memory.
   */
  private async createGist(): Promise<{ id: string; state: AgentState; created: boolean }> {
    const freshState = createGistModeState();
    const stateContent = serializeWithoutCaches(freshState);

    let data: GistResponseData;
    try {
      ({ data } = await this.octokit.gists.create({
        description: GIST_DESCRIPTION,
        public: false,
        files: {
          [STATE_FILE_NAME]: { content: stateContent },
        },
      }));
    } catch (err) {
      return this.findLostCreate(err, stateContent);
    }
    if (!data.id) return this.findLostCreate(new Error('the reply was cut off'), stateContent);

    this.gistId = data.id;

    // Populate in-memory cache
    this.cachedFiles.clear();
    for (const [filename, file] of Object.entries(data.files)) {
      if (file && file.content != null) {
        this.cachedFiles.set(filename, file.content);
      }
    }
    this.baselineFiles = new Map(this.cachedFiles);

    // Write-through to local cache
    this.writeLocalStateCache(freshState);

    return { id: data.id, state: freshState, created: true };
  }

  /**
   * Create a new private Gist seeded with the provided state (for migration).
   */
  private async createGistFromState(
    seedState: AgentState,
  ): Promise<{ id: string; state: AgentState; created: boolean }> {
    const stateContent = serializeWithoutCaches(seedState);
    const caches = updatedCaches(seedState, undefined);

    let data: GistResponseData;
    try {
      ({ data } = await this.octokit.gists.create({
        description: GIST_DESCRIPTION,
        public: false,
        files: {
          [STATE_FILE_NAME]: { content: stateContent },
          ...(caches !== null && { [CACHES_FILE_NAME]: { content: caches } }),
        },
      }));
    } catch (err) {
      return this.findLostCreate(err, stateContent);
    }
    if (!data.id) return this.findLostCreate(new Error('the reply was cut off'), stateContent);

    this.gistId = data.id;

    // Populate in-memory cache
    this.cachedFiles.clear();
    for (const [filename, file] of Object.entries(data.files)) {
      if (file && file.content != null) {
        this.cachedFiles.set(filename, file.content);
      }
    }
    this.baselineFiles = new Map(this.cachedFiles);

    // Write-through to local cache
    this.writeLocalStateCache(seedState);

    return { id: data.id, state: seedState, created: true };
  }

  /** Read the locally persisted Gist ID, or return null if not found. */
  private readLocalGistId(): string | null {
    try {
      const gistIdPath = getGistIdPath();
      if (fs.existsSync(gistIdPath)) {
        const id = fs.readFileSync(gistIdPath, 'utf8').trim();
        return id || null;
      }
    } catch (err) {
      debug(MODULE, 'Could not read local Gist ID file', err);
    }
    return null;
  }

  /** Persist the Gist ID locally for fast lookup on next session. */
  private writeLocalGistId(gistId: string): void {
    try {
      const gistIdPath = getGistIdPath();
      atomicWriteFileSync(gistIdPath, gistId, 0o600);
      debug(MODULE, `Wrote Gist ID to ${gistIdPath}`);
    } catch (err) {
      warn(MODULE, `Failed to write local Gist ID file: ${err}`);
    }
  }

  /** Write state to the local cache file for degraded-mode fallback. */
  private writeLocalStateCache(state: AgentState): void {
    try {
      const cachePath = getStateCachePath();
      atomicWriteFileSync(cachePath, serializeState(inGistMode(state)), 0o600);
      debug(MODULE, `Wrote state cache to ${cachePath}`);
    } catch (err) {
      warn(MODULE, `Failed to write local state cache: ${err}`);
    }
  }
}
