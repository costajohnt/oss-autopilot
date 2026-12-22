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
  /** The parent's branch of the same name contains the tip (the compare's second base). */
  inParentSameName?: boolean;
  /** Status the compare of this tip fails with. */
  compareStatus?: number;
}

export interface FakeTag {
  name: string;
  /** The parent has the tag at the same object; default true. */
  inParent?: boolean;
}

export interface FakeFork {
  repo: string;
  parent: string | null;
  isFork?: boolean;
  createdAt?: string;
  openPRsToFork?: number;
  branches: FakeBranch[];
  /** Pages of branches after the first come back as a missing repository. */
  brokenRefs?: boolean;
  /** The open-PR lookup comes back as a missing repository. */
  brokenOpenPRLookup?: boolean;
  /** The parent's default branch; default `main`, null for none. */
  parentDefaultBranch?: string | null;
  releases?: number;
  tags?: FakeTag[];
  /** The fork's tag listing comes back as a missing repository. */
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
    parent: fork.parent ? { nameWithOwner: fork.parent, defaultBranchRef: defaultBranchRef(fork) } : null,
    pullRequests: { totalCount: fork.openPRsToFork ?? 0 },
    releases: { totalCount: fork.releases ?? 0 },
    refs: refs(fork, null),
  };
}

function defaultBranchRef(fork: FakeFork): { name: string } | null {
  const name = fork.parentDefaultBranch === undefined ? 'main' : fork.parentDefaultBranch;
  return name === null ? null : { name };
}

const tagOid = (tag: FakeTag) => `${tag.name}-tag`;

/** A page of the fork's tags. */
function forkTags(fork: FakeFork | undefined, after: unknown): unknown {
  if (!fork || fork.brokenTags) return { repository: null };
  const { slice, pageInfo } = page(fork.tags ?? [], 100, after);
  return {
    repository: { refs: { pageInfo, nodes: slice.map((t) => ({ name: t.name, target: { oid: tagOid(t) } })) } },
  };
}

/** The parent's tags `t0`, `t1`, ... by qualified name: the same object when the parent has the tag, else no ref. */
function parentTags(world: FakeWorld, vars: Record<string, unknown>): unknown {
  const parent = `${String(vars.owner)}/${String(vars.name)}`.toLowerCase();
  const fork = world.forks.find((f) => f.parent?.toLowerCase() === parent);
  if (!fork) return { repository: null };
  const repository: Record<string, unknown> = {};
  for (let i = 0; vars[`t${i}`] !== undefined; i++) {
    const tag = fork.tags?.find((t) => `refs/tags/${t.name}` === vars[`t${i}`]);
    repository[`t${i}`] = tag && tag.inParent !== false ? { target: { oid: tagOid(tag) } } : null;
  }
  return { repository };
}

function httpError(status: number, message = `HTTP ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

/** The REST compare of a parent branch with a fork's tip commit. */
function compare(world: FakeWorld, owner: string, repo: string, basehead: string) {
  const [base, head] = basehead.split('...', 2);
  const parent = `${owner}/${repo}`.toLowerCase();
  const fork = world.forks.find((f) => f.parent?.toLowerCase() === parent && f.branches.some((b) => tipOf(b) === head));
  const branch = fork?.branches.find((b) => tipOf(b) === head);
  if (!fork || !branch) throw httpError(404, 'Not Found');
  if (branch.compareStatus) throw httpError(branch.compareStatus);
  let aheadBy: number;
  if (base === defaultBranchRef(fork)?.name) aheadBy = branch.aheadOfParent ?? 0;
  else if (base === branch.name && branch.inParentSameName) aheadBy = 0;
  else throw httpError(404, 'Not Found');
  return { data: { status: aheadBy === 0 ? 'behind' : 'diverged', ahead_by: aheadBy } };
}

/** The two tag queries: the fork's tag pages, and the parent's tags by name. */
function tagAnswer(world: FakeWorld, query: string, vars: Record<string, unknown>): unknown {
  if (query.includes('ref(qualifiedName: $t')) return parentTags(world, vars);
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
    const branch = fork?.branches.find((b) => `refs/heads/${b.name}` === vars[`r${i}`]);
    const tipPRs = [...(branch?.tipPRs ?? []), ...(branch?.tipMerged ? [{ state: 'MERGED', base: fork?.parent }] : [])];
    out[`b${i}`] = {
      ref: branch &&
        fork && {
          associatedPullRequests: { nodes: prsOf(branch, fork).map((pr) => prNode(pr)) },
          target: { associatedPullRequests: { nodes: tipPRs.map((pr) => prNode(pr)) } },
        },
    };
  }
  return out;
}

/** A page of branches with their count of open PRs, as the open-PR lookup reads them. */
function openPRRefs(fork: FakeFork | undefined, after: unknown): unknown {
  if (!fork || fork.brokenOpenPRLookup) return { repository: null };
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
  const tags = tagAnswer(world, query, vars);
  if (tags !== undefined) return tags;
  if (query.includes('qualifiedName')) return branchPRs(world, vars);
  const fork = find(world, vars.owner, vars.name);
  if (query.includes('associatedPullRequests(states: OPEN, first: 1)')) return openPRRefs(fork, vars.after);
  if (query.startsWith('query($owner: String!, $name: String!, $after')) {
    return { repository: fork && !fork.brokenRefs ? { refs: refs(fork, vars.after) } : null };
  }
  return { repository: fork ? repoNode(fork) : null };
}

export function fakeOctokit(world: FakeWorld) {
  const graphql = vi.fn(async (query: string, vars: Record<string, unknown> = {}) => answer(world, query, vars));
  const del = vi.fn(async ({ owner, repo }: { owner: string; repo: string }) => {
    const status = world.deleteFailures?.[`${owner}/${repo}`] ?? world.deleteStatus;
    if (status) throw httpError(status, world.deleteMessage);
    world.forks = world.forks.filter((f) => f.repo.toLowerCase() !== `${owner}/${repo}`.toLowerCase());
    return { status: 204 };
  });
  const get = vi.fn(async ({ owner, repo }: { owner: string; repo: string }) => {
    const name = `${owner}/${repo}`;
    if (world.missingRepos?.includes(name.toLowerCase())) throw httpError(404, 'Not Found');
    const override = world.restOverride?.[name];
    const fork = find(world, owner, repo);
    const isFork = override ? override.fork : (fork?.isFork ?? true);
    const hasParent = override ? override.parent : Boolean(fork?.parent);
    return {
      data: {
        full_name: world.renames?.[name.toLowerCase()] ?? name,
        fork: isFork,
        parent: hasParent ? { full_name: fork?.parent ?? 'x/y' } : undefined,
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
