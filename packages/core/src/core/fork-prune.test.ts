import { describe, expect, it } from 'vitest';
import {
  CountingGraphQL,
  evaluateFork,
  fetchBranchPRs,
  fetchForks,
  fetchOpenPRHeadRepos,
  isOwnTip,
  type ForkFacts,
  type PruneContext,
} from './fork-prune.js';
import { fakeOctokit, type FakeWorld } from '../test-lib/fake-fork-github.js';

const LOGIN = 'me';

const FORK: ForkFacts = {
  repo: 'me/proj',
  parent: 'up/proj',
  isFork: true,
  createdAt: '2026-01-01T00:00:00Z',
  openPRsToFork: 0,
  branchCount: 1,
  branches: [{ name: 'main', tipAuthorLogin: 'maintainer', tipCommittedAt: '2025-12-01T00:00:00Z' }],
};

const CTX: PruneContext = {
  login: LOGIN,
  openPRHeadRepos: new Set(),
  referencedRepos: new Set(),
  keepForks: new Set(),
  branchPRs: new Map(),
};

describe('evaluateFork: the five keep conditions (#1912)', () => {
  it('prunes a fork that meets none of them', () => {
    expect(evaluateFork(FORK, CTX)).toMatchObject({ verdict: 'PRUNE', reasons: [] });
  });

  it('1. keeps a fork that is the head of an open PR', () => {
    const verdict = evaluateFork(FORK, { ...CTX, openPRHeadRepos: new Set(['me/proj']) });
    expect(verdict).toMatchObject({ verdict: 'KEEP', hasOpenPRFromFork: true });
    expect(verdict.reasons).toEqual(['an open PR has this fork as its head']);
  });

  it('2. keeps a fork an open PR targets', () => {
    expect(evaluateFork({ ...FORK, openPRsToFork: 2 }, CTX).reasons).toEqual(['2 open PR(s) target this fork']);
  });

  it('3. keeps a fork with a branch of your commits and no merged or closed PR', () => {
    const fork = { ...FORK, branches: [...FORK.branches, { name: 'fix', tipAuthorLogin: 'Me', tipCommittedAt: null }] };
    expect(evaluateFork(fork, CTX).reasons).toEqual(['branch fix holds your commits with no merged or closed PR']);
    const open = new Map([['me/proj#fix', { prStates: ['OPEN'], isTipMerged: false }]]);
    expect(evaluateFork(fork, { ...CTX, branchPRs: open }).verdict).toBe('KEEP');
    for (const state of ['MERGED', 'CLOSED']) {
      const done = new Map([['me/proj#fix', { prStates: [state], isTipMerged: false }]]);
      expect(evaluateFork(fork, { ...CTX, branchPRs: done }).verdict).toBe('PRUNE');
    }
    const squashed = new Map([['me/proj#fix', { prStates: [], isTipMerged: true }]]);
    expect(evaluateFork(fork, { ...CTX, branchPRs: squashed }).verdict).toBe('PRUNE');
  });

  it('4. keeps a fork local state refers to, by the fork or its parent', () => {
    expect(evaluateFork(FORK, { ...CTX, referencedRepos: new Set(['up/proj']) }).verdict).toBe('KEEP');
    expect(evaluateFork(FORK, { ...CTX, referencedRepos: new Set(['me/proj']) }).verdict).toBe('KEEP');
  });

  it('5. keeps a fork on keepForks, by the fork or its parent', () => {
    expect(evaluateFork(FORK, { ...CTX, keepForks: new Set(['me/proj']) }).reasons).toEqual(['on keepForks']);
    expect(evaluateFork(FORK, { ...CTX, keepForks: new Set(['up/proj']) }).verdict).toBe('KEEP');
  });

  it('keeps a repository that is not a fork', () => {
    expect(evaluateFork({ ...FORK, isFork: false }, CTX).reasons).toEqual(['not a fork']);
  });
});

function at(tipAuthorLogin: string | null, tipCommittedAt: string | null) {
  return { name: 'b', tipAuthorLogin, tipCommittedAt };
}

describe('isOwnTip', () => {
  it('matches the login case-insensitively, and an unlinked author only after the fork was created', () => {
    expect(isOwnTip(at('ME', null), FORK, LOGIN)).toBe(true);
    expect(isOwnTip(at('other', '2026-06-01T00:00:00Z'), FORK, LOGIN)).toBe(false);
    expect(isOwnTip(at(null, '2026-06-01T00:00:00Z'), FORK, LOGIN)).toBe(true);
    expect(isOwnTip(at(null, '2025-06-01T00:00:00Z'), FORK, LOGIN)).toBe(false);
  });
});

/** One big fork whose only own branch is on the twelfth page of branches, and 30 small ones. */
function world(): FakeWorld {
  const inherited = Array.from({ length: 1150 }, (_, i) => ({ name: `upstream-${i}`, author: 'maintainer' }));
  return {
    login: LOGIN,
    openPRHeads: [],
    forks: [
      // The only own branch sits on the twelfth page of branches.
      { repo: 'me/big', parent: 'up/big', branches: [...inherited, { name: 'my-fix', author: LOGIN }] },
      ...Array.from({ length: 30 }, (_, i) => ({ repo: `me/small-${i}`, parent: `up/small-${i}`, branches: [] })),
    ],
  };
}

describe('the GraphQL reads', () => {
  it('reads every fork and every branch page, and keeps a fork whose only own branch is on a later page', async () => {
    const octokit = fakeOctokit(world());
    const gql = new CountingGraphQL(octokit.graphql as never);
    const { login, forks } = await fetchForks(gql);
    expect(login).toBe(LOGIN);
    expect(forks).toHaveLength(31);
    const big = forks.find((f) => f.repo === 'me/big');
    expect(big?.branches).toHaveLength(1151);
    const ctx = { ...CTX, branchPRs: await fetchBranchPRs(gql, forks, login) };
    expect(evaluateFork(big!, ctx).reasons).toEqual(['branch my-fix holds your commits with no merged or closed PR']);
    // Two pages of forks plus eleven more pages of the big fork's branches, then one PR lookup.
    expect(gql.requests).toBe(14);
  });

  it('collects the head repositories of every open PR', async () => {
    const heads = Array.from({ length: 150 }, (_, i) => `Me/repo-${i}`);
    const gql = new CountingGraphQL(fakeOctokit({ login: LOGIN, forks: [], openPRHeads: heads }).graphql as never);
    const repos = await fetchOpenPRHeadRepos(gql);
    expect(repos.size).toBe(150);
    expect(repos.has('me/repo-149')).toBe(true);
  });
});
