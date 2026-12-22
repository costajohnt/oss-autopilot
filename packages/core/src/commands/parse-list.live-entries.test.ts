/**
 * `vet-list --prune` rewrites a hand-kept list, so a live entry or a note must
 * never be taken for a finished one. A missed "done" tag is the lesser harm.
 */

import { describe, it, expect } from 'vitest';
import { parseIssueList, pruneIssueList } from './parse-list.js';

const issueLink = (n: number): string => `[#${n}](https://github.com/o/r/issues/${n})`;
const titleOf = (entry: string): string => parseIssueList(entry).completed[0].title;

describe('only a clear tag finishes an entry', () => {
  const link = issueLink(1);

  it.each([
    'CLI ignores --done',
    'CLI ignores -done',
    'CLI ignores —done',
    'Done [button] misaligned',
    'Done [button](https://example.com) misaligned',
    'Done [] operator',
    'Kanban todo–done (columns)',
    'Kanban todo—done',
    'Kanban todo– done',
    'Done (columns)',
    'Done - label wraps',
    'Done — merged cells overlap',
    'Done 🎉 emoji missing',
    'Done #3 counter wrong',
    'Done in PR #45 is not shown',
    'Status: Done is not translated',
    'Rename the last column (Done)',
    'Fixed (Done) label wraps',
    'Support ~~strike~~ in lists',
  ])('keeps "— %s" live, with its notes', (title) => {
    for (const entry of [`- ${link} — ${title}`, `- ${link} ${title}`]) {
      const content = `## Pursue\n${entry}\n  - keep this note\n`;
      expect(parseIssueList(content)).toMatchObject({ availableCount: 1, completedCount: 0 });
      expect(pruneIssueList(content)).toEqual({ pruned: content, removedCount: 0 });
    }
  });

  it.each([
    '**Done** PR #45',
    '**Done** by someone else',
    'Status: Done',
    'Status: **Done**',
    'Fixed (Done)',
    'Done, merged',
    'Done; merged',
    'Done in PR #45',
    'Done PR [#45](https://github.com/o/r/pull/45)',
    'Done (merged 2026-08-01)',
    'Done ✅',
  ])('reads "— %s" as finished', (tag) => {
    const content = `## Pursue\n- ${link} Title — ${tag}\n  - note\n`;
    expect(parseIssueList(content)).toMatchObject({ availableCount: 0, completedCount: 1 });
    expect(pruneIssueList(content).removedCount).toBe(1);
  });

  it.each([`- ~~${link} Title~~`, `- [ ] ~~${link} Title~~`, `1. ~~${link} Title~~`, `- ~~[ ] ${link} Title~~`])(
    'reads the strike in %j as finished',
    (entry) => {
      expect(parseIssueList(entry)).toMatchObject({ availableCount: 0, completedCount: 1 });
    },
  );

  it('leaves the tag, and only the tag, out of the title of a finished entry', () => {
    expect(titleOf(`- ${link} Title — Done`)).toBe('#1 Title');
    expect(titleOf(`- ✅ Done: ${link} Title`)).toBe('#1 Title');
    expect(titleOf(`- [Upload — Done](https://github.com/o/r/issues/1) — Done`)).toBe('Upload — Done');
  });
});

describe('notes are pruned only with their own entry', () => {
  it('keeps every note of a parent without a URL', () => {
    const notes = [
      '- [x] tried it',
      '  - result',
      '- ~~old plan~~',
      '- **Done** — part one',
      'Removed it',
      '- keep this',
    ];
    const content = `- Idea without a link\n${notes.map((note) => `  ${note}\n`).join('')}`;
    expect(pruneIssueList(content)).toEqual({ pruned: content, removedCount: 0 });
  });

  it('still prunes finished issues nested under a repo group bullet, and nothing else', () => {
    const live = `- o/r\n  - ${issueLink(1)} Live\n    - [x] reproduced\n`;
    const finished =
      `  - [x] ${issueLink(2)} Old\n    - its note\n` +
      `  - ${issueLink(3)} Out\n    - **Skip** — no\n    - its note\n`;
    const rest = `  - keep this note about the repo\n  - ${issueLink(4)} Also live\n`;
    expect(pruneIssueList(live + finished + rest)).toEqual({ pruned: live + rest, removedCount: 2 });
  });
});

describe('a status counts only for the entry it is under', () => {
  it('does not make a prose line with a URL the owner of the list below it', () => {
    const live = `Tracked in ${issueLink(9)}\n\n  - ${issueLink(1)} Live\n`;
    expect(pruneIssueList(`${live}  - ${issueLink(2)} Out\n    - **Skip** — no\n`)).toEqual({
      pruned: live,
      removedCount: 1,
    });
  });

  it('keeps an indented prose note with a URL under a parent without one', () => {
    const content = `- Idea\n  Removed in ${issueLink(9)}, bring it back\n`;
    expect(pruneIssueList(content)).toEqual({ pruned: content, removedCount: 0 });
  });

  it('keeps a live entry whose nested issue or PR is finished', () => {
    const content = `- ${issueLink(1)} Live\n\n  - ${issueLink(2)} related\n    - **Skip** — no\n  - note\n`;
    expect(pruneIssueList(content)).toEqual({ pruned: content, removedCount: 0 });
    expect(pruneIssueList(`${content}  - **Skip** — mine\n`).removedCount).toBe(1);
  });
});

describe('code fences', () => {
  const live = '- [#1](https://github.com/o/r/issues/1) Live\n';
  const struck = '- ~~[#2](https://github.com/o/r/issues/2) Old~~\n';

  it.each([
    ['a top-level fence', '```md\n---\n> quote\n- [x] example\n\n\n## Heading\n## Heading\nRemoved\n```\n'],
    ['a tilde fence with backticks in it', '~~~\n```\n- [x] example\n---\n~~~\n'],
    ['a fence longer than the one inside', '````\n```\n```\n- [x] example\n---\n````\n'],
    ['a fence in the notes', '  ```\n  - **Skip** — sample\n\n\n  Score 1/10\n  ```\n'],
    ['a fence led by a list marker', '- ```\n  - [x] example\n\n\n  x\n  ```\n'],
  ])('copies %s through, and prunes after it', (_name, fence) => {
    const content = `## Pursue\n${live}${fence}`;
    expect(pruneIssueList(content + struck)).toEqual({ pruned: content, removedCount: 1 });
  });

  it('removes a fence that belongs to a finished entry', () => {
    expect(pruneIssueList(`${live}${struck}  \`\`\`\n  code\n\n  more\n  \`\`\`\n${live}`)).toEqual({
      pruned: live + live,
      removedCount: 1,
    });
  });

  it('keeps a file with an unclosed fence stable over repeated runs', () => {
    const content = `${live}\n\`\`\`\n- [x] example\n`;
    expect(pruneIssueList(content)).toEqual({ pruned: content, removedCount: 0 });
  });

  it('does not take inline code for a fence', () => {
    expect(pruneIssueList(`\`\`\`x\`\`\`\n${struck}${live}`).pruned).toBe(`\`\`\`x\`\`\`\n${live}`);
  });
});
