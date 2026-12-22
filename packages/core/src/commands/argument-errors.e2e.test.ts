/**
 * E2E check of argument errors with --json (#2184): the bundled CLI, in an
 * empty home directory, must print the error envelope on stdout.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

const BUNDLE_PATH = path.resolve(__dirname, '../../dist/cli.bundle.cjs');

describe.skipIf(!fs.existsSync(BUNDLE_PATH))('argument errors with --json E2E', () => {
  const ctx = { home: '' };

  beforeAll(() => {
    ctx.home = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-autopilot-e2e-args-'));
  });

  afterAll(() => {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  function runCli(args: string[]) {
    return spawnSync(process.execPath, [BUNDLE_PATH, ...args], {
      cwd: ctx.home,
      env: { ...process.env, GITHUB_TOKEN: '', HOME: ctx.home },
      encoding: 'utf8',
      timeout: 10_000,
    });
  }

  it.each([
    ['a missing argument', ['vet', '--json']],
    ['an unknown command', ['nonsense', '--json']],
    // Only flags and no state file: the first-run help used to swallow this one.
    ['an unknown option on a first run', ['--nope', '--json']],
  ])('prints the envelope and exits 1 for %s', (_label, args) => {
    const run = runCli(args);

    expect(JSON.parse(run.stdout)).toMatchObject({ success: false, errorCode: 'VALIDATION' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(1);
  });

  it('still shows the first-run help without arguments', () => {
    const run = runCli([]);

    expect(run.stdout).toContain('Looks like this is your first run!');
    expect(run.status).toBe(0);
  });
});
