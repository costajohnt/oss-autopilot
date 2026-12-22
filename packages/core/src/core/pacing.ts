/**
 * Optional pacing caps (#1911): at most `maxNewPrsPerDay` new PRs and
 * `maxNewForksPerDay` new forks in any rolling 24 hours. Both are unset by
 * default, and nothing here runs then.
 *
 * Counts come from local state only, never a GitHub search:
 *   - PRs: those the tool recorded when it opened them (`recentNewPRs`,
 *     written by `pr-create` and `work release --pr`), plus the open PRs of the last digest
 *     (`createdAt`) and the merged and closed PRs the digest and the outcome
 *     ledger record (`openedAt`), once per URL. A PR opened outside the tool
 *     counts once a `daily` run has seen it.
 *   - Forks: state records no fork creation. A fork is made for the first PR
 *     into a repo, so a counted PR that is the earliest known PR in its repo
 *     counts as one new fork. This is a soft limit: a fork made without a PR
 *     is not seen, and the first PR into a repo forked long ago counts.
 * PRs to the user's own repos never count.
 */

import type { AgentState } from './state-schema.js';
import { isOwnRepo, parseGitHubUrl } from './urls.js';

export const PACING_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface PacingCount {
  cap: number;
  /** New PRs (or forks) in the 24 hours ending now. */
  count: number;
  atCap: boolean;
  /** When the count drops below the cap again; null when it is below the cap now. */
  freesAt: string | null;
}

export interface PacingStatus {
  /** Present when `maxNewPrsPerDay` is set above 0. */
  prs?: PacingCount;
  /** Present when `maxNewForksPerDay` is set above 0. */
  forks?: PacingCount;
  /** When the digest the counts come from was made; null before the first `daily` run. */
  countedAt: string | null;
}

interface OpenedPR {
  repo: string;
  openedAtMs: number | null;
}

/** ISO time of an epoch-ms value. */
export function isoAt(ms: number): string {
  const date = new Date(ms);
  return date.toISOString();
}

/** Each recorded PR's URL with its open time, from the digest and the outcome ledger. */
function recordedPRs(state: Readonly<AgentState>): Array<{ url: string; at?: string }> {
  const digest = state.lastDigest;
  return [
    ...(state.recentNewPRs ?? []).map((pr) => ({ url: pr.url, at: pr.openedAt })),
    ...(digest?.openPRs ?? []).map((pr) => ({ url: pr.url, at: pr.createdAt })),
    ...(digest?.recentlyMergedPRs ?? []).map((pr) => ({ url: pr.url, at: pr.openedAt })),
    ...(digest?.recentlyClosedPRs ?? []).map((pr) => ({ url: pr.url, at: pr.openedAt })),
    ...(state.mergedPRs ?? []).map((pr) => ({ url: pr.url, at: pr.openedAt })),
    ...(state.closedPRs ?? []).map((pr) => ({ url: pr.url, at: pr.openedAt })),
  ];
}

/** Epoch ms of a stamp; null when absent or unparseable. */
function parseTime(at: string | undefined): number | null {
  const ms = at ? Date.parse(at) : NaN;
  return Number.isNaN(ms) ? null : ms;
}

/** Every PR to a repo the user does not own, once each, with when it was opened (null when not recorded). */
function knownPRs(state: Readonly<AgentState>, login: string): Map<string, OpenedPR> {
  const byUrl = new Map<string, OpenedPR>();
  for (const { url, at } of recordedPRs(state)) {
    const parsed = parseGitHubUrl(url);
    const key = url.toLowerCase();
    const isOwn = parsed !== null && login !== '' && isOwnRepo(parsed.owner, login);
    // A dated record wins over an undated one for the same PR.
    if (parsed && !isOwn && byUrl.get(key)?.openedAtMs == null) {
      byUrl.set(key, { repo: `${parsed.owner}/${parsed.repo}`.toLowerCase(), openedAtMs: parseTime(at) });
    }
  }
  return byUrl;
}

/**
 * Open times inside the window ending at `nowMs`; a PR opened exactly 24 hours ago is out.
 * A time in the future (another host's clock runs ahead) counts as now: the PR exists.
 */
function inWindow(times: number[], nowMs: number): number[] {
  const clamped = times.map((t) => Math.min(t, nowMs));
  // eslint-disable-next-line unicorn/no-array-sort -- sorts the fresh array filter() returns; toSorted needs lib es2023, which core does not target
  return clamped.filter((t) => t > nowMs - PACING_WINDOW_MS).sort((a, b) => a - b);
}

/** New forks: the earliest known PR of each repo. A PR without an open time is older than any dated one. */
function forkTimes(prs: Map<string, OpenedPR>): number[] {
  const earliest = new Map<string, number | null>();
  for (const pr of prs.values()) {
    const seen = earliest.get(pr.repo);
    const isEarlier = seen === undefined || pr.openedAtMs === null || (seen !== null && pr.openedAtMs < seen);
    if (isEarlier) earliest.set(pr.repo, pr.openedAtMs);
  }
  const times: number[] = [];
  for (const t of earliest.values()) if (t !== null) times.push(t);
  return times;
}

function pacingCount(cap: number, times: number[], nowMs: number): PacingCount {
  const counted = inWindow(times, nowMs);
  const count = counted.length;
  // Below the cap again once the (count - cap + 1) oldest have left the window.
  const freesAt = count >= cap ? isoAt(counted[count - cap] + PACING_WINDOW_MS) : null;
  return { atCap: freesAt !== null, cap, count, freesAt };
}

/** The pacing caps that are set, with their counts; null when neither is set. */
export function getPacingStatus(state: Readonly<AgentState>, nowMs = Date.now()): PacingStatus | null {
  const { maxNewPrsPerDay = 0, maxNewForksPerDay = 0, githubUsername = '' } = state.config ?? {};
  if (maxNewPrsPerDay <= 0 && maxNewForksPerDay <= 0) return null;
  const prs = knownPRs(state, githubUsername);
  const dated: number[] = [];
  for (const pr of prs.values()) if (pr.openedAtMs !== null) dated.push(pr.openedAtMs);
  return {
    ...(maxNewPrsPerDay > 0 && { prs: pacingCount(maxNewPrsPerDay, dated, nowMs) }),
    ...(maxNewForksPerDay > 0 && { forks: pacingCount(maxNewForksPerDay, forkTimes(prs), nowMs) }),
    countedAt: state.lastDigestAt ?? null,
  };
}

function pacingLine(c: PacingCount, what: string): string {
  const until = c.freesAt ? `, at the cap until ${c.freesAt}` : '';
  return `${c.count}/${c.cap} new ${what} in the last 24h${until}`;
}

/** One line per set cap, e.g. `3/5 new PRs in the last 24h`; empty when no cap is set. */
export function pacingLines(pacing: PacingStatus | null): string[] {
  if (!pacing) return [];
  return [
    ...(pacing.prs ? [pacingLine(pacing.prs, 'PRs')] : []),
    ...(pacing.forks ? [pacingLine(pacing.forks, 'forks')] : []),
  ];
}
