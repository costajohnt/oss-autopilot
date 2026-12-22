/**
 * Shared line-matching helpers for the curated issue-list commands
 * (`list-move-tier`, `list-mark-done`, the `vet-list` prune) and the daily
 * merge loop. All of them locate entries in the same markdown file, so they
 * must agree on what counts as an entry line, where its block ends (#2153) and
 * on URL matching semantics — they had drifted (#1442).
 */

/** Top-level list entry — `- `, `* `, `+ `, or `1.` at the start (no leading whitespace). */
export const ENTRY_LINE_RE = /^[*+-]\s|^\d+\.\s/;

/** An issue or PR URL. `\d+` takes the whole number, so issue 1 is never found in `issues/10` (#1442). */
export const ENTRY_URL_RE = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/(?:issues|pull)\/\d+/;

/** The URL an entry is about: the first one on its line. Later ones are mentions ("blocked by ..."). */
export function ownUrl(line: string): string | undefined {
  return ENTRY_URL_RE.exec(line)?.[0];
}

const BLOCKER_RE = /\b(?:block|wait|depend|need|require|after|until)/i;

/** The opening of a link up to its URL: `[title](`, with one level of brackets allowed in the title. */
const LINK_TITLE_RE = /\[(?:[^[\]]|\[[^[\]]*\])*\]\($/;

/** A link title that names what an entry waits for: `[Blocked by the parser](url)`, `[needs #2](url)`. */
const BLOCKER_TITLE_RE = /^\[(?:blocked by|waiting (?:for|on)|depends on|needs|requires|after|until)\b|#\d+\]\($/i;

/** The text before a URL. The title of its own link is left out (`[Block rendering](url)`), unless it names a blocker. */
function textBefore(line: string, url: string): string {
  return line
    .slice(0, line.indexOf(url))
    .replace(LINK_TITLE_RE, (title) => (BLOCKER_TITLE_RE.test(title) && BLOCKER_RE.test(title) ? title : ''));
}

/** True when the entry is about the URL, and not about a later one it waits for: `Blocked by <url>: <issue>`. */
export function isOwner(line: string, url: string): boolean {
  if (ownUrl(line) !== url) return false;
  const isAfterBlocker = BLOCKER_RE.test(textBefore(line, url));
  return !(isAfterBlocker && ENTRY_URL_RE.test(line.slice(line.lastIndexOf(url) + url.length)));
}

/** True when no word stands between the list marker or checkbox and the first URL or its link. */
export function opensWithUrl(line: string): boolean {
  const url = ownUrl(line);
  return url !== undefined && !hasWords(textBefore(line, url));
}

function hasWords(before: string): boolean {
  return /[\p{L}\p{N}]/u.test(before.replace(/^\s*\d+\.\s/, '').replace(/\[[ x]\]/i, ''));
}

/** The words before a later issue URL that make it a mention, so the entry is still about its first one. */
const MENTION_RE =
  /\b(?:see(?: also)?|related to|blocked by|depends on|waiting (?:for|on)|dup(?:e|licate)? of|part of)[\s:]*$/i;

/**
 * The URL that ties an entry to its other copies in the list (#2191). Prune
 * deletes them all once one is finished, so this is stricter than `isOwner`:
 * undefined unless the line opens with the URL, after a "Done" tag at most, and
 * names any other issue only as a mention. `Comment on <url>`,
 * `<url> is done, next: <issue>` and `~~<url>~~ see <issue>` tie nothing.
 */
export function copyUrl(line: string): string | undefined {
  const url = ownUrl(line);
  if (url === undefined) return undefined;
  const before = textBefore(line, url);
  if (hasWords(before.replace(/\bdone\b/i, '').replace(/\d{4}-\d{2}-\d{2}/, ''))) return undefined;
  if (before.split('~~').length % 2 === 0 && !isStruck(line)) return undefined;
  return listsOtherIssue(line, url) ? undefined : url;
}

/** True when the line names an issue other than `url` in any way but a clear mention (`related to <issue>`). */
export function listsOtherIssue(line: string, url: string | undefined): boolean {
  return [...line.matchAll(new RegExp(ENTRY_URL_RE, 'g'))].some(
    (match) =>
      match[0] !== url &&
      match[0].includes('/issues/') &&
      !MENTION_RE.test(line.slice(0, match.index).replace(LINK_TITLE_RE, '')),
  );
}

/**
 * True for a PR entry whose line says it fixes the issue: `[#45](pr) for
 * <issue>`, `[#45](pr) Title (closes <issue>)`. Any other mention may mean
 * "blocked by", and "no longer closes" means the opposite.
 */
function doesCloseIssue(line: string, issueUrl: string): boolean {
  const [own, ...mentions] = line.matchAll(new RegExp(ENTRY_URL_RE, 'g'));
  const mention = mentions.find((match) => match[0] === issueUrl);
  if (!mention || !own[0].includes('/pull/') || !issueUrl.includes('/issues/')) return false;
  const before = line.slice(own.index + own[0].length, mention.index).replace(/\[[^[\]]*\]\($/, '');
  return /(?:^\)?\s*for|(?:^\)?|[(,;:—–])\s*(?:fixes|closes|resolves))[\s:]*$/i.test(before);
}

/**
 * Indexes of the top-level entries for the URL, outside code fences. Entries
 * that own the URL win; only without one does a PR entry that closes it count.
 */
export function findEntries(lines: string[], fenced: boolean[], url: string): number[] {
  const entries = lines.flatMap((line, i) => (!fenced[i] && ENTRY_LINE_RE.test(line) ? i : []));
  const owners = entries.filter((i) => isOwner(lines[i], url));
  return owners.length > 0 ? owners : entries.filter((i) => doesCloseIssue(lines[i], url));
}

/** Leading-whitespace width in columns; a tab goes to the next multiple of four, as in markdown. */
export function indentWidth(line: string): number {
  const indent = /^\s*/.exec(line)![0];
  let width = 0;
  for (const char of indent) width += char === '\t' ? 4 - (width % 4) : 1;
  return width;
}

/** The fence a line opens, or '' for any other line. */
function openedFence(line: string): string {
  return /^\s*(?:(?:[-*+]|\d+\.)\s+)?(`{3,}(?!.*`)|~{3,}(?!.*~))/.exec(line)?.[1] ?? '';
}

function isClosingFence(line: string, fence: string): boolean {
  const text = line.trim();
  return text.startsWith(fence) && text === fence[0].repeat(text.length);
}

/**
 * Index of the last line of the code block that opens at `start`, or `start`
 * when none does. Also `start` when a top-level entry or a heading comes before
 * the closing fence: the fence may never be closed, and its entry must not
 * swallow the next one.
 */
function codeBlockEnd(lines: string[], start: number): number {
  const fence = openedFence(lines[start]);
  if (!fence) return start;
  const end = lines.findIndex(
    (line, i) => i > start && (isClosingFence(line, fence) || ENTRY_LINE_RE.test(line) || /^#{1,6}\s/.test(line)),
  );
  return end !== -1 && isClosingFence(lines[end], fence) ? end : start;
}

/**
 * Exclusive end index of the entry at `start`: its line plus the notes
 * indented under it (one tab counts, #2153). Blank lines between notes, and
 * all lines of a code block, belong to the entry; blank lines after the last
 * note do not.
 */
export function entryBlockEnd(lines: string[], start: number): number {
  const entryIndent = indentWidth(lines[start]);
  let end = start + 1;
  for (let i = end; i < lines.length; i++) {
    if (lines[i].trim() === '') continue;
    const indent = indentWidth(lines[i]);
    if (indent < 2 || indent <= entryIndent) break;
    i = codeBlockEnd(lines, i);
    end = i + 1;
  }
  return end;
}

/**
 * Indexes of the notes directly under the entry at `start`: not the notes of
 * those notes, not code, and not a line that only continues a sentence.
 */
export function directNotes(lines: string[], start: number, fenced: boolean[]): number[] {
  const end = entryBlockEnd(lines, start);
  const notes: number[] = [];
  let i = start + 1;
  while (i < end) {
    if (fenced[i] || lines[i].trim() === '') {
      i++;
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s/.test(lines[i]) || lines[i - 1].trim() === '') notes.push(i);
    i = entryBlockEnd(lines, i);
  }
  return notes;
}

/**
 * The notes that name an entry's own PR: what `list-mark-done` writes
 * (`- **Done** — PR [#N](url) submitted, ...`) and the in-progress form
 * (`- **In Progress** — PR [#N](url)`). Any other mention ("Blocked by PR
 * [#45](url)") may be about someone else's PR (#1463 review).
 */
const OWN_PR_NOTE_RE = /^\s*[-*+]\s+\*\*(?:Done|In Progress)\*\*\s+(?:--?|[—–])\s+PR\s+\[#\d+\]\(([^()\s]+)\)/;

/** True when a direct note of the entry at `start` names the PR as the entry's own. */
export function hasOwnPrNote(lines: string[], start: number, fenced: boolean[], prUrl: string): boolean {
  return directNotes(lines, start, fenced).some((i) => OWN_PR_NOTE_RE.exec(lines[i])?.[1] === prUrl);
}

/** For each line, whether it is part of a fenced code block (the fences included). */
export function fencedLines(lines: string[]): boolean[] {
  return scanFences(lines).fenced;
}

/** Like `fencedLines`, but a fence that is never closed is text, so it cannot hide the rest of the list. */
export function closedFenceLines(lines: string[]): boolean[] {
  const { fenced, unclosedFrom } = scanFences(lines);
  return fenced.map((isFenced, i) => isFenced && i < unclosedFrom);
}

/** `unclosedFrom` is the line of the fence that is never closed, or the line count. */
function scanFences(lines: string[]): { fenced: boolean[]; unclosedFrom: number } {
  let fence = '';
  let openedAt = 0;
  const fenced = lines.map((line, i) => {
    if (fence) {
      if (isClosingFence(line, fence)) fence = '';
      return true;
    }
    fence = openedFence(line);
    openedAt = i;
    return fence !== '';
  });
  return { fenced, unclosedFrom: fence ? openedAt : lines.length };
}

/** A `~~` that opens a strike, or else one that closes it; inside a word it does neither. */
const STRIKE_RE = /((?<![^\s([*~])~~(?=\S))|~~(?![\p{L}\p{N}])/gu;

/**
 * True when the strike that opens the line covers its issue or PR URL, or runs
 * to the end of the line, the way `list-mark-done` writes it. In
 * `~~old title~~ new title` it does neither, and in `~~blocked by <url>~~
 * <issue>` the issue is still live. Strikes can be nested.
 */
export function isStruck(line: string): boolean {
  const body = line.replace(/^\s*(?:(?:[-*+]|\d+\.|#{1,6})\s+)?(?:\[[ x]\]\s*)?/i, '').trimEnd();
  if (!body.startsWith('~~')) return false;
  let depth = 0;
  for (const match of body.matchAll(STRIKE_RE)) {
    depth += match[1] ? 1 : -1;
    if (depth > 0) continue;
    const rest = body.slice(match.index + 2);
    return rest === '' || (ENTRY_URL_RE.test(body.slice(0, match.index)) && !/\/issues\/\d/.test(rest));
  }
  return body.length > 4 && body.endsWith('~~');
}

/**
 * Split a list file into lines without their line endings, plus the function
 * that joins edited lines back with the file's own ending (the more common
 * one when mixed) and its trailing newline, if it had one (#2179).
 */
export function splitListLines(content: string): { lines: string[]; join: (edited: string[]) => string } {
  const lines = content.split(/\r?\n/);
  const crlfCount = content.split('\r\n').length - 1;
  const eol = crlfCount * 2 > lines.length - 1 ? '\r\n' : '\n';
  const hasTrailingNewline = content.endsWith('\n');
  if (hasTrailingNewline) lines.pop();
  return { lines, join: (edited) => edited.join(eol) + (hasTrailingNewline ? eol : '') };
}
