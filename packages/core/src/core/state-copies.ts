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
  return stampOf(unsyncedPath());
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
 * exclusions, bans, dismissals and shelves are merged in, and the notice
 * names them, since one of them may have been removed elsewhere meanwhile.
 * Those of `included` are not merged again, or an entry the user removed
 * since would come back. Unless `state` has all of it, the replaced file is
 * kept aside: copied before the write and reported after it, so a write that
 * fails leaves the file in place and no notice that says otherwise.
 *
 * Returns what was written, which the caller must go on with: its next save
 * replaces the file. A merge gets a stamp of its own: with the stamp of
 * `state`, a sync that pushed `state` alone would set the merged file aside
 * as its own and lose what was merged. Throws when it cannot be written: the
 * caller is about to replace the only other copy.
 */
export function saveUnsyncedState(state: AgentState, included: HeldCopy | null): AgentState {
  return withFileLock(unsyncedPath(), () => {
    const isIncluded = included !== null && heldStamp() === included.stamp;
    if (isIncluded && included.isWhole) {
      // The file is this state's own last version: nothing to merge or keep.
      writeUnsynced(state, null);
      return state;
    }
    const replaced = readUnsyncedState();
    const merge = replaced && !isIncluded ? mergeLocalChoices(state, replaced) : { state, added: [] };
    if (merge.added.length > 0) merge.state.lastRunAt = stampAfter(state.lastRunAt);
    const keptPath = replaced && preserveRejected(unsyncedPath(), 'copy');
    writeUnsynced(merge.state, keptPath);
    // Another process kept a copy of what this one wrote before; this write carries all of it.
    if (!isIncluded) dropSupersededCopies(included);
    if (keptPath) reportUnmerged(merge.added);
    return merge.state;
  });
}

/**
 * Now, or the first moment after `stamp`: two saves of one state in one
 * millisecond must not share a stamp, since a process that took the first
 * version in would treat the second as its own and write over it.
 */
export function stampAfter(stamp: string): string {
  const later = Math.max(Date.now(), Date.parse(stamp) + 1);
  const at = new Date(Number.isNaN(later) ? Date.now() : later);
  return at.toISOString();
}

/** Write the unsynced file. On failure the copy `keptPath` is removed: the file it copies is still there. */
function writeUnsynced(state: AgentState, keptPath: string | null): void {
  try {
    atomicWriteFileSync(unsyncedPath(), serializeState(state), 0o600);
  } catch (err) {
    if (keptPath) tryRemove(keptPath);
    throw err;
  }
}

function tryRemove(file: string): void {
  try {
    fs.rmSync(file);
  } catch (err) {
    debug(MODULE, `Could not remove ${file}`, err);
  }
}

/**
 * Remove the kept copies of `held`, the whole unsynced state this process
 * wrote last, once another process has replaced the file: this process is
 * writing a later version of the same state now, so they are not the only
 * copy of anything. Without this, two processes that write while the Gist
 * cannot be used keep a copy of each other's file on every save.
 */
function dropSupersededCopies(held: HeldCopy | null): void {
  if (held?.isWhole !== true) return;
  const dir = path.dirname(unsyncedPath());
  const prefix = `${path.basename(unsyncedPath())}.rejected-`;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    warn(MODULE, `Could not look for superseded copies of state-unsynced.json: ${errorMessage(err)}`);
    return;
  }
  for (const name of names) {
    if (name.startsWith(prefix)) dropIfSavedAt(path.join(dir, name), held.stamp);
  }
}

/** Remove `file` if it is a regular file whose state was saved at `stamp`. */
function dropIfSavedAt(file: string, stamp: string): void {
  if (stampOf(file) !== stamp || !isRegularFile(file)) return;
  try {
    fs.rmSync(file);
  } catch (err) {
    warn(MODULE, `Could not drop the superseded copy ${file}: ${errorMessage(err)}`);
  }
}

function isRegularFile(file: string): boolean {
  try {
    return fs.lstatSync(file).isFile();
  } catch (err) {
    debug(MODULE, `Could not stat ${file}`, err);
    return false;
  }
}

/** `lastRunAt` of the state in `file`; undefined when it cannot be read. */
export function stampOf(file: string): string | undefined {
  try {
    return (JSON.parse(fs.readFileSync(file, 'utf8')) as { lastRunAt?: string }).lastRunAt;
  } catch (err) {
    debug(MODULE, 'No unsynced state to compare with', err);
    return undefined;
  }
}

/**
 * Tell the user what was taken over from the settings changed offline and
 * where the rest is. The message names no file: a copy is dropped once the
 * process that wrote it has written a later version, and a notice with no
 * stamp of its own is recorded once however often the event repeats.
 */
export function reportUnmerged(added: string[] = []): void {
  const taken =
    added.length > 0
      ? `these were taken over: ${added.join('; ')}`
      : 'only exclusions, bans, dismissals and shelves were taken over';
  recordStateNotice(
    `Of the changes this machine saved without the Gist, ${taken}. Anything else is only in the copies kept ` +
      'beside state-unsynced.json, named state-unsynced.json.rejected-<time>.',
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
  return combineCopiesNamed(...copies)?.state ?? null;
}

export interface CombinedCopies {
  state: AgentState;
  /** What the other copies added to the best one, one line per setting; it may have been removed elsewhere since. */
  added: string[];
}

/** {@link combineCopies}, with what the merge added, for a notice that names it. */
export function combineCopiesNamed(...copies: Array<AgentState | null>): CombinedCopies | null {
  const found = copies.filter((copy) => copy !== null);
  if (found.length === 0) return null;
  let best = found[0];
  for (const copy of found) if (isBetterCopy(copy, best)) best = copy;
  const combined: CombinedCopies = { state: best, added: [] };
  for (const copy of found) {
    if (copy === best) continue;
    const merge = mergeLocalChoices(combined.state, copy);
    combined.state = merge.state;
    combined.added.push(...merge.added);
  }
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
