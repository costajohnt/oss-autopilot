/**
 * Carrying a machine's own choices into a Gist it connects to (#2157).
 *
 * Connecting to an existing state Gist replaces the local state with the
 * Gist's. The entries that keep repos and notifications away are merged in
 * first: without that, a repo excluded or banned on this machine becomes
 * eligible again with no message.
 */

import { DEFAULT_CONFIG, type AgentState } from './types.js';
import { findRefKey, issueRefKey } from './urls.js';

/** `owner/repo` or org lists where a missing entry makes something eligible again. */
const PROTECTIVE_LISTS = ['excludeRepos', 'excludeOrgs', 'aiPolicyBlocklist', 'keepForks'] as const;

export interface AdoptionMerge {
  /** The Gist state with this machine's entries added. */
  state: AgentState;
  /** What was added, one line per setting; empty when the Gist already had everything. */
  added: string[];
}

function mergeLists(config: AgentState['config'], local: AgentState['config']): string[] {
  const added: string[] = [];
  for (const key of PROTECTIVE_LISTS) {
    const current = config[key] ?? [];
    // A schema default is nobody's choice, so it must not come back over a removal made elsewhere.
    const known = new Set([...current, ...(DEFAULT_CONFIG[key] ?? [])].map((entry) => entry.toLowerCase()));
    const missing = (local[key] ?? []).filter((entry) => !known.has(entry.toLowerCase()));
    if (missing.length === 0) continue;
    config[key] = [...current, ...missing];
    added.push(`${key}: ${missing.join(', ')}`);
  }
  return added;
}

/** Dismissals the Gist lacks, or holds with an older stamp; returns their URLs. */
function mergeDismissals(config: AgentState['config'], local: AgentState['config']): string[] {
  const added: string[] = [];
  const dismissals = Object.entries(local.dismissedIssues);
  for (const [url, dismissedAt] of dismissals) {
    const key = findRefKey(config.dismissedIssues, url);
    if (key !== undefined && Date.parse(config.dismissedIssues[key]) >= Date.parse(dismissedAt)) continue;
    config.dismissedIssues[key ?? url] = dismissedAt;
    // A head belongs to the dismissal it was recorded with: an older one must not outlive it.
    if (Object.hasOwn(local.dismissedPRHeads, url)) config.dismissedPRHeads[key ?? url] = local.dismissedPRHeads[url];
    else delete config.dismissedPRHeads[key ?? url];
    added.push(url);
  }
  return added;
}

/** The key of a PR in `shelvedPRInfo`, the same for any form of its URL. */
export function shelveKeyOf(url: string): string {
  return issueRefKey(url) ?? url;
}

/** Shelved PRs the Gist lacks; returns their URLs. */
function mergeShelves(config: AgentState['config'], local: AgentState['config']): string[] {
  const shelved = new Set((config.shelvedPRUrls ?? []).map((url) => shelveKeyOf(url)));
  const missing = (local.shelvedPRUrls ?? []).filter((url) => !shelved.has(shelveKeyOf(url)));
  if (missing.length === 0) return [];
  config.shelvedPRUrls = [...(config.shelvedPRUrls ?? []), ...missing];
  for (const url of missing) {
    const info = local.shelvedPRInfo?.[shelveKeyOf(url)];
    if (info) config.shelvedPRInfo = { ...config.shelvedPRInfo, [shelveKeyOf(url)]: info };
  }
  return missing;
}

/** What `other` holds and `state` lacks, one line per kind, for a notice about a copy that was replaced (#2197). */
export function entriesMissing(state: AgentState, other: AgentState): string[] {
  const { added } = mergeLocalChoices(state, other);
  const claims = other.workClaims
    .filter((claim) => state.workClaims.every((own) => own.url !== claim.url || own.session !== claim.session))
    .map((claim) => `${claim.url} (session ${claim.session})`);
  if (claims.length > 0) added.push(`work claims: ${claims.join(', ')}`);
  const overrides = Object.entries(other.config.statusOverrides ?? {})
    .filter(([url, { setAt }]) => state.config.statusOverrides?.[url]?.setAt !== setAt)
    .map(([url, { status }]) => `${url} (${status})`);
  if (overrides.length > 0) added.push(`status overrides: ${overrides.join(', ')}`);
  return added;
}

/**
 * Add this machine's exclusions, blocklist, `keepForks`, dismissals and
 * shelves to the Gist's state. Only adds: nothing the Gist holds is removed,
 * and everything else (settings, history, scores) is the Gist's. `added`
 * names every entry, so the user can tell which dismissal or shelf came back.
 */
export function mergeLocalChoices(gist: AgentState, local: AgentState): AdoptionMerge {
  const state = structuredClone(gist);
  const added = mergeLists(state.config, local.config);
  const dismissals = mergeDismissals(state.config, local.config);
  if (dismissals.length > 0) added.push(`dismissals: ${dismissals.join(', ')}`);
  const shelves = mergeShelves(state.config, local.config);
  if (shelves.length > 0) added.push(`shelved PRs: ${shelves.join(', ')}`);
  return { state, added };
}
