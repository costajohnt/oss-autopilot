/**
 * No user change (an exclusion, ban, dismissal, shelve or setting) is lost,
 * and none comes back, without a notice that names it: the cases where
 * several processes or machines meet a failed push, a deleted Gist, a leftover
 * file of an older release or an unlink. Each test follows the files in a
 * throwaway data directory across several "processes".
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
import { createFreshState } from './state-persistence.js';
import { StateManager, ensureGistPersistence, getStateManager, maybeCheckpoint, resetStateManager } from './state.js';
import { saveUnsyncedState, setAsideUnsyncedState, wholeCopy } from './state-copies.js';
import { takeStateNotices } from './state-notices.js';
import type { AgentState } from './types.js';

const OLD = '2026-01-01T00:00:00.000Z';
const MID = '2026-06-01T00:00:00.000Z';
const NEW = '2026-12-01T00:00:00.000Z';

const offline = () => Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });
const httpError = (status: number) => Object.assign(new Error('refused'), { status });

/** A gate a Gist call waits at until the test opens it. */
function gate(): { wait: () => Promise<void>; open: () => void } {
  const waiting: Array<() => void> = [];
  let isOpen = false;
  return {
    wait: () =>
      isOpen
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            waiting.push(resolve);
          }),
    open: () => {
      isOpen = true;
      for (const go of waiting.splice(0)) go();
    },
  };
}

/** Let every ready microtask and I/O callback run, so a push that is not held up reaches the Gist. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const noop = (): void => {};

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

function failPushes(): void {
  t.gists.failure = offline();
  t.gists.failOnly = ['update'];
}

const excludedIn = (id: string) => t.gists.state(id).config.excludeRepos;
/** The copies kept of the unsynced file. */
const unsyncedCopies = () =>
  fs.readdirSync(t.machine.dataDir).filter((name) => name.startsWith('state-unsynced.json.rejected-'));
/** The files in the data directory that mention `entry`. */
const filesWith = (entry: string) =>
  fs.readdirSync(t.machine.dataDir).filter((name) => {
    try {
      return t.machine.read(name).includes(entry);
    } catch {
      return false;
    }
  });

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

/** A mutation that adds `entry`, as a tool body makes and re-applies it. */
const adding = (manager: StateManager, entry: string) => () => {
  const current = manager.getState().config.excludeRepos;
  if (!current.includes(entry)) manager.updateConfig({ excludeRepos: [...current, entry] });
};

/** Make the next write of the unsynced file fail, as a full disk would. */
function blockUnsyncedWrite(): () => void {
  const tmp = t.machine.file(`state-unsynced.json.${process.pid}.tmp`);
  fs.mkdirSync(tmp);
  return () => {
    fs.rmdirSync(tmp);
  };
}

/** What a process of a release before #2155 leaves without a token: a blank `state.json` saying local, saved last. */
function oldProcessWritesBlankLocalFile(excludeRepos: string[] = []): void {
  const blank = createFreshState();
  t.machine.write('state.json', { ...blank, lastRunAt: NEW, config: { ...blank.config, excludeRepos } });
}

describe('two tool bodies of one server pushing at once', () => {
  it('does not report a change as synced because a push that ran beside it succeeded', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    const server = getStateManager();
    const real = t.gists.octokit.gists.update;
    const firstSent = gate();
    const secondSaved = gate();
    t.gists.octokit.gists.update = async (params) => {
      if (params.files['state.json'].content.includes('mine/failed')) throw httpError(409);
      // The first push is in flight while the second change is saved.
      firstSent.open();
      await secondSaved.wait();
      return real(params);
    };
    const first = adding(server, 'other/ok');
    const second = adding(server, 'mine/failed');
    const pushFirst = server.runMutation(async () => {
      first();
      return maybeCheckpoint(server, 'test', first);
    });
    const pushSecond = server.runMutation(async () => {
      await firstSent.wait();
      second();
      secondSaved.open();
      return maybeCheckpoint(server, 'test', second);
    });
    expect(await pushFirst).toBeNull();
    expect(await pushSecond).toMatch(/NOT synced yet/);
    expect(server.hasUnpushedChanges()).toBe(true);
    expect(filesWith('mine/failed')).toContain('state-unsynced.json');

    t.gists.octokit.gists.update = real;
    expect(await server.refreshFromGist()).toBe(true);
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'other/ok', 'mine/failed']);
    expect(server.getStateStaleness()).toBeNull();
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it('runs the pushes one after the other, and a failed one does not hold up the next', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    const server = getStateManager();
    const real = t.gists.octokit.gists.update;
    const calls: string[] = [];
    const firstStarted = gate();
    const firstMayEnd = gate();
    t.gists.octokit.gists.update = async (params) => {
      const call = calls.filter((entry) => entry.startsWith('start')).length + 1;
      calls.push(`start ${call}`);
      if (call === 1) {
        firstStarted.open();
        await firstMayEnd.wait();
      }
      calls.push(`end ${call}`);
      if (params.files['state.json'].content.includes('third/x')) throw httpError(500);
      return real(params);
    };
    const first = adding(server, 'first/x');
    first();
    const pushFirst = maybeCheckpoint(server, 'test', first);
    const second = adding(server, 'second/x');
    second();
    const pushSecond = maybeCheckpoint(server, 'test', second);
    // The push a refresh makes first waits in the same queue.
    const refresh = server.refreshFromGist();
    await firstStarted.wait();
    await settle();
    expect(calls).toEqual(['start 1']);
    // Only the push waits: a body that depends on another one is not held up by it.
    expect(await server.runMutation(() => Promise.resolve(server.getState().config.excludeRepos))).toContain(
      'second/x',
    );
    firstMayEnd.open();
    expect(await pushFirst).toBeNull();
    expect(await pushSecond).toBeNull();
    expect(await refresh).toBe(true);
    // By its turn the refresh had nothing left to send.
    expect(calls).toEqual(['start 1', 'end 1', 'start 2', 'end 2']);

    const third = adding(server, 'third/x');
    third();
    expect(await maybeCheckpoint(server, 'test', third)).toMatch(/push failed/);
    t.gists.octokit.gists.update = real;
    expect(await maybeCheckpoint(server, 'test', third)).toBeNull();
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'first/x', 'second/x', 'third/x']);
  });
});

describe('an unsynced copy merged by a running server', () => {
  it('names what came back from it, so a removal made elsewhere is not undone in silence', async () => {
    linkedMachine();
    const server = await startServer();
    await failedCommand('from/command');
    // Another machine removed old/exclusion meanwhile.
    t.gists.setState('g1', userState(NEW, { excludeRepos: ['theirs/x'] }));
    expect(await server.refreshFromGist()).toBe(true);
    expect(server.getState().config.excludeRepos).toEqual(['theirs/x']);
    failPushes();
    server.updateConfig({ minStars: 7 });
    expect(await server.checkpoint()).toBe(false);
    t.gists.failure = null;
    expect(await server.checkpoint()).toBe(true);
    expect(excludedIn('g1')).toEqual(['theirs/x', 'old/exclusion', 'from/command']);
    const notices = takeStateNotices();
    expect(notices).toContainEqual(expect.stringMatching(/taken over: excludeRepos: old\/exclusion, from\/command/));
  });

  it('names the dismissal and the shelved PR that came back, not a count', async () => {
    linkedMachine();
    await ensureGistPersistence(null);
    getStateManager().updateConfig({
      dismissedIssues: { 'https://github.com/o/r/issues/1': NEW },
      shelvedPRUrls: ['https://github.com/o/r/pull/2'],
    });
    startProcess();
    await ensureGistPersistence('token');
    const [notice] = takeStateNotices();
    expect(notice).toContain('dismissals: https://github.com/o/r/issues/1');
    expect(notice).toContain('shelved PRs: https://github.com/o/r/pull/2');
  });
});

describe('the unsynced file when its write fails', () => {
  it('is left as it was, with no copy and no notice saying it was taken over', async () => {
    linkedMachine();
    await failedCommand('offline/one');
    startProcess();
    await ensureGistPersistence(null);
    const offlineProcess = getStateManager();
    // Another offline process saved more since this one read the file.
    t.machine.write(
      'state-unsynced.json',
      userState(NEW, { excludeRepos: ['old/exclusion', 'offline/one', 'offline/two'] }),
    );
    const unblock = blockUnsyncedWrite();
    expect(() => offlineProcess.updateConfig({ minStars: 7 })).toThrow(/EISDIR/);
    unblock();
    expect(t.machine.readState('state-unsynced.json').config.excludeRepos).toContain('offline/two');
    expect(unsyncedCopies()).toEqual([]);
    expect(takeStateNotices()).toEqual([]);

    startProcess();
    await ensureGistPersistence('token');
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'offline/one', 'offline/two']);
  });
});

describe('a deleted Gist', () => {
  it.each(['by the search', 'after a lost create reply'])(
    'replaced by another machine, found %s, keeps the seed when the unsynced file cannot be written',
    async (found) => {
      linkedMachine();
      t.gists.gists.clear();
      const theirs = () => t.gists.setState('theirs', userState(NEW, { excludeRepos: ['theirs/x'] }));
      if (found === 'after a lost create reply') {
        t.gists.octokit.gists.create = () => {
          theirs();
          return Promise.reject(httpError(502));
        };
      } else {
        theirs();
      }
      const unblock = blockUnsyncedWrite();
      expect(await ensureGistPersistence('token')).toBe('degraded');
      expect(getStateManager().getState().config.excludeRepos).toEqual(['old/exclusion']);
      expect(t.machine.readState('state-cache.json').config.excludeRepos).toEqual(['old/exclusion']);
      unblock();

      startProcess();
      expect(await ensureGistPersistence('token')).toBe('gist');
      expect(excludedIn('theirs')).toEqual(['theirs/x', 'old/exclusion']);
      expect(takeStateNotices().join('\n')).toContain('Added from this machine: excludeRepos: old/exclusion');
    },
  );

  it('does not lose a change only a running server had, when a stale command writes the cache', async () => {
    linkedMachine();
    const server = await startServer();
    await ensureGistPersistence('token');
    const command = getStateManager(); // started before the server's change
    const serverChange = adding(server, 'server/x');
    serverChange();
    expect(await maybeCheckpoint(server, 'test', serverChange)).toBeNull();
    t.gists.gists.clear();
    const commandChange = adding(command, 'cli/x');
    commandChange();
    expect(await maybeCheckpoint(command, 'test', commandChange)).toMatch(/no longer exists/);
    expect(t.machine.readState('state-cache.json').config.excludeRepos).not.toContain('server/x');

    startProcess();
    expect(await server.refreshFromGist()).toBe(false);
    expect(server.needsGistBootstrap()).toBe(true);
    expect(filesWith('server/x')).toContain('state-unsynced.json');
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(new Set(excludedIn('created-1'))).toEqual(new Set(['old/exclusion', 'cli/x', 'server/x']));
  });
});

describe('a state.json retired after the first push failed', () => {
  it('has its unmerged entries named all the same', async () => {
    linkedMachine();
    // An old release left state.json behind, with an entry the Gist lacks.
    t.machine.write('state.json', userState(OLD, { excludeRepos: ['only/in-state-json'] }));
    t.machine.write('state-unsynced.json', userState(NEW, { excludeRepos: ['offline/x'] }));
    failPushes();
    await ensureGistPersistence('token');
    expect(t.machine.has('state.json')).toBe(true);
    t.gists.failure = null;
    expect(await getStateManager().checkpoint()).toBe(true);
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'offline/x']);
    expect(t.machine.has('state.json')).toBe(false);
    expect(takeStateNotices().join('\n')).toMatch(/not added: excludeRepos: only\/in-state-json/);
  });
});

describe('a blank local state.json saved by a process of an older release', () => {
  it('is ignored by new processes and healthy servers alike, and its exclusion is merged at the next sync', async () => {
    linkedMachine();
    const server = await startServer();
    const offlineProcess = new StateManager();
    oldProcessWritesBlankLocalFile(['by/old-process']);

    expect(await server.refreshFromGist()).toBe(true); // refreshed, not followed
    expect(server.isGistMode()).toBe(true);
    expect(offlineProcess.reloadIfChanged()).toBe(false);
    expect(offlineProcess.getState().config.excludeRepos).toEqual(['old/exclusion']);

    startProcess();
    expect(await ensureGistPersistence(null)).toBe('no-token');
    expect(getStateManager().getState().config.excludeRepos).toEqual(['old/exclusion']);
    expect(getStateManager().isSetupComplete()).toBe(true);
    expect(takeStateNotices()).toEqual([expect.stringMatching(/saved by a process of an older release/)]);

    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'by/old-process']);
    expect(t.machine.has('state.json')).toBe(false);
    expect(t.machine.has('state.json.pre-gist-migration')).toBe(true);
    expect(takeStateNotices().join('\n')).toContain('Added from this machine: excludeRepos: by/old-process');
    expect(await server.refreshFromGist({ force: true })).toBe(true);
    expect(server.isGistMode()).toBe(true);
    expect(server.getState().config.excludeRepos).toEqual(['old/exclusion', 'by/old-process']);
  });

  it('does not make a machine hit before the upgrade look like a new user', async () => {
    linkedMachine({ aiPolicyBlocklist: ['ban/ned'] });
    oldProcessWritesBlankLocalFile(['by/old-process']);
    expect(getStateManager().isSetupComplete()).toBe(true);
    expect(getStateManager().getState().config.aiPolicyBlocklist).toEqual(['ban/ned']);
    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(getStateManager().isSetupComplete()).toBe(true);
    expect(getStateManager().getState().config.excludeRepos).toEqual(['old/exclusion', 'by/old-process']);
  });

  it('is told apart from a real unlink, which running servers still follow', async () => {
    linkedMachine();
    const server = await startServer();
    await unlinkElsewhere();
    expect(await server.refreshFromGist()).toBe(true);
    expect(server.isGistMode()).toBe(false);
    server.updateConfig({ excludeRepos: ['from/server'] });
    expect(t.machine.readState('state.json').config.excludeRepos).toEqual(['from/server']);
  });
});

describe('an offline command running during state --unlink', () => {
  it('refuses to save to files nobody reads any more, and the command works when run again', async () => {
    linkedMachine();
    await ensureGistPersistence(null);
    const command = getStateManager();
    await unlinkElsewhere();
    expect(() => command.updateConfig({ excludeRepos: ['old/exclusion', 'late/x'] })).toThrow(/off Gist sync/);
    expect(t.machine.has('state-cache.json')).toBe(false);
    expect(t.machine.has('state-unsynced.json')).toBe(false);

    startProcess();
    expect(await ensureGistPersistence('token')).toBe('local-mode');
    await runConfig({ key: 'exclude-repo', value: 'late/x' });
    expect(t.machine.readState('state.json').config.excludeRepos).toEqual(['old/exclusion', 'late/x']);
  });
});

describe('the copies kept of the unsynced file', () => {
  it('stay bounded when two offline processes take turns, with one notice', () => {
    linkedMachine();
    const a = new StateManager();
    const b = new StateManager();
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
    for (let i = 0; i < 50; i++) {
      a.updateConfig({ minStars: i });
      b.updateConfig({ minStars: i });
    }
    // Each process keeps a copy of the other's file and drops the copies of its own older versions.
    expect(unsyncedCopies().length).toBeLessThanOrEqual(2);
    expect(t.machine.read('state-notices.jsonl').trim().split('\n')).toHaveLength(1);
    expect(takeStateNotices()).toEqual([expect.stringContaining('state-unsynced.json.rejected-<time>')]);
  });

  it('give a merged file a stamp of its own, so a sync of the base alone does not set it aside', () => {
    linkedMachine();
    const base = userState(MID, { excludeRepos: ['old/exclusion'] });
    // One process holds the base; an offline process then saves more; a second process holds the same base.
    saveUnsyncedState(base, wholeCopy(base));
    t.machine.write('state-unsynced.json', userState(NEW, { excludeRepos: ['old/exclusion', 'offline/x'] }));
    const merged = saveUnsyncedState(base, wholeCopy(base));
    expect(merged.config.excludeRepos).toContain('offline/x');
    expect(merged.lastRunAt).not.toBe(MID);
    // The first process's sync carried the base alone: the merged file is not its to set aside.
    expect(setAsideUnsyncedState(MID)).toBeNull();
    expect(t.machine.readState('state-unsynced.json').config.excludeRepos).toContain('offline/x');
  });

  it('never drop the copy of a process that saved nothing since', () => {
    linkedMachine();
    const a = new StateManager();
    const b = new StateManager();
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 1000));
    a.updateConfig({ minStars: 1 });
    for (let i = 0; i < 5; i++) b.updateConfig({ minStars: 10 + i });
    const copies = unsyncedCopies();
    expect(copies).toHaveLength(1);
    expect(t.machine.readState(copies[0]).config.minStars).toBe(1);
  });
});

describe('a server refreshing while it has changes', () => {
  it('does not pull over a change saved while its own push ran', async () => {
    linkedMachine();
    await ensureGistPersistence('token');
    const server = getStateManager();
    server.updateConfig({ excludeRepos: ['old/exclusion', 'first/x'] });
    const real = t.gists.octokit.gists.update;
    t.gists.octokit.gists.update = async (params) => {
      const response = await real(params);
      // Saved outside any mutation while the push is in flight (a dashboard setter, say).
      server.updateConfig({ excludeRepos: [...server.getState().config.excludeRepos, 'second/x'] });
      return response;
    };
    expect(await server.refreshFromGist()).toBe(false);
    expect(server.getState().config.excludeRepos).toContain('second/x');
    expect(server.hasUnpushedChanges()).toBe(true);
    t.gists.octokit.gists.update = real;
    expect(await server.refreshFromGist()).toBe(true);
    expect(excludedIn('g1')).toEqual(['old/exclusion', 'first/x', 'second/x']);
    expect(server.getStateStaleness()).toBeNull();
  });
});

describe('a join', () => {
  it('does not undo a state --unlink that lands while it runs', async () => {
    linkedMachine();
    t.machine.write('state.json', userState(NEW, { excludeRepos: ['live/x'] }));
    t.gists.beforeNextGet = () => {
      // `state --unlink` in another process: it exports the state, forgets the Gist and moves the cache away.
      t.machine.write('state.json', userState(NEW, { persistence: 'local', excludeRepos: ['exported/x'] }));
      fs.rmSync(t.machine.file('gist-id'));
      fs.renameSync(t.machine.file('state-cache.json'), t.machine.file('state-cache.json.unlinked'));
    };
    await ensureGistPersistence('token');
    expect(t.machine.readState('state.json').config).toMatchObject({
      persistence: 'local',
      excludeRepos: ['exported/x'],
    });
    expect(t.machine.has('gist-id')).toBe(false);
  });

  it('leaves state.json in place when the choices saved during it cannot be held for the next sync', async () => {
    t.gists.setState('g1', userState(OLD));
    t.machine.write('state.json', userState(MID, { excludeRepos: ['before/join'] }));
    const server = new StateManager();
    let unblock = noop;
    t.gists.beforeNextGet = () => {
      server.updateConfig({ excludeRepos: ['before/join', 'during/join'] });
      unblock = blockUnsyncedWrite();
    };
    await ensureGistPersistence('token');
    unblock();
    expect(t.machine.readState('state.json').config.excludeRepos).toEqual(['before/join', 'during/join']);
    expect(getStateManager().getState().config.excludeRepos).toEqual(['before/join', 'during/join']);
    expect(takeStateNotices().join('\n')).toMatch(/entries \(excludeRepos: during\/join\) could not be kept/);
    expect(await getStateManager().checkpoint()).toBe(true);
    expect(excludedIn('g1')).toEqual(['before/join', 'during/join']);
  });

  it('merges a live state.json that a degraded process overtook before the machine ever synced', async () => {
    t.machine.write('state.json', userState(MID));
    t.gists.failure = offline();
    t.gists.failOnly = null;
    expect(await ensureGistPersistence('token')).toBe('degraded');
    const degraded = getStateManager();
    startProcess();
    expect(await ensureGistPersistence(null)).toBe('no-token');
    const local = getStateManager(); // works on state.json, as no other copy exists yet
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    local.updateConfig({ excludeRepos: ['by/local'] });
    vi.setSystemTime(Date.now() + 1000);
    degraded.updateConfig({ minStars: 7 }); // writes the cache, a second later
    vi.useRealTimers();

    t.gists.failure = null;
    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(excludedIn('created-1')).toContain('by/local');
    expect(t.gists.state('created-1').config.minStars).toBe(7);
  });
});

describe('the state.json merged at a join whose push failed', () => {
  it('is still taken in after a conflict recovery replaced the merged state', async () => {
    t.gists.setState('g1', userState(OLD));
    t.machine.write('state.json', userState(MID, { excludeRepos: ['before/join'] }));
    const local = new StateManager(); // a local-mode process that keeps running
    failPushes();
    await ensureGistPersistence('token');
    const server = getStateManager();
    expect(t.machine.has('state.json')).toBe(true);
    local.updateConfig({ excludeRepos: ['before/join', 'after/join'] }); // the file is still there to write
    t.gists.failure = null;
    // Another machine pushed meanwhile: the next push conflicts and is recovered by a forced refresh.
    t.gists.setState('g1', userState(NEW, { excludeRepos: ['theirs/x'] }));
    const change = () => {
      server.updateConfig({ minStars: 7 });
    };
    change();
    expect(await server.runMutation(() => maybeCheckpoint(server, 'test', change))).toBeNull();
    expect(t.machine.has('state.json')).toBe(false);
    expect(await server.checkpoint()).toBe(true);
    expect(new Set(excludedIn('g1'))).toEqual(new Set(['theirs/x', 'before/join', 'after/join']));
  });
});

describe('two saves of one process in one millisecond', () => {
  it('get stamps that tell them apart', () => {
    linkedMachine();
    const manager = new StateManager();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    manager.updateConfig({ minStars: 1 });
    const first = manager.getState().lastRunAt;
    manager.updateConfig({ minStars: 2 });
    vi.useRealTimers();
    expect(Date.parse(manager.getState().lastRunAt)).toBeGreaterThan(Date.parse(first));
  });
});

describe('a degraded save on a machine that fell out of sync', () => {
  it('leaves the cache older than the live state.json, so the next sync still merges that file', async () => {
    linkedMachine();
    // An older release left the machine working on state.json after the last sync (#2155).
    t.machine.write('state.json', userState(NEW, { excludeRepos: ['old/exclusion', 'live/x'] }));
    const local = new StateManager(); // in local mode, on state.json
    t.gists.failure = offline();
    t.gists.failOnly = null;
    expect(await ensureGistPersistence('token')).toBe('degraded');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    local.updateConfig({ excludeRepos: ['old/exclusion', 'live/x', 'by/local'] });
    vi.setSystemTime(Date.now() + 1000);
    getStateManager().updateConfig({ minStars: 7 });
    vi.useRealTimers();
    expect(t.machine.readState('state-cache.json').lastRunAt).toBe(MID);
    expect(t.machine.readState('state-unsynced.json').config.minStars).toBe(7);

    t.gists.failure = null;
    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    // Both files are merged: the exclusions of each, while the Gist keeps its own settings (#2157).
    expect(new Set(excludedIn('g1'))).toEqual(new Set(['old/exclusion', 'live/x', 'by/local']));
    expect(t.machine.has('state.json')).toBe(false);
  });
});

describe('a Gist created again after a deletion', () => {
  it('names what an older copy on this machine brought back', async () => {
    linkedMachine();
    const server = await startServer();
    await ensureGistPersistence('token');
    const command = getStateManager();
    const removal = () => {
      command.updateConfig({ excludeRepos: [] });
    };
    removal();
    expect(await maybeCheckpoint(command, 'test', removal)).toBeNull();
    t.gists.gists.clear();
    // The server still holds the removed entry; it keeps its copy for the Gist that is created again.
    expect(await server.refreshFromGist({ force: true })).toBe(false);
    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(excludedIn('created-1')).toEqual(['old/exclusion']);
    expect(takeStateNotices().join('\n')).toMatch(
      /Added from an older copy on this machine: excludeRepos: old\/exclusion/,
    );
  });
});
