/** What happened to the user's state reaches them once, in whichever JSON result comes next (#2183). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { TempMachine, userState } from '../test-lib/fake-gists.js';

vi.mock('./auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./auth.js')>()),
  detectGitHubUsername: () => Promise.resolve('someone'),
}));

import { runStartup } from '../commands/startup.js';
import { outputJson, outputJsonError } from '../formatters/json.js';
import { bootstrapGistBestEffort, getStateManager, resetStateManager } from './state.js';
import { peekStateNotices, recordStateNotice, takeStateNotices } from './state-notices.js';

const t = {} as { machine: TempMachine; log: ReturnType<typeof vi.spyOn> };

interface Envelope {
  data?: unknown;
  stateNotices?: string[];
}
const lastEnvelope = () => JSON.parse(String(t.log.mock.calls.at(-1)?.[0])) as Envelope;

beforeEach(() => {
  t.machine = new TempMachine();
  vi.stubEnv('HOME', t.machine.home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  t.log = vi.spyOn(console, 'log').mockImplementation(() => {});
  resetStateManager();
});

afterEach(() => {
  resetStateManager();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.machine.remove();
});

describe('a damaged state.json', () => {
  it('restored from a backup by one command is in every JSON result until startup has shown it', () => {
    fs.mkdirSync(t.machine.file('backups'));
    t.machine.write('backups/state-2026-01-01.json', userState('2026-01-01T00:00:00.000Z', { persistence: 'local' }));
    t.machine.write('state.json', '{broken');
    // A text-mode command: it recovers the file and prints no JSON.
    expect(getStateManager().getState().config.githubUsername).toBe('me');

    resetStateManager();
    getStateManager();
    outputJson({ ok: true });
    const [notice] = lastEnvelope().stateNotices ?? [];
    expect(notice).toMatch(/restored from the newest usable backup, so the last saved change is lost/);
    expect(notice).toMatch(/state\.json\.rejected-\d+/);
    outputJson({ ok: true });
    expect(lastEnvelope().stateNotices).toEqual([notice]);
    outputJson({ ok: true }, { clearStateNotices: true });
    expect(lastEnvelope().stateNotices).toEqual([notice]);
    outputJson({ ok: true });
    expect(lastEnvelope()).not.toHaveProperty('stateNotices');
  });

  it('is carried by an error result too', () => {
    t.machine.write('state.json', '{broken');
    getStateManager();
    outputJsonError('boom');
    expect(lastEnvelope().stateNotices).toEqual([expect.stringContaining('back to their defaults')]);
  });

  it('does not make startup set the user up as a new one', async () => {
    t.machine.write('state.json', '{broken');
    expect(await runStartup()).toMatchObject({ setupComplete: false });
    expect(t.machine.read('state.json')).toBe('{broken');
  });

  it('still counts as lost after another command has saved over it', async () => {
    t.machine.write('state.json', '{broken');
    getStateManager().updateConfig({ minStars: 7 });
    resetStateManager();
    expect(getStateManager().getLoadRecovery()).toBeNull();
    expect(await runStartup()).toMatchObject({ setupComplete: false });
    expect(getStateManager().isSetupComplete()).toBe(false);
  });

  it('is not blamed on Gist sync on a machine that never used it', async () => {
    t.machine.write('state.json', '{broken');
    expect(await bootstrapGistBestEffort(() => Promise.resolve('token'))).toBeNull();
    t.machine.write('gist-id', 'g1');
    expect(await bootstrapGistBestEffort(() => Promise.resolve('token'))).toMatch(/Gist persistence is configured/);
  });
});

describe('the notice store', () => {
  it('merges repeated notices and returns five, counting the rest', () => {
    for (const text of ['a', 'b', 'b', 'c', 'd', 'e', 'f']) recordStateNotice(text);
    // The same damage on two runs, each with its own kept copy.
    recordStateNotice('kept at x.rejected-1.');
    recordStateNotice('kept at x.rejected-2.');
    const shown = ['c', 'd', 'e', 'f', 'kept at x.rejected-1.'];
    expect(peekStateNotices()).toEqual([expect.stringMatching(/^2 earlier/), ...shown]);
    expect(takeStateNotices().slice(1)).toEqual(shown);
    // Those only counted have not been shown, so they wait for the next time.
    expect(takeStateNotices()).toEqual(['a', 'b']);
    expect(takeStateNotices()).toEqual([]);
  });

  it('keeps a notice another process adds while the waiting ones are read', () => {
    recordStateNotice('first');
    const added = `${JSON.stringify({ message: 'meanwhile', at: Date.now() })}\n`;
    const { parse } = JSON;
    let reads = 0;
    const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string) => {
      reads++;
      // The first read only looks whether anything waits; the second is the one that takes it.
      if (reads === 2) fs.appendFileSync(t.machine.file('state-notices.jsonl'), added);
      return parse(text) as unknown;
    });
    expect(takeStateNotices()).toEqual(['first']);
    spy.mockRestore();
    expect(takeStateNotices()).toEqual(['meanwhile']);
  });

  it('does not let an expired notice hide a new one, and drops it on the next write', () => {
    const expired = JSON.stringify({ message: 'same', at: Date.now() - 15 * 86_400_000 });
    t.machine.write('state-notices.jsonl', `${expired}\n`);
    recordStateNotice('same');
    expect(peekStateNotices()).toEqual(['same']);
    expect(t.machine.read('state-notices.jsonl')).not.toContain(expired);
  });

  it('skips a line it cannot read and is owner-only', () => {
    recordStateNotice('kept');
    expect(fs.statSync(t.machine.file('state-notices.jsonl')).mode & 0o777).toBe(0o600);
    fs.appendFileSync(t.machine.file('state-notices.jsonl'), '{half a li\n42\n');
    expect(takeStateNotices()).toEqual(['kept']);
  });

  it('stops repeating a notice nobody collected for two weeks', () => {
    const lines = [15, 13].map((days) =>
      JSON.stringify({ message: `${days} days`, at: Date.now() - days * 86_400_000 }),
    );
    t.machine.write('state-notices.jsonl', lines.join('\n'));
    expect(peekStateNotices()).toEqual(['13 days']);
  });

  it('never throws when it cannot be written or read', () => {
    fs.mkdirSync(t.machine.file('state-notices.jsonl'));
    expect(() => {
      recordStateNotice('lost');
    }).not.toThrow();
    expect(takeStateNotices()).toEqual([]);
  });
});
