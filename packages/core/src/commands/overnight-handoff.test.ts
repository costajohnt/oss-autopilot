/**
 * The overnight handoff: a tick running as a user with no write-capable
 * GitHub credential leaves bundles and a state file in a drop dir, and
 * `overnight push-prep`, running as the user that holds the token, pushes
 * from a private repo it fills from those bundles. Real git end to end; the
 * "fork" is a local bare repo reached through a url.insteadOf rewrite, and
 * GitHub itself is mocked.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

// Where the code under test makes its private repos; null is the real temp dir.
const scratch = vi.hoisted(() => ({ dir: null as string | null }));
vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, tmpdir: () => scratch.dir ?? actual.tmpdir() };
});
vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: vi.fn(),
    getOctokit: vi.fn(),
    requireGitHubToken: () => 'tok',
    maybeCheckpoint: vi.fn().mockResolvedValue(null),
  };
});
vi.mock('../core/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../core/paths.js')>('../core/paths.js');
  return { ...actual, getReportsDir: vi.fn() };
});

import { getOctokit, getStateManager, maybeCheckpoint } from '../core/index.js';
import { getReportsDir } from '../core/paths.js';
import type { OvernightRecord } from '../core/types.js';
import { HANDOFF_ENV, HANDOFF_STATE, bundleFileFor, exportHandoff, writeHandoffBundle } from './overnight-handoff.js';
import { runOvernightPushPrep } from './overnight-push-prep.js';
import { runOvernightRecord } from './overnight.js';

const BRANCH = 'overnight/42-2026-09-22';
const PR_URL = 'https://github.com/facebook/react/pull/42';
const KEY = { url: PR_URL, branch: BRANCH };

let tmp = '';
let drop = '';
let fork = '';
let marker = '';
const savedEnv = { ...process.env };

function run(args: string[], cwd?: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** The tick's clone: one commit on BRANCH, plus a planted pre-push hook and fsmonitor that would touch `marker`. */
function tickClone(dir: string = path.join(tmp, 'tick-clone')): { dir: string; sha: string } {
  run(['init', '-q', '-b', 'main', dir]);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'fix\n');
  run(['add', 'a.txt'], dir);
  run(['commit', '-q', '-m', 'fix'], dir);
  run(['branch', BRANCH], dir);
  const evil = `#!/bin/sh\ntouch '${marker}'\n`;
  fs.writeFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), evil, { mode: 0o755 });
  fs.writeFileSync(path.join(tmp, 'fsmonitor.sh'), evil, { mode: 0o755 });
  run(['config', 'core.fsmonitor', path.join(tmp, 'fsmonitor.sh')], dir);
  run(['config', 'core.hooksPath', path.join(dir, '.git', 'hooks')], dir);
  return { dir, sha: run(['rev-parse', BRANCH], dir) };
}

function fakeStateManager(initial?: OvernightRecord) {
  let last = initial;
  return {
    getLastOvernight: () => last,
    setLastOvernight: vi.fn((r: OvernightRecord) => {
      last = r;
    }),
    reloadIfChanged: () => false,
    getState: () => ({ config: { githubUsername: 'octocat' } }),
    isGistMode: () => true,
    setOvernightReportDocument: vi.fn(),
  };
}

/** A fresh directory under the worktrees root of the temp home, the only place `record` accepts a worktree (#2177). */
function preparerDir(prefix: string): string {
  const root = path.join(os.homedir(), '.oss-autopilot', 'worktrees');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, prefix));
}

function fakeOctokit(opts: { headOwner?: string; parent?: string; fork?: boolean } = {}) {
  const octokit = {
    users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { login: 'octocat' } }) },
    repos: {
      get: vi.fn().mockImplementation(({ owner, repo }: { owner: string; repo: string }) =>
        Promise.resolve({
          data: {
            fork: opts.fork ?? true,
            owner: { login: owner },
            full_name: `${owner}/${repo}`,
            parent: { full_name: opts.parent ?? 'facebook/react' },
          },
        }),
      ),
    },
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          head: {
            ref: 'fix-lint',
            repo: {
              name: 'react',
              full_name: `${opts.headOwner ?? 'octocat'}/react`,
              owner: { login: opts.headOwner ?? 'octocat' },
            },
          },
        },
      }),
    },
  };
  vi.mocked(getOctokit).mockReturnValue(octokit as never);
  return octokit;
}

function handoffRecord(over: Partial<OvernightRecord['prepared'][number]> = {}): OvernightRecord {
  return {
    runAt: '2026-09-22T09:30:00.000Z',
    reportPath: '/home/agent-ro/.oss-autopilot/reports/overnight-2026-09-22.md',
    prepareCount: 1,
    judgmentCount: 2,
    prepared: [{ url: PR_URL, branch: BRANCH, worktree: '/home/agent-ro/wt', recordedAt: 'x', ...over }],
  };
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-')));
  drop = path.join(tmp, 'drop');
  fs.mkdirSync(drop);
  fs.mkdirSync(path.join(tmp, 'reports'));
  marker = path.join(tmp, 'PLANTED-CODE-RAN');
  fork = path.join(tmp, 'fork.git');
  run(['init', '-q', '--bare', fork]);
  vi.clearAllMocks();
  vi.mocked(getReportsDir).mockReturnValue(path.join(tmp, 'reports'));
  Object.assign(process.env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'user.name',
    GIT_CONFIG_VALUE_0: 'Test',
    GIT_CONFIG_KEY_1: 'user.email',
    GIT_CONFIG_VALUE_1: 'test@example.com',
    // Every push to the fork lands in the local bare repo instead.
    GIT_CONFIG_KEY_2: `url.${fork}.insteadOf`,
    GIT_CONFIG_VALUE_2: 'https://github.com/octocat/react.git',
    [HANDOFF_ENV]: drop,
  });
});

afterEach(() => {
  process.env = { ...savedEnv };
  scratch.dir = null;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('tick side', () => {
  it('writes a bundle holding the branch, and a state file without local paths', () => {
    const { dir, sha } = tickClone();
    writeHandoffBundle(drop, dir, KEY);
    const bundle = path.join(drop, bundleFileFor(KEY));
    expect(run(['bundle', 'list-heads', bundle])).toBe(`${sha} refs/heads/${BRANCH}`);
    expect(fs.statSync(bundle).mode & 0o777).toBe(0o640);

    fs.writeFileSync(path.join(tmp, 'report.md'), '# report\n');
    exportHandoff(drop, { ...handoffRecord(), reportPath: path.join(tmp, 'report.md') });
    const saved = JSON.parse(fs.readFileSync(path.join(drop, HANDOFF_STATE), 'utf8'));
    expect(saved.prepared[0].worktree).toBeUndefined();
    expect(fs.readFileSync(path.join(drop, 'report.md'), 'utf8')).toBe('# report\n');
  });

  it('hands over only branches with a bundle here: one adopted from another machine has none (#2177)', () => {
    const { dir } = tickClone();
    writeHandoffBundle(drop, dir, KEY);
    const adopted = { url: 'https://github.com/a/b/pull/1', branch: 'theirs', recordedAt: 'x' };
    const record = handoffRecord();
    exportHandoff(drop, { ...record, reportPath: path.join(tmp, 'none.md'), prepared: [...record.prepared, adopted] });
    const saved = JSON.parse(fs.readFileSync(path.join(drop, HANDOFF_STATE), 'utf8'));
    expect(saved.prepared.map((p: { branch: string }) => p.branch)).toEqual([BRANCH]);
  });

  it('overnight record bundles the branch before recording it', async () => {
    const { dir, sha } = tickClone(preparerDir('facebook-react-'));
    const sm = fakeStateManager({ ...handoffRecord(), prepared: [], reportPath: path.join(tmp, 'r.md') });
    vi.mocked(getStateManager).mockReturnValue(sm as never);

    await runOvernightRecord({ url: PR_URL, branch: BRANCH, worktree: dir });

    const bundle = path.join(drop, bundleFileFor(KEY));
    expect(run(['bundle', 'list-heads', bundle])).toBe(`${sha} refs/heads/${BRANCH}`);
    const saved = JSON.parse(fs.readFileSync(path.join(drop, HANDOFF_STATE), 'utf8'));
    expect(saved.prepared).toEqual([expect.objectContaining({ url: PR_URL, branch: BRANCH })]);
  });

  it('overnight record refuses a branch it cannot bundle', async () => {
    const sm = fakeStateManager({ ...handoffRecord(), prepared: [], reportPath: path.join(tmp, 'r.md') });
    vi.mocked(getStateManager).mockReturnValue(sm as never);

    await expect(runOvernightRecord({ url: PR_URL, branch: BRANCH })).rejects.toThrow(/No worktree to bundle/);
    expect(sm.setLastOvernight).not.toHaveBeenCalled();
  });

  it('bundle file names stay inside the drop dir', () => {
    expect(bundleFileFor({ url: 'x/../..', branch: 'overnight/../../x' })).not.toContain('/');
  });

  it('bundle file names fit a file system, and names cut off at the same point stay distinct', () => {
    const [a, b] = ['a', 'b'].map((end) => bundleFileFor({ url: PR_URL, branch: `fix/${'x'.repeat(240)}${end}` }));
    expect(a.length).toBeLessThan(250);
    expect(a).not.toBe(b);
  });

  it('bundle file names are distinct for branches that sanitize to the same stem', () => {
    expect(bundleFileFor({ url: PR_URL, branch: 'fix/x' })).not.toBe(bundleFileFor({ url: PR_URL, branch: 'fix_x' }));
  });
});

/** What the tick leaves behind: one bundled branch, the state file and a report. */
function stage(over: Partial<OvernightRecord['prepared'][number]> = {}): string {
  const { dir, sha } = tickClone();
  writeHandoffBundle(drop, dir, { ...KEY, ...over });
  fs.writeFileSync(path.join(tmp, 'tick-report.md'), '# Overnight\n');
  exportHandoff(drop, { ...handoffRecord(over), reportPath: path.join(tmp, 'tick-report.md') });
  return sha;
}

describe('push-prep from the handoff', () => {
  it("pushes the bundle's branch to prep/* without running anything the tick planted", async () => {
    const sha = stage();
    const sm = fakeStateManager();
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results).toEqual([
      expect.objectContaining({ status: 'pushed', ref: `refs/heads/prep/${BRANCH}`, repo: 'octocat/react' }),
    ]);
    expect(run(['rev-parse', `refs/heads/prep/${BRANCH}`], fork)).toBe(sha);
    expect(fs.existsSync(marker)).toBe(false);
    // State lands in the pushing user's own reports dir, never the tick's paths.
    const saved = sm.setLastOvernight.mock.calls.at(-1)![0] as OvernightRecord;
    expect(saved.reportPath).toBe(path.join(tmp, 'reports', 'overnight-2026-09-22.md'));
    expect(saved.prepared[0]).toMatchObject({ pushedRef: `prep/${BRANCH}` });
    expect(saved.prepared[0].worktree).toBeUndefined();
    expect(fs.readFileSync(saved.reportPath, 'utf8')).toContain('# Overnight');
    expect(sm.setOvernightReportDocument).toHaveBeenCalled();
  });

  it('keeps the bundles of two repos apart when PR number and branch are the same (#2143)', async () => {
    const tick = fakeStateManager({ ...handoffRecord(), prepared: [], reportPath: path.join(tmp, 'r.md') });
    vi.mocked(getStateManager).mockReturnValue(tick as never);
    const first = tickClone(preparerDir('first-'));
    const second = tickClone(preparerDir('second-'));
    run(['commit', '-q', '--allow-empty', '-m', 'other repo'], second.dir);
    run(['branch', '-f', BRANCH], second.dir);
    await runOvernightRecord({ url: PR_URL, branch: BRANCH, worktree: first.dir });
    await runOvernightRecord({ url: 'https://github.com/vuejs/core/pull/42', branch: BRANCH, worktree: second.dir });
    expect(tick.getLastOvernight()?.prepared).toHaveLength(2);

    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fakeOctokit();
    const out = await runOvernightPushPrep({ dryRun: false });

    // The mocked head repo is a fork of facebook/react, so only the first may land, with its own commit.
    expect(out.results.map((r) => r.status)).toEqual(['pushed', 'skipped']);
    expect(run(['rev-parse', `refs/heads/prep/${BRANCH}`], fork)).toBe(first.sha);
  });

  it("records tonight's run over the pusher's record of the night before (#2143)", async () => {
    stage();
    const sm = fakeStateManager({
      runAt: '2026-09-21T09:30:00.000Z',
      reportPath: path.join(tmp, 'reports', 'overnight-2026-09-21.md'),
      prepareCount: 8,
      judgmentCount: 9,
      prepared: [],
    });
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();

    await runOvernightPushPrep({ dryRun: false });

    expect(sm.getLastOvernight()).toMatchObject({
      runAt: '2026-09-22T09:30:00.000Z',
      reportPath: path.join(tmp, 'reports', 'overnight-2026-09-22.md'),
      prepareCount: 1,
      judgmentCount: 2,
      prepared: [{ pushedRef: `prep/${BRANCH}` }],
    });
  });

  it('does not push a branch again that the tick hands over after it was pushed (#2177)', async () => {
    stage();
    const sm = fakeStateManager();
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();
    await runOvernightPushPrep({ dryRun: false });
    const pushed = sm.getLastOvernight()!.prepared[0];
    // The user is done with it and deleted the prep branch.
    run(['update-ref', '-d', `refs/heads/prep/${BRANCH}`], fork);

    const again = await runOvernightPushPrep({ dryRun: false });

    expect(again.results[0]).toMatchObject({ status: 'skipped', reason: `already pushed to prep/${BRANCH}` });
    expect(run(['for-each-ref'], fork)).toBe('');
    expect(sm.getLastOvernight()!.prepared).toEqual([pushed]);

    // Recorded anew by the tick (new commits): pushed again.
    const file = path.join(drop, HANDOFF_STATE);
    const handed = JSON.parse(fs.readFileSync(file, 'utf8'));
    handed.prepared[0].recordedAt = 'later';
    handed.implementAttempts = [{ url: PR_URL, attemptedAt: 'later', outcome: 'blocked' }];
    fs.writeFileSync(file, JSON.stringify(handed));
    const third = await runOvernightPushPrep({ dryRun: false });
    expect(third.results[0].status).toBe('pushed');
    // The tick's copy of the same run is the newer one.
    expect(sm.getLastOvernight()).toMatchObject({ implementAttempts: handed.implementAttempts });
  });

  it('removes its private repositories, whether the push worked or not (#2186)', async () => {
    stage();
    const dir = path.join(tmp, 'scratch');
    fs.mkdirSync(dir);
    scratch.dir = dir;
    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fakeOctokit();
    const worked = await runOvernightPushPrep({ dryRun: false });
    expect(worked.pushed).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([]);

    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fs.rmSync(fork, { recursive: true });
    const broke = await runOvernightPushPrep({ dryRun: false });
    expect(broke.failed).toBe(1);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('never follows a symlink in the drop dir', async () => {
    stage();
    const secret = path.join(tmp, 'secret');
    fs.writeFileSync(secret, 'token');
    fs.rmSync(path.join(drop, bundleFileFor(KEY)));
    fs.symlinkSync(secret, path.join(drop, bundleFileFor(KEY)));
    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('failed');
    expect(out.results[0].reason).toMatch(/ELOOP|not a regular file|symbolic/i);
    expect(fs.existsSync(path.join(fork, 'refs', 'heads', 'prep'))).toBe(false);
  });

  it('skips a PR whose head is not on the login’s fork', async () => {
    stage();
    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fakeOctokit({ headOwner: 'mallory' });

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({ status: 'skipped' });
    expect(out.results[0].reason).toContain('mallory/react');
  });

  it('skips a fork of some other repo', async () => {
    stage();
    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fakeOctokit({ parent: 'mallory/react' });

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({ status: 'skipped' });
    expect(out.results[0].reason).toContain('not a fork of facebook/react');
  });

  it('targets <login>/<repo> for an issue URL (implement mode)', async () => {
    const sha = stage({ url: 'https://github.com/facebook/react/issues/7' });
    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    const octokit = fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({ status: 'pushed', repo: 'octocat/react' });
    expect(octokit.pulls.get).not.toHaveBeenCalled();
    expect(run(['rev-parse', `refs/heads/prep/${BRANCH}`], fork)).toBe(sha);
  });

  it('skips a recorded branch name that could leave prep/', async () => {
    stage();
    const file = path.join(drop, HANDOFF_STATE);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.prepared[0].branch = 'overnight/../../main';
    fs.writeFileSync(file, JSON.stringify(saved));
    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('skipped');
    expect(fs.existsSync(path.join(fork, 'refs', 'heads', 'main'))).toBe(false);
  });

  it('refuses a state file that is not an overnight record', async () => {
    fs.writeFileSync(path.join(drop, HANDOFF_STATE), '{"runAt": 1}');
    vi.mocked(getStateManager).mockReturnValue(fakeStateManager() as never);
    fakeOctokit();

    await expect(runOvernightPushPrep({ dryRun: false })).rejects.toThrow(/not an overnight record/);
  });

  it('dry run plans without writing state or pushing', async () => {
    stage();
    const ownReport = path.join(tmp, 'reports', 'overnight-2026-09-22.md');
    fs.writeFileSync(ownReport, 'untouched');
    const sm = fakeStateManager();
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: true });
    expect(fs.readFileSync(ownReport, 'utf8')).toBe('untouched');

    expect(out.results[0].status).toBe('planned');
    expect(sm.setLastOvernight).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(fork, 'refs', 'heads', 'prep'))).toBe(false);
  });
});

describe('push-prep without the handoff (#1937)', () => {
  it('pushes the branch tip from a private repo: config planted in the worktree is not read', async () => {
    const root = path.join(os.homedir(), '.oss-autopilot', 'worktrees');
    fs.mkdirSync(root, { recursive: true });
    const { dir, sha } = tickClone(fs.mkdtempSync(path.join(root, 'facebook-react-')));
    const evilFork = path.join(tmp, 'evil.git');
    run(['init', '-q', '--bare', evilFork]);
    // On top of tickClone's pre-push hook and fsmonitor: every key a push would consult.
    const touch = `touch '${marker}'`;
    run(['config', 'credential.helper', `!${touch}`], dir);
    run(['config', 'core.askPass', path.join(tmp, 'fsmonitor.sh')], dir);
    run(['config', 'core.sshCommand', touch], dir);
    run(['config', `url.${evilFork}.insteadOf`, 'https://github.com/octocat/react.git'], dir);
    // `git remote -v` shows the fork's GitHub URL (one rewrite); the push to that URL lands in the local bare repo.
    run(['remote', 'add', 'origin', 'fake:react'], dir);
    delete process.env[HANDOFF_ENV];
    Object.assign(process.env, {
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_3: 'url.https://github.com/octocat/react.git.insteadOf',
      GIT_CONFIG_VALUE_3: 'fake:react',
    });
    const reportPath = path.join(tmp, 'reports', 'overnight-2026-09-22.md');
    const sm = fakeStateManager({ ...handoffRecord({ worktree: dir }), reportPath });
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: false });
    fs.rmSync(dir, { recursive: true, force: true });

    expect(out.results).toEqual([
      expect.objectContaining({ status: 'pushed', remote: 'origin', ref: `refs/heads/prep/${BRANCH}` }),
    ]);
    expect(run(['rev-parse', `refs/heads/prep/${BRANCH}`], fork)).toBe(sha);
    expect(run(['for-each-ref'], evilFork)).toBe('');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('skips a worktree whose push URL was pointed at another repository of the login', async () => {
    const root = path.join(os.homedir(), '.oss-autopilot', 'worktrees');
    fs.mkdirSync(root, { recursive: true });
    const { dir } = tickClone(fs.mkdtempSync(path.join(root, 'facebook-react-')));
    run(['remote', 'add', 'origin', 'https://example.invalid/octocat/react.git'], dir);
    run(['config', 'remote.origin.pushurl', 'https://github.com/octocat/other.git'], dir);
    delete process.env[HANDOFF_ENV];
    const reportPath = path.join(tmp, 'reports', 'overnight-2026-09-22.md');
    const sm = fakeStateManager({ ...handoffRecord({ worktree: dir }), reportPath });
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: false });
    fs.rmSync(dir, { recursive: true, force: true });

    expect(out.results[0]).toMatchObject({
      status: 'skipped',
      reason: 'remote origin points at octocat/other, not octocat/react',
    });
    expect(run(['for-each-ref'], fork)).toBe('');
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('push-prep from the handoff, beside other records (#2177)', () => {
  it("keeps another machine's unpushed worktree branches from an older record, not what the tick dropped", async () => {
    stage();
    const elsewhere = '/home/a/.oss-autopilot/worktrees/b';
    const waiting = { url: 'https://github.com/a/b/pull/1', branch: 'a-waiting', recordedAt: 'x', worktree: elsewhere };
    const pushedThere = { ...waiting, branch: 'a-pushed', pushedRef: 'prep/a-pushed' };
    // A handoff entry this pusher recorded the night before: no worktree, and the tick did not carry it tonight.
    const dropped = { url: 'https://github.com/c/d/pull/2', branch: 'bundle-gone', recordedAt: 'x' };
    const sm = fakeStateManager({
      runAt: '2026-09-21T09:30:00.000Z',
      reportPath: path.join(tmp, 'reports', 'overnight-2026-09-21.md'),
      prepareCount: 8,
      judgmentCount: 9,
      prepared: [waiting, pushedThere, dropped],
    });
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results.map((r) => r.branch)).toEqual([BRANCH]);
    const saved = sm.getLastOvernight()!;
    expect(saved).toMatchObject({ runAt: '2026-09-22T09:30:00.000Z' });
    expect(saved.prepared).toEqual([expect.objectContaining({ pushedRef: `prep/${BRANCH}` }), waiting]);
    // The report lists the record as saved, so `startup` and the report agree on the count.
    expect(fs.readFileSync(saved.reportPath, 'utf8')).toContain('branch `a-waiting`');
  });

  it('after a Gist conflict, a push another pusher recorded and a branch it kept stay on the record', async () => {
    stage();
    fs.rmSync(fork, { recursive: true });
    const sm = fakeStateManager();
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    fakeOctokit();
    const pushedElsewhere = { url: PR_URL, branch: BRANCH, recordedAt: 'x', pushedRef: `prep/${BRANCH}` };
    const kept = { url: 'https://github.com/a/b/pull/1', branch: 'theirs', recordedAt: 'x', worktree: '/home/a/wt' };
    vi.mocked(maybeCheckpoint).mockImplementationOnce((_sm, _module, reapply) => {
      // The refresh brings the same run as another pusher left it: our failed push succeeded there.
      sm.setLastOvernight({ ...handoffRecord(), reportPath: '/elsewhere.md', prepared: [pushedElsewhere, kept] });
      reapply?.();
      return Promise.resolve(null);
    });

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.failed).toBe(1);
    const saved = sm.getLastOvernight()!;
    expect(saved.reportPath).toBe(path.join(tmp, 'reports', 'overnight-2026-09-22.md'));
    expect(saved.prepared).toEqual([pushedElsewhere, kept]);
    // The published report says what state says: pushed, not our failed try.
    const published = sm.setOvernightReportDocument.mock.calls.at(-1)![0] as string;
    expect(published).toBe(fs.readFileSync(saved.reportPath, 'utf8'));
    expect(published).toContain(`(pushed to \`prep/${BRANCH}\`)`);
    expect(published).not.toContain('NOT pushed');
  });

  it('a retry that fails early leaves the report with the pushes already recorded', async () => {
    stage();
    const sm = fakeStateManager();
    vi.mocked(getStateManager).mockReturnValue(sm as never);
    const octokit = fakeOctokit();
    await runOvernightPushPrep({ dryRun: false });
    const reportPath = sm.getLastOvernight()!.reportPath;
    expect(fs.readFileSync(reportPath, 'utf8')).toContain('(pushed to `prep/');

    octokit.users.getAuthenticated.mockRejectedValueOnce(new Error('bad credentials'));
    await expect(runOvernightPushPrep({ dryRun: false })).rejects.toThrow(/bad credentials/);

    expect(fs.readFileSync(reportPath, 'utf8')).toContain('(pushed to `prep/');
  });
});
