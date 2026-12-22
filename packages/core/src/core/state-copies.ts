/**
 * This machine's own copies of the state it syncs through a Gist:
 *
 * - `state-cache.json`: the last state fetched from or pushed to the Gist, and
 *   what a process works on while the Gist cannot be used.
 * - `state-unsynced.json`: state this machine saved that the Gist has not
 *   taken in yet. Every fetch writes over the cache, so without this file a
 *   change made offline would be gone at the next sync (#2155, #2157). It
 *   stays until a sync has merged it, and is then kept beside it, not deleted.
 */

import * as fs from 'node:fs';
import path from 'node:path';
import { NewerStateVersionError, errorMessage } from './errors.js';
import { mergeLocalChoices } from './gist-adoption.js';
import { debug, warn } from './logger.js';
import { getStateCachePath } from './paths.js';
import { preserveRejected } from './stale-data.js';
import { recordStateNotice } from './state-notices.js';
import {
  assertNotNewerVersion,
  atomicWriteFileSync,
  createFreshState,
  migrateState,
  warnMalformedWorkClaims,
} from './state-persistence.js';
import { serializeState } from './state-prune.js';
import { AgentStateSchema } from './state-schema.js';
import type { AgentState } from './types.js';

const MODULE = 'gist-store';

/** Beside the cache, so both always live in the same data directory. */
function unsyncedPath(): string {
  return path.join(path.dirname(getStateCachePath()), 'state-unsynced.json');
}

/**
 * Preserve corrupt Gist content for user recovery. Returns the path written,
 * or null if the preservation itself failed (logged at warn). Shares
 * {@link preserveRejected} with the local-state path.
 *
 * See GistCorruptError and issue #1201.
 */
export function preserveRejectedGistContent(raw: string, gistId: string, file = getStateCachePath()): string | null {
  try {
    return preserveRejected(file, { content: raw });
  } catch (err) {
    warn(MODULE, `Could not preserve rejected Gist content for ${gistId}: ${errorMessage(err)}`);
    return null;
  }
}

function parseCopy(raw: string): AgentState {
  const parsed: unknown = JSON.parse(raw);
  assertNotNewerVersion(parsed, 'local state cache');
  const obj = migrateState(parsed);
  const state = AgentStateSchema.parse(obj);
  warnMalformedWorkClaims(obj, state, 'Local state cache');
  return state;
}

/** The state in `file`, or null when there is none it can use. A damaged file is preserved first and reported. */
function readCopy(file: string): AgentState | null {
  let raw = '';
  try {
    if (!fs.existsSync(file)) return null;
    raw = fs.readFileSync(file, 'utf8');
    return parseCopy(raw);
  } catch (err) {
    if (err instanceof NewerStateVersionError) throw err;
    if (raw === '') {
      warn(MODULE, `Failed to read local cache: ${errorMessage(err)}`);
      return null;
    }
    const keptPath = preserveRejectedGistContent(raw, 'local-cache', file) ?? '(could not preserve)';
    warn(MODULE, `Local state cache failed to parse: ${errorMessage(err)}. Corrupt cache preserved at: ${keptPath}`);
    recordStateNotice(
      `${path.basename(file)}, this machine's copy of the Gist state, was damaged and could not be used. ` +
        `The damaged file was kept at ${keptPath}.`,
    );
    return null;
  }
}

/** @throws NewerStateVersionError when a newer release wrote the cache. */
export function readStateCache(): AgentState | null {
  return readCopy(getStateCachePath());
}

/** @throws NewerStateVersionError when a newer release wrote the file. */
export function readUnsyncedState(): AgentState | null {
  return readCopy(unsyncedPath());
}

/** `lastRunAt` of the unsynced file as it is now, or undefined when there is none to read. */
function heldStamp(): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(unsyncedPath(), 'utf8')) as { lastRunAt?: string }).lastRunAt;
  } catch (err) {
    debug(MODULE, 'No unsynced state to compare with', err);
    return undefined;
  }
}

/**
 * Hold `state` for the next sync. `basedOn` is the `lastRunAt` of the copy it
 * was made from: when the file holds another one, a different process wrote it,
 * and it is kept aside instead of being lost. Throws when it cannot be written:
 * the caller is about to replace the only other copy.
 */
export function saveUnsyncedState(state: AgentState, basedOn: string): void {
  const held = heldStamp();
  if (held !== undefined && held !== basedOn) preserveRejected(unsyncedPath(), 'move');
  atomicWriteFileSync(unsyncedPath(), serializeState(state), 0o600);
}

/**
 * Move the unsynced state out of the way once a sync has taken in the version
 * saved at `stamp`. A newer one, saved by another process meanwhile, stays for
 * the next sync. Returns where it went; null when nothing was moved.
 */
export function setAsideUnsyncedState(stamp: string | undefined): string | null {
  try {
    return stamp !== undefined && heldStamp() === stamp ? preserveRejected(unsyncedPath(), 'move') : null;
  } catch (err) {
    // Still there, so the next sync merges it again, which adds nothing.
    warn(MODULE, `Could not set the merged local state aside: ${errorMessage(err)}`);
    return null;
  }
}

/** `state` marked as Gist-synced: another machine may have synced `persistence: local` into the shared copy (#2157). */
export function inGistMode(state: AgentState): AgentState {
  if (state.config.persistence !== 'local') return state;
  return { ...state, config: { ...state.config, persistence: 'gist' } };
}

/** Blank state for a machine that syncs through a Gist: the schema default `local` would drop it out of Gist mode. */
export function createGistModeState(): AgentState {
  return inGistMode(createFreshState());
}

/**
 * The copy saved last, with the exclusions, bans, dismissals and shelves of
 * the others merged in: processes write these files independently, so each may
 * hold a choice the newest lacks. Every save stamps `lastRunAt`, and the result
 * keeps the newest copy's stamp.
 */
export function combineCopies(...copies: Array<AgentState | null>): AgentState | null {
  const found = copies.filter((copy) => copy !== null);
  let newest = found[0] ?? null;
  for (const copy of found) if (copy.lastRunAt > newest.lastRunAt) newest = copy;
  let combined = newest;
  for (const copy of found) if (copy.lastRunAt !== newest.lastRunAt) combined = mergeLocalChoices(combined, copy).state;
  return combined;
}

/** What this machine works on while the Gist cannot be used; null when it has no readable copy. */
export function readOfflineState(): AgentState | null {
  return combineCopies(readStateCache(), readUnsyncedState());
}
