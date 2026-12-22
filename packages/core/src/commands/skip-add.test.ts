import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

vi.mock('../core/index.js', () => ({
  getStateManager: vi.fn(),
}));

import { getStateManager } from '../core/index.js';
import { ValidationError } from '../core/errors.js';
import { runSkipAdd } from './skip-add.js';

const mockGetStateManager = vi.mocked(getStateManager);

function stateManagerWithPath(skippedIssuesPath: string | undefined) {
  return {
    getState: () => ({ config: { skippedIssuesPath } }),
  } as unknown as ReturnType<typeof getStateManager>;
}

describe('runSkipAdd', () => {
  let tmpDir: string;
  let skipFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skip-add-'));
    skipFile = path.join(tmpDir, 'skipped-issues.md');
    vi.clearAllMocks();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('creates the file with the standard header when it does not exist', () => {
    const result = runSkipAdd({
      issueUrl: 'https://github.com/foo/bar/issues/1',
      skipFilePath: skipFile,
      now: new Date('2026-04-19T12:00:00Z'),
    });

    const contents = fs.readFileSync(skipFile, 'utf8');
    expect(contents).toContain('# Skipped Issues — permanent');
    expect(contents).toContain('# Format: YYYY-MM-DD URL');
    expect(contents).toContain('2026-04-19 https://github.com/foo/bar/issues/1');
    expect(result).toEqual({
      added: true,
      alreadyPresent: false,
      url: 'https://github.com/foo/bar/issues/1',
      path: skipFile,
      date: '2026-04-19',
    });
  });

  it('appends to an existing file without duplicating the header', () => {
    fs.writeFileSync(
      skipFile,
      '# Skipped Issues — permanent\n# Format: YYYY-MM-DD URL\n\n2026-04-15 https://github.com/owner/repo/issues/99\n',
    );

    runSkipAdd({
      issueUrl: 'https://github.com/foo/bar/issues/1',
      skipFilePath: skipFile,
      now: new Date('2026-04-19T00:00:00Z'),
    });

    const contents = fs.readFileSync(skipFile, 'utf8');
    const headerOccurrences = contents.split('# Skipped Issues').length - 1;
    expect(headerOccurrences).toBe(1);
    expect(contents).toContain('2026-04-15 https://github.com/owner/repo/issues/99');
    expect(contents).toContain('2026-04-19 https://github.com/foo/bar/issues/1');
  });

  it('is a no-op when the URL is already present (idempotent)', () => {
    fs.writeFileSync(
      skipFile,
      '# Skipped Issues — permanent\n# Format: YYYY-MM-DD URL\n\n2026-04-15 https://github.com/foo/bar/issues/1\n',
    );
    const before = fs.readFileSync(skipFile, 'utf8');

    const result = runSkipAdd({
      issueUrl: 'https://github.com/foo/bar/issues/1',
      skipFilePath: skipFile,
      now: new Date('2026-04-19T00:00:00Z'),
    });

    const after = fs.readFileSync(skipFile, 'utf8');
    expect(after).toBe(before);
    expect(result).toEqual({
      added: false,
      alreadyPresent: true,
      url: 'https://github.com/foo/bar/issues/1',
      path: skipFile,
    });
  });

  it('accepts PR URLs (matches skip-file-parser semantics)', () => {
    const result = runSkipAdd({
      issueUrl: 'https://github.com/foo/bar/pull/42',
      skipFilePath: skipFile,
      now: new Date('2026-04-19T00:00:00Z'),
    });

    expect(result.added).toBe(true);
    const contents = fs.readFileSync(skipFile, 'utf8');
    expect(contents).toContain('2026-04-19 https://github.com/foo/bar/pull/42');
  });

  it('stores the canonical URL, without query, fragment or trailing path (#2184)', () => {
    const now = new Date('2026-04-19T00:00:00Z');
    for (const suffix of ['?x=1', '#issuecomment-5', '/']) {
      const url = `https://github.com/O/R/issues/9${suffix}`;
      expect(runSkipAdd({ issueUrl: url, skipFilePath: skipFile, now }).url).toBe('https://github.com/O/R/issues/9');
    }
    const entries = fs.readFileSync(skipFile, 'utf8').split('\n').slice(3);
    expect(entries).toEqual(['2026-04-19 https://github.com/O/R/issues/9', '']);
  });

  it('sees an entry stored with a query by an earlier version (#2184)', () => {
    const line = '2026-04-15 https://github.com/O/R/issues/9?x=1\n';
    fs.writeFileSync(skipFile, line);
    const result = runSkipAdd({ issueUrl: 'https://github.com/O/R/issues/9?x=2', skipFilePath: skipFile });
    expect(result).toMatchObject({ added: false, alreadyPresent: true });
    expect(fs.readFileSync(skipFile, 'utf8')).toBe(line);
  });

  it('adds the URL when only another letter case is listed, since scout matches exactly', () => {
    fs.writeFileSync(skipFile, '2026-04-15 https://github.com/o/r/issues/9\n');
    const result = runSkipAdd({ issueUrl: 'https://github.com/O/R/issues/9', skipFilePath: skipFile });
    expect(result).toMatchObject({ added: true, alreadyPresent: false });
  });

  it('starts a new line when the file has no final newline', () => {
    fs.writeFileSync(skipFile, '2026-04-15 https://github.com/o/r/issues/9');
    const now = new Date('2026-04-19T00:00:00Z');
    runSkipAdd({ issueUrl: 'https://github.com/o/r/issues/10', skipFilePath: skipFile, now });
    expect(fs.readFileSync(skipFile, 'utf8')).toBe(
      '2026-04-15 https://github.com/o/r/issues/9\n2026-04-19 https://github.com/o/r/issues/10\n',
    );
  });

  it.each(['bad', 'https://github.com/a b/c/issues/1', 'https://github.com/a/b/issues/1\n2026-01-01 x'])(
    'rejects %j as a validation error (#2184)',
    (issueUrl) => {
      expect(() => runSkipAdd({ issueUrl, skipFilePath: skipFile })).toThrow(
        expect.objectContaining({ code: 'VALIDATION_ERROR' }),
      );
      expect(fs.existsSync(skipFile)).toBe(false);
    },
  );

  it('rejects non-GitHub URLs', () => {
    expect(() =>
      runSkipAdd({
        issueUrl: 'https://gitlab.com/foo/bar/issues/1',
        skipFilePath: skipFile,
      }),
    ).toThrow(/Invalid GitHub issue or PR URL/);
    expect(fs.existsSync(skipFile)).toBe(false);
  });

  it('rejects malformed URLs (missing issue number)', () => {
    expect(() =>
      runSkipAdd({
        issueUrl: 'https://github.com/foo/bar/issues/',
        skipFilePath: skipFile,
      }),
    ).toThrow(ValidationError);
  });

  it('falls back to config.skippedIssuesPath when skipFilePath is omitted', () => {
    mockGetStateManager.mockReturnValue(stateManagerWithPath(skipFile));

    const result = runSkipAdd({
      issueUrl: 'https://github.com/foo/bar/issues/7',
      now: new Date('2026-04-19T00:00:00Z'),
    });

    expect(result.added).toBe(true);
    expect(result.path).toBe(skipFile);
    const contents = fs.readFileSync(skipFile, 'utf8');
    expect(contents).toContain('2026-04-19 https://github.com/foo/bar/issues/7');
  });

  it('throws when no path can be resolved', () => {
    mockGetStateManager.mockReturnValue(stateManagerWithPath(undefined));

    expect(() => runSkipAdd({ issueUrl: 'https://github.com/foo/bar/issues/1' })).toThrow(
      /No skipped-issues path configured/,
    );
  });

  it('uses UTC for the date (not local time)', () => {
    runSkipAdd({
      issueUrl: 'https://github.com/foo/bar/issues/1',
      skipFilePath: skipFile,
      // 23:30 UTC on Apr 19 is already Apr 19 UTC — cross-check with a
      // TZ-sensitive moment: 01:30 UTC on Apr 20 would be Apr 19 in PDT.
      now: new Date('2026-04-20T01:30:00Z'),
    });

    const contents = fs.readFileSync(skipFile, 'utf8');
    expect(contents).toContain('2026-04-20 https://github.com/foo/bar/issues/1');
    expect(contents).not.toContain('2026-04-19 https://github.com/foo/bar/issues/1');
  });
});
