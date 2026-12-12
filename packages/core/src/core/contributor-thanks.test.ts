/**
 * Tests for contributor-thanks.ts: which PRs merged into the user's own
 * repos count as outside contributions, and when the user has already
 * thanked the author.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { fetchMergedContributions, hasThankedContributor } from './contributor-thanks.js';
import type { MergedPRActivity } from './merged-pr-notes.js';

const USER = 'maintainer';
const AUTHOR = 'contributor';
const NOW = '2026-06-10T12:00:00Z';
const HOUR_MS = 60 * 60 * 1000;

function iso(offsetMs: number): string {
  const date = new Date(Date.parse(NOW) + offsetMs);
  return date.toISOString();
}

function comment(login: string, body: string, createdAt: string) {
  return { body, user: { login }, created_at: createdAt };
}

function commit(login: string, authorDate: string, committerDate = authorDate) {
  return {
    author: { login },
    commit: { message: 'Fix', author: { date: authorDate }, committer: { date: committerDate } },
  };
}

/** The contributor's last commit in most cases: five hours ago. */
const LAST_COMMIT = commit(AUTHOR, iso(-5 * HOUR_MS));

function hasThanks(overrides: Partial<MergedPRActivity>): boolean {
  const activity = { comments: [], reviews: [], reviewComments: [], commits: [LAST_COMMIT], ...overrides };
  return hasThankedContributor(activity, USER);
}

function searchItem(repo: string, number: number, login: string, mergedAt: string | null, type = 'User') {
  return {
    html_url: `https://github.com/${repo}/pull/${number}`,
    title: `PR ${number}`,
    user: { login, type },
    pull_request: { merged_at: mergedAt },
    closed_at: null as string | null,
  };
}

function octokitReturning(pages: Array<{ total_count: number; items: unknown[]; incomplete_results?: boolean }>) {
  const search = vi.fn((params: { page: number }) => Promise.resolve({ data: pages[params.page - 1] }));
  return { search, octokit: { search: { issuesAndPullRequests: search } } as unknown as Octokit };
}

describe('hasThankedContributor', () => {
  const AFTER_LAST_COMMIT = iso(-HOUR_MS);

  it('is false when the user said nothing', () => {
    expect(hasThanks({})).toBe(false);
  });

  it('is true when the user thanked after the last contributor commit, in a comment, review or inline comment', () => {
    const inComment = comment(USER, 'Thanks!', AFTER_LAST_COMMIT);
    const inReview = { body: 'LGTM, thank you', user: { login: 'Maintainer' }, submitted_at: AFTER_LAST_COMMIT };
    const inline = comment(USER, 'nice work here', AFTER_LAST_COMMIT);
    expect(hasThanks({ comments: [inComment] })).toBe(true);
    expect(hasThanks({ reviews: [inReview] })).toBe(true);
    expect(hasThanks({ reviewComments: [inline] })).toBe(true);
  });

  it('is false when the thanks came before the contributor pushed again', () => {
    const early = comment(USER, 'Thanks! Could you add a test?', iso(-6 * HOUR_MS));
    expect(hasThanks({ comments: [early] })).toBe(false);
  });

  it('ignores words that are not thanks, an approval with no body, and thanks from someone else', () => {
    const approval = { body: '', user: { login: USER }, submitted_at: AFTER_LAST_COMMIT, state: 'APPROVED' };
    const notThanks = comment(USER, 'Merging once CI is green.', AFTER_LAST_COMMIT);
    const fromAuthor = comment(AUTHOR, 'Thanks for the review!', AFTER_LAST_COMMIT);
    expect(hasThanks({ reviews: [approval], comments: [notThanks, fromAuthor] })).toBe(false);
  });

  it("does not let the user's own commit or a rebase by someone else move the cutoff", () => {
    const thanks = comment(USER, 'Thanks, merging.', iso(-3 * HOUR_MS));
    // "Update branch" by the user after the thanks, and a rebase that reset
    // the contributor commit's committer date to after the thanks.
    const rebased = commit(AUTHOR, iso(-5 * HOUR_MS), AFTER_LAST_COMMIT);
    const byUser = commit('Maintainer', iso(-2 * HOUR_MS));
    expect(hasThanks({ commits: [rebased, byUser], comments: [thanks] })).toBe(true);
  });

  it('reads an amend by the contributor after the thanks as a new push', () => {
    const thanks = comment(USER, 'Thanks! Could you also handle the empty case?', iso(-3 * HOUR_MS));
    const amended = { ...commit(AUTHOR, iso(-5 * HOUR_MS), AFTER_LAST_COMMIT), committer: { login: AUTHOR } };
    expect(hasThanks({ commits: [amended], comments: [thanks] })).toBe(false);
  });

  it('counts a commit with no linked GitHub account as the contributor, and dates its amend by email', () => {
    const thanks = comment(USER, 'Thanks! One more case please.', iso(-3 * HOUR_MS));
    const unlinked = { ...commit(AUTHOR, AFTER_LAST_COMMIT), author: null };
    expect(hasThanks({ commits: [unlinked], comments: [thanks] })).toBe(false);
    const amended = {
      author: null,
      commit: {
        author: { date: iso(-5 * HOUR_MS), email: 'dev@example.com' },
        committer: { date: AFTER_LAST_COMMIT, email: 'Dev@example.com' },
      },
    };
    expect(hasThanks({ commits: [amended], comments: [thanks] })).toBe(false);
  });

  it('does not let a merge commit or a bot commit after the thanks move the cutoff', () => {
    const thanks = comment(USER, 'Thanks, LGTM once it is up to date with main.', iso(-3 * HOUR_MS));
    const updateBranch = { ...commit(AUTHOR, AFTER_LAST_COMMIT), parents: [{ sha: 'a' }, { sha: 'b' }] };
    const autofix = { ...commit('autofix', AFTER_LAST_COMMIT), author: { login: 'pre-commit-ci[bot]', type: 'Bot' } };
    expect(hasThanks({ commits: [LAST_COMMIT, updateBranch, autofix], comments: [thanks] })).toBe(true);
  });

  it('counts any thanks when no commit by someone else has a readable date', () => {
    const thanks = comment(USER, 'thanks', AFTER_LAST_COMMIT);
    const undated = { author: { login: AUTHOR }, commit: { message: 'x' } };
    expect(hasThanks({ commits: [], comments: [thanks] })).toBe(true);
    expect(hasThanks({ commits: [undated], comments: [thanks] })).toBe(true);
  });
});

describe('fetchMergedContributions', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('searches merged PRs in the user repos not authored by the user, bounded on updated', async () => {
    const { search, octokit } = octokitReturning([{ total_count: 0, items: [] }]);
    await expect(fetchMergedContributions(octokit, USER)).resolves.toEqual({ contributions: [] });
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][0]).toMatchObject({
      q: `is:pr is:merged user:${USER} -author:${USER} updated:>=2026-06-03`,
      sort: 'updated',
      order: 'desc',
      per_page: 100,
    });
  });

  it('refuses to search without a username', async () => {
    const { search, octokit } = octokitReturning([{ total_count: 0, items: [] }]);
    await expect(fetchMergedContributions(octokit, '')).rejects.toThrow('No GitHub username configured');
    expect(search).not.toHaveBeenCalled();
  });

  it('keeps outside human authors inside the window, most recently merged first', async () => {
    const recent = iso(-HOUR_MS);
    const older = iso(-48 * HOUR_MS);
    const items = [
      searchItem(`${USER}/app`, 1, AUTHOR, older),
      searchItem(`${USER}/app`, 2, 'other', recent),
      searchItem(`${USER}/app`, 3, 'dependabot[bot]', recent, 'Bot'),
      searchItem(`${USER}/app`, 4, 'Maintainer', recent),
      searchItem(`${USER}/app`, 5, AUTHOR, '2026-05-01T00:00:00Z'),
      searchItem(`${USER}/app`, 6, AUTHOR, null),
      searchItem('someorg/app', 7, AUTHOR, recent),
    ];
    const { octokit } = octokitReturning([{ items, total_count: items.length }]);
    const result = await fetchMergedContributions(octokit, USER);
    const base = { repo: `${USER}/app` };
    expect(result).toEqual({
      contributions: [
        { ...base, prUrl: items[1].html_url, number: 2, title: 'PR 2', author: 'other', mergedAt: recent },
        { ...base, prUrl: items[0].html_url, number: 1, title: 'PR 1', author: AUTHOR, mergedAt: older },
      ],
    });
  });

  it('falls back to closed_at when the search result carries no merged_at', async () => {
    const closedAt = iso(-HOUR_MS);
    const items = [{ ...searchItem(`${USER}/app`, 1, AUTHOR, null), closed_at: closedAt }];
    const { octokit } = octokitReturning([{ items, total_count: 1 }]);
    const result = await fetchMergedContributions(octokit, USER);
    expect(result.contributions.map((pr) => pr.mergedAt)).toEqual([closedAt]);
  });

  it('names the page cap when more results exist than were read', async () => {
    const items = [searchItem(`${USER}/app`, 1, AUTHOR, iso(-HOUR_MS))];
    const { octokit } = octokitReturning([{ items, total_count: 2 }]);
    const result = await fetchMergedContributions(octokit, USER);
    expect(result.warning).toContain('read 1 of 2 result(s)');
  });

  it('names a failed page ahead of an incomplete flag', async () => {
    const items = Array.from({ length: 100 }, (_, index) => searchItem(`${USER}/app`, index + 1, AUTHOR, null));
    const firstPage = { data: { items, total_count: 150, incomplete_results: true } };
    const badGateway = Object.assign(new Error('Bad Gateway'), { status: 502 });
    const search = vi.fn().mockResolvedValueOnce(firstPage).mockRejectedValueOnce(badGateway);
    const octokit = { search: { issuesAndPullRequests: search } } as unknown as Octokit;
    const result = await fetchMergedContributions(octokit, USER);
    expect(result.warning).toContain('page 2 failed (HTTP 502: Bad Gateway)');
  });

  it('warns when the search is partial', async () => {
    const items = [searchItem(`${USER}/app`, 1, AUTHOR, iso(-HOUR_MS))];
    const { octokit } = octokitReturning([{ items, total_count: 1, incomplete_results: true }]);
    const result = await fetchMergedContributions(octokit, USER);
    expect(result.contributions).toHaveLength(1);
    expect(result.warning).toBe(
      'Search for PRs merged into your repos is partial: GitHub flagged the results incomplete. Some merged contributions may be missing this run.',
    );
  });
});
