/**
 * Tests for `overnight push-prep` (#1698): remote-owner resolution, the
 * non-fork refusal, the prep/ namespace gate, non-fast-forward handling, and
 * the state/report round trip. git and GitHub are mocked; nothing here
 * touches the network.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }));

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

import { getOctokit, getStateManager, maybeCheckpoint } from '../core/index.js';
import {
  PREP_REF_PREFIX,
  PrepNamespaceError,
  buildPrepRef,
  compareUrlFor,
  parseRemoteOwner,
  parseRemotesOutput,
  prepBranchName,
  resolvePushRemote,
  runOvernightPushPrep,
} from './overnight-push-prep.js';
import type { OvernightPrepared, OvernightRecord } from '../core/types.js';
import { ConcurrencyError } from '../core/errors.js';
import { OvernightPreparedSchema } from '../core/state-schema.js';

const mockExecFileSync = vi.mocked(execFileSync);
const mockGetStateManager = vi.mocked(getStateManager);
const mockGetOctokit = vi.mocked(getOctokit);
const mockCheckpoint = vi.mocked(maybeCheckpoint);

let tmp = '';

function fakeStateManager(initial: OvernightRecord | undefined, githubUsername = 'Octocat') {
  let last = initial;
  return {
    getLastOvernight: () => last,
    setLastOvernight: vi.fn((r: OvernightRecord) => {
      last = r;
    }),
    reloadIfChanged: vi.fn(() => false),
    getState: () => ({ config: { githubUsername } }),
    isGistMode: () => false,
  } as unknown as ReturnType<typeof getStateManager> & {
    setLastOvernight: ReturnType<typeof vi.fn>;
    reloadIfChanged: ReturnType<typeof vi.fn>;
  };
}

/** The PR's head repository as the API names it: the login's fork, which is where the push must go (#1937). */
const HEAD_REPO = { name: 'react', full_name: 'OctoCat/react', owner: { login: 'OctoCat' } };

function fakeOctokit(opts: { login?: string; fork?: boolean; head?: string; repoError?: Error } = {}) {
  const octokit = {
    users: { getAuthenticated: vi.fn().mockResolvedValue({ data: { login: opts.login ?? 'octocat' } }) },
    repos: {
      get: opts.repoError
        ? vi.fn().mockRejectedValue(opts.repoError)
        : vi.fn().mockResolvedValue({
            data: {
              fork: opts.fork ?? true,
              owner: { login: opts.login ?? 'octocat' },
              full_name: 'octocat/react',
              parent: { full_name: 'facebook/react' },
            },
          }),
    },
    pulls: { get: vi.fn().mockResolvedValue({ data: { head: { ref: opts.head ?? 'fix-lint', repo: HEAD_REPO } } }) },
  };
  mockGetOctokit.mockReturnValue(octokit as never);
  return octokit;
}

/** `git` arguments from `-C` on, without the two `-c` settings the shared helper puts first. */
const fromDir = (args: string[]): string[] => (args[0] === '-c' ? args.slice(4) : args);

/** The `git init` and `git fetch` that copy the branch into the private repo the push runs from (#1937). */
const isImport = (args: string[]): boolean => args[0] === 'init' || fromDir(args)[2] === '-c';

/** `git remote -v` answers with `remotes`; `git push` answers with `push` (a string) or throws it (an Error). */
function fakeGit(remotes: string, push: string | Error = '') {
  mockExecFileSync.mockImplementation(((_cmd: string, args: string[]) => {
    if (fromDir(args)[2] === 'remote') return remotes;
    if (isImport(args)) return '';
    if (fromDir(args)[2] === 'push') {
      if (push instanceof Error) throw push;
      return push;
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  }) as never);
}

const forkRemotes =
  'origin\thttps://github.com/OctoCat/react.git (fetch)\norigin\thttps://github.com/OctoCat/react.git (push)\nupstream\thttps://github.com/facebook/react.git (fetch)\nupstream\thttps://github.com/facebook/react.git (push)\n';

function entry(over: Partial<OvernightPrepared> = {}): OvernightPrepared {
  return {
    url: 'https://github.com/facebook/react/pull/42',
    branch: 'overnight/42-2026-09-18',
    worktree: tmp,
    recordedAt: 'x',
    ...over,
  };
}

function record(prepared: OvernightPrepared[]): OvernightRecord {
  return { runAt: 'now', reportPath: path.join(tmp, 'r.md'), prepareCount: 1, judgmentCount: 0, prepared };
}

function pushCalls(): string[][] {
  return mockExecFileSync.mock.calls.map((c) => fromDir(c[1] as string[])).filter((args) => args[2] === 'push');
}

beforeEach(() => {
  // Under the worktrees root of the temp HOME: push-prep refuses a worktree anywhere else (#1937).
  const root = path.join(os.homedir(), '.oss-autopilot', 'worktrees');
  fs.mkdirSync(root, { recursive: true });
  tmp = fs.mkdtempSync(path.join(root, 'push-prep-'));
  vi.clearAllMocks();
  mockCheckpoint.mockResolvedValue(null);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('parseRemoteOwner', () => {
  it.each([
    ['https://github.com/octocat/react.git', 'octocat', 'react'],
    ['https://github.com/octocat/react', 'octocat', 'react'],
    ['https://github.com/octocat/react/', 'octocat', 'react'],
    ['https://user@github.com/octocat/next.js.git', 'octocat', 'next.js'],
    ['git@github.com:OctoCat/react.git', 'OctoCat', 'react'],
    ['git@github.com:octocat/react', 'octocat', 'react'],
    ['ssh://git@github.com/octocat/react.git', 'octocat', 'react'],
    ['ssh://git@github.com:22/octocat/react.git', 'octocat', 'react'],
    ['https://GitHub.com/octocat/react.git', 'octocat', 'react'],
  ])('%s -> %s/%s', (url, owner, repo) => {
    expect(parseRemoteOwner(url)).toEqual({ owner, repo });
  });

  it.each([
    'https://gitlab.com/octocat/react.git',
    'https://github.com/octocat',
    'https://github.com/octocat/react/pull/1',
    'https://evil.example/github.com/octocat/react.git',
    'git@github.com:octocat/re po.git',
    '',
  ])('rejects %s', (url) => {
    expect(parseRemoteOwner(url)).toBeNull();
  });
});

describe('resolvePushRemote: multiple push URLs', () => {
  it('never picks a remote with more than one push URL, even when the first one is ours', () => {
    // `git push origin` would push to both; `git remote -v` prints one (push) line per URL.
    const remotes = parseRemotesOutput(
      'origin\thttps://github.com/octocat/react.git (fetch)\norigin\thttps://github.com/octocat/react.git (push)\norigin\thttps://github.com/victim/react.git (push)\n',
    );
    expect(remotes).toHaveLength(2);
    expect(resolvePushRemote(remotes, 'octocat')).toBeNull();
  });

  it('still picks a second, clean remote owned by the login', () => {
    const remotes = parseRemotesOutput(
      'origin\thttps://github.com/octocat/react.git (push)\norigin\thttps://github.com/victim/react.git (push)\nfork\tgit@github.com:octocat/react.git (push)\n',
    );
    expect(resolvePushRemote(remotes, 'octocat')).toEqual({ remote: 'fork', owner: 'octocat', repo: 'react' });
  });
});

describe('parseRemotesOutput', () => {
  it('keeps one push URL per remote', () => {
    expect(parseRemotesOutput(forkRemotes)).toEqual([
      { name: 'origin', url: 'https://github.com/OctoCat/react.git' },
      { name: 'upstream', url: 'https://github.com/facebook/react.git' },
    ]);
    expect(parseRemotesOutput('')).toEqual([]);
  });
});

describe('resolvePushRemote', () => {
  it('matches the parsed owner case-insensitively over https and ssh, ignoring remote names', () => {
    const remotes = [
      { name: 'origin', url: 'https://github.com/facebook/react.git' },
      { name: 'mine', url: 'git@github.com:OCTOCAT/react.git' },
    ];
    expect(resolvePushRemote(remotes, 'octocat')).toEqual({ remote: 'mine', owner: 'OCTOCAT', repo: 'react' });
    expect(resolvePushRemote(parseRemotesOutput(forkRemotes), 'octocat')?.remote).toBe('origin');
  });

  it('never matches by substring, prefix, or remote name', () => {
    const remotes = [
      { name: 'octocat', url: 'https://github.com/facebook/react.git' },
      { name: 'origin', url: 'https://github.com/octocat-mirror/react.git' },
      { name: 'other', url: 'https://github.com/notoctocat/react.git' },
      { name: 'gitlab', url: 'https://gitlab.com/octocat/react.git' },
    ];
    expect(resolvePushRemote(remotes, 'octocat')).toBeNull();
  });

  it('never picks a remote whose name looks like an option', () => {
    const remotes = [
      { name: '--force', url: 'https://github.com/octocat/react.git' },
      { name: '-f', url: 'https://github.com/octocat/react.git' },
    ];
    expect(resolvePushRemote(remotes, 'octocat')).toBeNull();
  });
});

describe('buildPrepRef', () => {
  it('always lands under refs/heads/prep/', () => {
    expect(buildPrepRef('overnight/42-2026-09-18')).toBe('refs/heads/prep/overnight/42-2026-09-18');
    expect(buildPrepRef('main')).toBe(`${PREP_REF_PREFIX}main`);
    expect(prepBranchName(buildPrepRef('x'))).toBe('prep/x');
  });

  it.each([
    '',
    '/main',
    'main/',
    'a//b',
    '../refs/heads/main',
    'a..b',
    'a b',
    'a:b',
    'a~1',
    'a^',
    'a?',
    'a*',
    'a[b',
    String.raw`a\b`,
    'a@{1}',
    'a.lock',
    'a\nb',
  ])('refuses %j', (branch) => {
    expect(() => buildPrepRef(branch)).toThrow(/not a valid ref name/);
  });

  it('prepBranchName rejects a ref outside the namespace as a programming error', () => {
    expect(() => prepBranchName('refs/heads/main')).toThrow(PrepNamespaceError);
    expect(() => prepBranchName(PREP_REF_PREFIX)).toThrow(PrepNamespaceError);
  });
});

describe('compareUrlFor', () => {
  it('points at the fork with the PR head on the left', () => {
    expect(compareUrlFor({ owner: 'octocat', repo: 'react' }, 'fix-lint', 'prep/overnight/42')).toBe(
      'https://github.com/octocat/react/compare/fix-lint...prep/overnight/42',
    );
  });
});

describe('runOvernightPushPrep', () => {
  it('refuses inside an unattended run before touching state, GitHub or git', async () => {
    vi.stubEnv('OSS_AUTOPILOT_UNATTENDED', '1');
    try {
      await expect(runOvernightPushPrep({ dryRun: false })).rejects.toThrow(/unattended run/);
      expect(mockGetOctokit).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses before any run', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(undefined));
    fakeOctokit();
    await expect(runOvernightPushPrep({ dryRun: true })).rejects.toThrow(/run `overnight` first/);
  });

  it('refuses when the configured username and the token login disagree', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()]), 'someone-else'));
    fakeOctokit({ login: 'octocat' });
    await expect(runOvernightPushPrep({ dryRun: false })).rejects.toThrow(/does not match the token's login/);
    expect(pushCalls()).toEqual([]);
  });

  it('pushes HEAD to prep/<branch> on the fork remote, never with --force, and records the ref', async () => {
    const reportPath = path.join(tmp, 'r.md');
    fs.writeFileSync(reportPath, '# H\n\n## Prepared branches (1)\n\n- old\n\n## Needs your judgment (0)\n');
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    const octokit = fakeOctokit({ login: 'octocat', fork: true, head: 'fix-lint' });
    fakeGit(forkRemotes);
    mockCheckpoint.mockResolvedValueOnce('push failed');

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.login).toBe('octocat');
    expect(out.pushed).toBe(1);
    expect(out.skipped).toBe(0);
    expect(out.gistSyncWarning).toBe('push failed');
    expect(out.results[0]).toEqual({
      url: 'https://github.com/facebook/react/pull/42',
      branch: 'overnight/42-2026-09-18',
      status: 'pushed',
      remote: 'origin',
      repo: 'OctoCat/react',
      ref: 'refs/heads/prep/overnight/42-2026-09-18',
      compareUrl: 'https://github.com/OctoCat/react/compare/fix-lint...prep/overnight/42-2026-09-18',
    });
    expect(pushCalls()).toEqual([
      [
        '-C',
        // Never the worktree: a private repo holding only the branch, pushed to the remote's URL.
        expect.stringMatching(/oss-push-prep-.+repo\.git$/),
        'push',
        '--no-follow-tags',
        '--',
        'https://github.com/OctoCat/react.git',
        'refs/heads/overnight/42-2026-09-18:refs/heads/prep/overnight/42-2026-09-18',
      ],
    ]);
    for (const args of pushCalls()) expect(args.join(' ')).not.toMatch(/--force|\+refs/);
    expect(octokit.repos.get).toHaveBeenCalledWith({ owner: 'OctoCat', repo: 'react' });
    expect(octokit.pulls.get).toHaveBeenCalledWith({ owner: 'facebook', repo: 'react', pull_number: 42 });

    const saved = sm.getLastOvernight()!.prepared[0];
    expect(saved.pushedRef).toBe('prep/overnight/42-2026-09-18');
    expect(saved.compareUrl).toBe(out.results[0].compareUrl);
    expect(saved.pushedAt).toMatch(/^\d{4}-/);
    expect(OvernightPreparedSchema.parse(saved)).toEqual(saved);
    expect(sm.setLastOvernight.mock.invocationCallOrder[0]).toBeLessThan(mockCheckpoint.mock.invocationCallOrder[0]);
    const md = fs.readFileSync(reportPath, 'utf8');
    expect(md).toContain('## Prepared branches (1)');
    expect(md).toContain(
      '(pushed to `prep/overnight/42-2026-09-18`, compare https://github.com/OctoCat/react/compare/fix-lint...prep/overnight/42-2026-09-18)',
    );
    expect(md).toContain('## Needs your judgment (0)');
  });

  it('re-run is idempotent: same ref, same state shape, one report line, still no force', async () => {
    const reportPath = path.join(tmp, 'r.md');
    fs.writeFileSync(reportPath, '# H\n\n## Prepared branches (0)\n\n_None recorded yet._\n');
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit(forkRemotes);

    const first = await runOvernightPushPrep({ dryRun: false });
    const firstSaved = sm.getLastOvernight()!.prepared[0];
    const second = await runOvernightPushPrep({ dryRun: false });
    const secondSaved = sm.getLastOvernight()!.prepared[0];

    expect(second.results).toEqual(first.results);
    expect({ ...secondSaved, pushedAt: undefined }).toEqual({ ...firstSaved, pushedAt: undefined });
    expect(pushCalls()).toHaveLength(2);
    expect(new Set(pushCalls().map((c) => c.slice(2).join(' '))).size).toBe(1);
    expect(sm.getLastOvernight()!.prepared).toHaveLength(1);
    const md = fs.readFileSync(reportPath, 'utf8');
    expect(md.match(/pushed to `prep\//g)).toHaveLength(1);
  });

  it('--dry-run resolves the plan and touches neither git push, state, nor the report', async () => {
    const reportPath = path.join(tmp, 'r.md');
    fs.writeFileSync(reportPath, 'untouched');
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: true });

    expect(out.dryRun).toBe(true);
    expect(out.planned).toBe(1);
    expect(out.results[0].status).toBe('planned');
    expect(out.results[0].ref).toBe('refs/heads/prep/overnight/42-2026-09-18');
    expect(pushCalls()).toEqual([]);
    expect(sm.setLastOvernight).not.toHaveBeenCalled();
    expect(mockCheckpoint).not.toHaveBeenCalled();
    expect(fs.readFileSync(reportPath, 'utf8')).toBe('untouched');
    expect(out).not.toHaveProperty('gistSyncWarning');
  });

  it('refuses a remote that is not a fork', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    fakeOctokit({ fork: false });
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.skipped).toBe(1);
    expect(out.results[0]).toMatchObject({
      status: 'skipped',
      remote: 'origin',
      reason: 'OctoCat/react is not a fork',
    });
    expect(pushCalls()).toEqual([]);
    expect(fs.existsSync(path.join(tmp, 'r.md'))).toBe(true);
  });

  it('refuses a fork the login does not own (a transferred repo behind a stale URL)', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    const octokit = fakeOctokit();
    octokit.repos.get.mockResolvedValue({
      data: { fork: true, owner: { login: 'some-org' }, full_name: 'some-org/react' },
    });
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({
      status: 'skipped',
      reason: 'OctoCat/react resolved to some-org/react, not owned by octocat',
    });
    expect(pushCalls()).toEqual([]);
  });

  it('skips when the fork lookup fails rather than guessing', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    fakeOctokit({ repoError: new Error('Not Found') });
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('skipped');
    expect(out.results[0].reason).toMatch(/could not read OctoCat\/react: Not Found/);
    expect(pushCalls()).toEqual([]);
  });

  it('skips when no remote is owned by the login, when no worktree was recorded, and when it is gone', async () => {
    const gone = path.join(tmp, 'gone');
    mockGetStateManager.mockReturnValue(
      fakeStateManager(
        record([
          entry({ branch: 'a' }),
          entry({ branch: 'b', worktree: undefined }),
          entry({ branch: 'c', worktree: gone }),
        ]),
      ),
    );
    const octokit = fakeOctokit();
    fakeGit('upstream\thttps://github.com/facebook/react.git (push)\n');

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results.map((r) => [r.branch, r.status, r.reason])).toEqual([
      ['a', 'skipped', `no remote in ${tmp} is owned by octocat`],
      ['b', 'skipped', 'no worktree recorded'],
      ['c', 'skipped', `worktree ${gone} does not exist`],
    ]);
    expect(out.skipped).toBe(3);
    expect(octokit.repos.get).not.toHaveBeenCalled();
    expect(pushCalls()).toEqual([]);
  });

  it('never runs git in a worktree outside the worktrees root, directly or through a symlink (#1937)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'push-prep-outside-'));
    const link = path.join(tmp, 'link');
    fs.symlinkSync(outside, link);
    const prepared = [entry({ branch: 'a', worktree: outside }), entry({ branch: 'b', worktree: link })];
    const sm = fakeStateManager(record(prepared));
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });
    fs.rmSync(outside, { recursive: true, force: true });

    expect(out.results.map((r) => r.status)).toEqual(['skipped', 'skipped']);
    expect(out.results[0].reason).toMatch(/is not under .*\.oss-autopilot[/\\]worktrees$/);
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it('never runs git in a sibling folder whose name starts with the worktrees root (#2186)', async () => {
    const sibling = fs.mkdtempSync(path.join(os.homedir(), '.oss-autopilot', 'worktrees-x'));
    const outside = entry({ worktree: sibling });
    mockGetStateManager.mockReturnValue(fakeStateManager(record([outside])));
    fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });
    fs.rmSync(sibling, { recursive: true, force: true });

    expect(out.results[0]).toMatchObject({ status: 'skipped', reason: expect.stringContaining('is not under') });
    expect(mockExecFileSync).not.toHaveBeenCalled();
  });

  it.each([
    ['the same run', 'now', { prepareCount: 7 }],
    ['an older run', 'earlier', { prepareCount: 1 }],
  ])('after a Gist conflict onto %s, what was pushed and the report are staged again', async (_case, runAt, kept) => {
    const unpushed = record([entry()]);
    const sm = Object.assign(fakeStateManager(unpushed), {
      isGistMode: () => true,
      setOvernightReportDocument: vi.fn(),
    });
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit(forkRemotes);
    mockCheckpoint.mockImplementationOnce((_sm, _module, reapply) => {
      // The refresh swaps in the Gist's copy, which has no push, and drops the staged report.
      sm.setLastOvernight({ ...unpushed, runAt, prepareCount: 7 });
      sm.setOvernightReportDocument.mockClear();
      reapply?.();
      return Promise.resolve(null);
    });

    await runOvernightPushPrep({ dryRun: false });

    expect(sm.getLastOvernight()).toMatchObject({ runAt: 'now', ...kept });
    expect(sm.getLastOvernight()?.prepared[0].pushedRef).toBe('prep/overnight/42-2026-09-18');
    expect(sm.setOvernightReportDocument).toHaveBeenCalledWith(expect.stringContaining('(pushed to `prep/'));
  });

  it('a branch that cannot be copied out of the worktree is `failed`, and nothing is pushed (#1937)', async () => {
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    mockExecFileSync.mockImplementation(((_cmd: string, args: string[]) => {
      if (fromDir(args)[2] === 'remote') return forkRemotes;
      throw new Error('boom');
    }) as never);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('failed');
    expect(out.results[0].reason).toBe('reading the branch from the worktree failed: boom');
    expect(pushCalls()).toEqual([]);
  });

  it.each([
    ['a pushInsteadOf or pushurl naming another repo the login owns', 'https://github.com/octocat/other.git'],
    ['a rewrite to a repo with a similar name', 'git@github.com:octocat/react-private.git'],
  ])('skips when the remote disagrees with the PR head repo: %s (#1937)', async (_case, pushLine) => {
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    const octokit = fakeOctokit();
    // What `git remote -v` prints after the worktree's own config rewrote the push URL.
    fakeGit(`origin\thttps://github.com/octocat/react.git (fetch)\norigin\t${pushLine} (push)\n`);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('skipped');
    expect(out.results[0].reason).toMatch(/^remote origin points at octocat\/\S+, not OctoCat\/react$/);
    expect(octokit.repos.get).not.toHaveBeenCalled();
    expect(mockExecFileSync).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['plain http', 'https://github.com/octocat/react.git'.replace('https', 'http')],
    ['userinfo in the URL', 'https://someone:secret@github.com/octocat/react.git'],
    ['ssh on another port', 'ssh://git@github.com:22/octocat/react.git'],
    ['ssh with the host spelled another way', 'git@GitHub.com:octocat/react.git'],
  ])('pushes to the URL built from the PR head repo, never the remote string: %s (#1937)', async (_case, url) => {
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    const octokit = fakeOctokit();
    fakeGit(`origin\t${url} (fetch)\norigin\t${url} (push)\n`);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('pushed');
    expect(pushCalls()).toHaveLength(1);
    expect(pushCalls()[0][5]).toBe('https://github.com/OctoCat/react.git');
    expect(pushCalls()[0].join(' ')).not.toContain(url);
    // The fork check now also requires the fork's parent to be the PR's repo.
    expect(octokit.repos.get).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['scp-style', 'git@github.com:octocat/react.git'],
    ['ssh://', 'ssh://git@github.com/octocat/react'],
  ])('keeps the ssh transport of an ssh remote, with the URL still built from the target: %s', async (_case, url) => {
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit(`origin\t${url} (fetch)\norigin\t${url} (push)\n`);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('pushed');
    // Owner and repo as GitHub names them (`OctoCat`), not as the remote spells them.
    expect(pushCalls()[0][5]).toBe('git@github.com:OctoCat/react.git');
  });

  it('picks the login-owned remote that names the target when an earlier one does not', async () => {
    const sm = fakeStateManager(record([entry()]));
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit('origin\thttps://github.com/octocat/other.git (push)\nfork\thttps://github.com/octocat/react.git (push)\n');

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({ status: 'pushed', remote: 'fork', repo: 'octocat/react' });
    expect(pushCalls()[0][5]).toBe('https://github.com/OctoCat/react.git');
  });

  it('skips a fork of some other repository, and a PR whose head repo cannot be read (#1937)', async () => {
    const prepared = [entry({ branch: 'a' }), entry({ branch: 'b', url: 'https://github.com/facebook/react/pull/43' })];
    const sm = fakeStateManager(record(prepared));
    mockGetStateManager.mockReturnValue(sm);
    const octokit = fakeOctokit();
    octokit.repos.get.mockResolvedValue({
      data: { fork: true, owner: { login: 'octocat' }, full_name: 'octocat/react', parent: { full_name: 'x/react' } },
    });
    octokit.pulls.get
      .mockResolvedValueOnce({ data: { head: { ref: 'fix-lint', repo: HEAD_REPO } } })
      .mockResolvedValueOnce({ data: { head: { ref: 'fix-lint', repo: null } } });
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results.map((r) => r.reason)).toEqual([
      'octocat/react is not a fork of facebook/react',
      'could not read the head repository of https://github.com/facebook/react/pull/43',
    ]);
    expect(pushCalls()).toEqual([]);
  });

  it('a non-fast-forward is a skip with a reason, never a retry with --force', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    fakeOctokit();
    const rejected = Object.assign(new Error('Command failed: git push'), {
      stderr:
        ' ! [rejected]        HEAD -> prep/overnight/42-2026-09-18 (non-fast-forward)\nerror: failed to push some refs\n',
    });
    fakeGit(forkRemotes, rejected);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({
      status: 'skipped',
      ref: 'refs/heads/prep/overnight/42-2026-09-18',
      reason: 'non-fast-forward: prep/overnight/42-2026-09-18 on origin has commits this worktree lacks; not forced',
    });
    expect(pushCalls()).toHaveLength(1);
    expect(pushCalls()[0].join(' ')).not.toContain('force');
    expect(mockGetStateManager().getLastOvernight()!.prepared[0]).not.toHaveProperty('pushedRef');
  });

  it("any other push failure is `failed` with git's own stderr, and other entries still proceed", async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry({ branch: 'a' }), entry({ branch: 'b' })])));
    fakeOctokit();
    let calls = 0;
    mockExecFileSync.mockImplementation(((_cmd: string, args: string[]) => {
      if (fromDir(args)[2] === 'remote') return forkRemotes;
      if (isImport(args)) return '';
      if (++calls === 1) throw Object.assign(new Error('boom'), { stderr: 'fatal: unable to access' });
      return '';
    }) as never);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results.map((r) => r.status)).toEqual(['failed', 'pushed']);
    expect(out.results[0].reason).toMatch(/^push failed: boom \[git: fatal: unable to access\]/);
    expect(out).toMatchObject({ failed: 1, pushed: 1, skipped: 0 });
  });

  it('a `[rejected]` that is not a non-fast-forward (stale info, hook) is `failed`, not mislabelled as divergence', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    fakeOctokit();
    fakeGit(forkRemotes, Object.assign(new Error('x'), { stderr: ' ! [rejected] a -> prep/a (stale info)' }));

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('failed');
    expect(out.results[0].reason).not.toMatch(/non-fast-forward/);
  });

  it('a git timeout says so, and that the ref may still have landed', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    fakeOctokit();
    fakeGit(forkRemotes, Object.assign(new Error('spawnSync git ETIMEDOUT'), { code: 'ETIMEDOUT' }));

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({ status: 'failed', reason: expect.stringMatching(/timed out after 60s/) });
  });

  it('records why a branch was not pushed, and clears it once the branch is pushed', async () => {
    const sm = fakeStateManager(record([entry({ branch: 'a' }), entry({ branch: 'b', pushProblem: 'old reason' })]));
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    let calls = 0;
    mockExecFileSync.mockImplementation(((_cmd: string, args: string[]) => {
      if (fromDir(args)[2] === 'remote') return forkRemotes;
      if (isImport(args)) return '';
      if (++calls === 1) throw Object.assign(new Error('boom'), { stderr: 'remote: Permission denied' });
      return '';
    }) as never);

    const out = await runOvernightPushPrep({ dryRun: false });

    const saved = sm.setLastOvernight.mock.calls[0][0].prepared as OvernightPrepared[];
    expect(saved[0].pushProblem).toMatch(/Permission denied/);
    expect(saved[0].pushedRef).toBeUndefined();
    expect(saved[1]).toMatchObject({ pushedRef: 'prep/b' });
    expect(saved[1].pushProblem).toBeUndefined();
    expect(out.reportWarning).toBeUndefined();
    expect(fs.readFileSync(path.join(tmp, 'r.md'), 'utf8')).toMatch(/NOT pushed: push failed: boom/);
  });

  it('a rate limit propagates, but what was already pushed is recorded and unreached entries are kept', async () => {
    const sm = fakeStateManager(
      record([
        entry({ branch: 'a' }),
        entry({ branch: 'b', url: 'https://github.com/vuejs/core/pull/9' }),
        entry({ branch: 'c' }),
      ]),
    );
    mockGetStateManager.mockReturnValue(sm);
    const octokit = fakeOctokit();
    // entry b is the first to need a second PR-head lookup: make that one hit the limit
    octokit.pulls.get
      .mockResolvedValueOnce({ data: { head: { ref: 'fix-lint', repo: HEAD_REPO } } })
      .mockRejectedValueOnce(Object.assign(new Error('API rate limit exceeded'), { status: 403 }));
    fakeGit(forkRemotes);

    await expect(runOvernightPushPrep({ dryRun: false })).rejects.toThrow(/rate limit/);

    const saved = sm.setLastOvernight.mock.calls[0][0].prepared as OvernightPrepared[];
    expect(saved).toHaveLength(3);
    expect(saved[0].pushedRef).toBe('prep/a');
    expect(saved[1].pushedRef).toBeUndefined();
    expect(saved[2]).toEqual(entry({ branch: 'c' }));
    expect(mockCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('a rate limit on the fork lookup propagates instead of reading as a skip', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    fakeOctokit({ repoError: Object.assign(new Error('too many'), { status: 429 }) });
    fakeGit(forkRemotes);

    await expect(runOvernightPushPrep({ dryRun: false })).rejects.toThrow(/too many/);
    expect(pushCalls()).toHaveLength(0);
  });

  it('reloads state before recording, so a save by another process during the pushes loses nothing (#2177)', async () => {
    const sm = fakeStateManager(record([entry()]));
    const save = sm.setLastOvernight.getMockImplementation() as (r: OvernightRecord) => void;
    // Another process wrote state.json while the push ran: until a reload, the next save is refused.
    let isStale = true;
    sm.reloadIfChanged.mockImplementation(() => {
      const wasStale = isStale;
      isStale = false;
      return wasStale;
    });
    sm.setLastOvernight.mockImplementation((r: OvernightRecord) => {
      if (isStale) throw new ConcurrencyError(1, 2);
      save(r);
    });
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.pushed).toBe(1);
    expect(sm.getLastOvernight()!.prepared[0].pushedRef).toBe('prep/overnight/42-2026-09-18');
  });

  it('a report that cannot be rewritten is a warning: state is saved and the Gist is still checkpointed', async () => {
    const sm = fakeStateManager({ ...record([entry()]), reportPath: path.join(tmp, 'no-such-dir', 'r.md') });
    mockGetStateManager.mockReturnValue(sm);
    fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.pushed).toBe(1);
    expect(out.reportWarning).toMatch(/could not rewrite/);
    expect(sm.setLastOvernight).toHaveBeenCalledTimes(1);
    expect(mockCheckpoint).toHaveBeenCalledTimes(1);
  });

  it('says so when the report was missing and had to be recreated', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry()])));
    fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.reportRecreated).toBe(true);
  });

  it('an invalid branch name is a skip, and the fork verdict is fetched once per repo', async () => {
    mockGetStateManager.mockReturnValue(fakeStateManager(record([entry({ branch: 'a..b' }), entry({ branch: 'ok' })])));
    const octokit = fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0]).toMatchObject({ status: 'skipped', reason: expect.stringMatching(/not a valid ref name/) });
    expect(out.results[1].status).toBe('pushed');
    expect(octokit.repos.get).toHaveBeenCalledTimes(1);
  });

  it('still pushes when the PR head cannot be read, just without a compare URL', async () => {
    mockGetStateManager.mockReturnValue(
      fakeStateManager(record([entry({ url: 'https://github.com/facebook/react/issues/7' })])),
    );
    fakeOctokit();
    fakeGit(forkRemotes);

    const out = await runOvernightPushPrep({ dryRun: false });

    expect(out.results[0].status).toBe('pushed');
    expect(out.results[0]).not.toHaveProperty('compareUrl');
    expect(mockGetStateManager().getLastOvernight()!.prepared[0]).not.toHaveProperty('compareUrl');
  });
});
