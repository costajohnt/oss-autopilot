/**
 * pr-preflight command (#1952): one gate before a branch is pushed and a PR
 * is opened. Gathers facts from the local clone (read-only commands) and from
 * GitHub (read-only API), then runs the pure checks in core/pr-preflight.ts:
 * upstream drift, base branch, head branch, working tree, competing work on
 * the issue, the per-repo open-PR cap, the pacing caps, the repo policy and
 * its commit rules.
 *
 * It only reads, so it runs in unattended mode. Without a GitHub token, or
 * with `--local`, the local checks still run and the network checks come back
 * `skipped`; a GitHub read that fails degrades its own check only. The one
 * thing it can change is remote-tracking refs, and only when `--fetch` is
 * passed; without it a stale `<remote>/<base>` is reported, not refreshed.
 */

import type { Octokit } from '@octokit/rest';
import {
  errorMessage,
  fetchIssueVerification,
  getGitHubTokenAsync,
  getHttpStatusCode,
  getOctokit,
  getStateManager,
  parseGitHubUrl,
  splitRepo,
  type IssueVerification,
} from '../core/index.js';
import type { AgentState } from '../core/types.js';
import { ValidationError } from '../core/errors.js';
import {
  runPreflightChecks,
  type PreflightCheck,
  type PreflightFacts,
  type PreflightGitHubFacts,
  type PreflightVerdict,
} from '../core/pr-preflight.js';
import { git, parseRemoteOwner, parseRemotesOutput, resolvePushRemote, type GitRemote } from './overnight-push-prep.js';
import type { RepoCapStatus } from '../core/repo-cap.js';
import { runRepoCap } from './repo-cap.js';
import { effectivePolicy } from '../core/repo-policy.js';
import { getPacingStatus } from '../core/pacing.js';
import { isFirstInRepo } from '../core/pick-snapshot.js';
import {
  BRANCH_NAME_PATTERN,
  ISSUE_URL_PATTERN,
  validateGitHubUrl,
  validatePrBody,
  validateUrl,
} from './validation.js';
import { readDraft } from './draft.js';
import { readRepoScripts, type RepoScripts } from '../core/prose-script.js';
import { findClosingRefs, issueRefKey } from '../core/urls.js';

export interface PrPreflightOptions {
  /** Local clone or worktree; defaults to the current directory. */
  dir?: string;
  /** Issue URL, or an issue number in the upstream repository. */
  issue?: string;
  /** Branch the PR will target; defaults to the upstream default branch. */
  base?: string;
  /** Run `git fetch <remote> <base>` before measuring drift. */
  fetch: boolean;
  /** Skip every GitHub read; for callers that only want the local numbers. */
  local: boolean;
  /** The staged PR body, a file in the draft directory; the disclosure rule is checked against it. */
  bodyFile?: string;
  /** The staged PR title, a file in the draft directory; checked for a WIP marker. */
  titleFile?: string;
  /** The repo's PR template, a file in the draft directory; body lines copied from it are not a description. */
  templateFile?: string;
  /** A script mismatch in the staged title or body warns instead of failing (#1909). */
  allowScriptMismatch?: boolean;
  /** The PR will be opened as a draft, which may keep a WIP title. */
  draft?: boolean;
}

/** The options that are not staged files; the staged text comes separately. */
export type PreflightRunOptions = Omit<PrPreflightOptions, 'bodyFile' | 'titleFile' | 'templateFile'>;

/** The staged PR text the description and language checks read; null where none was given. */
export type StagedPrText = Pick<PreflightFacts, 'prTitle' | 'prBody' | 'prTemplate'>;

export interface PrPreflightOutput {
  verdict: PreflightVerdict;
  dir: string;
  repo: string | null;
  issueUrl: string | null;
  branch: string | null;
  remote: string | null;
  /** `owner/repo` that `remote` points at; differs from `repo` when the clone has no remote for it. */
  remoteRepo: string | null;
  /** The branch the PR targets. Always matches BRANCH_NAME_PATTERN, so it is safe in a shell command (#2174). */
  base: string | null;
  mergeBase: string | null;
  ahead: number | null;
  behind: number | null;
  checks: PreflightCheck[];
}

type DriftFacts = Pick<
  PreflightFacts,
  | 'remoteRefSha'
  | 'behind'
  | 'ahead'
  | 'mergeBase'
  | 'overlappingCommits'
  | 'uncomparedFiles'
  | 'branchCommits'
  | 'uncheckedCommits'
  | 'fetchError'
>;

type FetchMode = 'fetch' | 'no-fetch';

const ISSUE_NUMBER = /^#?(\d+)$/;
const MAX_OVERLAP_LINES = 20;
// ponytail: a branch with more commits than this has only its newest 200 checked, and the commit-rules check warns.
const MAX_BRANCH_COMMITS = 200;
// ponytail: argv ceiling. A branch touching more files than this is checked on the first 500, and the drift check warns.
const MAX_PATHSPECS = 500;

/** Output of a command that may legitimately fail (missing ref, unborn HEAD); null when it does. */
function tryGit(dir: string, args: string[]): string | null {
  try {
    return git(dir, args).trim();
  } catch {
    return null;
  }
}

function repoName(remote: GitRemote | null): string | null {
  const parsed = remote ? parseRemoteOwner(remote.url) : null;
  return parsed ? `${parsed.owner}/${parsed.repo}` : null;
}

/** The remote for `repo` when one points at it, else `upstream`, else `origin`, else the first. */
function pickRemote(remotes: GitRemote[], repo: string | null): GitRemote | null {
  // A remote named like an option would be read as one.
  const usable = remotes.filter((r) => !r.name.startsWith('-'));
  const wanted = repo?.toLowerCase();
  const matching = usable.find((r) => wanted !== undefined && repoName(r)?.toLowerCase() === wanted);
  const named = usable.find((r) => r.name === 'upstream') ?? usable.find((r) => r.name === 'origin');
  return matching ?? named ?? usable.at(0) ?? null;
}

function issueRepo(issue: string | undefined): string | null {
  if (issue === undefined || ISSUE_NUMBER.test(issue)) return null;
  validateUrl(issue);
  validateGitHubUrl(issue, ISSUE_URL_PATTERN, 'issue');
  const parsed = parseGitHubUrl(issue);
  if (!parsed) throw new ValidationError(`Not a parseable GitHub issue URL: ${issue}`);
  return `${parsed.owner}/${parsed.repo}`;
}

function issueUrlFor(issue: string | undefined, repo: string | null): string | null {
  if (issue === undefined) return null;
  const numbered = ISSUE_NUMBER.exec(issue);
  if (!numbered) return issue;
  if (!repo) throw new ValidationError(`No GitHub remote to resolve issue ${issue} against; pass the issue URL`);
  return `https://github.com/${repo}/issues/${numbered[1]}`;
}

async function branchHeadSha(octokit: Octokit, repo: string, branch: string): Promise<string | null> {
  try {
    const { data } = await octokit.repos.getBranch({ ...splitRepo(repo), branch });
    return data.commit.sha;
  } catch (err) {
    if (getHttpStatusCode(err) === 404) return null;
    throw err;
  }
}

async function fetchGitHubFacts(
  octokit: Octokit,
  repo: string,
  base: string | undefined,
): Promise<PreflightGitHubFacts> {
  const { data } = await octokit.repos.get(splitRepo(repo));
  return {
    defaultBranch: data.default_branch,
    parent: data.parent?.full_name ?? null,
    canPush: data.permissions?.push === true,
    baseHeadSha: await branchHeadSha(octokit, repo, base ?? data.default_branch),
  };
}

type TargetFacts = Pick<
  PreflightFacts,
  'repo' | 'remote' | 'remoteRepo' | 'issueUrl' | 'isIssueFromBody' | 'uncheckedIssues' | 'isNewPr'
>;
type NetworkFacts = Pick<
  PreflightFacts,
  | 'networkSkip'
  | 'github'
  | 'issue'
  | 'cap'
  | 'githubError'
  | 'issueError'
  | 'capError'
  | 'issueLabels'
  | 'labelsError'
  | 'repoScripts'
>;

function offline(networkSkip: string): NetworkFacts {
  return {
    networkSkip,
    github: null,
    issue: null,
    cap: null,
    githubError: null,
    issueError: null,
    capError: null,
    issueLabels: null,
    labelsError: null,
    repoScripts: null,
  };
}

/** The issue's label names, for a `maintainer-label` gate. */
async function fetchIssueLabels(octokit: Octokit, issue: { owner: string; repo: string; number: number }) {
  const { data } = await octokit.issues.get({ owner: issue.owner, repo: issue.repo, issue_number: issue.number });
  return data.labels.map((label) => (typeof label === 'string' ? label : (label.name ?? ''))).filter((n) => n !== '');
}

interface Attempt<T> {
  value: T | null;
  error: string | null;
}

const NOT_RUN = { value: null, error: null };

/**
 * One GitHub read. A failure is recorded for its check; bad input from the caller (an issue that does not exist)
 * still throws, unless the input was derived: then it is recorded too, so the other checks can say what is wrong.
 */
async function attempt<T>(read: () => Promise<T>, isInputDerived = false): Promise<Attempt<T>> {
  try {
    return { value: await read(), error: null };
  } catch (err) {
    if (!isInputDerived && err instanceof ValidationError) throw err;
    return { value: null, error: errorMessage(err).split('\n', 1)[0] };
  }
}

/** The repo's language, read only when there is staged text to compare it with (#1909). Never throws. */
async function repoScriptsFor(octokit: Octokit, repo: string, staged: StagedPrText): Promise<RepoScripts | null> {
  if (staged.prTitle === null && staged.prBody === null) return null;
  const { owner, repo: name } = splitRepo(repo);
  return readRepoScripts(octokit, owner, name);
}

async function gatherNetworkFacts(
  target: TargetFacts,
  options: PreflightRunOptions,
  login: string | null,
  shouldReadLabels: boolean,
  staged: StagedPrText,
): Promise<NetworkFacts> {
  const { repo, issueUrl } = target;
  if (options.local) return offline('local mode (--local)');
  if (!repo) return offline('no remote points at a GitHub repository');
  const token = await getGitHubTokenAsync();
  if (!token) return offline('no GitHub token (run gh auth login or set GITHUB_TOKEN)');
  const octokit = getOctokit(token);
  const parsed = issueUrl ? parseGitHubUrl(issueUrl) : null;
  const github = await attempt(() => fetchGitHubFacts(octokit, repo, options.base));
  const issue: Attempt<IssueVerification> = parsed
    ? await attempt(() => fetchIssueVerification(octokit, parsed), target.isIssueFromBody)
    : NOT_RUN;
  // The cap gates a new PR, with or without an issue (#2130); its search needs the username.
  const cap: Attempt<RepoCapStatus> = login && target.isNewPr ? await attempt(() => runRepoCap({ repo })) : NOT_RUN;
  // One more read only where the recorded policy waits for a maintainer's label (#2040).
  const labels: Attempt<string[]> =
    parsed && shouldReadLabels ? await attempt(() => fetchIssueLabels(octokit, parsed)) : NOT_RUN;
  return {
    networkSkip: null,
    github: github.value,
    githubError: github.error,
    issue: issue.value,
    issueError: issue.error,
    cap: cap.value,
    capError: cap.error,
    issueLabels: labels.value,
    labelsError: labels.error,
    repoScripts: await repoScriptsFor(octokit, repo, staged),
  };
}

/**
 * `git log --oneline` lines for commits in `mergeBase..upstream` touching files changed in `mergeBase..HEAD`,
 * and how many of those files were past the limit.
 */
function overlapFacts(
  dir: string,
  mergeBase: string,
  upstream: string,
): Pick<PreflightFacts, 'overlappingCommits' | 'uncomparedFiles'> {
  const files = git(dir, ['diff', '--name-only', '-z', mergeBase, 'HEAD'])
    .split('\0')
    .filter((file) => file !== '');
  // With no upstream commit since the merge base there is nothing to compare a file with.
  if (mergeBase === upstream || files.length === 0) return { overlappingCommits: [], uncomparedFiles: 0 };
  const range = `${mergeBase}..${upstream}`;
  const limit = `--max-count=${MAX_OVERLAP_LINES}`;
  const log = git(dir, [
    '--literal-pathspecs',
    'log',
    '--oneline',
    limit,
    range,
    '--',
    ...files.slice(0, MAX_PATHSPECS),
  ]);
  return {
    overlappingCommits: log.split('\n').filter((line) => line !== ''),
    uncomparedFiles: Math.max(0, files.length - MAX_PATHSPECS),
  };
}

/** Full messages of the branch's own non-merge commits since `mergeBase`, newest first, and how many were past the limit. */
function commitFacts(dir: string, mergeBase: string): Pick<PreflightFacts, 'branchCommits' | 'uncheckedCommits'> {
  const range = `${mergeBase}..HEAD`;
  const log = git(dir, ['log', '--no-merges', `--max-count=${MAX_BRANCH_COMMITS}`, '--format=%B%x00', range]);
  const total = Number(git(dir, ['rev-list', '--count', '--no-merges', range]));
  return {
    branchCommits: log
      .split('\0')
      .map((message) => message.trim())
      .filter((message) => message !== ''),
    uncheckedCommits: Math.max(0, total - MAX_BRANCH_COMMITS),
  };
}

/**
 * Fetch the target branch into its remote-tracking ref, the only thing this command ever changes.
 * The full refspec keeps a branch name from being read as an option. Returns the failure, or null.
 */
function fetchBase(dir: string, remote: string, base: string): string | null {
  try {
    git(dir, ['fetch', '--quiet', remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`]);
    return null;
  } catch (err) {
    return errorMessage(err).split('\n', 1)[0];
  }
}

function gatherDriftFacts(dir: string, remote: string | null, base: string | null, mode: FetchMode): DriftFacts {
  const none = {
    remoteRefSha: null,
    behind: null,
    ahead: null,
    mergeBase: null,
    overlappingCommits: [],
    uncomparedFiles: 0,
    branchCommits: null,
    uncheckedCommits: 0,
  };
  if (!remote || !base) return { ...none, fetchError: null };
  const fetchError = mode === 'fetch' ? fetchBase(dir, remote, base) : null;
  const remoteRefSha = tryGit(dir, ['rev-parse', '--verify', '--quiet', `refs/remotes/${remote}/${base}`]);
  const counts = remoteRefSha ? tryGit(dir, ['rev-list', '--left-right', '--count', `${remoteRefSha}...HEAD`]) : null;
  if (!remoteRefSha || !counts) return { ...none, remoteRefSha, fetchError };
  const [behind, ahead] = counts.split(/\s+/).map(Number);
  const mergeBase = tryGit(dir, ['merge-base', remoteRefSha, 'HEAD']);
  const measured = { ...none, remoteRefSha, behind, ahead, mergeBase, fetchError };
  if (!mergeBase) return measured;
  return { ...measured, ...overlapFacts(dir, mergeBase, remoteRefSha), ...commitFacts(dir, mergeBase) };
}

/**
 * The default branch the clone records for the remote. A remote added by hand has no `HEAD`, so
 * `origin`'s is the fallback: a fork almost always keeps its parent's default branch name.
 */
function localDefaultBranch(dir: string, remote: string | null): string | null {
  if (!remote) return null;
  const names = new Set([remote, 'origin']);
  for (const name of names) {
    const head = tryGit(dir, ['symbolic-ref', '--quiet', '--short', `refs/remotes/${name}/HEAD`]);
    if (head) return head.slice(name.length + 1);
  }
  return null;
}

function repoRoot(dir: string): string {
  const root = tryGit(dir, ['rev-parse', '--show-toplevel']);
  if (!root) throw new ValidationError(`Not a git working tree: ${dir}`);
  return root;
}

/** URLs of the issues these closing references name, once each; a bare `#N` is in `repo`, the PR's target. */
function closedIssueUrls(refs: ReturnType<typeof findClosingRefs>, repo: string | null): string[] {
  const byKey = new Map<string, string>();
  for (const ref of refs) {
    const url = `https://github.com/${ref.repo ?? repo ?? ''}/issues/${ref.number}`;
    const key = issueRefKey(url);
    if (key !== null && !byKey.has(key)) byKey.set(key, url);
  }
  return Array.from(byKey.values());
}

/**
 * Which repository the PR goes to, which remote stands for it, and which issue it is for: the given one, else the
 * first issue of that repository the staged body closes (#2130). The body never picks the repository.
 */
function resolveTarget(remotes: GitRemote[], issue: string | undefined, staged: StagedPrText): TargetFacts {
  const fromIssue = issueRepo(issue);
  const remote = pickRemote(remotes, fromIssue);
  const remoteRepo = repoName(remote);
  const repo = fromIssue ?? remoteRepo;
  const closed = closedIssueUrls(findClosingRefs(staged.prBody ?? '', { markdown: true }), repo);
  const inRepo = `https://github.com/${repo ?? ''}/`.toLowerCase();
  const fromBody = issue === undefined ? closed.find((url) => url.toLowerCase().startsWith(inRepo)) : undefined;
  const issueUrl = fromBody ?? issueUrlFor(issue, repo);
  const checkedKey = issueUrl === null ? null : issueRefKey(issueUrl);
  return {
    repo,
    remoteRepo,
    issueUrl,
    remote: remote?.name ?? null,
    isIssueFromBody: fromBody !== undefined,
    uncheckedIssues: closed.filter((url) => issueRefKey(url) !== checkedKey),
    isNewPr: issue !== undefined || staged.prTitle !== null || staged.prBody !== null,
  };
}

/**
 * `target.uncheckedIssues` plus the issues only a commit message closes: GitHub closes those too once the commit
 * reaches the default branch (#2226). Only for a new PR: on an update they are what the open PR is about.
 * With no remote for the target, the commits are measured against another repository and may not be ours.
 * shortcut: merge commits and commits past MAX_BRANCH_COMMITS are not read; read them too if one hides a reference.
 */
function withCommitIssues(target: TargetFacts, branchCommits: string[] | null): string[] {
  const isMeasuredAgainstTarget = target.repo?.toLowerCase() === target.remoteRepo?.toLowerCase();
  if (!target.isNewPr || branchCommits === null || !isMeasuredAgainstTarget) return target.uncheckedIssues;
  const known = new Set([target.issueUrl, ...target.uncheckedIssues].map((url) => url && issueRefKey(url)));
  const refs = branchCommits.flatMap((message) => findClosingRefs(message));
  const fromCommits = closedIssueUrls(refs, target.repo).filter((url) => !known.has(issueRefKey(url)));
  return [...target.uncheckedIssues, ...fromCommits];
}

type HeadFacts = Pick<PreflightFacts, 'branch' | 'dirtyCount' | 'login' | 'pushRemote'>;

function gatherHeadFacts(dir: string, remotes: GitRemote[], login: string | null): HeadFacts {
  const pushTarget = login ? resolvePushRemote(remotes, login) : null;
  const status = git(dir, ['status', '--porcelain']);
  return {
    login,
    branch: tryGit(dir, ['branch', '--show-current']) || null,
    dirtyCount: status.split('\n').filter((line) => line !== '').length,
    pushRemote: pushTarget?.remote ?? null,
  };
}

function repoScoreFor(state: Readonly<AgentState>, repo: string): AgentState['repoScores'][string] | undefined {
  const lower = repo.toLowerCase();
  return Object.entries(state.repoScores).find(([key]) => key.toLowerCase() === lower)?.[1];
}

/** The repo's contribution policy and whether this is the user's first PR there; read from local state only. */
function policyFacts(
  state: Readonly<AgentState>,
  repo: string | null,
): Pick<PreflightFacts, 'policy' | 'isFirstContribution'> {
  if (!repo) return { policy: null, isFirstContribution: false };
  return {
    policy: effectivePolicy(state, repo),
    // State keys keep the casing of the URL they came from; the remote may differ.
    isFirstContribution: isFirstInRepo(repo, repoScoreFor(state, repo), state.mergedPRs),
  };
}

/** A staged file's text, or null when no file was given. */
function draftOrNull(file: string | undefined): string | null {
  return file === undefined ? null : readDraft(file).content;
}

/** Run every preflight check for the branch checked out in `options.dir`. */
export async function runPrPreflight(options: PrPreflightOptions): Promise<PrPreflightOutput> {
  // Read before anything else, so a bad path fails before any GitHub read.
  const prBody = draftOrNull(options.bodyFile);
  if (prBody !== null) validatePrBody(prBody);
  const staged = {
    prBody,
    prTitle: draftOrNull(options.titleFile),
    prTemplate: draftOrNull(options.templateFile),
  };
  const run = await runPreflightOnText(options, staged);
  return run.output;
}

/** What one preflight run saw: the output, the facts behind it (read errors included) and the clone's remotes. */
export interface PreflightRun {
  output: PrPreflightOutput;
  facts: PreflightFacts;
  remotes: GitRemote[];
  /** HEAD when the run started, before any check read the branch; null on an unborn branch. */
  headSha: string | null;
}

/**
 * Refuse a branch name the upstream repository or the clone supplied that is not a plain one: it is returned to
 * agents that put it in shell commands, where double quotes do not stop `$(...)` (#2174).
 */
function assertPlainBranch(name: string | null | undefined, source: string): void {
  if (name === null || name === undefined || BRANCH_NAME_PATTERN.test(name)) return;
  throw new ValidationError(
    `${source} is named ${JSON.stringify(name)}: only letters, digits, ".", "_", "/" and "-" are accepted, because the name is used in shell commands. Do not run a command with it`,
  );
}

/** Run every preflight check against staged text already read; `pr-create` sends exactly the text it checked (#2085). */
export async function runPreflightOnText(options: PreflightRunOptions, staged: StagedPrText): Promise<PreflightRun> {
  if (options.base !== undefined && !BRANCH_NAME_PATTERN.test(options.base)) {
    throw new ValidationError(`Invalid base branch name: ${options.base}`);
  }
  const dir = repoRoot(options.dir ?? process.cwd());
  const headSha = tryGit(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const remotes = parseRemotesOutput(git(dir, ['remote', '-v']));
  const target = resolveTarget(remotes, options.issue, staged);
  const sm = getStateManager();
  const login = sm.getState().config.githubUsername || null;
  const policy = policyFacts(sm.getState(), target.repo);
  const shouldReadLabels = policy.policy?.prGate === 'maintainer-label';
  const network = await gatherNetworkFacts(target, options, login, shouldReadLabels, staged);
  const localDefault = localDefaultBranch(dir, target.remote);
  assertPlainBranch(network.github?.defaultBranch, `The default branch of ${target.repo ?? 'the repository'}`);
  assertPlainBranch(localDefault, 'The default branch the clone records');
  const base = options.base ?? network.github?.defaultBranch ?? localDefault;
  const drift = gatherDriftFacts(dir, target.remote, base, options.fetch ? 'fetch' : 'no-fetch');
  const facts: PreflightFacts = {
    ...target,
    ...network,
    ...gatherHeadFacts(dir, remotes, login),
    ...drift,
    uncheckedIssues: withCommitIssues(target, drift.branchCommits),
    base,
    localDefault,
    ...policy,
    pacing: getPacingStatus(sm.getState()),
    ...staged,
    isDraft: options.draft === true,
    allowScriptMismatch: options.allowScriptMismatch === true,
  };
  const { repo, remote, remoteRepo, issueUrl, branch, mergeBase, ahead, behind } = facts;
  const result = runPreflightChecks(facts);
  const output = { ...result, dir, repo, issueUrl, branch, remote, remoteRepo, base, mergeBase, ahead, behind };
  return { output, facts, remotes, headSha };
}

/** Text mode: the verdict, then one line per check. */
export function printPrPreflight(data: PrPreflightOutput): void {
  const target = `${data.branch ?? '(detached HEAD)'} -> ${data.repo ?? '(no GitHub remote)'}:${data.base ?? '?'}`;
  console.log(`\nPR preflight: ${data.verdict.toUpperCase()}  ${target}`);
  for (const check of data.checks) {
    console.log(`  [${check.status}] ${check.id}: ${check.summary}`);
  }
}
