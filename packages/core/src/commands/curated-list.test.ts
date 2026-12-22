/**
 * All commands that edit the curated list must agree on where an entry ends.
 */

import { describe, it, expect } from 'vitest';
import { entryBlockEnd } from './curated-list.js';
import { markIssueAsDone } from './list-mark-done.js';
import { moveIssueToTier } from './list-move-tier.js';
import { findListEntryUrlByPrUrl } from './merge-loop.js';
import { pruneIssueList } from './parse-list.js';

const ISSUE_A = 'https://github.com/foo/bar/issues/1';
const ISSUE_B = 'https://github.com/foo/bar/issues/2';
const PR_A = 'https://github.com/foo/bar/pull/123';

describe('entryBlockEnd', () => {
  it.each([
    ['notes after a blank line', ['- a', '  - one', '', '  - two', '- b'], 4],
    ['notes after several blank lines', ['- a', '', ' ', '\t- two'], 4],
    ['blank lines before the next entry', ['- a', '  - one', '', '- b'], 2],
    ['trailing blank lines', ['- a', '  - one', '', ''], 2],
    ['a sibling of an indented entry', ['  - a', '    - one', '', '  - b'], 2],
  ])('handles %s', (_name, lines, end) => {
    expect(entryBlockEnd(lines, 0)).toBe(end);
  });
});

describe.each([
  ['a note after a blank line', '  - note one\n\n'],
  ['a code block with a blank line', '  ```\n  first\n\n  second\n  ```\n\n'],
])('an entry with %s', (_name, notes) => {
  const status = `  - **In Progress** — PR [#123](${PR_A}) open.\n`;
  const block = `- [A](${ISSUE_A}) — x\n${notes}${status}`;
  const next = `- [B](${ISSUE_B}) — y\n`;

  it('moves as a whole', () => {
    expect(moveIssueToTier(`## Pursue\n\n${next}${block}\n## Skip\n\n`, ISSUE_A, 'skip').content).toBe(
      `## Pursue\n\n${next}\n## Skip\n\n${block}`,
    );
  });

  it('gets its Done line after the last note', () => {
    const opts = { issueUrl: ISSUE_A, prUrl: PR_A, prStatus: 'merged' };
    expect(markIssueAsDone(block + next, opts).content).toBe(
      `- ~~[A](${ISSUE_A}) — x~~\n${notes}${status}  - **Done** — PR [#123](${PR_A}) submitted, merged.\n${next}`,
    );
  });

  it('is found by the merge loop through its last note', () => {
    expect(findListEntryUrlByPrUrl(next + block, PR_A)).toBe(ISSUE_A);
  });

  it('is pruned as a whole, or kept as a whole', () => {
    expect(pruneIssueList(block + next)).toEqual({ pruned: block + next, removedCount: 0 });
    const struck = `- ~~[A](${ISSUE_A}) — x~~\n${notes}${status}`;
    expect(pruneIssueList(struck + next)).toEqual({ pruned: next, removedCount: 1 });
    expect(pruneIssueList(`${block}  - **Skip** — no\n${next}`)).toEqual({ pruned: next, removedCount: 1 });
  });
});
