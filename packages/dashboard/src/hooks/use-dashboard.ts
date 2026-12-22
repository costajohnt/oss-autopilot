import { useState, useEffect, useCallback, useRef } from 'preact/hooks';
// Use the dedicated subpath export so Vite only bundles the pure zod schema,
// not the core barrel (which eagerly loads state/pr-monitor/etc. — Node-only
// modules that throw `process is not defined` in the browser bundle).
import { validateDashboardData } from '@oss-autopilot/core/dashboard-schema';
import type { DashboardData, ActionRequest } from '../types';

// Module-scoped CSRF token cache — the server returns X-CSRF-Token on every
// /api/data response, and state-mutating POST endpoints require it. Using a
// ref rather than useState so updates do not trigger re-renders; the token
// does not need to flow through the component tree.

interface JsonResult {
  data: DashboardData;
  csrfToken: string | null;
  /** True when the server flagged the payload as stale via X-Dashboard-Stale
   * (#1446 item 1) — it served cached data because a refresh/rebuild failed. */
  stale: boolean;
  /** Human-readable reason from X-Dashboard-Stale-Reason, when provided. */
  staleReason: string | null;
}

/** Consecutive background auto-refresh failures before the SPA surfaces a
 * non-blocking staleness indicator (#1446 item 4). */
export const AUTO_REFRESH_FAILURE_THRESHOLD = 2;

/** Delay before the single bounded auto-refresh retry. Without a retry the
 * one-shot auto-refresh could never produce "consecutive" failures, so the
 * threshold above would be unreachable. */
const AUTO_REFRESH_RETRY_DELAY_MS = 15_000;

/** Sentinel thrown from fetchJsonWithToken on a CSRF-related 403 so callers
 * can distinguish it from other errors and retry with a freshly-primed token. */
const CSRF_REJECTED = Symbol('csrf-rejected');
class CsrfRejectedError extends Error {
  readonly kind = CSRF_REJECTED;
  constructor(message: string) {
    super(message);
  }
}

/** Sentinel thrown from fetchJsonWithToken on a 409 concurrency conflict
 * (#1397) — the server lost an optimistic compare-and-swap on state.json to
 * an external writer. Retryable: re-prime via /api/data and retry once. */
const CONFLICT = Symbol('conflict');
class ConflictError extends Error {
  readonly kind = CONFLICT;
  constructor(message: string) {
    super(message);
  }
}

/**
 * The error to throw for a non-2xx response with its parsed JSON body (or
 * null), typed so callers can tell the recoverable ones apart.
 */
function errorFromResponse(res: Response, body: unknown): Error {
  const serverMessage = typeof body === 'object' && body !== null ? (body as { error?: unknown }).error : undefined;
  const message = typeof serverMessage === 'string' && serverMessage ? serverMessage : `HTTP ${res.status}`;
  // 403 with a CSRF-token-mentioning body is recoverable — the caller can
  // re-fetch /api/data to pick up the current token and retry once.
  if (res.status === 403 && /csrf token/i.test(message)) return new CsrfRejectedError(message);
  // 409 means a concurrent state write — the server already retried once
  // (#1397). Recoverable the same way as a stale CSRF token: re-fetch
  // /api/data for a fresh baseline and retry the POST once.
  if (res.status === 409) return new ConflictError(message);
  if (res.status === 429) return rateLimitedError(res, message);
  return new Error(message);
}

/** 429 carries Retry-After; a bare "Too many requests" left the user guessing how long to wait (#2172). */
function rateLimitedError(res: Response, message: string): Error {
  const retryAfterSeconds = Number(res.headers.get('Retry-After'));
  if (Number.isNaN(retryAfterSeconds) || retryAfterSeconds <= 0) return new Error(message);
  const unit = retryAfterSeconds === 1 ? 'second' : 'seconds';
  return new Error(`${message}. Try again in ${retryAfterSeconds} ${unit}.`);
}

async function fetchJsonWithToken(url: string, init?: RequestInit): Promise<JsonResult> {
  const res = await fetch(url, init);
  if (!res.ok) throw errorFromResponse(res, await res.json().catch(() => null));
  const csrfToken = res.headers.get('X-CSRF-Token');
  // Staleness signal (#1446 item 1): the server sets X-Dashboard-Stale when
  // it served cached data because a gist pull / rebuild / background refresh
  // failed. Previously the SPA read only X-CSRF-Token, so the signal existed
  // for curl users only.
  const stale = res.headers.get('X-Dashboard-Stale') === '1';
  const staleReason = res.headers.get('X-Dashboard-Stale-Reason');
  const rawJson = await res.json();

  // Runtime schema validation (#1050). TypeScript can't reach across the
  // process boundary to the CLI server — if the server drops or renames a
  // field, the dashboard would previously hit `Cannot read property X of
  // undefined` at some random render site. Validate here so drift surfaces
  // as a clean error message instead of a render crash.
  const validation = validateDashboardData(rawJson);
  if (!validation.ok) {
    console.error('[dashboard] /api/data schema validation failed:', validation.message, rawJson);
    throw new Error(validation.message);
  }
  return { data: validation.data as unknown as DashboardData, csrfToken, stale, staleReason };
}

export function useDashboard() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<number | null>(null);
  const [stale, setStale] = useState(false);
  const [staleReason, setStaleReason] = useState<string | null>(null);
  const [autoRefreshFailures, setAutoRefreshFailures] = useState(0);
  const csrfTokenRef = useRef<string | null>(null);

  const applyResult = useCallback((result: JsonResult) => {
    if (result.csrfToken) csrfTokenRef.current = result.csrfToken;
    setData(result.data);
    // The age of the data, not of this response: a GET can serve yesterday's
    // cached digest (#2150). No usable timestamp means no claim.
    setLastUpdated(Date.parse(result.data.lastUpdated ?? '') || null);
    // Track the per-response staleness signal (#1446 item 1). A response
    // without the header clears it — fresh data means the stale window ended.
    setStale(result.stale);
    setStaleReason(result.staleReason);
    // Any successfully-applied response resets the consecutive auto-refresh
    // failure counter (#1446 item 4) — "cleared on success".
    setAutoRefreshFailures(0);
  }, []);

  const buildPostInit = useCallback((body?: string, extraHeaders?: Record<string, string>): RequestInit => {
    const init: RequestInit = { method: 'POST' };
    const headers: Record<string, string> = { ...extraHeaders };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = body;
    }
    if (csrfTokenRef.current) headers['X-CSRF-Token'] = csrfTokenRef.current;
    if (Object.keys(headers).length > 0) init.headers = headers;
    return init;
  }, []);

  const postWithCsrf = useCallback(
    async (url: string, body?: string, extraHeaders?: Record<string, string>): Promise<JsonResult> => {
      try {
        return await fetchJsonWithToken(url, buildPostInit(body, extraHeaders));
      } catch (err) {
        if (!(err instanceof CsrfRejectedError) && !(err instanceof ConflictError)) throw err;
        // Recoverable rejections, both retried the same way:
        // - CsrfRejectedError: stale-tab recovery — the server rotated tokens
        //   (e.g. after upgrade) or the client never captured one.
        // - ConflictError (409, #1397): a concurrent state write beat us;
        //   re-priming picks up the fresh state baseline.
        // Re-prime via /api/data, then retry the POST exactly once. If the
        // retry also fails we surface the server's message via the normal
        // error path (a second 409 propagates from fetchJsonWithToken).
        try {
          const primed = await fetchJsonWithToken('/api/data');
          if (primed.csrfToken) csrfTokenRef.current = primed.csrfToken;
        } catch {
          throw err;
        }
        return fetchJsonWithToken(url, buildPostInit(body, extraHeaders));
      }
    },
    [buildPostInit],
  );

  const load = useCallback(
    async (fetcher: () => Promise<JsonResult>) => {
      try {
        setLoading(true);
        applyResult(await fetcher());
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [applyResult],
  );

  const fetchData = useCallback(() => load(() => fetchJsonWithToken('/api/data')), [load]);
  const refresh = useCallback(() => load(() => postWithCsrf('/api/refresh')), [load, postWithCsrf]);

  const silentRefresh = useCallback(async () => {
    try {
      setRefreshing(true);
      // Marked as automatic: the server skips GitHub when it refreshed within
      // the last minute, as it does at startup.
      applyResult(await postWithCsrf('/api/refresh', undefined, { 'X-Dashboard-Auto-Refresh': '1' }));
      setError(null);
    } catch (e) {
      // Background failure stays non-blocking (cached data is still shown),
      // but it must not be console-only (#1446 item 4): count consecutive
      // failures so the UI can surface a staleness indicator at the
      // threshold — a token expiring mid-session previously showed nothing.
      const message = e instanceof Error ? e.message : String(e);
      console.warn('Auto-refresh failed:', message);
      // Kept for the indicator: the server's message says when the cause is
      // the token or a rate limit (#2150).
      setStaleReason(message);
      setAutoRefreshFailures((n) => n + 1);
    } finally {
      setRefreshing(false);
    }
  }, [applyResult, postWithCsrf]);

  const performAction = useCallback(
    async (action: ActionRequest) => {
      try {
        const result = await postWithCsrf('/api/action', JSON.stringify(action));
        applyResult(result);
        setError(null);
      } catch (e) {
        // Action may have succeeded server-side; re-fetch to stay in sync
        try {
          applyResult(await fetchJsonWithToken('/api/data'));
        } catch (refetchErr) {
          console.error('Failed to re-fetch dashboard data after action error:', refetchErr);
        }
        throw e;
      }
    },
    [applyResult, postWithCsrf],
  );

  useEffect(() => {
    void fetchData();
    const timer = setTimeout(() => {
      void silentRefresh();
    }, 5000);
    return () => clearTimeout(timer);
  }, [fetchData, silentRefresh]);

  // Bounded background retry (#1446 item 4): the auto-refresh above is
  // one-shot, so a single failure would otherwise be the end of the story
  // and "consecutive" failures could never reach the indicator threshold.
  // Each failure below the threshold schedules exactly one more attempt;
  // at the threshold the indicator shows and probing stops.
  useEffect(() => {
    if (autoRefreshFailures < 1 || autoRefreshFailures >= AUTO_REFRESH_FAILURE_THRESHOLD) return;
    const timer = setTimeout(() => {
      void silentRefresh();
    }, AUTO_REFRESH_RETRY_DELAY_MS);
    return () => clearTimeout(timer);
  }, [autoRefreshFailures, silentRefresh]);

  const clearError = useCallback(() => setError(null), []);

  return {
    data,
    loading,
    refreshing,
    error,
    clearError,
    refresh,
    performAction,
    lastUpdated,
    stale,
    staleReason,
    autoRefreshFailures,
  };
}
