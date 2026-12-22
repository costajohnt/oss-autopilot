/**
 * Filesystem path helpers for the oss-autopilot user data directory.
 *
 * All paths root at `~/.oss-autopilot/`, and every getter that returns a
 * directory path implicitly creates it (with mode 0o700) if missing.
 *
 * Extracted from utils.ts under #1116.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { warn } from './logger.js';

/** The passwd home directory, independent of `$HOME`; null when there is no passwd entry. */
function realHomeDir(): string | null {
  try {
    return os.userInfo().homedir;
  } catch {
    return null;
  }
}

/**
 * Resolve `~/.oss-autopilot` without creating it. Every path under the data
 * directory goes through here. Tests run under a temp HOME
 * (test-lib/isolate-home.ts); resolving the real one under vitest means a test
 * escaped it and could clobber the user's state, so it throws (#1801).
 */
export function resolveDataDir(): string {
  const home = os.homedir();
  const realHome = process.env.VITEST ? realHomeDir() : null;
  if (realHome !== null && path.resolve(home) === path.resolve(realHome)) {
    throw new Error(`Refusing to use the real home directory (${home}) under vitest`);
  }
  return path.join(home, '.oss-autopilot');
}

/** Set after the first failed chmod, so a folder that cannot be tightened is reported once per process. */
let hasWarnedAboutMode = false;

/**
 * Take group and other access off the user's own data directory (#2176). It
 * can exist as 0755: `mkdir -p -m 700 ~/.oss-autopilot/logs` applies the mode
 * to `logs` only. A directory someone else owns is left alone, and a chmod
 * the filesystem refuses is a warning, because the state is still usable.
 */
function tightenDataDir(dir: string): void {
  const stat = fs.statSync(dir);
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o077) === 0) return;
  try {
    fs.chmodSync(dir, 0o700);
  } catch (err) {
    if (hasWarnedAboutMode) return;
    hasWarnedAboutMode = true;
    warn('paths', `${dir} is accessible to other users and could not be restricted to mode 0700: ${String(err)}`);
  }
}

/**
 * Returns the oss-autopilot data directory path, creating it if it does not exist.
 *
 * The directory is located at `~/.oss-autopilot/` and serves as the root for
 * all persisted user data (state, backups, cache). It is kept at mode 0700.
 *
 * @returns Absolute path to the data directory (e.g., `/Users/you/.oss-autopilot`)
 *
 * @example
 * const dir = getDataDir();
 * // "/Users/you/.oss-autopilot"
 */
export function getDataDir(): string {
  const dir = resolveDataDir();
  if (fs.existsSync(dir)) {
    tightenDataDir(dir);
  } else {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

/**
 * Returns the path to the state file (`~/.oss-autopilot/state.json`).
 *
 * Implicitly creates the data directory via {@link getDataDir} if it does not exist.
 */
export function getStatePath(): string {
  return path.join(getDataDir(), 'state.json');
}

/**
 * Returns the legacy (pre-`~/.oss-autopilot`) state file path: `./data/state.json`
 * relative to the working directory.
 *
 * Functions rather than module constants so tests can mock them per-file:
 * as constants in state-persistence.ts they resolved to the one shared
 * `packages/core/data/` during vitest, and the migration tests racing
 * parallel workers on that real directory caused CI flakes (#1382).
 */
export function getLegacyStatePath(): string {
  return path.join(process.cwd(), 'data', 'state.json');
}

/** Legacy backup directory (`./data/backups`); see {@link getLegacyStatePath}. */
export function getLegacyBackupDir(): string {
  return path.join(process.cwd(), 'data', 'backups');
}

/**
 * Returns the backup directory path, creating it if it does not exist.
 *
 * Located at `~/.oss-autopilot/backups/`. Used for automatic state backups
 * before each write operation.
 */
export function getBackupDir(): string {
  const dir = path.join(getDataDir(), 'backups');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

/**
 * Returns the HTTP cache directory path, creating it if it does not exist.
 *
 * Located at `~/.oss-autopilot/cache/`. Used by HttpCache to store
 * ETag-based response caches for GitHub API endpoints.
 */
export function getCacheDir(): string {
  const dir = path.join(getDataDir(), 'cache');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

/** Returns `~/.oss-autopilot/reports`, creating it (overnight morning reports, #1574). */
export function getReportsDir(): string {
  const dir = path.join(getDataDir(), 'reports');
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

/**
 * Returns the path to the local Gist ID file (`~/.oss-autopilot/gist-id`).
 *
 * Stores the GitHub Gist ID used by the Gist-based persistence layer,
 * avoiding a search-by-description API call on every session.
 */
export function getGistIdPath(): string {
  return path.join(getDataDir(), 'gist-id');
}

/**
 * Returns the path to the local machine id file (`~/.oss-autopilot/machine-id`).
 *
 * Holds a random UUID written once per machine (#1856). It is local only:
 * the Gist carries `state.json`, never this file, so two machines never
 * share an id.
 */
export function getMachineIdPath(): string {
  return path.join(getDataDir(), 'machine-id');
}

/**
 * Returns the path to the per-machine settings file (`~/.oss-autopilot/local-config.json`).
 *
 * Holds values that are only valid on this machine (#1950): filesystem paths
 * and the local repo cache. It is local only: the Gist never carries it.
 */
export function getLocalConfigPath(): string {
  return path.join(getDataDir(), 'local-config.json');
}

/**
 * Returns the path to the local state cache file (`~/.oss-autopilot/state-cache.json`).
 *
 * A write-through cache of the Gist-hosted state, used as a fallback when
 * the GitHub API is unreachable (degraded mode).
 */
export function getStateCachePath(): string {
  return path.join(getDataDir(), 'state-cache.json');
}

/**
 * Check whether the state file exists without creating the data directory.
 *
 * Used for first-run detection in the CLI — we don't want to create
 * `~/.oss-autopilot/` just to check if the user has ever run the tool.
 */
export function stateFileExists(): boolean {
  return fs.existsSync(path.join(resolveDataDir(), 'state.json'));
}

// Replaced with the core package version by scripts/bundle.mjs (esbuild `define`).
// Undefined in unbundled runs (tsx, tsc output, vitest).
declare const __OSS_AUTOPILOT_CORE_VERSION__: string | undefined;

/**
 * Return the @oss-autopilot/core version.
 *
 * Bundled builds (the CLI bundle and the MCP server bundle, which inlines core)
 * get it injected at bundle time. That matters for the MCP server: its argv[1]
 * is the mcp-server bundle, so the package.json lookup below would return the
 * mcp-server version, never equal to the core version the dashboard server
 * records in its PID file (#1732).
 *
 * Unbundled runs fall back to package.json relative to the running entry point.
 * Resolves `../package.json` from the real path of `process.argv[1]` (the bundle
 * entry point). An npm install runs the CLI through the `node_modules/.bin/oss-autopilot`
 * symlink, and Node leaves `process.argv[1]` as the symlink, so without `realpathSync`
 * the lookup lands on `node_modules/package.json` and every caller sees `0.0.0` (#1664).
 * Falls back to '0.0.0' if the file is unreadable.
 */
export function getCLIVersion(): string {
  if (typeof __OSS_AUTOPILOT_CORE_VERSION__ === 'string') return __OSS_AUTOPILOT_CORE_VERSION__;
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const pkgPath = path.join(path.dirname(entry), '..', 'package.json');
    return (JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
}
