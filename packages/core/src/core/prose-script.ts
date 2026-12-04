/**
 * The writing system of outgoing prose against the one a repo uses (#1909).
 *
 * A cheap script check, not language detection: it counts letters per
 * Unicode script outside code, quoted text, URLs and identifiers. English and
 * Spanish are both Latin script and look the same here; Chinese text sent to
 * an English-language repo, the failure this guards against, does not.
 * Latin-script text is never refused: English is welcome in any repo, and a
 * non-Latin README that names English products would otherwise block it.
 */

import type { Octokit } from '@octokit/rest';
import { codeMask } from './compliance-score.js';
import { ValidationError } from './errors.js';
import { cachedRequest, getHttpCache } from './http-cache.js';
import { decodeBase64 } from './pr-template.js';

export type ProseScript =
  'Latin' | 'Han/Kana' | 'Hangul' | 'Cyrillic' | 'Arabic' | 'Hebrew' | 'Thai' | 'Devanagari' | 'Greek';

/**
 * Each script with the weight of one of its letters. A Han or Kana character
 * carries about a word, a Hangul syllable about a syllable, so they count for
 * more than one alphabet letter: a Chinese body sprinkled with English terms
 * still reads as Chinese.
 */
const SCRIPTS: ReadonlyArray<{ script: ProseScript; pattern: RegExp; weight: number }> = [
  { script: 'Latin', pattern: /\p{Script=Latin}/u, weight: 1 },
  { script: 'Han/Kana', pattern: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, weight: 3 },
  { script: 'Hangul', pattern: /\p{Script=Hangul}/u, weight: 2 },
  { script: 'Cyrillic', pattern: /\p{Script=Cyrillic}/u, weight: 1 },
  { script: 'Arabic', pattern: /\p{Script=Arabic}/u, weight: 1 },
  { script: 'Hebrew', pattern: /\p{Script=Hebrew}/u, weight: 1 },
  { script: 'Thai', pattern: /\p{Script=Thai}/u, weight: 1 },
  { script: 'Devanagari', pattern: /\p{Script=Devanagari}/u, weight: 1 },
  { script: 'Greek', pattern: /\p{Script=Greek}/u, weight: 1 },
];

/** The script assumed when the repo's README and CONTRIBUTING cannot be read: English, per #1909. */
export const DEFAULT_REPO_SCRIPTS: readonly ProseScript[] = ['Latin'];
/** A script with at least this share of a repo's doc prose is one the repo writes in; two can pass (bilingual docs). */
export const REPO_SCRIPT_MIN_SHARE = 0.2;
/** Below this much weighted prose the docs say nothing reliable about the repo's language. */
export const MIN_REPO_PROSE_WEIGHT = 40;
/** Text is refused only when foreign-script prose is the majority: names and quoted errors in another script pass. */
export const MISMATCH_SHARE = 0.5;
/** Less foreign-script prose than this never blocks, so a short reply with one foreign word passes. */
export const MIN_FOREIGN_WEIGHT = 12;
/** Titles count every letter as 1: a short English title naming a CJK product (`Add 微信支付 support`) stays English. */
export const MIN_TITLE_FOREIGN_LETTERS = 4;
/** A title is refused only when more than two thirds of its letters are foreign, so a name beside two English words passes. */
export const TITLE_MISMATCH_SHARE = 2 / 3;
/** A leading Conventional Commits prefix (`fix(scope)!: `) is boilerplate, not the language the title is written in. */
const CONVENTIONAL_PREFIX = /^\s*\w+(?:\([^)\n]*\))?!?:\s*/;
const MAX_EXCERPT_CHARS = 200;

const QUOTE_LINE = /^\s*>/;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const URL = /(?:https?:\/\/|www\.)[\w$.,/\\?#&=%:;@~+!*'-]+/gi;
const HTML_TAG = /<[^<>\n]*>/g;
/** A run of code-like characters. CJK has no spaces, so the run, not the whole word, is what gets removed. */
const CODE_RUN = /[\w$./\\()-]+/g;
// A run that is a path, a snake_case or camelCase name, a dotted name or a call: code, not prose.
const IDENTIFIER = /[_/\\]|[A-Za-z\d]\.[A-Za-z\d]|[a-z][A-Z]|\(\)/;

/** `text` with fenced and inline code (closed spans only, as the compliance score reads them) blanked out. */
function withoutCode(text: string): string {
  const mask = codeMask(text);
  return text.replaceAll(/[^\n]/g, (char, offset: number) => (mask[offset] === 1 ? ' ' : char));
}

/**
 * The prose lines of `text`: no code, blockquotes, comments, URLs, tags or
 * identifiers. A fence that never closes is text, so it cannot hide what follows.
 */
export function proseLines(text: string): string[] {
  const lines: string[] = [];
  for (const line of withoutCode(text).replaceAll(HTML_COMMENT, ' ').split('\n')) {
    const prose = QUOTE_LINE.test(line) ? '' : lineProse(line);
    if (prose !== '') lines.push(prose);
  }
  return lines;
}

function lineProse(line: string): string {
  return line
    .replaceAll(URL, ' ')
    .replaceAll(HTML_TAG, ' ')
    .replaceAll(CODE_RUN, (run) => (IDENTIFIER.test(run) ? ' ' : run))
    .replaceAll(/\s+/g, ' ')
    .trim();
}

type ScriptEntry = (typeof SCRIPTS)[number];

function scriptOf(char: string): ScriptEntry | undefined {
  return SCRIPTS.find((entry) => entry.pattern.test(char));
}

const byScriptWeight = (entry: ScriptEntry) => entry.weight;

/** Weighted letter count per script. Letters of scripts not listed (and digits, punctuation) are ignored. */
function scriptWeights(lines: readonly string[], weigh = byScriptWeight): Map<ProseScript, number> {
  const weights = new Map<ProseScript, number>();
  for (const char of lines.join(' ')) {
    const entry = scriptOf(char);
    if (entry) weights.set(entry.script, (weights.get(entry.script) ?? 0) + weigh(entry));
  }
  return weights;
}

function total(weights: ReadonlyMap<ProseScript, number>): number {
  let sum = 0;
  for (const weight of weights.values()) sum += weight;
  return sum;
}

/** The scripts a repo's docs are written in; null when they hold too little prose to tell. */
export function docScripts(docs: string): ProseScript[] | null {
  const weights = scriptWeights(proseLines(docs));
  const sum = total(weights);
  if (sum < MIN_REPO_PROSE_WEIGHT) return null;
  return SCRIPTS.map((entry) => entry.script).filter(
    (script) => (weights.get(script) ?? 0) / sum >= REPO_SCRIPT_MIN_SHARE,
  );
}

export interface ScriptMismatch {
  /** Scripts in the text the repo does not write in (never Latin). */
  foreign: ProseScript[];
  /** Weighted share of the text's prose in those scripts, 0 to 1. */
  share: number;
  /** The first prose lines with a foreign-script letter, cut short. */
  excerpt: string;
}

interface MismatchRule {
  weigh: (entry: ScriptEntry) => number;
  minForeign: number;
  share: number;
}

const BODY_RULE: MismatchRule = { weigh: byScriptWeight, minForeign: MIN_FOREIGN_WEIGHT, share: MISMATCH_SHARE };
const TITLE_RULE: MismatchRule = { weigh: () => 1, minForeign: MIN_TITLE_FOREIGN_LETTERS, share: TITLE_MISMATCH_SHARE };

/**
 * Null when `text` is written in the `accepted` scripts, in Latin script, or
 * is too short to tell; else what does not match.
 */
export function scriptMismatch(text: string, accepted: readonly ProseScript[]): ScriptMismatch | null {
  return mismatchUnder(text, accepted, BODY_RULE);
}

/** {@link scriptMismatch} for a PR title: prefix dropped, every letter weighs 1, a stricter share. */
export function titleMismatch(title: string, accepted: readonly ProseScript[]): ScriptMismatch | null {
  return mismatchUnder(title.replace(CONVENTIONAL_PREFIX, ''), accepted, TITLE_RULE);
}

function mismatchUnder(text: string, accepted: readonly ProseScript[], rule: MismatchRule): ScriptMismatch | null {
  const lines = proseLines(text);
  const weights = scriptWeights(lines, rule.weigh);
  const foreignScripts = SCRIPTS.map((entry) => entry.script).filter(
    // Latin is never foreign: English is welcome everywhere, so only a non-Latin majority is refused.
    (script) => script !== 'Latin' && !accepted.includes(script) && weights.has(script),
  );
  let foreignWeight = 0;
  for (const script of foreignScripts) foreignWeight += weights.get(script) ?? 0;
  const share = foreignWeight / (total(weights) || 1);
  if (foreignWeight < rule.minForeign || share <= rule.share) return null;
  const isForeign = (char: string) => {
    const script = scriptOf(char)?.script;
    return script !== undefined && foreignScripts.includes(script);
  };
  const excerpt = lines.filter((line) => [...line].some((char) => isForeign(char))).join('\n');
  return {
    share,
    foreign: foreignScripts,
    excerpt: excerpt.length > MAX_EXCERPT_CHARS ? `${excerpt.slice(0, MAX_EXCERPT_CHARS)}…` : excerpt,
  };
}

export interface RepoScripts {
  scripts: readonly ProseScript[];
  /** True when the docs could not be read or said too little, so {@link DEFAULT_REPO_SCRIPTS} was used. */
  isDefault: boolean;
}

/** The denial text: which repo, which scripts, how much, and the offending lines. */
export function describeMismatch(repo: string, repoScripts: RepoScripts, mismatch: ScriptMismatch): string {
  const assumed = repoScripts.isDefault
    ? ' (assumed: its README and CONTRIBUTING could not be read or say too little)'
    : '';
  const percent = Math.round(mismatch.share * 100);
  return (
    `language mismatch: ${repo} writes in ${repoScripts.scripts.join(' and ')} script${assumed}, ` +
    `but ${percent}% of this text's prose is in ${mismatch.foreign.join(' and ')} script; ` +
    `rewrite it in the repo's language. Quoted log or error text in another script can go in a \`\`\` code fence or a > blockquote, which this check ignores. ` +
    `Only if the user confirms the repo's language was misjudged, they can post from the terminal with --allow-script-mismatch. ` +
    `Offending text: ${JSON.stringify(mismatch.excerpt)}`
  );
}

type ContentFetch = (headers: Record<string, string>) => Promise<{ data: unknown; headers: Record<string, string> }>;

/** A doc's decoded text through the ETag cache (a repeat read is a free 304); '' when missing or unreadable. */
async function cachedDocText(url: string, fetch: ContentFetch): Promise<string> {
  let data: unknown;
  try {
    data = await cachedRequest(getHttpCache(), url, fetch);
  } catch {
    return '';
  }
  const content = (data as { content?: unknown }).content;
  return typeof content === 'string' ? decodeBase64(content) : '';
}

/**
 * The CONTRIBUTING file wherever GitHub finds it (root, `.github/`, `docs/`),
 * located through the community profile. Both reads go through the ETag cache;
 * the profile answers 200 even without the file, so a missing CONTRIBUTING
 * costs a free 304 on later reads instead of fresh 404s.
 */
async function contributingText(octokit: Octokit, owner: string, repo: string, base: string): Promise<string> {
  let profile: unknown;
  try {
    profile = await cachedRequest(
      getHttpCache(),
      `${base}/community/profile`,
      (headers) => octokit.repos.getCommunityProfileMetrics({ owner, repo, headers }) as never,
    );
  } catch {
    return '';
  }
  const url = (profile as { files?: { contributing?: { url?: unknown } | null } }).files?.contributing?.url;
  const path = typeof url === 'string' ? /\/contents\/([^?#]+)/.exec(url)?.[1] : undefined;
  if (path === undefined) return '';
  return cachedDocText(
    `${base}/contents/${path}`,
    (headers) => octokit.repos.getContent({ owner, repo, path, headers }) as never,
  );
}

/**
 * The scripts `owner/repo` writes in, read from its README and CONTRIBUTING
 * through the shared ETag cache. Never throws: an unreadable repo gets the
 * English default, marked `isDefault`.
 */
export async function readRepoScripts(octokit: Octokit, owner: string, repo: string): Promise<RepoScripts> {
  const base = `/repos/${owner}/${repo}`;
  const docs = await Promise.all([
    cachedDocText(`${base}/readme`, (headers) => octokit.repos.getReadme({ owner, repo, headers }) as never),
    contributingText(octokit, owner, repo, base),
  ]);
  const scripts = docScripts(docs.join('\n'));
  return scripts && scripts.length > 0
    ? { scripts, isDefault: false }
    : { scripts: DEFAULT_REPO_SCRIPTS, isDefault: true };
}

/**
 * Check `text` against the script `owner/repo` writes in (#1909). Every
 * comment `post` and `claim` send, from the CLI or MCP, crosses this before
 * GitHub is written to. A mismatch is refused; with `isMismatchAllowed` (a CLI
 * flag only, never an MCP argument) it comes back as a warning instead. No
 * rewrite, no translation.
 */
export async function checkRepoScript(
  octokit: Octokit,
  target: { owner: string; repo: string },
  text: string,
  isMismatchAllowed: boolean,
): Promise<string | undefined> {
  const repoScripts = await readRepoScripts(octokit, target.owner, target.repo);
  const mismatch = scriptMismatch(text, repoScripts.scripts);
  if (!mismatch) return undefined;
  const message = describeMismatch(`${target.owner}/${target.repo}`, repoScripts, mismatch);
  if (isMismatchAllowed) return message;
  throw new ValidationError(message);
}
