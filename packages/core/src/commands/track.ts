/**
 * Track command (v2 semantics — see #1001)
 *
 * **This command does not mutate state.** In v2, PRs are discovered and
 * enriched automatically on every `daily` run — there is no local tracking
 * list to add to. `runTrack` is an **informational lookup** that fetches PR
 * metadata from GitHub and returns it; useful for inspecting a specific
 * PR's shape without waiting for the next `daily` run. Nothing is persisted.
 *
 * The `runUntrack` v1→v2 stub was removed in v4 (#1133). Use `move`
 * (target `shelved`/`auto`) to hide/restore a PR in the daily digest.
 */

import { getOctokit, requireGitHubToken } from '../core/index.js';
import { categorizeCIStatus, classifyFailingChecks, getCIStatus } from '../core/ci-analysis.js';
import { ValidationError } from '../core/errors.js';
import type { TrackOutput } from '../formatters/json.js';
import { validateUrl, PR_URL_PATTERN, validateGitHubUrl } from './validation.js';
import { parseGitHubUrl } from '../core/urls.js';

/**
 * Fetch metadata for a PR URL (informational — does not persist).
 *
 * In v2 this is a read-only lookup. PRs are discovered automatically on each
 * `daily` run; this command exists for one-off inspection of a specific PR's
 * shape (title, repo, number) and its CI state.
 *
 * The CI fields are the ones the pr-health-checker agent reads (#2164):
 * `ciStatus`, `failingCheckNames` and the `ciCategorization` that
 * `categorizeCIStatus()` derives from them, computed exactly as the daily
 * digest computes them for every open PR.
 *
 * @param options - Track options
 * @param options.prUrl - Full GitHub PR URL
 * @returns PR metadata (repo, number, title, URL, CI status and categorization)
 * @throws {ValidationError} If the URL is not a valid GitHub PR URL
 */
export async function runTrack(options: { prUrl: string }): Promise<TrackOutput> {
  validateUrl(options.prUrl);
  validateGitHubUrl(options.prUrl, PR_URL_PATTERN, 'PR');

  const token = requireGitHubToken();
  const octokit = getOctokit(token);

  const parsed = parseGitHubUrl(options.prUrl);
  if (!parsed || parsed.type !== 'pull') {
    throw new ValidationError(`Invalid PR URL: ${options.prUrl}`);
  }

  const { owner, repo: repoName, number } = parsed;

  const { data: ghPR } = await octokit.pulls.get({ owner, repo: repoName, pull_number: number });

  const {
    status: ciStatus,
    failingCheckNames,
    failingCheckConclusions,
    lookupError,
  } = await getCIStatus(octokit, owner, repoName, ghPR.head.sha);
  const classifiedChecks = classifyFailingChecks(failingCheckNames, failingCheckConclusions);
  const ciCategorization = categorizeCIStatus({ ciStatus, failingCheckNames, classifiedChecks });

  const repo = `${owner}/${repoName}`;
  const title = ghPR.title;
  const url = options.prUrl;
  // A failed lookup must not read as "no CI configured" (#2164): getCIStatus
  // only logs it to stderr, which an MCP host never shows the agent.
  const warnings = lookupError
    ? [
        `CI status could not be read (${lookupError}): ciStatus is unknown and ciCategorization is not_running for that reason, not because ${repo} has no CI. Retry before concluding anything about CI.`,
      ]
    : undefined;
  return {
    pr: { repo, number, title, url, ciStatus, failingCheckNames, ciCategorization },
    ...(warnings && { warnings }),
  };
}
