/**
 * Tests for checklist-analysis.ts — PR body checklist analysis and conditional item filtering.
 */

import { describe, it, expect } from 'vitest';
import { isConditionalChecklistItem, analyzeChecklist } from './checklist-analysis.js';

describe('isConditionalChecklistItem', () => {
  it('should detect "(if the PR is ...)" patterns', () => {
    expect(isConditionalChecklistItem('- [ ] Update docs (if the PR changes API)')).toBe(true);
  });

  it('should detect "if applicable"', () => {
    expect(isConditionalChecklistItem('- [ ] Add tests if applicable')).toBe(true);
  });

  it('should detect "if needed"', () => {
    expect(isConditionalChecklistItem('- [ ] Update changelog if needed')).toBe(true);
  });

  it('should detect "(optional)"', () => {
    expect(isConditionalChecklistItem('- [ ] Screenshot (optional)')).toBe(true);
  });

  it('should detect "N/A"', () => {
    expect(isConditionalChecklistItem('- [ ] N/A - not applicable')).toBe(true);
  });

  it('should detect "not applicable"', () => {
    expect(isConditionalChecklistItem('- [ ] Not applicable for this change')).toBe(true);
  });

  it('should return false for non-conditional items', () => {
    expect(isConditionalChecklistItem('- [ ] Add unit tests')).toBe(false);
    expect(isConditionalChecklistItem('- [ ] Update documentation')).toBe(false);
  });
});

/** Semver options as in the #1853 template, with `ticked` checked (or none). */
function semverRun(ticked: 'patch' | 'minor' | null): string[] {
  const box = (option: 'patch' | 'minor') => (ticked === option ? 'x' : ' ');
  return [
    `- [${box('patch')}] **Patch**: bug fix, no new surface`,
    `- [${box('minor')}] **Minor**: additive (new flag/subcommand/MCP tool/config key,`,
    '      new agent harness or provider)',
    '- [ ] **Major (breaking)**: on-disk format, removed/renamed surface, or',
    '      breaking MCP schema change',
  ];
}

describe('analyzeChecklist', () => {
  it('should return no incomplete for empty body', () => {
    const result = analyzeChecklist('');
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toBeUndefined();
  });

  it('should return no incomplete when no checkboxes exist', () => {
    const result = analyzeChecklist('Just some regular text\n- a bullet point');
    expect(result.hasIncompleteChecklist).toBe(false);
  });

  it('should return no incomplete when all checkboxes are checked', () => {
    const body = '- [x] Task 1\n- [x] Task 2\n- [x] Task 3';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toEqual({ checked: 3, total: 3 });
  });

  it('should detect incomplete checklist with unchecked items', () => {
    const body = '- [x] Task 1\n- [ ] Task 2\n- [x] Task 3';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(true);
    expect(result.checklistStats).toEqual({ checked: 2, total: 3 });
  });

  it('should exclude conditional items from incomplete count', () => {
    const body = '- [x] Required task\n- [ ] Optional screenshot (if applicable)\n- [ ] Migration (optional)';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toEqual({ checked: 1, total: 1 });
  });

  it('should flag when non-conditional items are unchecked', () => {
    const body = '- [x] Done\n- [ ] Required task\n- [ ] Optional (if applicable)';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(true);
  });

  it('should handle case-insensitive [X] checkbox', () => {
    const body = '- [X] Task A\n- [x] Task B';
    const result = analyzeChecklist(body);
    expect(result.hasIncompleteChecklist).toBe(false);
    expect(result.checklistStats).toEqual({ checked: 2, total: 2 });
  });

  describe('type-of-change radio groups (#1718)', () => {
    it('should not flag incomplete when at least one box is checked in a "Type of Change" section', () => {
      const body = [
        '## Type of Change',
        '- [x] Bug fix',
        '- [ ] Feature',
        '- [ ] Documentation',
        '- [ ] Performance improvement',
        '- [ ] Refactor',
        '- [ ] Other',
        '',
        '## Checklist',
        '- [x] Tests added',
        '- [x] Docs updated',
        '- [x] Linted',
        '- [x] Changelog updated',
        '- [x] Code review done',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });

    it('should flag incomplete when no box is checked in a "Type of Change" section', () => {
      const body = ['## Type of Change', '- [ ] Bug fix', '- [ ] Feature', '- [ ] Other'].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(true);
    });

    it('should treat "Kind of Change" heading as a radio group', () => {
      const body = ['## Kind of Change', '- [x] Enhancement', '- [ ] Bug fix', '- [ ] Other'].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });
  });

  describe('leave-unchecked sections (#1718)', () => {
    it('should skip all boxes in a section preceded by "Leave unchecked where not applicable"', () => {
      // Directus-style: blockquote note at top of section, most boxes unchecked by design
      const body = [
        '## Checklist',
        '',
        '> Leave unchecked where not applicable',
        '',
        '- [x] I have read the contributing guidelines',
        '- [ ] Tests have been added',
        '- [ ] Documentation has been updated',
        '- [ ] Migration script included',
        '- [ ] Breaking change noted',
        '- [ ] Changelog entry added',
        '- [ ] Screenshots attached',
        '- [ ] Performance impact assessed',
        '- [ ] Security review done',
        '- [ ] Accessibility checked',
        '- [ ] i18n strings updated',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });

    it('should skip boxes when note says "leave unchecked if not applicable"', () => {
      const body = [
        '## Checklist',
        '> Leave unchecked if not applicable',
        '- [x] Tests added',
        '- [ ] Migration included',
        '- [ ] Screenshots attached',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });

    it('should still flag a normal incomplete checklist without a leave-unchecked note', () => {
      const body = [
        '## Checklist',
        '- [x] Tests added',
        '- [ ] Documentation updated',
        '- [ ] Changelog entry added',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(true);
    });
  });

  describe('pick-one groups (#1760)', () => {
    it('should not flag incomplete when exactly one box is checked under a pick-one comment', () => {
      // Scenario from the issue: release-impact section with "Check exactly one."
      const body = [
        '## Release impact',
        '<!-- Check exactly one. -->',
        '- [ ] **Patch** — bug fix, no new surface',
        '- [x] **Minor** — additive: new flag/subcommand/...',
        '- [ ] **Major (breaking)** — ...',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });

    it('should flag incomplete when no box is checked in a pick-one group', () => {
      const body = [
        '## Release impact',
        '<!-- Check exactly one. -->',
        '- [ ] Patch',
        '- [ ] Minor',
        '- [ ] Major',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(true);
    });

    it('should recognise "pick one of" phrasing (via "pick one" match)', () => {
      const body = [
        '## Change type',
        '<!-- Pick one of the following. -->',
        '- [x] Bug fix',
        '- [ ] Feature',
        '- [ ] Refactor',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });

    it('should NOT exempt when comment says "one of" without a pick/choose verb (avoids prose false positive)', () => {
      // "Complete one of the following only if it applies" — explanatory prose, not a radio group
      const body = [
        '## Optional steps',
        '<!-- Complete one of the following only if it applies to your change. -->',
        '- [x] I added unit tests',
        '- [ ] I updated integration tests',
        '- [ ] Existing tests already cover this',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(true);
    });

    it('should recognise "pick one" phrasing', () => {
      const body = ['## Severity', '<!-- pick one -->', '- [ ] Low', '- [x] Medium', '- [ ] High'].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });

    it('should recognise "choose one" phrasing', () => {
      const body = ['## Impact', '<!-- choose one -->', '- [ ] Low', '- [ ] Medium', '- [x] High'].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });

    it('should still flag incomplete required items outside the pick-one group', () => {
      const body = [
        '## Release impact',
        '<!-- Check exactly one. -->',
        '- [ ] Patch',
        '- [x] Minor',
        '- [ ] Major',
        '',
        '## Checklist',
        '- [x] Tests added',
        '- [ ] Docs updated',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(true);
    });

    it('should tolerate a blank line between the pick-one comment and the checkbox run', () => {
      const body = [
        '## Release impact',
        '<!-- Check exactly one. -->',
        '',
        '- [ ] Patch',
        '- [x] Minor',
        '- [ ] Major',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
    });
  });

  describe('release-impact heading without a pick-one comment (#1853)', () => {
    it('does not flag the unchosen semver options when one is ticked', () => {
      const body = [
        '## Release impact',
        '',
        ...semverRun('patch'),
        '',
        '- [x] The base branch matches: `main` for a patch, the standing feature',
        '      branch for minor or major work.',
      ].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(false);
      expect(result.checklistStats).toEqual({ checked: 2, total: 2 });
    });

    it('flags the group when no semver option is ticked', () => {
      const body = ['## Release impact', '', ...semverRun(null)].join('\n');
      expect(analyzeChecklist(body).hasIncompleteChecklist).toBe(true);
    });

    it('still counts unticked boxes after the semver run', () => {
      const body = ['## Release impact', '', ...semverRun('minor'), '', '- [ ] The base branch matches.'].join('\n');
      const result = analyzeChecklist(body);
      expect(result.hasIncompleteChecklist).toBe(true);
      expect(result.checklistStats).toEqual({ checked: 1, total: 2 });
    });

    it('counts a required box placed directly after the options with no blank line', () => {
      const body = ['## Release impact', ...semverRun('patch'), '- [ ] The base branch matches.'].join('\n');
      expect(analyzeChecklist(body).checklistStats).toEqual({ checked: 1, total: 2 });
    });

    it('still exempts the options when Patch and the base-branch box are both ticked', () => {
      const body = ['## Release impact', ...semverRun('patch'), '- [x] The base branch matches.'].join('\n');
      expect(analyzeChecklist(body).hasIncompleteChecklist).toBe(false);
    });

    it('handles options separated by blank lines', () => {
      const body = ['## Release impact', '', '- [ ] **Patch**', '', '- [x] **Minor**', '', '- [ ] **Major**'].join(
        '\n',
      );
      expect(analyzeChecklist(body).hasIncompleteChecklist).toBe(false);
    });

    it('does not exempt ordinary boxes under a version-bump heading', () => {
      const body = [
        '## Version bump checklist',
        '- [x] Bumped version in package.json',
        '- [ ] Updated CHANGELOG',
        '- [ ] Tagged the release',
      ].join('\n');
      expect(analyzeChecklist(body).checklistStats).toEqual({ checked: 1, total: 3 });
    });

    it('counts a nested sub-box under the chosen option', () => {
      const body = ['## Release impact', '- [x] **Minor**: new flag', '  - [ ] Documented the new flag in README'].join(
        '\n',
      );
      expect(analyzeChecklist(body).hasIncompleteChecklist).toBe(true);
    });
  });
});

const H = ['## Checklist', '- [x] Tests pass'];
const stats = (body: string[]) => analyzeChecklist(body.join('\n'));
const isIncomplete = (body: string[]): boolean => stats(body).hasIncompleteChecklist;

describe('analyzeChecklist: boxes as GitHub renders them (#2167)', () => {
  it('counts unchecked boxes on CRLF lines', () => {
    expect(analyzeChecklist('## Checklist\r\n- [x] Tests\r\n- [ ] Changelog\r\n- [ ] Docs page')).toEqual({
      hasIncompleteChecklist: true,
      checklistStats: { checked: 1, total: 3 },
    });
  });

  it.each(['-', '*', '+'])('counts "%s" boxes, nested and quoted ones too', (bullet) => {
    const boxes = [`${bullet} [x] Ran it`, `  ${bullet} [ ] On staging`, `> ${bullet} [ ] Asked ops`];
    expect(stats(boxes).checklistStats).toEqual({ checked: 1, total: 3 });
    expect(stats([...H, `${bullet} [ ] optional: a screenshot`]).checklistStats).toEqual({ checked: 1, total: 1 });
    expect(stats(['## Release impact', `${bullet} [x] Minor`, `${bullet} [ ] Major`]).checklistStats).toEqual({
      checked: 1,
      total: 1,
    });
  });

  it.each([
    ['an HTML comment', ['<!--', '- [ ] Example task', '# Not a heading', '-->']],
    ['a code fence', ['```md', '- [ ] Example task', '```']],
    ['a link that looks like a box', ['- [x](https://example.com)', '- [ ](https://example.com)']],
  ])('does not count a box in %s', (_name, lines) => {
    expect(stats([...H, ...lines])).toEqual({
      hasIncompleteChecklist: false,
      checklistStats: { checked: 1, total: 1 },
    });
  });

  it('still counts the boxes between two stray backticks', () => {
    expect(stats(["- [x] Don't use ` here", '- [ ] Real task', '- [ ] Nor ` here']).checklistStats).toEqual({
      checked: 1,
      total: 3,
    });
  });

  it.each([
    ['triple backticks', '- [x] Logs go in triple backticks (```)', ['```', 'log output', '```']],
    ['a comment opener', '- [x] Escapes a literal <!-- now', ['<!-- template note -->']],
  ])('still counts the boxes between %s in an item and a later block', (_name, first, block) => {
    expect(stats([first, '- [ ] Real task', '', ...block]).checklistStats).toEqual({ checked: 1, total: 2 });
  });

  it('does not count a box in a longer fence that shows a shorter one', () => {
    expect(isIncomplete([...H, '````md', '```', '- [ ] Example', '```', '- [ ] Example', '````'])).toBe(false);
  });

  it.each([
    ['(', `- [ ] ${'('.repeat(60_000)}`],
    ['spaces', `- [ ] a${' '.repeat(60_000)}b`],
    ['!', `- [ ] a${'!'.repeat(60_000)}b`],
  ])('reads a box line of nothing but %s quickly', (_name, line) => {
    const start = performance.now();
    analyzeChecklist(line);
    expect(performance.now() - start).toBeLessThan(200);
  });

  it('keeps a comment that exempts its own box, and counts a box whose text is code', () => {
    expect(isIncomplete([...H, '- [ ] Changelog <!-- if applicable -->'])).toBe(false);
    expect(isIncomplete([...H, '- [ ] `pnpm test`'])).toBe(true);
  });
});

describe('analyzeChecklist: pick-one groups nothing introduces (#2195)', () => {
  it.each([
    ['yes / no', ['Does this break the API?', '- [ ] Yes', '- [x] No']],
    ['decorated answers', ['- [x] **Yes**, see below', '- [ ] No ❌', '- [ ] N/A']],
    ['platforms with versions', ['Tested on', '* [x] macOS 14.2', '* [ ] Windows 11', '* [ ] Linux (Ubuntu)']],
    [
      'kinds of change',
      ['- [x] Bug fix (non-breaking change)', '- [ ] New feature', '- [ ] Breaking change', '- [ ] Documentation'],
    ],
    ['release levels', ['- [x] Patch', '- [ ] Minor: new API', '- [ ] Major']],
    ['answers nested under a task', ['- [x] Ran the benchmarks', '  - [x] Yes', '  - [ ] No']],
  ])('treats %s as pick-one', (_name, lines) => {
    expect(isIncomplete(lines)).toBe(false);
  });

  it.each([
    ['short task labels', ['- [x] Tests', '- [ ] Docs']],
    ['task-like kinds beside one real kind', ['- [x] Bug fix', '- [ ] Tests', '- [ ] Docs']],
    [
      'tasks named by commit type',
      ['- [x] Fix: null deref', '- [ ] Refactor: split the lexer', '- [ ] Test: cover it'],
    ],
    ['tasks named by platform', ['- [x] iOS: add share sheet', '- [ ] Android: add share sheet']],
    ['answers mixed with a task', ['- [x] Yes', '- [ ] No', '- [ ] Changelog updated']],
    ['a question nobody answered', [...H, '', '- [ ] Yes', '- [ ] No']],
    ['two boxes ticked', ['- [x] Yes', '- [x] No', '- [ ] Not sure']],
    ['a lone unticked box', [...H, '', '- [ ] Yes']],
  ])('still counts %s', (_name, lines) => {
    expect(isIncomplete(lines)).toBe(true);
  });
});

describe('analyzeChecklist: conditional lead-in lines and inline annotations (#1796)', () => {
  describe('lead-ins that condition on the change exempt the boxes directly below', () => {
    it.each([
      'If you add a dependency:',
      'If you changed the public API:',
      'When this change touches the schema:',
      'Only if you modified the manifest:',
      'If the PR adds a new integration:',
      'If the code adds a dependency:',
      'IF THE CODE ADDS X:',
    ])('%s', (leadIn) => {
      expect(stats([...H, leadIn, '- [ ] Updated docs', '- [ ] Updated requirements'])).toEqual({
        hasIncompleteChecklist: false,
        checklistStats: { checked: 1, total: 1 },
      });
    });
  });

  describe('template lead-ins: a clause ending in a change verb, or "the code <verb>"', () => {
    it.each([
      'If user-exposed functionality is added or changed:',
      'when the code communicates with third-party tools:',
      'Only if dependencies are updated:',
    ])('exempts the run after "%s" and one blank line', (leadIn) => {
      expect(stats([leadIn, '', '- [x] Applicable work completed', '- [ ] Conditional work'])).toEqual({
        hasIncompleteChecklist: false,
        checklistStats: { checked: 1, total: 1 },
      });
    });

    it('handles multiple conditional runs in the reported template', () => {
      const body = [
        '## Checklist',
        '- [x] The code change is tested and works locally.',
        '- [x] Tests have been added.',
        '',
        'If user exposed functionality or configuration variables are added/changed:',
        '',
        '- [ ] Documentation added/updated for the docs site',
        '',
        'If the code communicates with devices, web services, or third-party tools:',
        '',
        '- [ ] The manifest file has all fields filled out correctly.',
        '- [ ] New dependencies have been added to the requirements file.',
        '- [ ] A diff between dependency versions is included.',
      ];
      expect(stats(body)).toEqual({ hasIncompleteChecklist: false, checklistStats: { checked: 2, total: 2 } });
    });

    it.each([
      ['with no blank line', ['If dependencies are updated:', '- [ ] Updated requirements']],
      ['"the code changes" with one blank line', ['If the code changes:', '', '- [ ] Updated docs']],
    ])('exempts a template lead-in %s', (_name, lines) => {
      expect(isIncomplete([...H, ...lines])).toBe(false);
    });

    it('omits stats when every checkbox belongs to a conditional run', () => {
      expect(
        stats(['If dependencies change:', '', '- [ ] Update requirements', '- [ ] Add a dependency diff']),
      ).toEqual({ hasIncompleteChecklist: false });
    });

    it.each([
      [
        'two blank lines after the lead-in',
        [...H, 'If dependencies are updated:', '', '', '- [ ] Updated requirements'],
      ],
      ['a change verb before the end of the clause', [...H, 'If files are added to the repo:', '- [ ] Updated docs']],
      ['an agreement box', [...H, 'If configuration variables are changed:', '', '- [ ] I signed the CLA']],
      ['"changes" as a noun after a gerund', [...H, 'When submitting changes:', '', '- [ ] I ran the linter']],
      [
        '"changes" after a possessive',
        [...H, 'If you have questions about your changes:', '', '- [ ] Read CONTRIBUTING'],
      ],
      ['"updates" as a noun', [...H, 'If you need help with updates:', '', '- [ ] Ran the tests']],
      ['"the code is"', [...H, 'When the code is complete:', '', '- [ ] Ran the test suite']],
      ['"the code looks"', [...H, 'If the code looks good to you:', '- [ ] Approved the PR']],
    ])('still counts %s', (_name, body) => {
      expect(isIncomplete(body)).toBe(true);
    });
  });

  describe('everything else still counts', () => {
    it.each([
      ['a help lead-in', [...H, 'If you have questions:', '- [ ] I have read CONTRIBUTING']],
      ['a help lead-in with a change verb later', [...H, 'If you need help adding a feature:', '- [ ] Ran the tests']],
      ['a role lead-in', [...H, 'If you are a maintainer:', '- [ ] Ran release script']],
      ['a non-change lead-in', [...H, 'When filing a bug:', '- [ ] Attached logs']],
      ['"this PR" without a change verb', [...H, 'If this PR is a draft:', '- [ ] Ran the tests']],
      ['"the code of conduct"', [...H, 'If the code of conduct applies to you:', '- [ ] Read the docs']],
      [
        'the subject is not you/PR/change/code',
        [...H, 'Only if the schema changed, run it:', '- [ ] Ran the migration'],
      ],
      ['a blank line after the lead-in', [...H, 'If you add a dependency:', '', '- [ ] Updated requirements']],
      [
        'five blank lines after the lead-in',
        [...H, 'If the code adds a dependency:', '', '', '', '', '', '- [ ] Docs'],
      ],
      ['a plain bullet before the box', [...H, 'If the code adds X:', '- Note: see docs', '- [ ] Updated docs']],
      [
        'a nested box below the run',
        [...H, 'If the code adds a dependency:', '- [ ] Updated requirements', '  - [ ] Ran the audit'],
      ],
      [
        'an honor-system box after a blank',
        [...H, 'To help with the load of incoming pull requests:', '', '- [ ] Reviewed two PRs'],
      ],
    ])('%s', (_name, body) => {
      expect(isIncomplete(body)).toBe(true);
    });

    it('counts only the nested box, not the top-level run above it', () => {
      expect(
        stats([...H, 'If the code adds a dependency:', '- [ ] Updated requirements', '  - [ ] Ran the audit'])
          .checklistStats,
      ).toEqual({ checked: 1, total: 2 });
    });
  });

  describe('agreement boxes are never exempt', () => {
    it.each([
      ['under a change lead-in', [...H, 'If you changed the API, I signed the CLA:', '- [ ] I signed the CLA']],
      [
        'code of conduct under a change lead-in',
        [...H, 'If you add a feature:', '- [ ] I agree to the Code of Conduct'],
      ],
      ['licence under a change lead-in', [...H, 'If the PR adds files:', '- [ ] New files carry the license header']],
      ['with a "(Not run: ...)" annotation', [...H, '- [ ] Signed the CLA (Not run: will do later)']],
      ['with a nested-paren "(Skipped: ...)"', [...H, '- [ ] Signed the CLA (Skipped: no, really (see notes))']],
      ['with "(if applicable)"', [...H, '- [ ] I signed the CLA (if applicable)']],
      ['"Signoff" as one word', [...H, 'If you add a feature:', '- [ ] Signoff added to every commit']],
      ['a DCO box', [...H, 'If dependencies are updated:', '', '- [ ] DCO']],
      ['"Signed-off-by" with "(if applicable)"', [...H, '- [ ] Signed-off-by line added (if applicable)']],
    ])('%s', (_name, body) => {
      expect(isIncomplete(body)).toBe(true);
    });
  });

  it('exempts a box annotated "(Not run: <reason>)" or "(Skipped: <reason>)"', () => {
    expect(
      stats([
        ...H,
        '- [x] Lint passes',
        '- [ ] Passed the story run for the changes. (Not run: no visual change, covered by the new UI test.)',
        '- [ ] Benchmarks (Skipped: no hot path touched)',
      ]),
    ).toEqual({ hasIncompleteChecklist: false, checklistStats: { checked: 2, total: 2 } });
  });

  it.each([
    '- [ ] Docs updated (not done - will add before merge)',
    '- [ ] Benchmarks (Skipped: )',
    '- [ ] Benchmarks (Skipped - no hot path)',
    '- [ ] Ran the e2e suite. Not run: needs token',
  ])('still counts %s', (box) => {
    expect(isIncomplete([...H, box])).toBe(true);
  });
});
