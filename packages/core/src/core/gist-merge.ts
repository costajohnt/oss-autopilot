/**
 * Merges what this machine changed into a Gist another machine has written to
 * meanwhile (#1957). Compared are the state this machine last read from the
 * Gist (`base`), its own state now (`ours`) and the Gist's (`theirs`).
 *
 * - Changed on one side: that side.
 * - Removed on either side since `base`: removed, also when the other side
 *   changed it. An old copy on one machine does not bring back what the user
 *   removed on another. A repo score that was only pruned for its age is no
 *   removal: a fresh one stays.
 * - A shelve or status override is the exception (#2247): one set again since
 *   `base` stays although the other side removed the older one. Only the user
 *   sets these and `daily` clears them too, so the newer action wins, even
 *   over a removal by the user. An unchanged or older one stays removed.
 *   Dismissals keep the general rule: `daily` removes those as well, but a
 *   lost one shows an item again, while one brought back hides it.
 * - Changed on both sides: the later change, going by its own time stamp, or
 *   by when the two states were saved. Of two policies for a repo the stronger
 *   one stays, and of two predictions for an issue the first.
 */

import { isDeepStrictEqual } from 'node:util';
import { shelveKeyOf } from './gist-adoption.js';
import { isStrongerPolicy } from './repo-rename.js';
import { calculateScore } from './repo-score-manager.js';
import { migrateState } from './state-persistence.js';
import { MAX_PICK_SNAPSHOTS, pruneStateForPersist } from './state-prune.js';
import { AgentStateSchema } from './state-schema.js';
import type { AgentState, PickSnapshot, WorkClaim } from './types.js';
import { findRefKey } from './urls.js';
import { heldByOtherSession } from './work-claims.js';

type Fields = Record<string, unknown>;
type Config = AgentState['config'];
type Merge = (base: unknown, ours: unknown, theirs: unknown) => unknown;

/** Lists and maps whose entries are merged field by field: a run fills in what it learns. Other entries are one value. */
const FIELDWISE = new Set(['repoScores', 'mergedPRs', 'closedPRs']);
/** Objects that are one record, not a map of entries. */
const RECORDS = new Set(['lastDigest', 'lastOvernight', 'searchRotation']);
/** The fields that say when an entry was made or changed. */
const STAMPS = ['setAt', 'at', 'runAt', 'updatedAt', 'reviewedAt'];
const ISO_STAMP = /^\d{4}-\d\d-\d\dT/;

export interface MergedStates {
  state: AgentState;
  /** Claims made here that another machine's claim on the same item was ahead of. They are not in `state`. */
  refusedClaims: WorkClaim[];
}

function isFields(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** When `value` was set, or null when it does not say. */
function stampOf(value: unknown): number | null {
  const stamp = isFields(value) ? STAMPS.map((key) => value[key]).find((at) => at !== undefined) : value;
  return typeof stamp === 'string' && ISO_STAMP.test(stamp) ? Date.parse(stamp) || null : null;
}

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

/** Whether the user moved a PR to the shelf or to another status, or both (older releases). */
interface Move {
  /** The shelve record; empty for a PR shelved before there was one. */
  shelf?: Fields;
  override?: unknown;
}

/** The moves in `config`, under one key for every form of a PR's URL. */
function movesOf(config: Config): Map<string, Move> {
  const moves = new Map<string, Move>();
  for (const url of config.shelvedPRUrls ?? []) {
    const key = shelveKeyOf(url);
    moves.set(key, { shelf: config.shelvedPRInfo?.[key] ?? {} });
  }
  for (const [url, override] of Object.entries(config.statusOverrides ?? {})) {
    const key = shelveKeyOf(url);
    moves.set(key, { ...moves.get(key), override });
  }
  return moves;
}

/** Merge one shelve or override: gone on one side, it stays only if it was set again since `base`. */
function mergeSet<T>(pick: Merge, base: T | undefined, ours: T | undefined, theirs: T | undefined): T | undefined {
  if (base === undefined || (ours !== undefined && theirs !== undefined)) return pick(base, ours, theirs) as T;
  const left = ours ?? theirs;
  return (stampOf(left) ?? 0) > (stampOf(base) ?? 0) ? left : undefined;
}

/** Merge what the user did with one PR. A shelve replaces an override and the other way round, as in `move`. */
function mergeMove(pick: Merge, base: Move = {}, ours: Move = {}, theirs: Move = {}): Move {
  // Shelved on both sides: a record says more than none, which is all an older release leaves.
  const stamped = [ours.shelf, theirs.shelf].filter((side) => stampOf(side) !== null);
  const hasOneRecord = ours.shelf !== undefined && theirs.shelf !== undefined && stamped.length === 1;
  const shelf = hasOneRecord ? stamped[0] : mergeSet(pick, base.shelf, ours.shelf, theirs.shelf);
  const override = mergeSet(pick, base.override, ours.override, theirs.override);
  const [shelvedAt, setAt] = [stampOf(shelf), stampOf(override)];
  const hadBoth = [ours, theirs].some((side) => side.shelf !== undefined && side.override !== undefined);
  if (hadBoth || shelvedAt === null || setAt === null) return { shelf, override };
  return setAt > shelvedAt ? { override } : { shelf };
}

/** The shelf, its records and the overrides, merged PR by PR so that they agree with each other. */
function mergeMoves(pick: Merge, base: Config, ours: Config, theirs: Config): Partial<Config> {
  const [before, here, there] = [base, ours, theirs].map((config) => movesOf(config));
  const moveOf = (url: string): Move => {
    const key = shelveKeyOf(url);
    return mergeMove(pick, before.get(key), here.get(key), there.get(key));
  };
  const shelvedPRUrls: string[] = [];
  const shelvedPRInfo: Fields = {};
  const seen = new Set<string>();
  for (const url of [...(theirs.shelvedPRUrls ?? []), ...(ours.shelvedPRUrls ?? [])]) {
    const key = shelveKeyOf(url);
    const { shelf } = moveOf(url);
    if (shelf === undefined || seen.has(key)) continue;
    seen.add(key);
    shelvedPRUrls.push(url);
    if (Object.keys(shelf).length > 0) shelvedPRInfo[key] = shelf;
  }
  const shelves = { shelvedPRUrls, shelvedPRInfo } as Partial<Config>;
  if (ours.statusOverrides === undefined && theirs.statusOverrides === undefined) return shelves;
  // An override under two forms of one URL is folded into one when the state is parsed.
  const urls = Object.keys({ ...theirs.statusOverrides, ...ours.statusOverrides });
  const overrides = urls.map((url) => [url, moveOf(url).override] as const);
  const statusOverrides = Object.fromEntries(overrides.filter(([, override]) => override !== undefined));
  return { ...shelves, statusOverrides } as Partial<Config>;
}

/** Dismissals, each with the head it was recorded with, or without one. */
function mergeDismissals(pick: Merge, base: Config, ours: Config, theirs: Config): Partial<Config> {
  const dismissalOf = ({ dismissedIssues, dismissedPRHeads }: Config, url: string) => {
    const key = findRefKey(dismissedIssues, url);
    return key === undefined ? undefined : { at: dismissedIssues[key], head: dismissedPRHeads?.[key] };
  };
  const merged: Pick<Config, 'dismissedIssues' | 'dismissedPRHeads'> = { dismissedIssues: {}, dismissedPRHeads: {} };
  for (const url of Object.keys({ ...theirs.dismissedIssues, ...ours.dismissedIssues })) {
    const [before, here, there] = [base, ours, theirs].map((config) => dismissalOf(config, url));
    const dismissal = pick(before, here, there) as typeof before;
    if (dismissal === undefined) continue;
    merged.dismissedIssues[url] = dismissal.at;
    if (dismissal.head !== undefined) merged.dismissedPRHeads[url] = dismissal.head;
  }
  return merged;
}

/** Oldest first, as `recordPickSnapshots` leaves them. One without a stamp stays behind the one before it. */
function sortedPicks(picks: PickSnapshot[]): PickSnapshot[] {
  let at = '';
  const stamped = picks.map((pick) => {
    at = pick.capturedAt ?? at;
    return { at, pick };
  });
  return stamped.sort((a, b) => a.at.localeCompare(b.at)).map(({ pick }) => pick);
}

/**
 * The merge of a root field.
 *
 * @param isOursLater - our state was saved after theirs
 * @param prunable - repos whose score in the base either side may have pruned for its age
 */
function rootMerge(isOursLater: boolean, prunable: ReadonlySet<string>): (key: string) => Merge {
  const pick: Merge = (base, ours, theirs) => {
    if (isDeepStrictEqual(ours, base)) return theirs;
    if (isDeepStrictEqual(theirs, base)) return ours;
    if (ours === undefined || theirs === undefined) return base === undefined ? (ours ?? theirs) : undefined;
    const [ourStamp, theirStamp] = [stampOf(ours), stampOf(theirs)];
    const isOurs = ourStamp === null || theirStamp === null ? isOursLater : ourStamp >= theirStamp;
    return isOurs ? ours : theirs;
  };

  const mergeEntry: Merge = (base, ours, theirs) => {
    if (!isFields(ours) || !isFields(theirs)) return pick(base, ours, theirs);
    return mergeFields(isFields(base) ? base : {}, ours, theirs, () => pick);
  };

  /** A score one side pruned is new again when the other side changed it. */
  const mergeScore = (repo: string): Merge => {
    if (!prunable.has(repo)) return mergeEntry;
    return (base, ours, theirs) =>
      mergeEntry(ours === undefined || theirs === undefined ? undefined : base, ours, theirs);
  };

  /** Of two reads or reviews of one repo, the stronger. */
  const mergePolicy: Merge = (base, ours, theirs) => {
    const isBothChanged = [ours, theirs].every((side) => isFields(side) && !isDeepStrictEqual(side, base));
    if (!isBothChanged) return pick(base, ours, theirs);
    return isStrongerPolicy(ours as Fields, theirs as Fields) ? ours : theirs;
  };

  /** The first prediction for an issue is the one that picked it. */
  const mergePick: Merge = (base, ours, theirs) => {
    const [ourAt, theirAt] = [ours, theirs].map((side) => Date.parse(String((side as Fields | undefined)?.capturedAt)));
    if (ourAt < theirAt) return ours;
    return theirAt < ourAt ? theirs : pick(base, ours, theirs);
  };

  const entryMerges: Record<string, Merge> = { repoPolicies: mergePolicy, pickSnapshots: mergePick };

  /** Merge a list or a map entry by entry, and anything else as one value. */
  const mergeCollection = (name: string): Merge => {
    const entryMerge = FIELDWISE.has(name) ? mergeEntry : (entryMerges[name] ?? pick);
    const mergeOf = (key: string) => (name === 'repoScores' ? mergeScore(key) : entryMerge);
    return (base, ours, theirs) => {
      // Before any list is taken apart: one that only one side changed stays exactly as it is.
      if (isDeepStrictEqual(ours, base) || isDeepStrictEqual(theirs, base)) return pick(base, ours, theirs);
      if (Array.isArray(ours) && Array.isArray(theirs)) {
        return Object.values(mergeFields(byId(Array.isArray(base) ? base : []), byId(ours), byId(theirs), mergeOf));
      }
      if (RECORDS.has(name) || !isFields(ours) || !isFields(theirs)) return pick(base, ours, theirs);
      return mergeFields(isFields(base) ? base : {}, ours, theirs, mergeOf);
    };
  };

  const mergeConfig: Merge = (base, ours, theirs) => {
    const sides = [base as Config, ours as Config, theirs as Config] as const;
    return {
      ...mergeFields(base as Fields, ours as Fields, theirs as Fields, mergeCollection),
      ...mergeDismissals(pick, ...sides),
      ...mergeMoves(pick, ...sides),
    };
  };
  return (key) => (key === 'config' ? mergeConfig : mergeCollection(key));
}

/** The state in a Gist's `state.json`, of any release up to this one. */
export function parseGistState(json: string): AgentState {
  return AgentStateSchema.parse(migrateState(JSON.parse(json)));
}

/** A state as its JSON holds it, so that a field that is unset and one that is missing compare as the same. */
function plain(state: AgentState): Fields {
  return JSON.parse(JSON.stringify(state)) as Fields;
}

/** The three-way merge. The digest and the seen-set are not merged here: the caller takes the newest. */
export function mergeStates(base: AgentState, ours: AgentState, theirs: AgentState): MergedStates {
  const known = new Set(base.workClaims.map((claim) => idOf(claim)));
  // As `work claim` would have been: refused when another session was there first. A claim ours has
  // seen does not count, since a takeover replaced it on purpose.
  const unseen = theirs.workClaims.filter((claim) => !known.has(idOf(claim)));
  const refusedClaims = ours.workClaims.filter(
    (claim) => !known.has(idOf(claim)) && heldByOtherSession(unseen, claim.url, claim.session, Date.now()),
  );
  const accepted = { ...ours, workClaims: ours.workClaims.filter((claim) => !refusedClaims.includes(claim)) };

  const isOursLater = Date.parse(ours.lastRunAt) >= Date.parse(theirs.lastRunAt);
  const kept = pruneStateForPersist(base).repoScores;
  const prunable = new Set(Object.keys(base.repoScores).filter((repo) => !(repo in kept)));
  const merged = mergeFields(plain(base), plain(accepted), plain(theirs), rootMerge(isOursLater, prunable));
  const state = AgentStateSchema.parse(merged) as AgentState;
  // Newest first: the ledgers' watermark is their first row.
  state.mergedPRs?.sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  state.closedPRs?.sort((a, b) => b.closedAt.localeCompare(a.closedAt));
  state.pickSnapshots = sortedPicks(state.pickSnapshots).slice(-MAX_PICK_SNAPSHOTS);
  // Each side computed its score from its own counts.
  for (const [repo, score] of Object.entries(state.repoScores)) {
    const isMixed = [ours, theirs].every((side) => !isDeepStrictEqual(side.repoScores[repo], score));
    if (isMixed) score.score = calculateScore(score);
  }
  return { state, refusedClaims };
}
