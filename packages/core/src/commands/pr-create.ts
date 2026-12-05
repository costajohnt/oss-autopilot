/**
 * pr-create command (#2085): the one way the plugin opens a pull request.
 * It fetches the target branch and runs the pr-preflight checks on the staged
 * title and body, so the description and WIP-title gate always runs. It
 * refuses when a GitHub read failed (a blind guard blocks), on any `fail`, and
 * on any `warn` the user has not accepted. It then checks that GitHub holds
 * exactly the commit it checked and opens the PR with the same title, body
 * and draft value. A GitHub write: refused during an unattended run.
 */

import type { Octokit } from '@octokit/rest';
import { errorMessage, getHttpStatusCode, getOctokit, requireGitHubToken, splitRepo } from '../core/index.js';
import { ValidationError, assertAttended } from '../core/errors.js';
import type { PreflightCheck, PreflightFacts, PreflightVerdict } from '../core/pr-preflight.js';
import { git, parseRemoteOwner, type GitRemote } from './overnight-push-prep.js';
import { runPreflightOnText, type PreflightRun } from './pr-preflight.js';
import { BRANCH_NAME_PATTERN, validateMessage } from './validation.js';

export interface PrCreateOptions {
  /** Local clone or worktree whose checked-out branch is the PR's head; defaults to the current directory. */
  dir?: string;
  /** Issue URL, or an issue number in the upstream repository. */
  issue?: string;
  /** Branch the PR targets; defaults to the upstream default branch. */
  base?: string;
  /** `owner:branch` for a fork, or `branch`; the branch must be the one checked out in `dir`. */
  head: string;
  title: string;
  body: string;
  /** The repo's PR template text; body lines copied from it are not a description. */
  template?: string;
  draft: boolean;
  allowScriptMismatch?: boolean;
  /** Check ids the user agreed to: any `warn`, and a `competing-work` fail when they chose to open anyway. */
  accept?: string[];
  /** The target repo the user was shown; refused when the checks resolve another (the MCP form, #2085). */
  repo?: string;
}

export interface PrCreateOutput {
  prUrl: string;
  number: number;
  repo: string;
  base: string;
  head: string;
  draft: boolean;
  /** The create call failed but an open PR from this head at the checked commit was found. */
  alreadyExisted: boolean;
  verdict: PreflightVerdict;
  /** The warn and fail checks the user accepted. */
  accepted: string[];
  checks: PreflightCheck[];
}

const HEAD_PATTERN = /^(?:([\w-]+):)?([^:]+)$/;
/** The one `fail` the user may accept: they checked the competing work and chose to open anyway. */
const ACCEPTABLE_FAIL = 'competing-work';

/** Reads that failed or never ran. Each one leaves a guard blind, so each one blocks. */
function blindSpots(facts: PreflightFacts): string[] {
  const reads: Array<[string, string | null]> = [
    ['GitHub', facts.networkSkip],
    ['the repository', facts.githubError],
    ['the issue', facts.issueError],
    ['the open-PR cap', facts.capError],
    ['the issue labels', facts.labelsError],
    ['the target branch (fetch)', facts.fetchError],
  ];
  const spots = reads.filter(([, error]) => error !== null).map(([what, error]) => `could not read ${what}: ${error}`);
  if (facts.mergeBase === null) spots.push('no branch point with the target branch, so the commits were not checked');
  return spots;
}

/** The accepted warn and fail ids; throws naming every check that is neither passing nor accepted. */
function gateChecks(checks: readonly PreflightCheck[], accept: ReadonlySet<string>): string[] {
  const isAccepted = (c: PreflightCheck) =>
    accept.has(c.id) && (c.status === 'warn' || (c.status === 'fail' && c.id === ACCEPTABLE_FAIL));
  const open = checks.filter((c) => (c.status === 'fail' || c.status === 'warn') && !isAccepted(c));
  if (open.length > 0) {
    const listed = open.map((c) => `${c.id} (${c.status}): ${c.summary}`).join('; ');
    throw new ValidationError(
      `Preflight did not pass, no PR was created: ${listed}. A warn, or a ${ACCEPTABLE_FAIL} fail, needs the user's agreement; then pass --accept with its id`,
    );
  }
  return checks.filter((c) => isAccepted(c)).map((c) => c.id);
}

/** The repo that holds the head branch: the target for a same-repo PR, else the user's fork. */
function headRepo(owner: string, target: { owner: string; repo: string }, login: string | null, remotes: GitRemote[]) {
  const lower = owner.toLowerCase();
  if (lower === target.owner.toLowerCase()) return target;
  if (lower !== login?.toLowerCase()) {
    throw new ValidationError(
      `The head owner ${owner} is neither you (${login ?? 'no username set'}) nor ${target.owner}`,
    );
  }
  const fork = remotes.map((r) => parseRemoteOwner(r.url)).find((p) => p?.owner.toLowerCase() === lower);
  return { owner, repo: fork?.repo ?? target.repo };
}

async function remoteBranchSha(octokit: Octokit, repo: { owner: string; repo: string }, branch: string) {
  try {
    const { data } = await octokit.repos.getBranch({ ...repo, branch });
    return data.commit.sha;
  } catch (err) {
    if (getHttpStatusCode(err) === 404) return null;
    throw err;
  }
}

interface CreateRequest {
  repo: { owner: string; repo: string };
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
  sha: string;
}

/**
 * Open the PR. When the call fails (already exists, timeout, 5xx), an open PR
 * from this head at the checked commit is the result, so it is still recorded.
 */
async function createOrFind(octokit: Octokit, request: CreateRequest) {
  assertAttended('create a pull request');
  const { repo, title, body, head, base, draft, sha } = request;
  try {
    const { data } = await octokit.pulls.create({ ...repo, title, body, head, base, draft });
    return { prUrl: data.html_url, number: data.number, draft: data.draft === true, alreadyExisted: false };
  } catch (err) {
    const found = await findOpenPr(octokit, request);
    if (found)
      return { prUrl: found.html_url, number: found.number, draft: found.draft === true, alreadyExisted: true };
    throw new Error(
      `Creating the PR failed (${errorMessage(err)}) and no open PR from ${head} at ${sha.slice(0, 7)} was found on ${repo.owner}/${repo.repo}`,
      { cause: err },
    );
  }
}

/** An open PR from the request's head at its commit; null when there is none or the lookup fails too. */
async function findOpenPr(octokit: Octokit, { repo, head, base, sha }: CreateRequest) {
  let open: Awaited<ReturnType<Octokit['pulls']['list']>>['data'];
  try {
    ({ data: open } = await octokit.pulls.list({ ...repo, head, base, state: 'open' }));
  } catch {
    return null;
  }
  return open.find((pr) => pr.head.sha === sha) ?? null;
}

/** The trimmed title and the head's owner and branch; throws on what can be refused before any read. */
function parseRequest(options: PrCreateOptions) {
  const title = options.title.trim();
  if (title === '') throw new ValidationError('The PR title is empty');
  validateMessage(title);
  validateMessage(options.body);
  const [, owner, headBranch = ''] = HEAD_PATTERN.exec(options.head) ?? [];
  if (!BRANCH_NAME_PATTERN.test(headBranch)) throw new ValidationError(`Invalid head: ${options.head}`);
  return { title, owner, headBranch };
}

/** The checked target; throws when a read failed, or when it is not the repo or branch the caller named. */
function checkedTarget(run: PreflightRun, options: PrCreateOptions, headBranch: string) {
  const blind = blindSpots(run.facts);
  if (blind.length > 0) throw new ValidationError(`No PR was created: ${blind.join('; ')}`);
  const { repo, base, branch, dir } = run.output;
  if (!repo || !base) throw new ValidationError('Could not resolve the target repository and base branch');
  if (options.repo !== undefined && options.repo.toLowerCase() !== repo.toLowerCase()) {
    throw new ValidationError(`The checks resolved ${repo}, not ${options.repo}; no PR was created`);
  }
  // The checks ran on the checked-out branch; a PR from any other branch would not be what was checked.
  if (branch !== headBranch) {
    throw new ValidationError(
      `The head branch ${headBranch} is not the branch checked out in ${dir} (${branch ?? 'detached HEAD'}); no PR was created`,
    );
  }
  return { repo, base, dir };
}

/** Check the staged PR and the pushed commit, then open the PR with exactly the checked title, body and draft value. */
export async function runPrCreate(options: PrCreateOptions): Promise<PrCreateOutput> {
  assertAttended('create a pull request');
  const { title, owner, headBranch } = parseRequest(options);
  const octokit = getOctokit(requireGitHubToken());
  const run = await runPreflightOnText(
    { ...options, fetch: true, local: false },
    { prTitle: title, prBody: options.body, prTemplate: options.template ?? null },
  );
  const { repo, base, dir } = checkedTarget(run, options, headBranch);
  const accepted = gateChecks(run.output.checks, new Set(options.accept));

  const target = splitRepo(repo);
  const source = headRepo(owner ?? target.owner, target, run.facts.login, run.remotes);
  const sha = git(dir, ['rev-parse', 'HEAD']).trim();
  const pushed = await remoteBranchSha(octokit, source, headBranch);
  if (pushed !== sha) {
    throw new ValidationError(
      `${source.owner}/${source.repo}:${headBranch} is at ${pushed?.slice(0, 7) ?? 'nothing'}, not the checked ${sha.slice(0, 7)}: push first; no PR was created`,
    );
  }
  const head = `${source.owner}:${headBranch}`;
  const created = await createOrFind(octokit, {
    repo: target,
    body: options.body,
    draft: options.draft,
    title,
    head,
    base,
    sha,
  });
  const { verdict, checks } = run.output;
  return { ...created, head, verdict, checks, repo, base, accepted };
}

/** Text mode: the new PR, then any check that warned. */
export function printPrCreate(data: PrCreateOutput): void {
  const kind = data.draft ? 'Draft PR' : 'PR';
  console.log(`${kind} #${data.number} ${data.alreadyExisted ? 'already open' : 'created'}: ${data.prUrl}`);
  for (const check of data.checks) {
    if (check.status === 'warn') console.log(`  [warn] ${check.id}: ${check.summary}`);
  }
}
