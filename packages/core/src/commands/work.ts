/**
 * Work claim commands (#1856, #1852 gap 2): `work claim`, `work finish`,
 * `work release`, `work list`.
 *
 * A claim records that some session is working an item, so other sessions
 * (same machine or another one via the Gist) see it instead of starting the
 * same work. `implementation` claims sit on issue URLs while a fix is built
 * in the background; `pr` claims sit on PR URLs while a session does Tier 2
 * work there. Rules live in `core/work-claims.ts`; this file validates input,
 * applies the state mutation and pushes it to the Gist.
 *
 * Each `run*` has a `*Work(stateManager, options)` twin that takes the
 * manager explicitly, so the Gist concurrency tests can drive two machines
 * through the real command path.
 */

import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  WORK_CLAIM_DEFAULT_TTL_HOURS,
  WORK_CLAIM_FINISHED_TTL_HOURS,
  WORK_CLAIM_MAX_TTL_HOURS,
  checkImplementationClaim,
  describeWorkClaim,
  findWorkClaim,
  getMachineId,
  getStateManager,
  heldByOtherSession,
  maybeCheckpoint,
  normalizeWorktreePath,
  type StateManager,
  type WorkClaim,
  type WorkClaimKind,
} from '../core/index.js';
import { ValidationError, errorMessage } from '../core/errors.js';
import { warn } from '../core/logger.js';
import { isOwnRepo } from '../core/urls.js';
import { buildStalenessWarning, type DailyWarning } from '../formatters/json.js';
import { ISSUE_URL_PATTERN, PR_URL_PATTERN, validateGitHubUrl, validateUrl } from './validation.js';

const MODULE = 'work';

/** Longest free-text field (`session`, `branch`, `worktree`, `runId`) accepted, in characters. */
const MAX_FIELD_LENGTH = 500;

/** Control characters (Unicode category Cc), which would break the one-line menu rendering of a claim. */
const CONTROL_CHARACTERS = /\p{Cc}/u;

export interface WorkClaimOptions {
  url: string;
  kind: WorkClaimKind;
  /** Name of the session taking the claim, e.g. `air/20261102T120733-3f9a`. */
  session: string;
  branch?: string;
  /** Checkout the implementation runs in; required for a local implementation (one implementation per checkout). */
  worktree?: string;
  /** Remote worker run id; required for an implementation with no local worktree. */
  runId?: string;
  /** Claim lifetime in hours; defaults per kind (implementation 24, pr 12). */
  ttlHours?: number;
  /** Replace a live claim another session holds on the item. Without it such a claim is refused. */
  takeover?: boolean;
}

/** What `work claim` did to the item: nothing was there, this session renewed its own claim, or another session's claim was replaced. */
export type WorkClaimOutcome = 'claimed' | 'renewed' | 'took-over';

export interface WorkClaimOutput {
  claim: WorkClaim;
  outcome: WorkClaimOutcome;
  /**
   * False when the claim exists on this machine only: the Gist push failed
   * (`gistSyncWarning`) or Gist persistence is degraded. Other machines
   * cannot see it, so a workflow should not treat the item as reserved.
   */
  synced: boolean;
  /** Set when the post-mutation Gist checkpoint failed; the local mutation succeeded (#1370). */
  gistSyncWarning?: string;
}

export interface WorkFinishOptions {
  url: string;
  /** When given, the live claim must belong to this session; a mismatch is refused instead of finishing someone else's run. */
  session?: string;
}

export interface WorkFinishOutput {
  url: string;
  /** The claim as marked finished, or null when no live claim exists on the item. */
  claim: WorkClaim | null;
  gistSyncWarning?: string;
}

export interface WorkReleaseOptions {
  url?: string;
  /** Release every claim this session holds (optionally only `kind`). */
  session?: string;
  kind?: WorkClaimKind;
  /** A PR the session just opened, recorded for the pacing caps (#1911). */
  pr?: string;
}

export interface WorkReleaseOutput {
  /** URLs of the live claims released, in stored order. */
  released: string[];
  /** The `pr` recorded for the pacing caps; absent when none was given or it is to the user's own repo. */
  recordedPR?: string;
  gistSyncWarning?: string;
}

export interface WorkListOutput {
  /** Live claims, in stored order. */
  claims: WorkClaim[];
  /** Stored claims past `expiresAt`; pruned by the next claim write. */
  expiredCount: number;
  /** When the list was computed; `expiresAt` values compare against this. */
  now: string;
  /** Set when the list comes from a stale copy: the Gist refresh failed, so another machine's claims may be missing (#1193). */
  warnings?: DailyWarning[];
}

function isoAt(ms: number): string {
  const at = new Date(ms);
  return at.toISOString();
}

function validateField(name: string, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new ValidationError(`--${name} must not be empty`);
  if (trimmed.length > MAX_FIELD_LENGTH)
    throw new ValidationError(`--${name} is longer than ${MAX_FIELD_LENGTH} characters`);
  if (CONTROL_CHARACTERS.test(trimmed)) throw new ValidationError(`--${name} must not contain control characters`);
  return trimmed;
}

function validateKind(kind: string): WorkClaimKind {
  if (kind === 'implementation' || kind === 'pr') return kind;
  throw new ValidationError(`--kind must be "implementation" or "pr", got "${kind}"`);
}

function validateTtl(ttlHours: number | undefined): number | undefined {
  if (ttlHours === undefined) return undefined;
  if (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > WORK_CLAIM_MAX_TTL_HOURS) {
    throw new ValidationError(`--ttl must be a number of hours between 0 and ${WORK_CLAIM_MAX_TTL_HOURS}`);
  }
  return ttlHours;
}

/** Validate a claim's URL against its kind: implementations sit on issues, pr claims on PRs. */
function validateClaimUrl(url: string, kind: WorkClaimKind): void {
  validateUrl(url);
  if (kind === 'pr') {
    validateGitHubUrl(url, PR_URL_PATTERN, 'PR');
  } else {
    validateGitHubUrl(url, ISSUE_URL_PATTERN, 'issue');
  }
}

/** The validated, trimmed claim input; `worktree` is normalized for comparison. */
interface ClaimInput {
  url: string;
  kind: WorkClaimKind;
  session: string;
  branch?: string;
  worktree?: string;
  /** Short hostname of this machine (`hostname -s`), set with `worktree`: shown in menus, and the checkout identity for claims without `machineId`. */
  host?: string;
  /** This machine's id (`~/.oss-autopilot/machine-id`), set with `worktree` so the same path on another machine is not a conflict; absent when the id file is unusable. */
  machineId?: string;
  runId?: string;
  /** Explicit `--ttl`; the default depends on the kind and on whether a finished claim is being renewed. */
  ttlHours?: number;
  takeover: boolean;
}

/**
 * This machine's short hostname, as `hostname -s` prints it: `os.hostname()`
 * may carry a domain (`air.local`, `air.example.com`) that differs between
 * networks, and the workflow docs compare a claim's `host` to `hostname -s`.
 */
function shortHostname(): string {
  return os.hostname().split('.', 1)[0];
}

/**
 * The validated `--worktree` with the identity of the machine it is on:
 * the short hostname (display, and the legacy comparison key) and the
 * machine id (the comparison key; absent when the id file is unusable).
 * Empty when no worktree was given.
 */
function checkoutIdentity(rawWorktree: string | undefined): Pick<ClaimInput, 'worktree' | 'host' | 'machineId'> {
  const worktree = validateField('worktree', rawWorktree);
  if (worktree === undefined) return {};
  return { worktree: normalizeWorktreePath(worktree), host: shortHostname(), machineId: getMachineId() };
}

function validateClaimInput(options: WorkClaimOptions): ClaimInput {
  const kind = validateKind(options.kind);
  validateClaimUrl(options.url, kind);
  const session = validateField('session', options.session);
  if (session === undefined) throw new ValidationError('--session is required');
  const branch = validateField('branch', options.branch);
  const runId = validateField('run-id', options.runId);
  const checkout = checkoutIdentity(options.worktree);
  if (kind === 'implementation' && runId === undefined && checkout.worktree === undefined) {
    throw new ValidationError(
      'An implementation claim needs --worktree (local checkout) or --run-id (remote worker run)',
    );
  }
  const ttlHours = validateTtl(options.ttlHours);
  const isTakeover = options.takeover === true;
  return { kind, session, branch, ...checkout, runId, ttlHours, url: options.url, takeover: isTakeover };
}

/**
 * Why the claim may not be recorded against the manager's current claims:
 * another session holds the item (and `takeover` was not passed), the
 * implementation cap is reached, or the checkout hosts another
 * implementation. Null when it may proceed. Evaluated on the local state
 * first and again on the Gist's copy after a conflict, so a claim another
 * machine recorded first is never overwritten.
 */
function claimRefusal(stateManager: StateManager, input: ClaimInput, nowMs: number): string | null {
  const claims = stateManager.getWorkClaims();
  const holder = heldByOtherSession(claims, input.url, input.session, nowMs);
  if (holder && !input.takeover) {
    return (
      `${input.url} is already claimed: ${describeWorkClaim(holder, nowMs)}. ` +
      `Pass --takeover (takeover: true) to replace that claim.`
    );
  }
  if (input.kind === 'implementation') {
    const cap = stateManager.getState().config.maxConcurrentImplementations;
    const conflict = checkImplementationClaim(claims, input, cap, nowMs);
    if (conflict) return conflict.message;
  }
  return null;
}

/**
 * Build the claim to store. Renewing this session's own `finished`
 * implementation keeps it finished (and collectable for the finished TTL):
 * a renewal must not quietly turn a branch that is ready to collect back
 * into a run in progress. To start over, release the claim first.
 */
function buildClaim(input: ClaimInput, existing: WorkClaim | undefined, nowMs: number): WorkClaim {
  const finishedOwn = isOwnFinishedClaim(input, existing) ? existing : undefined;
  const ttlHours =
    input.ttlHours ?? (finishedOwn ? WORK_CLAIM_FINISHED_TTL_HOURS : WORK_CLAIM_DEFAULT_TTL_HOURS[input.kind]);
  return {
    kind: input.kind,
    url: input.url,
    session: input.session,
    startedAt: isoAt(nowMs),
    expiresAt: isoAt(nowMs + ttlHours * 3_600_000),
    status: finishedOwn ? 'finished' : 'running',
    ...locationFields(input),
    ...(finishedOwn?.finishedAt !== undefined && { finishedAt: finishedOwn.finishedAt }),
  };
}

/** The optional location fields of `input` that are set, so an absent one is left off the stored claim. */
function locationFields(input: ClaimInput): Pick<WorkClaim, 'branch' | 'worktree' | 'host' | 'machineId' | 'runId'> {
  const { branch, worktree, host, machineId, runId } = input;
  return {
    ...(branch !== undefined && { branch }),
    ...(worktree !== undefined && { worktree }),
    ...(host !== undefined && { host }),
    ...(machineId !== undefined && { machineId }),
    ...(runId !== undefined && { runId }),
  };
}

/** Whether `existing` is this session's own finished claim of the same kind (a renewal keeps it finished). */
function isOwnFinishedClaim(input: ClaimInput, existing: WorkClaim | undefined): existing is WorkClaim {
  return (
    existing !== undefined &&
    existing.session === input.session &&
    existing.kind === input.kind &&
    existing.status === 'finished'
  );
}

/** What recording `claim` over `existing` amounts to. */
function outcomeFor(existing: WorkClaim | undefined, session: string): WorkClaimOutcome {
  if (existing === undefined) return 'claimed';
  return existing.session === session ? 'renewed' : 'took-over';
}

/**
 * Take (or renew) a claim on an item (#1856, #1852).
 *
 * An implementation claim needs a `worktree` or a `runId` so the
 * one-implementation-per-checkout rule has something to compare, and it is
 * refused when `maxConcurrentImplementations` running implementations
 * already exist or another live implementation uses the same checkout on
 * this machine. A live claim another session holds is refused unless `takeover`
 * is set (the workflow asks first); this session's own claim is renewed.
 *
 * In Gist mode the checks run again on the Gist's copy when the push
 * conflicts with another machine: if that copy refuses the claim, nothing is
 * recorded and the refusal is thrown. After the push the Gist is read once
 * more to confirm the claim ({@link confirmClaim}). The claim is
 * `synced: false` when it exists locally only or could not be confirmed.
 *
 * @throws {ValidationError} On a malformed URL or kind mismatch, a missing
 *   location for an implementation, an out-of-range TTL, or when another
 *   session's claim, the cap or the checkout rule blocks the claim.
 */
export async function runWorkClaim(options: WorkClaimOptions): Promise<WorkClaimOutput> {
  return claimWork(getStateManager(), options);
}

/** {@link runWorkClaim} against an explicit manager. */
export async function claimWork(stateManager: StateManager, options: WorkClaimOptions): Promise<WorkClaimOutput> {
  const input = validateClaimInput(options);
  const now = Date.now();
  const refusedLocally = claimRefusal(stateManager, input, now);
  if (refusedLocally) throw new ValidationError(refusedLocally);

  const existing = findWorkClaim(stateManager.getWorkClaims(), input.url, now);
  const claim = buildClaim(input, existing, now);
  const outcome = outcomeFor(existing, input.session);

  // The reapply (pre-push and after a Gist conflict) re-checks on whatever
  // state is current. On the local state it sees this claim and passes; on
  // a refreshed Gist copy it may find another machine got there first, and
  // then it records the refusal instead of writing over that claim.
  const remote: Refusal = { message: null };
  const apply = (): void => {
    remote.message = claimRefusal(stateManager, input, now);
    if (remote.message === null) stateManager.upsertWorkClaim(claim, now);
  };
  apply();
  let gistSyncWarning = await maybeCheckpoint(stateManager, MODULE, apply);
  const isConfirmable = stateManager.isGistMode() && !stateManager.isGistDegraded();
  if (isConfirmable && gistSyncWarning === null && remote.message === null) {
    gistSyncWarning = await confirmClaim(stateManager, claim, apply);
  }
  if (remote.message !== null) {
    throw new ValidationError(`${remote.message} (recorded on another machine first; this claim was not saved)`);
  }
  const isSynced = gistSyncWarning === null && stateManager.getGistHealth().degraded === null;
  return { claim, outcome, synced: isSynced, ...(gistSyncWarning && { gistSyncWarning }) };
}

/** Reads of the Gist before a claim that is not there counts as gone. */
const CONFIRM_READS = 3;
/** Between them: another machine that wrote over the claim needs a moment to put it back. */
const CONFIRM_DELAY_MS = 1500;

/**
 * Read the Gist once more after a claim was pushed (#2197): a client that
 * does not notice that it wrote over the claim would leave two sessions on one
 * item. A claim that stays away is applied again on what the Gist holds now,
 * which refuses it when another session has the item.
 *
 * @returns a warning when the claim may not be in the Gist, else null
 */
async function confirmClaim(stateManager: StateManager, claim: WorkClaim, apply: () => void): Promise<string | null> {
  for (let read = 1; read <= CONFIRM_READS; read++) {
    let stored: WorkClaim | undefined;
    try {
      stored = findWorkClaim(await stateManager.fetchSyncedWorkClaims(), claim.url);
    } catch (err) {
      const warning = `The claim was pushed, but the Gist could not be read to confirm it: ${errorMessage(err)}`;
      warn(MODULE, warning);
      return warning;
    }
    // The stamp too: an older copy can have this session's previous claim, which expires earlier.
    if (stored?.session === claim.session && stored.startedAt === claim.startedAt) return null;
    if (read < CONFIRM_READS) await sleep(CONFIRM_DELAY_MS);
  }
  return maybeCheckpoint(stateManager, MODULE, apply);
}

/** A refusal found while (re)applying a mutation; a closure cannot throw it (conflict recovery would swallow it), so it is carried out. */
interface Refusal {
  message: string | null;
}

/**
 * Mark the live claim on `url` finished (#1856): the implementation's branch
 * is ready to collect. The claim stays (with its expiry extended to at least
 * a week) until it is released or expires, so the action menu can offer
 * "Collect finished implementations" and search keeps skipping the issue.
 * With `session`, a claim another session holds is refused rather than
 * finished on its behalf.
 *
 * @throws {ValidationError} When `session` is given and the live claim belongs to another session.
 */
export async function runWorkFinish(options: WorkFinishOptions): Promise<WorkFinishOutput> {
  return finishWork(getStateManager(), options);
}

/** {@link runWorkFinish} against an explicit manager. */
export async function finishWork(stateManager: StateManager, options: WorkFinishOptions): Promise<WorkFinishOutput> {
  validateUrl(options.url);
  const session = validateField('session', options.session);
  const now = Date.now();
  const at = isoAt(now);

  const mismatch = (): string | null => {
    const existing = findWorkClaim(stateManager.getWorkClaims(), options.url, now);
    if (existing === undefined || session === undefined || existing.session === session) return null;
    return `The claim on ${options.url} belongs to session ${existing.session}, not ${session}; it was not marked finished.`;
  };
  const refusal: Refusal = { message: mismatch() };
  if (refusal.message !== null) throw new ValidationError(refusal.message);

  const result: { claim: WorkClaim | null } = { claim: null };
  const apply = (): void => {
    refusal.message = mismatch();
    if (refusal.message === null) result.claim = stateManager.finishWorkClaim(options.url, at, now) ?? null;
  };
  apply();
  const gistSyncWarning = result.claim ? await maybeCheckpoint(stateManager, MODULE, apply) : null;
  if (refusal.message !== null) throw new ValidationError(refusal.message);
  return { url: options.url, claim: result.claim, ...(gistSyncWarning && { gistSyncWarning }) };
}

/**
 * Drop claims (#1856, #1852): the claim on `url`, or every claim `session`
 * holds (Session End releases that session's `pr` claims with
 * `{ session, kind: 'pr' }`). Releasing an item nobody holds is not an
 * error: `released` is simply empty.
 *
 * @throws {ValidationError} When neither `url` nor `session` is given.
 */
export async function runWorkRelease(options: WorkReleaseOptions): Promise<WorkReleaseOutput> {
  return releaseWork(getStateManager(), options);
}

/** The claims `work release` drops, or null when it only records a PR. */
function releaseSelector(options: WorkReleaseOptions): { url?: string; session?: string; kind?: WorkClaimKind } | null {
  const session = validateField('session', options.session);
  const kind = options.kind === undefined ? undefined : validateKind(options.kind);
  if (options.url !== undefined) validateUrl(options.url);
  if (session !== undefined || options.url !== undefined) return { url: options.url, session, kind };
  if (options.pr === undefined) throw new ValidationError('work release needs a URL, --session <name> or --pr <url>');
  return null;
}

/** {@link runWorkRelease} against an explicit manager. */
export async function releaseWork(stateManager: StateManager, options: WorkReleaseOptions): Promise<WorkReleaseOutput> {
  const selector = releaseSelector(options);
  const recordedPR = externalPR(stateManager, options.pr);
  const nowMs = Date.now();
  const apply = (): string[] => {
    if (recordedPR) stateManager.recordNewPR(recordedPR, nowMs);
    return selector ? stateManager.releaseWorkClaims(selector) : [];
  };
  const released = apply();
  // A conflict re-applies on the refreshed state, so another host's records are kept.
  const isChanged = recordedPR !== undefined || released.length > 0;
  const gistSyncWarning = isChanged ? await maybeCheckpoint(stateManager, MODULE, apply) : null;
  return { released, ...(recordedPR && { recordedPR }), ...(gistSyncWarning && { gistSyncWarning }) };
}

/** The `--pr` URL to record, validated; undefined when none was given or it is to the user's own repo (never counted). */
function externalPR(stateManager: StateManager, pr: string | undefined): string | undefined {
  if (pr === undefined) return undefined;
  validateUrl(pr);
  validateGitHubUrl(pr, PR_URL_PATTERN, 'PR');
  const login = stateManager.getState().config.githubUsername;
  const owner = pr.split('/', 4)[3];
  return login && isOwnRepo(owner, login) ? undefined : pr;
}

/**
 * The live claims (#1856). Read-only: expired claims are counted, not
 * pruned. In Gist mode the state is refreshed first (throttled to once per
 * 30 s by the store; a failed fetch serves the cached copy and sets a
 * `warnings` entry) so a claim another machine pushed since this process
 * loaded state is visible.
 */
export async function runWorkList(): Promise<WorkListOutput> {
  return listWork(getStateManager());
}

/** {@link runWorkList} against an explicit manager. */
export async function listWork(stateManager: StateManager): Promise<WorkListOutput> {
  if (stateManager.isGistMode()) {
    await stateManager.refreshFromGist();
  } else {
    stateManager.reloadIfChanged();
  }
  const now = Date.now();
  const all = stateManager.getWorkClaims();
  const claims = stateManager.getActiveWorkClaims(now);
  const staleness = stateManager.getStateStaleness();
  return {
    claims,
    expiredCount: all.length - claims.length,
    now: isoAt(now),
    ...(staleness && { warnings: [buildStalenessWarning(staleness)] }),
  };
}
