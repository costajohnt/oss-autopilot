/**
 * Custom error type hierarchy for oss-autopilot.
 * Provides structured error codes and specific error classes
 * for different failure categories.
 *
 * Error strategy: Rate-limit and auth errors (429, 401, 403+rate-limit) always
 * propagate to the caller via isRateLimitError/isRateLimitOrAuthError.
 * Other errors degrade gracefully — modules return partial results and log warnings.
 */

import { warn } from './logger.js';
import type { StateFileIdentity } from './state-persistence.js';

/**
 * Base error for all oss-autopilot errors.
 */
export class OssAutopilotError extends Error {
  constructor(
    message: string,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'OssAutopilotError';
  }
}

/**
 * Configuration errors (missing setup, invalid config).
 */
export class ConfigurationError extends OssAutopilotError {
  constructor(message: string) {
    super(message, 'CONFIGURATION_ERROR');
    this.name = 'ConfigurationError';
  }
}

/**
 * Set by the scheduled overnight job (see `renderLaunchdPlist`). Any defined
 * value, even an empty one, marks the run as unattended. Nobody
 * is present to approve anything in that run, so the commands that write to
 * GitHub refuse while it is set.
 */
export const UNATTENDED_ENV = 'OSS_AUTOPILOT_UNATTENDED';

/**
 * Refuse a GitHub-writing action during an unattended run.
 *
 * The overnight allowlist has to permit `node`, because the run itself calls
 * this CLI, so a deny rule on the command line cannot keep the model away from
 * `post`, `claim` or `overnight push-prep`. The check lives here instead, where
 * every route to the write (CLI, MCP tool, library import) passes through it.
 * This closes the direct path; it is not a sandbox against arbitrary code.
 */
export function assertAttended(action: string): void {
  // Any defined value counts, including '' and '0'. If a value could switch the
  // guard off, prefixing the command with `${UNATTENDED_ENV}=0` would be the
  // shortest way around it.
  if (process.env[UNATTENDED_ENV] !== undefined) {
    throw new ConfigurationError(
      `Refusing to ${action} during an unattended run (${UNATTENDED_ENV} is set). ` +
        'Run it yourself in an interactive session.',
    );
  }
}

/**
 * Input validation errors (invalid URLs, out-of-range values).
 */
export class ValidationError extends OssAutopilotError {
  constructor(message: string) {
    super(message, 'VALIDATION_ERROR');
    this.name = 'ValidationError';
  }
}

/**
 * Gist API scope error (token lacks the "gist" scope).
 */
export class GistPermissionError extends ConfigurationError {
  constructor(message?: string) {
    super(
      message ??
        'Your GitHub token does not have Gist permissions. ' +
          'Run `gh auth refresh -s gist` to add the required scope, ' +
          'or create a token with the "gist" scope.',
    );
    this.name = 'GistPermissionError';
  }
}

/**
 * Thrown when state.json fetched from a Gist is malformed or fails Zod
 * validation. The Gist content is preserved as a `.rejected-<ts>.json` file
 * in the local cache directory so the user can inspect or recover from it
 * before the next push overwrites the Gist with fresh state.
 *
 * See issue #1201.
 */
export class GistCorruptError extends ConfigurationError {
  constructor(
    public readonly gistId: string,
    public readonly rejectedPath: string | null,
    public readonly cause: unknown,
  ) {
    const causeMsg = cause instanceof Error ? cause.message : String(cause);
    const recoverHint = rejectedPath
      ? `\nCorrupt content preserved at: ${rejectedPath}\n` +
        'Inspect or restore manually, then re-run. Falling back to a fresh state would overwrite your Gist.'
      : '\nCould not preserve the rejected content; do not push without inspecting the Gist manually.';
    super(`Gist ${gistId} state.json is corrupt or fails schema validation: ${causeMsg}${recoverHint}`);
    this.name = 'GistCorruptError';
  }
}

/**
 * Thrown when an optimistic compare-and-swap on state.json detects that
 * another process wrote the file between load and save. See issue #1030.
 *
 * Library consumers should call `stateManager.reloadIfChanged()` and
 * re-apply their mutation. The runtime `message` is phrased for CLI
 * end-users; the structured fields are for programmatic handling.
 * `expectedMtimeMs` / `actualMtimeMs` stay for compatibility, but the check
 * compares the whole file identity (mtime, inode, size; #2006), so the two
 * mtimes can be equal. `expectedIdentity` / `actualIdentity` carry what was
 * compared; they are undefined when no comparison ran (a lock timeout).
 * An `actualIdentity` with a NaN mtime means the file could not be stat'ed.
 */
export class ConcurrencyError extends OssAutopilotError {
  constructor(
    public readonly expectedMtimeMs: number,
    public readonly actualMtimeMs: number,
    message = 'Another oss-autopilot process wrote state.json concurrently. ' +
      'Re-run the command to retry — the last write wins and no data was lost from the other process.',
    public readonly expectedIdentity?: StateFileIdentity,
    public readonly actualIdentity?: StateFileIdentity,
  ) {
    super(message, 'CONCURRENCY_ERROR');
    this.name = 'ConcurrencyError';
  }
}

/**
 * Thrown when the state.json advisory lock stayed held for the whole bounded
 * wait (#1951). The write was not made. A {@link ConcurrencyError} so callers
 * that reload and retry on a writer collision do the same here.
 */
export class StateLockTimeoutError extends ConcurrencyError {
  constructor(lockPath: string, waitedMs: number) {
    super(
      0,
      0,
      `State file is locked by another process (waited ${waitedMs} ms). Nothing was written; re-run the command. ` +
        'A lock left by a crashed process expires after 30 seconds, or after 10 minutes when its PID now belongs ' +
        `to a live process. To clear it by hand, make sure no oss-autopilot process is running and delete ${lockPath}.`,
    );
    this.name = 'StateLockTimeoutError';
  }
}

/**
 * Thrown when stored state (the state file, the Gist, or its local cache)
 * carries a schema version above this release's (#1951). It is not corruption:
 * it is never restored over, replaced by fresh state, or moved aside. A
 * {@link ConfigurationError} because it stays until the user updates.
 */
export class NewerStateVersionError extends ConfigurationError {
  constructor(source: string, version: number, supported: number) {
    super(
      `The ${source} was written by a newer oss-autopilot release (schema version ${version}; this release ` +
        `reads up to ${supported}). Nothing was changed. Update this client and retry: run ` +
        '`claude plugin update oss-autopilot@oss-autopilot` and restart Claude Code, or install the latest ' +
        '@oss-autopilot packages.',
    );
    this.name = 'NewerStateVersionError';
  }
}

/**
 * Thrown when a Gist push collides with a concurrent write from another
 * machine or process (#1115, #2197). The Gist holds the other write.
 *
 * Carries the ETag we tried to write against (`expectedEtag`) and the
 * ETag we observed when re-reading (`remoteEtag`) so callers /
 * tests can assert on the precise mismatch. The message is phrased for
 * end-users; `state-sync` retries from a fresh fetch.
 */
export class GistConcurrencyError extends OssAutopilotError {
  constructor(
    public readonly expectedEtag: string | null,
    public readonly remoteEtag: string | null,
  ) {
    super(
      'Another machine or process wrote the state Gist at the same time. ' +
        '`state --sync` cannot merge the two: re-run the command that made the change.',
      'CONCURRENCY_ERROR',
    );
    this.name = 'GistConcurrencyError';
  }
}

/**
 * Thrown when a push replaced a version of the state Gist it had never read
 * and that version could not be put back (#2197). Not a
 * {@link GistConcurrencyError}: a refresh and retry cannot bring it back. The
 * push records a notice that names what is missing before it throws this.
 */
export class GistOverwriteError extends OssAutopilotError {
  constructor(version: string) {
    super(
      'This change replaced one that another machine wrote to the state Gist at the same time, and the other one ' +
        `(Gist revision ${version}) could not be put back. Do not rely on a work claim made just now; the state ` +
        'notice says what is missing.',
      'CONCURRENCY_ERROR',
    );
    this.name = 'GistOverwriteError';
  }
}

/**
 * True when an error is an optimistic-concurrency conflict on state.json
 * (file identity check) or the state Gist, so reloading and re-applying the
 * change can succeed. A lock timeout is not one: the lock is still held, and
 * a reload cannot help.
 */
export function isConcurrencyConflict(error: unknown): boolean {
  if (error instanceof StateLockTimeoutError) return false;
  return error instanceof ConcurrencyError || error instanceof GistConcurrencyError;
}

/**
 * A Gist file is too large to round-trip: the Gist API truncated it (over
 * 1 MB inline) and `raw_url` is missing, off-host, or refused (404/413), or
 * a push would exceed the 10 MB `raw_url` limit. A {@link ConfigurationError}
 * because retrying cannot fix it: bootstrap halts with this message instead
 * of degrading and re-bootstrapping forever, and the repair commands
 * (config, setup, state-unlink) still run. Transient raw_url failures are
 * not wrapped in this error and stay retryable.
 */
/** What a user can do about a {@link GistFileSizeError}. Shared by every surface that renders one. */
export const GIST_FILE_SIZE_REMEDY =
  'trim the large state fields in the Gist (mergedPRs and repoScores are usually the biggest), ' +
  'or run state-unlink to fall back to local state';

export class GistFileSizeError extends ConfigurationError {
  constructor(message: string) {
    super(message);
    this.name = 'GistFileSizeError';
  }
}

/**
 * The search for the existing state Gist could not settle whether one exists:
 * the Gist list is longer than the search window, or the only Gist carrying
 * the state description is public. A {@link ConfigurationError} because
 * retrying cannot fix it and creating a new Gist would fork state across
 * machines (#1926); the message says which Gist ID to write to the gist-id file.
 */
export class GistDiscoveryError extends ConfigurationError {
  constructor(message: string) {
    super(message);
    this.name = 'GistDiscoveryError';
  }
}

/**
 * Extract a human-readable message from an unknown error value.
 */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Safely extract an HTTP status code from an unknown error (e.g. Octokit errors).
 * Returns undefined if the error doesn't have a numeric `status` property.
 */
export function getHttpStatusCode(error: unknown): number | undefined {
  if (error && typeof error === 'object' && 'status' in error) {
    const status = error.status;
    return typeof status === 'number' && Number.isFinite(status) ? status : undefined;
  }
  return undefined;
}

/**
 * Whether a failed request may have been carried out all the same. A 4xx was
 * refused; after a 5xx or a dropped connection only the reply may be missing,
 * so a write must be looked up before it is sent again (#2196).
 */
export function isOutcomeUnknown(error: unknown): boolean {
  const status = getHttpStatusCode(error);
  return status === undefined || status >= 500;
}

/** `HTTP 404` when the error carries a status, else undefined. */
export function httpStatusLabel(error: unknown): string | undefined {
  const status = getHttpStatusCode(error);
  return status === undefined ? undefined : `HTTP ${status}`;
}

/** Warning text with the HTTP status in front when there is one (`HTTP 502: Bad Gateway`). */
export function describeError(error: unknown): string {
  const label = httpStatusLabel(error);
  return label ? `${label}: ${errorMessage(error)}` : errorMessage(error);
}

/** Check if an error is a GitHub rate limit error (429 or rate-limit 403). */
export function isRateLimitError(error: unknown): boolean {
  const status = getHttpStatusCode(error);
  if (status === 429) return true;
  if (status === 403) {
    const msg = errorMessage(error).toLowerCase();
    return msg.includes('rate limit');
  }
  return false;
}

/**
 * Detect GitHub's primary GraphQL rate limit. Unlike a REST 429/403, an
 * exhausted GraphQL point budget arrives as an HTTP 200 with an
 * `errors[].type === 'RATE_LIMITED'` entry and NO numeric `.status`, so the
 * HTTP-status-based {@link isRateLimitOrAuthError} misses it. Treat it as fatal
 * (rethrow) rather than silently absorbing it into the REST fallback.
 */
export function isGraphqlRateLimited(err: unknown): boolean {
  const errors = (err as { errors?: Array<{ type?: string } | null> } | null)?.errors;
  return Array.isArray(errors) && errors.some((e) => e?.type === 'RATE_LIMITED');
}

/**
 * Match-text used to discriminate the user-resolution failure from sibling
 * `resource: 'Search', code: 'invalid'` 422s (query-too-long,
 * too-many-OR-operators, malformed qualifier). Both the structured and the
 * fallback paths gate on this pattern so the matcher's name remains accurate
 * if a future caller uses a different Search query.
 */
const USER_NOT_FOUND_SEARCH_MESSAGE = /users.*do not exist|cannot be searched/i;

/**
 * Check if an error is GitHub's "users do not exist" Search-API validation
 * failure (HTTP 422 with `resource: 'Search', code: 'invalid'` and a message
 * indicating the user couldn't be resolved). Returned when the Search API
 * can't resolve the user named in an `author:`/`user:` qualifier — the
 * typical cause is a stale or mis-typed `githubUsername` in
 * `~/.oss-autopilot/state.json`.
 *
 * Surfaced as a generic "Validation Failed" string by Octokit, which gives
 * the user no actionable signal. Callers wrap the search and rethrow this
 * as a {@link ConfigurationError} so the CLI prints the configured username
 * and points at `/setup-oss`.
 *
 * The message-text gate is load-bearing: GitHub returns the same
 * `resource`/`code` pair for other Search 422s (query too long, too many
 * ORs). Without the gate, those would silently rewrite to "your configured
 * username is wrong," which is actively misleading.
 */
export function isInvalidUserSearchError(err: unknown): boolean {
  if (getHttpStatusCode(err) !== 422) return false;
  const data = (err as { response?: { data?: unknown } })?.response?.data;
  const errors = data && typeof data === 'object' ? (data as { errors?: unknown }).errors : undefined;
  if (Array.isArray(errors)) {
    return errors.some((e) => {
      if (!e || typeof e !== 'object') return false;
      const entry = e as { resource?: unknown; code?: unknown; message?: unknown };
      if (entry.resource !== 'Search' || entry.code !== 'invalid') return false;
      // The Search API includes a per-error `message` for this case. When
      // present, gate on it to avoid matching sibling validation failures
      // that share the resource/code pair. When absent, fall back to the
      // top-level message check below — some serializations drop the
      // per-entry message but keep it on the response.
      if (typeof entry.message === 'string') {
        return USER_NOT_FOUND_SEARCH_MESSAGE.test(entry.message);
      }
      return USER_NOT_FOUND_SEARCH_MESSAGE.test(errorMessage(err));
    });
  }
  // Fallback for serialized errors that lost the structured `response.data`
  // (e.g. messages re-thrown across boundaries). The Search API's own copy
  // is stable enough to match against.
  return USER_NOT_FOUND_SEARCH_MESSAGE.test(errorMessage(err));
}

/** Return true for errors that should propagate (not degrade gracefully): rate limits, auth failures, abuse detection. */
export function isRateLimitOrAuthError(err: unknown): boolean {
  const status = getHttpStatusCode(err);
  if (status === 401 || status === 429) return true;
  if (status === 403) {
    const msg = errorMessage(err).toLowerCase();
    return msg.includes('rate limit') || msg.includes('abuse detection');
  }
  return false;
}

/**
 * Check if an error is a transient network/server-side failure that's safe
 * to retry or fall back from (vs. a permanent error that should surface).
 *
 * Returns true for:
 * - Node socket errors: ECONNRESET, ETIMEDOUT, ENETUNREACH, ENOTFOUND, ECONNREFUSED
 * - HTTP 5xx (server errors)
 * - AbortError (timeout)
 *
 * Returns false for everything else (including 4xx, schema errors, config errors).
 *
 * Used by {@link getStateManagerAsync} to decide whether a Gist init failure
 * is recoverable enough to silently fall back to local-only mode (#1202).
 */
export function isTransientNetworkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = getHttpStatusCode(err);
  if (typeof status === 'number' && status >= 500 && status < 600) return true;
  // Node socket-level errors expose `code`
  const code = (err as { code?: unknown }).code;
  if (
    typeof code === 'string' &&
    (code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === 'ENETUNREACH' ||
      code === 'ENOTFOUND' ||
      code === 'ECONNREFUSED' ||
      code === 'EAI_AGAIN')
  ) {
    return true;
  }
  // Octokit's RequestError surfaces the underlying name; fetch timeout is AbortError
  const name = (err as { name?: unknown }).name;
  if (typeof name === 'string' && (name === 'AbortError' || name === 'TimeoutError')) return true;
  return false;
}

/**
 * Build a `.catch()` handler for the "non-fatal parallel fetch" pattern used
 * by daily.ts and dashboard-data.ts (#960). When a sibling fetch fails during
 * a bulk-parallel orchestration, we want:
 *
 * - rate-limit / auth errors to propagate (those abort the whole run — the
 *   user needs to see them), and
 * - every other error to log a warning and fall back to a safe default so
 *   the other siblings can still succeed.
 *
 * Inline at each call site, this is ~4 lines of boilerplate repeated 10+
 * times. Consolidated here so the rate-limit-rethrow rule lives in exactly
 * one place.
 *
 * @example
 *   prMonitor.fetchRecentlyClosedPRs().catch(
 *     nonFatalCatch({ module: MODULE, label: 'fetch recently closed PRs', fallback: [] as ClosedPR[] })
 *   );
 *
 * @deprecated Since #2256; use `isRateLimitOrAuthError` in your own handler. Will be removed in the next major version.
 */
export function nonFatalCatch<T>(params: { module: string; label: string; fallback: T }): (err: unknown) => T {
  return (err: unknown) => {
    if (isRateLimitOrAuthError(err)) throw err;
    warn(params.module, `Failed to ${params.label}: ${errorMessage(err)}`);
    return params.fallback;
  };
}

/**
 * Map an unknown error to a structured ErrorCode for JSON output.
 * Checks custom error classes, HTTP status codes (Octokit errors),
 * and error message patterns in priority order.
 */
export function resolveErrorCode(err: unknown): import('../formatters/json.js').ErrorCode {
  // Check our custom error classes first
  if (err instanceof ConfigurationError) return 'CONFIGURATION';
  if (err instanceof ValidationError) return 'VALIDATION';
  if (err instanceof ConcurrencyError) return 'CONCURRENCY';
  if (err instanceof GistConcurrencyError || err instanceof GistOverwriteError) return 'CONCURRENCY';

  // Check HTTP status codes (Octokit errors)
  const status = getHttpStatusCode(err);
  if (status === 401) return 'AUTH_REQUIRED';
  if (status === 403) {
    const msg = errorMessage(err).toLowerCase();
    if (msg.includes('rate limit') || msg.includes('abuse detection')) return 'RATE_LIMITED';
    // The login is valid (a bad one is a 401), so signing in again does not help: a locked thread, say (#2199).
    return 'FORBIDDEN';
  }
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'RATE_LIMITED';

  // Check error message patterns
  const msg = errorMessage(err).toLowerCase();
  if (
    msg.includes('enotfound') ||
    msg.includes('econnrefused') ||
    msg.includes('econnreset') ||
    msg.includes('etimedout') ||
    msg.includes('fetch failed')
  )
    return 'NETWORK';
  if (msg.includes('state') && (msg.includes('corrupt') || msg.includes('invalid'))) return 'STATE_CORRUPTED';

  return 'UNKNOWN';
}
