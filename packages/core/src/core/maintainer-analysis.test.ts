/**
 * Tests for maintainer-analysis.ts — action hint extraction from maintainer comments.
 */

import { describe, it, expect } from 'vitest';
import { MAINTAINER_REQUESTS } from './__fixtures__/maintainer-request-comments.js';
import { extractMaintainerActionHints } from './maintainer-analysis.js';

describe('labelled demo, tests and docs requests (#2171)', () => {
  it.each(MAINTAINER_REQUESTS)('%j from %j', (hints, comment) => {
    const found = extractMaintainerActionHints(comment, 'approved');
    expect(found.filter((hint) => hint !== 'human_verification_requested')).toEqual(hints);
  });
});

describe('extractMaintainerActionHints', () => {
  it('should return changes_requested when reviewDecision is changes_requested', () => {
    const result = extractMaintainerActionHints(undefined, 'changes_requested');
    expect(result).toContain('changes_requested');
  });

  it('should return empty array when no comment and no changes_requested', () => {
    const result = extractMaintainerActionHints(undefined, 'approved');
    expect(result).toEqual([]);
  });

  it('should detect demo_requested keywords', () => {
    expect(extractMaintainerActionHints('Could you add a screenshot?', 'approved')).toContain('demo_requested');
    expect(extractMaintainerActionHints('Please add a demo', 'approved')).toContain('demo_requested');
    expect(extractMaintainerActionHints('Can you show a before/after?', 'approved')).toContain('demo_requested');
  });

  it('should detect tests_requested keywords', () => {
    expect(extractMaintainerActionHints('Please add tests for this', 'approved')).toContain('tests_requested');
    expect(extractMaintainerActionHints('Missing test coverage here', 'approved')).toContain('tests_requested');
    expect(extractMaintainerActionHints('Write test cases', 'approved')).toContain('tests_requested');
  });

  it('should not detect tests_requested when the request is negated', () => {
    expect(extractMaintainerActionHints("Don't add tests for this, it's just data", 'approved')).not.toContain(
      'tests_requested',
    );
    expect(extractMaintainerActionHints('No need to add a test here', 'approved')).not.toContain('tests_requested');
    expect(extractMaintainerActionHints('Don’t add tests for this', 'approved')).not.toContain('tests_requested');
    for (const body of ['not necessary to add tests', 'there is no need for you to add tests']) {
      expect(extractMaintainerActionHints(body, 'approved')).not.toContain('tests_requested');
    }
    for (const body of [
      'no blockers, add tests please',
      "please don't merge until you add tests",
      'can you skip the refactor and add tests',
    ]) {
      expect(extractMaintainerActionHints(body, 'approved')).toContain('tests_requested');
    }
    expect(extractMaintainerActionHints('Not a blocker. Please add tests for the parser', 'approved')).toContain(
      'tests_requested',
    );
  });

  it('should detect docs_requested keywords', () => {
    expect(extractMaintainerActionHints('Update the documentation', 'approved')).toContain('docs_requested');
    expect(extractMaintainerActionHints('Add docs for the new API', 'approved')).toContain('docs_requested');
  });

  it('should detect rebase_requested keywords', () => {
    expect(extractMaintainerActionHints('Please rebase on main', 'approved')).toContain('rebase_requested');
    expect(extractMaintainerActionHints('This has a merge conflict', 'approved')).toContain('rebase_requested');
  });

  it('should detect multiple hints in one comment', () => {
    const comment = 'Please add a screenshot and also add unit tests for the changes';
    const result = extractMaintainerActionHints(comment, 'changes_requested');
    expect(result).toContain('changes_requested');
    expect(result).toContain('demo_requested');
    expect(result).toContain('tests_requested');
  });

  /**
   * False-positive resistance tests (#1057 M30).
   *
   * These comments mention hint keywords *incidentally* — as past-tense status
   * statements, unrelated context, or quoted patterns — and should NOT trigger
   * action hints. When a test here fails, that means the pattern matcher got
   * looser (or broader) and is now over-detecting. Tighten the rule, not this
   * test.
   *
   * The repo's gold-standard for this style of pinning is
   * anti-llm-policy.test.ts (13+ false-positive-resistance cases).
   */
  describe('false-positive resistance', () => {
    describe('rebase_requested should NOT fire on past-tense rebase mentions', () => {
      // These were the cases the umbrella audit called out — the old
      // `includes('rebase')` matcher fired on them; the word-boundary regex
      // tightening lets them through.
      it.each(['After rebasing this was fine', 'I already rebased onto main', 'The rebaser rewrote history here'])(
        'does not flag %p',
        (comment) => {
          const result = extractMaintainerActionHints(comment, 'approved');
          expect(result).not.toContain('rebase_requested');
        },
      );
    });

    describe('unrelated commentary on hint topics should NOT fire', () => {
      it.each([
        ['demo_requested', 'the screenshot shows the bug'],
        ['tests_requested', 'the existing unit tests pass'],
        ['docs_requested', 'the documentation confused me'],
      ] as const)('does not flag %s on %j', (hint, comment) => {
        expect(extractMaintainerActionHints(comment, 'approved')).not.toContain(hint);
      });
    });

    it('ignores what the maintainer quotes, for every hint', () => {
      const quoted = '> please rebase, add tests, add a screenshot and update the docs\n\nAll done, thanks.';
      expect(extractMaintainerActionHints(quoted, 'approved')).toEqual([]);
    });

    it('stays linear on a long comment that keeps restarting a pattern', () => {
      const started = performance.now();
      for (const text of ['please add the ', 'tests and tests ', 'needs a', 'document ', "don't add tests "]) {
        extractMaintainerActionHints(text.repeat(5000), 'approved');
      }
      for (const lead of ['tests for ', 'please add ', 'the docs ', 'did you check whether ']) {
        extractMaintainerActionHints(lead + 'a'.repeat(50_000), 'approved');
      }
      expect(performance.now() - started).toBeLessThan(3000);
    });

    // Reassure ourselves the tightening didn't break real requests.
    it('still catches real rebase requests after tightening', () => {
      expect(extractMaintainerActionHints('Please rebase', 'approved')).toContain('rebase_requested');
      expect(extractMaintainerActionHints('rebase on main first', 'approved')).toContain('rebase_requested');
      expect(extractMaintainerActionHints('Could you rebase this?', 'approved')).toContain('rebase_requested');
    });
  });
});
