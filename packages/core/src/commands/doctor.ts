/**
 * Doctor command — a real system-health audit.
 *
 * Runs independent checks against the local environment and reports an
 * aggregate `DoctorOutput` so users can diagnose common failure modes
 * (missing token, unauthenticated gh CLI, stale bundle, corrupted state,
 * unresolvable scout dependency, low rate-limit budget) in one go.
 *
 * Each `check*` function is exported individually so tests can mock its
 * external dependencies in isolation.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { getGitHubTokenAsync, getOctokit, getStatePath, renderUnknownModeWarning } from '../core/index.js';
import { AgentStateSchema } from '../core/state-schema.js';
import { isDamagedLeftover } from '../core/state.js';
import { assertNotNewerVersion, migrateState } from '../core/state-persistence.js';
import { NewerStateVersionError, errorMessage, getHttpStatusCode, isRateLimitError } from '../core/errors.js';
import { getGistIdPath, getStateCachePath, resolveDataDir } from '../core/paths.js';
import { countStaleData, type StaleDataCounts } from '../core/stale-data.js';
import { LAUNCHD_LABEL, isScheduleCurrent } from './overnight.js';

const execFileAsync = promisify(execFile);

export type DoctorCheckStatus = 'ok' | 'warning' | 'error';

export interface DoctorCheck {
  name: string;
  status: DoctorCheckStatus;
  message: string;
  remediation?: string;
}

export interface DoctorOutput {
  checks: DoctorCheck[];
  summary: { ok: number; warnings: number; errors: number };
}

const GH_CMD_TIMEOUT_MS = 3000;

// ── Individual checks ───────────────────────────────────────────────────

/** Extract a Node errno-style code from an unknown thrown value. */
function errCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

export async function checkGhCli(): Promise<DoctorCheck> {
  try {
    const { stdout } = await execFileAsync('gh', ['--version'], { timeout: GH_CMD_TIMEOUT_MS });
    const versionLine = stdout.split('\n', 1)[0]?.trim() || 'gh present';
    return { name: 'gh CLI installed', status: 'ok', message: versionLine };
  } catch (err) {
    // Distinguish "not on PATH" (ENOENT) from "present but broken" (anything
    // else — spawn errors, timeouts, permission denied, non-zero exit). Telling
    // users to "install gh" when gh is already installed is actively misleading.
    const code = errCode(err);
    if (code === 'ENOENT') {
      return {
        name: 'gh CLI installed',
        status: 'warning',
        message: 'gh CLI not found on PATH',
        remediation: 'Install the GitHub CLI from https://cli.github.com/',
      };
    }
    return {
      name: 'gh CLI installed',
      status: 'warning',
      message: `gh CLI present but failed to run: ${errorMessage(err)}`,
      remediation:
        'Check that `gh --version` works in your shell; a timeout or permission error may indicate a broken install',
    };
  }
}

export async function checkGhAuth(): Promise<DoctorCheck> {
  try {
    await execFileAsync('gh', ['auth', 'status'], { timeout: GH_CMD_TIMEOUT_MS });
    return { name: 'gh CLI authenticated', status: 'ok', message: 'Signed in to github.com' };
  } catch (err) {
    // `gh auth status` also exits non-zero on network/proxy failures and TLS
    // issues reaching github.com — not only when the user isn't logged in.
    // Mentioning both paths in the remediation avoids misleading users whose
    // problem is connectivity, not auth.
    return {
      name: 'gh CLI authenticated',
      status: 'warning',
      message: `gh auth status failed: ${errorMessage(err)}`,
      remediation:
        'Run `gh auth login` to authenticate, or check network/proxy connectivity if the error looks network-related',
    };
  }
}

export async function checkGitHubToken(preloadedToken?: string | null): Promise<DoctorCheck> {
  const token = preloadedToken === undefined ? await getGitHubTokenAsync() : preloadedToken;
  if (!token) {
    return {
      name: 'GitHub token resolvable',
      status: 'warning',
      message: 'No GitHub token available via $GITHUB_TOKEN or `gh auth token`',
      remediation: 'Set $GITHUB_TOKEN or run `gh auth login`',
    };
  }
  try {
    const octokit = getOctokit(token);
    const { data } = await octokit.users.getAuthenticated();
    return {
      name: 'GitHub token resolvable',
      status: 'ok',
      message: `Authenticated as @${data.login}`,
    };
  } catch (err) {
    return {
      name: 'GitHub token resolvable',
      status: 'error',
      message: `Token present but API auth failed: ${errorMessage(err)}`,
      remediation: 'Token may be expired or revoked — run `gh auth refresh` or set a fresh $GITHUB_TOKEN',
    };
  }
}

/**
 * Locate `packages/core/dist/cli.bundle.cjs` across the two runtime contexts
 * this code can run in:
 *
 *   - Dev (tsx): `__dirname` = `.../packages/core/src/commands`, bundle sits
 *     two levels up in `../../dist/cli.bundle.cjs`.
 *   - Bundled (cjs): `__dirname` = `.../packages/core/dist`, bundle sits at
 *     `./cli.bundle.cjs` in that same directory.
 */
function resolveBundlePaths(): { bundlePath: string; sourcePath: string } {
  const devBundle = path.resolve(__dirname, '../../dist/cli.bundle.cjs');
  const coDirBundle = path.resolve(__dirname, 'cli.bundle.cjs');
  const devSource = path.resolve(__dirname, '../cli.ts');
  const coDirSource = path.resolve(__dirname, '../src/cli.ts');

  // Prefer whichever resolves an existing file; fall back to dev paths so the
  // "missing" branches in checkBundleUpToDate still have a sensible path to
  // report.
  const bundlePath = [devBundle, coDirBundle].find((p) => fs.existsSync(p)) ?? devBundle;
  const sourcePath = [devSource, coDirSource].find((p) => fs.existsSync(p)) ?? devSource;
  return { bundlePath, sourcePath };
}

/**
 * Remediation text depends on the install layout. A source checkout (cli.ts
 * present) rebuilds from pnpm-lock.yaml only (#1935). A prebuilt install (the
 * plugin's marketplace tree, or the npm package) has nothing to build from.
 */
const SOURCE_CHECKOUT_REBUILD =
  'From the repo root run `pnpm install --frozen-lockfile --ignore-scripts && pnpm --filter @oss-autopilot/core run bundle`';
const PREBUILT_REINSTALL = 'Update or reinstall the oss-autopilot plugin (or the @oss-autopilot/core package)';

/**
 * Try `fs.statSync`; if the file is merely missing (ENOENT), return null.
 * For other fs errors (EACCES, ELOOP, ENOTDIR, …) surface the error so the
 * caller can report it instead of misdiagnosing it as "file missing."
 */
function tryStat(p: string): { stat: fs.Stats | null; error?: NodeJS.ErrnoException } {
  try {
    return { stat: fs.statSync(p) };
  } catch (err) {
    if (errCode(err) === 'ENOENT') return { stat: null };
    return { stat: null, error: err as NodeJS.ErrnoException };
  }
}

/**
 * Bundle-freshness check only fires when the *source* file is present — that's
 * the dev-repo workflow. npm consumers install the pre-built bundle with no
 * source, so we just confirm the bundle exists.
 */
export function checkBundleUpToDate(options?: { bundlePath?: string; sourcePath?: string }): DoctorCheck {
  const resolved = resolveBundlePaths();
  const bundlePath = options?.bundlePath ?? resolved.bundlePath;
  const sourcePath = options?.sourcePath ?? resolved.sourcePath;

  const bundleResult = tryStat(bundlePath);
  const sourceResult = tryStat(sourcePath);

  if (bundleResult.error || sourceResult.error) {
    const err = bundleResult.error ?? sourceResult.error!;
    return {
      name: 'CLI bundle',
      status: 'error',
      message: `Bundle freshness check failed: ${errorMessage(err)}`,
      remediation: 'Check filesystem permissions on packages/core/dist/',
    };
  }
  const bundleStat = bundleResult.stat;
  const sourceStat = sourceResult.stat;

  if (!bundleStat && !sourceStat) {
    return {
      name: 'CLI bundle',
      status: 'warning',
      message: 'Neither cli.ts nor cli.bundle.cjs could be located',
      remediation: `${PREBUILT_REINSTALL}, or check your install location`,
    };
  }
  if (!bundleStat) {
    return {
      name: 'CLI bundle',
      status: 'warning',
      message: 'dist/cli.bundle.cjs not built yet',
      remediation: SOURCE_CHECKOUT_REBUILD,
    };
  }
  if (sourceStat && sourceStat.mtimeMs > bundleStat.mtimeMs) {
    return {
      name: 'CLI bundle',
      status: 'warning',
      message: 'Source files are newer than dist/cli.bundle.cjs',
      remediation: SOURCE_CHECKOUT_REBUILD,
    };
  }
  return { name: 'CLI bundle', status: 'ok', message: 'Bundle present and up-to-date' };
}

export function checkStateFile(options?: { statePathOverride?: string }): DoctorCheck {
  const statePath = options?.statePathOverride ?? getStatePath();
  if (!fs.existsSync(statePath)) {
    const isGistMachine = fs.existsSync(getGistIdPath()) || fs.existsSync(getStateCachePath());
    return {
      name: 'state.json valid',
      status: 'ok',
      message: isGistMachine
        ? 'No state.json: this machine keeps its state in a Gist (see Gist sync)'
        : 'No state.json yet (first run — nothing to validate)',
    };
  }
  try {
    if (options?.statePathOverride === undefined && isDamagedLeftover()) {
      return {
        name: 'state.json valid',
        status: 'warning',
        message: 'state.json is damaged and not used: this machine keeps its state in a Gist (see Gist sync)',
        remediation:
          'The next command that syncs moves the file aside and says whether anything was lost. Do not restore a backup: it would bring back older state',
      };
    }
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    assertNotNewerVersion(parsed, 'state file');
    const version = typeof parsed?.version === 'number' ? parsed.version : '?';
    // An older version is upgraded by the next command, so judge it as upgraded (#2179).
    const result = AgentStateSchema.safeParse(migrateState(parsed));
    if (!result.success) {
      const snippet = result.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ');
      return {
        name: 'state.json valid',
        status: 'error',
        message: `state.json failed schema validation — ${snippet}`,
        remediation: 'Restore from a backup in `~/.oss-autopilot/backups/` or re-run `oss-autopilot init`',
      };
    }
    return { name: 'state.json valid', status: 'ok', message: `state v${version} parses and validates` };
  } catch (err) {
    if (err instanceof NewerStateVersionError) {
      return {
        name: 'state.json valid',
        status: 'error',
        message: errorMessage(err),
        remediation: 'Update oss-autopilot. Do not restore a backup: it would replace newer data with older data',
      };
    }
    return {
      name: 'state.json valid',
      status: 'error',
      message: `Failed to read/parse state.json: ${errorMessage(err)}`,
      remediation: 'Restore from a backup in `~/.oss-autopilot/backups/`',
    };
  }
}

const GIST_SYNC = 'Gist sync';

/** `config.persistence` as stored in `file`, or why there is none to read. */
function storedMode(file: string): { mode: string } | 'missing' | 'unreadable' {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { config?: { persistence?: unknown } } | null;
    const mode = parsed?.config?.persistence;
    return { mode: typeof mode === 'string' ? mode : 'local' };
  } catch (err) {
    return errCode(err) === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

/** The mode commands run in: `state.json` decides, else the files only Gist mode writes. */
function effectiveMode(cache: ReturnType<typeof storedMode>, hasGistId: boolean): string {
  const local = storedMode(getStatePath());
  if (typeof local === 'object') return local.mode;
  if (typeof cache === 'object') return hasGistId && cache.mode === 'local' ? 'gist' : cache.mode;
  return cache === 'unreadable' || hasGistId ? 'gist' : 'local';
}

/** Whether `token` can use Gists and the saved Gist still exists; null when both hold. */
async function probeGist(token: string, gistId: string): Promise<Omit<DoctorCheck, 'name'> | null> {
  const { gists } = getOctokit(token);
  try {
    await gists.list({ per_page: 1 });
    if (gistId) await gists.get({ gist_id: gistId });
    return null;
  } catch (err) {
    const status = getHttpStatusCode(err);
    if (!isRateLimitError(err) && (status === 401 || status === 403)) {
      return {
        status: 'error',
        message: `The GitHub token cannot use Gists (HTTP ${status}); changes are saved on this machine only`,
        remediation: 'Run `gh auth refresh -s gist`, or set a $GITHUB_TOKEN with the gist scope',
      };
    }
    if (status === 404) {
      return {
        status: 'warning',
        message: 'The saved state Gist no longer exists',
        remediation: "The next command that syncs creates a new one from this machine's local copy",
      };
    }
    const reason = gistId ? errorMessage(err).replaceAll(gistId, '<gist id>') : errorMessage(err);
    return { status: 'warning', message: `Could not reach the state Gist: ${reason}` };
  }
}

/**
 * Gist sync health (#2159): the mode, the offline copy and the token's gist
 * access. Never names the Gist: its ID opens a secret Gist to anyone, and
 * doctor output is pasted into bug reports.
 */
export async function checkGistSync(token: string | null): Promise<DoctorCheck> {
  const name = GIST_SYNC;
  const gistId = fs.existsSync(getGistIdPath()) ? fs.readFileSync(getGistIdPath(), 'utf8').trim() : '';
  const cache = storedMode(getStateCachePath());
  const mode = effectiveMode(cache, gistId !== '');
  if (mode === 'local' && gistId) {
    return {
      name,
      status: 'warning',
      message: 'State is local-only, but this machine is still linked to a state Gist (`state --show` names it)',
      remediation:
        'To sync again run `setup --set persistence=gist`; to stay local run `state --unlink`, which removes the link',
    };
  }
  if (mode === 'local') return { name, status: 'ok', message: 'Off: state is kept on this machine only' };
  if (mode !== 'gist') return { name, status: 'warning', message: renderUnknownModeWarning(mode) };
  if (!token) {
    return {
      name,
      status: 'warning',
      message: 'On, but no GitHub token is available: changes are saved on this machine only',
      remediation: 'Set $GITHUB_TOKEN or run `gh auth login`',
    };
  }
  const problem = await probeGist(token, gistId);
  if (problem) return { name, ...problem };
  if (typeof cache !== 'object') {
    return {
      name,
      status: 'warning',
      message: `On, but the offline copy (state-cache.json) is ${cache}`,
      remediation: 'Run any command that syncs, e.g. `status`, to write it again from the Gist',
    };
  }
  return {
    name,
    status: 'ok',
    message: gistId ? 'On (`state --show` names the Gist)' : 'On; the Gist is linked on the next sync',
  };
}

/**
 * Dynamic import of `@oss-scout/core`. Extracted so tests can inject a throwing
 * stub without mocking the module registry.
 */
export type ScoutImporter = () => Promise<unknown>;
const defaultScoutImporter: ScoutImporter = () => import('@oss-scout/core');

export async function checkScoutResolvable(
  importer: ScoutImporter = defaultScoutImporter,
  options?: { sourceCheckout?: boolean },
): Promise<DoctorCheck> {
  // The scout package is ESM-exports-only, so `require.resolve` fails even
  // when it's installed. `import()` goes through the ESM resolver, which
  // honors `exports` maps correctly. Dynamic import only loads the package
  // on demand (not at doctor module load) and is cheap — no auth side effects.
  try {
    await importer();
    return { name: '@oss-scout/core resolvable', status: 'ok', message: 'Found on module path' };
  } catch (err) {
    // Three outcomes we want to distinguish:
    //   - "Package simply isn't installed" (missing from node_modules)
    //   - "Package is present but the install is corrupt" (bad exports map,
    //     unparseable source, missing internal file) — reinstall is the fix
    //   - "Package loaded but threw during init" — this is a scout bug
    const code = errCode(err);
    const isNotFound = code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND';
    const isCorruptInstall =
      code === 'ERR_PACKAGE_PATH_NOT_EXPORTED' ||
      code === 'ERR_PACKAGE_IMPORT_NOT_DEFINED' ||
      code === 'ERR_INVALID_PACKAGE_CONFIG' ||
      err instanceof SyntaxError;
    const reinstallRequired = isNotFound || isCorruptInstall;
    const isSourceCheckout = options?.sourceCheckout ?? fs.existsSync(resolveBundlePaths().sourcePath);
    const reinstallHint = isSourceCheckout
      ? 'Reinstall dependencies from the lockfile: `pnpm install --frozen-lockfile`'
      : PREBUILT_REINSTALL;
    return {
      name: '@oss-scout/core resolvable',
      status: 'error',
      message: reinstallRequired
        ? `@oss-scout/core cannot be loaded (install issue): ${errorMessage(err)}`
        : `@oss-scout/core failed to load: ${errorMessage(err)}`,
      remediation: reinstallRequired
        ? reinstallHint
        : 'Scout loaded but threw during initialization — report this as a bug in oss-scout with the error above',
    };
  }
}

export async function checkGitHubRateLimit(preloadedToken?: string | null): Promise<DoctorCheck> {
  const token = preloadedToken === undefined ? await getGitHubTokenAsync() : preloadedToken;
  if (!token) {
    return {
      name: 'GitHub rate limit',
      status: 'warning',
      message: 'Cannot check — no token available',
      remediation: 'Set $GITHUB_TOKEN or run `gh auth login` to enable API-backed checks',
    };
  }
  try {
    const octokit = getOctokit(token);
    const { data } = await octokit.rateLimit.get();
    const core = data.resources.core;
    const resetAt = new Date(core.reset * 1000).toISOString();
    if (core.remaining < 100) {
      return {
        name: 'GitHub rate limit',
        status: 'warning',
        message: `Only ${core.remaining}/${core.limit} core requests remaining (resets at ${resetAt})`,
        remediation: 'Wait for the window to reset or use a token with a higher limit',
      };
    }
    return {
      name: 'GitHub rate limit',
      status: 'ok',
      message: `${core.remaining}/${core.limit} core requests remaining`,
    };
  } catch (err) {
    return {
      name: 'GitHub rate limit',
      status: 'error',
      message: `Failed to check rate limit: ${errorMessage(err)}`,
    };
  }
}

/**
 * Stale data under the data directory (#1956): counts only, from the file
 * system; no Git runs here. Which worktrees are safe to remove, and why the
 * others are kept, is what `cleanup` reports.
 */
export function checkStaleData(dataDir: string = resolveDataDir()): DoctorCheck {
  const name = 'Stale data';
  let counts: StaleDataCounts;
  try {
    counts = countStaleData(dataDir);
  } catch (err) {
    return { name, status: 'warning', message: `Could not read ${dataDir}: ${errorMessage(err)}` };
  }
  const message = `${counts.worktrees} overnight worktree(s); ${counts.rejected} rejected state copy(ies) past retention`;
  if (counts.rejected === 0) return { name, message, status: 'ok' };
  return {
    name,
    message,
    status: 'warning',
    remediation:
      'They are pruned at the next overnight run; `oss-autopilot cleanup` (a dry run) lists them and the worktrees',
  };
}

/**
 * The overnight launchd job carries the tool rules and environment of the
 * version that installed it (#1937): an upgrade that tightens them changes
 * nothing for a schedule already on disk until it is installed again.
 */
export function checkOvernightSchedule(
  plistPath: string = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
): DoctorCheck {
  const name = 'Overnight schedule';
  if (!fs.existsSync(plistPath)) {
    return { name, status: 'ok', message: 'No launchd schedule found (systemd and cron jobs are not checked)' };
  }
  if (isScheduleCurrent(fs.readFileSync(plistPath, 'utf8'))) {
    return { name, status: 'ok', message: 'Installed schedule matches this version' };
  }
  return {
    name,
    status: 'warning',
    message: `${plistPath} was written by another version: its permission flags, tool rules or environment differ from the current ones`,
    remediation:
      'Run `overnight schedule --install --hour <hour> --claude-path "$(command -v claude)"` again, then the launchctl command it prints',
  };
}

// ── Orchestrator ────────────────────────────────────────────────────────

/**
 * Run all diagnostic checks and return a structured report.
 *
 * Checks are run concurrently where possible. None of the checks throw — each
 * returns a `DoctorCheck` with its own status so a single failing check does
 * not abort the rest of the audit.
 */
/**
 * Run a check defensively. If it rejects or the run itself throws, convert the
 * failure into a synthetic `DoctorCheck` with status 'error' — `doctor` is the
 * tool users reach for when things are already broken, so it must never abort
 * itself because one individual check crashed.
 */
async function runCheckSafely(name: string, runner: () => Promise<DoctorCheck> | DoctorCheck): Promise<DoctorCheck> {
  try {
    return await runner();
  } catch (err) {
    return {
      name,
      status: 'error',
      message: `Check crashed unexpectedly: ${errorMessage(err)}`,
      remediation: 'This is a bug in the doctor command — please report it with the error above',
    };
  }
}

export async function runDoctor(): Promise<DoctorOutput> {
  // Pre-resolve the token once and pass it to the token-dependent checks.
  // Without this, the first call enters the async `gh auth token` branch
  // (setting `tokenFetchAttempted = true` synchronously, then yielding at the
  // `execFile` await). A second concurrent caller sees the flag set and the
  // cache still empty, and returns `null` immediately — producing a spurious
  // "no token available" warning while the first caller later resolves a valid
  // token. Empirically reproduced before this fix.
  // Best-effort token fetch — if it throws (sync or async), downstream
  // token-dependent checks still run and will report "no token available" on
  // their own. `try/catch` covers the sync-throw case; `.catch` alone would
  // not.
  let token: string | null = null;
  try {
    token = await getGitHubTokenAsync();
  } catch {
    token = null;
  }

  const checks: DoctorCheck[] = await Promise.all([
    runCheckSafely('gh CLI installed', () => checkGhCli()),
    runCheckSafely('gh CLI authenticated', () => checkGhAuth()),
    runCheckSafely('GitHub token resolvable', () => checkGitHubToken(token)),
    runCheckSafely('GitHub rate limit', () => checkGitHubRateLimit(token)),
    runCheckSafely('@oss-scout/core resolvable', () => checkScoutResolvable()),
    runCheckSafely('CLI bundle', () => checkBundleUpToDate()),
    runCheckSafely('state.json valid', () => checkStateFile()),
    runCheckSafely(GIST_SYNC, () => checkGistSync(token)),
    runCheckSafely('Stale data', () => checkStaleData()),
    runCheckSafely('Overnight schedule', () => checkOvernightSchedule()),
  ]);

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warnings: checks.filter((c) => c.status === 'warning').length,
    errors: checks.filter((c) => c.status === 'error').length,
  };
  return { checks, summary };
}
