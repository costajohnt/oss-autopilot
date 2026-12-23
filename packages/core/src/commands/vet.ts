/**
 * Vet command
 * Vets a specific issue before working on it via @oss-scout/core
 */

import { adaptScoutLinkedPR, buildCandidateLinkedPR, createAutopilotScout } from './scout-bridge.js';
import { type VerificationSummary, type VetOutput } from '../formatters/json.js';
import { ISSUE_URL_PATTERN, validateGitHubUrl, validateUrl } from './validation.js';
import { gradeFromCandidate, reconcileRecommendation } from '../core/issue-grading.js';
import { repoCapField } from '../core/repo-cap.js';
import {
  banNote,
  derivePolicy,
  effectivePolicy,
  policyDocsToRead,
  policyField,
  quote,
  readingToKeep,
  storedPolicy,
  type PolicyDoc,
  type PolicyDocToRead,
  type RepoPolicy,
} from '../core/repo-policy.js';
import { decodeBase64, fetchPRTemplate, profileFile } from '../core/pr-template.js';
import { recordVetPolicies } from './policy.js';
import { probePath } from './repo-vet.js';
import {
  getStateManager,
  getOctokit,
  classifyLinkedPR,
  pickSnapshotFromVet,
  persistPickSnapshots,
  fetchIssueVerification,
  RULED_OUT_VERDICTS,
  traitsFromVerification,
  isFirstInRepo,
  requireGitHubToken,
  splitRepo,
  getHttpStatusCode,
  errorMessage,
  warn,
  workClaimVetFields,
  type IssueVerification,
  type PickSnapshot,
} from '../core/index.js';

export { type VetOutput } from '../formatters/json.js';

interface VetOptions {
  issueUrl: string;
}

/**
 * Vet a specific GitHub issue for claimability and project health.
 *
 * @param options - Vet options
 * @param options.issueUrl - Full GitHub issue URL
 * @returns Vetting result with recommendation, health data, and check outcomes
 * @throws {ValidationError} If the URL is not a valid GitHub issue URL
 */
export async function runVet(options: VetOptions): Promise<VetOutput> {
  validateUrl(options.issueUrl);
  validateGitHubUrl(options.issueUrl, ISSUE_URL_PATTERN, 'issue');

  const scout = await createAutopilotScout();
  const candidate = await scout.vetIssue(options.issueUrl);

  const grade = gradeFromCandidate({
    repo: candidate.issue.repo,
    projectHealth: candidate.projectHealth,
    getRepoScore: (repo) => getStateManager().getRepoScore(repo),
  });

  const userLogin = getStateManager().getState().config.githubUsername;
  const linkedPRClassification = classifyLinkedPR({
    linkedPR: adaptScoutLinkedPR(candidate.vettingResult.linkedPR),
    userLogin,
  });

  const linkedPR = buildCandidateLinkedPR(candidate.vettingResult.linkedPR);
  const output: VetOutput = {
    issue: {
      repo: candidate.issue.repo,
      number: candidate.issue.number,
      title: candidate.issue.title,
      url: candidate.issue.url,
      labels: candidate.issue.labels,
    },
    recommendation: reconcileRecommendation(candidate.recommendation, grade),
    reasonsToApprove: candidate.reasonsToApprove,
    reasonsToSkip: candidate.reasonsToSkip,
    ...(candidate.complexityUnlocked && { complexityUnlocked: true as const }),
    projectHealth: candidate.projectHealth,
    vettingResult: publicVettingResult(candidate.vettingResult),
    antiLLMPolicy: candidate.antiLLMPolicy,
    linkedPRClassification,
    ...(linkedPR && { linkedPR }),
    slmTriage: candidate.slmTriage ?? null,
    grade,
    ...repoCapField(getStateManager().getState(), candidate.issue.repo),
    // Last: a banned policy overrides the recommendation and adds a skip reason.
    ...(await recordedPolicyFields(candidate)),
  };
  // A fix already being built somewhere (#1856) overrides the grade: the
  // issue is skipped like one with a linked PR, and no pick is recorded.
  const claimed = workClaimVetFields(getStateManager().getState().workClaims ?? [], options.issueUrl);
  if (claimed) {
    return { ...output, ...claimed, reasonsToSkip: [...output.reasonsToSkip, ...claimed.reasonsToSkip] };
  }

  const checked = await verify(output);
  const verified = { ...output, ...verificationFields(output, checked) };
  const pick = pickFor(verified, checked.verification);
  return { ...verified, ...(await persistPickSnapshots(getStateManager(), pick ? [pick] : [])) };
}

/** The verdict and the facts behind it, projected from the full {@link IssueVerification}. */
export function toVerificationSummary(v: IssueVerification): VerificationSummary {
  return {
    verdict: v.verdict,
    verdictReason: v.verdictReason,
    state: v.state,
    stateReason: v.stateReason,
    assignees: v.assignees,
    linkedPRs: v.linkedPRs,
  };
}

/** The verify-issue check. A failure never fails the vet: it is warned about and returned. */
async function verify(output: VetOutput): Promise<{ verification?: IssueVerification; verifyError?: string }> {
  const { repo, number, url } = output.issue;
  const [owner, name] = repo.split('/', 2);
  try {
    const octokit = getOctokit(requireGitHubToken());
    return { verification: await fetchIssueVerification(octokit, { repo: name, owner, number }) };
  } catch (error) {
    const verifyError = errorMessage(error);
    warn('vet', `Could not verify ${url}: ${verifyError}`);
    return { verifyError };
  }
}

/** The recommendation when the verify-issue check failed: nobody knows the issue is free, so never an approve. */
export function unverifiedRecommendation(recommendation: VetOutput['recommendation']): VetOutput['recommendation'] {
  return recommendation === 'approve' ? 'needs_review' : recommendation;
}

/** What the verify-issue check adds to the output; a ruled-out issue becomes a skip, as in vet-list (#2166). */
function verificationFields(
  output: VetOutput,
  { verification, verifyError }: Awaited<ReturnType<typeof verify>>,
): Partial<VetOutput> {
  if (!verification) return { verifyError, recommendation: unverifiedRecommendation(output.recommendation) };
  const summary = { verification: toVerificationSummary(verification) };
  if (!RULED_OUT_VERDICTS.has(verification.verdict)) return summary;
  return {
    ...summary,
    recommendation: 'skip',
    reasonsToSkip: [...output.reasonsToSkip, verification.verdictReason],
  };
}

const BANNED_REASON = 'repo policy: the project does not accept AI-assisted contributions';
const HUMAN_ATTESTATION_REASON =
  'repo policy: contributors must personally test, review or explain their change (human in the loop); take it only if you will do that yourself';
/** What to do about a phrase scout's keyword scan matched (#2131), a ban beside a permission, or a rule against only some AI work (#2225). */
const cautionReason = (repo: string): string =>
  `repo policy: the docs have a phrase that may restrict AI-assisted work; read it in context, then record the policy with \`oss-autopilot policy set --repo ${repo} --ai-policy <value>\``;
/** Linked docs are cut to this many characters before the parsers read them. */
const LINKED_DOC_MAX_CHARS = 100_000;

export type ScoutCandidate = Awaited<ReturnType<Awaited<ReturnType<typeof createAutopilotScout>>['vetIssue']>>;

/**
 * Scout's vetting result as vet and vet-list print it: without
 * `contributionGuidelines.rawContent` (#2046). That field is the target repo's
 * whole CONTRIBUTING file, written by the repo and unfenced. Vet reads it only
 * through {@link vetPolicy}; the output keeps scout's parsed fields and the
 * derived `policy`. Returns a copy; never mutates.
 */
export function publicVettingResult(result: ScoutCandidate['vettingResult']): ScoutCandidate['vettingResult'] {
  if (result.contributionGuidelines?.rawContent === undefined) return result;
  const guidelines = { ...result.contributionGuidelines };
  delete guidelines.rawContent;
  return { ...result, contributionGuidelines: guidelines };
}

/**
 * The repo's contribution policy as far as vet read it (#1953): scout's
 * CONTRIBUTING text and `extraDocs` through the policy parsers, plus scout's own
 * anti-LLM scan (which also reads README and CODE_OF_CONDUCT). Null when vet
 * read nothing or the scan result is missing.
 *
 * Scout's scan looks for bare phrases ("do not use ai to"), so a match is
 * recorded as a caution to review and never as a ban (#2131): only a sentence
 * the policy parsers read as one is.
 */
export function vetPolicy(candidate: ScoutCandidate, extraDocs: readonly PolicyDoc[] = []): RepoPolicy | null {
  const guidelines = candidate.vettingResult.contributionGuidelines;
  const scan = candidate.antiLLMPolicy as ScoutCandidate['antiLLMPolicy'] | undefined;
  // Without scout's README / CODE_OF_CONDUCT scan the AI reading is partial: record nothing.
  if (!scan) return null;
  const contributing = guidelines?.rawContent ? [{ file: 'CONTRIBUTING.md', content: guidelines.rawContent }] : [];
  const docs = [...contributing, ...extraDocs];
  if (docs.length === 0 && !scan.matched) return null;
  const policy = derivePolicy(docs);
  if (guidelines?.claRequired) policy.cla = 'required';
  if (!scan.matched || policy.aiPolicy === 'banned') return policy;
  const line = { file: scan.sourceFile ?? 'repo docs', quotedLine: quote(scan.matchedKeywords.join(', ')) };
  return { ...policy, aiPolicyCaution: true, source: [line, ...policy.source].slice(0, 10) };
}

type Octokit = ReturnType<typeof getOctokit>;

/**
 * Null for a read that failed, after a warning that names it. Never throws,
 * a rate limit included: the docs that were read (a ban in the PR template,
 * say) must still reach the caller, with the set marked incomplete.
 */
function unreadDoc(error: unknown, what: string): null {
  warn('vet', `Could not read ${what}: ${errorMessage(error)}`);
  return null;
}

/** A doc's text: '' when it does not exist, null when the read failed. */
async function docText(octokit: Octokit, owner: string, repo: string, path: string): Promise<string | null> {
  let text: string | null;
  try {
    text = await probePath(octokit, owner, repo, path);
  } catch (error) {
    return unreadDoc(error, `${path} of ${owner}/${repo}`);
  }
  return text ?? '';
}

/** The docs `wanted` names that exist in `slug`; `content` is null for one that could not be read. */
async function readPolicyDocs(
  octokit: Octokit,
  slug: string,
  wanted: PolicyDocToRead[],
): Promise<Array<{ file: string; content: string | null }>> {
  const { owner, repo } = splitRepo(slug);
  const found = await Promise.all(
    wanted.map(async ({ paths, isLinkedAiPolicy }) => {
      const docs = await Promise.all(
        paths.map(async (file) => ({ file, content: await docText(octokit, owner, repo, file) })),
      );
      const existing = docs.filter((doc) => doc.content !== '');
      // A dead link is a fact about the repo, not a failed read: it must not keep a stored policy from refreshing.
      if (isLinkedAiPolicy && existing.length === 0) {
        warn('vet', `${slug} links to an AI policy that was not found: ${quote(paths[0])}`);
      }
      return existing;
    }),
  );
  return found.flat();
}

/**
 * The CONTRIBUTING GitHub shows for a repo that has none where scout looks, usually the one in the organization's
 * `.github` repo, and the AI policy it links to there. A null `content` is a failed read.
 */
async function defaultContributing(
  octokit: Octokit,
  owner: string,
  repo: string,
): Promise<Array<{ file: string; content: string | null }>> {
  const what = `the default CONTRIBUTING of ${owner}/${repo}`;
  let file: Awaited<ReturnType<typeof profileFile>>;
  try {
    file = await profileFile(octokit, owner, repo, 'contributing');
  } catch (error) {
    // A 404 is a repo without a community profile, such as a fork.
    return getHttpStatusCode(error) === 404 ? [] : [{ file: what, content: unreadDoc(error, what) }];
  }
  if (!file) return [];
  const holder = file.repo;
  const linked = policyDocsToRead('', file.text, holder).filter((doc) => doc.isLinkedAiPolicy);
  const docs = [{ file: file.path, content: file.text }, ...(await readPolicyDocs(octokit, holder, linked))];
  return docs.map((doc) => ({ ...doc, file: `${holder}/${doc.file}` }));
}

/** The README's text: '' when there is none, null when the read failed. */
async function readmeText(octokit: Octokit, owner: string, repo: string): Promise<string | null> {
  let response: Awaited<ReturnType<Octokit['repos']['getReadme']>>;
  try {
    response = await octokit.repos.getReadme({ owner, repo });
  } catch (error) {
    return getHttpStatusCode(error) === 404 ? '' : unreadDoc(error, `the README of ${owner}/${repo}`);
  }
  return decodeBase64(response.data.content);
}

interface ExtraDocs {
  docs: PolicyDoc[];
  /** False when any read failed: the docs are a partial view. */
  complete: boolean;
}

/**
 * The PR templates, the AI policy (`contributing` is the text of CONTRIBUTING,
 * which may link to it; the organization's default is read when it is empty) and
 * the README-linked docs. A failed read leaves its doc out
 * and marks the set incomplete. Only the template read throws, and only on a
 * rate-limit or auth error (`fetchPRTemplate`).
 */
export async function readExtraDocs(repoSlug: string, contributing = ''): Promise<ExtraDocs> {
  const { owner, repo } = splitRepo(repoSlug);
  const octokit = getOctokit(requireGitHubToken());
  const [template, readme, fallback] = await Promise.all([
    fetchPRTemplate(octokit, owner, repo),
    readmeText(octokit, owner, repo),
    contributing === '' ? defaultContributing(octokit, owner, repo) : [],
  ]);
  const linked = await readPolicyDocs(octokit, repoSlug, policyDocsToRead(readme ?? '', contributing, repoSlug));
  const templateDocs = template.templates.map((t) => ({ file: t.source, content: t.template }));
  const read = [...fallback, ...linked];
  const docs = [...templateDocs, ...read]
    .filter((d): d is PolicyDoc => d.content !== null)
    .map((d) => ({ file: d.file, content: d.content.slice(0, LINKED_DOC_MAX_CHARS) }));
  const isEveryDocRead = readme !== null && read.every((d) => d.content !== null);
  const isComplete = template.error === undefined && isEveryDocRead;
  return { docs, complete: isComplete };
}

/**
 * Docs beyond scout's CONTRIBUTING: the PR template and up to two of the AI
 * policy and the contribution guides in the same repo, plus the organization's
 * CONTRIBUTING and its AI policy when the repo has none. An AI policy linked
 * from CONTRIBUTING is tried at three paths. Best effort: a failed read leaves
 * docs out and never fails the vet.
 */
async function extraPolicyDocs(repoSlug: string, contributing: string | undefined): Promise<ExtraDocs> {
  try {
    return await readExtraDocs(repoSlug, contributing);
  } catch (error) {
    warn('vet', `Could not read the PR template and linked docs of ${repoSlug}: ${errorMessage(error)}`);
    return { docs: [], complete: false };
  }
}

/**
 * Record what vet read, then report the policy that applies. A reading from an
 * incomplete set of docs only fills a gap (or records a ban), like vet-list's.
 */
async function recordedPolicyFields(candidate: ScoutCandidate): Promise<Partial<VetOutput>> {
  const repo = candidate.issue.repo;
  const extra = await extraPolicyDocs(repo, candidate.vettingResult.contributionGuidelines?.rawContent);
  const derived = vetPolicy(candidate, extra.docs);
  if (derived) await recordVetPolicies([{ repo, policy: derived }], { fillOnly: !extra.complete });
  // Show what was kept: a partial reading adds only a ban or a caution to a stored record.
  const stored = storedPolicy(getStateManager().getState(), repo);
  return policyFields(candidate, derived && readingToKeep(stored, derived, !extra.complete));
}

/** The policy that applies to the candidate's repo, with `derived` as the fresh reading; a ban makes the issue a skip. */
export function policyFields(candidate: ScoutCandidate, derived: RepoPolicy | null): Partial<VetOutput> {
  const repo = candidate.issue.repo;
  const policy = effectivePolicy(getStateManager().getState(), repo, derived ?? undefined);
  if (policy?.aiPolicy !== 'banned') {
    const reasons = [
      ...(policy?.aiPolicyCaution ? [cautionReason(repo)] : []),
      ...(policy?.humanAttestation ? [HUMAN_ATTESTATION_REASON] : []),
    ];
    if (reasons.length === 0) return policyField(policy);
    return { ...policyField(policy), reasonsToSkip: [...candidate.reasonsToSkip, ...reasons] };
  }
  // One ban reason: scout's when its scan matched (then ours only adds how to lift it), else ours.
  const note = banNote(policy, repo);
  let reason: string | null = BANNED_REASON + note;
  if (candidate.antiLLMPolicy?.matched) reason = note === '' ? null : `repo policy${note}`;
  const reasonsToSkip = reason === null ? candidate.reasonsToSkip : [...candidate.reasonsToSkip, reason];
  return { ...policyField(policy), recommendation: 'skip', reasonsToSkip };
}

/**
 * The pick to record for this vet. The verification supplies the issue author,
 * comment count and competing PRs, and applies vet-list's rule: no pick for a
 * closed, taken or own-PR issue (scout's first-linked-PR check can miss these).
 * Without one, the pick falls back to scout's facts.
 */
function pickFor(output: VetOutput, verification: IssueVerification | undefined): PickSnapshot | undefined {
  const { repo } = output.issue;
  if (verification && RULED_OUT_VERDICTS.has(verification.verdict)) return undefined;
  return pickSnapshotFromVet(output, 'vet', {
    ...(verification && traitsFromVerification(verification)),
    firstInRepo: isFirstInRepo(repo, getStateManager().getRepoScore(repo), getStateManager().getState().mergedPRs),
  });
}
