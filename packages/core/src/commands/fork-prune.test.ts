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
  referencedRepos,
  runForkPrune,
} from './fork-prune.js';

const LOGIN = 'me';

function state(overrides: { keepForks?: string[]; activeIssues?: unknown[] } = {}) {
  return {
    config: { keepForks: overrides.keepForks ?? [] },
    activeIssues: overrides.activeIssues ?? [],
    workClaims: [],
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
    expect(out.error).toBe('stopped at me/done2: HTTP 500');
    expect(octokit.repos.delete).toHaveBeenCalledTimes(2);
    expect(cachedForkPruneLine()).toMatch(/^🍴 2 forks prunable/);
  });

  it('stops at a delete answered 404 while the fork can still be read (#2196)', async () => {
    const w = world({ deleteStatus: 404 });
    const reviewed = await digest(w);
    use(w);
    const out = await runForkPrune({ apply: true, expect: reviewed });
    expect(out.deleted).toEqual([]);
    expect(out.error).toBe('stopped at me/done: HTTP 404');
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
      'stopped at me/done: the delete failed (Server Error) and so did the check whether the fork is gone ' +
        '(API rate limit exceeded); it may be deleted',
    );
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
