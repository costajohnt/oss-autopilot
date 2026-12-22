/**
 * Tests for list-mark-done (#1299).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { markIssueAsDone, runMarkIssueListItemDone } from './list-mark-done.js';

const ISSUE_A = 'https://github.com/foo/bar/issues/1';
const ISSUE_B = 'https://github.com/foo/bar/issues/2';
const ISSUE_C = 'https://github.com/baz/qux/issues/42';
const PR_A = 'https://github.com/foo/bar/pull/123';
const PR_C = 'https://github.com/baz/qux/pull/9';

describe('markIssueAsDone (pure transform)', () => {
  it('strikes the issue line, appends a Done sub-bullet, and strikes the heading when no other issues remain', () => {
    const content = [
      '# My List',
      '',
      '## Pursue',
      '',
      `### foo/bar (1.2k★) — A library`,
      `- [#1](${ISSUE_A}) — Test mic while "muted"`,
      '  - **Low complexity** — Help wanted, unassigned.',
      '',
    ].join('\n');

    const result = markIssueAsDone(content, {
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'CI passing',
    });

    expect(result.marked).toBe(true);
    expect(result.repoHeadingStruck).toBe(true);
    expect(result.remainingUnderRepo).toBe(0);

    expect(result.content).toContain(`### ~~foo/bar (1.2k★) — A library~~`);
    expect(result.content).toContain(`- ~~[#1](${ISSUE_A}) — Test mic while "muted"~~`);
    expect(result.content).toContain(`  - **Done** — PR [#123](${PR_A}) submitted, CI passing.`);
    // Original sub-bullet is preserved (we append, not replace).
    expect(result.content).toContain('  - **Low complexity** — Help wanted, unassigned.');
  });

  it('does not strike the heading when other issues under it are still open', () => {
    const content = [
      '## Pursue',
      '',
      `### foo/bar`,
      `- [#1](${ISSUE_A}) — first`,
      `- [#2](${ISSUE_B}) — second`,
      '',
    ].join('\n');

    const result = markIssueAsDone(content, {
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'merged',
    });

    expect(result.marked).toBe(true);
    expect(result.repoHeadingStruck).toBe(false);
    expect(result.remainingUnderRepo).toBe(1);

    expect(result.content).toContain(`### foo/bar`);
    expect(result.content).not.toContain(`### ~~foo/bar~~`);
    expect(result.content).toContain(`- ~~[#1](${ISSUE_A}) — first~~`);
    expect(result.content).toContain(`- [#2](${ISSUE_B}) — second`);
  });

  it('is idempotent — already-marked issues are a no-op', () => {
    const content = [
      `### foo/bar`,
      `- ~~[#1](${ISSUE_A}) — first~~`,
      `  - **Done** — PR [#10](https://github.com/foo/bar/pull/10) submitted, CI passing.`,
      `- [#2](${ISSUE_B}) — second`,
      '',
    ].join('\n');

    const result = markIssueAsDone(content, {
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'merged',
    });

    expect(result.marked).toBe(false);
    expect(result.reason).toMatch(/already/);
    expect(result.content).toBe(content);
    // remainingUnderRepo reflects current state.
    expect(result.remainingUnderRepo).toBe(1);
  });

  it('returns marked=false when the URL is not found', () => {
    const content = '## Pursue\n\n### foo/bar\n- [#9](https://github.com/foo/bar/issues/9) — other\n';
    const result = markIssueAsDone(content, {
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'merged',
    });
    expect(result.marked).toBe(false);
    expect(result.reason).toMatch(/not found/);
    expect(result.content).toBe(content);
  });

  it('strikes the second issue and the heading once the last open issue closes', () => {
    const content = [
      `### baz/qux`,
      `- ~~[#1](${ISSUE_A}) — old~~`,
      `  - **Done** — PR [#1](https://github.com/baz/qux/pull/1) submitted, merged.`,
      `- [#42](${ISSUE_C}) — last open`,
      '',
    ].join('\n');

    const result = markIssueAsDone(content, {
      issueUrl: ISSUE_C,
      prUrl: PR_C,
      prStatus: 'CI passing',
    });

    expect(result.marked).toBe(true);
    expect(result.repoHeadingStruck).toBe(true);
    expect(result.remainingUnderRepo).toBe(0);
    expect(result.content).toContain(`### ~~baz/qux~~`);
  });

  it('does not match a URL whose number is a prefix of another listed URL (substring guard)', () => {
    // `issues/1` is a substring of `issues/10`. Without the digit-boundary
    // guard, marking issue 1 would clobber whichever appears first.
    const URL_1 = 'https://github.com/foo/bar/issues/1';
    const URL_10 = 'https://github.com/foo/bar/issues/10';
    const content = [`### foo/bar`, `- [#10](${URL_10}) — ten`, `- [#1](${URL_1}) — one`, ''].join('\n');
    const result = markIssueAsDone(content, { issueUrl: URL_1, prUrl: PR_A, prStatus: 'merged' });
    expect(result.marked).toBe(true);
    // Issue 10 must remain untouched.
    expect(result.content).toContain(`- [#10](${URL_10}) — ten`);
    expect(result.content).toContain(`- ~~[#1](${URL_1}) — one~~`);
    // The Done sub-bullet should reference issue 1, not issue 10.
    expect(result.content).toContain(`- **Done** — PR [#123](${PR_A}) submitted, merged.`);
  });

  it('preserves the trailing newline shape of the source', () => {
    const withNewline = `### foo/bar\n- [#1](${ISSUE_A}) — x\n`;
    const withoutNewline = `### foo/bar\n- [#1](${ISSUE_A}) — x`;
    const a = markIssueAsDone(withNewline, { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' });
    const b = markIssueAsDone(withoutNewline, { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' });
    expect(a.content.endsWith('\n')).toBe(true);
    expect(b.content.endsWith('\n')).toBe(false);
  });

  it('falls back to "PR" label when the PR URL has no number segment', () => {
    const content = `### foo/bar\n- [#1](${ISSUE_A}) — x\n`;
    const result = markIssueAsDone(content, {
      issueUrl: ISSUE_A,
      prUrl: 'https://example.com/some-non-pr-url',
      prStatus: 'submitted',
    });
    expect(result.marked).toBe(true);
    expect(result.content).toContain(
      '  - **Done** — PR [PR](https://example.com/some-non-pr-url) submitted, submitted.',
    );
  });

  it('does not strike a heading that lacks any issue lines (prose-only section is left alone)', () => {
    const content = ['### foo/bar', 'Some intro prose.', '', '<!-- intentionally no issue lines yet -->', ''].join(
      '\n',
    );
    // No issue line to find, so this just exercises the not-found path.
    const result = markIssueAsDone(content, {
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'merged',
    });
    expect(result.marked).toBe(false);
    expect(result.content).toBe(content);
  });
});

describe('runMarkIssueListItemDone (filesystem)', () => {
  let tmpDir: string;
  let listPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-mark-done-test-'));
    listPath = path.join(tmpDir, 'list.md');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reads, marks, writes atomically, and returns the resolved file path', async () => {
    fs.writeFileSync(listPath, [`### foo/bar`, `- [#1](${ISSUE_A}) — x`, ''].join('\n'));
    const out = await runMarkIssueListItemDone({
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'CI passing',
      listPath,
    });
    expect(out.marked).toBe(true);
    expect(out.repoHeadingStruck).toBe(true);
    expect(out.filePath).toBe(path.resolve(listPath));
    expect(out.url).toBe(ISSUE_A);

    const after = fs.readFileSync(listPath, 'utf8');
    expect(after).toContain(`### ~~foo/bar~~`);
    expect(after).toContain(`  - **Done** — PR [#123](${PR_A}) submitted, CI passing.`);
  });

  it('throws when the file does not exist', async () => {
    await expect(
      runMarkIssueListItemDone({
        issueUrl: ISSUE_A,
        prUrl: PR_A,
        prStatus: 'merged',
        listPath,
      }),
    ).rejects.toThrow(/File not found/);
  });

  it('throws ValidationError and does not write when the URL is not present (#1406)', async () => {
    const original = `### foo/bar\n- [#9](https://github.com/foo/bar/issues/9) — other\n`;
    fs.writeFileSync(listPath, original);
    const before = fs.statSync(listPath).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const promise = runMarkIssueListItemDone({
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'merged',
      listPath,
    });
    // The exact phrase "Issue URL not found" is load-bearing: the consumer
    // branch in workflows/draft-first-workflow.md matches on it.
    await expect(promise).rejects.toThrow(/Issue URL not found in the list/);
    await expect(promise).rejects.toMatchObject({ name: 'ValidationError', code: 'VALIDATION_ERROR' });
    const after = fs.statSync(listPath).mtimeMs;
    expect(after).toBe(before);
    expect(fs.readFileSync(listPath, 'utf8')).toBe(original);
  });

  it('still resolves (no error) when the entry is already marked done', async () => {
    const original = `### foo/bar\n- ~~[#1](${ISSUE_A}) — x~~\n  - **Done** — PR [#2](${PR_A}) submitted, merged.\n`;
    fs.writeFileSync(listPath, original);
    const out = await runMarkIssueListItemDone({
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'merged',
      listPath,
    });
    expect(out.marked).toBe(false);
    expect(out.reason).toMatch(/already/);
    expect(fs.readFileSync(listPath, 'utf8')).toBe(original);
  });

  it('leaves no temp file behind on a successful write', async () => {
    fs.writeFileSync(listPath, `### foo/bar\n- [#1](${ISSUE_A}) — x\n`);
    await runMarkIssueListItemDone({
      issueUrl: ISSUE_A,
      prUrl: PR_A,
      prStatus: 'merged',
      listPath,
    });
    const siblings = fs.readdirSync(tmpDir);
    // Only the list.md should remain — no `.tmp-*` files left over.
    expect(siblings).toEqual(['list.md']);
  });
});

describe('entry-line parity with list-move-tier (#1442)', () => {
  it('marks a numbered-list entry, striking the content not the marker', () => {
    const content = ['### foo/bar', '', `1. [Issue one](${ISSUE_A}) — desc`, ''].join('\n');
    const result = markIssueAsDone(content, { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' });
    expect(result.marked).toBe(true);
    expect(result.content).toContain(`1. ~~[Issue one](${ISSUE_A}) — desc~~`);
  });

  it('counts numbered entries when deciding whether the repo heading is done', () => {
    const content = ['### foo/bar', '', `1. [One](${ISSUE_A})`, `2. [Two](${ISSUE_B})`, ''].join('\n');
    const result = markIssueAsDone(content, { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' });
    expect(result.marked).toBe(true);
    // ISSUE_B is still open, so the repo heading must NOT be struck.
    expect(result.repoHeadingStruck).toBe(false);
    expect(result.remainingUnderRepo).toBe(1);
  });
});

describe('numbered-entry idempotency (#1442 review)', () => {
  it('returns already-marked on a re-run against a struck numbered entry', () => {
    const content = ['### foo/bar', '', `1. ~~[Issue one](${ISSUE_A})~~`, ''].join('\n');
    const result = markIssueAsDone(content, { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' });
    expect(result.marked).toBe(false);
    expect(result.reasonCode).toBe('already-marked');
    expect(result.content).toBe(content);
  });
});

describe('tab-indented notes (#2153)', () => {
  it('puts the Done line after notes indented with one tab', () => {
    const content = `- [#1](${ISSUE_A}) — x\n\t- a note\n- [#2](${ISSUE_B}) — y\n`;
    const result = markIssueAsDone(content, { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' });
    expect(result.content).toBe(
      `- ~~[#1](${ISSUE_A}) — x~~\n\t- a note\n  - **Done** — PR [#123](${PR_A}) submitted, merged.\n- [#2](${ISSUE_B}) — y\n`,
    );
  });

  it('sees a tab-indented Done line that is already there', () => {
    const content = `- [#1](${ISSUE_A}) — x\n\t- **Done** — PR [#123](${PR_A})\n`;
    const result = markIssueAsDone(content, { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' });
    expect(result.content).toBe(`- ~~[#1](${ISSUE_A}) — x~~\n\t- **Done** — PR [#123](${PR_A})\n`);
  });
});

const crlf = (text: string): string => text.replaceAll('\n', '\r\n');

describe('Windows line endings (#2179)', () => {
  const opts = { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' };
  const before = `### foo/bar\n- [#1](${ISSUE_A}) — x\n  - note\n`;
  const after = `### ~~foo/bar~~\n- ~~[#1](${ISSUE_A}) — x~~\n  - note\n  - **Done** — PR [#123](${PR_A}) submitted, merged.\n`;

  it('strikes the text, not the carriage return, and writes CRLF throughout', () => {
    expect(markIssueAsDone(crlf(before), opts).content).toBe(crlf(after));
    expect(markIssueAsDone(crlf(before).slice(0, -2), opts).content).toBe(crlf(after).slice(0, -2));
  });

  it('recognises a struck entry in a CRLF file as already marked', () => {
    expect(markIssueAsDone(crlf(after), opts)).toMatchObject({
      marked: false,
      reasonCode: 'already-marked',
      remainingUnderRepo: 0,
      content: crlf(after),
    });
  });

  it('keeps LF in a file with one stray CRLF', () => {
    const result = markIssueAsDone(before.replace('note\n', 'note\r\n'), opts);
    expect(result.content).toBe(after);
  });
});

describe('input checks (#2184)', () => {
  let tmpDir: string;
  let listPath: string;
  const original = `### foo/bar\n- [#1](${ISSUE_A}) — x\n`;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'list-mark-done-input-'));
    listPath = path.join(tmpDir, 'list.md');
    fs.writeFileSync(listPath, original);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    ['PR URL that is not a URL', { prUrl: 'not a url' }],
    ['PR URL that is an issue', { prUrl: ISSUE_B }],
    ['PR URL with a second line', { prUrl: `${PR_A}\n## Pursue` }],
    ['PR URL with a line break in the repo', { prUrl: 'https://github.com/foo/b\nar/pull/1' }],
    ['status of several lines', { prStatus: 'merged\n\n## Pursue\n- [x](https://github.com/a/b/issues/1)' }],
    ['status with a carriage return', { prStatus: 'merged\r## Pursue' }],
    ['empty status', { prStatus: '  ' }],
    ['empty issue URL', { issueUrl: '' }],
  ])('rejects a %s and leaves the file alone', async (_name, bad) => {
    const run = runMarkIssueListItemDone({ issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged', listPath, ...bad });
    await expect(run).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(fs.readFileSync(listPath, 'utf8')).toBe(original);
  });

  it('writes the canonical PR URL and finds the entry by a URL with a fragment', async () => {
    const out = await runMarkIssueListItemDone({
      issueUrl: `${ISSUE_A}#issuecomment-5`,
      prUrl: `${PR_A}/files?w=1`,
      prStatus: ' merged ',
      listPath,
    });
    expect(out).toMatchObject({ marked: true, url: ISSUE_A });
    expect(fs.readFileSync(listPath, 'utf8')).toContain(`PR [#123](${PR_A}) submitted, merged.\n`);
  });
});
