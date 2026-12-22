/**
 * Dashboard server process management.
 * PID file operations, health probes, and running server detection.
 */

import * as http from 'node:http';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { getDataDir } from '../core/index.js';
import { warn } from '../core/logger.js';

const MODULE = 'dashboard-server';

// ── Types ──────────────────────────────────────────────────────────────────────

export interface DashboardServerInfo {
  pid: number;
  port: number;
  startedAt: string;
  version?: string;
  lastBrowserOpenedAt?: string;
}

/**
 * The URL to open. It names the exact address the server binds: a hostname
 * such as `oss.localhost` can resolve to `::1`, where another program may
 * hold the same port (#2152).
 */
export function dashboardUrl(port: number): string {
  return `http://127.0.0.1:${port}`;
}

// ── PID File Management ────────────────────────────────────────────────────────

export function getDashboardPidPath(): string {
  return path.join(getDataDir(), 'dashboard-server.pid');
}

/** The record written whole to a file of this writer's own, so no reader ever sees it half written. */
function writeOwnRecord(info: DashboardServerInfo): string {
  const tmpPath = `${getDashboardPidPath()}.${process.pid}-${randomUUID()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(info), { mode: 0o600 });
  return tmpPath;
}

export function writeDashboardServerInfo(info: DashboardServerInfo): void {
  // A reader of a file being written saw an empty one and took the server for gone (#2201).
  fs.renameSync(writeOwnRecord(info), getDashboardPidPath());
}

/**
 * Record this server in the PID file, unless the file already names a server
 * that answers `/api/health` as ours: then that server is returned and this
 * one must stop (#2201). Several `dashboard launch` runs at once each check,
 * find nothing, and each start a server; the PID file kept only the last one
 * and the others ran on until the machine restarted. The link of a complete
 * record is the atomic claim: it fails when a file exists, and the file never
 * appears empty. A file naming a server that does not answer (dead, recycled
 * PID, another program) is replaced, but only while it still holds what was
 * read: a server that claimed it in between keeps it.
 */
export async function claimDashboardServerInfo(
  info: DashboardServerInfo,
): Promise<{ port: number; url: string } | null> {
  const pidPath = getDashboardPidPath();
  const ownRecord = writeOwnRecord(info);
  try {
    return await claimWith(pidPath, ownRecord);
  } finally {
    fs.rmSync(ownRecord, { force: true });
  }
}

/** {@link claimDashboardServerInfo} with the record already in `ownRecord`. */
async function claimWith(pidPath: string, ownRecord: string): Promise<{ port: number; url: string } | null> {
  for (;;) {
    try {
      fs.linkSync(ownRecord, pidPath);
      return null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
    let recorded: string;
    try {
      recorded = fs.readFileSync(pidPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      continue; // released between the create and the read
    }
    const other = parseDashboardServerInfo(recorded);
    if (other && (await isDashboardServerRunning(other.port, other.pid))) {
      return { port: other.port, url: dashboardUrl(other.port) };
    }
    removeRecordedServerInfo(pidPath, recorded);
  }
}

/**
 * Remove the PID file while it still holds `recorded`. The rename is the
 * atomic claim: of several servers that read the same dead record, one gets
 * the file and the rest find it gone. A file with other content was written
 * by a server that claimed it since the read, so it is put back.
 */
function removeRecordedServerInfo(pidPath: string, recorded: string): void {
  const claimed = `${pidPath}.stale-${process.pid}`;
  try {
    fs.renameSync(pidPath, claimed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return;
  }
  let content: string | null = null;
  try {
    content = fs.readFileSync(claimed, 'utf8');
  } catch (err) {
    warn(MODULE, `Could not read the claimed PID file: ${(err as Error).message}`);
  }
  if (content !== recorded) {
    try {
      fs.linkSync(claimed, pidPath); // fails rather than overwrite a newer record
    } catch (err) {
      // Yet another record took the name: this copy is the older one.
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        warn(MODULE, 'The PID file of a server that started meanwhile was replaced before it could be put back');
      } else {
        // Claiming now would record this server over a live one; fail loudly instead.
        fs.rmSync(claimed, { force: true });
        throw err;
      }
    }
  }
  fs.rmSync(claimed, { force: true });
}

/** The PID file's content as a record, or null (with a warning) when it is not one. */
function parseDashboardServerInfo(content: string): DashboardServerInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    warn(MODULE, `Failed to read PID file: ${(err as Error).message}`);
    return null;
  }
  const info = parsed as Partial<Record<keyof DashboardServerInfo, unknown>> | null;
  if (
    typeof info !== 'object' ||
    info === null ||
    typeof info.pid !== 'number' ||
    !Number.isInteger(info.pid) ||
    info.pid <= 0 ||
    typeof info.port !== 'number' ||
    typeof info.startedAt !== 'string'
  ) {
    warn(MODULE, 'PID file has invalid structure, ignoring');
    return null;
  }
  if (info.lastBrowserOpenedAt !== undefined && typeof info.lastBrowserOpenedAt !== 'string') {
    delete info.lastBrowserOpenedAt;
  }
  return info as DashboardServerInfo;
}

export function readDashboardServerInfo(): DashboardServerInfo | null {
  let content: string;
  try {
    content = fs.readFileSync(getDashboardPidPath(), 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      warn(MODULE, `Failed to read PID file: ${(err as Error).message}`);
    }
    return null;
  }
  return parseDashboardServerInfo(content);
}

/**
 * Stamp the PID file with the current time as `lastBrowserOpenedAt`. Used by
 * startup to throttle re-opening the dashboard tab — see the `shouldOpenBrowser`
 * helper in `startup.ts`. No-ops if the PID file is missing or the recorded
 * port doesn't match (server may have restarted between read and write).
 */
export function recordBrowserOpened(port: number): void {
  const info = readDashboardServerInfo();
  if (!info || info.port !== port) return;
  try {
    writeDashboardServerInfo({ ...info, lastBrowserOpenedAt: new Date().toISOString() });
  } catch (err) {
    warn(MODULE, `Failed to record browser-opened timestamp: ${(err as Error).message}`);
  }
}

export function removeDashboardServerInfo(): void {
  try {
    fs.unlinkSync(getDashboardPidPath());
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      warn(MODULE, `Failed to remove PID file: ${(err as Error).message}`);
    }
  }
}

/**
 * Remove the PID file only when it records this process. A server that lost
 * the file to a newer server (it was probed as dead, then replaced) must not
 * delete the replacement's PID file on its own shutdown (#1927).
 */
export function removeOwnDashboardServerInfo(): void {
  if (readDashboardServerInfo()?.pid === process.pid) removeDashboardServerInfo();
}

// ── Health Probe ───────────────────────────────────────────────────────────────

/** Our health reply is a few dozen bytes; anything larger is another program. */
const MAX_HEALTH_BODY_LENGTH = 1024;

/** The `pid` field of a health reply, or undefined when the body is not ours. */
function parseHealthPid(body: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  return (parsed as { pid?: unknown } | null)?.pid;
}

/**
 * Probe GET /api/health, which sits outside the rate limiters and reloads no
 * state: the old probe of /api/data read a busy or throttled server as dead
 * (#1927). The server counts as ours only when the reply names the PID the
 * PID file records, so another program listening on the port (or a recycled
 * PID) never passes as the dashboard.
 */
export function isDashboardServerRunning(port: number, pid: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 2000 }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > MAX_HEALTH_BODY_LENGTH) {
          resolve(false);
          req.destroy();
        }
      });
      res.on('end', () => resolve(parseHealthPid(body) === pid));
      res.on('error', () => resolve(false));
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * What the PID file points at. `unverified` means the recorded PID is alive
 * but did not answer `/api/health` as ours: a recycled PID, a server too busy
 * to answer within the timeout, or a server from before 3.43.0, which has no
 * health route (#1882). The PID file is left in place for the caller to decide.
 */
export type DashboardServerProbe =
  | { status: 'none' }
  | { info: DashboardServerInfo; status: 'running'; port: number; url: string }
  | { status: 'unverified'; info: DashboardServerInfo };

export async function probeDashboardServer(): Promise<DashboardServerProbe> {
  const info = readDashboardServerInfo();
  if (!info) return { status: 'none' };

  // Check if process is alive (signal 0 = existence check only)
  try {
    process.kill(info.pid, 0);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ESRCH' && code !== 'EPERM') {
      warn(MODULE, `Unexpected error checking PID ${info.pid}: ${(err as Error).message}`);
    }
    // ESRCH = no process at that PID; EPERM = PID recycled to another user's process
    // Either way, our dashboard server is no longer running — clean up stale PID file
    removeDashboardServerInfo();
    return { status: 'none' };
  }

  // Process exists — verify it's actually our server via HTTP probe
  if (await isDashboardServerRunning(info.port, info.pid)) {
    return { info, status: 'running', port: info.port, url: dashboardUrl(info.port) };
  }
  return { status: 'unverified', info };
}

export async function findRunningDashboardServer(): Promise<{ port: number; url: string } | null> {
  const probe = await probeDashboardServer();
  if (probe.status === 'running') return { port: probe.port, url: probe.url };

  // Process exists but is not answering as our server on the expected port:
  // stale. Never signal it. The PID file outlives crashes and reboots, so the
  // PID may have been recycled to an unrelated process (#1927).
  if (probe.status === 'unverified') removeDashboardServerInfo();
  return null;
}

const PS_PATHS = ['/bin/ps', '/usr/bin/ps'];

/** The CLI entries a server is started from: the bundle, a source entry, or the npm bin. */
const EVAL_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
const CLI_ENTRY = /^(?:cli\.(?:bundle\.cjs|ts|js)|oss-autopilot)$/;

/**
 * True only for the command line the launchers spawn: `node [--flags] <cli
 * entry> dashboard serve ...`. Matching "dashboard serve" anywhere in argv
 * would accept a recycled PID now running e.g. `grep -rn "dashboard serve"`
 * or a shell wrapper. Anything else, including paths with spaces and a tsx
 * dev server, reads as false, which only ever means "never signal".
 */
export function isDashboardServeCommand(command: string): boolean {
  const tokens = command.trim().split(/\s+/);
  if (!/^node(?:js)?$/.test(path.basename(tokens[0]))) return false;
  let i = 1;
  while (tokens[i]?.startsWith('-')) {
    // With -e / -p the next token is code, not the script.
    if (EVAL_FLAGS.has(tokens[i].split('=', 1)[0])) return false;
    i++;
  }
  return (
    i + 2 < tokens.length &&
    CLI_ENTRY.test(path.basename(tokens[i])) &&
    tokens[i + 1] === 'dashboard' &&
    tokens[i + 2] === 'serve'
  );
}

/**
 * True only when the process at `pid` is a `dashboard serve` process, read
 * from its command line (see isDashboardServeCommand). This is what lets a
 * caller signal a server that does not answer `/api/health` (#1882) without
 * ever signalling a PID that was recycled to an unrelated program (#1927).
 * Anything that cannot be checked (no `ps`, as on Windows, or an exited PID)
 * reads as false.
 */
export function isDashboardServeProcess(pid: number): boolean {
  // An absolute path, so a `ps` earlier on PATH cannot answer for it.
  const ps = PS_PATHS.find((candidate) => fs.existsSync(candidate));
  if (!ps) return false;
  try {
    const command = execFileSync(ps, ['-o', 'command=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return isDashboardServeCommand(command);
  } catch {
    return false;
  }
}
