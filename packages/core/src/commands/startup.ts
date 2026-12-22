/**
 * Startup command
 * Combines all pre-flight checks into a single CLI invocation:
 * auth check, setup check, daily fetch, dashboard launch, version detection, issue list detection.
 *
 * Replaces the ~100-line inline bash script in commands/oss.md with a single
 * `node cli.bundle.cjs startup --json` call, reducing UI noise in Claude Code.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { getStateManager, getGitHubTokenAsync, getCLIVersion, detectGitHubUsername } from '../core/index.js';
import { errorMessage } from '../core/errors.js';
import { warn } from '../core/logger.js';
import { type StartupOutput, type IssueListInfo } from '../formatters/json.js';
import { executeDailyCheck } from './daily.js';
import { launchDashboardServer, type LaunchResult } from './dashboard-lifecycle.js';
import { recordBrowserOpened } from './dashboard-process.js';
import { parseIssueList } from './parse-list.js';
import { detectIssueListPath, persistConfigPath, suggestIssueListPath } from './locate-issue-list.js';
import { getMachinePath, setMachinePath } from '../core/local-config.js';
import { overnightFreshness } from './overnight.js';
import { resolveDataDir } from '../core/paths.js';
import { countStaleData, type StaleDataCounts } from '../core/stale-data.js';
import { hasResetNotice } from '../core/state-notices.js';

/**
 * Count available and completed items in an issue list file.
 * Available items exclude any vetting status that moves an item out of the
 * actionable pool — strikethrough, `**Done**`, and sub-bullet markers like
 * `**Skip**`, `**Merged**`, `**Dropped**`, `**Closed**`, `**In Progress**`,
 * `**Waiting**`. Matches the parse-issue-list command's classification (#907).
 * Blocked items (`## Queued ...` sections, `**... blocked ...**` sub-bullets)
 * are counted separately in `blockedCount` (#1730).
 */
export function countIssueListItems(content: string): {
  availableCount: number;
  completedCount: number;
  blockedCount: number;
} {
  const { availableCount, completedCount, blockedCount } = parseIssueList(content);
  return { availableCount, completedCount, blockedCount };
}

/**
 * The skipped-issues file for a configured list: the configured path (a
 * relative one anchored to the list's directory), else `skipped-issues.md`
 * next to the list, saved for this machine when found.
 */
function detectSkippedIssuesPath(issueListPath: string): string | undefined {
  let skippedIssuesPath: string | undefined;

  // Check config first. A relative skippedIssuesPath is anchored to the issue
  // list's (now absolute) directory — a stable base — not CWD, and upgraded to
  // absolute in config so the skip list isn't silently dropped when /oss runs
  // from a different directory (#1577). Anchoring to the list dir (rather than
  // CWD) avoids baking in a coincidentally-named skipped-issues.md from an
  // unrelated working directory. A multi-segment relative that doesn't resolve
  // here safely falls through to the list-dir default probe below.
  try {
    const configuredSkipPath = getMachinePath('skippedIssuesPath', getStateManager().getState().config);
    if (configuredSkipPath) {
      const resolvedSkip = path.isAbsolute(configuredSkipPath)
        ? configuredSkipPath
        : path.resolve(path.dirname(issueListPath), configuredSkipPath);
      if (fs.existsSync(resolvedSkip)) {
        skippedIssuesPath = resolvedSkip;
        if (resolvedSkip !== configuredSkipPath) persistConfigPath('skippedIssuesPath', resolvedSkip);
      }
    }
  } catch (err) {
    // State access can fail on a degraded state file (corrupt JSON, EACCES).
    // Default-path probe below still runs; warn so the underlying cause is visible (#994).
    // Matches the sibling warn at line 64 for `issueListPath` read failures.
    warn('startup', `Could not read skippedIssuesPath from state: ${errorMessage(err)}`);
  }

  // Probe default path: same directory as issue list, named skipped-issues.md.
  // When found, also persist to state.config so downstream commands
  // (`skip-add`, `scout search`'s skip-list filter) read the same path
  // instead of silently no-opping with "No skipped-issues path configured"
  // (#1330). Without persistence, the auto-detect printed the path on
  // every startup but nothing else honored it — search would re-surface
  // already-skipped candidates round after round.
  if (!skippedIssuesPath) {
    const defaultSkipPath = path.join(path.dirname(issueListPath), 'skipped-issues.md');
    if (fs.existsSync(defaultSkipPath)) {
      skippedIssuesPath = defaultSkipPath;
      try {
        // Only write when no path is configured: re-running startup
        // shouldn't rewrite the value on every run if it is already there.
        // The write goes to this machine's local settings (#1950).
        const current = getMachinePath('skippedIssuesPath', getStateManager().getState().config);
        if (!current) {
          setMachinePath('skippedIssuesPath', defaultSkipPath, 'probe');
        }
      } catch (err) {
        // Persistence is best-effort — startup still surfaces the path
        // in its return value so the current run benefits, but the next
        // run won't. Log so the failure is debuggable.
        warn('startup', `Could not persist auto-detected skippedIssuesPath: ${errorMessage(err)}`);
      }
    }
  }

  return skippedIssuesPath;
}

/**
 * Detect the configured issue list file.
 * @param shouldSuggest - With no configured list, return a list found in
 *   the current directory as `source: 'auto-detected'` for the user to confirm
 *   (#1933). Only `/oss` startup asks; nothing about it is saved.
 * @returns Issue list info with path and item counts, or undefined if not found
 */
export function detectIssueList(shouldSuggest = false): IssueListInfo | undefined {
  // Path lookup lives in locate-issue-list.ts (#1463), shared with the daily merge-loop.
  const located = detectIssueListPath() ?? (shouldSuggest ? suggestIssueListPath() : undefined);
  if (!located) return undefined;
  const issueListPath = located.path;
  const source: IssueListInfo['source'] = located.source;

  // 4. Count available/completed items
  let availableCount = 0;
  let completedCount = 0;
  let blockedCount = 0;
  let readError: string | undefined;
  try {
    const content = fs.readFileSync(issueListPath, 'utf8');
    ({ availableCount, completedCount, blockedCount } = countIssueListItems(content));
  } catch (error) {
    // Surface the failure in the envelope (#1448): a 0/0 count from an
    // unreadable list is indistinguishable from a genuinely empty list, and
    // an agent seeing 0 available may trigger a redundant fresh search.
    readError = errorMessage(error);
    console.error(`[STARTUP] Failed to read issue list at ${issueListPath}:`, readError);
  }

  // 5. Detect skipped issues file. A suggested list is not confirmed yet
  // (#1933), so its directory is not searched for one.
  const skippedIssuesPath = source === 'configured' ? detectSkippedIssuesPath(issueListPath) : undefined;

  return {
    path: issueListPath,
    source,
    availableCount,
    completedCount,
    blockedCount,
    skippedIssuesPath,
    ...(readError !== undefined && { readError }),
  };
}

/**
 * Open a URL in the default system browser.
 * @param url - URL to open
 */
export function openInBrowser(url: string): void {
  let openCmd: string;
  let args: string[];
  switch (process.platform) {
    case 'darwin': {
      openCmd = 'open';
      args = [url];
      break;
    }
    case 'win32': {
      openCmd = 'cmd';
      args = ['/c', 'start', '', url];
      break;
    }
    default: {
      openCmd = 'xdg-open';
      args = [url];
      break;
    }
  }
  execFile(openCmd, args, (error) => {
    if (error) {
      console.error(`[STARTUP] Failed to open dashboard in browser: ${error.message}`);
    }
  });
}

/**
 * Trigger a data refresh on a running dashboard server.
 * Hits POST /api/refresh so the SPA picks up fresh data on its next poll.
 * Non-fatal: errors are logged but don't propagate (#830).
 */
const DEFAULT_REOPEN_THROTTLE_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Resolve the browser-reopen throttle window from `OSS_DASHBOARD_REOPEN_THROTTLE_MS`,
 * falling back to {@link DEFAULT_REOPEN_THROTTLE_MS}. A value of `0` disables the
 * throttle entirely, restoring the pre-#1339 behavior of always re-opening.
 */
function getReopenThrottleMs(): number {
  const raw = process.env.OSS_DASHBOARD_REOPEN_THROTTLE_MS;
  if (!raw) return DEFAULT_REOPEN_THROTTLE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_REOPEN_THROTTLE_MS;
}

/**
 * Decide whether `openInBrowser` should run. Throttles re-opens against an
 * already-running server's `lastBrowserOpenedAt` timestamp so back-to-back
 * `/oss` runs don't pile up duplicate tabs (#1339), while still re-surfacing
 * the dashboard for users who closed the tab and came back later (#1100).
 *
 * Fresh launches (`alreadyRunning === false`) always open; the new server has
 * no recorded open yet by definition.
 *
 * Set `OSS_NO_BROWSER=1` to skip opening unconditionally (e.g., headless / CI).
 */
function shouldOpenBrowser(spaResult: LaunchResult, throttleMs: number): boolean {
  if (process.env.OSS_NO_BROWSER === '1') return false;
  if (!spaResult.alreadyRunning) return true;
  if (throttleMs === 0) return true;
  const last = spaResult.lastBrowserOpenedAt;
  if (!last) return true;
  const lastMs = Date.parse(last);
  if (!Number.isFinite(lastMs)) return true;
  const elapsed = Date.now() - lastMs;
  if (elapsed < 0) return true; // clock skew or future timestamp; treat as stale
  return elapsed >= throttleMs;
}

/**
 * Returns `refresh-started` for a 202 (the server refreshes in the background
 * and has not finished), `refreshed` for a completed refresh, null on failure.
 */
async function triggerDashboardRefresh(port: number): Promise<'refreshed' | 'refresh-started' | null> {
  try {
    const base = `http://127.0.0.1:${port}`;
    // POST /api/refresh is CSRF-gated and the token is only issued on the
    // X-CSRF-Token header of GET /api/data, so prime it first.
    const prime = await fetch(`${base}/api/data`, { signal: AbortSignal.timeout(5000) });
    const csrfToken = prime.headers.get('x-csrf-token');
    await prime.text().catch(() => {});
    if (!prime.ok || !csrfToken) {
      console.error(`[STARTUP] Dashboard refresh returned ${prime.status}: no CSRF token from /api/data`);
      return null;
    }
    const res = await fetch(`${base}/api/refresh`, {
      method: 'POST',
      // Ask for a 202 and a background refresh: the full GitHub fetch outlives
      // this timeout, which used to log a failure for a refresh that then
      // completed (#1927).
      headers: { Origin: `http://oss.localhost:${port}`, 'X-CSRF-Token': csrfToken, Prefer: 'respond-async' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.error(`[STARTUP] Dashboard refresh returned ${res.status}: ${body}`);
      return null;
    }
    await res.text().catch(() => {});
    return res.status === 202 ? 'refresh-started' : 'refreshed';
  } catch (error) {
    console.error(`[STARTUP] Could not trigger dashboard refresh: ${errorMessage(error)}`);
    return null;
  }
}

/**
 * Stale-data counts for the `/oss` summary (#2049), from directory listings
 * only (no Git in the worktrees). Any error leaves the field out: this must
 * never fail startup.
 */
export function staleDataForStartup(): StaleDataCounts | undefined {
  try {
    return countStaleData(resolveDataDir());
  } catch (err) {
    warn('startup', `Could not count stale data: ${errorMessage(err)}`);
    return undefined;
  }
}

/**
 * Run startup checks and return structured output.
 * Returns StartupOutput with one of three shapes:
 * 1. Setup incomplete: `{ version, setupComplete: false }`
 * 2. Auth failure: `{ version, setupComplete: true, authError: "..." }`
 * 3. Success: `{ version, setupComplete: true, daily, dashboardUrl?, issueList? }`
 *
 * @returns Startup output with auth/setup status and daily digest
 * @throws {Error} If the daily check fails (auth or network errors propagate)
 */
export async function runStartup(): Promise<StartupOutput> {
  const version = getCLIVersion();
  const stateManager = getStateManager();

  // 1. Check setup — auto-detect if incomplete
  let autoDetected = false;
  if (!stateManager.isSetupComplete()) {
    // Blank because the user's state was lost or cannot be read, not because
    // they are new (#2183): defaults saved now would bury what is recoverable.
    // The envelope's stateNotices or gistInitWarning says what happened. A
    // command that saved since the loss leaves only the notice to tell by.
    const isLost = stateManager.getLoadRecovery()?.source === 'fresh' || hasResetNotice();
    if (isLost || stateManager.isMissingLocalCopy()) {
      return { version, setupComplete: false };
    }
    const detectedUsername = await detectGitHubUsername();
    if (detectedUsername) {
      try {
        stateManager.initializeWithDefaults(detectedUsername);
        autoDetected = true;
      } catch (err) {
        console.error(
          `[STARTUP] Auto-detected username "${detectedUsername}" but failed to save config:`,
          errorMessage(err),
        );
        return { version, setupComplete: false };
      }
    } else {
      return { version, setupComplete: false };
    }
  }

  // 2. Check auth — use the async variant so the `gh auth token` CLI fallback
  // fires for users who ran `gh auth login` but never exported $GITHUB_TOKEN.
  // The sync `getGitHubToken()` reads only the env var, matching the `preAction`
  // token check that the CLI's `localOnly: true` flag on `startup` deliberately
  // skips — the mismatch produced a spurious `authError` for valid users.
  const token = await getGitHubTokenAsync();
  if (!token) {
    return {
      version,
      setupComplete: true,
      authError:
        'GitHub authentication required. Install GitHub CLI (https://cli.github.com/) and run "gh auth login", or set GITHUB_TOKEN.',
    };
  }

  // 3. Run daily check
  const daily = await executeDailyCheck(token);

  // 4. Launch interactive SPA dashboard.
  //
  // Launched unconditionally once setup and auth pass. A prior heuristic skipped
  // launch whenever `totalActivePRs === 0`, assuming that meant a genuine first
  // run and deferring to the CLI's welcome flow. That gate also swallowed the
  // dashboard in three legitimate cases: a misconfigured/stale `githubUsername`
  // (Search API returns zero), transient GitHub API flakes (state still holds
  // merged PRs but the live count is zero), and users genuinely between PRs.
  // The dashboard's own empty-state UI renders "no PRs" cleanly, so always
  // surfacing it is the right default.
  let dashboardUrl: string | undefined;
  let dashboardStatus: 'opened' | 'refreshed' | 'refresh-started' | 'running' | undefined;
  let dashboardError: string | undefined;

  try {
    const spaResult = await launchDashboardServer();
    if (spaResult) {
      dashboardUrl = spaResult.url;
      if (spaResult.alreadyRunning) {
        dashboardStatus = (await triggerDashboardRefresh(spaResult.port)) ?? 'running';
      } else {
        dashboardStatus = 'opened';
      }
      // Throttle re-opens against the running server's last-opened timestamp
      // so back-to-back /oss runs don't pile up duplicate tabs (#1339), while
      // still re-surfacing the dashboard for users who closed the tab and
      // came back later (#1100). `OSS_NO_BROWSER=1` skips entirely;
      // `OSS_DASHBOARD_REOPEN_THROTTLE_MS=0` restores always-open behavior.
      if (shouldOpenBrowser(spaResult, getReopenThrottleMs())) {
        openInBrowser(spaResult.url);
        recordBrowserOpened(spaResult.port);
      }
    } else {
      dashboardError = 'Dashboard SPA assets not found. Build with: cd packages/dashboard && pnpm run build';
      console.error(`[STARTUP] ${dashboardError}`);
    }
  } catch (error) {
    dashboardError = `SPA dashboard launch failed: ${errorMessage(error)}`;
    console.error(`[STARTUP] ${dashboardError}`);
  }

  // Append dashboard status to brief summary
  if (dashboardStatus === 'opened') {
    daily.briefSummary += ' | Dashboard opened in browser';
  } else if (dashboardStatus === 'refreshed') {
    daily.briefSummary += ' | Dashboard refreshed';
  } else if (dashboardStatus === 'refresh-started') {
    daily.briefSummary += ' | Dashboard refresh started';
  } else if (dashboardStatus === 'running') {
    daily.briefSummary += ' | Dashboard running';
  }

  // 5. Detect issue list
  const issueList = detectIssueList(true);

  // 6. Pass through dashboard-build status set by the workflow shell (#1293).
  // The workflow runs the SPA build BEFORE invoking startup, so the status
  // arrives here via env vars rather than being something runStartup itself
  // computes. Validate the env value so a malformed export can't sneak an
  // arbitrary string into a typed enum.
  const rawBuildStatus = process.env.OSS_DASHBOARD_BUILD_STATUS;
  const dashboardBuildStatus: StartupOutput['dashboardBuildStatus'] =
    rawBuildStatus === 'fresh' ||
    rawBuildStatus === 'rebuilt' ||
    rawBuildStatus === 'failed' ||
    rawBuildStatus === 'missing-pnpm'
      ? rawBuildStatus
      : undefined;
  const rawBuildErrorTail = process.env.OSS_DASHBOARD_BUILD_ERROR_TAIL;
  const dashboardBuildErrorTail =
    (dashboardBuildStatus === 'failed' || dashboardBuildStatus === 'missing-pnpm') && rawBuildErrorTail
      ? rawBuildErrorTail
      : undefined;

  return {
    version,
    setupComplete: true,
    autoDetected,
    daily,
    dashboardUrl,
    dashboardError,
    dashboardBuildStatus,
    dashboardBuildErrorTail,
    issueList,
    // State is already loaded and schema-parsed by this point (getStateManager
    // above), so this is an in-memory read that cannot fail (#1574).
    overnight: overnightFreshness(),
    staleData: staleDataForStartup(),
  };
}
