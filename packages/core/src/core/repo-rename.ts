/**
 * Following a repo that GitHub moved to a new owner or name (#2198).
 *
 * State names repos in many places: ledgers, shelves, overrides, dismissals,
 * claims, tracked issues, policies, exclusions, the last digest. Whatever
 * keeps the old name stops applying, so the whole state is walked and every
 * value and key that is the repo's name or a URL in it is rewritten, fields a
 * newer release added included. Where both names have an entry for the same
 * thing, {@link settleConfig} and {@link settleLists} decide first which one stays.
 */

import { debug } from './logger.js';
import { findRefKey, issueRefKey } from './urls.js';
import type { AgentState } from './types.js';

const MODULE = 'repo-rename';

const GITHUB = 'https://github.com/';

/** Text and names that are not a repo's, even when they read like one. */
const VERBATIM_KEYS = new Set(['title', 'branch', 'session', 'pushedRef']);

/** Old name to new name, for a value and for a key. */
interface Renamer {
  /** `value` with the repo's name or URL prefix replaced; `value` itself when it names something else. */
  value: (value: string) => string;
  /** The same for a key of the map stored as `mapName`. */
  key: (key: string, mapName: string) => string;
}

function makeRenamer(from: string, to: string): Renamer {
  const name = from.toLowerCase();
  const url = `${GITHUB}${name}`;
  const value = (text: string): string => {
    const lower = text.toLowerCase();
    if (lower === name) return to;
    if (lower.startsWith(`${name}#`)) return to + text.slice(name.length);
    const isUrl = lower === url || ['/', '#', '?'].some((end) => lower.startsWith(url + end));
    return isUrl ? `${GITHUB}${to}${text.slice(url.length)}` : text;
  };
  const key = (text: string, mapName: string): string => {
    const renamed = value(text);
    // Policies and `owner/repo#N` refs are looked up in lower case.
    const isLowerCased = !renamed.startsWith(GITHUB) && (mapName === 'repoPolicies' || text.includes('#'));
    return renamed !== text && isLowerCased ? renamed.toLowerCase() : renamed;
  };
  return { value, key };
}

/** `list` without the strings that a rewrite made equal to an earlier one. */
function withoutRepeats(list: unknown[]): unknown[] {
  const seen = new Set<string>();
  return list.filter((entry) => {
    if (typeof entry !== 'string') return true;
    const isNew = !seen.has(entry.toLowerCase());
    seen.add(entry.toLowerCase());
    return isNew;
  });
}

function rewriteList(list: unknown[], rename: Renamer, name: string): unknown[] {
  const items = list.map((item) => rewrite(item, rename, name));
  return items.every((item, i) => item === list[i]) ? list : withoutRepeats(items);
}

function rewriteMap(map: object, rename: Renamer, name: string): object {
  let isChanged = false;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(map)) {
    const renamed = rename.key(key, name);
    const rewritten = rewrite<unknown>(value, rename, key);
    if (renamed !== key || rewritten !== value) isChanged = true;
    // When both names have an entry, the one under the new name stays.
    const isTaken = renamed !== key && Object.hasOwn(map, renamed);
    if (!isTaken) out[renamed] = rewritten;
  }
  return isChanged ? out : map;
}

/** A copy of `node`, stored as `name`, with every name in it rewritten; `node` itself when nothing changed. */
function rewrite<T>(node: T, rename: Renamer, name = ''): T {
  if (typeof node === 'string') return (VERBATIM_KEYS.has(name) ? node : rename.value(node)) as T;
  if (Array.isArray(node)) return rewriteList(node, rename, name) as T;
  return node !== null && typeof node === 'object' ? (rewriteMap(node, rename, name) as T) : node;
}

/** Whether `a` is the later of two ISO stamps; an unreadable one is the earlier. */
function isLater(a: string, b: string): boolean {
  return (Date.parse(a) || 0) > (Date.parse(b) || 0);
}

/** Of two entries of a URL- or ref-keyed map that will share a key, delete the older. Returns the deleted keys. */
function dropOlder<T>(map: Record<string, T> = {}, rename: Renamer, stampOf: (value: T) => string): string[] {
  const dropped: string[] = [];
  const keys = Object.keys(map);
  for (const key of keys) {
    const renamed = rename.key(key, '');
    const other = renamed === key ? undefined : findRefKey(map, renamed);
    if (other === undefined || other === key) continue;
    const older = isLater(stampOf(map[key]), stampOf(map[other])) ? other : key;
    delete map[older];
    dropped.push(older);
  }
  return dropped;
}

/**
 * Drop the list entries under the new name that an entry under the old name
 * repeats. The old one stays: it has the older stamps (when a PR was opened,
 * what was predicted for it), and `merge` can take over what is newer.
 */
function dropRepeated<T>(
  list: T[],
  rename: Renamer,
  toUrl: (item: T) => string,
  merge?: (kept: T, dropped: T) => void,
): T[] {
  const moved = new Map<string, T>();
  for (const item of list) {
    const url = rename.value(toUrl(item));
    if (url !== toUrl(item)) moved.set(issueRefKey(url) ?? url, item);
  }
  if (moved.size === 0) return list;
  return list.filter((item) => {
    const kept = moved.get(issueRefKey(toUrl(item)) ?? toUrl(item));
    if (kept === undefined || kept === item) return true;
    merge?.(kept, item);
    return false;
  });
}

/** Fields of a stored policy that decide between two of them; the record itself may be a newer release's. */
interface PolicyRank {
  aiPolicy?: unknown;
  reviewedByUser?: unknown;
  updatedAt?: unknown;
}

/** The user's own record first, then a ban, then the later one. */
export function isStrongerPolicy(a: PolicyRank | null, b: PolicyRank | null): boolean {
  if (!a || !b) return Boolean(a);
  const isReviewed = a.reviewedByUser === true;
  if (isReviewed !== (b.reviewedByUser === true)) return isReviewed;
  const isBan = a.aiPolicy === 'banned';
  if (!isReviewed && isBan !== (b.aiPolicy === 'banned')) return isBan;
  return isLater(String(a.updatedAt), String(b.updatedAt));
}

/** Where both names have a policy, delete the one under the new name if the other is to stay. */
function settlePolicies(policies: Record<string, unknown> = {}, rename: Renamer): void {
  const keys = Object.keys(policies);
  for (const key of keys) {
    const renamed = rename.key(key, 'repoPolicies');
    if (renamed === key || !Object.hasOwn(policies, renamed)) continue;
    if (isStrongerPolicy(policies[key] as PolicyRank, policies[renamed] as PolicyRank)) delete policies[renamed];
  }
}

/** Where both names have a dismissal, override or shelve record for one PR, delete the older. */
function settleConfig(config: AgentState['config'], rename: Renamer): void {
  const dropped = dropOlder(config.dismissedIssues, rename, (at) => at);
  // A dismissed head belongs to the dismissal it was recorded with, so it goes with it.
  for (const url of dropped) delete config.dismissedPRHeads[url];
  dropOlder(config.statusOverrides, rename, (override) => override.setAt);
  dropOlder(config.shelvedPRInfo, rename, (info) => info.at);
}

const urlOf = (entry: { url: string }) => entry.url;

/** List each PR and issue once. Work claims are all kept: two sessions that took one item under two names must show. */
function settleLists(state: AgentState, rename: Renamer): void {
  if (state.mergedPRs) state.mergedPRs = dropRepeated(state.mergedPRs, rename, urlOf);
  if (state.closedPRs) state.closedPRs = dropRepeated(state.closedPRs, rename, urlOf);
  if (state.recentNewPRs) state.recentNewPRs = dropRepeated(state.recentNewPRs, rename, urlOf);
  state.searchSeen = dropRepeated(state.searchSeen, rename, urlOf);
  state.pickSnapshots = dropRepeated(state.pickSnapshots, rename, (pick) => pick.issueUrl);
  state.activeIssues = dropRepeated(state.activeIssues, rename, urlOf, (kept, dropped) => {
    // `updatedAt` is the claim stamp: the later claim must not look like the earlier one (#1863).
    if (isLater(dropped.updatedAt, kept.updatedAt)) Object.assign(kept, dropped, { url: kept.url, repo: kept.repo });
  });
}

/**
 * Rename `from` (`owner/repo`) to `to` everywhere in `state`, in place. When
 * both names have a repo score, the one under the new name stays, so the
 * repo is not counted twice.
 */
export function renameRepo(state: AgentState, from: string, to: string): void {
  const rename = makeRenamer(from, to);
  settleConfig(state.config, rename);
  settlePolicies(state.repoPolicies, rename);
  settleLists(state, rename);
  Object.assign(state, rewrite(state, rename));
  debug(MODULE, `Renamed transferred repo ${from} → ${to}`);
}
