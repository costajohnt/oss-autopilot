/**
 * Issue #2191: every copy of a finished issue is finished, an entry that only
 * mentions an issue is not its entry, and blank lines do not split notes off.
 */

import { describe, it, expect } from 'vitest';
import { markIssueAsDone } from './list-mark-done.js';
import { moveIssueToTier } from './list-move-tier.js';
import { findListEntryUrlByPrUrl } from './merge-loop.js';
import { parseIssueList, pruneIssueList } from './parse-list.js';

const issueUrl = (n: number): string => `https://github.com/o/r/issues/${n}`;
const prUrl = (n: number): string => `https://github.com/o/r/pull/${n}`;
const link = (n: number): string => `[Fix ${n}](${issueUrl(n)})`;
const prLink = (n: number): string => `[#${n}](${prUrl(n)})`;
const IN_PROGRESS = `  - **In Progress** — PR ${prLink(9)}\n`;
const DONE = `  - **Done** — PR ${prLink(9)} submitted, merged.\n`;

const unchanged = (content: string): ReturnType<typeof pruneIssueList> => ({ pruned: content, removedCount: 0 });
const availableIn = (content: string): number[] => parseIssueList(content).available.map((item) => item.number);

/** What the merge loop does for one merged PR. */
function closeMergeLoop(content: string): string {
  const url = findListEntryUrlByPrUrl(content, prUrl(9));
  return url ? markIssueAsDone(content, { issueUrl: url, prUrl: prUrl(9), prStatus: 'merged' }).content : content;
}

describe('an entry that only mentions the issue (part 1)', () => {
  const mention = `- [Fix A](${issueUrl(2)}) - related to ${issueUrl(3)}\n`;
  const own = `- [Fix B](${issueUrl(3)})\n`;
  const struck = `- ~~[Fix B](${issueUrl(3)})~~\n`;

  it('is left alone by mark-done, move, the merge loop and prune', () => {
    const options = { issueUrl: issueUrl(3), prUrl: prUrl(9), prStatus: 'merged' };
    expect(markIssueAsDone(mention + own, options).content).toBe(mention + struck + DONE);
    expect(moveIssueToTier(`${mention + own}## Skip\n`, issueUrl(3), 'skip')).toMatchObject({
      content: `${mention}## Skip\n${own}`,
      count: 1,
    });
    expect(closeMergeLoop(mention + own + IN_PROGRESS)).toBe(mention + struck + IN_PROGRESS + DONE);
    expect(pruneIssueList(mention + struck)).toEqual({ pruned: mention, removedCount: 1 });
  });

  it('does not take the blocker in a link title for the issue', () => {
    const entry = `- [Blocked by the parser](${issueUrl(3)}): ${link(1)}\n`;
    const options = { issueUrl: issueUrl(3), prUrl: prUrl(9), prStatus: 'merged' };
    expect(markIssueAsDone(entry, options)).toMatchObject({ content: entry, reasonCode: 'not-found' });
  });

  it.each(['Block rendering', '[Bug] Crash after upload', 'Require a login'])(
    'is not confused by the title %j, which is no blocker',
    (title) => {
      const entry = `- [${title}](${issueUrl(3)}) - related to ${issueUrl(2)}\n`;
      const options = { issueUrl: issueUrl(3), prUrl: prUrl(9), prStatus: 'merged' };
      expect(markIssueAsDone(entry, options).marked).toBe(true);
      expect(moveIssueToTier(entry, issueUrl(3), 'skip').moved).toBe(true);
      expect(findListEntryUrlByPrUrl(entry + IN_PROGRESS, prUrl(9))).toBe(issueUrl(3));
      expect(pruneIssueList(`${entry}- [x] ${link(3)}\n- ${link(1)}\n`).pruned).toBe(`- ${link(1)}\n`);
    },
  );

  it('does not make the merge loop strike the blocker of the entry with the PR note', () => {
    const content = `- ${link(2)}\n- Blocked by ${link(2)}: ${link(1)}\n${IN_PROGRESS}`;
    expect(closeMergeLoop(content)).toBe(content);
  });
});

describe('a blank line before the notes (part 3)', () => {
  const first = `- [Fix A](${issueUrl(2)})\n\n`;
  const second = `[Fix B](${issueUrl(3)})`;
  const note = '\n  - **Merged** in #9\n';

  it('does not split them from their entry', () => {
    expect(pruneIssueList(`${first}- [x] ${second}\n${note}`)).toEqual({
      pruned: first.trimEnd() + '\n',
      removedCount: 1,
    });
    expect(moveIssueToTier(`${first}- [x] ${second}\n${note}## Skip\n`, issueUrl(3), 'skip').content).toBe(
      `${first}## Skip\n- [x] ${second}\n${note}`,
    );
    const options = { issueUrl: issueUrl(3), prUrl: prUrl(9), prStatus: 'merged' };
    expect(markIssueAsDone(`${first}- ${second}\n${note}`, options).content).toBe(
      `${first}- ~~${second}~~\n${note}${DONE}`,
    );
    expect(closeMergeLoop(`${first}- ${second}\n\n${IN_PROGRESS}`)).toBe(
      `${first}- ~~${second}~~\n\n${IN_PROGRESS}${DONE}`,
    );
  });
});

describe('prune and an issue that is listed twice (part 2)', () => {
  const other = `- ${link(1)}\n`;

  it.each([
    ['a skip note', `- ${link(3)}\n  - **Skip** — no\n`],
    ['a strike', `- ~~${link(3)}~~\n`],
    ['a ticked box', `- [x] ${link(3)}\n`],
    ['a done tag', `- ${link(3)} — Done\n`],
  ])('removes every copy when one is finished by %s, in either order', (_name, finished) => {
    const live = `- ${link(3)} — see ${link(1)}\n  - **Pursue (8/10)** — go\n`;
    for (const copies of [live + finished, finished + live]) {
      expect(availableIn(other + copies)).toEqual([1]);
      expect(pruneIssueList(other + copies)).toEqual({ pruned: other, removedCount: 2 });
    }
  });

  it.each(['  - **Hold** — parked\n', '  - **In Progress** — draft\n', '  - Score 9/10\n'])(
    'removes a copy with the note %j too: the finished copy already decides',
    (note) => {
      expect(pruneIssueList(`${other}- ${link(3)}\n${note}- ~~${link(3)}~~\n`)).toEqual({
        pruned: other,
        removedCount: 2,
      });
    },
  );

  it.each(['  - **Hold** — parked\n', '  - **Skipped — covered**\n', '  - **Merged upstream fix is not enough**\n'])(
    'keeps both copies when one only has the note %j, which prune does not delete on',
    (note) => {
      const content = `- ${link(3)}\n- ${link(3)}\n${note}`;
      expect(pruneIssueList(content)).toEqual(unchanged(content));
    },
  );

  it('removes only the low-score copy: a score is a rating, and the issue stays available', () => {
    const high = `- ${link(3)}\n  - Score 8/10\n`;
    const content = `- ${link(3)}\n  - Score 3/10\n${high}`;
    expect(availableIn(content)).toEqual([3]);
    expect(pruneIssueList(content)).toEqual({ pruned: high, removedCount: 1 });
  });

  it('handles PR entries, numbered entries and entries under a repo bullet', () => {
    const content = `${other}1. ${link(3)}\n- o/r\n  - ${link(3)}\n- ${prLink(9)}\n- [x] ${link(3)}\n- [x] ${prLink(9)}\n`;
    expect(pruneIssueList(content)).toEqual({ pruned: `${other}- o/r\n`, removedCount: 5 });
  });

  it.each([
    ['mentions it', `- ${link(1)} — see ${link(3)}\n`],
    ['waits for it', `- Blocked by ${link(3)}: ${link(1)}\n`],
    ['waits for it, in the link title', `- [Blocked by #3](${issueUrl(3)}): ${link(1)}\n`],
    ['waits for it, by title', `- [Blocked by Fix 3](${issueUrl(3)}) refactor the parser\n`],
    ['waits for it, without another URL', `- Blocked by ${link(3)}: refactor the parser\n`],
    ['follows up on it', `- Follow-up to ${link(3)}: ${link(1)}\n`],
    ['is a chore about it', `- Blog post about ${link(3)}\n`],
    ['goes on to another issue', `- ${link(3)} is done, next: ${link(1)}\n`],
    ['points to another issue', `- ~~${link(3)}~~ see ${link(1)}\n`],
    ['replaces it', `- ~~${link(3)}~~ replaced by ${link(1)}\n`],
    ['has it as a note', `- ${link(1)}\n  - ${link(3)}\n`],
    ['shows it in code', `\`\`\`\n- ${link(3)}\n\`\`\`\n`],
    ['has a longer number', `- ${link(33)}\n`],
  ])('keeps an entry that only %s', (_name, entry) => {
    expect(pruneIssueList(`${entry}- [x] ${link(3)}\n`)).toEqual({ pruned: entry, removedCount: 1 });
  });

  it('keeps an issue entry that opens with a finished PR', () => {
    const entry = `- ${prLink(9)} broke this: ${link(1)}\n`;
    expect(pruneIssueList(`${entry}- [x] ${prLink(9)}\n`)).toEqual({ pruned: entry, removedCount: 1 });
  });

  it.each(['[x] Comment on %', '~~Ask the maintainer about %~~', `[x] Duplicate of %: ${link(1)}`])(
    'does not finish an issue by the finished chore "%s"',
    (chore) => {
      const entry = `- ${link(3)}\n  - **Score 8/10** — root cause in lexer.ts\n`;
      expect(pruneIssueList(`${entry}- ${chore.replaceAll('%', link(3))}\n`)).toEqual({
        pruned: entry,
        removedCount: 1,
      });
    },
  );

  it.each(['✅ Done: %', 'Done 2026-08-01 — %', '**Done** — %', '[x] **%**', '~~[ ] %~~'])(
    'finishes every copy by the entry "%s"',
    (entry) => {
      const content = `${other}- ${link(3)}\n- ${entry.replaceAll('%', link(3))}\n`;
      expect(pruneIssueList(content)).toEqual({ pruned: other, removedCount: 2 });
    },
  );

  it.each([
    ['a note of a live entry', `- ${link(1)}\n  - [x] ${link(3)}\n`],
    ['code', `\`\`\`\n- [x] ${link(3)}\n\`\`\`\n`],
  ])('does not take a finished copy in %s for the entry', (_name, text) => {
    const content = `${text}- ${link(3)}\n`;
    expect(pruneIssueList(content)).toEqual(unchanged(content));
  });
});

describe('parseIssueList reads entries the way prune does', () => {
  it('ignores entries, headings and notes in a fenced code block', () => {
    const fence = `\`\`\`md\n## Queued\n- ${link(3)}\n  - **Skip** — sample\n\`\`\`\n`;
    const content = `## Pursue\n- ${link(1)}\n${fence}- ${link(2)}\n`;
    expect(parseIssueList(content)).toMatchObject({ availableCount: 2, completedCount: 0, blockedCount: 0 });
    expect(parseIssueList(content).available.map((item) => item.tier)).toEqual(['Pursue', 'Pursue']);
    expect(availableIn(content.replaceAll('\n', '\r\n'))).toEqual([1, 2]);
  });

  it.each(['', '  '])('credits a note under a PR entry to that entry, with the list indented by %j', (indent) => {
    const content =
      `${indent}- ${link(1)}\n${indent}- ${prLink(9)} mine\n` +
      `${indent}  - **Merged** — Score 2/10\n${indent}  - fixes ${link(3)}\n${indent}- ${link(2)}\n`;
    const parsed = parseIssueList(content);
    expect(parsed).toMatchObject({ availableCount: 2, completedCount: 0 });
    expect(parsed.available.map((item) => [item.number, item.score])).toEqual([
      [1, undefined],
      [2, undefined],
    ]);
  });

  it('credits a note under a bullet without a URL to that bullet, and reads the issues under it', () => {
    const content = `- ${link(1)}\n- o/r\n  - ${link(2)}\n    - **Skip** — no\n- Idea\n  - **Skip** — no\n`;
    const parsed = parseIssueList(content);
    expect(parsed.available.map((item) => item.number)).toEqual([1]);
    expect(parsed.completed.map((item) => item.number)).toEqual([2]);
  });

  it.each([
    [`**Merged** — ${prLink(9)}`, 'completed'],
    [`**Blocked** by ${prLink(9)}`, 'blocked'],
    [`Competing PR ${prLink(9)}\n  - **Skip** — covered`, 'completed'],
  ] as const)('still reads %j beside an equally indented entry as its note', (note, bucket) => {
    expect(parseIssueList(`  - ${link(1)}\n  - ${note}\n`)[bucket].map((item) => item.number)).toEqual([1]);
  });

  it('does not let a fence that is never closed hide the rest of the list', () => {
    expect(availableIn(`- ${link(1)}\n  \`\`\`sh\n  npm test\n\n- ${link(2)}\n`)).toEqual([1, 2]);
  });
});

describe('long runs of spaces', () => {
  const spaces = ' '.repeat(100_000);

  // At this length quadratic matching takes seconds, and linear a few milliseconds
  it.each([
    ['in a title', `- ${link(1)} a${spaces}b\n`],
    ['after the link', `- ${link(1)}${spaces}b\n`],
    ['after a dash', `- ${link(1)} -${spaces}b\n`],
    ['before the link', `- a${spaces}${link(1)}\n`],
    ['in a note', `- ${link(1)}\n  - a${spaces}b\n`],
    ['after a score', `- ${link(1)}\n  - Score${spaces}b 8/10\n`],
    ['after a bold tag', `- ${link(1)}\n  - **Maybe**${spaces}b\n`],
    ['after a heading', `##${spaces}b\n- ${link(1)}\n`],
  ])('%s are read in linear time', (_name, content) => {
    const start = performance.now();
    expect(availableIn(content)).toEqual([1]);
    expect(pruneIssueList(content)).toEqual(unchanged(content));
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

it('prune keeps a live copy that has another issue nested below it', () => {
  const live = `- ${link(1)}\n  - ${link(2)}\n`;
  expect(pruneIssueList(`${live}- [x] ${link(1)}\n`)).toEqual({ pruned: live, removedCount: 1 });
  const noted = `- ${link(1)}\n  - related to ${issueUrl(2)}\n  - ${issueUrl(1)}\n`;
  expect(pruneIssueList(`${noted}- [x] ${link(1)}\n- ${link(3)}\n`).pruned).toBe(`- ${link(3)}\n`);
});
