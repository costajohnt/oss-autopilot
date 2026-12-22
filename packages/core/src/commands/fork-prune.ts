/**
 * fork-prune (#1912): list the user's forks that no longer back any open PR
 * or unmerged work, and with `--apply` delete them.
 *
 * Dry run by default. `--apply` needs `--expect <digest>` from a dry run and
 * refuses when the prunable set computed now has a different digest, so it
 * deletes exactly the set the user reviewed; the digest covers every branch
 * tip of those forks, so a branch pushed to after the review changes it.
 * `--apply` is also refused while a `keepForks` entry names no repository
 * GitHub returns. Right before each delete it
 * re-evaluates that fork from fresh reads, local state included, and skips it if it is no longer
 * prunable, then re-reads the repository over REST and deletes it only when
 * GitHub still says it is a fork the user owns. Never in an unattended run,
 * never over MCP.
 */

import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import type { Octokit } from '@octokit/rest';
import { getOctokit, getStateManager, parseGitHubUrl, requireGitHubToken } from '../core/index.js';
import type { AgentState } from '../core/types.js';
import {
  ConfigurationError,
  ValidationError,
  assertAttended,
  describeError,
  getHttpStatusCode,
  isOutcomeUnknown,
  isRateLimitOrAuthError,
} from '../core/errors.js';
import { warn } from '../core/logger.js';
import { getDataDir } from '../core/paths.js';
import { hasResetNotice } from '../core/state-notices.js';
import {
  CountingGraphQL,
  UNCHECKED_OPEN_PRS,
  UNCHECKED_PARENT,
  COMPARE_FAILED,
  evaluateAll,
  fetchBranchPRs,
  fetchFork,
  fetchForks,
  fetchOpenPRHeadRepos,
  type ForkFacts,
  type ForkVerdict,
  type PruneContext,
} from '../core/fork-prune.js';

const MODULE = 'fork-prune';

export interface ForkPruneOptions {
  /** Delete the prunable set. */
  apply?: boolean;
  /** Digest of the prunable set a dry run printed; required with `apply`. */
  expect?: string;
  /** Called after each successful delete, so a terminal shows it as it happens. */
  onDeleted?: (repo: string) => void;
}

export interface ForkPruneOutput {
  mode: 'dry-run' | 'apply';
  login: string;
  forks: ForkVerdict[];
  prunable: number;
  kept: number;
  /** Fingerprint of the prunable forks and their branch tips; pass it to `--apply --expect`. */
  setDigest: string;
  /** `keepForks` entries GitHub returns no repository for; `--apply` is refused while there are any. */
  unresolvedKeepForks?: string[];
  /** Repos local state refers to that GitHub does not return (deleted, blocked, or not visible to this token); forks of the same name are kept. */
  unresolvedReferences?: string[];
  /** The command that deletes exactly this set; dry run with at least one prunable fork and intact local state only. */
  applyCommand?: string;
  /** GraphQL requests the scan made. */
  requests: number;
  deleted?: string[];
  skipped?: Array<{ repo: string; reasons: string[] }>;
  /** Why apply stopped before the end of the set. */
  error?: string;
}

export const DELETE_SCOPE = 'delete_repo';
export const SCOPE_COMMAND = `gh auth refresh -h github.com -s ${DELETE_SCOPE}`;
/** The cached dry-run count the daily digest reads, so `daily` makes no fork scan. */
export const FORK_PRUNE_SUMMARY_FILE = 'fork-prune-summary.json';
/** How long a cached count stays in the digest. */
export const FORK_PRUNE_SUMMARY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** Lowercase repos local state refers to: claimed issues, work claims, prepared overnight branches. */
export function referencedRepos(state: Readonly<AgentState>): Set<string> {
  const urls = [
    ...state.activeIssues.filter((issue) => issue.status !== 'candidate').map((issue) => issue.url),
    ...(state.workClaims ?? []).map((claim) => claim.url),
    ...(state.lastOvernight?.prepared ?? []).map((item) => item.url),
  ];
  const repos = new Set<string>();
  for (const url of urls) {
    const parsed = parseGitHubUrl(url);
    if (parsed) repos.add(`${parsed.owner}/${parsed.repo}`.toLowerCase());
  }
  return repos;
}

/**
 * A fingerprint of the prunable set that ignores order: the XOR of the
 * SHA-256 of each fork's lowercase name and of each of its branches with its
 * tip, then hashed with the count. A branch moved, added or removed after the
 * dry run changes it (#2128). Every hashed string is distinct (branch entries
 * carry NUL, which no fork or branch name can), so none cancels another.
 */
export function setDigest(verdicts: readonly ForkVerdict[]): string {
  const pruned = verdicts.filter((v) => v.verdict === 'PRUNE');
  const entries = pruned.flatMap((v) => {
    const repo = v.repo.toLowerCase();
    return [repo, ...v.safeBranches.map((branch) => `${repo}\0${branch.name}\0${branch.tipOid ?? ''}`)];
  });
  const combined = Buffer.alloc(32);
  for (const entry of entries) {
    const hash = createHash('sha256').update(entry).digest();
    for (const [i, byte] of hash.entries()) combined[i] ^= byte;
  }
  return createHash('sha256').update(combined).update(String(pruned.length)).digest('hex');
}

type RepoData = Awaited<ReturnType<Octokit['repos']['get']>>['data'];

/** The lowercase name of a repository, and of its parent and source when it is a fork. */
function lineageOf(data: RepoData): string[] {
  const lineage = data.fork ? [data.parent?.full_name, data.source?.full_name] : [];
  return [data.full_name, ...lineage].filter((name) => name !== undefined).map((name) => name.toLowerCase());
}

/**
 * GitHub answered for this one repository, but not with it: gone or hidden
 * (404), blocked for legal reasons (451), or refused by a policy (a 403 that
 * is no rate limit). Any other failure says nothing about the repository.
 */
function isRepoWithheld(error: unknown): boolean {
  const status = getHttpStatusCode(error);
  return status === 404 || status === 451 || (status === 403 && !isRateLimitOrAuthError(error));
}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/;

/**
 * Stored `owner/repo` names resolved to the name GitHub uses now, cached for
 * one run (#2129). A REST read follows a rename or transfer, so a stored name
 * still matches the fork's parent after the parent moved. A stored repository
 * that is itself a fork also stands for its parent and source: the user's
 * fork may hang off either of those instead.
 */
export class RepoNames {
  private readonly cache = new Map<string, string[] | null>();
  constructor(private readonly octokit: Octokit) {}

  /** The current lowercase name, then a fork's parent and source; null when GitHub does not return the repository. */
  private async current(stored: string): Promise<string[] | null> {
    const key = stored.toLowerCase();
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    let resolved: string[] | null = null;
    if (REPO_NAME.test(stored)) {
      const [owner, repo] = stored.split('/', 2);
      try {
        const { data } = await this.octokit.repos.get({ owner, repo });
        resolved = lineageOf(data);
      } catch (error) {
        if (!isRepoWithheld(error)) throw error;
      }
    }
    this.cache.set(key, resolved);
    return resolved;
  }

  /** The lowercase stored names and their current names; `unresolved` holds the stored names GitHub does not return. */
  async resolve(stored: Iterable<string>): Promise<{ names: Set<string>; unresolved: string[] }> {
    const names = new Set<string>();
    const unresolved: string[] = [];
    for (const name of stored) {
      names.add(name.toLowerCase());
      const current = await this.current(name);
      if (current === null) unresolved.push(name);
      else for (const known of current) names.add(known);
    }
    return { names, unresolved };
  }
}

interface Context {
  ctx: PruneContext;
  unresolvedKeepForks: string[];
  unresolvedReferences: string[];
}

async function contextFor(
  gql: CountingGraphQL,
  names: RepoNames,
  login: string,
  forks: readonly ForkFacts[],
  state: Readonly<AgentState>,
): Promise<Context> {
  const keep = await names.resolve(state.config.keepForks ?? []);
  const referenced = await names.resolve(referencedRepos(state));
  return {
    ctx: {
      login,
      openPRHeadRepos: await fetchOpenPRHeadRepos(gql),
      referencedRepos: referenced.names,
      unresolvedRepoNames: new Set(referenced.unresolved.map((name) => name.split('/', 2)[1].toLowerCase())),
      keepForks: keep.names,
      branchPRs: await fetchBranchPRs(gql, forks, login),
    },
    unresolvedKeepForks: keep.unresolved,
    unresolvedReferences: referenced.unresolved,
  };
}

/** The full scan, shared by the dry run and apply. */
async function scan(
  gql: CountingGraphQL,
  octokit: Octokit,
  names: RepoNames,
  state: Readonly<AgentState>,
): Promise<Omit<Context, 'ctx'> & { login: string; verdicts: ForkVerdict[] }> {
  const { login, forks } = await fetchForks(gql);
  const { ctx, ...unresolved } = await contextFor(gql, names, login, forks, state);
  return { login, verdicts: await evaluateAll(gql, octokit.repos, forks, ctx), ...unresolved };
}

function unresolvedKeepForksMessage(names: readonly string[]): string {
  return `keepForks names a repository GitHub does not return, or an entry that is not owner/repo (${names.join(', ')}), so the forks it protects cannot be matched`;
}

/**
 * Throw when the token lacks `delete_repo`. True when its scopes were read;
 * false for a token with no `X-OAuth-Scopes` header (fine-grained), whose
 * permission shows only at the delete.
 */
async function hasListedDeleteScope(octokit: Octokit): Promise<boolean> {
  const response = await octokit.request('GET /user');
  const header = response.headers['x-oauth-scopes'];
  if (typeof header !== 'string') return false;
  const scopes = header.split(',').map((scope) => scope.trim());
  if (!scopes.includes(DELETE_SCOPE)) throw missingScopeError();
  return true;
}

function missingScopeError(): ConfigurationError {
  return new ConfigurationError(
    `Deleting forks needs the ${DELETE_SCOPE} token scope, which this token does not have. ` +
      `Grant it yourself, then run the command again: ${SCOPE_COMMAND}`,
  );
}

/** Why `repo` must not be deleted, judged from a fresh REST read; null when it is still the user's fork. */
async function freshForkProblem(octokit: Octokit, repo: string, login: string): Promise<string | null> {
  const [owner, name] = repo.split('/', 2);
  const { data } = await octokit.repos.get({ owner, repo: name });
  if (!data.fork || !data.parent) return 'not a fork when read right before the delete';
  if (data.owner.login.toLowerCase() !== login.toLowerCase()) return 'not owned by you';
  return null;
}

/** Re-evaluate one fork from fresh reads; the reasons it must be kept ([] when it is still prunable) and the branches judged. */
async function recheck(
  gql: CountingGraphQL,
  octokit: Octokit,
  names: RepoNames,
  repo: string,
  login: string,
  state: Readonly<AgentState>,
): Promise<{ reasons: string[]; tips?: Map<string, string | null> }> {
  const fork = await fetchFork(gql, repo);
  if (!fork) return { reasons: ['no longer exists'] };
  const { ctx, unresolvedKeepForks } = await contextFor(gql, names, login, [fork], state);
  if (unresolvedKeepForks.length > 0) return { reasons: [unresolvedKeepForksMessage(unresolvedKeepForks)] };
  const [verdict] = await evaluateAll(gql, octokit.repos, [fork], ctx);
  return { reasons: verdict.reasons, tips: tipsOf(fork) };
}

/** Every branch name with its tip. */
function tipsOf(fork: ForkFacts): Map<string, string | null> {
  return new Map(fork.branches.map((branch) => [branch.name, branch.tipOid]));
}

/** Whether the branches read now differ from `tips` (a push while the fork was checked), or cannot all be read. */
async function haveBranchesChanged(
  gql: CountingGraphQL,
  repo: string,
  tips: ReadonlyMap<string, string | null> | undefined,
): Promise<boolean> {
  const fork = await fetchFork(gql, repo);
  if (!tips || !fork || !fork.hasAllBranches) return true;
  const now = tipsOf(fork);
  return now.size !== tips.size || [...now].some(([name, tip]) => !tips.has(name) || tips.get(name) !== tip);
}

/** The delete call itself failed, as opposed to a read before it. */
class DeleteFailedError extends Error {
  constructor(
    readonly failure: unknown,
    options?: ErrorOptions,
  ) {
    super(describeError(failure), options);
    this.name = 'DeleteFailedError';
  }
}

/**
 * Local state as it is on disk, or in the Gist, now: a claim or keepForks
 * entry added since the scan counts. Throws when the Gist could not be
 * refreshed or the file had to be recovered, since what is served instead may
 * lack exactly those entries. (The Gist store fetches at most every 30 s.)
 */
async function freshState(): Promise<Readonly<AgentState>> {
  const stateManager = getStateManager();
  if (stateManager.isGistMode()) await stateManager.refreshFromGist();
  else stateManager.reloadIfChanged();
  const staleness = stateManager.getStateStaleness();
  if (staleness) {
    throw new ConfigurationError(
      `local state could not be refreshed (${staleness.reason}), so newer keepForks and claims may be missing`,
    );
  }
  const recovery = stateManager.getLoadRecovery();
  if (recovery) {
    throw new ConfigurationError(
      `the local state file could not be used (${recovery.reason}), so its keepForks and claims may be missing; check it before deleting forks`,
    );
  }
  return stateManager.getState();
}

/** After a failed delete: whether the repository, readable right before it, now answers 404. Throws when that is unknown. */
async function isGone(octokit: Octokit, owner: string, repo: string, deleteError: unknown): Promise<boolean> {
  try {
    await octokit.repos.get({ owner, repo });
    return false;
  } catch (error) {
    if (getHttpStatusCode(error) === 404) return true;
    // No status: a 403 here is not the missing delete scope stopReason() would name.
    throw new Error(
      `the delete failed (${describeError(deleteError)}) and so did the check whether the fork is gone ` +
        `(${describeError(error)}); it may be deleted`,
      { cause: error },
    );
  }
}

/** Re-check one fork and delete it, or say why not. Throws on a failed read or delete. */
async function pruneOne(
  octokit: Octokit,
  gql: CountingGraphQL,
  names: RepoNames,
  login: string,
  repo: string,
): Promise<{ isDeleted: true } | { reasons: string[] }> {
  // Checked again here, where the delete is, not only by the caller.
  assertAttended('delete forks');
  const { reasons, tips } = await recheck(gql, octokit, names, repo, login, await freshState());
  if (reasons.length > 0) return { reasons };
  const problem = await freshForkProblem(octokit, repo, login);
  if (problem) return { reasons: [problem] };
  // The compares take time: a branch pushed meanwhile was never judged.
  if (await haveBranchesChanged(gql, repo, tips)) return { reasons: ['its branches changed while it was checked'] };
  const [owner, name] = repo.split('/', 2);
  try {
    await octokit.repos.delete({ owner, repo: name });
  } catch (error) {
    // When the reply to a delete is lost, its retry gets a 404: the fork is deleted (#2196).
    const isMaybeDeleted = getHttpStatusCode(error) === 404 || isOutcomeUnknown(error);
    if (!isMaybeDeleted || !(await isGone(octokit, owner, name, error))) throw new DeleteFailedError(error);
    warn('fork-prune', `Deleting ${repo} failed (${describeError(error)}), but it is gone; counting it as deleted`);
  }
  return { isDeleted: true };
}

/**
 * Why apply stopped. The scope hint only for a 403 on the delete call that is
 * not a rate limit, from a token whose scopes could not be read; any other
 * failure is reported with GitHub's message (#2129).
 */
function stopReason(error: unknown, repo: string, isScopeKnown: boolean): string {
  const stopped = `stopped at ${repo}: ${describeError(error instanceof DeleteFailedError ? error.failure : error)}`;
  if (!(error instanceof DeleteFailedError)) return stopped;
  const { failure } = error;
  if (isScopeKnown || getHttpStatusCode(failure) !== 403 || isRateLimitOrAuthError(failure)) return stopped;
  return `${stopped}. ${missingScopeError().message}`;
}

/** Delete `targets` one by one; any error stops the run and is returned with what was done so far. */
async function applyDeletes(
  octokit: Octokit,
  gql: CountingGraphQL,
  names: RepoNames,
  login: string,
  targets: readonly string[],
  isScopeKnown: boolean,
  onDeleted: ((repo: string) => void) | undefined,
): Promise<{ deleted: string[]; skipped: Array<{ repo: string; reasons: string[] }>; error?: string }> {
  const deleted: string[] = [];
  const skipped: Array<{ repo: string; reasons: string[] }> = [];
  for (const repo of targets) {
    let outcome: Awaited<ReturnType<typeof pruneOne>>;
    try {
      outcome = await pruneOne(octokit, gql, names, login, repo);
    } catch (error) {
      return { deleted, skipped, error: stopReason(error, repo, isScopeKnown) };
    }
    if ('reasons' in outcome) {
      skipped.push({ repo, reasons: outcome.reasons });
    } else {
      deleted.push(repo);
      onDeleted?.(repo);
    }
  }
  return { deleted, skipped };
}

function summaryFile(): string {
  return path.join(getDataDir(), FORK_PRUNE_SUMMARY_FILE);
}

function writeSummary(prunable: number): void {
  const now = new Date();
  fs.writeFileSync(summaryFile(), JSON.stringify({ prunable, checkedAt: now.toISOString() }), { mode: 0o600 });
}

/** The cached summary as stored, or null when it is missing or unreadable. */
function readSummary(): { prunable?: unknown; checkedAt?: unknown } | null {
  let text: string;
  try {
    text = fs.readFileSync(summaryFile(), 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text) as { prunable?: unknown; checkedAt?: unknown };
  } catch {
    return null;
  }
}

/** The digest line from the last dry run, or null when there is none, it is stale, or nothing is prunable. */
export function cachedForkPruneLine(nowMs = Date.now()): string | null {
  const summary = readSummary();
  if (summary === null) return null;
  const { prunable, checkedAt } = summary;
  if (typeof prunable !== 'number' || typeof checkedAt !== 'string' || prunable <= 0) return null;
  const checkedMs = Date.parse(checkedAt);
  if (!Number.isFinite(checkedMs) || checkedMs > nowMs || nowMs - checkedMs > FORK_PRUNE_SUMMARY_MAX_AGE_MS)
    return null;
  const forks = prunable === 1 ? 'fork' : 'forks';
  return `🍴 ${prunable} ${forks} prunable (checked ${checkedAt.slice(0, 10)}; run fork-prune to review)`;
}

/**
 * The apply command of a dry run, when there is something to delete. None when
 * this process had to recover local state: the next one loads what the
 * recovery wrote and cannot tell that entries are missing.
 */
function applyCommandFor(prunable: number, digest: string): Pick<ForkPruneOutput, 'applyCommand'> {
  if (prunable === 0) return {};
  const recovery = getStateManager().getLoadRecovery();
  if (!recovery) return { applyCommand: `oss-autopilot fork-prune --apply --expect ${digest}` };
  warn(
    MODULE,
    `The local state file could not be used (${recovery.reason}), so keepForks entries and claims may be missing. ` +
      'No apply command is given: check them, then run the dry run again.',
  );
  return {};
}

/** List the prunable forks; with `apply`, delete them (see the module comment for the checks). */
export async function runForkPrune(options: ForkPruneOptions = {}): Promise<ForkPruneOutput> {
  const stateManager = getStateManager();
  // A command that saved since the loss leaves only the notice to tell by.
  const isLost = stateManager.getLoadRecovery()?.source === 'fresh' || hasResetNotice();
  if (isLost || stateManager.isMissingLocalCopy()) {
    throw new ConfigurationError(
      'The saved state could not be read, so the forks listed in keepForks are not known. Nothing was checked or ' +
        'deleted. Restore the state or fix the access to the state Gist, then run this again.',
    );
  }
  if (options.apply) {
    assertAttended('delete forks');
    if (!options.expect) {
      throw new ValidationError('--apply needs --expect <digest> from a dry run, so it deletes the set you reviewed');
    }
  }
  const octokit = getOctokit(requireGitHubToken());
  const isScopeKnown = options.apply ? await hasListedDeleteScope(octokit) : false;
  const gql = new CountingGraphQL(octokit.graphql);
  const names = new RepoNames(octokit);
  const { login, verdicts, unresolvedKeepForks, unresolvedReferences } = await scan(
    gql,
    octokit,
    names,
    getStateManager().getState(),
  );
  const digest = setDigest(verdicts);
  const targets = verdicts.filter((v) => v.verdict === 'PRUNE').map((v) => v.repo);
  const base = {
    login,
    forks: verdicts,
    prunable: targets.length,
    kept: verdicts.length - targets.length,
    setDigest: digest,
    ...(unresolvedKeepForks.length > 0 && { unresolvedKeepForks }),
    ...(unresolvedReferences.length > 0 && { unresolvedReferences }),
  };
  if (!options.apply) {
    writeSummary(targets.length);
    return {
      ...base,
      mode: 'dry-run',
      requests: gql.requests,
      ...applyCommandFor(targets.length, digest),
    };
  }
  if (unresolvedKeepForks.length > 0) {
    throw new ValidationError(
      `${unresolvedKeepForksMessage(unresolvedKeepForks)}; nothing was deleted. ` +
        'Fix or remove those keepForks entries, then run the dry run again.',
    );
  }
  if (digest !== options.expect) {
    throw new ValidationError(
      `The prunable set changed since the dry run (${targets.length} fork(s) now); nothing was deleted. ` +
        'Run the dry run again and pass its new --expect value.',
    );
  }
  const result = await applyDeletes(octokit, gql, names, login, targets, isScopeKnown, options.onDeleted);
  // The digest line must not keep announcing forks that are gone.
  writeSummary(targets.length - result.deleted.length);
  return { ...base, mode: 'apply', requests: gql.requests, ...result };
}

function printRow(fork: ForkVerdict): void {
  const prs = `open PRs from fork: ${fork.hasOpenPRFromFork ? 'yes' : 'no'}, to fork: ${fork.openPRsToFork}`;
  const own = fork.ownBranches.map((b) => `${b.name} [${b.prStates.join(',') || 'no PR'}]`).join('; ');
  console.log(
    `${fork.verdict}  ${fork.repo}  parent: ${fork.parent ?? '(none)'}  branches: ${fork.branchCount}  ${prs}`,
  );
  if (own) console.log(`      your branches: ${own}`);
  for (const branch of fork.safeBranches) {
    console.log(`      safe: ${branch.name} @ ${branch.tipOid?.slice(0, 12) ?? '(unknown tip)'}: ${branch.why}`);
  }
  for (const reason of fork.reasons) console.log(`      keep: ${reason}`);
}

/** The lines about names that did not resolve and checks that could not run. */
function printWarnings(data: ForkPruneOutput): void {
  if (data.unresolvedKeepForks) {
    console.log(`${unresolvedKeepForksMessage(data.unresolvedKeepForks)}; --apply is refused until that is fixed`);
  }
  if (data.unresolvedReferences) {
    console.log(
      `Local state refers to repositories GitHub does not return: ${data.unresolvedReferences.join(', ')}; forks of the same name are kept`,
    );
  }
  const unchecked = data.forks.filter((fork) => fork.reasons.includes(UNCHECKED_OPEN_PRS)).length;
  if (unchecked > 0) console.log(`${unchecked} fork(s) kept because their branches could not be checked for open PRs`);
  // A failed compare is its own reason; a fork whose open-PR check failed was never compared at all.
  const uncompared = data.forks.filter(
    (fork) =>
      (fork.reasons.includes(UNCHECKED_PARENT) && !fork.reasons.includes(UNCHECKED_OPEN_PRS)) ||
      fork.reasons.some((reason) => reason.includes(COMPARE_FAILED)),
  ).length;
  if (uncompared > 0) {
    console.log(`${uncompared} fork(s) kept because they could not be compared with the parent; run again later`);
  }
}

/** Text mode: one row per fork, then the totals and what to run next. */
export function printForkPrune(data: ForkPruneOutput): void {
  for (const fork of data.forks) printRow(fork);
  console.log(`\n${data.prunable} prunable, ${data.kept} kept (${data.requests} GraphQL requests)`);
  if (data.mode === 'dry-run') {
    console.log(
      'A branch whose pull request into another repository was closed without merging counts as finished: its commits then remain only in that pull request, on the repository it targeted. A fork that is itself the target of a closed, unmerged pull request is kept.',
    );
  }
  printWarnings(data);
  if (data.applyCommand) console.log(`To delete exactly these: ${data.applyCommand}`);
  // Each delete was printed as it happened (onDeleted); this is the count.
  if (data.deleted) console.log(`${data.deleted.length} fork(s) deleted`);
  if (data.skipped) for (const skip of data.skipped) console.log(`Skipped ${skip.repo}: ${skip.reasons.join('; ')}`);
  if (data.error) console.log(`Stopped: ${data.error}`);
}
