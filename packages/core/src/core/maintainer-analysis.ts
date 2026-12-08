/**
 * Maintainer Analysis - Action hint extraction from maintainer comments.
 * Extracted from PRMonitor to isolate maintainer-comment-related logic (#263).
 */

import { MaintainerActionHint, ReviewDecision } from './types.js';

// ── Human verification asks (#2101) ──────────────────────────────────────
//
// Only a question can ask whether a person checked the change, so statements
// ("I tested this manually", "please don't manually edit X") never match.
// Precision over recall: pr-responder reads the comment before handing off.

/** Quoted lines and code: the maintainer quoting the contributor, or naming a command, is not the ask. */
const QUOTED_LINE = /^[ \t]*>.*$/gm;
const CODE = /```[\s\S]*?(?:```|$)|`[^`\n]*`/g;
/** "no need to test this manually?", "don't you think...": a negated ask is not one. */
const NEGATED = /\b(?:no need|not necessary|needn't|don't|do not|doesn't|does not|no longer)\b/;
/** Questions about tools or other work: "did you run lint", "have you tried rebasing", "did you check the CI logs". */
const TOOL_WORDS = new Set([
  'eslint',
  'prettier',
  'ci',
  'tsc',
  'types',
  'tests',
  'pipeline',
  'workflow',
  'build',
  'approach',
  'log',
  'logs',
]);
const TOOL_STEMS = ['lint', 'typecheck', 'rebas', 'suggest', 'benchmark', 'snapshot'];
const CHECK_WORDS = new Set(
  'test tested run ran try tried check checked verify verified confirm look looked see saw open opened click clicked use used uses review reviewed'.split(
    ' ',
  ),
);
/** A person doing it: "manually", "yourself", "a human". */
const BY_A_PERSON = /\b(?:manually|manual test\w*|by hand|as a human|a human|a person|yourself|your own eyes)\b/;
/** Where a person would look: a UI, a browser, a story, a platform. */
const SURFACE =
  /\b(?:ui|browser|storybook|story|stories|rendered|render|page|screen|windows|macos|linux|device|real project|locally|your machine)\b/;
/** "was this tested?", "is this tested in a real browser?" */
const PASSIVE =
  /\b(?:was|were|has|have|is|are) (?:this|it|these|that|the change|this change)(?: been)? (?:\w+ )?tested\b/;
const UNDERSTANDS = /\b(?:do|did) you (?:fully |really )?understand\b/;
const ASKERS = new Set(['did', 'have', 'has']);
const WHO = new Set(['you', 'anyone', 'someone']);
const DIRECT_VERBS = new Set('test tested run ran try tried check checked verify verified use used'.split(' '));
const THE_CHANGE = new Set(['this', 'it', 'these', 'that']);
const CHANGE_NOUNS = new Set(['change', 'changes', 'fix', 'feature']);

/** "did you test it", "have you actually tried this change": the object is the change itself. */
function isAboutTheChange(words: readonly string[]): boolean {
  return words.some((word, at) => {
    if (!ASKERS.has(word) || !WHO.has(words[at + 1])) return false;
    const verbAt = DIRECT_VERBS.has(words[at + 2]) ? at + 2 : at + 3;
    if (!DIRECT_VERBS.has(words[verbAt])) return false;
    const object = words[verbAt + 1];
    return THE_CHANGE.has(object) || (['the', 'your'].includes(object) && CHANGE_NOUNS.has(words[verbAt + 2]));
  });
}

function isHumanCheckQuestion(question: string): boolean {
  const words = question.match(/[a-z']+/g) ?? [];
  const isAboutTools = words.some((w) => TOOL_WORDS.has(w) || TOOL_STEMS.some((stem) => w.startsWith(stem)));
  if (isAboutTools || NEGATED.test(question)) return false;
  if (UNDERSTANDS.test(question)) return true;
  if (words.every((w) => !CHECK_WORDS.has(w))) return false;
  const isReproduced =
    words.some((w) => w.startsWith('reproduc')) && words.some((w) => w === 'fixed' || w === 'confirm');
  return isReproduced || isAboutTheChange(words) || [BY_A_PERSON, SURFACE, PASSIVE].some((re) => re.test(question));
}

/** The comment asks whether a person tested, ran, looked at or understands the change. */
export function hasHumanCheckQuestion(commentBody: string): boolean {
  const text = commentBody
    .replaceAll(QUOTED_LINE, ' ')
    .replaceAll(CODE, ' ')
    .toLowerCase()
    .replaceAll('’', "'")
    .replaceAll(/[ \t]+/g, ' ');
  return text.split(/(?<=[.!?\n])/).some((part) => part.trimEnd().endsWith('?') && isHumanCheckQuestion(part));
}

/**
 * Extract action hints from maintainer comments using keyword matching.
 * Returns an array of hints about what the maintainer is asking for.
 */
export function extractMaintainerActionHints(
  commentBody: string | undefined,
  reviewDecision: ReviewDecision,
): MaintainerActionHint[] {
  const hints: MaintainerActionHint[] = [];

  if (reviewDecision === 'changes_requested') {
    hints.push('changes_requested');
  }

  if (!commentBody) return hints;

  const lower = commentBody.toLowerCase();

  // Demo/screenshot requests
  const demoKeywords = [
    'screenshot',
    'demo',
    'recording',
    'screen recording',
    'before/after',
    'before and after',
    'gif',
    'video',
    'screencast',
    'show me',
    'can you show',
  ];
  if (demoKeywords.some((kw) => lower.includes(kw))) {
    hints.push('demo_requested');
  }

  // Test requests
  const testKeywords = [
    'add test',
    'test coverage',
    'unit test',
    'missing test',
    'add a test',
    'write test',
    'needs test',
    'need test',
  ];
  // Skip a keyword preceded by a negation ("don't add tests", "no need to add test"),
  // unless a clause boundary sits between them ("no blockers, add tests").
  const negatedBefore = (idx: number) => {
    const m = /\b(?:no|not|don['’]?t|without|unnecessary|skip)\b([^.!?,;:\n]{0,20})$/.exec(lower.slice(0, idx));
    return m !== null && !/\b(?:and|but|until|then|so)\b/.test(m[1]);
  };
  if (
    testKeywords.some((kw) => {
      for (let i = lower.indexOf(kw); i !== -1; i = lower.indexOf(kw, i + 1)) {
        if (!negatedBefore(i)) return true;
      }
      return false;
    })
  ) {
    hints.push('tests_requested');
  }

  // Documentation requests
  const docKeywords = ['documentation', 'readme', 'jsdoc', 'docstring', 'add docs', 'update docs', 'document this'];
  if (docKeywords.some((kw) => lower.includes(kw))) {
    hints.push('docs_requested');
  }

  // Asks whether a person checked the change (#2101): an automated run does not answer these.
  if (hasHumanCheckQuestion(commentBody)) {
    hints.push('human_verification_requested');
  }

  // Rebase requests.
  //
  // The `rebase` term uses a word-boundary regex so past-tense mentions like
  // "after rebasing this was fine" or "I already rebased this" don't trigger
  // a rebase_requested hint (#1057 M30). The other phrases are specific
  // enough that plain substring matching is sufficient.
  const rebasePhrases = ['merge conflict', 'out of date', 'behind main', 'behind master'];
  const hasRebaseWord = /\brebase\b/i.test(commentBody);
  if (hasRebaseWord || rebasePhrases.some((kw) => lower.includes(kw))) {
    hints.push('rebase_requested');
  }

  return hints;
}
