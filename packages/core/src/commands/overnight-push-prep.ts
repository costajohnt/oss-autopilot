/**
 * `overnight push-prep` (#1698): the deterministic step that stages prepared
 * branches on the user's fork under `prep/*`, so the machine where `/oss`
 * runs can see what a headless overnight box prepared.
 *
 * The model never runs this. A scheduler runs it after the model tick has
 * ended (systemd `ExecStartPost=`, a second launchd step), and it is the only
 * thing in the overnight pipeline that pushes. Three gates, all enforced in
 * code rather than by convention:
 *
 * 1. The push target is the repository GitHub names: the PR's head repo, or
 *    `<login>/<repo>` for an issue. The worktree must hold a remote whose
 *    parsed URL names that same repo; remote names are never trusted, and
 *    neither is the remote's URL, which the worktree's config can rewrite
 *    (#1937). The push goes to a URL built from GitHub's answer, keeping only
 *    that remote's transport (pickRemote).
 * 2. That repo must be a fork (`GET /repos/{owner}/{repo}` says `fork: true`)
 *    of the PR's repo, so the user's own source repos never grow `prep/*`
 *    branches.
 * 3. The ref is always `refs/heads/prep/<branch>` and never `--force`; a
 *    non-fast-forward is a skip with a reason.
 *
 * With `OSS_AUTOPILOT_HANDOFF_DIR` set the tick ran as another user, and the
 * branches arrive as bundles (overnight-handoff.ts). Then there is no
 * worktree, so no remote to compare. Either way the push goes out of a
 * private repo, filled from the bundle or from the worktree's branch.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  errorMessage,
  getOctokit,
  getStateManager,
  isRateLimitError,
  maybeCheckpoint,
  parseGitHubUrl,
  requireGitHubToken,
} from '../core/index.js';
import { assertAttended } from '../core/errors.js';
import { warn } from '../core/logger.js';
import { getReportsDir, resolveDataDir } from '../core/paths.js';
import type { OvernightPrepared, OvernightRecord } from '../core/types.js';
import { handoffDir, importHandoffBundle, importWorktreeBranch, loadHandoff } from './overnight-handoff.js';
import { publishReport, reportDateFor, writePreparedSection } from './overnight.js';

const MODULE = 'overnight-push-prep';

/** The only ref namespace this command ever pushes to. */
export const PREP_REF_PREFIX = 'refs/heads/prep/';

export const GIT_TIMEOUT_MS = 60_000;
// Inherited, any of these would point `git -C <worktree>` at another repository.
const GIT_REDIRECTS = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']);
// `ls-files` on a large repository outgrows the 1 MiB default.
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export interface RemoteOwnerRepo {
  owner: string;
  repo: string;
}

export interface GitRemote {
  name: string;
  url: string;
}

export interface PushTarget extends RemoteOwnerRepo {
  /** Remote name in the worktree, or the fork's URL in handoff mode. */
  remote: string;
}

interface PullHead {
  ref: string;
  repo: { name: string; full_name: string; owner: { login: string } } | null;
}

/** `skipped`: a gate said no, nothing to fix tonight. `failed`: the push itself broke; the CLI exits 1. */
export type PushPrepStatus = 'pushed' | 'planned' | 'skipped' | 'failed';

export interface PushPrepResult {
  url: string;
  branch: string;
  status: PushPrepStatus;
  /** Remote name, `owner/repo`, full ref and compare URL; set once a target resolved. */
  remote?: string;
  repo?: string;
  ref?: string;
  compareUrl?: string;
  /** Why a `skipped` or `failed` entry was not pushed. */
  reason?: string;
}

export interface OvernightPushPrepOutput {
  dryRun: boolean;
  /** Authenticated login every remote owner was compared against. */
  login: string;
  reportPath: string;
  results: PushPrepResult[];
  pushed: number;
  planned: number;
  skipped: number;
  failed: number;
  /** The report file was missing and has been recreated with only the prepared section. */
  reportRecreated?: true;
  /** The pushes and state are recorded, but the report file could not be rewritten. */
  reportWarning?: string;
  gistSyncWarning?: string;
}

export interface OvernightPushPrepOptions {
  dryRun: boolean;
}

/** A ref outside `prep/` reached the push gate: a programming error, so the run stops instead of skipping. */
export class PrepNamespaceError extends Error {
  constructor(ref: string) {
    super(`Internal error: refusing to push ref "${ref}" outside ${PREP_REF_PREFIX}`);
    this.name = 'PrepNamespaceError';
  }
}

// https://github.com/o/r(.git), git@github.com:o/r(.git), ssh://git@github.com(:port)/o/r(.git);
// owner and repo use the same character classes as urls.ts.
const REMOTE_URL_PATTERN =
  /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?::\d+)?\/)([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

/** Pure: owner/repo from a GitHub remote URL (https, scp-style ssh, ssh://); null for anything else. */
export function parseRemoteOwner(url: string): RemoteOwnerRepo | null {
  const m = url.trim().match(REMOTE_URL_PATTERN);
  return m ? { owner: m[1], repo: m[2] } : null;
}

/** Pure: `git remote -v` output to one push URL per remote name. */
export function parseRemotesOutput(stdout: string): GitRemote[] {
  const remotes: GitRemote[] = [];
  for (const line of stdout.split('\n')) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\(push\)$/);
    if (m) remotes.push({ name: m[1], url: m[2] });
  }
  return remotes;
}

/**
 * Pure: the first remote whose parsed URL owner equals `login`. Equality is
 * case-insensitive on the parsed owner, never a substring match, so a remote
 * for `<login>-mirror` or `org/<login>` does not qualify.
 */
export function resolvePushRemote(remotes: GitRemote[], login: string): PushTarget | null {
  // `git push <name>` pushes to EVERY push URL of that remote, so a name with
  // more than one (`git remote set-url --add --push`) can never qualify:
  // validating the first URL would say nothing about the others.
  const pushUrlCount = new Map<string, number>();
  for (const r of remotes) pushUrlCount.set(r.name, (pushUrlCount.get(r.name) ?? 0) + 1);
  for (const r of remotes) {
    // A remote named like an option would reach git's argv; never pick one.
    if (r.name.startsWith('-')) continue;
    if (pushUrlCount.get(r.name) !== 1) continue;
    const parsed = parseRemoteOwner(r.url);
    if (parsed && parsed.owner.toLowerCase() === login.toLowerCase()) return { remote: r.name, ...parsed };
  }
  return null;
}

/** The last gate before `git push`. */
function assertPrepRef(ref: string): void {
  if (!ref.startsWith(PREP_REF_PREFIX) || ref.length === PREP_REF_PREFIX.length) throw new PrepNamespaceError(ref);
}

/**
 * Pure: the full ref for a prepared branch. Built by prefixing a constant, so
 * a ref outside `prep/` cannot be produced; anything git would reject or that
 * could escape the namespace (`..`, a leading `/`, refspec separators) throws
 * instead of being pushed.
 */
export function buildPrepRef(branch: string): string {
  if (
    branch.length === 0 ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.lock') ||
    branch.includes('//') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    /[\s~^:?*[\\]/.test(branch) ||
    [...branch].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  ) {
    throw new Error(`Refusing to build a prep ref from branch "${branch}": not a valid ref name`);
  }
  const ref = `${PREP_REF_PREFIX}${branch}`;
  assertPrepRef(ref);
  return ref;
}

/** Pure: the branch name on the fork (`prep/<branch>`) for a full prep ref. */
export function prepBranchName(ref: string): string {
  assertPrepRef(ref);
  return ref.slice('refs/heads/'.length);
}

/** Pure: `<fork>/compare/<pr-head>...prep/<branch>`. */
export function compareUrlFor(target: RemoteOwnerRepo, prHead: string, prepBranch: string): string {
  return `https://github.com/${target.owner}/${target.repo}/compare/${prHead}...${prepBranch}`;
}

/**
 * Before every command: the directory can be one a caller named and nobody vetted. One laid out as a bare
 * repository is not taken as a repository (a linked worktree still is), and no repository's config names an
 * fsmonitor program to run.
 */
const UNTRUSTED_DIR = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false'];

/**
 * Run `git -C <worktree> <args>` and return its stdout. Also the runner `cleanup` and `pr-preflight` use.
 * To run in a bare repository, name it in `GIT_DIR` through `extraEnv`.
 */
export function git(
  worktree: string,
  args: string[],
  timeoutMs: number = GIT_TIMEOUT_MS,
  extraEnv: Record<string, string> = {},
): string {
  const inherited = Object.entries(process.env).filter(([name]) => !GIT_REDIRECTS.has(name));
  return execFileSync('git', [...UNTRUSTED_DIR, '-C', worktree, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    // Unattended: a credential prompt must fail, not hang until the timeout.
    env: { ...Object.fromEntries(inherited), ...extraEnv, GIT_TERMINAL_PROMPT: '0' },
  });
}

/** Where the preparer puts its worktrees (agents/overnight-preparer.md). */
function worktreesRoot(): string {
  return path.join(resolveDataDir(), 'worktrees');
}

/**
 * True when `worktree`, symlinks resolved, sits below the worktrees root. Both
 * must exist. The path comes from the preparer's report, so Git never runs
 * with the token in a directory it named elsewhere.
 */
function isPreparerWorktree(worktree: string): boolean {
  const root = worktreesRoot();
  if (!fs.existsSync(root)) return false;
  return fs.realpathSync(worktree).startsWith(fs.realpathSync(root) + path.sep);
}

/**
 * The private repo the push runs from: filled from the bundle (handoff) or
 * from the worktree's branch, never anything the tick can write, so the push
 * reads none of the worktree's config or hooks (#1937). The worktree's remote
 * list is read before this, and its config can rewrite what that list shows;
 * the caller only compares it with the target GitHub names.
 */
function importBranchToPush(dropDir: string | null, entry: OvernightPrepared): { repo: string; cleanup: () => void } {
  return dropDir
    ? importHandoffBundle(dropDir, entry.branch)
    : importWorktreeBranch(fs.realpathSync(entry.worktree!), entry.branch);
}

/** Skip reason when the worktree's remote is not the repo the push must go to; null when it is. */
function remoteMismatch(found: PushTarget, expected: RemoteOwnerRepo): string | null {
  const [actual, wanted] = [`${found.owner}/${found.repo}`, `${expected.owner}/${expected.repo}`];
  return actual.toLowerCase() === wanted.toLowerCase()
    ? null
    : `remote ${found.remote} points at ${actual}, not ${wanted}`;
}

// The two SSH spellings of github.com with no port. Only the scheme is taken from the remote.
const SSH_REMOTE = /^(?:git@github\.com:|ssh:\/\/git@github\.com\/)/;

/** What `pickRemote` found: a remote and the URL to push to, or the reason to skip. */
interface PickedRemote {
  target?: PushTarget;
  pushUrl?: string;
  reason?: string;
}

/**
 * The login-owned remote that names `expected`, and the URL to push to: built
 * from `expected` and the literal host, over SSH when that remote's own push
 * URL is an SSH form for github.com, else HTTPS. The remote's string is never
 * pushed to.
 */
function pickRemote(
  remotes: GitRemote[],
  login: string,
  expected: PushTarget,
  worktree: string | undefined,
): PickedRemote {
  const names = [...new Set(remotes.map((r) => r.name))];
  const owned = names.flatMap(
    (name) =>
      resolvePushRemote(
        remotes.filter((r) => r.name === name),
        login,
      ) ?? [],
  );
  if (owned.length === 0) return { reason: `no remote in ${worktree} is owned by ${login}` };
  const target = owned.find((candidate) => remoteMismatch(candidate, expected) === null);
  if (!target) return { reason: remoteMismatch(owned[0], expected) ?? undefined };
  const url = remotes.find((r) => r.name === target.remote)?.url ?? '';
  const pushUrl = SSH_REMOTE.test(url) ? `git@github.com:${expected.owner}/${expected.repo}.git` : expected.remote;
  return { target, pushUrl };
}

function outsideRoot(worktree: string): string {
  return `worktree ${worktree} is not under ${worktreesRoot()}`;
}

function gitStderr(err: unknown): string {
  const stderr = (err as { stderr?: unknown })?.stderr;
  return typeof stderr === 'string' ? stderr.trim() : '';
}

// Only git's two non-fast-forward hints. A bare `[rejected]` also covers
// stale-info and hook rejections, which are failures, not divergence.
function isNonFastForward(err: unknown): boolean {
  return /non-fast-forward|fetch first/.test(gitStderr(err));
}

/** errorMessage alone is "Command failed: git ..."; git's own last lines say why (auth, hook, timeout). */
function pushFailureReason(err: unknown): string {
  const timedOut = (err as { code?: unknown })?.code === 'ETIMEDOUT';
  const tail = gitStderr(err).split('\n').slice(-3).join(' | ');
  const why = timedOut
    ? `timed out after ${GIT_TIMEOUT_MS / 1000}s (the ref may still have landed; the next run re-checks)`
    : errorMessage(err);
  return `push failed: ${why}${tail ? ` [git: ${tail}]` : ''}`;
}

function notPushed(
  status: 'skipped' | 'failed',
  entry: OvernightPrepared,
  reason: string,
  target?: PushTarget,
  ref?: string,
): PushPrepResult {
  warn(MODULE, `${status === 'failed' ? 'Failed' : 'Skipping'} ${entry.branch} for ${entry.url}: ${reason}`);
  return {
    url: entry.url,
    branch: entry.branch,
    status,
    ...(target ? { remote: target.remote, repo: `${target.owner}/${target.repo}` } : {}),
    ...(ref ? { ref } : {}),
    reason,
  };
}

function skip(entry: OvernightPrepared, reason: string, target?: PushTarget, ref?: string): PushPrepResult {
  return notPushed('skipped', entry, reason, target, ref);
}

/** Push every prepared branch of the latest overnight run to `prep/*` on the user's fork. */
export async function runOvernightPushPrep(options: OvernightPushPrepOptions): Promise<OvernightPushPrepOutput> {
  // A scheduler runs this after the model tick has ended, in its own
  // environment. Inside the tick it must not run at all.
  assertAttended('push prepared branches');
  const sm = getStateManager();
  const dropDir = handoffDir();
  const handoff = dropDir ? loadHandoff(dropDir) : null;
  const last: OvernightRecord | undefined = handoff
    ? {
        ...handoff.record,
        reportPath: path.join(getReportsDir(), `overnight-${reportDateFor(new Date(handoff.record.runAt))}.md`),
      }
    : sm.getLastOvernight();
  if (!last) throw new Error('No overnight run recorded yet; run `overnight` first.');
  const lastRun = last; // narrowed binding for the closures below
  if (handoff?.report != null && !options.dryRun) fs.writeFileSync(lastRun.reportPath, handoff.report, { mode: 0o600 });

  const octokit = getOctokit(requireGitHubToken());
  const { data: viewer } = await octokit.users.getAuthenticated();
  const login = viewer.login?.trim();
  if (!login) throw new Error('Could not read the authenticated login from the token; refusing to push anywhere.');
  const configured = sm.getState().config.githubUsername;
  if (configured && configured.toLowerCase() !== login.toLowerCase()) {
    throw new Error(
      `Configured githubUsername "${configured}" does not match the token's login "${login}"; refusing to push anywhere.`,
    );
  }

  // One repo lookup per repo, not per entry.
  const forkVerdicts = new Map<string, string | null>();
  /**
   * Skip reason when `target` is not a fork the login owns, or could not be
   * read; null when it is. The live owner is checked as well as the URL's:
   * GitHub redirects a transferred or renamed repo, so a stale
   * `github.com/<login>/<repo>` URL can resolve to someone else's repo.
   */
  async function forkSkipReason(target: RemoteOwnerRepo, upstream?: string): Promise<string | null> {
    const key = `${target.owner}/${target.repo}|${upstream ?? ''}`.toLowerCase();
    const cached = forkVerdicts.get(key);
    if (cached !== undefined) return cached;
    let reason: string | null;
    try {
      const { data } = await octokit.repos.get({ owner: target.owner, repo: target.repo });
      if (!data.fork) reason = `${target.owner}/${target.repo} is not a fork`;
      else if (data.owner.login.toLowerCase() !== login.toLowerCase())
        reason = `${target.owner}/${target.repo} resolved to ${data.full_name}, not owned by ${login}`;
      else if (upstream && data.parent?.full_name?.toLowerCase() !== upstream.toLowerCase())
        reason = `${data.full_name} is not a fork of ${upstream}`;
      else reason = null;
    } catch (err) {
      // Same convention as the rest of core (errors.ts): a rate limit must
      // propagate, or every entry repeats the doomed call and the run reads
      // as "all skipped".
      if (isRateLimitError(err)) throw err;
      reason = `could not read ${target.owner}/${target.repo}: ${errorMessage(err)}`;
    }
    forkVerdicts.set(key, reason);
    return reason;
  }

  const pulls = new Map<string, Promise<PullHead | undefined>>();
  /** The PR's head (branch and repo), read once per URL; undefined (with a warning) when it cannot be read. */
  function pullFor(url: string): Promise<PullHead | undefined> {
    const parsed = parseGitHubUrl(url);
    if (!parsed || parsed.type !== 'pull') return Promise.resolve(undefined);
    let pending = pulls.get(url);
    if (!pending) {
      pending = octokit.pulls
        .get({ owner: parsed.owner, repo: parsed.repo, pull_number: parsed.number })
        .then(({ data }) => data.head as PullHead)
        .catch((err: unknown) => {
          if (isRateLimitError(err)) throw err;
          warn(MODULE, `Could not read the head of ${url}: ${errorMessage(err)}`);
          return undefined;
        });
      pulls.set(url, pending);
    }
    return pending;
  }

  /** Where a branch for `url` must go: the PR's head repo, or `<login>/<repo>` for an issue; a string is a skip reason. */
  async function expectedTarget(url: string): Promise<{ target: PushTarget; upstream: string } | string> {
    const parsed = parseGitHubUrl(url);
    if (!parsed) return `${url} is not a GitHub PR or issue URL`;
    const upstream = `${parsed.owner}/${parsed.repo}`;
    let owner = login;
    let repo = parsed.repo;
    if (parsed.type === 'pull') {
      const head = (await pullFor(url))?.repo;
      if (!head) return `could not read the head repository of ${url}`;
      if (head.owner.login.toLowerCase() !== login.toLowerCase())
        return `the head of ${url} is ${head.full_name}, not a repo owned by ${login}`;
      owner = head.owner.login;
      repo = head.name;
    }
    return { target: { owner, repo, remote: `https://github.com/${owner}/${repo}.git` }, upstream };
  }

  async function pushOne(entry: OvernightPrepared): Promise<PushPrepResult> {
    // Without the handoff, the worktree's remotes are read; a remote's URL is
    // the worktree's word (a `pushurl` or `pushInsteadOf` there can name any
    // repo the login owns), so one of them only has to agree with the target
    // GitHub names. The push goes to a URL built from that target.
    let remotes: GitRemote[] | undefined;
    if (!dropDir) {
      if (!entry.worktree) return skip(entry, 'no worktree recorded');
      if (!fs.existsSync(entry.worktree)) return skip(entry, `worktree ${entry.worktree} does not exist`);
      if (!isPreparerWorktree(entry.worktree)) return skip(entry, outsideRoot(entry.worktree));
      remotes = parseRemotesOutput(git(entry.worktree, ['remote', '-v']));
    }
    const expected = await expectedTarget(entry.url);
    if (typeof expected === 'string') return skip(entry, expected);
    const picked = remotes ? pickRemote(remotes, login, expected.target, entry.worktree) : {};
    if (picked.reason) return skip(entry, picked.reason);
    const { upstream } = expected;
    const target = picked.target ?? expected.target;
    const pushUrl = picked.pushUrl ?? expected.target.remote;

    const notFork = await forkSkipReason(target, upstream);
    if (notFork) return skip(entry, notFork, target);

    // A recorded name git would reject is a gate saying no, not a broken push.
    let ref: string;
    try {
      ref = buildPrepRef(entry.branch);
    } catch (err) {
      if (err instanceof PrepNamespaceError) throw err;
      return skip(entry, errorMessage(err), target);
    }
    const prepBranch = prepBranchName(ref);
    const head = (await pullFor(entry.url))?.ref;
    const base = {
      url: entry.url,
      branch: entry.branch,
      remote: target.remote,
      repo: `${target.owner}/${target.repo}`,
      ref,
      ...(head ? { compareUrl: compareUrlFor(target, head, prepBranch) } : {}),
    };
    if (options.dryRun) return { ...base, status: 'planned' };

    // The recorded branch, not HEAD: a reused worktree may have something
    // else checked out. `--no-follow-tags` keeps a `push.followTags` config
    // from writing refs/tags/*; `--` keeps the remote name out of option
    // parsing.
    assertPrepRef(ref);
    // A branch that cannot be imported is a failure (the tick recorded a
    // branch it did not deliver), not a gate.
    let source: ReturnType<typeof importBranchToPush>;
    try {
      source = importBranchToPush(dropDir, entry);
    } catch (err) {
      const what = dropDir ? 'bundle import' : 'reading the branch from the worktree';
      return notPushed('failed', entry, `${what} failed: ${errorMessage(err)}`, target, ref);
    }
    try {
      const refspec = `refs/heads/${entry.branch}:${ref}`;
      // The private repo is bare, so it has to be named.
      git(source.repo, ['push', '--no-follow-tags', '--', pushUrl, refspec], GIT_TIMEOUT_MS, { GIT_DIR: source.repo });
    } catch (err) {
      return isNonFastForward(err)
        ? skip(
            entry,
            `non-fast-forward: ${prepBranch} on ${target.remote} has commits this worktree lacks; not forced`,
            target,
            ref,
          )
        : notPushed('failed', entry, pushFailureReason(err), target, ref);
    } finally {
      source.cleanup();
    }
    return { ...base, status: 'pushed' };
  }

  const results: PushPrepResult[] = [];
  // A copy of the whole list, updated in place: if the run stops early, the
  // entries it never reached are kept as they were, not dropped.
  const prepared: OvernightPrepared[] = [...last.prepared];
  let reportRecreated = false;
  let reportWarning: string | null = null;
  let gistSyncWarning: string | null = null;

  /** Record what happened so far. Runs even when the loop throws, so a ref that is live on the fork is never missing from state. */
  async function persist(): Promise<void> {
    if (options.dryRun) return;
    // Live record, not the `lastRun` snapshot: the re-apply below may run
    // after a Gist refresh replaced it.
    const record = (): void => sm.setLastOvernight({ ...(sm.getLastOvernight() ?? lastRun), prepared });
    record();
    try {
      reportRecreated = writePreparedSection(lastRun.reportPath, prepared).reportRecreated;
    } catch (err) {
      // State already has the pushes; a report that cannot be written must
      // not also cost the Gist checkpoint.
      reportWarning = `could not rewrite ${lastRun.reportPath}: ${errorMessage(err)}`;
      warn(MODULE, reportWarning);
    }
    // Outside the try: publishReport warns on its own and must never be
    // mistaken for a failed report write.
    if (!reportWarning) publishReport(sm, lastRun.reportPath);
    gistSyncWarning = await maybeCheckpoint(sm, MODULE, record);
  }

  try {
    for (const [i, entry] of last.prepared.entries()) {
      let result: PushPrepResult;
      try {
        result = await pushOne(entry);
      } catch (err) {
        if (err instanceof PrepNamespaceError || isRateLimitError(err)) throw err;
        result = notPushed('failed', entry, errorMessage(err));
      }
      results.push(result);
      if (result.status === 'pushed' && result.ref) {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { pushProblem: _cleared, ...rest } = entry;
        prepared[i] = {
          ...rest,
          pushedRef: prepBranchName(result.ref),
          pushedAt: new Date().toISOString(),
          ...(result.compareUrl ? { compareUrl: result.compareUrl } : {}),
        };
      } else if (result.status !== 'planned' && result.reason) {
        prepared[i] = { ...entry, pushProblem: result.reason };
      }
    }
  } finally {
    await persist();
  }

  const count = (status: PushPrepStatus) => results.filter((r) => r.status === status).length;
  return {
    dryRun: options.dryRun,
    login,
    reportPath: last.reportPath,
    results,
    pushed: count('pushed'),
    planned: count('planned'),
    skipped: count('skipped'),
    failed: count('failed'),
    ...(reportRecreated ? { reportRecreated: true as const } : {}),
    ...(reportWarning ? { reportWarning } : {}),
    ...(gistSyncWarning ? { gistSyncWarning } : {}),
  };
}
