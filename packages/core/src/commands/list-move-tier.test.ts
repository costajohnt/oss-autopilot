/**
 * Tests for list-move-tier (#1107).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { moveIssueToTier, runListMoveTier } from './list-move-tier.js';
import { runMarkIssueListItemDone } from './list-mark-done.js';
import { setMachinePath } from '../core/local-config.js';

const URL_A = 'https://github.com/foo/bar/issues/1';
const URL_B = 'https://github.com/foo/bar/issues/2';
const URL_C = 'https://github.com/baz/qux/issues/42';

describe('moveIssueToTier (pure transform)', () => {
  it('moves an entry from Pursue to Skip and preserves sub-bullets', () => {
    const content = [
      '# My List',
      '',
      '## Pursue',
      '',
      `- [Issue A](${URL_A})`,
      '  - **Score 8/10**',
      '  - Quick start: do X',
      `- [Issue B](${URL_B})`,
      '',
      '## Skip',
      '',
      `- [Existing](${URL_C})`,
      '',
    ].join('\n');

    const result = moveIssueToTier(content, URL_A, 'skip');

    expect(result.moved).toBe(true);
    expect(result.fromTier).toBe('Pursue');
    expect(result.count).toBe(1);

    // The sub-bullets should travel with the issue line
    expect(result.content).toContain(`- [Issue A](${URL_A})\n  - **Score 8/10**\n  - Quick start: do X`);

    // It should land under "## Skip" before the existing entry
    const skipIdx = result.content.indexOf('## Skip');
    const newEntryIdx = result.content.indexOf(`[Issue A](${URL_A})`);
    const existingIdx = result.content.indexOf(`[Existing](${URL_C})`);
    expect(skipIdx).toBeLessThan(newEntryIdx);
    expect(newEntryIdx).toBeLessThan(existingIdx);

    // Pursue should no longer contain Issue A
    const pursueSection = result.content.slice(result.content.indexOf('## Pursue'), result.content.indexOf('## Skip'));
    expect(pursueSection).not.toContain(URL_A);
    expect(pursueSection).toContain(URL_B);
  });

  it('returns moved=false when the issue URL is not found', () => {
    const content = '## Pursue\n\n- nothing here\n';
    const result = moveIssueToTier(content, URL_A, 'maybe');
    expect(result.moved).toBe(false);
    expect(result.count).toBe(0);
    expect(result.reason).toMatch(/not found/);
    expect(result.content).toBe(content);
  });

  it('is idempotent — already in target tier is a no-op', () => {
    const content = ['## Pursue', '', `- [A](${URL_A})`, ''].join('\n');
    const result = moveIssueToTier(content, URL_A, 'pursue');
    expect(result.moved).toBe(false);
    expect(result.fromTier).toBe('Pursue');
    expect(result.reason).toMatch(/already/);
    expect(result.content).toBe(content);
  });

  it('moves multiple matches when the same URL appears more than once', () => {
    const content = [
      '## Pursue',
      '',
      `- [A first](${URL_A})`,
      '',
      '## Maybe',
      '',
      `- [A duplicate](${URL_A})`,
      '',
    ].join('\n');

    const result = moveIssueToTier(content, URL_A, 'skip');

    expect(result.moved).toBe(true);
    expect(result.count).toBe(2);
    // Both Pursue and Maybe should be empty of A
    const pursueSection = result.content.slice(result.content.indexOf('## Pursue'), result.content.indexOf('## Maybe'));
    const maybeSection = result.content.slice(result.content.indexOf('## Maybe'), result.content.indexOf('## Skip'));
    expect(pursueSection).not.toContain(URL_A);
    expect(maybeSection).not.toContain(URL_A);
    // Both copies should now be in Skip — count occurrences via split (avoids
    // building a RegExp from a literal URL string).
    const skipSection = result.content.slice(result.content.indexOf('## Skip'));
    expect(skipSection.split(URL_A).length - 1).toBe(2);
  });

  it('creates the target tier section when missing', () => {
    const content = ['# Index', '', '## Pursue', '', `- [A](${URL_A})`, ''].join('\n');
    const result = moveIssueToTier(content, URL_A, 'skip');
    expect(result.moved).toBe(true);
    expect(result.content).toContain('## Skip');
    expect(result.content).toContain(`[A](${URL_A})`);
  });

  it('preserves blank lines and prose between entries', () => {
    const content = [
      '## Pursue',
      '',
      '<!-- pursue notes -->',
      '',
      `- [A](${URL_A})`,
      '',
      `- [B](${URL_B})`,
      '',
      '## Skip',
      '',
    ].join('\n');

    const result = moveIssueToTier(content, URL_A, 'skip');
    expect(result.moved).toBe(true);
    // Pursue should still have its leading comment and Issue B
    expect(result.content).toContain('<!-- pursue notes -->');
    expect(result.content).toContain(`[B](${URL_B})`);
    // Issue A should be in Skip
    const skipSection = result.content.slice(result.content.indexOf('## Skip'));
    expect(skipSection).toContain(URL_A);
  });
});

describe('runListMoveTier (filesystem)', () => {
  let tmpDir: string;
  let listPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-move-tier-test-'));
    listPath = path.join(tmpDir, 'list.md');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('without --list-path (#1934: workflows never paste the stored path into shell text)', () => {
    afterEach(() => setMachinePath('issueListPath', ''));

    it('list-move-tier and list-mark-done use the configured issueListPath', async () => {
      fs.writeFileSync(listPath, ['## Pursue', '', `- [A](${URL_A})`, ''].join('\n'));
      setMachinePath('issueListPath', listPath);
      const moved = await runListMoveTier({ issueUrl: URL_A, tier: 'skip' });
      expect(moved.filePath).toBe(path.resolve(listPath));
      const done = await runMarkIssueListItemDone({
        issueUrl: URL_A,
        prUrl: 'https://github.com/foo/bar/pull/9',
        prStatus: 'merged',
      });
      expect(done.filePath).toBe(path.resolve(listPath));
    });

    it('fails clearly when no issue list is configured, without probing the current directory', async () => {
      setMachinePath('issueListPath', '');
      const cwd = process.cwd();
      // A list at a probed path in the current directory is never used here (#1933).
      fs.writeFileSync(path.join(tmpDir, 'issues.md'), ['## Pursue', '', `- [A](${URL_A})`, ''].join('\n'));
      process.chdir(tmpDir);
      try {
        await expect(runListMoveTier({ issueUrl: URL_A, tier: 'skip' })).rejects.toThrow(/No usable issue list/);
        await expect(
          runMarkIssueListItemDone({ issueUrl: URL_A, prUrl: 'https://github.com/foo/bar/pull/9', prStatus: 'merged' }),
        ).rejects.toThrow(/No usable issue list/);
      } finally {
        process.chdir(cwd);
      }
    });

    it('fails when the configured list is missing', async () => {
      setMachinePath('issueListPath', path.join(tmpDir, 'gone.md'));
      await expect(runListMoveTier({ issueUrl: URL_A, tier: 'skip' })).rejects.toThrow(/No usable issue list/);
    });

    it('an explicit list path wins over the configured one', async () => {
      const other = path.join(tmpDir, 'other.md');
      fs.writeFileSync(listPath, ['## Pursue', '', `- [A](${URL_A})`, ''].join('\n'));
      fs.writeFileSync(other, ['## Pursue', '', `- [A](${URL_A})`, ''].join('\n'));
      setMachinePath('issueListPath', listPath);
      const moved = await runListMoveTier({ issueUrl: URL_A, tier: 'skip', listPath: other });
      expect(moved.filePath).toBe(path.resolve(other));
      expect(fs.readFileSync(listPath, 'utf8')).not.toContain('## Skip');
    });
  });

  it('reads, moves, writes, and returns the resolved file path', async () => {
    fs.writeFileSync(listPath, ['## Pursue', '', `- [A](${URL_A})`, ''].join('\n'));
    const out = await runListMoveTier({ issueUrl: URL_A, tier: 'skip', listPath });
    expect(out.moved).toBe(true);
    expect(out.toTier).toBe('skip');
    expect(out.fromTier).toBe('Pursue');
    expect(out.filePath).toBe(path.resolve(listPath));
    expect(out.url).toBe(URL_A);
    expect(out.count).toBe(1);

    const after = fs.readFileSync(listPath, 'utf8');
    expect(after).toContain('## Skip');
    expect(after.indexOf('## Skip')).toBeLessThan(after.indexOf(URL_A));
  });

  it('throws when the file does not exist', async () => {
    await expect(runListMoveTier({ issueUrl: URL_A, tier: 'skip', listPath })).rejects.toThrow(/File not found/);
  });

  it('throws ValidationError and does not touch the file when the URL is not present (#1355)', async () => {
    const original = '## Pursue\n\n- [Other](https://github.com/x/y/issues/9)\n';
    fs.writeFileSync(listPath, original);
    const before = fs.statSync(listPath).mtimeMs;
    // small delay to allow mtime resolution
    await new Promise((resolve) => setTimeout(resolve, 10));
    const promise = runListMoveTier({ issueUrl: URL_A, tier: 'pursue', listPath });
    await expect(promise).rejects.toThrow(/not found in the list/);
    await expect(promise).rejects.toMatchObject({ name: 'ValidationError', code: 'VALIDATION_ERROR' });
    const after = fs.statSync(listPath).mtimeMs;
    expect(after).toBe(before); // no write happened
    expect(fs.readFileSync(listPath, 'utf8')).toBe(original);
  });

  it('still resolves (no error) when the entry is already in the target tier', async () => {
    const original = ['## Pursue', '', `- [A](${URL_A})`, ''].join('\n');
    fs.writeFileSync(listPath, original);
    const out = await runListMoveTier({ issueUrl: URL_A, tier: 'pursue', listPath });
    expect(out.moved).toBe(false);
    expect(out.count).toBe(1);
    expect(out.reason).toMatch(/already/);
    expect(fs.readFileSync(listPath, 'utf8')).toBe(original);
  });
});

describe('issue URL check', () => {
  let tmpDir: string;
  let listPath: string;
  const original = `## Pursue\n\n- [A](${URL_A})\n- [B](${URL_B})\n\n## Skip\n`;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-move-tier-input-'));
    listPath = path.join(tmpDir, 'list.md');
    fs.writeFileSync(listPath, original);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each(['', '- ', 'https://github.com/foo/bar', 'https://github.com/foo/bar/issues/'])(
    'rejects %j and leaves the file alone',
    async (issueUrl) => {
      await expect(runListMoveTier({ issueUrl, listPath, tier: 'skip' })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('Invalid GitHub issue or PR URL'),
      });
      expect(fs.readFileSync(listPath, 'utf8')).toBe(original);
    },
  );

  it('finds the entry by a URL with a comment fragment', async () => {
    const out = await runListMoveTier({ issueUrl: `${URL_A}#issuecomment-5`, tier: 'skip', listPath });
    expect(out).toMatchObject({ moved: true, count: 1, url: URL_A });
    expect(fs.readFileSync(listPath, 'utf8')).toBe(`## Pursue\n\n- [B](${URL_B})\n\n## Skip\n- [A](${URL_A})\n`);
  });
});

describe('URL matching precision (#1442)', () => {
  it('does not drag issues/10 along when moving issues/1', () => {
    const urlOne = 'https://github.com/foo/bar/issues/1';
    const urlTen = 'https://github.com/foo/bar/issues/10';
    const content = ['## Pursue', '', `- [Issue ten](${urlTen})`, `- [Issue one](${urlOne})`, '', '## Skip', ''].join(
      '\n',
    );

    const result = moveIssueToTier(content, urlOne, 'skip');

    expect(result.moved).toBe(true);
    expect(result.count).toBe(1);
    const pursueSection = result.content.slice(result.content.indexOf('## Pursue'), result.content.indexOf('## Skip'));
    expect(pursueSection).toContain(urlTen);
    expect(pursueSection).not.toContain(`[Issue one](${urlOne})`);
    const skipSection = result.content.slice(result.content.indexOf('## Skip'));
    expect(skipSection).toContain(`[Issue one](${urlOne})`);
    expect(skipSection).not.toContain(urlTen);
  });

  it('matches a bare URL at end of line', () => {
    const urlOne = 'https://github.com/foo/bar/issues/1';
    const content = ['## Pursue', '', `- ${urlOne}`, '', '## Skip', ''].join('\n');
    const result = moveIssueToTier(content, urlOne, 'skip');
    expect(result.moved).toBe(true);
    expect(result.count).toBe(1);
  });
});

describe('block and line-ending handling', () => {
  it('moves notes indented with one tab along with their entry (#2153)', () => {
    const content = `## Pursue\n\n- [B](${URL_B})\n- [A](${URL_A})\n\t- note one\n\t- note two\n\n## Skip\n\n`;
    expect(moveIssueToTier(content, URL_A, 'skip').content).toBe(
      `## Pursue\n\n- [B](${URL_B})\n\n## Skip\n\n- [A](${URL_A})\n\t- note one\n\t- note two\n`,
    );
  });

  it('writes a new tier heading with the CRLF endings of the file (#2179)', () => {
    const content = `## Pursue\r\n\r\n- [A](${URL_A})\r\n`;
    const moved = moveIssueToTier(content, URL_A, 'skip').content;
    expect(moved).toContain('## Skip\r\n');
    expect(moved.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
  });
});
