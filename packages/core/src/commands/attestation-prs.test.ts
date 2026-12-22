import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted: the mock factories below run when the static import of the command resolves.
const { mockSearch, mockGetState, mockProbePath, mockExtraDocs, mockWarn } = vi.hoisted(() => ({
  mockSearch: vi.fn(),
  mockGetState: vi.fn(),
  mockProbePath: vi.fn(),
  mockExtraDocs: vi.fn(),
  mockWarn: vi.fn(),
}));

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: () => ({ getState: mockGetState }),
    requireGitHubToken: () => 'token',
    getOctokit: () => ({ search: { issuesAndPullRequests: mockSearch } }),
    warn: mockWarn,
  };
});
vi.mock('./repo-vet.js', () => ({ probePath: mockProbePath }));
vi.mock('./vet.js', () => ({ readExtraDocs: mockExtraDocs }));

import { runAttestationPRs } from './attestation-prs.js';

const RULE = "The AI doesn't contribute, you do. Keep a human in the loop.";
const SILENT = 'Run the tests before you open a pull request.';

function pr(repo: string, number: number, title = `PR ${number}`) {
  return { html_url: `https://github.com/${repo}/pull/${number}`, title };
}

function searchReturns(items: Array<ReturnType<typeof pr>>, extra: Record<string, unknown> = {}) {
  mockSearch.mockResolvedValue({ data: { total_count: items.length, items, ...extra } });
}

/** CONTRIBUTING.md text per repo; a repo that is not listed has no CONTRIBUTING at any path. */
function contributing(byRepo: Record<string, string>) {
  mockProbePath.mockImplementation((_octokit: unknown, owner: string, repo: string, path: string) =>
    Promise.resolve(path === 'CONTRIBUTING.md' ? (byRepo[`${owner}/${repo}`] ?? null) : null),
  );
}

describe('runAttestationPRs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetState.mockReturnValue({ config: { githubUsername: 'octo' } });
    mockExtraDocs.mockResolvedValue({ docs: [], complete: true });
    contributing({});
  });

  it('requires githubUsername', async () => {
    mockGetState.mockReturnValue({ config: { githubUsername: '' } });
    await expect(runAttestationPRs()).rejects.toThrow(/githubUsername/);
    expect(mockSearch).not.toHaveBeenCalled();
  });

  it('lists open PRs in a repo whose CONTRIBUTING asks for a personal check, and leaves out the rest', async () => {
    searchReturns([pr('acme/ui', 9, 'Fix <b>tabs</b>'), pr('acme/silent', 4), pr('acme/ui', 3), pr('octo/mine', 1)]);
    contributing({ 'acme/ui': RULE, 'acme/silent': SILENT, 'octo/mine': RULE });

    const result = await runAttestationPRs();

    expect(mockSearch).toHaveBeenCalledWith(expect.objectContaining({ q: 'is:pr is:open is:public author:octo' }));
    expect(result.reposChecked).toBe(2);
    expect(result.unreadRepos).toEqual([]);
    expect(result.warning).toBeUndefined();
    expect(result.repos).toHaveLength(1);
    const [entry] = result.repos;
    expect(entry.repo).toBe('acme/ui');
    expect(entry.source).toMatch(/^<github-content label="acme\/ui" source="repo-policy">CONTRIBUTING\.md: /);
    expect(entry.source).toContain('human in the loop');
    expect(entry.prs.map((p) => p.number)).toEqual([9, 3]);
    expect(entry.prs[0].url).toBe('https://github.com/acme/ui/pull/9');
    expect(entry.prs[0].title).toBe(
      '<github-content label="acme/ui#9" source="pr-title">Fix &lt;b>tabs&lt;/b></github-content>',
    );
    // The user's own repo is never read.
    expect(mockProbePath).not.toHaveBeenCalledWith(expect.anything(), 'octo', 'mine', expect.anything());
    // A rule in CONTRIBUTING saves the template and README reads.
    expect(mockExtraDocs).toHaveBeenCalledTimes(1);
    // The CONTRIBUTING text goes along: it may link to the AI policy.
    expect(mockExtraDocs).toHaveBeenCalledWith('acme/silent', SILENT);
  });

  it('leaves out repos of untracked orgs, like daily does', async () => {
    mockGetState.mockReturnValue({ config: { githubUsername: 'octo', untrackedOrgs: ['Employer'] } });
    searchReturns([pr('employer/api', 5), pr('acme/ui', 9)]);
    contributing({ 'employer/api': RULE, 'acme/ui': RULE });

    const result = await runAttestationPRs();

    expect(result.reposChecked).toBe(1);
    expect(result.repos.map((r) => r.repo)).toEqual(['acme/ui']);
    expect(mockProbePath).not.toHaveBeenCalledWith(expect.anything(), 'employer', 'api', expect.anything());
  });

  it('tries every CONTRIBUTING path, then reads the rule from the PR template or a linked doc', async () => {
    searchReturns([pr('acme/ui', 9)]);
    mockExtraDocs.mockResolvedValue({
      docs: [{ file: '.github/pull_request_template.md', content: 'You own every line of this change.' }],
      complete: true,
    });

    const result = await runAttestationPRs();

    const paths = mockProbePath.mock.calls.map((call) => call[3] as string);
    expect(paths).toEqual(['CONTRIBUTING.md', '.github/CONTRIBUTING.md', 'docs/CONTRIBUTING.md']);
    expect(mockExtraDocs).toHaveBeenCalledWith('acme/ui', undefined);
    expect(result.repos[0].source).toContain('.github/pull_request_template.md: ');
  });

  it('skips an empty CONTRIBUTING.md or a directory of that name and reads the next path', async () => {
    searchReturns([pr('acme/ui', 9)]);
    const files: Record<string, string> = { 'CONTRIBUTING.md': '', '.github/CONTRIBUTING.md': RULE };
    mockProbePath.mockImplementation((_octokit: unknown, _owner: string, _repo: string, path: string) =>
      Promise.resolve(files[path] ?? null),
    );

    const result = await runAttestationPRs();

    expect(result.repos[0].source).toContain('>.github/CONTRIBUTING.md: ');
    expect(mockProbePath).toHaveBeenCalledTimes(2);
  });

  it('reports a repo as not judged when a doc could not be read and the rest state no rule', async () => {
    searchReturns([pr('acme/broken', 1), pr('acme/partial', 2), pr('acme/silent', 3)]);
    const texts: Record<string, string> = { silent: SILENT };
    mockProbePath.mockImplementation((_octokit: unknown, _owner: string, repo: string) =>
      repo === 'broken' ? Promise.reject(new Error('boom')) : Promise.resolve(texts[repo] ?? null),
    );
    mockExtraDocs.mockImplementation((repo: string) =>
      Promise.resolve({ docs: [], complete: repo !== 'acme/partial' }),
    );

    const result = await runAttestationPRs();

    expect(result.repos).toEqual([]);
    expect(result.reposChecked).toBe(3);
    expect(result.unreadRepos).toEqual(['acme/broken', 'acme/partial']);
    expect(mockWarn).toHaveBeenCalledWith('attestation-prs', 'Could not read CONTRIBUTING of acme/broken: boom');
  });

  it('reports a repo as not judged when the PR template and linked docs fail to load', async () => {
    searchReturns([pr('acme/ui', 9)]);
    mockExtraDocs.mockRejectedValue(new Error('socket hang up'));

    const result = await runAttestationPRs();

    expect(result.unreadRepos).toEqual(['acme/ui']);
    expect(mockWarn).toHaveBeenCalledWith(
      'attestation-prs',
      'Could not read the PR template and linked docs of acme/ui: socket hang up',
    );
  });

  it('still flags a repo when one doc failed and another states the rule', async () => {
    searchReturns([pr('acme/broken', 1)]);
    mockProbePath.mockRejectedValue(new Error('boom'));
    mockExtraDocs.mockResolvedValue({ docs: [{ file: 'docs/ai-policy.md', content: RULE }], complete: false });

    const result = await runAttestationPRs();

    expect(result.repos.map((r) => r.repo)).toEqual(['acme/broken']);
    expect(result.unreadRepos).toEqual([]);
  });

  it('lets a rate-limit error from a CONTRIBUTING read end the run', async () => {
    searchReturns([pr('acme/ui', 9)]);
    mockProbePath.mockRejectedValue(Object.assign(new Error('Too Many Requests'), { status: 429 }));

    await expect(runAttestationPRs()).rejects.toThrow('Too Many Requests');
  });

  it.each([
    ['an auth error', 'Bad credentials', 401],
    ['a rate limit', 'API rate limit exceeded', 403],
  ])('lets %s thrown by readExtraDocs (its PR template read) end the run', async (_name, message, status) => {
    searchReturns([pr('acme/ui', 9), pr('acme/api', 2)]);
    mockExtraDocs.mockRejectedValue(Object.assign(new Error(message), { status }));

    await expect(runAttestationPRs()).rejects.toThrow(message);
  });

  it('warns when the search is partial', async () => {
    searchReturns([pr('acme/ui', 9)], { total_count: 500 });

    const result = await runAttestationPRs();

    expect(result.warning).toBe(
      'Search for your open PRs is partial: read 1 of 500 result(s). Some open PRs may be missing.',
    );
  });

  it('names the cause when GitHub flags the results incomplete, or a later page fails', async () => {
    searchReturns([pr('acme/ui', 9)], { incomplete_results: true });
    const flagged = await runAttestationPRs();
    expect(flagged.warning).toContain('partial: GitHub returned incomplete results.');

    const firstPage = Array.from({ length: 100 }, (_, i) => pr('acme/ui', i + 1));
    mockSearch
      .mockReset()
      .mockResolvedValueOnce({ data: { total_count: 150, items: firstPage } })
      .mockRejectedValueOnce(Object.assign(new Error('Server Error'), { status: 500 }));

    const result = await runAttestationPRs();

    expect(result.warning).toMatch(/partial: page 2 failed \(.*\)\. Some open PRs may be missing\.$/);
    expect(result.reposChecked).toBe(1);
  });
});
