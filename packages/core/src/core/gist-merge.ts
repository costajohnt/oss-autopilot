/**
 * Merges what this machine changed into a Gist another machine has written to
 * meanwhile (#1957). Compared are the state this machine last read from the
 * Gist (`base`), its own state now (`ours`) and the Gist's (`theirs`).
 *
 * - Changed on one side: that side.
 * - Removed on either side since `base`: removed, also when the other side
 *   changed it. An old copy on one machine does not bring back what the user
 *   removed on another.
 * - Changed on both sides: ours, which is the later write.
 */

import { isDeepStrictEqual } from 'node:util';
import { AgentStateSchema } from './state-schema.js';
import type { AgentState } from './types.js';

type Fields = Record<string, unknown>;
type Merge = (base: unknown, ours: unknown, theirs: unknown) => unknown;

/** Lists and maps whose entries are merged field by field: a run fills in what it learns. Other entries are one value. */
const FIELDWISE = new Set(['repoScores', 'mergedPRs', 'closedPRs']);
/** Objects that are one record, not a map of entries. */
const RECORDS = new Set(['lastOvernight', 'searchRotation']);

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const pick: Merge = (base, ours, theirs) => {
  if (isDeepStrictEqual(ours, base)) return theirs;
  if (isDeepStrictEqual(theirs, base)) return ours;
  const isRemoved = base !== undefined && (ours === undefined || theirs === undefined);
  return isRemoved ? undefined : ours;
};

/** Merge two objects key by key. The Gist's key order stays, then what is new here. */
function mergeFields(base: Fields, ours: Fields, theirs: Fields, mergeOf: (key: string) => Merge): Fields {
  const merged: Fields = {};
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(ours)])) {
    const value = mergeOf(key)(base[key], ours[key], theirs[key]);
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/** What makes two list entries the same one. Repo names and URLs are the same in any case. */
function idOf(entry: unknown): string {
  if (typeof entry === 'string') return entry.toLowerCase();
  const { url, issueUrl, session = '' } = isFields(entry) ? entry : {};
  const id = url ?? issueUrl;
  return typeof id === 'string' ? `${id.toLowerCase()} ${String(session)}` : JSON.stringify(entry);
}

function byId(list: unknown[]): Fields {
  return Object.fromEntries(list.map((entry) => [idOf(entry), entry]));
}

const mergeEntry: Merge = (base, ours, theirs) => {
  if (!isFields(ours) || !isFields(theirs)) return pick(base, ours, theirs);
  return mergeFields(isFields(base) ? base : {}, ours, theirs, () => pick);
};

/** Merge a list or a map entry by entry, and anything else as one value. */
function mergeCollection(name: string): Merge {
  const mergeOf = () => (FIELDWISE.has(name) ? mergeEntry : pick);
  return (base, ours, theirs) => {
    if (Array.isArray(ours) && Array.isArray(theirs)) {
      return Object.values(mergeFields(byId(Array.isArray(base) ? base : []), byId(ours), byId(theirs), mergeOf));
    }
    if (RECORDS.has(name) || !isFields(ours) || !isFields(theirs)) return pick(base, ours, theirs);
    return mergeFields(isFields(base) ? base : {}, ours, theirs, mergeOf);
  };
}

const mergeConfig: Merge = (base, ours, theirs) =>
  mergeFields(base as Fields, ours as Fields, theirs as Fields, mergeCollection);

/** A state as its JSON holds it, so that a field that is unset and one that is missing compare as the same. */
function plain(json: string): Fields {
  const state = AgentStateSchema.parse(JSON.parse(json));
  return JSON.parse(JSON.stringify(state)) as Fields;
}

/** The three-way merge. The digest and the seen-set are not merged here: the caller takes the newest. */
export function mergeStates(baseJson: string, ours: AgentState, theirs: AgentState): AgentState {
  const merged = mergeFields(plain(baseJson), plain(JSON.stringify(ours)), plain(JSON.stringify(theirs)), (key) =>
    key === 'config' ? mergeConfig : mergeCollection(key),
  );
  const state = AgentStateSchema.parse(merged) as AgentState;
  // Newest first: the ledgers' watermark is their first row.
  state.mergedPRs?.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  state.closedPRs?.sort((a, b) => b.closedAt.localeCompare(a.closedAt));
  return state;
}
