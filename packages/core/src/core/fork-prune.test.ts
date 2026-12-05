import { describe, expect, it } from 'vitest';
import {
  CountingGraphQL,
  evaluateAll,
  evaluateFork,
  fetchBranchPRs,
  fetchForks,
  fetchOpenPRHeadRepos,
  isOwnTip,
  type BranchPRs,
  type ForkBranch,
  type ForkFacts,
  type PruneContext,
} from './fork-prune.js';
import { fakeOctokit, type FakeWorld } from '../test-lib/fake-fork-github.js';

const LOGIN = 'me';

function branch(name: string, overrides: Partial<ForkBranch> = {}): ForkBranch {
  return {
    name,
    tipOid: `${name}-tip`,
    tipAuthorLogin: 'maintainer',
    tipCommitterLogin: 'maintainer',
    tipCommittedAt: '2025-12-01T00:00:00Z',
    openPRs: 0,
    ...overrides,
  };
}

const FORK: ForkFacts = {
  repo: 'me/proj',
  parent: 'up/proj',
  isFork: true,
  createdAt: '2026-01-01T00:00:00Z',
  openPRsToFork: 0,
  branchCount: 1,
  branches: [branch('main')],
  hasAllBranches: true,
};

const CTX: PruneContext = {
  login: LOGIN,
  openPRHeadRepos: new Set(),
  referencedRepos: new Set(),
  keepForks: new Set(),
  branchPRs: new Map(),
};

/** FORK with one more branch, `fix`, whose tip is the user's. */
function withOwnBranch(overrides: Partial<ForkBranch> = {}): ForkFacts {
  return { ...FORK, branches: [...FORK.branches, branch('fix', { tipAuthorLogin: 'Me', ...overrides })] };
}

/** PR facts for FORK's `fix` branch. */
function prsForFix(prs: BranchPRs): Map<string, BranchPRs> {
  return new Map([['me/proj#fix', prs]]);
}

const toParent = (state: string, headOid: string | null) => ({ baseRepo: 'up/proj', state, headOid });

function at(author: string | null, committer: string | null, date: string): ForkBranch {
  return branch('b', { tipAuthorLogin: author, tipCommitterLogin: committer, tipCommittedAt: date });
}

describe('evaluateFork: the five keep conditions (#1912)', () => {
  it('prunes a fork that meets none of them', () => {
    expect(evaluateFork(FORK, CTX)).toMatchObject({ verdict: 'PRUNE', reasons: [] });
  });

  it('1. keeps a fork that is the head of one of your open PRs', () => {
    const verdict = evaluateFork(FORK, { ...CTX, openPRHeadRepos: new Set(['me/proj']) });
    expect(verdict).toMatchObject({ verdict: 'KEEP', hasOpenPRFromFork: true });
    expect(verdict.reasons).toEqual(['an open PR has this fork as its head']);
  });

  it('1. keeps a fork with an open PR by another account on a branch whose tip is not yours', () => {
    const fork = { ...FORK, branches: [branch('main'), branch('their-fix', { openPRs: 1 })] };
    expect(evaluateFork(fork, CTX).reasons).toEqual(['branch their-fix is the head of an open PR (any account)']);
  });

  it('1. keeps a fork whose branch has a closed PR and a new open one ([CLOSED, OPEN])', () => {
    const fork = withOwnBranch({ openPRs: 1 });
    const prs = prsForFix({ prs: [toParent('CLOSED', 'fix-tip'), toParent('OPEN', 'fix-tip')], tipPRs: [] });
    expect(evaluateFork(fork, { ...CTX, branchPRs: prs }).reasons).toEqual([
      'branch fix is the head of an open PR (any account)',
    ]);
  });

  it('2. keeps a fork an open PR targets', () => {
    expect(evaluateFork({ ...FORK, openPRsToFork: 2 }, CTX).reasons).toEqual(['2 open PR(s) target this fork']);
  });

  it('3. keeps a branch of your commits that no PR finished', () => {
    expect(evaluateFork(withOwnBranch(), CTX).reasons).toEqual(['branch fix holds your commits that no PR finished']);
  });

  it('3. prunes when a merged or closed PR into the parent had exactly this tip', () => {
    for (const state of ['MERGED', 'CLOSED']) {
      const prs = prsForFix({ prs: [toParent(state, 'fix-tip')], tipPRs: [] });
      expect(evaluateFork(withOwnBranch(), { ...CTX, branchPRs: prs }).verdict).toBe('PRUNE');
    }
  });

  it('3. prunes when the tip commit was merged into the parent (squash)', () => {
    const prs = prsForFix({ prs: [], tipPRs: [{ state: 'MERGED', baseRepo: 'UP/Proj', headOid: null }] });
    expect(evaluateFork(withOwnBranch(), { ...CTX, branchPRs: prs }).verdict).toBe('PRUNE');
  });

  it('3. keeps a patch set merged inside the fork itself', () => {
    const inFork = { state: 'MERGED', baseRepo: 'Me/Proj', headOid: 'fix-tip' };
    const fork = withOwnBranch();
    const feature = prsForFix({ prs: [inFork], tipPRs: [{ ...inFork, headOid: null }] });
    expect(evaluateFork(fork, { ...CTX, branchPRs: feature }).verdict).toBe('KEEP');
  });

  it('3. keeps a branch pushed to after its PR was merged or closed', () => {
    for (const state of ['MERGED', 'CLOSED']) {
      const prs = prsForFix({ prs: [toParent(state, 'older-tip')], tipPRs: [] });
      expect(evaluateFork(withOwnBranch(), { ...CTX, branchPRs: prs }).verdict).toBe('KEEP');
    }
  });

  it('3. keeps a reused branch name whose old PR merged at another commit', () => {
    const prs = prsForFix({ prs: [toParent('MERGED', 'first-patch-1-tip')], tipPRs: [] });
    const fork = withOwnBranch({ tipOid: 'second-patch-1-tip' });
    expect(evaluateFork(fork, { ...CTX, branchPRs: prs }).reasons).toEqual([
      'branch fix holds your commits that no PR finished',
    ]);
  });

  it('3. counts an unknown base repository or head commit as not finished', () => {
    const prs = prsForFix({
      prs: [
        { state: 'MERGED', baseRepo: null, headOid: 'fix-tip' },
        { state: 'CLOSED', baseRepo: 'up/proj', headOid: null },
      ],
      tipPRs: [{ state: 'MERGED', baseRepo: null, headOid: null }],
    });
    expect(evaluateFork(withOwnBranch(), { ...CTX, branchPRs: prs }).verdict).toBe('KEEP');
  });

  it('4. keeps a fork local state refers to, by the fork or its parent', () => {
    expect(evaluateFork(FORK, { ...CTX, referencedRepos: new Set(['up/proj']) }).verdict).toBe('KEEP');
    expect(evaluateFork(FORK, { ...CTX, referencedRepos: new Set(['me/proj']) }).verdict).toBe('KEEP');
  });

  it('5. keeps a fork on keepForks, by the fork or its parent', () => {
    expect(evaluateFork(FORK, { ...CTX, keepForks: new Set(['me/proj']) }).reasons).toEqual(['on keepForks']);
    expect(evaluateFork(FORK, { ...CTX, keepForks: new Set(['up/proj']) }).verdict).toBe('KEEP');
  });

  it("keeps a fork where someone else's PR was merged into the fork itself (#1912 review)", () => {
    const merged = branch('main', {
      tipAuthorLogin: 'alice',
      tipCommitterLogin: 'web-flow',
      tipCommittedAt: '2026-03-01T00:00:00Z',
    });
    const fork = { ...FORK, branches: [merged] };
    const intoFork = new Map([
      ['me/proj#main', { prs: [], tipPRs: [{ state: 'MERGED', baseRepo: 'Me/Proj', headOid: null }] }],
    ]);
    expect(evaluateFork(fork, { ...CTX, branchPRs: intoFork }).reasons).toEqual([
      'branch main holds work merged into this fork',
    ]);
    // The same tip with no PR merged into the fork: prunable as before.
    expect(evaluateFork(fork, CTX).verdict).toBe('PRUNE');
    const intoParent = new Map([
      ['me/proj#main', { prs: [], tipPRs: [{ state: 'MERGED', baseRepo: 'up/proj', headOid: null }] }],
    ]);
    expect(evaluateFork(fork, { ...CTX, branchPRs: intoParent }).verdict).toBe('PRUNE');
  });

  it('keeps a fork whose branches were not checked for open PRs yet', () => {
    const fork = { ...FORK, branches: [branch('main', { openPRs: null })] };
    expect(evaluateFork(fork, CTX).reasons).toEqual(['its branches were not checked for open PRs']);
  });

  it('keeps a repository that is not a fork, one whose parent is gone, and one with unread branches', () => {
    expect(evaluateFork({ ...FORK, isFork: false }, CTX).reasons).toEqual(['not a fork']);
    expect(evaluateFork({ ...FORK, parent: null }, CTX).reasons).toEqual(['its parent repository is gone or hidden']);
    expect(evaluateFork({ ...FORK, hasAllBranches: false }, CTX).reasons).toEqual([
      'not all of its branches could be read',
    ]);
  });
});

describe('isOwnTip', () => {
  it('matches the author or the committer, case-insensitively, and an unlinked identity only after the fork was created', () => {
    const late = '2026-06-01T00:00:00Z';
    const early = '2025-06-01T00:00:00Z';
    expect(isOwnTip(at('ME', 'other', early), FORK, LOGIN)).toBe(true);
    // A cherry-pick or `git am`: someone else's authorship, your commit.
    expect(isOwnTip(at('other', 'Me', early), FORK, LOGIN)).toBe(true);
    expect(isOwnTip(at('other', 'other', late), FORK, LOGIN)).toBe(false);
    expect(isOwnTip(at(null, 'other', late), FORK, LOGIN)).toBe(true);
    expect(isOwnTip(at('other', null, late), FORK, LOGIN)).toBe(true);
    expect(isOwnTip(at(null, null, early), FORK, LOGIN)).toBe(false);
  });
});

/** One big fork whose only own branch is on the twelfth page of branches, and 30 small ones. */
function world(): FakeWorld {
  const inherited = Array.from({ length: 1150 }, (_, i) => ({ name: `upstream-${i}`, author: 'maintainer' }));
  return {
    login: LOGIN,
    openPRHeads: [],
    forks: [
      { repo: 'me/big', parent: 'up/big', branches: [...inherited, { name: 'my-fix', author: LOGIN }] },
      ...Array.from({ length: 30 }, (_, i) => ({ repo: `me/small-${i}`, parent: `up/small-${i}`, branches: [] })),
    ],
  };
}

/** One fork with one inherited branch, plus `extra` on the fork. */
function oneFork(extra: Partial<FakeWorld['forks'][number]>): FakeWorld {
  return {
    login: LOGIN,
    openPRHeads: [],
    forks: [{ repo: 'me/proj', parent: 'up/proj', branches: [{ name: 'main', author: 'maintainer' }], ...extra }],
  };
}

describe('the GraphQL reads', () => {
  it('reads every fork and every branch page, and keeps a fork whose only own branch is on a later page', async () => {
    const octokit = fakeOctokit(world());
    const gql = new CountingGraphQL(octokit.graphql as never);
    const { login, forks } = await fetchForks(gql);
    expect(login).toBe(LOGIN);
    expect(forks).toHaveLength(31);
    const big = forks.find((f) => f.repo === 'me/big') as ForkFacts;
    expect(big.branches).toHaveLength(1151);
    expect(big.hasAllBranches).toBe(true);
    const ctx = { ...CTX, branchPRs: await fetchBranchPRs(gql, forks, login) };
    expect(evaluateFork(big, ctx).reasons).toContain('branch my-fix holds your commits that no PR finished');
    // Two pages of forks plus eleven more pages of the big fork's branches, then one PR lookup.
    expect(gql.requests).toBe(14);
  });

  it('marks the branch list partial when a later page cannot be read', async () => {
    const w = world();
    w.forks[0].brokenRefs = true;
    const { forks } = await fetchForks(new CountingGraphQL(fakeOctokit(w).graphql as never));
    expect(forks[0]).toMatchObject({ repo: 'me/big', hasAllBranches: false });
    expect(forks[0].branches).toHaveLength(100);
  });

  it('reads the base repository and head commit of each PR, and the PRs of the tip commit', async () => {
    const w: FakeWorld = {
      login: LOGIN,
      openPRHeads: [],
      forks: [
        {
          repo: 'me/proj',
          parent: 'up/proj',
          branches: [{ name: 'fix', author: LOGIN, prs: ['CLOSED'], tipMerged: true }],
        },
      ],
    };
    const gql = new CountingGraphQL(fakeOctokit(w).graphql as never);
    const { forks } = await fetchForks(gql);
    const prs = await fetchBranchPRs(gql, forks, LOGIN);
    expect(prs.get('me/proj#fix')).toEqual({
      prs: [{ state: 'CLOSED', baseRepo: 'up/proj', headOid: 'fix-tip' }],
      tipPRs: [{ state: 'MERGED', baseRepo: 'up/proj', headOid: null }],
    });
  });

  it('checks open PRs branch by branch only for forks nothing else keeps, then decides', async () => {
    const w: FakeWorld = {
      login: LOGIN,
      openPRHeads: [],
      forks: [
        { repo: 'me/clean', parent: 'up/clean', branches: [{ name: 'main', author: 'maintainer' }] },
        {
          repo: 'me/theirs',
          parent: 'up/theirs',
          branches: [
            ...Array.from({ length: 30 }, (_, i) => ({ name: `b-${i}`, author: 'maintainer' })),
            { name: 'shared', author: 'maintainer', prs: [{ state: 'OPEN' }] },
          ],
        },
        { repo: 'me/mine', parent: 'up/mine', branches: [{ name: 'wip', author: LOGIN }] },
      ],
    };
    const gql = new CountingGraphQL(fakeOctokit(w).graphql as never);
    const { login, forks } = await fetchForks(gql);
    const verdicts = await evaluateAll(gql, forks, { ...CTX, branchPRs: await fetchBranchPRs(gql, forks, login) });
    expect(verdicts.map((v) => [v.repo, v.reasons])).toEqual([
      ['me/clean', []],
      ['me/theirs', ['branch shared is the head of an open PR (any account)']],
      ['me/mine', ['branch wip holds your commits that no PR finished']],
    ]);
    // One fork page, one own-branch PR lookup, then 1 + 2 open-PR pages for the two forks nothing else kept.
    expect(gql.requests).toBe(5);
  });

  it('looks up PRs for a tip committed after the fork was created, never for an older inherited one', async () => {
    const w: FakeWorld = {
      login: LOGIN,
      openPRHeads: [],
      forks: [
        {
          repo: 'me/proj',
          parent: 'up/proj',
          branches: [
            { name: 'old', author: 'maintainer', committedAt: '2025-06-01T00:00:00Z' },
            { name: 'main', author: 'alice', committer: 'web-flow', committedAt: '2026-03-01T00:00:00Z' },
          ],
        },
      ],
    };
    const octokit = fakeOctokit(w);
    const gql = new CountingGraphQL(octokit.graphql as never);
    const { forks } = await fetchForks(gql);
    const prs = await fetchBranchPRs(gql, forks, LOGIN);
    expect(prs.size).toBe(1);
    expect(prs.has('me/proj#main')).toBe(true);
    const lookup = octokit.graphql.mock.calls.find(([query]) => query.includes('qualifiedName'));
    expect(lookup?.[1]).toEqual({ o0: 'me', n0: 'proj', r0: 'refs/heads/main' });
  });

  it('keeps a fork whose open-PR lookup finds no repository, or a branch created since the listing', async () => {
    for (const w of [oneFork({ brokenOpenPRLookup: true }), oneFork({})]) {
      w.onQuery = (query, current) => {
        if (query.includes('associatedPullRequests(states: OPEN, first: 1)') && !current.forks[0].brokenOpenPRLookup) {
          current.forks[0].branches.push({ name: 'new', author: 'other', prs: [{ state: 'OPEN' }] });
        }
      };
      const gql = new CountingGraphQL(fakeOctokit(w).graphql as never);
      const { forks } = await fetchForks(gql);
      const [verdict] = await evaluateAll(gql, forks, CTX);
      expect(verdict.reasons).toEqual(['its branches were not checked for open PRs']);
    }
  });

  it('collects the head repositories of every open PR', async () => {
    const heads = Array.from({ length: 150 }, (_, i) => `Me/repo-${i}`);
    const gql = new CountingGraphQL(fakeOctokit({ login: LOGIN, forks: [], openPRHeads: heads }).graphql as never);
    const repos = await fetchOpenPRHeadRepos(gql);
    expect(repos.size).toBe(150);
    expect(repos.has('me/repo-149')).toBe(true);
  });
});
