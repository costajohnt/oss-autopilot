/**
 * Thanks owed on outside contributions merged into the user's own repos.
 *
 * Every other PR list drops the user's own repos (a PR there is not an OSS
 * contribution of theirs). This is the maintainer side: someone else's PR
 * was merged into a repo the user owns and the user has not thanked them
 * for the version that merged.
 *
 * {@link fetchMergedContributions} is the search and
 * {@link hasThankedContributor} the check over one PR's fetched activity.
 * Orchestration, the dismiss check, the per-run cap and the warnings live in
 * commands/daily-contributor-thanks.ts.
 */

import type { Octokit } from '@octokit/rest';
import { isBotAuthor } from './comment-utils.js';
import { commitDateOf } from './commit-date.js';
import { ConfigurationError, describeError } from './errors.js';
import { THANKS_PATTERN, threadEntries, type MergedPRActivity } from './merged-pr-notes.js';
import { searchAllPages } from './pagination.js';
import { isOwnRepo, parseGitHubUrl } from './urls.js';

/** Someone else's PR merged into one of the user's own repos. */
export interface MergedContribution {
  prUrl: string;
  repo: string;
  number: number;
  title: string;
  /** GitHub login of the PR author. */
  author: string;
  mergedAt: string;
}

/** Result of {@link fetchMergedContributions}. */
export interface MergedContributionSearch {
  /** Most recently merged first. */
  contributions: MergedContribution[];
  /** Set when the search did not return every result (page cap, failed page, or GitHub flagged it incomplete). */
  warning?: string;
}

/** The fields of a search result item {@link toContribution} reads. */
interface SearchItem {
  html_url: string;
  title: string;
  closed_at?: string | null;
  user?: { login?: string; type?: string | null } | null;
  pull_request?: { merged_at?: string | null };
}

/**
 * The contribution a search item stands for, or undefined when it is not
 * one: not a parseable PR, no author or merge time, authored by the user or
 * a bot, outside the user's repos, or merged before `sinceMs`.
 */
function toContribution(item: SearchItem, username: string, sinceMs: number): MergedContribution | undefined {
  const parsed = parseGitHubUrl(item.html_url);
  const author = item.user?.login;
  // `is:merged` results can lack `merged_at` (see fetchRecentlyMergedPRs); the close time is the merge time.
  const mergedAt = item.pull_request?.merged_at || item.closed_at;
  if (parsed?.type !== 'pull' || !author || !mergedAt) return undefined;
  const isOutsideAuthor = author.toLowerCase() !== username.toLowerCase() && !isBotAuthor(author, item.user?.type);
  if (!isOutsideAuthor || !isOwnRepo(parsed.owner, username) || Date.parse(mergedAt) < sinceMs) return undefined;
  return {
    author,
    mergedAt,
    prUrl: item.html_url,
    repo: `${parsed.owner}/${parsed.repo}`,
    number: parsed.number,
    title: item.title,
  };
}

/**
 * PRs merged in the last `days` days into repos `username` owns, authored by
 * a non-bot account other than `username`.
 *
 * The query bounds on `updated:`, not `merged:`: the merge-date facet can be
 * missing from GitHub's search index (see `fetchRecentPRs` in
 * github-stats.ts), so the window is narrowed on `merged_at` here.
 *
 * @throws {ConfigurationError} If `username` is empty
 * @throws Any error from the first search page, and a rate-limit or auth error from any page, unchanged
 */
export async function fetchMergedContributions(
  octokit: Octokit,
  username: string,
  days = 7,
): Promise<MergedContributionSearch> {
  if (!username) throw new ConfigurationError('No GitHub username configured. Run setup first.');
  const sinceDate = new Date();
  sinceDate.setDate(sinceDate.getDate() - days);
  const since = sinceDate.toISOString().split('T', 1)[0]; // YYYY-MM-DD
  const sinceMs = Date.parse(since);

  const search = await searchAllPages<SearchItem>((page) =>
    octokit.search.issuesAndPullRequests({
      page,
      q: `is:pr is:merged user:${username} -author:${username} updated:>=${since}`,
      sort: 'updated',
      order: 'desc',
      per_page: 100,
    }),
  );

  const contributions = search.items
    .flatMap((item) => toContribution(item, username, sinceMs) ?? [])
    .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt));

  if (!search.truncated) return { contributions };
  let cause = `read ${search.items.length} of ${search.totalCount} result(s)`;
  if (search.incomplete) cause = 'GitHub flagged the results incomplete';
  if (search.failure) cause = `page ${search.failure.page} failed (${describeError(search.failure.error)})`;
  return {
    contributions,
    warning: `Search for PRs merged into your repos is partial: ${cause}. Some merged contributions may be missing this run.`,
  };
}

type Commit = MergedPRActivity['commits'][number];

/** Whether a commit is the contributor's work: not the user's, not a merge commit, not a bot's. */
function isContributorCommit(entry: Commit, usernameLower: string): boolean {
  const login = entry.author?.login;
  if (login?.toLowerCase() === usernameLower || (entry.parents?.length ?? 0) > 1) return false;
  return !login || !isBotAuthor(login, entry.author?.type);
}

/** When a commit reached the PR ({@link commitDateOf}), in ms; NaN when it carries no readable date. */
function commitMs(entry: Commit): number {
  const date = commitDateOf({
    authorLogin: entry.author?.login,
    committerLogin: entry.committer?.login,
    authorDate: entry.commit.author?.date,
    committerDate: entry.commit.committer?.date,
    // An author whose email is linked to no GitHub account has no login; the emails tell an amend apart.
    authorEmail: entry.commit.author?.email,
    committerEmail: entry.commit.committer?.email,
  });
  return Date.parse(date ?? '');
}

/**
 * Whether the user already thanked the contributor for what merged: one of
 * the user's comments, review bodies or inline comments reads as thanks
 * ({@link THANKS_PATTERN}) and was posted after the last commit someone else
 * authored on the PR. A "thanks, could you also fix X" that the contributor
 * answered with another commit therefore does not count, while a "thanks,
 * LGTM" on the final version does, however long before the merge it was
 * posted. When no commit by someone else has a readable date, any thanks
 * from the user counts.
 *
 * Which commits move that cutoff: not the user's own, not a bot's (an
 * autofix push is not the contributor answering), and not merge commits
 * ("Update branch" carries no new work). A commit is dated by
 * {@link commitDateOf}: the committer date when its author also committed it
 * (an amend keeps the old author date), the author date when someone else
 * rewrote it (a maintainer's rebase does not make old work new). The
 * contributor's own rebase onto the base branch therefore reads as a new
 * push; that errs toward listing the PR, which the workflow's "skip" clears.
 */
export function hasThankedContributor(activity: MergedPRActivity, username: string): boolean {
  const usernameLower = username.toLowerCase();
  let cutoffMs = -Infinity;
  for (const entry of activity.commits) {
    const ms = isContributorCommit(entry, usernameLower) ? commitMs(entry) : NaN;
    if (ms > cutoffMs) cutoffMs = ms;
  }
  for (const { actor, body, at } of threadEntries(activity)) {
    if (actor.user?.login?.toLowerCase() !== usernameLower || !body || !at) continue;
    if (Date.parse(at) > cutoffMs && THANKS_PATTERN.test(body)) return true;
  }
  return false;
}
