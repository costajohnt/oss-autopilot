/**
 * What a machine that syncs through a Gist does when the Gist cannot be used
 * (#2155), is gone (#2158), or is joined or left (#2157). Each test follows
 * the files in a throwaway data directory across several processes.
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
import { runSetup } from '../commands/setup.js';
import { runStateSync, runStateUnlink } from '../commands/state-cmd.js';
import {
  StateManager,
  bootstrapGistBestEffort,
  ensureGistPersistence,
  getStateManager,
  resetStateManager,
} from './state.js';
import { takeStateNotices } from './state-notices.js';

const OLD = '2026-01-01T00:00:00.000Z';
const MID = '2026-06-01T00:00:00.000Z';
const NEW = '2026-12-01T00:00:00.000Z';

const forbidden = () => Object.assign(new Error('Forbidden'), { status: 403 });
const offline = () => Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });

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

/** The machine that created Gist `g1`: a cache and a saved ID, no state.json. */
function creatorMachine(): void {
  const state = userState(MID, { excludeRepos: ['old/exclusion'] });
  t.gists.setState('g1', state);
  t.machine.write('gist-id', 'g1');
  t.machine.write('state-cache.json', state);
}

describe('a Gist machine without a usable Gist (#2155)', () => {
  it('keeps its settings and its Gist mode through a write without a token', async () => {
    creatorMachine();
    expect(await ensureGistPersistence(null)).toBe('no-token');
    await runConfig({ key: 'exclude-repo', value: 'q/r' });

    expect(t.machine.has('state.json')).toBe(false);
    const cached = t.machine.readState('state-cache.json').config;
    expect(cached.excludeRepos).toEqual(['old/exclusion', 'q/r']);
    expect(cached).toMatchObject({ persistence: 'gist', setupComplete: true, githubUsername: 'me' });

    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    // The change made offline is taken in, not written over (#2155).
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['old/exclusion', 'q/r']);
    expect(getStateManager().getState().config.excludeRepos).toEqual(['old/exclusion', 'q/r']);
    const [notice] = takeStateNotices();
    expect(notice).toContain('Added from this machine: excludeRepos: q/r');
    const keptPath = /kept at (\S+?)\.$/.exec(notice)?.[1] ?? '';
    expect(JSON.parse(fs.readFileSync(keptPath, 'utf8'))).toMatchObject({
      config: { excludeRepos: ['old/exclusion', 'q/r'] },
    });
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it('takes in what was changed in a network outage once the Gist is back, in the same process too', async () => {
    creatorMachine();
    t.gists.failure = offline();
    expect(await ensureGistPersistence('token')).toBe('degraded');
    await runConfig({ key: 'exclude-repo', value: 'q/r' });
    t.gists.failure = null;
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['old/exclusion', 'q/r']);
  });

  it('ignores a damaged state.json left over from before the Gist, and its backups', async () => {
    creatorMachine();
    fs.mkdirSync(t.machine.file('backups'));
    t.machine.write('backups/state-2026-01-01.json', userState(OLD, { persistence: 'local' }));
    for (const damaged of ['{broken', JSON.stringify({ version: 4, config: { persistence: 'gist', languages: 1 } })]) {
      t.machine.write('state.json', damaged);
      fs.utimesSync(t.machine.file('state.json'), new Date(OLD), new Date(OLD));
      startProcess();
      expect(getStateManager().getState().config.excludeRepos).toEqual(['old/exclusion']);
      expect(getStateManager().isGistDegraded()).toBe(true);
      expect(t.machine.read('state.json')).toBe(damaged);

      startProcess();
      expect(await ensureGistPersistence('token')).toBe('gist');
      expect(t.machine.has('state.json')).toBe(false);
      expect(takeStateNotices()).toEqual([expect.stringMatching(/left over.*Nothing was lost/)]);
    }
  });

  it('follows another process that unlinked the Gist, or that cleared the files to start over', async () => {
    creatorMachine();
    const server = getStateManager();
    startProcess();
    await runStateUnlink();
    expect(server.reloadIfChanged()).toBe(true);
    server.updateConfig({ minStars: 7 });
    expect(t.machine.readState('state.json').config).toMatchObject({ persistence: 'local', minStars: 7 });

    for (const name of ['state.json', 'state-cache.json.unlinked']) fs.rmSync(t.machine.file(name));
    t.machine.write('gist-id', 'g1');
    const blank = new StateManager();
    expect(blank.isMissingLocalCopy()).toBe(true);
    fs.rmSync(t.machine.file('gist-id'));
    blank.reloadIfChanged();
    expect(() => {
      blank.updateConfig({ minStars: 7 });
    }).not.toThrow();
  });

  it('stays in Gist mode when the shared state itself says local (#2157)', async () => {
    creatorMachine();
    t.gists.setState('g1', userState(NEW, { persistence: 'local' }));
    await ensureGistPersistence('token');
    startProcess();
    expect(await ensureGistPersistence(null)).toBe('no-token');
    startProcess();
    await ensureGistPersistence('token');
    await runConfig({ key: 'exclude-repo', value: 'q/r' });
    expect(t.gists.state('g1').config.persistence).toBe('gist');
  });

  it('does the same when the API refuses Gist access with a 403', async () => {
    creatorMachine();
    t.gists.failure = forbidden();
    expect(await bootstrapGistBestEffort(() => Promise.resolve('token'))).toMatch(/LOCAL-ONLY/);
    await runConfig({ key: 'exclude-repo', value: 'q/r' });
    expect(t.machine.has('state.json')).toBe(false);
    expect(t.machine.readState('state-cache.json').config.excludeRepos).toEqual(['old/exclusion', 'q/r']);

    t.gists.failure = null;
    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
  });

  it('reads the cache, not a state.json left over from before the Gist', () => {
    creatorMachine();
    const leftover = userState(OLD, { excludeRepos: [] });
    t.machine.write('state.json', leftover);

    const manager = getStateManager();
    expect(manager.getState().config.excludeRepos).toEqual(['old/exclusion']);
    expect(manager.isGistDegraded()).toBe(true);
    expect(manager.getGistHealth().degraded).toMatchObject({ cause: 'configured-but-local' });
    manager.updateConfig({ minStars: 7 });
    expect(t.machine.readState('state.json')).toEqual(leftover);
    expect(t.machine.readState('state-cache.json').config.minStars).toBe(7);
  });

  it('reads state.json when it was saved after the cache, i.e. sync was just switched on', () => {
    t.machine.write('state-cache.json', userState(OLD, { excludeRepos: ['stale/entry'] }));
    t.machine.write('state.json', userState(NEW, { excludeRepos: ['live/entry'] }));
    expect(getStateManager().getState().config.excludeRepos).toEqual(['live/entry']);
  });

  it('leaves a local-mode state.json in charge whatever cache lies beside it', () => {
    t.machine.write('state-cache.json', userState(NEW, { excludeRepos: ['stale/entry'] }));
    t.machine.write('state.json', userState(OLD, { excludeRepos: ['live/entry'], persistence: 'local' }));
    const manager = getStateManager();
    expect(manager.getState().config.excludeRepos).toEqual(['live/entry']);
    manager.updateConfig({ minStars: 7 });
    expect(t.machine.readState('state.json').config.minStars).toBe(7);
  });

  it('stays a Gist machine when another machine synced `persistence: local` into the shared state', () => {
    t.machine.write('state.json', userState(OLD));
    t.machine.write('state-cache.json', userState(MID, { persistence: 'local' }));
    const manager = getStateManager();
    expect(manager.getGistHealth().degraded).toMatchObject({ cause: 'configured-but-local' });
    manager.updateConfig({ minStars: 7 });
    expect(t.machine.readState('state-cache.json').config).toMatchObject({ persistence: 'gist', minStars: 7 });
  });

  it('loads a cache that says local mode instead of starting empty when state.json is missing', () => {
    t.machine.write('state-cache.json', userState(MID, { excludeRepos: ['a/b'], persistence: 'local' }));
    const manager = getStateManager();
    manager.updateConfig({ minStars: 7 });
    expect(t.machine.readState('state.json').config).toMatchObject({ excludeRepos: ['a/b'], minStars: 7 });
  });

  it('refuses to save when there is no copy of the state at all', () => {
    t.machine.write('gist-id', 'g1');
    const manager = getStateManager();
    expect(manager.isMissingLocalCopy()).toBe(true);
    expect(() => manager.updateConfig({ minStars: 7 })).toThrow(/Nothing was saved/);
    expect(t.machine.has('state.json')).toBe(false);
    expect(t.machine.has('state-cache.json')).toBe(false);
  });

  it('refuses the same way when a network failure degrades the bootstrap', async () => {
    t.machine.write('gist-id', 'g1');
    t.gists.failure = offline();
    expect(await ensureGistPersistence('token')).toBe('degraded');
    expect(() => getStateManager().updateConfig({ minStars: 7 })).toThrow(/Nothing was saved/);
    expect(t.machine.has('state-cache.json')).toBe(false);
  });

  it('fails loudly when the cache, its only copy, cannot be written', () => {
    creatorMachine();
    const manager = getStateManager();
    fs.rmSync(t.machine.file('state-cache.json'));
    fs.mkdirSync(t.machine.file('state-cache.json'));
    expect(() => manager.updateConfig({ minStars: 7 })).toThrow();
  });

  it('picks up what another process saved to the cache', () => {
    creatorMachine();
    const manager = getStateManager();
    expect(manager.reloadIfChanged()).toBe(false);
    const other = new StateManager();
    other.updateConfig({ minStars: 7 });
    expect(manager.reloadIfChanged()).toBe(true);
    expect(manager.getState().config.minStars).toBe(7);
  });

  it('repairs a damaged cache from the Gist and keeps the damaged copy', async () => {
    creatorMachine();
    t.machine.write('state-cache.json', '{broken');
    expect(getStateManager().isMissingLocalCopy()).toBe(true);
    const kept = fs.readdirSync(t.machine.dataDir).filter((name) => name.startsWith('state-cache.json.rejected-'));
    expect(kept.map((name) => t.machine.read(name))).toEqual(['{broken']);

    startProcess();
    expect(await ensureGistPersistence('token')).toBe('gist');
    expect(t.machine.readState('state-cache.json').config.excludeRepos).toEqual(['old/exclusion']);
  });
});

const excluded = () => getStateManager().getState().config.excludeRepos;

/** A stamp later than any save made in the test so far. */
function soon(): string {
  const at = new Date(Date.now() + 5000);
  return at.toISOString();
}

/** One command without a token, in its own process. */
async function offlineCommand(repo: string): Promise<void> {
  startProcess();
  await ensureGistPersistence(null);
  await runConfig({ key: 'exclude-repo', value: repo });
}

/** What a server in healthy Gist mode does to the cache between two commands. */
function serverRefreshesCache(): void {
  t.machine.write('state-cache.json', { ...t.gists.state('g1'), lastRunAt: soon() });
}

describe('several writers on one machine', () => {
  it('takes plain settings from the newer of its two copies, whichever that is', () => {
    creatorMachine();
    t.machine.write('state-unsynced.json', userState(NEW, { minStars: 7 }));
    expect(getStateManager().getState().config.minStars).toBe(7);
    startProcess();
    t.machine.write('state-cache.json', userState(soon(), { minStars: 3 }));
    expect(getStateManager().getState().config.minStars).toBe(3);
  });

  it('keeps an offline change when the cache is refreshed before the next offline change', async () => {
    creatorMachine();
    await offlineCommand('first/offline');
    const held = t.machine.read('state-unsynced.json');
    serverRefreshesCache();
    await offlineCommand('second/offline');
    expect(excluded()).toEqual(['old/exclusion', 'first/offline', 'second/offline']);
    // Its other changes are not merged, so the first copy is kept whole.
    const kept = fs.readdirSync(t.machine.dataDir).filter((name) => name.startsWith('state-unsynced.json.rejected-'));
    expect(kept.map((name) => t.machine.read(name))).toEqual([held]);

    startProcess();
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['old/exclusion', 'first/offline', 'second/offline']);
  });

  it('exports an offline change the cache no longer has, and does not merge it again after a re-link', async () => {
    creatorMachine();
    await offlineCommand('first/offline');
    serverRefreshesCache();
    startProcess();
    await ensureGistPersistence(null);
    await runStateUnlink();
    expect(t.machine.readState('state.json').config.excludeRepos).toEqual(['old/exclusion', 'first/offline']);
    expect(t.machine.has('state-unsynced.json')).toBe(false);
  });

  it.each(['none', 'other'])('keeps it when the Gist was deleted too (Gist found instead: %s)', async (found) => {
    creatorMachine();
    await offlineCommand('first/offline');
    serverRefreshesCache();
    t.gists.gists.clear();
    if (found === 'other') t.gists.setState('other', userState(OLD));
    startProcess();
    await ensureGistPersistence('token');
    const id = found === 'other' ? 'other' : 'created-1';
    expect(t.gists.state(id).config.excludeRepos).toEqual(['old/exclusion', 'first/offline']);
  });

  it('does not repeat a merge that a later push completed', async () => {
    creatorMachine();
    await offlineCommand('first/offline');
    startProcess();
    t.gists.failure = offline();
    t.gists.failOnly = ['update'];
    await ensureGistPersistence('token');
    t.gists.failure = null;
    expect(await getStateManager().checkpoint()).toBe(true);
    expect(t.machine.has('state-unsynced.json')).toBe(false);

    getStateManager().updateConfig({ excludeRepos: [] });
    await getStateManager().checkpoint();
    startProcess();
    await ensureGistPersistence('token');
    expect(excluded()).toEqual([]);
  });

  it('leaves a change saved during the merge for the next sync', async () => {
    creatorMachine();
    await offlineCommand('first/offline');
    const { update } = t.gists.octokit.gists;
    t.gists.octokit.gists.update = (params) => {
      const during = userState(soon(), { excludeRepos: ['old/exclusion', 'first/offline', 'during/merge'] });
      t.machine.write('state-unsynced.json', during);
      return update(params);
    };
    startProcess();
    await ensureGistPersistence('token');
    expect(t.machine.readState('state-unsynced.json').config.excludeRepos).toContain('during/merge');
    t.gists.octokit.gists.update = update;
    startProcess();
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config.excludeRepos).toContain('during/merge');
  });

  it('a server still in local mode does not write state.json back after a command joined the Gist', async () => {
    t.gists.setState('g1', userState(OLD));
    t.machine.write('state.json', userState(MID, { persistence: 'local' }));
    const server = getStateManager();
    startProcess();
    await runSetup({ set: ['persistence=gist'] });
    startProcess();
    await ensureGistPersistence('token');

    expect(() => {
      server.updateConfig({ minStars: 7 });
    }).toThrow(/switched this machine to Gist sync/);
    expect(t.machine.has('state.json')).toBe(false);
    expect(server.reloadIfChanged()).toBe(true);
    expect(server.isGistDegraded()).toBe(true);
    server.updateConfig({ excludeRepos: ['from/server'] });
    startProcess();
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['from/server']);
  });
});

describe('a state Gist that was deleted (#2158)', () => {
  it('is created again from the cache, which is not emptied, and the user is told once', async () => {
    creatorMachine();
    t.gists.gists.clear();
    expect(await ensureGistPersistence('token')).toBe('gist');

    expect(t.gists.state('created-1').config.excludeRepos).toEqual(['old/exclusion']);
    expect(t.machine.readState('state-cache.json').config.excludeRepos).toEqual(['old/exclusion']);
    expect(t.machine.read('gist-id')).toBe('created-1');
    expect(takeStateNotices()).toEqual([expect.stringMatching(/state Gist g1 no longer exists.*created-1/)]);
    expect(takeStateNotices()).toEqual([]);
  });

  it('is filled from the cache, not from an older state.json', async () => {
    creatorMachine();
    t.machine.write('state.json', userState(OLD, { excludeRepos: ['older/entry'] }));
    t.gists.gists.clear();
    await ensureGistPersistence('token');
    expect(t.gists.state('created-1').config.excludeRepos).toEqual(['old/exclusion']);
  });

  it('keeps a copy of the cache and its exclusions when a newer state Gist is found', async () => {
    creatorMachine();
    t.gists.gists.clear();
    t.gists.setState('other', userState(NEW, { excludeRepos: ['other/entry'], minStars: 3 }));
    await ensureGistPersistence('token');

    expect(t.gists.state('other').config).toMatchObject({
      excludeRepos: ['other/entry', 'old/exclusion'],
      minStars: 3,
    });
    const [notice] = takeStateNotices();
    const keptPath = /kept at (\S+?)\.$/.exec(notice)?.[1] ?? '';
    expect(JSON.parse(fs.readFileSync(keptPath, 'utf8'))).toMatchObject({ lastRunAt: MID });
    expect(t.machine.read('gist-id')).toBe('other');
  });

  it('merges the cache into the other Gist on a later run when the first push failed', async () => {
    creatorMachine();
    t.gists.gists.clear();
    t.gists.setState('other', userState(NEW));
    t.gists.failure = offline();
    t.gists.failOnly = ['update'];
    await ensureGistPersistence('token');
    t.gists.failure = null;
    startProcess();
    await ensureGistPersistence('token');
    expect(t.gists.state('other').config.excludeRepos).toEqual(['old/exclusion']);
  });

  it('stays in Gist mode when there was nothing to fill the new one from', async () => {
    t.machine.write('gist-id', 'g1');
    await ensureGistPersistence('token');
    startProcess();
    expect(await ensureGistPersistence(null)).toBe('no-token');
    expect(t.gists.state('created-1').config.persistence).toBe('gist');
    expect(takeStateNotices()).toEqual([expect.stringContaining('starts empty')]);
  });
});

describe('turning Gist sync on when a Gist already exists (#2157)', () => {
  const pr = 'https://github.com/o/r/pull/1';
  const issue = 'https://github.com/o/r/issues/2';

  function localMachine(config: Parameters<typeof userState>[1] = {}): void {
    t.machine.write('state.json', userState(NEW, config));
  }

  it("adds this machine's exclusions, bans, keepForks, dismissals and shelves to the Gist", async () => {
    t.gists.setState(
      'g1',
      userState(OLD, { excludeRepos: ['gist/entry'], aiPolicyBlocklist: ['Ban/Both'], minStars: 9 }),
    );
    localMachine({
      excludeRepos: ['local/entry', 'GIST/entry'],
      excludeOrgs: ['badorg'],
      aiPolicyBlocklist: ['ban/both', 'ban/local'],
      keepForks: ['keep/fork'],
      dismissedIssues: { [issue]: MID },
      shelvedPRUrls: [pr],
      minStars: 1,
    });
    await ensureGistPersistence('token');

    const { config } = t.gists.state('g1');
    expect(config).toMatchObject({
      excludeRepos: ['gist/entry', 'local/entry'],
      excludeOrgs: ['badorg'],
      aiPolicyBlocklist: ['Ban/Both', 'ban/local'],
      keepForks: ['keep/fork'],
      dismissedIssues: { [issue]: MID },
      shelvedPRUrls: [pr],
      minStars: 9,
    });
    expect(getStateManager().getState().config.excludeRepos).toEqual(['gist/entry', 'local/entry']);
    const [notice] = takeStateNotices();
    expect(notice).toMatch(/existing state Gist g1/);
    expect(notice).toContain('excludeRepos: local/entry');
    expect(notice).toContain('aiPolicyBlocklist: ban/local');
  });

  it('does not bring back a default ban the user removed elsewhere, or an older dismissal', async () => {
    t.gists.setState('g1', userState(OLD, { aiPolicyBlocklist: [], dismissedIssues: { [issue]: NEW } }));
    localMachine({ aiPolicyBlocklist: ['matplotlib/matplotlib'], dismissedIssues: { [issue]: MID } });
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config).toMatchObject({ aiPolicyBlocklist: [], dismissedIssues: { [issue]: NEW } });
    expect(t.gists.calls).not.toContain('update');
  });

  it('merges only once: a later removal on another machine stays removed', async () => {
    t.gists.setState('g1', userState(OLD));
    localMachine({ excludeRepos: ['local/entry'] });
    await ensureGistPersistence('token');
    const later = new Date(Date.now() + 60_000);
    t.gists.setState('g1', userState(later.toISOString(), { excludeRepos: [] }));

    startProcess();
    await ensureGistPersistence('token');
    expect(getStateManager().getState().config.excludeRepos).toEqual([]);
  });

  it('merges when the Gist ID was written by hand, as the discovery error tells the user to', async () => {
    t.gists.setState('g1', userState(OLD));
    localMachine({ excludeRepos: ['local/entry'] });
    t.machine.write('gist-id', 'g1');
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['local/entry']);
  });

  it('keeps state.json as a renamed copy, so an old one cannot come back', async () => {
    t.gists.setState('g1', userState(OLD));
    localMachine({ minStars: 1 });
    await ensureGistPersistence('token');
    expect(t.machine.has('state.json')).toBe(false);
    expect(t.machine.readState('state.json.pre-gist-migration').config.minStars).toBe(1);
  });

  it('merges on the next run when another machine pushed during the merge', async () => {
    t.gists.setState('g1', userState(OLD));
    localMachine({ excludeRepos: ['local/entry'] });
    const later = new Date(Date.now() + 60_000);
    let reads = 0;
    const { get } = t.gists.octokit.gists;
    t.gists.octokit.gists.get = (params) => {
      reads++;
      if (reads === 2) t.gists.setState('g1', userState(later.toISOString(), { excludeRepos: ['theirs/entry'] }));
      return get(params);
    };
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['theirs/entry']);
    startProcess();
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['theirs/entry', 'local/entry']);
  });

  it.each([OLD, NEW])(
    'tries again on the next run when the merge could not be pushed (Gist from %s)',
    async (gistAt) => {
      t.gists.setState('g1', userState(gistAt));
      localMachine({ excludeRepos: ['local/entry'] });
      t.gists.failure = offline();
      t.gists.failOnly = ['update'];
      await ensureGistPersistence('token');
      expect(getStateManager().getState().config.excludeRepos).toEqual(['local/entry']);
      expect(getStateManager().hasUnpushedChanges()).toBe(true);
      startProcess();
      // Offline in between: the exclusion still applies.
      expect(getStateManager().getState().config.excludeRepos).toEqual(['local/entry']);

      t.gists.failure = null;
      startProcess();
      await ensureGistPersistence('token');
      expect(t.gists.state('g1').config.excludeRepos).toEqual(['local/entry']);
      expect(t.machine.read('gist-id')).toBe('g1');
    },
  );

  it('carries over what a machine that had fallen out of sync excluded meanwhile', async () => {
    // The state #2155 left behind: still linked, but running on its own state.json.
    creatorMachine();
    t.machine.write('state.json', userState(NEW, { excludeRepos: ['meanwhile/entry'] }));
    await ensureGistPersistence('token');
    expect(t.gists.state('g1').config.excludeRepos).toEqual(['old/exclusion', 'meanwhile/entry']);
  });
});

describe('leaving the Gist (#2157)', () => {
  it('setup --set persistence=local switches this machine with its data and leaves the Gist alone', async () => {
    creatorMachine();
    await ensureGistPersistence('token');
    const result = await runSetup({ set: ['persistence=local'] });
    expect(result).toMatchObject({ success: true, settings: { persistence: 'local' } });
    expect(t.gists.state('g1').config.persistence).toBe('gist');
    expect(t.machine.has('gist-id')).toBe(false);
    expect(t.machine.has('state-cache.json')).toBe(false);

    startProcess();
    expect(await ensureGistPersistence('token')).toBe('local-mode');
    expect(getStateManager().getState().config).toMatchObject({
      persistence: 'local',
      excludeRepos: ['old/exclusion'],
    });
  });

  it('switches a machine whose state.json still says gist', async () => {
    creatorMachine();
    t.machine.write('state.json', userState(OLD));
    await ensureGistPersistence('token');
    await runConfig({ key: 'persistence', value: 'local' });
    startProcess();
    expect(await ensureGistPersistence('token')).toBe('local-mode');
    expect(getStateManager().getState().config.excludeRepos).toEqual(['old/exclusion']);
  });

  it('still syncs the settings given with it', async () => {
    creatorMachine();
    await ensureGistPersistence('token');
    await runSetup({ set: ['minStars=7', 'persistence=local'] });
    expect(t.gists.state('g1').config).toMatchObject({ minStars: 7, persistence: 'gist' });
    expect(t.machine.readState('state.json').config).toMatchObject({ minStars: 7, persistence: 'local' });
  });

  it('state --unlink exports the cache when the Gist is refused', async () => {
    creatorMachine();
    t.gists.failure = forbidden();
    await bootstrapGistBestEffort(() => Promise.resolve('token'));
    expect(await runStateUnlink()).toMatchObject({ unlinked: true });
    expect(t.machine.readState('state.json').config).toMatchObject({
      persistence: 'local',
      excludeRepos: ['old/exclusion'],
      githubUsername: 'me',
    });
    expect(t.machine.has('gist-id')).toBe(false);
  });

  it('state --unlink says when it had to export an older copy, and only then', async () => {
    creatorMachine();
    await ensureGistPersistence(null);
    const exported = await runStateUnlink();
    expect(exported.warning).toContain(MID);
    startProcess();
    fs.rmSync(t.machine.file('state.json'));
    creatorMachine();
    await ensureGistPersistence('token');
    expect(await runStateUnlink()).not.toHaveProperty('warning');
  });

  it('state --unlink refuses, and stays linked, without a local copy', async () => {
    t.machine.write('gist-id', 'g1');
    t.gists.failure = forbidden();
    await bootstrapGistBestEffort(() => Promise.resolve('token'));
    await expect(runStateUnlink()).rejects.toThrow(/Refusing to unlink/);
    expect(t.machine.has('gist-id')).toBe(true);
    expect(t.machine.has('state.json')).toBe(false);
  });

  it('state --sync without a token is an error, not "nothing to sync"', async () => {
    creatorMachine();
    await ensureGistPersistence(null);
    await expect(runStateSync()).rejects.toThrow(/nothing was pushed/);
  });
});
