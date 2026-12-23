/**
 * The digest and the search seen-set have a Gist file of their own, so that
 * writing them does not conflict with a change on another machine (#1957).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const t = {} as { gists: FakeGists; a: TempMachine; b: TempMachine };

vi.mock('./github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github.js')>()),
  getOctokit: () => t.gists.octokit,
}));

import { runStateUnlink } from '../commands/state-cmd.js';
import { CACHES_FILE_NAME, isSameState, serializeWithoutCaches } from './gist-caches.js';
import { AgentStateSchema } from './state-schema.js';
import { StateManager, ensureGistPersistence, getStateManager, maybeCheckpoint, resetStateManager } from './state.js';
import { makeDailyDigest, makeFetchedPR } from './test-utils.js';
import type { AgentState } from './types.js';

const MID = '2026-06-01T00:00:00.000Z';
const PR = 'https://github.com/o/r/pull/7';
const ISSUE = 'https://github.com/o/r/issues/8';

const digestAt = (generatedAt: string) => makeDailyDigest({ generatedAt, openPRs: [makeFetchedPR({ url: PR })] });
const seenAt = (url: string, daysAgo = 0) => ({
  url,
  lastSeenAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
});
const stateFile = () => t.gists.state('g1') as Partial<AgentState>;

/** A new process on `machine`, connected to the Gist. */
async function start(machine: TempMachine): Promise<StateManager> {
  vi.stubEnv('HOME', machine.home);
  resetStateManager();
  await ensureGistPersistence('token');
  return getStateManager();
}

const caches = () => JSON.parse(t.gists.gists.get('g1')?.[CACHES_FILE_NAME] ?? 'null') as Partial<AgentState> | null;

beforeEach(() => {
  t.gists = new FakeGists();
  t.a = new TempMachine();
  t.b = new TempMachine();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const state = userState(MID);
  t.gists.setState('g1', state);
  for (const machine of [t.a, t.b]) {
    machine.write('gist-id', 'g1');
    machine.write('state-cache.json', state);
  }
});

afterEach(() => {
  resetStateManager();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.a.remove();
  t.b.remove();
});

describe('Gist payload', () => {
  it('has no caches, and an older client reads it as state without them', async () => {
    const a = await start(t.a);
    a.batch(() => {
      a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
      a.setSearchSeen([seenAt(ISSUE)]);
      a.updateConfig({ excludeRepos: ['some/repo'] });
    });
    expect(await a.checkpoint()).toBe(true);

    expect(stateFile().config?.excludeRepos).toEqual(['some/repo']);
    for (const key of ['lastDigest', 'lastDigestAt', 'searchSeen', 'localRepoCache']) {
      expect(stateFile()).not.toHaveProperty(key);
    }
    expect(AgentStateSchema.parse(stateFile()).searchSeen).toEqual([]);
    expect(caches()?.lastDigest?.openPRs[0].url).toBe(PR);
  });

  it('ignores only the save time when it compares two payloads', () => {
    const state = AgentStateSchema.parse(userState(MID)) as AgentState;
    const later = { ...state, lastRunAt: '2026-07-01T00:00:00.000Z' };
    const changed = { ...later, config: { ...state.config, excludeRepos: ['some/repo'] } };
    expect(isSameState(serializeWithoutCaches(state), serializeWithoutCaches(later))).toBe(true);
    expect(isSameState(serializeWithoutCaches(state), serializeWithoutCaches(changed))).toBe(false);
  });
});

describe('two machines', () => {
  it('a new digest on one and a dismissal on the other both survive, with no conflict', async () => {
    const a = await start(t.a);
    // The first push also writes the defaults this release adds to the stored state.
    a.updateConfig({ excludeRepos: ['some/repo'] });
    await a.checkpoint();
    const b = await start(t.b);

    vi.stubEnv('HOME', t.b.home);
    const dismiss = () => b.dismissIssue(ISSUE, MID);
    dismiss();
    expect(await maybeCheckpoint(b, 'test', dismiss)).toBeNull();

    vi.stubEnv('HOME', t.a.home);
    const update = vi.spyOn(t.gists.octokit.gists, 'update');
    const read = vi.spyOn(t.gists.octokit.gists, 'get');
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    expect(await a.checkpoint()).toBe(true);
    expect(a.hasUnpushedChanges()).toBe(false);
    expect(update.mock.calls.map(([{ files }]) => Object.keys(files))).toEqual([[CACHES_FILE_NAME]]);
    expect(read).toHaveBeenCalledTimes(1);

    expect(stateFile().config?.dismissedIssues).toEqual({ [ISSUE]: MID });
    for (const machine of [t.a, t.b]) {
      const { config, lastDigest, lastDigestAt } = (await start(machine)).getState();
      expect(config.dismissedIssues).toEqual({ [ISSUE]: MID });
      expect(lastDigest?.openPRs[0].url).toBe(PR);
      expect(lastDigestAt).toBe('2026-06-02T00:00:00.000Z');
    }
  });

  it('a change that can be re-applied is compared with the Gist even when nothing differs here', async () => {
    const a = await start(t.a);
    a.updateConfig({ excludeRepos: [] });
    await a.checkpoint();
    const b = await start(t.b);
    b.updateConfig({ excludeRepos: ['some/repo'] });
    await b.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    const clear = () => a.updateConfig({ excludeRepos: [] });
    clear();
    expect(await maybeCheckpoint(a, 'test', clear)).toBeNull();
    expect(stateFile().config?.excludeRepos).toEqual([]);
  });
});

describe('the caches file', () => {
  it('is not taken back to an older digest by a process that still holds one', async () => {
    const server = await start(t.a);
    server.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await server.checkpoint();
    const daily = await start(t.b);
    daily.setLastDigest(digestAt('2026-06-03T00:00:00.000Z'));
    await daily.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    // A push of state.json reads the Gist again, so the newer digest is known after this one.
    const exclude = () => server.updateConfig({ excludeRepos: ['some/repo'] });
    exclude();
    expect(await maybeCheckpoint(server, 'test', exclude)).toBeNull();
    server.setSearchSeen([seenAt(ISSUE)]);
    await server.checkpoint();
    expect(caches()?.lastDigest?.generatedAt).toBe('2026-06-03T00:00:00.000Z');
    expect(caches()?.searchSeen?.map((entry) => entry.url)).toEqual([ISSUE]);
  });

  it.each([
    ['with state.json', true],
    ['alone', false],
  ])(
    'keeps a newer digest and search entries pushed since the last read, when it is sent %s',
    async (_, isStateSent) => {
      const server = await start(t.a);
      server.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
      await server.checkpoint();
      const other = await start(t.b);
      other.setLastDigest(digestAt('2026-06-03T00:00:00.000Z'));
      other.setSearchSeen([seenAt(PR)]);
      await other.checkpoint();

      vi.stubEnv('HOME', t.a.home);
      const record = () => server.setSearchSeen([seenAt(ISSUE)]);
      record();
      expect(await maybeCheckpoint(server, 'test', isStateSent ? record : undefined)).toBeNull();
      expect(caches()?.lastDigest?.generatedAt).toBe('2026-06-03T00:00:00.000Z');
      expect(new Set(caches()?.searchSeen?.map((entry) => entry.url))).toEqual(new Set([ISSUE, PR]));
    },
  );

  it('sent alone does not hide what another machine changed in state.json', async () => {
    const a = await start(t.a);
    a.updateConfig({ excludeRepos: ['some/repo'] });
    await a.checkpoint();
    const b = await start(t.b);
    b.dismissIssue(ISSUE, MID);
    await b.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await a.checkpoint();
    const exclude = () => a.updateConfig({ excludeRepos: ['some/repo', 'other/repo'] });
    exclude();
    expect(await maybeCheckpoint(a, 'test', exclude)).toBeNull();
    expect(stateFile().config?.dismissedIssues).toEqual({ [ISSUE]: MID });
    expect(stateFile().config?.excludeRepos).toEqual(['some/repo', 'other/repo']);
  });

  it('a digest from a clock that runs ahead does not block new ones', async () => {
    const a = await start(t.a);
    a.setLastDigest(digestAt('2999-01-01T00:00:00.000Z'));
    await a.checkpoint();
    const b = await start(t.b);
    expect(b.getState().lastDigest?.openPRs).toHaveLength(1);
    b.setLastDigest(digestAt('2026-06-03T00:00:00.000Z'));
    await b.checkpoint();
    expect(caches()?.lastDigest?.generatedAt).toBe('2026-06-03T00:00:00.000Z');
  });

  it('is left alone when it cannot be read and this machine has no digest', async () => {
    const files = t.gists.gists.get('g1');
    if (files) files[CACHES_FILE_NAME] = '{"lastDigest":{"generatedAt":7}}';
    const a = await start(t.a);
    a.updateConfig({ excludeRepos: ['some/repo'] });
    await a.checkpoint();
    expect(stateFile().config?.excludeRepos).toEqual(['some/repo']);
    expect(caches()).toEqual({ lastDigest: { generatedAt: 7 } });
  });

  it('comes from the state.json an older release wrote, which then loses the caches', async () => {
    const digest = digestAt('2026-06-02T00:00:00.000Z');
    const old = {
      ...userState(MID),
      lastDigest: digest,
      lastDigestAt: digest.generatedAt,
      searchSeen: [seenAt(ISSUE)],
    };
    t.gists.setState('g1', old);
    const a = await start(t.a);
    expect(a.getState().lastDigest?.openPRs).toHaveLength(1);
    await a.checkpoint();
    expect(stateFile()).not.toHaveProperty('lastDigest');
    expect(caches()?.lastDigest?.openPRs).toHaveLength(1);
    expect(caches()?.searchSeen).toHaveLength(1);
  });

  it('gives way to a newer digest an older release writes later', async () => {
    const a = await start(t.a);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await a.checkpoint();
    t.gists.setState('g1', { ...userState(MID), lastDigest: digestAt('2026-06-03T00:00:00.000Z') });
    expect((await start(t.b)).getState().lastDigest?.generatedAt).toBe('2026-06-03T00:00:00.000Z');
  });

  it('drops search entries that no longer count', async () => {
    const a = await start(t.a);
    a.setSearchSeen([seenAt(PR, 30), seenAt(ISSUE)]);
    await a.checkpoint();
    expect(caches()?.searchSeen?.map((entry) => entry.url)).toEqual([ISSUE]);
  });

  it('is in the copy a machine works on while the Gist cannot be reached', async () => {
    const a = await start(t.a);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await a.checkpoint();
    await start(t.b);
    resetStateManager();
    // No token, so no bootstrap: the state comes from this machine's cache.
    expect(getStateManager().getState().lastDigest?.openPRs).toHaveLength(1);
  });

  it('is no error when it is damaged, and is written again', async () => {
    const a = await start(t.a);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await a.checkpoint();
    const files = t.gists.gists.get('g1');
    if (files) files[CACHES_FILE_NAME] = '{"lastDigest":';
    const b = await start(t.b);
    b.setLastDigest(digestAt('2026-06-03T00:00:00.000Z'));
    expect(await b.checkpoint()).toBe(true);
    expect(caches()?.lastDigest?.openPRs).toHaveLength(1);
  });

  it('is written with a Gist created from local state', async () => {
    t.gists.gists.clear();
    t.a.write('state-cache.json', { ...userState(MID), lastDigest: digestAt('2026-06-02T00:00:00.000Z') });
    const a = await start(t.a);
    expect(a.getState().lastDigest?.openPRs).toHaveLength(1);
    const created = t.gists.gists.get('created-1');
    expect(created?.['state.json']).not.toContain('lastDigest');
    expect(created?.[CACHES_FILE_NAME]).toContain(PR);
  });

  it('goes into state.json when Gist sync is switched off', async () => {
    const a = await start(t.a);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await a.checkpoint();
    await start(t.a);
    const { localStatePath } = await runStateUnlink();
    const local = JSON.parse(fs.readFileSync(localStatePath, 'utf8')) as AgentState;
    expect(local.lastDigest?.openPRs).toHaveLength(1);
  });
});

it('a Gist whose state.json is damaged is compared again, not taken for up to date', () => {
  expect(isSameState('{}', '{"version":')).toBe(false);
});
