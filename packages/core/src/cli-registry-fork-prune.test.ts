/** The `fork-prune` command's registration (#1912): options reach runForkPrune, a stopped apply fails the command. */
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockRun, mockPrint } = vi.hoisted(() => ({ mockRun: vi.fn(), mockPrint: vi.fn() }));
vi.mock('./commands/fork-prune.js', () => ({ runForkPrune: mockRun, printForkPrune: mockPrint }));

import { commands } from './cli-registry.js';

function program(): Command {
  const root = new Command();
  root.name('test');
  commands.find((c) => c.name === 'fork-prune')?.register(root);
  return root;
}

afterEach(() => {
  process.exitCode = undefined;
  mockRun.mockReset();
  mockPrint.mockReset();
});

describe('fork-prune command (#1912)', () => {
  it('runs the dry run by default and prints it', async () => {
    const data = { mode: 'dry-run', forks: [] };
    mockRun.mockResolvedValue(data);

    await program().parseAsync(['node', 'cli', 'fork-prune']);

    expect(mockRun).toHaveBeenCalledWith({ apply: false, expect: undefined, onDeleted: expect.any(Function) });
    expect(mockPrint).toHaveBeenCalledWith(data);
    expect(process.exitCode).toBeUndefined();
  });

  it('passes --apply and --expect through, and fails the command when apply stopped', async () => {
    mockRun.mockResolvedValue({ mode: 'apply', forks: [], error: 'stopped' });

    await program().parseAsync(['node', 'cli', 'fork-prune', '--apply', '--expect', 'abc']);

    expect(mockRun).toHaveBeenCalledWith({ apply: true, expect: 'abc', onDeleted: expect.any(Function) });
    expect(process.exitCode).toBe(1);
  });

  it('prints each delete as it happens in text mode, and not with --json', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    mockRun.mockResolvedValue({ mode: 'apply', forks: [] });
    await program().parseAsync(['node', 'cli', 'fork-prune', '--apply', '--expect', 'abc']);
    mockRun.mock.calls[0][0].onDeleted('me/old');
    expect(log).toHaveBeenCalledWith('Deleted me/old');

    mockRun.mockReset();
    mockRun.mockResolvedValue({
      mode: 'dry-run',
      login: 'me',
      forks: [],
      prunable: 0,
      kept: 0,
      setDigest: 'x',
      requests: 0,
    });
    await program().parseAsync(['node', 'cli', 'fork-prune', '--json']);
    expect(mockRun.mock.calls[0][0]).not.toHaveProperty('onDeleted');
    log.mockRestore();
  });
});
