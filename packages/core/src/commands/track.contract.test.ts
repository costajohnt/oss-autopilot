/**
 * --json contract test for the `track` command (#965, #997).
 *
 * runTrack is a v2 informational lookup that fetches PR metadata from GitHub
 * and returns it. It does not mutate state. The golden pins the TrackOutput
 * shape so the plugin and MCP server cannot silently drift apart from the CLI.
 *
 * Update on intentional shape changes with:
 *   npx vitest run -u src/commands/track.contract.test.ts
 */

import { describe, it, vi, beforeEach, expect } from 'vitest';

// vi.hoisted: the ci-analysis mock factory runs while `../core/index.js` is
// still loading, before a plain top-level `const` would be initialized.
const { mockPullsGet, mockGetCIStatus } = vi.hoisted(() => ({ mockPullsGet: vi.fn(), mockGetCIStatus: vi.fn() }));

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getOctokit: vi.fn(() => ({ pulls: { get: mockPullsGet } })),
    requireGitHubToken: vi.fn(() => 'ghp_fake_token'),
  };
});

// Only the network lookup is mocked; the categorization that fills
// `ciCategorization` is the real one (#2164).
vi.mock('../core/ci-analysis.js', async () => {
  const actual = await vi.importActual<typeof import('../core/ci-analysis.js')>('../core/ci-analysis.js');
  return { ...actual, getCIStatus: mockGetCIStatus };
});

import { runTrack } from './track.js';

const TEST_PR_URL = 'https://github.com/owner/repo/pull/42';

describe('track --json contract', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('output matches the golden shape', async () => {
    mockPullsGet.mockResolvedValue({
      data: { title: 'Improve error handling in foo()', head: { sha: 'f'.repeat(40) } },
    });
    mockGetCIStatus.mockResolvedValue({
      status: 'failing',
      failingCheckNames: ['test (ubuntu)'],
      failingChecks: [{ name: 'test (ubuntu)', conclusion: 'failure' }],
    });

    const result = await runTrack({ prUrl: TEST_PR_URL });
    await expect(JSON.stringify(result, null, 2)).toMatchFileSnapshot('./__golden__/track.json');
  });
});
