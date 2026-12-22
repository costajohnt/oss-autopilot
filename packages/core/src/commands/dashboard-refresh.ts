/**
 * The dashboard server's GitHub refresh (#2149, #2150).
 *
 * Startup, `Prefer: respond-async` and the page's own refresh all run the one
 * sequence in DashboardRefresher, so they share a single fetch and cannot
 * drift apart. Nothing here touches req/res.
 */

import { getGitHubToken, refetchGitHubToken } from '../core/index.js';
import { errorMessage, getHttpStatusCode, isRateLimitOrAuthError } from '../core/errors.js';
import { warn } from '../core/logger.js';
import type { DashboardCache } from './dashboard-cache.js';
import { fetchDashboardData, type DashboardFetchResult } from './dashboard-data.js';
import type { GistSyncCoordinator } from './dashboard-gist-sync.js';

const MODULE = 'dashboard-server';

/** The token this long-lived server uses, replaceable when GitHub rejects it. */
export class DashboardToken {
  constructor(private startupToken: string | null) {}

  current(): string | null {
    return this.startupToken || getGitHubToken();
  }

  /** Drop the current token and ask the `gh` CLI for the one it has now. */
  renew(): Promise<string | null> {
    this.startupToken = null;
    return refetchGitHubToken();
  }
}

// gh refuses to store a login while GITHUB_TOKEN is set.
const LOGIN_HINT = 'Run `gh auth login` (unset GITHUB_TOKEN first if you use it), then refresh.';

/** No token anywhere, so nothing was fetched. */
class MissingTokenError extends Error {
  constructor() {
    super(`No GitHub token available. ${LOGIN_HINT}`);
    this.name = 'MissingTokenError';
  }
}

export interface RefreshRefusal {
  status: number;
  code: 'AUTH_REQUIRED' | 'RATE_LIMITED';
  message: string;
}

/** What to tell the page when auth or a rate limit stopped the refresh; null for any other failure. */
export function describeRefreshRefusal(error: unknown): RefreshRefusal | null {
  if (error instanceof MissingTokenError) {
    return { status: 401, code: 'AUTH_REQUIRED', message: error.message };
  }
  if (!isRateLimitOrAuthError(error)) return null;
  if (getHttpStatusCode(error) === 401) {
    return { status: 401, code: 'AUTH_REQUIRED', message: `GitHub rejected the token. ${LOGIN_HINT}` };
  }
  const message = 'GitHub rate limit reached. It can take up to an hour to reset; refresh again then.';
  return { message, status: 503, code: 'RATE_LIMITED' };
}

interface RefresherDeps {
  cache: DashboardCache;
  gistSync: GistSyncCoordinator;
  token: DashboardToken;
  /** Pick up state other processes wrote, before fetching; sets `cache.needsRebuild` when it changed. */
  reloadState: () => Promise<void>;
}

/** How recent a refresh must be for the page's automatic one to skip GitHub. */
const RECENT_REFRESH_MS = 60_000;

export class DashboardRefresher {
  private inFlight: Promise<void> | null = null;
  private lastSuccessAt: number | null = null;

  constructor(private readonly deps: RefresherDeps) {}

  /** One refresh from start to finish, leaving its outcome for later /api/data responses. */
  private async refreshOnce(): Promise<void> {
    const { cache } = this.deps;
    try {
      await this.refresh();
      cache.lastRefreshError = null;
      this.lastSuccessAt = Date.now();
    } catch (error) {
      cache.lastRefreshError = describeRefreshRefusal(error)?.message ?? errorMessage(error);
      throw error;
    } finally {
      this.inFlight = null;
    }
  }

  private async refresh(): Promise<void> {
    const { cache, gistSync, reloadState } = this.deps;
    // Clear PRE-EXISTING loss notices before the reload: by now they have
    // been visible across the degraded window. Order matters — this
    // refresh's own reloadState may RECOVER and produce a fresh notice,
    // which must survive into the rebuild below, not be wiped 10 lines
    // after its creation (#1433 pass-2).
    gistSync.clearRecoveryLossNotices();
    // Rebuild now: no later request sees this change again, so if the fetch
    // fails the page would stay on the old payload.
    await reloadState();
    if (cache.needsRebuild) cache.rebuild(gistSync.stateManager.getState());
    warn(MODULE, 'Refreshing dashboard data from GitHub...');
    const result = await this.fetchWithRenewal();
    cache.adoptFetchResult(result);
    cache.rebuild(gistSync.stateManager.getState(), result.allMergedPRs, result.allClosedPRs);
    if (!gistSync.stateManager.isGistMode()) return;
    // The fetch saved to the local cache only, and nothing may ask for data
    // again before this server stops. The page can already load what it
    // found; the second rebuild is for the warnings this push sets or clears.
    await gistSync.flushPendingGistSync();
    cache.rebuild(gistSync.stateManager.getState());
  }

  /** Fetch, and once more with a renewed token when GitHub answers 401 (#2150). */
  private async fetchWithRenewal(): Promise<DashboardFetchResult> {
    const { token, gistSync } = this.deps;
    // No token at all: `gh auth login` may have run since the last look.
    const current = token.current() ?? (await token.renew());
    if (!current) throw new MissingTokenError();
    try {
      return await fetchDashboardData(current);
    } catch (error) {
      if (getHttpStatusCode(error) !== 401) throw error;
      warn(MODULE, 'GitHub rejected the token; asking the gh CLI for its current one');
      const renewed = await token.renew();
      if (!renewed || renewed === current) throw error;
      // Before the fetch: what it finds is saved on top of the state the Gist holds now.
      await gistSync.adoptRenewedToken(renewed);
      return fetchDashboardData(renewed);
    }
  }

  /**
   * Whether this server refreshed from GitHub within the last minute. The
   * page asks for a refresh by itself shortly after it loads, and cannot know
   * that the one from startup has just finished. The digest's age would not
   * tell: a `daily` moments ago makes it new, without the issue
   * conversations only a refresh loads.
   */
  hasRefreshedRecently(): boolean {
    return this.lastSuccessAt !== null && Date.now() - this.lastSuccessAt < RECENT_REFRESH_MS;
  }

  /** Refresh from GitHub, or join the refresh already running. Rejects when it fails. */
  run(): Promise<void> {
    this.inFlight ??= this.refreshOnce();
    return this.inFlight;
  }

  /** Run a refresh nobody awaits; a failure surfaces as staleness on /api/data (#1205). */
  async runInBackground(): Promise<void> {
    try {
      await this.run();
    } catch (error) {
      warn(MODULE, `Background data refresh failed (serving cached data): ${errorMessage(error)}`);
    }
  }
}
