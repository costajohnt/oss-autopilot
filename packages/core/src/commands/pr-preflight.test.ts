/**
 * `pr-preflight` against real repositories in a temp dir: a bare "upstream",
 * a bare "fork", and a clone with both as remotes. The remotes fetch from the
 * local paths and carry GitHub push URLs, which is what the command parses.
 * GitHub itself is mocked; nothing here reaches the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  getState: vi.fn(),
  reposGet: vi.fn(),
  getBranch: vi.fn(),
  graphql: vi.fn(),
  search: vi.fn(),
  issuesGet: vi.fn(),
}));

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: () => ({ getState: mocks.getState }),
    getGitHubTokenAsync: mocks.token,
    requireGitHubToken: () => 'token',
    getOctokit: () => ({
      repos: { get: mocks.reposGet, getBranch: mocks.getBranch },
      graphql: mocks.graphql,
      search: { issuesAndPullRequests: mocks.search },
      issues: { get: mocks.issuesGet },
    }),
  };
});

import { UNATTENDED_ENV } from '../core/errors.js';
import { PrPreflightOutputSchema } from '../formatters/json.js';
import { git } from './overnight-push-prep.js';
import { printPrPreflight, runPrPreflight, type PrPreflightOutput } from './pr-preflight.js';
import { runDraftPath } from './draft.js';
import { releaseWork } from './work.js';
import { StateManager } from '../core/state.js';
import { isoAt } from '../core/pacing.js';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const ISSUE_URL = 'https://github.com/up/proj/issues/7';

const ctx = { tmp: '', upstream: '', fork: '', seed: '', clone: '' };

function commitFile(dir: string, file: string, content: string): void {
  fs.writeFileSync(path.join(dir, file), content);
  git(dir, ['add', '--', file]);
  git(dir, [...IDENTITY, 'commit', '-q', '-m', `change ${file}`]);
}

/** A remote that fetches from a local bare repository and shows a GitHub URL as its push URL. */
function addRemote(name: string, localPath: string, githubRepo: string): void {
  git(ctx.clone, ['remote', 'add', name, localPath]);
  git(ctx.clone, ['remote', 'set-url', '--push', name, `https://github.com/${githubRepo}.git`]);
}

/** Land a commit on upstream main from another clone, without fetching it into the clone under test. */
function advanceUpstream(file: string): string {
  commitFile(ctx.seed, file, `${file} upstream\n`);
  git(ctx.seed, ['push', '-q', 'origin', 'main']);
  return git(ctx.seed, ['rev-parse', 'HEAD']).trim();
}

function upstreamHead(): string {
  return git(ctx.upstream, ['--git-dir=.', 'rev-parse', 'main']).trim();
}

function statusOf(data: PrPreflightOutput, id: string): string | undefined {
  return data.checks.find((c) => c.id === id)?.status;
}

function summaryOf(data: PrPreflightOutput, id: string): string {
  return data.checks.find((c) => c.id === id)?.summary ?? '';
}

function issueResponse(linkedAuthor: string | null): unknown {
  const source = {
    number: 9,
    url: 'https://github.com/up/proj/pull/9',
    title: 'Fix crash',
    state: 'OPEN',
    isDraft: false,
    updatedAt: null,
    author: { login: linkedAuthor },
    closingIssuesReferences: { nodes: [{ number: 7, repository: { nameWithOwner: 'up/proj' } }] },
  };
  return {
    viewer: { login: 'me' },
    repository: {
      issue: {
        number: 7,
        title: 'Crash on start',
        url: ISSUE_URL,
        state: 'OPEN',
        stateReason: null,
        closedAt: null,
        assignees: { nodes: [] },
        timelineItems: { nodes: linkedAuthor === null ? [] : [{ source }] },
      },
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
  ctx.tmp = fs.realpathSync(made);
  ctx.upstream = path.join(ctx.tmp, 'upstream.git');
  ctx.fork = path.join(ctx.tmp, 'fork.git');
  ctx.seed = path.join(ctx.tmp, 'seed');
  ctx.clone = path.join(ctx.tmp, 'clone');
  git(ctx.tmp, ['init', '-q', '--bare', '-b', 'main', ctx.upstream]);
  git(ctx.tmp, ['init', '-q', '--bare', '-b', 'main', ctx.fork]);
  git(ctx.tmp, ['init', '-q', '-b', 'main', ctx.seed]);
  commitFile(ctx.seed, 'a.txt', 'a\n');
  git(ctx.seed, ['remote', 'add', 'origin', ctx.upstream]);
  git(ctx.seed, ['push', '-q', 'origin', 'main']);

  git(ctx.tmp, ['init', '-q', '-b', 'main', ctx.clone]);
  addRemote('upstream', ctx.upstream, 'up/proj');
  addRemote('origin', ctx.fork, 'me/proj');
  git(ctx.clone, ['fetch', '-q', 'upstream']);
  git(ctx.clone, ['remote', 'set-head', 'upstream', 'main']);
  git(ctx.clone, ['checkout', '-q', '-b', 'fix/thing', 'upstream/main']);
  commitFile(ctx.clone, 'a.txt', 'a fixed\n');

  mocks.token.mockResolvedValue('token');
  mocks.getState.mockReturnValue({
    config: { githubUsername: 'me', maxOpenPRsPerRepo: 2, maxOpenPRsColdRepo: 0, excludeRepos: [] },
    repoScores: {},
    // A merged PR there: not a first contribution, so no recorded policy is a pass.
    mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
  });
  mocks.reposGet.mockResolvedValue({ data: { default_branch: 'main', permissions: { push: false } } });
  mocks.getBranch.mockImplementation(() => Promise.resolve({ data: { commit: { sha: upstreamHead() } } }));
  mocks.search.mockResolvedValue({ data: { total_count: 0 } });
  mocks.graphql.mockResolvedValue(issueResponse(null));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(ctx.tmp, { recursive: true, force: true });
});

describe('runPrPreflight: a ready branch', () => {
  it('passes every check and returns the shape the schema validates', async () => {
    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(PrPreflightOutputSchema.safeParse(data).success).toBe(true);
    expect(data).toMatchObject({
      verdict: 'pass',
      dir: ctx.clone,
      repo: 'up/proj',
      issueUrl: ISSUE_URL,
      branch: 'fix/thing',
      remote: 'upstream',
      remoteRepo: 'up/proj',
      base: 'main',
      mergeBase: upstreamHead(),
      ahead: 1,
      behind: 0,
    });
    expect(data.checks.map((c) => [c.id, c.status])).toEqual([
      ['upstream-drift', 'pass'],
      ['base-branch', 'pass'],
      ['head-branch', 'pass'],
      ['working-tree', 'pass'],
      ['competing-work', 'pass'],
      ['repo-cap', 'pass'],
      ['pacing', 'pass'],
      ['repo-policy', 'pass'],
      ['commit-rules', 'skipped'],
      ['pr-description', 'skipped'],
      ['pr-language', 'skipped'],
    ]);
    expect(mocks.reposGet).toHaveBeenCalledWith({ owner: 'up', repo: 'proj' });
    expect(mocks.getBranch).toHaveBeenCalledWith({ owner: 'up', repo: 'proj', branch: 'main' });
    expect(mocks.search).toHaveBeenCalledWith({ q: 'is:pr is:open author:me repo:up/proj', per_page: 1 });
  });

  it('resolves the working tree root from a subdirectory', async () => {
    const sub = path.join(ctx.clone, 'sub');
    fs.mkdirSync(sub);

    const data = await runPrPreflight({ dir: sub, fetch: false, local: false });

    expect(data.dir).toBe(ctx.clone);
  });

  it('runs in unattended mode: it only reads', async () => {
    vi.stubEnv(UNATTENDED_ENV, '1');

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data.verdict).toBe('pass');
  });

  it('resolves a bare issue number against the upstream remote', async () => {
    const data = await runPrPreflight({ dir: ctx.clone, issue: '#7', fetch: false, local: false });

    expect(data.issueUrl).toBe(ISSUE_URL);
    expect(mocks.graphql).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ number: 7, repo: 'proj' }),
    );
  });
});

describe('runPrPreflight: upstream drift', () => {
  it('reports a stale ref without fetching, then measures the overlap with --fetch', async () => {
    const landed = advanceUpstream('a.txt');
    const before = git(ctx.clone, ['rev-parse', 'upstream/main']).trim();

    const stale = await runPrPreflight({ dir: ctx.clone, fetch: false, local: false });

    expect(stale.verdict).toBe('warn');
    expect(summaryOf(stale, 'upstream-drift')).toContain('upstream/main is stale');
    expect(stale.behind).toBe(0);
    expect(git(ctx.clone, ['rev-parse', 'upstream/main']).trim()).toBe(before);

    const fetched = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });

    expect(git(ctx.clone, ['rev-parse', 'upstream/main']).trim()).toBe(landed);
    expect(fetched).toMatchObject({ verdict: 'warn', behind: 1, ahead: 1 });
    expect(summaryOf(fetched, 'upstream-drift')).toContain('1 commit(s) on upstream/main');
    const drift = fetched.checks.find((c) => c.id === 'upstream-drift');
    expect(drift?.details?.overlapCount).toBe(1);
    expect(String(drift?.details?.overlappingCommits)).toMatch(
      /^<github-content[^>]*>\n?[0-9a-f]{7} change a\.txt\n?<\/github-content>$/,
    );
  });

  it('passes when upstream moved in files the branch does not touch', async () => {
    advanceUpstream('other.txt');

    const data = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });

    expect(data).toMatchObject({ verdict: 'pass', behind: 1 });
    expect(summaryOf(data, 'upstream-drift')).toBe(
      "1 commit(s) behind upstream/main, none touching this branch's files",
    );
  });

  it('treats a file name as a literal path, not a pathspec pattern', async () => {
    commitFile(ctx.clone, '*.txt', 'glob\n');
    advanceUpstream('other.txt');

    const data = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });

    expect(statusOf(data, 'upstream-drift')).toBe('pass');
  });

  it.each(['-x', 'a b.txt', 'new\nline.txt'])('finds the overlap on a file named %j', async (name) => {
    commitFile(ctx.clone, name, 'branch\n');
    advanceUpstream(name);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });

    const drift = data.checks.find((c) => c.id === 'upstream-drift');
    expect(drift?.status).toBe('warn');
    expect(drift?.details?.overlapCount).toBe(1);
  });

  it('warns when the fetch fails and keeps the other checks', async () => {
    fs.rmSync(ctx.upstream, { recursive: true, force: true });
    mocks.getBranch.mockResolvedValue({ data: { commit: { sha: 'c'.repeat(40) } } });

    const data = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });

    expect(summaryOf(data, 'upstream-drift')).toContain('git fetch failed');
    expect(statusOf(data, 'base-branch')).toBe('pass');
  });

  it('warns when the target branch was never fetched', async () => {
    mocks.reposGet.mockResolvedValue({ data: { default_branch: 'trunk' } });

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: false });

    expect(data).toMatchObject({ base: 'trunk', behind: null, mergeBase: null });
    expect(summaryOf(data, 'upstream-drift')).toBe('upstream/trunk is not fetched locally; run again with --fetch');
    expect(summaryOf(data, 'base-branch')).toContain('now defaults to trunk but the clone records main');
  });
});

describe('runPrPreflight: a limit that was hit is not a clean pass', () => {
  it('warns about the changed files it did not compare with upstream', async () => {
    // With a.txt, 501 changed files; the last by name is the one upstream touched too.
    const names = Array.from({ length: 500 }, (_, i) => `f${String(i + 1).padStart(3, '0')}.txt`);
    for (const name of names) fs.writeFileSync(path.join(ctx.clone, name), 'branch\n');
    git(ctx.clone, ['add', '--all']);
    git(ctx.clone, [...IDENTITY, 'commit', '-q', '-m', 'many files']);

    const upToDate = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });
    expect(statusOf(upToDate, 'upstream-drift')).toBe('pass');

    advanceUpstream('f500.txt');
    const data = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });
    expect(data.checks[0]).toMatchObject({ status: 'warn', acceptKeys: ['upstream-drift:partial'] });
    expect(summaryOf(data, 'upstream-drift')).toContain('1 of the files this branch changes were not compared');
  });

  it('warns about the older commits it did not check against the commit rules', async () => {
    withRules(['conventional-commits'], true);
    // The branch's first commit breaks the rule; 200 newer ones follow it.
    const branch = 'refs/heads/fix/thing';
    const commits = Array.from({ length: 200 }, (_, i) => {
      const from = i === 0 ? `from ${branch}^0\n` : '';
      return `commit ${branch}\ncommitter t <t@example.com> ${1_800_000_000 + i} +0000\ndata 6\nfix: x\n${from}\n`;
    });
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the shared git() helper has no stdin, which fast-import reads
    execFileSync('git', ['-C', ctx.clone, 'fast-import', '--quiet'], { input: commits.join('') });

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: true });

    expect(data.ahead).toBe(201);
    expect(statusOf(data, 'commit-rules')).toBe('warn');
    expect(summaryOf(data, 'commit-rules')).toContain('1 older commit(s) on this branch were not checked');
  });
});

/** Name a `core.fsmonitor` program in `configFile`; returns the marker it leaves behind when Git runs it. */
function plantFsmonitor(configFile: string): string {
  const marker = path.join(ctx.tmp, 'fsmonitor.ran');
  const program = path.join(ctx.tmp, 'fsmonitor.sh');
  fs.writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
  fs.appendFileSync(configFile, `[core]\n\tfsmonitor = ${program}\n`);
  return marker;
}

describe('runPrPreflight: a directory whose own config names a program', () => {
  it('refuses a directory laid out as a bare repository, without running it', async () => {
    const dir = path.join(ctx.tmp, 'planted');
    git(ctx.tmp, ['init', '-q', '--bare', '-b', 'main', dir]);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    git(ctx.tmp, ['--git-dir', dir, '--work-tree', dir, 'add', '--', path.join(dir, 'a.txt')]);
    fs.appendFileSync(path.join(dir, 'config'), `[core]\n\tbare = false\n\tworktree = ${dir}\n`);
    const marker = plantFsmonitor(path.join(dir, 'config'));

    await expect(runPrPreflight({ dir, fetch: false, local: true })).rejects.toThrow(/Not a git working tree/);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('does not run the fsmonitor program of an ordinary clone', async () => {
    const marker = plantFsmonitor(path.join(ctx.clone, '.git', 'config'));
    const data = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });
    expect(data.verdict).toBe('pass');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('still works in a linked worktree, of a clone and of a bare repository', async () => {
    const linked = path.join(ctx.tmp, 'linked');
    git(ctx.clone, ['worktree', 'add', '-q', '-b', 'fix/linked', linked, 'fix/thing']);
    expect(await runPrPreflight({ dir: linked, fetch: true, local: false })).toMatchObject({
      verdict: 'pass',
      dir: linked,
      branch: 'fix/linked',
    });

    const ofBare = path.join(ctx.tmp, 'of-bare');
    git(ctx.tmp, ['--git-dir', ctx.upstream, 'worktree', 'add', '-q', '-b', 'fix/bare', ofBare, 'main']);
    expect(await runPrPreflight({ dir: ofBare, fetch: false, local: true })).toMatchObject({
      dir: ofBare,
      branch: 'fix/bare',
    });
  });
});

describe('runPrPreflight: base and head', () => {
  it('fails when --base names a branch that does not exist upstream', async () => {
    mocks.getBranch.mockRejectedValue(Object.assign(new Error('Branch not found'), { status: 404 }));

    const data = await runPrPreflight({ dir: ctx.clone, base: 'nope', fetch: false, local: false });

    expect(data.verdict).toBe('fail');
    expect(summaryOf(data, 'base-branch')).toBe('branch nope does not exist on up/proj (default branch: main)');
    expect(mocks.getBranch).toHaveBeenCalledWith({ owner: 'up', repo: 'proj', branch: 'nope' });
  });

  it('keeps the local checks when the repository read fails', async () => {
    mocks.getBranch.mockRejectedValue(Object.assign(new Error('rate limited'), { status: 403 }));

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(summaryOf(data, 'base-branch')).toBe('GitHub request failed: rate limited; local guess: main');
    expect(data).toMatchObject({ base: 'main', behind: 0, ahead: 1 });
    expect(statusOf(data, 'upstream-drift')).toBe('pass');
    expect(statusOf(data, 'competing-work')).toBe('pass');
  });

  it('fails on a detached HEAD', async () => {
    git(ctx.clone, ['checkout', '-q', '--detach']);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: false });

    expect(data).toMatchObject({ verdict: 'fail', branch: null });
    expect(statusOf(data, 'head-branch')).toBe('fail');
  });

  it('fails on the default branch and warns on a dirty tree', async () => {
    git(ctx.clone, ['checkout', '-q', '-b', 'main', 'upstream/main']);
    fs.writeFileSync(path.join(ctx.clone, 'new.txt'), 'new\n');

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: false });

    expect(statusOf(data, 'head-branch')).toBe('fail');
    expect(summaryOf(data, 'working-tree')).toContain('1 uncommitted change(s)');
  });

  it('in a fork-only clone behind upstream, reports the missing remote instead of a stale ref', async () => {
    git(ctx.seed, ['push', '-q', ctx.fork, 'main']);
    advanceUpstream('other.txt');
    git(ctx.clone, ['remote', 'remove', 'upstream']);
    git(ctx.clone, ['fetch', '-q', 'origin']);

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: true, local: false });

    // How a caller sees that the clone has no remote for the upstream repository (#2142).
    expect(data).toMatchObject({ repo: 'up/proj', remote: 'origin', remoteRepo: 'me/proj', behind: 0 });
    expect(summaryOf(data, 'upstream-drift')).toBe(
      'no remote points at up/proj, so drift was measured against origin/main instead (0 behind); add a remote for up/proj',
    );
    expect(statusOf(data, 'upstream-drift')).toBe('warn');
  });

  it('warns when the user has no fork remote and cannot push upstream', async () => {
    git(ctx.clone, ['remote', 'remove', 'origin']);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: false });

    expect(summaryOf(data, 'head-branch')).toContain('no remote is owned by me');
  });
});

describe('runPrPreflight: competing work and repo cap', () => {
  it('fails when someone else has an open PR that closes the issue', async () => {
    mocks.graphql.mockResolvedValue(issueResponse('rival'));

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data.verdict).toBe('fail');
    expect(summaryOf(data, 'competing-work')).toContain('taken: open PR by rival');
  });

  it('warns when the open closing PR is the user own', async () => {
    mocks.graphql.mockResolvedValue(issueResponse('me'));

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data.verdict).toBe('warn');
    expect(statusOf(data, 'competing-work')).toBe('warn');
  });

  it('skips the cap check, not the whole gate, when the username is not configured', async () => {
    mocks.getState.mockReturnValue({
      config: { githubUsername: '' },
      repoScores: {},
      mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
    });

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(statusOf(data, 'repo-cap')).toBe('skipped');
    expect(statusOf(data, 'competing-work')).toBe('pass');
    expect(statusOf(data, 'head-branch')).toBe('warn');
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('warns when the issue could not be verified and keeps every other check', async () => {
    mocks.graphql.mockRejectedValue(new Error('socket hang up'));

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data.verdict).toBe('warn');
    expect(summaryOf(data, 'competing-work')).toContain('could not verify the issue (socket hang up)');
    expect(statusOf(data, 'base-branch')).toBe('pass');
    expect(statusOf(data, 'repo-cap')).toBe('pass');
  });

  it('skips the cap check when its search fails and keeps every other check', async () => {
    mocks.search.mockRejectedValue(new Error('secondary rate limit'));

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data.verdict).toBe('pass');
    expect(summaryOf(data, 'repo-cap')).toBe('GitHub request failed: secondary rate limit');
    expect(statusOf(data, 'competing-work')).toBe('pass');
  });

  it('still rejects an issue that does not exist', async () => {
    mocks.graphql.mockResolvedValue({ viewer: { login: 'me' }, repository: { issue: null } });

    await expect(runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false })).rejects.toThrow(
      /Issue not found/,
    );
  });

  it('runs the cap check only for a new PR', async () => {
    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: false });

    expect(summaryOf(data, 'repo-cap')).toBe('no issue, title or body given (the cap gates a new PR)');
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('a staged body makes it a new PR: the cap runs without an issue, as in pr-create (#2130)', async () => {
    mocks.search.mockResolvedValue({ data: { total_count: 2 } });
    const bodyFile = stageBody('The parser now returns an empty list for blank input.');

    const data = await runPrPreflight({ bodyFile, dir: ctx.clone, fetch: false, local: false });

    expect(summaryOf(data, 'repo-cap')).toContain('at the cap of 2');
    expect(statusOf(data, 'competing-work')).toBe('skipped');
    fs.rmSync(path.join(os.homedir(), '.oss-autopilot'), { recursive: true, force: true });
  });

  it('warns at the open-PR cap', async () => {
    mocks.search.mockResolvedValue({ data: { total_count: 2 } });

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data.verdict).toBe('warn');
    expect(summaryOf(data, 'repo-cap')).toContain('at the cap of 2');
  });

  it('defers a new PR at the pacing cap, counted from state (#1911)', async () => {
    const createdAt = isoAt(Date.now() - 60 * 60 * 1000);
    mocks.getState.mockReturnValue({
      config: { githubUsername: 'me', excludeRepos: [], maxNewPrsPerDay: 1 },
      repoScores: {},
      mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
      lastDigest: { openPRs: [{ url: 'https://github.com/other/repo/pull/3', createdAt }] },
    });

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data.verdict).toBe('fail');
    expect(statusOf(data, 'pacing')).toBe('fail');
    expect(summaryOf(data, 'pacing')).toContain('1 new PRs in the last 24 hours, at the cap of 1 (maxNewPrsPerDay)');
  });
});

/** In-memory state with no digest (as on a fresh machine) and the PR cap set. */
function pacedState(): StateManager {
  const sm = new StateManager(true);
  sm.updateConfig({ githubUsername: 'me', maxNewPrsPerDay: 5 });
  mocks.getState.mockImplementation(() => ({ ...sm.getState(), repoScores: {} }));
  return sm;
}

async function preflightAt(ms: number) {
  vi.setSystemTime(ms);
  return runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });
}

describe('runPrPreflight: pacing with PRs recorded at creation (#1911)', () => {
  const HOUR = 60 * 60 * 1000;
  const NINE = Date.parse('2026-12-04T09:00:00Z');

  afterEach(() => {
    vi.useRealTimers();
  });

  it('defers the sixth PR a session opens after daily, then lets it through once the first leaves the window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const sm = pacedState();
    // daily ran at 9:00; the session then opens a PR every 30 minutes, recording each one.
    for (let i = 1; i <= 5; i++) {
      const at = NINE + i * 0.5 * HOUR;
      expect(statusOf(await preflightAt(at), 'pacing')).toBe('pass');
      vi.setSystemTime(at);
      await releaseWork(sm, { pr: `https://github.com/org${i}/proj/pull/${i}` });
    }

    const sixth = await preflightAt(NINE + 3 * HOUR);
    expect(statusOf(sixth, 'pacing')).toBe('fail');
    expect(summaryOf(sixth, 'pacing')).toContain(`the window frees at ${isoAt(NINE + 24.5 * HOUR)}`);

    expect(statusOf(await preflightAt(NINE + 24.5 * HOUR + 1), 'pacing')).toBe('pass');
  });
});

describe('runPrPreflight: without GitHub', () => {
  it('runs the local checks and skips the network checks without a token', async () => {
    mocks.token.mockResolvedValue(null);

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(data).toMatchObject({ verdict: 'pass', base: 'main', behind: 0, ahead: 1 });
    expect(data.checks.map((c) => [c.id, c.status])).toEqual([
      ['upstream-drift', 'pass'],
      ['base-branch', 'skipped'],
      ['head-branch', 'pass'],
      ['working-tree', 'pass'],
      ['competing-work', 'skipped'],
      ['repo-cap', 'skipped'],
      ['pacing', 'pass'],
      ['repo-policy', 'pass'],
      ['commit-rules', 'skipped'],
      ['pr-description', 'skipped'],
      ['pr-language', 'skipped'],
    ]);
    expect(summaryOf(data, 'repo-cap')).toContain('no GitHub token');
    expect(mocks.reposGet).not.toHaveBeenCalled();
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('--local makes no GitHub read and still measures the branch', async () => {
    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: true, local: true });

    expect(data).toMatchObject({ verdict: 'pass', base: 'main', behind: 0, ahead: 1, mergeBase: upstreamHead() });
    expect(summaryOf(data, 'base-branch')).toBe('local mode (--local); local guess: main');
    expect(summaryOf(data, 'competing-work')).toBe('local mode (--local)');
    expect(summaryOf(data, 'repo-cap')).toBe('local mode (--local)');
    expect(mocks.token).not.toHaveBeenCalled();
    expect(mocks.reposGet).not.toHaveBeenCalled();
    expect(mocks.graphql).not.toHaveBeenCalled();
    expect(mocks.search).not.toHaveBeenCalled();
  });

  it('--local falls back to the default branch origin records when the upstream remote has no HEAD', async () => {
    git(ctx.clone, ['remote', 'set-head', 'upstream', '--delete']);
    git(ctx.seed, ['push', '-q', ctx.fork, 'main']);
    git(ctx.clone, ['fetch', '-q', 'origin']);
    git(ctx.clone, ['remote', 'set-head', 'origin', 'main']);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: true });

    expect(data).toMatchObject({ remote: 'upstream', base: 'main', ahead: 1 });
  });

  it('skips the network checks when no remote is a GitHub repository', async () => {
    git(ctx.clone, ['remote', 'set-url', '--push', 'upstream', ctx.upstream]);
    git(ctx.clone, ['remote', 'remove', 'origin']);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: false });

    expect(data).toMatchObject({ repo: null, remote: 'upstream', behind: 0 });
    expect(summaryOf(data, 'base-branch')).toBe('no remote points at a GitHub repository; local guess: main');
    expect(mocks.token).not.toHaveBeenCalled();
  });

  it('warns when the clone has no remote at all', async () => {
    git(ctx.clone, ['remote', 'remove', 'upstream']);
    git(ctx.clone, ['remote', 'remove', 'origin']);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: true, local: false });

    expect(data).toMatchObject({ verdict: 'warn', remote: null, base: null });
    expect(summaryOf(data, 'upstream-drift')).toBe('no git remote to compare against');
  });
});

describe('runPrPreflight: input validation', () => {
  it('rejects a directory that is not a git working tree', async () => {
    await expect(runPrPreflight({ dir: ctx.tmp, fetch: false, local: false })).rejects.toThrow(
      /Not a git working tree/,
    );
  });

  it('rejects a base branch that looks like an option', async () => {
    await expect(
      runPrPreflight({ dir: ctx.clone, base: '--upload-pack=x', fetch: true, local: false }),
    ).rejects.toThrow(/Invalid base branch name/);
  });

  it('rejects a default branch GitHub names with shell syntax, before returning or fetching it (#2174)', async () => {
    mocks.reposGet.mockResolvedValue({ data: { default_branch: '$(touch${IFS}x)' } });
    for (const base of [undefined, 'main']) {
      await expect(runPrPreflight({ base, dir: ctx.clone, fetch: true, local: false })).rejects.toThrow(
        /The default branch of up\/proj is named .*only letters, digits/,
      );
    }
  });

  it('rejects a default branch the clone records with shell syntax (#2174)', async () => {
    git(ctx.clone, ['symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/$(id)']);
    await expect(runPrPreflight({ dir: ctx.clone, fetch: false, local: true })).rejects.toThrow(
      /The default branch the clone records is named "\$\(id\)"/,
    );
  });

  it('rejects a pull request URL as the issue', async () => {
    const pr = 'https://github.com/up/proj/pull/9';
    await expect(runPrPreflight({ dir: ctx.clone, issue: pr, fetch: false, local: false })).rejects.toThrow(
      /Invalid issue URL/,
    );
  });

  it('rejects an issue number when no remote names a GitHub repository', async () => {
    git(ctx.clone, ['remote', 'remove', 'upstream']);
    git(ctx.clone, ['remote', 'remove', 'origin']);

    await expect(runPrPreflight({ dir: ctx.clone, issue: '7', fetch: false, local: false })).rejects.toThrow(
      /pass the issue URL/,
    );
  });
});

describe('runPrPreflight: repo contribution policy (#1953)', () => {
  it('fails for a repo in aiPolicyBlocklist, whatever is stored', async () => {
    mocks.getState.mockReturnValue({
      config: { githubUsername: 'me', excludeRepos: [], aiPolicyBlocklist: ['Up/Proj'] },
      repoScores: {},
      mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
      repoPolicies: {
        'up/proj': {
          aiPolicy: 'allowed',
          cla: 'none',
          commitRules: [],
          prGate: 'none',
          source: [],
          reviewedByUser: true,
          updatedAt: '2026-11-01T00:00:00.000Z',
        },
      },
    });

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: true });

    expect(data.verdict).toBe('fail');
    expect(statusOf(data, 'repo-policy')).toBe('fail');
    expect(summaryOf(data, 'repo-policy')).toContain('does not accept AI-assisted contributions');
  });

  it('finds a merged history under a differently cased repoScores key', async () => {
    mocks.getState.mockReturnValue({
      config: { githubUsername: 'me', excludeRepos: [] },
      repoScores: { 'Up/Proj': { repo: 'Up/Proj', mergedPRCount: 3 } },
    });

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: true });

    expect(statusOf(data, 'repo-policy')).toBe('pass');
  });

  it('warns on a first contribution with no recorded policy', async () => {
    mocks.getState.mockReturnValue({ config: { githubUsername: 'me', excludeRepos: [] }, repoScores: {} });

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: true });

    expect(statusOf(data, 'repo-policy')).toBe('warn');
    expect(summaryOf(data, 'repo-policy')).toContain('policy set --repo up/proj');
  });
});

/** State with a stored, reviewed policy for up/proj, not a first contribution. */
function withPolicy(overrides: Record<string, unknown>): void {
  mocks.getState.mockReturnValue({
    config: { githubUsername: 'me', excludeRepos: [] },
    repoScores: {},
    mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
    repoPolicies: {
      'up/proj': {
        aiPolicy: 'allowed',
        cla: 'none',
        commitRules: [],
        prGate: 'none',
        source: [],
        reviewedByUser: true,
        updatedAt: '2026-11-01T00:00:00.000Z',
        ...overrides,
      },
    },
  });
}

/** Write `text` as the staged PR body in the draft directory and return its path. */
function stageBody(text: string): string {
  const file = runDraftPath({ name: 'oss-up-proj-7-pr-body.md' }).path;
  fs.writeFileSync(file, text, { mode: 0o600 });
  return file;
}

describe('runPrPreflight: the staged body and the issue labels (#2040)', () => {
  afterEach(() => {
    fs.rmSync(path.join(os.homedir(), '.oss-autopilot'), { recursive: true, force: true });
  });

  it('passes a disclosure-required repo once the staged body has the recorded line', async () => {
    withPolicy({ aiPolicy: 'disclosure-required', disclosureText: 'Assisted-by: Some Tool' });
    const options = { dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: true };

    const without = await runPrPreflight({ ...options, bodyFile: stageBody('Fixes the crash.') });
    expect(statusOf(without, 'repo-policy')).toBe('warn');
    expect(summaryOf(without, 'repo-policy')).toContain('the PR body does not contain');

    const staged = await runPrPreflight({
      ...options,
      bodyFile: stageBody('Fixes the crash.\n\nAssisted-by: Some Tool\n'),
    });
    expect(statusOf(staged, 'repo-policy')).toBe('pass');
  });

  it('checks the staged title for a WIP marker unless the PR is a draft (#1910)', async () => {
    const titleFile = runDraftPath({ name: 'oss-up-proj-7-pr-title.txt' }).path;
    fs.writeFileSync(titleFile, '[WIP] fix: handle blank input\n', { mode: 0o600 });
    const options = {
      titleFile,
      dir: ctx.clone,
      fetch: false,
      local: true,
      bodyFile: stageBody('The parser now returns an empty list for blank input.'),
    };

    const ready = await runPrPreflight(options);
    expect(statusOf(ready, 'pr-description')).toBe('fail');
    expect(ready.verdict).toBe('fail');
    expect(statusOf(await runPrPreflight({ ...options, draft: true }), 'pr-description')).toBe('pass');
  });

  it('does not count body lines copied from the staged template (#1910)', async () => {
    const template = '## Summary\n\nDescribe your changes here.\n';
    const templateFile = runDraftPath({ name: 'oss-up-proj-7-pr-template.md' }).path;
    fs.writeFileSync(templateFile, template, { mode: 0o600 });
    const options = { templateFile, dir: ctx.clone, fetch: false, local: true, bodyFile: stageBody(template) };

    expect(statusOf(await runPrPreflight(options), 'pr-description')).toBe('fail');
  });

  it('reads the body only from the draft directory', async () => {
    const outside = path.join(ctx.tmp, 'body.md');
    fs.writeFileSync(outside, 'Assisted-by: Some Tool\n');
    await expect(runPrPreflight({ dir: ctx.clone, fetch: false, local: true, bodyFile: outside })).rejects.toThrow(
      /drafts must be files directly inside/,
    );
  });

  it('passes a maintainer-label repo when the issue carries the recorded gate label', async () => {
    withPolicy({ prGate: 'maintainer-label', gateLabel: 'Accepted' });
    mocks.issuesGet.mockResolvedValue({ data: { labels: ['bug', { name: 'accepted' }] } });

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(mocks.issuesGet).toHaveBeenCalledWith({ owner: 'up', repo: 'proj', issue_number: 7 });
    expect(statusOf(data, 'repo-policy')).toBe('pass');
  });

  it('warns, and keeps the other checks, when the label read fails', async () => {
    withPolicy({ prGate: 'maintainer-label' });
    mocks.issuesGet.mockRejectedValue(new Error('HTTP 502'));

    const data = await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(statusOf(data, 'repo-policy')).toBe('warn');
    expect(summaryOf(data, 'repo-policy')).toContain('GitHub request failed: HTTP 502');
    expect(statusOf(data, 'competing-work')).toBe('pass');
  });

  it('reads no labels unless the policy waits for a maintainer label', async () => {
    withPolicy({ prGate: 'claim-first' });

    await runPrPreflight({ dir: ctx.clone, issue: ISSUE_URL, fetch: false, local: false });

    expect(mocks.issuesGet).not.toHaveBeenCalled();
  });
});

/** State with a stored policy for up/proj carrying `commitRules`. */
function withRules(commitRules: string[], isReviewed: boolean): void {
  mocks.getState.mockReturnValue({
    config: { githubUsername: 'me', excludeRepos: [] },
    repoScores: {},
    mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
    repoPolicies: {
      'up/proj': {
        commitRules,
        aiPolicy: 'allowed',
        cla: 'none',
        prGate: 'none',
        source: [],
        reviewedByUser: isReviewed,
        updatedAt: '2026-11-01T00:00:00.000Z',
      },
    },
  });
}

/** Commit a new file on the branch under test with `message`. */
function commitWithMessage(message: string): void {
  fs.writeFileSync(path.join(ctx.clone, 'b.txt'), 'b\n');
  git(ctx.clone, ['add', '--', 'b.txt']);
  git(ctx.clone, [...IDENTITY, 'commit', '-q', '-m', message]);
}

describe('runPrPreflight: issues a commit message closes (#2226)', () => {
  const competing = (data: Awaited<ReturnType<typeof runPrPreflight>>) =>
    data.checks.find((c) => c.id === 'competing-work');

  it('warns for a new PR when only a commit names the issue', async () => {
    const bodyFile = stageBody('The parser now returns an empty list for blank input.');
    commitWithMessage('fix: handle empty input\n\nFixes #34');

    const data = await runPrPreflight({ bodyFile, dir: ctx.clone, fetch: false, local: true });

    expect(competing(data)).toMatchObject({
      status: 'warn',
      details: { uncheckedIssues: ['https://github.com/up/proj/issues/34'], states: ['other-issues'] },
    });
    fs.rmSync(path.join(os.homedir(), '.oss-autopilot'), { recursive: true, force: true });
  });

  it('lists a commit issue beside the checked one, and the checked one never', async () => {
    commitWithMessage('fix: handle empty input\n\nFixes #7, fixes #34');

    const data = await runPrPreflight({ issue: '7', dir: ctx.clone, fetch: false, local: true });

    expect(competing(data)?.details?.uncheckedIssues).toEqual(['https://github.com/up/proj/issues/34']);
  });

  it('leaves commits out when no remote points at the target repo', async () => {
    commitWithMessage('fix: handle empty input\n\nFixes #34');
    git(ctx.seed, ['push', '-q', ctx.fork, 'main']);
    git(ctx.clone, ['remote', 'remove', 'upstream']);
    git(ctx.clone, ['fetch', '-q', 'origin']);

    const data = await runPrPreflight({
      issue: ISSUE_URL,
      base: 'main',
      dir: ctx.clone,
      fetch: false,
      local: true,
    });

    expect(data).toMatchObject({ repo: 'up/proj', remoteRepo: 'me/proj', ahead: 2 });
    expect(competing(data)?.details?.uncheckedIssues).toBeUndefined();
  });

  it('says nothing when the run is not about a new PR', async () => {
    commitWithMessage('fix: handle empty input\n\nFixes #34');

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: true });

    expect(competing(data)?.status).toBe('skipped');
  });
});

describe('runPrPreflight: commit rules (#2013)', () => {
  it('warns on an unreviewed rule and quotes the offending subject inside the fence, in --local mode', async () => {
    withRules(['conventional-commits', 'no-closing-keyword-in-commit'], false);
    commitWithMessage('fix: handle empty input\n\nFixes #7');

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: true });

    const check = data.checks.find((c) => c.id === 'commit-rules');
    expect(check?.status).toBe('warn');
    expect(check?.summary).toContain('2 commit rule violation(s)');
    expect(check?.summary).toContain('not reviewed');
    const violations = String(check?.details?.violations);
    expect(violations).toMatch(/^<github-content/);
    expect(violations).toContain('conventional-commits: change a.txt');
    expect(violations).toContain('no-closing-keyword-in-commit: fix: handle empty input');
    expect(mocks.reposGet).not.toHaveBeenCalled();
  });

  it('fails on a rule the user reviewed', async () => {
    withRules(['dco-signoff'], true);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: true });

    expect(statusOf(data, 'commit-rules')).toBe('fail');
    expect(data.verdict).toBe('fail');
  });

  it('passes when every branch commit follows the rules, and ignores the upstream history', async () => {
    withRules(['conventional-commits', 'dco-signoff', 'no-closing-keyword-in-commit'], true);
    git(ctx.clone, ['reset', '-q', '--hard', 'upstream/main']);
    commitWithMessage('feat(parser): accept empty input\n\nRefs #7\n\nSigned-off-by: T <t@example.com>');

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: true });

    expect(statusOf(data, 'commit-rules')).toBe('pass');
    expect(summaryOf(data, 'commit-rules')).toContain('1 commit(s) follow');
  });

  it('ignores merge commits on the branch', async () => {
    withRules(['conventional-commits'], true);
    git(ctx.clone, ['reset', '-q', '--hard', 'upstream/main']);
    git(ctx.clone, ['checkout', '-q', '-b', 'side']);
    commitWithMessage('feat: side change');
    git(ctx.clone, ['checkout', '-q', 'fix/thing']);
    fs.writeFileSync(path.join(ctx.clone, 'c.txt'), 'c\n');
    git(ctx.clone, ['add', '--', 'c.txt']);
    git(ctx.clone, [...IDENTITY, 'commit', '-q', '-m', 'fix: main change']);
    git(ctx.clone, [...IDENTITY, 'merge', '-q', '--no-ff', '-m', "Merge branch 'side'", 'side']);

    const data = await runPrPreflight({ dir: ctx.clone, fetch: false, local: true });

    expect(statusOf(data, 'commit-rules')).toBe('pass');
    expect(summaryOf(data, 'commit-rules')).toContain('2 commit(s) follow');
  });

  it('is skipped with no commit rules recorded, and without a branch point', async () => {
    withRules([], true);
    expect(statusOf(await runPrPreflight({ dir: ctx.clone, fetch: false, local: true }), 'commit-rules')).toBe(
      'skipped',
    );

    withRules(['dco-signoff'], true);
    const data = await runPrPreflight({ dir: ctx.clone, base: 'nope', fetch: false, local: true });
    expect(statusOf(data, 'commit-rules')).toBe('skipped');
    expect(summaryOf(data, 'commit-rules')).toContain('--fetch');
  });
});

describe('printPrPreflight', () => {
  it('prints the verdict and one line per check', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    git(ctx.clone, ['checkout', '-q', '--detach']);

    printPrPreflight(await runPrPreflight({ dir: ctx.clone, fetch: false, local: false }));

    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines[0]).toBe('\nPR preflight: FAIL  (detached HEAD) -> up/proj:main');
    expect(lines).toContain('  [fail] head-branch: detached HEAD: check out a feature branch before opening a PR');
    expect(lines).toHaveLength(12);
  });
});
