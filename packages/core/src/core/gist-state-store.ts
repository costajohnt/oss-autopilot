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
 *     `rel="next"` link) and found nothing, create a new private Gist with seed
 *     files and store the ID. A failed search degrades to the local cache; an
 *     unfinished or ambiguous one (list longer than the search window, or only
 *     a public match) throws
 *     {@link GistDiscoveryError}. Neither creates a Gist (#1926).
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
 *     `refreshFromGist()` and reapply. A small TOCTOU window remains between
 *     the re-read and the write (the Gist API offers no atomic conditional
 *     write), but it is far narrower than the last-fetch-to-push window the
 *     dropped `If-Match` covered.
 *   - Freeform documents (e.g. per-repo guidelines) keep last-write-wins.
 *     The `setDocument` / `setGuidelines` callers' intent on a manual write
 *     is "overwrite", and the Gist `files` parameter is a partial update, so
 *     a freeform-only push needs no re-read and cannot clobber another file.
 */

import * as fs from 'node:fs';
import { AgentState } from './types.js';
import { AgentStateSchema, NEWER_WRITER_HINT, unknownStateKeys } from './state-schema.js';
import { preserveRejected } from './stale-data.js';
import { serializeState } from './state-prune.js';
import {
  assertNotNewerVersion,
  atomicWriteFileSync,
  createFreshState,
  migrateV1ToV2,
  migrateV2ToV3,
  migrateV3ToV4,
  warnMalformedWorkClaims,
} from './state-persistence.js';
import { getGistIdPath, getStateCachePath } from './paths.js';
import { debug, warn } from './logger.js';
import {
  ConfigurationError,
  GistPermissionError,
  GistConcurrencyError,
  GistCorruptError,
  GistDiscoveryError,
  GistFileSizeError,
  NewerStateVersionError,
  getHttpStatusCode,
  isOutcomeUnknown,
  isRateLimitError,
  isTransientNetworkError,
  errorMessage,
} from './errors.js';

const MODULE = 'gist-store';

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
 * Preserve corrupt Gist content for user recovery. Returns the path written,
 * or null if the preservation itself failed (logged at warn). Shares
 * {@link preserveRejected} with the local-state path.
 *
 * See {@link GistCorruptError} and issue #1201.
 */
function preserveRejectedGistContent(raw: string, gistId: string): string | null {
  try {
    return preserveRejected(getStateCachePath(), { content: raw });
  } catch (err) {
    warn(
      MODULE,
      `Could not preserve rejected Gist content for ${gistId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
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
  private readonly octokit: OctokitLike;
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

  /**
   * Bootstrap the Gist store: locate or create the backing Gist,
   * populate the in-memory cache, and write the local cache file.
   */
  async bootstrap(): Promise<BootstrapResult> {
    try {
      await this.checkGistScope();

      // Step 1: Try loading Gist ID from local file
      const localId = this.readLocalGistId();
      if (localId) {
        debug(MODULE, `Found local Gist ID: ${localId}`);
        try {
          this.gistId = localId;
          const state = await this.fetchAndCache(localId);
          return { gistId: localId, state, created: false };
        } catch (err) {
          // Only a 404 (the saved Gist is gone) falls through to search.
          // Anything else goes to the outer catch: corrupt, permission and
          // rate-limit errors surface (#1367), and a transient failure
          // degrades. Searching after a transient failure could end in
          // creating a Gist and overwriting the saved ID (#1926).
          if (getHttpStatusCode(err) !== 404) throw err;
          this.gistId = null;
          warn(MODULE, `Saved Gist ${localId} no longer exists, searching for the state Gist`, err);
        }
      }

      // Step 2: Search user's Gists by description
      const foundId = await this.searchForGist();
      if (foundId) {
        debug(MODULE, `Found Gist via search: ${foundId}`);
        this.gistId = foundId;
        this.writeLocalGistId(foundId);
        const state = await this.fetchAndCache(foundId);
        return { gistId: foundId, state, created: false };
      }

      // Step 3: Create a new Gist
      debug(MODULE, 'No existing Gist found, creating new one');
      const { id, state, created } = await this.createGist();
      this.writeLocalGistId(id);
      return { gistId: id, state, created };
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

      // Try reading from local cache file
      const cachePath = getStateCachePath();
      let cacheRaw: string | null = null;
      try {
        if (fs.existsSync(cachePath)) {
          cacheRaw = fs.readFileSync(cachePath, 'utf8');
          let obj: unknown = JSON.parse(cacheRaw);
          assertNotNewerVersion(obj, 'local state cache');

          // Chain migrations
          if (typeof obj === 'object' && obj !== null) {
            const record = obj as Record<string, unknown>;
            if (record.version === 1) obj = migrateV1ToV2(record);
            if ((obj as Record<string, unknown>).version === 2) obj = migrateV2ToV3(obj as Record<string, unknown>);
            if ((obj as Record<string, unknown>).version === 3) obj = migrateV3ToV4(obj as Record<string, unknown>);
          }

          const cachedState = AgentStateSchema.parse(obj);
          warnMalformedWorkClaims(obj, cachedState, 'Local state cache');
          debug(MODULE, 'Loaded state from local cache in degraded mode');
          return { gistId: '', state: cachedState, created: false, degraded: true };
        }
      } catch (cacheErr) {
        if (cacheErr instanceof NewerStateVersionError) throw cacheErr;
        // Promote to warn (#1201) and preserve corrupt cache so fresh-state
        // fallback doesn't silently destroy recoverable data on next push.
        if (cacheRaw) {
          const rejectedPath = preserveRejectedGistContent(cacheRaw, 'local-cache');
          warn(
            MODULE,
            `Local state cache failed to parse in degraded mode: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}. ` +
              `Corrupt cache preserved at: ${rejectedPath ?? '(could not preserve)'}`,
          );
        } else {
          warn(
            MODULE,
            `Failed to read local cache in degraded mode: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`,
          );
        }
      }

      // No cache either — return fresh state in degraded mode
      debug(MODULE, 'No local cache found, returning fresh state in degraded mode');
      return { gistId: '', state: createFreshState(), created: false, degraded: true };
    }
  }

  /**
   * Bootstrap with migration from an existing local state.
   * If a Gist already exists (found via local ID or search), uses it — no migration needed.
   * If no Gist exists, creates one seeded with the provided existingState instead of a fresh state.
   * @returns BootstrapResult extended with `migrated: true` if a new Gist was created from local state
   */
  async bootstrapWithMigration(existingState: AgentState): Promise<BootstrapResult & { migrated: boolean }> {
    try {
      await this.checkGistScope();

      // Step 1: Try loading Gist ID from local file
      const localId = this.readLocalGistId();
      if (localId) {
        debug(MODULE, `bootstrapWithMigration: found local Gist ID: ${localId}`);
        try {
          this.gistId = localId;
          const state = await this.fetchAndCache(localId);
          return { gistId: localId, state, created: false, migrated: false };
        } catch (err) {
          // See bootstrap(): only a 404 falls through to search (#1367, #1926).
          if (getHttpStatusCode(err) !== 404) throw err;
          this.gistId = null;
          warn(MODULE, `bootstrapWithMigration: saved Gist ${localId} no longer exists, searching`, err);
        }
      }

      // Step 2: Search user's Gists by description
      const foundId = await this.searchForGist();
      if (foundId) {
        debug(MODULE, `bootstrapWithMigration: found Gist via search: ${foundId}`);
        this.gistId = foundId;
        this.writeLocalGistId(foundId);
        const state = await this.fetchAndCache(foundId);
        return { gistId: foundId, state, created: false, migrated: false };
      }

      // Step 3: No existing Gist found — create one seeded with the provided state
      debug(MODULE, 'bootstrapWithMigration: no existing Gist found, creating one seeded with local state');
      const { id, state, created } = await this.createGistFromState(existingState);
      this.writeLocalGistId(id);
      return { gistId: id, state, created, migrated: created };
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

      // Try reading from local cache file
      const cachePath = getStateCachePath();
      let cacheRaw: string | null = null;
      try {
        if (fs.existsSync(cachePath)) {
          cacheRaw = fs.readFileSync(cachePath, 'utf8');
          let obj: unknown = JSON.parse(cacheRaw);
          assertNotNewerVersion(obj, 'local state cache');

          // Chain migrations
          if (typeof obj === 'object' && obj !== null) {
            const record = obj as Record<string, unknown>;
            if (record.version === 1) obj = migrateV1ToV2(record);
            if ((obj as Record<string, unknown>).version === 2) obj = migrateV2ToV3(obj as Record<string, unknown>);
            if ((obj as Record<string, unknown>).version === 3) obj = migrateV3ToV4(obj as Record<string, unknown>);
          }

          const cachedState = AgentStateSchema.parse(obj);
          warnMalformedWorkClaims(obj, cachedState, 'Local state cache');
          debug(MODULE, 'bootstrapWithMigration: loaded state from local cache in degraded mode');
          return { gistId: '', state: cachedState, created: false, degraded: true, migrated: false };
        }
      } catch (cacheErr) {
        if (cacheErr instanceof NewerStateVersionError) throw cacheErr;
        if (cacheRaw) {
          const rejectedPath = preserveRejectedGistContent(cacheRaw, 'local-cache');
          warn(
            MODULE,
            `bootstrapWithMigration: local cache failed to parse: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}. ` +
              `Corrupt cache preserved at: ${rejectedPath ?? '(could not preserve)'}`,
          );
        } else {
          warn(
            MODULE,
            `bootstrapWithMigration: failed to read local cache: ${cacheErr instanceof Error ? cacheErr.message : String(cacheErr)}`,
          );
        }
      }

      // No cache either — use the provided existingState in degraded mode
      debug(MODULE, 'bootstrapWithMigration: no local cache found, returning existing state in degraded mode');
      return { gistId: '', state: existingState, created: false, degraded: true, migrated: false };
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
   *    can `refreshFromGist()` and reapply. There is a small unavoidable
   *    TOCTOU window between the re-read and the write (the Gist API offers
   *    no atomic conditional write), but it is far narrower than the
   *    last-fetch-to-push window the dropped `If-Match` covered.
   *  - Freeform documents (guidelines, etc.) keep last-write-wins: the Gist
   *    `files` parameter is a partial update, so a freeform-only push needs
   *    no re-read and cannot clobber another file.
   *  - On any push error, retries once. If the retry also fails, returns
   *    `false`.
   *
   * Returns `true` on success (or when there is nothing to push).
   * Returns `false` if a push fails on both attempts.
   * Throws {@link GistConcurrencyError} when `state.json` moved remotely
   * since our last fetch (#1235, #1510).
   * Throws {@link GistCorruptError} when the pre-write re-read finds a
   * corrupt remote (so the caller does not retry against it).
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

    const buildFiles = (): Record<string, { content: string }> => {
      const out: Record<string, { content: string }> = {};
      for (const filename of this.dirtyFiles) {
        const content = this.cachedFiles.get(filename);
        if (content !== undefined) {
          out[filename] = { content };
        }
      }
      return out;
    };

    /**
     * Attempt a single push, capturing the response ETag for the next push.
     *
     * Deliberately does NOT send an `If-Match` conditional header (#1510).
     * GitHub's REST API rejects conditional request headers on unsafe methods
     * (`PATCH /gists/{id}` among them) with HTTP 400 ("Conditional request
     * headers are not allowed in unsafe requests unless supported by the
     * endpoint"), which made every Gist write fail. Reads still capture the
     * ETag, but it is no longer replayed on the write.
     */
    const attempt = async (): Promise<{ ok: true } | { ok: false; status?: number; err: unknown }> => {
      try {
        const params: Parameters<OctokitLike['gists']['update']>[0] = {
          gist_id: this.gistId as string,
          files: buildFiles(),
        };
        const response = await this.octokit.gists.update(params);
        // Refresh our cached ETag so the next push uses the post-update value.
        const newEtag = extractEtag(response.headers);
        if (newEtag) this.lastFetchedEtag = newEtag;
        return { ok: true };
      } catch (err) {
        const status = (err as { status?: number }).status;
        return { ok: false, status, err };
      }
    };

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
        // Preserve GistCorruptError so callers don't retry against a corrupt
        // remote, and let rate-limit errors propagate unchanged so they aren't
        // mistaken for a concurrency conflict — a "refresh + retry" remediation
        // would just hit the same limit (#1510). Any other failure surfaces as
        // a concurrency error — the gist content is still likely fine, the
        // caller can refresh + retry.
        if (readErr instanceof GistCorruptError) throw readErr;
        // An unreadable oversized file is not a conflict: refresh + retry
        // would hit the same wall, so surface it as-is.
        if (readErr instanceof GistFileSizeError) throw readErr;
        // Nor is a Gist from a newer release: the answer is to update, not to re-run (#1951).
        if (readErr instanceof NewerStateVersionError) throw readErr;
        if (isRateLimitError(readErr)) throw readErr;
        throw new GistConcurrencyError(preReadEtag, null);
      }

      const remoteStateJson = this.cachedFiles.get(STATE_FILE_NAME);
      if (baselineStateJson !== remoteStateJson) {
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
        const remoteEtag = this.lastFetchedEtag;
        rollBackPreRead();
        throw new GistConcurrencyError(preReadEtag, remoteEtag);
      }

      // No conflict — re-apply our staged dirty contents on top of the
      // refreshed remote so the write carries our edits.
      reapplyStaged();
    }

    // ── Write (unconditional) with a single retry on transient failure ─
    let result = await attempt();
    if (!result.ok) {
      debug(MODULE, `push failed on first attempt, retrying: ${result.err}`);
      result = await attempt();
      if (!result.ok) {
        warn(MODULE, `push failed after retry, giving up: ${result.err}`);
        return false;
      }
    }

    // Success: flush dirty set and write local cache. Refresh the per-file
    // baseline to reflect what we just wrote — the next pre-write conflict
    // check compares against this.
    this.dirtyFiles.clear();
    this.baselineFiles = new Map(this.cachedFiles);

    const raw = this.cachedFiles.get(STATE_FILE_NAME);
    if (raw) {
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
      await this.fetchAndCache(this.gistId);
      this.lastRefreshError = null;
      return { status: 'refreshed' };
    } catch (err) {
      // Not a failed fetch: the Gist is fine and this client is too old for it (#1951).
      if (err instanceof NewerStateVersionError) throw err;
      const error = err instanceof Error ? err : new Error(String(err));
      warn(MODULE, `refreshFromGist failed: ${error.message}`);
      this.lastRefreshError = error;
      return { status: 'error', error };
    }
  }

  // ── Private helpers ─────────────────────────────────────────────────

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
              'state fields (repoScores and searchSeen are usually the biggest).',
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
      const status = (err as { status?: number }).status;
      if (status === 401 || status === 403) {
        throw new GistPermissionError();
      }
      throw err;
    }
  }

  /**
   * Fetch a Gist by ID, populate the in-memory cache, parse state,
   * and write the local cache file.
   */
  private async fetchAndCache(gistId: string): Promise<AgentState> {
    const response = await this.octokit.gists.get({ gist_id: gistId });
    this.gistId = gistId;

    // Resolve every file's full content before touching the cache or ETag, so
    // a truncated file we cannot read leaves the store as it was.
    const contents = new Map<string, string>();
    for (const [filename, file] of Object.entries(response.data.files)) {
      if (!file) continue;
      const content = file.truncated ? await this.fetchRawContent(filename, file.raw_url) : file.content;
      if (content != null) contents.set(filename, content);
    }

    // Capture the ETag for optimistic-concurrency push (#1115). Header
    // names from Octokit are lower-cased; tolerate both shapes for robustness.
    this.lastFetchedEtag = extractEtag(response.headers);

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
    this.writeLocalStateCache(state);

    return state;
  }

  /**
   * Fetch the full body of a file the Gist API truncated (>1 MB of content).
   *
   * Throws {@link GistFileSizeError} when the body cannot be read for a
   * reason a retry will not fix (no raw_url, off-host raw_url, a non-text
   * body, or a non-transient HTTP error such as 404/413). Rate limits and
   * transient network errors (5xx, ECONNRESET, timeouts) are rethrown as-is
   * so callers keep treating them as retryable: bootstrap degrades to the
   * local cache and the pre-write re-read reports a GistConcurrencyError.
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
    const raw = this.cachedFiles.get(STATE_FILE_NAME);
    if (!raw) {
      debug(MODULE, 'No state.json found in Gist, using fresh state');
      return createFreshState();
    }

    try {
      let obj: unknown = JSON.parse(raw);
      assertNotNewerVersion(obj, 'Gist state');

      // Chain migrations using shared helpers from state-persistence
      if (typeof obj === 'object' && obj !== null) {
        const record = obj as Record<string, unknown>;
        if (record.version === 1) obj = migrateV1ToV2(record);
        if ((obj as Record<string, unknown>).version === 2) obj = migrateV2ToV3(obj as Record<string, unknown>);
        if ((obj as Record<string, unknown>).version === 3) obj = migrateV3ToV4(obj as Record<string, unknown>);
      }

      const newer = unknownStateKeys(obj);
      if (newer.length > 0) warn(MODULE, `Gist state (fields: ${newer.join(', ')}) ${NEWER_WRITER_HINT}`);
      const state = AgentStateSchema.parse(obj);
      warnMalformedWorkClaims(obj, state, 'Gist state');
      return state;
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
      if (Date.parse(g.created_at) < Date.parse(chosen.created_at)) chosen = g;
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
    const state = await this.fetchAndCache(id);
    return { id, state, created: this.cachedFiles.get(STATE_FILE_NAME) === sentContent };
  }

  /**
   * Create a new private Gist with seed files and store it in memory.
   */
  private async createGist(): Promise<{ id: string; state: AgentState; created: boolean }> {
    const freshState = createFreshState();
    const stateContent = serializeState(freshState);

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
    const stateContent = serializeState(seedState);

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
      atomicWriteFileSync(cachePath, serializeState(state), 0o600);
      debug(MODULE, `Wrote state cache to ${cachePath}`);
    } catch (err) {
      warn(MODULE, `Failed to write local state cache: ${err}`);
    }
  }
}
