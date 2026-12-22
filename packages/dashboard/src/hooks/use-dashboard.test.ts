import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/preact';
import { useDashboard } from './use-dashboard';
import { makeDashboardData } from '../test-helpers';
import type { DashboardData } from '../types';

describe('useDashboard', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // Reset call history and mockResolvedValueOnce queue between tests —
    // the mock is module-scoped and would otherwise leak across tests.
    mockFetch.mockReset();
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Default includes an X-CSRF-Token header so the hook's proactive token
  // prime (needed when csrfTokenRef is null on POST) does not require every
  // test to double-mock. Tests that specifically exercise the no-token path
  // pass `null` or a different value.
  function mockFetchOk(
    data: DashboardData,
    csrfToken: string | null = 'test-token',
    extraHeaders: Record<string, string> = {},
  ) {
    const headers = new Headers();
    if (csrfToken) headers.set('X-CSRF-Token', csrfToken);
    for (const [name, value] of Object.entries(extraHeaders)) headers.set(name, value);
    mockFetch.mockResolvedValueOnce({
      ok: true,
      headers,
      json: () => Promise.resolve(data),
    });
  }

  function mockFetchError(status: number, body?: { error: string }) {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status,
      headers: new Headers(),
      json: () => (body ? Promise.resolve(body) : Promise.reject(new Error('no body'))),
    });
  }

  /** Advance past the 5-second auto-refresh delay and flush resulting microtasks. */
  async function triggerAutoRefresh(): Promise<void> {
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
  }

  it('fetches data on mount and transitions from loading to loaded', async () => {
    const data = makeDashboardData();
    mockFetchOk(data);

    const { result } = renderHook(() => useDashboard());

    // Initially loading
    expect(result.current.loading).toBe(true);
    expect(result.current.data).toBe(null);

    // Wait for fetch to complete
    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.data).toEqual(data);
    expect(result.current.error).toBe(null);
    expect(mockFetch).toHaveBeenCalledWith('/api/data', undefined);
  });

  it('sets error state on fetch failure', async () => {
    mockFetchError(500, { error: 'Internal Server Error' });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.data).toBe(null);
    expect(result.current.error).toBe('Internal Server Error');
    warnSpy.mockRestore();
  });

  it('sets HTTP status as error when no error body', async () => {
    mockFetchError(502);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    expect(result.current.error).toBe('HTTP 502');
    warnSpy.mockRestore();
  });

  it('refresh calls POST /api/refresh', async () => {
    const data = makeDashboardData();
    mockFetchOk(data);

    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const refreshedData = makeDashboardData({ stats: { ...data.stats, activePRs: 3 } });
    mockFetchOk(refreshedData);

    await act(async () => {
      await result.current.refresh();
    });

    expect(mockFetch).toHaveBeenLastCalledWith('/api/refresh', {
      method: 'POST',
      headers: { 'X-CSRF-Token': 'test-token' },
    });
    expect(result.current.data?.stats.activePRs).toBe(3);
  });

  it('performAction sends action and updates data', async () => {
    const data = makeDashboardData();
    mockFetchOk(data);

    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    const updatedData = makeDashboardData({ shelvedPRUrls: ['https://github.com/org/repo/pull/1'] });
    mockFetchOk(updatedData);

    await act(async () => {
      await result.current.performAction({
        action: 'move',
        url: 'https://github.com/org/repo/pull/1',
        target: 'shelved',
      });
    });

    expect(mockFetch).toHaveBeenLastCalledWith('/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'test-token' },
      body: JSON.stringify({ action: 'move', url: 'https://github.com/org/repo/pull/1', target: 'shelved' }),
    });
    expect(result.current.data?.shelvedPRUrls).toEqual(['https://github.com/org/repo/pull/1']);
  });

  it('performAction re-fetches on failure and re-throws', async () => {
    const data = makeDashboardData();
    mockFetchOk(data);

    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Action fails
    mockFetchError(500, { error: 'Server error' });
    // Re-fetch succeeds
    const refreshedData = makeDashboardData({ stats: { ...data.stats, activePRs: 4 } });
    mockFetchOk(refreshedData);

    await expect(
      act(async () => {
        await result.current.performAction({ action: 'move', url: 'https://github.com/x/y/pull/1', target: 'shelved' });
      }),
    ).rejects.toThrow('Server error');

    // Data should be refreshed despite the error
    expect(result.current.data?.stats.activePRs).toBe(4);
  });

  it('says how long to wait when an action is rate-limited (#2172)', async () => {
    const data = makeDashboardData();
    mockFetchOk(data);

    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      headers: new Headers({ 'Retry-After': '42' }),
      json: () => Promise.resolve({ error: 'Too many requests' }),
    });
    // Post-failure re-sync GET /api/data
    mockFetchOk(data);

    await expect(
      act(async () => {
        await result.current.performAction({ action: 'move', url: 'https://github.com/x/y/pull/1', target: 'shelved' });
      }),
    ).rejects.toThrow('Too many requests. Try again in 42 seconds.');
  });

  it('passes a rate-limit error through unchanged when Retry-After is missing', async () => {
    const data = makeDashboardData();
    mockFetchOk(data);

    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    mockFetchError(429, { error: 'Too many requests' });
    mockFetchOk(data);

    await expect(
      act(async () => {
        await result.current.performAction({ action: 'move', url: 'https://github.com/x/y/pull/1', target: 'shelved' });
      }),
    ).rejects.toThrow(/^Too many requests$/);
  });

  it('clearError resets error to null', async () => {
    mockFetchError(500, { error: 'Something went wrong' });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useDashboard());

    await vi.waitFor(() => {
      expect(result.current.error).toBe('Something went wrong');
    });

    act(() => {
      result.current.clearError();
    });

    expect(result.current.error).toBe(null);
    warnSpy.mockRestore();
  });

  // ── Auto-refresh tests ──────────────────────────────────────────

  it('auto-refreshes after initial load (GET /api/data then POST /api/refresh)', async () => {
    const cached = makeDashboardData();
    const refreshed = makeDashboardData({ stats: { ...cached.stats, mergedPRs: 7 } });
    mockFetchOk(cached);
    mockFetchOk(refreshed);

    const { result } = renderHook(() => useDashboard());

    // Wait for initial fetch
    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Advance past the 5s auto-refresh delay
    await triggerAutoRefresh();

    await vi.waitFor(() => {
      expect(result.current.refreshing).toBe(false);
    });

    // Verify both calls were made (initial GET + auto POST)
    const calls = mockFetch.mock.calls as Array<[string, RequestInit?]>;
    expect(calls.some((c) => c[0] === '/api/data')).toBe(true);
    expect(calls.some((c) => c[0] === '/api/refresh' && c[1]?.method === 'POST')).toBe(true);

    // Data updated with refreshed data
    expect(result.current.data?.stats.mergedPRs).toBe(7);
  });

  it('marks only the automatic refresh as one the server may answer without GitHub', async () => {
    const data = makeDashboardData();
    for (let i = 0; i < 3; i++) mockFetchOk(data);
    const { result } = renderHook(() => useDashboard());
    await vi.waitFor(() => expect(result.current.loading).toBe(false));

    await triggerAutoRefresh();
    await act(async () => {
      await result.current.refresh();
    });

    const calls = mockFetch.mock.calls as Array<[string, { headers?: Record<string, string> }?]>;
    const refreshes = calls.filter(([url]) => url === '/api/refresh');
    expect(refreshes.map(([, init]) => init?.headers?.['X-Dashboard-Auto-Refresh'])).toEqual(['1', undefined]);
  });

  it('auto-refresh failure preserves cached data and does not set error', async () => {
    const cached = makeDashboardData();
    mockFetchOk(cached);
    mockFetchError(500, { error: 'Refresh failed' });

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useDashboard());

    // Wait for initial fetch
    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Advance past the 5s auto-refresh delay
    await triggerAutoRefresh();

    await vi.waitFor(() => {
      expect(result.current.refreshing).toBe(false);
    });

    // Error should NOT be set — cached data preserved
    expect(result.current.error).toBeNull();
    expect(result.current.data?.stats.mergedPRs).toBe(5);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Auto-refresh failed'), expect.any(String));

    warnSpy.mockRestore();
  });

  it('loading stays false during auto-refresh, refreshing is true', async () => {
    const cached = makeDashboardData();
    let resolveRefresh!: (value: unknown) => void;
    const refreshPromise = new Promise((resolve) => {
      resolveRefresh = resolve;
    });

    mockFetchOk(cached);
    mockFetch.mockReturnValueOnce(
      refreshPromise.then(() => ({
        ok: true,
        json: () => Promise.resolve(makeDashboardData({ stats: { ...cached.stats, mergedPRs: 10 } })),
      })),
    );

    const { result } = renderHook(() => useDashboard());

    // Wait for initial load
    await vi.waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Advance past the 5s delay to trigger the auto-refresh
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });

    // During auto-refresh: loading=false, refreshing=true
    await vi.waitFor(() => {
      expect(result.current.refreshing).toBe(true);
    });
    expect(result.current.loading).toBe(false);

    // Complete the refresh
    await act(async () => {
      resolveRefresh(undefined);
      // Allow microtasks to flush
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    await vi.waitFor(() => {
      expect(result.current.refreshing).toBe(false);
    });
  });

  describe('lastUpdated is the age of the data (#2150)', () => {
    it('comes from the payload, for a cached load and for an action alike', async () => {
      mockFetchOk(makeDashboardData({ lastUpdated: '2025-06-01T00:00:00Z' }));
      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.lastUpdated).toBe(Date.parse('2025-06-01T00:00:00Z'));

      mockFetchOk(makeDashboardData({ lastUpdated: '2025-06-02T00:00:00Z' }));
      await act(async () => {
        await result.current.performAction({ action: 'move', url: 'https://github.com/o/r/pull/1', target: 'auto' });
      });
      expect(result.current.lastUpdated).toBe(Date.parse('2025-06-02T00:00:00Z'));
    });

    it.each([undefined, 'not a date'])('claims no age when the payload says %s', async (lastUpdated) => {
      mockFetchOk(makeDashboardData({ lastUpdated }));
      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.lastUpdated).toBeNull();
    });
  });

  // ── Staleness signal + auto-refresh failure counter (#1446) ─────────────

  describe('staleness signal (#1446)', () => {
    it('threads X-Dashboard-Stale / X-Dashboard-Stale-Reason into stale state', async () => {
      const data = makeDashboardData();
      mockFetchOk(data, 'test-token', {
        'X-Dashboard-Stale': '1',
        'X-Dashboard-Stale-Reason': 'state-stale: gist refresh failed',
      });

      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));

      expect(result.current.stale).toBe(true);
      expect(result.current.staleReason).toBe('state-stale: gist refresh failed');
    });

    it('clears stale when a subsequent response carries no stale header', async () => {
      const data = makeDashboardData();
      mockFetchOk(data, 'test-token', {
        'X-Dashboard-Stale': '1',
        'X-Dashboard-Stale-Reason': 'state-stale: gist refresh failed',
      });

      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.stale).toBe(true));

      // Manual refresh succeeds without the header — the stale window ended.
      mockFetchOk(data);
      await act(async () => {
        await result.current.refresh();
      });

      expect(result.current.stale).toBe(false);
      expect(result.current.staleReason).toBe(null);
    });

    it('keeps stale set when a POST /api/refresh response carries the stale header (#1487)', async () => {
      // The #1487 fix makes the server set X-Dashboard-Stale on POST responses
      // too. Mount healthy, then a background-stale POST refresh: applyResult
      // must thread the POST's header into `stale`, not clear it because the
      // response happened to be a POST.
      const data = makeDashboardData();
      mockFetchOk(data); // mount GET /api/data — healthy

      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.stale).toBe(false);

      // Manual refresh succeeds (POST) but the gist is still stale.
      mockFetchOk(data, 'test-token', {
        'X-Dashboard-Stale': '1',
        'X-Dashboard-Stale-Reason': 'state-stale: gist pull failed: 503',
      });
      await act(async () => {
        await result.current.refresh();
      });

      expect(result.current.stale).toBe(true);
      expect(result.current.staleReason).toBe('state-stale: gist pull failed: 503');
    });
  });

  describe('auto-refresh failure counter (#1446)', () => {
    it('counts consecutive failures and stops probing at the threshold', async () => {
      const data = makeDashboardData();
      mockFetchOk(data); // mount GET /api/data
      mockFetchError(500, { error: 'token expired' }); // 5s auto-refresh
      mockFetchError(500, { error: 'token expired' }); // bounded retry

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));
      expect(result.current.autoRefreshFailures).toBe(0);

      await triggerAutoRefresh();
      await vi.waitFor(() => expect(result.current.autoRefreshFailures).toBe(1));
      // Failure stays non-blocking: no error, cached data preserved.
      expect(result.current.error).toBeNull();
      expect(result.current.data).toEqual(data);

      // The single bounded retry fires after 15s and also fails.
      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await vi.waitFor(() => expect(result.current.autoRefreshFailures).toBe(2));

      // At the threshold the hook stops probing — no further fetches.
      const callsAtThreshold = mockFetch.mock.calls.length;
      await act(async () => {
        vi.advanceTimersByTime(60_000);
      });
      expect(mockFetch.mock.calls.length).toBe(callsAtThreshold);
      warnSpy.mockRestore();
    });

    it('clears the counter when the retry succeeds', async () => {
      const data = makeDashboardData();
      mockFetchOk(data); // mount GET /api/data
      mockFetchError(500, { error: 'blip' }); // 5s auto-refresh fails
      mockFetchOk(data); // bounded retry succeeds

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));

      await triggerAutoRefresh();
      await vi.waitFor(() => expect(result.current.autoRefreshFailures).toBe(1));

      await act(async () => {
        vi.advanceTimersByTime(15_000);
      });
      await vi.waitFor(() => expect(result.current.autoRefreshFailures).toBe(0));
      warnSpy.mockRestore();
    });
  });

  // ── CSRF token (#1031) ────────────────────────────────────────

  describe('CSRF token handling', () => {
    // Real timers here — the auto-refresh cascade under fake timers consumed
    // mocks unpredictably and masked the actual behavior under test.
    beforeEach(() => {
      vi.useRealTimers();
    });

    it('attaches X-CSRF-Token from the last /api/data response to POST /api/action', async () => {
      const data = makeDashboardData();
      mockFetchOk(data, 'server-token-abc123');
      const updated = makeDashboardData({ shelvedPRUrls: ['https://github.com/o/r/pull/1'] });
      mockFetchOk(updated, 'server-token-abc123');

      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.performAction({
          action: 'move',
          url: 'https://github.com/o/r/pull/1',
          target: 'shelved',
        });
      });

      expect(mockFetch).toHaveBeenCalledWith(
        '/api/action',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'X-CSRF-Token': 'server-token-abc123' }),
        }),
      );
    });

    it('recovers from a stale token by re-priming via /api/data and retrying once', async () => {
      // Scenario: server restarted and minted a new CSRF token while the SPA
      // still had the old one cached. First POST returns 403 "CSRF token".
      // The hook re-fetches /api/data (picking up the new token) and retries
      // the POST, which now succeeds.
      const data = makeDashboardData();
      const updated = makeDashboardData({ shelvedPRUrls: ['https://github.com/o/r/pull/1'] });

      // Mock 1: mount GET /api/data → caches stale token
      mockFetchOk(data, 'stale-token');
      // Mock 2: first POST /api/action → 403 "CSRF token"
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 403,
        headers: new Headers(),
        json: () => Promise.resolve({ error: 'Missing or invalid CSRF token' }),
      });
      // Mock 3: re-prime GET /api/data → returns fresh token
      mockFetchOk(data, 'fresh-token');
      // Mock 4: retry POST /api/action → success
      mockFetchOk(updated, 'fresh-token');

      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.performAction({
          action: 'move',
          url: 'https://github.com/o/r/pull/1',
          target: 'shelved',
        });
      });

      const calls = mockFetch.mock.calls as Array<[string, RequestInit?]>;
      const actionPosts = calls.filter((c) => c[0] === '/api/action');
      expect(actionPosts).toHaveLength(2);

      const firstHeaders = actionPosts[0]![1]?.headers as Record<string, string> | undefined;
      expect(firstHeaders?.['X-CSRF-Token']).toBe('stale-token');
      const retryHeaders = actionPosts[1]![1]?.headers as Record<string, string> | undefined;
      expect(retryHeaders?.['X-CSRF-Token']).toBe('fresh-token');

      // Retry's response wins — data state reflects the successful POST.
      expect(result.current.data?.shelvedPRUrls).toEqual(['https://github.com/o/r/pull/1']);
      expect(result.current.error).toBe(null);
    });
  });

  // ── 409 concurrency conflict retry (#1397) ────────────────────────────

  describe('409 conflict handling', () => {
    // Real timers, same as the CSRF retry tests — the auto-refresh cascade
    // under fake timers consumed mocks unpredictably.
    beforeEach(() => {
      vi.useRealTimers();
    });

    const conflictBody = {
      error: 'Another process wrote state concurrently — retry the request',
      code: 'CONCURRENCY_ERROR',
      retryable: true,
    };

    function mockFetchConflict() {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 409,
        headers: new Headers(),
        json: () => Promise.resolve(conflictBody),
      });
    }

    it('recovers from a 409 by re-priming via /api/data and retrying the POST once', async () => {
      // Scenario: an external CLI write collided with the action server-side
      // (twice, since the server itself retries once). The hook re-fetches
      // /api/data to pick up the fresh state baseline and retries the POST,
      // which now succeeds.
      const data = makeDashboardData();
      const updated = makeDashboardData({ shelvedPRUrls: ['https://github.com/o/r/pull/1'] });

      // Mock 1: mount GET /api/data
      mockFetchOk(data);
      // Mock 2: first POST /api/action → 409 conflict
      mockFetchConflict();
      // Mock 3: re-prime GET /api/data
      mockFetchOk(data);
      // Mock 4: retry POST /api/action → success
      mockFetchOk(updated);

      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));

      await act(async () => {
        await result.current.performAction({
          action: 'move',
          url: 'https://github.com/o/r/pull/1',
          target: 'shelved',
        });
      });

      const calls = mockFetch.mock.calls as Array<[string, RequestInit?]>;
      const actionPosts = calls.filter((c) => c[0] === '/api/action');
      expect(actionPosts).toHaveLength(2);

      // Retry's response wins — data state reflects the successful POST.
      expect(result.current.data?.shelvedPRUrls).toEqual(['https://github.com/o/r/pull/1']);
      expect(result.current.error).toBe(null);
    });

    it('surfaces the conflict error when the retried POST 409s again', async () => {
      const data = makeDashboardData();

      // Mock 1: mount GET /api/data
      mockFetchOk(data);
      // Mock 2: first POST /api/action → 409
      mockFetchConflict();
      // Mock 3: re-prime GET /api/data
      mockFetchOk(data);
      // Mock 4: retry POST /api/action → 409 again (sustained contention)
      mockFetchConflict();
      // Mock 5: performAction's post-failure re-sync GET /api/data
      mockFetchOk(data);

      const { result } = renderHook(() => useDashboard());
      await vi.waitFor(() => expect(result.current.loading).toBe(false));

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      await expect(
        act(async () => {
          await result.current.performAction({
            action: 'move',
            url: 'https://github.com/o/r/pull/1',
            target: 'shelved',
          });
        }),
      ).rejects.toThrow(conflictBody.error);
      errorSpy.mockRestore();

      const calls = mockFetch.mock.calls as Array<[string, RequestInit?]>;
      const actionPosts = calls.filter((c) => c[0] === '/api/action');
      // Exactly one retry — no infinite loop on sustained contention.
      expect(actionPosts).toHaveLength(2);
    });
  });

  // ── #1050 runtime schema validation ───────────────────────────────────

  describe('schema validation (#1050)', () => {
    it('surfaces an error when /api/data returns a malformed shape (missing stats)', async () => {
      // Response is well-formed JSON but missing the required `stats` field —
      // previously would have committed to state and crashed at render time.
      const malformed = { ...makeDashboardData(), stats: undefined };
      mockFetch.mockResolvedValueOnce({
        ok: true,
        headers: new Headers(),
        json: () => Promise.resolve(malformed),
      });
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const { result } = renderHook(() => useDashboard());
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(result.current.data).toBe(null);
      expect(result.current.error).toMatch(/server response did not match expected shape/i);
      expect(consoleSpy).toHaveBeenCalledWith(
        expect.stringContaining('schema validation failed'),
        expect.any(String),
        expect.anything(),
      );
      consoleSpy.mockRestore();
    });

    it('rejects a null response as malformed', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        headers: new Headers(),
        json: () => Promise.resolve(null),
      });
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const { result } = renderHook(() => useDashboard());
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });

      expect(result.current.error).toMatch(/server response did not match expected shape/i);
      consoleSpy.mockRestore();
    });
  });
});
