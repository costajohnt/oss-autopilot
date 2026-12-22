/**
 * Which copy of the state survives when several processes or machines meet:
 * a join, an unlink, a deleted Gist or a failed push while another one writes.
 * Each test follows the files in a throwaway data directory.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const t = {} as { gists: FakeGists; machine: TempMachine };

vi.mock('./github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github.js')>()),
  getOctokit: () => t.gists.octokit,
}));

import { runConfig } from '../commands/config.js';
import { runStateUnlink } from '../commands/state-cmd.js';
import { ConcurrencyError, GistConcurrencyError, GistPermissionError } from './errors.js';
import { mergeLocalChoices } from './gist-adoption.js';
import { createFreshState } from './state-persistence.js';
import { StateManager, ensureGistPersistence, getStateManager, maybeCheckpoint, resetStateManager } from './state.js';
import { hasResetNotice, takeStateNotices } from './state-notices.js';
import type { AgentState } from './types.js';

const OLD = '2026-01-01T00:00:00.000Z';
const MID = '2026-06-01T00:00:00.000Z';
const NEW = '2026-12-01T00:00:00.000Z';
const FUTURE = '2099-01-01T00:00:00.000Z';

const offline = () => Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });
const httpError = (status: number) => Object.assign(new Error('refused'), { status });

/** Start a new process: no manager is loaded yet. */
function startProcess(): void {
  resetStateManager();
}

beforeEach(() => {
  t.gists = new FakeGists();
  t.machine = new TempMachine();
  vi.stubEnv('HOME', t.machine.home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  startProcess();
});

afterEach(() => {
  startProcess();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.machine.remove();
});

/** A machine linked to Gist `g1`: a cache and a saved ID, no state.json. */
function linkedMachine(config: Partial<AgentState['config']> = {}): void {
  const state = userState(MID, { excludeRepos: ['old/exclusion'], ...config });
  t.gists.setState('g1', state);
  t.machine.write('gist-id', 'g1');
  t.machine.write('state-cache.json', state);
}

/** What a process that lost the user's state leaves behind: blank, but saved last. */
function blankState(config: Partial<AgentState['config']> = {}): AgentState {
  return userState(NEW, { ...createFreshState().config, persistence: 'gist', ...config });
}

function failPushes(): void {
  t.gists.failure = offline();
  t.gists.failOnly = ['update'];
}

const excludedIn = (id: string) => t.gists.state(id).config.excludeRepos;
const localExcluded = () => t.machine.readState('state.json').config.excludeRepos;
const filesLike = (prefix: string) => fs.readdirSync(t.machine.dataDir).filter((name) => name.startsWith(prefix));

/** The healthy server of this machine, while later calls belong to other processes. */
async function startServer(): Promise<StateManager> {
  expect(await ensureGistPersistence('token')).toBe('gist');
  const server = getStateManager();
  startProcess();
  return server;
}

/** A command in its own process whose push failed: its change waits in the unsynced file. */
async function failedCommand(repo: string): Promise<void> {
  startProcess();
  failPushes();
  await ensureGistPersistence('token');
  await runConfig({ key: 'exclude-repo', value: repo });
  startProcess();
  t.gists.failure = null;
}

/** `state --unlink` in another process. */
async function unlinkElsewhere(): Promise<void> {
  startProcess();
  await ensureGistPersistence(null);
  await runStateUnlink();
  startProcess();
}

describe('joining a Gist while a server runs', () => {
  it('a server started before any state existed does not write a blank state.json', () => {
    const server = getStateManager();
    linkedMachine();
    expect(() => {
      server.updateConfig({ minStars: 7 });
    }).toThrow(/switched this machine to Gist sync/);
    expect(t.machine.has('state.json')).toBe(false);
    expect(server.reloadIfChanged()).toBe(true);
    expect(server.getState().config.excludeRepos).toEqual(['old/exclusion']);
  });

  it('a state.json saved during the join is taken in by the joining process and set aside', async () => {
    t.gists.setState('g1', userState(OLD));
    t.machine.write('state.json', userState(MID, { excludeRepos: ['before/join'] }));
    const server = new StateManager();
    t.gists.beforeNextGet = () => {
      server.updateConfig({ excludeRepos: ['before/join', 'during/join'], minStars: 7 });
    };
    await ensureGistPersistence('token');
    // Left in place, the server would go on writing it, and the next start
    // would read it as older than the cache and not merge it.
    expect(t.machine.has('state.json')).toBe(false);
    expect(t.machine.readState('state.json.pre-gist-migration').config.minStars).toBe(7);
    expect(getStateManager().getState().config.excludeRepos).toEqual(['before/join', 'during/join']);
    expect(getStateManager().hasUnpushedChanges()).toBe(true);
    expect(takeStateNotices().at(-1)).toMatch(
      /saved by another process while.*Added from it: excludeRepos: during\/join/,
    );
    expect(() => {
      server.updateConfig({ minStars: 8 });
    }).toThrow(/switched this machine to Gist sync/);

    // Held for the next sync too, in case this process exits before its next push.
    expect(t.machine.readState('state-unsynced.json').config.excludeRepos).toEqual(['before/join', 'during/join']);
    // Not as a disposable change: a dashboard that forgets its own after a failed push leaves this one.
    getStateManager().forgetUnpushedChanges();
    expect(t.machine.has('state-unsynced.json')).toBe(true);
    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toEqual(['before/join', 'during/join']);
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it('a second migration does not replace the copy the first one kept', async () => {
    t.gists.setState('g1', userState(OLD));
    t.machine.write('state.json.pre-gist-migration', 'the first copy');
    t.machine.write('state.json', userState(MID));
    await ensureGistPersistence('token');
    expect(t.machine.read('state.json.pre-gist-migration')).toBe('the first copy');
    expect(filesLike('state.json.pre-gist-migration-')).toHaveLength(1);
  });

  it('moves state.json away once a later push of the same process carried the merge', async () => {
    t.gists.setState('g1', userState(OLD));
    t.machine.write('state.json', userState(MID, { excludeRepos: ['local/entry'] }));
    failPushes();
    await ensureGistPersistence('token');
    expect(t.machine.has('state.json')).toBe(true);
    t.gists.failure = null;
    await getStateManager().checkpoint();
    expect(excludedIn('g1')).toEqual(['local/entry']);
    expect(t.machine.has('state.json')).toBe(false);
  });

  it('names the entries of a state.json that lost to a cache with a stamp in the future', async () => {
    linkedMachine();
    t.machine.write('state-cache.json', userState(FUTURE, { excludeRepos: ['old/exclusion'] }));
    t.machine.write('state.json', userState(NEW, { excludeRepos: ['newer/entry'] }));
    await ensureGistPersistence('token');
    expect(takeStateNotices()).toContainEqual(expect.stringMatching(/not added: excludeRepos: newer\/entry/));
  });
});

describe('leaving the Gist while a server runs', () => {
  it('a server that still had a merge to push does not take the new state.json away', async () => {
    t.gists.setState('g1', userState(OLD));
    t.machine.write('state.json', userState(MID, { excludeRepos: ['local/entry'] }));
    failPushes();
    await ensureGistPersistence('token');
    const server = getStateManager();
    await unlinkElsewhere();
    t.gists.failure = null;
    await server.checkpoint();
    expect(t.machine.readState('state.json').config).toMatchObject({
      persistence: 'local',
      excludeRepos: ['local/entry'],
    });
    expect(t.machine.has('gist-id')).toBe(false);
  });

  it('a healthy server follows it, so its saves are not only in the Gist', async () => {
    linkedMachine();
    const server = await startServer();
    await unlinkElsewhere();
    expect(await server.refreshFromGist()).toBe(true);
    expect(server.isGistMode()).toBe(false);
    server.updateConfig({ excludeRepos: ['from/server'] });
    expect(localExcluded()).toEqual(['from/server']);
    expect(excludedIn('g1')).toEqual(['old/exclusion']);
    expect(takeStateNotices()).toEqual([]);
  });

  it('the server takes along what it could not push before', async () => {
    linkedMachine();
    const server = await startServer();
    await unlinkElsewhere();
    failPushes();
    server.updateConfig({ excludeRepos: ['old/exclusion', 'not/pushed'] });
    expect(await server.checkpoint()).toBe(false);
    await server.refreshFromGist();
    expect(localExcluded()).toEqual(['old/exclusion', 'not/pushed']);
    expect(takeStateNotices()).toEqual([expect.stringMatching(/Added to state\.json: excludeRepos: not\/pushed/)]);
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it('the export has the offline changes when another machine writes before they are pushed', async () => {
    linkedMachine();
    await ensureGistPersistence(null);
    await runConfig({ key: 'exclude-repo', value: 'mine/offline' });
    startProcess();
    failPushes();
    await ensureGistPersistence('token');
    t.gists.failure = null;
    t.gists.beforeNextGet = () => {
      t.gists.setState('g1', userState(NEW, { excludeRepos: ['theirs/entry'], keepForks: ['their/fork'] }));
    };
    const { warning } = await runStateUnlink();

    expect(t.machine.readState('state.json').config).toMatchObject({
      excludeRepos: expect.arrayContaining(['theirs/entry', 'mine/offline']) as string[],
      keepForks: ['their/fork'],
    });
    expect(warning).not.toMatch(/could not be read/);
    expect(warning).toMatch(/un-pushed changes.*kept at \S+state-unsynced\.json\.rejected-\d+/);
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });
});

describe('a deleted Gist', () => {
  it('found again from an older machine takes this newer copy, and keeps what it held', async () => {
    linkedMachine({ minStars: 7 });
    t.gists.gists.clear();
    t.gists.setState('other', userState(OLD, { excludeRepos: ['other/entry'], minStars: 1 }));
    // The first try cannot push: the next one must still know that this copy is the newer one.
    failPushes();
    await ensureGistPersistence('token');
    expect(getStateManager().getState().config.minStars).toBe(7);
    takeStateNotices();
    t.gists.failure = null;
    startProcess();
    await ensureGistPersistence('token');

    expect(t.gists.state('other').config).toMatchObject({
      excludeRepos: ['old/exclusion', 'other/entry'],
      minStars: 7,
    });
    expect(t.machine.read('gist-id')).toBe('other');
    const keptPath = /held was kept at (\S+?)\.(?:\s|$)/.exec(takeStateNotices().join('\n'))?.[1] ?? '';
    expect(JSON.parse(fs.readFileSync(keptPath, 'utf8'))).toMatchObject({ config: { minStars: 1 } });
  });

  it('remembers the new Gist once a later push of the same process went through', async () => {
    linkedMachine();
    t.gists.gists.clear();
    t.gists.setState('other', userState(OLD));
    failPushes();
    await ensureGistPersistence('token');
    expect(t.machine.read('gist-id')).toBe('g1');
    t.gists.failure = null;
    await getStateManager().checkpoint();
    expect(t.machine.read('gist-id')).toBe('other');
  });

  it.each([
    ['checkpoint', (server: StateManager) => server.checkpoint()],
    ['refresh', (server: StateManager) => server.refreshFromGist()],
  ])('is noticed by a running server at its next %s, and replaced', async (_name, step) => {
    linkedMachine();
    await ensureGistPersistence('token');
    const server = getStateManager();
    t.gists.gists.clear();
    server.updateConfig({ excludeRepos: ['old/exclusion', 'from/server'] });
    // A checkpoint throws, a refresh says it did nothing: either way it is not a success.
    const [outcome] = await Promise.allSettled([step(server)]);
    expect(outcome).not.toEqual({ status: 'fulfilled', value: true });
    expect(server.isGistDegraded()).toBe(true);
    expect(server.needsGistBootstrap()).toBe(true);
    expect(server.getStateStaleness()?.reason).toMatch(/g1 no longer exists/);

    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(excludedIn('created-1')).toEqual(['old/exclusion', 'from/server']);
  });

  it('is noticed by a server that only reads', async () => {
    linkedMachine();
    const server = await startServer();
    t.gists.gists.clear();
    expect(await server.refreshFromGist({ force: true })).toBe(false);
    expect(server.isGistDegraded()).toBe(true);
    expect(server.getStateStaleness()?.reason).toMatch(/g1 no longer exists/);
  });

  it('reports a refused token as that, not as a conflict', async () => {
    linkedMachine();
    const server = await startServer();
    t.gists.failure = httpError(401);
    await expect(server.checkpoint()).rejects.toThrow(GistPermissionError);
    await expect(server.checkpoint()).rejects.toThrow(/HTTP 401/);
    expect(server.needsGistBootstrap()).toBe(false);
  });

  it.each([true, false])('created again by two processes at once ends in one Gist (was linked: %s)', async (linked) => {
    if (linked) linkedMachine();
    else t.machine.write('state.json', userState(MID, { excludeRepos: ['old/exclusion'] }));
    t.gists.gists.clear();
    const { create } = t.gists.octokit.gists;
    t.gists.octokit.gists.create = (params) => {
      t.gists.setState('a-moment-earlier', userState(OLD, { excludeRepos: ['other/entry'] }));
      return create(params);
    };
    await ensureGistPersistence('token');
    expect(t.machine.read('gist-id')).toBe('a-moment-earlier');
    expect(new Set(excludedIn('a-moment-earlier'))).toEqual(new Set(['other/entry', 'old/exclusion']));
    expect(t.gists.gists.has('created-1')).toBe(true);
    expect(takeStateNotices().join('\n')).toMatch(/Gist created-1 created here is not used/);
  });

  it('that leaves the user with nothing counts as a loss, not as a new user', async () => {
    t.machine.write('gist-id', 'g1');
    await ensureGistPersistence('token');
    expect(getStateManager().isSetupComplete()).toBe(false);
    expect(hasResetNotice()).toBe(true);
  });

  it('is not replaced by the created one until a later start could check for another', async () => {
    linkedMachine();
    t.gists.gists.clear();
    const { create } = t.gists.octokit.gists;
    t.gists.octokit.gists.create = async (params) => {
      // Another machine's, created a moment earlier, which the failed check does not see.
      t.gists.setState('a-moment-earlier', userState(OLD, { excludeRepos: ['other/entry'] }));
      const created = await create(params);
      t.gists.failure = offline();
      return created;
    };
    expect(await ensureGistPersistence('token')).toBe('degraded');
    expect(t.machine.read('gist-id')).toBe('g1');
    expect(takeStateNotices().join('\n')).toMatch(
      /Gist created-1 was created, but whether another machine.*could not be checked/,
    );
    expect(getStateManager().getState().config.excludeRepos).toEqual(['old/exclusion']);

    t.gists.failure = null;
    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(t.machine.read('gist-id')).toBe('a-moment-earlier');
    expect(new Set(excludedIn('a-moment-earlier'))).toEqual(new Set(['other/entry', 'old/exclusion']));
  });

  it('is replaced by the created one, with a notice, when the list does not have it yet', async () => {
    linkedMachine();
    t.gists.gists.clear();
    const { list } = t.gists.octokit.gists;
    t.gists.octokit.gists.list = async () => ({ ...(await list()), data: [] });
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(t.machine.read('gist-id')).toBe('created-1');
    expect(takeStateNotices().join('\n')).toMatch(/does not have it yet.*delete created-1/);
  });

  it('leaves no unsynced file behind when state.json was the newer copy', async () => {
    linkedMachine();
    t.gists.gists.clear();
    t.machine.write('state.json', userState(NEW, { minStars: 7 }));
    t.machine.write('state-unsynced.json', userState(MID, { excludeRepos: ['held/entry'] }));
    await ensureGistPersistence('token');
    expect(t.gists.state('created-1').config.minStars).toBe(7);
    expect(excludedIn('created-1')).toContain('held/entry');
    expect(t.machine.has('state-unsynced.json')).toBe(false);
    // The cache that lost to state.json had other settings, so it is kept.
    expect(filesLike('state-cache.json.rejected-')).toHaveLength(1);
  });
});

describe('a create whose reply was lost', () => {
  it("adds this machine's exclusions to the Gist another machine made meanwhile (#2196)", async () => {
    t.machine.write('state.json', userState(OLD, { persistence: 'local', excludeRepos: ['mine/kept'] }));
    vi.spyOn(t.gists.octokit.gists, 'create').mockImplementation(async () => {
      t.gists.setState('theirs', userState(MID, { excludeRepos: ['theirs/kept'] }));
      throw httpError(502);
    });
    await runConfig({ key: 'persistence', value: 'gist' });
    await ensureGistPersistence('token');
    expect(t.machine.read('gist-id')).toBe('theirs');
    expect([...excludedIn('theirs')].toSorted()).toEqual(['mine/kept', 'theirs/kept']);
  });
});

describe('a push that failed', () => {
  it('is carried by the next process', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    failPushes();
    expect(await runConfig({ key: 'exclude-repo', value: 'not/pushed' })).toMatchObject({
      gistSyncWarning: expect.stringMatching(/NOT synced/) as string,
    });
    t.gists.failure = null;
    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'not/pushed']);
  });

  it('is carried when it ended in a conflict nothing re-applied', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    getStateManager().updateConfig({ excludeRepos: ['old/exclusion', 'in/conflict'] });
    t.gists.setState('g1', userState(NEW, { excludeRepos: ['old/exclusion', 'theirs/entry'] }));
    await expect(getStateManager().checkpoint()).rejects.toBeInstanceOf(GistConcurrencyError);
    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'theirs/entry', 'in/conflict']);
  });

  it('leaves nothing to merge once a conflict was recovered: what the other machine removed stays removed', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    t.gists.beforeNextGet = () => {
      t.gists.setState('g1', userState(NEW, { excludeRepos: [] }));
    };
    await runConfig({ key: 'exclude-repo', value: 'q/r' });
    expect(excludedIn('g1')).toEqual(['q/r']);
    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toEqual(['q/r']);
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it('keeps an earlier unpushed change through the recovery of a later one', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    failPushes();
    await runConfig({ key: 'exclude-repo', value: 'first/failed' });
    t.gists.failure = null;
    t.gists.setState('g1', userState(NEW, { excludeRepos: ['theirs/entry'] }));
    await runConfig({ key: 'exclude-repo', value: 'second/recovered' });
    expect(excludedIn('g1')).not.toContain('first/failed');
    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toContain('first/failed');
  });

  it('holds nothing for the next process when the data was disposable', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    failPushes();
    getStateManager().updateConfig({ minStars: 7 });
    await getStateManager().checkpoint();
    expect(t.machine.has('state-unsynced.json')).toBe(true);
    getStateManager().forgetUnpushedChanges();
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });
});

describe('what one process holds while another one works', () => {
  it('survives a server dropping its own disposable data', async () => {
    linkedMachine();
    const server = await startServer();
    await failedCommand('from/command');
    failPushes();
    server.updateConfig({ minStars: 7 });
    await server.checkpoint();
    server.forgetUnpushedChanges();
    t.gists.failure = null;
    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toContain('from/command');
  });

  it('survives a server recovering from a conflict', async () => {
    linkedMachine();
    const server = await startServer();
    await failedCommand('from/command');
    t.gists.setState('g1', userState(NEW, { excludeRepos: ['theirs/entry'] }));
    const change = () => {
      server.updateConfig({ minStars: 7 });
    };
    change();
    expect(await server.runMutation(() => maybeCheckpoint(server, 'test', change))).toBeNull();
    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toEqual(['theirs/entry', 'old/exclusion', 'from/command']);
  });

  it('survives a server that started offline and drops its data once it cannot push', async () => {
    linkedMachine();
    await failedCommand('from/command');
    t.gists.failure = offline();
    t.gists.failOnly = null;
    expect(await ensureGistPersistence('token')).toBe('degraded');
    const server = getStateManager();
    server.updateConfig({ minStars: 7 });
    await expect(server.checkpoint()).rejects.toThrow(/before bootstrap/);
    server.forgetUnpushedChanges();
    t.gists.failure = null;
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(excludedIn('g1')).toContain('from/command');
  });

  it('keeps settings changed offline, and says where, when the pushes go on failing', async () => {
    linkedMachine();
    await ensureGistPersistence(null);
    getStateManager().updateConfig({ minStars: 7, excludeRepos: ['old/exclusion', 'mine/offline'] });
    startProcess();
    failPushes();
    await ensureGistPersistence('token');
    await getStateManager().checkpoint();
    expect(takeStateNotices().at(-1)).toContain('state-unsynced.json.rejected-<time>');
    const copies = filesLike('state-unsynced.json.rejected-');
    expect(copies).toHaveLength(1);
    expect(t.machine.readState(copies[0])).toMatchObject({ config: { minStars: 7 } });
  });

  it('does not undo a removal made offline after the cache was refreshed', async () => {
    linkedMachine();
    await failedCommand('removed/later');
    t.machine.write('state-cache.json', userState(FUTURE, { excludeRepos: ['old/exclusion'] }));
    const manager = getStateManager();
    expect(manager.getState().config.excludeRepos).toContain('removed/later');
    manager.updateConfig({ excludeRepos: ['old/exclusion'] });
    expect(manager.getState().config.excludeRepos).toEqual(['old/exclusion']);
    expect(t.machine.readState('state-unsynced.json').config.excludeRepos).toEqual(['old/exclusion']);
  });

  it('is not made from a blank placeholder, nor from a state without a change', async () => {
    t.gists.setState('g1', userState(MID));
    t.machine.write('gist-id', 'g1');
    t.gists.failure = offline();
    await ensureGistPersistence('token');
    await expect(getStateManager().checkpoint()).rejects.toThrow();
    expect(t.machine.has('state-unsynced.json')).toBe(false);

    t.gists.failure = null;
    await ensureGistPersistence('token');
    failPushes();
    expect(await getStateManager().checkpoint()).toBe(false);
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it('is still in memory, and the user is told, when it cannot be written', async () => {
    linkedMachine();
    const server = await startServer();
    failPushes();
    fs.mkdirSync(t.machine.file('state-unsynced.json'));
    server.updateConfig({ excludeRepos: ['old/exclusion', 'only/in-memory'] });
    expect(await server.refreshFromGist()).toBe(false);
    expect(server.getState().config.excludeRepos).toContain('only/in-memory');
    expect(takeStateNotices()).toContainEqual(expect.stringMatching(/neither synced.*nor kept/));
  });
});

describe('a blank state with a newer stamp', () => {
  it.each(['state-unsynced.json', 'state.json'])('in %s does not replace the cache offline', (name) => {
    linkedMachine();
    t.machine.write(name, blankState());
    expect(getStateManager().getState().config).toMatchObject({
      setupComplete: true,
      excludeRepos: ['old/exclusion'],
    });
  });

  it('does not fill the new Gist, but its exclusions are added', async () => {
    linkedMachine();
    t.gists.gists.clear();
    t.machine.write('state.json', blankState({ excludeRepos: ['since/lost'] }));
    await ensureGistPersistence('token');
    expect(t.gists.state('created-1').config).toMatchObject({
      setupComplete: true,
      excludeRepos: ['old/exclusion', 'since/lost'],
    });
  });

  it('in the Gist gives way to a local copy that was set up', async () => {
    t.gists.setState('g1', blankState({ excludeRepos: ['gist/entry'] }));
    t.machine.write('state.json', userState(OLD, { excludeRepos: ['local/entry'], minStars: 7 }));
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config).toMatchObject({
      setupComplete: true,
      minStars: 7,
      excludeRepos: ['local/entry', 'gist/entry'],
    });
  });
});

describe('the local copies', () => {
  it('two offline writers both keep their exclusions, however often they save', async () => {
    linkedMachine();
    const first = new StateManager();
    const second = new StateManager();
    first.updateConfig({ excludeRepos: ['old/exclusion', 'first/entry'] });
    second.updateConfig({ minStars: 7 });
    second.updateConfig({ minStars: 8 });
    expect(t.machine.readState('state-unsynced.json').config.excludeRepos).toContain('first/entry');
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'first/entry']);
  });

  it.each([null, 'token'])(
    'a change that cannot be kept for the sync fails, and is not in the cache (%s)',
    async (token) => {
      linkedMachine();
      t.gists.failure = offline();
      await ensureGistPersistence(token);
      const cached = t.machine.read('state-cache.json');
      fs.mkdirSync(t.machine.file('state-unsynced.json'));
      expect(() => {
        getStateManager().updateConfig({ minStars: 7 });
      }).toThrow();
      expect(t.machine.read('state-cache.json')).toBe(cached);
    },
  );

  it('a damaged unsynced file is moved aside once, not copied on every start', () => {
    linkedMachine();
    t.machine.write('state-unsynced.json', '{broken');
    for (let start = 0; start < 2; start++) {
      startProcess();
      getStateManager();
    }
    expect(filesLike('state-unsynced.json')).toEqual([expect.stringMatching(/\.rejected-\d+$/)]);
  });

  it('an old cache does not bring back a removed exclusion when a Gist is created', async () => {
    t.machine.write('state-cache.json', userState(OLD, { excludeRepos: ['removed/since'] }));
    t.machine.write('state.json', userState(NEW, { excludeRepos: [] }));
    await ensureGistPersistence('token');
    expect(excludedIn('created-1')).toEqual([]);
  });

  it('a damaged state.json newer than the cache is restored from its backup, not called a leftover', async () => {
    linkedMachine();
    fs.utimesSync(t.machine.file('state-cache.json'), new Date(MID), new Date(MID));
    fs.mkdirSync(t.machine.file('backups'));
    t.machine.write('backups/state-2026-12-01.json', userState(NEW, { excludeRepos: ['from/backup'] }));
    t.machine.write('state.json', '{broken');
    expect(await ensureGistPersistence(null)).toBe('state-unreadable');
    expect(getStateManager().getState().config.excludeRepos).toEqual(['from/backup']);
    expect(takeStateNotices()).toEqual([expect.stringMatching(/last saved change is lost/)]);
  });

  it('without a usable backup it gives way to the cache, and the notice says what is lost', async () => {
    linkedMachine();
    fs.utimesSync(t.machine.file('state-cache.json'), new Date(MID), new Date(MID));
    fs.mkdirSync(t.machine.file('backups'));
    t.machine.write('backups/state-2026-12-01.json', '{broken too');
    t.machine.write('state.json', '{broken');
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(excludedIn('g1')).toEqual(['old/exclusion']);
    expect(takeStateNotices()).toEqual([expect.stringMatching(/newer than the last sync.*are lost/)]);
  });

  it('a batch that reloads and then throws does not let the old state go over the new file', () => {
    t.machine.write('state.json', userState(MID, { persistence: 'local' }));
    const manager = new StateManager();
    const other = new StateManager();
    other.updateConfig({ excludeRepos: ['other/process'] });
    expect(() => {
      manager.batch(() => {
        manager.reloadIfChanged();
        throw new Error('refused');
      });
    }).toThrow('refused');
    expect(() => {
      manager.updateConfig({ minStars: 7 });
    }).toThrow(ConcurrencyError);
    expect(localExcluded()).toEqual(['other/process']);
  });

  it('a newer dismissal without a head drops the head of the older one', () => {
    const pr = 'https://github.com/o/r/pull/1';
    const gist = userState(NEW, { dismissedIssues: { [pr]: OLD }, dismissedPRHeads: { [pr]: 'a'.repeat(40) } });
    const { state } = mergeLocalChoices(gist, userState(NEW, { dismissedIssues: { [pr]: MID } }));
    expect(state.config).toMatchObject({ dismissedIssues: { [pr]: MID } });
    expect(state.config.dismissedPRHeads).toEqual({});
  });
});
