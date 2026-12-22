/**
 * An in-memory GitHub for fork-prune tests (#1912): answers the GraphQL
 * queries `core/fork-prune.ts` sends and the REST calls apply makes, and
 * records every delete. Test-only (src/test-lib is not built).
 */
import { vi } from 'vitest';

/** A PR in the fake: base defaults to the fork's parent, head to the branch tip. */
export interface FakePR {
  state: string;
  base?: string | null;
  headOid?: string | null;
}

export interface FakeBranch {
  name: string;
  /** Tip author login; null for an author with no linked account. */
  author: string | null;
  /** Tip committer login; defaults to the author. */
  committer?: string | null;
  committedAt?: string;
  /** Tip commit oid; defaults to `<name>-tip`. */
  oid?: string;
  /** PRs whose head is this branch: a bare state means a PR to the parent at the current tip. */
  prs?: Array<string | FakePR>;
  /** PRs the tip commit belongs to; `tipMerged` is a MERGED one into the parent. */
  tipPRs?: FakePR[];
  tipMerged?: boolean;
  /** Commits the tip has that the parent's default branch lacks; default 0 (the parent has it). */
  aheadOfParent?: number;
  /** The parent's branch of the same name: true when it contains the tip, false when it does not; no such branch by default. */
  inParentSameName?: boolean;
  /** Status the compare of this tip fails with. */
  compareStatus?: number;
}

export interface FakeTag {
  name: string;
  /** The parent has a tag of this name; default true. */
  inParent?: boolean;
  /** The commit an annotated tag points at; default `<name>-commit`, null for a tag of something else. */
  commit?: string | null;
  /** The parent's tag of this name is at this commit instead (the parent moved it). */
  parentCommit?: string;
  /** What in the parent contains the fork's tag commit: its default branch, or its current tag commit. */
  reachableFrom?: 'default' | 'tag';
  /** Status the compare of the tag's commit fails with. */
  compareStatus?: number;
}

export interface FakeFork {
  repo: string;
  parent: string | null;
  /** The parent repository's own parent. */
  grandparent?: string;
  isFork?: boolean;
  createdAt?: string;
  openPRsToFork?: number;
  /** Closed, unmerged PRs whose base is the fork. */
  finishedPRsToFork?: number;
  branches: FakeBranch[];
  /** Pages of branches after the first fail as a missing repository. */
  brokenRefs?: boolean;
  /** The open-PR lookup fails as a missing repository. */
  brokenOpenPRLookup?: boolean;
  /** The parent's default branch; default `main`, null for none. */
  parentDefaultBranch?: string | null;
  releases?: number;
  tags?: FakeTag[];
  /** The fork's tag listing fails as a missing repository. */
  brokenTags?: boolean;
}

export interface FakeWorld {
  login: string;
  forks: FakeFork[];
  /** `owner/name` of the head repository of each open PR the user has. */
  openPRHeads: string[];
  /** The `X-OAuth-Scopes` header GET /user returns; undefined for no header. */
  scopes?: string;
  /** What a REST read of the repo says right before a delete, when it differs from `forks`. */
  restOverride?: Record<string, { fork: boolean; parent: boolean; owner?: string }>;
  /** Status every delete fails with. */
  deleteStatus?: number;
  /** Status the delete of one repo fails with. */
  deleteFailures?: Record<string, number>;
  /** The message a failed delete carries; default `HTTP <status>`. */
  deleteMessage?: string;
  /** Called before each GraphQL answer, so a test can change the world between listing and delete. */
  onQuery?: (query: string, world: FakeWorld) => void;
  /** Lowercase stored name to the name GitHub uses now (a renamed or transferred repository). */
  renames?: Record<string, string>;
  /** Lowercase names a REST read finds no repository for. */
  missingRepos?: string[];
  /** Lowercase name to the error a REST read of it fails with. */
  readFailures?: Record<string, { status: number; message?: string }>;
  /** Lowercase name to its parent and source, for a repository outside `forks` that is itself a fork. */
  forkOf?: Record<string, { parent: string; source: string }>;
}

const FORK_CREATED = '2026-01-01T00:00:00Z';

const tipOf = (b: FakeBranch) => b.oid ?? `${b.name}-tip`;

function prsOf(b: FakeBranch, fork: FakeFork): Required<FakePR>[] {
  return (b.prs ?? []).map((pr) => {
    const fact = typeof pr === 'string' ? { state: pr } : pr;
    return {
      state: fact.state,
      base: fact.base === undefined ? fork.parent : fact.base,
      headOid: fact.headOid === undefined ? tipOf(b) : fact.headOid,
    };
  });
}

function prNode(pr: FakePR) {
  return {
    state: pr.state,
    headRefOid: pr.headOid ?? null,
    baseRepository: pr.base ? { nameWithOwner: pr.base } : null,
  };
}

function page<T>(
  items: T[],
  size: number,
  after: unknown,
): { slice: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } {
  const start = typeof after === 'string' ? Number(after) : 0;
  const end = start + size;
  return { slice: items.slice(start, end), pageInfo: { hasNextPage: end < items.length, endCursor: String(end) } };
}

function refs(fork: FakeFork, after: unknown) {
  const { slice, pageInfo } = page(fork.branches, 100, after);
  return {
    totalCount: fork.branches.length,
    nodes: slice.map((b) => {
      const committer = b.committer === undefined ? b.author : b.committer;
      return {
        name: b.name,
        target: {
          oid: tipOf(b),
          committedDate: b.committedAt ?? '2025-06-01T00:00:00Z',
          author: { user: b.author ? { login: b.author } : null },
          committer: { user: committer ? { login: committer } : null },
        },
      };
    }),
    pageInfo,
  };
}

function repoNode(fork: FakeFork) {
  return {
    nameWithOwner: fork.repo,
    isFork: fork.isFork ?? true,
    createdAt: fork.createdAt ?? FORK_CREATED,
    parent: fork.parent
      ? {
          nameWithOwner: fork.parent,
          defaultBranchRef: defaultBranchRef(fork),
          parent: fork.grandparent ? { nameWithOwner: fork.grandparent } : null,
        }
      : null,
    pullRequests: { totalCount: fork.openPRsToFork ?? 0 },
    finishedPullRequests: { totalCount: fork.finishedPRsToFork ?? 0 },
    releases: { totalCount: fork.releases ?? 0 },
    refs: refs(fork, null),
  };
}

/** The commit the parent's branch `name` is at. */
const parentOid = (name: string) => `${name}@parent`;

function defaultBranchRef(fork: FakeFork): { name: string; target: { oid: string } } | null {
  const name = fork.parentDefaultBranch === undefined ? 'main' : fork.parentDefaultBranch;
  return name === null ? null : { name, target: { oid: parentOid(name) } };
}

const tagCommit = (tag: FakeTag) => (tag.commit === undefined ? `${tag.name}-commit` : tag.commit);

/** An annotated tag's target: the tag object, then the commit it points at (or a tree). */
function tagTarget(oid: string, commit: string | null) {
  const target = commit === null ? { __typename: 'Tree', oid: `${oid}-tree` } : { __typename: 'Commit', oid: commit };
  return { __typename: 'Tag', oid, target };
}

/** What Octokit does with a repository GitHub cannot resolve: it throws, with the null data attached. */
function missingRepository(): Error {
  const message = 'Could not resolve to a Repository with the name given.';
  return Object.assign(new Error(`Request failed due to following response errors:\n - ${message}`), {
    errors: [{ type: 'NOT_FOUND', path: ['repository'], message }],
    data: { repository: null },
  });
}

/** A page of the fork's tags. */
function forkTags(fork: FakeFork | undefined, after: unknown): unknown {
  if (!fork || fork.brokenTags) throw missingRepository();
  const { slice, pageInfo } = page(fork.tags ?? [], 100, after);
  const nodes = slice.map((t) => ({ name: t.name, target: tagTarget(`${t.name}-tag`, tagCommit(t)) }));
  return { repository: { refs: { pageInfo, nodes } } };
}

/** The parent's ref by qualified name, or null when it has none. */
function parentRef(fork: FakeFork, qualifiedName: string): unknown {
  const tag = fork.tags?.find((t) => `refs/tags/${t.name}` === qualifiedName);
  if (tag) {
    if (tag.inParent === false) return null;
    if (tag.parentCommit === undefined) return { target: tagTarget(`${tag.name}-tag`, tagCommit(tag)) };
    return { target: tagTarget(`${tag.name}-moved-tag`, tag.parentCommit) };
  }
  const branch = fork.branches.find((b) => `refs/heads/${b.name}` === qualifiedName);
  const isDefault = qualifiedName === `refs/heads/${defaultBranchRef(fork)?.name}`;
  if (!branch || (!isDefault && branch.inParentSameName === undefined)) return null;
  return { target: { __typename: 'Commit', oid: parentOid(branch.name) } };
}

/** The parent's refs `t0`, `t1`, ... by qualified name. */
function parentRefs(world: FakeWorld, vars: Record<string, unknown>): unknown {
  const parent = `${String(vars.owner)}/${String(vars.name)}`.toLowerCase();
  const fork = world.forks.find((f) => f.parent?.toLowerCase() === parent);
  if (!fork) throw missingRepository();
  const repository: Record<string, unknown> = {};
  for (let i = 0; vars[`t${i}`] !== undefined; i++) repository[`t${i}`] = parentRef(fork, String(vars[`t${i}`]));
  return { repository };
}

function httpError(status: number, message = `HTTP ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

function compareAnswer(aheadBy: number) {
  return { data: { status: aheadBy === 0 ? 'behind' : 'diverged', ahead_by: aheadBy } };
}

/** The compare of a fork tag's commit with a parent commit. */
function compareTag(fork: FakeFork, tag: FakeTag, base: string) {
  if (tag.compareStatus) throw httpError(tag.compareStatus);
  const containing = tag.reachableFrom === 'tag' ? tag.parentCommit : defaultBranchRef(fork)?.target.oid;
  const isContained = tag.reachableFrom !== undefined && base === containing;
  return compareAnswer(isContained ? 0 : 1);
}

/**
 * The REST compare in the parent. Like GitHub, a base that is a hex object id
 * or ends in `-<n>-g<sha>` is read as that commit, whatever branch has the
 * name, and it resolves even when only the fork has it (shared storage).
 */
function compare(world: FakeWorld, owner: string, repo: string, basehead: string) {
  const [base, head] = basehead.split('...', 2);
  const parent = `${owner}/${repo}`.toLowerCase();
  const forks = world.forks.filter((f) => f.parent?.toLowerCase() === parent);
  for (const fork of forks) {
    const tag = fork.tags?.find((t) => tagCommit(t) === head);
    if (tag) return compareTag(fork, tag, base);
    const branch = fork.branches.find((b) => tipOf(b) === head);
    if (branch) return compareBranch(fork, branch, base, head);
  }
  throw httpError(404, 'Not Found');
}

function compareBranch(fork: FakeFork, branch: FakeBranch, base: string, head: string) {
  if (branch.compareStatus) throw httpError(branch.compareStatus);
  const sha = /^(?:.+-\d+-g)?([\da-f]{4,40})$/.exec(base)?.[1];
  if (sha !== undefined && head.startsWith(sha)) return { data: { status: 'identical', ahead_by: 0 } };
  const isAt = (name: string | undefined) => name !== undefined && [name, parentOid(name)].includes(base);
  if (isAt(defaultBranchRef(fork)?.name)) return compareAnswer(branch.aheadOfParent ?? 0);
  if (branch.inParentSameName === undefined || !isAt(branch.name)) throw httpError(404, 'Not Found');
  return compareAnswer(branch.inParentSameName ? 0 : 1);
}

/** The parent's refs by name, and the fork's tag pages. */
function refAnswer(world: FakeWorld, query: string, vars: Record<string, unknown>): unknown {
  if (query.includes('ref(qualifiedName: $t')) return parentRefs(world, vars);
  if (query.includes('refs/tags/')) return forkTags(find(world, vars.owner, vars.name), vars.after);
  return undefined;
}

function find(world: FakeWorld, owner: unknown, name: unknown): FakeFork | undefined {
  return world.forks.find((f) => f.repo.toLowerCase() === `${String(owner)}/${String(name)}`.toLowerCase());
}

function branchPRs(world: FakeWorld, vars: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; vars[`o${i}`] !== undefined; i++) {
    const fork = find(world, vars[`o${i}`], vars[`n${i}`]);
    if (!fork) throw missingRepository();
    const branch = fork.branches.find((b) => `refs/heads/${b.name}` === vars[`r${i}`]);
    const tipPRs = [...(branch?.tipPRs ?? []), ...(branch?.tipMerged ? [{ state: 'MERGED', base: fork.parent }] : [])];
    out[`b${i}`] = {
      ref: branch && {
        associatedPullRequests: { nodes: prsOf(branch, fork).map((pr) => prNode(pr)) },
        target: { associatedPullRequests: { nodes: tipPRs.map((pr) => prNode(pr)) } },
      },
    };
  }
  return out;
}

/** A page of branches with their count of open PRs, as the open-PR lookup reads them. */
function openPRRefs(fork: FakeFork | undefined, after: unknown): unknown {
  if (!fork || fork.brokenOpenPRLookup) throw missingRepository();
  const { slice, pageInfo } = page(fork.branches, 25, after);
  const nodes = slice.map((b) => ({
    name: b.name,
    associatedPullRequests: { totalCount: prsOf(b, fork).filter((pr) => pr.state === 'OPEN').length },
  }));
  return { repository: { refs: { nodes, pageInfo } } };
}

function answer(world: FakeWorld, query: string, vars: Record<string, unknown>): unknown {
  world.onQuery?.(query, world);
  if (query.includes('repositories(isFork')) {
    const { slice, pageInfo } = page(world.forks, 25, vars.after);
    return { viewer: { login: world.login, repositories: { pageInfo, nodes: slice.map((f) => repoNode(f)) } } };
  }
  if (query.includes('pullRequests(states: OPEN, first: 100')) {
    const { slice, pageInfo } = page(world.openPRHeads, 100, vars.after);
    return {
      viewer: {
        login: world.login,
        pullRequests: { pageInfo, nodes: slice.map((h) => ({ headRepository: { nameWithOwner: h } })) },
      },
    };
  }
  const refsFound = refAnswer(world, query, vars);
  if (refsFound !== undefined) return refsFound;
  if (query.includes('qualifiedName')) return branchPRs(world, vars);
  const fork = find(world, vars.owner, vars.name);
  if (query.includes('associatedPullRequests(states: OPEN, first: 1)')) return openPRRefs(fork, vars.after);
  if (query.startsWith('query($owner: String!, $name: String!, $after')) {
    if (!fork || fork.brokenRefs) throw missingRepository();
    return { repository: { refs: refs(fork, vars.after) } };
  }
  if (!fork) throw missingRepository();
  return { repository: repoNode(fork) };
}

/** Fail a REST read of `name` the way the world says it fails. */
function throwIfUnreadable(world: FakeWorld, name: string, initialForks: ReadonlySet<string>): void {
  // Deleted since. A repository that never was one of the forks, such as a parent, can be read.
  const isDeleted = initialForks.has(name) && world.forks.every((f) => f.repo.toLowerCase() !== name);
  if (isDeleted) throw httpError(404, 'Not Found');
  if (world.missingRepos?.includes(name)) throw httpError(404, 'Not Found');
  const failure = world.readFailures?.[name];
  if (failure) throw httpError(failure.status, failure.message);
}

function lineageOf(world: FakeWorld, name: string, fork: FakeFork | undefined) {
  const parent = fork?.parent ?? null;
  return world.forkOf?.[name] ?? { parent, source: parent };
}

export function fakeOctokit(world: FakeWorld) {
  const initialForks = new Set(world.forks.map((f) => f.repo.toLowerCase()));
  const graphql = vi.fn(async (query: string, vars: Record<string, unknown> = {}) => answer(world, query, vars));
  const del = vi.fn(async ({ owner, repo }: { owner: string; repo: string }) => {
    const status = world.deleteFailures?.[`${owner}/${repo}`] ?? world.deleteStatus;
    if (status) throw httpError(status, world.deleteMessage);
    world.forks = world.forks.filter((f) => f.repo.toLowerCase() !== `${owner}/${repo}`.toLowerCase());
    return { status: 204 };
  });
  const get = vi.fn(async ({ owner, repo }: { owner: string; repo: string }) => {
    const name = `${owner}/${repo}`;
    throwIfUnreadable(world, name.toLowerCase(), initialForks);
    const override = world.restOverride?.[name];
    const fork = find(world, owner, repo);
    const isFork = override ? override.fork : (fork?.isFork ?? true);
    const { parent, source } = lineageOf(world, name.toLowerCase(), fork);
    const hasParent = override ? override.parent : parent !== null;
    return {
      data: {
        full_name: world.renames?.[name.toLowerCase()] ?? name,
        fork: isFork,
        parent: hasParent ? { full_name: parent ?? 'x/y' } : undefined,
        source: hasParent ? { full_name: source ?? 'x/y' } : undefined,
        owner: { login: override?.owner ?? owner },
      },
    };
  });
  const request = vi.fn(async () => ({
    headers: world.scopes === undefined ? {} : { 'x-oauth-scopes': world.scopes },
    data: { login: world.login },
  }));
  const compareCommitsWithBasehead = vi.fn(
    async ({ owner, repo, basehead }: { owner: string; repo: string; basehead: string }) =>
      compare(world, owner, repo, basehead),
  );
  return { graphql, request, repos: { delete: del, get, compareCommitsWithBasehead } };
}
