/**
 * Tests for vet command
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockVetIssue = vi.fn();
const mockGetRepoScore = vi.fn();
const mockRecordPickSnapshots = vi.fn();
const mockGetState = vi.fn();
const mockFetchVerification = vi.fn();
const mockSetRepoPolicy = vi.fn();
/** The Octokit vet reads the PR template and README-linked docs with (#2013); `{}` makes those reads fail. */
const mockOctokit: { value: unknown } = { value: {} };
const mockFetchPRTemplate = vi.fn();
const mockProfileFile = vi.fn();

vi.mock('./scout-bridge.js', async () => {
  const actual = await vi.importActual<typeof import('./scout-bridge.js')>('./scout-bridge.js');
  return {
    ...actual,
    createAutopilotScout: vi.fn(async () => ({
      vetIssue: mockVetIssue,
    })),
  };
});

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    fetchIssueVerification: (...args: unknown[]) => mockFetchVerification(...args),
    getOctokit: () => mockOctokit.value,
    requireGitHubToken: () => 'fake-token',
    getStateManager: () => ({
      getRepoScore: mockGetRepoScore,
      getState: mockGetState,
      recordPickSnapshots: mockRecordPickSnapshots,
      setRepoPolicy: mockSetRepoPolicy,
      isGistMode: () => false,
      reloadIfChanged: () => false,
    }),
  };
});

// Contents arrive as plain text in these stubs: no base64 round trip to maintain.
vi.mock('../core/pr-template.js', () => ({
  decodeBase64: (content: string) => content,
  fetchPRTemplate: () => mockFetchPRTemplate(),
  profileFile: (...args: unknown[]) => mockProfileFile(...args),
}));

import { readExtraDocs, runVet } from './vet.js';

const TEST_ISSUE_URL = 'https://github.com/owner/repo/issues/5';

function policyCandidate(rawContent?: string) {
  return {
    issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: [] },
    recommendation: 'approve' as const,
    reasonsToApprove: [],
    reasonsToSkip: [],
    projectHealth: {},
    vettingResult: rawContent ? { contributionGuidelines: { rawContent } } : {},
    antiLLMPolicy: { matched: false, matchedKeywords: [], sourceFile: null },
  };
}

/** A contents-API file response; decodeBase64 is mocked to pass text through. */
function fileResponse(text: string) {
  return { data: { type: 'file', content: text } };
}

describe('runVet: PR template and README-linked docs (#2013)', () => {
  const notFound = Object.assign(new Error('Not Found'), { status: 404 });
  let getContent: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchVerification.mockRejectedValue(new Error('offline'));
    mockGetRepoScore.mockReturnValue(undefined);
    mockGetState.mockReturnValue({ config: {} });
    mockVetIssue.mockResolvedValue(policyCandidate('Thanks for contributing.'));
    mockProfileFile.mockResolvedValue(null);
    mockFetchPRTemplate.mockResolvedValue({
      template: null,
      source: null,
      // No default among several: the policy is read from every one of them (#2133).
      templates: [
        { source: 'bug.md', template: 'Describe the bug.' },
        { source: 'feature.md', template: '- [ ] I comment on the issue and get assigned before opening a PR' },
      ],
    });
    const files = new Map([['docs/ai-policy.md', 'Please keep to one AI-assisted PR at a time.']]);
    getContent = vi.fn(({ path }: { path: string }) => {
      const text = files.get(path);
      return text === undefined ? Promise.reject(notFound) : Promise.resolve(fileResponse(text));
    });
    const readme = [
      '[guide](docs/ai-policy.md) [same](CONTRIBUTING.md) [other](https://github.com/else/where/blob/main/docs/contributing.md)',
      '[escape](../CONTRIBUTING-outside.md) [site](https://example.com/contributing.md)',
    ].join('\n');
    mockOctokit.value = {
      repos: { getContent, getReadme: vi.fn().mockResolvedValue(fileResponse(readme)) },
    };
  });

  afterEach(() => {
    mockOctokit.value = {};
    mockFetchPRTemplate.mockReset();
  });

  it('reads the PR template and a same-repo doc the README links to, and records what they say', async () => {
    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.policy).toMatchObject({ prGate: 'claim-first', maxOpenAiPRs: 1, reviewedByUser: false });
    expect(mockSetRepoPolicy).toHaveBeenCalledWith(
      'owner/repo',
      expect.objectContaining({ prGate: 'claim-first', maxOpenAiPRs: 1 }),
    );
    // Only the linked same-repo doc is read: not the other repo's, the other site's, or CONTRIBUTING.md again.
    expect(getContent.mock.calls.map(([arg]) => (arg as { path: string }).path)).toEqual(['docs/ai-policy.md']);
  });

  it.each([
    ['CONTRIBUTING links to it', 'See our [AI rules](/docs/AI_USAGE.md).', 'docs/AI_USAGE.md'],
    ['nothing links to it', 'Thanks for contributing.', 'AI_POLICY.md'],
  ])('reads a ban from the AI policy when %s (#2216)', async (_name, rawContent, policyPath) => {
    getContent.mockImplementation(({ path }: { path: string }) =>
      path === policyPath ? Promise.resolve(fileResponse('No AI-generated code.')) : Promise.reject(notFound),
    );
    const getReadme = vi
      .fn()
      .mockResolvedValue(fileResponse('[a](docs/contributing-guide.md) [b](docs/guidelines.md)'));
    mockOctokit.value = { repos: { getContent, getReadme } };
    mockVetIssue.mockResolvedValue(policyCandidate(rawContent));

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.policy).toMatchObject({ aiPolicy: 'banned', reviewedByUser: false });
    // Still two docs at most beside the README and the templates.
    expect(getContent.mock.calls.map(([arg]) => (arg as { path: string }).path)).toEqual([
      policyPath,
      'docs/contributing-guide.md',
    ]);
  });

  it.each([
    ['beside it in .github', 'See [AI rules](AI_POLICY.md).', '.github/AI_POLICY.md'],
    ['in another folder', 'See [AI rules](../docs/ai-policy.md).', 'docs/ai-policy.md'],
  ])('finds the AI policy .github/CONTRIBUTING.md links to %s (#2224)', async (_name, rawContent, policyPath) => {
    getContent.mockImplementation(({ path }: { path: string }) =>
      path === policyPath ? Promise.resolve(fileResponse('No AI-generated code.')) : Promise.reject(notFound),
    );
    mockOctokit.value = { repos: { getContent, getReadme: vi.fn().mockRejectedValue(notFound) } };
    mockVetIssue.mockResolvedValue(policyCandidate(rawContent));

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.policy).toMatchObject({ aiPolicy: 'banned' });
    expect(mockSetRepoPolicy.mock.calls[0][1].source).toContainEqual(expect.objectContaining({ file: policyPath }));
  });

  it('a dead link to a policy leaves the reading complete, so a stored policy still refreshes (#2224)', async () => {
    getContent.mockRejectedValue(notFound);
    mockOctokit.value = { repos: { getContent, getReadme: vi.fn().mockRejectedValue(notFound) } };

    expect((await readExtraDocs('owner/repo', 'See [AI rules](AI_POLICY.md).')).complete).toBe(true);
  });

  it('reads every place the link can mean: another file of that name, or a failed read, does not hide the policy (#2224)', async () => {
    const getReadme = vi.fn().mockRejectedValue(notFound);
    mockOctokit.value = { repos: { getContent, getReadme } };
    getContent.mockImplementation(({ path }: { path: string }) => {
      if (path === '.github/AI_POLICY.md') return Promise.resolve(fileResponse('No AI-generated code.'));
      return path === 'AI_POLICY.md' ? Promise.resolve(fileResponse('Our product uses AI.')) : Promise.reject(notFound);
    });
    const files = async () => {
      const extra = await readExtraDocs('owner/repo', 'See [AI rules](AI_POLICY.md).');
      return { complete: extra.complete, files: extra.docs.map((doc) => doc.file).filter((file) => /AI/.test(file)) };
    };
    expect(await files()).toEqual({ complete: true, files: ['AI_POLICY.md', '.github/AI_POLICY.md'] });

    getContent.mockImplementation(({ path }: { path: string }) =>
      path === '.github/AI_POLICY.md'
        ? Promise.resolve(fileResponse('No AI-generated code.'))
        : Promise.reject(Object.assign(new Error('Bad Gateway'), { status: 502 })),
    );
    expect(await files()).toEqual({ complete: false, files: ['.github/AI_POLICY.md'] });
  });

  it("follows the AI policy link of the organization's CONTRIBUTING in the organization's repo (#2224)", async () => {
    mockOctokit.value = { repos: { getContent, getReadme: vi.fn().mockRejectedValue(notFound) } };
    mockProfileFile.mockResolvedValue({ repo: 'owner/.github', path: 'CONTRIBUTING.md', text: '[AI](AI_POLICY.md)' });
    getContent.mockImplementation(({ repo, path }: { repo: string; path: string }) =>
      repo === '.github' && path === 'AI_POLICY.md'
        ? Promise.resolve(fileResponse('No AI-generated code.'))
        : Promise.reject(notFound),
    );

    const extra = await readExtraDocs('owner/repo');

    expect(extra.docs).toContainEqual({ file: 'owner/.github/AI_POLICY.md', content: 'No AI-generated code.' });
  });

  it("reads the organization's CONTRIBUTING when the repo has none (#2224)", async () => {
    mockVetIssue.mockResolvedValue(policyCandidate());
    mockProfileFile.mockResolvedValue({
      repo: 'owner/.github',
      path: 'CONTRIBUTING.md',
      text: 'No AI-generated code.',
    });

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockProfileFile).toHaveBeenCalledWith(mockOctokit.value, 'owner', 'repo', 'contributing');
    expect(result.policy).toMatchObject({ aiPolicy: 'banned' });
    expect(mockSetRepoPolicy.mock.calls[0][1].source).toContainEqual(
      expect.objectContaining({ file: 'owner/.github/CONTRIBUTING.md' }),
    );

    mockProfileFile.mockRejectedValue(notFound);
    expect((await readExtraDocs('owner/repo')).complete).toBe(true);
    mockProfileFile.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 }));
    expect((await readExtraDocs('owner/repo')).complete).toBe(false);
    mockProfileFile.mockClear();
    await readExtraDocs('owner/repo', 'Thanks for contributing.');
    expect(mockProfileFile).not.toHaveBeenCalled();
  });

  it('still vets, from scout alone, when those reads fail', async () => {
    mockFetchPRTemplate.mockRejectedValue(new Error('rate limited'));
    mockVetIssue.mockResolvedValue(policyCandidate('Comment on the issue and get assigned before opening a PR.'));

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.policy).toMatchObject({ prGate: 'claim-first' });
  });

  it('reads the CONTRIBUTING text but leaves it out of the output (#2046)', async () => {
    const rawContent = 'Comment on the issue and get assigned before opening a PR.';
    const scouted = {
      ...policyCandidate(),
      vettingResult: { contributionGuidelines: { rawContent, claRequired: true } },
    };
    mockVetIssue.mockResolvedValue(scouted);

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.policy).toMatchObject({ prGate: 'claim-first', cla: 'required' });
    expect(result.vettingResult).toEqual({ contributionGuidelines: { claRequired: true } });
    // The scout candidate is not mutated.
    expect(scouted.vettingResult.contributionGuidelines.rawContent).toBe(rawContent);
  });

  const STORED_READING = {
    aiPolicy: 'unknown',
    cla: 'none',
    commitRules: [],
    prGate: 'none',
    source: [],
    reviewedByUser: false,
    updatedAt: '2026-11-01T00:00:00.000Z',
  };

  it('replaces a stored unreviewed reading when every read succeeded', async () => {
    mockGetState.mockReturnValue({ config: {}, repoPolicies: { 'owner/repo': STORED_READING } });

    await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).toHaveBeenCalledWith('owner/repo', expect.objectContaining({ prGate: 'claim-first' }));
  });

  it('with a failed README read, keeps and shows the stored reading; a README 404 is a complete read', async () => {
    mockGetState.mockReturnValue({ config: {}, repoPolicies: { 'owner/repo': STORED_READING } });
    const getReadme = vi.fn().mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 }));
    mockOctokit.value = { repos: { getContent, getReadme } };

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).not.toHaveBeenCalled();
    expect(result.policy).toMatchObject({ prGate: 'none', aiPolicy: 'unknown' });

    getReadme.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).toHaveBeenCalledWith('owner/repo', expect.objectContaining({ prGate: 'claim-first' }));
  });

  it('keeps a ban read from the PR template when a linked doc is rate-limited (#2101)', async () => {
    const template = { template: 'We accept no LLM-generated code.', source: 'PULL_REQUEST_TEMPLATE.md' };
    mockFetchPRTemplate.mockResolvedValue({ ...template, templates: [template] });
    getContent.mockRejectedValue(Object.assign(new Error('API rate limit exceeded'), { status: 403 }));

    const extra = await readExtraDocs('owner/repo');
    expect(extra.complete).toBe(false);
    expect(extra.docs).toEqual([{ file: template.source, content: template.template }]);

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });
    expect(result.recommendation).toBe('skip');
    expect(mockSetRepoPolicy).toHaveBeenCalledWith('owner/repo', expect.objectContaining({ aiPolicy: 'banned' }));
  });

  it('with a failed read, only fills a gap: a stored reading stays', async () => {
    mockGetState.mockReturnValue({ config: {}, repoPolicies: { 'owner/repo': STORED_READING } });
    getContent.mockRejectedValue(Object.assign(new Error('Server Error'), { status: 500 }));

    await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).not.toHaveBeenCalled();
  });
});

describe('runVet: repo contribution policy (#1953)', () => {
  const BAN = 'We do not accept AI-generated contributions.';
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchVerification.mockRejectedValue(new Error('offline'));
    mockGetRepoScore.mockReturnValue(undefined);
  });

  it('records what it read, unreviewed, and a ban makes the issue a skip', async () => {
    mockGetState.mockReturnValue({ config: {} });
    mockVetIssue.mockResolvedValue(policyCandidate(BAN));

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).toHaveBeenCalledWith(
      'owner/repo',
      expect.objectContaining({ aiPolicy: 'banned', reviewedByUser: false }),
    );
    expect(result.policy).toMatchObject({ aiPolicy: 'banned', reviewedByUser: false });
    expect(result.recommendation).toBe('skip');
    expect(result.reasonsToSkip).toContain(
      'repo policy: the project does not accept AI-assisted contributions (read from the repo docs, not reviewed: ' +
        'run `oss-autopilot policy set --repo owner/repo --ai-policy allowed` if this is a misreading)',
    );
  });

  it('flags a repo that asks the contributor to personally verify the change, without forcing a skip (#2101)', async () => {
    mockGetState.mockReturnValue({ config: {} });
    const doc = "Use whatever tools you like, but the AI doesn't contribute, you do. Keep a human in the loop.";
    mockVetIssue.mockResolvedValue(policyCandidate(doc));

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).toHaveBeenCalledWith('owner/repo', expect.objectContaining({ humanAttestation: true }));
    expect(result.recommendation).not.toBe('skip');
    expect(result.reasonsToSkip.join(' ')).toContain('contributors must personally test, review or explain');
  });

  it('does not overwrite a record the user set, and reports that record', async () => {
    const reviewed = {
      aiPolicy: 'allowed',
      cla: 'none',
      commitRules: [],
      prGate: 'none',
      source: [],
      reviewedByUser: true,
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    mockGetState.mockReturnValue({ config: {}, repoPolicies: { 'owner/repo': reviewed } });
    mockVetIssue.mockResolvedValue(policyCandidate(BAN));

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).not.toHaveBeenCalled();
    expect(result.policy).toMatchObject({ aiPolicy: 'allowed', reviewedByUser: true });
    expect(result.recommendation).not.toBe('skip');

    // The user's record wins over a fresh human-attestation reading too (#2101).
    mockVetIssue.mockResolvedValue(policyCandidate('Keep a human in the loop.'));
    const attested = await runVet({ issueUrl: TEST_ISSUE_URL });
    expect(attested.reasonsToSkip.join(' ')).not.toContain('personally test');
  });

  it('with a scout match, keeps one ban reason and adds only how to lift the unreviewed ban', async () => {
    mockGetState.mockReturnValue({ config: {} });
    mockVetIssue.mockResolvedValue({
      ...policyCandidate(BAN),
      recommendation: 'skip' as const,
      reasonsToSkip: ['anti-LLM policy'],
      antiLLMPolicy: { matched: true, matchedKeywords: ['no AI-generated'], sourceFile: 'CONTRIBUTING.md' },
    });

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.reasonsToSkip).toEqual([
      'anti-LLM policy',
      'repo policy (read from the repo docs, not reviewed: run `oss-autopilot policy set --repo owner/repo ' +
        '--ai-policy allowed` if this is a misreading)',
    ]);
    expect(result.reasonsToSkip.filter((r) => r.includes('does not accept'))).toHaveLength(0);
  });

  it('records a scout keyword match as a caution to review, never as a ban (#2131)', async () => {
    mockGetState.mockReturnValue({ config: {} });
    mockVetIssue.mockResolvedValue({
      ...policyCandidate('AI-assisted code is welcome. Do not use AI to write replies to maintainers.'),
      recommendation: 'needs_review' as const,
      reasonsToSkip: ['AI contribution policy in CONTRIBUTING.md'],
      antiLLMPolicy: { matched: true, matchedKeywords: ['do not use ai to'], sourceFile: 'CONTRIBUTING.md' },
    });

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    const caution = { aiPolicy: 'unknown', aiPolicyCaution: true, reviewedByUser: false };
    expect(mockSetRepoPolicy).toHaveBeenCalledWith(
      'owner/repo',
      expect.objectContaining({
        ...caution,
        source: [{ file: 'CONTRIBUTING.md', quotedLine: 'do not use ai to' }],
      }),
    );
    expect(result.policy).toMatchObject(caution);
    expect(result.recommendation).not.toBe('skip');
    expect(result.reasonsToSkip.join(' ')).toContain('read it in context, then record the policy');
  });

  it('records nothing when scout returned no anti-LLM scan result', async () => {
    mockGetState.mockReturnValue({ config: {} });
    mockVetIssue.mockResolvedValue({ ...policyCandidate(BAN), antiLLMPolicy: undefined });

    await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).not.toHaveBeenCalled();
  });

  it('keeps a stored unreviewed ban when a later reading finds none, and still says skip', async () => {
    const ban = {
      aiPolicy: 'banned',
      cla: 'none',
      commitRules: [],
      prGate: 'none',
      source: [],
      reviewedByUser: false,
      updatedAt: '2026-11-01T00:00:00.000Z',
    };
    mockGetState.mockReturnValue({ config: {}, repoPolicies: { 'owner/repo': ban } });
    mockVetIssue.mockResolvedValue(policyCandidate('Run npm test before opening a pull request.'));

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).not.toHaveBeenCalled();
    expect(result.policy).toMatchObject({ aiPolicy: 'banned', reviewedByUser: false });
    expect(result.recommendation).toBe('skip');
  });

  it('shows a blocklisted repo as banned even when vet read nothing', async () => {
    mockGetState.mockReturnValue({ config: { aiPolicyBlocklist: ['owner/repo'] } });
    mockVetIssue.mockResolvedValue(policyCandidate());

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockSetRepoPolicy).not.toHaveBeenCalled();
    expect(result.policy?.aiPolicy).toBe('banned');
    expect(result.recommendation).toBe('skip');
  });
});

describe('runVet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetState.mockReturnValue({ config: { githubUsername: 'costajohnt' } });
    mockFetchVerification.mockRejectedValue(new Error('offline'));
  });

  it('marks the result with repoCap when the repo is at its open-PR cap', async () => {
    mockGetState.mockReturnValue({
      config: { githubUsername: 'costajohnt', maxOpenPRsPerRepo: 2, maxOpenPRsColdRepo: 1, excludeRepos: [] },
      lastDigest: { openPRs: [{ repo: 'owner/repo' }] },
    });
    mockVetIssue.mockResolvedValue({
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: [] },
      recommendation: 'approve' as const,
      reasonsToApprove: [],
      reasonsToSkip: [],
      projectHealth: {},
      vettingResult: {},
    });
    mockGetRepoScore.mockReturnValue(undefined);

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.repoCap).toMatchObject({ repo: 'owner/repo', openPRCount: 1, cap: 1, cold: true, atCap: true });
  });

  it('should vet an issue and return structured result', async () => {
    const candidate = {
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: ['bug'] },
      recommendation: 'approve' as const,
      reasonsToApprove: ['Active maintainers', 'Good first issue label'],
      reasonsToSkip: [],
      projectHealth: { avgIssueResponseDays: 2, daysSinceLastCommit: 1 },
      vettingResult: { isViable: true },
    };
    mockVetIssue.mockResolvedValue(candidate);
    mockGetRepoScore.mockReturnValue({ mergedPRCount: 17, closedWithoutMergeCount: 3 });

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockVetIssue).toHaveBeenCalledWith(TEST_ISSUE_URL);
    expect(mockGetRepoScore).toHaveBeenCalledWith('owner/repo');
    expect(result).toEqual({
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: ['bug'] },
      // Scout approved, but nobody could check that the issue is still free.
      recommendation: 'needs_review',
      reasonsToApprove: ['Active maintainers', 'Good first issue label'],
      reasonsToSkip: [],
      projectHealth: { avgIssueResponseDays: 2, daysSinceLastCommit: 1 },
      vettingResult: { isViable: true },
      antiLLMPolicy: undefined,
      linkedPRClassification: 'none',
      slmTriage: null,
      grade: { score: 10, reason: expect.stringMatching(/respons|merge|commit/i) },
      // The verify call fails in this suite unless a test says otherwise.
      verifyError: 'offline',
    });
  });

  it.each([
    ['taken', 'skip'],
    ['own-open-pr', 'skip'],
    ['closed', 'skip'],
    ['at-risk', 'approve'],
    ['available', 'approve'],
  ] as const)('returns the verify-issue verdict: %s makes an approve %s (#2166)', async (verdict, recommendation) => {
    mockVetIssue.mockResolvedValue({
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: [] },
      recommendation: 'approve' as const,
      reasonsToApprove: ['No existing PR'],
      reasonsToSkip: ['Unclear requirements'],
      projectHealth: { avgIssueResponseDays: 2, daysSinceLastCommit: 1 },
      vettingResult: {},
    });
    mockGetRepoScore.mockReturnValue({ mergedPRCount: 17, closedWithoutMergeCount: 3 });
    const facts = { verdict, verdictReason: `because ${verdict}`, state: 'open', stateReason: null, assignees: ['x'] };
    mockFetchVerification.mockResolvedValue({ ...facts, owner: 'owner', repo: 'repo', title: 't', linkedPRs: [] });

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.recommendation).toBe(recommendation);
    expect(result.verification).toEqual({ ...facts, linkedPRs: [] });
    expect(result.reasonsToSkip).toEqual(
      recommendation === 'skip' ? ['Unclear requirements', `because ${verdict}`] : ['Unclear requirements'],
    );
    expect('verifyError' in result).toBe(false);
  });

  it('keeps a skip when the availability check fails', async () => {
    mockVetIssue.mockResolvedValue({ ...policyCandidate(), recommendation: 'skip' as const });
    mockGetRepoScore.mockReturnValue(undefined);

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result).toMatchObject({ recommendation: 'skip', verifyError: 'offline' });
  });

  it('passes complexityUnlocked through from scout and omits the key otherwise', async () => {
    const candidate = {
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: ['bug'] },
      recommendation: 'approve' as const,
      reasonsToApprove: [],
      reasonsToSkip: [],
      projectHealth: {},
      vettingResult: {},
    };
    mockVetIssue.mockResolvedValue({ ...candidate, complexityUnlocked: true });
    const unlocked = await runVet({ issueUrl: TEST_ISSUE_URL });
    expect(unlocked.complexityUnlocked).toBe(true);

    mockVetIssue.mockResolvedValue({ ...candidate, complexityUnlocked: false });
    expect('complexityUnlocked' in (await runVet({ issueUrl: TEST_ISSUE_URL }))).toBe(false);

    mockVetIssue.mockResolvedValue(candidate);
    expect('complexityUnlocked' in (await runVet({ issueUrl: TEST_ISSUE_URL }))).toBe(false);
  });

  it('records the vet-time prediction for calibration (#1824)', async () => {
    mockVetIssue.mockResolvedValue({
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: [] },
      recommendation: 'approve' as const,
      reasonsToApprove: [],
      reasonsToSkip: [],
      projectHealth: { avgIssueResponseDays: 1, daysSinceLastCommit: 1, stargazersCount: 1200 },
      vettingResult: {},
    });
    mockGetRepoScore.mockReturnValue(undefined);

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(mockRecordPickSnapshots).toHaveBeenCalledWith([
      {
        issueUrl: TEST_ISSUE_URL,
        grade: result.grade.score,
        recommendation: result.recommendation,
        stargazersCount: 1200,
        source: 'vet',
        capturedAt: expect.any(String),
        labels: [],
        competingPRs: 0,
        firstInRepo: true,
      },
    ]);
  });

  it('takes pick traits from one verification call, and skips the pick on a ruled-out verdict', async () => {
    mockVetIssue.mockResolvedValue({
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: [] },
      recommendation: 'approve' as const,
      reasonsToApprove: [],
      reasonsToSkip: [],
      projectHealth: {},
      vettingResult: {},
    });
    mockGetRepoScore.mockReturnValue(undefined);
    const otherPR = {
      url: 'https://github.com/owner/repo/pull/6',
      state: 'open',
      isOwn: false,
      isDraft: false,
      linkType: 'closing',
    };
    mockFetchVerification.mockResolvedValue({
      owner: 'owner',
      repo: 'repo',
      verdict: 'at-risk',
      linkedPRs: [otherPR],
      authorAssociation: 'OWNER',
      authorIsBot: false,
      commentCount: 2,
    });

    await runVet({ issueUrl: TEST_ISSUE_URL });
    expect(mockFetchVerification).toHaveBeenCalledWith(expect.anything(), { owner: 'owner', repo: 'repo', number: 5 });
    expect(mockRecordPickSnapshots).toHaveBeenCalledWith([
      expect.objectContaining({
        issueAuthorAssociation: 'OWNER',
        issueAuthorIsBot: false,
        commentCount: 2,
        competingPRs: 1,
      }),
    ]);

    // Same rule as vet-list: closed, taken and own-PR issues record no pick.
    for (const verdict of ['closed', 'taken', 'own-open-pr']) {
      mockRecordPickSnapshots.mockClear();
      mockFetchVerification.mockResolvedValue({ verdict, owner: 'owner', repo: 'repo', linkedPRs: [] });
      await runVet({ issueUrl: TEST_ISSUE_URL });
      expect(mockRecordPickSnapshots).not.toHaveBeenCalled();
    }
  });

  it('includes grade with unknown merge rate when no repo score exists', async () => {
    const candidate = {
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: [] },
      recommendation: 'approve' as const,
      reasonsToApprove: [],
      reasonsToSkip: [],
      projectHealth: { avgIssueResponseDays: 1, daysSinceLastCommit: 1 },
      vettingResult: {},
    };
    mockVetIssue.mockResolvedValue(candidate);
    mockGetRepoScore.mockReturnValue(undefined);

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    // Two 10 signals + one unknown → dropped one band to 7
    expect(result.grade.score).toBe(7);
    expect(result.grade.reason).toMatch(/unknown/i);
  });

  it('should reject a non-GitHub issue URL', async () => {
    await expect(runVet({ issueUrl: 'https://example.com/not-github' })).rejects.toThrow('Invalid issue URL');
  });

  it('should reject a PR URL (not an issue URL)', async () => {
    await expect(runVet({ issueUrl: 'https://github.com/owner/repo/pull/5' })).rejects.toThrow('Invalid issue URL');
  });

  it('should reject a URL that exceeds maximum length', async () => {
    const longUrl = 'https://github.com/' + 'a'.repeat(2100);

    await expect(runVet({ issueUrl: longUrl })).rejects.toThrow('exceeds maximum length');
  });

  it('should propagate errors from vetIssue', async () => {
    mockVetIssue.mockRejectedValue(new Error('Issue not found'));

    await expect(runVet({ issueUrl: TEST_ISSUE_URL })).rejects.toThrow('Issue not found');
  });
});

function isoFromNow(offsetMs: number): string {
  const at = new Date(Date.now() + offsetMs);
  return at.toISOString();
}

describe('runVet — work claims (#1856)', () => {
  it('skips an issue a session is already implementing, names the session, and records no pick', async () => {
    const workClaim = {
      kind: 'implementation',
      url: TEST_ISSUE_URL,
      session: 'air/1200',
      startedAt: isoFromNow(-30 * 60_000),
      expiresAt: isoFromNow(3_600_000),
      status: 'running',
      worktree: '/work/wt/a',
    };
    mockGetState.mockReturnValue({ config: { githubUsername: 'costajohnt' }, workClaims: [workClaim] });
    mockVetIssue.mockResolvedValue({
      issue: { repo: 'owner/repo', number: 5, title: 'Fix bug', url: TEST_ISSUE_URL, labels: [] },
      recommendation: 'approve' as const,
      reasonsToApprove: ['Active maintainers'],
      reasonsToSkip: [],
      projectHealth: {},
      vettingResult: {},
    });
    mockGetRepoScore.mockReturnValue(undefined);

    const result = await runVet({ issueUrl: TEST_ISSUE_URL });

    expect(result.recommendation).toBe('skip');
    expect(result.reasonsToSkip).toEqual([
      'Already being implemented: implementation claimed in session air/1200 (30 min, running)',
    ]);
    expect(result.workClaim).toEqual(workClaim);
    expect(result.reasonsToApprove).toEqual(['Active maintainers']);
    expect(mockRecordPickSnapshots).not.toHaveBeenCalled();
  });
});
