/**
 * Which of the user's forks can be deleted (#1912).
 *
 * A fork is prunable only when none of five keep conditions holds:
 *  1. an open PR anywhere has it as its head repository;
 *  2. an open PR targets the fork itself;
 *  3. a branch tip is the user's own commit, and neither that branch has a
 *     merged or closed PR nor the tip commit was merged through a PR
 *     (PR state, not git ancestry: squash merges leave no ancestry);
 *  4. local state references it (claimed issues, work claims, prepared
 *     overnight branches): matched on the fork or its parent;
 *  5. it, or its parent, is on `config.keepForks`.
 *
 * The dry run and `--apply` share {@link evaluateFork}, so what a dry run
 * lists is what apply would delete. Reads go through paginated GraphQL.
 */

import type { Octokit } from '@octokit/rest';

/** One branch of a fork: who wrote its tip commit and when. */
export interface ForkBranch {
  name: string;
  /** GitHub login of the tip commit's author; null when the author email is not linked to an account. */
  tipAuthorLogin: string | null;
  tipCommittedAt: string | null;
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
}

/** PR facts for one of the user's own branches. */
export interface BranchPRs {
  /** States of the PRs whose head is this branch (OPEN, CLOSED, MERGED). */
  prStates: string[];
  /** The tip commit reached the parent through a merged PR (a squash or merge commit). */
  isTipMerged: boolean;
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

/**
 * The tip is the user's own work: authored under their login, or by an
 * author with no linked account committed after the fork was created (a
 * commit made with an unlinked email cannot be told apart from the user's,
 * so it is kept rather than risked). Login only: there is no verified-email
 * lookup in this code base.
 */
export function isOwnTip(branch: ForkBranch, fork: ForkFacts, login: string): boolean {
  if (branch.tipAuthorLogin !== null) return branch.tipAuthorLogin.toLowerCase() === login.toLowerCase();
  return branch.tipCommittedAt !== null && Date.parse(branch.tipCommittedAt) > Date.parse(fork.createdAt);
}

function hasMergedOrClosedPR(prs: BranchPRs | undefined): boolean {
  return prs !== undefined && (prs.isTipMerged || prs.prStates.some((s) => s === 'MERGED' || s === 'CLOSED'));
}

function isListed(set: ReadonlySet<string>, fork: ForkFacts): boolean {
  return set.has(fork.repo.toLowerCase()) || (fork.parent !== null && set.has(fork.parent.toLowerCase()));
}

/** The verdict for one fork under the five keep conditions. Pure. */
export function evaluateFork(fork: ForkFacts, ctx: PruneContext): ForkVerdict {
  const reasons: string[] = [];
  if (!fork.isFork) reasons.push('not a fork');
  const hasOpenPRFromFork = ctx.openPRHeadRepos.has(fork.repo.toLowerCase());
  if (hasOpenPRFromFork) reasons.push('an open PR has this fork as its head');
  if (fork.openPRsToFork > 0) reasons.push(`${fork.openPRsToFork} open PR(s) target this fork`);
  const ownBranches = fork.branches
    .filter((branch) => isOwnTip(branch, fork, ctx.login))
    .map((branch) => ({ branch, prs: ctx.branchPRs.get(branchKey(fork.repo, branch.name)) }));
  for (const { branch, prs } of ownBranches) {
    if (!hasMergedOrClosedPR(prs)) reasons.push(`branch ${branch.name} holds your commits with no merged or closed PR`);
  }
  if (isListed(ctx.referencedRepos, fork))
    reasons.push('local state refers to it (claimed issue, work claim or prepared branch)');
  if (isListed(ctx.keepForks, fork)) reasons.push('on keepForks');
  return {
    repo: fork.repo,
    parent: fork.parent,
    verdict: reasons.length === 0 ? 'PRUNE' : 'KEEP',
    branchCount: fork.branchCount,
    openPRsToFork: fork.openPRsToFork,
    ownBranches: ownBranches.map(({ branch, prs }) => ({ name: branch.name, prStates: prs?.prStates ?? [] })),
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

interface RefNode {
  name: string;
  target: { committedDate?: string; author?: { user: { login: string } | null } | null } | null;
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

const REF_FIELDS = `name target { ... on Commit { committedDate author { user { login } } } }`;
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
    tipAuthorLogin: node.target?.author?.user?.login ?? null,
    tipCommittedAt: node.target?.committedDate ?? null,
  };
}

/** Every branch of the fork: the first page from `node`, the rest fetched page by page. */
async function allBranches(gql: CountingGraphQL, node: RepoNode): Promise<ForkBranch[]> {
  const branches = node.refs.nodes.map((ref) => toBranch(ref));
  let page = node.refs.pageInfo;
  while (page.hasNextPage) {
    const data = await gql.query<{ repository: { refs: RefsConnection } | null }>(MORE_REFS_QUERY, {
      ...splitName(node.nameWithOwner),
      after: page.endCursor,
    });
    if (!data.repository) break;
    branches.push(...data.repository.refs.nodes.map((ref) => toBranch(ref)));
    page = data.repository.refs.pageInfo;
  }
  return branches;
}

async function toFacts(gql: CountingGraphQL, node: RepoNode): Promise<ForkFacts> {
  return {
    repo: node.nameWithOwner,
    parent: node.parent?.nameWithOwner ?? null,
    isFork: node.isFork,
    createdAt: node.createdAt,
    openPRsToFork: node.pullRequests.totalCount,
    branchCount: node.refs.totalCount,
    branches: await allBranches(gql, node),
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

interface BranchPRNode {
  ref: {
    associatedPullRequests: { nodes: Array<{ state: string }> };
    target: { associatedPullRequests?: { nodes: Array<{ state: string }> } } | null;
  } | null;
}

/** PR facts for the user's own branches of `forks`, in aliased batches; branch names travel as variables. */
export async function fetchBranchPRs(
  gql: CountingGraphQL,
  forks: readonly ForkFacts[],
  login: string,
): Promise<Map<string, BranchPRs>> {
  const wanted = forks.flatMap((fork) =>
    fork.branches.filter((branch) => isOwnTip(branch, fork, login)).map((branch) => ({ fork, branch })),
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
        associatedPullRequests(first: 20) { nodes { state } }
        target { ... on Commit { associatedPullRequests(first: 5) { nodes { state } } } } } }`;
    });
    const data = await gql.query<Record<string, BranchPRNode | null>>(
      `query(${declarations.join(', ')}) { ${fields.join('\n')} }`,
      variables,
    );
    for (const [i, { fork, branch }] of batch.entries()) {
      const ref = data[`b${i}`]?.ref;
      if (!ref) continue;
      result.set(branchKey(fork.repo, branch.name), {
        prStates: ref.associatedPullRequests.nodes.map((pr) => pr.state),
        isTipMerged: (ref.target?.associatedPullRequests?.nodes ?? []).some((pr) => pr.state === 'MERGED'),
      });
    }
  }
  return result;
}
