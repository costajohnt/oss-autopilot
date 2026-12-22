/**
 * Runs prune, mark-done and move over generated lists. Whatever the document
 * looks like, a line is either kept byte for byte under the same owner, or it
 * belongs to an entry that was written with a clear finished tag or to another
 * copy of that issue, or it is the line the command was asked to change. The
 * seeds are fixed: a failure repeats.
 *
 * Most lines carry a unique `t<N>.` token, and the generator knows which
 * entries it wrote as finished. Neither that nor `ownersOf` uses the code
 * under test.
 */

import { describe, it, expect } from 'vitest';
import { markIssueAsDone } from './list-mark-done.js';
import { moveIssueToTier, type Tier } from './list-move-tier.js';
import { parseIssueList, pruneIssueList } from './parse-list.js';

const DOCUMENTS = 1500;
const issueUrl = (n: number): string => `https://github.com/o/r/issues/${n}`;
const PR_URL = 'https://github.com/o/r/pull/9999';

/** Small seeded generator of numbers in [0, 1): a Lehmer sequence. */
function seeded(seed: number): () => number {
  let state = seed * 7919;
  return () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
}

interface Line {
  text: string;
  /** Written as finished, on its own line or by a direct note. */
  isFinished?: boolean;
  isFenced?: boolean;
  /** Issue number of an entry; the same one again for a second copy (#2191). */
  issue?: number;
  /** An entry that is not indented: the only kind mark-done and move look at. */
  isTopLevel?: boolean;
  /** An entry that opens with its link, so that it is clearly about that issue. */
  isClear?: boolean;
}

// `%` is the entry's link and `$` the line's token
const LIVE_ENTRIES = [
  '% $ plain',
  '[ ] % $ box',
  '% — Done button $ misaligned',
  '% — **Done** button $ misaligned',
  '% — **Done** upstream, $ needs a backport',
  '% $ CLI ignores --done',
  '~~old title~~ $ new title %',
  '% $ Support ~~strike~~ in lists',
  '% — $ blocked by https://github.com/o/r/issues/2',
  '% $ trailing spaces  ',
  'Write docs $ about %',
];
const FINISHED_ENTRIES = ['~~% $~~', '~~% $~~ ', '[x] % $', '% $ — Done', '% $ — **Done** (merged)'];
const LIVE_NOTES = [
  '- note $',
  '* [x] reproduced $',
  '- ~~old plan~~ $',
  '- old PR was **merged** but bug $ remains',
  '- **Skip** CI $ when testing locally',
  '- **Closed**, $ still want this',
  '- Old score 3/10, now Score 8/10 $',
  '- **Hold** — $ parked',
  '- Blocked by PR [#45](https://github.com/o/r/pull/45) $',
  '- **Pursue (8/10)** — $ go',
];
const FINISHED_NOTES = ['- **Skip** — $ no', '- ✅ **Merged** 2026-08-01 $', '- **Dropped: $ stale**'];
const PROSE = ['Paragraph $', '> quote $', '--- ', 'Removed $ for now', '<!-- $ -->'];
const HEADINGS = ['## Pursue', '## Maybe', '## Skip', '## Queued $', '### o/r $', '### Removed $', '# Part $'];
const FENCE = ['```md $', '## Skip', '- ~~% $~~', '- % $ sample', '  - **Skip** — $', '---', '```'];

interface GeneratedList {
  lines: Line[];
  content: string;
  eol: string;
  pick: <T>(items: readonly T[]) => T;
}

function generate(seed: number): GeneratedList {
  const random = seeded(seed);
  const lines: Line[] = [];
  let tokens = 0;
  let issues = 2;

  const hasChance = (probability: number): boolean => random() < probability;
  const upTo = (limit: number): number => Math.floor(random() * limit);
  const pick = <T>(items: readonly T[]): T => items[upTo(items.length)];
  /** `width` columns, sometimes written with tabs. */
  const indent = (width: number): string =>
    width % 4 === 0 && hasChance(0.4) ? '\t'.repeat(width / 4) : ' '.repeat(width);
  const fill = (template: string, issue = 0): string => {
    tokens += 1;
    const link = hasChance(0.7) ? `[#${issue}](${issueUrl(issue)})` : issueUrl(issue);
    return template.replaceAll('%', () => link).replaceAll('$', () => `t${tokens}.`);
  };
  /** A new issue, or another copy of an earlier one. Entries also mention issue 2. */
  const nextIssue = (): number => {
    if (hasChance(0.25)) return 2 + upTo(issues - 1);
    issues += 1;
    return issues;
  };

  const addFence = (width: number): void => {
    const spaces = indent(width);
    lines.push(...FENCE.map((text) => ({ text: spaces + fill(text, nextIssue()), isFenced: true })));
  };

  const addNote = (width: number, entry: Line): void => {
    const isFinished = hasChance(0.12);
    if (isFinished) entry.isFinished = true;
    lines.push({ text: indent(width) + fill(pick(isFinished ? FINISHED_NOTES : LIVE_NOTES)) });
    // A finished tag under a note is about that note, not about the entry
    if (hasChance(0.25)) {
      lines.push({ text: indent(width + 4) + fill(pick([...LIVE_NOTES, ...FINISHED_NOTES])) });
    }
  };

  const addEntry = (width: number): void => {
    const isFinished = hasChance(0.25);
    const issue = nextIssue();
    const template = pick(isFinished ? FINISHED_ENTRIES : LIVE_ENTRIES);
    const text = fill(template, issue);
    const isClear = /^(?:~~|\[[ x]\] )?%/.test(template);
    // Prune reads a finished tag only after a bullet, not after a number
    const marker = pick(isFinished ? ['- ', '* ', '+ '] : ['- ', '* ', '+ ', '1. ']);
    const entry: Line = { text: indent(width) + marker + text, isFinished, issue, isTopLevel: width === 0, isClear };
    lines.push(entry);
    const noteWidth = width + pick([2, 4]);
    for (let left = upTo(4); left > 0; left--) {
      if (hasChance(0.15)) lines.push({ text: '' });
      const kind = random();
      if (kind < 0.12) addFence(noteWidth);
      else if (kind < 0.3) addEntry(noteWidth);
      else addNote(noteWidth, entry);
    }
  };

  const addGroup = (): void => {
    lines.push({ text: fill('- o/r $') });
    addEntry(2);
    lines.push({ text: fill('  - about the repo $') });
    addEntry(pick([2, 4]));
  };

  for (let left = 3 + upTo(10); left > 0; left--) {
    const kind = random();
    if (kind < 0.25) lines.push({ text: fill(pick(HEADINGS)) });
    else if (kind < 0.35) lines.push({ text: fill(pick(PROSE)) });
    else if (kind < 0.42) addFence(0);
    else if (kind < 0.5) addEntry(2);
    else if (kind < 0.57) addGroup();
    else addEntry(0);
    if (hasChance(0.4)) lines.push({ text: '' });
  }
  const eol = hasChance(0.3) ? '\r\n' : '\n';
  return { content: lines.map((line) => line.text + eol).join(''), lines, eol, pick };
}

/** Column of the first character that is not a space or a tab. */
function columnOf(text: string): number {
  const parts = /^[\t ]*/.exec(text)![0].split('\t');
  const afterTabs = parts
    .slice(0, -1)
    .reduce((column, spaces) => (Math.floor((column + spaces.length) / 4) + 1) * 4, 0);
  return afterTabs + parts.at(-1)!.length;
}

const isBlank = (line: Line): boolean => line.text.trim() === '';
const textsOf = (lines: Line[]): string[] => lines.filter((line) => !isBlank(line)).map((line) => line.text);
/** 1 to 3 for a heading, 0 for any other line. */
const levelOf = (line: Line): number => (!line.isFenced && /^#{1,3} /.test(line.text) ? line.text.indexOf(' ') : 0);

/** For each line, the index of the line it is a note of, or -1. */
function ownersOf(lines: Line[]): number[] {
  let parents: { index: number; column: number }[] = [];
  return lines.map((line, index) => {
    if (isBlank(line)) return -1;
    const column = columnOf(line.text);
    parents = column < 2 ? [] : parents.filter((parent) => parent.column < column);
    const owner = parents.at(-1)?.index ?? -1;
    parents.push({ index, column });
    return owner;
  });
}

/** Each line that is not blank, with the text of the line it is a note of. */
function withOwners(lines: Line[]): [text: string, owner: string][] {
  const owners = ownersOf(lines);
  return lines
    .map((line, i): [string, string] => [line.text, lines[owners[i]]?.text ?? ''])
    .filter(([text]) => text.trim() !== '');
}

const byText = (a: [string, string], b: [string, string]): number => a.join(' <- ').localeCompare(b.join(' <- '));

/** Read an output back into lines, with the fences marked. */
function readBack(output: string): Line[] {
  let isInside = false;
  return output.split(/\r?\n/).map((text) => {
    const isFence = text.trimStart().startsWith('```');
    const isFenced = isInside || isFence;
    if (isFence) isInside = !isInside;
    return { text, isFenced };
  });
}

/**
 * The entries prune judges, and the issues that a clear one of them finishes.
 * An issue under another issue is a note of it, and is not judged on its own.
 */
function judge(lines: Line[]): { judged: Line[]; finished: Set<number | undefined> } {
  const owners = ownersOf(lines);
  const judged = lines.filter((line, i) => line.issue !== undefined && lines[owners[i]]?.issue === undefined);
  return {
    judged,
    finished: new Set(judged.filter((line) => line.isFinished && line.isClear).map((line) => line.issue)),
  };
}

/** The entries that list another issue below them: prune keeps such a copy unless it is finished itself. */
function withIssueBelow(lines: Line[]): Set<Line> {
  const owners = ownersOf(lines);
  const found = new Set<Line>();
  for (const [i, line] of lines.entries()) {
    if (line.issue === undefined) continue;
    for (let owner = owners[i]; owner !== -1; owner = owners[owner]) {
      if (lines[owner].issue !== line.issue) found.add(lines[owner]);
    }
  }
  return found;
}

/** What prune should leave: no clear copy of a finished issue, none of their notes, no heading with nothing under it. */
function survivors(lines: Line[]): Line[] {
  const owners = ownersOf(lines);
  const { judged, finished } = judge(lines);
  const parents = withIssueBelow(lines);
  const gone = new Set<number>();
  for (const [i, line] of lines.entries()) {
    const isOver = line.isFinished || (line.isClear && !parents.has(line) && finished.has(line.issue));
    if (gone.has(owners[i]) || (judged.includes(line) && isOver)) gone.add(i);
  }
  const kept = lines.filter((line, i) => !gone.has(i) && !isBlank(line));
  return kept.filter((line, i) => {
    const level = levelOf(line);
    const next = kept.slice(i + 1).find((later) => levelOf(later) <= level);
    return level === 0 || (next !== undefined && levelOf(next) === 0);
  });
}

/** Run the check on every document; returns how many it applied to. */
function countDocuments(didCheck: (list: GeneratedList) => boolean): number {
  let count = 0;
  for (let seed = 1; seed <= DOCUMENTS; seed++) {
    const list = generate(seed);
    try {
      if (didCheck(list)) count++;
    } catch (error) {
      throw new Error(`seed ${seed}: ${String(error)}\n${list.content}`, { cause: error });
    }
  }
  return count;
}

/** The top-level entries, the copies of one issue together. */
function copiesByIssue(lines: Line[]): Line[][] {
  const entries = lines.filter((line) => line.isTopLevel);
  const issues = [...new Set(entries.map((line) => line.issue))];
  return issues.map((issue) => entries.filter((line) => line.issue === issue));
}

const tierOf = (lines: Line[], entry: Line): string =>
  lines
    .slice(0, lines.indexOf(entry))
    .findLast((line) => [1, 2].includes(levelOf(line)))
    ?.text.toLowerCase() ?? '';

describe('generated lists', () => {
  it('prune removes finished entries with their notes and empty headings, and nothing else', () => {
    const pruned = countDocuments(({ lines, content }) => {
      const result = pruneIssueList(content);
      const expected = survivors(lines);
      expect(textsOf(readBack(result.pruned))).toEqual(textsOf(expected));
      const before = new Map(withOwners(lines));
      const after = withOwners(readBack(result.pruned)).filter(([text]) => /t\d+\./.test(text));
      expect(after).toEqual(after.map(([text]) => [text, before.get(text)]));
      expect(pruneIssueList(result.pruned)).toEqual({ pruned: result.pruned, removedCount: 0 });
      // Only a copy that may be about something else, or that lists another issue, can keep a finished one in the list
      const { judged, finished } = judge(lines);
      const parents = withIssueBelow(lines);
      const unclear = new Set(judged.filter((line) => !line.isClear || parents.has(line)).map((line) => line.issue));
      const revived = parseIssueList(result.pruned).available.filter(
        (item) => finished.has(item.number) && !unclear.has(item.number),
      );
      expect(revived).toEqual([]);
      return result.removedCount > 0;
    });
    expect(pruned).toBeGreaterThan(DOCUMENTS / 2);
  });

  it('mark-done strikes the entry it was asked for and its heading, and adds one note', () => {
    const marked = countDocuments(({ lines, content, eol, pick }) => {
      // Of an issue that is listed twice, the first copy is the one to strike
      const open = copiesByIssue(lines)
        .map(([first]) => first)
        .filter((line) => !/~~\s*$/.test(line.text));
      if (open.length === 0) return false;
      const entry = pick(open);
      const options = { issueUrl: issueUrl(entry.issue!), prUrl: PR_URL, prStatus: 'merged' };
      const result = markIssueAsDone(content, options);
      const output = readBack(result.content);

      const note = output.findIndex((line) => line.text.startsWith('  - **Done** — PR [#9999]'));
      expect(output[ownersOf(output)[note]].text).toContain(issueUrl(entry.issue!));

      const body = entry.text.slice(entry.text.indexOf(' ') + 1);
      const struck = entry.text.replace(body, () => body.replace(body.trimEnd(), (text) => `~~${text}~~`));
      const heading = result.repoHeadingStruck
        ? lines.slice(0, lines.indexOf(entry)).findLast((line) => levelOf(line) > 0)
        : undefined;
      const expected = lines.map((line) => {
        if (line === entry) return struck;
        return line === heading ? line.text.replace(/^### (.*)$/, '### ~~$1~~') : line.text;
      });
      expect(output.toSpliced(note, 1).map((line) => line.text)).toEqual([...expected, '']);
      expect(result.content.replaceAll(eol, '')).not.toMatch(/[\n\r]/);
      expect(markIssueAsDone(result.content, options)).toMatchObject({ marked: false, content: result.content });
      return true;
    });
    expect(marked).toBeGreaterThan(DOCUMENTS / 2);
  });

  it('move takes every copy of the entry with its notes to the tier, and leaves every other line where it was', () => {
    const moved = countDocuments(({ lines, content, eol, pick }) => {
      const issues = copiesByIssue(lines);
      if (issues.length === 0) return false;
      const copies = pick(issues);
      const [entry] = copies;
      const tier = pick((['pursue', 'maybe', 'skip'] as Tier[]).filter((t) => tierOf(lines, entry) !== `## ${t}`));
      const result = moveIssueToTier(content, issueUrl(entry.issue!), tier);
      const output = readBack(result.content);

      const starts = copies.map((copy) => lines.indexOf(copy));
      const owners = ownersOf(lines);
      const block = lines.filter(
        (line, i) => starts.includes(i) || (!isBlank(line) && starts.some((start) => isUnder(owners, i, start))),
      );
      expect(result.count).toBe(copies.length);
      const at = output.findIndex((line) => line.text === entry.text);
      expect(textsOf(output.slice(at)).slice(0, block.length)).toEqual(textsOf(block));
      expect(tierOf(output, output[at])).toBe(`## ${tier}`);

      const others = textsOf(lines.filter((line) => !block.includes(line)));
      const isNewTier = lines.every((line) => !(levelOf(line) === 2 && line.text.toLowerCase() === `## ${tier}`));
      const header = `## ${tier[0].toUpperCase()}${tier.slice(1)}`;
      const texts = textsOf(output);
      texts.splice(texts.indexOf(entry.text), block.length);
      expect(texts).toEqual(isNewTier ? [...others, header] : others);

      const added: [string, string][] = isNewTier ? [[header, '']] : [];
      expect(withOwners(output).toSorted(byText)).toEqual([...withOwners(lines), ...added].toSorted(byText));
      expect(result.content.replaceAll(eol, '')).not.toMatch(/[\n\r]/);
      return true;
    });
    expect(moved).toBeGreaterThan(DOCUMENTS / 2);
  });
});

/** True when line `i` is a note of `ancestor`, or a note of such a note. */
function isUnder(owners: number[], i: number, ancestor: number): boolean {
  return owners[i] !== -1 && (owners[i] === ancestor || isUnder(owners, owners[i], ancestor));
}
