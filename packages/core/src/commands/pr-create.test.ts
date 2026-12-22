/**
 * `pr-create` (#2085) against a real clone in a temp dir, as in
 * pr-preflight.test.ts. GitHub is mocked, the PR create call included;
 * nothing here reaches the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  token: vi.fn(),
  issuesGet: vi.fn(),
  getState: vi.fn(),
  reposGet: vi.fn(),
  getBranch: vi.fn(),
  graphql: vi.fn(),
  search: vi.fn(),
  pullsCreate: vi.fn(),
  pullsList: vi.fn(),
  recordNewPR: vi.fn(),
  isGistMode: vi.fn(),
  checkpoint: vi.fn(),
}));

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: () => ({
      getState: mocks.getState,
      recordNewPR: mocks.recordNewPR,
      isGistMode: mocks.isGistMode,
      checkpoint: mocks.checkpoint,
      checkpointNow: mocks.checkpoint,
      isChangeKept: () => false,
      queuePush: (task: () => Promise<unknown>) => task(),
    }),
    getGitHubTokenAsync: mocks.token,
    requireGitHubToken: () => 'token',
    getOctokit: () => ({
      repos: { get: mocks.reposGet, getBranch: mocks.getBranch },
      graphql: mocks.graphql,
      search: { issuesAndPullRequests: mocks.search },
      issues: { get: mocks.issuesGet },
      pulls: { create: mocks.pullsCreate, list: mocks.pullsList },
    }),
  };
});

vi.mock('../core/prose-script.js', async () => {
  const actual = await vi.importActual<typeof import('../core/prose-script.js')>('../core/prose-script.js');
  return { ...actual, readRepoScripts: () => Promise.resolve({ scripts: ['Latin'], isDefault: false }) };
});

import { ConcurrencyError, UNATTENDED_ENV } from '../core/errors.js';
import { PACING_WINDOW_MS, isoAt } from '../core/pacing.js';
import { StateManager } from '../core/state.js';
import { PrCreateOutputSchema } from '../formatters/json.js';
import { git } from './overnight-push-prep.js';
import { planPrCreate, printPrCreate, runPrCreate, type PrCreateOptions } from './pr-create.js';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const ISSUE_URL = 'https://github.com/up/proj/issues/7';
const TEMPLATE = '## Summary\n\n<!-- What does this change? -->\n\n## Checklist\n\n- [ ] Tests added\n';

const ctx = { tmp: '', clone: '', upstreamHead: '', localHead: '', pushedHead: '' as string | null };

function commitFile(dir: string, content: string): void {
  fs.writeFileSync(path.join(dir, 'a.txt'), content);
  git(dir, ['add', '--', 'a.txt']);
  git(dir, [...IDENTITY, 'commit', '-q', '-m', 'fix: change a.txt']);
}

function options(overrides: Partial<PrCreateOptions> = {}): PrCreateOptions {
  return {
    dir: ctx.clone,
    issue: ISSUE_URL,
    head: 'me:fix/thing',
    title: 'fix: handle blank input',
    body: 'The parser now returns an empty list for blank input.\n\nFixes #7',
    draft: false,
    ...overrides,
  };
}

/** The issue as GitHub reports it, with an open PR closing it by `linkedAuthor` when given. */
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

function setUpClone(): void {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-create-'));
  ctx.tmp = fs.realpathSync(made);
  const { tmp } = ctx;
  const upstream = path.join(tmp, 'upstream.git');
  const seed = path.join(tmp, 'seed');
  const clone = path.join(tmp, 'clone');
  ctx.clone = clone;
  git(tmp, ['init', '-q', '--bare', '-b', 'main', upstream]);
  git(tmp, ['init', '-q', '-b', 'main', seed]);
  commitFile(seed, 'a\n');
  git(seed, ['remote', 'add', 'origin', upstream]);
  git(seed, ['push', '-q', 'origin', 'main']);
  git(tmp, ['init', '-q', '-b', 'main', clone]);
  git(clone, ['remote', 'add', 'upstream', upstream]);
  git(clone, ['remote', 'set-url', '--push', 'upstream', 'https://github.com/up/proj.git']);
  // The fork keeps the parent's name under another, so the head lookup must read it from the remote.
  git(clone, ['remote', 'add', 'origin', path.join(tmp, 'fork.git')]);
  git(clone, ['remote', 'set-url', '--push', 'origin', 'https://github.com/me/proj-fork.git']);
  git(clone, ['fetch', '-q', 'upstream']);
  git(clone, ['remote', 'set-head', 'upstream', 'main']);
  git(clone, ['checkout', '-q', '-b', 'fix/thing', 'upstream/main']);
  commitFile(clone, 'a fixed\n');
  ctx.upstreamHead = git(clone, ['rev-parse', 'upstream/main']).trim();
  ctx.localHead = git(clone, ['rev-parse', 'HEAD']).trim();
  ctx.pushedHead = ctx.localHead;
}

/** Local state with `config` and `rest` on top: a returning contributor to up/proj with no caps in the way. */
function withState(config: Record<string, unknown> = {}, rest: Record<string, unknown> = {}): void {
  mocks.getState.mockReturnValue({
    config: { githubUsername: 'me', maxOpenPRsPerRepo: 2, maxOpenPRsColdRepo: 0, excludeRepos: [], ...config },
    repoScores: {},
    mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
    ...rest,
  });
}

/** State with a stored policy for up/proj the user confirmed. */
function withPolicy(overrides: Record<string, unknown>, rest: Record<string, unknown> = {}): void {
  const policy = {
    aiPolicy: 'allowed',
    cla: 'none',
    commitRules: [],
    prGate: 'none',
    source: [],
    reviewedByUser: true,
    updatedAt: '2026-11-01T00:00:00.000Z',
    ...overrides,
  };
  withState({}, { repoPolicies: { 'up/proj': policy }, ...rest });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.recordNewPR.mockReset();
  mocks.isGistMode.mockReset().mockReturnValue(false);
  setUpClone();
  mocks.token.mockResolvedValue('token');
  withState();
  mocks.reposGet.mockImplementation(({ owner }: { owner: string }) =>
    Promise.resolve({
      data:
        owner === 'up'
          ? { default_branch: 'main', permissions: { push: false } }
          : { full_name: 'me/proj-fork', fork: true, parent: { full_name: 'up/proj' } },
    }),
  );
  mocks.getBranch.mockImplementation(({ branch }: { branch: string }) => {
    if (branch === 'main') return Promise.resolve({ data: { commit: { sha: ctx.upstreamHead } } });
    if (ctx.pushedHead === null) return Promise.reject(Object.assign(new Error('Branch not found'), { status: 404 }));
    return Promise.resolve({ data: { commit: { sha: ctx.pushedHead } } });
  });
  mocks.search.mockResolvedValue({ data: { total_count: 0 } });
  mocks.graphql.mockResolvedValue(issueResponse(null));
  mocks.pullsCreate.mockImplementation((args: { draft: boolean; head_repo?: string }) =>
    Promise.resolve({
      data: {
        html_url: 'https://github.com/up/proj/pull/12',
        number: 12,
        draft: args.draft,
        head: { sha: ctx.localHead, repo: { full_name: args.head_repo ?? 'up/proj' } },
      },
    }),
  );
  mocks.pullsList.mockResolvedValue({ data: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(ctx.tmp, { recursive: true, force: true });
});

describe('runPrCreate (#2085)', () => {
  it('opens the PR with exactly the title, body and draft value it checked', async () => {
    const data = await runPrCreate(options({ title: 'fix: handle blank input\n' }));

    expect(mocks.pullsCreate).toHaveBeenCalledExactlyOnceWith({
      owner: 'up',
      repo: 'proj',
      head_repo: 'me/proj-fork',
      title: 'fix: handle blank input',
      body: options().body,
      head: 'me:fix/thing',
      base: 'main',
      draft: false,
    });
    expect(mocks.getBranch).toHaveBeenCalledWith({ owner: 'me', repo: 'proj-fork', branch: 'fix/thing' });
    expect(PrCreateOutputSchema.safeParse(data).success).toBe(true);
    expect(data).toMatchObject({
      prUrl: 'https://github.com/up/proj/pull/12',
      number: 12,
      draft: false,
      alreadyExisted: false,
      accepted: [],
    });
    expect(data.checks.find((c) => c.id === 'pr-description')?.status).toBe('pass');
  });

  it('a WIP title with draft creates a draft', async () => {
    const data = await runPrCreate(options({ title: '[WIP] fix: handle blank input', draft: true }));

    expect(mocks.pullsCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: '[WIP] fix: handle blank input', draft: true }),
    );
    expect(data.draft).toBe(true);
  });

  it('a WIP title without draft creates nothing and names the failed check', async () => {
    await expect(runPrCreate(options({ title: '[WIP] fix: handle blank input' }))).rejects.toThrow(
      /no PR was created: pr-description \(fail\): WIP title/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['the template unchanged', TEMPLATE],
    ['an empty body', ''],
  ])('a body that is %s creates nothing', async (_label, body) => {
    await expect(runPrCreate(options({ body, template: TEMPLATE }))).rejects.toThrow(
      /pr-description \(fail\): empty description/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('a warn is refused, naming it and its key, until the user accepts that key', async () => {
    // The user already has an open PR closing the issue: competing-work warns.
    mocks.graphql.mockResolvedValue(issueResponse('me'));

    await expect(runPrCreate(options())).rejects.toThrow(
      /no PR was created: competing-work \(warn\): own-open-pr: .* \[competing-work:own-open-pr\]/,
    );
    await expect(runPrCreate(options({ accept: ['competing-work'] }))).rejects.toThrow(/competing-work \(warn\)/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();

    const data = await runPrCreate(options({ accept: ['competing-work:own-open-pr', 'repo-cap:at-cap'] }));
    expect(data.accepted).toEqual(['competing-work:own-open-pr']);
    expect(mocks.pullsCreate).toHaveBeenCalledTimes(1);
  });

  it('accepting a fail downgrades only competing-work, and only in the state the user saw', async () => {
    mocks.graphql.mockResolvedValue(issueResponse('someone-else'));
    await expect(runPrCreate(options())).rejects.toThrow(/competing-work \(fail\): taken: .* \[competing-work:taken\]/);
    // Accepted as the user's own PR (a warn); it is someone else's now (a fail).
    await expect(runPrCreate(options({ accept: ['competing-work:own-open-pr'] }))).rejects.toThrow(
      /competing-work \(fail\)/,
    );

    const data = await runPrCreate(options({ accept: ['competing-work:taken'] }));
    expect(data).toMatchObject({ verdict: 'fail', accepted: ['competing-work:taken'] });

    await expect(
      runPrCreate(options({ title: '[WIP] fix: x', accept: ['competing-work:taken', 'pr-description:fail'] })),
    ).rejects.toThrow(/pr-description \(fail\)/);
    expect(mocks.pullsCreate).toHaveBeenCalledTimes(1);
  });

  it('blocks when no username is configured, because the cap could not run', async () => {
    mocks.getState.mockReturnValue({
      config: { githubUsername: '', maxOpenPRsPerRepo: 2, maxOpenPRsColdRepo: 0, excludeRepos: [] },
      repoScores: {},
      mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
    });
    // The head-branch warn about the same setting is accepted, so only the blind cap is left to block.
    const accept = ['repo-cap:skipped', 'head-branch:no-username'];
    await expect(runPrCreate(options({ accept, head: 'fix/thing' }))).rejects.toThrow(
      /No PR was created: githubUsername is not configured, so the open-PR cap was not checked/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('refuses a source repo that is not a fork of the target', async () => {
    mocks.reposGet.mockImplementation(({ owner }: { owner: string }) =>
      Promise.resolve({
        data: owner === 'up' ? { default_branch: 'main' } : { full_name: 'me/proj-fork', fork: false },
      }),
    );
    await expect(runPrCreate(options())).rejects.toThrow(/me\/proj-fork is not a fork of up\/proj/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('reports loudly, with the URL, when GitHub opened the PR from another commit', async () => {
    mocks.pullsCreate.mockResolvedValue({
      data: {
        html_url: 'https://github.com/up/proj/pull/12',
        number: 12,
        draft: false,
        head: { sha: 'e'.repeat(40), repo: { full_name: 'me/proj-fork' } },
      },
    });
    await expect(runPrCreate(options())).rejects.toThrow(
      /PR #12 was created at https:\/\/github.com\/up\/proj\/pull\/12, but GitHub opened it from me\/proj-fork at eeeeeee.*The PR exists/,
    );
  });

  it.each([
    ['the repository', () => mocks.reposGet.mockRejectedValue(new Error('502 Bad Gateway'))],
    ['the issue', () => mocks.graphql.mockRejectedValue(new Error('timeout'))],
    ['the open-PR cap', () => mocks.search.mockRejectedValue(new Error('rate limited'))],
  ])('a failed read of %s blocks instead of leaving its guard blind', async (what, fail) => {
    fail();
    await expect(runPrCreate(options({ accept: ['competing-work', 'repo-cap', 'base-branch'] }))).rejects.toThrow(
      `No PR was created: could not read ${what}`,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('refuses a target branch it cannot fetch rather than skipping the commit checks', async () => {
    await expect(runPrCreate(options({ base: 'no-such-branch' }))).rejects.toThrow(
      /could not read the target branch \(fetch\)/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['a stale push', 'f'.repeat(40), /is at fffffff, not the checked .*: push first/],
    ['no push at all', null, /is at nothing, not the checked .*: push first/],
  ])('refuses %s', async (_label, pushed, message) => {
    ctx.pushedHead = pushed;
    await expect(runPrCreate(options())).rejects.toThrow(message);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });
});

describe('runPrCreate: the head and the create call (#2085)', () => {
  it('refuses a head owner that is neither the user nor the target repo owner', async () => {
    await expect(runPrCreate(options({ head: 'someone:fix/thing' }))).rejects.toThrow(
      /head owner someone is neither you \(me\) nor up/,
    );
    expect(mocks.getBranch).not.toHaveBeenCalledWith(expect.objectContaining({ branch: 'fix/thing' }));
  });

  it('a same-repo head is checked on the target repo', async () => {
    await runPrCreate(options({ head: 'fix/thing' }));
    expect(mocks.getBranch).toHaveBeenCalledWith({ owner: 'up', repo: 'proj', branch: 'fix/thing' });
    expect(mocks.pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ head: 'up:fix/thing' }));
    expect(mocks.pullsCreate.mock.calls[0][0]).not.toHaveProperty('head_repo');
  });

  it('refuses when the checks resolve another repo than the one the user was shown', async () => {
    await expect(runPrCreate(options({ repo: 'other/proj' }))).rejects.toThrow(/resolved up\/proj, not other\/proj/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('refuses a head branch other than the one it checked', async () => {
    await expect(runPrCreate(options({ head: 'me:other' }))).rejects.toThrow(/not the branch checked out/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['failed', () => mocks.pullsCreate.mockRejectedValue(new Error('A pull request already exists for me:fix/thing.'))],
    ['cut-off', () => mocks.pullsCreate.mockResolvedValue({ status: 201, data: '' })],
  ])('a %s create returns the open PR from this head at the checked commit', async (_label, arrange) => {
    arrange();
    mocks.pullsList.mockResolvedValue({
      data: [
        {
          html_url: 'https://github.com/up/proj/pull/11',
          number: 11,
          draft: false,
          head: { sha: ctx.localHead },
          user: { login: 'Me' },
          title: options().title,
          body: options().body,
          created_at: isoAt(Date.now() - 60_000),
        },
      ],
    });

    const data = await runPrCreate(options());

    expect(mocks.pullsList).toHaveBeenCalledWith({
      owner: 'up',
      repo: 'proj',
      head: 'me:fix/thing',
      base: 'main',
      state: 'open',
    });
    expect(data).toMatchObject({ prUrl: 'https://github.com/up/proj/pull/11', number: 11, alreadyExisted: true });
    expect(data).not.toHaveProperty('createdAt');
    expect(mocks.recordNewPR).toHaveBeenCalledWith(data.prUrl, expect.any(Number));
  });

  it.each([
    ['two days ago', isoAt(Date.now() - 2 * PACING_WINDOW_MS), false],
    ['exactly 24 hours ago', isoAt(Date.now() - PACING_WINDOW_MS), false],
    ['an hour ago', isoAt(Date.now() - 60 * 60 * 1000), true],
    ['an unreadable time', 'not a date', true],
  ])('a failed create that finds the PR opened %s records it for pacing: %s', async (_label, createdAt, recorded) => {
    mocks.pullsCreate.mockRejectedValue(new Error('A pull request already exists for me:fix/thing.'));
    mocks.pullsList.mockResolvedValue({
      data: [
        {
          html_url: 'https://github.com/up/proj/pull/11',
          number: 11,
          draft: false,
          head: { sha: ctx.localHead },
          user: { login: 'me' },
          title: options().title,
          body: options().body,
          created_at: createdAt,
        },
      ],
    });

    const data = await runPrCreate(options());

    expect(data).toMatchObject({ number: 11, alreadyExisted: true });
    expect(data.recordWarning).toBeUndefined();
    expect(mocks.recordNewPR).toHaveBeenCalledTimes(recorded ? 1 : 0);
  });

  it.each([
    ['another author', { user: { login: 'someone' } }],
    ['another title', { title: 'fix: older text' }],
    ['another body', { body: 'Older body.' }],
    ['another draft state', { draft: true }],
  ])('a failed create does not take an open PR with %s as this one, and names it', async (_label, differs) => {
    mocks.pullsCreate.mockRejectedValue(new Error('A pull request already exists for me:fix/thing.'));
    const open = {
      html_url: 'https://github.com/up/proj/pull/11',
      number: 11,
      draft: false,
      head: { sha: ctx.localHead },
      user: { login: 'me' },
      title: options().title,
      body: options().body,
    };
    mocks.pullsList.mockResolvedValue({ data: [{ ...open, ...differs }] });

    await expect(runPrCreate(options())).rejects.toThrow(
      /PR #11 \(https:\/\/github.com\/up\/proj\/pull\/11\) is open from me:fix\/thing at this commit, but its author, title, body or draft state differ/,
    );
  });

  it('a failed create whose lookup also fails says so, with both errors', async () => {
    mocks.pullsCreate.mockRejectedValue(new Error('502 Bad Gateway'));
    mocks.pullsList.mockRejectedValue(new Error('timeout'));

    await expect(runPrCreate(options())).rejects.toThrow(
      /Creating the PR failed \(502 Bad Gateway\) and the lookup for an open PR from me:fix\/thing failed too \(timeout\)/,
    );
  });

  it('a failed create with no matching open PR says nothing was found', async () => {
    mocks.pullsCreate.mockRejectedValue(new Error('502 Bad Gateway'));
    mocks.pullsList.mockResolvedValue({
      data: [
        { html_url: 'https://github.com/up/proj/pull/11', number: 11, draft: false, head: { sha: 'f'.repeat(40) } },
      ],
    });

    await expect(runPrCreate(options())).rejects.toThrow(
      /Creating the PR failed \(502 Bad Gateway\) and no open PR from me:fix\/thing at .* was found on up\/proj/,
    );
  });

  it.each([
    ['an empty title', { title: ' \n' }, /title is empty/],
    ['a title of two lines', { title: 'fix: x\nBase: main' }, /single line/],
    ['AI attribution in the title', { title: 'Generated with Claude Code' }, /AI attribution/],
    ['AI attribution in the body', { body: 'Handles it.\n\nClaude-Session: x' }, /AI attribution/],
    ['a head that is not a branch name', { head: 'me:-x' }, /Invalid head/],
  ])('refuses %s before any read', async (_label, overrides, message) => {
    await expect(runPrCreate(options(overrides))).rejects.toThrow(message);
    expect(mocks.reposGet).not.toHaveBeenCalled();
  });

  it('a body over 1000 characters but under the GitHub PR limit (65536) is accepted (#2119)', async () => {
    const longBody = 'x'.repeat(1001) + '\n\nFixes #7';
    const data = await runPrCreate(options({ body: longBody }));
    expect(data.prUrl).toBe('https://github.com/up/proj/pull/12');
    expect(mocks.pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ body: longBody }));
  });

  it('refuses a body over the GitHub PR body limit (65536 characters) before any read', async () => {
    await expect(runPrCreate(options({ body: 'x'.repeat(65537) }))).rejects.toThrow(/PR body exceeds maximum length/);
    expect(mocks.reposGet).not.toHaveBeenCalled();
  });

  it('prints the new PR and every check that did not pass, skipped ones included (#2130)', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printPrCreate({
      prUrl: 'https://github.com/up/proj/pull/12',
      number: 12,
      repo: 'up/proj',
      base: 'main',
      head: 'me:fix/thing',
      draft: true,
      alreadyExisted: false,
      verdict: 'warn',
      accepted: ['upstream-drift:behind'],
      templateNote: 'given; 1 of its 1 line(s) are in a.md',
      checks: [
        { id: 'upstream-drift', status: 'warn', summary: '3 behind' },
        { id: 'pr-description', status: 'pass', summary: 'ready' },
        { id: 'competing-work', status: 'skipped', summary: 'no issue given' },
      ],
    });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      'Draft PR #12 created: https://github.com/up/proj/pull/12',
      '  [warn] upstream-drift: 3 behind',
      '  [skipped] competing-work: no issue given',
      '  Template: given; 1 of its 1 line(s) are in a.md',
    ]);
  });

  it('is refused during an unattended run, before any read', async () => {
    vi.stubEnv(UNATTENDED_ENV, '1');

    await expect(runPrCreate(options())).rejects.toThrow(/unattended/);
    expect(mocks.reposGet).not.toHaveBeenCalled();
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });
});

describe('runPrCreate: the gates on a PR with no issue given (#2130)', () => {
  const NO_REF = { issue: undefined, body: 'The parser now returns an empty list for blank input.' };

  it('defers at the pacing cap', async () => {
    const now = new Date();
    const createdAt = now.toISOString();
    const openPRs = [{ createdAt, url: 'https://github.com/other/repo/pull/3', repo: 'other/repo' }];
    withState({ maxNewPrsPerDay: 1 }, { lastDigest: { openPRs } });

    await expect(runPrCreate(options(NO_REF))).rejects.toThrow(/pacing \(fail\): deferred: 1 new PRs/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('refuses a repo in excludeRepos and one at the open-PR cap', async () => {
    withState({ excludeRepos: ['up/proj'] });
    await expect(runPrCreate(options(NO_REF))).rejects.toThrow(/repo-cap \(warn\): up\/proj is in excludeRepos/);

    withState();
    mocks.search.mockResolvedValue({ data: { total_count: 2 } });
    await expect(runPrCreate(options(NO_REF))).rejects.toThrow(/repo-cap \(warn\): .*at the cap of 2/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('opens a PR that closes no issue, reporting competing-work as skipped', async () => {
    const data = await runPrCreate(options(NO_REF));
    const skipped = data.checks.filter((c) => c.status === 'skipped').map((c) => c.id);
    expect(skipped).toEqual(['competing-work', 'commit-rules']);
    expect(mocks.graphql).not.toHaveBeenCalled();
  });

  it.each([
    'Fixes #7',
    'fixes up/proj#7',
    'Closes https://github.com/Up/Proj/issues/7',
    'Fixes GH-7',
    `Fixes [#7](${ISSUE_URL})`,
    `Fixes [up/proj#7](${ISSUE_URL})`,
  ])('checks the issue the body closes for competing work: %s', async (ref) => {
    mocks.graphql.mockResolvedValue(issueResponse('rival'));
    await expect(runPrCreate(options({ issue: undefined, body: `Handles blank input.\n\n${ref}` }))).rejects.toThrow(
      /competing-work \(fail\): taken/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('asks about every other issue the body closes, given an issue or not', async () => {
    const body = 'Handles blank input.\n\nFixes #7, fixes #8, closes other/x#3. Fixes #7.';
    for (const issue of [undefined, ISSUE_URL]) {
      await expect(runPrCreate(options({ issue, body }))).rejects.toThrow(
        /competing-work \(warn\): .*also closes https:\/\/github.com\/up\/proj\/issues\/8, https:\/\/github.com\/other\/x\/issues\/3, not checked.*\[competing-work:other-issues\]/,
      );
    }
    const data = await runPrCreate(options({ body, accept: ['competing-work:other-issues'] }));
    expect(data.accepted).toEqual(['competing-work:other-issues']);
  });

  it('a closing ref to another repo never changes the target', async () => {
    const accept = ['competing-work:other-issues'];
    const data = await runPrCreate(
      options({ accept, issue: undefined, body: 'Handles blank input now.\n\nFixes other/x#3' }),
    );
    expect(data.repo).toBe('up/proj');
  });

  it('blocks when the issue the body closes cannot be read', async () => {
    mocks.graphql.mockResolvedValue({ viewer: { login: 'me' }, repository: { issue: null } });
    await expect(runPrCreate(options({ issue: undefined }))).rejects.toThrow(
      /No PR was created: could not read the issue: Issue not found: up\/proj#7/,
    );
  });

  it('an accepted policy ask does not cover another one', async () => {
    const first = { mergedPRs: [] };
    withPolicy({ cla: 'required' }, first);
    const accept = ['repo-policy:cla'];
    await expect(runPrCreate(options({ accept: ['repo-policy:warn'] }))).rejects.toThrow(/\[repo-policy:cla\]/);
    await runPrCreate(options({ accept }));

    withPolicy({ cla: 'required', prGate: 'claim-first' }, first);
    await expect(runPrCreate(options({ accept }))).rejects.toThrow(/\[repo-policy:claim-first,repo-policy:cla\]/);
    const data = await runPrCreate(options({ accept: [...accept, 'repo-policy:claim-first'] }));
    expect(data.accepted).toEqual(['repo-policy:claim-first', 'repo-policy:cla']);
    expect(mocks.pullsCreate).toHaveBeenCalledTimes(2);
  });
});

describe('runPrCreate: the new PR counts toward the pacing cap at once (#1911)', () => {
  it('a second PR past the cap is deferred without a daily run in between', async () => {
    const sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me', maxNewPrsPerDay: 1 });
    const mergedPRs = [{ url: 'https://github.com/up/proj/pull/1' }];
    mocks.getState.mockImplementation(() => ({ ...sm.getState(), mergedPRs }));
    mocks.recordNewPR.mockImplementation((url: string) => sm.recordNewPR(url));

    const { recordWarning } = await runPrCreate(options());
    expect(recordWarning).toBeUndefined();
    await expect(runPrCreate(options())).rejects.toThrow(/pacing \(fail\): deferred: 1 new PRs/);
    expect(mocks.pullsCreate).toHaveBeenCalledTimes(1);
  });

  it('a state conflict after the create is a warning: thrown, the MCP wrapper would run the create again', async () => {
    mocks.recordNewPR.mockImplementation(() => {
      throw new ConcurrencyError(1, 2);
    });
    const data = await runPrCreate(options());

    expect(data).toMatchObject({ number: 12, alreadyExisted: false });
    expect(data.recordWarning).toMatch(
      /^The PR is open, do not create it again\..*work release --pr https:\/\/github.com\/up\/proj\/pull\/12 \(cause: /,
    );
    expect(PrCreateOutputSchema.parse(data).recordWarning).toBe(data.recordWarning);
    expect(mocks.pullsCreate).toHaveBeenCalledTimes(1);

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printPrCreate(data);
    expect(log).toHaveBeenCalledWith(`  Warning: ${data.recordWarning}`);
    log.mockRestore();
  });

  it('a record that did not reach the Gist gives the same warning, not only the advice to re-run', async () => {
    mocks.isGistMode.mockReturnValue(true);
    mocks.checkpoint.mockResolvedValue(false);
    const { recordWarning } = await runPrCreate(options());
    expect(recordWarning).toMatch(/^The PR is open, do not create it again\..*\(cause: Gist checkpoint push failed/);
  });

  it('a PR GitHub opened from another commit is counted too, and a failed record is in the error', async () => {
    const opened = { html_url: 'https://github.com/up/proj/pull/12', number: 12, draft: false };
    const head = { sha: 'e'.repeat(40), repo: { full_name: 'me/proj-fork' } };
    mocks.pullsCreate.mockResolvedValue({ data: { ...opened, head } });
    await expect(runPrCreate(options())).rejects.toThrow(/close it if it is wrong$/);
    expect(mocks.recordNewPR).toHaveBeenCalledWith(opened.html_url, expect.any(Number));

    mocks.recordNewPR.mockImplementation(() => {
      throw new ConcurrencyError(1, 2);
    });
    await expect(runPrCreate(options())).rejects.toThrow(/close it if it is wrong\. The PR is open, do not create it/);
  });

  it('planning records nothing', async () => {
    await planPrCreate(options());
    expect(mocks.recordNewPR).not.toHaveBeenCalled();
  });
});

/** GitHub answers the template query with `reply` and every other one with the issue. */
function withRepoTemplates(reply: () => Promise<unknown>): void {
  mocks.graphql.mockImplementation((query: string) =>
    query.includes('pullRequestTemplates') ? reply() : Promise.resolve(issueResponse(null)),
  );
}

function templates(...nodes: Array<[filename: string, body: string]>): void {
  const pullRequestTemplates = nodes.map(([filename, body]) => ({ filename, body }));
  withRepoTemplates(() => Promise.resolve({ repository: { pullRequestTemplates } }));
}

describe("runPrCreate: only the repo's own template exempts a body line", () => {
  const TICKED = '- [x] I tested this change locally';
  const body = `The parser now returns an empty list for blank input.\n\n${TICKED}\n\nFixes #7`;

  it('a ticked attestation only the supplied template has is refused', async () => {
    templates(['PULL_REQUEST_TEMPLATE.md', TEMPLATE]);
    const template = `${TEMPLATE}\n${TICKED}\n`;
    await expect(runPrCreate(options({ body, template }))).rejects.toThrow(
      /pr-description \(fail\): ticked attestation.*Template: given; 4 of its 5 line\(s\) are in "PULL_REQUEST_TEMPLATE.md"/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it("a box ticked inside an HTML comment of the repo's template exempts nothing; the comment's other lines stay exempt", async () => {
    const comment = '<!-- What does this change? -->';
    templates(['PULL_REQUEST_TEMPLATE.md', `## Summary\n\n${comment}\n\n<!--\n${TICKED}\n-->\n`]);
    const template = `## Summary\n\n${comment}\n\n${TICKED}\n`;
    await expect(runPrCreate(options({ body, template }))).rejects.toThrow(
      /pr-description \(fail\): ticked attestation.*Template: given; 2 of its 3 line\(s\) are in "PULL_REQUEST_TEMPLATE.md"/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it("a box one of the repo's own templates ships ticked passes, and the plan and the result say so", async () => {
    templates(['bug.md', 'Bug\n'], ['feature.md', `Feature\r\n${TICKED}\r\n`]);
    const template = `Feature\n${TICKED}\n`;
    const templateNote =
      'given; 2 of its 2 line(s) are in "bug.md", "feature.md" and exempt from the description check';
    expect(await planPrCreate(options({ body, template }))).toMatchObject({ templateNote });
    const data = await runPrCreate(options({ body, template }));
    expect(data).toMatchObject({ templateNote, verdict: 'pass' });
    expect(PrCreateOutputSchema.parse(data).templateNote).toBe(templateNote);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('Server Error')), /could not be read \(Server Error\)/],
    [
      'is rate limited',
      () => Promise.reject(Object.assign(new Error('slow down'), { status: 429 })),
      /could not be read \(slow down\)/,
    ],
    ['finds none', () => Promise.resolve({ repository: { pullRequestTemplates: [] } }), /up\/proj has no template/],
  ])('exempts nothing and says why when the read %s', async (_label, reply, why) => {
    withRepoTemplates(reply);
    const template = `${TICKED}\n`;
    await expect(runPrCreate(options({ body, template }))).rejects.toThrow(/ticked attestation/);
    await expect(runPrCreate(options({ body, template }))).rejects.toThrow(why);

    const data = await runPrCreate(options({ template }));
    expect(data.templateNote).toMatch(why);
    expect(data.templateNote).toContain('no line is exempt from the description check');
  });

  it('reads no template when none is given', async () => {
    const data = await runPrCreate(options());
    expect(data.templateNote).toBeNull();
    expect(mocks.graphql).not.toHaveBeenCalledWith(expect.stringContaining('pullRequestTemplates'), expect.anything());
  });
});

describe('runPrCreate: a check that could not run blocks (#2186)', () => {
  it('without a GitHub token for the checks', async () => {
    mocks.token.mockResolvedValue(null);
    await expect(runPrCreate(options())).rejects.toThrow(/No PR was created: could not read GitHub: no GitHub token/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('when the issue labels cannot be read, even with the ask accepted', async () => {
    withPolicy({ prGate: 'maintainer-label', gateLabel: 'accepted' });
    mocks.issuesGet.mockRejectedValue(new Error('HTTP 502'));
    await expect(runPrCreate(options({ accept: ['repo-policy:maintainer-label'] }))).rejects.toThrow(
      /No PR was created: could not read the issue labels: HTTP 502/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('when the branch shares no history with the target', async () => {
    git(ctx.clone, ['checkout', '-q', '--orphan', 'fresh']);
    commitFile(ctx.clone, 'unrelated\n');
    ctx.localHead = git(ctx.clone, ['rev-parse', 'HEAD']).trim();
    ctx.pushedHead = ctx.localHead;
    await expect(runPrCreate(options({ head: 'me:fresh' }))).rejects.toThrow(/No PR was created: no branch point/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('reports a PR GitHub opened from another repo at the checked commit', async () => {
    mocks.pullsCreate.mockResolvedValue({
      data: {
        html_url: 'https://github.com/up/proj/pull/12',
        number: 12,
        draft: false,
        head: { sha: ctx.localHead, repo: { full_name: 'me/elsewhere' } },
      },
    });
    await expect(runPrCreate(options())).rejects.toThrow(/GitHub opened it from me\/elsewhere at/);
  });
});

describe('runPrCreate: the default head (#2142)', () => {
  it('is the checked-out branch in the repo origin points at, not the upstream remote', async () => {
    const data = await runPrCreate(options({ head: undefined }));
    expect(data.head).toBe('me:fix/thing');
    expect(mocks.getBranch).toHaveBeenCalledWith({ owner: 'me', repo: 'proj-fork', branch: 'fix/thing' });
    expect(mocks.pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ head: 'me:fix/thing' }));
  });

  it('is refused without an origin on GitHub, and on a detached HEAD', async () => {
    git(ctx.clone, ['checkout', '-q', '--detach']);
    await expect(runPrCreate(options({ head: undefined }))).rejects.toThrow(/Detached HEAD/);
    git(ctx.clone, ['checkout', '-q', 'fix/thing']);
    git(ctx.clone, ['remote', 'rename', 'origin', 'fork']);
    await expect(runPrCreate(options({ head: undefined }))).rejects.toThrow(/No origin remote on GitHub/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });
});

describe('planPrCreate (#2145)', () => {
  it('reports the target and the real checks, and creates nothing', async () => {
    mocks.graphql.mockResolvedValue(issueResponse('rival'));
    const plan = await planPrCreate(options({ issue: undefined, accept: ['competing-work:taken'] }));

    expect(plan).toMatchObject({
      repo: 'up/proj',
      base: 'main',
      head: 'me:fix/thing',
      issueUrl: ISSUE_URL,
      accepted: ['competing-work:taken'],
    });
    expect(plan.checks.find((c) => c.id === 'competing-work')?.summary).toContain('taken: open PR by rival');
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('throws where the create would, before anyone is asked', async () => {
    mocks.graphql.mockResolvedValue(issueResponse('rival'));
    await expect(planPrCreate(options())).rejects.toThrow(/competing-work \(fail\): taken/);
    mocks.graphql.mockResolvedValue(issueResponse(null));
    ctx.pushedHead = null;
    await expect(planPrCreate(options())).rejects.toThrow(/push first/);
  });

  it('refuses an accepted key no current check needs', async () => {
    await expect(planPrCreate(options({ accept: ['competing-work:taken'] }))).rejects.toThrow(
      /No check is in the state competing-work:taken/,
    );
  });
});

describe('what the user approved stays what is opened (#2145)', () => {
  it('opens the PR when the head and commit are still the planned ones', async () => {
    const { pin } = await planPrCreate(options({ head: undefined }));
    expect(pin).toBe(`me:fix/thing@${ctx.localHead}`);
    await runPrCreate(options({ pin, head: undefined }));
    expect(mocks.pullsCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['another branch is checked out', () => git(ctx.clone, ['checkout', '-q', '-b', 'fix/other'])],
    ['the branch has a new commit', () => commitFile(ctx.clone, 'more\n')],
  ])('refuses when %s after the approval, even if it is pushed', async (_label, change) => {
    const { pin } = await planPrCreate(options({ head: undefined }));
    change();
    ctx.pushedHead = git(ctx.clone, ['rev-parse', 'HEAD']).trim();
    await expect(runPrCreate(options({ pin, head: undefined }))).rejects.toThrow(/The user approved me:fix\/thing@/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });
});

describe('runPrCreate: the default head is the repo origin names (#2142)', () => {
  it('not another remote of the same owner listed before it', async () => {
    git(ctx.clone, ['remote', 'add', 'backup', path.join(ctx.tmp, 'backup.git')]);
    git(ctx.clone, ['remote', 'set-url', '--push', 'backup', 'https://github.com/me/backup.git']);
    await runPrCreate(options({ head: undefined }));
    expect(mocks.pullsCreate).toHaveBeenCalledWith(expect.objectContaining({ head_repo: 'me/proj-fork' }));
  });

  it('also a fork the target owner holds under another name', async () => {
    git(ctx.clone, ['remote', 'set-url', '--push', 'origin', 'https://github.com/up/proj-fork.git']);
    mocks.reposGet.mockImplementation(({ repo }: { repo: string }) =>
      Promise.resolve({
        data: repo === 'proj' ? { default_branch: 'main' } : { fork: true, parent: { full_name: 'up/proj' } },
      }),
    );
    // Without a fork of the user's own, the head-branch check asks first.
    await runPrCreate(options({ head: undefined, accept: ['head-branch:no-fork'] }));
    expect(mocks.getBranch).toHaveBeenCalledWith({ owner: 'up', repo: 'proj-fork', branch: 'fix/thing' });
    expect(mocks.pullsCreate).toHaveBeenCalledWith(
      expect.objectContaining({ head: 'up:fix/thing', head_repo: 'up/proj-fork' }),
    );
  });
});
