/**
 * Guards on the state files that nothing else checked (#2187): each test here
 * fails when one specific line of the persistence layer is removed.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

/** Make the next `method` call on `state.json` fail with `code`. */
const faults = vi.hoisted(() => ({ next: null as { method: string; code: string } | null }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const guard =
    (method: 'readFileSync' | 'statSync') =>
    (...args: unknown[]): unknown => {
      if (faults.next?.method === method && String(args[0]).endsWith('/state.json')) {
        const { code } = faults.next;
        faults.next = null;
        throw Object.assign(new Error(`${code}: ${method}`), { code });
      }
      return (actual[method] as (...a: unknown[]) => unknown)(...args);
    };
  const patched = { ...actual, readFileSync: guard('readFileSync'), statSync: guard('statSync') };
  return { ...patched, default: patched };
});

import { GistStateStore, type OctokitLike } from './gist-state-store.js';
import { StateManager } from './state.js';
import { atomicWriteFileSync, createFreshState, loadState, saveState } from './state-persistence.js';
import { serializeState } from './state-prune.js';

const NOW = '2026-12-01T00:00:00.000Z';
const modeOf = (file: string) => fs.lstatSync(file).mode & 0o777;
const edited = (minStars: number) => serializeState(userState(NOW, { minStars }));

const t = {} as { machine: TempMachine };

beforeEach(() => {
  t.machine = new TempMachine();
  vi.stubEnv('HOME', t.machine.home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  faults.next = null;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.machine.remove();
});

function writeBackup(name: string, content: unknown): void {
  fs.mkdirSync(t.machine.file('backups'), { recursive: true });
  t.machine.write(path.join('backups', name), content);
}

describe('backups', () => {
  it('prunes the oldest ones and keeps the one just made', () => {
    const names = Array.from({ length: 12 }, (_, i) => `state-2024-01-${String(i + 1).padStart(2, '0')}T00-00-00.json`);
    for (const name of names) writeBackup(name, userState(NOW));
    t.machine.write('state.json', userState(NOW, { persistence: 'local' }));
    saveState(createFreshState());

    const kept = new Set(fs.readdirSync(t.machine.file('backups')));
    expect(names.filter((name) => kept.has(name))).toEqual(names.slice(3));
    // Nine of the old ones, and the one just made.
    expect(kept.size).toBe(10);
  });

  it('are owner-only even when state.json was not', () => {
    t.machine.write('state.json', userState(NOW, { persistence: 'local' }));
    fs.chmodSync(t.machine.file('state.json'), 0o644);
    saveState(createFreshState());
    const [backup] = fs.readdirSync(t.machine.file('backups'));
    const backupFile = t.machine.file(path.join('backups', backup));
    expect(modeOf(backupFile)).toBe(0o600);
  });

  it('atomicWriteFileSync writes owner-only when no mode is given', () => {
    atomicWriteFileSync(t.machine.file('any.json'), '{}');
    expect(modeOf(t.machine.file('any.json'))).toBe(0o600);
  });
});

describe('the first save after the load itself rewrote state.json', () => {
  it.each([
    ['unparseable', '{broken'],
    ['structurally invalid', JSON.stringify({ version: 4, config: null })],
  ])('succeeds after an %s file was restored from a backup', (_kind, content) => {
    writeBackup('state-2024-01-01T00-00-00.json', userState(NOW, { persistence: 'local' }));
    t.machine.write('state.json', content);
    const { fileId, state } = loadState();
    expect(state.config.githubUsername).toBe('me');
    expect(() => saveState(state, fileId)).not.toThrow();
  });

  it('succeeds after a schema upgrade', () => {
    t.machine.write('state.json', { ...userState(NOW, { persistence: 'local' }), version: 3 });
    const { fileId, state } = loadState();
    expect(t.machine.readState('state.json').version).toBe(4);
    expect(() => saveState(state, fileId)).not.toThrow();
  });
});

describe('a reload that hits a file system error', () => {
  let manager: StateManager;

  beforeEach(() => {
    t.machine.write('state.json', userState(NOW, { persistence: 'local' }));
    manager = new StateManager();
    // Someone else saved, so the reload has something to read.
    t.machine.write('state.json', userState(NOW, { persistence: 'local', minStars: 7 }));
  });

  it('reports a read error that is not transient instead of retrying it', () => {
    faults.next = { method: 'readFileSync', code: 'EIO' };
    expect(() => manager.reloadIfChanged()).toThrow('EIO');
  });

  it('retries a transient one', () => {
    faults.next = { method: 'readFileSync', code: 'EMFILE' };
    expect(manager.reloadIfChanged()).toBe(true);
    expect(manager.getState().config.minStars).toBe(7);
  });

  it('does not take a failed stat for a deleted file', () => {
    faults.next = { method: 'statSync', code: 'EIO' };
    expect(() => manager.reloadIfChanged()).toThrow('EIO');
  });
});

describe('the Gist store baseline', () => {
  let gists: FakeGists;
  let store: GistStateStore;

  beforeEach(() => {
    gists = new FakeGists();
    store = new GistStateStore(gists.octokit as unknown as OctokitLike);
  });

  it.each([
    ['blank', () => store.bootstrap()],
    ['seeded', () => store.bootstrapWithMigration(userState(NOW))],
  ])('lets a process push repeatedly to a Gist it created %s', async (_kind, bootstrap) => {
    await bootstrap();
    for (const minStars of [1, 2]) {
      store.setState(edited(minStars));
      expect(await store.push()).toBe(true);
    }
    expect(gists.state('created-1').config.minStars).toBe(2);
  });

  it.each(['bootstrap', 'bootstrapWithMigration'] as const)(
    'refuses to push after %s could not read the saved Gist',
    async (method) => {
      gists.setState('g1', userState(NOW));
      t.machine.write('gist-id', 'g1');
      gists.failure = Object.assign(new Error('Server Error'), { status: 500 });
      gists.failOnly = ['get'];
      await store[method](userState(NOW));
      expect(store.getGistId()).toBeNull();
      store.setState(edited(1));
      await expect(store.push()).rejects.toThrow('cannot push before bootstrap');
    },
  );

  it.each(['bootstrap', 'bootstrapWithMigration'] as const)(
    '%s saves the ID of a Gist it found, so the next run does not search',
    async (method) => {
      gists.setState('g1', userState(NOW));
      await store[method](userState(NOW));
      expect(t.machine.read('gist-id')).toBe('g1');
    },
  );

  it.each(['bootstrap', 'bootstrapWithMigration'] as const)(
    '%s reports a 403 rate limit as one, not as a missing gist scope',
    async (method) => {
      gists.failure = Object.assign(new Error('API rate limit exceeded for user'), { status: 403 });
      await expect(store[method](userState(NOW))).rejects.toBe(gists.failure);
    },
  );
});
