/**
 * Parse issue list command (#82)
 * Parses markdown issue lists into structured JSON with tier classification
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ParseIssueListOutput, ParsedIssueItem } from '../formatters/json.js';
import { errorMessage } from '../core/errors.js';
import { parseGitHubUrl } from '../core/urls.js';
import {
  closedFenceLines,
  copyUrl,
  directNotes,
  ENTRY_URL_RE,
  entryBlockEnd,
  fencedLines,
  indentWidth,
  isStruck,
  opensWithUrl,
  ownUrl,
} from './curated-list.js';

interface ParseListOptions {
  filePath: string;
}

/**
 * Extract a GitHub issue URL from a markdown line.
 *
 * Guard 1: PR URLs (/pull/) are intentionally excluded. A pull-request URL is
 * never a valid issue candidate — collecting them inflates `availableCount` and
 * causes `vet-list` to spend API calls on URLs that cannot resolve as issues.
 *
 * Guard 2: the owner/repo must pass `parseGitHubUrl` (#1933). List URLs reach
 * the overnight dispatch line and quoted shell arguments, so a line whose URL
 * carries quotes, spaces or other characters GitHub never uses is dropped.
 */
function extractGitHubUrl(line: string): { repo: string; number: number; url: string } | null {
  const match = line.match(/https:\/\/github\.com\/([^/]+\/[^/]+)\/issues\/(\d+)/);
  if (match && parseGitHubUrl(match[0])) {
    return { repo: match[1], number: parseInt(match[2], 10), url: match[0] };
  }
  return null;
}

/** A checked checkbox right after the list marker; `[x](url)` is a link titled "x". */
const CHECKED_BOX_RE = /^\s*(?:(?:[-*+]|\d+\.)\s+)?\[x\](?!\()/i;

/** A list item. Bullet markers need a space after them, so a `**bold**` paragraph is not one. */
const LIST_ITEM_RE = /^\s*(?:[-*+]\s|\d+\.\s|\[[ x]\])/i;

/** True for a list item with an issue or PR URL; a URL in prose does not make an entry. */
function isEntryLine(line: string): boolean {
  return LIST_ITEM_RE.test(line) && ENTRY_URL_RE.test(line);
}

/** A markdown link (one level of brackets allowed in its text) or a bare URL. */
const LINK_RE = /\[(?:[^[\]]|\[[^[\]]*\])*\]\([^()]*\)|https?:\/\/\S+/g;

/** Stands in for a link while looking for a tag, so a linked title is never read as a status. */
const LINK = '\u{E000}';

/**
 * Where a "Done" status tag can start (#2138): at the start of the text, right
 * after the leading link, or after a dash with a space on both sides (`--done`
 * and `todo–done` are words of a title).
 */
const DONE_TAG_RE =
  /(?:(?<=^\u{E000}?)|\s(?:--?|[—–])(?=\s))[\s*]*(?:[✓\p{Extended_Pictographic}]\u{FE0F}?[\s*]*)?(?:status:[\s*]*)?done/giu;

/**
 * What may follow the tag, up to the end of the line: punctuation, "merged", a
 * PR number and a date. Any other word makes it a title ("Done button is
 * misaligned", "Done - label wraps"), which sits after a dash too in
 * `- [#12](url) — title`. `pruneIssueList` deletes on this match, so an
 * unusual tag that is missed is better than a live entry that is lost.
 */
const DONE_TAG_END_RE =
  /^(?:[\s*.,;:!()—–✓\p{Extended_Pictographic}\u{FE0F}-]|merged|(?:in\s+)?PR\s*(?:#\d+|\u{E000})|in\s+#\d+|\d{4}-\d{2}-\d{2})*$/iu;

/** What makes a bold tag final: a numbered or linked PR, or "merged". `**Done** PR was reverted` is still live. */
const BOLD_DONE_END_RE = /^\*\*(?:\s+merged\b|[\s—–:(-]+(?:in\s+)?PR\s*(?:#\d|\u{E000}))/iu;

/** A tag in front of the entry's link: `Done: [#12](url) Title`. */
const DONE_BEFORE_LINK_RE = /^(?:[\s*.:!—–-]|\d{4}-\d{2}-\d{2})*\u{E000}/u;

const FIXED_DONE_RE = /\s(?:--?|[—–])\s+fixed \(done\)[\s.]*$/i;

/** `line` without its "Done" status tag, or null when it has none. */
function withoutDoneTag(line: string): string | null {
  const links: string[] = [];
  const masked = line.replaceAll(LINK_RE, (link) => {
    links.push(link);
    return LINK;
  });
  const prefix = /^\s*(?:(?:[-*+]|\d+\.)\s+)?(?:\[[ x]\]\s*)?/i.exec(masked)![0];
  const text = masked.slice(prefix.length);
  const restore = (untagged: string): string => {
    let next = 0;
    return (prefix + untagged).replaceAll(LINK, () => links[next++] ?? '');
  };

  for (const match of text.matchAll(DONE_TAG_RE)) {
    const rest = text.slice(match.index + match[0].length);
    const isBoldAfterDash = /[—–-]\s+\*\*done$/i.test(match[0]) && BOLD_DONE_END_RE.test(rest);
    const isBeforeLink = match.index === 0 && DONE_BEFORE_LINK_RE.test(rest) && ENTRY_URL_RE.test(links[0]);
    if (isBoldAfterDash || isBeforeLink || DONE_TAG_END_RE.test(rest)) {
      return restore(text.slice(0, match.index) + rest);
    }
  }
  return FIXED_DONE_RE.test(text) ? restore(text.replace(FIXED_DONE_RE, '')) : null;
}

const TITLE_EDGE_RE = /[\s\-\u2013\u2014:]/;

/** Remove leading and trailing spaces, dashes and colons. A `[...]+$` regex takes quadratic time on a long run. */
function trimTitle(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && TITLE_EDGE_RE.test(text[start])) start++;
  while (end > start && TITLE_EDGE_RE.test(text[end - 1])) end--;
  return text.slice(start, end);
}

/** Extract issue title from a markdown line (text after URL or checkbox) */
function extractTitle(line: string): string {
  // Remove the "Done" marker, if the entry has one
  const untagged = withoutDoneTag(line) ?? line;
  // Remove markdown link syntax: [title](url) -> title
  let cleaned = untagged.replaceAll(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  // Remove bare URLs
  cleaned = cleaned.replaceAll(/https?:\/\/\S+/g, '');
  // Remove list markers (-, *, +, numbered)
  cleaned = cleaned.replace(/^\s*[-*+]\s*/, '').replace(/^\s*\d+\.\s*/, '');
  // Remove the checkbox (a `[x]` later in the text belongs to the title)
  cleaned = cleaned.replace(/^(?:~~)?\[[ x]\]\s*/i, '');
  // Remove strikethrough markers
  cleaned = cleaned.replaceAll('~~', '');
  return trimTitle(cleaned);
}

/** Determine if a line represents a completed item */
function isCompleted(line: string): boolean {
  return isStruck(line) || CHECKED_BOX_RE.test(line) || withoutDoneTag(line) !== null;
}

const SCORE_RE = /Score\s+(\d+(?:\.\d+)?)\/10/gi;

/**
 * Extract a score from a sub-bullet line: the last `Score 8/10` in the line,
 * or any bare `N/10` / `N.N/10` inside the first bold span
 * (`**Pursue (7/10)**`, `**Vetted 2026-09-16: 7/10, pursue first.**`) (#1730).
 */
function extractScore(line: string): number | undefined {
  const match = [...line.matchAll(SCORE_RE)].at(-1) ?? firstBoldSpan(line)?.match(/(?<![\d.])(\d+(?:\.\d+)?)\/10\b/);
  return match ? parseFloat(match[1]) : undefined;
}

/**
 * The score the on-disk prune goes by: the highest `N/10` of the note, since
 * `Score 3/10, now 8/10` and `Score 8/10, was 3/10` are both live. A low one
 * counts only as `Score N/10` or as `(N/10)` in a leading bold span, so a
 * date-like `3/10` or a `Complexity score 3/10` never deletes an entry.
 */
function pruneScore(note: string, minScore: number): number | undefined {
  const score = Math.max(
    ...[...note.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\/10\b/g)].map((match) => parseFloat(match[1])),
  );
  const isPinned = /(?<!\p{L}\s+)\bScore\s+[\d.]+\/10|^\*\*[^*]*\([\d.]+\/10\)/iu.test(note);
  return isPinned || score >= minScore ? score : undefined;
}

/**
 * Extract the first bold span (`**...**`) from a line, trimmed.
 * Anchoring status detection to the first bold span avoids false positives
 * from explanatory tails that happen to bold an English verb (`...we should
 * **hold** off until next quarter...`). Returns null when the line has no
 * bold markup.
 */
function firstBoldSpan(line: string): string | null {
  const m = line.match(/\*\*([^*]+)\*\*/);
  return m ? m[1].trim() : null;
}

/**
 * First bold span with leading decoration (emoji, checkmarks, punctuation)
 * stripped, so `**✅ MERGED — re-vet...**` normalizes to `MERGED — re-vet...`.
 */
function normalizedBoldSpan(line: string): string | null {
  const span = firstBoldSpan(line);
  if (!span) return null;
  return span.replace(/^[^\p{L}\p{N}]+/u, '');
}

/**
 * Match a status keyword as a PREFIX of the normalized bold span, ending at a
 * word boundary (end of span, whitespace, or punctuation). Real curator spans
 * look like `✅ MERGED — re-vet 2026-08-07: ...`, not a bare keyword.
 *
 * Curators also commonly lead with the score
 * (`**Score 8/10 — ✅ MERGED (confirmed ...).**`), so a `Score N/10` +
 * separator prefix is stripped before testing keywords.
 */
function spanStartsWithKeyword(line: string, keywords: RegExp): boolean {
  const kw = normalizedBoldSpan(line);
  if (!kw) return false;
  const stripped = kw.replace(/^Score\s+\d+(?:\.\d+)?\/10\s*[—–\-:.,;]?\s*/iu, '').replace(/^[^\p{L}\p{N}]+/u, '');
  return keywords.test(stripped);
}

/**
 * Check if a sub-bullet's first bold span is a terminal status — completed,
 * abandoned, or being held back from pursuit (#1179). Used by
 * `parseIssueList` for in-memory bucketing.
 *
 * Curators' freshness-sweep vocabulary has grown beyond the original five
 * keywords. `hold`, `continue watch`, and `downgrade` all mean "this is no
 * longer in the actionable bucket" — different from "completed", but
 * equivalent for the question `parseIssueList` answers
 * ("which URLs are still pursuable?").
 *
 * `pruneIssueList` uses the stricter {@link DELETABLE_NOTE_RE} instead,
 * since on-disk deletion must not silently remove items the curator
 * explicitly parked.
 */
function isSubBulletTerminal(line: string): boolean {
  return spanStartsWithKeyword(
    line,
    /^(?:Skipped|Skip|Done|Dropped|Merged|Closed|Hold|Continue watch|Downgrade)(?![\p{L}\p{N}])/iu,
  );
}

/**
 * A "delete-from-disk" status at the start of a note. Strictly the original
 * five keywords — `pruneIssueList` mutates the markdown file in place, and a
 * curator's `**Hold**` annotation means "park", not "delete" (#1179).
 *
 * Stricter than the in-memory matchers: the bold tag must lead the note, and
 * the keyword must be followed, inside the span or after it, by a separator, a
 * date, an emoji or the end of the line. `**Merged upstream fix doesn't cover
 * our case**`, `**Skip** CI when testing`, `**Closed**, still want this` and
 * `**Done-ish**` are prose, not status tags, and `**Done:** reproduced it` is a
 * progress label; deleting on them destroys curator entries. Under-counting
 * availability is acceptable, disk deletion is not.
 */
const DELETABLE_NOTE_RE =
  /^[^\p{L}\p{N}*~[>]*\*\*[^\p{L}\p{N}*~]*(?!Done[\s*]*:)(?:Skip|Done|Dropped|Merged|Closed)\s*(?:\*\*\s*)?(?:$|[—–:.;(!✓\p{Extended_Pictographic}]|--?(?:\s|$)|\d{4}-\d{2}-\d{2})/iu;

/**
 * The part of a note that is about its parent, without the list marker. In a
 * note with a PR URL that is the text before the URL; the rest is about the
 * PR. A tag in front of an issue is that issue's own (`**Done** — backend part
 * <issue url>`), unless the note says why the parent goes (`duplicate of`).
 */
function textAboutParent(line: string): string {
  const note = line.replace(/^\s*(?:(?:[-*+]|\d+\.)\s+)?/, '');
  const url = ENTRY_URL_RE.exec(note);
  if (!url) return note;
  const before = note.slice(0, url.index).replace(/\[[^[\]]*\]\($/, '');
  const isAboutParent =
    url[0].includes('/pull/') || /\b(?:dup(?:e|licate)? of|superseded by|covered by|see)[\s:]*$/i.test(before);
  return isAboutParent ? before : '';
}

/**
 * Check if a sub-bullet's first bold span is in-progress (not available,
 * but NOT safe to prune). Includes the "decision pending" vocabulary
 * curators use when an issue is being investigated but not yet bucketed
 * (#1179).
 */
function isSubBulletInProgress(line: string): boolean {
  return spanStartsWithKeyword(
    line,
    /^(?:In Progress|Waiting|Wait|Post findings first|Ship now|Viable not urgent|PR OPEN|IMPLEMENTED)(?![\p{L}\p{N}])/iu,
  );
}

/**
 * Check if a sub-bullet's first bold span says the item is blocked on
 * something outside the user's control (#1730). Runs after the terminal /
 * in-progress checks, so a span that STARTS with `Wait` still lands in
 * `completed` as before; this catches `blocked` / `wait` later in the span.
 */
function isSubBulletBlocked(line: string): boolean {
  const span = firstBoldSpan(line);
  return span !== null && /\b(?:blocked|wait(?:ing|s)?)\b/i.test(span);
}

/** A `##` section whose items are vetted but blocked (`## Queued ...`, `## Blocked on ...`) (#1730). */
function isBlockedSection(heading: string): boolean {
  return /^Queued\b/i.test(heading) || /\bblocked\b/i.test(heading);
}

/** Parse a markdown string into structured issue items */
export function parseIssueList(content: string): ParseIssueListOutput {
  const lines = content.split('\n');
  const available: ParsedIssueItem[] = [];
  const completed: ParsedIssueItem[] = [];
  const blocked: ParsedIssueItem[] = [];
  let currentTier = 'Uncategorized';
  // Heading level that set currentTier. A `###` under a `##` tier is a
  // sub-group (repo heading, blocker note) and must not clobber the tier (#1730).
  let tierLevel = 0;
  let currentGroup: string | undefined;
  let sectionBlocked = false;
  let lastItem: ParsedIssueItem | null = null;
  // Track which array the last item was placed in so sub-bullets can move it
  let lastBucket: ParsedIssueItem[] | null = null;
  const moveLastItem = (to: ParsedIssueItem[]): void => {
    const idx = lastBucket!.indexOf(lastItem!);
    if (idx !== -1) lastBucket!.splice(idx, 1);
    to.push(lastItem!);
    lastBucket = to;
  };
  // Indentation of the last entry line, or null when there is no entry above —
  // a line is a sub-bullet only when indented deeper than its parent (handles
  // wholly-indented lists whose sibling items share the same indent). A PR
  // entry has an indent but no lastItem: its notes are read, and credited to
  // no issue (#2191).
  let entryIndent: number | null = null;
  const fenced = closedFenceLines(lines);

  for (const [i, line] of lines.entries()) {
    if (fenced[i]) continue;

    // Check for section headings (# or ##)
    const headingMatch = line.match(/^(#{1,3})\s+(.+)/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      if (level === 3 && tierLevel === 2) {
        currentGroup = text;
      } else {
        currentTier = text;
        tierLevel = level;
        currentGroup = undefined;
        sectionBlocked = isBlockedSection(text);
      }
      lastItem = null;
      entryIndent = null;
      continue;
    }

    // Skip empty lines and non-list items
    if (!LIST_ITEM_RE.test(line)) {
      continue;
    }

    // Indented lines are sub-bullets and NEVER create a new item. For
    // URL-bearing lines (merged-PR links, competitor PRs, cross-references)
    // the line must be indented DEEPER than its parent — lines at the
    // parent's own indent are siblings in wholly-indented lists and fall
    // through to create items. URL-less lines can't create items anyway, so
    // any >=2-space indent makes them sub-bullets, even at the parent's own
    // indent (a `  - **Done**` status line beside an equally-indented item).
    // Tabs count by column so `\t- ...` sub-bullets nest correctly.
    const indent = indentWidth(line);
    const ghUrl = extractGitHubUrl(line);
    // `**Merged** — <pr>` and `Competing PR <pr>` are notes, not PR entries
    const isEntry = ghUrl !== null || opensWithUrl(line);
    if (entryIndent !== null && indent >= 2 && (isEntry ? indent > entryIndent : true)) {
      if (!lastItem) continue;
      const score = extractScore(line);
      if (score !== undefined) {
        lastItem.score = score;
      }
      // Check if sub-bullet marks item as terminal/in-progress, or blocked
      if (lastBucket !== completed && (isSubBulletTerminal(line) || isSubBulletInProgress(line))) {
        moveLastItem(completed);
      } else if (lastBucket === available && isSubBulletBlocked(line)) {
        moveLastItem(blocked);
      }
      continue;
    }

    // A line without an issue URL is not an item, but the notes below it are
    // its own, not those of the item above. Issues under a bullet without any
    // URL (`- owner/repo`) are items.
    if (!ghUrl) {
      lastItem = null;
      entryIndent = ENTRY_URL_RE.test(line) ? indent : null;
      continue;
    }

    const title = extractTitle(line);
    const item: ParsedIssueItem = {
      repo: ghUrl.repo,
      number: ghUrl.number,
      title: title || `#${ghUrl.number}`,
      tier: currentTier,
      ...(currentGroup !== undefined && { group: currentGroup }),
      url: ghUrl.url,
    };

    lastBucket = isCompleted(line) ? completed : sectionBlocked ? blocked : available;
    lastBucket.push(item);
    lastItem = item;
    entryIndent = indent;
  }

  // Dedupe by URL across both buckets (#1179). Curated lists routinely
  // mention the same issue in multiple sections (e.g. an item under
  // "Pursue" plus a freshness-sweep entry under "Pending Vet"), and the
  // raw per-line counts overstate availability. Rules:
  //   - If a URL appears in `completed[]` at all, it is filtered out of
  //     `available[]`. Curators add a terminal annotation (`**hold**`,
  //     `Done`, etc.) on a later occurrence precisely to override an
  //     earlier "pursue" line; the terminal classification wins.
  //   - Likewise a URL in `blocked[]` is filtered out of `available[]`,
  //     and a URL in `completed[]` out of `blocked[]` (#1730).
  //   - Within each bucket, the first occurrence is kept (preserves the
  //     parse order and the tier of the original entry).
  const dedupe = (items: ParsedIssueItem[], ...exclude: ParsedIssueItem[][]): ParsedIssueItem[] => {
    const seen = new Set(exclude.flatMap((bucket) => bucket.map((item) => item.url)));
    return items.filter((item) => {
      if (seen.has(item.url)) return false;
      seen.add(item.url);
      return true;
    });
  };
  const dedupedCompleted = dedupe(completed);
  const dedupedBlocked = dedupe(blocked, completed);
  const dedupedAvailable = dedupe(available, completed, blocked);

  return {
    available: dedupedAvailable,
    completed: dedupedCompleted,
    blocked: dedupedBlocked,
    availableCount: dedupedAvailable.length,
    completedCount: dedupedCompleted.length,
    blockedCount: dedupedBlocked.length,
  };
}

/**
 * Number of lines in the YAML frontmatter block that opens the file, fences
 * included; 0 when there is none. A leading `---` is a rule, not a fence, when
 * a tier heading or a list entry with a URL comes before the next `---`, unless
 * the block opens with a `key:`. A single `#` does not count as a heading here:
 * it is also a YAML comment.
 */
function frontmatterLength(lines: string[]): number {
  if (!/^\u{FEFF}?---\s*$/u.test(lines[0])) return 0;
  const end = lines.findIndex((line, i) => i > 0 && /^(?:---|\.\.\.)\s*$/.test(line));
  if (end === -1) return 0;
  if (/^[\w-]+:(?:\s|$)/.test(lines[1])) return end + 1;
  return lines.slice(1, end).some((line) => /^#{2,6}\s/.test(line) || isEntryLine(line)) ? 0 : end + 1;
}

const HEADING_RE = /^(#{1,3})\s+/;

/** True when a line below an entry lists a different issue, rather than being a note about the entry's own. */
function isOtherIssue(line: string, entry: string): boolean {
  const url = extractGitHubUrl(line)?.url;
  return url !== undefined && opensWithUrl(line) && url !== ownUrl(entry);
}

/** An entry with its notes, or a single line outside the entries. */
interface ListBlock {
  start: number;
  /** Exclusive end index. */
  end: number;
  /** The URL it shares with its other copies, if that is clear. */
  url?: string;
  isFinished?: boolean;
  /** Another issue is listed below it, so it does not go with a finished copy. */
  hasNestedIssue?: boolean;
  hasLowScore?: boolean;
}

/**
 * Prune a markdown issue list: remove completed, skipped, and low-score items.
 * Rewrites the file in place, removing:
 * - Items with strikethrough, [x], Done, Skip, or Dropped status
 * - Items with score < minScore
 * - Other copies of a finished item
 * - Empty section headings left after removal
 * - Sub-bullets belonging to removed items
 *
 * Notes go or stay with their entry (`entryBlockEnd`). An indented line
 * is judged on its own only when it is a list item with an issue or PR URL and
 * not already a note of such an item, so issues nested under a repo bullet can
 * be pruned while a ticked `- [x] reproduced` note never is, whether or not
 * its parent has a URL. A live issue nested under a finished entry goes with
 * it.
 *
 * Once one copy of an issue is finished, by its line or by a status note, every
 * entry that is clearly about that URL goes (`copyUrl`): `parseIssueList`
 * counts the issue as finished, and a copy left behind would make it available
 * again (#2191). A copy with another issue nested below it stays. A low score rates one copy and removes only that one, as the
 * issue is still available through the others.
 *
 * A leading frontmatter block (#2138), fenced code and text outside the entries
 * (rules, quotes, paragraphs) are copied through untouched.
 *
 * @returns Count of items removed
 */
export function pruneIssueList(content: string, minScore: number = 6): { pruned: string; removedCount: number } {
  const allLines = content.split('\n');
  const bodyStart = frontmatterLength(allLines);
  const lines = allLines.slice(bodyStart);
  const fenced = fencedLines(lines);
  const blocks: ListBlock[] = [];

  let end: number;
  for (let i = 0; i < lines.length; i = end) {
    const line = lines[i];
    end = i + 1;
    // Prune looks at issue AND PR entries: a curator's PR line with a MERGED
    // sub-bullet must still be removable even though extractGitHubUrl (Guard 1)
    // refuses PR URLs as issue candidates (#1637).
    const isEntry = isEntryLine(line);

    // Headings stay for now (empty ones go in a second pass)
    if (fenced[i] || HEADING_RE.test(line) || (!isEntry && indentWidth(line) > 0)) {
      blocks.push({ start: i, end });
      continue;
    }

    // A completed list item goes even without a GitHub URL
    const isDone = /^\s*[-*+]\s/.test(line) && isCompleted(line);
    if (!isDone && !isEntry) {
      blocks.push({ start: i, end });
      continue;
    }
    end = entryBlockEnd(lines, i);
    const notes = directNotes(lines, i, fenced).map((k) => textAboutParent(lines[k]));
    // A later score replaces an earlier one
    const score = notes.flatMap((note) => pruneScore(note, minScore) ?? []).at(-1);
    blocks.push({
      start: i,
      end,
      url: copyUrl(line),
      hasNestedIssue: lines.slice(i + 1, end).some((note, k) => !fenced[i + 1 + k] && isOtherIssue(note, line)),
      isFinished: isDone || notes.some((note) => DELETABLE_NOTE_RE.test(note)),
      hasLowScore: score !== undefined && score < minScore,
    });
  }

  const finishedUrls = new Set(blocks.filter((block) => block.isFinished).map((block) => block.url));
  const kept = blocks.filter(
    ({ url, isFinished, hasLowScore, hasNestedIssue }) =>
      !isFinished && !hasLowScore && (hasNestedIssue || url === undefined || !finishedUrls.has(url)),
  );
  const removedCount = blocks.length - kept.length;
  const output = kept.flatMap(({ start, end: blockEnd }) =>
    lines.slice(start, blockEnd).map((text, k) => ({ text, isFenced: fenced[start + k] })),
  );

  // Second pass: remove empty section headings (nothing but deeper headings up
  // to the next heading of the same or a higher level, or the end of the file).
  // A heading with an issue or PR URL is content, not a section.
  const headingLevel = (line: (typeof output)[number]): number =>
    line.isFenced || ENTRY_URL_RE.test(line.text) ? 0 : (HEADING_RE.exec(line.text)?.[1].length ?? 0);
  const cleaned = output.filter((line, i) => {
    const level = headingLevel(line);
    if (level === 0) return true;
    const next = output.slice(i + 1).find((later) => later.text.trim() !== '' && headingLevel(later) <= level);
    return next !== undefined && headingLevel(next) === 0;
  });

  // Collapse consecutive blank lines into at most one
  const collapsed = cleaned.filter(
    (line, i) => line.isFenced || line.text.trim() !== '' || i === 0 || cleaned[i - 1].text.trim() !== '',
  );

  // Remove trailing blank lines
  while (collapsed.at(-1)?.text.trim() === '') {
    collapsed.pop();
  }

  const pruned = [...allLines.slice(0, bodyStart), ...collapsed.map((line) => line.text)].join('\n') + '\n';
  return { pruned, removedCount };
}

// eslint-disable-next-line @typescript-eslint/require-await -- async keeps the Promise-returning contract callers rely on; the body has no await yet
export async function runParseList(options: ParseListOptions): Promise<ParseIssueListOutput> {
  const filePath = path.resolve(options.filePath);

  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const msg = errorMessage(error);
    throw new Error(`Failed to read file: ${msg}`, { cause: error });
  }

  return parseIssueList(content);
}

export { type ParseIssueListOutput, type ParsedIssueItem } from '../formatters/json.js';
