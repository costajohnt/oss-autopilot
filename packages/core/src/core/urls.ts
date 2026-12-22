/**
 * GitHub URL parsing + owner/repo helpers.
 *
 * All functions enforce an `https://github.com/` prefix and validate
 * owner/repo characters. Extracted from utils.ts under #1116.
 */

/**
 * Represents a parsed GitHub pull request or issue URL.
 *
 * @property owner - The repository owner (e.g., `"facebook"`)
 * @property repo - The repository name (e.g., `"react"`)
 * @property number - The PR or issue number
 * @property type - Whether the URL points to a pull request or an issue
 */
export interface ParsedGitHubUrl {
  owner: string;
  repo: string;
  number: number;
  type: 'pull' | 'issues';
}

// Validation patterns for GitHub owner and repo names
const OWNER_PATTERN = /^[\w-]+$/;
const REPO_PATTERN = /^[\w.-]+$/;

function isValidOwnerRepo(owner: string, repo: string): boolean {
  return OWNER_PATTERN.test(owner) && REPO_PATTERN.test(repo);
}

/**
 * Parses a GitHub pull request or issue URL into its components.
 *
 * Only accepts HTTPS GitHub URLs (`https://github.com/...`). Returns `null` for
 * invalid URLs, non-GitHub URLs, or URLs with invalid owner/repo characters.
 *
 * @example
 * parseGitHubUrl('https://github.com/facebook/react/pull/123')
 * // { owner: "facebook", repo: "react", number: 123, type: "pull" }
 *
 * @example
 * parseGitHubUrl('https://example.com/not-github')
 * // null
 */
export function parseGitHubUrl(url: string): ParsedGitHubUrl | null {
  if (!url.startsWith('https://github.com/')) {
    return null;
  }

  const prMatch = url.match(/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/);
  if (prMatch) {
    const owner = prMatch[1];
    const repo = prMatch[2];
    if (!isValidOwnerRepo(owner, repo)) {
      return null;
    }
    return {
      owner,
      repo,
      number: parseInt(prMatch[3], 10),
      type: 'pull',
    };
  }

  const issueMatch = url.match(/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  if (issueMatch) {
    const owner = issueMatch[1];
    const repo = issueMatch[2];
    if (!isValidOwnerRepo(owner, repo)) {
      return null;
    }
    return {
      owner,
      repo,
      number: parseInt(issueMatch[3], 10),
      type: 'issues',
    };
  }

  return null;
}

/**
 * An issue or PR URL without its query, fragment or trailing path
 * (`.../pull/7/files?w=1` gives `.../pull/7`), letter case kept. Null when the
 * whole string is not one GitHub issue or PR URL (see {@link parseGitHubUrl}).
 */
export function canonicalGitHubUrl(url: string): string | null {
  const match = url.match(/^https:\/\/github\.com\/([^/]+\/[^/]+\/(?:issues|pull))\/(\d+)(?:[#/?].*)?$/);
  if (!match) return null;
  const canonical = `https://github.com/${match[1]}/${Number(match[2])}`;
  return parseGitHubUrl(canonical) ? canonical : null;
}

/**
 * Case-insensitive identity of a GitHub issue or PR URL: `owner/repo#number`,
 * lowercased. Trailing slashes, `#fragment`s and `?query`s fall away because
 * only the path segments are read, and `/issues/N` and `/pull/N` map to the
 * same key: a repo has one number space, so a bare `#N` mention names the
 * same object whichever kind it is. Returns null when the URL does not
 * parse (see {@link parseGitHubUrl}).
 *
 * @example
 * issueRefKey('https://github.com/Org/Repo/issues/5/')
 * // "org/repo#5"
 */
export function issueRefKey(url: string): string | null {
  const parsed = parseGitHubUrl(url);
  return parsed ? `${parsed.owner.toLowerCase()}/${parsed.repo.toLowerCase()}#${parsed.number}` : null;
}

/**
 * The key of a URL-keyed state map (`dismissedIssues`, `dismissedPRHeads`,
 * `statusOverrides`) that names the same issue or PR as `url` (#2001): `url`
 * itself when present, else the key with the same {@link issueRefKey}, so a
 * mixed-case owner/repo or the `/issues/N` form of a PR still finds the entry.
 * Keys stay URLs because older clients sharing the Gist look them up by exact
 * URL. undefined when there is no such key.
 */
export function findRefKey(map: Readonly<Record<string, unknown>> | undefined, url: string): string | undefined {
  if (!map) return undefined;
  if (Object.hasOwn(map, url)) return url;
  const key = issueRefKey(url);
  // ponytail: linear scan per miss, and these maps are never pruned, so cost grows with every
  // dismiss/override ever made. Upgrade: build a ref -> key index once per daily/dashboard pass.
  return key === null ? undefined : Object.keys(map).find((k) => issueRefKey(k) === key);
}

/**
 * Extracts the owner and repo from a GitHub web URL
 * (e.g. `https://github.com/owner/repo/pull/42`, `https://github.com/owner/repo/`).
 *
 * Unlike {@link parseGitHubUrl}, this does **not** require a PR or issue number.
 *
 * @example
 * extractOwnerRepo('https://github.com/vercel/next.js/')
 * // { owner: "vercel", repo: "next.js" }
 */
export function extractOwnerRepo(url: string): { owner: string; repo: string } | null {
  if (!url.startsWith('https://github.com/')) return null;
  const match = url.match(/github\.com\/([^/]+)\/([^/]+)/);
  if (!match) return null;

  const owner = match[1];
  const repo = match[2];
  if (!isValidOwnerRepo(owner, repo)) return null;

  return { owner, repo };
}

/**
 * Splits an `"owner/repo"` string into its owner and repo components.
 *
 * @throws {Error} If the input is not in the form `"owner/repo"`.
 */
export function splitRepo(repoFullName: string): { owner: string; repo: string } {
  const [owner, repo] = repoFullName.split('/', 2);
  if (!owner || !repo) {
    throw new Error(`Invalid repo format: expected "owner/repo", got "${repoFullName}"`);
  }
  return { owner, repo };
}

/**
 * Case-insensitive check whether a repo owner matches the given GitHub username.
 * Used to skip a user's own repos (PRs to your own repos aren't OSS contributions).
 */
export function isOwnRepo(owner: string, username: string): boolean {
  return owner.toLowerCase() === username.toLowerCase();
}

/** True when `owner` is listed in `config.untrackedOrgs` (case-insensitive). */
export function isUntrackedOrg(owner: string, untrackedOrgs: readonly string[] = []): boolean {
  const ownerLower = owner.toLowerCase();
  return untrackedOrgs.some((org) => org.toLowerCase() === ownerLower);
}

/** GitHub's PR body limit. */
export const MAX_BODY_CHARS = 65_536;

/**
 * A blank line, or the start of a list item or heading. Inline code, and a
 * comment that opens mid-line, cannot run past one, so stray openers in one
 * checklist item never hide the next (#2167).
 */
const BLOCK_BREAK = String.raw`\n[ \t]*(?:\n|(?:[-*+]|\d+[.)]|#{1,6})[ \t])`;
/** What may stand before a block's opener on its line; longer than this is not an indent. */
const MAX_BLOCK_PREFIX = 200;
const COMMENT_PREFIX_RE = /^[ \t>]*$/;
const FENCE_PREFIX_RE = /^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)*$/;
/** An opening fence's info string holds no backtick; one that does makes it inline code. */
const FENCE_INFO_RE = /[^`\n]*\n/y;

/** `find(from)` for a `from` that only grows, searching each stretch of text once. */
function searchForward(find: (from: number) => number): (from: number) => number {
  let at = -2;
  return (from) => {
    if (at !== -1 && at < from) at = find(from);
    return at;
  };
}

/** Finds where the comment, fence or code span that opens at an index ends; -1 when none does. */
function nonProseScanner(text: string): (i: number) => number {
  const nextCommentClose = searchForward((from) => text.indexOf('-->', from));
  const nextNewline = searchForward((from) => text.indexOf('\n', from));
  const blockBreak = new RegExp(BLOCK_BREAK, 'g');
  const nextBreak = searchForward((from) => {
    blockBreak.lastIndex = from;
    return blockBreak.exec(text)?.index ?? -1;
  });
  const isBrokenBefore = (from: number, end: number): boolean => {
    const at = nextBreak(from);
    return at !== -1 && at < end;
  };

  let lineStart = 0;
  const isLedBy = (prefix: RegExp, i: number): boolean => {
    for (let n = nextNewline(lineStart); n !== -1 && n < i; n = nextNewline(lineStart)) lineStart = n + 1;
    return i - lineStart <= MAX_BLOCK_PREFIX && prefix.test(text.slice(lineStart, i));
  };

  const commentEnd = (i: number): number => {
    if (!text.startsWith('<!--', i)) return -1;
    const close = nextCommentClose(i + 4);
    if (close === -1 || (isBrokenBefore(i, close) && !isLedBy(COMMENT_PREFIX_RE, i))) return -1;
    return close + 3;
  };

  /** Fences at least this long have no closer left. */
  let unclosedRun = Infinity;
  /** A fence opens and closes on lines of its own, the closer at least as long as the opener. */
  const fenceEnd = (i: number, run: number): number => {
    FENCE_INFO_RE.lastIndex = i + run;
    if (run < 3 || run >= unclosedRun || !FENCE_INFO_RE.test(text) || !isLedBy(FENCE_PREFIX_RE, i)) return -1;
    const closer = /^[ \t>]*(`{3,})[ \t]*$/gm;
    closer.lastIndex = FENCE_INFO_RE.lastIndex;
    for (let m = closer.exec(text); m; m = closer.exec(text)) {
      if (m[1].length >= run) return closer.lastIndex;
    }
    unclosedRun = run;
    return -1;
  };

  /** A run of N backticks closed by the next N in the same block; failing that, half the run closes the other half. */
  const codeSpanEnd = (i: number, run: number): number => {
    const close = text.indexOf('`', i + run);
    const isClosed = close !== -1 && text.startsWith('`'.repeat(run), close);
    if (isClosed && !isBrokenBefore(i + run, close)) return close + run;
    return run >= 2 ? i + 2 * Math.floor(run / 2) : -1;
  };

  return (i) => {
    if (text[i] !== '`') return commentEnd(i);
    let run = 1;
    while (text[i + run] === '`') run++;
    const end = fenceEnd(i, run);
    return end === -1 ? codeSpanEnd(i, run) : end;
  };
}

/**
 * Markdown with its HTML comments and code (fenced and inline) blanked out:
 * the text GitHub links refs in, and where PR templates keep example
 * `Fixes #123` lines. Each comment, ``` fence and inline code span becomes one
 * space plus the line breaks it held, so line N of the result is line N of the
 * input. An opener with no closer is text. Linear time: a regex rescans to the
 * end from every unclosed opener.
 */
export function stripNonProse(markdown: string): string {
  const spanEnd = nonProseScanner(markdown);
  let out = '';
  let prose = 0;
  let i = 0;
  while (i < markdown.length) {
    const span = spanEnd(i);
    if (span === -1) {
      i++;
    } else {
      out += `${markdown.slice(prose, i)} ${markdown.slice(i, span).replaceAll(/[^\n]+/g, '')}`;
      prose = span;
      i = span;
    }
  }
  return out + markdown.slice(prose);
}

/** A PR body as GitHub stores it: at most {@link MAX_BODY_CHARS} characters, with the web editor's CRLF as LF. */
export function prBodyMarkdown(body: string): string {
  return body.slice(0, MAX_BODY_CHARS).replaceAll(/\r\n?/g, '\n');
}

/**
 * The part of a PR body GitHub acts on (#2167): {@link prBodyMarkdown} without
 * HTML comments and code, line for line. Every reader of refs or task boxes in
 * a PR body goes through this, so they agree on what a template example is.
 */
export function prBodyText(body: string): string {
  return stripNonProse(prBodyMarkdown(body));
}

const ISSUE_URL_REF = String.raw`https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)`;
const ISSUE_REF = String.raw`(?:${ISSUE_URL_REF}|(?:([\w.-]+\/[\w.-]+)?#|gh-)(\d+))`;

/**
 * GitHub's closing keyword (close, closes, closed, fix, fixes, fixed, resolve,
 * resolves, resolved; any case), an optional colon, then one ref: `#12`,
 * `GH-12`, `owner/repo#12` or an issue URL, bare or as the text of a Markdown link
 * (#2195). Each ref needs its own keyword, as on GitHub, so `Fixes #1, #2`
 * closes only #1. Groups 1-4 are the link text's ref, 5-6 the issue the link
 * points at, 7-10 the bare ref.
 */
const CLOSING_REF_RE = new RegExp(
  String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)(?::\s*|\s+)(?:\[${ISSUE_REF}\]\((?:${ISSUE_URL_REF}\b)?|${ISSUE_REF}\b)`,
  'gi',
);

/** One closing reference: `repo` is the `owner/repo` the text or its issue link names, null for a bare `#N`. */
export interface ClosingRef {
  repo: string | null;
  number: number;
}

/**
 * Issues `text` closes with a GitHub closing keyword (#2048), in order of
 * appearance. With `markdown` (a PR body), only its {@link prBodyText} is read,
 * as GitHub links nothing in comments and code; without it (a commit message)
 * every line counts. A linked ref names the issue its link points at.
 */
export function findClosingRefs(text: string, options: { markdown?: boolean } = {}): ClosingRef[] {
  const scanned = options.markdown ? prBodyText(text) : text;
  return Array.from(scanned.matchAll(CLOSING_REF_RE), (m) => ({
    repo: [m[5], m[1], m[3], m[7], m[9]].find(Boolean) ?? null,
    number: Number([m[6], m[2], m[4], m[8], m[10]].find(Boolean)),
  }));
}
