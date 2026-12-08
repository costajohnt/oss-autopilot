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
const QUESTION = /[^.!?\n]*\?/g;
/** "no need to test this manually?", "don't you think...": a negated ask is not one. */
const NEGATED = /\b(?:no need|not necessary|needn['’]t|don['’]t|do not|doesn['’]t|does not|no longer)\b/;
/** Questions about tools or other work: "did you run lint", "have you tried rebasing", "did you check the CI logs". */
const TOOL_OBJECT =
  /\b(?:lint\w*|eslint|prettier|ci|tsc|typecheck\w*|types|tests|test suite|benchmarks?|rebas\w*|logs?|snapshots?|pipeline|workflow|build|approach|suggest\w*)\b/;
const CHECK_VERB =
  /\b(?:test(?:ed)?|run|ran|tr(?:y|ied)|check(?:ed)?|verif(?:y|ied)|confirm|look(?:ed)?|see|saw|open(?:ed)?|click(?:ed)?|use[ds]?|review(?:ed)?)\b/;
/** A person doing it: "manually", "yourself", "a human". */
const BY_A_PERSON = /\b(?:manually|manual test\w*|by hand|as a human|a human|a person|yourself|your own eyes)\b/;
/** Where a person would look: a UI, a browser, a story, a platform. */
const SURFACE =
  /\b(?:ui|browser|storybook|story|stories|rendered|render|page|screen|windows|macos|linux|device|real project|locally|your machine)\b/;
/** "did you test it", "have you tried this change": the object is the change itself. */
const DIRECT =
  /\b(?:did|have|has) (?:you|anyone|someone) (?:\w+ )?(?:test(?:ed)?|run|ran|tr(?:y|ied)|check(?:ed)?|verif(?:y|ied)|used?) (?:this|it|these|that|the (?:change|changes|fix|feature)|this (?:change|fix|feature)|your (?:change|changes|fix))\b/;
/** "was this tested?", "is this tested in a real browser?" */
const PASSIVE =
  /\b(?:was|were|has|have|is|are) (?:this|it|these|that|the change|this change)(?: been)? (?:\w+ )?tested\b/;
const REPRODUCED = /\breproduc\w*\b.*\b(?:fixed|confirm)\b/;
const UNDERSTANDS = /\b(?:do|did) you (?:fully |really )?understand\b/;

function isHumanCheckQuestion(question: string): boolean {
  if (NEGATED.test(question) || TOOL_OBJECT.test(question)) return false;
  if (UNDERSTANDS.test(question)) return true;
  if (!CHECK_VERB.test(question)) return false;
  return [BY_A_PERSON, SURFACE, DIRECT, PASSIVE, REPRODUCED].some((re) => re.test(question));
}

/** The comment asks whether a person tested, ran, looked at or understands the change. */
export function asksForHumanCheck(commentBody: string): boolean {
  const text = commentBody
    .replaceAll(QUOTED_LINE, ' ')
    .replaceAll(CODE, ' ')
    .toLowerCase()
    .replaceAll(/[ \t]+/g, ' ');
  return (text.match(QUESTION) ?? []).some((question) => isHumanCheckQuestion(question));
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
  if (asksForHumanCheck(commentBody)) {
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
