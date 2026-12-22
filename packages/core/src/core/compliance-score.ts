/**
 * PR compliance scoring (#1245).
 *
 * Extracted from `agents/pr-compliance-checker.md`'s in-prompt scoring
 * tables so the weights, thresholds, and per-check rules are
 * deterministic, unit-testable, and tunable without editing markdown.
 * Same architectural shape as success-grade (#858), linked-PR
 * classifier (#910), and anti-AI scan (#911).
 *
 * The function intentionally does not fetch PR data — callers (the MCP
 * tool, the CLI command, the agent) supply pre-fetched metadata so the
 * score is reproducible against fixture data and the same input shape
 * works for both live PRs and historical replay.
 */

export type ComplianceCheckStatus = 'pass' | 'warn' | 'fail';

export interface ComplianceCheckResult {
  status: ComplianceCheckStatus;
  weight: number;
  detail: string;
}

export type ComplianceRating = 'ready' | 'minor' | 'fix_first' | 'significant_work';

/** Emoji surfaced alongside the rating in agent output. */
export type ComplianceEmoji = '🌟' | '✅' | '⚠️' | '❌';

export interface ComplianceScoreResult {
  /** 0–100 weighted score across the six checks. */
  score: number;
  rating: ComplianceRating;
  emoji: ComplianceEmoji;
  checks: {
    issueReference: ComplianceCheckResult;
    description: ComplianceCheckResult;
    focusedChanges: ComplianceCheckResult;
    tests: ComplianceCheckResult;
    title: ComplianceCheckResult;
    branch: ComplianceCheckResult;
  };
}

/** Minimum PR metadata required to compute a compliance score. */
export interface PRMetadata {
  title: string;
  body: string;
  branch: string;
  filesChangedCount: number;
  additions: number;
  deletions: number;
  /**
   * Filenames touched by the PR. Used by the test-detection check to
   * decide whether the PR includes a test file.
   */
  files: string[];
}

/**
 * Verified state of an issue referenced from a PR body. Populated by
 * the compliance-score command (which calls the Issues API per
 * reference) and consumed by `checkIssueReference` to fail loud on
 * broken links (#1246 Improvement B).
 */
export interface LinkedIssueInfo {
  /** Issue number parsed from the PR body. */
  number: number;
  /** Owner/repo where the issue lives — may differ from the PR's repo
   * when a cross-repo reference like `owner/other#42` is used. */
  repo: string;
  /** True when the reference targeted a different repo than the PR. */
  crossRepo: boolean;
  /**
   * Result of the verification API call.
   *  - `open` / `closed`: confirmed live state.
   *  - `not_found`: HTTP 404 — the referenced issue does not exist.
   *  - `unverifiable`: a non-404 failure (rate-limit, 5xx, network).
   *    The check treats this neutrally rather than as a broken link, so a
   *    GitHub API hiccup doesn't downgrade a valid PR's compliance score.
   */
  state: 'open' | 'closed' | 'not_found' | 'unverifiable';
  /** Whole days since the issue was closed, when state === 'closed'.
   * Used to distinguish "recently closed, may still apply" from "long
   * stale, almost certainly the wrong reference." */
  closedDaysAgo?: number;
  /**
   * True when no closing keyword claims the issue ("Follow-up to <merged PR>",
   * "See #12"). Being closed says nothing against such a reference (#2167).
   */
  mentionOnly?: boolean;
}

/**
 * Optional repo context used to fine-tune individual check thresholds
 * (#1245). All fields are optional; absent fields use safe defaults that
 * match the original in-prompt rules.
 */
export interface RepoContext {
  /**
   * Whether the target repo has any visible test infrastructure
   * (`test/`, `tests/`, `__tests__/`, `spec/`, etc.). Only changes the
   * detail text of a no-tests warn; a PR without tests is never a `fail`.
   */
  hasTestInfrastructure?: boolean;
  /**
   * Verified state of every issue/PR reference found in the PR body
   * (#1246 Improvement B). When provided, `checkIssueReference` will
   * fail-loud on broken or stale references rather than passing on the
   * regex match alone. Absent / empty array preserves original
   * regex-only behavior.
   */
  linkedIssues?: LinkedIssueInfo[];
  /**
   * Titles of the repo's recently merged PRs, bots left out (#2195). A repo
   * that mostly does not use conventional titles does not ask for one. Absent,
   * or too few to tell, keeps the conventional-title rule.
   */
  recentTitles?: string[];
}

/**
 * After how many days a closed-issue reference flips from "warn"
 * (probably still relevant) to "fail" (probably stale). Exported so
 * callers can document the cutoff (#1246).
 */
export const CLOSED_ISSUE_RECENT_DAYS = 30;

const WEIGHTS = {
  issueReference: 25,
  description: 25,
  focusedChanges: 20,
  tests: 15,
  title: 10,
  branch: 5,
} as const;

const STATUS_TO_FRACTION: Record<ComplianceCheckStatus, number> = {
  pass: 1,
  warn: 0.5,
  fail: 0,
};

// Pull canonical rubric thresholds from the single source of truth
// (#1252). Re-exported so existing consumers of compliance-score
// (tests, agent prompts) keep working without touching their imports.
import { TITLE_LENGTH_BUDGET, FOCUSED_CHANGES_THRESHOLDS } from './pr-quality-rubric.js';
import { findClosingRefs, prBodyText } from './urls.js';

/** Title byte budget — Conventional Commits style fits comfortably under 72. */
export { TITLE_LENGTH_BUDGET } from './pr-quality-rubric.js';

/** "Focused changes" thresholds. Source of truth lives in pr-quality-rubric.ts. */
export const FOCUSED_CHANGES = FOCUSED_CHANGES_THRESHOLDS;

/** Score → rating cutoffs. */
export const RATING_CUTOFFS = {
  ready: 90,
  minor: 75,
  fixFirst: 60,
} as const;

/**
 * A bare `#N` anywhere in the title or body (#2195). Not an HTML entity
 * (`&#123;`), a path or a word (`C#5`), nor a zero-led colour (`#000000`).
 * Closing keywords (GitHub's close, closes, closed, fix, fixes, fixed,
 * resolve, resolves, resolved) are {@link findClosingRefs}.
 */
const BARE_REF = /(?<![\w/&.-])#[1-9]\d*\b/;
const ISSUE_URL = /https?:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+/i;

/** A Jira / Linear / YouTrack issue link in the body (#2195). */
const TRACKER_URL = /https?:\/\/[^\s<>()]{1,300}\/(?:browse|issue)\/[A-Z][A-Z0-9]+-\d+\b/;
/** An external tracker's issue ID, `SPARK-1234`; the group is its project. */
const TRACKER_ID = /(?<![\w-])([A-Z][A-Z0-9]+)-\d+\b(?!-\d)/g;
/** Standards and encodings written like one (`UTF-8`). */
const NOT_TRACKERS = new Set(
  'UTF UCS SHA MD AES RSA ISO IEC IEEE CVE CWE RFC PEP EIP ES HTTP TLS SSL IPV CP BASE X86 ARM WIN GPT COVID'.split(
    ' ',
  ),
);

/** The tracker project a title names, if any. */
function trackerProject(title: string): string | undefined {
  return Array.from(title.matchAll(TRACKER_ID), (m) => m[1]).find((project) => !NOT_TRACKERS.has(project));
}

const isClosedMention = (li: LinkedIssueInfo): boolean => li.mentionOnly === true && li.state === 'closed';

/**
 * If verified linked-issue state is available, derive a status from
 * the worst single reference (#1246 Improvement B). Returns `null` when
 * no validation data is supplied, or only mentions of closed issues and
 * merged PRs (#2167) — the caller falls back to the regex-only result.
 *
 * Failure modes the precedence ranks (worst first):
 *   1. `not_found` — referenced issue doesn't exist (typo, wrong repo)
 *   2. `closed` more than {@link CLOSED_ISSUE_RECENT_DAYS} days ago
 *   3. `closed` recently — probably still relevant but worth confirming
 *   4. `open` cross-repo — caller should sanity-check the link applies
 *   5. `open` same-repo — canonical pass.
 */
function evaluateLinkedIssues(weight: number, allLinked: LinkedIssueInfo[]): ComplianceCheckResult | null {
  const linkedIssues = allLinked.filter((li) => !isClosedMention(li));
  if (linkedIssues.length === 0) return null;
  const notFound = linkedIssues.find((li) => li.state === 'not_found');
  if (notFound) {
    const tag = notFound.crossRepo ? `${notFound.repo}#${notFound.number}` : `#${notFound.number}`;
    return {
      status: 'fail',
      weight,
      detail: `linked issue ${tag} does not exist — typo or wrong repo?`,
    };
  }
  // If every entry is unverifiable (and none were found-and-known-bad),
  // neither pass nor fail — return a `warn` so the caller surfaces the
  // gap without downgrading a valid PR's score. A rate-limit on a single
  // reference shouldn't make a perfectly good PR look broken. Mixed sets
  // fall through to the verifiable-state checks below; unverifiable
  // entries are silently dropped from the worst-of-precedence ranking.
  const verifiable = linkedIssues.filter((li) => li.state !== 'unverifiable');
  if (verifiable.length === 0) {
    return {
      status: 'warn',
      weight,
      detail: `linked issue${linkedIssues.length > 1 ? 's' : ''} could not be verified (rate limit or network) — confirm manually`,
    };
  }
  const staleClosed = verifiable.find(
    (li) => li.state === 'closed' && (li.closedDaysAgo ?? 0) > CLOSED_ISSUE_RECENT_DAYS,
  );
  if (staleClosed) {
    return {
      status: 'fail',
      weight,
      detail:
        `linked issue #${staleClosed.number} has been closed for ` +
        `${staleClosed.closedDaysAgo} days — reference is probably stale`,
    };
  }
  const recentClosed = verifiable.find((li) => li.state === 'closed');
  if (recentClosed) {
    return {
      status: 'warn',
      weight,
      detail:
        `linked issue #${recentClosed.number} was closed ` +
        `${recentClosed.closedDaysAgo ?? '?'} days ago — confirm this PR is still relevant`,
    };
  }
  const crossRepo = verifiable.find((li) => li.crossRepo);
  if (crossRepo) {
    return {
      status: 'warn',
      weight,
      detail:
        `cross-repo reference ${crossRepo.repo}#${crossRepo.number} — ` +
        `verify the linked issue applies to changes in this repo`,
    };
  }
  return {
    status: 'pass',
    weight,
    detail: `linked issue${verifiable.length > 1 ? 's' : ''} verified open`,
  };
}

function checkIssueReference(meta: PRMetadata, repoContext?: RepoContext): ComplianceCheckResult {
  const weight = WEIGHTS.issueReference;
  // A reference in code or an HTML comment (a template example) links nothing on GitHub.
  const text = prBodyText(meta.body);
  const hasClosing = findClosingRefs(meta.body, { markdown: true }).length > 0;
  // An ID in the title is sure only when another recent title names the same
  // project: `JDK-21` in "Add JDK-21 support" is a version.
  const project = trackerProject(meta.title);
  const isRepoProject = repoContext?.recentTitles?.some((title) => trackerProject(title) === project) ?? false;
  const hasTrackerRef = TRACKER_URL.test(text) || (project !== undefined && isRepoProject);
  // The parser's `linkedIssues` already captures cross-repo (`owner/repo#N`)
  // and direct-URL references that the same-repo regex misses. Treat any
  // parsed reference as "a reference exists" so cross-repo links don't
  // collapse to a fail just because they didn't match the bare-ref regex.
  const hasReference =
    hasClosing ||
    hasTrackerRef ||
    project !== undefined ||
    BARE_REF.test(meta.title) ||
    BARE_REF.test(text) ||
    ISSUE_URL.test(text) ||
    (repoContext?.linkedIssues?.length ?? 0) > 0;
  if (!hasReference) {
    return { status: 'fail', weight, detail: 'no issue reference' };
  }
  // When the caller pre-fetched the linked issues' state, that
  // verification supersedes the regex-only signal — a `Closes #999`
  // pointing at a non-existent issue must not score as pass.
  const verified = repoContext?.linkedIssues ? evaluateLinkedIssues(weight, repoContext.linkedIssues) : null;
  if (verified) return verified;
  if (hasClosing) {
    return { status: 'pass', weight, detail: 'closing keyword present' };
  }
  // GitHub cannot close an issue that lives in another tracker, so its ID is all there is to ask for.
  if (hasTrackerRef) {
    return { weight, status: 'pass', detail: 'issue tracker reference present' };
  }
  return {
    status: 'warn',
    weight,
    detail: 'issue referenced without a closing keyword',
  };
}

const DESCRIPTION_REF =
  /(?<![\w/.-])(?:(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|relate[sd]?\s+to|refs?|references?|see)\s*(?::\s*)?)?(?:[\w.-]+\/[\w.-]+)?#\d+/gi;

// The body minus template scaffolding, URLs and issue references, so they
// cannot supply the prose needed for description credit.
type Span = [start: number, end: number];

// Closed code fences: a line opening with 3+ backticks, closed by a later line
// opening with at least as many. An unclosed fence is text.
function fenceSpans(body: string): Span[] {
  const spans: Span[] = [];
  let open: { start: number; len: number } | undefined;
  let offset = 0;
  for (const line of body.split('\n')) {
    const len = /^ {0,3}(`{3,})/.exec(line)?.[1].length ?? 0;
    if (len > 0 && !open) {
      open = { start: offset, len };
    } else if (len > 0 && open && len >= open.len) {
      spans.push([open.start, offset + line.length]);
      open = undefined;
    }
    offset += line.length + 1;
  }
  return spans;
}

// Balanced inline code spans in body[from, to): a run of N backticks closes at
// the next run of exactly N. An unmatched run is text.
function inlineSpans(body: string, from: number, to: number): Span[] {
  const runs = [...body.slice(from, to).matchAll(/`+/g)].map((m) => ({ start: from + m.index, len: m[0].length }));
  const closer = new Map<number, number>();
  const nextByLen = new Map<number, number>();
  for (let r = runs.length - 1; r >= 0; r--) {
    const next = nextByLen.get(runs[r].len);
    if (next !== undefined) closer.set(r, next);
    nextByLen.set(runs[r].len, r);
  }
  const spans: Span[] = [];
  let r = 0;
  while (r < runs.length) {
    const close = closer.get(r);
    if (close === undefined) {
      r += 1;
    } else {
      spans.push([runs[r].start, runs[close].start + runs[close].len]);
      r = close + 1;
    }
  }
  return spans;
}

// 1 for each character inside code (fenced or inline). Linear time. Also used by prose-script.ts.
export function codeMask(body: string): Uint8Array {
  const mask = new Uint8Array(body.length);
  const fences = fenceSpans(body);
  const gaps: Span[] = [];
  let from = 0;
  for (const [start, end] of fences) {
    gaps.push([from, start]);
    from = end;
  }
  gaps.push([from, body.length]);
  const inline = gaps.flatMap(([start, end]) => inlineSpans(body, start, end));
  for (const [start, end] of [...fences, ...inline]) mask.fill(1, start, end);
  return mask;
}

function proseOf(body: string): string {
  // Drop closed `<!-- ... -->` comments outside code; an unclosed opener, or
  // one in code, is text.
  const code = codeMask(body);
  let uncommented = '';
  let hasClosers = true;
  let i = 0;
  while (i < body.length) {
    const end = hasClosers && code[i] === 0 && body.startsWith('<!--', i) ? body.indexOf('-->', i + 4) : -1;
    if (end === -1) {
      // An opener with no closer means no later opener can close either.
      if (code[i] === 0 && body.startsWith('<!--', i)) hasClosers = false;
      uncommented += body[i];
      i += 1;
    } else {
      i = end + 3;
    }
  }
  return (
    uncommented
      // A heading is a short title line, not a sentence that starts with "# ".
      .replaceAll(/^ {0,3}#{1,6}[ \t]+[^\n]{0,60}$/gm, (line) => (/[.!?。]\s*$/.test(line) ? line : ''))
      .replaceAll(/\[([^\][\n]*)\]\(((?:https?:\/\/|www\.)[^\s<>)]*)\)/gi, '$1 $2')
      // Normalize URLs to a reference token so the same rule removes their prefixes.
      .replaceAll(/<?\b(?:https?:\/\/|www\.)[^\s<>]+>?/gi, '#0')
      .replaceAll(DESCRIPTION_REF, '')
      .trim()
  );
}

/** The body has enough prose outside scaffolding and references to describe a change; `pr-preflight` uses it too (#1910). */
export function hasDescription(body: string): boolean {
  return (proseOf(body).match(/\p{L}/gu)?.length ?? 0) >= 10;
}

// Headings are never required: a sentence or two of what and why is a full
// description, and requiring a heading set pads small PRs with filler sections.
function checkDescription(meta: PRMetadata): ComplianceCheckResult {
  const weight = WEIGHTS.description;
  const trimmed = meta.body.trim();
  if (trimmed.length === 0) {
    return { status: 'fail', weight, detail: 'description is empty' };
  }
  if (hasDescription(meta.body)) {
    return { status: 'pass', weight, detail: 'describes the change' };
  }
  return {
    status: 'warn',
    weight,
    detail: 'too little description beyond scaffolding or references; say what changed and why',
  };
}

function checkFocusedChanges(meta: PRMetadata): ComplianceCheckResult {
  const weight = WEIGHTS.focusedChanges;
  const lines = meta.additions + meta.deletions;
  const detail = `${meta.filesChangedCount} files, ${lines} lines`;
  if (meta.filesChangedCount < FOCUSED_CHANGES.passFiles && lines < FOCUSED_CHANGES.passLines) {
    return { status: 'pass', weight, detail };
  }
  if (meta.filesChangedCount > FOCUSED_CHANGES.warnFiles || lines > FOCUSED_CHANGES.warnLines) {
    return { status: 'fail', weight, detail: `${detail} — needs splitting` };
  }
  return { status: 'warn', weight, detail };
}

const TEST_FILE_PATTERN =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|\.test_|_test\.(?:go|py|rb)$|(?:^|\/)test_[^/]+\.py$|_spec\.rb$/i;

function checkTests(meta: PRMetadata, repoContext?: RepoContext): ComplianceCheckResult {
  const weight = WEIGHTS.tests;
  const hasTestFile = meta.files.some((f) => TEST_FILE_PATTERN.test(f));
  if (hasTestFile) {
    return { status: 'pass', weight, detail: 'test file(s) touched' };
  }
  if (repoContext?.hasTestInfrastructure === false) {
    return {
      status: 'warn',
      weight,
      detail: 'no tests, but project has no visible test infrastructure',
    };
  }
  // Warn, never fail: a fail pushes agents to add filler tests to data-only
  // changes. Whether a test is needed is a judgment about the diff (does it
  // guard a nameable regression?), which file names can't make.
  return {
    status: 'warn',
    weight,
    detail: 'no test files; fine if nothing testable changed, a bug fix needs a regression test',
  };
}

const CONVENTIONAL_TITLE = /^(?:feat|fix|chore|docs|refactor|test|perf|build|ci|style|revert)(?:\([^)]+\))?!?:\s+\S/i;
const VAGUE_EXACT = new Set(['wip', 'test', 'hello', 'tmp', 'temp', 'untitled']);
const ASDF_ONLY = /^[asdfqwer]+$/i;
const NON_DESCRIPTIVE_UPDATE = /^update\s+\S+\s*$/i;

function isVagueTitle(title: string): boolean {
  const trimmed = title.trim();
  if (VAGUE_EXACT.has(trimmed.toLowerCase())) return true;
  if (ASDF_ONLY.test(trimmed)) return true;
  if (NON_DESCRIPTIVE_UPDATE.test(trimmed)) return true;
  return false;
}

/** Fewer merged titles than this say nothing about the repo's style. */
const MIN_TITLE_SAMPLE = 5;

/** True when at least half of the repo's recent titles are conventional, or there are too few to tell (#2195). */
function hasConventionalTitles(recentTitles: string[] = []): boolean {
  if (recentTitles.length < MIN_TITLE_SAMPLE) return true;
  return recentTitles.filter((t) => CONVENTIONAL_TITLE.test(t)).length * 2 >= recentTitles.length;
}

function checkTitle(meta: PRMetadata, repoContext?: RepoContext): ComplianceCheckResult {
  const weight = WEIGHTS.title;
  const len = meta.title.length;
  if (isVagueTitle(meta.title)) {
    return { status: 'fail', weight, detail: 'vague or placeholder title' };
  }
  if (len > TITLE_LENGTH_BUDGET) {
    return { status: 'warn', weight, detail: `title is ${len} chars (budget: ${TITLE_LENGTH_BUDGET})` };
  }
  if (CONVENTIONAL_TITLE.test(meta.title)) {
    return { status: 'pass', weight, detail: 'descriptive, conventional, within budget' };
  }
  if (!hasConventionalTitles(repoContext?.recentTitles)) {
    return { weight, status: 'pass', detail: 'descriptive, within budget; the repo does not use conventional titles' };
  }
  return { status: 'warn', weight, detail: 'descriptive but not conventional commit format' };
}

const PATCH_NUM_BRANCH = /^patch-\d+$/i;
const ROOT_BRANCH = /^(?:main|master)$/i;

function checkBranch(meta: PRMetadata): ComplianceCheckResult {
  const weight = WEIGHTS.branch;
  if (ROOT_BRANCH.test(meta.branch) || PATCH_NUM_BRANCH.test(meta.branch)) {
    return { status: 'fail', weight, detail: `non-descriptive branch name "${meta.branch}"` };
  }
  // Treat anything containing a separator (`/`, `-`, `_`) as descriptive.
  if (/[/_-]/.test(meta.branch)) {
    return { status: 'pass', weight, detail: meta.branch };
  }
  return { status: 'warn', weight, detail: `branch "${meta.branch}" lacks a clear separator` };
}

function ratingFor(score: number): { rating: ComplianceRating; emoji: ComplianceEmoji } {
  if (score >= RATING_CUTOFFS.ready) return { rating: 'ready', emoji: '🌟' };
  if (score >= RATING_CUTOFFS.minor) return { rating: 'minor', emoji: '✅' };
  if (score >= RATING_CUTOFFS.fixFirst) return { rating: 'fix_first', emoji: '⚠️' };
  return { rating: 'significant_work', emoji: '❌' };
}

/**
 * Compute a compliance score from PR metadata, optionally fine-tuned by
 * repo context (#1245). Pure function — no I/O, no global state.
 */
export function computeComplianceScore(meta: PRMetadata, repoContext?: RepoContext): ComplianceScoreResult {
  const checks = {
    issueReference: checkIssueReference(meta, repoContext),
    description: checkDescription(meta),
    focusedChanges: checkFocusedChanges(meta),
    tests: checkTests(meta, repoContext),
    title: checkTitle(meta, repoContext),
    branch: checkBranch(meta),
  };
  const weighted = Object.values(checks).reduce(
    (acc, check) => acc + STATUS_TO_FRACTION[check.status] * check.weight,
    0,
  );
  const score = Math.round(weighted);
  const { rating, emoji } = ratingFor(score);
  return { score, rating, emoji, checks };
}
