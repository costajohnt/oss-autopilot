/** Running Git in the overnight worktrees, shared by the run itself, `push-prep` and `cleanup`. */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../core/paths.js';

export const GIT_TIMEOUT_MS = 60_000;
// Inherited, any of these would point `git -C <worktree>` at another repository.
const GIT_REDIRECTS = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']);
// `ls-files` on a large repository outgrows the 1 MiB default.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Before every command: the directory can be one a caller named and nobody vetted. One laid out as a bare
 * repository is not taken as a repository (a linked worktree still is), and no repository's config names an
 * fsmonitor program to run.
 */
const UNTRUSTED_DIR = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false'];

/**
 * Run `git -C <worktree> <args>` and return its stdout. Also the runner `cleanup` and `pr-preflight` use.
 * To run in a bare repository, name it in `GIT_DIR` through `extraEnv`.
 */
export function git(
  worktree: string,
  args: string[],
  timeoutMs: number = GIT_TIMEOUT_MS,
  extraEnv: Record<string, string> = {},
): string {
  const inherited = Object.entries(process.env).filter(([name]) => !GIT_REDIRECTS.has(name));
  return execFileSync('git', [...UNTRUSTED_DIR, '-C', worktree, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Unattended: a credential prompt must fail, not hang until the timeout.
    env: { ...Object.fromEntries(inherited), ...extraEnv, GIT_TERMINAL_PROMPT: '0' },
  });
}

/** Where the preparer puts its worktrees (agents/overnight-preparer.md). */
export function worktreesRoot(): string {
  return path.join(resolveDataDir(), 'worktrees');
}

/**
 * True when `worktree`, symlinks resolved, sits below the worktrees root. Both
 * must exist. The path comes from the preparer's report, so Git never runs
 * with the token in a directory it named elsewhere.
 */
export function isPreparerWorktree(worktree: string): boolean {
  const root = worktreesRoot();
  if (!fs.existsSync(root)) return false;
  return fs.realpathSync(worktree).startsWith(fs.realpathSync(root) + path.sep);
}
