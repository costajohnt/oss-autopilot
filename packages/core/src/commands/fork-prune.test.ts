import * as fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeOctokit, type FakeWorld } from '../test-lib/fake-fork-github.js';

const { mockGetOctokit, mockGetState } = vi.hoisted(() => ({ mockGetOctokit: vi.fn(), mockGetState: vi.fn() }));

vi.mock('../core/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/index.js')>()),
  getOctokit: mockGetOctokit,
  requireGitHubToken: () => 'ghp_test',
  getStateManager: () => ({ getState: mockGetState }),
}));

import { getDataDir } from '../core/paths.js';
import {
  FORK_PRUNE_SUMMARY_FILE,
  SCOPE_COMMAND,
  cachedForkPruneLine,
  printForkPrune,
  referencedRepos,
  runForkPrune,
} from './fork-prune.js';

const LOGIN = 'me';

function state(
  overrides: { keepForks?: string[]; activeIssues?: unknown[]; workClaims?: unknown[]; lastOvernight?: unknown } = {},
) {
  return {
    config: { keepForks: overrides.keepForks ?? [] },
    activeIssues: overrides.activeIssues ?? [],
    workClaims: overrides.workClaims ?? [],
    lastOvernight: overrides.lastOvernight,
  };
}

/** Three forks: one backing an open PR, one with nothing left, one holding an unmerged branch. */
function world(extra: Partial<FakeWorld> = {}): FakeWorld {
  return {
    login: LOGIN,
    scopes: 'repo, delete_repo',
    openPRHeads: ['me/open'],
    forks: [
      { repo: 'me/open', parent: 'up/open', branches: [{ name: 'fix', author: LOGIN, prs: ['OPEN'] }] },
      { repo: 'me/done', parent: 'up/done', branches: [{ name: 'fix', author: LOGIN, prs: ['MERGED'] }] },
      { repo: 'me/wip', parent: 'up/wip', branches: [{ name: 'idea', author: LOGIN }] },
    ],
    ...extra,
  };
}

function use(w: FakeWorld) {
  const octokit = fakeOctokit(w);
  mockGetOctokit.mockReturnValue(octokit);
  return octokit;
}

beforeEach(() => {
  mockGetState.mockReturnValue(state());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(path.join(getDataDir(), FORK_PRUNE_SUMMARY_FILE), { force: true });
});

describe('fork-prune dry run (#1912)', () => {
  it('lists none of the head forks of open PRs as prunable, and keeps unmerged work', async () => {
    const octokit = use(world());
    const out = await runForkPrune();

    expect(out.mode).toBe('dry-run');
    expect(out.forks.filter((f) => f.verdict === 'PRUNE').map((f) => f.repo)).toEqual(['me/done']);
    expect(out.forks.find((f) => f.repo === 'me/open')?.reasons).toContain('an open PR has this fork as its head');
    expect(out.forks.find((f) => f.repo === 'me/wip')?.reasons).toEqual([
      'branch idea holds your commits that no PR finished',
    ]);
    expect(out.applyCommand).toBe(`oss-autopilot fork-prune --apply --expect ${out.setDigest}`);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('honours keepForks case-insensitively', async () => {
    use(world());
    mockGetState.mockReturnValue(state({ keepForks: ['ME/Done'] }));
    const out = await runForkPrune();
    expect(out.prunable).toBe(0);
    expect(out.forks.find((f) => f.repo === 'me/done')?.reasons).toEqual(['on keepForks']);
  });

  it('keeps a fork whose parent has a claimed issue in local state', async () => {
    use(world());
    const issue = { url: 'https://github.com/up/done/issues/3', status: 'claimed' };
    mockGetState.mockReturnValue(state({ activeIssues: [issue] }));
    const out = await runForkPrune();
    expect(out.prunable).toBe(0);
    expect([...referencedRepos(state({ activeIssues: [issue] }) as never)]).toEqual(['up/done']);
  });

  it.each([
    ['a work claim', { workClaims: [{ url: 'https://github.com/up/done/issues/4' }] }],
    ['a prepared overnight branch', { lastOvernight: { prepared: [{ url: 'https://github.com/up/done/issues/5' }] } }],
  ])('keeps a fork whose parent has %s in local state (#2186)', async (_name, overrides) => {
    expect([...referencedRepos(state(overrides) as never)]).toEqual(['up/done']);
    use(world());
    mockGetState.mockReturnValue(state(overrides));
    const out = await runForkPrune();
    expect(out.prunable).toBe(0);
  });

  it('honours keepForks and claimed issues stored under a parent name from before a rename (#2129)', async () => {
    for (const overrides of [
      { keepForks: ['old-owner/old-name'] },
      { activeIssues: [{ url: 'https://github.com/old-owner/old-name/issues/1', status: 'claimed' }] },
    ]) {
      use(world({ renames: { 'old-owner/old-name': 'up/done' } }));
      mockGetState.mockReturnValue(state(overrides));
      const out = await runForkPrune();
      expect(out.prunable).toBe(0);
      expect(out.unresolvedKeepForks).toBeUndefined();
    }
  });

  it('reports names GitHub does not know, and keeps them in the match', async () => {
    use(world({ missingRepos: ['gone/repo', 'up/done'] }));
    const issue = { url: 'https://github.com/gone/repo/issues/1', status: 'claimed' };
    mockGetState.mockReturnValue(state({ keepForks: ['up/done', 'not a name'], activeIssues: [issue] }));
    const out = await runForkPrune();
    expect(out.unresolvedKeepForks).toEqual(['up/done', 'not a name']);
    expect(out.unresolvedReferences).toEqual(['gone/repo']);
    expect(out.forks.find((f) => f.repo === 'me/done')?.reasons).toEqual(['on keepForks']);
  });

  it('lists the branches of a prunable fork with their tips and why they are safe', async () => {
    use(world());
    const out = await runForkPrune();
    expect(out.forks.find((f) => f.repo === 'me/done')?.safeBranches).toEqual([
      { name: 'fix', tipOid: 'fix-tip', why: 'PR merged at this tip' },
    ]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    printForkPrune(out);
    expect(lines).toContain('      safe: fix @ fix-tip: PR merged at this tip');
  });

  it('counts forks kept by a failed compare, so the user knows to run again', async () => {
    use(
      world({
        forks: [
          { repo: 'me/x', parent: 'up/x', branches: [{ name: 'main', author: 'maintainer', compareStatus: 502 }] },
        ],
      }),
    );
    const out = await runForkPrune();
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      lines.push(line);
    });
    printForkPrune(out);
    expect(lines).toContain('1 fork(s) kept because they could not be compared with the parent; run again later');
  });

  it('caches the count for the daily digest line', async () => {
    use(world());
    await runForkPrune();
    expect(cachedForkPruneLine()).toMatch(
      /^🍴 1 fork prunable \(checked \d{4}-\d{2}-\d{2}; run fork-prune to review\)$/,
    );
    expect(cachedForkPruneLine(Date.now() + 8 * 24 * 60 * 60 * 1000)).toBeNull();
  });

  it.each([
    ['a garbage date', 'not a date'],
    ['a future date', '2999-01-01T00:00:00Z'],
  ])('ignores a cached count with %s', (_name, checkedAt) => {
    fs.writeFileSync(path.join(getDataDir(), FORK_PRUNE_SUMMARY_FILE), JSON.stringify({ prunable: 3, checkedAt }));
    expect(cachedForkPruneLine()).toBeNull();
  });
});

/** The digest a dry run of `w` prints. */
async function digest(w: FakeWorld): Promise<string> {
  use(w);
  const out = await runForkPrune();
  return out.setDigest;
}

describe('fork-prune --apply (#1912)', () => {
  it('deletes exactly the reviewed set', async () => {
    const w = world();
    const reviewed = await digest(w);
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.deleted).toEqual(['me/done']);
    expect(octokit.repos.delete).toHaveBeenCalledTimes(1);
    expect(octokit.repos.delete).toHaveBeenCalledWith({ owner: 'me', repo: 'done' });
  });

  it('exits with the refresh command and deletes nothing without the delete_repo scope', async () => {
    const w = world();
    const reviewed = await digest(w);
    const octokit = use({ ...w, scopes: 'repo, read:org' });
    await expect(runForkPrune({ apply: true, expect: reviewed })).rejects.toThrow(SCOPE_COMMAND);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('stops at a delete refused with 403 and names the refresh command', async () => {
    const w = world({ scopes: undefined, deleteStatus: 403 });
    const reviewed = await digest(w);
    use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.deleted).toEqual([]);
    expect(out.error).toContain(SCOPE_COMMAND);
  });

  it.each([
    ['a secondary rate limit', 'You have exceeded a secondary rate limit'],
    ['an organization policy', 'Organization policy forbids deleting repositories'],
  ])('reports a delete refused with 403 for %s with GitHub message (#2129)', async (_name, message) => {
    const w = world({ deleteStatus: 403, deleteMessage: message });
    const reviewed = await digest(w);
    use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.error).toContain(`stopped at me/done: HTTP 403: ${message}`);
    // The scope hint only for a refused delete that is not a rate limit.
    expect(out.error?.includes(SCOPE_COMMAND)).toBe(!message.includes('rate limit'));
  });

  it('does not blame the token scope for a 403 on a read before the delete (#2129)', async () => {
    const w = world();
    const reviewed = await digest(w);
    const octokit = use(w);
    octokit.repos.get.mockRejectedValue(Object.assign(new Error('Resource not accessible'), { status: 403 }));
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.error).toBe('stopped at me/done: HTTP 403: Resource not accessible');
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('refuses while a keepForks entry names no repository GitHub knows (#2129)', async () => {
    const w = world({ missingRepos: ['me/typo'] });
    mockGetState.mockReturnValue(state({ keepForks: ['me/typo'] }));
    const reviewed = await digest(w);
    const octokit = use(w);
    await expect(runForkPrune({ apply: true, expect: reviewed })).rejects.toThrow(/keepForks names a repository/);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('refuses when a branch of a reviewed fork moved since the dry run (#2128)', async () => {
    const w = world();
    const reviewed = await digest(w);
    const fix = w.forks.find((f) => f.repo === 'me/done')?.branches[0];
    if (fix) {
      fix.oid = 'pushed-later';
      fix.prs = [{ state: 'MERGED', headOid: 'pushed-later' }];
    }
    const octokit = use(w);
    await expect(runForkPrune({ apply: true, expect: reviewed })).rejects.toThrow(/changed since the dry run/);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('skips a fork that gained a branch the parent lacks between the scan and its delete (#2128)', async () => {
    const w = world();
    const reviewed = await digest(w);
    let listings = 0;
    w.onQuery = (query, current) => {
      if (!query.startsWith('query($owner: String!, $name: String!) {')) return;
      listings += 1;
      const done = current.forks.find((f) => f.repo === 'me/done');
      if (listings === 1 && done) done.branches.push({ name: 'agent/x', author: 'claude', aheadOfParent: 1 });
    };
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.skipped).toEqual([
      { repo: 'me/done', reasons: ['branch agent/x has commits the parent does not have'] },
    ]);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('skips a fork whose branch moved after its re-check, right before the delete (#2128 review)', async () => {
    const w = world();
    const reviewed = await digest(w);
    let listings = 0;
    w.onQuery = (query, current) => {
      if (!query.startsWith('query($owner: String!, $name: String!) {')) return;
      listings += 1;
      const fix = current.forks.find((f) => f.repo === 'me/done')?.branches[0];
      if (listings === 2 && fix) fix.oid = 'pushed-during-check';
    };
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.skipped).toEqual([{ repo: 'me/done', reasons: ['its branches changed while it was checked'] }]);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('is refused in an unattended run', async () => {
    const octokit = use(world());
    vi.stubEnv('OSS_AUTOPILOT_UNATTENDED', '1');
    await expect(runForkPrune({ apply: true, expect: 'x' })).rejects.toThrow(/unattended/);
    expect(octokit.graphql).not.toHaveBeenCalled();
  });

  it('refuses when the prunable set changed since the dry run', async () => {
    const w = world();
    const reviewed = await digest(w);
    w.forks.push({ repo: 'me/new', parent: 'up/new', branches: [] });
    const octokit = use(w);
    await expect(runForkPrune({ apply: true, expect: reviewed })).rejects.toThrow(/changed since the dry run/);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('skips a fork that gained an open PR between the scan and its delete', async () => {
    const w = world();
    const reviewed = await digest(w);
    let scans = 0;
    w.onQuery = (query, current) => {
      if (!query.includes('pullRequests(states: OPEN, first: 100')) return;
      scans += 1;
      if (scans === 2) current.openPRHeads.push('me/done');
    };
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.deleted).toEqual([]);
    expect(out.skipped).toEqual([{ repo: 'me/done', reasons: ['an open PR has this fork as its head'] }]);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('skips a fork whose branch gained an open PR by another account between the scan and its delete', async () => {
    const w = world();
    const reviewed = await digest(w);
    let lookups = 0;
    w.onQuery = (query, current) => {
      if (!query.includes('associatedPullRequests(states: OPEN, first: 1)')) return;
      lookups += 1;
      const fix = current.forks.find((f) => f.repo === 'me/done')?.branches[0];
      if (lookups === 2 && fix) fix.prs = [...(fix.prs ?? []), { state: 'OPEN' }];
    };
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.skipped).toEqual([{ repo: 'me/done', reasons: ['branch fix is the head of an open PR (any account)'] }]);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('never deletes a repository that REST says is not a fork right before the delete', async () => {
    const w = world({ restOverride: { 'me/done': { fork: false, parent: false } } });
    const reviewed = await digest(w);
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.skipped).toEqual([{ repo: 'me/done', reasons: ['not a fork when read right before the delete'] }]);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('stops at a failed delete, reports what it already deleted, and makes no further delete', async () => {
    const w = world();
    w.forks.push(
      { repo: 'me/done2', parent: 'up/done2', branches: [] },
      { repo: 'me/done3', parent: 'up/done3', branches: [] },
    );
    const reviewed = await digest(w);
    w.deleteFailures = { 'me/done2': 500 };
    const octokit = use(w);
    const printed: string[] = [];
    const out = await runForkPrune({
      apply: true,
      expect: reviewed,
      onDeleted: (repo) => {
        printed.push(repo);
      },
    });
    expect(out.deleted).toEqual(['me/done']);
    expect(printed).toEqual(['me/done']);
    expect(out.error).toBe('stopped at me/done2: HTTP 500: HTTP 500');
    expect(octokit.repos.delete).toHaveBeenCalledTimes(2);
    expect(cachedForkPruneLine()).toMatch(/^🍴 2 forks prunable/);
  });

  it('skips a fork that REST says someone else owns', async () => {
    const w = world({ restOverride: { 'me/done': { fork: true, parent: true, owner: 'someone' } } });
    const reviewed = await digest(w);
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.skipped).toEqual([{ repo: 'me/done', reasons: ['not owned by you'] }]);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('updates the cached count after an apply, so daily stops announcing deleted forks', async () => {
    const w = world();
    const reviewed = await digest(w);
    expect(cachedForkPruneLine()).not.toBeNull();
    use(w);
    await runForkPrune({ apply: true, expect: reviewed });
    expect(cachedForkPruneLine()).toBeNull();
  });

  it('needs the digest from a dry run', async () => {
    use(world());
    await expect(runForkPrune({ apply: true })).rejects.toThrow(/--expect/);
  });
});
