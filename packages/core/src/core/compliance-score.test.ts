/**
 * Tests for `computeComplianceScore` (#1245).
 *
 * Pins the weighted scoring, the per-check status decision logic, and
 * the rating-cutoff boundaries. Fixture-based — no network, no fixtures
 * stored on disk; each test constructs its own minimal `PRMetadata`.
 */

import { describe, it, expect } from 'vitest';
import {
  computeComplianceScore,
  type PRMetadata,
  type RepoContext,
  TITLE_LENGTH_BUDGET,
  RATING_CUTOFFS,
  FOCUSED_CHANGES,
} from './compliance-score.js';

function meta(overrides: Partial<PRMetadata> = {}): PRMetadata {
  return {
    title: 'feat(scope): add new thing',
    body: '## Summary\nDoes a thing.\n\n## Why\nIt was needed.\n\n## Test Plan\n- ran tests\n\nCloses #1',
    branch: 'feature/add-new-thing',
    filesChangedCount: 3,
    additions: 100,
    deletions: 20,
    files: ['src/foo.ts', 'src/foo.test.ts', 'README.md'],
    ...overrides,
  };
}

describe('computeComplianceScore — happy path', () => {
  it('scores a well-formed PR at 100', () => {
    const result = computeComplianceScore(meta());
    expect(result.score).toBe(100);
    expect(result.rating).toBe('ready');
    expect(result.emoji).toBe('🌟');
    for (const check of Object.values(result.checks)) {
      expect(check.status).toBe('pass');
    }
  });
});

describe('issueReference check — verified linked issues (#1246 B)', () => {
  it('passes when the linked issue is open in the same repo', () => {
    const ctx: RepoContext = {
      linkedIssues: [{ number: 42, repo: 'owner/repo', crossRepo: false, state: 'open' }],
    };
    const result = computeComplianceScore(meta({ body: 'Closes #42' }), ctx);
    expect(result.checks.issueReference.status).toBe('pass');
  });

  it('warns on a recently-closed linked issue', () => {
    const ctx: RepoContext = {
      linkedIssues: [{ number: 42, repo: 'owner/repo', crossRepo: false, state: 'closed', closedDaysAgo: 7 }],
    };
    const result = computeComplianceScore(meta({ body: 'Closes #42' }), ctx);
    expect(result.checks.issueReference.status).toBe('warn');
    expect(result.checks.issueReference.detail).toMatch(/7 days ago/);
  });

  it('fails on a long-stale closed linked issue', () => {
    const ctx: RepoContext = {
      linkedIssues: [{ number: 42, repo: 'owner/repo', crossRepo: false, state: 'closed', closedDaysAgo: 365 }],
    };
    const result = computeComplianceScore(meta({ body: 'Closes #42' }), ctx);
    expect(result.checks.issueReference.status).toBe('fail');
    expect(result.checks.issueReference.detail).toMatch(/stale/);
  });

  it('fails when the linked issue does not exist', () => {
    const ctx: RepoContext = {
      linkedIssues: [{ number: 999, repo: 'owner/repo', crossRepo: false, state: 'not_found' }],
    };
    const result = computeComplianceScore(meta({ body: 'Closes #999' }), ctx);
    expect(result.checks.issueReference.status).toBe('fail');
    expect(result.checks.issueReference.detail).toMatch(/does not exist/);
  });

  it('warns on a cross-repo open reference', () => {
    const ctx: RepoContext = {
      linkedIssues: [{ number: 5, repo: 'other/repo', crossRepo: true, state: 'open' }],
    };
    const result = computeComplianceScore(meta({ body: 'See other/repo#5' }), ctx);
    expect(result.checks.issueReference.status).toBe('warn');
    expect(result.checks.issueReference.detail).toMatch(/cross-repo/);
  });

  it('takes the worst single result when multiple references are listed', () => {
    const ctx: RepoContext = {
      linkedIssues: [
        { number: 1, repo: 'owner/repo', crossRepo: false, state: 'open' },
        { number: 2, repo: 'owner/repo', crossRepo: false, state: 'not_found' },
      ],
    };
    const result = computeComplianceScore(meta({ body: 'Closes #1, fixes #2' }), ctx);
    expect(result.checks.issueReference.status).toBe('fail');
    expect(result.checks.issueReference.detail).toMatch(/#2/);
  });

  it('falls back to regex-only when no verification data is supplied', () => {
    const result = computeComplianceScore(meta({ body: 'Closes #999' }));
    expect(result.checks.issueReference.status).toBe('pass');
  });

  it('still fails when the body has no reference at all, even with verification context', () => {
    const ctx: RepoContext = { linkedIssues: [] };
    const result = computeComplianceScore(meta({ body: 'No reference here.' }), ctx);
    expect(result.checks.issueReference.status).toBe('fail');
  });

  it('warns (not fails) when every linked issue is unverifiable (rate limit / 5xx)', () => {
    // A 429 on a perfectly valid open issue must NOT downgrade the
    // PR's compliance check to "fail" — that would false-positive on
    // every PR during a rate-limit window.
    const ctx: RepoContext = {
      linkedIssues: [{ number: 1, repo: 'owner/repo', crossRepo: false, state: 'unverifiable' }],
    };
    const result = computeComplianceScore(meta({ body: 'Closes #1' }), ctx);
    expect(result.checks.issueReference.status).toBe('warn');
    expect(result.checks.issueReference.detail).toMatch(/could not be verified/);
  });

  it('passes when one issue is unverifiable but another is open (mixed set)', () => {
    // The score function ignores unverifiable entries when computing
    // the worst-of-precedence ranking, so a single rate-limited entry
    // alongside a verified-open one does not pull the score down.
    const ctx: RepoContext = {
      linkedIssues: [
        { number: 1, repo: 'owner/repo', crossRepo: false, state: 'open' },
        { number: 2, repo: 'owner/repo', crossRepo: false, state: 'unverifiable' },
      ],
    };
    const result = computeComplianceScore(meta({ body: 'Closes #1, see #2' }), ctx);
    expect(result.checks.issueReference.status).toBe('pass');
  });
});

/** The issue reference check for a body whose references were looked up. */
function linkedCheck(body: string, linkedIssues: RepoContext['linkedIssues']) {
  return computeComplianceScore(meta({ body }), { linkedIssues }).checks.issueReference;
}

function titleStatus(title: string, recentTitles?: string[]) {
  return computeComplianceScore(meta({ title }), { recentTitles }).checks.title.status;
}

describe('issueReference check — mentions of closed issues and PRs (#2167)', () => {
  const closed = { repo: 'owner/repo', crossRepo: false, state: 'closed' as const, closedDaysAgo: 400 };

  it('ignores a mentioned merged PR beside an open closing reference', () => {
    const open = { number: 1, repo: 'owner/repo', crossRepo: false, state: 'open' as const };
    const linked = [open, { ...closed, number: 7, mentionOnly: true }];
    expect(linkedCheck('Closes #1. Follow-up to owner/repo#7', linked).status).toBe('pass');
  });

  it('scores a lone mention of a closed PR as a reference without a closing keyword', () => {
    const check = linkedCheck('Follow-up to owner/repo#7', [{ ...closed, number: 7, mentionOnly: true }]);
    expect(check).toMatchObject({ status: 'warn', detail: 'issue referenced without a closing keyword' });
  });

  it('does not let a closed mention hide that the closing reference could not be verified', () => {
    const unverifiable = { number: 1, repo: 'owner/repo', crossRepo: false, state: 'unverifiable' as const };
    const check = linkedCheck('Closes #1, see #7', [unverifiable, { ...closed, number: 7, mentionOnly: true }]);
    expect(check.detail).toMatch(/could not be verified/);
  });
});

describe('issueReference check — tracker IDs and bare refs (#2195)', () => {
  const NO_REF = 'Keeps the last page when the count is exact.';
  const referenceStatus = (title: string, body = NO_REF, recentTitles?: string[]) =>
    computeComplianceScore(meta({ title, body }), { recentTitles }).checks.issueReference.status;

  it.each(['SPARK-1234: keep the last page', '[SPARK-9] Keep the last page'])(
    'passes a tracker ID in the title of a repo that uses that tracker: %j',
    (title) => {
      expect(referenceStatus(title, NO_REF, ['[SPARK-7][SQL] Add a lock', 'Bump deps'])).toBe('pass');
      // Possibly a version ("JDK-21"): a reference, but not a sure one.
      expect(referenceStatus(title, NO_REF, ['Add a lock'])).toBe('warn');
      expect(referenceStatus(title)).toBe('warn');
    },
  );

  it.each([
    ['Keep the last page', `${NO_REF}\nhttps://issues.example.org/browse/KAFKA-77`],
    ['Keep the last page', `${NO_REF} [ENG-12](https://linear.app/acme/issue/ENG-12/last-page)`],
  ])('passes a tracker reference: %j / %j', (title, body) => {
    expect(referenceStatus(title, body)).toBe('pass');
  });

  it.each([
    ['Fixed #12345 -- Keep the last page', NO_REF],
    ['Keep the last page', `${NO_REF} (#12)`],
  ])('warns, not fails, on a bare #N: %j / %j', (title, body) => {
    expect(referenceStatus(title, body)).toBe('warn');
  });

  it.each([
    ['Decode UTF-8 and SHA-256 input', NO_REF],
    ['Patch CVE-2026-1234', NO_REF],
    ['Keep the last page', `${NO_REF} Colour #000000, &#123; and C#5.`],
    ['Keep the last page', `${NO_REF}\n<!-- e.g. #12 or https://x.example/browse/ABC-1 -->\n\`see #12\``],
  ])('still fails without a reference: %j / %j', (title, body) => {
    expect(referenceStatus(title, body)).toBe('fail');
  });
});

describe('title check — against the repo’s own titles (#2195)', () => {
  const plain = ['Keep the last page', 'Drop Python 3.8', 'Speed up the pager', 'Document retries', 'Add a lock'];

  it('asks for a conventional title only where the repo uses them', () => {
    const title = 'Retry the upload once';
    expect(titleStatus(title, plain)).toBe('pass');
    expect(titleStatus(title, [...plain.slice(0, 3), 'fix: a', 'feat: b', 'docs: c'])).toBe('warn');
    // Too few titles, or none read, say nothing about the repo.
    expect(titleStatus(title, plain.slice(0, 4))).toBe('warn');
    expect(titleStatus(title)).toBe('warn');
  });

  it('still faults a vague or overlong title there', () => {
    expect(titleStatus('WIP', plain)).toBe('fail');
    expect(titleStatus('a '.repeat(TITLE_LENGTH_BUDGET), plain)).toBe('warn');
  });
});

describe('issueReference check', () => {
  it('passes on a closing keyword', () => {
    expect(computeComplianceScore(meta({ body: 'Closes #42' })).checks.issueReference.status).toBe('pass');
    expect(computeComplianceScore(meta({ body: 'Fixes #42' })).checks.issueReference.status).toBe('pass');
    expect(computeComplianceScore(meta({ body: 'fixed #42' })).checks.issueReference.status).toBe('pass');
    expect(computeComplianceScore(meta({ body: 'resolved #42' })).checks.issueReference.status).toBe('pass');
  });
  it('warns on a non-closing reference', () => {
    expect(computeComplianceScore(meta({ body: 'Relates to #42' })).checks.issueReference.status).toBe('warn');
    expect(
      computeComplianceScore(meta({ body: 'See https://github.com/o/r/issues/42' })).checks.issueReference.status,
    ).toBe('warn');
  });
  it('fails on no reference', () => {
    expect(
      computeComplianceScore(meta({ body: 'Just a description, no issue ref.' })).checks.issueReference.status,
    ).toBe('fail');
  });
});

describe('description check', () => {
  it('fails on empty body', () => {
    const body = ' '.repeat(3);
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('fail');
  });
  it('passes on a summary heading without a test plan', () => {
    const body = '## Summary\nx\n(no why, no test plan)';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('passes on plain prose with no headings', () => {
    const body = 'Fixes the off-by-one in the pager so the last page is no longer dropped when the count is exact.';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it.each([
    'Fixes paging so the last page is kept.',
    '## Summary\nFixes paging so the last page is kept.',
    '## Change\nKeep the last page.\n\n## Reason\nAvoid dropping results.',
    'ページが欠落しないように修正しました。',
  ])('gives full description credit independent of headings: %s', (body) => {
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('accepts a completed repository template without adding generic sections', () => {
    const body = '## Change\nKeep the last page to avoid missing results.\n\nCloses #1';
    const result = computeComplianceScore(meta({ body }));
    expect(result.checks.description.status).toBe('pass');
    expect(result.score).toBe(100);
  });
  it('preserves unrelated compliance failures for a clear description', () => {
    const result = computeComplianceScore(
      meta({
        body: 'Fixes paging so the last page is kept.\n\nCloses #1',
        title: 'WIP',
        branch: 'main',
        filesChangedCount: 21,
        files: ['src/paging.ts'],
      }),
      { linkedIssues: [{ number: 1, repo: 'owner/repo', crossRepo: false, state: 'not_found' }] },
    );
    expect(result.checks).toMatchObject({
      description: { status: 'pass', weight: 25 },
      issueReference: { status: 'fail', weight: 25 },
      focusedChanges: { status: 'fail', weight: 20 },
      tests: { status: 'warn', weight: 15 },
      title: { status: 'fail', weight: 10 },
      branch: { status: 'fail', weight: 5 },
    });
    expect(result.score).toBe(33);
  });
  it.each([
    'fix',
    'WIP',
    'N/A',
    '## Summary\nx',
    '12345678901234567890 !? ✅',
    'A short 12345678901234567890 fix',
    'Closes #42',
    'Closes: #42',
    'Fixes: owner/repo#42',
    'Resolves #42, #43',
    'Relates to #42',
    'Related to owner/repo#42',
    'References #42',
    'Refs: #42',
    'See #42',
    'owner/repository-name#42',
    '#42 #43 #44',
    'https://github.com/owner/repository/issues/42',
    '<https://github.com/owner/repository/issues/42>',
    'www.example.com/a-very-long-path',
    'References https://github.com/owner/repository/issues/42',
    '[#42](https://github.com/owner/repository/issues/42)',
    'References: [#42](https://github.com/owner/repository/issues/42)',
    'References [#42](https://github.com/owner/repository/issues/42)',
    '[References](https://github.com/owner/repository/issues/42)',
    'WIP\nRelated to: https://github.com/owner/repository/issues/42',
    'Fix\nRelates to: <https://github.com/owner/repository/issues/42>',
    'Relates to #42\nCloses: #43\nhttps://example.com/very-long-path',
    'Fix\nRelates to #42\nhttps://example.com/very-long-path',
    '## Summary\n<!-- Describe the change here -->\nRelates to #42',
    '九文字だけの説明文',
  ])('warns on insufficient prose even with scaffolding or references: %s', (body) => {
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('warn');
  });
  it.each([
    'Ten letters',
    'Ten letters\nRelates to #42',
    'Ten letters\nCloses: #42\nhttps://example.com/path',
    'Ten letters\nReferences: [#42](https://github.com/owner/repository/issues/42)',
    'Fix [paging](https://example.com) so the last page is retained.',
    '十分な長さの説明文です',
  ])('accepts meaningful prose alongside references and links: %s', (body) => {
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('warns on a template left unfilled (headings and placeholder comments only)', () => {
    const body =
      '## Summary\n<!-- describe what changed -->\n\n## Why\n<!-- explain the motivation for this change here -->\n';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('warn');
  });
  it('passes a non-Latin description under a heading', () => {
    const body =
      '## Summary\nページャーの最終ページが欠落する問題を修正しました。件数がちょうど割り切れる場合に発生していました。';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('keeps prose after a comment opener quoted in backticks', () => {
    const body =
      'Stops the markdown renderer from swallowing text after a literal `<!--` in inline code, which hid the rest of the page from readers.';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('keeps a prose line that happens to start with "# "', () => {
    const body =
      'Caps the retry loop in the uploader.\n# of retries is now bounded at five, so a dead endpoint no longer hangs the sync worker forever.';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('warns on an unfilled template after a stray backtick', () => {
    const body =
      '`\n## Summary\n<!-- Describe your change in detail here, including the motivation and the context for reviewers. -->\n## Why\n<!-- Link the issue and explain why this is needed. -->';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('warn');
  });
  it('keeps a comment opener inside a fenced code block as text', () => {
    const body = '## Summary\n```html\n<!-- the renderer now keeps this -->\n```';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('strips comments after an unclosed fence', () => {
    const body =
      '```\n## Summary\n<!-- Describe your change in detail here, including the motivation and the context for reviewers. -->';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('warn');
  });
  it('scores a body of many unclosed comment openers quickly', () => {
    const body = '<!-- x '.repeat(45_000);
    const start = performance.now();
    computeComplianceScore(meta({ body }));
    expect(performance.now() - start).toBeLessThan(1000);
  });
  it('treats an unclosed comment opener as text', () => {
    const body = '## Summary\n<!-- not closed, and this is the description';
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('pass');
  });
  it('warns on a long body that is only closing references', () => {
    const body = Array.from({ length: 10 }, (_, i) => `Closes #${i + 1}`).join('\n');
    expect(computeComplianceScore(meta({ body })).checks.description.status).toBe('warn');
  });
});

describe('focusedChanges check', () => {
  it('passes under both thresholds', () => {
    const result = computeComplianceScore(
      meta({ filesChangedCount: FOCUSED_CHANGES.passFiles - 1, additions: 50, deletions: 50 }),
    );
    expect(result.checks.focusedChanges.status).toBe('pass');
  });
  it('warns when files in the warn band', () => {
    const result = computeComplianceScore(
      meta({ filesChangedCount: FOCUSED_CHANGES.passFiles + 1, additions: 100, deletions: 100 }),
    );
    expect(result.checks.focusedChanges.status).toBe('warn');
  });
  it('warns when lines in the warn band', () => {
    const result = computeComplianceScore(meta({ filesChangedCount: 5, additions: 300, deletions: 200 }));
    expect(result.checks.focusedChanges.status).toBe('warn');
  });
  it('fails when files exceed the warn ceiling', () => {
    const result = computeComplianceScore(
      meta({ filesChangedCount: FOCUSED_CHANGES.warnFiles + 1, additions: 50, deletions: 50 }),
    );
    expect(result.checks.focusedChanges.status).toBe('fail');
  });
  it('fails when lines exceed the warn ceiling', () => {
    const result = computeComplianceScore(meta({ filesChangedCount: 5, additions: 500, deletions: 500 }));
    expect(result.checks.focusedChanges.status).toBe('fail');
  });
});

describe('tests check', () => {
  it('passes when a test file is included', () => {
    const result = computeComplianceScore(meta({ files: ['src/foo.test.ts'] }));
    expect(result.checks.tests.status).toBe('pass');
    const result2 = computeComplianceScore(meta({ files: ['__tests__/foo.ts'] }));
    expect(result2.checks.tests.status).toBe('pass');
    const result3 = computeComplianceScore(meta({ files: ['spec/foo_spec.rb'] }));
    expect(result3.checks.tests.status).toBe('pass');
    for (const f of ['src/foo.test.mjs', 'models/icon_test.go', 'pkg/test_x.py', 'pkg/x_test.py', 'lib/foo_spec.rb']) {
      expect(computeComplianceScore(meta({ files: [f] })).checks.tests.status).toBe('pass');
    }
  });
  it('warns, never fails, when no test file in a project with tests', () => {
    const result = computeComplianceScore(meta({ files: ['src/foo.ts'] }));
    expect(result.checks.tests.status).toBe('warn');
  });
  it('warns when project has no test infrastructure', () => {
    const ctx: RepoContext = { hasTestInfrastructure: false };
    const result = computeComplianceScore(meta({ files: ['src/foo.ts'] }), ctx);
    expect(result.checks.tests.status).toBe('warn');
  });
});

describe('title check', () => {
  it('passes a Conventional Commits title within budget', () => {
    expect(computeComplianceScore(meta({ title: 'feat: add login' })).checks.title.status).toBe('pass');
    expect(computeComplianceScore(meta({ title: 'fix(api): correct timeout' })).checks.title.status).toBe('pass');
  });
  it('warns on a title that exceeds the byte budget', () => {
    const longTitle = 'feat: ' + 'a'.repeat(TITLE_LENGTH_BUDGET);
    expect(computeComplianceScore(meta({ title: longTitle })).checks.title.status).toBe('warn');
  });
  it('warns on a non-conventional but descriptive title', () => {
    expect(
      computeComplianceScore(meta({ title: 'Adding the login feature with OAuth support' })).checks.title.status,
    ).toBe('warn');
  });
  it('fails on vague placeholders', () => {
    for (const t of ['WIP', 'asdfasdf', 'Update file.js', 'test']) {
      expect(computeComplianceScore(meta({ title: t })).checks.title.status).toBe('fail');
    }
  });
});

describe('branch check', () => {
  it('passes a descriptive branch name', () => {
    expect(computeComplianceScore(meta({ branch: 'feature/add-auth' })).checks.branch.status).toBe('pass');
    expect(computeComplianceScore(meta({ branch: 'fix-bug' })).checks.branch.status).toBe('pass');
    expect(computeComplianceScore(meta({ branch: 'issue_123' })).checks.branch.status).toBe('pass');
  });
  it('fails GitHub-default and root branch names', () => {
    expect(computeComplianceScore(meta({ branch: 'patch-1' })).checks.branch.status).toBe('fail');
    expect(computeComplianceScore(meta({ branch: 'main' })).checks.branch.status).toBe('fail');
    expect(computeComplianceScore(meta({ branch: 'master' })).checks.branch.status).toBe('fail');
  });
  it('warns when branch lacks a separator', () => {
    expect(computeComplianceScore(meta({ branch: 'fixthebug' })).checks.branch.status).toBe('warn');
  });
});

describe('rating cutoffs', () => {
  it('rates ≥ 90 as ready', () => {
    expect(computeComplianceScore(meta()).rating).toBe('ready');
  });
  it('rates 75–89 as minor', () => {
    // Drop to minor by warning on title (10-pt category, half = 5pt loss
    // leaves us at 95). Add a second warn (description too short) to push
    // below 90 but stay above 75.
    const result = computeComplianceScore(
      meta({
        title: 'Adding the login feature with OAuth support', // warn (-5pt)
        body: 'Closes #1', // warn (-12.5pt) — no description beyond the reference
      }),
    );
    expect(result.score).toBeGreaterThanOrEqual(RATING_CUTOFFS.minor);
    expect(result.score).toBeLessThan(RATING_CUTOFFS.ready);
    expect(result.rating).toBe('minor');
  });
  it('rates 60–74 as fix_first', () => {
    // Title fails (-10), tests and focused warn (-7.5, -10): start from
    // 100, end ~73.
    const result = computeComplianceScore(
      meta({
        title: 'WIP',
        files: ['src/foo.ts'],
        filesChangedCount: 12,
        additions: 200,
        deletions: 100,
      }),
    );
    expect(result.score).toBeGreaterThanOrEqual(RATING_CUTOFFS.fixFirst);
    expect(result.score).toBeLessThan(RATING_CUTOFFS.minor);
    expect(result.rating).toBe('fix_first');
  });
  it('rates < 60 as significant_work', () => {
    const result = computeComplianceScore(
      meta({
        title: 'WIP',
        body: '',
        files: ['src/foo.ts'],
        branch: 'patch-1',
      }),
    );
    expect(result.score).toBeLessThan(RATING_CUTOFFS.fixFirst);
    expect(result.rating).toBe('significant_work');
  });
});
