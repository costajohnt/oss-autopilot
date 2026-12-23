/**
 * The digest and the search seen-set stay on the machine that made them, and
 * out of the shared Gist (#1957).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const t = {} as { gists: FakeGists; a: TempMachine; b: TempMachine };

vi.mock('./github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github.js')>()),
  getOctokit: () => t.gists.octokit,
}));

import { runStateUnlink } from '../commands/state-cmd.js';
import { isSameSyncedState, serializeSyncedState } from './local-caches.js';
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
const payload = () => t.gists.state('g1') as Partial<AgentState>;

/** A new process on `machine`, connected to the Gist. */
async function start(machine: TempMachine): Promise<StateManager> {
  vi.stubEnv('HOME', machine.home);
  resetStateManager();
  await ensureGistPersistence('token');
  return getStateManager();
}

function localCaches(machine: TempMachine): Partial<AgentState> {
  const file = path.join(machine.home, '.oss-autopilot', 'local-caches.json');
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<AgentState>;
}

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

    expect(payload().config?.excludeRepos).toEqual(['some/repo']);
    for (const key of ['lastDigest', 'lastDigestAt', 'searchSeen', 'localRepoCache']) {
      expect(payload()).not.toHaveProperty(key);
    }
    expect(AgentStateSchema.parse(payload()).searchSeen).toEqual([]);
    expect(localCaches(t.a).lastDigest?.openPRs[0].url).toBe(PR);
  });

  it('ignores only the save time when it compares two payloads', () => {
    const state = AgentStateSchema.parse(userState(MID)) as AgentState;
    const later = { ...state, lastRunAt: '2026-07-01T00:00:00.000Z' };
    const changed = { ...later, config: { ...state.config, excludeRepos: ['some/repo'] } };
    expect(isSameSyncedState(serializeSyncedState(state), serializeSyncedState(later))).toBe(true);
    expect(isSameSyncedState(serializeSyncedState(state), serializeSyncedState(changed))).toBe(false);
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
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    expect(await a.checkpoint()).toBe(true);
    expect(a.hasUnpushedChanges()).toBe(false);
    expect(update).not.toHaveBeenCalled();

    expect(payload().config?.dismissedIssues).toEqual({ [ISSUE]: MID });
    const next = await start(t.a);
    expect(next.getState().config.dismissedIssues).toEqual({ [ISSUE]: MID });
    expect(next.getState().lastDigest?.generatedAt).toBe('2026-06-02T00:00:00.000Z');
    expect(next.getState().lastDigestAt).toBe('2026-06-02T00:00:00.000Z');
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
    expect(payload().config?.excludeRepos).toEqual([]);
  });
});

describe('caches on one machine', () => {
  it('survive a Gist refresh, and a refresh takes in a newer digest of another process', async () => {
    const server = await start(t.a);
    server.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    server.setSearchSeen([seenAt(ISSUE, 2)]);
    await server.checkpoint();

    const daily = await start(t.a);
    daily.setLastDigest(digestAt('2026-06-03T00:00:00.000Z'));
    daily.setSearchSeen([seenAt(PR)]);

    expect(await server.refreshFromGist({ force: true })).toBe(true);
    expect(server.getState().lastDigest?.generatedAt).toBe('2026-06-03T00:00:00.000Z');
    expect(new Set(server.getState().searchSeen.map((entry) => entry.url))).toEqual(new Set([ISSUE, PR]));
  });

  it('are not replaced by an older digest a long-running process still holds', async () => {
    const server = await start(t.a);
    server.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    const daily = await start(t.a);
    daily.setLastDigest(digestAt('2026-06-03T00:00:00.000Z'));

    server.setSearchSeen([seenAt(ISSUE)]);
    expect(localCaches(t.a).lastDigest?.generatedAt).toBe('2026-06-03T00:00:00.000Z');
    expect(localCaches(t.a).searchSeen?.map((entry) => entry.url)).toEqual([ISSUE]);
  });

  it('come over from the state cache and from a Gist that an older release wrote', async () => {
    t.a.write('state-cache.json', { ...userState(MID), searchSeen: [seenAt(ISSUE)] });
    const digest = digestAt('2026-06-02T00:00:00.000Z');
    t.gists.setState('g1', { ...userState(MID), lastDigest: digest, lastDigestAt: digest.generatedAt } as never);

    const a = await start(t.a);
    expect(a.getState().lastDigest?.openPRs).toHaveLength(1);
    expect(a.getState().searchSeen).toHaveLength(1);
    await a.checkpoint();
    expect(payload()).not.toHaveProperty('lastDigest');
    expect((await start(t.a)).getState().lastDigest?.openPRs).toHaveLength(1);
  });

  it('are there while the Gist cannot be reached', async () => {
    const a = await start(t.a);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await a.checkpoint();
    resetStateManager();
    // No token, so no bootstrap: the state comes from this machine's copies.
    expect(getStateManager().getState().lastDigest?.openPRs).toHaveLength(1);
  });

  it('a damaged file is no error', async () => {
    t.a.write('local-caches.json', '{"lastDigest":');
    const a = await start(t.a);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    expect(localCaches(t.a).lastDigest?.openPRs).toHaveLength(1);
  });

  it('go into state.json when Gist sync is switched off', async () => {
    const a = await start(t.a);
    a.setLastDigest(digestAt('2026-06-02T00:00:00.000Z'));
    await a.checkpoint();
    await start(t.a);
    const { localStatePath } = await runStateUnlink();
    const local = JSON.parse(fs.readFileSync(localStatePath, 'utf8')) as AgentState;
    expect(local.lastDigest?.openPRs).toHaveLength(1);
  });
});
