import { describe, expect, it } from 'vitest';
import { PACING_WINDOW_MS, getPacingStatus, isoAt, pacingLines } from './pacing.js';
import type { AgentState } from './state-schema.js';
import { formatSummary } from '../commands/daily-render.js';
import { makeCapacityAssessment, makeDailyDigest } from './test-utils.js';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const HOUR = 60 * 60 * 1000;

/** ISO time `hours` before NOW. */
function ago(hours: number): string {
  return isoAt(NOW - hours * HOUR);
}

function pr(repo: string, number: number, createdAt: string) {
  return { url: `https://github.com/${repo}/pull/${number}`, status: 'healthy', repo, number, createdAt };
}

interface Fixture {
  config?: Partial<AgentState['config']>;
  openPRs?: ReturnType<typeof pr>[];
  mergedPRs?: Array<{ url: string; title: string; mergedAt: string; openedAt?: string }>;
  closedPRs?: Array<{ url: string; title: string; closedAt: string; openedAt?: string }>;
}

function pacingState({ config = {}, openPRs = [], mergedPRs = [], closedPRs = [] }: Fixture): AgentState {
  return {
    config: { githubUsername: 'me', ...config },
    lastDigestAt: ago(1),
    lastDigest: { openPRs, recentlyMergedPRs: [], recentlyClosedPRs: [] },
    closedPRs,
    mergedPRs,
  } as unknown as AgentState;
}

/** Five PRs to five repos, opened 20, 10, 5, 2 and 1 hours ago. */
const FIVE = [20, 10, 5, 2, 1].map((h, i) => pr(`org${i}/proj`, 1, ago(h)));

describe('getPacingStatus (#1911)', () => {
  it('is null when no cap is set, so nothing changes', () => {
    expect(getPacingStatus(pacingState({ openPRs: FIVE }), NOW)).toBeNull();
    expect(getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 0 }, openPRs: FIVE }), NOW)).toBeNull();
  });

  it('is at the PR cap with five PRs in the last 24 hours, freeing when the oldest leaves', () => {
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 5 }, openPRs: FIVE }), NOW);

    expect(status).toEqual({
      prs: { cap: 5, count: 5, atCap: true, freesAt: isoAt(NOW - 20 * HOUR + PACING_WINDOW_MS) },
      countedAt: ago(1),
    });
  });

  it('is below the cap once the oldest PR falls out of the window', () => {
    const later = NOW + 4 * HOUR + 1;
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 5 }, openPRs: FIVE }), later);

    expect(status?.prs).toEqual({ cap: 5, count: 4, atCap: false, freesAt: null });
  });

  it('does not count a PR opened exactly 24 hours ago', () => {
    const openPRs = [pr('a/b', 1, ago(24)), pr('c/d', 1, ago(23.99))];
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 1 }, openPRs }), NOW);

    expect(status?.prs?.count).toBe(1);
  });

  it('frees at the time that brings the count back under the cap when over it', () => {
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 3 }, openPRs: FIVE }), NOW);

    // Five counted, cap three: the three oldest must leave, the third at 5 hours ago.
    expect(status?.prs?.freesAt).toBe(isoAt(NOW - 5 * HOUR + PACING_WINDOW_MS));
  });

  it('never counts PRs to your own repos', () => {
    const openPRs = [...FIVE.slice(0, 4), pr('Me/tool', 9, ago(1))];
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 5 }, openPRs }), NOW);

    expect(status?.prs).toMatchObject({ count: 4, atCap: false });
  });

  it('counts merged PRs from the ledger once, by URL', () => {
    const mergedPRs = [{ url: FIVE[0].url, title: 't', mergedAt: ago(1), openedAt: FIVE[0].createdAt }];
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 9 }, openPRs: FIVE, mergedPRs }), NOW);

    expect(status?.prs?.count).toBe(5);
  });

  it('counts a PR only the closed ledger knows (#2186)', () => {
    const closedPRs = [{ url: 'https://github.com/a/b/pull/1', title: 't', closedAt: ago(1), openedAt: ago(2) }];
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 9 }, closedPRs }), NOW);

    expect(status?.prs?.count).toBe(1);
  });

  it('keeps a dated record when a later one for the same PR has no date (#2186)', () => {
    const mergedPRs = [{ url: FIVE[0].url, title: 't', mergedAt: ago(1) }];
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 9 }, openPRs: FIVE, mergedPRs }), NOW);

    expect(status?.prs?.count).toBe(5);
  });

  it('takes the free time from open times in any order (#2186)', () => {
    const openPRs = [FIVE[3], FIVE[0], FIVE[4], FIVE[1], FIVE[2]];
    const status = getPacingStatus(pacingState({ config: { maxNewPrsPerDay: 5 }, openPRs }), NOW);

    expect(status?.prs?.freesAt).toBe(isoAt(NOW - 20 * HOUR + PACING_WINDOW_MS));
  });

  it('counts a fork for each repo whose first known PR is in the window', () => {
    const openPRs = [pr('new/one', 1, ago(3)), pr('new/one', 2, ago(2)), pr('old/repo', 5, ago(1))];
    const mergedPRs = [{ url: 'https://github.com/old/repo/pull/1', title: 't', mergedAt: ago(500) }];
    const status = getPacingStatus(pacingState({ config: { maxNewForksPerDay: 1 }, openPRs, mergedPRs }), NOW);

    // old/repo had an earlier PR (undated, so older), so no new fork there.
    expect(status).toEqual({
      forks: { cap: 1, count: 1, atCap: true, freesAt: isoAt(NOW - 3 * HOUR + PACING_WINDOW_MS) },
      countedAt: ago(1),
    });
  });

  it('counts the first PR into a repo forked long ago as a new fork: a soft limit', () => {
    const openPRs = [pr('forked-in-2024/proj', 1, ago(1))];
    const status = getPacingStatus(pacingState({ config: { maxNewForksPerDay: 3 }, openPRs }), NOW);

    expect(status?.forks?.count).toBe(1);
  });

  it('frees the fork cap once the first PR of the new repo leaves the window', () => {
    const openPRs = [pr('new/one', 1, ago(3))];
    const later = NOW + 21 * HOUR + 1;
    const status = getPacingStatus(pacingState({ config: { maxNewForksPerDay: 1 }, openPRs }), later);

    expect(status?.forks).toEqual({ cap: 1, count: 0, atCap: false, freesAt: null });
  });
});

describe('pacingLines', () => {
  it('has one line per set cap and none without caps', () => {
    expect(pacingLines(null)).toEqual([]);
    const status = getPacingStatus(
      pacingState({ config: { maxNewPrsPerDay: 5, maxNewForksPerDay: 2 }, openPRs: FIVE.slice(0, 2) }),
      NOW,
    );
    expect(pacingLines(status)).toEqual([
      '2/5 new PRs in the last 24h',
      '2/2 new forks in the last 24h, at the cap until ' + isoAt(NOW - 20 * HOUR + PACING_WINDOW_MS),
    ]);
  });

  it('adds a line to the daily summary only when a cap is set', () => {
    const pacing = { prs: { cap: 5, count: 2, atCap: false, freesAt: null }, countedAt: null };
    const digest = makeDailyDigest();
    expect(formatSummary(digest, makeCapacityAssessment(), [], pacing)).toContain(
      '**Pacing:** 2/5 new PRs in the last 24h',
    );
    expect(formatSummary(digest, makeCapacityAssessment())).not.toContain('Pacing');
  });
});
