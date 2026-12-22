/**
 * Shared line-matching helpers for the curated issue-list commands
 * (`list-move-tier`, `list-mark-done`, the `vet-list` prune) and the daily
 * merge loop. All of them locate entries in the same markdown file, so they
 * must agree on what counts as an entry line, where its block ends (#2153) and
 * on URL matching semantics — they had drifted (#1442).
 */

/** Top-level list entry — `- `, `* `, `+ `, or `1.` at the start (no leading whitespace). */
export const ENTRY_LINE_RE = /^[*+-]\s|^\d+\.\s/;

/** The entry's leading list marker, for stripping before inspecting the body. */
export const ENTRY_MARKER_RE = /^(?:[*+-]\s+|\d+\.\s+)/;

/**
 * Match the URL only when followed by a non-digit character (or end of
 * line). A bare `includes(issueUrl)` would match `issues/1` against a line
 * containing `issues/10`, so acting on issue 1 would also hit issues
 * 10/100/... (#1442).
 */
export function lineMentionsUrl(line: string, issueUrl: string): boolean {
  const idx = line.indexOf(issueUrl);
  if (idx === -1) return false;
  const next = line.charCodeAt(idx + issueUrl.length);
  // NaN (end of string) → boundary OK. Otherwise reject any digit
  // immediately after the URL so 'issues/1' doesn't match 'issues/10'.
  return Number.isNaN(next) || next < 48 /* '0' */ || next > 57; /* '9' */
}

/** Leading-whitespace width with tabs expanded to two columns. */
export function indentWidth(line: string): number {
  return line.match(/^\s*/)![0].replaceAll('\t', '  ').length;
}

/**
 * Exclusive end index of the entry at `start`: its line plus the notes
 * indented under it (one tab counts, #2153). Blank lines between notes, also
 * inside a code block, belong to the entry; blank lines after the last note
 * do not.
 */
export function entryBlockEnd(lines: string[], start: number): number {
  const entryIndent = indentWidth(lines[start]);
  let end = start + 1;
  for (let i = end; i < lines.length; i++) {
    const isBlank = lines[i].trim() === '';
    const indent = indentWidth(lines[i]);
    if (!isBlank && (indent < 2 || indent <= entryIndent)) break;
    if (!isBlank) end = i + 1;
  }
  return end;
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
