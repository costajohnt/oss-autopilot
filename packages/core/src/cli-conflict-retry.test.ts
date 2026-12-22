/**
 * The CLI's conflict retry against a real state file (#2200): a `dismiss`
 * that loses the compare-and-swap to another process is run again on the
 * reloaded state and both writes end up on disk, while a save that fails with
 * nothing new on disk (a held lock) is reported, not passed off as done.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';
import { withConflictRetry } from './cli-registry.js';
import { runDismiss } from './commands/dismiss.js';
import { getStatePath } from './core/paths.js';
import { StateManager, getStateManager, resetStateManager } from './core/state.js';

const ISSUE_URL = 'https://github.com/octo/hello/issues/7';

const onDisk = () => JSON.parse(fs.readFileSync(getStatePath(), 'utf8')).config;

describe('withConflictRetry with a real state file (#2200)', () => {
  beforeEach(() => {
    // A fresh data directory per test: the temp HOME is shared by the file.
    fs.rmSync(path.dirname(getStatePath()), { recursive: true, force: true });
    resetStateManager();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // This process has its state loaded before the other one writes.
    getStateManager().updateConfig({ githubUsername: 'me' });
  });

  afterEach(() => {
    resetStateManager();
    vi.restoreAllMocks();
  });

  it('runs dismiss again on the reloaded state and keeps the other process’s write', async () => {
    const otherProcess = new StateManager();
    otherProcess.updateConfig({ excludeRepos: ['other/repo'] });

    const runs: number[] = [];
    const result = await withConflictRetry(() => {
      runs.push(Date.now());
      return runDismiss({ url: ISSUE_URL });
    })();

    expect(result.dismissed).toBe(true);
    expect(runs).toHaveLength(2);
    expect(onDisk().dismissedIssues).toHaveProperty(ISSUE_URL);
    expect(onDisk().excludeRepos).toEqual(['other/repo']);
  });

  it('reports a held lock instead of a dismiss that was never saved', async () => {
    // A live writer holds the lock for longer than the wait.
    fs.writeFileSync(`${getStatePath()}.lock`, JSON.stringify({ pid: process.pid + 1, timestamp: Date.now() }), {
      flag: 'wx',
    });
    const run = vi.fn(() => runDismiss({ url: ISSUE_URL }));

    await expect(withConflictRetry(run)()).rejects.toThrow(/locked by another process/);

    expect(run).toHaveBeenCalledTimes(1);
    expect(onDisk().dismissedIssues ?? {}).not.toHaveProperty(ISSUE_URL);
  }, 15_000);
});
