/**
 * Which of the user's forks can be deleted (#1912).
 *
 * A fork is prunable only when none of these keep conditions holds:
 *  1. an open PR anywhere has it as its head repository: one of the user's
 *     open PRs, or an open PR by any account on any of its branches;
 *  2. an open PR targets the fork itself, or a closed, unmerged one does: its
 *     commits may live only in the fork's pull request refs;
 *  3. a branch tip is the user's own commit (authored or committed) and the
 *     work is not done: done means a merged or closed PR into another
 *     repository whose head was exactly this tip, or the tip commit merged
 *     through a PR into another repository (PR state, not Git ancestry:
 *     squash merges leave no ancestry). A PR merged inside the fork, a
 *     branch pushed to after its PR, or a reused branch name stays kept;
 *  4. local state references it (claimed issues, work claims, prepared
 *     overnight branches): matched on the fork or its parent, or on the
 *     repository name alone when GitHub does not return the referenced one;
 *  5. it, or its parent, is on `config.keepForks`;
 *  6. any other branch whose work is not done has commits the parent does
 *     not have: its tip is compared with the commit the parent's default
 *     branch is at, then with the one the parent's branch of the same name is
 *     at (#2128). Authorship is no proof that work exists elsewhere;
 *  7. it has a release, a tag the parent does not have, or a tag the parent
 *     moved whose commit the parent no longer has (#2129).
 *
 * A fork whose parent is gone, or whose branches could not all be read or
 * compared, is kept too: anything unknown keeps the fork. The dry run and
 * `--apply` share {@link evaluateFork}, so what a dry run lists is what apply
 * would delete. Reads go through paginated GraphQL; the parent comparison
 * uses the REST compare API.
 */

import type { Octokit } from '@octokit/rest';
import { describeError, getHttpStatusCode, isRateLimitOrAuthError } from './errors.js';
import { isGraphqlNotFound } from './issue-verification.js';
import { warn } from './logger.js';
import { chunk, isGraphqlRateLimited } from './pr-graphql.js';

const MODULE = 'fork-prune';

/** One branch of a fork: its tip commit, who wrote and committed it, and its open PRs. */
export interface ForkBranch {
  name: string;
  tipOid: string | null;
  /** GitHub login of the tip commit's author; null when the author email is not linked to an account. */
  tipAuthorLogin: string | null;
  /** GitHub login of the tip commit's committer (a cherry-pick or `git am` keeps someone else as author). */
  tipCommitterLogin: string | null;
  tipCommittedAt: string | null;
  /** Open PRs by any account with this branch as head; null until read ({@link evaluateAll} reads it only where it decides the verdict). */
  openPRs: number | null;
  /** Whether the tip is in the parent; null until compared ({@link evaluateAll} compares only where it decides the verdict). */
  parentCheck: ParentCheck | null;
  /** PR facts read only after the parent turned out to lack the tip ({@link isPRLookupNeeded} was false). */
  latePRs?: BranchPRs;
}

/** The parent comparison of one branch tip: in the parent, or why that could not be shown. */
export type ParentCheck = { inParent: true } | { inParent: false; reason: string };

/** What GitHub says about one fork. */
export interface ForkFacts {
  /** `owner/name` of the fork. */
  repo: string;
  /** `owner/name` of the parent; null when the parent is gone or hidden. */
  parent: string | null;
  /** The parent's own parent, when the parent is itself a fork. */
  grandparent: string | null;
  /** The commit the parent's default branch is at; null when unknown. */
  parentDefaultOid: string | null;
  isFork: boolean;
  /** Releases published on the fork itself (a fork does not inherit its parent's releases). */
  releaseCount: number;
  /** Why the fork's tags must stay: tags the parent does not have or moved, or tags that could not be compared; [] when all are in the parent, null until compared. */
  tagReasons: string[] | null;
  createdAt: string;
  /** Open PRs whose base repository is this fork. */
  openPRsToFork: number;
  /** Closed, unmerged PRs whose base repository is this fork. */
  finishedPRsToFork: number;
  branchCount: number;
  /** Every branch, all pages. */
  branches: ForkBranch[];
  /** False when a page of branches could not be read: the list is partial and the fork is kept. */
  hasAllBranches: boolean;
}

/** One PR as fork-prune reads it. */
export interface PRFact {
  state: string;
  /** `owner/name` the PR targets; null when unknown. */
  baseRepo: string | null;
  /** The head commit the PR last had; null when unknown or not asked for. */
  headOid: string | null;
}

/** PR facts for one of the user's own branches. */
export interface BranchPRs {
  /** PRs whose head is this branch name, at any commit. */
  prs: PRFact[];
  /** PRs the tip commit belongs to (a merged squash or merge commit points at its PR). */
  tipPRs: PRFact[];
}

/** Everything outside the fork that decides its verdict. */
export interface PruneContext {
  login: string;
  /** Lowercase `owner/name` of every head repository of the user's open PRs. */
  openPRHeadRepos: ReadonlySet<string>;
  /** Lowercase `owner/name` of repos local state refers to. */
  referencedRepos: ReadonlySet<string>;
  /** Lowercase repository names, without owner, of the referenced repos GitHub did not return. */
  unresolvedRepoNames: ReadonlySet<string>;
  /** Lowercase `config.keepForks`. */
  keepForks: ReadonlySet<string>;
  /** PR facts for the user's own branches, keyed by `branchKey`. */
  branchPRs: ReadonlyMap<string, BranchPRs>;
}

export interface OwnBranch {
  name: string;
  prStates: string[];
}

/** A branch of a prunable fork, its tip, and why deleting it loses nothing. */
export interface SafeBranch {
  name: string;
  tipOid: string | null;
  why: string;
}

export interface ForkVerdict {
  repo: string;
  parent: string | null;
  verdict: 'PRUNE' | 'KEEP';
  branchCount: number;
  openPRsToFork: number;
  hasOpenPRFromFork: boolean;
  /** The branches counted as the user's own work, with their PR states. */
  ownBranches: OwnBranch[];
  /** PRUNE only: every branch with its tip and why it is safe to delete; empty for KEEP. */
  safeBranches: SafeBranch[];
  /** Why the fork is kept; empty for PRUNE. */
  reasons: string[];
}

export function branchKey(repo: string, branch: string): string {
  return `${repo.toLowerCase()}#${branch}`;
}

function isSameRepo(a: string | null, b: string): boolean {
  return a !== null && a.toLowerCase() === b.toLowerCase();
}

function isCommittedAfterFork(branch: ForkBranch, fork: ForkFacts): boolean {
  return branch.tipCommittedAt !== null && Date.parse(branch.tipCommittedAt) > Date.parse(fork.createdAt);
}

/** One identity on the tip is the user's: their login, or no linked account on a commit made after the fork was created. */
function isOwnIdentity(identityLogin: string | null, branch: ForkBranch, fork: ForkFacts, login: string): boolean {
  if (identityLogin !== null) return identityLogin.toLowerCase() === login.toLowerCase();
  return isCommittedAfterFork(branch, fork);
}

/**
 * The tip is the user's own work: authored or committed under their login,
 * or by an identity with no linked account committed after the fork was
 * created (such a commit cannot be told apart from the user's, so it is kept
 * rather than risked). Login only: there is no verified-email lookup in this
 * code base, so a tip authored and committed under an unlinked email and
 * dated before the fork was created is not recognised.
 */
export function isOwnTip(branch: ForkBranch, fork: ForkFacts, login: string): boolean {
  return (
    isOwnIdentity(branch.tipAuthorLogin, branch, fork, login) ||
    isOwnIdentity(branch.tipCommitterLogin, branch, fork, login)
  );
}

/**
 * The branch's PRs are read: the user's own tips, and any tip committed after
 * the fork was created (someone else's PR merged into the fork in the web UI
 * leaves a tip authored by them and committed by `web-flow`). Tips older than
 * the fork are inherited: {@link withParentChecks} looks one up only when the
 * parent does not have it.
 */
export function isPRLookupNeeded(branch: ForkBranch, fork: ForkFacts, login: string): boolean {
  return isOwnTip(branch, fork, login) || isCommittedAfterFork(branch, fork);
}

/** A PR merged into the fork itself sits on this branch or its tip: work that may exist nowhere else. */
function isMergedIntoFork(fork: ForkFacts, prs: BranchPRs | undefined): boolean {
  if (prs === undefined) return false;
  return [...prs.prs, ...prs.tipPRs].some((pr) => pr.state === 'MERGED' && isSameRepo(pr.baseRepo, fork.repo));
}

function isFinished(pr: PRFact): boolean {
  return pr.state === 'MERGED' || pr.state === 'CLOSED';
}

/**
 * Why the work on a branch is done, or null when it is not: a merged or
 * closed PR into another repository had exactly this tip as head, or the tip
 * commit itself was merged into another repository. Anything unknown counts
 * as not done.
 */
export function doneReason(branch: ForkBranch, fork: ForkFacts, prs: BranchPRs | undefined): string | null {
  if (prs === undefined) return null;
  const isElsewhere = (pr: PRFact) => pr.baseRepo !== null && !isSameRepo(pr.baseRepo, fork.repo);
  const isAtTip = (pr: PRFact) => pr.headOid !== null && pr.headOid === branch.tipOid;
  const submitted = prs.prs.find((pr) => isFinished(pr) && isElsewhere(pr) && isAtTip(pr));
  if (submitted) return `PR ${submitted.state === 'MERGED' ? 'merged' : 'closed'} at this tip`;
  return prs.tipPRs.some((pr) => pr.state === 'MERGED' && isElsewhere(pr)) ? 'tip commit merged through a PR' : null;
}

export function isBranchDone(branch: ForkBranch, fork: ForkFacts, prs: BranchPRs | undefined): boolean {
  return doneReason(branch, fork, prs) !== null;
}

function prsOf(fork: ForkFacts, branch: ForkBranch, ctx: PruneContext): BranchPRs | undefined {
  return ctx.branchPRs.get(branchKey(fork.repo, branch.name)) ?? branch.latePRs;
}

/** Someone else's tip whose work no PR finished: it is safe only when the parent has it (#2128). */
export function isParentCheckNeeded(branch: ForkBranch, fork: ForkFacts, ctx: PruneContext): boolean {
  return !isOwnTip(branch, fork, ctx.login) && !isBranchDone(branch, fork, prsOf(fork, branch, ctx));
}

/** Why a branch is safe to delete, or null when nothing shows it is. */
function safeReason(branch: ForkBranch, fork: ForkFacts, ctx: PruneContext): string | null {
  const done = doneReason(branch, fork, prsOf(fork, branch, ctx));
  if (done !== null) return done;
  return branch.parentCheck?.inParent === true ? 'in parent' : null;
}

function isListed(set: ReadonlySet<string>, fork: ForkFacts): boolean {
  return [fork.repo, fork.parent, fork.grandparent].some((repo) => repo !== null && set.has(repo.toLowerCase()));
}

/**
 * The fork, or its parent, is named like a referenced repository GitHub did
 * not return: that may be the fork's former parent, since GitHub gives a fork
 * another parent when its own is deleted or goes private.
 */
function isNamedLikeUnresolved(fork: ForkFacts, ctx: PruneContext): boolean {
  return [fork.repo, fork.parent, fork.grandparent].some(
    (repo) => repo !== null && ctx.unresolvedRepoNames.has(splitName(repo).name.toLowerCase()),
  );
}

/** The keep reason of a fork whose branches have not been checked for open PRs by other accounts yet. */
export const UNCHECKED_OPEN_PRS = 'its branches were not checked for open PRs';
/** The keep reason of a fork whose branches or tags have not been compared with the parent yet. */
export const UNCHECKED_PARENT = 'its branches and tags were not compared with the parent';
const UNCHECKED = new Set([UNCHECKED_OPEN_PRS, UNCHECKED_PARENT]);

/** Why the fork itself must stay: not a fork, its parent gone, a partial branch list, releases or tags. */
function repoReasons(fork: ForkFacts): string[] {
  const reasons: string[] = [];
  if (!fork.isFork) reasons.push('not a fork');
  if (fork.parent === null) reasons.push('its parent repository is gone or hidden');
  if (!fork.hasAllBranches) reasons.push('not all of its branches could be read');
  if (fork.branches.some((branch) => branch.openPRs === null)) reasons.push(UNCHECKED_OPEN_PRS);
  if (fork.releaseCount > 0) reasons.push(`${fork.releaseCount} release(s) published on this fork`);
  return reasons;
}

/** Branches and tags the parent was not shown to have, or the unchecked reason when they were not compared yet. */
function parentReasons(fork: ForkFacts, ctx: PruneContext): string[] {
  const needed = fork.branches.filter((branch) => isParentCheckNeeded(branch, fork, ctx));
  const isUnchecked = fork.tagReasons === null || needed.some((branch) => branch.parentCheck === null);
  const missing = needed
    .map(({ parentCheck }) => parentCheck)
    .filter((check): check is Extract<ParentCheck, { inParent: false }> => check?.inParent === false)
    .map((check) => check.reason);
  return [...(isUnchecked ? [UNCHECKED_PARENT] : []), ...missing, ...(fork.tagReasons ?? [])];
}

/** Branches with an open PR (any account), and the user's branches whose work no PR finished. */
function branchReasons(
  fork: ForkFacts,
  ownBranches: ReadonlyArray<{ branch: ForkBranch; prs?: BranchPRs }>,
  ctx: PruneContext,
): string[] {
  const open = fork.branches
    .filter((branch) => branch.openPRs !== null && branch.openPRs > 0)
    .map((branch) => `branch ${branch.name} is the head of an open PR (any account)`);
  const unfinished = ownBranches
    .filter(({ branch, prs }) => !isBranchDone(branch, fork, prs))
    .map(({ branch }) => `branch ${branch.name} holds your commits that no PR finished`);
  // Someone else's tip with a PR merged into the fork itself: kept even when the parent has the tip.
  const mergedHere = fork.branches
    .filter((branch) => !isOwnTip(branch, fork, ctx.login))
    .filter((branch) => isMergedIntoFork(fork, prsOf(fork, branch, ctx)))
    .map((branch) => `branch ${branch.name} holds work merged into this fork`);
  return [...open, ...unfinished, ...mergedHere];
}

/** Local state or keepForks names the fork or its parent. */
function listReasons(fork: ForkFacts, ctx: PruneContext): string[] {
  const reasons: string[] = [];
  if (isListed(ctx.referencedRepos, fork))
    reasons.push('local state refers to it (claimed issue, work claim or prepared branch)');
  if (isNamedLikeUnresolved(fork, ctx))
    reasons.push('local state refers to a repository of the same name that GitHub did not return');
  if (isListed(ctx.keepForks, fork)) reasons.push('on keepForks');
  return reasons;
}

/** The verdict for one fork under the keep conditions. Pure. */
export function evaluateFork(fork: ForkFacts, ctx: PruneContext): ForkVerdict {
  const reasons = repoReasons(fork);
  const hasOpenPRFromFork = ctx.openPRHeadRepos.has(fork.repo.toLowerCase());
  if (hasOpenPRFromFork) reasons.push('an open PR has this fork as its head');
  if (fork.openPRsToFork > 0) reasons.push(`${fork.openPRsToFork} open PR(s) target this fork`);
  if (fork.finishedPRsToFork > 0) {
    reasons.push(
      `${fork.finishedPRsToFork} closed or merged PR(s) target this fork: their commits may exist only in its pull request refs`,
    );
  }
  const ownBranches = fork.branches
    .filter((branch) => isOwnTip(branch, fork, ctx.login))
    .map((branch) => ({ branch, prs: prsOf(fork, branch, ctx) }));
  reasons.push(...branchReasons(fork, ownBranches, ctx), ...parentReasons(fork, ctx), ...listReasons(fork, ctx));
  const safeBranches = fork.branches.map((branch) => ({
    name: branch.name,
    tipOid: branch.tipOid,
    why: safeReason(branch, fork, ctx),
  }));
  // A branch with no reason it is safe keeps the fork, whatever the other checks said.
  const unproven = safeBranches.find((branch) => branch.why === null);
  if (unproven && reasons.length === 0) reasons.push(`branch ${unproven.name} was not shown to be safe`);
  const isPrunable = reasons.length === 0;
  return {
    repo: fork.repo,
    parent: fork.parent,
    verdict: isPrunable ? 'PRUNE' : 'KEEP',
    branchCount: fork.branchCount,
    openPRsToFork: fork.openPRsToFork,
    ownBranches: ownBranches.map(({ branch, prs }) => ({
      name: branch.name,
      prStates: (prs?.prs ?? []).map((pr) => pr.state),
    })),
    safeBranches: isPrunable ? safeBranches.map((branch) => ({ ...branch, why: branch.why ?? 'unknown' })) : [],
    hasOpenPRFromFork,
    reasons,
  };
}

// ── GraphQL reads ─────────────────────────────────────────────────────

type GraphQL = Octokit['graphql'];

interface PageInfo {
  hasNextPage: boolean;
  endCursor: string | null;
}

interface CommitPerson {
  user: { login: string } | null;
}

/** What a ref points at: a commit, or an annotated tag with what it points at in turn. */
interface RefTarget {
  __typename: string;
  oid: string;
  target?: { __typename: string; oid: string } | null;
}

interface RefNode {
  name: string;
  target: {
    oid?: string;
    committedDate?: string;
    author?: CommitPerson | null;
    committer?: CommitPerson | null;
  } | null;
}

interface RefsConnection {
  totalCount: number;
  pageInfo: PageInfo;
  nodes: RefNode[];
}

interface RepoNode {
  nameWithOwner: string;
  isFork: boolean;
  createdAt: string;
  parent: {
    nameWithOwner: string;
    defaultBranchRef: { target: { oid: string } | null } | null;
    parent: { nameWithOwner: string } | null;
  } | null;
  pullRequests: { totalCount: number };
  finishedPullRequests: { totalCount: number };
  releases: { totalCount: number };
  refs: RefsConnection;
}

/** Forks per page, each with its first 100 branches. Pages of 25 took 5 to 10 s on an account with 120 forks, and some hit GitHub's time limit (502). */
const FORKS_PER_PAGE = 10;
const REFS_PER_PAGE = 100;
/** Own branches looked up per aliased PR query. */
const BRANCHES_PER_QUERY = 20;

const REF_FIELDS = `name target { oid ... on Commit { committedDate author { user { login } } committer { user { login } } } }`;
/**
 * Branches per open-PR lookup. Each branch's lookup is a search on GitHub's
 * side: 25 forks of 100 branches each in one query exceeded GitHub's resource
 * limits on a real account, so these are read only for forks nothing else
 * keeps, a small page at a time.
 */
const OPEN_PR_REFS_PER_PAGE = 25;
const OPEN_PR_REFS_QUERY = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) {
  refs(refPrefix: "refs/heads/", first: ${OPEN_PR_REFS_PER_PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { name associatedPullRequests(states: OPEN, first: 1) { totalCount } } } } }`;
const REPO_FIELDS = `nameWithOwner isFork createdAt parent { nameWithOwner defaultBranchRef { target { oid } } parent { nameWithOwner } }
  pullRequests(states: OPEN) { totalCount } finishedPullRequests: pullRequests(states: [CLOSED, MERGED]) { totalCount } releases { totalCount }
  refs(refPrefix: "refs/heads/", first: ${REFS_PER_PAGE}) { totalCount pageInfo { hasNextPage endCursor } nodes { ${REF_FIELDS} } }`;

const FORKS_QUERY = `query($after: String) { viewer { login
  repositories(isFork: true, ownerAffiliations: [OWNER], first: ${FORKS_PER_PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { ${REPO_FIELDS} } } } }`;

const MORE_REFS_QUERY = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) {
  refs(refPrefix: "refs/heads/", first: ${REFS_PER_PAGE}, after: $after) {
    totalCount pageInfo { hasNextPage endCursor } nodes { ${REF_FIELDS} } } } }`;

const ONE_FORK_QUERY = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${REPO_FIELDS} } }`;

const OPEN_PRS_QUERY = `query($after: String) { viewer { login
  pullRequests(states: OPEN, first: 100, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { headRepository { nameWithOwner } } } } }`;

const PEELED_TARGET = 'target { __typename oid ... on Tag { target { __typename oid } } }';
const TAGS_PER_PAGE = 100;
const FORK_TAGS_QUERY = `query($owner: String!, $name: String!, $after: String) { repository(owner: $owner, name: $name) {
  refs(refPrefix: "refs/tags/", first: ${TAGS_PER_PAGE}, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { name ${PEELED_TARGET} } } } }`;
/** Refs looked up in the parent per aliased query. */
const REFS_PER_PARENT_QUERY = 50;

/** Counts the GraphQL requests one scan makes. */
export class CountingGraphQL {
  requests = 0;
  constructor(private readonly graphql: GraphQL) {}
  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    this.requests += 1;
    return this.graphql<T>(query, variables);
  }

  /**
   * The answer, or null when GitHub could not give it, for a read whose
   * absence keeps the fork. Octokit throws for a repository GitHub cannot
   * resolve, so one unreadable fork would end the scan. A rate limit or a
   * refused token still throws: every later read would fail too.
   */
  async queryOrNull<T>(query: string, variables: Record<string, unknown>): Promise<T | null> {
    try {
      return await this.query<T>(query, variables);
    } catch (error) {
      if (isRateLimitOrAuthError(error) || isGraphqlRateLimited(error)) throw error;
      const { owner = variables.o0, name = variables.n0 } = variables;
      warn(MODULE, `A read of ${String(owner)}/${String(name)} failed: ${describeError(error)}`);
      return null;
    }
  }
}

function splitName(repo: string): { owner: string; name: string } {
  const [owner, name] = repo.split('/', 2);
  return { owner, name };
}

function toBranch(node: RefNode): ForkBranch {
  return {
    name: node.name,
    tipOid: node.target?.oid ?? null,
    tipAuthorLogin: node.target?.author?.user?.login ?? null,
    tipCommitterLogin: node.target?.committer?.user?.login ?? null,
    tipCommittedAt: node.target?.committedDate ?? null,
    openPRs: null,
    parentCheck: null,
  };
}

/** Every branch of the fork: the first page from `node`, the rest page by page; `complete` is false when a page could not be read. */
async function allBranches(
  gql: CountingGraphQL,
  node: RepoNode,
): Promise<{ branches: ForkBranch[]; complete: boolean }> {
  const branches = node.refs.nodes.map((ref) => toBranch(ref));
  let page = node.refs.pageInfo;
  while (page.hasNextPage) {
    const data = await gql.queryOrNull<{ repository: { refs: RefsConnection } | null }>(MORE_REFS_QUERY, {
      ...splitName(node.nameWithOwner),
      after: page.endCursor,
    });
    if (!data?.repository) return { branches, complete: false };
    branches.push(...data.repository.refs.nodes.map((ref) => toBranch(ref)));
    page = data.repository.refs.pageInfo;
  }
  return { branches, complete: true };
}

async function toFacts(gql: CountingGraphQL, node: RepoNode): Promise<ForkFacts> {
  const { branches, complete } = await allBranches(gql, node);
  return {
    repo: node.nameWithOwner,
    parent: node.parent?.nameWithOwner ?? null,
    grandparent: node.parent?.parent?.nameWithOwner ?? null,
    parentDefaultOid: node.parent?.defaultBranchRef?.target?.oid ?? null,
    isFork: node.isFork,
    releaseCount: node.releases.totalCount,
    tagReasons: null,
    createdAt: node.createdAt,
    openPRsToFork: node.pullRequests.totalCount,
    finishedPRsToFork: node.finishedPullRequests.totalCount,
    branchCount: node.refs.totalCount,
    hasAllBranches: complete,
    branches,
  };
}

/** The viewer's login and every fork they own, with all branches. */
export async function fetchForks(gql: CountingGraphQL): Promise<{ login: string; forks: ForkFacts[] }> {
  const forks: ForkFacts[] = [];
  let login: string | undefined;
  let after: string | null = null;
  do {
    const data: {
      viewer: { login: string; repositories: { pageInfo: PageInfo; nodes: RepoNode[] } };
    } = await gql.query(FORKS_QUERY, { after });
    login = data.viewer.login;
    for (const node of data.viewer.repositories.nodes) forks.push(await toFacts(gql, node));
    after = data.viewer.repositories.pageInfo.hasNextPage ? data.viewer.repositories.pageInfo.endCursor : null;
  } while (after !== null);
  return { login: login ?? '', forks };
}

/** One repository read fresh, or null when it no longer exists. */
export async function fetchFork(gql: CountingGraphQL, repo: string): Promise<ForkFacts | null> {
  let data: { repository: RepoNode | null };
  try {
    data = await gql.query(ONE_FORK_QUERY, splitName(repo));
  } catch (error) {
    if (isGraphqlNotFound(error)) return null;
    throw error;
  }
  return data.repository ? toFacts(gql, data.repository) : null;
}

/** Lowercase head repositories of the viewer's open PRs. */
export async function fetchOpenPRHeadRepos(gql: CountingGraphQL): Promise<Set<string>> {
  const heads = new Set<string>();
  let after: string | null = null;
  do {
    const data: {
      viewer: {
        pullRequests: { pageInfo: PageInfo; nodes: Array<{ headRepository: { nameWithOwner: string } | null }> };
      };
    } = await gql.query(OPEN_PRS_QUERY, { after });
    for (const pr of data.viewer.pullRequests.nodes) {
      if (pr.headRepository) heads.add(pr.headRepository.nameWithOwner.toLowerCase());
    }
    after = data.viewer.pullRequests.pageInfo.hasNextPage ? data.viewer.pullRequests.pageInfo.endCursor : null;
  } while (after !== null);
  return heads;
}

interface PRNode {
  state: string;
  headRefOid?: string | null;
  baseRepository: { nameWithOwner: string } | null;
}

interface BranchPRNode {
  ref: {
    associatedPullRequests: { nodes: PRNode[] };
    target: { associatedPullRequests?: { nodes: PRNode[] } } | null;
  } | null;
}

function toPRFact(pr: PRNode): PRFact {
  return { state: pr.state, baseRepo: pr.baseRepository?.nameWithOwner ?? null, headOid: pr.headRefOid ?? null };
}

/** PR facts for the branches {@link isPRLookupNeeded} picks, in aliased batches; branch names travel as variables. */
export async function fetchBranchPRs(
  gql: CountingGraphQL,
  forks: readonly ForkFacts[],
  login: string,
): Promise<Map<string, BranchPRs>> {
  const wanted = forks.flatMap((fork) =>
    fork.branches.filter((branch) => isPRLookupNeeded(branch, fork, login)).map((branch) => ({ fork, branch })),
  );
  return lookupBranchPRs((query, variables) => gql.query(query, variables), wanted);
}

type BranchPRAnswer = Record<string, BranchPRNode | null>;

/** `read` decides what a failed query does: throw, or null for branches that then have no facts. */
async function lookupBranchPRs(
  read: (query: string, variables: Record<string, unknown>) => Promise<BranchPRAnswer | null>,
  wanted: ReadonlyArray<{ fork: ForkFacts; branch: ForkBranch }>,
): Promise<Map<string, BranchPRs>> {
  const result = new Map<string, BranchPRs>();
  for (let start = 0; start < wanted.length; start += BRANCHES_PER_QUERY) {
    const batch = wanted.slice(start, start + BRANCHES_PER_QUERY);
    const variables: Record<string, string> = {};
    const declarations: string[] = [];
    const fields = batch.map(({ fork, branch }, i) => {
      const { owner, name } = splitName(fork.repo);
      Object.assign(variables, { [`o${i}`]: owner, [`n${i}`]: name, [`r${i}`]: `refs/heads/${branch.name}` });
      declarations.push(`$o${i}: String!, $n${i}: String!, $r${i}: String!`);
      return `b${i}: repository(owner: $o${i}, name: $n${i}) { ref(qualifiedName: $r${i}) {
        associatedPullRequests(first: 20) { nodes { state headRefOid baseRepository { nameWithOwner } } }
        target { ... on Commit { associatedPullRequests(first: 5) { nodes { state baseRepository { nameWithOwner } } } } } } }`;
    });
    const data = await read(`query(${declarations.join(', ')}) { ${fields.join('\n')} }`, variables);
    for (const [i, { fork, branch }] of batch.entries()) {
      const ref = data?.[`b${i}`]?.ref;
      if (!ref) continue;
      result.set(branchKey(fork.repo, branch.name), {
        prs: ref.associatedPullRequests.nodes.map((pr) => toPRFact(pr)),
        tipPRs: (ref.target?.associatedPullRequests?.nodes ?? []).map((pr) => toPRFact(pr)),
      });
    }
  }
  return result;
}

/** `fork` with every branch's count of open PRs (any author) read; a branch that could not be read stays null, so the fork is kept. */
export async function withOpenPRCounts(gql: CountingGraphQL, fork: ForkFacts): Promise<ForkFacts> {
  const counts = new Map<string, number>();
  let after: string | null = null;
  do {
    const data: {
      repository: {
        refs: { pageInfo: PageInfo; nodes: Array<{ name: string; associatedPullRequests: { totalCount: number } }> };
      } | null;
    } | null = await gql.queryOrNull(OPEN_PR_REFS_QUERY, { ...splitName(fork.repo), after });
    if (!data?.repository) break;
    for (const ref of data.repository.refs.nodes) counts.set(ref.name, ref.associatedPullRequests.totalCount);
    after = data.repository.refs.pageInfo.hasNextPage ? data.repository.refs.pageInfo.endCursor : null;
  } while (after !== null);
  // A branch created since the first listing was never evaluated: leave the whole fork unchecked, so it is kept.
  const known = new Set(fork.branches.map((branch) => branch.name));
  let hasNewBranch = false;
  for (const name of counts.keys()) hasNewBranch ||= !known.has(name);
  return {
    ...fork,
    branches: fork.branches.map((branch) => ({
      ...branch,
      openPRs: hasNewBranch ? null : (counts.get(branch.name) ?? null),
    })),
  };
}

/** The REST call the parent comparison makes. */
export type CompareAPI = Pick<Octokit['repos'], 'compareCommitsWithBasehead'>;

/** In the keep reason of a branch or tag whose compare failed or could not be made: worth running again later. */
export const COMPARE_FAILED = 'could not be compared with the parent';

/** Whether a commit is in the parent, or why the compare could not tell. */
type Reach = boolean | { failed: string };

/**
 * Whether `oid` is reachable from the commit `baseOid` in `parent`: the
 * compare shows no commit ahead of it. Anything but a well-formed "behind" or
 * "identical" answer is false, and so is a commit GitHub does not find (404).
 * Forks share object storage with their parent, so a fork's commit resolves
 * there whether or not the parent has it; the compare is by reachability,
 * which does not depend on that. The base is an object id, never a name:
 * GitHub reads a base named like `v1-3-g<sha>` (or like a hex object id) as
 * that commit, which can be the very tip being checked.
 */
async function reach(rest: CompareAPI, parent: string, baseOid: string, oid: string): Promise<Reach> {
  const { owner, name } = splitName(parent);
  const request = { owner, repo: name, basehead: `${baseOid}...${oid}`, per_page: 1 };
  let data: { ahead_by?: unknown; status?: unknown };
  try {
    ({ data } = await rest.compareCommitsWithBasehead(request));
  } catch (error) {
    return getHttpStatusCode(error) === 404 ? false : { failed: describeError(error) };
  }
  return data.ahead_by === 0 && (data.status === 'behind' || data.status === 'identical');
}

/** What the parent's refs of these qualified names point at, null for a ref it does not have; null when they could not be read. */
async function parentRefs(
  gql: CountingGraphQL,
  parent: string,
  qualifiedNames: readonly string[],
): Promise<Map<string, RefTarget | null> | null> {
  const found = new Map<string, RefTarget | null>();
  const batches = chunk([...qualifiedNames], REFS_PER_PARENT_QUERY);
  for (const batch of batches) {
    const variables: Record<string, string> = splitName(parent);
    const fields = batch.map((qualifiedName, i) => {
      variables[`t${i}`] = qualifiedName;
      return `t${i}: ref(qualifiedName: $t${i}) { ${PEELED_TARGET} }`;
    });
    const declarations = batch.map((_, i) => `$t${i}: String!`).join(', ');
    const data = await gql.queryOrNull<{ repository: Record<string, { target: RefTarget | null } | null> | null }>(
      `query($owner: String!, $name: String!, ${declarations}) { repository(owner: $owner, name: $name) { ${fields.join(' ')} } }`,
      variables,
    );
    if (!data?.repository) return null;
    for (const [i, qualifiedName] of batch.entries()) {
      found.set(qualifiedName, data.repository[`t${i}`]?.target ?? null);
    }
  }
  return found;
}

/**
 * Compare one tip with the parent's default branch, then with the parent's
 * branch of the same name (a branch the parent kept but did not merge into
 * its default), each by the commit it is at. Anything that fails or cannot be
 * read is "not in parent".
 */
async function compareWithParent(
  gql: CountingGraphQL,
  rest: CompareAPI,
  fork: ForkFacts,
  branch: ForkBranch,
): Promise<ParentCheck> {
  const notShown = (why: string): ParentCheck => ({ inParent: false, reason: `branch ${branch.name} ${why}` });
  const { parent, parentDefaultOid } = fork;
  const { tipOid } = branch;
  if (parent === null || parentDefaultOid === null || tipOid === null) {
    return notShown(`${COMPARE_FAILED}: its tip or the parent default branch is unknown`);
  }
  let inParent = await reach(rest, parent, parentDefaultOid, tipOid);
  if (inParent === false) {
    const qualifiedName = `refs/heads/${branch.name}`;
    const refs = await parentRefs(gql, parent, [qualifiedName]);
    if (refs === null) return notShown(`${COMPARE_FAILED}: its branch of the same name could not be read`);
    const sameName = refs.get(qualifiedName);
    if (sameName && sameName.oid !== parentDefaultOid) inParent = await reach(rest, parent, sameName.oid, tipOid);
  }
  if (typeof inParent === 'object') return notShown(`${COMPARE_FAILED}: ${inParent.failed}`);
  return inParent ? { inParent } : notShown('has commits the parent does not have');
}

interface ForkTag {
  name: string;
  target: RefTarget | null;
}

/** The fork's tags, all pages; null when a page could not be read. */
async function forkTags(gql: CountingGraphQL, repo: string): Promise<ForkTag[] | null> {
  const tags: ForkTag[] = [];
  let after: string | null = null;
  do {
    const data: { repository: { refs: { pageInfo: PageInfo; nodes: ForkTag[] } } | null } | null =
      await gql.queryOrNull(FORK_TAGS_QUERY, { ...splitName(repo), after });
    if (!data?.repository) return null;
    tags.push(...data.repository.refs.nodes);
    const { hasNextPage, endCursor }: PageInfo = data.repository.refs.pageInfo;
    // A next page with no cursor to reach it: the list is cut short.
    if (hasNextPage && !endCursor) return null;
    after = hasNextPage ? endCursor : null;
  } while (after !== null);
  return tags;
}

/** The commit a ref points at, through an annotated tag; null when it is not a commit. */
function commitOid(ref: RefTarget): string | null {
  const target = ref.__typename === 'Tag' ? ref.target : ref;
  return target?.__typename === 'Commit' ? target.oid : null;
}

/**
 * Why a tag the parent has at another object must stay, or null when the
 * parent still has its commit: a tag the parent moved (`v2`, `latest`) is
 * safe when its commit is reachable from the parent's default branch or from
 * the parent's current tag.
 */
async function movedTagReason(
  rest: CompareAPI,
  parent: string,
  parentDefaultOid: string | null,
  tag: MovedTag,
): Promise<string | null> {
  const oid = commitOid(tag.target);
  if (oid !== null) {
    const bases = [parentDefaultOid, commitOid(tag.parentTarget)].filter((base) => base !== null);
    for (const base of bases) {
      const inParent = await reach(rest, parent, base, oid);
      if (inParent === true) return null;
      if (inParent !== false) return `tag ${tag.name} ${COMPARE_FAILED}: ${inParent.failed}`;
    }
  }
  return `tag ${tag.name} points elsewhere in the parent, and the parent was not shown to have its commit`;
}

interface MovedTag {
  name: string;
  target: RefTarget;
  parentTarget: RefTarget;
}

const tagRef = (name: string) => `refs/tags/${name}`;

/** The tags the parent does not have, and those it has at another object. */
function sortTags(
  tags: readonly ForkTag[],
  refs: ReadonlyMap<string, RefTarget | null>,
): { missing: string[]; moved: MovedTag[] } {
  const missing: string[] = [];
  const moved: MovedTag[] = [];
  for (const { name, target } of tags) {
    const parentTarget = refs.get(tagRef(name));
    if (target && parentTarget) {
      if (target.oid !== parentTarget.oid) moved.push({ name, target, parentTarget });
    } else {
      missing.push(name);
    }
  }
  return { missing, moved };
}

/** Why the fork's tags must stay: tags the parent lacks or moved off a commit it no longer has, or tags that could not be read (#2129). */
async function tagReasonsFor(gql: CountingGraphQL, rest: CompareAPI, fork: ForkFacts): Promise<string[]> {
  const { parent } = fork;
  if (parent === null) return [`its tags ${COMPARE_FAILED}`];
  const tags = await forkTags(gql, fork.repo);
  if (tags === null) return ['not all of its tags could be read'];
  const names = tags.map((tag) => tagRef(tag.name));
  const refs = await parentRefs(gql, parent, names);
  if (refs === null) return [`its tags ${COMPARE_FAILED}`];
  const { missing, moved } = sortTags(tags, refs);
  if (missing.length > 0) {
    const shown = missing.slice(0, 5).join(', ');
    const more = missing.length > 5 ? ` and ${missing.length - 5} more` : '';
    return [`${missing.length} tag(s) the parent does not have: ${shown}${more}`];
  }
  for (const tag of moved) {
    const reason = await movedTagReason(rest, parent, fork.parentDefaultOid, tag);
    // One such tag keeps the fork; the rest stay uncompared.
    if (reason !== null) return [reason];
  }
  return [];
}

/**
 * One branch compared with the parent. A tip older than the fork got no PR
 * lookup, so it gets one when the parent lacks it: an upstream branch that
 * was squash-merged and deleted is done, not lost.
 */
async function checkBranch(
  gql: CountingGraphQL,
  rest: CompareAPI,
  fork: ForkFacts,
  branch: ForkBranch,
  login: string,
): Promise<ForkBranch> {
  const parentCheck = await compareWithParent(gql, rest, fork, branch);
  if (parentCheck.inParent || isPRLookupNeeded(branch, fork, login)) return { ...branch, parentCheck };
  // Without an answer the branch stays unfinished, so the fork is kept.
  const prs = await lookupBranchPRs((query, variables) => gql.queryOrNull(query, variables), [{ fork, branch }]);
  return { ...branch, parentCheck, latePRs: prs.get(branchKey(fork.repo, branch.name)) };
}

/** `fork` with its tags and every branch that {@link isParentCheckNeeded} compared with the parent. */
export async function withParentChecks(
  gql: CountingGraphQL,
  rest: CompareAPI,
  fork: ForkFacts,
  ctx: PruneContext,
): Promise<ForkFacts> {
  const branches: ForkBranch[] = [];
  for (const branch of fork.branches) {
    const checked = isParentCheckNeeded(branch, fork, ctx)
      ? await checkBranch(gql, rest, fork, branch, ctx.login)
      : branch;
    branches.push(checked);
    // One branch the parent lacks and no PR finished keeps the fork; the rest, and the tags, stay unchecked.
    if (checked.parentCheck?.inParent === false && isParentCheckNeeded(checked, fork, ctx)) {
      return { ...fork, branches: [...branches, ...fork.branches.slice(branches.length)] };
    }
  }
  return { ...fork, branches, tagReasons: await tagReasonsFor(gql, rest, fork) };
}

/** Only "not checked yet" reasons: the next lookup can still decide the fork. */
function isOnlyUnchecked(verdict: ForkVerdict): boolean {
  return verdict.reasons.every((reason) => UNCHECKED.has(reason));
}

type Lookup = [reason: string, lookup: (fork: ForkFacts) => Promise<ForkFacts>];

/** Run each lookup in turn while it can still decide the fork; stop at one that could not finish. */
async function settle(fork: ForkFacts, ctx: PruneContext, lookups: readonly Lookup[]): Promise<ForkVerdict> {
  let facts = fork;
  let verdict = evaluateFork(facts, ctx);
  for (const [reason, lookup] of lookups) {
    if (isOnlyUnchecked(verdict) && verdict.reasons.includes(reason)) {
      facts = await lookup(facts);
      verdict = evaluateFork(facts, ctx);
      // A lookup that could not finish keeps the fork; the next one would decide nothing.
      if (verdict.reasons.includes(reason)) return verdict;
    }
  }
  return verdict;
}

/**
 * Verdicts for `forks`. Open PRs by other accounts are read branch by branch,
 * then branches and tags are compared with the parent, each only for a fork
 * whose remaining reasons are that they were not read; the fork is evaluated
 * again after each: every branch of every fork that could be pruned is
 * checked, without a lookup per branch of every fork.
 */
export async function evaluateAll(
  gql: CountingGraphQL,
  rest: CompareAPI,
  forks: readonly ForkFacts[],
  ctx: PruneContext,
): Promise<ForkVerdict[]> {
  const lookups: Lookup[] = [
    [UNCHECKED_OPEN_PRS, (fork) => withOpenPRCounts(gql, fork)],
    [UNCHECKED_PARENT, (fork) => withParentChecks(gql, rest, fork, ctx)],
  ];
  const verdicts: ForkVerdict[] = [];
  for (const fork of forks) {
    const verdict = await settle(fork, ctx, lookups);
    // A fork kept for another reason needs no lookup; the unchecked notes would only be noise next to it.
    const isKeptOtherwise = !isOnlyUnchecked(verdict);
    verdicts.push(
      isKeptOtherwise ? { ...verdict, reasons: verdict.reasons.filter((r) => !UNCHECKED.has(r)) } : verdict,
    );
  }
  return verdicts;
}
