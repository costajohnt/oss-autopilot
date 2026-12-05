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
  getState: vi.fn(),
  reposGet: vi.fn(),
  getBranch: vi.fn(),
  graphql: vi.fn(),
  search: vi.fn(),
  pullsCreate: vi.fn(),
}));

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: () => ({ getState: mocks.getState }),
    getGitHubTokenAsync: () => Promise.resolve('token'),
    requireGitHubToken: () => 'token',
    getOctokit: () => ({
      repos: { get: mocks.reposGet, getBranch: mocks.getBranch },
      graphql: mocks.graphql,
      search: { issuesAndPullRequests: mocks.search },
      pulls: { create: mocks.pullsCreate },
    }),
  };
});

vi.mock('../core/prose-script.js', async () => {
  const actual = await vi.importActual<typeof import('../core/prose-script.js')>('../core/prose-script.js');
  return { ...actual, readRepoScripts: () => Promise.resolve({ scripts: ['Latin'], isDefault: false }) };
});

import { UNATTENDED_ENV } from '../core/errors.js';
import { PrCreateOutputSchema } from '../formatters/json.js';
import { git } from './overnight-push-prep.js';
import { printPrCreate, runPrCreate, type PrCreateOptions } from './pr-create.js';

const IDENTITY = ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false'];
const ISSUE_URL = 'https://github.com/up/proj/issues/7';
const TEMPLATE = '## Summary\n\n<!-- What does this change? -->\n\n## Checklist\n\n- [ ] Tests added\n';

const ctx = { tmp: '', clone: '' };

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

beforeEach(() => {
  vi.clearAllMocks();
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
  git(clone, ['fetch', '-q', 'upstream']);
  git(clone, ['remote', 'set-head', 'upstream', 'main']);
  git(clone, ['checkout', '-q', '-b', 'fix/thing', 'upstream/main']);
  commitFile(clone, 'a fixed\n');
  const upstreamHead = git(upstream, ['rev-parse', 'main']).trim();

  mocks.getState.mockReturnValue({
    config: { githubUsername: 'me', maxOpenPRsPerRepo: 2, maxOpenPRsColdRepo: 0, excludeRepos: [] },
    repoScores: {},
    mergedPRs: [{ url: 'https://github.com/up/proj/pull/1' }],
  });
  mocks.reposGet.mockResolvedValue({ data: { default_branch: 'main', permissions: { push: false } } });
  mocks.getBranch.mockResolvedValue({ data: { commit: { sha: upstreamHead } } });
  mocks.search.mockResolvedValue({ data: { total_count: 0 } });
  mocks.graphql.mockResolvedValue({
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
        timelineItems: { nodes: [] },
      },
    },
  });
  mocks.pullsCreate.mockImplementation((args: { draft: boolean }) =>
    Promise.resolve({ data: { html_url: 'https://github.com/up/proj/pull/12', number: 12, draft: args.draft } }),
  );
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
      title: 'fix: handle blank input',
      body: options().body,
      head: 'me:fix/thing',
      base: 'main',
      draft: false,
    });
    expect(PrCreateOutputSchema.safeParse(data).success).toBe(true);
    expect(data).toMatchObject({ prUrl: 'https://github.com/up/proj/pull/12', number: 12, draft: false });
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
      /no PR was created\. Failed checks: pr-description: WIP title/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['the template unchanged', TEMPLATE],
    ['an empty body', ''],
  ])('a body that is %s creates nothing', async (_label, body) => {
    await expect(runPrCreate(options({ body, template: TEMPLATE }))).rejects.toThrow(
      /Failed checks: pr-description: empty description/,
    );
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it('refuses a head branch other than the one it checked', async () => {
    await expect(runPrCreate(options({ head: 'me:other' }))).rejects.toThrow(/not the branch checked out/);
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['an empty title', { title: ' \n' }, /title is empty/],
    ['a head that is not a branch name', { head: 'me:-x' }, /Invalid head/],
  ])('refuses %s before any read', async (_label, overrides, message) => {
    await expect(runPrCreate(options(overrides))).rejects.toThrow(message);
    expect(mocks.reposGet).not.toHaveBeenCalled();
  });

  it('prints the new PR and every check that warned', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printPrCreate({
      prUrl: 'https://github.com/up/proj/pull/12',
      number: 12,
      repo: 'up/proj',
      base: 'main',
      head: 'me:fix/thing',
      draft: true,
      verdict: 'warn',
      checks: [
        { id: 'upstream-drift', status: 'warn', summary: '3 behind' },
        { id: 'pr-description', status: 'pass', summary: 'ready' },
      ],
    });
    expect(log.mock.calls.map(([line]) => line)).toEqual([
      'Draft PR #12 created: https://github.com/up/proj/pull/12',
      '  [warn] upstream-drift: 3 behind',
    ]);
  });

  it('is refused during an unattended run, before any read', async () => {
    vi.stubEnv(UNATTENDED_ENV, '1');

    await expect(runPrCreate(options())).rejects.toThrow(/unattended/);
    expect(mocks.reposGet).not.toHaveBeenCalled();
    expect(mocks.pullsCreate).not.toHaveBeenCalled();
  });
});
