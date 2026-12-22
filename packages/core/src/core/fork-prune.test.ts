import { describe, expect, it, vi } from 'vitest';
import {
  CountingGraphQL,
  evaluateAll,
  evaluateFork,
  fetchBranchPRs,
  fetchForks,
  fetchOpenPRHeadRepos,
  isOwnTip,
  UNCHECKED_PARENT,
  type BranchPRs,
  type CompareAPI,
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
    parentCheck: { inParent: true },
    ...overrides,
  };
}

const FORK: ForkFacts = {
  repo: 'me/proj',
  parent: 'up/proj',
  grandparent: null,
  parentDefaultOid: 'main@parent',
  isFork: true,
  releaseCount: 0,
  tagReasons: [],
  createdAt: '2026-01-01T00:00:00Z',
  openPRsToFork: 0,
  finishedPRsToFork: 0,
  branchCount: 1,
  branches: [branch('main')],
  hasAllBranches: true,
};

const CTX: PruneContext = {
  login: LOGIN,
  openPRHeadRepos: new Set(),
  referencedRepos: new Set(),
  unresolvedRepoNames: new Set(),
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

  it('2. keeps a fork an open PR targets, from the first one (#2186)', () => {
    expect(evaluateFork({ ...FORK, openPRsToFork: 1 }, CTX).reasons).toEqual(['1 open PR(s) target this fork']);
    expect(evaluateFork({ ...FORK, openPRsToFork: 2 }, CTX).reasons).toEqual(['2 open PR(s) target this fork']);
  });

  it('2. keeps a fork with a closed or merged PR into it: its commits may live only in the pull refs', () => {
    expect(evaluateFork({ ...FORK, finishedPRsToFork: 1 }, CTX).reasons).toEqual([
      '1 closed or merged PR(s) target this fork: their commits may exist only in its pull request refs',
    ]);
  });

  it('3. keeps a branch of your commits that no PR finished', () => {
    expect(evaluateFork(withOwnBranch(), CTX).reasons).toEqual(['branch fix holds your commits that no PR finished']);
  });

  it('keeps a fork of a fork when the root repository is on keepForks or referenced', () => {
    const fork = { ...FORK, grandparent: 'Root/proj' };
    expect(evaluateFork(fork, { ...CTX, keepForks: new Set(['root/proj']) }).reasons).toEqual(['on keepForks']);
    expect(evaluateFork(fork, { ...CTX, referencedRepos: new Set(['root/proj']) }).verdict).toBe('KEEP');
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

  it('3. does not count an open or closed-unmerged PR of the tip commit as done (#2186)', () => {
    for (const state of ['OPEN', 'CLOSED']) {
      const prs = prsForFix({ prs: [], tipPRs: [{ state, baseRepo: 'up/proj', headOid: null }] });
      expect(evaluateFork(withOwnBranch(), { ...CTX, branchPRs: prs }).reasons).toEqual([
        'branch fix holds your commits that no PR finished',
      ]);
    }
  });

  it('3. does not match an unknown tip with a PR whose head commit is unknown (#2186)', () => {
    const prs = prsForFix({ prs: [toParent('CLOSED', null)], tipPRs: [] });
    expect(evaluateFork(withOwnBranch({ tipOid: null }), { ...CTX, branchPRs: prs }).reasons).toEqual([
      'branch fix holds your commits that no PR finished',
    ]);
  });

  it('4. keeps a fork local state refers to, by the fork or its parent', () => {
    expect(evaluateFork(FORK, { ...CTX, referencedRepos: new Set(['up/proj']) }).verdict).toBe('KEEP');
    expect(evaluateFork(FORK, { ...CTX, referencedRepos: new Set(['me/proj']) }).verdict).toBe('KEEP');
  });

  it('4. keeps a fork named like a repository of local state that GitHub did not return, by the fork or its parent', () => {
    const ctx = { ...CTX, unresolvedRepoNames: new Set(['proj']) };
    const reason = 'local state refers to a repository of the same name that GitHub did not return';
    expect(evaluateFork({ ...FORK, repo: 'me/Proj', parent: 'up/other' }, ctx).reasons).toEqual([reason]);
    expect(evaluateFork({ ...FORK, repo: 'me/proj-1', parent: 'up/Proj' }, ctx).reasons).toEqual([reason]);
    expect(evaluateFork({ ...FORK, repo: 'me/proj-1', parent: 'up/other' }, ctx).verdict).toBe('PRUNE');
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

  it('6. keeps a fork whose branch of someone else was not compared with the parent, or is not in it (#2128)', () => {
    const uncompared = { ...FORK, branches: [branch('main', { parentCheck: null })] };
    expect(evaluateFork(uncompared, CTX).reasons).toEqual([UNCHECKED_PARENT]);
    const missing = { inParent: false as const, reason: 'branch main has commits the parent does not have' };
    const notInParent = { ...FORK, branches: [branch('main', { parentCheck: missing })] };
    expect(evaluateFork(notInParent, CTX).reasons).toEqual(['branch main has commits the parent does not have']);
  });

  it('6. needs no parent comparison for a branch whose PR finished at this tip', () => {
    const fork = { ...FORK, branches: [branch('main', { parentCheck: null })] };
    const prs = new Map([['me/proj#main', { prs: [toParent('MERGED', 'main-tip')], tipPRs: [] }]]);
    expect(evaluateFork(fork, { ...CTX, branchPRs: prs })).toMatchObject({
      verdict: 'PRUNE',
      safeBranches: [{ name: 'main', tipOid: 'main-tip', why: 'PR merged at this tip' }],
    });
  });

  it('7. keeps a fork with a release, tags not compared yet, or a tag the parent lacks (#2129)', () => {
    expect(evaluateFork({ ...FORK, releaseCount: 2 }, CTX).reasons).toEqual(['2 release(s) published on this fork']);
    expect(evaluateFork({ ...FORK, tagReasons: null }, CTX).reasons).toEqual([UNCHECKED_PARENT]);
    const tag = '1 tag(s) the parent does not have: v1-patched';
    expect(evaluateFork({ ...FORK, tagReasons: [tag] }, CTX).reasons).toEqual([tag]);
  });

  it('lists every branch of a prunable fork with its tip and why it is safe, and none for a kept one', () => {
    const fork = withOwnBranch();
    const prs = prsForFix({ prs: [toParent('CLOSED', 'fix-tip')], tipPRs: [] });
    expect(evaluateFork(fork, { ...CTX, branchPRs: prs }).safeBranches).toEqual([
      { name: 'main', tipOid: 'main-tip', why: 'in parent' },
      { name: 'fix', tipOid: 'fix-tip', why: 'PR closed at this tip' },
    ]);
    expect(evaluateFork(fork, CTX).safeBranches).toEqual([]);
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
    const octokit = fakeOctokit(w);
    const gql = new CountingGraphQL(octokit.graphql as never);
    const { login, forks } = await fetchForks(gql);
    const ctx = { ...CTX, branchPRs: await fetchBranchPRs(gql, forks, login) };
    const verdicts = await evaluateAll(gql, octokit.repos as never, forks, ctx);
    expect(verdicts.map((v) => [v.repo, v.reasons])).toEqual([
      ['me/clean', []],
      ['me/theirs', ['branch shared is the head of an open PR (any account)']],
      ['me/mine', ['branch wip holds your commits that no PR finished']],
    ]);
    // One fork page, one own-branch PR lookup, 1 + 2 open-PR pages for the two forks nothing else kept,
    // then one tag page for the one fork still prunable.
    expect(gql.requests).toBe(6);
    // Only me/clean's branch was compared with the parent.
    expect(octokit.repos.compareCommitsWithBasehead).toHaveBeenCalledTimes(1);
    expect(octokit.repos.compareCommitsWithBasehead).toHaveBeenCalledWith({
      owner: 'up',
      repo: 'clean',
      basehead: 'main@parent...main-tip',
      per_page: 1,
    });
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
      const octokit = fakeOctokit(w);
      const gql = new CountingGraphQL(octokit.graphql as never);
      const { forks } = await fetchForks(gql);
      const [verdict] = await evaluateAll(gql, octokit.repos as never, forks, CTX);
      expect(verdict.reasons).toEqual(['its branches were not checked for open PRs', UNCHECKED_PARENT]);
      // The parent comparison decides nothing once the open-PR check could not finish.
      expect(octokit.repos.compareCommitsWithBasehead).not.toHaveBeenCalled();
    }
  });

  it('asks for closed and merged PRs into the fork, the parent default commit, and what an annotated tag points at', async () => {
    const { octokit } = await verdictOf(oneFork({ tags: [{ name: 'v1' }] }));
    const queries = octokit.graphql.mock.calls.map(([query]) => query);
    expect(queries[0]).toContain('finishedPullRequests: pullRequests(states: [CLOSED, MERGED]) { totalCount }');
    expect(queries[0]).toContain(
      'parent { nameWithOwner defaultBranchRef { target { oid } } parent { nameWithOwner } }',
    );
    const tagQueries = queries.filter((query) => query.includes('... on Tag { target { __typename oid } }'));
    expect(tagQueries).toHaveLength(2);
  });

  it('collects the head repositories of every open PR', async () => {
    const heads = Array.from({ length: 150 }, (_, i) => `Me/repo-${i}`);
    const gql = new CountingGraphQL(fakeOctokit({ login: LOGIN, forks: [], openPRHeads: heads }).graphql as never);
    const repos = await fetchOpenPRHeadRepos(gql);
    expect(repos.size).toBe(150);
    expect(repos.has('me/repo-149')).toBe(true);
  });
});

/** Verdict for the one fork of `w`, run through the whole scan. */
async function verdictOf(w: FakeWorld, rest?: CompareAPI) {
  const octokit = fakeOctokit(w);
  const gql = new CountingGraphQL(octokit.graphql as never);
  const { login, forks } = await fetchForks(gql);
  const ctx = { ...CTX, branchPRs: await fetchBranchPRs(gql, forks, login) };
  const [verdict] = await evaluateAll(gql, rest ?? (octokit.repos as never), forks, ctx);
  return { verdict, octokit };
}

describe('the parent comparison (#2128)', () => {
  // A cloud agent session pushed this branch; its commits are linked to another account, and no PR was opened.
  const agentBranch = { name: 'agent/fix', author: 'claude', committedAt: '2026-03-01T00:00:00Z' };

  it('keeps a fork whose branch by another account has commits the parent does not have', async () => {
    const { verdict } = await verdictOf(
      oneFork({
        branches: [
          { name: 'main', author: 'maintainer' },
          { ...agentBranch, aheadOfParent: 3 },
        ],
      }),
    );
    expect(verdict).toMatchObject({
      verdict: 'KEEP',
      reasons: ['branch agent/fix has commits the parent does not have'],
    });
  });

  it('keeps a fork where someone else committed on top of your unsubmitted commits', async () => {
    const onTop = { name: 'fix', author: 'reviewer', committedAt: '2026-04-01T00:00:00Z', aheadOfParent: 4 };
    const { verdict } = await verdictOf(oneFork({ branches: [onTop] }));
    expect(verdict.reasons).toEqual(['branch fix has commits the parent does not have']);
  });

  it('prunes when every tip is in the parent, and says why for each branch', async () => {
    const { verdict, octokit } = await verdictOf(
      oneFork({ branches: [{ name: 'main', author: 'maintainer' }, agentBranch] }),
    );
    expect(verdict).toMatchObject({
      verdict: 'PRUNE',
      safeBranches: [
        { name: 'main', tipOid: 'main-tip', why: 'in parent' },
        { name: 'agent/fix', tipOid: 'agent/fix-tip', why: 'in parent' },
      ],
    });
    expect(octokit.repos.compareCommitsWithBasehead).toHaveBeenCalledTimes(2);
  });

  it("falls back to the parent's branch of the same name, and keeps when that is missing too", async () => {
    const release = { name: 'release-1', author: 'maintainer', aheadOfParent: 9 };
    const kept = await verdictOf(oneFork({ branches: [release] }));
    expect(kept.verdict.reasons).toEqual(['branch release-1 has commits the parent does not have']);
    const pruned = await verdictOf(oneFork({ branches: [{ ...release, inParentSameName: true }] }));
    expect(pruned.verdict.safeBranches).toEqual([{ name: 'release-1', tipOid: 'release-1-tip', why: 'in parent' }]);
    expect(pruned.octokit.repos.compareCommitsWithBasehead.mock.calls.map(([args]) => args.basehead)).toEqual([
      'main@parent...release-1-tip',
      'release-1@parent...release-1-tip',
    ]);
  });

  it('keeps a fork whose compare fails, and stops comparing its other branches', async () => {
    const branches = [
      { name: 'a', author: 'maintainer', compareStatus: 502 },
      { name: 'b', author: 'maintainer' },
    ];
    const { verdict, octokit } = await verdictOf(oneFork({ branches }));
    expect(verdict.reasons).toEqual(['branch a could not be compared with the parent: HTTP 502: HTTP 502']);
    expect(octokit.repos.compareCommitsWithBasehead).toHaveBeenCalledTimes(1);
  });

  it('keeps a fork whose parent has no default branch to compare with', async () => {
    const { verdict, octokit } = await verdictOf(oneFork({ parentDefaultBranch: null }));
    expect(verdict.reasons).toEqual([
      'branch main could not be compared with the parent: its tip or the parent default branch is unknown',
    ]);
    expect(octokit.repos.compareCommitsWithBasehead).not.toHaveBeenCalled();
  });

  it.each([
    ['ahead with no commit counted', { status: 'ahead', ahead_by: 0 }],
    ['diverged', { status: 'diverged', ahead_by: 0 }],
    ['no ahead_by', { status: 'behind' }],
    ['a string ahead_by', { status: 'behind', ahead_by: '0' }],
    ['an empty answer', {}],
  ])('keeps a fork when the compare answer is %s', async (_name, data) => {
    const rest = { compareCommitsWithBasehead: vi.fn().mockResolvedValue({ data }) };
    const { verdict } = await verdictOf(oneFork({}), rest as never);
    expect(verdict.reasons).toEqual(['branch main has commits the parent does not have']);
  });

  it.each(['behind', 'identical'])('prunes when the compare says %s with no commit ahead', async (status) => {
    const rest = { compareCommitsWithBasehead: vi.fn().mockResolvedValue({ data: { status, ahead_by: 0 } }) };
    const { verdict } = await verdictOf(oneFork({}), rest as never);
    expect(verdict.verdict).toBe('PRUNE');
  });
});

/** A tip whose object id starts with `sha`, held by the fork only. */
const forkOnly = (name: string, sha: string) => ({
  name,
  author: 'maintainer',
  oid: sha.padEnd(40, '0'),
  aheadOfParent: 1,
});

describe('the parent comparison never takes a branch name as a base (#2128 review)', () => {
  it.each([
    ['describe-style', 'v19.0.0-3-gfe65ea9', 'fe65ea9'],
    ['hex', 'deadbeef', 'deadbeef'],
  ])('keeps a fork-only branch whose %s name GitHub reads as its own tip', async (_kind, name, sha) => {
    const { verdict, octokit } = await verdictOf(oneFork({ branches: [forkOnly(name, sha)] }));
    expect(verdict.reasons).toEqual([`branch ${name} has commits the parent does not have`]);
    // The parent has no such branch, so only its default branch was compared, by commit.
    expect(octokit.repos.compareCommitsWithBasehead.mock.calls.map(([args]) => args.basehead)).toEqual([
      `main@parent...${sha.padEnd(40, '0')}`,
    ]);
  });

  it('keeps such a branch when the parent has the name at a commit that lacks the tip', async () => {
    const tip = { ...forkOnly('v19.0.0-3-gfe65ea9', 'fe65ea9'), inParentSameName: false };
    const { verdict } = await verdictOf(oneFork({ branches: [tip] }));
    expect(verdict.reasons).toEqual(['branch v19.0.0-3-gfe65ea9 has commits the parent does not have']);
  });

  it('keeps a fork whose tip the name of the parent default branch describes', async () => {
    const branches = [forkOnly('fix', 'fe65ea9')];
    const { verdict } = await verdictOf(oneFork({ branches, parentDefaultBranch: 'v19.0.0-3-gfe65ea9' }));
    expect(verdict.reasons).toEqual(['branch fix has commits the parent does not have']);
  });

  it('prunes a hex-named branch that the parent branch of that name contains', async () => {
    const tip = { ...forkOnly('deadbeef', 'deadbeef'), inParentSameName: true };
    const { verdict } = await verdictOf(oneFork({ branches: [tip] }));
    expect(verdict.safeBranches).toMatchObject([{ name: 'deadbeef', why: 'in parent' }]);
  });

  it("keeps a fork when the parent's branch of the same name could not be read", async () => {
    const w = oneFork({ branches: [{ name: 'release-1', author: 'maintainer', aheadOfParent: 1 }] });
    w.onQuery = (query, current) => {
      if (query.includes('t0: ref(qualifiedName')) current.forks[0].parent = 'gone/proj';
    };
    const { verdict } = await verdictOf(w);
    expect(verdict.reasons).toEqual([
      'branch release-1 could not be compared with the parent: its branch of the same name could not be read',
    ]);
  });
});

const listing = 'refPrefix: "refs/tags/"';
const inParent = 't0: ref(qualifiedName';

/** The keep reasons of the fork of `w` (one tag by default) when the query containing `part` fails with `error`. */
async function failingAt(part: string, error: Error, w = oneFork({ tags: [{ name: 'v1' }] })) {
  const octokit = fakeOctokit(w);
  const answer = octokit.graphql.getMockImplementation();
  octokit.graphql.mockImplementation(async (query: string, vars?: Record<string, unknown>) => {
    if (query.includes(part)) throw error;
    return answer?.(query, vars);
  });
  const gql = new CountingGraphQL(octokit.graphql as never);
  const { forks } = await fetchForks(gql);
  const [verdict] = await evaluateAll(gql, octokit.repos as never, forks, CTX);
  return verdict.reasons;
}

describe('a tip older than the fork that the parent lacks gets its PR lookup (review)', () => {
  const inherited = { name: 'feature', author: 'maintainer', aheadOfParent: 2 };

  it.each([
    ['its commit was merged through a PR', { tipMerged: true }, 'tip commit merged through a PR'],
    ['a PR closed at this tip', { prs: ['CLOSED'] }, 'PR closed at this tip'],
  ])('prunes when %s', async (_name, prs, why) => {
    const { verdict, octokit } = await verdictOf(
      oneFork({
        branches: [
          { name: 'main', author: 'maintainer' },
          { ...inherited, ...prs },
        ],
      }),
    );
    expect(verdict.verdict).toBe('PRUNE');
    expect(verdict.safeBranches[1]).toEqual({ name: 'feature', tipOid: 'feature-tip', why });
    // Only the branch the parent lacks was looked up.
    const lookups = octokit.graphql.mock.calls.filter(([query]) => query.includes('headRefOid'));
    expect(lookups.map(([, vars]) => vars)).toEqual([{ o0: 'me', n0: 'proj', r0: 'refs/heads/feature' }]);
  });

  it.each([
    ['no PR', {}],
    ['only a PR merged into the fork itself', { prs: [{ state: 'MERGED', base: 'me/proj' }] }],
    ['only a PR at an older commit', { prs: [{ state: 'MERGED', headOid: 'older' }] }],
  ])('keeps the fork when it has %s', async (_name, prs) => {
    const { verdict } = await verdictOf(oneFork({ branches: [{ ...inherited, ...prs }] }));
    expect(verdict.verdict).toBe('KEEP');
    expect(verdict.reasons).toContain('branch feature has commits the parent does not have');
  });

  it('keeps the fork and goes on when that lookup fails, but stops at a rate limit', async () => {
    const lacking = oneFork({ branches: [inherited] });
    const badGateway = Object.assign(new Error('Bad Gateway'), { status: 502 });
    await expect(failingAt('headRefOid', badGateway, lacking)).resolves.toEqual([
      'branch feature has commits the parent does not have',
    ]);
    const limited = Object.assign(new Error('limited'), { errors: [{ type: 'RATE_LIMITED' }] });
    await expect(failingAt('headRefOid', limited, lacking)).rejects.toBe(limited);
  });
});

describe('releases and tags (#2129)', () => {
  it('keeps a fork whose tag list claims a next page with no cursor', async () => {
    const octokit = fakeOctokit(oneFork({ tags: [{ name: 'v1' }] }));
    const answer = octokit.graphql.getMockImplementation();
    octokit.graphql.mockImplementation(async (query: string, vars?: Record<string, unknown>) => {
      const data = await answer?.(query, vars);
      if (query.includes('refs/tags/')) {
        const { repository } = data as { repository: { refs: { pageInfo: object } } };
        repository.refs.pageInfo = { hasNextPage: true, endCursor: null };
      }
      return data;
    });
    const gql = new CountingGraphQL(octokit.graphql as never);
    const { forks } = await fetchForks(gql);
    const [verdict] = await evaluateAll(gql, octokit.repos as never, forks, CTX);
    expect(verdict.reasons).toEqual(['not all of its tags could be read']);
  });

  it('keeps a fork with a release', async () => {
    const { verdict } = await verdictOf(oneFork({ releases: 1 }));
    expect(verdict.reasons).toEqual(['1 release(s) published on this fork']);
  });

  it('prunes a fork whose tags are all in the parent, across pages and batches', async () => {
    const tags = Array.from({ length: 120 }, (_, i) => ({ name: `v${i}` }));
    const { verdict } = await verdictOf(oneFork({ tags }));
    expect(verdict.verdict).toBe('PRUNE');
  });

  it('keeps a fork with a tag the parent does not have, on a later page', async () => {
    const tags = Array.from({ length: 120 }, (_, i) => ({ name: `v${i}`, inParent: i !== 110 }));
    const { verdict } = await verdictOf(oneFork({ tags }));
    expect(verdict.reasons).toEqual(['1 tag(s) the parent does not have: v110']);
  });

  it('names at most five missing tags', async () => {
    const tags = Array.from({ length: 7 }, (_, i) => ({ name: `p${i}`, inParent: false }));
    const { verdict } = await verdictOf(oneFork({ tags }));
    expect(verdict.reasons).toEqual(['7 tag(s) the parent does not have: p0, p1, p2, p3, p4 and 2 more']);
  });

  it('keeps a fork whose tags could not be read', async () => {
    const { verdict } = await verdictOf(oneFork({ tags: [{ name: 'v1' }], brokenTags: true }));
    expect(verdict.reasons).toEqual(['not all of its tags could be read']);
  });

  it('keeps a fork whose parent could not be read for its tags', async () => {
    const w = oneFork({ tags: [{ name: 'v1' }] });
    w.onQuery = (query, current) => {
      if (query.includes('ref(qualifiedName: $t')) current.forks[0].parent = 'gone/proj';
    };
    const { verdict } = await verdictOf(w);
    expect(verdict.reasons).toEqual(['its tags could not be compared with the parent']);
  });

  it.each(['default', 'tag'] as const)(
    'prunes when the parent moved a tag and its %s still contains the old commit (review)',
    async (reachableFrom) => {
      const { verdict } = await verdictOf(oneFork({ tags: [{ name: 'v2', parentCommit: 'newer', reachableFrom }] }));
      expect(verdict).toMatchObject({ verdict: 'PRUNE', reasons: [] });
    },
  );

  it('keeps a fork whose tag points elsewhere in the parent, at a commit the parent does not contain', async () => {
    const elsewhere = 'tag latest points elsewhere in the parent, and the parent was not shown to have its commit';
    for (const tag of [
      { name: 'latest', parentCommit: 'newer' },
      // A tag of a tree has no commit to compare.
      { name: 'latest', parentCommit: 'newer', commit: null },
    ]) {
      const { verdict } = await verdictOf(oneFork({ tags: [{ name: 'v1' }, tag] }));
      expect(verdict.reasons).toEqual([elsewhere]);
    }
  });

  it('keeps a fork whose moved tag could not be compared', async () => {
    const tag = { name: 'v2', parentCommit: 'newer', reachableFrom: 'default' as const, compareStatus: 502 };
    const { verdict } = await verdictOf(oneFork({ tags: [tag] }));
    expect(verdict.reasons).toEqual(['tag v2 could not be compared with the parent: HTTP 502: HTTP 502']);
  });

  it.each([
    [listing, 'not all of its tags could be read'],
    [inParent, 'its tags could not be compared with the parent'],
  ])('keeps the fork and goes on when the query with %s fails (review)', async (part, reason) => {
    const error = Object.assign(new Error('Bad Gateway'), { status: 502 });
    await expect(failingAt(part, error)).resolves.toEqual([reason]);
  });

  it.each([
    ['a GraphQL rate limit', { errors: [{ type: 'RATE_LIMITED' }] }],
    ['a secondary rate limit', { status: 403 }],
    ['a refused token', { status: 401 }],
  ])('still stops the scan at %s', async (_name, fields) => {
    const error = Object.assign(new Error('rate limit exceeded'), fields);
    await expect(failingAt(listing, error)).rejects.toBe(error);
    await expect(failingAt(inParent, error)).rejects.toBe(error);
  });
});
