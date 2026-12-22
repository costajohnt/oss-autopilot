/**
 * Tests for skip-file-parser (#989)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
  };
});

vi.mock('../core/logger.js', () => ({
  warn: vi.fn(),
}));

import * as fs from 'node:fs';
import { warn } from '../core/logger.js';
import { parseSkippedIssuesContent, loadSkippedIssues, loadSkippedIssuesDetailed } from './skip-file-parser.js';

const mockExistsSync = vi.mocked(fs.existsSync);
const mockReadFileSync = vi.mocked(fs.readFileSync);
const mockWarn = vi.mocked(warn);

describe('parseSkippedIssuesContent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return [] for an empty file', () => {
    expect(parseSkippedIssuesContent('')).toEqual([]);
  });

  it('should return [] for a comment-only file', () => {
    const content = `# Skipped Issues — auto-culled after 90 days
# Format: YYYY-MM-DD URL

`;
    expect(parseSkippedIssuesContent(content)).toEqual([]);
  });

  it('should parse valid date + URL entries into SkippedIssue[]', () => {
    const content = `# Skipped Issues — auto-culled after 90 days
# Format: YYYY-MM-DD URL

2026-04-15 https://github.com/owncast/owncast/issues/4883
2026-04-19 https://github.com/super-productivity/super-productivity/issues/7271
`;
    const result = parseSkippedIssuesContent(content);

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      url: 'https://github.com/owncast/owncast/issues/4883',
      repo: 'owncast/owncast',
      number: 4883,
      title: '',
      skippedAt: '2026-04-15T00:00:00.000Z',
      permanent: true,
    });
    expect(result[1]).toEqual({
      url: 'https://github.com/super-productivity/super-productivity/issues/7271',
      repo: 'super-productivity/super-productivity',
      number: 7271,
      title: '',
      skippedAt: '2026-04-19T00:00:00.000Z',
      permanent: true,
    });
  });

  it('should skip malformed lines, warn, and preserve surrounding valid entries', () => {
    const content = `# header
2026-04-15 https://github.com/owncast/owncast/issues/4883
not-a-valid-line
2026-13-99 https://github.com/owner/repo/issues/1
2026-04-19 not-a-url
2026-04-20 https://github.com/good/repo/issues/99
`;
    const result = parseSkippedIssuesContent(content);

    expect(result).toHaveLength(2);
    expect(result[0].url).toBe('https://github.com/owncast/owncast/issues/4883');
    expect(result[1].url).toBe('https://github.com/good/repo/issues/99');
    // At least one warning per malformed line
    expect(mockWarn).toHaveBeenCalled();
    const warnCalls = mockWarn.mock.calls.length;
    expect(warnCalls).toBeGreaterThanOrEqual(3);
  });

  it('should parse entries with a trailing "# reason" comment (dedup must not break on reasons)', () => {
    // Regression for the silent dedup failure: the writers (the /oss-search
    // workflow and manual triage) append "date url  # reason" because the
    // reason is useful for humans. The parser must treat the trailing comment
    // as a comment, not reject the whole line as malformed.
    const content = `2026-06-19 https://github.com/sindresorhus/eslint-plugin-unicorn/issues/3374  # 3/10 self-fix-race risk
2026-06-19 https://github.com/elastic/eui/issues/9734  # skip: grade F docs tweak
`;
    const result = parseSkippedIssuesContent(content);

    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({
      url: 'https://github.com/sindresorhus/eslint-plugin-unicorn/issues/3374',
      repo: 'sindresorhus/eslint-plugin-unicorn',
      number: 3374,
      title: '',
      skippedAt: '2026-06-19T00:00:00.000Z',
      permanent: true,
    });
    expect(result[1].url).toBe('https://github.com/elastic/eui/issues/9734');
    // A well-formed entry with a comment must not warn.
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('should accept a URL fragment and return the canonical URL (#2184)', () => {
    // A "#fragment" inside the URL has no preceding whitespace, so it is part
    // of the URL token and must NOT be treated as a comment delimiter. Scout
    // filters by exact URL, so the fragment must not reach it.
    const content = `2026-06-19 https://github.com/owner/repo/issues/42#issuecomment-99  # has both fragment and comment
`;
    const result = parseSkippedIssuesContent(content);

    expect(result).toHaveLength(1);
    expect(result[0].url).toBe('https://github.com/owner/repo/issues/42');
    expect(result[0].repo).toBe('owner/repo');
    expect(result[0].number).toBe(42);
  });

  it('should handle PR URLs as well as issue URLs', () => {
    const content = `2026-04-15 https://github.com/owner/repo/pull/42
`;
    const result = parseSkippedIssuesContent(content);

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      url: 'https://github.com/owner/repo/pull/42',
      repo: 'owner/repo',
      number: 42,
      title: '',
      skippedAt: '2026-04-15T00:00:00.000Z',
      permanent: true,
    });
  });

  it('should reject invalid calendar dates that JS would silently normalize', () => {
    // Date.parse('2026-02-30T00:00:00.000Z') silently rolls over to Mar 2.
    // Without a round-trip guard this entry would be stored under the wrong
    // date and scout's 90-day cull would fire against a shifted value.
    const content = `2026-02-30 https://github.com/owner/repo/issues/1
2026-02-29 https://github.com/owner/repo/issues/2
2026-04-15 https://github.com/good/repo/issues/99
`;
    const result = parseSkippedIssuesContent(content);

    expect(result).toHaveLength(1);
    expect(result[0].url).toBe('https://github.com/good/repo/issues/99');
    // Both invalid calendar dates must trigger a warning that includes the
    // normalized date so the user can find and fix them.
    const warnMessages = mockWarn.mock.calls.map((call) => call[1]);
    expect(warnMessages.some((m: unknown) => typeof m === 'string' && m.includes('2026-02-30'))).toBe(true);
    expect(warnMessages.some((m: unknown) => typeof m === 'string' && m.includes('2026-02-29'))).toBe(true);
  });

  it('should include 1-based line numbers in warnings', () => {
    const content = `# header
2026-04-15 https://github.com/good/repo/issues/1
not-a-valid-line
2026-04-16 https://github.com/good/repo/issues/2
`;
    parseSkippedIssuesContent(content);

    // The malformed line is line 3 (header is 1, first valid is 2).
    const warnMessages = mockWarn.mock.calls.map((call) => call[1]);
    expect(warnMessages.some((m: unknown) => typeof m === 'string' && m.includes('Line 3'))).toBe(true);
  });

  it('should tolerate blank lines between entries', () => {
    const content = `
2026-04-15 https://github.com/owner/repo/issues/1

2026-04-16 https://github.com/owner/repo/issues/2

`;
    const result = parseSkippedIssuesContent(content);
    expect(result).toHaveLength(2);
  });
});

describe('loadSkippedIssues', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('should return [] when no path is configured', () => {
    const result = loadSkippedIssues(undefined);
    expect(result).toEqual([]);
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });

  it('should return [] when the path is an empty string', () => {
    const result = loadSkippedIssues('');
    expect(result).toEqual([]);
  });

  it('should return [] when the file does not exist', () => {
    mockExistsSync.mockReturnValue(false);
    const result = loadSkippedIssues('/does/not/exist.md');
    expect(result).toEqual([]);
    expect(mockReadFileSync).not.toHaveBeenCalled();
  });

  it('should read and parse the file when it exists', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(`# header
2026-04-15 https://github.com/owncast/owncast/issues/4883
`);

    const result = loadSkippedIssues('/real/path.md');

    expect(result).toHaveLength(1);
    expect(result[0].url).toBe('https://github.com/owncast/owncast/issues/4883');
    expect(mockReadFileSync).toHaveBeenCalledWith('/real/path.md', 'utf8');
  });

  it('should return [] and warn if reading the file throws', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => {
      throw new Error('EACCES');
    });

    const result = loadSkippedIssues('/restricted/path.md');
    expect(result).toEqual([]);
    expect(mockWarn).toHaveBeenCalled();
  });
});

describe('loadSkippedIssuesDetailed', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should set readError when the file exists but reading it throws (#1448)', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockImplementation(() => {
      throw new Error('EACCES');
    });

    const result = loadSkippedIssuesDetailed('/restricted/path.md');

    expect(result.issues).toEqual([]);
    expect(result.readError).toContain('EACCES');
    expect(mockWarn).toHaveBeenCalled();
  });

  it('should NOT set readError when the path is unset or the file does not exist', () => {
    expect(loadSkippedIssuesDetailed(undefined).readError).toBeUndefined();

    mockExistsSync.mockReturnValue(false);
    expect(loadSkippedIssuesDetailed('/missing/path.md').readError).toBeUndefined();
  });

  it('should return parsed issues without readError on a successful read', () => {
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue('2026-04-15 https://github.com/owncast/owncast/issues/4883\n');

    const result = loadSkippedIssuesDetailed('/real/path.md');

    expect(result.readError).toBeUndefined();
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].url).toBe('https://github.com/owncast/owncast/issues/4883');
  });

  it('flags notFound (not readError) and warns with a resolved path when a configured file is missing (#1528)', () => {
    mockExistsSync.mockReturnValue(false);

    const result = loadSkippedIssuesDetailed('/missing/path.md');

    expect(result.issues).toEqual([]);
    expect(result.readError).toBeUndefined();
    expect(result.notFound).toBe(true);
    expect(result.resolvedPath).toBe('/missing/path.md');
    // A configured-but-missing skip list must be loud, not silent.
    expect(mockWarn).toHaveBeenCalled();
  });

  it('resolves a relative configured path to absolute for the lookup (#1528)', () => {
    mockExistsSync.mockReturnValue(false);

    const result = loadSkippedIssuesDetailed('open-source/skipped-issues.md');

    expect(result.notFound).toBe(true);
    expect(result.resolvedPath?.startsWith('/')).toBe(true);
    expect(result.resolvedPath?.endsWith('open-source/skipped-issues.md')).toBe(true);
  });

  it('does not flag notFound or warn when no path is configured', () => {
    const result = loadSkippedIssuesDetailed(undefined);
    expect(result.notFound).toBeUndefined();
    expect(mockWarn).not.toHaveBeenCalled();
  });
});
