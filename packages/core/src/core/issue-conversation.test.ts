/**
 * Tests for IssueConversationMonitor — comment detection, bot filtering,
 * acknowledgment filtering, issue exclusion, and edge cases
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockOctokitInstance: any;

// Default state config — reset in beforeEach and overridable per test
const defaultState = () => ({
  config: {
    githubUsername: 'testuser',
    excludeRepos: [] as string[],
    excludeOrgs: [] as string[],
    aiPolicyBlocklist: ['blocked/repo'],
  },
  activeIssues: [] as Array<{ repo: string; number: number; status: string }>,
});

let mockState = defaultState();

vi.mock('./github.js', () => ({
  getOctokit: vi.fn(() => mockOctokitInstance),
}));

vi.mock('./state.js', () => ({
  getStateManager: vi.fn(() => ({
    getState: () => mockState,
  })),
}));

// In-memory stand-in for HttpCache: exercises the real `cachedRequest` ETag
// logic (imported via importActual) without touching the filesystem. Reset
// in beforeEach so cache entries never leak between tests.
function makeMemoryCache() {
  const store = new Map<string, { etag: string; url: string; body: unknown; cachedAt: string }>();
  const inflight = new Map<string, Promise<unknown>>();
  return {
    get: (url: string) => store.get(url) ?? null,
    set: (url: string, etag: string, body: unknown) => {
      store.set(url, { etag, url, body, cachedAt: new Date().toISOString() });
    },
    getIfFresh: () => null,
    hasInflight: (url: string) => inflight.has(url),
    getInflight: (url: string) => inflight.get(url),
    setInflight: (url: string, promise: Promise<unknown>) => {
      inflight.set(url, promise);
      return () => inflight.delete(url);
    },
    store,
  };
}

let mockHttpCache = makeMemoryCache();

vi.mock('./http-cache.js', async () => {
  const actual = await vi.importActual<typeof import('./http-cache.js')>('./http-cache.js');
  return {
    ...actual,
    getHttpCache: vi.fn(() => mockHttpCache),
  };
});

const { IssueConversationMonitor } = await import('./issue-conversation.js');
const { isAcknowledgmentComment } = await import('./comment-utils.js');

// Helper to build a search result item
function makeSearchItem(overrides: Record<string, any> = {}) {
  return {
    html_url: 'https://github.com/owner/repo/issues/42',
    number: 42,
    title: 'Test issue',
    labels: [{ name: 'bug' }],
    pull_request: undefined,
    user: { login: 'someone-else' },
    ...overrides,
  };
}

// Helper to build a comment
function makeComment(author: string, body: string, created_at: string, author_association: string = 'NONE') {
  return {
    user: { login: author },
    body,
    created_at,
    author_association,
  };
}

describe('isAcknowledgmentComment', () => {
  it('should detect "thanks" as acknowledgment', () => {
    expect(isAcknowledgmentComment('Thanks for the PR!')).toBe(true);
  });

  it('should detect "LGTM" as acknowledgment', () => {
    expect(isAcknowledgmentComment('LGTM')).toBe(true);
  });

  it('should detect "will review" as acknowledgment', () => {
    expect(isAcknowledgmentComment('Will review this soon')).toBe(true);
  });

  it('should NOT treat questions as acknowledgments', () => {
    expect(isAcknowledgmentComment('Thanks, but can you add tests?')).toBe(false);
  });

  it('should NOT treat long comments as acknowledgments', () => {
    const longComment = 'Thanks! '.repeat(20); // > 100 chars
    expect(isAcknowledgmentComment(longComment)).toBe(false);
  });

  it('should return false for empty string', () => {
    expect(isAcknowledgmentComment('')).toBe(false);
  });

  it('should return false for non-acknowledgment comment', () => {
    expect(isAcknowledgmentComment('Please fix the lint errors')).toBe(false);
  });
});

describe('IssueConversationMonitor', () => {
  beforeEach(() => {
    mockState = defaultState();
    mockHttpCache = makeMemoryCache();
    mockOctokitInstance = {
      search: {
        issuesAndPullRequests: vi.fn().mockResolvedValue({
          data: { items: [], total_count: 0 },
        }),
      },
      issues: {
        listComments: vi.fn().mockResolvedValue({
          data: [],
        }),
      },
    };
  });

  describe('hasUserCommentSince (#1863)', () => {
    const issueUrl = 'https://github.com/owner/repo/issues/5';
    const since = '2026-06-02T00:00:00Z';

    it('asks GitHub for comments since the close and matches the user case-insensitively', async () => {
      mockOctokitInstance.issues.listComments.mockResolvedValue({
        data: [makeComment('TestUser', 'Closing this out', '2026-06-03T00:00:00Z')],
      });
      const monitor = new IssueConversationMonitor('token');
      await expect(monitor.hasUserCommentSince(issueUrl, since)).resolves.toBe(true);
      expect(mockOctokitInstance.issues.listComments).toHaveBeenCalledWith(
        expect.objectContaining({ owner: 'owner', repo: 'repo', issue_number: 5, since }),
      );
    });

    it('ignores comments by others and user comments edited after the close but created before it', async () => {
      mockOctokitInstance.issues.listComments.mockResolvedValue({
        data: [
          makeComment('maintainer', 'Any update?', '2026-06-03T00:00:00Z'),
          // GitHub's `since` keys on updated_at, so an older edited comment comes back.
          makeComment('testuser', 'I will take this', '2026-05-01T00:00:00Z'),
        ],
      });
      const monitor = new IssueConversationMonitor('token');
      await expect(monitor.hasUserCommentSince(issueUrl, since)).resolves.toBe(false);
    });

    it('ignores comments whose author was deleted (null user)', async () => {
      mockOctokitInstance.issues.listComments.mockResolvedValue({
        data: [
          { user: null, body: 'ghost comment', created_at: '2026-06-03T00:00:00Z', author_association: 'NONE' },
          { body: 'no user field at all', created_at: '2026-06-03T00:00:00Z', author_association: 'NONE' },
        ],
      });
      const monitor = new IssueConversationMonitor('token');
      await expect(monitor.hasUserCommentSince(issueUrl, since)).resolves.toBe(false);
    });

    it('rejects a non-issue URL and a missing username', async () => {
      const monitor = new IssueConversationMonitor('token');
      await expect(monitor.hasUserCommentSince('https://example.com/not-github', since)).rejects.toThrow(
        'Invalid issue URL',
      );
      mockState.config.githubUsername = '';
      await expect(monitor.hasUserCommentSince(issueUrl, since)).rejects.toThrow('No GitHub username');
    });
  });

  it('should detect maintainer response after user comment', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Is this still relevant?', '2026-02-01T10:00:00Z'),
        makeComment('maintainer', 'Yes, go for it!', '2026-02-02T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues, failures } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    expect(issues[0].lastResponseAuthor).toBe('maintainer');
    expect(issues[0].lastResponseBody).toContain('Yes, go for it!');
    expect(issues[0].userLastCommentBody).toBe('Is this still relevant?');
    if (issues[0].status === 'new_response') {
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(issues[0].isFromMaintainer).toBe(true);
    }
    expect(failures).toHaveLength(0);
  });

  it('truncates the user comment body to 200 chars with ... suffix', async () => {
    const longBody = 'a'.repeat(250);
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: { items: [makeSearchItem()], total_count: 1 },
    });
    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', longBody, '2026-02-01T10:00:00Z'),
        makeComment('maintainer', 'Sure!', '2026-02-02T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();
    expect(issues).toHaveLength(1);
    expect(issues[0].userLastCommentBody).toHaveLength(203);
    expect(issues[0].userLastCommentBody.endsWith('...')).toBe(true);
    expect(issues[0].userLastCommentBody.startsWith('a'.repeat(200))).toBe(true);
  });

  it('should set isFromMaintainer=true for OWNER association', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Can I work on this?', '2026-02-01T10:00:00Z'),
        makeComment('repo-owner', 'Sure, go ahead!', '2026-02-02T10:00:00Z', 'OWNER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    if (issues[0].status === 'new_response') {
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(issues[0].isFromMaintainer).toBe(true);
    }
  });

  it('should set isFromMaintainer=true for COLLABORATOR association', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Can I work on this?', '2026-02-01T10:00:00Z'),
        makeComment('collab-user', 'Yes, please!', '2026-02-02T10:00:00Z', 'COLLABORATOR'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    if (issues[0].status === 'new_response') {
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(issues[0].isFromMaintainer).toBe(true);
    }
  });

  it('should filter out CONTRIBUTOR comments that do not @mention the user (#343)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Working on this', '2026-02-01T10:00:00Z'),
        makeComment('another-contributor', 'I had the same issue!', '2026-02-02T10:00:00Z', 'CONTRIBUTOR'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    // Community "+1" from CONTRIBUTOR is filtered out → user is last commenter
    expect(issues[0].status).toBe('acknowledged');
  });

  it('should filter out NONE association comments that do not @mention the user (#343)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Working on this', '2026-02-01T10:00:00Z'),
        makeComment('random-user', 'Me too', '2026-02-02T10:00:00Z'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    // "Me too" from NONE is filtered out → user is last commenter
    expect(issues[0].status).toBe('acknowledged');
  });

  it('should filter out comments with missing author_association that do not @mention the user (#343)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Question', '2026-02-01T10:00:00Z'),
        { user: { login: 'someone' }, body: 'Reply', created_at: '2026-02-02T10:00:00Z' },
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    // No association, no @mention → filtered out; user is last relevant commenter
    expect(issues[0].status).toBe('acknowledged');
  });

  it('should surface non-maintainer comment that @mentions the user (#343)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Working on this', '2026-02-01T10:00:00Z'),
        makeComment('random-user', 'Hey @testuser, I found a workaround', '2026-02-02T10:00:00Z'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    if (issues[0].status === 'new_response') {
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(issues[0].isFromMaintainer).toBe(false);
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(issues[0].lastResponseAuthor).toBe('random-user');
    }
  });

  it('should handle case-insensitive @mention detection (#343)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Working on this', '2026-02-01T10:00:00Z'),
        makeComment('someone', 'FYI @TestUser this is related', '2026-02-02T10:00:00Z'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
  });

  it('does not read a mention of a longer username as one of the user (#2171)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: { items: [makeSearchItem()], total_count: 1 },
    });
    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Working on this', '2026-02-01T10:00:00Z'),
        makeComment('someone', 'Hey @testuser2 and @testuser-bot, any thoughts?', '2026-02-02T10:00:00Z'),
      ],
    });

    const { issues } = await new IssueConversationMonitor('fake-token').fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).not.toBe('new_response');
  });

  it('should ignore bot comments', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'I can work on this', '2026-02-01T10:00:00Z'),
        makeComment('stale[bot]', 'This issue has been automatically marked as stale.', '2026-02-05T10:00:00Z'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    // Bot comment should be ignored, so user is last commenter
    expect(issues[0].status).toBe('acknowledged');
  });

  it('should set waiting status when only acknowledgment responses exist', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'I would like to work on this', '2026-02-01T10:00:00Z'),
        makeComment('maintainer', 'Thanks!', '2026-02-02T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    // "Thanks!" is an acknowledgment — filtered from lastResponse, but maintainer (MEMBER)
    // is the last relevant non-bot commenter, so status is 'waiting' not 'new_response'
    expect(issues[0].status).toBe('waiting');
  });

  it('should filter out user-authored issues', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({ user: { login: 'testuser' } }), // authored by user
        ],
        total_count: 1,
      },
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(0);
  });

  it('no longer drops issues in activeIssues: a maintainer reply on a claimed issue surfaces even without the engaged set (#1862)', async () => {
    mockState = {
      ...defaultState(),
      activeIssues: [{ repo: 'owner/repo', number: 42, status: 'claimed' }],
    };
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: { items: [makeSearchItem()], total_count: 1 },
    });
    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'I will take this', '2026-02-01T10:00:00Z'),
        makeComment('maintainer', 'Go ahead', '2026-02-02T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
  });

  it('should handle empty comment threads', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({
            html_url: 'https://github.com/owner/repo/issues/99',
            number: 99,
          }),
        ],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [], // no comments
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    // No user comment found in timeline, analyzeIssueConversation returns null
    expect(issues).toHaveLength(0);
  });

  it('should use case-insensitive username matching', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('TestUser', 'Can I work on this?', '2026-02-01T10:00:00Z'), // Different case
        makeComment('maintainer', 'Sure, go ahead!', '2026-02-02T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
  });

  it('should filter out pull requests from search results', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({ pull_request: { url: 'https://api.github.com/...' } }), // is a PR
        ],
        total_count: 1,
      },
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(0);
  });

  it('should filter out blocklisted repos', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({
            html_url: 'https://github.com/blocked/repo/issues/1',
            number: 1,
          }),
        ],
        total_count: 1,
      },
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(0);
  });

  it('should set acknowledged status when user is the last commenter', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('other-person', 'Some context on this issue', '2026-01-30T10:00:00Z'),
        makeComment('testuser', 'I can work on this', '2026-02-01T10:00:00Z'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('acknowledged');
  });

  it('should truncate long response bodies to 200 chars', async () => {
    const longBody = 'A'.repeat(300);

    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Question', '2026-02-01T10:00:00Z'),
        makeComment('maintainer', longBody, '2026-02-02T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    if (issues[0].status === 'new_response') {
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(issues[0].lastResponseBody.length).toBeLessThanOrEqual(203); // 200 + "..."
    }
  });

  it('should sort results with new_response first', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({
            html_url: 'https://github.com/owner/repo/issues/1',
            number: 1,
            title: 'Waiting issue',
          }),
          makeSearchItem({
            html_url: 'https://github.com/owner/repo/issues/2',
            number: 2,
            title: 'Responded issue',
          }),
        ],
        total_count: 2,
      },
    });

    // First call for issue 1 (no response)
    // Second call for issue 2 (has response)
    let callCount = 0;
    mockOctokitInstance.issues.listComments.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // Issue 1: user commented, no response
        return Promise.resolve({
          data: [makeComment('testuser', 'I can help', '2026-02-01T10:00:00Z')],
        });
      }
      // Issue 2: user commented, maintainer responded
      return Promise.resolve({
        data: [
          makeComment('testuser', 'Can I work on this?', '2026-02-01T10:00:00Z'),
          makeComment('maintainer', 'Yes please!', '2026-02-02T10:00:00Z', 'MEMBER'),
        ],
      });
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(2);
    // new_response should come first
    expect(issues[0].status).toBe('new_response');
    expect(issues[0].number).toBe(2);
    expect(issues[1].status).toBe('acknowledged');
    expect(issues[1].number).toBe(1);
  });

  it('should include labels from the issue', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({
            labels: [{ name: 'bug' }, { name: 'help wanted' }],
          }),
        ],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'I can help', '2026-02-01T10:00:00Z'),
        makeComment('maintainer', 'Great, go ahead', '2026-02-02T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].labels).toEqual(['bug', 'help wanted']);
  });

  it('should throw when githubUsername is not configured', async () => {
    mockState = {
      ...defaultState(),
      config: {
        ...defaultState().config,
        githubUsername: '',
      },
    };

    const monitor = new IssueConversationMonitor('fake-token');
    await expect(monitor.fetchCommentedIssues()).rejects.toThrow('No GitHub username configured');
  });

  it('should continue processing when one issue analysis fails', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({ html_url: 'https://github.com/owner/repo/issues/1', number: 1 }),
          makeSearchItem({ html_url: 'https://github.com/owner/repo/issues/2', number: 2 }),
        ],
        total_count: 2,
      },
    });

    let callCount = 0;
    mockOctokitInstance.issues.listComments.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.reject(Object.assign(new Error('Internal Server Error'), { status: 500 }));
      }
      return Promise.resolve({
        data: [
          makeComment('testuser', 'Question', '2026-02-01T10:00:00Z'),
          makeComment('maintainer', 'Answer', '2026-02-02T10:00:00Z', 'MEMBER'),
        ],
      });
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues, failures } = await monitor.fetchCommentedIssues();

    // One failed, one succeeded
    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    expect(failures).toHaveLength(1);
    expect(failures[0].error).toContain('Internal Server Error');
  });

  it('should reject when a per-issue analysis hits a rate limit instead of degrading to fewer results (#1391)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          makeSearchItem({ html_url: 'https://github.com/owner/repo/issues/1', number: 1 }),
          makeSearchItem({ html_url: 'https://github.com/owner/repo/issues/2', number: 2 }),
        ],
        total_count: 2,
      },
    });

    mockOctokitInstance.issues.listComments.mockRejectedValue(
      Object.assign(new Error('API rate limit exceeded'), { status: 429 }),
    );

    const monitor = new IssueConversationMonitor('fake-token');
    await expect(monitor.fetchCommentedIssues()).rejects.toThrow('API rate limit exceeded');
  });

  it('should reject when a per-issue analysis hits an auth error (401) (#1391)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: { items: [makeSearchItem()], total_count: 1 },
    });

    mockOctokitInstance.issues.listComments.mockRejectedValue(
      Object.assign(new Error('Bad credentials'), { status: 401 }),
    );

    const monitor = new IssueConversationMonitor('fake-token');
    await expect(monitor.fetchCommentedIssues()).rejects.toThrow('Bad credentials');
  });

  it('should filter out excludeRepos', async () => {
    mockState = {
      ...defaultState(),
      config: {
        ...defaultState().config,
        excludeRepos: ['excluded/repo'],
        aiPolicyBlocklist: [],
      },
    };

    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem({ html_url: 'https://github.com/excluded/repo/issues/1', number: 1 })],
        total_count: 1,
      },
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(0);
  });

  it('should match excludeRepos case-insensitively, like every other excludeRepos check (#1951)', async () => {
    mockState = {
      ...defaultState(),
      config: {
        ...defaultState().config,
        excludeRepos: ['Excluded/Repo'],
        aiPolicyBlocklist: [],
      },
    };

    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem({ html_url: 'https://github.com/excluded/repo/issues/1', number: 1 })],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        { user: { login: 'testuser' }, body: 'I can help', created_at: '2026-02-01T10:00:00Z' },
        {
          user: { login: 'maintainer' },
          body: 'Go ahead',
          created_at: '2026-02-02T10:00:00Z',
          author_association: 'MEMBER',
        },
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    // GitHub owner and repo names are case-insensitive: 'Excluded/Repo' excludes 'excluded/repo'
    expect(issues).toHaveLength(0);
  });

  it('should filter out excludeOrgs', async () => {
    mockState = {
      ...defaultState(),
      config: {
        ...defaultState().config,
        excludeOrgs: ['excludedorg'],
        aiPolicyBlocklist: [],
      },
    };

    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem({ html_url: 'https://github.com/ExcludedOrg/some-repo/issues/5', number: 5 })],
        total_count: 1,
      },
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    // Case-insensitive: 'ExcludedOrg' should match 'excludedorg'
    expect(issues).toHaveLength(0);
  });

  it('should filter out issues in user-owned repos', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [
          // Repo owned by testuser — someone else opened the issue
          makeSearchItem({
            html_url: 'https://github.com/testuser/my-project/issues/10',
            number: 10,
            user: { login: 'contributor' },
          }),
        ],
        total_count: 1,
      },
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(0);
  });

  it('should return empty failures array on success', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: { items: [], total_count: 0 },
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues, failures } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(0);
    expect(failures).toHaveLength(0);
  });

  it('should propagate search API failure as thrown error', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockRejectedValue(new Error('API rate limit exceeded'));

    const monitor = new IssueConversationMonitor('fake-token');
    await expect(monitor.fetchCommentedIssues()).rejects.toThrow('API rate limit exceeded');
  });

  it('should skip comments from deleted accounts (null user.login)', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'I can work on this', '2026-02-01T10:00:00Z'),
        { user: null, body: 'Ghost comment from deleted account', created_at: '2026-02-02T10:00:00Z' },
        makeComment('maintainer', 'Sure, assigned!', '2026-02-03T10:00:00Z', 'MEMBER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    // The deleted account comment is skipped; maintainer response is detected
    expect(issues[0].lastResponseAuthor).toBe('maintainer');
  });

  it('should use the latest response when multiple exist and track maintainer status of the last responder', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [
        makeComment('testuser', 'Can I work on this?', '2026-02-01T10:00:00Z'),
        makeComment('maintainerA', 'Let me check...', '2026-02-02T10:00:00Z', 'MEMBER'),
        makeComment('maintainerB', 'Yes, go ahead and submit a PR', '2026-02-03T10:00:00Z', 'OWNER'),
      ],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(1);
    expect(issues[0].status).toBe('new_response');
    // "Last wins" — maintainerB's response (latest) should be the one surfaced
    expect(issues[0].lastResponseAuthor).toBe('maintainerB');
    expect(issues[0].lastResponseBody).toContain('go ahead and submit a PR');
    if (issues[0].status === 'new_response') {
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(issues[0].isFromMaintainer).toBe(true);
    }
  });

  it('should record null analysis results in failures array', async () => {
    mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
      data: {
        items: [makeSearchItem()],
        total_count: 1,
      },
    });

    // Empty comment thread — analyzeIssueConversation returns null
    mockOctokitInstance.issues.listComments.mockResolvedValue({
      data: [],
    });

    const monitor = new IssueConversationMonitor('fake-token');
    const { issues, failures } = await monitor.fetchCommentedIssues();

    expect(issues).toHaveLength(0);
    expect(failures).toHaveLength(1);
    expect(failures[0].issueUrl).toBe('https://github.com/owner/repo/issues/42');
    expect(failures[0].error).toContain('No user comment found');
  });

  describe('ETag caching for comment fetches', () => {
    it('caches comments on first fetch and reuses them on a 304 without re-parsing stale headers', async () => {
      mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
        data: { items: [makeSearchItem()], total_count: 1 },
      });

      const comments = [
        makeComment('testuser', 'Can I work on this?', '2026-02-01T10:00:00Z'),
        makeComment('maintainer', 'Sure, go ahead!', '2026-02-02T10:00:00Z', 'MEMBER'),
      ];

      mockOctokitInstance.issues.listComments.mockImplementation(
        async (params: { headers?: Record<string, string> }) => {
          if (params.headers?.['if-none-match']) {
            const err = new Error('Not Modified') as Error & { status: number };
            err.status = 304;
            throw err;
          }
          return { data: comments, headers: { etag: 'W/"abc123"' } };
        },
      );

      const monitor = new IssueConversationMonitor('fake-token');

      const first = await monitor.fetchCommentedIssues();
      expect(first.issues).toHaveLength(1);
      expect(first.issues[0].lastResponseAuthor).toBe('maintainer');
      expect(mockHttpCache.store.size).toBe(1);

      const second = await monitor.fetchCommentedIssues();
      expect(second.issues).toHaveLength(1);
      expect(second.issues[0].lastResponseAuthor).toBe('maintainer');

      const calls = mockOctokitInstance.issues.listComments.mock.calls;
      expect(calls).toHaveLength(2);
      expect(calls[0][0].headers).toEqual({});
      expect(calls[1][0].headers).toEqual({ 'if-none-match': 'W/"abc123"' });
    });

    it('caches each page separately so a >100-comment issue gets conditional-request savings on every page', async () => {
      mockOctokitInstance.search.issuesAndPullRequests.mockResolvedValue({
        data: { items: [makeSearchItem()], total_count: 1 },
      });

      // A full first page (100 items) forces paginateAllDetailed to fetch a second page.
      const page1Comments = Array.from({ length: 100 }, (_, i) =>
        makeComment(`commenter${i}`, `filler comment ${i}`, `2026-01-01T00:00:${String(i).padStart(2, '0')}Z`),
      );
      const page2Comments = [
        makeComment('testuser', 'Can I work on this?', '2026-02-01T10:00:00Z'),
        makeComment('maintainer', 'Sure, go ahead!', '2026-02-02T10:00:00Z', 'MEMBER'),
      ];

      mockOctokitInstance.issues.listComments.mockImplementation(
        async (params: { page: number; headers?: Record<string, string> }) => {
          if (params.headers?.['if-none-match']) {
            const err = new Error('Not Modified') as Error & { status: number };
            err.status = 304;
            throw err;
          }
          if (params.page === 1) return { data: page1Comments, headers: { etag: 'W/"page1"' } };
          return { data: page2Comments, headers: { etag: 'W/"page2"' } };
        },
      );

      const monitor = new IssueConversationMonitor('fake-token');
      const first = await monitor.fetchCommentedIssues();
      expect(first.issues).toHaveLength(1);
      expect(first.issues[0].lastResponseAuthor).toBe('maintainer');

      // Each page is keyed by its own URL, so both get their own cache entry.
      expect(mockHttpCache.store.size).toBe(2);
      const urls = [...mockHttpCache.store.keys()];
      expect(urls.some((u) => u.includes('page=1'))).toBe(true);
      expect(urls.some((u) => u.includes('page=2'))).toBe(true);

      const second = await monitor.fetchCommentedIssues();
      expect(second.issues).toHaveLength(1);
      expect(second.issues[0].lastResponseAuthor).toBe('maintainer');

      const calls = mockOctokitInstance.issues.listComments.mock.calls;
      expect(calls).toHaveLength(4);
      expect(calls[2][0].headers).toEqual({ 'if-none-match': 'W/"page1"' });
      expect(calls[3][0].headers).toEqual({ 'if-none-match': 'W/"page2"' });
    });
  });
});
