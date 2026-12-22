/**
 * PR Monitor - Fetches and checks PR status from GitHub.
 * v2: fetchUserOpenPRs() is stateless (no local PR tracking),
 * Score methods still write to state.
 *
 * Decomposed into focused modules (#263):
 * - ci-analysis.ts: CI status fetching, check classification and analysis
 * - review-analysis.ts: Review decision and comment detection
 * - checklist-analysis.ts: PR body checklist analysis
 * - maintainer-analysis.ts: Maintainer action hint extraction
 * - display-utils.ts: Display label computation
 * - github-stats.ts: Merged/closed PR counts and star-based filtering
 * - status-determination.ts: PR status classification logic
 */

import { Octokit } from '@octokit/rest';
import { getOctokit } from './github.js';
import { getStateManager } from './state.js';
import { parseGitHubUrl, extractOwnerRepo, isOwnRepo, isUntrackedOrg, findRefKey } from './urls.js';
import { DEFAULT_CONCURRENCY, rethrowRejections, runWorkerPool, sleep } from './concurrency.js';
import { FetchedPR, DailyDigest, ClosedPR, MergedPR, StarFilter } from './types.js';
import {
  ConfigurationError,
  ValidationError,
  errorMessage,
  getHttpStatusCode,
  isInvalidUserSearchError,
  isRateLimitOrAuthError,
} from './errors.js';
import { describePartialSearch, paginateAllDetailed, searchAllPages, type PaginateAllResult } from './pagination.js';
import { debug, warn, timed } from './logger.js';
import { getHttpCache, cachedRequest } from './http-cache.js';

import { getCIStatus } from './ci-analysis.js';
import {
  type ActivityEvent,
  type ReviewComment,
  getLatestChangesRequestedDate,
  getReviewedCommitSha,
} from './review-analysis.js';
import type { MergedPRActivity, MergedPRActivityList } from './merged-pr-notes.js';
import {
  type MergedContributionSearch,
  fetchMergedContributions as fetchMergedContributionsImpl,
} from './contributor-thanks.js';
import type { ReviewedPRActivity, ReviewedPRActivityList } from './reviewed-prs.js';
import {
  type CompareStatus,
  type ReviewedPRSearchResult,
  fetchCompareStatus as fetchCompareStatusImpl,
  fetchReviewedOpenPRs as fetchReviewedOpenPRsImpl,
  fetchReviewedPRActivity as fetchReviewedPRActivityImpl,
} from './reviewed-prs-fetch.js';
import type { BranchCommit } from './commit-date.js';
import { assembleFetchedPR, type AssemblyReview, type BranchHistory } from './pr-assembly.js';
import {
  batchFetchPRDetails,
  fetchReviewPushAccess,
  MERGEABLE_RETRY_DELAY_MS,
  PR_FETCH_LOG,
  type PRRef,
  type NormalizedPRData,
  type BatchPRResult,
} from './pr-graphql.js';
import {
  type PRCountsResult,
  type RecentListTruncation,
  fetchUserMergedPRCounts as fetchUserMergedPRCountsImpl,
  fetchUserClosedPRCounts as fetchUserClosedPRCountsImpl,
  fetchRecentlyClosedPRs as fetchRecentlyClosedPRsImpl,
  fetchRecentlyMergedPRs as fetchRecentlyMergedPRsImpl,
} from './github-stats.js';
import { isPlaceholderUsername } from './placeholder-usernames.js';

// Re-export so existing consumers can still import from pr-monitor
export { computeDisplayLabel } from './display-utils.js';
export { categorizeCIStatus, classifyCICheck, classifyFailingChecks, getCIStatus } from './ci-analysis.js';
export { isConditionalChecklistItem } from './checklist-analysis.js';
export { determineStatus } from './status-determination.js';

/**
 * Check if a PR has a merge conflict based on GitHub's mergeable flag and mergeable_state.
 * Returns true when mergeable is explicitly false or the mergeable_state is 'dirty',
 * and null when GitHub has not computed mergeability yet (neither clean nor conflicted).
 *
 * @param mergeable - GitHub's mergeable flag (null when not yet computed)
 * @param mergeableState - GitHub's mergeable_state string
 */
export function hasMergeConflict(mergeable: boolean | null, mergeableState: string | null): boolean | null {
  if (mergeable === false || mergeableState === 'dirty') return true;
  return mergeable === null ? null : false;
}

const MODULE = 'pr-monitor';

const MAX_CONCURRENT_REQUESTS = DEFAULT_CONCURRENCY;

/** GitHub's Search API returns at most this many results for one query. */
const SEARCH_API_RESULT_CAP = 1000;

/** What one repository read gives the daily run; see PRMonitor.fetchRepoMetadata. */
export interface RepoMetadata {
  stars: number;
  language: string | null;
  /**
   * GitHub's `private` flag for the repository. Undefined when the response
   * did not carry a boolean; never a guess. Repositories that could not be
   * read are absent from the result altogether.
   */
  isPrivate?: boolean;
}

export interface PRCheckFailure {
  prUrl: string;
  error: string;
}

export interface FetchPRsResult {
  prs: FetchedPR[];
  failures: PRCheckFailure[];
  /**
   * Non-fatal warnings accumulated while fetching. Populated by:
   * - Placeholder auto-repair (stale/example `githubUsername` replaced with
   *   the authenticated viewer's login before the search runs).
   * - Post-fetch viewer-mismatch guardrail (configured username differs
   *   from the authenticated viewer when the search returned zero PRs).
   * - A partial open-PR search: the 1000-result cap (#1057 M25), a failed
   *   later page, or results GitHub flagged incomplete (#2137).
   * - Per-PR comment or review pagination truncation (#1456) — newest entries
   *   dropped, so review-decision / unresponded-comment detection may be incomplete.
   * Callers (daily, dashboard) surface these so users see the signal.
   */
  warnings?: string[];
  /**
   * Set when the open-PR search was partial (the Search API's 1000-result
   * cap, a failed later page, or results GitHub flagged incomplete, #2137), so
   * `prs` is missing some of the user's open PRs (#1863). Structured twin of
   * the truncation warning above: the daily run's closed-PR status check
   * reads this flag, not the warning text, to decide whether a successor PR
   * could be missing from the list. Absent when the search was complete.
   */
  searchTruncated?: true;
}

/** Value of a settled promise known to have fulfilled (the caller already rethrew any rejection). */
function fulfilledValue<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

/**
 * Fetches and enriches open PRs from GitHub for the configured user.
 *
 * In v2, all PR data is fetched fresh on each run — no local PR tracking.
 * CI status, reviews, merge conflicts, and maintainer comments are enriched
 * for each PR to compute a {@link FetchedPRStatus}.
 */
export class PRMonitor {
  private octokit: Octokit;
  private stateManager: ReturnType<typeof getStateManager>;

  /**
   * @param githubToken - GitHub personal access token or token from `gh auth token`
   */
  constructor(githubToken: string) {
    this.octokit = getOctokit(githubToken);
    this.stateManager = getStateManager();
  }

  /**
   * Fetch all open PRs for the configured user fresh from GitHub.
   * This is the main entry point for the v2 architecture.
   *
   * @returns All open PRs enriched with status, plus any failures
   * @throws {ConfigurationError} If no GitHub username is configured
   *
   * @example
   * ```typescript
   * import { PRMonitor, requireGitHubToken } from '@oss-autopilot/core';
   *
   * const monitor = new PRMonitor(requireGitHubToken());
   * const { prs, failures } = await monitor.fetchUserOpenPRs();
   * console.log(`Found ${prs.length} open PRs, ${failures.length} failures`);
   * ```
   */
  async fetchUserOpenPRs(): Promise<FetchPRsResult> {
    const initialConfig = this.stateManager.getState().config;

    if (!initialConfig.githubUsername) {
      throw new ConfigurationError('No GitHub username configured. Run setup first.');
    }

    // Non-fatal warnings threaded into the result (#1057 M25). When the
    // Search API's hard 1000-result ceiling truncates the user's PR list we
    // previously silently dropped the overflow; now the caller can surface
    // it so the daily digest doesn't quietly report a partial view.
    const warnings: string[] = [];

    // Username used for the search — mutated below if the pre-fetch placeholder
    // repair fires. Writing to config is separate from rebinding this local.
    let searchUsername = initialConfig.githubUsername;

    // Proactive placeholder repair: if the configured username is a known
    // placeholder (e.g. "example-user" carried over from docs or an aborted
    // setup), cross-check against the authenticated viewer and persist the
    // corrected name before fetching. Without this, the search silently
    // returns zero results and the dashboard looks like a fresh install.
    // Errors here are non-fatal; rate-limit/auth failures still abort so we
    // don't mask a revoked token by downgrading to a no-op.
    let didRepair = false;
    if (isPlaceholderUsername(searchUsername)) {
      try {
        const { data: viewer } = await this.octokit.users.getAuthenticated();
        const newLogin = viewer.login?.trim();
        // Guard against an empty/whitespace viewer login (enterprise proxies,
        // stubbed Octokit clients) and against the pathological case where the
        // authenticated viewer's login is itself one of our placeholder strings
        // — persisting either would swap one broken config for another.
        if (!newLogin || isPlaceholderUsername(newLogin)) {
          const message =
            `Placeholder username "${searchUsername}" detected but authenticated viewer ` +
            `returned an unusable login (${JSON.stringify(viewer.login)}); skipping auto-repair.`;
          warnings.push(message);
          warn(MODULE, message);
        } else {
          this.stateManager.updateConfig({ githubUsername: newLogin });
          searchUsername = newLogin;
          didRepair = true;
          const message =
            `Configured GitHub username "${initialConfig.githubUsername}" looks like a placeholder. ` +
            `Auto-repaired to "${newLogin}" using the authenticated viewer.`;
          warnings.push(message);
          warn(MODULE, message);
        }
      } catch (err) {
        if (isRateLimitOrAuthError(err)) throw err;
        // Non-fatal viewer-lookup failures (5xx, network, unexpected shape):
        // surface as a warning (not debug) so the daily digest shows that
        // auto-repair was attempted and couldn't complete. Falls through to
        // the normal fetch with the placeholder, which will then return zero
        // results — the post-fetch guardrail skips its own getAuthenticated
        // attempt since this one already failed the same way.
        const message = `Could not auto-repair placeholder username "${searchUsername}": ${errorMessage(err)}`;
        warnings.push(message);
        warn(MODULE, message);
      }
    }

    debug('pr-monitor', `Fetching open PRs for @${searchUsername}...`);

    const search = await this.searchOpenPRs(searchUsername);
    const { items: allItems, totalCount } = search;
    debug(MODULE, `Found ${totalCount} open PRs`);

    // Guardrail: if the Search API returned zero PRs, cross-check the
    // configured username against the authenticated viewer. This catches
    // stale usernames (e.g. a renamed GitHub account) that are not in the
    // known-placeholder set. Skipped when the pre-fetch repair already
    // reconciled the two — no need to spend a second getAuthenticated call
    // just to confirm a match we already established.
    if (totalCount === 0 && !didRepair) {
      try {
        const { data: viewer } = await this.octokit.users.getAuthenticated();
        if (viewer.login.toLowerCase() !== searchUsername.toLowerCase()) {
          const message =
            `Configured GitHub username @${searchUsername} does not match ` +
            `authenticated user @${viewer.login}. Did you mean to run ` +
            `\`oss-autopilot config username ${viewer.login}\`? Zero PRs returned.`;
          warnings.push(message);
          warn(MODULE, message);
        }
      } catch (err) {
        // Rate-limit/401/403 errors must abort the run just like every sibling
        // fetch in this pipeline — swallowing them here would mask the exact
        // class of failure the guardrail is meant to surface (e.g. revoked
        // token returning 401 while the unauthenticated Search above still
        // succeeds with zero results).
        if (isRateLimitOrAuthError(err)) throw err;
        debug(MODULE, `Could not cross-check viewer login: ${errorMessage(err)}`);
      }
    }

    if (search.truncated) {
      const message =
        totalCount > SEARCH_API_RESULT_CAP && !search.failure && !search.incomplete
          ? `GitHub Search API returned ${totalCount} PRs for @${searchUsername}, ` +
            `but results are capped at ${SEARCH_API_RESULT_CAP}. ` +
            `Showing the ${SEARCH_API_RESULT_CAP} most recently updated PRs.`
          : `The search for open PRs by @${searchUsername} is partial: ${describePartialSearch(search)}. ` +
            `Some open PRs may be missing this run.`;
      warnings.push(message);
      warn(MODULE, message);
    }

    // Filter items to only PRs worth fetching
    const prs: FetchedPR[] = [];
    const failures: PRCheckFailure[] = [];

    const filteredItems = allItems.filter((item) => {
      if (!item.pull_request) return false;
      // Skip PRs to repos owned by the user (not OSS contributions)
      const parsed = extractOwnerRepo(item.html_url);
      if (!parsed) {
        warn('pr-monitor', `Skipping PR with unparseable URL: ${item.html_url}`);
        return false;
      }
      if (isOwnRepo(parsed.owner, searchUsername)) return false;
      if (isUntrackedOrg(parsed.owner, initialConfig.untrackedOrgs)) return false;
      return true;
    });

    debug('pr-monitor', `Filtered to ${filteredItems.length} PRs after excluding own repos`);

    // Build PR references for the batched GraphQL enrichment. `parseGitHubUrl`
    // is the authoritative parser (the filter above used `extractOwnerRepo`);
    // anything it can't parse as a PR is skipped with a warning.
    const refs: PRRef[] = [];
    const refByUrl = new Map<string, PRRef>();
    for (const item of filteredItems) {
      const parsed = parseGitHubUrl(item.html_url);
      if (!parsed || parsed.type !== 'pull') {
        warn(MODULE, `Skipping PR with unparseable URL: ${item.html_url}`);
        continue;
      }
      const ref: PRRef = { owner: parsed.owner, repo: parsed.repo, number: parsed.number, url: item.html_url };
      refs.push(ref);
      refByUrl.set(item.html_url, ref);
    }

    // Enrich PRs. The batched GraphQL path (separate 5000-point/hr bucket) handles
    // the common case in a handful of queries, each a few points (a 10-PR batch
    // measured 16); anything it can't resolve (connection cap overflow, missing
    // node, GraphQL outage) falls back to the per-PR REST path via the worker pool.
    await timed('pr-monitor', `${PR_FETCH_LOG.fetchDetails} ${refs.length} PRs`, async () => {
      let batch: BatchPRResult;
      try {
        batch = await batchFetchPRDetails(this.octokit, refs);
      } catch (error) {
        // A fatal batch-level GraphQL error (rate limit / auth). Don't crash the
        // run — route every PR to the REST path, which surfaces per-PR failures
        // exactly as the pre-GraphQL implementation did.
        warn(MODULE, `${PR_FETCH_LOG.enrichmentFailed} (${errorMessage(error)}); falling back to REST for all PRs`);
        batch = { resolved: new Map(), restFallbackUrls: refs.map((r) => r.url) };
      }

      // Assemble GraphQL-resolved PRs (no additional network calls).
      for (const [url, data] of batch.resolved) {
        const ref = refByUrl.get(url);
        if (!ref) continue;
        try {
          prs.push(await this.assembleFromNormalized(ref, data));
        } catch (error) {
          const errMsg = errorMessage(error);
          warn('pr-monitor', `${PR_FETCH_LOG.assembleFailed} ${url}: ${errMsg}`);
          failures.push({ prUrl: url, error: errMsg });
        }
      }

      // REST fallback for the remainder, using a worker pool for bounded concurrency.
      await runWorkerPool(
        batch.restFallbackUrls,
        async (url) => {
          try {
            debug('pr-monitor', `Fetching details for ${url} ${PR_FETCH_LOG.restFallback}`);
            const pr = await this.fetchPRDetails(url, warnings);
            if (pr) prs.push(pr);
          } catch (error) {
            const errMsg = errorMessage(error);
            warn('pr-monitor', `Error fetching ${url}: ${errMsg}`);
            failures.push({ prUrl: url, error: errMsg });
          }
        },
        MAX_CONCURRENT_REQUESTS,
      );
    });

    // Sort by status (needs_addressing first, then waiting_on_maintainer)
    prs.sort((a, b) => {
      if (a.status === b.status) return 0;
      return a.status === 'needs_addressing' ? -1 : 1;
    });

    return {
      prs,
      failures,
      ...(warnings.length > 0 && { warnings }),
      ...(search.truncated && { searchTruncated: true as const }),
    };
  }

  /** Search for all open PRs `username` authored, up to the Search API's result cap. */
  private async searchOpenPRs(username: string) {
    const perPage = 100;
    try {
      return await searchAllPages(
        (page) =>
          this.octokit.search.issuesAndPullRequests({
            page,
            q: `is:pr is:open is:public author:${username}`,
            sort: 'updated',
            order: 'desc',
            per_page: perPage,
          }),
        SEARCH_API_RESULT_CAP / perPage,
        perPage,
      );
    } catch (err) {
      // Rewrite the Search API's "users do not exist" 422 into an actionable
      // ConfigurationError naming the configured username (#1323). The raw
      // Octokit message ("Validation Failed: ...") gives the user no signal
      // that the cause is local config rather than a transient GitHub issue.
      if (isInvalidUserSearchError(err)) {
        throw new ConfigurationError(
          `Configured GitHub username "${username}" was not found on GitHub. ` +
            `Run \`/setup-oss\` to reconfigure, or edit \`config.githubUsername\` in ` +
            `\`~/.oss-autopilot/state.json\` directly.`,
        );
      }
      throw err;
    }
  }

  /**
   * Fetch detailed information for a single PR via the REST enrichment path.
   *
   * This is the fallback path in the GraphQL-batched architecture (#1539
   * lineage): PRs that the batched GraphQL query couldn't resolve (a connection
   * cap, a missing/inaccessible node, or a GraphQL outage) are enriched here.
   * Both paths funnel through the shared {@link assembleFetchedPR} pipeline, so
   * the computed status is identical regardless of transport.
   */
  private async fetchPRDetails(prUrl: string, warnings?: string[]): Promise<FetchedPR | null> {
    const parsed = parseGitHubUrl(prUrl);
    if (!parsed || parsed.type !== 'pull') {
      throw new ValidationError(`Invalid PR URL format: ${prUrl}`);
    }

    const { owner, repo, number } = parsed;
    const config = this.stateManager.getState().config;

    // Fetch PR data, comments, reviews, and inline review comments in parallel.
    // listReviewComments is non-critical (used for self-reply detection), so degrade
    // gracefully on failure rather than dropping the entire PR (#199).
    const [prResponse, commentsResult, reviewsResult, reviewCommentsResult] = await Promise.all([
      this.octokit.pulls.get({ owner, repo, pull_number: number }),
      paginateAllDetailed((page) =>
        this.octokit.issues.listComments({ owner, repo, issue_number: number, per_page: 100, page }),
      ),
      // Paginated: PRs land on this REST path precisely when GraphQL's review
      // cap overflowed, and listReviews returns oldest-first, so an unpaginated
      // call would drop the newest verdicts.
      paginateAllDetailed((page) =>
        this.octokit.pulls.listReviews({ owner, repo, pull_number: number, per_page: 100, page }),
      ),
      paginateAllDetailed((page) =>
        this.octokit.pulls.listReviewComments({ owner, repo, pull_number: number, per_page: 100, page }),
      ).catch((err: unknown) => {
        const status = getHttpStatusCode(err);
        // Rate limit errors must propagate — silently swallowing them hides
        // a systemic problem and produces misleading results (#229).
        if (status === 429) {
          throw err;
        }
        if (status === 403) {
          const msg = errorMessage(err).toLowerCase();
          if (msg.includes('rate limit') || msg.includes('abuse detection')) {
            throw err;
          }
          // Non-rate-limit 403 (DMCA, private repo, SSO) — degrade gracefully
          warn('pr-monitor', `403 fetching review comments for ${owner}/${repo}#${number}: ${msg}`);
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- pins the Promise.all element type for the fallback branch
          return { items: [], truncated: false } as PaginateAllResult<ReviewComment>;
        }
        if (status === 404) {
          debug('pr-monitor', `Review comments 404 for ${owner}/${repo}#${number} (likely no inline comments)`);
        } else {
          warn(
            'pr-monitor',
            `Failed to fetch review comments for ${owner}/${repo}#${number} (status ${status ?? 'unknown'}): self-reply detection will be skipped`,
          );
        }
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-assertion -- pins the Promise.all element type for the fallback branch
        return { items: [], truncated: false } as PaginateAllResult<ReviewComment>;
      }),
    ]);
    const { items: comments } = commentsResult;
    const { items: reviewComments } = reviewCommentsResult;

    // Surface pagination truncation through the caller's warnings channel
    // (#1456): comments arrive oldest-first, so hitting the cap drops the
    // NEWEST maintainer feedback — status determination (unresponded-comment
    // detection) may be wrong for this PR.
    if (commentsResult.truncated || reviewsResult.truncated || reviewCommentsResult.truncated) {
      const message =
        `Comment pagination cap reached for ${owner}/${repo}#${number}; the newest comments or reviews were not ` +
        `fetched and review-decision / unresponded-comment detection may be incomplete.`;
      warnings?.push(message);
      warn(MODULE, message);
    }

    const ghPR = prResponse.data;
    const reviews = await this.withPushAccess({ owner, repo, number }, reviewsResult.items, warnings);

    // GitHub computes mergeability lazily: the first `pulls.get` starts the job
    // and can answer null. Ask once more after a short delay (#1915).
    let mergeConflict = hasMergeConflict(ghPR.mergeable, ghPR.mergeable_state);
    if (mergeConflict === null) {
      await sleep(MERGEABLE_RETRY_DELAY_MS);
      try {
        const { data } = await this.octokit.pulls.get({ owner, repo, pull_number: number });
        mergeConflict = hasMergeConflict(data.mergeable, data.mergeable_state);
      } catch (err) {
        if (isRateLimitOrAuthError(err)) throw err;
        warn(MODULE, `Mergeability re-query failed for ${owner}/${repo}#${number}: ${errorMessage(err)}`);
      }
    }
    const { activityEvents, ...branch } = await this.fetchActivity(owner, repo, number);

    const ciStatus = await getCIStatus(this.octokit, owner, repo, ghPR.head.sha);

    const changesRequestedSha = getReviewedCommitSha(reviews, getLatestChangesRequestedDate(reviews));
    return assembleFetchedPR(
      {
        prUrl,
        owner,
        repo,
        number,
        id: ghPR.id,
        title: ghPR.title,
        body: ghPR.body || '',
        createdAt: ghPR.created_at,
        updatedAt: ghPR.updated_at,
        hasMergeConflict: this.resolveMergeConflict(prUrl, mergeConflict),
        comments,
        reviews,
        reviewComments,
        activityEvents,
        ciStatus,
        hasStatusOverride: findRefKey(config.statusOverrides, prUrl) !== undefined,
      },
      config,
      // Commit dates are only consulted (and only fetched) when the PR has an
      // unresponded maintainer comment, a changes-requested review or a status
      // override: the shared pipeline decides and invokes this lazily.
      (commentSha) =>
        this.fetchBranchHistory({ owner, repo, ...branch, headSha: ghPR.head.sha }, [changesRequestedSha, commentSha]),
    );
  }

  /**
   * REST reviews with `author_can_push` filled in from GraphQL (#2192), asked
   * only when a review holds a verdict. When GraphQL cannot answer (this path
   * also serves its outages and rate limits) the field stays unset, every
   * verdict counts, and the run's warnings say so.
   */
  private async withPushAccess(
    pr: { owner: string; repo: string; number: number },
    reviews: AssemblyReview[],
    warnings?: string[],
  ): Promise<AssemblyReview[]> {
    const hasVerdict = reviews.some((r) => r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED');
    if (!hasVerdict || typeof this.octokit.graphql !== 'function') return reviews;
    try {
      const access = await fetchReviewPushAccess(this.octokit, pr);
      return reviews.map((r) => ({ ...r, author_can_push: r.id === undefined ? undefined : access.get(r.id) }));
    } catch (err) {
      const message =
        `Could not read which reviewers of ${pr.owner}/${pr.repo}#${pr.number} have write access; ` +
        `its review decision counts all of them: ${errorMessage(err)}`;
      warnings?.push(message);
      warn(MODULE, message);
      return reviews;
    }
  }

  /**
   * Settle a merge-conflict answer GitHub left unknown after the re-query by
   * reusing the previous run's value, so a known conflict is not hidden behind
   * a waiting status for a run (#1915). No previous value means no conflict.
   */
  private resolveMergeConflict(prUrl: string, fresh: boolean | null): boolean {
    if (fresh !== null) return fresh;
    const previous = this.stateManager.getState().lastDigest?.openPRs.find((pr) => pr.url === prUrl);
    const wasConflicted = previous?.hasMergeConflict ?? false;
    warn(MODULE, `Mergeability still unknown for ${prUrl}; assuming conflict=${wasConflicted} from the previous run`);
    return wasConflicted;
  }

  /**
   * REST counterpart of the GraphQL `timelineItems` selection: commits (author
   * and committer) plus force-push / review-request / label events, used for
   * the maintainer-activity dormancy clock, and the commits themselves, used
   * to tell whether feedback was addressed (#2135). Non-critical: rate-limit
   * and auth errors propagate, anything else degrades to none (comments and
   * reviews still drive the clock, and HEAD is fetched on its own).
   */
  private async fetchActivity(
    owner: string,
    repo: string,
    number: number,
  ): Promise<{ activityEvents: ActivityEvent[]; branchCommits: BranchCommit[]; forcePushes: Array<{ at: string }> }> {
    try {
      const [timeline, commits] = await Promise.all([
        paginateAllDetailed((page) =>
          this.octokit.issues.listEventsForTimeline({ owner, repo, page, issue_number: number, per_page: 100 }),
        ),
        paginateAllDetailed((page) =>
          this.octokit.pulls.listCommits({ owner, repo, page, pull_number: number, per_page: 100 }),
        ),
      ]);
      return {
        activityEvents: restActivityEvents(timeline.items, commits.items),
        branchCommits: commits.items.map((commit) => restBranchCommit(commit)),
        forcePushes: restForcePushes(timeline.items),
      };
    } catch (err) {
      if (isRateLimitOrAuthError(err)) throw err;
      warn(MODULE, `Failed to fetch timeline for ${owner}/${repo}#${number}: ${errorMessage(err)}`);
      return { activityEvents: [], branchCommits: [], forcePushes: [] };
    }
  }

  /**
   * The branch's commits with HEAD last, and the first parent of each commit
   * in `reviewedShas` that is no longer on the branch: it was rewritten away,
   * and its parent tells a rebase from an amend (#2042). HEAD is fetched on
   * its own only when the commit list does not hold it (the list failed, or
   * GitHub's 250-commit cap cut it off). Undefined when no commit is known.
   */
  private async fetchBranchHistory(
    branch: {
      owner: string;
      repo: string;
      branchCommits: BranchCommit[];
      forcePushes: Array<{ at: string }>;
      headSha: string;
    },
    reviewedShas: Array<string | undefined>,
  ): Promise<BranchHistory | undefined> {
    const { owner, repo, branchCommits, forcePushes, headSha } = branch;
    const head = branchCommits.find((c) => c.sha === headSha) ?? (await this.fetchHeadCommit(owner, repo, headSha));
    const commits = head ? [...branchCommits.filter((c) => c !== head), head] : branchCommits;
    if (commits.length === 0) return undefined;
    const reviewedParents = new Map<string, string>();
    const distinctShas = new Set(reviewedShas);
    for (const sha of distinctShas) {
      if (!sha || commits.some((c) => c.sha === sha)) continue;
      const parentSha = await this.fetchFirstParentSha(owner, repo, sha);
      if (parentSha) reviewedParents.set(sha, parentSha);
    }
    return { commits, reviewedParents, forcePushes };
  }

  /**
   * Fetch the HEAD commit via REST `repos.getCommit`.
   * Rate-limit errors propagate (silently swallowing them produces misleading
   * status, e.g. needs_changes when changes were addressed) (#469); other
   * failures degrade to `undefined` so the PR is still returned.
   */
  private async fetchHeadCommit(owner: string, repo: string, sha: string): Promise<BranchCommit | undefined> {
    try {
      const res = await this.octokit.repos.getCommit({ owner, repo, ref: sha });
      return { ...restBranchCommit(res.data), sha };
    } catch (err) {
      const status = getHttpStatusCode(err);
      if (status === 429) throw err;
      if (status === 403) {
        const msg = errorMessage(err).toLowerCase();
        if (msg.includes('rate limit') || msg.includes('abuse detection')) throw err;
        // Non-rate-limit 403 (DMCA, private repo, SSO) — degrade gracefully
        warn('pr-monitor', `403 fetching commit date for ${owner}/${repo}@${sha.slice(0, 7)}: ${errorMessage(err)}`);
        return undefined;
      }
      warn('pr-monitor', `Failed to fetch commit date for ${owner}/${repo}@${sha.slice(0, 7)}: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /**
   * First parent of a commit, or undefined when it cannot be fetched (a
   * force-pushed-away commit GitHub no longer serves): the date rule then
   * treats the rebase as unknown (#2042). Rate-limit and auth errors propagate.
   */
  private async fetchFirstParentSha(owner: string, repo: string, sha: string): Promise<string | undefined> {
    try {
      const res = await this.octokit.repos.getCommit({ owner, repo, ref: sha });
      return res.data.parents?.[0]?.sha;
    } catch (err) {
      if (isRateLimitOrAuthError(err)) throw err;
      warn(MODULE, `Failed to fetch reviewed commit ${owner}/${repo}@${sha.slice(0, 7)}: ${errorMessage(err)}`);
      return undefined;
    }
  }

  /**
   * Assemble a {@link FetchedPR} from GraphQL-batched {@link NormalizedPRData}.
   * No network calls: the batch already carries the branch history, so it is
   * passed directly and HEAD's date is always recorded on the PR.
   */
  private assembleFromNormalized(ref: PRRef, data: NormalizedPRData): Promise<FetchedPR> {
    const config = this.stateManager.getState().config;
    return assembleFetchedPR(
      {
        prUrl: ref.url,
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
        id: data.id,
        title: data.title,
        body: data.body,
        createdAt: data.createdAt,
        updatedAt: data.updatedAt,
        hasMergeConflict: this.resolveMergeConflict(ref.url, data.hasMergeConflict),
        comments: data.comments,
        reviews: data.reviews,
        reviewComments: data.reviewComments,
        activityEvents: data.activityEvents,
        ciStatus: data.ciStatus,
      },
      config,
      data.branchHistory,
    );
  }

  /**
   * Fetch merged PR counts and latest merge dates per repository for the configured user.
   * @param starFilter - Optional filter to exclude low-star repos
   * @returns Per-repo merged counts with monthly breakdowns
   */
  async fetchUserMergedPRCounts(
    starFilter?: StarFilter,
  ): Promise<PRCountsResult<{ count: number; lastMergedAt: string }>> {
    const config = this.stateManager.getState().config;
    return fetchUserMergedPRCountsImpl(this.octokit, config.githubUsername, starFilter, config.untrackedOrgs);
  }

  /**
   * Fetch closed-without-merge PR counts per repository for the configured user.
   * @param starFilter - Optional filter to exclude low-star repos
   * @returns Per-repo closed counts with monthly breakdowns
   */
  async fetchUserClosedPRCounts(starFilter?: StarFilter): Promise<PRCountsResult<number>> {
    const config = this.stateManager.getState().config;
    return fetchUserClosedPRCountsImpl(this.octokit, config.githubUsername, starFilter, config.untrackedOrgs);
  }

  /**
   * Fetch metadata (star count, primary language, visibility) for a list of repositories.
   * All fields come from the same `repos.get()` call — zero additional API cost.
   */
  async fetchRepoMetadata(repos: string[]): Promise<Map<string, RepoMetadata>> {
    if (repos.length === 0) return new Map();

    debug(MODULE, `Fetching repo metadata for ${repos.length} repos...`);
    const results = new Map<string, RepoMetadata>();
    const cache = getHttpCache();

    // Deduplicate repos to avoid fetching the same repo twice
    const uniqueRepos = [...new Set(repos)];

    // Fetch in parallel chunks to avoid overwhelming the API
    const chunkSize = 10;
    for (let i = 0; i < uniqueRepos.length; i += chunkSize) {
      const chunk = uniqueRepos.slice(i, i + chunkSize);
      const settled = await Promise.allSettled(
        chunk.map(async (repo) => {
          const parts = repo.split('/');
          if (parts.length !== 2 || !parts[0] || !parts[1]) {
            throw new ValidationError(`Malformed repo identifier: "${repo}"`);
          }
          const [owner, name] = parts;
          const url = `/repos/${owner}/${name}`;
          const data = await cachedRequest(
            cache,
            url,
            (headers) =>
              this.octokit.repos.get({
                owner,
                repo: name,
                headers,
              }) as Promise<{
                data: { stargazers_count: number; language: string | null; private?: unknown };
                headers: Record<string, string>;
              }>,
          );
          const metadata: RepoMetadata = {
            stars: data.stargazers_count,
            language: data.language ?? null,
            // The whole response body is what the ETag cache stores, so a 304
            // answers from a body that carries the flag too. Anything but a
            // boolean (an unexpected body) reads as unknown.
            isPrivate: typeof data.private === 'boolean' ? data.private : undefined,
          };
          return { repo, metadata };
        }),
      );
      let chunkFailures = 0;
      for (let j = 0; j < settled.length; j++) {
        const result = settled[j];
        if (result.status === 'fulfilled') {
          results.set(result.value.repo, result.value.metadata);
        } else {
          chunkFailures++;
          warn(MODULE, `Failed to fetch metadata for ${chunk[j]}: ${errorMessage(result.reason)}`);
        }
      }
      // If entire chunk failed, likely a systemic issue (rate limit, auth, outage) — abort remaining
      if (chunkFailures === chunk.length && chunk.length > 0) {
        const remaining = uniqueRepos.length - i - chunkSize;
        if (remaining > 0) {
          warn(MODULE, `Entire chunk failed, aborting remaining ${remaining} repos`);
        }
        break;
      }
    }

    debug(MODULE, `Fetched repo metadata for ${results.size}/${repos.length} repos`);
    return results;
  }

  /**
   * Fetch PRs closed without merge in the last N days.
   * @param days - Lookback window in days (default: 7)
   * @param truncations - Receives the recent-list truncation when the search returned a partial list (#1928)
   * @returns Recently closed PRs
   */
  async fetchRecentlyClosedPRs(days: number = 7, truncations?: RecentListTruncation[]): Promise<ClosedPR[]> {
    const config = this.stateManager.getState().config;
    return fetchRecentlyClosedPRsImpl(this.octokit, config, days, truncations);
  }

  /**
   * Login of the account that closed a PR (#1863), or undefined when GitHub
   * reports none. The Search API items behind `fetchRecentlyClosedPRs` carry
   * no `closed_by`, so this is one `issues.get` per PR (PRs are issues to
   * that endpoint). Lets the daily run act only on PRs the user closed
   * themselves, not ones a maintainer or bot closed.
   *
   * @throws {ValidationError} If `prUrl` is not a GitHub PR or issue URL
   * @throws Octokit errors (404 when the PR is gone, rate limit, auth) unchanged
   */
  async fetchPRClosedBy(prUrl: string): Promise<string | undefined> {
    const parsed = parseGitHubUrl(prUrl);
    if (!parsed) {
      throw new ValidationError(`Invalid PR URL format: ${prUrl}`);
    }
    const { data } = await this.octokit.issues.get({
      owner: parsed.owner,
      repo: parsed.repo,
      issue_number: parsed.number,
    });
    return data.closed_by?.login ?? undefined;
  }

  /**
   * Fetch PRs merged in the last N days.
   * @param days - Lookback window in days (default: 7)
   * @param truncations - Receives the recent-list truncation when the search returned a partial list (#1928)
   * @returns Recently merged PRs
   */
  async fetchRecentlyMergedPRs(days: number = 7, truncations?: RecentListTruncation[]): Promise<MergedPR[]> {
    const config = this.stateManager.getState().config;
    return fetchRecentlyMergedPRsImpl(this.octokit, config, days, truncations);
  }

  /**
   * Everything the merged-PR notes selection reads for one PR (#1861): issue
   * comments, reviews, inline review comments and commits, each paginated.
   * Four calls per PR (more past 100 items). `truncatedLists` names the
   * lists that hit the pagination cap; the lists arrive oldest-first, so it
   * is the newest activity (including the user's own reply) that would be
   * missing from those.
   *
   * The four calls run together; when more than one fails, a rate-limit or
   * auth error is rethrown ahead of the others so the run stops instead of
   * reporting a 404 that the throttled call never got to verify.
   *
   * @throws {ValidationError} If `prUrl` is not a GitHub PR URL
   * @throws Octokit errors (404 when the PR is gone, rate limit, auth) unchanged
   */
  async fetchMergedPRActivity(prUrl: string): Promise<MergedPRActivity & { truncatedLists: MergedPRActivityList[] }> {
    const parsed = parseGitHubUrl(prUrl);
    if (!parsed || parsed.type !== 'pull') {
      throw new ValidationError(`Invalid PR URL format: ${prUrl}`);
    }
    const { owner, repo, number } = parsed;
    const settled = await Promise.allSettled([
      paginateAllDetailed((page) =>
        this.octokit.issues.listComments({ owner, repo, page, issue_number: number, per_page: 100 }),
      ),
      paginateAllDetailed((page) =>
        this.octokit.pulls.listReviews({ owner, repo, page, pull_number: number, per_page: 100 }),
      ),
      paginateAllDetailed((page) =>
        this.octokit.pulls.listReviewComments({ owner, repo, page, pull_number: number, per_page: 100 }),
      ),
      paginateAllDetailed((page) =>
        this.octokit.pulls.listCommits({ owner, repo, page, pull_number: number, per_page: 100 }),
      ),
    ]);
    rethrowRejections(settled);
    const comments = fulfilledValue(settled[0]);
    const reviews = fulfilledValue(settled[1]);
    const reviewComments = fulfilledValue(settled[2]);
    const commits = fulfilledValue(settled[3]);
    const truncatedLists: MergedPRActivityList[] = [];
    if (comments.truncated) truncatedLists.push('comments');
    if (reviews.truncated) truncatedLists.push('reviews');
    if (reviewComments.truncated) truncatedLists.push('review comments');
    if (commits.truncated) truncatedLists.push('commits');
    return {
      truncatedLists,
      comments: comments.items,
      reviews: reviews.items,
      reviewComments: reviewComments.items,
      commits: commits.items,
    };
  }

  /**
   * Outside contributors' PRs merged into the user's own repos in the last
   * N days; see `fetchMergedContributions` in contributor-thanks.ts.
   */
  async fetchMergedContributions(days: number = 7): Promise<MergedContributionSearch> {
    return fetchMergedContributionsImpl(this.octokit, this.stateManager.getState().config.githubUsername, days);
  }

  /**
   * Open PRs the configured user reviewed or commented on but did not
   * author (#1857); see `fetchReviewedOpenPRs` in reviewed-prs-fetch.ts for the searches,
   * the exclusions and the cap warnings.
   */
  async fetchReviewedOpenPRs(): Promise<ReviewedPRSearchResult> {
    return fetchReviewedOpenPRsImpl(this.octokit, this.stateManager.getState().config);
  }

  /**
   * The PR, comments, reviews, inline comments and commits the review
   * follow-up scan reads for one reviewed PR (#1857); five calls, a
   * rate-limit or auth error rethrown ahead of any other. See
   * `fetchReviewedPRActivity` in reviewed-prs-fetch.ts.
   */
  async fetchReviewedPRActivity(
    prUrl: string,
  ): Promise<ReviewedPRActivity & { truncatedLists: ReviewedPRActivityList[] }> {
    return fetchReviewedPRActivityImpl(this.octokit, prUrl);
  }

  /**
   * Whether `base` is still an ancestor of `head` in the PR's repository
   * (#1857): `ahead` / `identical` yes, `behind` / `diverged` no (rebase or
   * force-push), `missing` when GitHub no longer has `base`. See
   * `fetchCompareStatus` in reviewed-prs-fetch.ts.
   */
  async fetchCompareStatus(prUrl: string, base: string, head: string): Promise<CompareStatus> {
    return fetchCompareStatusImpl(this.octokit, prUrl, base, head);
  }

  /**
   * Generate a daily digest from fetched PRs.
   * @param prs - All open PRs (active + shelved)
   * @param recentlyClosedPRs - PRs closed without merge in the last 7 days
   * @param recentlyMergedPRs - PRs merged in the last 7 days
   * @returns Daily digest with categorized PRs and summary stats
   */
  generateDigest(
    prs: FetchedPR[],
    recentlyClosedPRs: ClosedPR[] = [],
    recentlyMergedPRs: MergedPR[] = [],
  ): DailyDigest {
    const now = new Date().toISOString();

    // Categorize PRs
    const needsAddressingPRs = prs.filter((pr) => pr.status === 'needs_addressing');
    const waitingOnMaintainerPRs = prs.filter((pr) => pr.status === 'waiting_on_maintainer');

    // Get stats from state manager (historical data from repo scores)
    const stats = this.stateManager.getStats();

    return {
      generatedAt: now,
      openPRs: prs,
      needsAddressingPRs,
      waitingOnMaintainerPRs,
      recentlyClosedPRs,
      recentlyMergedPRs,
      shelvedPRs: [],
      autoUnshelvedPRs: [],
      summary: {
        totalActivePRs: prs.length,
        totalNeedingAttention: needsAddressingPRs.length,
        totalMergedAllTime: stats.mergedPRs,
        mergeRate: parseFloat(stats.mergeRate),
      },
    };
  }
}

/** Timeline event kinds whose actor marks maintainer engagement. */
const ACTIVITY_TIMELINE_EVENTS: ReadonlySet<string> = new Set(['head_ref_force_pushed', 'review_requested', 'labeled']);

interface RestTimelineEvent {
  event?: string;
  created_at?: string;
  actor?: { login?: string; type?: string } | null;
}

interface RestPRCommit {
  author?: { login?: string; type?: string } | null;
  committer?: { login?: string; type?: string } | null;
  commit: {
    author?: { date?: string; email?: string } | null;
    committer?: { date?: string; email?: string } | null;
  };
  sha?: string;
  parents?: Array<{ sha: string }>;
}

/** When the branch was force-pushed. REST names no replaced HEAD, unlike GraphQL's `beforeCommit`. */
function restForcePushes(timeline: RestTimelineEvent[]): Array<{ at: string }> {
  return timeline.flatMap((e) => (e.event === 'head_ref_force_pushed' && e.created_at ? [{ at: e.created_at }] : []));
}

/** Map a REST commit into a {@link BranchCommit} (mirrors the GraphQL mapping). */
function restBranchCommit(c: RestPRCommit): BranchCommit {
  return {
    sha: c.sha,
    isMerge: (c.parents?.length ?? 0) > 1,
    authorDate: c.commit.author?.date,
    committerDate: c.commit.committer?.date,
    authorLogin: c.author?.login,
    committerLogin: c.committer?.login,
    authorEmail: c.commit.author?.email,
    committerEmail: c.commit.committer?.email,
    parentSha: c.parents?.[0]?.sha,
  };
}

/** Map REST timeline events and PR commits into {@link ActivityEvent}s (mirrors the GraphQL mapping). */
export function restActivityEvents(timeline: RestTimelineEvent[], commits: RestPRCommit[]): ActivityEvent[] {
  const events: ActivityEvent[] = timeline
    .filter((e) => e.event && ACTIVITY_TIMELINE_EVENTS.has(e.event))
    .map((e) => ({
      login: e.actor?.login,
      type: e.actor?.type,
      at: e.created_at,
      isPush: e.event === 'head_ref_force_pushed',
    }));
  for (const c of commits) {
    events.push(
      { login: c.author?.login, type: c.author?.type, at: c.commit.author?.date, isPush: true },
      { login: c.committer?.login, type: c.committer?.type, at: c.commit.committer?.date, isPush: true },
    );
  }
  return events;
}
