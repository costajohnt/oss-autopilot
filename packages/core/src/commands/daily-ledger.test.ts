/**
 * Merged-ledger gap filling in the daily run (#1924): a real StateManager in
 * the isolated test home, the real search walk, and a stand-in Search API.
 */

import type { Octokit } from '@octokit/rest';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fetchMergedPRsSince } from '../core/github-stats.js';
import { StateManager } from '../core/state.js';
import { makeDailyDigest, makeFetchedPR } from '../core/test-utils.js';
import type { ClosedPR, MergedPR } from '../core/types.js';
import type { DailyWarning } from '../formatters/json.js';
import {
  applyRepoMetadata,
  confirmRepoTransfers,
  fetchClosedLedgerGap,
  fetchMergedLedgerGap,
  newestStamp,
  renameCounts,
  storeClosedLedger,
  storeMergedLedger,
  syncLedgersWithGitHub,
} from './daily-ledger.js';

// Calls through; wrapped only so a test can see which fetch daily goes to.
vi.mock('../core/github-stats.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/github-stats.js')>();
  return { ...actual, fetchMergedPRsSince: vi.fn(actual.fetchMergedPRsSince) };
});

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-03-20T12:00:00Z');

/** ISO timestamp (second precision) `days` before the fixed "now". */
function daysAgo(days: number): string {
  const at = new Date(NOW - days * DAY_MS);
  return `${at.toISOString().slice(0, 19)}Z`;
}

const prUrl = (number: number) => `https://github.com/org/repo/pull/${number}`;

function searchItem(number: number, mergedAt: string) {
  return {
    html_url: prUrl(number),
    title: `PR ${number}`,
    created_at: mergedAt,
    updated_at: mergedAt,
    closed_at: mergedAt,
    // `null` for a closed-without-merge item (closedItem).
    pull_request: { merged_at: mergedAt as string | null },
  };
}

type SearchItem = ReturnType<typeof searchItem>;

/**
 * A Search API stand-in over the user's merged PRs: honors the `updated:>`
 * bound the gap fetch sends. `reportedTotal` overrides `total_count`.
 */
function makeSearch(items: SearchItem[], reportedTotal?: number) {
  const issuesAndPullRequests = vi.fn(({ q }: { q: string }) => {
    const since = /updated:>(\S+)/.exec(q)?.[1] ?? '';
    const matching = items.filter((item) => item.updated_at > since);
    return Promise.resolve({ data: { total_count: reportedTotal ?? matching.length, items: matching } });
  });
  return { octokit: { search: { issuesAndPullRequests } } as unknown as Octokit, issuesAndPullRequests };
}

/** The queries a search stand-in received. */
function queriesOf(search: ReturnType<typeof makeSearch>): string[] {
  return search.issuesAndPullRequests.mock.calls.map(([args]) => args.q);
}

/** One daily run's ledger step: fetch the gap, then store it with the recent list. */
async function runLedgerStep(
  sm: StateManager,
  octokit: Octokit,
  options: { recent?: MergedPR[]; allTimeCount?: number } = {},
): Promise<DailyWarning[]> {
  const warnings: DailyWarning[] = [];
  const gap = await fetchMergedLedgerGap(octokit, sm, warnings, options.allTimeCount);
  storeMergedLedger(sm, {
    gap,
    warnings,
    recentlyMergedPRs: options.recent ?? [],
    previousDigest: undefined,
    allTimeCount: options.allTimeCount,
  });
  return warnings;
}

const storedUrls = (sm: StateManager) => sm.getMergedPRs().map((pr) => pr.url);

describe('merged-ledger gap filling (#1924)', () => {
  // Ledger complete through 12 days ago; then no run for 10 days.
  const WATERMARK = daysAgo(12);
  const gapMerges = [searchItem(2, daysAgo(11)), searchItem(3, daysAgo(10.5)), searchItem(4, daysAgo(10))];
  const recentMerge = searchItem(5, daysAgo(1));
  /** `recentMerge` as the seven-day list daily shows carries it. */
  const recentRow: MergedPR = { url: prUrl(5), repo: 'org/repo', number: 5, title: 'PR 5', mergedAt: daysAgo(1) };
  let sm: StateManager;

  beforeEach(() => {
    vi.mocked(fetchMergedPRsSince).mockClear();
    sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me' });
    sm.addMergedPRs([{ url: prUrl(1), title: 'PR 1', mergedAt: WATERMARK }]);
  });

  it('ends with every merge in the ledger after a 10-day pause, not only the last seven days', async () => {
    const search = makeSearch([searchItem(1, WATERMARK), ...gapMerges, recentMerge]);

    const warnings = await runLedgerStep(sm, search.octokit, { recent: [recentRow] });

    expect(storedUrls(sm)).toEqual([prUrl(5), prUrl(4), prUrl(3), prUrl(2), prUrl(1)]);
    expect(warnings).toEqual([]);
    // One request, bounded one day before the newest entry the ledger had.
    expect(queriesOf(search)).toEqual([`is:pr is:merged is:public author:me -user:me updated:>${daysAgo(13)}`]);
  });

  it('goes through fetchMergedPRsSince, the fetch the dashboard uses, with the ledger watermark', async () => {
    const search = makeSearch([]);

    await runLedgerStep(sm, search.octokit);

    expect(fetchMergedPRsSince).toHaveBeenCalledWith(search.octokit, sm.getState().config, WATERMARK);
  });

  it('fetches all time when the ledger is empty', async () => {
    const empty = new StateManager(true);
    empty.updateConfig({ githubUsername: 'me' });
    const search = makeSearch([...gapMerges, recentMerge]);

    await runLedgerStep(empty, search.octokit);

    expect(queriesOf(search)).toEqual(['is:pr is:merged is:public author:me -user:me']);
    expect(storedUrls(empty)).toEqual([prUrl(5), prUrl(4), prUrl(3), prUrl(2)]);
  });

  it('leaves the watermark alone and warns when the gap is larger than one run fetches', async () => {
    const search = makeSearch([...gapMerges, recentMerge], 1001);

    const warnings = await runLedgerStep(sm, search.octokit, { recent: [recentRow], allTimeCount: 2000 });

    expect(storedUrls(sm)).toEqual([prUrl(1)]);
    expect(sm.getMergedPRWatermark()).toBe(WATERMARK);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ phase: 'fetch', operation: 'fetch merged PRs for the ledger' });
    expect(warnings[0].message).toContain('More than 1000 merged PRs');
    expect(warnings[0].message).toContain('Run `ledger-backfill`');
  });

  it('asks for the same range again on the run after a truncated one', async () => {
    const search = makeSearch([...gapMerges, recentMerge], 1001);

    await runLedgerStep(sm, search.octokit, { recent: [recentRow] });
    await runLedgerStep(sm, search.octokit, { recent: [recentRow] });

    const [first, second] = queriesOf(search);
    expect(first).toContain(`updated:>${daysAgo(13)}`);
    expect(second).toBe(first);
  });

  it('stores nothing when the gap fetch fails, then fills the whole gap on the next run', async () => {
    const search = makeSearch([...gapMerges, recentMerge]);
    search.issuesAndPullRequests.mockRejectedValueOnce(new Error('search down'));

    const warnings = await runLedgerStep(sm, search.octokit, { recent: [recentRow] });

    expect(storedUrls(sm)).toEqual([prUrl(1)]);
    expect(warnings).toEqual([
      { phase: 'fetch', operation: 'fetch merged PRs for the ledger', message: 'search down' },
    ]);

    await runLedgerStep(sm, search.octokit, { recent: [recentRow] });
    expect(storedUrls(sm)).toEqual([prUrl(5), prUrl(4), prUrl(3), prUrl(2), prUrl(1)]);
  });

  it('takes a merge out of the closed ledger when the gap fetch brings it in', async () => {
    sm.addClosedPRs([
      { url: prUrl(3), title: 'PR 3', closedAt: daysAgo(11) },
      { url: prUrl(9), title: 'PR 9', closedAt: daysAgo(11) },
    ]);
    const search = makeSearch(gapMerges);

    await runLedgerStep(sm, search.octokit);

    expect(storedUrls(sm)).toContain(prUrl(3));
    expect(sm.getClosedPRs().map((pr) => pr.url)).toEqual([prUrl(9)]);
  });

  describe('all-time count check', () => {
    it('warns with the difference when the ledger is short of the count', async () => {
      const search = makeSearch(gapMerges);

      const warnings = await runLedgerStep(sm, search.octokit, { allTimeCount: 9 });

      expect(warnings).toEqual([
        {
          phase: 'analytics',
          operation: 'check merged-PR ledger',
          message:
            'The merged-PR ledger holds 4 of the 9 merged PRs GitHub reports (5 missing). ' +
            'Run `ledger-backfill` to fetch them.',
        },
      ]);
    });

    it.each([
      ['equal to the count', 4],
      ['ahead of the count (a cached count, or PRs GitHub no longer lists)', 3],
      ['compared with an unknown count (the count search failed)', undefined],
    ])('says nothing when the ledger is %s', async (_label, allTimeCount) => {
      const search = makeSearch(gapMerges);

      const warnings = await runLedgerStep(sm, search.octokit, { allTimeCount });

      expect(warnings).toEqual([]);
    });
  });
});

describe('a merged ledger left short of the all-time count (#1504, #2038)', () => {
  const BASE = 'is:pr is:merged is:public author:me -user:me';
  const olderMerges = [searchItem(1, daysAgo(400)), searchItem(2, daysAgo(90))];
  let sm: StateManager;
  /** `count` stored merged rows, the newest merged 2 days ago. */
  const seed = (count: number) =>
    sm.addMergedPRs(
      Array.from({ length: count }, (_, i) => ({
        url: prUrl(100 + i),
        title: `PR ${100 + i}`,
        mergedAt: daysAgo(2 + i / 1000),
      })),
    );

  beforeEach(() => {
    sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me' });
  });

  it.each([
    ['6 rows of 40', 6, 40],
    ['299 rows of 400, one under the ceiling', 299, 400],
  ])('refetches the whole history while under the ceiling: %s', async (_label, stored, allTimeCount) => {
    seed(stored);
    const search = makeSearch(olderMerges);

    await runLedgerStep(sm, search.octokit, { allTimeCount });

    expect(queriesOf(search)).toEqual([BASE]);
    expect(storedUrls(sm)).toEqual(expect.arrayContaining([prUrl(1), prUrl(2)]));
    expect(storedUrls(sm)).toHaveLength(stored + 2);
  });

  it('keeps the watermark and warns at the ceiling: 300 rows of 400', async () => {
    seed(300);
    const search = makeSearch(olderMerges);

    const warnings = await runLedgerStep(sm, search.octokit, { allTimeCount: 400 });

    expect(queriesOf(search)).toEqual([`${BASE} updated:>${daysAgo(3)}`]);
    expect(storedUrls(sm)).toHaveLength(300);
    expect(warnings).toEqual([
      {
        phase: 'analytics',
        operation: 'check merged-PR ledger',
        message:
          'The merged-PR ledger holds 300 of the 400 merged PRs GitHub reports (100 missing). ' +
          'Run `ledger-backfill` to fetch them.',
      },
    ]);
  });

  it('keeps the watermark, stores the gap and the recent list, and warns when the history is larger than one fetch: 50 of 1500', async () => {
    seed(50);
    const search = makeSearch([...olderMerges, searchItem(3, daysAgo(1))]);
    const recent: MergedPR = { url: prUrl(4), repo: 'org/repo', number: 4, title: 'PR 4', mergedAt: daysAgo(0.5) };

    const warnings = await runLedgerStep(sm, search.octokit, { allTimeCount: 1500, recent: [recent] });

    // From the start, the search would match more than 1000 and store nothing.
    expect(queriesOf(search)).toEqual([`${BASE} updated:>${daysAgo(3)}`]);
    expect(storedUrls(sm)).toEqual(expect.arrayContaining([prUrl(3), prUrl(4)]));
    expect(storedUrls(sm)).toHaveLength(52);
    expect(warnings).toEqual([expect.objectContaining({ operation: 'check merged-PR ledger' })]);
    expect(warnings[0].message).toContain('Run `ledger-backfill`');
  });

  it.each([
    ['caught up: 6 of 6', 6],
    ['with an unknown count', undefined],
  ])('keeps the watermark %s', async (_label, allTimeCount) => {
    seed(6);
    const search = makeSearch(olderMerges);

    await runLedgerStep(sm, search.octokit, { allTimeCount });

    expect(queriesOf(search)).toEqual([`${BASE} updated:>${daysAgo(3)}`]);
  });
});

describe('gap fetch failures the caller rethrows (#2038)', () => {
  it.each([
    ['merged', fetchMergedLedgerGap],
    ['closed', fetchClosedLedgerGap],
  ] as const)('a %s gap fetch rethrows what rethrowIf picks and records the rest', async (_kind, fetchGap) => {
    const sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me' });
    const search = makeSearch([]);
    const rateLimited = new Error('API rate limit exceeded');
    search.issuesAndPullRequests.mockRejectedValueOnce(rateLimited).mockRejectedValueOnce(new Error('search down'));
    const warnings: DailyWarning[] = [];
    const options = { rethrowIf: (error: unknown) => error === rateLimited };

    await expect(fetchGap(search.octokit, sm, warnings, undefined, options)).rejects.toBe(rateLimited);
    expect(warnings).toEqual([]);

    await expect(fetchGap(search.octokit, sm, warnings, undefined, options)).resolves.toBeUndefined();
    expect(warnings).toEqual([expect.objectContaining({ phase: 'fetch', message: 'search down' })]);
  });
});

/** A closed-without-merge search item. */
function closedItem(number: number, closedAt: string) {
  return { ...searchItem(number, closedAt), pull_request: { merged_at: null } };
}

/** One daily run's closed-ledger step: fetch the gap, then store it with the recent list. */
async function runClosedLedgerStep(
  sm: StateManager,
  octokit: Octokit,
  options: { recent?: ClosedPR[]; allTimeCount?: number } = {},
): Promise<DailyWarning[]> {
  const warnings: DailyWarning[] = [];
  const gap = await fetchClosedLedgerGap(octokit, sm, warnings, options.allTimeCount);
  storeClosedLedger(sm, {
    gap,
    warnings,
    recentlyClosedPRs: options.recent ?? [],
    previousDigest: undefined,
    allTimeCount: options.allTimeCount,
  });
  return warnings;
}

describe('closed-ledger gap filling (#1925)', () => {
  const olderCloses = [closedItem(1, daysAgo(400)), closedItem(2, daysAgo(90)), closedItem(3, daysAgo(30))];
  const recentClose = closedItem(4, daysAgo(1));
  /** `recentClose` as the seven-day list daily shows carries it. */
  const recentRow: ClosedPR = { url: prUrl(4), repo: 'org/repo', number: 4, title: 'PR 4', closedAt: daysAgo(1) };
  const closedUrls = (sm: StateManager) => sm.getClosedPRs().map((pr) => pr.url);
  let sm: StateManager;
  /** `count` stored closed rows, the newest closed 2 days ago. */
  const seed = (count: number) =>
    sm.addClosedPRs(
      Array.from({ length: count }, (_, i) => ({
        url: prUrl(100 + i),
        title: `PR ${100 + i}`,
        closedAt: daysAgo(2 + i / 100),
      })),
    );

  beforeEach(() => {
    sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me' });
  });

  it('a new install keeps its older closed history when daily seeds a recent close first', async () => {
    const search = makeSearch([...olderCloses, recentClose]);

    await runClosedLedgerStep(sm, search.octokit, { recent: [recentRow] });

    expect(closedUrls(sm)).toEqual([prUrl(4), prUrl(3), prUrl(2), prUrl(1)]);
    expect(queriesOf(search)).toEqual(['is:pr is:closed is:unmerged is:public author:me -user:me']);

    // The next run starts one day before the newest close, not after it.
    await runClosedLedgerStep(sm, search.octokit);
    expect(queriesOf(search)[1]).toBe(
      `is:pr is:closed is:unmerged is:public author:me -user:me updated:>${daysAgo(2)}`,
    );
  });

  it('stores nothing, not even the recent close, and warns when the gap is truncated', async () => {
    const search = makeSearch([...olderCloses, recentClose], 1001);

    const warnings = await runClosedLedgerStep(sm, search.octokit, { recent: [recentRow] });

    expect(closedUrls(sm)).toEqual([]);
    expect(sm.getClosedPRWatermark()).toBeUndefined();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ phase: 'fetch', operation: 'fetch closed PRs for the ledger' });
    expect(warnings[0].message).toContain('More than 1000 closed PRs');
    expect(warnings[0].message).toContain('Run `ledger-backfill`');
  });

  it('keeps an existing watermark when the gap is truncated', async () => {
    sm.addClosedPRs([{ url: prUrl(1), title: 'PR 1', closedAt: daysAgo(400) }]);
    const search = makeSearch([...olderCloses, recentClose], 1001);

    await runClosedLedgerStep(sm, search.octokit, { recent: [recentRow] });

    expect(sm.getClosedPRWatermark()).toBe(daysAgo(400));
  });

  it('stores nothing when the gap fetch fails, then fills the whole history on the next run', async () => {
    const search = makeSearch([...olderCloses, recentClose]);
    search.issuesAndPullRequests.mockRejectedValueOnce(new Error('search down'));

    const warnings = await runClosedLedgerStep(sm, search.octokit, { recent: [recentRow] });

    expect(closedUrls(sm)).toEqual([]);
    expect(warnings).toEqual([
      { phase: 'fetch', operation: 'fetch closed PRs for the ledger', message: 'search down' },
    ]);

    await runClosedLedgerStep(sm, search.octokit, { recent: [recentRow] });
    expect(closedUrls(sm)).toEqual([prUrl(4), prUrl(3), prUrl(2), prUrl(1)]);
  });

  it('warns with the difference when the ledger is short of the all-time closed count', async () => {
    const search = makeSearch(olderCloses);

    const warnings = await runClosedLedgerStep(sm, search.octokit, { allTimeCount: 5 });

    expect(warnings).toEqual([
      {
        phase: 'analytics',
        operation: 'check closed-PR ledger',
        message:
          'The closed-PR ledger holds 3 of the 5 closed PRs GitHub reports (2 missing). ' +
          'Run `ledger-backfill` to fetch them.',
      },
    ]);
  });

  describe('a ledger an older version left short (seeded ahead of its history)', () => {
    const BASE = 'is:pr is:closed is:unmerged is:public author:me -user:me';
    it('refetches the whole history while under the ceiling: 6 rows of 40', async () => {
      seed(6);
      const search = makeSearch(olderCloses);

      const warnings = await runClosedLedgerStep(sm, search.octokit, { allTimeCount: 40 });

      expect(queriesOf(search)).toEqual([BASE]);
      expect(closedUrls(sm)).toEqual(expect.arrayContaining([prUrl(1), prUrl(2), prUrl(3)]));
      expect(closedUrls(sm)).toHaveLength(9);
      // Still short of 40 after the refetch, so the count warning stays.
      expect(warnings).toEqual([expect.objectContaining({ operation: 'check closed-PR ledger' })]);
    });

    it('keeps the watermark and warns at the ceiling: 300 rows of 400', async () => {
      seed(300);
      const search = makeSearch(olderCloses);

      const warnings = await runClosedLedgerStep(sm, search.octokit, { allTimeCount: 400 });

      expect(queriesOf(search)).toEqual([`${BASE} updated:>${daysAgo(3)}`]);
      expect(closedUrls(sm)).toHaveLength(300);
      expect(warnings).toEqual([
        {
          phase: 'analytics',
          operation: 'check closed-PR ledger',
          message:
            'The closed-PR ledger holds 300 of the 400 closed PRs GitHub reports (100 missing). ' +
            'Run `ledger-backfill` to fetch them.',
        },
      ]);
    });

    it('keeps the watermark, and stores the gap, when the history is larger than one fetch: 50 of 1500', async () => {
      seed(50);
      const search = makeSearch([...olderCloses, recentClose]);

      const warnings = await runClosedLedgerStep(sm, search.octokit, { allTimeCount: 1500, recent: [recentRow] });

      expect(queriesOf(search)).toEqual([`${BASE} updated:>${daysAgo(3)}`]);
      expect(closedUrls(sm)).toEqual(expect.arrayContaining([prUrl(4)]));
      expect(closedUrls(sm)).toHaveLength(51);
      expect(warnings).toEqual([expect.objectContaining({ operation: 'check closed-PR ledger' })]);
    });

    it('keeps the watermark when the count is unknown', async () => {
      seed(6);
      const search = makeSearch(olderCloses);

      await runClosedLedgerStep(sm, search.octokit);

      expect(queriesOf(search)).toEqual([`${BASE} updated:>${daysAgo(3)}`]);
    });
  });

  it('keeps untracked organisations out: the query carries the shared scope', async () => {
    sm.updateConfig({ untrackedOrgs: ['acme'] });
    const employer = { ...closedItem(9, daysAgo(3)), html_url: 'https://github.com/Acme/internal/pull/9' };
    const search = makeSearch([employer, ...olderCloses]);

    await runClosedLedgerStep(sm, search.octokit);

    expect(queriesOf(search)[0]).toBe('is:pr is:closed is:unmerged is:public author:me -user:me -org:acme');
    expect(closedUrls(sm)).toEqual([prUrl(3), prUrl(2), prUrl(1)]);
  });
});

describe('untracked organisations and private repositories stay out of the ledger (#1924)', () => {
  const at = daysAgo(2);
  const employer = { ...searchItem(1, at), html_url: 'https://github.com/Acme/internal/pull/1' };
  const privateRepo = { ...searchItem(2, at), html_url: 'https://github.com/org/secret/pull/2' };
  const publicRepo = searchItem(3, at);
  let sm: StateManager;

  beforeEach(() => {
    sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me', untrackedOrgs: ['acme'] });
  });

  it('daily stores neither: the query is public-only and an untracked row GitHub returns is dropped', async () => {
    // GitHub applies `is:public`; the stand-in does too, and ignores `-org:`
    // so the result filter is what keeps the employer PR out.
    const issuesAndPullRequests = vi.fn(({ q }: { q: string }) => {
      const items = q.includes('is:public') ? [employer, publicRepo] : [employer, privateRepo, publicRepo];
      return Promise.resolve({ data: { total_count: items.length, items } });
    });
    const octokit = { search: { issuesAndPullRequests } } as unknown as Octokit;

    await runLedgerStep(sm, octokit);

    expect(issuesAndPullRequests.mock.calls[0][0].q).toBe('is:pr is:merged is:public author:me -user:me -org:acme');
    expect(storedUrls(sm)).toEqual([publicRepo.html_url]);
  });

  describe('rows stored by earlier versions', () => {
    const row = (url: string) => ({ url, title: 'stored', mergedAt: at });
    const closedRow = { url: 'https://github.com/ACME/tools/pull/9', title: 'stored', closedAt: at };

    beforeEach(() => {
      sm.addMergedPRs([row(employer.html_url), row(publicRepo.html_url)]);
      sm.addClosedPRs([closedRow]);
      sm.updateRepoScore('Acme/internal', { stargazersCount: 500 });
      sm.updateRepoScore('ACME/tools', { stargazersCount: 500 });
      sm.updateRepoScore('org/repo', { stargazersCount: 500 });
    });

    it('are removed by the daily upkeep, with their scores, and the totals follow', () => {
      expect(sm.getStats()).toMatchObject({ mergedPRs: 2, closedPRs: 1 });

      applyRepoMetadata(sm, new Map(), []);

      expect(storedUrls(sm)).toEqual([publicRepo.html_url]);
      expect(sm.getClosedPRs()).toEqual([]);
      expect(Object.keys(sm.getState().repoScores)).toEqual(['org/repo']);
      expect(sm.getStats()).toMatchObject({ mergedPRs: 1, closedPRs: 0 });
    });

    it('stay removed on the next upkeep, which changes nothing more', () => {
      applyRepoMetadata(sm, new Map(), []);
      const after = structuredClone(sm.getState());

      expect(sm.evictExcludedRepos([])).toEqual({ untrackedOrgRows: 0, privateRows: 0, repos: 0 });
      applyRepoMetadata(sm, new Map(), []);

      expect(sm.getState()).toEqual(after);
    });

    it.each([
      ['empty', []],
      ['unset', undefined],
    ])('are all kept when untrackedOrgs is %s', (_label, untrackedOrgs) => {
      sm.updateConfig({ untrackedOrgs });

      applyRepoMetadata(sm, new Map(), []);

      expect(storedUrls(sm)).toHaveLength(2);
      expect(sm.getClosedPRs()).toHaveLength(1);
      expect(Object.keys(sm.getState().repoScores)).toContain('Acme/internal');
    });
  });
});

/** GitHub after old-owner/tool moved: both names answer with the new one. */
const movedRepo = () => vi.fn().mockResolvedValue({ data: { full_name: 'new-org/tool' } });

describe('confirmRepoTransfers (#2141)', () => {
  const at = daysAgo(2);
  const searched = [{ url: 'https://github.com/new-org/tool/pull/12', title: 'Fix typo' }];
  let sm: StateManager;

  beforeEach(() => {
    sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me' });
    sm.addMergedPRs([{ url: 'https://github.com/old-owner/tool/pull/12', title: 'Fix typo', mergedAt: at }]);
  });

  /** One daily run in which GitHub answers a read of the old name with `get`. */
  async function confirmWith(get: ReturnType<typeof vi.fn>, openPRs: typeof searched = [], counted = searched) {
    const warnings: DailyWarning[] = [];
    const octokit = { repos: { get } } as unknown as Octokit;
    const transfers = await confirmRepoTransfers(octokit, sm, counted, openPRs, warnings);
    syncLedgersWithGitHub(sm, transfers, []);
    return { warnings, transfers };
  }

  /** What the count search returned before the move, as its cache still has it. */
  const cached = [{ url: 'https://github.com/old-owner/tool/pull/12', title: 'Fix typo' }];

  it('renames to the name GitHub redirects the old one to', async () => {
    const get = movedRepo();
    const { transfers } = await confirmWith(get);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith({ owner: 'old-owner', repo: 'tool' });
    expect(transfers).toEqual(new Map([['old-owner/tool', 'new-org/tool']]));
    expect(storedUrls(sm)).toEqual(['https://github.com/new-org/tool/pull/12']);
  });

  it('sees a move in the open PRs while the cached counts have only the old name (#2198)', async () => {
    const open = { number: 40, title: 'Add a flag' };
    sm.setLastDigest(makeDailyDigest({ openPRs: [makeFetchedPR({ ...open, repo: 'old-owner/tool' })] }));
    sm.shelvePR('https://github.com/old-owner/tool/pull/40');
    const { transfers } = await confirmWith(movedRepo(), [makeFetchedPR({ ...open, repo: 'new-org/tool' })], cached);
    expect(transfers).toEqual(new Map([['old-owner/tool', 'new-org/tool']]));
    expect(sm.isPRShelved('https://github.com/new-org/tool/pull/40')).toBe(true);
  });

  it('still knows the old name in the cached counts once the state has the new one (#2198)', async () => {
    sm.renameRepo('old-owner/tool', 'new-org/tool');
    const get = movedRepo();
    const { transfers } = await confirmWith(get, [], cached);
    expect(transfers).toEqual(new Map([['old-owner/tool', 'new-org/tool']]));
    expect(get).toHaveBeenCalledTimes(2);
    expect(storedUrls(sm)).toEqual(['https://github.com/new-org/tool/pull/12']);
    const counts = new Map([
      ['old-owner/tool', 1],
      ['a/b', 5],
      ['new-org/tool', 2],
    ]);
    expect(renameCounts(counts, transfers, (a, b) => a + b)).toEqual(
      new Map([
        ['new-org/tool', 3],
        ['a/b', 5],
      ]),
    );
  });

  it.each([
    ['2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'],
    ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z'],
    ['2026-01-01T00:00:00Z', null, '2026-01-01T00:00:00Z'],
    [null, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'],
    [null, null, null],
  ])('keeps the later merge of %s and %s', (a, b, newest) => {
    expect(newestStamp(a, b)).toBe(newest);
  });

  it('leaves the history alone when the match was a coincidence', async () => {
    const get = vi.fn(({ owner, repo }: { owner: string; repo: string }) =>
      Promise.resolve({ data: { full_name: `${owner}/${repo}` } }),
    );
    const { transfers, warnings } = await confirmWith(get);
    expect(transfers.size).toBe(0);
    expect(storedUrls(sm)).toEqual(['https://github.com/old-owner/tool/pull/12']);
    expect(warnings).toEqual([]);
  });

  it.each([
    [404, 0],
    [500, 1],
  ])('leaves it alone when the read fails with %i, recording %i warning(s)', async (status, count) => {
    const get = vi.fn().mockRejectedValue(Object.assign(new Error('failed'), { status }));
    const { warnings } = await confirmWith(get);
    expect(storedUrls(sm)).toEqual(['https://github.com/old-owner/tool/pull/12']);
    expect(warnings).toHaveLength(count);
  });

  it('reads nothing when no stored PR looks moved', async () => {
    const get = vi.fn();
    await confirmRepoTransfers({ repos: { get } } as unknown as Octokit, sm, [], [], []);
    expect(get).not.toHaveBeenCalled();
  });
});

describe('repositories GitHub reports private leave the ledger (#1924)', () => {
  const at = daysAgo(2);
  const SECRET = 'org/secret';
  const secretRow = { url: `https://github.com/${SECRET}/pull/2`, title: 'stored', mergedAt: at };
  const secretClosed = { url: `https://github.com/${SECRET}/pull/4`, title: 'stored', closedAt: at };
  const publicRow = { url: prUrl(3), title: 'stored', mergedAt: at };
  let sm: StateManager;

  beforeEach(() => {
    sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me' });
    sm.addMergedPRs([secretRow, publicRow]);
    sm.addClosedPRs([secretClosed]);
    sm.updateRepoScore(SECRET, { stargazersCount: 500 });
    sm.updateRepoScore('org/repo', { stargazersCount: 500 });
  });

  it('removes the rows and the score of a repository read as private, and the totals follow', () => {
    expect(sm.getStats()).toMatchObject({ mergedPRs: 2, closedPRs: 1 });
    const metadata = new Map([
      [SECRET, { stars: 500, language: 'Go', isPrivate: true }],
      ['org/repo', { stars: 500, language: 'Go', isPrivate: false }],
    ]);

    applyRepoMetadata(sm, metadata, []);

    expect(storedUrls(sm)).toEqual([publicRow.url]);
    expect(sm.getClosedPRs()).toEqual([]);
    expect(Object.keys(sm.getState().repoScores)).toEqual(['org/repo']);
    expect(sm.getStats()).toMatchObject({ mergedPRs: 1, closedPRs: 0 });

    // A second pass with the same read finds nothing more to remove. (The
    // public repository's score is rewritten each pass, so compare what the
    // eviction owns, not timestamps.)
    applyRepoMetadata(sm, metadata, []);
    expect(storedUrls(sm)).toEqual([publicRow.url]);
    expect(Object.keys(sm.getState().repoScores)).toEqual(['org/repo']);
    expect(sm.evictExcludedRepos([SECRET])).toEqual({ untrackedOrgRows: 0, privateRows: 0, repos: 0 });
  });

  it.each([
    [
      'could not be read (404 or error: absent from the result)',
      new Map([['org/repo', { stars: 500, language: null }]]),
    ],
    ['came back without a visibility flag', new Map([[SECRET, { stars: 500, language: 'Go' }]])],
    ['is public', new Map([[SECRET, { stars: 500, language: 'Go', isPrivate: false }]])],
    ['was not read at all because the whole fetch failed', new Map()],
  ])('keeps everything when the repository %s', (_label, metadata) => {
    applyRepoMetadata(sm, metadata, []);

    expect(storedUrls(sm)).toHaveLength(2);
    expect(sm.getClosedPRs()).toHaveLength(1);
    expect(Object.keys(sm.getState().repoScores)).toContain(SECRET);
    expect(sm.getStats()).toMatchObject({ mergedPRs: 2, closedPRs: 1 });
  });

  it('writes stars and language, and records a warning when an update throws', () => {
    const warnings: DailyWarning[] = [];
    const updateRepoScore = vi.fn((repo: string) => {
      if (repo === 'org/bad') throw new Error('corrupt');
    });
    const evictExcludedRepos = vi.fn(() => ({ untrackedOrgRows: 0, privateRows: 0, repos: 0 }));
    const metadata = new Map([
      ['org/good', { stars: 7, language: 'Go' }],
      ['org/bad', { stars: 1, language: null }],
    ]);

    applyRepoMetadata({ updateRepoScore, evictExcludedRepos }, metadata, warnings);

    expect(updateRepoScore).toHaveBeenCalledWith('org/good', { stargazersCount: 7, language: 'Go' });
    expect(evictExcludedRepos).toHaveBeenCalledWith([]);
    expect(warnings).toEqual([
      {
        phase: 'repo-scores',
        operation: 'update repo metadata',
        message: '1 of 2 metadata update(s) failed. This may indicate corrupted state.',
      },
    ]);
  });
});
