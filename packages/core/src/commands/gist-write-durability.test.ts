/**
 * Command writes that must survive another writer or a later failure, run
 * against a real StateManager and an in-memory Gist: `policy set` against a
 * concurrent blocklist change (#2178), `ledger-backfill` against a write or a
 * rate limit during its long walk, and a refused `setup` (#2159).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const api = vi.hoisted(() => ({ search: vi.fn(), graphql: vi.fn() }));
const t = {} as { gists: FakeGists; machine: TempMachine };

vi.mock('../core/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/github.js')>()),
  getOctokit: () => ({
    ...t.gists.octokit,
    graphql: api.graphql,
    search: { issuesAndPullRequests: api.search },
  }),
}));
vi.mock('../core/auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/auth.js')>()),
  requireGitHubToken: () => 'token',
}));

import { StateManager, ensureGistPersistence, getStateManager, resetStateManager } from '../core/state.js';
import type { AgentState, StoredMergedPR } from '../core/types.js';
import { runLedgerBackfill } from './ledger-backfill.js';
import { runPolicySet } from './policy.js';
import { runSetup } from './setup.js';

const THEN = '2026-06-01T00:00:00.000Z';
const GIST = 'g1';

beforeEach(async () => {
  t.gists = new FakeGists();
  t.machine = new TempMachine();
  vi.stubEnv('HOME', t.machine.home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.clearAllMocks();
  resetStateManager();
  t.gists.setState(GIST, userState(THEN, { aiPolicyBlocklist: ['one/one'] }));
  t.machine.write('gist-id', GIST);
  t.machine.write('state-cache.json', t.gists.state(GIST));
  await ensureGistPersistence('token');
});

afterEach(() => {
  resetStateManager();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.machine.remove();
});

/** Another machine changes the Gist right before this one's next push reads it. */
function otherMachine(change: (state: AgentState) => void): void {
  t.gists.beforeNextGet = () => {
    const state = t.gists.state(GIST);
    change(state);
    t.gists.setState(GIST, { ...state, lastRunAt: '2026-06-02T00:00:00.000Z' });
  };
}

describe('policy set during a change on another machine (#2178)', () => {
  it('adds its ban next to the one the other machine added', async () => {
    otherMachine((state) => {
      state.config.aiPolicyBlocklist?.push('other/machine');
    });
    const out = await runPolicySet({ repo: 'my/repo', aiPolicy: 'banned', source: 'their CONTRIBUTING' });

    expect(out.gistSyncWarning).toBeUndefined();
    expect(out.blocklistChange).toBe('added');
    expect(t.gists.state(GIST).config.aiPolicyBlocklist).toEqual(['one/one', 'other/machine', 'my/repo']);
  });

  it('records its source line once although it applies itself again before the push', async () => {
    await runPolicySet({ repo: 'my/repo', aiPolicy: 'banned', source: 'their CONTRIBUTING' });
    const record = t.gists.state(GIST).repoPolicies?.['my/repo'] as { source: unknown[] };
    expect(record.source).toEqual([{ file: 'user', quotedLine: 'their CONTRIBUTING' }]);
  });

  it('does not bring back a ban the other machine lifted', async () => {
    otherMachine((state) => {
      state.config.aiPolicyBlocklist = [];
    });
    await runPolicySet({ repo: 'my/repo', aiPolicy: 'banned' });
    expect(t.gists.state(GIST).config.aiPolicyBlocklist).toEqual(['my/repo']);
  });

  it('merges its fields over a record the other machine just changed', async () => {
    await runPolicySet({ repo: 'my/repo', aiPolicy: 'allowed', cla: 'none' });
    otherMachine((state) => {
      const record = state.repoPolicies?.['my/repo'] as { cla: string };
      record.cla = 'required';
    });
    await runPolicySet({ repo: 'my/repo', maxOpenAiPRs: 2 });
    expect(t.gists.state(GIST).repoPolicies?.['my/repo']).toMatchObject({ cla: 'required', maxOpenAiPRs: 2 });
  });
});

const item = (n: number) => ({
  html_url: `https://github.com/o/r/pull/${n}`,
  title: `PR ${n}`,
  created_at: '2026-01-01T00:00:00Z',
  closed_at: '2026-01-02T00:00:00Z',
  pull_request: { merged_at: '2026-01-02T00:00:00Z' },
});
const urls = (prs: StoredMergedPR[] | undefined) => (prs ?? []).map((pr) => pr.url);
const page = (items: unknown[]) => Promise.resolve({ data: { total_count: items.length, items } });

describe('ledger-backfill keeps what its walks found (#2159)', () => {
  it('pushes the merged rows before it reports a rate limit from the closed walk', async () => {
    api.search.mockImplementation(({ q }: { q: string }) =>
      q.includes('is:unmerged')
        ? Promise.reject(Object.assign(new Error('rate limited'), { status: 429 }))
        : page([item(1)]),
    );
    await expect(runLedgerBackfill()).rejects.toThrow('rate limited');
    expect(urls(t.gists.state(GIST).mergedPRs)).toEqual([item(1).html_url]);
  });

  it('says so in the error, which stays a rate limit, when that push fails too', async () => {
    api.search.mockImplementation(({ q }: { q: string }) => {
      if (!q.includes('is:unmerged')) return page([item(1)]);
      t.gists.failure = new Error('gist down');
      return Promise.reject(Object.assign(new Error('rate limited'), { status: 429 }));
    });
    await expect(runLedgerBackfill()).rejects.toMatchObject({
      status: 429,
      message: expect.stringMatching(/^rate limited\. Gist checkpoint .*NOT synced/),
    });
  });

  it('pushes them when every enrichment batch fails', async () => {
    api.search.mockImplementation(({ q }: { q: string }) => page(q.includes('is:unmerged') ? [] : [item(1)]));
    api.graphql.mockRejectedValue(new Error('graphql down'));
    await expect(runLedgerBackfill()).rejects.toThrow('Every GitHub batch failed');
    expect(urls(t.gists.state(GIST).mergedPRs)).toEqual([item(1).html_url]);
  });

  it('does not bring back a row another machine removed while it was fetching', async () => {
    getStateManager().addMergedPRs([{ url: item(9).html_url, title: 'gone', mergedAt: THEN }]);
    await getStateManager().checkpoint();
    api.search.mockImplementation(() => page([]));
    api.graphql.mockResolvedValue({ p0: null });
    otherMachine((state) => {
      state.mergedPRs = [];
    });
    await runLedgerBackfill();
    expect(t.gists.state(GIST).mergedPRs).toEqual([]);
  });

  it.each(['is:merged', 'is:unmerged'])('survives a write by another process during the %s walk', async (walk) => {
    resetStateManager();
    t.machine.remove();
    t.machine = new TempMachine();
    vi.stubEnv('HOME', t.machine.home);
    t.machine.write('state.json', userState(THEN, { persistence: 'local' }));
    getStateManager();
    api.search.mockImplementation(({ q }: { q: string }) => {
      const otherProcess = new StateManager();
      if (q.includes(walk)) otherProcess.updateConfig({ minStars: 7 });
      return page(q.includes('is:unmerged') ? [{ ...item(2), pull_request: { merged_at: null } }] : [item(1)]);
    });
    api.graphql.mockResolvedValue({ p0: null });
    await runLedgerBackfill();
    const saved = t.machine.readState('state.json');
    expect(urls(saved.mergedPRs)).toEqual([item(1).html_url]);
    expect(saved.closedPRs?.map((pr) => pr.url)).toEqual([item(2).html_url]);
    expect(saved.config.minStars).toBe(7);
  });
});

describe('a refused setup (#2159)', () => {
  it('leaves nothing in memory for a later command to save', async () => {
    const before = getStateManager().getState().config.maxActivePRs;
    await expect(runSetup({ set: ['maxActivePRs=5', 'minStars=-1'] })).rejects.toThrow(/minStars/);
    getStateManager().updateConfig({ languages: ['rust'] });
    expect(t.machine.readState('state-cache.json').config).toMatchObject({ maxActivePRs: before, languages: ['rust'] });
  });
});
