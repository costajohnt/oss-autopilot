/**
 * The writing system of outgoing prose against the one a repo uses (#1909).
 *
 * A cheap script check, not language detection: it counts letters per
 * Unicode script outside code, quoted text, URLs and identifiers. English and
 * Spanish are both Latin script and look the same here; Chinese text sent to
 * an English-language repo, the failure this guards against, does not.
 */

import type { Octokit } from '@octokit/rest';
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
const MAX_EXCERPT_CHARS = 200;

const FENCE = /^\s*(?:`{3}|~{3})/;
const QUOTE_LINE = /^\s*>/;
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const INLINE_CODE = /`[^`\n]*`/g;
const URL = /\b(?:https?:\/\/|www\.)\S+/gi;
const HTML_TAG = /<[^<>\n]*>/g;
// A path, a snake_case or camelCase name, a dotted name or a call: code, not prose.
const IDENTIFIER = /[_/\\]|[\p{L}\p{N}]\.[\p{L}\p{N}]|\p{Ll}\p{Lu}|\(\)/u;

/** The prose lines of `text`: no fenced code, blockquotes, comments, inline code, URLs, tags or identifiers. */
export function proseLines(text: string): string[] {
  const lines: string[] = [];
  let isInFence = false;
  for (const line of text.replaceAll(HTML_COMMENT, ' ').split('\n')) {
    const isFence = FENCE.test(line);
    if (isFence) isInFence = !isInFence;
    const prose = isFence || isInFence || QUOTE_LINE.test(line) ? '' : lineProse(line);
    if (prose !== '') lines.push(prose);
  }
  return lines;
}

function lineProse(line: string): string {
  const words = line.replaceAll(INLINE_CODE, ' ').replaceAll(URL, ' ').replaceAll(HTML_TAG, ' ').split(/\s+/);
  return words.filter((word) => word !== '' && !IDENTIFIER.test(word)).join(' ');
}

function scriptOf(char: string): (typeof SCRIPTS)[number] | undefined {
  return SCRIPTS.find((entry) => entry.pattern.test(char));
}

/** Weighted letter count per script. Letters of scripts not listed (and digits, punctuation) are ignored. */
function scriptWeights(lines: readonly string[]): Map<ProseScript, number> {
  const weights = new Map<ProseScript, number>();
  for (const char of lines.join(' ')) {
    const entry = scriptOf(char);
    if (entry) weights.set(entry.script, (weights.get(entry.script) ?? 0) + entry.weight);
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
  /** Scripts in the text the repo does not write in. */
  foreign: ProseScript[];
  /** Weighted share of the text's prose in those scripts, 0 to 1. */
  share: number;
  /** The first prose lines with a foreign-script letter, cut short. */
  excerpt: string;
}

/** Null when `text` is written in the `accepted` scripts (or is too short to tell); else what does not match. */
export function scriptMismatch(text: string, accepted: readonly ProseScript[]): ScriptMismatch | null {
  const lines = proseLines(text);
  const weights = scriptWeights(lines);
  const foreignScripts = SCRIPTS.map((entry) => entry.script).filter(
    (script) => !accepted.includes(script) && weights.has(script),
  );
  let foreignWeight = 0;
  for (const script of foreignScripts) foreignWeight += weights.get(script) ?? 0;
  const share = foreignWeight / (total(weights) || 1);
  if (foreignWeight < MIN_FOREIGN_WEIGHT || share <= MISMATCH_SHARE) return null;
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
  const assumed = repoScripts.isDefault ? ' (assumed: its README and CONTRIBUTING could not be read)' : '';
  const percent = Math.round(mismatch.share * 100);
  return (
    `language mismatch: ${repo} writes in ${repoScripts.scripts.join(' and ')} script${assumed}, ` +
    `but ${percent}% of this text's prose is in ${mismatch.foreign.join(' and ')} script; ` +
    `rewrite it in the repo's language. Offending text: ${JSON.stringify(mismatch.excerpt)}`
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
 * The scripts `owner/repo` writes in, read from its README and CONTRIBUTING
 * through the shared ETag cache. Never throws: an unreadable repo gets the
 * English default, marked `isDefault`.
 */
export async function readRepoScripts(octokit: Octokit, owner: string, repo: string): Promise<RepoScripts> {
  const base = `/repos/${owner}/${repo}`;
  const docs = await Promise.all([
    cachedDocText(`${base}/readme`, (headers) => octokit.repos.getReadme({ owner, repo, headers }) as never),
    ...['CONTRIBUTING.md', '.github/CONTRIBUTING.md'].map((path) =>
      cachedDocText(
        `${base}/contents/${path}`,
        (headers) => octokit.repos.getContent({ owner, repo, path, headers }) as never,
      ),
    ),
  ]);
  const scripts = docScripts(docs.join('\n'));
  return scripts && scripts.length > 0
    ? { scripts, isDefault: false }
    : { scripts: DEFAULT_REPO_SCRIPTS, isDefault: true };
}

/**
 * Refuse `text` when its prose is in another script than `owner/repo` writes
 * in (#1909). Every comment `post` and `claim` send, from the CLI or MCP,
 * crosses this before GitHub is written to. No rewrite, no translation.
 */
export async function assertRepoScript(octokit: Octokit, owner: string, repo: string, text: string): Promise<void> {
  const repoScripts = await readRepoScripts(octokit, owner, repo);
  const mismatch = scriptMismatch(text, repoScripts.scripts);
  if (mismatch) throw new ValidationError(describeMismatch(`${owner}/${repo}`, repoScripts, mismatch));
}
