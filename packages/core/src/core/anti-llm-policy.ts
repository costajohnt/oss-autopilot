/**
 * AI/LLM policy scans (#108, #911, #979, #1269).
 *
 * Two complementary scanners over the same input (concatenated repo docs
 * — CONTRIBUTING.md, CODE_OF_CONDUCT.md, README, etc.):
 *
 * 1. {@link scanForAntiLLMPolicy} — detects language indicating the
 *    project does NOT accept AI/LLM-generated contributions. Used by
 *    issue-scout / repo-evaluator to filter out repos where landing a
 *    PR is impossible.
 *
 * 2. {@link scanAIDisclosureRequirement} — detects the opposite:
 *    language requiring or inviting AI disclosure ("must disclose AI
 *    use", "credit AI tools"). Used by pr-compliance-checker to decide
 *    whether AI attribution should be flagged as a violation, encouraged,
 *    or required (#1269 Improvement C).
 *
 * Production caller: `derivePolicy` in repo-policy.ts (#1953), which turns
 * both scans into the repo's recorded `aiPolicy`.
 *
 * The long-term home for this logic is `@oss-scout/core`, where the
 * relevant files are already fetched during vetting. Keeping it here
 * for now lets the agent invoke it directly and gives scout a
 * reference implementation + test fixtures to adopt. See #979.
 *
 * Precision matters more than recall in both directions. A false
 * positive on the anti-LLM side silently shrinks the user's
 * contribution surface; a false positive on the disclosure side tells
 * the user to add attribution that the maintainer didn't actually ask
 * for. Patterns (ai-policy-patterns.ts) require an explicit verb-phrase +
 * AI/LLM-noun pairing, in a sentence that does not negate it or narrow it
 * to something else (#2131, #2194).
 *
 * **User-facing reference:** `docs/anti-llm-policy.md` — explains the
 * three anti-LLM categories, example phrases per category, and the
 * false-positive-resistance design (why "AI division will be closed at
 * end of Q4" does NOT match).
 */

import {
  ENTIRELY,
  NOT_ASKED,
  bansIn,
  disclosureAsk,
  isTemplateDisclosure,
  isWelcomingAI,
  isWelcomingAICode,
  pickOneNoAIBoxes,
  type AIDisclosureCategory,
  type AntiLLMCategory,
} from './ai-policy-patterns.js';
import { affirmed } from './negation.js';

export type { AIDisclosureCategory, AntiLLMCategory } from './ai-policy-patterns.js';

export interface AntiLLMMatch {
  category: AntiLLMCategory;
  /** The text that triggered the match, without Markdown emphasis and with whitespace collapsed. */
  phrase: string;
  /** ~80 character window around the match, for surfacing to the user. */
  excerpt: string;
}

export interface AntiLLMScanResult {
  matched: boolean;
  matches: AntiLLMMatch[];
  /** Bans in a text that also permits AI use: a person has to read which one holds. Never set beside `matches`. */
  cautions: AntiLLMMatch[];
}

const EXCERPT_RADIUS = 40;

function makeExcerpt(text: string, matchIndex: number, matchLength: number): string {
  const start = Math.max(0, matchIndex - EXCERPT_RADIUS);
  const end = Math.min(text.length, matchIndex + matchLength + EXCERPT_RADIUS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${text.slice(start, end).replaceAll(/\s+/g, ' ').trim()}${suffix}`;
}

/**
 * Normalize exotic whitespace and hyphens so patterns written with plain
 * ASCII still match real-world markdown. Covers non-breaking space,
 * non-breaking hyphen, en dash, em dash, and figure dash — all of which
 * show up in CONTRIBUTING files authored in rich-text editors.
 */
function normalizeText(text: string): string {
  return text
    .normalize('NFKC')
    .replaceAll('\u{A0}', ' ')
    .replaceAll(/[\u2010-\u2015]/g, '-');
}

/** One sentence, and where it starts in the text it was cut from. */
interface Sentence {
  text: string;
  at: number;
}

/** `[text](target)` and `[text][ref]`. Bounded, so a run of brackets stays linear. */
const LINK = /\[([^[\]\n]{1,200})\](?:\([^()\s]{1,500}\)|\[[^[\]\n]{0,100}\])/g;
/** `"generative AI"`: the quotes say nothing about the rule. */
const QUOTED_AI = /["'“‘]((?:generative )?(?:AI|LLMs?))["'”’]/gi;

/**
 * `text` as the ban and disclosure patterns read it: links as their text, no
 * emphasis, straight quotes, wrapped lines joined, single spaces.
 */
function policyText(text: string): string {
  return joinWrappedLines(normalizeText(text))
    .replaceAll(LINK, '$1')
    .replaceAll(QUOTED_AI, '$1')
    .replaceAll(/[*_]+/g, (run: string, at: number, whole: string) => {
      const isInsideWord = /\w/.test(whole[at - 1] ?? ' ') && /\w/.test(whole[at + run.length] ?? ' ');
      return isInsideWord ? run : '';
    })
    .replaceAll('’', "'")
    .replaceAll(/\b(e\.g|i\.e|etc|vs)\./gi, '$1')
    .replaceAll(/[^\S\n]+/g, ' ');
}

/** The sentences of `text` that say something, each with its place. */
function sentencesOf(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  let at = 0;
  for (const sentence of text.split(/(?<=[.!?]) |\n/)) {
    if (sentence.trim() !== '') sentences.push({ text: sentence, at });
    at += sentence.length + 1;
  }
  return sentences;
}

/** The matches of one scan, each category and phrase once. */
function matchCollector<Category extends string>(whole: string) {
  const seen = new Set<string>();
  const matches: Array<{ category: Category; phrase: string; excerpt: string }> = [];
  const add = (category: Category, phrase: string, at: number): void => {
    const key = `${category}:${phrase.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ category, phrase, excerpt: makeExcerpt(whole, at, phrase.length) });
  };
  return { matches, add };
}

/** What a text says about AI beside its bans. */
interface Stance {
  isCodeWelcome: boolean;
  isAIWelcome: boolean;
  isDisclosureAsked: boolean;
}

function stanceOf(sentences: readonly Sentence[]): Stance {
  return {
    isCodeWelcome: sentences.some(({ text }) => isWelcomingAICode(text)),
    isAIWelcome: sentences.some(({ text }) => isWelcomingAI(text)),
    isDisclosureAsked: sentences.some(({ text }, at) => disclosureAsk(text, sentences[at - 1]?.text ?? '') !== null),
  };
}

/**
 * How to read a ban in `sentence`. Beside a permission it is a caution, never
 * nothing: which one holds is for a person to read. Null for "PRs written
 * solely by AI will be closed" beside a disclosure rule, which is the reading.
 */
function banReading(sentence: string, stance: Stance): 'ban' | 'caution' | null {
  if (stance.isCodeWelcome) return 'caution';
  if (!ENTIRELY.test(sentence)) return 'ban';
  if (stance.isAIWelcome) return 'caution';
  return stance.isDisclosureAsked ? null : 'ban';
}

export function scanForAntiLLMPolicy(text: string): AntiLLMScanResult {
  if (typeof text !== 'string') {
    throw new TypeError(`scanForAntiLLMPolicy: expected string, received ${typeof text}`);
  }
  const whole = policyText(text);
  const sentences = sentencesOf(whole);
  const stance = stanceOf(sentences);
  const alternatives = pickOneNoAIBoxes(whole);
  const bans = matchCollector<AntiLLMCategory>(whole);
  const cautions = matchCollector<AntiLLMCategory>(whole);

  for (const { text: sentence, at } of sentences) {
    const reading = alternatives.has(sentence) ? null : banReading(sentence, stance);
    if (reading === null) continue;
    const { add } = reading === 'ban' ? bans : cautions;
    for (const { category, index, length } of bansIn(sentence)) {
      add(category, sentence.slice(index, index + length), at + index);
    }
  }

  const isBan = bans.matches.length > 0;
  return { matched: isBan, matches: bans.matches, cautions: isBan ? [] : cautions.matches };
}

// ── Human attestation scan (#2101) ───────────────────────────────────────
//
// Not a ban: the repo accepts AI-assisted work but holds the contributor to
// personally testing, reviewing or explaining it ("keep a human in the loop",
// "you own every line"). An automated answer to "did you check this?" breaks
// such a policy, so vet surfaces it before the issue is claimed.

const ATTESTATION_PATTERNS: readonly RegExp[] = [
  /\bhumans?[\s-]in[\s-]the[\s-]loop\b/i,
  /\byou\s+(?:own|are\s+(?:responsible|accountable)\s+for)\s+every\s+(?:line|change)\b/i,
  /\b(?:ai|llm|the\s+tool|the\s+model)\s+(?:doesn't|does\s+not)\s+contribute\b/i,
];
/** An AI noun and a personal-verification ask in one sentence: "if you use AI, you must test and understand the change". */
const AI_NOUN = /\b(?:ai|llms?|copilot|chatgpt|claude)\b/i;
const MODAL = /\b(?:must|should|need\s+to|have\s+to|are\s+expected\s+to)\s/gi;
/** "you are responsible for understanding every line": an obligation without a modal verb. */
const RESPONSIBLE = /\b(?:are|is)\s+(?:\w+\s+)?(?:responsible|accountable)\s+for\s/gi;
/** A check verb within a few words after the modal: "must personally test", "should be reviewed", "responsible for understanding". Not "tests" or "reviewers". */
const CHECK_WORD = /\b(?:(?:test|review|explain|understand)(?:ed|ing)?|understood|verif(?:y|ied|ying))\b/i;
const CHECK_WINDOW = 30;
/** The sentence speaks to the person sending the change: "you", "contributors", "the author", "a human", "before submission". */
const TO_CONTRIBUTOR = /\b(?:you|your|yourself|contributors?|authors?|humans?|submi\w+)\b/i;
/** The check is the project's own job: "maintainers should review ...", "... reviewed by the maintainers". */
const MAINTAINERS_BEFORE = /\b(?:maintainers?|reviewers?|committers?|we|the\s+team)\s+(?:\w+\s+)?$/i;
/**
 * From the check word on: "reviewed carefully by maintainers", "reviewed and
 * tested by the team". A passive check, not "review by a maintainer" later
 * on, and not "reviewed by you before maintainers look at it".
 */
const PASSIVE_BY = /^\w*ed\s+(?:\w+\s+){0,3}?by\s+/i;
const MAINTAINERS_NEXT = /^(?:(?!you)\w+\s+){0,2}?(?:maintainers?|reviewers?|committers?|team|us)\b/i;

function isDoneByMaintainers(fromCheck: string): boolean {
  const by = PASSIVE_BY.exec(fromCheck);
  return by !== null && MAINTAINERS_NEXT.test(fromCheck.slice(by[0].length));
}
/** How far {@link isMaintainersJob} looks before and after the obligation: bounded, so a long sentence stays linear. */
const SUBJECT_WINDOW = 80;
const CLAUSE_WINDOW = 200;
/** A line that starts a new block: blank, a list item, a quote, a heading, a code fence or a table row. */
const BLOCK_START = /^[ \t\r]*(?:$|[-*+]\s|\d+[.)]\s|[#>|`])/;
/** A line the next one does not continue: a heading, a label ("**Copilot setup**", "Rules:"), a code fence, a table row. */
const LABEL_START = /^[ \t]*[#|`]/;
const LABEL_ONLY = /^[ \t]*(?:\*\*|__)[^*_]+(?:\*\*|__):?\s*$|:\s*$/;

/**
 * `text` with each line break inside a paragraph (a hard-wrapped sentence)
 * turned into a space: not after a blank line or a heading, and not before a
 * line that starts a new block. One character for one, so offsets into the
 * result point at the same text.
 */
function joinWrappedLines(text: string): string {
  const lines = text.split('\n');
  const parts = lines.map((line, at) => {
    const previous = lines[at - 1] ?? '';
    const isLabel = LABEL_START.test(previous) || LABEL_ONLY.test(previous);
    const isWrapped = previous.trim() !== '' && !isLabel && !BLOCK_START.test(line);
    return (isWrapped ? ' ' : '\n') + line;
  });
  return parts.join('').slice(1);
}

/**
 * The check after the obligation at `at` is the project's own job: the
 * maintainers are its subject ("we should review"), or it is done by them
 * ("must be reviewed by two maintainers"). "we need to see that you tested
 * it" is the contributor's: "you" stands between the obligation and the
 * check. So is "you must test it before it is reviewed by maintainers".
 */
function isMaintainersJob(sentence: string, at: number, ask: string): boolean {
  const check = CHECK_WORD.exec(ask);
  if (!check || /\byou\b/i.test(ask.slice(0, check.index))) return false;
  const fromCheck = sentence.slice(at + check.index, at + check.index + CLAUSE_WINDOW);
  const subject = sentence.slice(Math.max(0, at - SUBJECT_WINDOW), at);
  return MAINTAINERS_BEFORE.test(subject) || isDoneByMaintainers(fromCheck);
}

/** The first match of `obligation` in `sentence` that a check word follows and that is not the maintainers' job, or null. */
function contributorAsk(sentence: string, obligation: RegExp): { index: number; length: number } | null {
  for (const match of sentence.matchAll(obligation)) {
    const ask = sentence.slice(match.index, match.index + match[0].length + CHECK_WINDOW);
    const isAsked = CHECK_WORD.test(ask) && !isMaintainersJob(sentence, match.index, ask);
    if (isAsked) return { index: match.index, length: ask.length };
  }
  return null;
}

/** Where in `sentence` the contributor is asked to personally check their change, or null. */
function attestationAsk(sentence: string): { index: number; length: number } | null {
  if (!AI_NOUN.test(sentence) || !TO_CONTRIBUTOR.test(sentence)) return null;
  return contributorAsk(sentence, MODAL) ?? contributorAsk(sentence, RESPONSIBLE);
}

/** An excerpt of the first line that asks the contributor to personally check their change, or null. */
export function findHumanAttestationPolicy(text: string): string | null {
  const normalized = joinWrappedLines(normalizeText(text));
  for (const regex of ATTESTATION_PATTERNS) {
    const hit = regex.exec(normalized);
    if (hit) return makeExcerpt(normalized, hit.index, hit[0].length);
  }
  let at = 0;
  for (const sentence of normalized.split(/[.!?\n]/)) {
    const ask = attestationAsk(sentence);
    if (ask) return makeExcerpt(normalized, at + ask.index, ask.length);
    at += sentence.length + 1;
  }
  return null;
}

// ── AI Disclosure Requirement Scan (#1269 Improvement C) ─────────────────
//
// Sibling to scanForAntiLLMPolicy, scanning the same input for the OPPOSITE
// signal: language that requires or invites disclosure of AI assistance.
// Three categories (most → least binding):
//
//   - 'mandatory'  — "must disclose", "required to indicate", etc.
//   - 'recommended' — "credit AI tools", "we appreciate disclosure"
//   - 'invited'    — "feel free to mention if you used AI"
//
// Consumers (today: pr-compliance-checker via prompt) combine this with
// scanForAntiLLMPolicy to choose between three regimes:
//
//   - Anti-LLM matched → flag AI attribution as fail
//   - Disclosure required → flag MISSING attribution as fail (when caller
//     knows AI was used) / no-op otherwise
//   - Neither matched → keep current default (flag attribution as warn)

export interface AIDisclosureMatch {
  category: AIDisclosureCategory;
  phrase: string;
  excerpt: string;
}

export interface AIDisclosureScanResult {
  matched: boolean;
  matches: AIDisclosureMatch[];
}

interface DisclosurePattern {
  category: AIDisclosureCategory;
  regex: RegExp;
}

const DISCLOSURE_PATTERNS: DisclosurePattern[] = [
  // Mandatory: imperative verbs binding to an AI/LLM disclosure noun.
  // Match shape: <verb-phrase> <AI noun> <disclosure noun>?
  // Verb phrases: "must disclose", "required to disclose", "are required
  // to indicate", "you must indicate". The optional disclosure-action
  // noun catches "must disclose use of AI" without requiring a separate
  // pattern. The AI noun can be plain "ai/llm" or a tool name.
  {
    category: 'mandatory',
    regex:
      /\b(must|required\s+to|are\s+required\s+to)\s+(disclose|indicate|declare|note|state|mention|label|tag|credit|acknowledge)\s+(?:[a-z\s'-]{0,40}?\b)?(ai|llm|generative\s+ai|copilot|chatgpt|claude|cursor)\b/i,
  },
  // "PRs using AI must be labeled / tagged / disclosed"
  {
    category: 'mandatory',
    regex:
      /\b(prs?|contributions?|commits?|code)\s+(using|generated\s+by|written\s+by|made\s+with)\s+(ai|llm|copilot|chatgpt|claude|cursor)\s+(?:tools?\s+)?(must\s+be|need\s+to\s+be|are\s+to\s+be)\s+(labeled|tagged|disclosed|marked|flagged|noted)\b/i,
  },
  // "Disclosure of AI assistance is required" — passive form
  {
    category: 'mandatory',
    regex:
      /\b(disclosure|disclosing|labeling|labelling|tagging|crediting)\s+(of\s+)?(ai|llm|copilot|chatgpt|claude|cursor)(\s+(use|usage|assistance|tools?|contributions?|generated\s+code))?\s+(is\s+required|is\s+mandatory|must\s+be\s+included)\b/i,
  },

  // Recommended: softer "should" or "we ask" framing. Same noun anchors.
  // Verb forms allow optional gerund (-ing) endings since "we strongly
  // encourage acknowledging AI" reads naturally even though "acknowledge"
  // is the bare verb in the imperative list.
  {
    category: 'recommended',
    regex:
      /\b(should|we\s+ask\s+you\s+to|we\s+ask\s+that\s+you|we\s+(?:strongly\s+)?(?:encourage|recommend))\s+(disclose|disclosing|indicate|indicating|declare|declaring|note|noting|mention|mentioning|label|labeling|labelling|tag|tagging|credit|crediting|acknowledge|acknowledging)\s+(?:[a-z\s'-]{0,40}?\b)?(ai|llm|generative\s+ai|copilot|chatgpt|claude|cursor)\b/i,
  },
  // "credit AI tools you used" — direct imperative without "must/should"
  {
    category: 'recommended',
    regex: /\b(credit|acknowledge|attribute)\s+(ai|llm|generative\s+ai)\s+(tools?|assistants?|use|usage|assistance)\b/i,
  },

  // Invited: permissive framing. Lower confidence.
  // The "please" branch is dropped intentionally — bare "please mention X"
  // doesn't carry enough policy weight on its own, and including it as
  // `please\s+(?:feel\s+free\s+to)?\s+` introduces super-linear backtracking
  // (regexp/no-super-linear-backtracking) because of the ambiguous \s+
  // boundary on either side of the optional group.
  {
    category: 'invited',
    regex:
      /\b(feel\s+free\s+to|please\s+feel\s+free\s+to|you('re|\s+are)\s+welcome\s+to|welcome\s+to)\s+(disclose|mention|note|indicate|label|tag|credit)\s+(?:[a-z\s'-]{0,40}?\b)?(ai|llm|generative\s+ai|copilot|chatgpt|claude|cursor)\b/i,
  },
];

/** "Do not forget to disclose" asks for it: blanked, so it does not read as a negation. */
const NOT_FORGET = /\b(?:do not|don't|never) forget to\b/gi;

/** What the sentence at `index` asks for, read together with its neighbors, or null. */
function askAt(sentences: readonly Sentence[], index: number, isPrTemplate: boolean): AIDisclosureCategory | null {
  const previous = index === 0 ? '' : sentences[index - 1].text;
  const ask = disclosureAsk(sentences[index].text, previous);
  if (ask || !isPrTemplate) return ask;
  return isTemplateDisclosure(sentences.slice(index, index + 3).map((s) => s.text)) ? 'recommended' : null;
}

/**
 * Scan repo docs for language requiring or inviting AI disclosure (#1269).
 *
 * Mirrors {@link scanForAntiLLMPolicy}'s shape: same input contract,
 * same false-positive-resistance discipline, same per-match excerpt for
 * surfacing to the user. Categories are ordered by binding strength —
 * callers that want to avoid false-positive flagging on weak invitations
 * can filter to 'mandatory' / 'recommended' only. With `isPrTemplate`, a
 * disclosure heading or box is an ask on its own (#2194).
 */
export function scanAIDisclosureRequirement(
  text: string,
  options: { isPrTemplate?: boolean } = {},
): AIDisclosureScanResult {
  if (typeof text !== 'string') {
    throw new TypeError(`scanAIDisclosureRequirement: expected string, received ${typeof text}`);
  }
  const whole = policyText(text);
  const sentences = sentencesOf(whole).map(({ text: raw, at }) => ({
    text: raw.replaceAll(NOT_FORGET, (span) => ' '.repeat(span.length)),
    at,
  }));
  const { matches, add } = matchCollector<AIDisclosureCategory>(whole);

  for (const [index, { text: sentence, at }] of sentences.entries()) {
    const asked = affirmed(sentence, NOT_ASKED);
    const hits = DISCLOSURE_PATTERNS.map(({ category, regex }) => ({ category, hit: regex.exec(asked) }));
    for (const { category, hit } of hits) {
      if (hit) add(category, hit[0], at + hit.index);
    }
    const ask = hits.every(({ hit }) => hit === null) ? askAt(sentences, index, options.isPrTemplate === true) : null;
    if (ask) add(ask, sentence.trim(), at);
  }
  const [pickOne] = options.isPrTemplate ? pickOneNoAIBoxes(whole) : [];
  if (pickOne !== undefined) add('recommended', pickOne.trim(), whole.indexOf(pickOne));

  return { matched: matches.length > 0, matches };
}
