/**
 * Which of the user's forks can be deleted (#1912).
 *
 * A fork is prunable only when none of five keep conditions holds:
 *  1. an open PR anywhere has it as its head repository: one of the user's
 *     open PRs, or an open PR by any account on any of its branches;
 *  2. an open PR targets the fork itself;
 *  3. a branch tip is the user's own commit (authored or committed) and the
 *     work is not done: done means a merged or closed PR into another
 *     repository whose head was exactly this tip, or the tip commit merged
 *     through a PR into another repository (PR state, not Git ancestry:
 *     squash merges leave no ancestry). A PR merged inside the fork, a
 *     branch pushed to after its PR, or a reused branch name stays kept;
 *  4. local state references it (claimed issues, work claims, prepared
 *     overnight branches): matched on the fork or its parent;
 *  5. it, or its parent, is on `config.keepForks`.
 *
 * A fork whose parent is gone, or whose branches could not all be read, is
 * kept too. The dry run and `--apply` share {@link evaluateFork}, so what a
 * dry run lists is what apply would delete. Reads go through paginated GraphQL.
 */

import type { Octokit } from '@octokit/rest';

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
}

/** What GitHub says about one fork. */
export interface ForkFacts {
  /** `owner/name` of the fork. */
  repo: string;
  /** `owner/name` of the parent; null when the parent is gone or hidden. */
  parent: string | null;
  isFork: boolean;
  createdAt: string;
  /** Open PRs whose base repository is this fork. */
  openPRsToFork: number;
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
  /** Lowercase `config.keepForks`. */
  keepForks: ReadonlySet<string>;
  /** PR facts for the user's own branches, keyed by `branchKey`. */
  branchPRs: ReadonlyMap<string, BranchPRs>;
}

export interface OwnBranch {
  name: string;
  prStates: string[];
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
 * the fork are inherited and need no lookup.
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
 * The work on an own branch is done: a merged or closed PR into another
 * repository had exactly this tip as head, or the tip commit itself was
 * merged into another repository. Anything unknown counts as not done.
 */
export function isBranchDone(branch: ForkBranch, fork: ForkFacts, prs: BranchPRs | undefined): boolean {
  if (prs === undefined) return false;
  const isElsewhere = (pr: PRFact) => pr.baseRepo !== null && !isSameRepo(pr.baseRepo, fork.repo);
  const isAtTip = (pr: PRFact) => pr.headOid !== null && pr.headOid === branch.tipOid;
  const isSubmittedTip = prs.prs.some((pr) => isFinished(pr) && isElsewhere(pr) && isAtTip(pr));
  return isSubmittedTip || prs.tipPRs.some((pr) => pr.state === 'MERGED' && isElsewhere(pr));
}

function isListed(set: ReadonlySet<string>, fork: ForkFacts): boolean {
  return set.has(fork.repo.toLowerCase()) || (fork.parent !== null && set.has(fork.parent.toLowerCase()));
}

/** The keep reason of a fork whose branches have not been checked for open PRs by other accounts yet. */
export const UNCHECKED_OPEN_PRS = 'its branches were not checked for open PRs';

/** Why the fork itself must stay: not a fork, its parent gone, or a partial branch list. */
function repoReasons(fork: ForkFacts): string[] {
  const reasons: string[] = [];
  if (!fork.isFork) reasons.push('not a fork');
  if (fork.parent === null) reasons.push('its parent repository is gone or hidden');
  if (!fork.hasAllBranches) reasons.push('not all of its branches could be read');
  if (fork.branches.some((branch) => branch.openPRs === null)) reasons.push(UNCHECKED_OPEN_PRS);
  return reasons;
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
  // Someone else's tip: kept only when a PR was merged into the fork itself.
  const mergedHere = fork.branches
    .filter((branch) => !isOwnTip(branch, fork, ctx.login))
    .filter((branch) => isMergedIntoFork(fork, ctx.branchPRs.get(branchKey(fork.repo, branch.name))))
    .map((branch) => `branch ${branch.name} holds work merged into this fork`);
  return [...open, ...unfinished, ...mergedHere];
}

/** The verdict for one fork under the five keep conditions. Pure. */
export function evaluateFork(fork: ForkFacts, ctx: PruneContext): ForkVerdict {
  const reasons = repoReasons(fork);
  const hasOpenPRFromFork = ctx.openPRHeadRepos.has(fork.repo.toLowerCase());
  if (hasOpenPRFromFork) reasons.push('an open PR has this fork as its head');
  if (fork.openPRsToFork > 0) reasons.push(`${fork.openPRsToFork} open PR(s) target this fork`);
  const ownBranches = fork.branches
    .filter((branch) => isOwnTip(branch, fork, ctx.login))
    .map((branch) => ({ branch, prs: ctx.branchPRs.get(branchKey(fork.repo, branch.name)) }));
  reasons.push(...branchReasons(fork, ownBranches, ctx));
  if (isListed(ctx.referencedRepos, fork))
    reasons.push('local state refers to it (claimed issue, work claim or prepared branch)');
  if (isListed(ctx.keepForks, fork)) reasons.push('on keepForks');
  return {
    repo: fork.repo,
    parent: fork.parent,
    verdict: reasons.length === 0 ? 'PRUNE' : 'KEEP',
    branchCount: fork.branchCount,
    openPRsToFork: fork.openPRsToFork,
    ownBranches: ownBranches.map(({ branch, prs }) => ({
      name: branch.name,
      prStates: (prs?.prs ?? []).map((pr) => pr.state),
    })),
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
  parent: { nameWithOwner: string } | null;
  pullRequests: { totalCount: number };
  refs: RefsConnection;
}

/** Forks per page: each carries its first 100 branches, so a page stays well inside GitHub's node limits. */
const FORKS_PER_PAGE = 25;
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
const REPO_FIELDS = `nameWithOwner isFork createdAt parent { nameWithOwner }
  pullRequests(states: OPEN) { totalCount }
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

/** Counts the GraphQL requests one scan makes. */
export class CountingGraphQL {
  requests = 0;
  constructor(private readonly graphql: GraphQL) {}
  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    this.requests += 1;
    return this.graphql<T>(query, variables);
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
    const data = await gql.query<{ repository: { refs: RefsConnection } | null }>(MORE_REFS_QUERY, {
      ...splitName(node.nameWithOwner),
      after: page.endCursor,
    });
    if (!data.repository) return { branches, complete: false };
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
    isFork: node.isFork,
    createdAt: node.createdAt,
    openPRsToFork: node.pullRequests.totalCount,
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
  const data = await gql.query<{ repository: RepoNode | null }>(ONE_FORK_QUERY, splitName(repo));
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
    const data = await gql.query<Record<string, BranchPRNode | null>>(
      `query(${declarations.join(', ')}) { ${fields.join('\n')} }`,
      variables,
    );
    for (const [i, { fork, branch }] of batch.entries()) {
      const ref = data[`b${i}`]?.ref;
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
    } = await gql.query(OPEN_PR_REFS_QUERY, { ...splitName(fork.repo), after });
    if (!data.repository) break;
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

/**
 * Verdicts for `forks`. Open PRs by other accounts are read branch by branch
 * only for a fork whose one remaining reason is that they were not read, then
 * it is evaluated again: every branch of every fork that could be pruned is
 * checked, without a lookup per branch of every fork.
 */
export async function evaluateAll(
  gql: CountingGraphQL,
  forks: readonly ForkFacts[],
  ctx: PruneContext,
): Promise<ForkVerdict[]> {
  const verdicts: ForkVerdict[] = [];
  for (const fork of forks) {
    const first = evaluateFork(fork, ctx);
    const isOnlyUnchecked = first.reasons.length === 1 && first.reasons[0] === UNCHECKED_OPEN_PRS;
    // A fork kept for another reason needs no lookup; the unchecked note would only be noise next to it.
    const kept = { ...first, reasons: first.reasons.filter((reason) => reason !== UNCHECKED_OPEN_PRS) };
    verdicts.push(isOnlyUnchecked ? evaluateFork(await withOpenPRCounts(gql, fork), ctx) : kept);
  }
  return verdicts;
}
