import * as fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeOctokit, type FakeWorld } from '../test-lib/fake-fork-github.js';

const { mockGetOctokit, mockGetState, mockReload, mockRecovery, mockGist, mockRefresh, mockStaleness } = vi.hoisted(
  () => ({
    mockGetOctokit: vi.fn(),
    mockGetState: vi.fn(),
    mockReload: vi.fn(),
    mockRecovery: vi.fn(),
    mockGist: vi.fn(),
    mockRefresh: vi.fn(),
    mockStaleness: vi.fn(),
  }),
);

vi.mock('../core/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/index.js')>()),
  getOctokit: mockGetOctokit,
  requireGitHubToken: () => 'ghp_test',
  getStateManager: () => ({
    getState: mockGetState,
    isMissingLocalCopy: () => false,
    reloadIfChanged: mockReload,
    getLoadRecovery: mockRecovery,
    isGistMode: mockGist,
    refreshFromGist: mockRefresh,
    getStateStaleness: mockStaleness,
  }),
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

/** State with one claimed issue in `repo`. */
const claimed = (repo: string) => ({
  activeIssues: [{ url: `https://github.com/${repo}/issues/1`, status: 'claimed' }],
});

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
  mockReload.mockReset().mockReturnValue(false);
  mockRecovery.mockReset().mockReturnValue(null);
  mockGist.mockReset().mockReturnValue(false);
  mockRefresh.mockReset().mockResolvedValue(false);
  mockStaleness.mockReset().mockReturnValue(null);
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

  it.each([
    ['blocked for legal reasons', { status: 451 }],
    [
      'refused by an organization policy',
      { status: 403, message: 'Resource protected by organization SAML enforcement' },
    ],
  ])('finishes the scan when a stored repository is %s (review)', async (_name, failure) => {
    use(world({ readFailures: { 'blocked/repo': failure } }));
    mockGetState.mockReturnValue(state({ keepForks: ['blocked/repo'], ...claimed('blocked/repo') }));
    const out = await runForkPrune();
    expect(out.unresolvedReferences).toEqual(['blocked/repo']);
    expect(out.unresolvedKeepForks).toEqual(['blocked/repo']);
    expect(out.prunable).toBe(1);
  });

  it.each([
    ['401', { status: 401 }],
    ['429', { status: 429 }],
    ['a rate-limit 403', { status: 403, message: 'You have exceeded a secondary rate limit' }],
    ['500', { status: 500 }],
  ])('still stops the scan when reading a stored repository fails with %s', async (_name, failure) => {
    use(world({ readFailures: { 'some/repo': failure } }));
    mockGetState.mockReturnValue(state(claimed('some/repo')));
    await expect(runForkPrune()).rejects.toMatchObject({ status: failure.status });
  });

  it('protects the parent and the source of a stored repository that is itself a fork (review)', async () => {
    for (const overrides of [{ keepForks: ['mid/stream'] }, claimed('mid/stream')]) {
      for (const lineage of [
        { parent: 'Up/Done', source: 'root/x' },
        { parent: 'other/x', source: 'Up/Done' },
      ]) {
        use(world({ forkOf: { 'mid/stream': lineage } }));
        mockGetState.mockReturnValue(state(overrides));
        const out = await runForkPrune();
        expect(out.prunable).toBe(0);
      }
    }
  });

  it('keeps a fork named like a repository of local state that is gone: it may be its former parent (review)', async () => {
    use(world({ missingRepos: ['former/done'] }));
    mockGetState.mockReturnValue(state(claimed('former/Done')));
    const out = await runForkPrune();
    expect(out.unresolvedReferences).toEqual(['former/done']);
    expect(out.forks.find((f) => f.repo === 'me/done')?.reasons).toEqual([
      'local state refers to a repository of the same name that GitHub did not return',
    ]);
  });

  it('keeps a fork that a closed or merged PR targets, and says where closed-PR commits remain (review)', async () => {
    const w = world();
    w.forks[1].finishedPRsToFork = 2;
    use(w);
    const out = await runForkPrune();
    expect(out.forks.find((f) => f.repo === 'me/done')?.reasons).toEqual([
      '2 closed or merged PR(s) target this fork: their commits may exist only in its pull request refs',
    ]);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printForkPrune(out);
    expect(log).toHaveBeenCalledWith(
      'A branch whose pull request into another repository was closed without merging counts as finished: its commits then remain only in that pull request, on the repository it targeted. A fork that is itself the target of a closed, unmerged pull request is kept.',
    );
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
    // The token listed its scopes, delete_repo among them: the scope is not what is missing.
    expect(out.error).not.toContain(SCOPE_COMMAND);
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

describe('fork-prune --apply when a delete fails (#2196)', () => {
  it('stops at a delete answered 404 while the fork can still be read (#2196)', async () => {
    const w = world({ deleteStatus: 404 });
    const reviewed = await digest(w);
    use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.deleted).toEqual([]);
    expect(out.error).toBe('stopped at me/done: HTTP 404: HTTP 404');
  });

  it('says the fork may be deleted when the check after a failed delete fails too (#2196)', async () => {
    const w = world();
    const reviewed = await digest(w);
    const octokit = use(w);
    octokit.repos.delete.mockImplementation(async () => {
      octokit.repos.get.mockRejectedValue(Object.assign(new Error('API rate limit exceeded'), { status: 403 }));
      throw Object.assign(new Error('Server Error'), { status: 502 });
    });
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.deleted).toEqual([]);
    expect(out.error).toBe(
      'stopped at me/done: the delete failed (HTTP 502: Server Error) and so did the check whether the fork is gone ' +
        '(HTTP 403: API rate limit exceeded); it may be deleted',
    );
  });
});

describe('fork-prune --apply re-checks (review)', () => {
  it('gives no scope hint for a rate limit when the token lists no scopes', async () => {
    const w = world({
      scopes: undefined,
      deleteStatus: 403,
      deleteMessage: 'You have exceeded a secondary rate limit',
    });
    const reviewed = await digest(w);
    use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.error).toBe('stopped at me/done: HTTP 403: You have exceeded a secondary rate limit');
  });

  it('re-checks against local state changed on disk since the scan (review)', async () => {
    const w = world();
    const reviewed = await digest(w);
    mockReload.mockImplementation(() => {
      mockGetState.mockReturnValue(state({ keepForks: ['up/done'] }));
      return true;
    });
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.skipped).toEqual([{ repo: 'me/done', reasons: ['on keepForks'] }]);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('re-checks against the Gist in Gist mode, and stops when it could not be refreshed (review)', async () => {
    const w = world();
    const reviewed = await digest(w);
    mockGist.mockReturnValue(true);
    mockRefresh.mockImplementation(async () => {
      mockGetState.mockReturnValue(state({ keepForks: ['up/done'] }));
      return true;
    });
    const octokit = use(w);
    const kept = await runForkPrune({ apply: true, expect: reviewed });
    expect(kept.skipped).toEqual([{ repo: 'me/done', reasons: ['on keepForks'] }]);

    mockGetState.mockReturnValue(state());
    mockRefresh.mockReset().mockResolvedValue(false);
    mockStaleness.mockReturnValue({ source: 'cache', reason: 'HTTP 502' });
    const stopped = await runForkPrune({ apply: true, expect: reviewed });
    expect(stopped.error).toContain('local state could not be refreshed (HTTP 502)');
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('gives no apply command after a dry run that had to recover local state (review)', async () => {
    use(world());
    mockRecovery.mockReturnValue({ source: 'backup', rejectedPath: null, reason: 'invalid JSON' });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runForkPrune();
    expect(out.prunable).toBe(1);
    expect(out.applyCommand).toBeUndefined();
    expect(err.mock.calls.flat().join(' ')).toContain('No apply command is given');
  });

  it('stops when local state had to be recovered: its keepForks and claims may be missing (review)', async () => {
    const w = world();
    const reviewed = await digest(w);
    mockRecovery.mockReturnValue({ source: 'backup', rejectedPath: null, reason: 'invalid JSON' });
    const octokit = use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.error).toContain('invalid JSON');
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('refuses while a keepForks entry cannot be read for legal reasons (review)', async () => {
    const w = world({ readFailures: { 'blocked/repo': { status: 451 } } });
    mockGetState.mockReturnValue(state({ keepForks: ['blocked/repo'] }));
    const reviewed = await digest(w);
    const octokit = use(w);
    await expect(runForkPrune({ apply: true, expect: reviewed })).rejects.toThrow(/keepForks names a repository/);
    expect(octokit.repos.delete).not.toHaveBeenCalled();
  });

  it('says a fork deleted since the scan no longer exists, and goes on', async () => {
    const w = world();
    const reviewed = await digest(w);
    w.onQuery = (query, current) => {
      if (query.startsWith('query($owner: String!, $name: String!) {')) {
        current.forks = current.forks.filter((f) => f.repo !== 'me/done');
      }
    };
    use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.skipped).toEqual([{ repo: 'me/done', reasons: ['no longer exists'] }]);
    expect(out.error).toBeUndefined();
  });
});
