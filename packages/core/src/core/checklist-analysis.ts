/**
 * Checklist Analysis - PR body checklist detection and conditional item filtering.
 * Extracted from PRMonitor to isolate checklist-related logic (#263).
 */

import { FetchedPR } from './types.js';
import { prBodyMarkdown, prBodyText } from './urls.js';

/**
 * Detect conditional checklist items that are intentionally left unchecked (#152).
 * Matches patterns like "(if the PR is ...)", "if applicable", "N/A", "optional", etc.
 * Conservative — only skips items with clear conditional language.
 */
const CONDITIONAL_CHECKLIST_PATTERN =
  /\(if\s|\bif applicable\b|\bif needed\b|\bif relevant\b|\bonly if\b|\bwhen applicable\b|\(optional\)|[-*+]\s+\[ \]\s*optional\b|\bn\/a\b|\bnot applicable\b|\bif required\b|\bif necessary\b/;

/** An author's reason for leaving a box unchecked: "(Not run: ...)" or "(Skipped: ...)" (#1796). */
const UNCHECKED_REASON_RE = /\((?:not run|skipped)\s*:\s*[^\s)][^)]*\)/i;

/**
 * Boxes about agreements (CLA, code of conduct, licence, sign-off) are never
 * exempt, whatever lead-in or annotation surrounds them (#1796).
 */
const NEVER_EXEMPT_RE = /\b(?:cla|dco|code of conduct|agree\w*|sign|signed|signoff|signed-off|licen[cs]\w*)\b/i;

export function isConditionalChecklistItem(line: string): boolean {
  const lower = line.toLowerCase();
  return (CONDITIONAL_CHECKLIST_PATTERN.test(lower) || UNCHECKED_REASON_RE.test(line)) && !NEVER_EXEMPT_RE.test(line);
}

// Matches markdown headings; `\S` after whitespace prevents backtracking with `.*` (#1718)
const HEADING_RE = /^#{1,6}\s+(\S.*)/;

/**
 * Matches an HTML comment that introduces a pick-one (single-select) group of
 * checkboxes. Supported phrases: "exactly one", "pick one", "choose one".
 * Intentionally excludes bare "one of" to avoid false positives on explanatory
 * prose like "Complete one of the following only if it applies". (#1760)
 */
const PICK_ONE_COMMENT_RE = /<!--[^>]*(?:exactly\s+one|pick\s+one|choose\s+one)[^>]*-->/i;

/**
 * A prose line that conditions the checkbox run directly below it on the change,
 * e.g. "If you add a dependency:" or "If the PR changes the schema:" (#1796).
 * The subject and the change verb must open the line, so "If this PR is a
 * draft:" or "If the code of conduct applies:" do not qualify.
 */
const LEAD_IN_OPENER_RE = /^(?:if|when|only if)\s+/i;
const LEAD_IN_YOU_VERB_RE = /^(?:you|this change)\s+(?:add|change|modif|updat|remov|introduc|touch)\w*\b/i;
const LEAD_IN_SUBJECT_VERB_RE =
  /^(?:the\s+)?(?:pr|change|code)\s+(?:adds|changes|modifies|updates|removes|introduces|touches)\b/i;
const ENDS_WITH_ONLY_COLON_RE = /^[^:]*:\s*$/;

/**
 * Template lead-ins that condition on what changed without naming you, the PR,
 * the change or the code as the subject, as in the template from #1796:
 * "If user exposed functionality or configuration variables are added/changed:"
 * (the clause ends in a change verb) and "If the code communicates with ...:"
 * (`the code` plus a verb about what it talks to or depends on).
 * Bare "change"/"changes" is also a noun, so it counts only after a subject:
 * "If the public API changes:" qualifies, "When submitting changes:" and
 * "If you have questions about your changes:" do not. Auxiliaries and review
 * verbs ("the code is complete", "the code looks good") are not in the list.
 */
const LEAD_IN_ENDS_IN_PARTICIPLE_RE =
  /\b(?:added|changed|modified|updated|removed|introduced|deleted|renamed)\s*:\s*$/i;
/** Words before a bare "change(s)" that make it a noun, not the clause's verb. */
const CHANGE_NOUN_CUES = new Set(
  'your my our their its the these those this that any some no of with about for to in on have has had make made propose proposed request requested'.split(
    ' ',
  ),
);

const BARE_CHANGE_VERBS = new Set(['change', 'changes']);

function isBareChangeVerbEnding(rest: string): boolean {
  const words = rest.replace(/:\s*$/, '').trim().toLowerCase().split(/\s+/);
  const prev = words.at(-2);
  if (prev === undefined || !BARE_CHANGE_VERBS.has(words.at(-1) ?? '')) return false;
  return !prev.endsWith('ing') && !CHANGE_NOUN_CUES.has(prev);
}

const LEAD_IN_CODE_VERB_RE =
  /^the\s+code\s+(?:communicates|interacts|calls|uses|depends|talks|connects|accesses|reads|writes|sends|stores|fetches|imports|loads)\b/i;

/** The clause after "If"/"When"/"Only if" on a lead-in line ending in its only colon. */
function leadInClause(line: string): string | undefined {
  const opener = LEAD_IN_OPENER_RE.exec(line);
  if (!opener || !ENDS_WITH_ONLY_COLON_RE.test(line)) return undefined;
  return line.slice(opener[0].length);
}

function isConditionalLeadIn(line: string): boolean {
  const rest = leadInClause(line);
  return rest !== undefined && (LEAD_IN_YOU_VERB_RE.test(rest) || LEAD_IN_SUBJECT_VERB_RE.test(rest));
}

function isTemplateLeadIn(line: string): boolean {
  const rest = leadInClause(line);
  return (
    rest !== undefined &&
    (LEAD_IN_ENDS_IN_PARTICIPLE_RE.test(rest) || isBareChangeVerbEnding(rest) || LEAD_IN_CODE_VERB_RE.test(rest))
  );
}

// GitHub renders a task box from any of the three bullets (#2167), nested or quoted.
/** An unindented checkbox line; nested boxes end a conditional run. */
const TOP_LEVEL_CHECKBOX_RE = /^[-*+][ \t]+\[[ x]\](?:\s|$)/i;

/** Matches any checkbox line (checked or unchecked). */
const ANY_CHECKBOX_RE = /^[\s>]*[-*+][ \t]+\[[ x]\](?:\s|$)/i;
const CHECKED_RE = /^[\s>]*[-*+][ \t]+\[x\](?:\s|$)/i;
const UNCHECKED_RE = /^[\s>]*[-*+][ \t]+\[ \](?:\s|$)/;

/**
 * Matches headings that indicate a mutually-exclusive "type of change" radio group
 * where exactly one option should be selected. (#1718)
 */
const TYPE_OF_CHANGE_RE = /type\s+of\s+change|kind\s+of\s+change|category/i;

/**
 * Matches headings whose first checkbox run is a pick-one semver choice
 * (Patch / Minor / Major) even without a pick-one comment (#1853). Only that
 * first run is exempt; later boxes in the section still count.
 */
const RELEASE_IMPACT_HEADING_RE = /\brelease\s+impact\b|\bsemver\b|\bversion\s+bump\b/i;

/** A top-level box that opens with a semver option: "- [x] **Patch**: ...". */
const SEMVER_OPTION_RE = /^[-*+][ \t]+\[[ x]\]\s*(?:\*\*)?(?:patch|minor|major|none)\b/i;

/**
 * Labels that are answers to one question, not tasks (#2195). A group whose
 * boxes all come from one of these sets is pick-one without any comment or
 * heading saying so. Deliberately short lists: a label outside them keeps its
 * group a task list, because hiding an unfinished task is the worse mistake.
 */
const ANSWERS = new Set([
  'yes',
  'no',
  'n/a',
  'na',
  'not applicable',
  'not sure',
  'unsure',
  'maybe',
  'partially',
  'none',
]);
const PLATFORMS = new Set(
  'linux,ubuntu,debian,fedora,macos,mac,mac os,os x,osx,windows,wsl,freebsd,ios,android,web,desktop,mobile,chrome,firefox,safari,edge,docker,other,none'.split(
    ',',
  ),
);
const RELEASE_LEVELS = new Set(['patch', 'minor', 'major', 'none']);
const CHANGE_KINDS = new Set(
  'bug fix,bugfix,fix,hotfix,feature,new feature,enhancement,improvement,refactor,refactoring,code refactoring,breaking change,performance,performance improvement'.split(
    ',',
  ),
);
/** Kinds of change that are just as often tasks ("[x] Tests, [ ] Docs"): they count only beside two real kinds. */
const TASK_LIKE_KINDS = new Set(
  'docs,documentation,documentation update,test,tests,ci,build,chore,style,maintenance,dependencies,other,none'.split(
    ',',
  ),
);

/** A longer box is a sentence, not an option; the cap also bounds the regexes below on a hostile body. */
const MAX_OPTION_CHARS = 160;

/** The option a box names: no box, markup, parenthetical or version number, lowercased. '' when it is too long. */
function optionLabel(line: string): string {
  if (line.length > MAX_OPTION_CHARS) return '';
  const text = line.replace(ANY_CHECKBOX_RE, '').replaceAll(/\([^()]*\)|[*_`~]/g, '');
  // From the first letter or digit to the last: no emoji, bullets or closing punctuation.
  const option = /[\p{L}\p{N}](?:.*[\p{L}\p{N}])?/u.exec(text)?.[0] ?? '';
  const words = option.toLowerCase().split(/\s+/);
  if (words.length > 1 && /^v?\d[\d.+]*$/.test(words.at(-1) ?? '')) words.pop();
  return words.join(' ');
}

function isExclusiveGroup(labels: string[]): boolean {
  // "Yes, see below" and "Minor: new API" explain the option. After a platform
  // or a kind of change the same shape names a task ("Fix: race in cache").
  const bare = labels.map((label) => label.replace(/[:,;.]\s.*$|\s[-–—]\s.*$/, ''));
  if ([ANSWERS, RELEASE_LEVELS].some((set) => bare.every((label) => set.has(label)))) return true;
  if (labels.every((label) => PLATFORMS.has(label))) return true;
  const kinds = labels.filter((label) => CHANGE_KINDS.has(label)).length;
  return kinds >= 2 && labels.every((label) => CHANGE_KINDS.has(label) || TASK_LIKE_KINDS.has(label));
}

/** An indented line that wraps the checkbox line above it. */
const CONTINUATION_RE = /^\s+\S/;

interface CheckboxSection {
  // Heading text, or null for content that appears before the first heading.
  heading: string | null;
  lines: string[];
}

/** A heading or a box: the lines that shape the checklist. */
const isStructure = (line: string): boolean => /^#{1,6}\s/.test(line) || ANY_CHECKBOX_RE.test(line);

/**
 * The body's lines, with the headings and boxes that sit inside an HTML comment
 * or code blanked (#2167). Other lines keep their comments: a comment is what
 * introduces a pick-one group, and may hold the note that boxes are optional.
 */
function checklistLines(body: string): string[] {
  const text = prBodyText(body).split('\n');
  return prBodyMarkdown(body)
    .split('\n')
    .map((line, i) => (isStructure(line) && !isStructure(text[i]) ? '' : line));
}

/**
 * Split a PR body into sections delimited by markdown headings.
 * Content before the first heading is returned as a section with heading = null.
 */
function parseSections(body: string): CheckboxSection[] {
  const lines = checklistLines(body);
  const sections: CheckboxSection[] = [];
  let currentHeading: string | null = null;
  let currentLines: string[] = [];

  for (const line of lines) {
    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      if (currentHeading !== null || currentLines.length > 0) {
        sections.push({ heading: currentHeading, lines: currentLines });
      }
      currentHeading = headingMatch[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  // Flush the final section
  if (currentHeading !== null || currentLines.length > 0) {
    sections.push({ heading: currentHeading, lines: currentLines });
  }

  return sections;
}

/**
 * Return true if a section contains a "leave unchecked where/if not applicable" note
 * in the first few non-checkbox lines, signalling that unchecked boxes are intentional.
 * (#1718)
 */
function hasLeaveUncheckedNote(section: CheckboxSection): boolean {
  const nonCheckboxLines = section.lines.filter((l) => !CHECKED_RE.test(l));
  // Only inspect the first 5 non-checkbox lines — the note is always near the top
  return nonCheckboxLines.slice(0, 5).some((l) => {
    const lower = l.toLowerCase();
    return lower.includes('leave unchecked') && (lower.includes('not applicable') || lower.includes('n/a'));
  });
}

/**
 * Mark unchecked lines in a single pick-one run as exempt if exactly one box is
 * checked. Extracted to keep `collectRunExemptLineIndices` within complexity
 * limits.
 */
function markPickOneRunExempt(lines: string[], runStart: number, runEnd: number, exempt: Set<number>): void {
  const checkedInRun = lines.slice(runStart, runEnd).filter((l) => CHECKED_RE.test(l)).length;
  if (checkedInRun !== 1) return;
  for (let k = runStart; k < runEnd; k++) {
    if (UNCHECKED_RE.test(lines[k])) exempt.add(k);
  }
}

const indentOf = (line: string): string => /^[\s>]*/.exec(line)?.[0] ?? '';

/**
 * Pick-one groups that nothing introduces: consecutive boxes at one indent
 * whose labels are all answers to the same question, one of them ticked (#2195).
 */
function markExclusiveGroupsExempt(lines: string[], exempt: Set<number>): void {
  let start = 0;
  while (start < lines.length) {
    let end = start + 1;
    if (ANY_CHECKBOX_RE.test(lines[start])) {
      const indent = indentOf(lines[start]);
      while (end < lines.length && ANY_CHECKBOX_RE.test(lines[end]) && indentOf(lines[end]) === indent) end++;
      const labels = lines.slice(start, end).map((l) => optionLabel(l));
      if (isExclusiveGroup(labels)) markPickOneRunExempt(lines, start, end, exempt);
    }
    start = end;
  }
}

/** Mark the unchecked lines in a run under a conditional lead-in as exempt (#1796). */
function markConditionalRunExempt(lines: string[], runStart: number, runEnd: number, exempt: Set<number>): void {
  for (let k = runStart; k < runEnd; k++) {
    if (UNCHECKED_RE.test(lines[k]) && !NEVER_EXEMPT_RE.test(lines[k])) exempt.add(k);
  }
}

interface RunRule {
  /** Blank lines allowed between the introducing line and the run. */
  maxBlanks: number;
  inRun: RegExp;
  mark: (lines: string[], runStart: number, runEnd: number, exempt: Set<number>) => void;
}

const PICK_ONE_RUN: RunRule = { maxBlanks: Infinity, inRun: ANY_CHECKBOX_RE, mark: markPickOneRunExempt };
const CONDITIONAL_RUN: RunRule = { maxBlanks: 0, inRun: TOP_LEVEL_CHECKBOX_RE, mark: markConditionalRunExempt };
/** Templates with these lead-ins put one blank line before the boxes (#1796). */
const TEMPLATE_CONDITIONAL_RUN: RunRule = { ...CONDITIONAL_RUN, maxBlanks: 1 };

/** The run rule a line introduces, if any. */
function runRuleFor(line: string): RunRule | undefined {
  if (PICK_ONE_COMMENT_RE.test(line)) return PICK_ONE_RUN;
  // Template first: "If the code changes:" is both shapes and gets the blank line too.
  if (isTemplateLeadIn(line)) return TEMPLATE_CONDITIONAL_RUN;
  if (isConditionalLeadIn(line)) return CONDITIONAL_RUN;
  return undefined;
}

/**
 * Returns the set of line indices (within `lines`) of unchecked checkbox lines that
 * are intentionally unchecked because of the line introducing their run:
 * - a pick-one HTML comment (PICK_ONE_COMMENT_RE) whose run has exactly one box
 *   checked, so the unchecked alternatives are intentional (#1760);
 * - a conditional lead-in line ({@link isConditionalLeadIn}, {@link isTemplateLeadIn}),
 *   so its run is conditional like an "(if ...)" item, except NEVER_EXEMPT_RE boxes (#1796).
 * A pick-one run is the contiguous checkbox lines after the comment, past blanks;
 * a conditional run is the unindented boxes directly below the lead-in, or after
 * one blank line for a template lead-in.
 */
function collectRunExemptLineIndices(lines: string[]): Set<number> {
  const exempt = new Set<number>();
  let i = 0;

  while (i < lines.length) {
    const rule = runRuleFor(lines[i]);
    if (!rule) {
      i++;
      continue;
    }

    // Advance past the introducing line and up to maxBlanks blank lines before the checkbox run
    let j = i + 1;
    for (let blanks = 0; blanks < rule.maxBlanks && j < lines.length && lines[j].trim() === ''; blanks++) j++;

    // Collect the contiguous checkbox run
    const runStart = j;
    while (j < lines.length && rule.inRun.test(lines[j])) j++;

    rule.mark(lines, runStart, j, exempt);
    i = j;
  }

  return exempt;
}

/**
 * Semver pick-one run under a release-impact heading (#1853): the semver option
 * boxes that open the section's first checkbox run, past blank and indented
 * wrap lines. Any other line ends the run, and a first box that is not a semver
 * option exempts nothing, so ordinary required boxes under the heading count.
 */
function markFirstRunPickOneExempt(lines: string[], exempt: Set<number>): void {
  const runStart = lines.findIndex((l) => ANY_CHECKBOX_RE.test(l));
  if (runStart === -1 || !SEMVER_OPTION_RE.test(lines[runStart])) return;
  let runEnd = runStart + 1;
  for (let j = runEnd; j < lines.length; j++) {
    const line = lines[j];
    const isOption = SEMVER_OPTION_RE.test(line);
    if (isOption) runEnd = j + 1;
    if (!isOption && (ANY_CHECKBOX_RE.test(line) || (line.trim() !== '' && !CONTINUATION_RE.test(line)))) break;
  }
  markPickOneRunExempt(lines, runStart, runEnd, exempt);
}

interface SectionResult {
  checked: number;
  nonConditionalUnchecked: number;
}

/**
 * Analyze a single checkbox section and return its effective counts.
 * Returns null if the section should be entirely skipped.
 */
function analyzeSectionItems(section: CheckboxSection): SectionResult | null {
  const checked = section.lines.filter((l) => CHECKED_RE.test(l)).length;
  const uncheckedLines = section.lines.filter((l) => UNCHECKED_RE.test(l));

  if (checked === 0 && uncheckedLines.length === 0) return null;
  if (hasLeaveUncheckedNote(section)) return null;

  // Type-of-change radio group: when ≥1 box is checked, remaining unchecked boxes are
  // intentional (single-select) and must not be counted as incomplete. (#1718)
  const isTypeOfChange = section.heading !== null && TYPE_OF_CHANGE_RE.test(section.heading);
  if (isTypeOfChange && checked >= 1) return { checked, nonConditionalUnchecked: 0 };

  // Pick-one groups (#1760) and runs under a conditional lead-in line (#1796).
  const runExempt = collectRunExemptLineIndices(section.lines);
  markExclusiveGroupsExempt(section.lines, runExempt);

  if (section.heading !== null && RELEASE_IMPACT_HEADING_RE.test(section.heading)) {
    markFirstRunPickOneExempt(section.lines, runExempt);
  }

  const nonConditionalUnchecked = section.lines.filter(
    (l, idx) => UNCHECKED_RE.test(l) && !isConditionalChecklistItem(l) && !runExempt.has(idx),
  );
  return { checked, nonConditionalUnchecked: nonConditionalUnchecked.length };
}

/**
 * Analyze PR body for incomplete checklists (unchecked markdown checkboxes).
 * Looks for patterns like "- [ ]" (unchecked) vs "- [x]" (checked), with any of
 * the bullets `-`, `*` and `+`; boxes in HTML comments and code are not boxes.
 * Only flags if there ARE checkboxes and some are unchecked.
 * Conditional items (containing "if applicable", "(if ...)", etc.) are
 * excluded from the incomplete count (#152).
 *
 * Checkbox groups are parsed by markdown headings. Special handling applies (#1718):
 * - Sections containing "leave unchecked where/if not applicable" are skipped entirely.
 * - Sections whose heading matches "type of change" / "kind of change" / "category"
 *   are treated as single-select radio groups: satisfied when at least one box is
 *   checked, so the remaining unchecked boxes are not counted as incomplete.
 * - Unchecked boxes directly under a conditional lead-in line ("If you add ...:")
 *   are treated as conditional (#1796).
 * - A group with one box ticked whose labels all answer one question (Yes / No,
 *   platforms, kinds of change) is pick-one ({@link isExclusiveGroup}, #2195).
 * Agreement boxes (CLA, code of conduct, licence, sign-off) always count.
 */
export function analyzeChecklist(body: string): {
  hasIncompleteChecklist: boolean;
  checklistStats?: FetchedPR['checklistStats'];
} {
  if (!body) return { hasIncompleteChecklist: false };

  const sections = parseSections(body);
  let totalChecked = 0;
  let totalNonConditionalUnchecked = 0;

  for (const section of sections) {
    // null means no checkboxes or section is intentionally skipped
    const result = analyzeSectionItems(section);
    if (result === null) continue;
    totalChecked += result.checked;
    totalNonConditionalUnchecked += result.nonConditionalUnchecked;
  }

  const effectiveTotal = totalChecked + totalNonConditionalUnchecked;

  // No checkboxes, or every section was skipped (leave-unchecked) or fully conditional
  if (effectiveTotal === 0) return { hasIncompleteChecklist: false };

  return {
    hasIncompleteChecklist: totalNonConditionalUnchecked > 0,
    checklistStats: { checked: totalChecked, total: effectiveTotal },
  };
}
