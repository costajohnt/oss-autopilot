/**
 * The parts of the state that a run derives again: the last digest and the
 * search seen-set. In the Gist they have a file of their own (#1957). Inside
 * `state.json` they were a fifth of it, and since every run rewrites them, a
 * `daily` on one machine conflicted with a dismissal on another. All machines
 * still share them: repo caps, shelving and score pruning read the digest.
 */

import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { debug } from './logger.js';
import { pruneStateForPersist } from './state-prune.js';
import { AgentStateSchema } from './state-schema.js';
import type { AgentState } from './types.js';

/** Gist file with the caches. Never a conflict: a push merges in what the file holds, and the newest digest wins. */
export const CACHES_FILE_NAME = 'caches.json';

type GistCaches = Pick<AgentState, 'lastDigest' | 'lastDigestAt' | 'searchSeen'>;

const { lastDigest, lastDigestAt, searchSeen } = AgentStateSchema.shape;
const GistCachesSchema = z.object({ lastDigest, lastDigestAt, searchSeen });

/** `state` as it goes into the Gist's `state.json`. Older releases read a missing cache as empty. */
export function serializeWithoutCaches(state: AgentState): string {
  return JSON.stringify({
    ...pruneStateForPersist(state),
    lastDigest: undefined,
    lastDigestAt: undefined,
    searchSeen: undefined,
    localRepoCache: undefined,
  });
}

/** Whether two `state.json` texts differ in nothing but the time they were saved. False when one cannot be read. */
export function isSameState(a: string, b: string): boolean {
  try {
    const [left, right] = [a, b].map((json) => ({ ...(JSON.parse(json) as object), lastRunAt: undefined }));
    return isDeepStrictEqual(left, right);
  } catch (err) {
    debug('gist-store', 'Could not compare the state with the Gist', err);
    return false;
  }
}

function parseCaches(json: string | undefined): GistCaches | null {
  if (json === undefined) return null;
  try {
    return GistCachesSchema.parse(JSON.parse(json));
  } catch (err) {
    debug('gist-store', `${CACHES_FILE_NAME} cannot be read; the next run writes it again`, err);
    return null;
  }
}

/** How far another machine's clock may run ahead. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** When the digest was made; -1 without one. One from the future counts as the oldest, or it would block every new one. */
function digestTime(caches: GistCaches): number {
  if (!caches.lastDigest) return -1;
  const at = Date.parse(caches.lastDigest.generatedAt) || 0;
  return at > Date.now() + CLOCK_SKEW_MS ? 0 : at;
}

/** The newer digest, that of `state` when they are equally old, and every search entry with its latest stamp. */
function newestCaches(state: GistCaches, stored: GistCaches): GistCaches {
  const newest = digestTime(stored) > digestTime(state) ? stored : state;
  const seen = new Map(state.searchSeen.map((entry) => [entry.url, entry]));
  for (const entry of stored.searchSeen) {
    const known = seen.get(entry.url);
    if (!known || Date.parse(entry.lastSeenAt) > Date.parse(known.lastSeenAt)) seen.set(entry.url, entry);
  }
  return { lastDigest: newest.lastDigest, lastDigestAt: newest.lastDigestAt, searchSeen: [...seen.values()] };
}

/** `state` with the caches of `cachesJson` added. An older release still writes some into `state.json`. */
export function withCaches(state: AgentState, cachesJson: string | undefined): AgentState {
  const stored = parseCaches(cachesJson);
  return stored ? { ...state, ...newestCaches(state, stored) } : state;
}

/** `state` with the newest caches of its own and `other`. */
export function withNewestCaches(state: AgentState, other: AgentState): AgentState {
  return { ...state, ...newestCaches(state, other) };
}

/** The new text of `caches.json`, or null when `cachesJson` holds everything `state` has. */
export function updatedCaches(state: AgentState, cachesJson: string | undefined): string | null {
  // Perhaps a newer release wrote it: do not replace its digest with none.
  if (cachesJson !== undefined && !state.lastDigest && parseCaches(cachesJson) === null) return null;
  const pruned = pruneStateForPersist(withCaches(state, cachesJson));
  const caches = JSON.stringify({
    lastDigest: pruned.lastDigest,
    lastDigestAt: pruned.lastDigestAt,
    searchSeen: pruned.searchSeen,
  });
  if (cachesJson === undefined) return pruned.lastDigest || pruned.searchSeen.length > 0 ? caches : null;
  return isSameState(caches, cachesJson) ? null : caches;
}
