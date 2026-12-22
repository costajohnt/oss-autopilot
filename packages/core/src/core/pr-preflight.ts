/**
 * PR preflight checks (#1952): the gate that runs before a branch is pushed
 * and a PR is opened in someone else's repository.
 *
 * Every check is a pure function over `PreflightFacts`, which the
 * `pr-preflight` command gathers from the local clone and read-only GitHub calls.
 * A new check is one more function in `PREFLIGHT_CHECKS` (plus the facts it
 * needs); the verdict and the output shape do not change.
 */

import { hasDescription } from './compliance-score.js';
import type { IssueAvailabilityVerdict, IssueVerification } from './issue-verification.js';
import type { PacingCount, PacingStatus } from './pacing.js';
import {
  DEFAULT_REPO_SCRIPTS,
  describeMismatch,
  scriptMismatch,
  titleMismatch,
  type RepoScripts,
} from './prose-script.js';
import type { RepoCapStatus } from './repo-cap.js';
import { banNote, fencePolicyText, isConfirmedBan, quote, summarizePolicy, type RepoPolicy } from './repo-policy.js';
import { wrapUntrustedContent } from './untrusted-content.js';
import { findClosingRefs, isOwnRepo, splitRepo } from './urls.js';

export type PreflightStatus = 'pass' | 'warn' | 'fail' | 'skipped';
export type PreflightVerdict = 'pass' | 'warn' | 'fail';

export interface PreflightCheck {
  id: string;
  status: PreflightStatus;
  /** One line a user can read. */
  summary: string;
  /** The facts behind the status. Commit subjects in it arrive inside a `<github-content>` fence. */
  details?: Record<string, unknown>;
  /**
   * The `<id>:<state>` keys that together accept this check in `pr-create` (#2130): every one is needed, and each
   * covers only the state it names. Set by {@link runPreflightChecks} on a check the user may accept.
   */
  acceptKeys?: string[];
}

/** What GitHub says about the upstream repository; absent without a token. */
export interface PreflightGitHubFacts {
  defaultBranch: string;
  /** `owner/repo` the upstream repository was forked from, or null. */
  parent: string | null;
  /** The token can push to the upstream repository. */
  canPush: boolean;
  /** Head commit of the target branch on GitHub; null when the branch does not exist there. */
  baseHeadSha: string | null;
}

export interface PreflightFacts {
  /** Upstream `owner/repo`: from the issue URL, else from the remote. Null when neither names a GitHub repository. */
  repo: string | null;
  /** Remote the drift is measured against; null when the clone has none. */
  remote: string | null;
  /** `owner/repo` that remote's URL points at. */
  remoteRepo: string | null;
  /** Current branch; null on a detached HEAD. */
  branch: string | null;
  /** Branch the PR will target: `--base`, else the default branch. */
  base: string | null;
  /** Default branch the clone records for the remote (`refs/remotes/<remote>/HEAD`). */
  localDefault: string | null;
  /** Entries in `git status --porcelain`. */
  dirtyCount: number;
  /** Commit the local `<remote>/<base>` ref points at; null when it is not fetched. */
  remoteRefSha: string | null;
  behind: number | null;
  ahead: number | null;
  mergeBase: string | null;
  /** `git log --oneline` lines for upstream commits since the merge base that touch files this branch changed. */
  overlappingCommits: string[];
  /** Files this branch changes that were left out of that comparison because it hit its limit. */
  uncomparedFiles: number;
  /** Full messages of this branch's own commits (`git log <mergeBase>..HEAD`, merges left out); null without a merge base. */
  branchCommits: string[] | null;
  /** Older commits of this branch left out of `branchCommits` because the read hit its limit. */
  uncheckedCommits: number;
  /** Set when `--fetch` was passed and the fetch failed. */
  fetchError: string | null;
  /** Configured GitHub username. */
  login: string | null;
  /** Remote whose URL owner is `login`. */
  pushRemote: string | null;
  issueUrl: string | null;
  /** `issueUrl` was read from a closing keyword in the staged body, not named by the caller. */
  isIssueFromBody: boolean;
  /** Other issues the staged body or a branch commit closes, as URLs: nothing checked them for competing work. */
  uncheckedIssues: string[];
  /** The run is about a PR that does not exist yet (an issue, title or body was given), so the caps apply (#2130). */
  isNewPr: boolean;
  /** Why GitHub was not consulted at all (`--local`, no token, no GitHub remote); null when it was. */
  networkSkip: string | null;
  /** Why one GitHub read failed; that check degrades and the others still run. */
  githubError: string | null;
  issueError: string | null;
  capError: string | null;
  github: PreflightGitHubFacts | null;
  issue: IssueVerification | null;
  cap: RepoCapStatus | null;
  /** The pacing caps that are set, counted from local state (#1911); null when neither is set. */
  pacing: PacingStatus | null;
  /** The repo's contribution policy (`effectivePolicy`: stored record plus the blocklist); null when none is recorded. */
  policy: RepoPolicy | null;
  /** The user has no merged PR in the repo. */
  isFirstContribution: boolean;
  /** The staged PR body (`--body-file`); null when none was given. */
  prBody: string | null;
  /** The scripts the repo's README and CONTRIBUTING are written in; null when not read (no GitHub, or no staged text). */
  repoScripts: RepoScripts | null;
  /** The repo's PR template (`--template-file`); body lines found in it are not counted as prose. */
  prTemplate: string | null;
  /** The staged PR title (`--title-file`); null when none was given. */
  prTitle: string | null;
  /** `--allow-script-mismatch`: a script mismatch warns instead of failing. */
  allowScriptMismatch: boolean;
  /** The PR will be opened as a draft (`--draft`). */
  isDraft: boolean;
  /** The issue's label names, read only for a `maintainer-label` gate; null when not read. */
  issueLabels: string[] | null;
  /** Why the label read failed. */
  labelsError: string | null;
}

/** Past this many commits behind, the drift check warns even when no upstream commit touches the branch's files. */
export const BEHIND_WARN_THRESHOLD = 20;

function check(
  id: string,
  status: PreflightStatus,
  summary: string,
  details?: Record<string, unknown>,
): PreflightCheck {
  return details ? { id, status, summary, details } : { id, status, summary };
}

/** Why a network check has nothing to judge: GitHub was not consulted, or the read failed. */
function skipReason(facts: PreflightFacts, error: string | null, fallback: string): string {
  if (facts.networkSkip !== null) return facts.networkSkip;
  return error === null ? fallback : `GitHub request failed: ${error}`;
}

/** One reason a check warns: the state its accept key names, and the text the user reads. */
interface Problem {
  state: string;
  text: string;
}

/** A warn that names every problem, with one state each, so accepting one never covers another (#2130). */
function warnFor(id: string, problems: readonly Problem[], details?: Record<string, unknown>): PreflightCheck {
  const summary = problems.map((p) => p.text).join('; ');
  return check(id, 'warn', summary, { ...details, states: problems.map((p) => p.state) });
}

/** `<remote>/<base>` is not known to be what GitHub has now. */
function staleProblem(facts: PreflightFacts, ref: string, behind: number): Problem[] {
  if (facts.fetchError !== null) {
    return [{ state: 'stale', text: `git fetch failed (${facts.fetchError}); ${ref} may be stale` }];
  }
  const upstreamSha = facts.github?.baseHeadSha;
  if (!upstreamSha || upstreamSha === facts.remoteRefSha) return [];
  const text = `${ref} is stale (GitHub is at ${upstreamSha.slice(0, 9)}), so ${behind} behind is a lower bound; run again with --fetch`;
  return [{ state: 'stale', text }];
}

/** Upstream commits that touch this branch's files, and files the comparison did not reach. */
function overlapProblems(facts: PreflightFacts, ref: string): Problem[] {
  const problems: Problem[] = [];
  if (facts.overlappingCommits.length > 0) {
    problems.push({
      state: 'overlap',
      text: `${facts.overlappingCommits.length} commit(s) on ${ref} since the branch point touch files this branch changes; the same fix may have landed`,
    });
  }
  if (facts.uncomparedFiles > 0) {
    problems.push({
      state: 'partial',
      text: `${facts.uncomparedFiles} of the files this branch changes were not compared with ${ref} (too many files); look there by hand for a fix that already landed`,
    });
  }
  return problems;
}

function driftProblems(facts: PreflightFacts, ref: string, behind: number): Problem[] {
  const problems = [...staleProblem(facts, ref, behind), ...overlapProblems(facts, ref)];
  if (behind > BEHIND_WARN_THRESHOLD) {
    problems.push({ state: 'behind', text: `${behind} commits behind ${ref}; rebase to lower the conflict risk` });
  }
  return problems;
}

function driftPass(facts: PreflightFacts, ref: string, behind: number): string {
  const unverified = facts.github
    ? ''
    : ` (freshness of ${ref} not verified: ${skipReason(facts, facts.githubError, 'no GitHub data')})`;
  const position =
    behind === 0 ? `up to date with ${ref}` : `${behind} commit(s) behind ${ref}, none touching this branch's files`;
  return position + unverified;
}

/** The measurements, or undefined when the ref is not fetched. Commit subjects are third-party text, so they are fenced. */
function driftDetails(facts: PreflightFacts, ref: string): Record<string, unknown> | undefined {
  if (facts.remoteRefSha === null || facts.behind === null) return undefined;
  const subjects = facts.overlappingCommits;
  const measured = { ref, behind: facts.behind, ahead: facts.ahead, mergeBase: facts.mergeBase };
  if (subjects.length === 0) return { ...measured, overlapCount: 0 };
  return {
    ...measured,
    overlapCount: subjects.length,
    overlappingCommits: wrapUntrustedContent(subjects.join('\n'), 'commit-subjects'),
  };
}

/**
 * Commits on the upstream target branch that this branch does not have. Never fetches: a stale ref is reported.
 * The local ref is compared with GitHub only when its remote points at the upstream repository; in a
 * fork-only clone the two are different branches, and "stale, fetch again" would never clear.
 */
export function checkDrift(facts: PreflightFacts): PreflightCheck {
  const id = 'upstream-drift';
  if (!facts.remote) return warnFor(id, [{ state: 'no-remote', text: 'no git remote to compare against' }]);
  if (!facts.base) {
    return warnFor(id, [{ state: 'no-base', text: 'could not determine the default branch; pass --base <branch>' }]);
  }
  const ref = `${facts.remote}/${facts.base}`;
  const details = driftDetails(facts, ref);
  if (facts.repo !== null && !isSameRepo(facts.remoteRepo, facts.repo)) {
    const measured = details
      ? `drift was measured against ${ref} instead (${facts.behind} behind)`
      : 'drift was not measured';
    const text = `no remote points at ${facts.repo}, so ${measured}; add a remote for ${facts.repo}`;
    return warnFor(id, [{ state: 'no-remote', text }, ...overlapProblems(facts, ref)], details);
  }
  if (!details || facts.behind === null) {
    const why = facts.fetchError === null ? '' : ` (git fetch failed: ${facts.fetchError})`;
    return warnFor(id, [{ state: 'stale', text: `${ref} is not fetched locally${why}; run again with --fetch` }]);
  }
  const problems = driftProblems(facts, ref, facts.behind);
  if (problems.length > 0) return warnFor(id, problems, details);
  return check(id, 'pass', driftPass(facts, ref, facts.behind), details);
}

function isSameRepo(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

/** The target is not the default branch, or the clone does not line up with the upstream repository. */
function baseProblems(facts: PreflightFacts, repo: string, base: string, github: PreflightGitHubFacts): Problem[] {
  const { defaultBranch, parent } = github;
  const problems: Problem[] = [];
  if (base !== defaultBranch) {
    problems.push({
      state: 'not-default',
      text: `the PR would target ${base}, not ${defaultBranch}, the default branch of ${repo}; right only if the contribution guide says so`,
    });
  }
  // An issue read from the body was resolved against this same repository, so it confirms nothing.
  if (parent && (!facts.issueUrl || facts.isIssueFromBody)) {
    problems.push({
      state: 'fork',
      text: `${repo} is a fork of ${parent}; add a remote for the parent or pass the issue URL so the checks run against it`,
    });
  }
  if (facts.localDefault !== null && facts.localDefault !== defaultBranch) {
    problems.push({
      state: 'renamed-default',
      text: `${repo} now defaults to ${defaultBranch} but the clone records ${facts.localDefault}; run git remote set-head ${facts.remote ?? '(none)'} -a`,
    });
  }
  return problems;
}

/** The PR targets a branch that exists upstream and is the default branch, on the repository the remote points at. */
export function checkBaseBranch(facts: PreflightFacts): PreflightCheck {
  const id = 'base-branch';
  const { github, repo, base } = facts;
  if (!github || !repo || !base) {
    const guess = base ? `; local guess: ${base}` : '';
    return check(id, 'skipped', skipReason(facts, facts.githubError, 'no upstream repository') + guess);
  }
  const details = { repo, base, defaultBranch: github.defaultBranch };
  if (github.baseHeadSha === null) {
    const summary = `branch ${base} does not exist on ${repo} (default branch: ${github.defaultBranch})`;
    return check(id, 'fail', summary, details);
  }
  const problems = baseProblems(facts, repo, base, github);
  if (problems.length > 0) return warnFor(id, problems, details);
  return check(id, 'pass', `targets ${base}, the default branch of ${repo}`, details);
}

/** The head is a real feature branch, and the user has somewhere to push it. */
export function checkHeadBranch(facts: PreflightFacts): PreflightCheck {
  const id = 'head-branch';
  const { branch, repo, login } = facts;
  if (branch === null) return check(id, 'fail', 'detached HEAD: check out a feature branch before opening a PR');
  if (branch === facts.base) {
    return check(id, 'fail', `on ${branch}, the branch the PR would target; create a feature branch`);
  }
  if (branch === (facts.github?.defaultBranch ?? facts.localDefault)) {
    const text = `on ${branch}, the default branch; a PR is normally opened from a feature branch`;
    return warnFor(id, [{ state: 'default-branch', text }]);
  }
  if (!login) {
    const text = 'githubUsername is not configured, so no fork remote could be confirmed; run setup';
    return warnFor(id, [{ state: 'no-username', text }]);
  }
  if (repo && (facts.github?.canPush || isOwnRepo(splitRepo(repo).owner, login))) {
    return check(id, 'pass', `${branch} can be pushed to ${repo} directly`);
  }
  if (facts.pushRemote) {
    return check(id, 'pass', `${branch} can be pushed to your fork (remote ${facts.pushRemote})`);
  }
  const text = `no remote is owned by ${login}; fork the repository and add the fork as a remote`;
  return warnFor(id, [{ state: 'no-fork', text }]);
}

export function checkWorkingTree(facts: PreflightFacts): PreflightCheck {
  const id = 'working-tree';
  if (facts.dirtyCount === 0) return check(id, 'pass', 'working tree is clean');
  return check(id, 'warn', `${facts.dirtyCount} uncommitted change(s) would not be part of the PR`, {
    dirtyCount: facts.dirtyCount,
  });
}

const COMPETING_STATUS: Record<IssueAvailabilityVerdict, PreflightStatus> = {
  available: 'pass',
  'own-open-pr': 'warn',
  'at-risk': 'warn',
  taken: 'fail',
  closed: 'fail',
};

/** The warn state for issues the PR closes that were not verified. */
const OTHER_ISSUES = 'other-issues';

/** `result`, turned into at least a warn when the body or a commit closes issues this run did not verify. */
function withUncheckedIssues(result: PreflightCheck, uncheckedIssues: readonly string[]): PreflightCheck {
  if (uncheckedIssues.length === 0) return result;
  const isOpen = result.status === 'warn' || result.status === 'fail';
  const verdict = result.details?.verdict;
  return {
    id: result.id,
    status: isOpen ? result.status : 'warn',
    summary: `${result.summary}; the body or a commit also closes ${uncheckedIssues.join(', ')}, not checked here: look for competing work there by hand`,
    details: {
      ...result.details,
      uncheckedIssues,
      states: [...(isOpen && typeof verdict === 'string' ? [verdict] : []), OTHER_ISSUES],
    },
  };
}

/** Someone else's open closing PR, an assignment, or a closed issue, from the same verification `verify-issue` runs. */
export function checkCompetingWork(facts: PreflightFacts): PreflightCheck {
  return withUncheckedIssues(competingWork(facts), facts.uncheckedIssues);
}

function competingWork(facts: PreflightFacts): PreflightCheck {
  const id = 'competing-work';
  if (!facts.issueUrl) return check(id, 'skipped', 'no issue given');
  const { issue } = facts;
  if (!issue && facts.issueError !== null) {
    // The duplicate-PR guard did not run: a warn, so nobody pushes on a skipped check.
    return check(id, 'warn', `could not verify the issue (${facts.issueError}); check it for competing work by hand`);
  }
  if (!issue) return check(id, 'skipped', facts.networkSkip ?? 'the issue was not verified');
  const openPRs = issue.linkedPRs
    .filter((pr) => pr.state === 'open')
    // Titles are left out: they are untrusted text and the URL identifies the PR.
    .map((pr) => ({ number: pr.number, url: pr.url, author: pr.author, isOwn: pr.isOwn, linkType: pr.linkType }));
  return check(id, COMPETING_STATUS[issue.verdict], `${issue.verdict}: ${issue.verdictReason}`, {
    issueUrl: issue.url,
    verdict: issue.verdict,
    state: issue.state,
    assignees: issue.assignees,
    openPRs,
  });
}

function capSkipReason(facts: PreflightFacts): string {
  if (!facts.isNewPr) return 'no issue, title or body given (the cap gates a new PR)';
  return skipReason(facts, facts.capError, 'githubUsername is not configured; run setup');
}

/** The user's own open-PR cap and `excludeRepos`, as `repo-cap` reports them. Runs only for a new PR. */
export function checkRepoCap(facts: PreflightFacts): PreflightCheck {
  const id = 'repo-cap';
  const { cap } = facts;
  if (!cap) return check(id, 'skipped', capSkipReason(facts));
  const details = { ...cap };
  if (cap.reason) {
    const states = [...(cap.excluded ? ['excluded'] : []), ...(cap.atCap ? ['at-cap'] : [])];
    return check(id, 'warn', cap.reason, { ...details, states });
  }
  const limit = cap.cap > 0 ? `of ${cap.cap} allowed` : '(no cap set)';
  return check(id, 'pass', `${cap.openPRCount} open PR(s) in ${cap.repo} ${limit}`, details);
}

function pacingFull(c: PacingCount, what: string, key: string): string {
  return `${c.count} new ${what} in the last 24 hours, at the cap of ${c.cap} (${key}); the window frees at ${c.freesAt}`;
}

/** The caps this PR would go past: the PR cap, and the fork cap when it needs a new fork. */
function pacingReached(pacing: PacingStatus, isForkNeeded: boolean): string[] {
  const reached: string[] = [];
  if (pacing.prs?.atCap) reached.push(pacingFull(pacing.prs, 'PRs', 'maxNewPrsPerDay'));
  if (isForkNeeded && pacing.forks?.atCap) reached.push(pacingFull(pacing.forks, 'forks', 'maxNewForksPerDay'));
  return reached;
}

function pacingCounts(pacing: PacingStatus): string {
  const counts: string[] = [];
  if (pacing.prs) counts.push(`${pacing.prs.count}/${pacing.prs.cap} new PRs`);
  if (pacing.forks) counts.push(`${pacing.forks.count}/${pacing.forks.cap} new forks`);
  return `${counts.join(', ')} in the last 24 hours`;
}

/** Why the pacing check has nothing to judge, or null when it does. */
function pacingSkip(facts: PreflightFacts): PreflightCheck | null {
  const id = 'pacing';
  if (!facts.pacing) return check(id, 'pass', 'no pacing cap set');
  if (!facts.isNewPr) {
    return check(id, 'skipped', 'no issue, title or body given (the pacing caps gate a new PR)');
  }
  const owner = facts.repo?.split('/', 1)[0];
  if (owner && facts.login && isOwnRepo(owner, facts.login)) {
    return check(id, 'pass', 'PRs to your own repos do not count against the pacing caps');
  }
  return null;
}

/**
 * The optional pacing caps (#1911). Runs only for a new PR, like `repo-cap`,
 * never for a push to an existing one. The fork cap applies
 * when the PR needs a new fork: no remote of the user's and no push access.
 * A `fail` here defers the PR: the branch stays local and nothing is lost.
 */
export function checkPacing(facts: PreflightFacts): PreflightCheck {
  const skip = pacingSkip(facts);
  if (skip || !facts.pacing) return skip ?? check('pacing', 'pass', 'no pacing cap set');
  const { pacing } = facts;
  const isForkNeeded = facts.pushRemote === null && facts.github?.canPush !== true;
  const details = { ...pacing, needsFork: isForkNeeded };
  const reached = pacingReached(pacing, isForkNeeded);
  if (reached.length > 0) {
    return check(
      'pacing',
      'fail',
      `deferred: ${reached.join('; ')}. Keep the branch and open the PR after that`,
      details,
    );
  }
  return check('pacing', 'pass', pacingCounts(pacing), details);
}

/** A policy rule: whether this PR has yet to meet it, its id (the state in `repo-policy:<id>`), and the action that meets it. */
type PolicyAsk = [applies: boolean, id: string, ask: string];

/** Each rule the policy states that this PR has not met. */
function policyAsks(facts: PreflightFacts, policy: RepoPolicy, repo: string): Array<{ id: string; text: string }> {
  const isFirst = facts.isFirstContribution;
  const login = facts.login?.toLowerCase();
  const isAssigned = (facts.issue?.assignees ?? []).some((a) => a.toLowerCase() === login);
  const rules: PolicyAsk[] = [
    [
      policy.aiPolicy === 'banned',
      'unreviewed-ban',
      `${repo}'s docs read as not accepting AI-assisted contributions: check the rule in details.sources before opening the PR${banNote(policy, repo)}`,
    ],
    [
      policy.aiPolicyCaution === true && policy.aiPolicy !== 'banned',
      'ai-caution',
      `${repo}'s docs have a phrase that may restrict AI-assisted work: read it in context (details.sources names the file), then record the policy with policy set --repo ${repo} --ai-policy <value>`,
    ],
    ...disclosureAsk(facts, policy, repo),
    [
      isFirst && policy.aiPolicy === 'unknown' && !policy.aiPolicyCaution,
      'ai-policy-unknown',
      `${repo}'s AI policy is unknown and this is your first PR there: read its CONTRIBUTING and README, then record it with policy set --repo ${repo} --ai-policy <value>`,
    ],
    [
      !isAssigned && policy.prGate === 'claim-first',
      'claim-first',
      `${repo} wants the issue claimed first: comment on it and get assigned before opening the PR`,
    ],
    ...maintainerLabelAsk(facts, policy, repo),
    [
      isFirst && policy.cla === 'required',
      'cla',
      `${repo} requires a signed CLA: sign it when the CLA bot asks on the PR`,
    ],
    [
      policy.prGate === 'collaborators-only' && facts.github?.canPush !== true,
      'collaborators-only',
      collaboratorsAsk(facts, policy, repo),
    ],
    ...maxOpenAsk(facts, policy, repo),
  ];
  return rules.filter(([applies]) => applies).map(([, id, text]) => ({ id, text }));
}

/** Text compared case-insensitively with whitespace collapsed, as {@link quote} stores the recorded line. */
function normalized(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim().toLowerCase();
}

/** A task-box marker in front of a line: `- [x] `, `> * [ ] `, `1. [x] `. */
const BOX_MARKER = /^(?:>\s*)*(?:[-*+]|\d{1,9}[.)])\s+\[[ x]\]\s+/i;

/**
 * A recorded disclosure line without the box marker it may have been copied
 * with ("- [x] I used AI ..."): the statement itself. The body can then state
 * it as plain text, which the ticked-attestation check asks for (#2103).
 */
function disclosureStatement(line: string): string {
  return line.trim().replace(BOX_MARKER, '');
}

/** HTML comments (a closed one, or an unclosed one to the end) and unchecked task-list lines: template text, not a statement. */
export const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
// A list item (bullet or number), also inside a blockquote, whose box is not ticked.
const UNCHECKED_TASK = /^[\s>]*(?:[-*+]|\d{1,9}[.)])\s+\[ \]/;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

/** `wanted` occurs in `text` with no letter or digit right before it, nor right after unless `isOpenEnded`. */
function hasWholeMatch(text: string, wanted: string, isOpenEnded: boolean): boolean {
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) {
    const before = text[at - 1] ?? ' ';
    const after = text[at + wanted.length] ?? ' ';
    if (!WORD_CHAR.test(before) && (isOpenEnded || !WORD_CHAR.test(after))) return true;
  }
  return false;
}

/**
 * The body states the recorded line: outside HTML comments and unchecked
 * boxes (a PR template keeps both), on word boundaries. A line {@link quote}
 * cut short is matched up to the cut.
 */
function hasDisclosure(body: string, line: string): boolean {
  const statement = disclosureStatement(line);
  const isCut = statement.endsWith('…');
  const wanted = normalized(isCut ? statement.slice(0, -1) : statement);
  if (wanted === '') return false;
  const lines = body.replaceAll(HTML_COMMENT, ' ').split('\n');
  const stated = normalized(lines.filter((l) => !UNCHECKED_TASK.test(l)).join('\n'));
  return hasWholeMatch(stated, wanted, isCut);
}

/**
 * The disclosure a `disclosure-required` repo asks for (#2040). Met when the
 * staged body (`--body-file`) contains the line the user recorded. With no
 * recorded line there is nothing to match: the agent writes one from the rule
 * quoted in `details.sources`, and recording it lets the next run check it.
 */
function disclosureAsk(facts: PreflightFacts, policy: RepoPolicy, repo: string): PolicyAsk[] {
  if (policy.aiPolicy !== 'disclosure-required') return [];
  const required = `${repo} requires an AI-use disclosure`;
  const line = policy.disclosureText;
  if (line === undefined) {
    const record = `policy set --repo ${repo} --ai-policy disclosure-required --disclosure-text <line>`;
    return [
      [
        true,
        'disclosure-unrecorded',
        `${required}: write one in the PR body that meets the rule quoted in details.sources, then record the line with ${record} so preflight can check the body for it`,
      ],
    ];
  }
  if (facts.prBody === null) {
    return [
      [
        true,
        'disclosure-missing',
        `${required}: add the line in details.disclosureText to the PR body and pass it with --body-file`,
      ],
    ];
  }
  return [
    [
      !hasDisclosure(facts.prBody, line),
      'disclosure-missing',
      `${required}: the PR body does not contain the line in details.disclosureText`,
    ],
  ];
}

/** Lowercase words only, so `status: accepted`, `status/accepted` and `Status-Accepted` compare equal. */
function words(text: string): string {
  return ` ${text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;
}

/**
 * Labels that look like acceptance, that say it is not one yet, and that close
 * the question. Tested against {@link words}: lowercase words between spaces.
 * They only shape the warn text; they never decide the verdict.
 */
const LOOKS_ACCEPTED = / (?:accepted|approved|ready|triaged|confirmed|help ?wanted|good first issue) /;
const NOT_YET = / (?:not|no|needs?|awaiting|pending|waiting|un\w+) /;
const REJECTED = / (?:wont ?fix|won t fix|invalid|duplicate|not planned|rejected|declined|stale) /;

function isSameLabel(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

/** A hint for the warn: a label that looks like acceptance. Never changes the verdict. */
function lookalikeHint(labels: readonly string[]): string {
  const lookalike = labels.find((label) => LOOKS_ACCEPTED.test(words(label)) && !NOT_YET.test(words(label)));
  return lookalike ? ` (label ${JSON.stringify(quote(lookalike))} looks like acceptance)` : '';
}

/** Why the label gate is not met, or null when it is. */
function labelProblem(labels: readonly string[], policy: RepoPolicy, repo: string): string | null {
  const gate = policy.reviewedByUser ? policy.gateLabel : undefined;
  if (gate === undefined) {
    // An unreviewed record needs --ai-policy too: policy set refuses to approve the AI reading by accident.
    const aiFlag = policy.reviewedByUser ? '' : ' --ai-policy <value>';
    const record = `policy set --repo ${repo}${aiFlag} --gate-label "<name>"`;
    return `no gate label is recorded: check the issue's labels (details.issueLabels) against the rule in details.sources, then record the label once with ${record}${lookalikeHint(labels)}`;
  }
  if (labels.length === 0) return 'the issue has no labels';
  const hasGate = labels.some((label) => isSameLabel(label, gate));
  if (!hasGate) {
    return `the issue does not carry the recorded gate label (details.gateLabel)${lookalikeHint(labels)}`;
  }
  const closing = labels.find((label) => REJECTED.test(words(label)));
  return closing ? `the issue also carries ${JSON.stringify(quote(closing))}` : null;
}

/**
 * The `maintainer-label` gate (#2040): met only when the issue carries the
 * label the user recorded with `policy set --gate-label`, compared exactly
 * (case-insensitive, trimmed). Which label is the gate is never read from repo
 * text: a false pass skips the question and gets the PR closed, a false warn
 * costs one question.
 */
function maintainerLabelAsk(facts: PreflightFacts, policy: RepoPolicy, repo: string): PolicyAsk[] {
  if (policy.prGate !== 'maintainer-label') return [];
  const id = 'maintainer-label';
  const wants = `${repo} wants a maintainer to accept the issue first`;
  if (!facts.issueUrl) {
    return [
      [
        true,
        id,
        `${wants}: pass the issue so preflight can read its labels, or confirm it carries their approval label`,
      ],
    ];
  }
  const labels = facts.issueLabels;
  if (labels === null) {
    const why = skipReason(facts, facts.labelsError, 'the labels were not read');
    return [
      [true, id, `${wants} and the issue's labels could not be read (${why}): confirm it carries their approval label`],
    ];
  }
  const problem = labelProblem(labels, policy, repo);
  return [[problem !== null, id, `${wants} and ${problem}: confirm a maintainer accepted it before opening the PR`]];
}

/** The open AI-PR limit when it cannot fail: the count is unknown, or the limit was read from the docs and not reviewed. */
function maxOpenAsk(facts: PreflightFacts, policy: RepoPolicy, repo: string): PolicyAsk[] {
  const max = policy.maxOpenAiPRs;
  if (max === undefined) return [];
  const id = 'max-open-ai-prs';
  if (!facts.cap)
    return [[true, id, `${repo} allows ${max} open AI-assisted PR(s): count yours there before opening another`]];
  const isOver = !policy.reviewedByUser && facts.cap.openPRCount >= max;
  const ask = `${repo}'s docs read as allowing ${max} open AI-assisted PR(s) and you have ${facts.cap.openPRCount}: wait for one to close, or record the limit with policy set --repo ${repo} --ai-policy <value> --max-open-ai-prs <n|0> if the docs were misread`;
  return [[isOver, id, ask]];
}

/** The warn for `collaborators-only` when it cannot fail: push access unknown, or the rule not reviewed. */
function collaboratorsAsk(facts: PreflightFacts, policy: RepoPolicy, repo: string): string {
  if (!facts.github) {
    return `${repo} only takes PRs from collaborators and push access could not be checked: confirm you are one before opening the PR`;
  }
  const record = policy.reviewedByUser ? '' : `, or record it with policy set --repo ${repo} if the docs were misread`;
  return `${repo}'s docs read as collaborators-only and you cannot push there: check the rule${record}`;
}

/** What the policy forbids outright; null when nothing does. */
function policyStop(facts: PreflightFacts, policy: RepoPolicy, repo: string): string | null {
  // A ban read from the docs that nobody reviewed may be a misreading: it warns (policyAsks).
  if (isConfirmedBan(policy)) {
    return `${repo} does not accept AI-assisted contributions: do not open this PR${banNote(policy, repo)}`;
  }
  // Only a rule the user confirmed, checked against known push access, stops the PR.
  if (policy.prGate === 'collaborators-only' && policy.reviewedByUser && facts.github?.canPush === false) {
    return `${repo} only takes PRs from collaborators: do not open this PR`;
  }
  // Only a limit the user confirmed stops the PR; one read from the docs warns (policyAsks).
  const max = policy.reviewedByUser ? policy.maxOpenAiPRs : undefined;
  if (max !== undefined && facts.cap && facts.cap.openPRCount >= max) {
    return `${repo} allows ${max} open AI-assisted PR(s) and you have ${facts.cap.openPRCount}: wait for one to close`;
  }
  return null;
}

function noPolicyCheck(id: string, repo: string, isFirst: boolean): PreflightCheck {
  if (!isFirst) return check(id, 'pass', `no contribution policy recorded for ${repo}`);
  return check(
    id,
    'warn',
    `no contribution policy recorded for ${repo} and this is your first PR there: vet the issue or read its CONTRIBUTING, then record it with policy set --repo ${repo}`,
    { states: ['no-policy'] },
  );
}

/**
 * The repo's contribution policy (#1953): a ban the user confirmed fails, one
 * only read from the docs warns (#2131), and a rule the PR has not met warns
 * with the action that meets it. Quoted repo text arrives fenced.
 */
export function checkRepoPolicy(facts: PreflightFacts): PreflightCheck {
  const id = 'repo-policy';
  const { repo, policy } = facts;
  if (!repo) return check(id, 'skipped', 'no upstream repository');
  if (!policy) return noPolicyCheck(id, repo, facts.isFirstContribution);
  const labels = facts.issueLabels;
  const details = {
    ...summarizePolicy(policy),
    ...fencePolicyText(repo, policy),
    // Label names are set in someone else's repository: fenced like the quoted lines.
    ...(labels !== null &&
      labels.length > 0 && { issueLabels: wrapUntrustedContent(labels.join('\n'), 'issue-labels') }),
  };
  const stop = policyStop(facts, policy, repo);
  if (stop) return check(id, 'fail', stop, details);
  const asks = policyAsks(facts, policy, repo);
  if (asks.length > 0) {
    // One state per ask, so agreeing to one never covers another that turns up later (#2130).
    const states = asks.map((ask) => ask.id);
    return check(id, 'warn', asks.map((ask) => ask.text).join('; '), { ...details, states });
  }
  return check(id, 'pass', `${repo}: AI policy ${policy.aiPolicy}, PR gate ${policy.prGate}`, details);
}

const AUTO_SUBJECT = /^(?:Revert "|Reapply "|(?:fixup|squash|amend)! )/;

/** Per commit rule id: true when a commit message breaks it. An id this release does not know is not checked. */
const COMMIT_RULE_BROKEN: Record<string, (message: string) => boolean> = {
  // Reverts and autosquash commits keep the subject Git wrote.
  'conventional-commits': (m) => !AUTO_SUBJECT.test(m) && !/^\w+(?:\([^)\n]*\))?!?: \S/.test(m),
  'dco-signoff': (m) => !/^Signed-off-by: .+ <[^>\n]+>\s*$/im.test(m),
  // Plain text, the way a CI bot reads a commit message: backticks do not hide a keyword.
  'no-closing-keyword-in-commit': (m) => findClosingRefs(m).length > 0,
};

const MAX_LISTED_VIOLATIONS = 10;

/**
 * The repo's recorded commit rules over this branch's commits (local, no
 * network). A rule the user confirmed fails; one read from the docs and not
 * reviewed only warns. Commit subjects arrive fenced.
 */
export function checkCommitRules(facts: PreflightFacts): PreflightCheck {
  const id = 'commit-rules';
  const { repo, policy, branchCommits } = facts;
  const rules = (policy?.commitRules ?? []).filter((rule) => Object.hasOwn(COMMIT_RULE_BROKEN, rule));
  if (!repo || !policy || rules.length === 0) return check(id, 'skipped', 'no commit rules recorded for this repo');
  if (branchCommits === null) {
    return check(id, 'skipped', 'the branch point is unknown (target branch not fetched); run again with --fetch');
  }
  const unchecked: Problem[] =
    facts.uncheckedCommits > 0
      ? [
          {
            state: 'partial',
            text: `${facts.uncheckedCommits} older commit(s) on this branch were not checked against ${rules.join(', ')} (too many commits)`,
          },
        ]
      : [];
  const broken = branchCommits.flatMap((message) =>
    rules
      .filter((rule) => COMMIT_RULE_BROKEN[rule](message))
      .map((rule) => `${rule}: ${quote(message.split('\n', 1)[0])}`),
  );
  if (broken.length === 0) {
    if (unchecked.length > 0) return warnFor(id, unchecked, { rules });
    return check(id, 'pass', `${branchCommits.length} commit(s) follow ${rules.join(', ')}`, { rules });
  }
  const unreviewed = policy.reviewedByUser
    ? ''
    : ` (rules read from the repo docs, not reviewed: record them with policy set --repo ${repo} --ai-policy <value> --commit-rules <ids> if misread)`;
  const violated = `${broken.length} commit rule violation(s): reword those commits${unreviewed}`;
  const brokenRules = rules.filter((rule) => branchCommits.some((message) => COMMIT_RULE_BROKEN[rule](message)));
  return check(id, policy.reviewedByUser ? 'fail' : 'warn', [violated, ...unchecked.map((p) => p.text)].join('; '), {
    rules,
    violations: wrapUntrustedContent(broken.slice(0, MAX_LISTED_VIOLATIONS).join('\n'), 'commit-subjects'),
    states: [...brokenRules, ...unchecked.map((p) => p.state)],
  });
}

/**
 * A title opening with a work-in-progress marker. Only these: a prefix a repo's own template asks for is left
 * alone, and a word that merely starts with "wip" (`wip-tracker:`, `WIP.js`, `Wipeout`) is not one.
 */
const WIP_MARKERS: readonly RegExp[] = [
  /^\u{1F6A7}/u,
  // `[WIP]`, `(WIP)`, `[Draft]`, `(Draft)`.
  /^[[(]\s*(?:wip|draft)\s*[\])]/i,
  /^draft\s*:/i,
  // `WIP:`, `WIP!:`, `WIP - x` (hyphen, en dash or em dash), `wip(scope):`, a lone `WIP`.
  /^wip(?:!?\s*:|\s+[-\u{2013}\u{2014}]\s|\(|\s*$)/iu,
];
/** Bare `WIP` then a word: a marker unless that word makes WIP the subject. A heuristic, kept in this one list. */
const BARE_WIP = /^wip\s+([a-z]+)/i;
// Nouns after which "WIP" is the topic (`WIP limit for kanban columns`), not a work-in-progress flag.
const WIP_SUBJECT_NOUNS: ReadonlySet<string> = new Set([
  'limit',
  'limits',
  'label',
  'labels',
  'indicator',
  'status',
  'state',
  'count',
  'counter',
  'badge',
  'board',
  'column',
  'columns',
  'tracker',
  'tracking',
  'policy',
  'queue',
]);

/** The title opens with a work-in-progress marker (#1910, #2087). */
export function hasWipMarker(title: string): boolean {
  const trimmed = title.trim();
  if (WIP_MARKERS.some((marker) => marker.test(trimmed))) return true;
  const next = BARE_WIP.exec(trimmed)?.[1].toLowerCase();
  return next !== undefined && !WIP_SUBJECT_NOUNS.has(next);
}

/** Lines a PR template brings rather than a description of the change, tested on the trimmed line. */
const HEADING_LINE = /^#{1,6}(?:\s|$)/;
const CHECKLIST_LINE = /^>?\s*(?:[-*+]|\d{1,9}[.)])\s+\[[ x]\]/i;
// A bold pseudo-heading, optionally followed by a parenthetical: `**What kind of change is this?** (pick one)`.
const BOLD_PSEUDO_HEADING = /^(?:\*\*[^*\n]+\*\*|__[^_\n]+__)(?: ?\([^)\n]*\))?$/;
/** An empty bullet left from a template. */
const LONE_BULLET = /^[-*+]$/;
/** A bold line that ends a sentence with `.` or `!` is a description written in bold, not a prompt. */
const BOLD_SENTENCE = /[.!](?:\*\*|__)$/;
/** A short label ending in a colon, bold or not: `Description:`, `**Description**:`, `**Description:**`. */
const LABEL_LINE = /^(?:\*\*|__)?\p{L}[\p{L}\p{N} '&/-]{0,40}(?:\*\*|__)?:(?:\*\*|__)?$/u;
// `=` of any length, or two or more `-`: a lone `-` is an empty bullet, not an underline.
const SETEXT_UNDERLINE = /^(?:=+|-{2,})$/;
/** A heading text line ends without sentence punctuation; a sentence above `---` is a sentence and a rule. */
const SENTENCE_END = /[.!?]$/;
const FENCE_MARKER = /^(?:`{3,}|~{3,})/;
/** Images, links and HTML tags: their alt text, link text, URLs and attributes are not prose. */
const IMAGE_OR_LINK = /!?\[[^[\]\n]*\]\([^()\n]*\)/g;
// A tag starts with a letter right after `<` or `</`, so `a < b and c > d` is prose.
const HTML_TAG = /<\/?[a-z][\w-]*(?:\s[^<>\n]*)?>/gi;

function isTemplateLine(line: string, next: string | undefined, templateLines: ReadonlySet<string>): boolean {
  if (templateLines.has(line) || SETEXT_UNDERLINE.test(line)) return true;
  // The text line of a setext heading (`Description` over `---`).
  if (next !== undefined && line !== '' && !SENTENCE_END.test(line) && SETEXT_UNDERLINE.test(next)) return true;
  if (HEADING_LINE.test(line) || CHECKLIST_LINE.test(line)) return true;
  // Only the pseudo-heading rule exempts a bold sentence: a bold checklist item or heading is still template.
  return BOLD_PSEUDO_HEADING.test(line) && !BOLD_SENTENCE.test(line);
}

interface Fence {
  marker: string;
  /** Nothing after the marker: only such a line can close a fence. */
  isBare: boolean;
}

/** The fence a line opens or closes, or null. A backtick run with a backtick after it is an inline span, not a fence. */
function fenceOf(line: string): Fence | null {
  const marker = FENCE_MARKER.exec(line)?.[0];
  if (marker === undefined) return null;
  const info = line.slice(marker.length);
  if (marker.startsWith('`') && info.includes('`')) return null;
  return { marker, isBare: info.trim() === '' };
}

type OpenFence = { index: number; marker: string } | undefined;

/** The open fence after `fence` at `index`; a close marks every line from the opener to here in `fenced`. */
function advanceFence(open: OpenFence, fence: Fence, index: number, fenced: Set<number>): OpenFence {
  if (open === undefined) return { index, marker: fence.marker };
  const isCloser = fence.isBare && fence.marker[0] === open.marker[0] && fence.marker.length >= open.marker.length;
  if (!isCloser) return open;
  for (let at = open.index; at <= index; at++) fenced.add(at);
  return undefined;
}

/**
 * Indexes of lines inside closed fences, fence lines included. A fence closes
 * on the same character with at least the same length and nothing after it;
 * one that never closes is text, so it cannot hide what follows.
 */
function fencedLines(lines: readonly string[]): Set<number> {
  const fenced = new Set<number>();
  let open: OpenFence;
  for (const [index, line] of lines.entries()) {
    const fence = fenceOf(line);
    if (fence) open = advanceFence(open, fence, index, fenced);
  }
  return fenced;
}

/**
 * The body without what a template brings: HTML comments first (a comment's
 * closer may sit on a template line), then fenced code, lines that appear in
 * the repo's template, headings, checklists, bold pseudo-headings and labels
 * over empty sections, then images, links and tags.
 */
function bodyProse(body: string, template: string | null): string {
  const templateLines = new Set((template ?? '').split('\n').map((line) => line.trim()));
  templateLines.delete('');
  const lines = body
    .replaceAll(HTML_COMMENT, ' ')
    .split('\n')
    .map((line) => line.trim());
  const fenced = fencedLines(lines);
  const dropped = lines.map(
    (line, index) => fenced.has(index) || isTemplateLine(line, lines[index + 1], templateLines),
  );
  const emptyLabels = emptyLabelLines(lines, dropped);
  const kept = lines.filter((_, index) => !dropped[index] && !emptyLabels[index]);
  return kept.join('\n').replaceAll(IMAGE_OR_LINK, ' ').replaceAll(HTML_TAG, ' ');
}

/**
 * Label lines (`Description:`) with nothing after them up to the next heading
 * but blank lines, dropped lines, empty bullets and other labels: placeholders.
 * A label followed by prose is kept, so its section's letters all count. One
 * pass from the end, so a body of many labels stays linear.
 */
function emptyLabelLines(lines: readonly string[], dropped: readonly boolean[]): boolean[] {
  const empty: boolean[] = Array.from({ length: lines.length }, () => false);
  let hasProseAhead = false;
  for (let at = lines.length - 1; at >= 0; at -= 1) {
    const line = lines[at];
    const isLabel = LABEL_LINE.test(line);
    empty[at] = isLabel && !hasProseAhead;
    if (HEADING_LINE.test(line)) {
      hasProseAhead = false;
    } else {
      hasProseAhead ||= line !== '' && !dropped[at] && !isLabel && !LONE_BULLET.test(line);
    }
  }
  return empty;
}

/** A ticked task item, at any blockquote depth (`> > - [x] ...`). */
export const TICKED_TASK = /^(?:>\s*)*(?:[-*+]|\d{1,9}[.)])\s+\[x\]\s+(\S.*)$/i;
const LIST_ITEM = /^(?:>\s*)*(?:[-*+]|\d{1,9}[.)])\s/;
/** "I tested", "I Have Read": the pronoun and a word after it, so "I/O" and "Part I" are not first person. */
const ATTESTATION_FIRST_PERSON = /\bI(?:'m|'ve|’m|’ve)?\s+[A-Za-z]/;
const ATTESTATION_PHRASE =
  /\b(?:my|myself)\b|\btested\s+(?:\w+\s+){0,2}?locally\b|\bself[- ]?review|\bcan\s+explain\b/i;
/** An AI-use disclosure ("I used AI tools to help write this PR"): a disclosure-required repo wants it ticked. */
const AI_USE_VERB = /\b(?:used?|using|assisted|generated|written)\b/i;
const AI_NOUN = /\b(?:ai|llm|copilot|chatgpt|claude)\b/i;
/** A claim to have checked the work: never part of a disclosure, so never exempt. */
const CHECK_CLAIM = /\b(?:test|tested|review|reviewed|verify|verified|checked|understand|explain|ran)\b/i;
/** "Part I", "Phase I", "Type I": a roman numeral, not the pronoun. */
const ROMAN_ONE = /\b(?:part|phase|step|chapter|section|stage|type|class|tier|level|category|appendix|volume)\s+I\b/gi;
const CODE_SPAN = /`[^`\n]*`/g;
const INDENTED = /^(?: {4}|\t)/;

/**
 * Lines of an indented code block: an indented run that starts after a blank
 * line, outside a list. Under a list item an indented line is that item's
 * content (a continuation paragraph, or a nested item of a loose list), so a
 * ticked box there is a real one. A line that is not indented ends the list
 * unless it is an item itself.
 */
function indentedCodeLines(raw: readonly string[]): Set<number> {
  const code = new Set<number>();
  let isInList = false;
  for (const [at, line] of raw.entries()) {
    const text = line.trim();
    if (text === '') continue;
    const isOpening = at === 0 || raw[at - 1].trim() === '' || code.has(at - 1);
    const isIndented = INDENTED.test(line);
    if (isOpening && isIndented && !isInList) code.add(at);
    if (!isIndented) isInList = LIST_ITEM.test(text);
  }
  return code;
}

/** A ticked box's text speaks for the contributor, and is not the AI-use disclosure the repo asks for. */
function isAttestation(text: string, policy: RepoPolicy | null): boolean {
  const plain = text.replaceAll(CODE_SPAN, ' ').replaceAll(ROMAN_ONE, ' ');
  if (!ATTESTATION_FIRST_PERSON.test(plain) && !ATTESTATION_PHRASE.test(plain)) return false;
  if (CHECK_CLAIM.test(plain)) return true;
  // The disclosure the user recorded, or, where the repo requires one, any AI-use wording.
  const recorded = normalized(policy?.disclosureText ?? '');
  const isRecorded = recorded !== '' && normalized(plain).includes(recorded);
  const isAiUse = policy?.aiPolicy === 'disclosure-required' && AI_USE_VERB.test(plain) && AI_NOUN.test(plain);
  return !isRecorded && !isAiUse;
}

/**
 * The problem when the body ticks a checklist box that speaks for the contributor, outside code
 * (#2101). Pick-one boxes (type of change), the AI-use disclosure and a box the repo's template
 * ships ticked pass.
 */
function attestationProblem(facts: PreflightFacts): string | null {
  if (facts.prBody === null) return null;
  const shipped = new Set(facts.prTemplate?.split('\n').map((line) => normalized(line)));
  const raw = facts.prBody.replaceAll(HTML_COMMENT, ' ').split('\n');
  const lines = raw.map((line) => line.trim());
  const code = new Set([...fencedLines(lines), ...indentedCodeLines(raw)]);
  const boxes = lines.map((line, index) =>
    code.has(index) || shipped.has(normalized(line)) ? undefined : TICKED_TASK.exec(line)?.[1],
  );
  const ticked = boxes
    .filter((text): text is string => text !== undefined && isAttestation(text, facts.policy))
    .map((text) => normalized(text));
  if (ticked.length === 0) return null;
  // The recorded disclosure line can itself claim a check ("I reviewed all AI-generated code"). Ticking it is still
  // the user's to do; as plain text in the body it meets the repo's disclosure rule (#2103).
  const isDisclosure = ticked.includes(normalized(disclosureStatement(facts.policy?.disclosureText ?? '')));
  const hint = isDisclosure
    ? '; state the recorded disclosure line as plain text in the body, not as a ticked box'
    : '';
  return `ticked attestation: ${ticked.length} checkbox(es) in the body speak for the contributor (tested locally, understand and can explain, self-reviewed); leave them unticked for the user${hint}`;
}

/**
 * The staged title and body are ready to publish (#1910): the body says
 * something beyond what the PR template brings ({@link bodyProse}), and a
 * PR that is not a draft has no WIP marker in its title. Nothing is filled in.
 */
export function checkPrDescription(facts: PreflightFacts): PreflightCheck {
  const id = 'pr-description';
  const { prBody, prTitle } = facts;
  if (prBody === null && prTitle === null) {
    return check(
      id,
      'skipped',
      'no --title-file or --body-file given, so the description and WIP-title gate did not run; re-run with both before opening the PR',
    );
  }
  const problems: string[] = [];
  if (prBody !== null && !hasDescription(bodyProse(prBody, facts.prTemplate))) {
    problems.push(
      'empty description: the body has no prose beyond the template headings, comments and checklist; say what changed and why',
    );
  }
  const attestation = attestationProblem(facts);
  if (attestation !== null) problems.push(attestation);
  if (prTitle !== null && !facts.isDraft && hasWipMarker(prTitle)) {
    problems.push(
      'WIP title: the title starts with a work-in-progress marker and the PR is not a draft; drop the marker or open a draft',
    );
  }
  if (problems.length > 0) return check(id, 'fail', problems.join('; '));
  return check(id, 'pass', 'the staged title and body are ready to publish');
}

/**
 * The staged title and body are in the script the repo writes in (#1909). A
 * script check, not language detection: Latin-script languages are not told
 * apart. Without the repo's docs, English (Latin script) is assumed and said so.
 */
export function checkPrLanguage(facts: PreflightFacts): PreflightCheck {
  const id = 'pr-language';
  const { prBody, prTitle } = facts;
  if (prBody === null && prTitle === null) {
    return check(id, 'skipped', 'no --title-file or --body-file given, so the language check did not run');
  }
  const repoScripts = facts.repoScripts ?? { scripts: DEFAULT_REPO_SCRIPTS, isDefault: true };
  const repo = facts.repo ?? 'the repo';
  // Scored apart: a short non-Latin title would be outweighed by a long English body.
  const parts: Array<[string, string | null]> = [
    ['title', prTitle],
    ['body', prBody],
  ];
  const problems = parts
    .map(([part, text]) => {
      if (text === null) return '';
      const mismatch =
        part === 'title' ? titleMismatch(text, repoScripts.scripts) : scriptMismatch(text, repoScripts.scripts);
      return mismatch ? `${part}: ${describeMismatch(repo, repoScripts, mismatch)}` : '';
    })
    .filter((problem) => problem !== '');
  if (problems.length > 0) {
    // --allow-script-mismatch, a deliberate terminal choice, turns the refusal into a warning.
    return check(id, facts.allowScriptMismatch ? 'warn' : 'fail', problems.join('; '));
  }
  const scripts = repoScripts.scripts.join(' and ');
  const assumed = repoScripts.isDefault ? ` (assumed: ${repo}'s README and CONTRIBUTING were not read)` : '';
  return check(id, 'pass', `the staged title and body match ${repo}'s ${scripts} script or are Latin${assumed}`);
}

/** Every check, in output order. A new check is added here. */
export const PREFLIGHT_CHECKS: ReadonlyArray<(facts: PreflightFacts) => PreflightCheck> = [
  checkDrift,
  checkBaseBranch,
  checkHeadBranch,
  checkWorkingTree,
  checkCompetingWork,
  checkRepoCap,
  checkPacing,
  checkRepoPolicy,
  checkCommitRules,
  checkPrDescription,
  checkPrLanguage,
];

/** `fail` when any check fails, else `warn` when any warns, else `pass`. Skipped checks do not count. */
export function preflightVerdict(checks: readonly PreflightCheck[]): PreflightVerdict {
  if (checks.some((c) => c.status === 'fail')) return 'fail';
  return checks.some((c) => c.status === 'warn') ? 'warn' : 'pass';
}

/** The one check whose `fail` the user may accept: they checked the competing work and chose to open anyway. */
export const ACCEPTABLE_FAIL = 'competing-work';

/**
 * `result` with its {@link PreflightCheck.acceptKeys} when the user may accept it: any warn, and an
 * {@link ACCEPTABLE_FAIL} fail. The state is each of `details.states`, else the competing-work verdict
 * (`own-open-pr`, `at-risk`, `taken`, `closed`), else the status: right only for a check with a single
 * thing to warn about (`working-tree`). A check that can warn for several reasons must set `details.states`.
 */
function withAcceptKeys(result: PreflightCheck): PreflightCheck {
  const isAcceptable = result.status === 'warn' || (result.status === 'fail' && result.id === ACCEPTABLE_FAIL);
  if (!isAcceptable) return result;
  const { states, verdict } = result.details ?? {};
  const single = typeof verdict === 'string' ? verdict : result.status;
  const all = Array.isArray(states) ? states.map(String) : [single];
  return { ...result, acceptKeys: all.map((state) => `${result.id}:${state}`) };
}

export function runPreflightChecks(facts: PreflightFacts): { verdict: PreflightVerdict; checks: PreflightCheck[] } {
  const checks = PREFLIGHT_CHECKS.map((run) => withAcceptKeys(run(facts)));
  return { verdict: preflightVerdict(checks), checks };
}
