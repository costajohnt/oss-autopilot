/**
 * fork-prune (#1912): list the user's forks that no longer back any open PR
 * or unmerged work, and with `--apply` delete them.
 *
 * Dry run by default. `--apply` needs `--expect <digest>` from a dry run and
 * refuses when the prunable set computed now has a different digest, so it
 * deletes exactly the set the user reviewed. Right before each delete it
 * re-evaluates that fork from fresh reads and skips it if it is no longer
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
  errorMessage,
  getHttpStatusCode,
  isOutcomeUnknown,
} from '../core/errors.js';
import { warn } from '../core/logger.js';
import { getDataDir } from '../core/paths.js';
import {
  CountingGraphQL,
  UNCHECKED_OPEN_PRS,
  evaluateAll,
  fetchBranchPRs,
  fetchFork,
  fetchForks,
  fetchOpenPRHeadRepos,
  type ForkFacts,
  type ForkVerdict,
  type PruneContext,
} from '../core/fork-prune.js';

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
  /** SHA-256 of the sorted prunable fork names; pass it to `--apply --expect`. */
  setDigest: string;
  /** The command that deletes exactly this set; dry run with at least one prunable fork only. */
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

/** A fingerprint of the prunable set that ignores order: the XOR of each lowercase name's SHA-256, then hashed with the count. */
export function setDigest(verdicts: readonly ForkVerdict[]): string {
  const names = verdicts.filter((v) => v.verdict === 'PRUNE').map((v) => v.repo.toLowerCase());
  const combined = Buffer.alloc(32);
  for (const name of names) {
    const hash = createHash('sha256').update(name).digest();
    for (const [i, byte] of hash.entries()) combined[i] ^= byte;
  }
  return createHash('sha256').update(combined).update(String(names.length)).digest('hex');
}

async function contextFor(
  gql: CountingGraphQL,
  login: string,
  forks: readonly ForkFacts[],
  state: Readonly<AgentState>,
): Promise<PruneContext> {
  return {
    login,
    openPRHeadRepos: await fetchOpenPRHeadRepos(gql),
    referencedRepos: referencedRepos(state),
    keepForks: new Set((state.config.keepForks ?? []).map((repo) => repo.toLowerCase())),
    branchPRs: await fetchBranchPRs(gql, forks, login),
  };
}

/** The full scan, shared by the dry run and apply. */
async function scan(
  gql: CountingGraphQL,
  state: Readonly<AgentState>,
): Promise<{ login: string; verdicts: ForkVerdict[] }> {
  const { login, forks } = await fetchForks(gql);
  const ctx = await contextFor(gql, login, forks, state);
  return { login, verdicts: await evaluateAll(gql, forks, ctx) };
}

/** Throw when the token lacks `delete_repo`. A token with no `X-OAuth-Scopes` header (fine-grained) is checked at the delete. */
async function assertDeleteScope(octokit: Octokit): Promise<void> {
  const response = await octokit.request('GET /user');
  const header = response.headers['x-oauth-scopes'];
  if (typeof header !== 'string') return;
  const scopes = header.split(',').map((scope) => scope.trim());
  if (!scopes.includes(DELETE_SCOPE)) throw missingScopeError();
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

/** Re-evaluate one fork from fresh reads; the reasons it must be kept, or [] when it is still prunable. */
async function recheck(
  gql: CountingGraphQL,
  repo: string,
  login: string,
  state: Readonly<AgentState>,
): Promise<string[]> {
  const fork = await fetchFork(gql, repo);
  if (!fork) return ['no longer exists'];
  const [verdict] = await evaluateAll(gql, [fork], await contextFor(gql, login, [fork], state));
  return verdict.reasons;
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
      `the delete failed (${errorMessage(deleteError)}) and so did the check whether the fork is gone ` +
        `(${errorMessage(error)}); it may be deleted`,
      { cause: error },
    );
  }
}

/** Re-check one fork and delete it, or say why not. Throws on a failed read or delete. */
async function pruneOne(
  octokit: Octokit,
  gql: CountingGraphQL,
  login: string,
  repo: string,
): Promise<{ isDeleted: true } | { reasons: string[] }> {
  // Checked again here, where the delete is, not only by the caller.
  assertAttended('delete forks');
  const reasons = await recheck(gql, repo, login, getStateManager().getState());
  if (reasons.length > 0) return { reasons };
  const problem = await freshForkProblem(octokit, repo, login);
  if (problem) return { reasons: [problem] };
  const [owner, name] = repo.split('/', 2);
  try {
    await octokit.repos.delete({ owner, repo: name });
  } catch (error) {
    // When the reply to a delete is lost, its retry gets a 404: the fork is deleted (#2196).
    const isMaybeDeleted = getHttpStatusCode(error) === 404 || isOutcomeUnknown(error);
    if (!isMaybeDeleted || !(await isGone(octokit, owner, name, error))) throw error;
    warn('fork-prune', `Deleting ${repo} failed (${errorMessage(error)}), but it is gone; counting it as deleted`);
  }
  return { isDeleted: true };
}

function stopReason(error: unknown, repo: string): string {
  if (getHttpStatusCode(error) === 403) return missingScopeError().message;
  return `stopped at ${repo}: ${errorMessage(error)}`;
}

/** Delete `targets` one by one; any error stops the run and is returned with what was done so far. */
async function applyDeletes(
  octokit: Octokit,
  gql: CountingGraphQL,
  login: string,
  targets: readonly string[],
  onDeleted: ((repo: string) => void) | undefined,
): Promise<{ deleted: string[]; skipped: Array<{ repo: string; reasons: string[] }>; error?: string }> {
  const deleted: string[] = [];
  const skipped: Array<{ repo: string; reasons: string[] }> = [];
  for (const repo of targets) {
    let outcome: Awaited<ReturnType<typeof pruneOne>>;
    try {
      outcome = await pruneOne(octokit, gql, login, repo);
    } catch (error) {
      return { deleted, skipped, error: stopReason(error, repo) };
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

/** List the prunable forks; with `apply`, delete them (see the module comment for the checks). */
export async function runForkPrune(options: ForkPruneOptions = {}): Promise<ForkPruneOutput> {
  if (options.apply) {
    assertAttended('delete forks');
    if (!options.expect) {
      throw new ValidationError('--apply needs --expect <digest> from a dry run, so it deletes the set you reviewed');
    }
  }
  const octokit = getOctokit(requireGitHubToken());
  if (options.apply) await assertDeleteScope(octokit);
  const gql = new CountingGraphQL(octokit.graphql);
  const { login, verdicts } = await scan(gql, getStateManager().getState());
  const digest = setDigest(verdicts);
  const targets = verdicts.filter((v) => v.verdict === 'PRUNE').map((v) => v.repo);
  const base = {
    login,
    forks: verdicts,
    prunable: targets.length,
    kept: verdicts.length - targets.length,
    setDigest: digest,
  };
  if (!options.apply) {
    writeSummary(targets.length);
    return {
      ...base,
      mode: 'dry-run',
      requests: gql.requests,
      ...(targets.length > 0 && { applyCommand: `oss-autopilot fork-prune --apply --expect ${digest}` }),
    };
  }
  if (digest !== options.expect) {
    throw new ValidationError(
      `The prunable set changed since the dry run (${targets.length} fork(s) now); nothing was deleted. ` +
        'Run the dry run again and pass its new --expect value.',
    );
  }
  const result = await applyDeletes(octokit, gql, login, targets, options.onDeleted);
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
  for (const reason of fork.reasons) console.log(`      keep: ${reason}`);
}

/** Text mode: one row per fork, then the totals and what to run next. */
export function printForkPrune(data: ForkPruneOutput): void {
  for (const fork of data.forks) printRow(fork);
  console.log(`\n${data.prunable} prunable, ${data.kept} kept (${data.requests} GraphQL requests)`);
  if (data.mode === 'dry-run') {
    console.log(
      'A branch whose pull request was closed without merging counts as finished: its commits then remain only in that pull request on the parent repository.',
    );
  }
  const unchecked = data.forks.filter((fork) => fork.reasons.includes(UNCHECKED_OPEN_PRS)).length;
  if (unchecked > 0) console.log(`${unchecked} fork(s) kept because their branches could not be checked for open PRs`);
  if (data.applyCommand) console.log(`To delete exactly these: ${data.applyCommand}`);
  // Each delete was printed as it happened (onDeleted); this is the count.
  if (data.deleted) console.log(`${data.deleted.length} fork(s) deleted`);
  if (data.skipped) for (const skip of data.skipped) console.log(`Skipped ${skip.repo}: ${skip.reasons.join('; ')}`);
  if (data.error) console.log(`Stopped: ${data.error}`);
}
