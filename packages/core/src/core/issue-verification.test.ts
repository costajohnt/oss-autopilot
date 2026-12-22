/**
 * Tests for deterministic issue verification (#1353, #1354).
 */

import { describe, it, expect, vi } from 'vitest';
import {
  classifyIssueAvailability,
  fetchIssueVerification,
  verifyIssuesBatch,
  MAX_VERIFY_CONCURRENCY,
  type VerifiedLinkedPR,
} from './issue-verification.js';
import type { Octokit } from '@octokit/rest';

const USER = 'octocat';

function pr(overrides: Partial<VerifiedLinkedPR>): VerifiedLinkedPR {
  return {
    number: 1,
    url: 'https://github.com/foo/bar/pull/1',
    title: 'a pr',
    state: 'open',
    isDraft: false,
    author: 'someone-else',
    isOwn: false,
    linkType: 'cross-referenced',
    updatedAt: '2026-06-01T00:00:00Z',
    ...overrides,
  };
}

function classify(overrides: Partial<Parameters<typeof classifyIssueAvailability>[0]>) {
  return classifyIssueAvailability({
    state: 'open',
    stateReason: null,
    assignees: [],
    linkedPRs: [],
    userLogin: USER,
    ...overrides,
  });
}

describe('classifyIssueAvailability', () => {
  it('closed (completed) short-circuits everything else', () => {
    const result = classify({
      state: 'closed',
      stateReason: 'completed',
      linkedPRs: [pr({ linkType: 'closing', isOwn: true, author: USER })],
    });
    expect(result.verdict).toBe('closed');
    expect(result.verdictReason).toMatch(/mark it done/);
  });

  it('closed (not_planned) recommends permanent drop', () => {
    const result = classify({ state: 'closed', stateReason: 'not_planned' });
    expect(result.verdict).toBe('closed');
    expect(result.verdictReason).toMatch(/not planned.*permanently/);
  });

  it("the user's own open closing PR wins over a competitor's (#1354)", () => {
    const result = classify({
      linkedPRs: [
        pr({ linkType: 'closing', state: 'open', author: 'rival', isOwn: false }),
        pr({
          linkType: 'closing',
          state: 'open',
          author: 'OctoCat',
          isOwn: true,
          url: 'https://github.com/foo/bar/pull/9',
        }),
      ],
    });
    expect(result.verdict).toBe('own-open-pr');
    expect(result.verdictReason).toContain('pull/9');
  });

  it("someone else's open closing PR is taken", () => {
    const result = classify({
      linkedPRs: [pr({ linkType: 'closing', state: 'open', author: 'rival' })],
    });
    expect(result.verdict).toBe('taken');
    expect(result.verdictReason).toContain('rival');
  });

  it('an open cross-referenced PR is NOT taken — at-risk only (#1353)', () => {
    const result = classify({
      linkedPRs: [pr({ linkType: 'cross-referenced', state: 'open' })],
    });
    expect(result.verdict).toBe('at-risk');
    expect(result.verdictReason).toMatch(/mention only, not a claim/);
  });

  it('assignment to another user is taken', () => {
    const result = classify({ assignees: ['rival'] });
    expect(result.verdict).toBe('taken');
    expect(result.verdictReason).toContain('rival');
  });

  it('assignment to the user themself is not taken, and the reason says so', () => {
    const result = classify({ assignees: ['OctoCat'] });
    expect(result.verdict).toBe('available');
    expect(result.verdictReason).toMatch(/assigned to you/);
  });

  it('own open closing PR wins over assignment to someone else', () => {
    const result = classify({
      assignees: ['rival'],
      linkedPRs: [pr({ linkType: 'closing', state: 'open', author: USER, isOwn: true })],
    });
    expect(result.verdict).toBe('own-open-pr');
  });

  it('a reopened OPEN issue is available — never infer closed from stateReason', () => {
    const result = classify({ state: 'open', stateReason: 'reopened' });
    expect(result.verdict).toBe('available');
  });

  it("a rival's DRAFT closing PR still counts as taken (a draft is still a claim)", () => {
    const result = classify({
      linkedPRs: [pr({ linkType: 'closing', state: 'open', isDraft: true, author: 'rival' })],
    });
    expect(result.verdict).toBe('taken');
  });

  it('a merged closing PR on a still-open issue is at-risk', () => {
    const result = classify({
      linkedPRs: [pr({ linkType: 'closing', state: 'merged' })],
    });
    expect(result.verdict).toBe('at-risk');
    expect(result.verdictReason).toMatch(/merged.*awaiting issue close/);
  });

  it('closed and merged cross-referenced PRs do not affect availability', () => {
    const result = classify({
      linkedPRs: [
        pr({ linkType: 'cross-referenced', state: 'closed' }),
        pr({ linkType: 'cross-referenced', state: 'merged' }),
        pr({ linkType: 'closing', state: 'closed' }),
      ],
    });
    expect(result.verdict).toBe('available');
  });

  it('a ghost-authored open closing PR is taken (cannot be proven own)', () => {
    const result = classify({
      linkedPRs: [pr({ linkType: 'closing', state: 'open', author: null, isOwn: false })],
    });
    expect(result.verdict).toBe('taken');
    expect(result.verdictReason).toContain('unknown author');
  });

  it('clean open issue is available', () => {
    const result = classify({});
    expect(result.verdict).toBe('available');
  });
});

/** A PR node as both connections return it; `closes` fills `closingIssuesReferences`. */
function prNode(number: number, closes: Array<{ number: number; repo: string }> = [], login = 'rival') {
  return {
    number,
    url: `https://github.com/foo/bar/pull/${number}`,
    title: `pr ${number}`,
    state: 'OPEN',
    isDraft: false,
    updatedAt: null,
    author: { login },
    closingIssuesReferences: {
      nodes: closes.map((ref) => ({ number: ref.number, repository: { nameWithOwner: ref.repo } })),
    },
  };
}

describe('fetchIssueVerification', () => {
  const ISSUE_NUMBER = 42;

  function graphqlResponse(issueOverrides: Record<string, unknown> = {}, viewerLogin = USER) {
    return {
      viewer: { login: viewerLogin },
      repository: {
        issue: {
          number: ISSUE_NUMBER,
          title: 'Fix the thing',
          url: `https://github.com/foo/bar/issues/${ISSUE_NUMBER}`,
          state: 'OPEN',
          stateReason: null,
          closedAt: null,
          assignees: { nodes: [] },
          timelineItems: { nodes: [] },
          ...issueOverrides,
        },
      },
    };
  }

  function fakeOctokit(response: unknown): Octokit {
    return { graphql: vi.fn().mockResolvedValue(response) } as unknown as Octokit;
  }

  const params = { owner: 'foo', repo: 'bar', number: ISSUE_NUMBER };

  it('classifies a closing reference to this issue in this repo as closing', async () => {
    const octokit = fakeOctokit(
      graphqlResponse({
        timelineItems: {
          nodes: [
            {
              source: {
                number: 7,
                url: 'https://github.com/foo/bar/pull/7',
                title: 'fixes it',
                state: 'OPEN',
                isDraft: false,
                updatedAt: '2026-06-01T00:00:00Z',
                author: { login: 'rival' },
                closingIssuesReferences: {
                  nodes: [{ number: ISSUE_NUMBER, repository: { nameWithOwner: 'Foo/Bar' } }],
                },
              },
            },
          ],
        },
      }),
    );

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs).toHaveLength(1);
    expect(result.linkedPRs[0].linkType).toBe('closing');
    expect(result.verdict).toBe('taken');
  });

  it('a closing reference to the same number in a DIFFERENT repo is only a mention', async () => {
    const octokit = fakeOctokit(
      graphqlResponse({
        timelineItems: {
          nodes: [
            {
              source: {
                number: 7,
                url: 'https://github.com/other/repo/pull/7',
                title: 'broader work',
                state: 'OPEN',
                isDraft: false,
                updatedAt: null,
                author: { login: 'rival' },
                closingIssuesReferences: {
                  nodes: [{ number: ISSUE_NUMBER, repository: { nameWithOwner: 'other/repo' } }],
                },
              },
            },
          ],
        },
      }),
    );

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs[0].linkType).toBe('cross-referenced');
    expect(result.verdict).toBe('at-risk');
  });

  it('a PR that closes another issue of the same repo is only a mention (#2187)', async () => {
    const source = prNode(7, [{ number: ISSUE_NUMBER + 1, repo: 'foo/bar' }]);
    const octokit = fakeOctokit(graphqlResponse({ timelineItems: { nodes: [{ source }] } }));

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs[0].linkType).toBe('cross-referenced');
    expect(result.verdict).toBe('at-risk');
  });

  it('sees a PR linked from the sidebar, which has no cross-reference event (#2166)', async () => {
    const octokit = fakeOctokit(graphqlResponse({ closedByPullRequestsReferences: { nodes: [null, prNode(7)] } }));

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs).toEqual([
      expect.objectContaining({ number: 7, linkType: 'closing', state: 'open', author: 'rival', isOwn: false }),
    ]);
    expect(result.verdict).toBe('taken');
    const query = vi.mocked(octokit.graphql).mock.calls[0][0] as unknown as string;
    expect(query).toContain('closedByPullRequestsReferences(first: 100, after: $closingAfter, includeClosedPrs: true)');
  });

  it('lists a PR once, as closing, when only the closing list says it closes the issue (#2166)', async () => {
    const octokit = fakeOctokit(
      graphqlResponse({
        closedByPullRequestsReferences: { nodes: [prNode(7)] },
        timelineItems: { nodes: [{ source: prNode(7) }, { source: prNode(8) }] },
      }),
    );

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs.map((pr) => [pr.number, pr.linkType])).toEqual([
      [7, 'closing'],
      [8, 'cross-referenced'],
    ]);
  });

  it('pages the closing list on its own cursor, after the timeline is done (#2166)', async () => {
    const page1 = graphqlResponse({
      closedByPullRequestsReferences: { pageInfo: { hasNextPage: true, endCursor: 'CLOSING-1' }, nodes: [] },
      timelineItems: { pageInfo: { hasNextPage: false, endCursor: 'TIMELINE-1' }, nodes: [] },
    });
    const page2 = graphqlResponse({
      closedByPullRequestsReferences: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [prNode(7)] },
      timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    });
    const graphql = vi.fn().mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);

    const result = await fetchIssueVerification({ graphql } as unknown as Octokit, params);
    expect(graphql.mock.calls[1][1]).toMatchObject({ after: 'TIMELINE-1', closingAfter: 'CLOSING-1' });
    expect(result.verdict).toBe('taken');
  });

  it.each([
    ['rival', 'taken'],
    [USER, 'own-open-pr'],
  ])("under a renamed repo's old name, an open closing PR by %s is still %s (#2166)", async (login, verdict) => {
    const source = prNode(7, [{ number: ISSUE_NUMBER, repo: 'new-org/bar' }], login);
    const octokit = fakeOctokit(
      graphqlResponse({
        url: `https://github.com/new-org/bar/issues/${ISSUE_NUMBER}`,
        timelineItems: { nodes: [{ source }] },
      }),
    );

    const result = await fetchIssueVerification(octokit, params);
    expect(result).toMatchObject({ verdict, owner: 'new-org', repo: 'bar' });
  });

  it.each([
    [{ __typename: 'Bot', login: 'renovate' }, true],
    [{ __typename: 'User', login: 'ci[bot]' }, true],
    [{ __typename: 'User', login: 'renovate' }, false],
    [null, false],
  ])('issue author %j: authorIsBot %s (#2187)', async (author, isBot) => {
    const result = await fetchIssueVerification(fakeOctokit(graphqlResponse({ author })), params);
    expect(result.authorIsBot).toBe(isBot);
  });

  it('rethrows a GraphQL error that carries an empty error list (#2187)', async () => {
    const gqlError = Object.assign(new Error('something else broke'), { errors: [] });
    const octokit = { graphql: vi.fn().mockRejectedValue(gqlError) } as unknown as Octokit;
    await expect(fetchIssueVerification(octokit, params)).rejects.toThrow('something else broke');
  });

  it('detects the authenticated user as PR owner case-insensitively', async () => {
    const octokit = fakeOctokit(
      graphqlResponse(
        {
          timelineItems: {
            nodes: [
              {
                source: {
                  number: 8,
                  url: 'https://github.com/foo/bar/pull/8',
                  title: 'my fix',
                  state: 'OPEN',
                  isDraft: true,
                  updatedAt: null,
                  author: { login: 'OctoCat' },
                  closingIssuesReferences: {
                    nodes: [{ number: ISSUE_NUMBER, repository: { nameWithOwner: 'foo/bar' } }],
                  },
                },
              },
            ],
          },
        },
        'octocat',
      ),
    );

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs[0].isOwn).toBe(true);
    expect(result.verdict).toBe('own-open-pr');
    expect(result.userLogin).toBe('octocat');
  });

  it('dedupes the same PR appearing in multiple timeline events', async () => {
    const event = {
      source: {
        number: 7,
        url: 'https://github.com/foo/bar/pull/7',
        title: 'fixes it',
        state: 'MERGED',
        isDraft: false,
        updatedAt: null,
        author: { login: 'rival' },
        closingIssuesReferences: { nodes: [] },
      },
    };
    const octokit = fakeOctokit(graphqlResponse({ timelineItems: { nodes: [event, event] } }));

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs).toHaveLength(1);
    expect(result.linkedPRs[0].state).toBe('merged');
  });

  it('skips non-PR cross-reference sources (issues come back without state)', async () => {
    const octokit = fakeOctokit(
      graphqlResponse({
        timelineItems: { nodes: [{ source: {} }, { source: null }, null] },
      }),
    );

    const result = await fetchIssueVerification(octokit, params);
    expect(result.linkedPRs).toEqual([]);
    expect(result.verdict).toBe('available');
  });

  it('maps closed state, stateReason, closedAt, and assignees', async () => {
    const octokit = fakeOctokit(
      graphqlResponse({
        state: 'CLOSED',
        stateReason: 'NOT_PLANNED',
        closedAt: '2026-06-04T00:00:00Z',
        assignees: { nodes: [{ login: 'a' }, null, { login: 'b' }] },
      }),
    );

    const result = await fetchIssueVerification(octokit, params);
    expect(result.state).toBe('closed');
    expect(result.stateReason).toBe('not_planned');
    expect(result.closedAt).toBe('2026-06-04T00:00:00Z');
    expect(result.assignees).toEqual(['a', 'b']);
    expect(result.verdict).toBe('closed');
  });

  it('throws ValidationError when the issue does not exist', async () => {
    const octokit = fakeOctokit({ viewer: { login: USER }, repository: { issue: null } });
    await expect(fetchIssueVerification(octokit, params)).rejects.toMatchObject({
      name: 'ValidationError',
      message: expect.stringContaining('foo/bar#42'),
    });
  });

  it('paginates the timeline until hasNextPage is false and merges all pages', async () => {
    const mkEvent = (n: number, closing: boolean) => ({
      source: {
        number: n,
        url: `https://github.com/foo/bar/pull/${n}`,
        title: `pr ${n}`,
        state: 'OPEN',
        isDraft: false,
        updatedAt: null,
        author: { login: 'rival' },
        closingIssuesReferences: {
          nodes: closing ? [{ number: ISSUE_NUMBER, repository: { nameWithOwner: 'foo/bar' } }] : [],
        },
      },
    });
    const page1 = graphqlResponse({
      timelineItems: {
        pageInfo: { hasNextPage: true, endCursor: 'CURSOR-1' },
        nodes: [mkEvent(1, false)],
      },
    });
    const page2 = graphqlResponse({
      timelineItems: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [mkEvent(2, true)], // the claiming PR arrives on the LAST page
      },
    });
    const graphql = vi.fn().mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);
    const octokit = { graphql } as unknown as Octokit;

    const result = await fetchIssueVerification(octokit, params);

    expect(graphql).toHaveBeenCalledTimes(2);
    expect(graphql.mock.calls[0][1]).toMatchObject({ after: null });
    expect(graphql.mock.calls[1][1]).toMatchObject({ after: 'CURSOR-1' });
    expect(result.linkedPRs).toHaveLength(2);
    expect(result.verdict).toBe('taken');
  });

  it('fails loudly instead of verifying on a truncated timeline', async () => {
    const endlessPage = graphqlResponse({
      timelineItems: { pageInfo: { hasNextPage: true, endCursor: 'NEXT' }, nodes: [] },
    });
    const octokit = { graphql: vi.fn().mockResolvedValue(endlessPage) } as unknown as Octokit;
    await expect(fetchIssueVerification(octokit, params)).rejects.toThrow(/truncated timeline/);
  });

  it('does not convert a nested NOT_FOUND (deleted cross-referenced repo) into "issue not found"', async () => {
    const gqlError = Object.assign(new Error('nested not found'), {
      errors: [{ type: 'NOT_FOUND', path: ['repository', 'issue', 'timelineItems', 'nodes', 3, 'source'] }],
    });
    const octokit = { graphql: vi.fn().mockRejectedValue(gqlError) } as unknown as Octokit;
    await expect(fetchIssueVerification(octokit, params)).rejects.toThrow('nested not found');
  });

  it('converts an all-NOT_FOUND GraphQL error into ValidationError', async () => {
    const gqlError = Object.assign(new Error('Could not resolve to an Issue with the number of 42.'), {
      errors: [
        {
          type: 'NOT_FOUND',
          path: ['repository', 'issue'],
          message: 'Could not resolve to an Issue with the number of 42.',
        },
      ],
    });
    const octokit = { graphql: vi.fn().mockRejectedValue(gqlError) } as unknown as Octokit;
    await expect(fetchIssueVerification(octokit, params)).rejects.toMatchObject({
      name: 'ValidationError',
      message: expect.stringContaining('foo/bar#42'),
    });
  });

  it('does not convert mixed or non-NOT_FOUND GraphQL errors', async () => {
    const gqlError = Object.assign(new Error('partial failure'), {
      errors: [{ type: 'NOT_FOUND' }, { type: 'RATE_LIMITED' }],
    });
    const octokit = { graphql: vi.fn().mockRejectedValue(gqlError) } as unknown as Octokit;
    await expect(fetchIssueVerification(octokit, params)).rejects.toThrow('partial failure');
  });

  it('propagates GraphQL errors instead of degrading', async () => {
    const boom = new Error('API rate limit exceeded');
    const octokit = { graphql: vi.fn().mockRejectedValue(boom) } as unknown as Octokit;
    await expect(fetchIssueVerification(octokit, params)).rejects.toThrow(/rate limit/);
  });
});

describe('verifyIssuesBatch', () => {
  /** Single-page GraphQL response for an issue keyed by its number. */
  function issueResponse(
    number: number,
    overrides: { state?: 'OPEN' | 'CLOSED'; stateReason?: string | null; assignees?: string[] } = {},
  ) {
    return {
      viewer: { login: USER },
      repository: {
        issue: {
          number,
          title: `issue ${number}`,
          url: `https://github.com/foo/bar/issues/${number}`,
          state: overrides.state ?? 'OPEN',
          stateReason: overrides.stateReason ?? null,
          closedAt: null,
          assignees: { nodes: (overrides.assignees ?? []).map((login) => ({ login })) },
          timelineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
        },
      },
    };
  }

  const item = (number: number) => ({ owner: 'foo', repo: 'bar', number });

  it('returns an empty array for no items without touching the API', async () => {
    const graphql = vi.fn();
    const octokit = { graphql } as unknown as Octokit;

    const results = await verifyIssuesBatch(octokit, []);

    expect(results).toEqual([]);
    expect(graphql).not.toHaveBeenCalled();
  });

  it('verifies each item and aligns results with the input order', async () => {
    const byNumber: Record<number, unknown> = {
      1: issueResponse(1), // open, unassigned -> available
      2: issueResponse(2, { state: 'CLOSED', stateReason: 'COMPLETED' }), // closed
      3: issueResponse(3, { assignees: ['rival'] }), // taken
    };
    const graphql = vi.fn(async (_q: string, vars: { number: number }) => byNumber[vars.number]);
    const octokit = { graphql } as unknown as Octokit;

    const results = await verifyIssuesBatch(octokit, [item(1), item(2), item(3)], { concurrency: 3 });

    expect(results).toHaveLength(3);
    expect(results.map((r) => r.params.number)).toEqual([1, 2, 3]);
    expect(results[0].verification?.verdict).toBe('available');
    expect(results[1].verification?.verdict).toBe('closed');
    expect(results[2].verification?.verdict).toBe('taken');
    expect(results.every((r) => r.error === undefined)).toBe(true);
  });

  it('isolates per-item failures without aborting the batch', async () => {
    const graphql = vi.fn(async (_q: string, vars: { number: number }) => {
      if (vars.number === 2) throw new Error('boom on 2');
      return issueResponse(vars.number);
    });
    const octokit = { graphql } as unknown as Octokit;

    const results = await verifyIssuesBatch(octokit, [item(1), item(2), item(3)], { concurrency: 3 });

    expect(results[0].verification?.verdict).toBe('available');
    expect(results[0].error).toBeUndefined();
    expect(results[1].verification).toBeUndefined();
    expect(results[1].error).toBeInstanceOf(Error);
    expect((results[1].error as Error).message).toBe('boom on 2');
    expect(results[2].verification?.verdict).toBe('available');
  });

  it('surfaces a NOT_FOUND as that item’s error, leaving siblings intact', async () => {
    const gqlError = Object.assign(new Error('Could not resolve to an Issue'), {
      errors: [{ type: 'NOT_FOUND', path: ['repository', 'issue'] }],
    });
    const graphql = vi.fn(async (_q: string, vars: { number: number }) => {
      if (vars.number === 9) throw gqlError;
      return issueResponse(vars.number);
    });
    const octokit = { graphql } as unknown as Octokit;

    const results = await verifyIssuesBatch(octokit, [item(9), item(1)], { concurrency: 2 });

    expect(results[0].error).toMatchObject({ name: 'ValidationError' });
    expect(results[1].verification?.verdict).toBe('available');
  });

  it('never runs more than MAX_VERIFY_CONCURRENCY in flight, even when more is requested', async () => {
    let active = 0;
    let maxActive = 0;
    const graphql = vi.fn(async (_q: string, vars: { number: number }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return issueResponse(vars.number);
    });
    const octokit = { graphql } as unknown as Octokit;

    const items = Array.from({ length: 12 }, (_, i) => item(i + 1));
    const results = await verifyIssuesBatch(octokit, items, { concurrency: 100 });

    expect(results).toHaveLength(12);
    expect(maxActive).toBe(MAX_VERIFY_CONCURRENCY);
  });

  it('floors a zero/negative concurrency request at a single worker', async () => {
    let active = 0;
    let maxActive = 0;
    const graphql = vi.fn(async (_q: string, vars: { number: number }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return issueResponse(vars.number);
    });
    const octokit = { graphql } as unknown as Octokit;

    const results = await verifyIssuesBatch(octokit, [item(1), item(2), item(3)], { concurrency: 0 });

    expect(results).toHaveLength(3);
    expect(maxActive).toBe(1);
  });

  it('treats a non-finite concurrency request as the default cap', async () => {
    let active = 0;
    let maxActive = 0;
    const graphql = vi.fn(async (_q: string, vars: { number: number }) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 3));
      active--;
      return issueResponse(vars.number);
    });
    const octokit = { graphql } as unknown as Octokit;

    const items = Array.from({ length: 8 }, (_, i) => item(i + 1));
    const results = await verifyIssuesBatch(octokit, items, { concurrency: Number.NaN });

    expect(results).toHaveLength(8);
    // NaN is not finite -> falls back to MAX_VERIFY_CONCURRENCY rather than
    // collapsing to zero/one workers.
    expect(maxActive).toBe(MAX_VERIFY_CONCURRENCY);
  });
});
