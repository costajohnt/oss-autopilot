/**
 * repo-vet command (#1271, follow-up to #1242).
 *
 * Fetches repo health signals via the GitHub API, runs the typed
 * `computeRepoVet` core function, and returns the structured result.
 * Used by the `repo-evaluator` agent (and the future `repo-vet` MCP tool)
 * to replace per-prompt rubric assembly with a deterministic, testable
 * evaluation.
 *
 * Same architectural shape as `compliance-score`: read-only API calls,
 * no state mutation, runs against a public `owner/repo` slug.
 */

import { getOctokit, getStateManager, requireGitHubToken } from '../core/index.js';
import { isBotAuthor } from '../core/comment-utils.js';
import { errorMessage, getHttpStatusCode, isRateLimitOrAuthError } from '../core/errors.js';
import { warn } from '../core/logger.js';
import { validateRepoIdentifier } from './validation.js';
import { computeRepoVet, PR_SETTLE_DAYS, type RepoVetInput, type RepoVetResult } from '../core/repo-vet.js';
import type { RepoVetOutput } from '../formatters/json.js';
import { derivePolicy, effectivePolicy, policyField, type PolicyDoc, type RepoPolicy } from '../core/repo-policy.js';
import { decodeBase64, fetchPRTemplate, type PRTemplateResult } from '../core/pr-template.js';

const MODULE = 'repo-vet';

const DAY_MS = 86_400_000;
const COMMUNITY_HEALTH_PATHS = [
  // Each entry can live at the repo root OR under .github/. We probe both
  // because some repos prefer the visible-at-root convention and some
  // prefer the .github/ folder convention.
  { key: 'hasContributing', candidates: ['CONTRIBUTING.md', '.github/CONTRIBUTING.md'] },
  { key: 'hasIssueTemplates', candidates: ['.github/ISSUE_TEMPLATE'] },
  { key: 'hasCodeOfConduct', candidates: ['CODE_OF_CONDUCT.md', '.github/CODE_OF_CONDUCT.md'] },
] as const;

/**
 * The file's text when the path exists ('' for a directory), null on 404.
 * Re-throws everything else: auth/rate-limit failures must not silently
 * scrub the `hasContributing` etc. flags to `false`, which would understate a
 * repo's community health on a token that lacks scope or has been throttled
 * mid-sequence.
 */
export async function probePath(
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
  path: string,
): Promise<string | null> {
  try {
    const { data } = await octokit.repos.getContent({ owner, repo, path });
    return Array.isArray(data) || data.type !== 'file' || !('content' in data) ? '' : decodeBase64(data.content);
  } catch (err) {
    const status = (err as { status?: number }).status;
    if (status === 404) return null;
    throw err;
  }
}

/** The repo's PR templates, from the same lookup `pr-template` and `vet` use (#2133), and whether that is all of them. */
async function readTemplates(
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
): Promise<{ docs: PolicyDoc[]; isComplete: boolean }> {
  let result: PRTemplateResult;
  try {
    result = await fetchPRTemplate(octokit, owner, repo);
  } catch (err) {
    warn(MODULE, `PR template read for ${owner}/${repo} failed: ${errorMessage(err)}`);
    return { docs: [], isComplete: false };
  }
  const docs = result.templates.map((t) => ({ file: t.source, content: t.template }));
  return { docs, isComplete: result.error === undefined };
}

/**
 * Probe each community-health path. Treats 404 as "absent" (a definitive
 * signal). On any other error (auth, rate-limit, 5xx) the per-key result
 * stays `false` AND the whole-function `incomplete` flag is set so the
 * caller knows community-health was unverified rather than confirmed-absent.
 *
 * This is the per-key analogue of the call-level catch: instead of either
 * silently misclassifying 403 → absent OR aborting the entire repo-vet
 * call, we degrade gracefully and surface the gap.
 */
async function checkCommunityHealth(
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
): Promise<{
  hasContributing: boolean;
  hasIssueTemplates: boolean;
  hasPRTemplate: boolean;
  hasCodeOfConduct: boolean;
  incomplete: boolean;
  /** Text of the files found, for the contribution-policy parsers (#1953). */
  docs: PolicyDoc[];
}> {
  const out: Record<string, boolean> = {
    hasContributing: false,
    hasIssueTemplates: false,
    hasCodeOfConduct: false,
  };
  let incomplete = false;
  const found: Partial<Record<string, PolicyDoc>> = {};
  const reading = readTemplates(octokit, owner, repo);
  await Promise.all(
    COMMUNITY_HEALTH_PATHS.map(async ({ key, candidates }) => {
      let sawError = false;
      for (const path of candidates) {
        try {
          const text = await probePath(octokit, owner, repo, path);
          if (text !== null) {
            out[key] = true;
            found[key] = { file: path, content: text };
            return;
          }
        } catch (err) {
          // probePath only throws on non-404 errors. Don't abandon
          // remaining candidates — `CONTRIBUTING.md` failing with 403
          // does NOT imply `.github/CONTRIBUTING.md` will fail too. Mark
          // the per-key probe as incomplete only if every candidate
          // either errored or returned absent.
          warn(MODULE, `community-health probe for ${owner}/${repo}/${path} failed: ${errorMessage(err)}`);
          sawError = true;
          continue;
        }
      }
      // Reached only when no candidate hit. If any candidate errored,
      // the absent flag is unreliable — surface that to the caller so
      // the agent prompt distinguishes "probed all candidates and
      // absent" from "couldn't tell".
      if (sawError) incomplete = true;
    }),
  );
  const templates = await reading;
  if (!templates.isComplete) incomplete = true;
  return {
    hasContributing: out.hasContributing,
    hasIssueTemplates: out.hasIssueTemplates,
    hasPRTemplate: templates.docs.length > 0,
    hasCodeOfConduct: out.hasCodeOfConduct,
    // Fixed order, whichever probe finished first.
    docs: [found.hasContributing, ...templates.docs].filter((d): d is PolicyDoc => d !== undefined && d.content !== ''),
    incomplete,
  };
}

/**
 * Look up the user's cached HISTORY score for a repo slug (#1465).
 *
 * This is the relationship score from `state.repoScores` (the user's own
 * merge outcomes, computed by `repo-score-manager.ts`) — a different number
 * from the fresh `rubricScore` this command computes. Surfacing both in one
 * envelope, under distinct names, is the point: agents must never quote one
 * as the other. See docs/repo-scores.md.
 *
 * State keys come from parsed GitHub URLs and preserve their original case,
 * while the user types the slug by hand — GitHub slugs are case-insensitive,
 * so fall back to a case-insensitive scan before reporting "no history".
 * Returns `undefined` (field omitted from output) when the user has no
 * cached score for the repo.
 */
function lookupHistoryScore(repoSlug: string): number | undefined {
  // Best-effort by design: repo-vet ran for years without touching local
  // state, and an unreadable state file (EACCES rethrows from loadState)
  // must degrade to "no history", not abort the vet (#1465 review).
  try {
    const stateManager = getStateManager();
    const exact = stateManager.getRepoScore(repoSlug);
    if (exact) return exact.score;
    const lower = repoSlug.toLowerCase();
    const match = Object.values(stateManager.getState().repoScores).find((rs) => rs.repo.toLowerCase() === lower);
    return match?.score;
  } catch (error) {
    warn(MODULE, `History-score lookup skipped (state unavailable): ${errorMessage(error)}`);
    return undefined;
  }
}

/**
 * The contribution policy that applies (#1953): the user's record, else what
 * this run read from CONTRIBUTING and the PR template, with the blocklist read
 * as a ban. repo-vet stores nothing (its MCP tool is read-only): it has no
 * README / CODE_OF_CONDUCT anti-LLM scan, so its AI reading is partial, and
 * `vet` / `vet-list` record the policy instead.
 */
function resolvePolicy(repoSlug: string, docs: PolicyDoc[]): RepoPolicy | null {
  const derived = docs.length > 0 ? derivePolicy(docs) : undefined;
  try {
    return effectivePolicy(getStateManager().getState(), repoSlug, derived);
  } catch (error) {
    warn(MODULE, `Stored policy lookup skipped (state unavailable): ${errorMessage(error)}`);
    return derived ?? null;
  }
}

/** The merge rate covers PRs opened in this many days. */
const PR_WINDOW_DAYS = 90;
const PRS_PER_PAGE = 100;
/** A repo that opens more than 1,000 PRs in 90 days is judged on its newest 1,000. */
const MAX_PR_PAGES = 10;

interface RecentPR {
  created_at: string;
  merged_at: string | null;
  state: string;
  user?: { login: string; type?: string } | null;
}

/**
 * Every PR opened since `cutoff`, open ones included, newest first (#2168).
 * `isTruncated` when the page cap was reached before the cutoff.
 */
async function listPRsOpenedSince(
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
  cutoff: number,
): Promise<{ prs: RecentPR[]; isTruncated: boolean }> {
  const prs: RecentPR[] = [];
  for (let page = 1; page <= MAX_PR_PAGES; page++) {
    const { data } = await octokit.pulls.list({
      owner,
      repo,
      page,
      state: 'all',
      sort: 'created',
      direction: 'desc',
      per_page: PRS_PER_PAGE,
    });
    const inWindow = data.filter((pr) => Date.parse(pr.created_at) >= cutoff);
    prs.push(...inWindow);
    if (data.length < PRS_PER_PAGE || inWindow.length < data.length) return { prs, isTruncated: false };
  }
  return { prs, isTruncated: true };
}

/** What became of the PRs people opened; bots' PRs say nothing about how yours will fare. */
function summarizePRs(
  prs: RecentPR[],
  now: Date,
): Pick<
  RepoVetInput,
  | 'prMergeTimesDays'
  | 'mergedCount90Days'
  | 'openedCount90Days'
  | 'closedUnmergedCount90Days'
  | 'settledAgeCount90Days'
> {
  const settledBefore = now.getTime() - PR_SETTLE_DAYS * DAY_MS;
  const byPeople = prs.filter((pr) => !isBotAuthor(pr.user?.login ?? '', pr.user?.type));
  const merged = byPeople.filter((pr) => pr.merged_at);
  return {
    openedCount90Days: byPeople.length,
    mergedCount90Days: merged.length,
    closedUnmergedCount90Days: byPeople.filter((pr) => pr.state === 'closed' && !pr.merged_at).length,
    settledAgeCount90Days: byPeople.filter((pr) => Date.parse(pr.created_at) <= settledBefore).length,
    prMergeTimesDays: merged
      .map((pr) => (Date.parse(pr.merged_at ?? '') - Date.parse(pr.created_at)) / DAY_MS)
      .filter((days) => Number.isFinite(days) && days >= 0),
  };
}

interface CommitEntry {
  commit: { author?: { date?: string } | null };
  author?: { login?: string; type?: string } | null;
}

function summarizeCommits(
  commits: CommitEntry[],
  now: Date,
): { commitsLast30Days: number; contributorsLast90d: number; lastCommitISO: string | null } {
  const cutoff30 = now.getTime() - 30 * DAY_MS;
  const cutoff90 = now.getTime() - 90 * DAY_MS;
  const contributors90 = new Set<string>();
  let commitsLast30Days = 0;
  let lastCommitMs: number | null = null;

  for (const c of commits) {
    const dateStr = c.commit.author?.date;
    if (!dateStr) continue;
    const ts = new Date(dateStr).getTime();
    if (Number.isNaN(ts)) continue;

    if (lastCommitMs === null || ts > lastCommitMs) lastCommitMs = ts;
    if (ts >= cutoff30) commitsLast30Days += 1;
    const login = c.author?.login;
    if (login && ts >= cutoff90 && !isBotAuthor(login, c.author?.type)) contributors90.add(login);
  }

  return {
    commitsLast30Days,
    contributorsLast90d: contributors90.size,
    lastCommitISO: lastCommitMs ? new Date(lastCommitMs).toISOString() : null,
  };
}

/**
 * Run the repo-vet evaluation against an `owner/repo` slug.
 *
 * @throws {ValidationError} If the repo identifier is malformed.
 */
export async function runRepoVet(options: { repo: string }): Promise<RepoVetOutput> {
  validateRepoIdentifier(options.repo);
  const [owner, repo] = options.repo.split('/', 2);

  const token = requireGitHubToken();
  const octokit = getOctokit(token);
  const now = new Date();

  // Tracks the release-list analogue of communityHealth's `incomplete`:
  // set when the listReleases call failed for a reason that does NOT
  // prove absence (5xx, network), so the caller can distinguish "repo
  // has no releases" from "couldn't check releases" (#1373).
  let releasesIncomplete = false;

  const [repoMetaResp, recentPRs, commitsResp, releasesResp, communityHealthSummary] = await Promise.all([
    octokit.repos.get({ owner, repo }),
    listPRsOpenedSince(octokit, owner, repo, now.getTime() - PR_WINDOW_DAYS * DAY_MS),
    octokit.repos.listCommits({ owner, repo, per_page: 100 }),
    octokit.repos.listReleases({ owner, repo, per_page: 1 }).catch((err: unknown) => {
      // Rate-limit / auth failures must abort the run, same as every
      // sibling fetch — under throttling, a blanket catch here would
      // silently report "no releases" for the whole vet batch (#1373).
      if (isRateLimitOrAuthError(err)) throw err;
      const empty = { data: [] as Array<{ published_at: string | null; created_at: string }> };
      // 404 is a definitive "nothing there" — genuine absence, not a gap.
      if (getHttpStatusCode(err) === 404) return empty;
      // 5xx / network: absence is unproven. Degrade gracefully but flag it.
      releasesIncomplete = true;
      warn(
        MODULE,
        `release listing for ${owner}/${repo} failed: ${errorMessage(err)} — release-recency signal is incomplete`,
      );
      return empty;
    }),
    checkCommunityHealth(octokit, owner, repo),
  ]);

  const coveredSince = recentPRs.isTruncated ? recentPRs.prs.at(-1)?.created_at : undefined;
  if (coveredSince) {
    warn(
      MODULE,
      `PR list for ${owner}/${repo} cut short at ${recentPRs.prs.length} PRs: merge rate covers ${coveredSince} onwards`,
    );
  }
  const commitSummary = summarizeCommits(commitsResp.data, now);

  const releases = releasesResp.data;
  const lastReleaseISO = releases.length > 0 ? (releases[0].published_at ?? releases[0].created_at ?? null) : null;

  const input: RepoVetInput = {
    stars: repoMetaResp.data.stargazers_count ?? 0,
    forks: repoMetaResp.data.forks_count ?? 0,
    openIssues: repoMetaResp.data.open_issues_count ?? 0,
    watchers: repoMetaResp.data.subscribers_count ?? 0,
    isArchived: repoMetaResp.data.archived ?? false,
    lastPushed: repoMetaResp.data.pushed_at ?? new Date(0).toISOString(),
    createdAt: repoMetaResp.data.created_at ?? new Date(0).toISOString(),
    commitsLast30Days: commitSummary.commitsLast30Days,
    ...summarizePRs(recentPRs.prs, now),
    lastCommitISO: commitSummary.lastCommitISO,
    contributorsLast90d: commitSummary.contributorsLast90d,
    lastReleaseISO,
    hasContributing: communityHealthSummary.hasContributing,
    hasIssueTemplates: communityHealthSummary.hasIssueTemplates,
    hasPRTemplate: communityHealthSummary.hasPRTemplate,
    hasCodeOfConduct: communityHealthSummary.hasCodeOfConduct,
  };

  const result: RepoVetResult = computeRepoVet(input);

  // The core function names its metadata object `repo`. Rename to `repoMeta`
  // at the CLI boundary so the top-level slug doesn't collide with it.
  // Also overlay the community-health `incomplete` and the
  // `releasesIncomplete` flags the wrapper tracks (the core type doesn't
  // carry them because computeRepoVet is pure — only the wrapper makes
  // the API calls that can fail mid-probe). Like communityHealth's
  // incomplete flag, releasesIncomplete deliberately does NOT alter the
  // rubric score — the score reflects the fetched signals as-is and the
  // flag tells consumers which signal was unverified.
  // `mergeRate.incomplete` says the PR list was cut short (#2168).
  const { repo: repoMeta, communityHealth, maintainerActivity, mergeRate, ...rest } = result;

  // #1465: name both repo scores in one envelope. `rubricScore` is the fresh
  // health score computed above; `historyScore` is the user's cached
  // relationship score when one exists. Optional so the output is unchanged
  // for repos the user has no history with (back-compat).
  const historyScore = lookupHistoryScore(options.repo);
  const policy = resolvePolicy(options.repo, communityHealthSummary.docs);

  return {
    repoSlug: options.repo,
    fetchedAt: now.toISOString(),
    repoMeta,
    communityHealth: { ...communityHealth, incomplete: communityHealthSummary.incomplete },
    maintainerActivity: { ...maintainerActivity, releasesIncomplete },
    mergeRate: { ...mergeRate, incomplete: recentPRs.isTruncated, ...(coveredSince && { coveredSince }) },
    ...rest,
    ...(historyScore !== undefined && { historyScore }),
    ...policyField(policy),
  };
}
