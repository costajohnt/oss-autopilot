/**
 * The list commands rewrite a hand-kept file: they may only touch the entry
 * they were asked about, and no other line may end up under a new owner.
 */

import { describe, it, expect } from 'vitest';
import { indentWidth, isStruck } from './curated-list.js';
import { markIssueAsDone } from './list-mark-done.js';
import { moveIssueToTier } from './list-move-tier.js';
import { findListEntryUrlByPrUrl } from './merge-loop.js';
import { parseIssueList, pruneIssueList } from './parse-list.js';

const issueUrl = (n: number): string => `https://github.com/o/r/issues/${n}`;
const prUrl = (n: number): string => `https://github.com/o/r/pull/${n}`;
const L1 = `[#1](${issueUrl(1)})`;
const L2 = `[#2](${issueUrl(2)})`;
const PR45 = `[#45](${prUrl(45)})`;
const DONE = `  - **Done** — PR ${PR45} submitted, merged.\n`;

const markDone = (content: string): ReturnType<typeof markIssueAsDone> =>
  markIssueAsDone(content, { issueUrl: issueUrl(1), prUrl: prUrl(45), prStatus: 'merged' });

/** What prune returns when it changes nothing. */
const unchanged = (content: string): ReturnType<typeof pruneIssueList> => ({ pruned: content, removedCount: 0 });

describe('prune judges an entry by its own direct notes', () => {
  it.each([
    ['a finished nested issue', `  - my note\n  - ${L2} — **Done**\n`],
    ['a finished nested issue after a blank line', `  - my note\n\n  - ${L2} — **Done**\n`],
    ['a skipped nested issue', `  - ${L2} **Skip**\n`],
    ['a nested issue with a dash and a skip tag', `  - ${L2} — **Skip** — no\n`],
    ['a low score on a nested issue', `  - ${L2} — Score 3/10\n`],
    ['a tag in front of a nested issue', `  - **Done** — ${L2} part one\n`],
    ['a score in front of a nested issue', `  - Score 3/10: ${L2}\n`],
    ['a finished part that is a nested issue', `  - **Done** — backend part ${L2}\n`],
    ['a low score for a nested issue', `  - Score 3/10 for ${L2}\n`],
    ['a progress label', '  - **Done:** reproduced locally. Next: write the fix\n'],
    ['a new score without the word', '  - Score 3/10, now 8/10\n'],
    ['a new score in a later note', '  - Score 3/10\n  - Re-vetted 2026-12-01: 8/10\n'],
    ['a score for something else', '  - Score 8/10\n  - Complexity score 3/10\n'],
    ['a bold word in a sentence', '  - old PR was **merged** but bug remains\n'],
    ['a bold word before a dash', '  - old PR was **merged** — but bug remains\n'],
    ['a sentence that opens with a bold keyword', '  - **Skip** CI when testing locally\n'],
    ['a comma after the keyword', '  - **Closed**, still want this\n'],
    ['a tag one level down', '  - Competing PR #45\n    - **Closed** unmerged\n'],
    ['a clear tag one level down', '  - Competing PR #45\n    - **Closed** — unmerged\n'],
    ['a tag one level down, by a tab', '  - Competing PR #45\n\t- **Closed** — unmerged\n'],
    ['an old and a new score on one line', '  - Old score 3/10, now Score 8/10\n'],
    ['a new and an old score on one line', '  - Score 8/10, was score 3/10\n'],
    ['an old and a new score on two lines', '  - Score 3/10\n  - Re-vetted: Score 8/10\n'],
    ['a prose paragraph', '\n  My old PR: **Closed**, still want this\n'],
    ['a wrapped sentence', '  - the first attempt was\n  **Closed** — by a bot\n'],
  ])('keeps an entry with %s', (_name, notes) => {
    const content = `- ${L1} tracker\n${notes}`;
    expect(pruneIssueList(content)).toEqual(unchanged(content));
  });

  it.each([
    '  - **Skip** — no\n',
    '  - **Skip** — duplicate of ' + L2 + '\n',
    `  - **Merged** — ${PR45}\n`,
    DONE,
    '  - **Merged** 2026-08-01\n',
    '  - ✅ **Done** ✅\n',
    '\n  **Skip** — no repro\n',
    '    - a note\n  - **Skip** — no\n',
    '  - Score 8/10\n  - Re-vetted: Score 3/10\n',
    '  - **Maybe (5/10)** — thin\n',
  ])('still prunes an entry with the notes %j', (notes) => {
    expect(pruneIssueList(`- ${L1}\n${notes}- ${L2}\n`)).toEqual({ pruned: `- ${L2}\n`, removedCount: 1 });
  });

  it('reads the last score of a line', () => {
    expect(parseIssueList(`- ${L1}\n  - Old score 3/10, now Score 8/10\n`).available[0].score).toBe(8);
  });
});

describe('prune keeps the text around the entries', () => {
  it('keeps a tier heading that is followed by a deeper heading', () => {
    const content = `## Pursue\n### foo/bar\n- ${L1}\n\n## Queued\n### baz\n- ${L2}\n`;
    expect(pruneIssueList(content)).toEqual(unchanged(content));
  });

  it('keeps an issue that is written as a heading', () => {
    const content = `## Pursue\n### ${L1} live\n\n## Maybe\n- ${L2}\n`;
    expect(pruneIssueList(content)).toEqual(unchanged(content));
  });

  it('drops a tier whose groups are all empty, and only that tier', () => {
    const content = `## Pursue\n### foo\n- ~~${L1}~~\n\n### bar\n\n## Queued\n### baz\n- ${L2}\n`;
    expect(pruneIssueList(content).pruned).toBe(`\n## Queued\n### baz\n- ${L2}\n`);
  });

  it.each([
    ['a rule', '---\n'],
    ['a quote', '> remember this\n'],
    ['a paragraph', 'Removed the workaround, see the wiki\n'],
    ['a skip label', 'Skip (3 issues)\n'],
  ])('keeps %s, so the lines below it stay out of the entry above', (_name, text) => {
    const content = `- ${L1}\n${text}  - indented line\n- ${L2}\n`;
    expect(pruneIssueList(content)).toEqual(unchanged(content));
  });

  it('keeps a frontmatter block that lists issue URLs', () => {
    const content = `---\nrelated:\n- ${issueUrl(1)} - done\n---\n- ${L2}\n`;
    expect(pruneIssueList(content)).toEqual(unchanged(content));
  });

  it('removes a live issue nested under a finished entry with it (documented)', () => {
    expect(pruneIssueList(`- ~~${L1}~~\n  - ${L2}\n`).pruned).toBe('\n');
  });
});

describe('completion tags on the entry line', () => {
  it.each([
    `- ${L1} — **Done** button misaligned`,
    `- ${L1} — **Done** upstream, still needs a backport`,
    `- ${L1} — **Done** — needs a backport`,
    `- ${L1} — **Done** by someone else`,
    `- ~~old title~~ new title ${L1}`,
    `- ~~old title~~ ${L1} ~~old note~~`,
    `- [ ] ~~old title~~ ${L1}`,
    `- ~~blocked by ${L2}~~ ${L1} now unblocked`,
    `- ~~PR ${PR45}~~ closed, ${L1} needs a new attempt`,
    `- ${L1} — **Done** PR was reverted, needs a redo`,
  ])('keeps %j', (entry) => {
    expect(pruneIssueList(`${entry}\n`)).toEqual(unchanged(`${entry}\n`));
    expect(parseIssueList(entry)).toMatchObject({ availableCount: 1, completedCount: 0 });
  });

  it.each([
    `- ${L1} — **Done**`,
    `- ${L1} — **Done** — merged 2026-08-01`,
    `- ${L1} — **Done** PR ${PR45} submitted, CI passing`,
    `- ${L1} — **Done** — PR ${PR45} submitted, CI passing`,
    `- ${L1} — **Done** in PR #45, released`,
    `- ${L1} — **Done** merged yesterday`,
    `- ~~${L1} title~~ fixed upstream`,
    `- ~~title ${L1}~~ `,
    `- ~~Support ~~strike~~ in lists ${L1}~~`,
  ])('prunes %j', (entry) => {
    expect(pruneIssueList(`${entry}\n- ${L2}\n`)).toEqual({ pruned: `- ${L2}\n`, removedCount: 1 });
  });
});

describe('an entry is found by its own URL', () => {
  const mention = `- ${L2} — blocked by ${issueUrl(1)}\n`;

  it('marks the entry, not an earlier one that mentions it', () => {
    expect(markDone(`${mention}- ${L1} real\n`).content).toBe(`${mention}- ~~${L1} real~~\n${DONE}`);
  });

  it('moves the entry, not one that mentions it', () => {
    expect(moveIssueToTier(`## Pursue\n${mention}- ${L1} real\n## Skip\n`, issueUrl(1), 'skip')).toMatchObject({
      content: `## Pursue\n${mention}## Skip\n- ${L1} real\n`,
      count: 1,
    });
  });

  it.each([
    mention,
    `- ${L2} — see ${L1}\n`,
    `- ${L2} — on hold for ${L1}\n`,
    `- ${L2} (closes ${L1})\n`,
    `- Blocked by ${L1}: ${L2} live\n`,
    `- ${PR45} — on hold for ${L1}\n`,
    `- ${PR45} — no longer closes ${L1}\n`,
    `- ${PR45} — prep work for ${L1}\n`,
    `- ${PR45} — waiting for ${L1}\n`,
    `- ${PR45} — blocked by the PR that fixes ${L1}\n`,
  ])('reports not-found when only %j mentions it', (content) => {
    expect(markDone(content)).toMatchObject({ content, marked: false, reasonCode: 'not-found' });
    expect(moveIssueToTier(content, issueUrl(1), 'skip')).toMatchObject({ content, reasonCode: 'not-found' });
  });

  it.each([`- ${PR45} for ${L1}\n`, `- ${PR45} Fix the crash (closes ${issueUrl(1)})\n`])(
    'falls back to the PR entry %j that closes the issue',
    (content) => {
      expect(markDone(content).marked).toBe(true);
      expect(moveIssueToTier(content, issueUrl(1), 'skip').moved).toBe(true);
    },
  );
});

describe('the merge loop strikes only on a note that names my PR', () => {
  it.each([
    `  - **Done** — PR ${PR45} submitted, CI passing.\n`,
    `  - **In Progress** — PR ${PR45} open, awaiting review.\n`,
    `\t- **In Progress** - PR ${PR45}\n`,
  ])('accepts %j', (note) => {
    expect(findListEntryUrlByPrUrl(`- ${L1}\n${note}`, prUrl(45))).toBe(issueUrl(1));
  });

  it.each([
    ['the entry line', `- ${L1} — blocked by ${prUrl(45)}\n`],
    ['the entry line, as a PR link', `- ${L1} — after PR ${PR45}\n`],
    ['the start of another entry', `- After ${PR45} lands: ${L1} live\n`],
    ['an entry about what comes next', `- After ${PR45} lands, redo the docs\n`],
    ['an entry that has an issue too', `- ${PR45} broke this: ${L1}\n`],
    ['a blocker note', `- ${L1}\n  - Blocked by PR ${PR45}\n`],
    ['an in-progress note about something else', `- ${L1}\n  - **In Progress** — blocked by ${prUrl(45)}\n`],
    ['a nested issue', `- ${L1}\n  - ${L2}\n    - **In Progress** — PR ${PR45}\n`],
    ['a competing attempt', `- ${L1}\n  - Competitor\n    - **In Progress** — PR ${PR45}\n`],
    ['a code block', `\`\`\`\n- ${L1}\n  - **In Progress** — PR ${PR45}\n- ${PR45}\n\`\`\`\n`],
  ])('ignores a mention in %s', (_name, content) => {
    expect(findListEntryUrlByPrUrl(content, prUrl(45))).toBeUndefined();
  });
});

describe('an issue that is listed twice', () => {
  it('is struck where the note names the PR', () => {
    const [first, second] = [`- ${L1} part A\n`, `- ${L1} part B\n  - **In Progress** — PR ${PR45}\n`];
    expect(markDone(first + second).content).toBe(
      `${first}- ~~${L1} part B~~\n  - **In Progress** — PR ${PR45}\n${DONE}`,
    );
  });
});

describe('code that is not indented like its fence', () => {
  const block = `- ${L1}\n  \`\`\`\ncode\n  \`\`\`\n`;
  const next = `- ${L2}\n`;

  it('stays with its entry', () => {
    expect(markDone(block + next).content).toBe(`- ~~${L1}~~\n  \`\`\`\ncode\n  \`\`\`\n${DONE}${next}`);
    expect(moveIssueToTier(`${block + next}## Skip\n`, issueUrl(1), 'skip').content).toBe(`${next}## Skip\n${block}`);
    expect(pruneIssueList(block.replace(L1, `~~${L1}~~`) + next).pruned).toBe(next);
  });

  it('does not pull the next entry in when the fence is never closed', () => {
    const open = `- ~~${L1}~~\n  \`\`\`\n  code\n${next}\n\`\`\`js\nother\n\`\`\`\n`;
    expect(pruneIssueList(open).pruned).toContain(next);
  });
});

describe('code fences', () => {
  const fence = `\`\`\`\n## Skip\n### o/r\n- ${L1} sample\n\`\`\`\n`;

  it('are skipped by mark-done, for entries, headings and the open count', () => {
    expect(markDone(`### o/r\n${fence}- ${L1} real\n`).content).toBe(`### ~~o/r~~\n${fence}- ~~${L1} real~~\n${DONE}`);
    expect(markDone(fence)).toMatchObject({ content: fence, reasonCode: 'not-found' });
  });

  it('do not end the repo section, so an open entry after one keeps the heading open', () => {
    expect(markDone(`### o/r\n- ${L1}\n${fence}- ${L2}\n`)).toMatchObject({
      repoHeadingStruck: false,
      remainingUnderRepo: 1,
    });
  });

  it('are skipped by move, for entries and tier headings', () => {
    expect(moveIssueToTier(`${fence}## Pursue\n${fence}- ${L1} real\n\n## Skip\n`, issueUrl(1), 'skip')).toMatchObject({
      content: `${fence}## Pursue\n${fence}\n## Skip\n- ${L1} real\n`,
      fromTier: 'Pursue',
      count: 1,
    });
  });
});

describe('no line changes owner', () => {
  it('moves an entry below the indented lines that open the target tier', () => {
    const indented = `  - ${L2}\n    - note\n\n  - more\n`;
    expect(moveIssueToTier(`- ${L1}\n## Skip\n\n${indented}\n## Later\n`, issueUrl(1), 'skip').content).toBe(
      `## Skip\n\n${indented}- ${L1}\n\n## Later\n`,
    );
  });

  it('does not let the intro of the target tier run on from the moved entry', () => {
    expect(moveIssueToTier(`- ${L1}\n## Skip\nIntro.\n`, issueUrl(1), 'skip').content).toBe(
      `## Skip\n- ${L1}\n\nIntro.\n`,
    );
  });

  it('expands tabs to the next multiple of four', () => {
    expect(['\tx', '  \tx', '    \tx', ' x', 'x'].map((line) => indentWidth(line))).toEqual([4, 4, 8, 1, 0]);
  });

  it('compares a tab with spaces by column', () => {
    const live = `  - ${L1}\n`;
    expect(pruneIssueList(`${live}    - ~~${L2}~~\n\t- mine\n`).pruned).toBe(`${live}    - ~~${L2}~~\n\t- mine\n`);
    expect(pruneIssueList(`- o/r\n\t- ~~${L1}~~\n    - ${L2}\n`).pruned).toBe(`- o/r\n    - ${L2}\n`);
  });
});

describe('strikes', () => {
  it.each([`- ~~${L1}~~ \n`, `- ~~${L1}~~ fixed upstream\n`, `- [ ] ~~${L1}~~\n`])('leaves %j as it is', (content) => {
    expect(markDone(content)).toMatchObject({ content, marked: false, reasonCode: 'already-marked' });
  });

  it('does not strike a struck heading with trailing spaces again', () => {
    expect(markDone(`### ~~o/r~~ \n- ${L1}\n`).content).toBe(`### ~~o/r~~ \n- ~~${L1}~~\n${DONE}`);
  });

  it('keeps trailing spaces outside the strike', () => {
    expect(markDone(`- ${L1}  \n`).content).toBe(`- ~~${L1}~~  \n${DONE}`);
  });

  it.each(['title', 'a~~b~~c', '~~strike~~ support', 'use ~~x~~'])('marks an entry titled %j once', (title) => {
    const once = markDone(`- ${title} ${L1}\n`);
    expect(once.marked).toBe(true);
    expect(markDone(once.content).reasonCode).toBe('already-marked');
  });

  it('does not take a tilde fence or an unclosed strike for a struck line', () => {
    expect(['~~~', '- ~~a', '- a ~~b~~'].map((line) => isStruck(line))).toEqual([false, false, false]);
  });

  it('adds the Done note even when a nested issue has one', () => {
    const nested = `  - ${L2}\n    - **Done** — PR [#9](${prUrl(9)})\n`;
    expect(markDone(`- ${L1}\n${nested}`).content).toBe(`- ~~${L1}~~\n${nested}${DONE}`);
  });
});
