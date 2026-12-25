/**
 * One closing-keyword grammar, three consumers (#2048). Each row pins what
 * the merged-PR ledger (`closingIssueUrl`), the compliance score's issue
 * reference check and preflight's `no-closing-keyword-in-commit` rule make of
 * the same text, so a grammar change shows up here row by row.
 */

import { describe, expect, it } from 'vitest';
import { closingIssueUrl } from './github-stats.js';
import { findClosingRefs, stripNonProse } from './urls.js';
import { computeComplianceScore } from './compliance-score.js';
import { checkCommitRules, type PreflightFacts } from './pr-preflight.js';

const PR = 'https://github.com/owner/repo/pull/9';
const OWN = 'https://github.com/owner/repo/issues/12';

function complianceStatus(body: string): string {
  const meta = { body, title: 'fix: x', branch: 'fix/x', filesChangedCount: 1, additions: 1, deletions: 0, files: [] };
  return computeComplianceScore(meta).checks.issueReference.status;
}

function isCommitRuleBroken(message: string): boolean {
  const facts = {
    repo: 'up/proj',
    branchCommits: [message],
    policy: {
      commitRules: ['no-closing-keyword-in-commit'],
      aiPolicy: 'allowed',
      cla: 'none',
      prGate: 'none',
      source: [],
      reviewedByUser: true,
      updatedAt: '2026-11-01T00:00:00.000Z',
    },
  } as unknown as PreflightFacts;
  return checkCommitRules(facts).status === 'fail';
}

describe('closing keywords across consumers (#2048)', () => {
  // [text, ledger issue URL, compliance issueReference status, commit rule broken]
  it.each<[string, string | undefined, string, boolean]>([
    ['Fixes #12', OWN, 'pass', true],
    ['FIXES #12', OWN, 'pass', true],
    ['Fixes: #12', OWN, 'pass', true],
    ['Fixes:#12', OWN, 'pass', true],
    ['fixes other/lib#12', 'https://github.com/other/lib/issues/12', 'pass', true],
    ['Closes https://github.com/o/r/issues/12', 'https://github.com/o/r/issues/12', 'pass', true],
    // eslint-disable-next-line unicorn/prefer-https -- the http form is the case under test
    ['Closes http://github.com/o/r/issues/12', 'https://github.com/o/r/issues/12', 'pass', true],
    ['Fixes https://github.com/o/r/pull/12', undefined, 'fail', false],
    ['resolves #1, #2', 'https://github.com/owner/repo/issues/1', 'pass', true],
    // A Markdown link around the ref (#2195); the issue it points at wins.
    ['Closes [#12](https://github.com/o/r/issues/12)', 'https://github.com/o/r/issues/12', 'pass', true],
    ['Closes: [#12](https://tracker.example/12)', OWN, 'pass', true],
    ['Closes [other/lib#12](/x)', 'https://github.com/other/lib/issues/12', 'pass', true],
    ['Closes [https://github.com/o/r/issues/12](https://x.example)', 'https://github.com/o/r/issues/12', 'pass', true],
    ['Closes [the bug](https://example.com/12)', undefined, 'fail', false],
    // A bare #N is a reference, not a closing one (#2195).
    ['Fixes [#12] later', undefined, 'warn', false],
    ['Fixed in #12', undefined, 'warn', false],
    ['prefixes #12', undefined, 'warn', false],
    ['fixes #12abc', undefined, 'fail', false],
    ['Fixes (#12)', undefined, 'warn', false],
    ['Fixes\n#12', OWN, 'pass', true],
    ['See #12', undefined, 'warn', false],
    ['Use `Fixes #12` to link', undefined, 'fail', true],
    ['```\nFixes #12\n```', undefined, 'fail', true],
    ['<!-- Fixes #12 -->', undefined, 'fail', true],
    ['fix: x\n\nFixes #12', OWN, 'pass', true],
    ['fix: #12 crash', OWN, 'pass', true],
    // GitHub's other spellings: GH-N in any case, and the ref as the text of a Markdown link.
    ['Fixes GH-12', OWN, 'pass', true],
    ['fixes: gh-12', OWN, 'pass', true],
    ['Fixes [#12](https://github.com/owner/repo/issues/12)', OWN, 'pass', true],
    ['Closes [GH-12](https://github.com/owner/repo/issues/12)', OWN, 'pass', true],
    ['Fixes [other/lib#12](https://example.com)', 'https://github.com/other/lib/issues/12', 'pass', true],
    // A link to a github.com issue names the issue GitHub links, whatever the text says.
    [
      'Fixes [#3018](https://github.com/other/repo/issues/3018)',
      'https://github.com/other/repo/issues/3018',
      'pass',
      true,
    ],
    ['Fixes [GH-5](https://github.com/other/repo/issues/5)', 'https://github.com/other/repo/issues/5', 'pass', true],
    [
      'Fixes [owner/repo#12](https://github.com/other/lib/issues/40)',
      'https://github.com/other/lib/issues/40',
      'pass',
      true,
    ],
    [
      'Fixes [#12](https://github.com/other/repo/issues/12#issuecomment-5)',
      'https://github.com/other/repo/issues/12',
      'pass',
      true,
    ],
    ['Fixes [#12](https://github.com/other/repo/pull/12)', OWN, 'pass', true],
    ['Fixes [#12](https://github.com/other/repo/issues/12abc)', OWN, 'pass', true],
    ['fix: gh-pages build', undefined, 'fail', false],
    ['Fixes GH-12abc', undefined, 'fail', false],
    ['Fixes [the crash](https://example.com/12)', undefined, 'fail', false],
    ['`Fixes GH-12`', undefined, 'fail', true],
  ])('%j: ledger %s, compliance %s, commit rule broken %s', (text, ledger, compliance, broken) => {
    expect(closingIssueUrl(text, PR)).toBe(ledger);
    expect(complianceStatus(text)).toBe(compliance);
    expect(isCommitRuleBroken(text)).toBe(broken);
  });
});

describe('findClosingRefs (#2048)', () => {
  it('returns every keyword-led ref in order, with the repo it names', () => {
    expect(findClosingRefs('Fixes #1, #2 and closes up/proj#3; resolves https://github.com/o/r/issues/4')).toEqual([
      { repo: null, number: 1 },
      { repo: 'up/proj', number: 3 },
      { repo: 'o/r', number: 4 },
    ]);
  });

  it('reads code and HTML comments only when the text is not Markdown', () => {
    const text = '<!-- Fixes #1 -->\n`closes #2`\n```\nresolves #3\n```\nFixes #4';
    expect(findClosingRefs(text).map((ref) => ref.number)).toEqual([1, 2, 3, 4]);
    expect(findClosingRefs(text, { markdown: true }).map((ref) => ref.number)).toEqual([4]);
  });

  it('reads GH-N and linked refs with the repo they name', () => {
    expect(findClosingRefs('Fixes GH-1, closes [#2](u), resolves [up/proj#3](u) and fixes [gh-4](u)')).toEqual([
      { repo: null, number: 1 },
      { repo: null, number: 2 },
      { repo: 'up/proj', number: 3 },
      { repo: null, number: 4 },
    ]);
  });

  it('a ref linked to a github.com issue is that issue, as GitHub reads it', () => {
    const text = [
      'Fixes [#1](https://github.com/o/r/issues/10)',
      'closes [GH-2](https://github.com/o/r/issues/20)',
      'resolves [a/b#3](https://github.com/o/r/issues/30)',
      'fixes [#4](https://github.com/o/r/pull/40)',
      'fixes [#5](https://example.com/o/r/issues/50)',
      'fixes [#6](https://github.com/o/r/issues/60/)',
      'fixes #7',
    ].join(', ');
    expect(findClosingRefs(text)).toEqual([
      { repo: 'o/r', number: 10 },
      { repo: 'o/r', number: 20 },
      { repo: 'o/r', number: 30 },
      { repo: null, number: 4 },
      { repo: null, number: 5 },
      { repo: 'o/r', number: 60 },
      { repo: null, number: 7 },
    ]);
  });

  it.each([
    ['keywords with an open bracket', 'fixes ['],
    ['keywords before a number-less gh-', 'fixes [gh-'],
    ['linked refs with no closing parenthesis', '#1](https://github.com/a/b/issues/'],
    ['linked refs with a long fragment', 'fixes [#1](https://github.com/a/b/issues/1#'],
    ['one long repo name', 'a'],
    ['many path segments', 'a/'],
    ['spaces after a keyword', ' '],
  ])('stays linear on %s', (_name, piece) => {
    const text = `fixes [${piece.repeat(200_000)}`;
    const start = performance.now();
    findClosingRefs(text);
    expect(performance.now() - start).toBeLessThan(500);
  });

  it('reads a CRLF body like an LF one (#2167)', () => {
    const body = 'Summary\r\n\r\n<!-- e.g.\r\nFixes #1 -->\r\nFixes\r\n#2\r\n';
    expect(findClosingRefs(body, { markdown: true })).toEqual([{ repo: null, number: 2 }]);
  });

  it('reads only the first 65,536 characters of Markdown', () => {
    const text = `${'x'.repeat(65_536)} Fixes #1`;
    expect(findClosingRefs(text)).toHaveLength(1);
    expect(findClosingRefs(text, { markdown: true })).toEqual([]);
  });
});

describe('stripNonProse (#2048)', () => {
  // The same rule as a regex, kept here as the oracle (#2167). Inline code and
  // a comment that opens mid-line stop at a blank line, a list item or a
  // heading; a fence opens and closes on lines of its own; line breaks survive.
  const SAME_BLOCK = String.raw`(?!\n[ \t]*(?:\n|(?:[-*+]|\d+[.)]|#{1,6})[ \t]))`;
  const NON_PROSE_RE = new RegExp(
    [
      String.raw`(?<=^[ \t>]*)<!--[\s\S]*?-->`,
      String.raw`<!--(?:${SAME_BLOCK}[\s\S])*?-->`,
      '(?<=^[ \\t>]*(?:(?:[-*+]|\\d+[.)])[ \\t]+)*)(`{3,})[^`\\n]*\\n(?:[\\s\\S]*?\\n)??[ \\t>]*\\1`*[ \\t]*$',
      `(\`+)(?:${SAME_BLOCK}[^\`])*\\2`,
    ].join('|'),
    'gm',
  );
  const PIECES = ['<!--', '-->', '`', '``', '```', '````', '-', '<', '!', 'a', ' ', '\n', '\n- ', '\n\n', '\n```\n'];

  it('blanks out exactly what the regex matched', () => {
    let seed = 2048;
    const next = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648);
    for (let n = 0; n < 3000; n++) {
      const text = Array.from({ length: next() % 24 }, () => PIECES[next() % PIECES.length]).join('');
      const blanked = text.replaceAll(NON_PROSE_RE, (match) => ` ${match.replaceAll(/[^\n]/g, '')}`);
      expect(stripNonProse(text), JSON.stringify(text)).toBe(blanked);
    }
  });

  it.each([
    ['unclosed comment openers', '<!-- x '.repeat(45_000)],
    ['unclosed fences', '``` x '.repeat(100_000)],
    ['fence lines with no closer', '```a\n'.repeat(65_000)],
    ['mid-line comments broken before their close', `${'x <!-- '.repeat(45_000)}\n\n-->`],
    ['backtick runs with no closer', '`` x ` '.repeat(90_000)],
  ])('stays linear on %s', (_name, text) => {
    const start = performance.now();
    stripNonProse(text);
    // About 10 ms when linear, seconds when quadratic (#2248).
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
