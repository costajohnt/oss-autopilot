/**
 * Shared GitHub API client with rate limiting and throttling
 */

import { Octokit } from '@octokit/rest';
import { throttling } from '@octokit/plugin-throttling';
import { retry } from '@octokit/plugin-retry';
import { isGraphqlRateLimited, isRateLimitError } from './errors.js';
import { warn } from './logger.js';

const MODULE = 'github';

/**
 * Longest wait for a rate limit to clear, in seconds. Past it the request
 * fails at once, so a command shows partial results and the reset time
 * instead of sitting silent for up to an hour (#2180). Over 60, as GitHub can
 * report the one-minute search window as 61 seconds.
 */
export const MAX_RATE_LIMIT_WAIT_SECONDS = 65;

/** The parts of a failed request the rate-limit plugin reads and completes. */
interface FailedRequest extends Error {
  status?: number;
  response?: { headers?: Record<string, string | number | undefined>; data?: unknown };
  resetAt?: string;
}

/** When a rate-limited request may be retried, from its response headers; undefined when they do not say. */
function rateLimitResetAt({ response }: FailedRequest): Date | undefined {
  const headers = response?.headers ?? {};
  const retryAfter = Number(headers['retry-after']);
  if (retryAfter > 0) return new Date(Date.now() + retryAfter * 1000);
  // Meaningful only once the quota is spent: a secondary limit reports the primary quota's reset here.
  const reset = Number(headers['x-ratelimit-reset']);
  return Number(headers['x-ratelimit-remaining']) === 0 && reset > 0 ? new Date(reset * 1000) : undefined;
}

/**
 * Octokit plugin: a rate-limit error that reaches the caller says when the
 * limit resets, in its message and as `resetAt` (ISO), and keeps the status
 * and message `isRateLimitError` recognises. GraphQL reports a spent quota as
 * HTTP 200, and the throttling plugin turns that into an error without a
 * status, which the existing handling would not recognise: it gets 429.
 */
function rateLimitErrors(octokit: Pick<Octokit, 'hook'>): Record<string, never> {
  octokit.hook.error('request', (error) => {
    const failed = error as FailedRequest;
    if (failed.status === undefined && isGraphqlRateLimited(failed.response?.data)) failed.status = 429;
    const resetAt = isRateLimitError(failed) ? rateLimitResetAt(failed) : undefined;
    if (resetAt) {
      failed.resetAt = resetAt.toISOString();
      failed.message = `${failed.message} (GitHub rate limit resets at ${failed.resetAt})`;
    }
    throw failed;
  });
  return {};
}

/** The request options {@link isSafeToRepeat} reads; `url` is the route template or a full URL. */
interface RequestShape {
  method: string;
  url: string;
  query?: unknown;
}

const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'PUT', 'DELETE']);

/** Whether sending the request again, after a first one GitHub carried out, changes nothing more. */
function isSafeToRepeat({ method, url, query }: RequestShape): boolean {
  if (IDEMPOTENT_METHODS.has(method)) return true;
  // GraphQL reads are POSTs too.
  return url.endsWith('/graphql') && typeof query === 'string' && !/\bmutation\b/.test(query);
}

/**
 * Turns plugin-retry off for writes that are not safe to repeat (#2196). It
 * retries any 5xx or dropped connection, and GitHub may have carried the
 * request out before the reply was lost: the retry then posts a second
 * comment. Rate-limit retries belong to plugin-throttling and stay on, because
 * a request rejected with 403 or 429 was not carried out.
 */
function retryOnlyRepeatable(octokit: Pick<Octokit, 'hook'>): void {
  octokit.hook.before('request', (options) => {
    if (isSafeToRepeat(options)) return;
    // Replaced, not mutated: `options.request` can be the client's shared defaults object.
    options.request = { ...options.request, retries: 0 };
  });
}

// Plugin order matches octokit.js's own composition (retry, then throttling):
// throttling must be the outermost layer so its Bottleneck-based queueing sees
// rate-limit errors first, before plugin-retry's own request-level retries.
// rateLimitErrors goes last, outside all of them, to see only what they gave up on.
const ThrottledOctokit = Octokit.plugin(retry, throttling, retryOnlyRepeatable, rateLimitErrors);

/**
 * Rate limit info returned by {@link checkRateLimit}.
 *
 * @deprecated Since #2256; will be removed in the next major version.
 */
export interface RateLimitInfo {
  /** Remaining search API requests in current window. */
  remaining: number;
  /** Total search API request limit per window. */
  limit: number;
  /** ISO timestamp when the rate limit window resets. */
  resetAt: string;
}

let _octokit: Octokit | null = null;
let _currentToken: string | null = null;

/** Format a Date as HH:MM:SS for log messages. */
function formatResetTime(date: Date): string {
  return date.toLocaleTimeString('en-US', { hour12: false });
}

/** A throttle callback that retries up to `maxRetries` times, and only a wait within {@link MAX_RATE_LIMIT_WAIT_SECONDS}. */
function rateLimitCallback(label: string, maxRetries: number) {
  return (retryAfter: number, options: unknown, _octokit: unknown, retryCount: number): boolean => {
    const opts = options as { method: string; url: string };
    const resetTime = formatResetTime(new Date(Date.now() + retryAfter * 1000));
    if (retryCount < maxRetries && retryAfter <= MAX_RATE_LIMIT_WAIT_SECONDS) {
      warn(
        MODULE,
        `${label} hit (retry ${retryCount + 1}/${maxRetries}, waiting ${retryAfter}s, resets at ${resetTime}) — ${opts.method} ${opts.url}`,
      );
      return true;
    }
    warn(MODULE, `${label} exceeded, not retrying — ${opts.method} ${opts.url} (resets at ${resetTime})`);
    return false;
  };
}

/**
 * Throttle callbacks used by the Octokit client. Exported for testability.
 * @returns Rate limit and secondary rate limit handler callbacks
 */
export function getRateLimitCallbacks() {
  return {
    onRateLimit: rateLimitCallback('Rate limit', 2),
    onSecondaryRateLimit: rateLimitCallback('Secondary rate limit', 3),
  };
}

/**
 * Get a shared, throttled Octokit instance for the given token.
 * Returns a cached instance if the token matches, otherwise creates a new one.
 *
 * The client retries on primary rate limits (up to 2 retries) and
 * secondary rate limits (up to 3 retries) when the wait is at most
 * {@link MAX_RATE_LIMIT_WAIT_SECONDS}; a longer one fails at once with an
 * error that names the reset time. It separately retries transient
 * 5xx/network errors (up to 3 retries) via `@octokit/plugin-retry`,
 * except for writes a repeat would duplicate or put over a later write (POST, PATCH): a caller
 * whose write fails that way must look for the result before sending it again.
 *
 * @param token - GitHub personal access token
 * @returns Authenticated Octokit instance with rate limit throttling
 *
 * @example
 * ```typescript
 * import { getOctokit, requireGitHubToken } from '@oss-autopilot/core';
 *
 * const octokit = getOctokit(requireGitHubToken());
 * const { data } = await octokit.repos.get({ owner: 'facebook', repo: 'react' });
 * ```
 */
export function getOctokit(token: string): Octokit {
  // Return cached instance only if token matches
  if (_octokit && _currentToken === token) return _octokit;

  const callbacks = getRateLimitCallbacks();
  _octokit = new ThrottledOctokit({
    auth: token,
    throttle: callbacks,
    // Mirrors plugin-retry's own default doNotRetry list (keep in sync on
    // upgrade) plus 429, so primary rate limits stay owned by the throttling
    // callbacks above instead of being retried again here with a shorter backoff.
    retry: { doNotRetry: [400, 401, 403, 404, 410, 422, 429, 451] },
  });

  _currentToken = token;
  return _octokit;
}

/**
 * Check the GitHub Search API rate limit quota. Use `getOctokit(token).rateLimit.get()` instead.
 *
 * @param token - GitHub personal access token
 * @returns Remaining requests, total limit, and reset time for the search endpoint
 *
 * @deprecated Since #2256; will be removed in the next major version.
 */
export async function checkRateLimit(token: string): Promise<RateLimitInfo> {
  const octokit = getOctokit(token);
  const { data } = await octokit.rateLimit.get();
  const search = data.resources.search;
  return {
    remaining: search.remaining,
    limit: search.limit,
    resetAt: new Date(search.reset * 1000).toISOString(),
  };
}
