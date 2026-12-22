/**
 * The dashboard's Gist sync after its token was revoked and renewed with
 * `gh auth login` (#2150): real StateManager and coordinator, a fake Gist API
 * that refuses the old token. Nothing the user changed meanwhile may be lost.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const t = {} as { gists: FakeGists; machine: TempMachine; revoked: Set<string>; current: string };

vi.mock('../core/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/github.js')>()),
  getOctokit: (token: string) => {
    const { gists } = t.gists.octokit;
    const guarded = Object.entries(gists).map(([name, call]) => [
      name,
      (params: never) =>
        t.revoked.has(token)
          ? Promise.reject(Object.assign(new Error('Bad credentials'), { status: 401 }))
          : call(params),
    ]);
    return { gists: Object.fromEntries(guarded) as typeof gists };
  },
}));

import { ensureGistPersistence, getStateManager, resetStateManager } from '../core/state.js';
import { takeStateNotices } from '../core/state-notices.js';
import { makeDailyDigest, makeFetchedPR } from '../core/test-utils.js';
import { GistSyncCoordinator, type DashboardAction } from './dashboard-gist-sync.js';
import { runMove } from './move.js';

const MID = '2026-06-01T00:00:00.000Z';
const SHELVED = 'https://github.com/o/r/pull/1';
const WAITING = 'https://github.com/o/r/pull/2';

beforeEach(async () => {
  t.gists = new FakeGists();
  t.machine = new TempMachine();
  t.revoked = new Set();
  t.current = 'old';
  vi.stubEnv('HOME', t.machine.home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const openPRs = [1, 2].map((number) => makeFetchedPR({ number, repo: 'o/r' }));
  const state = { ...userState(MID, { excludeRepos: ['old/x'] }), lastDigest: makeDailyDigest({ openPRs }) };
  t.gists.setState('g1', state);
  t.machine.write('gist-id', 'g1');
  t.machine.write('state-cache.json', state);
  resetStateManager();
  await ensureGistPersistence('old');
});

afterEach(() => {
  resetStateManager();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.machine.remove();
});

const makeSync = () => new GistSyncCoordinator(() => t.current, 'test');

const moving = (prUrl: string, target: 'shelved' | 'waiting'): DashboardAction => ({
  label: `move ${prUrl} to ${target}`,
  run: async () => {
    const output = await runMove({ prUrl, target });
    return output.gistSyncWarning ?? null;
  },
});

/** The user moves a PR on the page, as the server's action handler does it. */
async function move(sync: GistSyncCoordinator, prUrl: string, target: 'shelved' | 'waiting'): Promise<void> {
  const action = moving(prUrl, target);
  sync.recordGistSyncOutcome(await sync.stateManager.runMutation(action.run), action);
}

/** `gh auth login`: the server has a token GitHub accepts again. */
function logInAgain(sync: GistSyncCoordinator): Promise<void> {
  t.current = 'new';
  return sync.adoptRenewedToken('new');
}

const remote = () => t.gists.state('g1').config;

describe('a token revoked while the dashboard runs', () => {
  it('is reported as rejected, and recovery with it stops with that reason', async () => {
    const sync = makeSync();
    t.revoked.add('old');
    await move(sync, SHELVED, 'shelved');
    expect(sync.gistBootstrapDegraded()).toBe(true);
    await sync.maybeRecoverGist();
    const banner = (sync.withPendingGistWarnings(undefined) ?? []).join('\n');
    expect(banner).toMatch(/rejected the token \(HTTP 401\)/);
    expect(banner).toMatch(/recovery FAILED permanently/);
    expect(banner).not.toMatch(/another machine/i);
  });

  it('is noticed by a pull too, with nothing to push', async () => {
    const sync = makeSync();
    t.revoked.add('old');
    expect(await sync.pullFromGist()).toBe(false);
    expect(sync.gistBootstrapDegraded()).toBe(true);
  });

  it('pushes every change made meanwhile once it is renewed', async () => {
    const sync = makeSync();
    t.revoked.add('old');
    await move(sync, SHELVED, 'shelved');
    await move(sync, WAITING, 'waiting');
    await sync.maybeRecoverGist(); // halted by the old token
    expect(remote().shelvedPRUrls).toEqual([]);

    await logInAgain(sync);
    expect(remote().shelvedPRUrls).toEqual([SHELVED]);
    expect(remote().statusOverrides).toMatchObject({ [WAITING]: { status: 'waiting_on_maintainer' } });
    expect(sync.withPendingGistWarnings(undefined)).toBeUndefined();
    expect(sync.stateManager.getGistHealth().degraded).toBeNull();
    expect(sync.stateManager.getStateStaleness()).toBeNull();
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it('applies them on top of what another machine pushed meanwhile, and names them', async () => {
    const sync = makeSync();
    t.revoked.add('old');
    await move(sync, SHELVED, 'shelved');
    await move(sync, WAITING, 'waiting');
    const theirs = t.gists.state('g1');
    theirs.config.excludeRepos.push('theirs/x');
    t.gists.setState('g1', { ...theirs, lastRunAt: '2026-07-01T00:00:00.000Z' });

    await logInAgain(sync);
    expect(remote()).toMatchObject({ excludeRepos: ['old/x', 'theirs/x'], shelvedPRUrls: [SHELVED] });
    expect(remote().statusOverrides).toMatchObject({ [WAITING]: { status: 'waiting_on_maintainer' } });
    expect(sync.stateManager).toBe(getStateManager());
    expect(sync.stateManager.getState().config.excludeRepos).toContain('theirs/x');
    const [notice, ...rest] = sync.withPendingGistWarnings(undefined) ?? [];
    expect(notice).toContain(`move ${SHELVED} to shelved; move ${WAITING} to waiting`);
    expect(rest).toEqual([]);
    expect(takeStateNotices().join('\n')).toContain(`shelved PRs: ${SHELVED}`);
  });

  it('applies an action that comes in during the recovery as well', async () => {
    const sync = makeSync();
    t.revoked.add('old');
    await move(sync, SHELVED, 'shelved');
    t.gists.setState('g1', { ...t.gists.state('g1'), lastRunAt: '2026-07-01T00:00:00.000Z' });
    const late = { ...moving(WAITING, 'waiting'), label: 'late move' };
    // The first read is the push's, the second the bootstrap's.
    t.gists.beforeNextGet = () => {
      t.gists.beforeNextGet = () => sync.recordGistSyncOutcome('not synced', late);
    };
    await logInAgain(sync);
    expect(remote().shelvedPRUrls).toEqual([SHELVED]);
    expect(remote().statusOverrides).toHaveProperty([WAITING]);
    expect((sync.withPendingGistWarnings(undefined) ?? []).join('\n')).toContain('late move');
  });

  it('names the change when an ordinary conflict drops it', async () => {
    const sync = makeSync();
    t.gists.failure = Object.assign(new Error('down'), { status: 500 });
    await move(sync, WAITING, 'waiting');
    t.gists.failure = null;
    t.gists.setState('g1', { ...t.gists.state('g1'), lastRunAt: '2026-07-01T00:00:00.000Z' });
    await sync.flushPendingGistSync();
    expect(await sync.pullFromGist({})).toBe(true);
    expect((sync.withPendingGistWarnings(undefined) ?? []).join('\n')).toMatch(
      /1 change\(s\) were still un-pushed \(move \S+ to waiting\)/,
    );
  });

  it('pulls what other machines pushed when there is nothing of its own', async () => {
    const sync = makeSync();
    t.revoked.add('old');
    await sync.pullFromGist();
    const theirs = t.gists.state('g1');
    theirs.config.excludeRepos.push('theirs/x');
    t.gists.setState('g1', theirs);
    await logInAgain(sync);
    expect(sync.stateManager.getState().config.excludeRepos).toEqual(['old/x', 'theirs/x']);
    expect(sync.gistBootstrapDegraded()).toBe(false);
  });

  it('keeps the changes and their warnings when the new token is refused as well', async () => {
    const sync = makeSync();
    t.revoked = new Set(['old', 'new']);
    await move(sync, SHELVED, 'shelved');
    await logInAgain(sync);
    expect((sync.withPendingGistWarnings(undefined) ?? []).join('\n')).toMatch(/NOT synced yet/);
    expect(sync.stateManager.isPRShelved(SHELVED)).toBe(true);

    t.revoked.clear();
    await logInAgain(sync);
    expect(remote().shelvedPRUrls).toEqual([SHELVED]);
  });

  it('gives a server that never reached the Gist its first bootstrap with it', async () => {
    resetStateManager();
    t.gists.failure = Object.assign(new Error('down'), { status: 503 });
    expect(await ensureGistPersistence('old')).toBe('degraded');
    t.gists.failure = null;
    const sync = makeSync();
    await logInAgain(sync);
    expect(sync.gistBootstrapDegraded()).toBe(false);
    expect(sync.stateManager.getState().gistId).toBe('g1');
  });
});
