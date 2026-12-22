/**
 * --json contract test for `overnight push-prep` (#1698, pattern from #965).
 *
 * Goldens pin the OvernightPushPrepOutput shape (a pushed entry, a skipped
 * entry, and a dry-run plan) so a scheduler or the plugin reading it cannot
 * drift from the CLI silently; the Zod schema is checked against the same
 * output so the schema and the hand-written interface stay in step.
 *
 * Update on intentional shape changes with:
 *   npx vitest run -u src/commands/overnight-push-prep.contract.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

const state = vi.hoisted(() => ({ last: undefined as unknown }));

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: () => ({
      getLastOvernight: () => state.last,
      setLastOvernight: (r: unknown) => {
        state.last = r;
      },
      getState: () => ({ config: { githubUsername: 'octocat' } }),
      isGistMode: () => false,
    }),
    getOctokit: () => ({
      users: { getAuthenticated: async () => ({ data: { login: 'octocat' } }) },
      repos: {
        get: async () => ({
          data: {
            fork: true,
            owner: { login: 'octocat' },
            full_name: 'octocat/widget',
            parent: { full_name: 'upstream-org/widget' },
          },
        }),
      },
      pulls: {
        get: async () => ({
          data: {
            head: {
              ref: 'fix-lint',
              repo: { name: 'widget', full_name: 'octocat/widget', owner: { login: 'octocat' } },
            },
          },
        }),
      },
    }),
    requireGitHubToken: () => 'tok',
    maybeCheckpoint: async () => 'Gist checkpoint push failed after retry',
  };
});

import { runOvernightPushPrep } from './overnight-push-prep.js';
import { OvernightPushPrepOutputSchema } from '../formatters/json.js';
import { schemaIssues } from '../core/test-utils.js';

const mockExecFileSync = vi.mocked(execFileSync);

let tmp = '';

beforeEach(() => {
  // Under the worktrees root of the temp HOME: push-prep refuses a worktree anywhere else (#1937).
  const root = path.join(os.homedir(), '.oss-autopilot', 'worktrees');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'push-prep-contract-'));
  state.last = {
    runAt: '2026-09-18T02:00:00.000Z',
    reportPath: path.join(tmp, 'overnight-2026-09-18.md'),
    prepareCount: 2,
    judgmentCount: 0,
    prepared: [
      {
        url: 'https://github.com/upstream-org/widget/pull/42',
        branch: 'overnight/42-2026-09-18',
        worktree: tmp,
        note: 'fixed lint',
        recordedAt: '2026-09-18T02:10:00.000Z',
      },
      {
        url: 'https://github.com/upstream-org/widget/pull/43',
        branch: 'overnight/43-2026-09-18',
        recordedAt: '2026-09-18T02:20:00.000Z',
      },
    ],
  };
  mockExecFileSync.mockImplementation(((_cmd: string, args: string[]) =>
    args.includes('remote') ? 'origin\thttps://github.com/octocat/widget.git (push)\n' : '') as never);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Replace the per-run temp dir so the golden is stable across machines. */
function stable(out: object): string {
  return JSON.stringify(out, null, 2).replaceAll(tmp, '/home/user/.oss-autopilot/reports');
}

describe('overnight push-prep --json contract', () => {
  it('pushed output matches the golden shape and the Zod schema', async () => {
    const result = await runOvernightPushPrep({ dryRun: false });
    expect(schemaIssues(OvernightPushPrepOutputSchema, result)).toEqual([]);
    await expect(stable(result)).toMatchFileSnapshot('./__golden__/overnight.push-prep.pushed.json');
  });

  it('dry-run output matches the golden shape and the Zod schema', async () => {
    const result = await runOvernightPushPrep({ dryRun: true });
    expect(schemaIssues(OvernightPushPrepOutputSchema, result)).toEqual([]);
    await expect(stable(result)).toMatchFileSnapshot('./__golden__/overnight.push-prep.dry-run.json');
  });
});
