/**
 * pr-create command (#2085): the one way the plugin opens a pull request.
 * It fetches the target branch and runs the pr-preflight checks on the staged
 * title and body, so the description and WIP-title gate and the caps on new
 * PRs always run, with or without an issue (#2130). It
 * refuses when a GitHub read failed (a blind guard blocks), on any `fail`, and
 * on any `warn` the user has not accepted. It then checks that GitHub holds
 * exactly the commit it checked and opens the PR with the same title, body
 * and draft value. A GitHub write: refused during an unattended run.
 */

import type { Octokit } from '@octokit/rest';
import {
  errorMessage,
  fetchPRTemplate,
  getHttpStatusCode,
  getOctokit,
  requireGitHubToken,
  splitRepo,
  type PRTemplateResult,
} from '../core/index.js';
import { ValidationError, assertAttended } from '../core/errors.js';
import { PACING_WINDOW_MS } from '../core/pacing.js';
import {
  ACCEPTABLE_FAIL,
  HTML_COMMENT,
  TICKED_TASK,
  runPreflightChecks,
  type PreflightCheck,
  type PreflightFacts,
  type PreflightVerdict,
} from '../core/pr-preflight.js';
import { quote } from '../core/repo-policy.js';
import { parseRemoteOwner, type GitRemote } from './overnight-push-prep.js';
import { runPreflightOnText, type PreflightRun } from './pr-preflight.js';
import { BRANCH_NAME_PATTERN, validateMessage, validatePrBody } from './validation.js';
import { runWorkRelease } from './work.js';

export interface PrCreateOptions {
  /** Local clone or worktree whose checked-out branch is the PR's head; defaults to the current directory. */
  dir?: string;
  /** Issue URL, or an issue number in the upstream repository; defaults to the issue the body closes there. */
  issue?: string;
  /** Branch the PR targets; defaults to the upstream default branch. */
  base?: string;
  /**
   * `owner:branch` for a fork, or `branch`; the branch must be the one checked out in `dir`. Defaults to that
   * branch in the repo `origin` points at (#2142).
   */
  head?: string;
  title: string;
  body: string;
  /** The PR template the body was written from. Its lines are exempt only where the repo's own templates have them too. */
  template?: string;
  draft: boolean;
  allowScriptMismatch?: boolean;
  /** `<id>:<state>` keys the user agreed to (a check's `acceptKeys`): any `warn`, and a `competing-work` fail when they chose to open anyway. */
  accept?: string[];
  /** The `pin` of the plan the user approved: refused when the head or its commit is another one now (#2145). */
  pin?: string;
  /** The target repo the user was shown; refused when the checks resolve another (the MCP form, #2085). */
  repo?: string;
}

/** What {@link runPrCreate} would open, with the checks as they are now. Nothing was created. */
export interface PrCreatePlan {
  dir: string;
  repo: string;
  base: string;
  head: string;
  /** `<head>@<commit>`: pass it to {@link runPrCreate} so it opens only what the user was shown. */
  pin: string;
  issueUrl: string | null;
  checks: PreflightCheck[];
  /** The `<id>:<state>` keys of the warn and fail checks the caller accepted. */
  accepted: string[];
  /** What the given template exempted from the description check; null when none was given. */
  templateNote: string | null;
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
  /** What the given template exempted from the description check; null when none was given. */
  templateNote: string | null;
  /** Set when the PR is open but was not fully recorded for the pacing caps. */
  recordWarning?: string;
}

const HEAD_PATTERN = /^(?:([\w-]+):)?([^:]+)$/;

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
  if (facts.login === null) {
    spots.push('githubUsername is not configured, so the open-PR cap was not checked; run setup');
  }
  return spots;
}

/** Every line of the given texts, trimmed, as a set. */
function trimmedLines(texts: string[]): Set<string> {
  return new Set(texts.flatMap((t) => t.split('\n')).map((line) => line.trim()));
}

/**
 * The lines of the given template that the repo's own templates have, and a note saying what was used. The
 * template is the caller's text, so a line only it has (a ticked attestation, say) exempts nothing; nor does a
 * ticked box the repo's template keeps inside an HTML comment, which is not on the page as a ticked box.
 */
async function repoTemplateLines(octokit: Octokit, target: Repo, given: string | undefined) {
  if (given === undefined) return { lines: null, note: null };
  let found: PRTemplateResult;
  try {
    found = await fetchPRTemplate(octokit, target.owner, target.repo);
  } catch (err) {
    found = { template: null, source: null, templates: [], error: errorMessage(err) };
  }
  if (found.templates.length === 0) {
    const why =
      found.error === undefined
        ? `${fullName(target)} has no template`
        : `the repo's template could not be read (${found.error})`;
    return { lines: null, note: `given, but ${why}: no line is exempt from the description check` };
  }
  const real = trimmedLines(found.templates.map((t) => t.template));
  const visible = trimmedLines(found.templates.map((t) => t.template.replaceAll(HTML_COMMENT, ' ')));
  const lines = given.split('\n').filter((line) => line.trim() !== '');
  const exempt = lines.filter((line) => (TICKED_TASK.test(line.trim()) ? visible : real).has(line.trim()));
  // File names are the target repo's text: quoted, so one cannot read as part of the note.
  const sources = found.templates.map((t) => JSON.stringify(quote(t.source))).join(', ');
  const partial = found.error === undefined ? '' : `; ${found.error}`;
  const note = `given; ${exempt.length} of its ${lines.length} line(s) are in ${sources} and exempt from the description check${partial}`;
  return { note, lines: exempt.join('\n') };
}

/** The accepted `id:state` keys; throws naming every check that is neither passing nor accepted. */
function gateChecks(
  checks: readonly PreflightCheck[],
  accept: ReadonlySet<string>,
  templateNote: string | null,
): string[] {
  const isAccepted = (c: PreflightCheck) => c.acceptKeys?.every((key) => accept.has(key)) === true;
  const open = checks.filter((c) => (c.status === 'fail' || c.status === 'warn') && !isAccepted(c));
  if (open.length > 0) {
    const keysOf = (c: PreflightCheck) => (c.acceptKeys ? ` [${c.acceptKeys.join(',')}]` : '');
    const listed = open.map((c) => `${c.id} (${c.status}): ${c.summary}${keysOf(c)}`).join('; ');
    const template = templateNote === null ? '' : `. Template: ${templateNote}`;
    throw new ValidationError(
      `Preflight did not pass, no PR was created: ${listed}${template}. A warn, or a ${ACCEPTABLE_FAIL} fail, needs the user's agreement; then pass --accept with every key in brackets`,
    );
  }
  return checks.filter((c) => isAccepted(c)).flatMap((c) => c.acceptKeys ?? []);
}

interface Head {
  owner?: string;
  headBranch: string;
  /** The repo that holds the branch, when the clone says which; else it is found by owner. */
  source?: Repo;
}

/**
 * The head when none was given: the checked-out branch in the repo `origin` points at, where the workflow pushes.
 * Read from the remote's URL: `gh repo view` names the upstream repo in a clone that has an `upstream` remote (#2142).
 */
function defaultHead(run: PreflightRun): Head {
  const origin = run.remotes.find((r) => r.name === 'origin');
  const source = origin ? parseRemoteOwner(origin.url) : null;
  if (!source) {
    throw new ValidationError(
      'No origin remote on GitHub to take the head from: pass --head <owner>:<branch>; no PR was created',
    );
  }
  const { branch } = run.output;
  if (branch === null) throw new ValidationError('Detached HEAD: check out the PR branch first; no PR was created');
  return { source, owner: source.owner, headBranch: branch };
}

/** The repo that holds the head branch: `source` when known, the target for a same-repo PR, else the user's fork. */
function headRepo(head: Head, target: Repo, login: string | null, remotes: GitRemote[]): Repo {
  const { source, owner = target.owner } = head;
  if (isSameName(owner, target.owner)) return source ?? target;
  if (login === null || !isSameName(owner, login)) {
    throw new ValidationError(
      `The head owner ${owner} is neither you (${login ?? 'no username set'}) nor ${target.owner}`,
    );
  }
  if (source) return source;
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

/**
 * Record the open PR for the pacing caps (#1911), as `work release --pr` does. Never throws: the PR exists, and the
 * MCP server re-runs the whole call on a ConcurrencyError, which would open a second one. Returns the warning, if any.
 */
async function recordForPacing(prUrl: string): Promise<string | undefined> {
  let cause: string | undefined;
  try {
    ({ gistSyncWarning: cause } = await runWorkRelease({ pr: prUrl }));
  } catch (err) {
    cause = errorMessage(err);
  }
  // The cause can say "re-run the command", so what to run and what not to comes first.
  return cause === undefined
    ? undefined
    : `The PR is open, do not create it again. Recording it for the pacing caps did not finish; in a terminal, run: work release --pr ${prUrl} (cause: ${cause})`;
}

/** The created PR is from the checked repo at the checked commit; else say loudly that a PR exists and differs. */
function assertOpenedAsChecked(data: PullRequest, request: CreateRequest, recordWarning: string | undefined): void {
  const from = data.head.repo?.full_name ?? 'an unknown repo';
  if (data.head.sha === request.sha && isSameName(from, fullName(request.source))) return;
  const unrecorded = recordWarning === undefined ? '' : `. ${recordWarning}`;
  throw new Error(
    `PR #${data.number} was created at ${data.html_url}, but GitHub opened it from ${from} at ${data.head.sha.slice(0, 7)}, ` +
      `not the checked ${fullName(request.source)} at ${request.sha.slice(0, 7)}. The PR exists: check it now and close it if it is wrong${unrecorded}`,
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
  return {
    prUrl: found.html_url,
    number: found.number,
    draft: found.draft === true,
    alreadyExisted: true,
    createdAt: found.created_at,
  };
}

/**
 * After a create without a usable reply: the PR it opened, counted for pacing when GitHub opened it inside the
 * pacing window (a reply lost moments ago), not when it is an older PR found by a repeated create: that would take
 * a `maxNewPrsPerDay` slot for a PR that is not new. Throws when there is none.
 */
async function findAndRecord(...args: Parameters<typeof existingPr>) {
  const { createdAt, ...found } = await existingPr(...args);
  // An unreadable time counts as now, so the PR is recorded rather than lost to the caps.
  const isOld = Date.parse(createdAt) <= Date.now() - PACING_WINDOW_MS;
  return { ...found, recordWarning: isOld ? undefined : await recordForPacing(found.prUrl) };
}

/**
 * Open the PR, or find it when the call failed after GitHub made it (already exists, timeout, 5xx). Either way it is
 * recorded for the pacing caps, also when it then turns out not to be the PR that was checked.
 */
async function createOrFind(octokit: Octokit, request: CreateRequest) {
  assertAttended('create a pull request');
  const { target, source, title, body, head, base, draft } = request;
  const crossRepo = isSameName(fullName(source), fullName(target)) ? {} : { head_repo: fullName(source) };
  let data: PullRequest;
  try {
    ({ data } = await octokit.pulls.create({ ...target, ...crossRepo, title, body, head, base, draft }));
  } catch (err) {
    return findAndRecord(octokit, request, err);
  }
  // Octokit returns a reply that broke off after its headers as a success, with the text it got as data.
  if (!data.html_url) return findAndRecord(octokit, request, new Error('the reply was cut off'));
  const recordWarning = await recordForPacing(data.html_url);
  assertOpenedAsChecked(data, request, recordWarning);
  return {
    recordWarning,
    prUrl: data.html_url,
    number: data.number,
    draft: data.draft === true,
    alreadyExisted: false,
  };
}

/** The trimmed title and the head's owner and branch (null when no head was given); throws on what can be refused before any read. */
function parseRequest(options: PrCreateOptions) {
  const title = options.title.trim();
  if (title === '') throw new ValidationError('The PR title is empty');
  if (/[\r\n]/.test(title)) throw new ValidationError('The PR title must be a single line');
  validateMessage(title);
  validatePrBody(options.body);
  if (options.head === undefined) return { title, given: null };
  const [, owner, headBranch = ''] = HEAD_PATTERN.exec(options.head) ?? [];
  if (!BRANCH_NAME_PATTERN.test(headBranch)) throw new ValidationError(`Invalid head: ${options.head}`);
  const given: Head = { owner, headBranch };
  return { title, given };
}

/** The checked target and commit; throws when a read failed, or when it is not the repo or branch the caller named. */
function checkedTarget(run: PreflightRun, options: PrCreateOptions, given: Head | null) {
  const blind = blindSpots(run.facts);
  if (blind.length > 0) throw new ValidationError(`No PR was created: ${blind.join('; ')}`);
  const { repo, base, branch, dir } = run.output;
  if (!repo || !base || !run.headSha)
    throw new ValidationError('Could not resolve the target repository, base branch and commit');
  if (options.repo !== undefined && !isSameName(options.repo, repo)) {
    throw new ValidationError(`The checks resolved ${repo}, not ${options.repo}; no PR was created`);
  }
  const head = given ?? defaultHead(run);
  const { headBranch } = head;
  // The checks ran on the checked-out branch; a PR from any other branch would not be what was checked.
  if (branch !== headBranch) {
    throw new ValidationError(
      `The head branch ${headBranch} is not the branch checked out in ${dir} (${branch ?? 'detached HEAD'}); no PR was created`,
    );
  }
  return { repo, base, head, sha: run.headSha };
}

/** Everything before the write: the checks, the gate, the fork and the pushed commit. Throws when no PR may be created. */
async function prepare(options: PrCreateOptions) {
  assertAttended('create a pull request');
  const { title, given } = parseRequest(options);
  const octokit = getOctokit(requireGitHubToken());
  const run = await runPreflightOnText(
    { ...options, fetch: true, local: false },
    { prTitle: title, prBody: options.body, prTemplate: null },
  );
  const { repo, base, head: from, sha } = checkedTarget(run, options, given);
  const target = splitRepo(repo);
  const template = await repoTemplateLines(octokit, target, options.template);
  // The run names the target repo, so its template comes after; the checks are pure, so they are judged again with it.
  const result = runPreflightChecks({ ...run.facts, prTemplate: template.lines });
  const accepted = gateChecks(result.checks, new Set(options.accept), template.note);

  const { login } = run.facts;
  const source = headRepo(from, target, login, run.remotes);
  const head = `${source.owner}:${from.headBranch}`;
  const pin = `${head}@${sha}`;
  if (options.pin !== undefined && options.pin !== pin) {
    throw new ValidationError(`The user approved ${options.pin}, but the clone is at ${pin} now; no PR was created`);
  }
  await assertForkOf(octokit, source, target);
  await assertPushed(octokit, source, from.headBranch, sha);
  const request = { body: options.body, draft: options.draft, target, source, login, title, head, base, sha };
  return { octokit, request, accepted, repo, pin, templateNote: template.note, output: { ...run.output, ...result } };
}

/**
 * Run every check {@link runPrCreate} runs and report what it would open, creating nothing: the MCP approval form
 * shows this instead of what the caller says about the checks (#2145). Throws where the create would, and on an
 * accepted key no current check needs: it would accept a state that may only come up after the user approved.
 */
export async function planPrCreate(options: PrCreateOptions): Promise<PrCreatePlan> {
  const { request, accepted, repo, pin, templateNote, output } = await prepare(options);
  const unused = (options.accept ?? []).filter((key) => !accepted.includes(key));
  if (unused.length > 0) {
    throw new ValidationError(
      `No check is in the state ${unused.join(', ')}: leave it out of the accepted keys; no PR was created`,
    );
  }
  const { dir, issueUrl, checks } = output;
  return { dir, repo, pin, issueUrl, checks, accepted, templateNote, base: request.base, head: request.head };
}

/** Check the staged PR and the pushed commit, then open the PR with exactly the checked title, body and draft value. */
export async function runPrCreate(options: PrCreateOptions): Promise<PrCreateOutput> {
  const { octokit, request, accepted, repo, templateNote, output } = await prepare(options);
  const created = await createOrFind(octokit, request);
  const { verdict, checks } = output;
  return { ...created, verdict, checks, repo, accepted, templateNote, head: request.head, base: request.base };
}

/** Text mode: the new PR, then every check that did not pass, the skipped ones included (#2130). */
export function printPrCreate(data: PrCreateOutput): void {
  const kind = data.draft ? 'Draft PR' : 'PR';
  console.log(`${kind} #${data.number} ${data.alreadyExisted ? 'already open' : 'created'}: ${data.prUrl}`);
  for (const check of data.checks) {
    if (check.status !== 'pass') console.log(`  [${check.status}] ${check.id}: ${check.summary}`);
  }
  if (data.templateNote !== null) console.log(`  Template: ${data.templateNote}`);
  if (data.recordWarning !== undefined) console.log(`  Warning: ${data.recordWarning}`);
}
