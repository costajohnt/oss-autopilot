/**
 * Tests for `computeStrategy` (#1243).
 *
 * Pin the deterministic compute layer (style classification, language
 * weighting, capacity overextension, trajectory direction). The
 * interpretive narrative belongs to the agent prompt and is not under
 * test here.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  computeStrategy,
  shouldComputeStrategy,
  STRATEGY_CADENCE_DAYS,
  STRATEGY_CADENCE_MERGED_DELTA,
  STRATEGY_MIN_PRS,
} from './strategy.js';
import { AgentStateSchema } from './state-schema.js';
import type { AgentState } from './state-schema.js';

function makeMergedPR(repo: string, n: number, opts: { title?: string; mergedAt?: string } = {}) {
  return {
    url: `https://github.com/${repo}/pull/${n}`,
    title: opts.title ?? `feat: PR #${n}`,
    mergedAt: opts.mergedAt ?? new Date().toISOString(),
  };
}

function makeState(
  // Same shape as test-utils' makeAgentState: config may be partial because
  // AgentStateSchema.parse fills the remaining defaults.
  overrides: Omit<Partial<AgentState>, 'config'> & { config?: Partial<AgentState['config']> } = {},
): AgentState {
  return AgentStateSchema.parse({ version: 4, ...overrides });
}

describe('computeStrategy — minimum data gate', () => {
  it('returns null when fewer than STRATEGY_MIN_PRS merged PRs are tracked', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: STRATEGY_MIN_PRS - 1 }, (_, i) => makeMergedPR('o/r', i + 1)),
    });
    expect(computeStrategy(state)).toBeNull();
  });

  it('returns a result at exactly STRATEGY_MIN_PRS merged PRs', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: STRATEGY_MIN_PRS }, (_, i) => makeMergedPR('o/r', i + 1)),
    });
    expect(computeStrategy(state)).not.toBeNull();
  });
});

describe('computeStrategy — profile', () => {
  it('classifies a heavy single-repo contributor as maintainer', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 12 }, (_, i) => makeMergedPR('vercel/next.js', i + 1)),
    });
    const result = computeStrategy(state);
    expect(result?.profile.style).toBe('maintainer');
    expect(result?.profile.favoriteRepos).toEqual(['vercel/next.js']);
  });

  it('classifies a 4+ repo contributor as generalist', () => {
    const state = makeState({
      mergedPRs: [
        ...Array.from({ length: 3 }, (_, i) => makeMergedPR('a/r', i + 1)),
        ...Array.from({ length: 3 }, (_, i) => makeMergedPR('b/r', i + 1)),
        ...Array.from({ length: 3 }, (_, i) => makeMergedPR('c/r', i + 1)),
        ...Array.from({ length: 3 }, (_, i) => makeMergedPR('d/r', i + 1)),
      ],
    });
    const result = computeStrategy(state);
    expect(result?.profile.style).toBe('generalist');
    expect(result?.profile.favoriteRepos).toHaveLength(4);
  });

  it('weights primary languages by repo PR count', () => {
    const repoScore = (language: string) => ({
      repo: 'placeholder',
      score: 7,
      mergedPRCount: 0,
      closedWithoutMergeCount: 0,
      avgResponseDays: null,
      lastEvaluatedAt: new Date().toISOString(),
      signals: {
        hasActiveMaintainers: true,
        isResponsive: true,
        hasHostileComments: false,
      },
      language,
    });
    const state = makeState({
      mergedPRs: [
        ...Array.from({ length: 5 }, (_, i) => makeMergedPR('a/r', i + 1)),
        ...Array.from({ length: 5 }, (_, i) => makeMergedPR('b/r', i + 1)),
      ],
      repoScores: {
        'a/r': repoScore('TypeScript'),
        'b/r': repoScore('Go'),
      },
    });
    const result = computeStrategy(state);
    expect(result?.profile.primaryLanguages.sort()).toEqual(['Go', 'TypeScript'].sort());
  });

  it('computes merge rate from merged + closed totals', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      closedPRs: [
        { url: 'https://github.com/a/r/pull/100', title: 'closed', closedAt: new Date().toISOString() },
        { url: 'https://github.com/a/r/pull/101', title: 'closed', closedAt: new Date().toISOString() },
      ],
    });
    const result = computeStrategy(state);
    expect(result?.profile.totalPRs).toBe(12);
    expect(result?.profile.mergedCount).toBe(10);
    expect(result?.profile.mergeRate).toBeCloseTo(10 / 12);
  });
});

/** The result for ten merges with these titles, repeated to reach the minimum. */
function forTitles(titles: string[]) {
  const mergedPRs = Array.from({ length: 10 }, (_, i) =>
    makeMergedPR('a/r', i + 1, { title: titles[i % titles.length] }),
  );
  return computeStrategy(makeState({ mergedPRs }));
}

/** The trend for stored counts as the app writes them: only months that had a merge. */
function trend(monthlyMergedCounts: Record<string, number>) {
  const mergedPRs = Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1));
  return computeStrategy(makeState({ mergedPRs, monthlyMergedCounts }))?.patterns.trajectoryDirection;
}

describe('computeStrategy — pr type distribution', () => {
  it('classifies titles by Conventional Commits prefix and keyword fallbacks', () => {
    const recent = new Date().toISOString();
    const state = makeState({
      mergedPRs: [
        makeMergedPR('a/r', 1, { title: 'docs: update README', mergedAt: recent }),
        makeMergedPR('a/r', 2, { title: 'fix(api): correct timeout', mergedAt: recent }),
        makeMergedPR('a/r', 3, { title: 'feat: add login', mergedAt: recent }),
        makeMergedPR('a/r', 4, { title: 'refactor: simplify state machine', mergedAt: recent }),
        makeMergedPR('a/r', 5, { title: 'test: cover edge case', mergedAt: recent }),
        makeMergedPR('a/r', 6, { title: 'crash on null payload', mergedAt: recent }),
        makeMergedPR('a/r', 7, { title: 'add support for foo', mergedAt: recent }),
        makeMergedPR('a/r', 8, { title: 'something else entirely', mergedAt: recent }),
        makeMergedPR('a/r', 9, { title: 'docs: another doc fix', mergedAt: recent }),
        makeMergedPR('a/r', 10, { title: 'feat: another feature', mergedAt: recent }),
      ],
    });
    const dist = computeStrategy(state)?.patterns.prTypeDistribution;
    // `add support for foo` keyword-falls-through to features (catches
    // the `add` / `support` heuristic), so 3 features total.
    expect(dist?.docs).toBe(2);
    expect(dist?.fixes).toBe(2);
    expect(dist?.features).toBe(3);
    expect(dist?.refactors).toBe(1);
    expect(dist?.tests).toBe(1);
    expect(dist?.other).toBe(1);
  });

  it.each([
    ['Update docs for x', 'docs'],
    ['Improve documentation', 'docs'],
    ['Documents the retry option', 'docs'],
    ['Correct typos in the READMEs', 'docs'],
    ['Fixes the pager', 'fixes'],
    ['Two bugs in the parser', 'fixes'],
    ['Server crashes on start', 'fixes'],
    ['Adds z', 'features'],
    ['Implemented retries', 'features'],
    ['Introduces a cache', 'features'],
    ['Renamed the helpers', 'refactors'],
    ['Simplifies the loader', 'refactors'],
    ['Clean up the loader', 'refactors'],
    ['More tests', 'tests'],
    ['Specs for the loader', 'tests'],
    ['Use the latest runtime', 'other'],
    ['Resize document uploads', 'other'],
  ] as const)('classifies "%s" as %s (#2169)', (title, type) => {
    expect(forTitles([title])?.patterns.prTypeDistribution[type]).toBe(10);
  });

  it('recommends only issue types the user has merged PRs of (#2169)', () => {
    expect(forTitles(['Bump the runtime'])?.recommendations.issueTypes).toEqual([]);
    expect(forTitles(['Bump the runtime', 'test: a'])?.recommendations.issueTypes).toEqual(['tests']);
    expect(forTitles(['fix: a', 'fix: b', 'feat: c'])?.recommendations.issueTypes).toEqual(['fixes', 'features']);
  });

  it('excludes PRs older than the recent window from distribution', () => {
    const state = makeState({
      mergedPRs: [
        ...Array.from({ length: 9 }, (_, i) =>
          makeMergedPR('a/r', i + 1, {
            title: 'feat: recent',
            mergedAt: new Date().toISOString(),
          }),
        ),
        makeMergedPR('a/r', 10, {
          title: 'feat: ancient',
          mergedAt: new Date('2020-01-01').toISOString(),
        }),
      ],
    });
    const dist = computeStrategy(state)?.patterns.prTypeDistribution;
    expect(dist?.features).toBe(9);
  });
});

describe('computeStrategy — capacity', () => {
  it('flags overExtended when dormant PRs span 2+ repos', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      lastDigest: {
        generatedAt: new Date().toISOString(),
        openPRs: [],
        needsAddressingPRs: [],
        waitingOnMaintainerPRs: [
          {
            url: 'https://github.com/x/y/pull/1',
            repo: 'x/y',
            number: 1,
            status: 'waiting_on_maintainer',
            stalenessTier: 'dormant',
          },
          {
            url: 'https://github.com/m/n/pull/2',
            repo: 'm/n',
            number: 2,
            status: 'waiting_on_maintainer',
            stalenessTier: 'dormant',
          },
        ] as any,
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 5, totalNeedingAttention: 2, totalMergedAllTime: 10, mergeRate: 1 },
      },
    });
    const cap = computeStrategy(state)?.capacity;
    expect(cap?.overExtended).toBe(true);
    expect(cap?.suggestedAction).toBe('follow_up_dormant');
  });

  it('does not flag overExtended when dormant PRs are all in one repo', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      lastDigest: {
        generatedAt: new Date().toISOString(),
        openPRs: [],
        needsAddressingPRs: [],
        waitingOnMaintainerPRs: [
          {
            url: 'https://github.com/x/y/pull/1',
            repo: 'x/y',
            number: 1,
            status: 'waiting_on_maintainer',
            stalenessTier: 'dormant',
          },
          {
            url: 'https://github.com/x/y/pull/2',
            repo: 'x/y',
            number: 2,
            status: 'waiting_on_maintainer',
            stalenessTier: 'dormant',
          },
        ] as any,
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 5, totalNeedingAttention: 2, totalMergedAllTime: 10, mergeRate: 1 },
      },
    });
    const cap = computeStrategy(state)?.capacity;
    expect(cap?.overExtended).toBe(false);
  });

  it('derives the waiting bucket from openPRs through the override map (#1416)', () => {
    // Dashboard-written digests keep RAW statuses in openPRs; a live
    // override flipping needs_addressing -> waiting must count as dormant.
    // The override is keyed by another form of the PR's URL (#2001).
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      config: {
        statusOverrides: {
          'https://github.com/X/Y/issues/1': {
            status: 'waiting_on_maintainer',
            setAt: '2026-05-02T00:00:00Z',
            lastActivityAt: '2026-05-01T00:00:00Z',
          },
        },
      },
      lastDigest: {
        generatedAt: new Date().toISOString(),
        openPRs: [
          {
            url: 'https://github.com/x/y/pull/1',
            repo: 'x/y',
            number: 1,
            status: 'needs_addressing',
            stalenessTier: 'dormant',
            updatedAt: '2026-05-01T00:00:00Z',
          },
          {
            url: 'https://github.com/m/n/pull/2',
            repo: 'm/n',
            number: 2,
            status: 'waiting_on_maintainer',
            stalenessTier: 'dormant',
            updatedAt: '2026-05-01T00:00:00Z',
          },
        ] as any,
        needsAddressingPRs: [],
        // Stored raw-basis array deliberately disagrees — it must be ignored
        // when openPRs is available.
        waitingOnMaintainerPRs: [
          {
            url: 'https://github.com/m/n/pull/2',
            repo: 'm/n',
            number: 2,
            status: 'waiting_on_maintainer',
            stalenessTier: 'dormant',
          },
        ] as any,
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 2, totalNeedingAttention: 0, totalMergedAllTime: 10, mergeRate: 1 },
      },
    });
    const cap = computeStrategy(state)?.capacity;
    // Both PRs are waiting on the override-applied basis, across 2 repos.
    expect(cap?.dormantPRCount).toBe(2);
    expect(cap?.overExtended).toBe(true);
  });

  it('ignores a stale override (newer PR activity) when deriving the waiting bucket', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      config: {
        statusOverrides: {
          'https://github.com/x/y/pull/1': {
            status: 'waiting_on_maintainer',
            setAt: '2026-04-02T00:00:00Z',
            lastActivityAt: '2026-04-01T00:00:00Z',
          },
        },
      },
      lastDigest: {
        generatedAt: new Date().toISOString(),
        openPRs: [
          // Activity is NEWER than the override's lastActivityAt: same rule
          // as getStatusOverride, the override no longer applies.
          {
            url: 'https://github.com/x/y/pull/1',
            repo: 'x/y',
            number: 1,
            status: 'needs_addressing',
            stalenessTier: 'dormant',
            updatedAt: '2026-05-01T00:00:00Z',
          },
        ] as any,
        needsAddressingPRs: [],
        waitingOnMaintainerPRs: [] as any,
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 1, totalNeedingAttention: 1, totalMergedAllTime: 10, mergeRate: 1 },
      },
    });
    const cap = computeStrategy(state)?.capacity;
    expect(cap?.dormantPRCount).toBe(0);
  });

  it('keeps an override when only updatedAt moved past it, matching daily (#1713)', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      config: {
        statusOverrides: {
          'https://github.com/x/y/pull/1': {
            status: 'waiting_on_maintainer',
            setAt: '2026-04-02T00:00:00Z',
            lastActivityAt: '2026-04-01T00:00:00Z',
          },
        },
      },
      lastDigest: {
        generatedAt: new Date().toISOString(),
        openPRs: [
          // updatedAt moved (base branch advanced), but the latest commit is
          // older than the override, so daily's latestActivityAt keeps it.
          {
            url: 'https://github.com/x/y/pull/1',
            repo: 'x/y',
            number: 1,
            status: 'needs_addressing',
            stalenessTier: 'dormant',
            updatedAt: '2026-05-01T00:00:00Z',
            latestCommitDate: '2026-03-30T00:00:00Z',
          },
        ] as any,
        needsAddressingPRs: [],
        waitingOnMaintainerPRs: [] as any,
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 1, totalNeedingAttention: 1, totalMergedAllTime: 10, mergeRate: 1 },
      },
    });
    const cap = computeStrategy(state)?.capacity;
    expect(cap?.dormantPRCount).toBe(1);
  });

  it.each(['active', 'approaching_dormant', undefined])(
    'does not count a waiting PR as dormant when its tier is %s (#2169)',
    (stalenessTier) => {
      const waiting = ['x/y', 'm/n'].map((repo) => ({
        repo,
        stalenessTier,
        url: `https://github.com/${repo}/pull/1`,
        number: 1,
        status: 'waiting_on_maintainer',
      }));
      const mergedPRs = Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1));
      const lastDigest = {
        generatedAt: '2026-05-01T00:00:00Z',
        openPRs: waiting,
        needsAddressingPRs: [],
        waitingOnMaintainerPRs: waiting,
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 2, totalNeedingAttention: 0, totalMergedAllTime: 10, mergeRate: 1 },
      };
      // Read from openPRs, and from the stored bucket of a digest without them.
      for (const digest of [lastDigest, { ...lastDigest, openPRs: [] }]) {
        const state = makeState({ mergedPRs, lastDigest: digest as any });
        expect(computeStrategy(state)?.capacity).toEqual({
          openPRCount: 2,
          dormantPRCount: 0,
          dormantRepoCount: 0,
          overExtended: false,
          suggestedAction: null,
        });
      }
    },
  );

  it('suggests open_more when no PRs are open and no dormant follow-ups', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      lastDigest: {
        generatedAt: new Date().toISOString(),
        openPRs: [],
        needsAddressingPRs: [],
        waitingOnMaintainerPRs: [],
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 0, totalNeedingAttention: 0, totalMergedAllTime: 10, mergeRate: 1 },
      },
    });
    expect(computeStrategy(state)?.capacity.suggestedAction).toBe('open_more');
  });
});

describe('computeStrategy — trajectory', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-04T00:00:00Z') });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not read merges from last year as growth (#2169)', () => {
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
    const firstHalf2025 = { '2025-01': 1, '2025-02': 1, '2025-03': 1, '2025-04': 5, '2025-05': 5, '2025-06': 5 };
    expect(trend(firstHalf2025)).toBe('steady');
  });

  it('counts a month without merges as 0 (#2169)', () => {
    expect(trend({ '2025-09': 3, '2025-10': 3, '2025-11': 3, '2026-02': 2 })).toBe('declining');
    expect(trend({ '2025-09': 1, '2026-02': 3 })).toBe('growing');
  });

  it('leaves out the current, unfinished month (#2169)', () => {
    const steady = { '2025-09': 4, '2025-10': 4, '2025-11': 4, '2025-12': 4, '2026-01': 4, '2026-02': 4 };
    expect(trend(steady)).toBe('steady');
    expect(trend({ ...steady, '2026-03': 40 })).toBe('steady');
  });

  it('ends the calendar at the last digest: months nobody fetched are not 0', () => {
    vi.setSystemTime(new Date('2026-12-22T00:00:00Z'));
    const months = ['2026-03', '2026-04', '2026-05', '2026-06', '2026-07', '2026-08', '2026-09'];
    const strategyAt = (generatedAt: string) =>
      computeStrategy(
        makeState({
          mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
          monthlyMergedCounts: Object.fromEntries(months.map((month) => [month, 4])),
          lastDigest: {
            generatedAt,
            openPRs: [],
            needsAddressingPRs: [],
            waitingOnMaintainerPRs: [],
            recentlyClosedPRs: [],
            recentlyMergedPRs: [],
            shelvedPRs: [],
            autoUnshelvedPRs: [],
            summary: { totalActivePRs: 0, totalNeedingAttention: 0, totalMergedAllTime: 28, mergeRate: 1 },
          },
        }),
      );

    const stale = strategyAt('2026-09-30T12:00:00Z');
    expect(stale?.patterns.trajectoryDirection).toBe('steady');
    expect(stale?.recommendations.avoidPatterns).toEqual([]);
    // A fresh digest did fetch those months, so they really are empty.
    expect(strategyAt('2026-12-22T00:00:00Z')?.patterns.trajectoryDirection).toBe('declining');
    // An unreadable date falls back to today.
    expect(strategyAt('not a date')?.patterns.trajectoryDirection).toBe('declining');
  });

  it('returns steady when monthly history is too thin', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
    });
    expect(computeStrategy(state)?.patterns.trajectoryDirection).toBe('steady');
  });

  it('returns growing when recent 3-month merge count is >=20% above prior 3 months', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      monthlyMergedCounts: {
        '2025-09': 1,
        '2025-10': 2,
        '2025-11': 1,
        '2025-12': 4,
        '2026-01': 5,
        '2026-02': 6,
      },
    });
    expect(computeStrategy(state)?.patterns.trajectoryDirection).toBe('growing');
  });

  it('returns declining when recent 3-month merge count is <=20% below prior 3 months', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: 10 }, (_, i) => makeMergedPR('a/r', i + 1)),
      monthlyMergedCounts: {
        '2025-09': 5,
        '2025-10': 6,
        '2025-11': 4,
        '2025-12': 1,
        '2026-02': 1,
      },
    });
    expect(computeStrategy(state)?.patterns.trajectoryDirection).toBe('declining');
  });
});

describe('shouldComputeStrategy — cadence gate (#1270 Step 2)', () => {
  const NOW = '2026-05-09T12:00:00.000Z';
  const NOW_MS = Date.parse(NOW);
  const ONE_DAY_MS = 24 * 60 * 60 * 1000;

  function isoDaysAgo(days: number): string {
    return new Date(NOW_MS - days * ONE_DAY_MS).toISOString();
  }

  it('returns false below the merge floor regardless of timestamps', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: STRATEGY_MIN_PRS - 1 }, (_, i) =>
        makeMergedPR('a/r', i + 1, { mergedAt: isoDaysAgo(60) }),
      ),
    });
    expect(shouldComputeStrategy(state, NOW)).toBe(false);
  });

  it('returns true on the first run (lastStrategyAt absent) above the merge floor', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: STRATEGY_MIN_PRS }, (_, i) =>
        makeMergedPR('a/r', i + 1, { mergedAt: isoDaysAgo(60) }),
      ),
    });
    expect(shouldComputeStrategy(state, NOW)).toBe(true);
  });

  it('returns false when last snapshot is recent and merge delta is below the threshold', () => {
    // 5 days ago, with 2 PRs merged since — both gates should be silent.
    const state = makeState({
      mergedPRs: [
        ...Array.from({ length: STRATEGY_MIN_PRS }, (_, i) => makeMergedPR('a/r', i + 1, { mergedAt: isoDaysAgo(60) })),
        makeMergedPR('a/r', 99, { mergedAt: isoDaysAgo(2) }),
        makeMergedPR('a/r', 100, { mergedAt: isoDaysAgo(1) }),
      ],
      lastStrategyAt: isoDaysAgo(5),
    });
    expect(shouldComputeStrategy(state, NOW)).toBe(false);
  });

  it(`returns true when ${STRATEGY_CADENCE_DAYS}+ days have elapsed since the last snapshot`, () => {
    const state = makeState({
      mergedPRs: Array.from({ length: STRATEGY_MIN_PRS }, (_, i) =>
        makeMergedPR('a/r', i + 1, { mergedAt: isoDaysAgo(120) }),
      ),
      lastStrategyAt: isoDaysAgo(STRATEGY_CADENCE_DAYS + 1),
    });
    expect(shouldComputeStrategy(state, NOW)).toBe(true);
  });

  it(`returns true when ${STRATEGY_CADENCE_MERGED_DELTA}+ PRs merged since the last snapshot`, () => {
    const state = makeState({
      mergedPRs: [
        ...Array.from({ length: STRATEGY_MIN_PRS }, (_, i) => makeMergedPR('a/r', i + 1, { mergedAt: isoDaysAgo(60) })),
        ...Array.from({ length: STRATEGY_CADENCE_MERGED_DELTA }, (_, i) =>
          makeMergedPR('a/r', 100 + i, { mergedAt: isoDaysAgo(1) }),
        ),
      ],
      lastStrategyAt: isoDaysAgo(3),
    });
    expect(shouldComputeStrategy(state, NOW)).toBe(true);
  });

  it('does not double-count PRs merged before the last snapshot', () => {
    // 6 PRs merged 60 days ago, snapshot taken 10 days ago, no PRs since.
    const state = makeState({
      mergedPRs: Array.from({ length: STRATEGY_MIN_PRS + 6 }, (_, i) =>
        makeMergedPR('a/r', i + 1, { mergedAt: isoDaysAgo(60) }),
      ),
      lastStrategyAt: isoDaysAgo(10),
    });
    expect(shouldComputeStrategy(state, NOW)).toBe(false);
  });

  it('fails open and returns true when timestamps are unparseable rather than silently never re-firing', () => {
    const state = makeState({
      mergedPRs: Array.from({ length: STRATEGY_MIN_PRS }, (_, i) => makeMergedPR('a/r', i + 1)),
      lastStrategyAt: 'not-an-iso-string',
    });
    expect(shouldComputeStrategy(state, NOW)).toBe(true);
  });
});
