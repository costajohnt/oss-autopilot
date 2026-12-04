/**
 * An in-memory GitHub for fork-prune tests (#1912): answers the GraphQL
 * queries `core/fork-prune.ts` sends and the REST calls apply makes, and
 * records every delete. Test-only (src/test-lib is not built).
 */
import { vi } from 'vitest';

export interface FakeBranch {
  name: string;
  /** Tip author login; null for an author with no linked account. */
  author: string | null;
  committedAt?: string;
  /** States of PRs whose head is this branch. */
  prs?: string[];
  /** The tip commit was merged through a PR. */
  tipMerged?: boolean;
}

export interface FakeFork {
  repo: string;
  parent: string | null;
  isFork?: boolean;
  createdAt?: string;
  openPRsToFork?: number;
  branches: FakeBranch[];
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
  /** Status a delete fails with. */
  deleteStatus?: number;
  /** Called before each GraphQL answer, so a test can change the world between listing and delete. */
  onQuery?: (query: string, world: FakeWorld) => void;
}

const FORK_CREATED = '2026-01-01T00:00:00Z';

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
    nodes: slice.map((b) => ({
      name: b.name,
      target: {
        committedDate: b.committedAt ?? '2025-06-01T00:00:00Z',
        author: { user: b.author ? { login: b.author } : null },
      },
    })),
    pageInfo,
  };
}

function repoNode(fork: FakeFork) {
  return {
    nameWithOwner: fork.repo,
    isFork: fork.isFork ?? true,
    createdAt: fork.createdAt ?? FORK_CREATED,
    parent: fork.parent ? { nameWithOwner: fork.parent } : null,
    pullRequests: { totalCount: fork.openPRsToFork ?? 0 },
    refs: refs(fork, null),
  };
}

function find(world: FakeWorld, owner: unknown, name: unknown): FakeFork | undefined {
  return world.forks.find((f) => f.repo.toLowerCase() === `${String(owner)}/${String(name)}`.toLowerCase());
}

function branchPRs(world: FakeWorld, vars: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; vars[`o${i}`] !== undefined; i++) {
    const branch = find(world, vars[`o${i}`], vars[`n${i}`])?.branches.find(
      (b) => `refs/heads/${b.name}` === vars[`r${i}`],
    );
    out[`b${i}`] = {
      ref: branch && {
        associatedPullRequests: { nodes: (branch.prs ?? []).map((state) => ({ state })) },
        target: { associatedPullRequests: { nodes: branch.tipMerged ? [{ state: 'MERGED' }] : [] } },
      },
    };
  }
  return out;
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
  if (query.includes('qualifiedName')) return branchPRs(world, vars);
  const fork = find(world, vars.owner, vars.name);
  if (query.startsWith('query($owner: String!, $name: String!, $after')) {
    return { repository: fork ? { refs: refs(fork, vars.after) } : null };
  }
  return { repository: fork ? repoNode(fork) : null };
}

export function fakeOctokit(world: FakeWorld) {
  const graphql = vi.fn(async (query: string, vars: Record<string, unknown> = {}) => answer(world, query, vars));
  const del = vi.fn(async ({ owner, repo }: { owner: string; repo: string }) => {
    if (world.deleteStatus) throw Object.assign(new Error('Forbidden'), { status: world.deleteStatus });
    world.forks = world.forks.filter((f) => f.repo.toLowerCase() !== `${owner}/${repo}`.toLowerCase());
    return { status: 204 };
  });
  const get = vi.fn(async ({ owner, repo }: { owner: string; repo: string }) => {
    const name = `${owner}/${repo}`;
    const override = world.restOverride?.[name];
    const fork = find(world, owner, repo);
    const isFork = override ? override.fork : (fork?.isFork ?? true);
    const hasParent = override ? override.parent : Boolean(fork?.parent);
    return {
      data: {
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
  return { graphql, request, repos: { delete: del, get } };
}
