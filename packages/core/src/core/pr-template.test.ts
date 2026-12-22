import { describe, it, expect, vi } from 'vitest';
import type { Octokit } from '@octokit/rest';
import { decodeBase64, fetchPRTemplate } from './pr-template.js';

type Node = { filename: string | null; body: string | null };

/** An Octokit whose only method is `graphql`: a path probe would throw. */
function octokitWith(graphql: ReturnType<typeof vi.fn>): Octokit {
  return { graphql } as unknown as Octokit;
}

function withTemplates(nodes: Node[]): Octokit {
  return octokitWith(vi.fn().mockResolvedValue({ repository: { pullRequestTemplates: nodes } }));
}

const fetchFrom = (octokit: Octokit) => fetchPRTemplate(octokit, 'owner', 'repo');

describe('fetchPRTemplate (#2133)', () => {
  it('asks GitHub for the repo templates by owner and name', async () => {
    const graphql = vi.fn().mockResolvedValue({ repository: { pullRequestTemplates: [] } });
    await fetchFrom(octokitWith(graphql));
    expect(graphql).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('pullRequestTemplates'), {
      owner: 'owner',
      repo: 'repo',
    });
  });

  it('does not take the only template as the default when it has another name', async () => {
    const result = await fetchFrom(withTemplates([{ filename: 'feature.md', body: 'feature' }]));
    expect(result).toEqual({
      template: null,
      source: null,
      templates: [{ source: 'feature.md', template: 'feature' }],
    });
  });

  it.each(['PULL_REQUEST_TEMPLATE.md', 'pull_request_template', 'docs/PULL_REQUEST_TEMPLATE.txt'])(
    'returns the only template under any casing or extension of the default name: %s',
    async (filename) => {
      const result = await fetchFrom(withTemplates([{ filename, body: '## Summary\n' }]));
      expect(result).toEqual({
        template: '## Summary\n',
        source: filename,
        templates: [{ source: filename, template: '## Summary\n' }],
      });
    },
  );

  it('among several, takes the one GitHub fills a new PR with', async () => {
    const result = await fetchFrom(
      withTemplates([
        { filename: 'bug_fix.md', body: 'bug' },
        { filename: 'not_a_pull_request_template.md', body: 'other' },
        { filename: 'Pull_Request_Template.md', body: 'default' },
      ]),
    );
    expect(result).toMatchObject({ template: 'default', source: 'Pull_Request_Template.md' });
    expect(result.templates).toHaveLength(3);
  });

  it('with several and no default, picks none and lists them all', async () => {
    const result = await fetchFrom(
      withTemplates([
        { filename: 'bug.md', body: 'bug' },
        { filename: 'feature.md', body: 'feature' },
      ]),
    );
    expect(result).toMatchObject({ template: null, source: null });
    expect(result.templates.map((t) => t.source)).toEqual(['bug.md', 'feature.md']);
    expect(result.error).toBeUndefined();
  });

  it.each([
    ['an empty list', []],
    [
      'templates with no text',
      [
        { filename: 'PULL_REQUEST_TEMPLATE.md', body: ' \n' },
        { filename: 'a.md', body: null },
      ],
    ],
  ])('reports no template, and no error, for %s', async (_label, nodes) => {
    expect(await fetchFrom(withTemplates(nodes))).toEqual({ template: null, source: null, templates: [] });
  });

  it('names a template GitHub returns without a file name', async () => {
    const result = await fetchFrom(withTemplates([{ filename: null, body: 'x' }]));
    expect(result.source).toBe('PULL_REQUEST_TEMPLATE');
  });

  it.each([
    ['a failed read', vi.fn().mockRejectedValue(new Error('Server Error')), 'Server Error'],
    ['a missing repository', vi.fn().mockResolvedValue({ repository: null }), 'no template list'],
    ['a missing list', vi.fn().mockResolvedValue({ repository: { pullRequestTemplates: null } }), 'no template list'],
  ])('says %s failed instead of reporting no template', async (_label, graphql, error) => {
    expect(await fetchFrom(octokitWith(graphql))).toMatchObject({
      error: expect.stringContaining(error),
      template: null,
      templates: [],
    });
  });

  it.each([
    ['a 429', { status: 429 }],
    ['a 401', { status: 401 }],
    ['a GraphQL rate limit, which has no status', { errors: [{ type: 'RATE_LIMITED' }] }],
  ])('propagates %s', async (_label, fields) => {
    const graphql = vi.fn().mockRejectedValue(Object.assign(new Error('stop'), fields));
    await expect(fetchFrom(octokitWith(graphql))).rejects.toThrow('stop');
  });
});

describe('fetchPRTemplate with a token GitHub refuses the field to (#2133)', () => {
  const refusal = new Error(
    "Your token has not been granted the required scopes to execute this query. The 'body' field requires one of the following scopes: ['repo']",
  );

  /** GitHub's payload for a template at `path`: `url` names owner/repo even when `holder` has the file. */
  function octokitWithProfile(path: string | null, getContent = vi.fn(), holder = 'owner/repo') {
    const url = `https://api.github.com/repos/owner/repo/contents/${path}`;
    const file = { url, html_url: `https://github.com/${holder}/blob/main/${path}` };
    const files = { pull_request_template: path === null ? null : file };
    const repos = { getContent, getCommunityProfileMetrics: vi.fn().mockResolvedValue({ data: { files } }) };
    return { repos, graphql: vi.fn().mockRejectedValue(refusal) } as unknown as Octokit;
  }

  it('reads the template the community profile names from the repo that holds it, and says there may be others', async () => {
    const getContent = vi.fn().mockResolvedValue({ data: { type: 'file', content: 'aMOpbGxv' } });
    const path = 'docs/PULL_REQUEST_TEMPLATE.md';
    const result = await fetchFrom(octokitWithProfile(path, getContent, 'owner/.github'));
    expect(getContent).toHaveBeenCalledExactlyOnceWith({
      owner: 'owner',
      repo: '.github',
      path: 'docs/PULL_REQUEST_TEMPLATE.md',
    });
    expect(result).toMatchObject({ template: 'héllo', source: 'docs/PULL_REQUEST_TEMPLATE.md' });
    expect(result.templates).toHaveLength(1);
    expect(result.error).toContain('there may be others');
  });

  it('reports a file the profile names but GitHub does not have, instead of "no template" (#2224)', async () => {
    const getContent = vi.fn().mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    const result = await fetchFrom(octokitWithProfile('PULL_REQUEST_TEMPLATE.md', getContent, 'owner/.github'));
    expect(result.error).toContain('owner/.github/PULL_REQUEST_TEMPLATE.md, which was not found');
  });

  it('says it could not look everywhere when the profile names none', async () => {
    expect(await fetchFrom(octokitWithProfile(null))).toMatchObject({
      template: null,
      error: expect.stringContaining('lacks the repo scope'),
    });
  });

  it.each([
    ['reports', 500, 'Server Error'],
    ['treats as unknown', 404, 'lacks the repo scope'],
  ])('%s a profile read that fails with %i', async (_label, status, error) => {
    const octokit = octokitWithProfile(null);
    vi.mocked(octokit.repos.getCommunityProfileMetrics).mockRejectedValue(
      Object.assign(new Error('Server Error'), { status }),
    );
    const result = await fetchFrom(octokit);
    expect(result.error).toContain(error);
  });

  it('propagates a rate limit from the profile read', async () => {
    const octokit = octokitWithProfile(null);
    vi.mocked(octokit.repos.getCommunityProfileMetrics).mockRejectedValue(
      Object.assign(new Error('slow down'), { status: 429 }),
    );
    await expect(fetchFrom(octokit)).rejects.toThrow('slow down');
  });
});

describe('decodeBase64', () => {
  it('decodes UTF-8 text', () => {
    expect(decodeBase64('aMOpbGxv')).toBe('héllo');
  });
});
