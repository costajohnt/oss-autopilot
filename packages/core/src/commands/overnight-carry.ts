/**
 * Which prepared branches a new overnight run keeps from the one before it
 * (#2177). A branch nobody has pushed yet (pacing cap, rate limit, no morning
 * session) stays on the record, so `push-prep`, `fork-prune` and the report
 * still know about it. One that is pushed, or gone from this machine, does not.
 */

import * as fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from '../core/errors.js';
import type { OvernightPrepared, OvernightRecord } from '../core/types.js';
import { GIT_TIMEOUT_MS, git, isPreparerWorktree } from './overnight-git.js';
import { MAX_PREPARED, hasHandoffBundle, writeHandoffBundle } from './overnight-handoff.js';

/**
 * Most branches carried through a handoff. The tick cannot see the pusher's
 * pushes unless they share a Gist, so without a cap the list would grow until
 * `push-prep` refuses the whole file; half of its limit leaves room for tonight.
 */
export const MAX_CARRIED_HANDOFF = MAX_PREPARED / 2;

export interface CarryOver {
  carried: OvernightPrepared[];
  /** For the report: one line per branch dropped without being seen pushed, or kept without being checked. */
  notices: string[];
}

type Fate = { status: 'pushed' } | { status: 'waiting'; problem?: string } | { status: 'gone'; why: string };

/** `pushed` when a remote-tracking ref holds the branch tip. Throws when Git cannot tell. */
function judgeWorktree(worktree: string, branch: string): Fate {
  if (!isPreparerWorktree(worktree)) {
    return { status: 'waiting', problem: `${worktree} is outside the worktrees folder, so push-prep skips it` };
  }
  const ref = `refs/heads/${branch}`;
  const find = (...args: string[]): string =>
    git(worktree, ['for-each-ref', '--count=1', ...args], GIT_TIMEOUT_MS, { GIT_NO_LAZY_FETCH: '1' }).trim();
  if (find(ref) === '') return { status: 'gone', why: `the branch no longer exists in ${worktree}` };
  return { status: find('--contains', ref, 'refs/remotes') === '' ? 'waiting' : 'pushed' };
}

function localFate({ worktree, branch }: OvernightPrepared): Fate {
  if (!worktree) return { status: 'gone', why: 'no worktree was recorded for it' };
  if (!fs.existsSync(worktree)) return { status: 'gone', why: `worktree ${worktree} is not on this machine` };
  try {
    return judgeWorktree(worktree, branch);
  } catch (err) {
    // Unknown is not pushed: keep it, and say so.
    return { status: 'waiting', problem: `its worktree could not be checked: ${errorMessage(err)}` };
  }
}

function fateOf(entry: OvernightPrepared, dropDir: string | null): Fate {
  if (entry.pushedRef) return { status: 'pushed' };
  const local = localFate(entry);
  if (!dropDir || local.status === 'pushed') return local;
  if (hasHandoffBundle(dropDir, entry)) return { status: 'waiting' };
  if (local.status === 'gone') return { status: 'gone', why: `${local.why}, and it has no bundle` };
  // A bundle named the old way (before #2143), or removed: the pusher needs one.
  try {
    writeHandoffBundle(dropDir, entry.worktree!, entry);
  } catch (err) {
    return { status: 'gone', why: `it could not be bundled again: ${errorMessage(err)}` };
  }
  return { status: 'waiting' };
}

function droppedLine({ branch, url }: OvernightPrepared, why: string): string {
  return `${branch} for ${url} is no longer tracked: ${why}`;
}

function noticeFor(entry: OvernightPrepared, fate: Fate): string[] {
  if (fate.status === 'gone') return [droppedLine(entry, fate.why)];
  if (fate.status === 'waiting' && fate.problem)
    return [`${entry.branch} for ${entry.url} is kept, but ${fate.problem}`];
  return [];
}

function overCapLine(entry: OvernightPrepared): string {
  const where = entry.worktree ? `, its worktree is ${entry.worktree}` : '';
  return droppedLine(entry, `only the newest ${MAX_CARRIED_HANDOFF} are handed over${where}`);
}

/**
 * The entries of `previous` the run writing `reportPath` starts with. A re-run
 * on the same date keeps all of them, and the notices: its report replaces the
 * one listing them. The date is in the file name; the folder differs when the
 * pusher, another user, saved the record.
 */
export function carryOver(
  previous: OvernightRecord | undefined,
  reportPath: string,
  dropDir: string | null,
): CarryOver {
  if (!previous) return { carried: [], notices: [] };
  if (path.basename(previous.reportPath) === path.basename(reportPath)) {
    return { carried: previous.prepared, notices: previous.carryNotices ?? [] };
  }
  const judged = previous.prepared.map((entry) => ({ entry, fate: fateOf(entry, dropDir) }));
  const waiting = judged.filter(({ fate }) => fate.status === 'waiting').map(({ entry }) => entry);
  // Oldest first, so the newest are the ones kept.
  const excess = dropDir ? Math.max(0, waiting.length - MAX_CARRIED_HANDOFF) : 0;
  const notices = [
    ...judged.flatMap(({ entry, fate }) => noticeFor(entry, fate)),
    ...waiting.slice(0, excess).map((entry) => overCapLine(entry)),
  ];
  return { carried: waiting.slice(excess), notices };
}
