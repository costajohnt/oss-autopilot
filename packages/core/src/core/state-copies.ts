/**
 * This machine's own copies of the state it syncs through a Gist:
 *
 * - `state-cache.json`: the last state fetched from or pushed to the Gist, and
 *   what a process works on while the Gist cannot be used.
 * - `state-unsynced.json`: state this machine saved that the Gist has not
 *   taken in yet. Every fetch writes over the cache, so without this file a
 *   change made offline would be gone at the next sync (#2155, #2157). It
 *   stays until a sync has merged it, and is then kept beside it, not deleted.
 *   Several processes may write it, so each write merges what it replaces.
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
  withFileLock,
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

/** Copy the damaged cache, whose presence marks a Gist machine; move the unsynced file, or every start copies it again. */
function preserveDamagedCopy(file: string, raw: string): string | null {
  if (file === getStateCachePath()) return preserveRejectedGistContent(raw, 'local-cache', file);
  try {
    return preserveRejected(file, 'move');
  } catch (err) {
    warn(MODULE, `Could not move the damaged ${path.basename(file)} aside: ${errorMessage(err)}`);
    return null;
  }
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
    const keptPath = preserveDamagedCopy(file, raw) ?? '(could not preserve)';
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

/** A version of the unsynced file whose exclusions, bans, dismissals and shelves a state has taken in. */
export interface HeldCopy {
  /** Its `lastRunAt`. */
  stamp: string;
  /** The state has everything else of it too, so nothing is lost with the file. */
  isWhole: boolean;
}

/** {@link HeldCopy} for a file that holds `state` itself. */
export function wholeCopy(state: AgentState): HeldCopy {
  return { stamp: state.lastRunAt, isWhole: true };
}

/**
 * Hold `state` for the next sync. `included` is the version of the file that
 * `state` has taken in already. Any other one is a different process's: its
 * exclusions, bans, dismissals and shelves are merged in. Those of `included`
 * are not merged again, or an entry the user removed since would come back.
 * Unless `state` has all of it, the replaced file is kept aside, with a notice.
 *
 * Returns what was written, which the caller must go on with: its next save
 * replaces the file. Throws when it cannot be written: the caller is about to
 * replace the only other copy.
 */
export function saveUnsyncedState(state: AgentState, included: HeldCopy | null): AgentState {
  return withFileLock(unsyncedPath(), () => {
    const isIncluded = included !== null && heldStamp() === included.stamp;
    const replaced = isIncluded && included.isWhole ? null : readUnsyncedState();
    const merged = replaced && !isIncluded ? mergeLocalChoices(state, replaced).state : state;
    if (replaced) reportUnmerged(replaced.lastRunAt, preserveRejected(unsyncedPath(), 'move'));
    atomicWriteFileSync(unsyncedPath(), serializeState(merged), 0o600);
    return merged;
  });
}

/** Tell the user where the settings are that were changed offline and could not be merged. */
export function reportUnmerged(savedAt: string, keptPath: string): void {
  recordStateNotice(
    `Of the changes this machine saved at ${savedAt} without the Gist, only exclusions, bans, dismissals and ` +
      `shelves were taken over. Anything else is only in the copy kept at ${keptPath}.`,
  );
}

/**
 * Move the unsynced state out of the way once a sync has taken in the version
 * saved at `stamp`. A newer one, saved by another process meanwhile, stays for
 * the next sync. Returns where the copy is now; null when there was none.
 */
export function setAsideUnsyncedState(stamp: string | undefined): string | null {
  if (stamp === undefined) return null;
  try {
    return withFileLock(unsyncedPath(), () =>
      heldStamp() === stamp ? preserveRejected(unsyncedPath(), 'move') : null,
    );
  } catch (err) {
    // Still there, so that is where the copy is, and the next sync merges it again.
    warn(MODULE, `Could not set the merged local state aside: ${errorMessage(err)}`);
    return unsyncedPath();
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
 * Whether `a` is the copy to go by rather than `b`: the one saved last, except
 * that a state never set up is blank or nearly so, and must not replace the
 * user's however new its stamp is.
 */
export function isBetterCopy(a: AgentState, b: AgentState): boolean {
  if (a.config.setupComplete !== b.config.setupComplete) return a.config.setupComplete;
  return a.lastRunAt > b.lastRunAt;
}

/**
 * The best copy ({@link isBetterCopy}), with the exclusions, bans, dismissals
 * and shelves of the others merged in: processes write these files
 * independently, so each may hold a choice the best one lacks. Every save
 * stamps `lastRunAt`; the result keeps the stamp of the copy it is made from.
 */
export function combineCopies(...copies: Array<AgentState | null>): AgentState | null {
  const found = copies.filter((copy) => copy !== null);
  let best = found[0] ?? null;
  for (const copy of found) if (isBetterCopy(copy, best)) best = copy;
  let combined = best;
  for (const copy of found) if (copy !== best) combined = mergeLocalChoices(combined, copy).state;
  return combined;
}

export interface OfflineCopy {
  state: AgentState;
  /** The unsynced file `state` was made from, or merged with; null when there was none. */
  held: HeldCopy | null;
}

/** What this machine works on while the Gist cannot be used; null when it has no readable copy. */
export function readOfflineCopy(): OfflineCopy | null {
  const unsynced = readUnsyncedState();
  const state = combineCopies(readStateCache(), unsynced);
  return state && { state, held: unsynced && heldIn(state, unsynced.lastRunAt) };
}

/** {@link HeldCopy} for the file saved at `stamp`, which {@link combineCopies} has combined into `state`. */
export function heldIn(state: AgentState, stamp: string): HeldCopy {
  return { stamp, isWhole: state.lastRunAt === stamp };
}
