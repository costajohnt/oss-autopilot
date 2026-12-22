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
import { parseRemoteOwner, type GitRemote } from './overnight-push-prep.js';
import { runPreflightOnText, type PreflightRun } from './pr-preflight.js';
import { BRANCH_NAME_PATTERN, validateMessage, validatePrBody } from './validation.js';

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
  /** `<id>:<state>` keys the user agreed to (see acceptKey): any `warn`, and a `competing-work` fail when they chose to open anyway. */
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
  /** The `<id>:<state>` keys of the warn and fail checks the user accepted. */
  accepted: string[];
  checks: PreflightCheck[];
}

const HEAD_PATTERN = /^(?:([\w-]+):)?([^:]+)$/;
/** The one check whose `fail` the user may accept: they checked the competing work and chose to open anyway. */
const ACCEPTABLE_FAIL = 'competing-work';

interface Repo {
  owner: string;
  repo: string;
}

const fullName = (r: Repo) => `${r.owner}/${r.repo}`;
const isSameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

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
  if (facts.issueUrl !== null && facts.login === null) {
    spots.push('githubUsername is not configured, so the open-PR cap was not checked; run setup');
  }
  return spots;
}

/**
 * What the user accepts: `<id>:<state>`, where the state is the competing-work
 * verdict (`own-open-pr`, `at-risk`, `taken`, `closed`) or the check's status.
 * An acceptance covers only the state the user saw.
 */
function acceptKey(check: PreflightCheck): string {
  const verdict = check.details?.verdict;
  return `${check.id}:${typeof verdict === 'string' ? verdict : check.status}`;
}

/** The accepted `id:state` keys; throws naming every check that is neither passing nor accepted. */
function gateChecks(checks: readonly PreflightCheck[], accept: ReadonlySet<string>): string[] {
  const isAccepted = (c: PreflightCheck) =>
    accept.has(acceptKey(c)) && (c.status === 'warn' || (c.status === 'fail' && c.id === ACCEPTABLE_FAIL));
  const open = checks.filter((c) => (c.status === 'fail' || c.status === 'warn') && !isAccepted(c));
  if (open.length > 0) {
    const listed = open.map((c) => `${c.id} (${c.status}): ${c.summary} [${acceptKey(c)}]`).join('; ');
    throw new ValidationError(
      `Preflight did not pass, no PR was created: ${listed}. A warn, or a ${ACCEPTABLE_FAIL} fail, needs the user's agreement; then pass --accept with the key in brackets`,
    );
  }
  return checks.filter((c) => isAccepted(c)).map((c) => acceptKey(c));
}

/** The repo that holds the head branch: the target for a same-repo PR, else the user's fork. */
function headRepo(owner: string, target: Repo, login: string | null, remotes: GitRemote[]): Repo {
  if (isSameName(owner, target.owner)) return target;
  if (login === null || !isSameName(owner, login)) {
    throw new ValidationError(
      `The head owner ${owner} is neither you (${login ?? 'no username set'}) nor ${target.owner}`,
    );
  }
  const fork = remotes.map((r) => parseRemoteOwner(r.url)).find((p) => p !== null && isSameName(p.owner, owner));
  return { owner, repo: fork?.repo ?? target.repo };
}

/** GitHub opens a cross-repo PR from a fork of the target; refuse any other source repo. */
async function assertForkOf(octokit: Octokit, source: Repo, target: Repo): Promise<void> {
  if (isSameName(fullName(source), fullName(target))) return;
  const { data } = await octokit.repos.get({ ...source });
  const parents = [data.parent?.full_name, data.source?.full_name];
  if (parents.every((name) => name === undefined || !isSameName(name, fullName(target)))) {
    throw new ValidationError(`${fullName(source)} is not a fork of ${fullName(target)}; no PR was created`);
  }
}

/** Refuse unless GitHub's branch is at the commit the checks ran on. */
async function assertPushed(octokit: Octokit, source: Repo, branch: string, sha: string): Promise<void> {
  let pushed: string | null = null;
  try {
    const { data } = await octokit.repos.getBranch({ ...source, branch });
    pushed = data.commit.sha;
  } catch (err) {
    if (getHttpStatusCode(err) !== 404) throw err;
  }
  if (pushed !== sha) {
    throw new ValidationError(
      `${fullName(source)}:${branch} is at ${pushed?.slice(0, 7) ?? 'nothing'}, not the checked ${sha.slice(0, 7)}: push first; no PR was created`,
    );
  }
}

interface CreateRequest {
  target: Repo;
  source: Repo;
  login: string | null;
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
  sha: string;
}

type PullRequest = Awaited<ReturnType<Octokit['pulls']['create']>>['data'];
type OpenPullRequest = Awaited<ReturnType<Octokit['pulls']['list']>>['data'][number];

/** The created PR is from the checked repo at the checked commit; else say loudly that a PR exists and differs. */
function assertOpenedAsChecked(data: PullRequest, request: CreateRequest): void {
  const from = data.head.repo?.full_name ?? 'an unknown repo';
  if (data.head.sha === request.sha && isSameName(from, fullName(request.source))) return;
  throw new Error(
    `PR #${data.number} was created at ${data.html_url}, but GitHub opened it from ${from} at ${data.head.sha.slice(0, 7)}, ` +
      `not the checked ${fullName(request.source)} at ${request.sha.slice(0, 7)}. The PR exists: check it now and close it if it is wrong`,
  );
}

/** The open PR is this one: the user's, with exactly the checked title, body and draft state. */
function isThisPr(pr: OpenPullRequest, request: CreateRequest): boolean {
  const author = pr.user?.login;
  const isUsers = request.login !== null && author !== undefined && isSameName(author, request.login);
  const isSameText = pr.title === request.title && (pr.body ?? '') === request.body;
  return isUsers && isSameText && pr.draft === request.draft;
}

/** After a failed create: the open PR from this head at the checked commit when it is this one; else throws naming what was found. */
async function existingPr(octokit: Octokit, request: CreateRequest, createError: unknown) {
  const { target, head, base, sha } = request;
  const failed = `Creating the PR failed (${errorMessage(createError)})`;
  let open: OpenPullRequest[];
  try {
    ({ data: open } = await octokit.pulls.list({ ...target, head, base, state: 'open' }));
  } catch (lookupError) {
    throw new Error(
      `${failed} and the lookup for an open PR from ${head} failed too (${errorMessage(lookupError)}); a PR may exist on ${fullName(target)}: check before retrying`,
      { cause: lookupError },
    );
  }
  const found = open.find((pr) => pr.head.sha === sha);
  if (!found) {
    throw new Error(`${failed} and no open PR from ${head} at ${sha.slice(0, 7)} was found on ${fullName(target)}`, {
      cause: createError,
    });
  }
  if (!isThisPr(found, request)) {
    throw new Error(
      `${failed}. PR #${found.number} (${found.html_url}) is open from ${head} at this commit, but its author, title, body or draft state differ from what was checked`,
      { cause: createError },
    );
  }
  return { prUrl: found.html_url, number: found.number, draft: found.draft === true, alreadyExisted: true };
}

/** Open the PR, or find it when the call failed after GitHub made it (already exists, timeout, 5xx). */
async function createOrFind(octokit: Octokit, request: CreateRequest) {
  assertAttended('create a pull request');
  const { target, source, title, body, head, base, draft } = request;
  const crossRepo = isSameName(fullName(source), fullName(target)) ? {} : { head_repo: fullName(source) };
  let data: PullRequest;
  try {
    ({ data } = await octokit.pulls.create({ ...target, ...crossRepo, title, body, head, base, draft }));
  } catch (err) {
    return existingPr(octokit, request, err);
  }
  // Octokit returns a reply that broke off after its headers as a success, with the text it got as data.
  if (!data.html_url) return existingPr(octokit, request, new Error('the reply was cut off'));
  assertOpenedAsChecked(data, request);
  return { prUrl: data.html_url, number: data.number, draft: data.draft === true, alreadyExisted: false };
}

/** The trimmed title and the head's owner and branch; throws on what can be refused before any read. */
function parseRequest(options: PrCreateOptions) {
  const title = options.title.trim();
  if (title === '') throw new ValidationError('The PR title is empty');
  validateMessage(title);
  validatePrBody(options.body);
  const [, owner, headBranch = ''] = HEAD_PATTERN.exec(options.head) ?? [];
  if (!BRANCH_NAME_PATTERN.test(headBranch)) throw new ValidationError(`Invalid head: ${options.head}`);
  return { title, owner, headBranch };
}

/** The checked target and commit; throws when a read failed, or when it is not the repo or branch the caller named. */
function checkedTarget(run: PreflightRun, options: PrCreateOptions, headBranch: string) {
  const blind = blindSpots(run.facts);
  if (blind.length > 0) throw new ValidationError(`No PR was created: ${blind.join('; ')}`);
  const { repo, base, branch, dir } = run.output;
  if (!repo || !base || !run.headSha)
    throw new ValidationError('Could not resolve the target repository, base branch and commit');
  if (options.repo !== undefined && !isSameName(options.repo, repo)) {
    throw new ValidationError(`The checks resolved ${repo}, not ${options.repo}; no PR was created`);
  }
  // The checks ran on the checked-out branch; a PR from any other branch would not be what was checked.
  if (branch !== headBranch) {
    throw new ValidationError(
      `The head branch ${headBranch} is not the branch checked out in ${dir} (${branch ?? 'detached HEAD'}); no PR was created`,
    );
  }
  return { repo, base, sha: run.headSha };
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
  const { repo, base, sha } = checkedTarget(run, options, headBranch);
  const accepted = gateChecks(run.output.checks, new Set(options.accept));

  const target = splitRepo(repo);
  const { login } = run.facts;
  const source = headRepo(owner ?? target.owner, target, login, run.remotes);
  await assertForkOf(octokit, source, target);
  await assertPushed(octokit, source, headBranch, sha);
  const head = `${source.owner}:${headBranch}`;
  const request = { body: options.body, draft: options.draft, target, source, login, title, head, base, sha };
  const created = await createOrFind(octokit, request);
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
