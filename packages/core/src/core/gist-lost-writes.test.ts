/**
 * Two writers of the state Gist at the same moment (#2197), a write whose
 * reply was lost (#2196), and what the user is told when a change did not get
 * there (#2199). The fake Gist API keeps versions as GitHub does.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const t = {} as { gists: FakeGists; machine: TempMachine };

vi.mock('./github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github.js')>()),
  getOctokit: () => t.gists.octokit,
}));

// The pause before a claim is read again; the test decides what happens in it.
const pause = vi.hoisted(() => ({ during: null as (() => void) | null }));
vi.mock('node:timers/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:timers/promises')>();
  return {
    ...actual,
    setTimeout: async (ms: number) => {
      if (ms < 1000) await actual.setTimeout(ms);
      else pause.during?.();
    },
  };
});

import { claimWork } from '../commands/work.js';
import { GistConcurrencyError, GistOverwriteError, GistPermissionError } from './errors.js';
import { isoAt } from './pacing.js';
import { StateManager, ensureGistPersistence, getStateManager, maybeCheckpoint, resetStateManager } from './state.js';
import { takeStateNotices } from './state-notices.js';
import type { WorkClaim } from './types.js';

const MID = '2026-06-01T00:00:00.000Z';
const ISSUE = 'https://github.com/o/r/issues/7';

const httpError = (status: number, message = 'refused') => Object.assign(new Error(message), { status });

beforeEach(() => {
  t.gists = new FakeGists();
  t.machine = new TempMachine();
  vi.stubEnv('HOME', t.machine.home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  resetStateManager();
  const state = userState(MID, { excludeRepos: ['old/x'] });
  t.gists.setState('g1', state);
  t.machine.write('gist-id', 'g1');
  t.machine.write('state-cache.json', state);
});

afterEach(() => {
  pause.during = null;
  resetStateManager();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.machine.remove();
});

/** A process of this machine that has read the Gist. */
async function startProcess(): Promise<StateManager> {
  resetStateManager();
  expect(await ensureGistPersistence('token')).toBe('gist');
  const manager = getStateManager();
  resetStateManager();
  return manager;
}

const excluded = () => t.gists.state('g1').config.excludeRepos;

const adding = (manager: StateManager, entry: string) => () => {
  const current = manager.getState().config.excludeRepos;
  if (!current.includes(entry)) manager.updateConfig({ excludeRepos: [...current, entry] });
};

/** Make the change and push it, as a command does. */
function add(manager: StateManager, entry: string): Promise<string | null> {
  const change = adding(manager, entry);
  change();
  return maybeCheckpoint(manager, 'test', change);
}

/** Another machine that has read the Gist as it is now, and writes `entry` when called. */
function otherMachine(entry: string, extra: Partial<ReturnType<typeof userState>> = {}): () => void {
  const read = t.gists.state('g1');
  return () => {
    const config = { ...read.config, excludeRepos: [...read.config.excludeRepos, entry] };
    t.gists.setState('g1', { ...read, ...extra, config, lastRunAt: '2026-07-01T00:00:00.000Z' });
  };
}

function claimBy(session: string): WorkClaim {
  const now = Date.now();
  return {
    session,
    kind: 'implementation',
    url: ISSUE,
    status: 'running',
    startedAt: isoAt(now),
    expiresAt: isoAt(now + 3_600_000),
  };
}

const claim = (manager: StateManager, session: string, url = ISSUE) =>
  claimWork(manager, { url, session, kind: 'implementation', runId: `run-${session}` });

describe('another machine writes between the read and the write of a push', () => {
  it('keeps both changes, and only then reports the change as synced', async () => {
    const manager = await startProcess();
    t.gists.beforeNextUpdate = otherMachine('theirs/x');
    expect(await add(manager, 'mine/x')).toBeNull();
    expect(excluded()).toEqual(['old/x', 'theirs/x', 'mine/x']);
    expect(manager.getState().config.excludeRepos).toEqual(['old/x', 'theirs/x', 'mine/x']);
    expect(manager.hasUnpushedChanges()).toBe(false);
    expect(takeStateNotices()).toEqual([]);
  });

  it('puts their version back when nothing can make our change again', async () => {
    const manager = await startProcess();
    t.gists.beforeNextUpdate = otherMachine('theirs/x');
    adding(manager, 'mine/x')();
    await expect(manager.checkpoint()).rejects.toBeInstanceOf(GistConcurrencyError);
    expect(excluded()).toEqual(['old/x', 'theirs/x']);
    // Not pushed over them on the next try either.
    await expect(manager.checkpoint()).rejects.toBeInstanceOf(GistConcurrencyError);
    expect(excluded()).toEqual(['old/x', 'theirs/x']);
  });

  it('refuses a claim the other machine made first', async () => {
    const manager = await startProcess();
    t.gists.beforeNextUpdate = otherMachine('theirs/x', { workClaims: [claimBy('other/1')] });
    await expect(claim(manager, 'mine/1')).rejects.toThrow(/already claimed: .*other\/1.*this claim was not saved/);
    expect(t.gists.state('g1').workClaims.map((c) => c.session)).toEqual(['other/1']);
  });

  it('does not take a document written in between for a lost change', async () => {
    const manager = await startProcess();
    t.gists.beforeNextUpdate = () => {
      void t.gists.octokit.gists.update({ gist_id: 'g1', files: { 'guidelines--o--r.md': { content: '# Rules' } } });
    };
    expect(await add(manager, 'mine/x')).toBeNull();
    // One write of ours: nothing was put back.
    expect(t.gists.calls.filter((call) => call === 'update')).toHaveLength(2);
    expect(t.gists.gists.get('g1')).toHaveProperty(['guidelines--o--r.md']);
  });

  it('names what is missing when a third machine has gone on from our version', async () => {
    const manager = await startProcess();
    const url = 'https://github.com/o/r/pull/3';
    const theirs = otherMachine('theirs/x', { workClaims: [claimBy('other/1')] });
    t.gists.beforeNextUpdate = () => {
      theirs();
      const state = t.gists.state('g1');
      state.config.statusOverrides = { [url]: { status: 'waiting_on_maintainer', setAt: MID, lastActivityAt: MID } };
      t.gists.setState('g1', state);
      // Runs before the get that would put their version back.
      t.gists.beforeNextGet = () => otherMachine('third/x')();
    };
    const warning = await add(manager, 'mine/x');
    expect(warning).toMatch(/could not be put back/);
    expect(excluded()).toEqual(['old/x', 'mine/x', 'third/x']);
    const [notice] = takeStateNotices();
    expect(notice).toContain('excludeRepos: theirs/x');
    expect(notice).toContain(`work claims: ${ISSUE} (session other/1)`);
    expect(notice).toContain(`status overrides: ${url} (waiting_on_maintainer)`);
    const kept = /kept at (\S+)\./.exec(notice)?.[1] ?? '';
    expect(fs.readFileSync(kept, 'utf8')).toContain('theirs/x');
  });

  it('makes our change again, and names theirs, when a third machine writes while a version is put back', async () => {
    const manager = await startProcess();
    const theirs = otherMachine('theirs/x');
    t.gists.beforeNextUpdate = () => {
      theirs();
      // Before the update that puts theirs back: on top of ours.
      t.gists.beforeNextUpdate = () => otherMachine('third/x')();
    };
    // The put-back replaced the third version and ours, so ours must not be reported as stored.
    expect(await add(manager, 'mine/x')).toBeNull();
    expect(excluded()).toEqual(['old/x', 'theirs/x', 'mine/x']);
    expect(takeStateNotices().join('\n')).toMatch(/It had these entries: excludeRepos: third\/x/);
  });

  it('says so when the replaced version cannot be read', async () => {
    const manager = await startProcess();
    t.gists.beforeNextUpdate = () => {
      otherMachine('theirs/x')();
      t.gists.failure = httpError(500);
      t.gists.failOnly = ['getRevision'];
    };
    adding(manager, 'mine/x')();
    await expect(manager.checkpoint()).rejects.toBeInstanceOf(GistOverwriteError);
    expect(takeStateNotices()).toEqual([expect.stringMatching(/Gist revision g1-v2 was replaced.*revision history/)]);
  });
});

describe('sessions of one machine', () => {
  it('take turns, so parallel claims are all stored', async () => {
    const sessions = ['a', 'b', 'c', 'd'];
    const managers = [await startProcess(), await startProcess(), await startProcess(), await startProcess()];
    const claims = managers.map((manager, i) => claim(manager, sessions[i], `https://github.com/o/r${i}/issues/1`));
    const results = await Promise.allSettled(claims);
    // Two is the cap on running implementations: the rest is refused, not silently dropped.
    const stored = t.gists.state('g1').workClaims.map((c) => c.session);
    expect(stored).toEqual(['a', 'b']);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected', 'rejected']);
  });

  it('wait for a push another process has under way, and take over a lock a dead one left', async () => {
    const manager = await startProcess();
    const lock = t.machine.file('gist-push.lock');
    // The parent process is alive and is not this one.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, timestamp: Date.now(), token: 'x' }));
    const push = add(manager, 'mine/x');
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(t.gists.calls).not.toContain('update');
    fs.rmSync(lock);
    expect(await push).toBeNull();
    expect(excluded()).toContain('mine/x');
    expect(fs.existsSync(lock)).toBe(false);

    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 30, timestamp: Date.now() - 31_000, token: 'x' }));
    expect(await add(manager, 'mine/y')).toBeNull();
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('push without the lock when it cannot be taken', async () => {
    const manager = await startProcess();
    fs.mkdirSync(t.machine.file('gist-push.lock'));
    expect(await add(manager, 'mine/x')).toBeNull();
    expect(excluded()).toContain('mine/x');
  });
});

describe('a claim read back after the push', () => {
  /** A client of an older release writes over the claim without noticing. */
  function overwriteAfterPush(manager: StateManager, workClaims: WorkClaim[]): void {
    const overwrite = otherMachine('theirs/x', { workClaims });
    const real = manager.queuePush.bind(manager);
    vi.spyOn(manager, 'queuePush').mockImplementationOnce(async (task) => {
      const result = await real(task);
      overwrite();
      return result;
    });
  }

  it('is made again when a write that did not notice it dropped it', async () => {
    const manager = await startProcess();
    overwriteAfterPush(manager, []);
    expect(await claim(manager, 'mine/1')).toMatchObject({ synced: true });
    expect(t.gists.state('g1').workClaims.map((c) => c.session)).toEqual(['mine/1']);
    expect(excluded()).toEqual(['old/x', 'theirs/x']);
  });

  it('is refused when the item is another session’s by then', async () => {
    const manager = await startProcess();
    overwriteAfterPush(manager, [claimBy('other/1')]);
    await expect(claim(manager, 'mine/1')).rejects.toThrow(/already claimed/);
    expect(t.gists.state('g1').workClaims.map((c) => c.session)).toEqual(['other/1']);
  });

  it('waits for the other machine to put it back', async () => {
    const manager = await startProcess();
    overwriteAfterPush(manager, [claimBy('other/1')]);
    pause.during = () => {
      t.gists.setState('g1', { ...t.gists.state('g1'), workClaims: manager.getWorkClaims() });
    };
    expect(await claim(manager, 'mine/1')).toMatchObject({ synced: true });
    expect(manager.hasUnpushedChanges()).toBe(false);
  });

  it('is not taken for the claim it renews, which expires earlier', async () => {
    const manager = await startProcess();
    overwriteAfterPush(manager, [{ ...claimBy('mine/1'), startedAt: MID }]);
    const { claim: renewed } = await claim(manager, 'mine/1');
    expect(t.gists.state('g1').workClaims.map((c) => c.startedAt)).toEqual([renewed.startedAt]);
  });

  it('is not reported as synced when the Gist cannot be read', async () => {
    const manager = await startProcess();
    const real = t.gists.octokit.gists.update;
    t.gists.octokit.gists.update = async (params) => {
      const reply = await real(params);
      t.gists.failure = httpError(500, 'down');
      return reply;
    };
    const result = await claim(manager, 'mine/1');
    expect(result).toMatchObject({ synced: false, gistSyncWarning: expect.stringMatching(/confirm it: down/) });
  });
});

describe('a write whose reply was lost (#2196)', () => {
  it('counts as stored when the Gist holds it, and is not sent again', async () => {
    const manager = await startProcess();
    t.gists.loseNextReply = {};
    expect(await add(manager, 'mine/x')).toBeNull();
    expect(excluded()).toEqual(['old/x', 'mine/x']);
    expect(t.gists.calls.filter((call) => call === 'update')).toHaveLength(1);
  });

  it('does not go over what another machine wrote on top of it', async () => {
    const manager = await startProcess();
    t.gists.loseNextReply = { afterwards: () => otherMachine('theirs/x')() };
    expect(await add(manager, 'mine/x')).toBeNull();
    expect(excluded()).toEqual(['old/x', 'mine/x', 'theirs/x']);
  });

  it('still notices a version it replaced', async () => {
    const manager = await startProcess();
    t.gists.beforeNextUpdate = otherMachine('theirs/x');
    t.gists.loseNextReply = {};
    expect(await add(manager, 'mine/x')).toBeNull();
    expect(excluded()).toEqual(['old/x', 'theirs/x', 'mine/x']);
  });

  it('is recognised by a later push when the Gist could not be read either', async () => {
    const manager = await startProcess();
    t.gists.beforeNextUpdate = otherMachine('theirs/x');
    t.gists.loseNextReply = {
      afterwards: () => {
        t.gists.failure = httpError(502);
        t.gists.failOnly = ['get'];
      },
    };
    expect(await add(manager, 'mine/x')).toMatch(/NOT synced yet; it is kept in state-unsynced\.json/);
    t.gists.failure = null;
    // Ours is there, so no conflict, but it had replaced theirs.
    expect(await add(manager, 'mine/y')).toBeNull();
    expect(excluded()).toEqual(['old/x', 'theirs/x', 'mine/y']);
    // The first change was reported as not synced; that it did not come along is said at once,
    // and the next start brings it in.
    expect(takeStateNotices().join('\n')).toMatch(/could not be synced earlier.*excludeRepos: mine\/x/);
    await startProcess();
    expect(excluded()).toEqual(['old/x', 'theirs/x', 'mine/y', 'mine/x']);
    expect(takeStateNotices().join('\n')).toContain('Added from this machine: excludeRepos: mine/x');
  });
});

describe('what a failed push tells the user (#2199)', () => {
  it('says the change was not saved when it is in no file', async () => {
    const manager = await startProcess();
    t.gists.failure = httpError(500);
    t.gists.failOnly = ['update'];
    fs.mkdirSync(t.machine.file(`state-unsynced.json.${process.pid}.tmp`));
    const warning = await add(manager, 'mine/x');
    expect(warning).toMatch(/NOT saved or synced: run the command again/);
    expect(warning).not.toMatch(/kept/);
  });

  it('passes a server error on, without blaming another machine, and keeps the change through a refresh', async () => {
    const manager = await startProcess();
    t.gists.failure = httpError(500, 'Server Error');
    const warning = await add(manager, 'mine/x');
    expect(warning).toMatch(/Server Error/);
    expect(warning).not.toMatch(/Another machine/);
    // Only the push's read fails; the pull after it would succeed and drop the change.
    t.gists.failure = null;
    vi.spyOn(t.gists.octokit.gists, 'get').mockRejectedValueOnce(httpError(500));
    expect(await manager.refreshFromGist()).toBe(false);
    expect(manager.getState().config.excludeRepos).toContain('mine/x');
    expect(manager.getStateStaleness()?.reason).toMatch(/not pushed yet/);
    expect(await manager.refreshFromGist()).toBe(true);
    expect(excluded()).toEqual(['old/x', 'mine/x']);
  });

  it('reports a 404 for the write alone as a token that may only read', async () => {
    const manager = await startProcess();
    t.gists.failure = httpError(404, 'Not Found');
    t.gists.failOnly = ['update'];
    expect(await add(manager, 'mine/x')).toMatch(/can read the state Gist g1 but not write to it \(HTTP 404\)/);
    expect(manager.isGistDegraded()).toBe(true);
    expect(manager.needsGistBootstrap()).toBe(false);
  });

  it.each(['get', 'update'])('reports a 401 from %s as a rejected token and degrades the sync', async (method) => {
    const manager = await startProcess();
    t.gists.failure = httpError(401, 'Bad credentials');
    t.gists.failOnly = [method];
    adding(manager, 'mine/x')();
    const push = manager.checkpoint();
    await expect(push).rejects.toBeInstanceOf(GistPermissionError);
    await expect(push).rejects.toThrow(/rejected the token \(HTTP 401\).*gh auth login/);
    expect(manager.isGistDegraded()).toBe(true);
    expect(manager.hasUnpushedChanges()).toBe(true);
  });
});
