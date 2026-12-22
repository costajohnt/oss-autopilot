/**
 * Argument errors keep the `--json` contract (#2184). Uses the real command
 * registry and the real envelope: the wiring between commander, the inherited
 * exit handler and the output is what broke.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { installArgumentErrors } from './cli-argument-errors.js';
import { commands } from './cli-registry.js';

const ISSUE = 'https://github.com/o/r/issues/1';

/** Everything the CLI printed for `args`, and the code it exited with. */
interface CliRun {
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
}

const captured: CliRun = { stdout: '', stderr: '', exitCode: undefined };

beforeEach(() => {
  Object.assign(captured, { stdout: '', stderr: '', exitCode: undefined });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    captured.exitCode = Number(code);
    throw new Error('process.exit called');
  });
  vi.spyOn(console, 'log').mockImplementation((line: string) => {
    captured.stdout += `${line}\n`;
  });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    captured.stdout += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    captured.stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Parse `args` the way cli.ts does: argument errors first, then every command. */
async function runCli(args: string[]): Promise<CliRun> {
  const program = new Command();
  program.name('oss-autopilot').version('9.9.9');
  installArgumentErrors(program, args);
  for (const command of commands) command.register(program);
  await expect(program.parseAsync(args, { from: 'user' })).rejects.toThrow('process.exit called');
  return captured;
}

describe('argument errors with --json', () => {
  it.each([
    ['a missing argument', ['vet', '--json'], "missing required argument 'issue-url'"],
    ['a missing required option', ['list-move-tier', ISSUE, '--json'], "required option '--tier <tier>' not specified"],
    ['an unknown option', ['status', '--json', '--nope'], "unknown option '--nope'"],
    ['an unknown command', ['nonsense', '--json'], "unknown command 'nonsense'"],
    ['too many arguments', ['status', 'extra', '--json'], 'too many arguments'],
    ['an error in a nested subcommand', ['guidelines', 'view', '--json'], "required option '--repo <owner/repo>'"],
    ['a command group without a subcommand', ['guidelines', '--json'], "unknown option '--json'"],
  ])('prints the error envelope for %s', async (_label, args, message) => {
    const run = await runCli(args);

    const envelope = JSON.parse(run.stdout);
    expect(envelope).toMatchObject({ success: false, errorCode: 'VALIDATION' });
    expect(envelope.error).toContain(message);
    expect(envelope.error).not.toMatch(/^error:/);
    expect(typeof envelope.timestamp).toBe('string');
    expect(run.exitCode).toBe(1);
  });

  it.each([
    [['--version', '--json'], '9.9.9\n'],
    [['status', '--help', '--json'], expect.stringContaining('Usage: oss-autopilot status')],
  ])('leaves %j as plain text with exit code 0', async (args, stdout) => {
    expect(await runCli(args)).toMatchObject({ stdout, exitCode: 0 });
  });
});

describe('argument errors without --json', () => {
  it('stay plain text on stderr', async () => {
    const run = await runCli(['vet']);

    expect(run.stdout).toBe('');
    expect(run.stderr).toContain("error: missing required argument 'issue-url'");
    expect(run.exitCode).toBe(1);
  });
});

it('cli.ts installs the handler before it registers commands, which copy it', () => {
  const source = readFileSync(path.join(__dirname, 'cli.ts'), 'utf8');
  const install = source.indexOf('installArgumentErrors(program, process.argv);');
  expect(install).toBeGreaterThan(-1);
  expect(install).toBeLessThan(source.indexOf('cmd.register(program)'));
});
