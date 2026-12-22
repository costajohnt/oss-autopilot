/** Doctor on state files and Gist sync (#2159, #2179), against real files in a temp HOME. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const t = {} as { gists: FakeGists; machine: TempMachine };

vi.mock('../core/github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/github.js')>()),
  getOctokit: () => t.gists.octokit,
}));

import { checkGistSync, checkStateFile } from './doctor.js';

const NOW = '2026-12-01T00:00:00.000Z';

beforeEach(() => {
  t.gists = new FakeGists();
  t.machine = new TempMachine();
  vi.stubEnv('HOME', t.machine.home);
});

afterEach(() => {
  vi.unstubAllEnvs();
  t.machine.remove();
});

function gistMachine(): void {
  t.gists.setState('g1', userState(NOW));
  t.machine.write('gist-id', 'g1\n');
  t.machine.write('state-cache.json', userState(NOW));
}

describe('checkStateFile', () => {
  it('says to update, not to restore a backup, for a file from a newer release', () => {
    t.machine.write('state.json', { ...userState(NOW), version: 99 });
    const check = checkStateFile();
    expect(check.status).toBe('error');
    expect(check.message).toMatch(/newer/);
    expect(check.remediation).toMatch(/^Update oss-autopilot\. Do not restore a backup/);
  });

  it('accepts an older version the next command will upgrade', () => {
    t.machine.write('state.json', { ...userState(NOW), version: 2, events: [] });
    expect(checkStateFile()).toMatchObject({ status: 'ok', message: expect.stringContaining('state v2') });
  });

  it('does not call a Gist machine without state.json a first run', () => {
    expect(checkStateFile().message).toMatch(/first run/);
    gistMachine();
    expect(checkStateFile()).toMatchObject({
      status: 'ok',
      message: expect.stringMatching(/keeps its state in a Gist/),
    });
  });

  it.each(['{broken', JSON.stringify({ version: 4, config: { persistence: 'gist', languages: 1 } })])(
    'does not advise a backup for a damaged leftover on a Gist machine: %s',
    (damaged) => {
      gistMachine();
      t.machine.write('state.json', damaged);
      const then = new Date('2026-01-01T00:00:00.000Z');
      fs.utimesSync(t.machine.file('state.json'), then, then);
      const check = checkStateFile();
      expect(check.status).toBe('warning');
      expect(check.remediation).toMatch(/next command that syncs moves the file aside.*Do not restore a backup/);
    },
  );

  it('still advises a backup for a damaged state.json on a machine without a Gist', () => {
    t.machine.write('state.json', '{broken');
    expect(checkStateFile()).toMatchObject({ status: 'error', remediation: expect.stringMatching(/^Restore from/) });
  });
});

describe('checkGistSync', () => {
  it('is quiet about a machine that keeps its state locally', async () => {
    expect(await checkGistSync('token')).toMatchObject({ status: 'ok', message: expect.stringMatching(/^Off/) });
    t.machine.write('state.json', userState(NOW, { persistence: 'local' }));
    expect(await checkGistSync(null)).toMatchObject({ status: 'ok' });
    expect(t.gists.calls).toEqual([]);
  });

  it('confirms a working Gist machine', async () => {
    gistMachine();
    expect(await checkGistSync('token')).toEqual({
      name: 'Gist sync',
      status: 'ok',
      message: 'On (`state --show` names the Gist)',
    });
  });

  it('knows a linked machine is in Gist mode although its cache says local', async () => {
    gistMachine();
    t.machine.write('state-cache.json', userState(NOW, { persistence: 'local' }));
    expect(await checkGistSync('token')).toMatchObject({ status: 'ok', message: 'On (`state --show` names the Gist)' });
  });

  it('flags a machine that dropped out of Gist mode but is still linked', async () => {
    gistMachine();
    t.machine.write('state.json', userState(NOW, { persistence: 'local' }));
    const check = await checkGistSync('token');
    expect(check.status).toBe('warning');
    expect(check.remediation).toMatch(/persistence=gist.*state --unlink/);
  });

  it.each([
    ['no token', null, null, 'warning', /no GitHub token/],
    ['a token without the gist scope', 403, 'Forbidden', 'error', /cannot use Gists \(HTTP 403\)/],
    ['a rate limit, which is not a missing scope', 403, 'API rate limit exceeded', 'warning', /Could not reach/],
    ['an outage', 500, 'Server Error', 'warning', /Could not reach/],
  ])('reports %s', async (_what, status, message, expected, text) => {
    gistMachine();
    if (status !== null) t.gists.failure = Object.assign(new Error(message ?? ''), { status });
    const check = await checkGistSync(status === null ? null : 'token');
    expect(check.status).toBe(expected);
    expect(check.message).toMatch(text);
  });

  it('never names the Gist, whose ID opens it to anyone', async () => {
    const id = 'a1b2c3d4e5f6a7b8c9d0';
    const output = async (): Promise<string> => JSON.stringify(await checkGistSync('token'));
    t.gists.setState(id, userState(NOW));
    t.machine.write('gist-id', id);
    t.machine.write('state-cache.json', userState(NOW));
    const outputs = [await output()];
    t.gists.failure = new Error(`request to https://api.github.com/gists/${id} failed`);
    outputs.push(await output());
    t.gists.failure = null;
    t.gists.gists.clear();
    outputs.push(await output());
    t.gists.setState(id, userState(NOW));
    t.machine.write('state.json', userState(NOW, { persistence: 'local' }));
    outputs.push(await output());
    expect(outputs.join('\n')).not.toContain(id);
    expect(outputs[1]).toContain('Could not reach the state Gist');
    expect(outputs[2]).toContain('no longer exists');
    expect(outputs[3]).toContain('still linked to a state Gist');
  });

  it('reports a saved Gist that was deleted', async () => {
    gistMachine();
    t.gists.gists.clear();
    expect(await checkGistSync('token')).toMatchObject({
      status: 'warning',
      message: 'The saved state Gist no longer exists',
    });
  });

  it.each([
    ['missing', null],
    ['unreadable', '{broken'],
  ])('reports an offline copy that is %s', async (word, content) => {
    t.gists.setState('g1', userState(NOW));
    t.machine.write('gist-id', 'g1');
    if (content !== null) t.machine.write('state-cache.json', content);
    const check = await checkGistSync('token');
    expect(check.status).toBe('warning');
    expect(check.message).toContain(`state-cache.json) is ${word}`);
  });

  it('names a mode a newer release added', async () => {
    t.machine.write('state.json', userState(NOW, { persistence: 'gist-v2' }));
    expect(await checkGistSync('token')).toMatchObject({
      status: 'warning',
      message: expect.stringContaining('gist-v2'),
    });
  });
});
