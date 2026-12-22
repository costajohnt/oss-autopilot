/**
 * One push to the state Gist at a time on this machine (#2197).
 *
 * A push reads the Gist, compares it and writes, and the Gist API has no
 * conditional write. Two sessions that do this at once would both read the
 * same version and one would write over the other, so the second waits for the
 * first. Machines cannot wait for each other; `GistStateStore.push` notices
 * those collisions afterwards.
 */

import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { errorMessage } from './errors.js';
import { debug, warn } from './logger.js';
import { getStateCachePath } from './paths.js';
import { releaseLock, tryAcquireLock } from './state-persistence.js';

const MODULE = 'gist-store';

/** Longer than the age at which a crashed process's lock is taken over (30 s), so a crash only delays a push. */
const LOCK_WAIT_MS = 35_000;
const LOCK_POLL_MS = 50;

/** The last queued push of this process; it never rejects. */
let pushChain: Promise<void> = Promise.resolve();

/**
 * The lock's content once taken, or null when it could not be: the push then
 * goes on without it, because an unsynced change is worse than a collision,
 * which the push still notices.
 */
async function waitForLock(lockPath: string): Promise<string | null> {
  const deadline = performance.now() + LOCK_WAIT_MS;
  try {
    while (performance.now() < deadline) {
      const held = tryAcquireLock(lockPath);
      if (held !== null) return held;
      await sleep(LOCK_POLL_MS);
    }
    warn(MODULE, `Another process has held ${lockPath} for ${LOCK_WAIT_MS / 1000} s; pushing without it`);
  } catch (err) {
    warn(MODULE, `Could not take the Gist push lock, pushing without it: ${errorMessage(err)}`);
  }
  return null;
}

async function runLocked<T>(push: () => Promise<T>): Promise<T> {
  const lockPath = path.join(path.dirname(getStateCachePath()), 'gist-push.lock');
  const held = await waitForLock(lockPath);
  try {
    return await push();
  } finally {
    if (held !== null) releaseLock(lockPath, held);
  }
}

/** `task` once `previous`, which never rejects, has settled. */
async function runAfter<T>(previous: Promise<void>, task: () => Promise<T>): Promise<T> {
  await previous;
  return task();
}

/** `run` as the chain sees it: the chain goes on after a failure, which its caller gets from `run` itself. */
async function settled(run: Promise<unknown>): Promise<void> {
  try {
    await run;
  } catch (err) {
    debug(MODULE, 'A queued push failed; its caller reports it', err);
  }
}

/**
 * Run `push` once every earlier push of this process has settled, and while
 * no other process of this machine pushes. In-process pushes queue here, not
 * on the lock file: a lock with this process's own PID reads as a leftover.
 * The queue itself holds no timer or handle, so it does not keep a process
 * alive. `push` must not queue another push and wait for it.
 *
 * @param isMachineWide - false for a manager without files, which no other process shares
 */
export function queueGistPush<T>(push: () => Promise<T>, isMachineWide = true): Promise<T> {
  const run = runAfter(pushChain, isMachineWide ? () => runLocked(push) : push);
  pushChain = settled(run);
  return run;
}
