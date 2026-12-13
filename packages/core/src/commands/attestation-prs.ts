/**
 * attestation-prs command (#2101): the user's open PRs in repos whose docs ask
 * the contributor to personally test, review or explain their change.
 *
 * `vet` flags such a repo before an issue is taken (`humanAttestation` on the
 * repo policy). This runs the same scan for PRs that are already open, so the
 * user can do the check before a maintainer asks. Read-only: nothing is stored.
 *
 * Only those docs are read: CONTRIBUTING, the PR template and up to two guides
 * the README links to. A rule stated anywhere else is not found, and the scan
 * has the precision limits of `findHumanAttestationPolicy`.
 *
 * API cost: one search (up to three pages), then up to 10 REST reads per repo
 * (three CONTRIBUTING paths, then vet's PR template and README-linked docs
 * when CONTRIBUTING states no rule).
 */

import { getOctokit, getStateManager, requireGitHubToken, splitRepo, errorMessage, warn } from '../core/index.js';
import { findHumanAttestationPolicy } from '../core/anti-llm-policy.js';
import { DEFAULT_CONCURRENCY, runWorkerPool } from '../core/concurrency.js';
import { ConfigurationError, describeError, isRateLimitOrAuthError } from '../core/errors.js';
import { searchAllPages } from '../core/pagination.js';
import { quote, type PolicyDoc } from '../core/repo-policy.js';
import { wrapUntrustedContent } from '../core/untrusted-content.js';
import { isOwnRepo, isUntrackedOrg, parseGitHubUrl } from '../core/urls.js';
import { probePath } from './repo-vet.js';
import { readExtraDocs } from './vet.js';

const MODULE = 'attestation-prs';

/** Where scout reads CONTRIBUTING from, in the order tried here. */
const CONTRIBUTING_PATHS = ['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md'];

type Octokit = ReturnType<typeof getOctokit>;

export interface AttestationPR {
  number: number;
  url: string;
  /** Inside a `<github-content>` fence. */
  title: string;
}

export interface AttestationRepo {
  repo: string;
  /** `file: quoted line` that states the rule, inside a `<github-content>` fence. */
  source: string;
  prs: AttestationPR[];
}

export interface AttestationPRsOutput {
  /** Repos whose docs ask for a personal check, each with the user's open PRs there; most recently updated PR first. */
  repos: AttestationRepo[];
  /** Repos with an open PR of the user's; the user's own repos and `config.untrackedOrgs` are left out, as in `daily`. */
  reposChecked: number;
  /** Repos where a doc could not be read and the docs that were read state no rule: not judged. */
  unreadRepos: string[];
  /** Set when the open-PR search did not return every result. */
  warning?: string;
}

interface SearchItem {
  html_url: string;
  title: string;
}

interface OpenPRs {
  /** Repo names in search order: most recently updated PR first. */
  repoNames: string[];
  byRepo: Map<string, AttestationPR[]>;
  warning?: string;
}

/** The user's open PRs outside their own repos and `untrackedOrgs`, grouped by repo. */
async function openPRsByRepo(octokit: Octokit, username: string, untrackedOrgs?: readonly string[]): Promise<OpenPRs> {
  const search = await searchAllPages<SearchItem>((page) =>
    octokit.search.issuesAndPullRequests({
      page,
      q: `is:pr is:open is:public author:${username}`,
      sort: 'updated',
      order: 'desc',
      per_page: 100,
    }),
  );
  const isTracked = (owner: string): boolean => !isOwnRepo(owner, username) && !isUntrackedOrg(owner, untrackedOrgs);
  const repoNames: string[] = [];
  const byRepo = new Map<string, AttestationPR[]>();
  for (const item of search.items) {
    const parsed = parseGitHubUrl(item.html_url);
    if (parsed?.type !== 'pull' || !isTracked(parsed.owner)) continue;
    const repo = `${parsed.owner}/${parsed.repo}`;
    const title = wrapUntrustedContent(item.title, `${repo}#${parsed.number}`, { source: 'pr-title' });
    const prs = byRepo.get(repo) ?? [];
    if (prs.length === 0) repoNames.push(repo);
    byRepo.set(repo, [...prs, { title, number: parsed.number, url: item.html_url }]);
  }
  if (!search.truncated) return { repoNames, byRepo };
  let cause = `read ${search.items.length} of ${search.totalCount} result(s)`;
  if (search.incomplete) cause = 'GitHub flagged the results incomplete';
  if (search.failure) cause = `page ${search.failure.page} failed (${describeError(search.failure.error)})`;
  const warning = `Search for your open PRs is partial: ${cause}. Some open PRs may be missing.`;
  return { repoNames, byRepo, warning };
}

/** The repo's CONTRIBUTING file as a one-doc list, or an empty list when it has none (or an empty one). Throws when a read fails. */
async function contributingDocs(octokit: Octokit, repoSlug: string): Promise<PolicyDoc[]> {
  const { owner, repo } = splitRepo(repoSlug);
  for (const file of CONTRIBUTING_PATHS) {
    const content = await probePath(octokit, owner, repo, file);
    if (content) return [{ file, content }];
  }
  return [];
}

interface Reading {
  /** `file: quoted line` of the first doc that states the rule, or null. */
  source: string | null;
  /** False when a doc could not be read: no rule found then means "not judged". Only read when `source` is null. */
  complete: boolean;
}

/** `file: quoted line` of the first of `docs` that states a personal-check rule, or null. */
function ruleSource(docs: readonly PolicyDoc[]): string | null {
  for (const doc of docs) {
    const line = findHumanAttestationPolicy(doc.content);
    if (line !== null) return `${quote(doc.file).slice(0, 100)}: ${quote(line)}`;
  }
  return null;
}

/** `read()`, or `fallback` after a warning when it fails. A rate-limit or auth error is thrown. */
async function readOr<T>(what: string, read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isRateLimitOrAuthError(error)) throw error;
    warn(MODULE, `Could not read ${what}: ${errorMessage(error)}`);
    return fallback;
  }
}

/**
 * Scan the docs vet reads (CONTRIBUTING, PR template, README-linked guides)
 * for a personal-check rule. A rate-limit or auth error from a CONTRIBUTING
 * or PR template read is thrown. Any other failed read, a throttled README or
 * linked doc included, makes the reading incomplete.
 */
async function readAttestation(octokit: Octokit, repoSlug: string): Promise<Reading> {
  const contributing = await readOr(`CONTRIBUTING of ${repoSlug}`, () => contributingDocs(octokit, repoSlug), null);
  // CONTRIBUTING first: a rule there saves the template and README reads.
  const inContributing = ruleSource(contributing ?? []);
  if (inContributing !== null) return { source: inContributing, complete: true };
  const extra = await readOr(`the PR template and linked docs of ${repoSlug}`, () => readExtraDocs(repoSlug), {
    docs: [],
    complete: false,
  });
  return { source: ruleSource(extra.docs), complete: contributing !== null && extra.complete };
}

/**
 * List the user's open PRs in repos whose docs ask the contributor to
 * personally test, review or explain the change.
 *
 * @throws {ConfigurationError} If no GitHub username is configured
 * @throws Any error from the first search page, and a rate-limit or auth error from a later page, a CONTRIBUTING read or a PR template read, unchanged
 */
export async function runAttestationPRs(): Promise<AttestationPRsOutput> {
  const { githubUsername: username, untrackedOrgs } = getStateManager().getState().config;
  if (!username) throw new ConfigurationError('githubUsername is not configured; run setup first.');
  const octokit = getOctokit(requireGitHubToken());
  const { repoNames, byRepo, warning } = await openPRsByRepo(octokit, username, untrackedOrgs);

  const readings = new Map<string, Reading>();
  await runWorkerPool(
    repoNames,
    async (repo) => {
      readings.set(repo, await readAttestation(octokit, repo));
    },
    DEFAULT_CONCURRENCY,
  );

  // Walk the names, not the readings, so the output keeps the search order however the workers finish.
  const repos: AttestationRepo[] = [];
  const unreadRepos: string[] = [];
  for (const repo of repoNames) {
    const reading = readings.get(repo);
    if (reading?.source) {
      const source = wrapUntrustedContent(reading.source, repo, { source: 'repo-policy' });
      repos.push({ repo, source, prs: byRepo.get(repo) ?? [] });
      continue;
    }
    if (!reading?.complete) unreadRepos.push(repo);
  }
  return { repos, unreadRepos, reposChecked: repoNames.length, ...(warning && { warning }) };
}
