/**
 * `policy get|set|reset --repo owner/repo` (#1953): the per-repo contribution
 * policy record, and the vet-time write that fills it in.
 *
 * `get` only reads. `set` and `reset` refuse unattended runs: a record the
 * user sets is trusted over vet's reading of the repo docs, so nobody but the
 * user writes one. There is no MCP setter on purpose.
 */

import { getStateManager, maybeCheckpoint, warn, errorMessage } from '../core/index.js';
import { ValidationError, assertAttended } from '../core/errors.js';
import {
  AI_POLICIES,
  CLA_POLICIES,
  COMMIT_RULES,
  PR_GATES,
  effectivePolicy,
  fencePolicyText,
  isBlocklisted,
  isUnreadable,
  isUserReviewed,
  quote,
  isSamePolicy,
  readingToKeep,
  storedPolicy,
  unknownFields,
  summarizePolicy,
  type AiPolicy,
  type ClaPolicy,
  type PrGate,
  type RepoPolicy,
  type RepoPolicySummary,
} from '../core/repo-policy.js';
import { GATE_LABEL_MAX } from '../core/state-schema.js';
import { validateRepoIdentifier } from './validation.js';

const MODULE = 'policy';

export interface PolicyGetOutput {
  repo: string;
  /** The policy that applies: the stored record with `config.aiPolicyBlocklist` read as a ban. Null when nothing is known. */
  policy:
    | (RepoPolicySummary & {
        updatedAt: string;
        /** True when the repo is in `config.aiPolicyBlocklist`; `policy set` cannot lift that ban. */
        blocklisted: boolean;
        /** The disclosure line the user recorded, inside a `<github-content>` fence; the repo's rule is in `sources`. */
        disclosureText?: string;
        /** The issue label the user recorded as the maintainer-label gate, inside a `<github-content>` fence. */
        gateLabel?: string;
        /** `file: quoted line` per rule, inside a `<github-content>` fence. */
        sources?: string;
      })
    | null;
}

export interface PolicySetOptions {
  repo: string;
  aiPolicy?: string;
  disclosureText?: string;
  /** The issue label a maintainer-label gate waits for; an empty string clears it. */
  gateLabel?: string;
  cla?: string;
  prGate?: string;
  /** Replaces the list; an empty string clears it. */
  commitRules?: string;
  /** 0 clears it. */
  maxOpenAiPRs?: number;
  /** Where the rule came from, e.g. a maintainer's comment; stored as a short quoted line. */
  source?: string;
}

export interface PolicyWriteOutput extends PolicyGetOutput {
  /**
   * How `--ai-policy` changed `config.aiPolicyBlocklist`: `added` for banned
   * (clients that predate policy records read only the blocklist), `removed`
   * for any other value (the blocklist always bans, so it would override the
   * record). Absent when the list did not change.
   */
  blocklistChange?: 'added' | 'removed';
  /** Set when the post-mutation Gist checkpoint failed; the local mutation succeeded (#1370). */
  gistSyncWarning?: string;
}

export interface PolicyResetOutput {
  repo: string;
  deleted: boolean;
  gistSyncWarning?: string;
}

function oneOf<T extends string>(value: string | undefined, allowed: readonly T[], flag: string): T | undefined {
  if (value === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid ${flag} "${value}". Expected one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function parseCommitRules(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const rules = value
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r !== '');
  for (const rule of rules) oneOf(rule, COMMIT_RULES, '--commit-rules entry');
  return [...new Set(rules)];
}

function getOutput(repo: string): PolicyGetOutput {
  const state = getStateManager().getState();
  const policy = effectivePolicy(state, repo);
  if (!policy) return { repo, policy: null };
  return {
    repo,
    policy: {
      ...summarizePolicy(policy),
      updatedAt: policy.updatedAt,
      blocklisted: isBlocklisted(state, repo),
      ...fencePolicyText(repo, policy),
    },
  };
}

/** Read the policy that applies to `repo`. Untrusted text comes back fenced. */
export function runPolicyGet(options: { repo: string }): Promise<PolicyGetOutput> {
  validateRepoIdentifier(options.repo);
  return Promise.resolve(getOutput(options.repo));
}

function parseMax(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError(`Invalid --max-open-ai-prs "${value}". Expected a whole number (0 clears it).`);
  }
  return value;
}

/** The label name, trimmed; '' clears it. Refuses a name GitHub could not have. */
function parseGateLabel(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const name = value.trim();
  if (name.length > GATE_LABEL_MAX || /\p{Cc}/u.test(name)) {
    throw new ValidationError(
      `Invalid --gate-label "${quote(value)}". Expected an issue label name of at most ${GATE_LABEL_MAX} characters ("" clears it).`,
    );
  }
  return name;
}

/** The fields `options` sets; an absent flag leaves the stored value. */
function changes(options: PolicySetOptions): Partial<RepoPolicy> {
  const fields: Partial<RepoPolicy> = {
    aiPolicy: oneOf<AiPolicy>(options.aiPolicy, AI_POLICIES, '--ai-policy'),
    cla: oneOf<ClaPolicy>(options.cla, CLA_POLICIES, '--cla'),
    prGate: oneOf<PrGate>(options.prGate, PR_GATES, '--pr-gate'),
    commitRules: parseCommitRules(options.commitRules),
    maxOpenAiPRs: parseMax(options.maxOpenAiPRs),
    disclosureText: options.disclosureText === undefined ? undefined : quote(options.disclosureText),
    gateLabel: parseGateLabel(options.gateLabel),
  };
  const entries = Object.entries(fields as Record<string, unknown>);
  return Object.fromEntries(entries.filter(([, v]) => v !== undefined));
}

function applySet(current: RepoPolicy, options: PolicySetOptions, now: string): RepoPolicy {
  const merged: RepoPolicy = { ...current, ...changes(options) };
  const source = options.source === undefined ? [] : [{ file: 'user', quotedLine: quote(options.source) }];
  // `set` applies itself again before a Gist push; the line it added must not pile up.
  const kept = current.source.filter((s) => !source.some((n) => n.file === s.file && n.quotedLine === s.quotedLine));
  const { maxOpenAiPRs, disclosureText, gateLabel, ...rest } = merged;
  return {
    ...rest,
    // 0 and '' clear these.
    ...(maxOpenAiPRs !== undefined && maxOpenAiPRs > 0 && { maxOpenAiPRs }),
    ...(disclosureText && { disclosureText }),
    ...(gateLabel && { gateLabel }),
    source: [...source, ...kept].slice(0, 10),
    reviewedByUser: true,
    updatedAt: now,
  };
}

/**
 * The stored record `set` merges over, or null. Refuses two cases where a merge
 * would record something the user never looked at: an entry this release
 * cannot parse (a newer release wrote it; merging would replace it with
 * defaults), and an unreviewed vet reading edited without `--ai-policy` (one
 * field edited would mark the heuristic's AI reading as reviewed).
 */
function storedRecordToEdit(
  state: ReturnType<ReturnType<typeof getStateManager>['getState']>,
  options: PolicySetOptions,
) {
  if (isUnreadable(state, options.repo)) {
    throw new ValidationError(
      `The stored policy for ${options.repo} was written by a newer oss-autopilot release and cannot be edited here. ` +
        `Update, or delete it with policy reset --repo ${options.repo} and set it again.`,
    );
  }
  const stored = storedPolicy(state, options.repo);
  if (stored && !stored.reviewedByUser && options.aiPolicy === undefined) {
    throw new ValidationError(
      `The stored policy for ${options.repo} was read from the repo docs (aiPolicy: ${stored.aiPolicy}) and nobody has ` +
        'reviewed it. Pass --ai-policy with the value you confirmed, so setting another field does not approve that reading.',
    );
  }
  return stored;
}

/**
 * An unreviewed stored record without the derived commit rules, AI-PR limit,
 * human-attestation flag and PR gate (reset to unknown) the user did not pass: confirming `--ai-policy` must not mark those as
 * reviewed. A record the user set is returned as is.
 */
function withoutUnseenFields(stored: RepoPolicy, options: PolicySetOptions): RepoPolicy {
  if (stored.reviewedByUser) return stored;
  const { maxOpenAiPRs, commitRules, ...rest } = stored;
  // humanAttestation has no flag, so the user never confirmed it: drop it like the other unseen fields.
  delete rest.humanAttestation;
  // Setting --ai-policy is the review the caution asked for.
  delete rest.aiPolicyCaution;
  return {
    ...rest,
    commitRules: options.commitRules === undefined ? [] : commitRules,
    prGate: options.prGate === undefined ? 'unknown' : rest.prGate,
    ...(options.maxOpenAiPRs !== undefined && maxOpenAiPRs !== undefined && { maxOpenAiPRs }),
  };
}

/**
 * Record the user's policy for `repo`, merged over what is stored. Refused
 * unattended, and the result is `reviewedByUser: true`, so vet never
 * overwrites it. It cannot lift a `config.aiPolicyBlocklist` ban.
 */
export async function runPolicySet(options: PolicySetOptions): Promise<PolicyWriteOutput> {
  validateRepoIdentifier(options.repo);
  assertAttended('set a repo contribution policy');
  const sm = getStateManager();
  const date = new Date();
  const now = date.toISOString();
  const applied: Pick<PolicyWriteOutput, 'blocklistChange'> = {};
  // Everything is computed from the live state: a Gist conflict runs this
  // again on a refreshed copy, and a list or record computed before it would
  // undo what another machine changed (#2178).
  const persist = (): void => {
    const stored = storedRecordToEdit(sm.getState(), options);
    const current = (stored && withoutUnseenFields(stored, options)) ?? {
      aiPolicy: 'unknown',
      cla: 'unknown',
      commitRules: [],
      prGate: 'unknown',
      source: [],
      reviewedByUser: true,
      updatedAt: now,
    };
    // Keep fields a newer release added; the known ones come from the merge.
    sm.setRepoPolicy(options.repo, {
      ...unknownFields(sm.getState(), options.repo),
      ...applySet(current, options, now),
    });
    const blocklist = blocklistUpdate(sm.getState().config.aiPolicyBlocklist ?? [], options);
    if (!blocklist) return;
    sm.updateConfig({ aiPolicyBlocklist: blocklist.list });
    applied.blocklistChange = blocklist.change;
  };
  persist();
  const gistSyncWarning = await maybeCheckpoint(sm, MODULE, persist);
  return {
    ...getOutput(options.repo),
    ...applied,
    ...(gistSyncWarning && { gistSyncWarning }),
  };
}

/**
 * The blocklist after `--ai-policy`, or null when it does not change. Appends
 * to the stored list (never replaces it); removal is case-insensitive. Without
 * `--ai-policy` the list is left alone, and so does `policy reset`.
 */
function blocklistUpdate(
  current: readonly string[],
  options: PolicySetOptions,
): { list: string[]; change: 'added' | 'removed' } | null {
  if (options.aiPolicy === undefined) return null;
  const lower = options.repo.toLowerCase();
  const isListed = current.some((r) => r.toLowerCase() === lower);
  if (options.aiPolicy === 'banned') return isListed ? null : { list: [...current, options.repo], change: 'added' };
  if (!isListed) return null;
  return { list: current.filter((r) => r.toLowerCase() !== lower), change: 'removed' };
}

/**
 * Delete the stored record for `repo`. Refused unattended: deleting a ban the
 * user recorded relaxes it. `config.aiPolicyBlocklist` is left as is.
 */
export async function runPolicyReset(options: { repo: string }): Promise<PolicyResetOutput> {
  validateRepoIdentifier(options.repo);
  assertAttended('reset a repo contribution policy');
  const sm = getStateManager();
  const hasRecord = sm.getState().repoPolicies?.[options.repo.toLowerCase()] !== undefined;
  if (!hasRecord) return { repo: options.repo, deleted: false };
  sm.setRepoPolicy(options.repo, null);
  const gistSyncWarning = await maybeCheckpoint(sm, MODULE, () => sm.setRepoPolicy(options.repo, null));
  return { repo: options.repo, deleted: true, ...(gistSyncWarning && { gistSyncWarning }) };
}

/**
 * Store what vet read from the repo docs, unreviewed. Never replaces a record
 * the user set, and skips the write when nothing changed. A failure is logged,
 * never thrown: recording the policy must not fail the vet.
 */
export async function recordVetPolicy(repo: string, derived: RepoPolicy): Promise<void> {
  await recordVetPolicies([{ repo, policy: derived }]);
}

/**
 * {@link recordVetPolicy} for several repos, with one Gist checkpoint. With
 * `fillOnly` (vet-list, which reads only scout's CONTRIBUTING text) a stored
 * record is replaced only by a ban, and gains a caution: a narrower reading
 * must not overwrite one vet took from more docs.
 */
export async function recordVetPolicies(
  readings: ReadonlyArray<{ repo: string; policy: RepoPolicy }>,
  options: { fillOnly?: boolean } = {},
): Promise<void> {
  try {
    await writeVetPolicies(readings, options.fillOnly === true);
  } catch (error) {
    const repos = readings.map((r) => r.repo).join(', ');
    warn(MODULE, `Could not record the contribution policy for ${repos}: ${errorMessage(error)}`);
  }
}

async function writeVetPolicies(
  readings: ReadonlyArray<{ repo: string; policy: RepoPolicy }>,
  isFillOnly: boolean,
): Promise<void> {
  const sm = getStateManager();
  sm.reloadIfChanged();
  const perRepo = onePerRepo(readings);
  // Re-checked on every run, so a Gist conflict replay judges against the fresh baseline.
  let written = 0;
  const write = (): void => {
    written = 0;
    for (const { repo, policy } of perRepo) {
      const next = recordToWrite(repo, policy, isFillOnly);
      if (!next) continue;
      sm.setRepoPolicy(repo, next);
      written++;
    }
  };
  write();
  if (written > 0) await maybeCheckpoint(sm, MODULE, write);
}

/** One reading per repo (case-insensitive); a ban wins over any other reading of the same repo. */
function onePerRepo(
  readings: ReadonlyArray<{ repo: string; policy: RepoPolicy }>,
): Array<{ repo: string; policy: RepoPolicy }> {
  const kept: Array<{ repo: string; policy: RepoPolicy }> = [];
  const indexByRepo = new Map<string, number>();
  for (const reading of readings) {
    const index = indexByRepo.get(reading.repo.toLowerCase());
    if (index === undefined) {
      indexByRepo.set(reading.repo.toLowerCase(), kept.length);
      kept.push(reading);
      continue;
    }
    if (reading.policy.aiPolicy === 'banned') kept[index] = reading;
  }
  return kept;
}

/** The record `derived` leaves for `repo` ({@link readingToKeep}), or null when nothing is to be written. */
function recordToWrite(repo: string, derived: RepoPolicy, isFillOnly: boolean): RepoPolicy | null {
  const state = getStateManager().getState();
  // Never replace the user's record or one a newer release wrote.
  if (isUserReviewed(state, repo) || isUnreadable(state, repo)) return null;
  const stored = storedPolicy(state, repo);
  const next = readingToKeep(stored, derived, isFillOnly);
  return stored && isSamePolicy(stored, next) ? null : next;
}
