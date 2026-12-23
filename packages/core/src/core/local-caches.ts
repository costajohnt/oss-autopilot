/**
 * The parts of the state that every machine derives for itself: the last
 * digest and the search seen-set. On a Gist machine they stay out of the Gist
 * and in `local-caches.json` (#1957). Synced, they were a third of the
 * document, and rewriting them on every run made a `daily` on one machine
 * conflict with a dismissal on another.
 */

import * as fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { errorMessage } from './errors.js';
import { debug, warn } from './logger.js';
import { getStateCachePath } from './paths.js';
import { atomicWriteFileSync, withFileLock } from './state-persistence.js';
import { pruneStateForPersist } from './state-prune.js';
import { AgentStateSchema } from './state-schema.js';
import type { AgentState } from './types.js';

const MODULE = 'local-caches';

export type LocalCaches = Pick<AgentState, 'lastDigest' | 'lastDigestAt' | 'searchSeen'>;

const { lastDigest, lastDigestAt, searchSeen } = AgentStateSchema.shape;
const LocalCachesSchema = z.object({ lastDigest, lastDigestAt, searchSeen });

/** Beside the state cache, so both always live in the same data directory. */
function localCachesPath(): string {
  return path.join(path.dirname(getStateCachePath()), 'local-caches.json');
}

/** `state` as it goes into the Gist: pruned, without the caches. Older releases read a missing cache as empty. */
export function serializeSyncedState(state: AgentState): string {
  return JSON.stringify({
    ...pruneStateForPersist(state),
    lastDigest: undefined,
    lastDigestAt: undefined,
    searchSeen: undefined,
    localRepoCache: undefined,
  });
}

/** Whether two Gist payloads differ in nothing but the time they were saved. */
export function isSameSyncedState(a: string, b: string): boolean {
  const [left, right] = [a, b].map((json) => ({ ...(JSON.parse(json) as object), lastRunAt: undefined }));
  return isDeepStrictEqual(left, right);
}

function readCaches(file: string): LocalCaches | null {
  try {
    return LocalCachesSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8'))) as LocalCaches;
  } catch (err) {
    debug(MODULE, `No caches to read from ${path.basename(file)}`, err);
    return null;
  }
}

/** This machine's caches. Before the first save they are in the state cache, where older releases kept them. */
export function readLocalCaches(): LocalCaches | null {
  return readCaches(localCachesPath()) ?? readCaches(getStateCachePath());
}

function digestTime(caches: LocalCaches): number {
  return Date.parse(caches.lastDigest?.generatedAt ?? '') || 0;
}

/** The newest digest of all, the first of equals, and every search entry with its latest stamp. */
function newestCaches(first: LocalCaches, others: Array<LocalCaches | null>): LocalCaches {
  let newest = first;
  const seen = new Map(first.searchSeen.map((entry) => [entry.url, entry]));
  for (const other of others) {
    if (other === null) continue;
    if (digestTime(other) > digestTime(newest)) newest = other;
    for (const entry of other.searchSeen) {
      const known = seen.get(entry.url);
      if (!known || Date.parse(entry.lastSeenAt) > Date.parse(known.lastSeenAt)) seen.set(entry.url, entry);
    }
  }
  return { lastDigest: newest.lastDigest, lastDigestAt: newest.lastDigestAt, searchSeen: [...seen.values()] };
}

/** `state` with the newest caches of its own and `others`. A Gist an older release wrote still has some. */
export function withLocalCaches(state: AgentState, ...others: Array<LocalCaches | null>): AgentState {
  return { ...state, ...newestCaches(state, others) };
}

/**
 * Save the caches of `state`, without replacing a newer digest another process
 * saved. A failure is only a warning: the next run derives them again.
 */
export function saveLocalCaches(state: AgentState): void {
  const file = localCachesPath();
  try {
    withFileLock(file, () => {
      const caches = newestCaches(pruneStateForPersist(state), [readCaches(file)]);
      atomicWriteFileSync(file, JSON.stringify(caches), 0o600);
    });
  } catch (err) {
    warn(MODULE, `Could not save ${path.basename(file)}: ${errorMessage(err)}`);
  }
}
