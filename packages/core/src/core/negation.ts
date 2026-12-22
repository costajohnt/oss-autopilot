/**
 * Negation helpers shared by the policy scans (repo-policy.ts and
 * anti-llm-policy.ts): find a rule word that is denied ("do not require a
 * CLA", "we do not reject AI contributions") and take it out of the line.
 */

/** A word that does not start a new clause, or one in parentheses ("not (yet) banned"), for the gap of {@link negated}. */
export const SAME_CLAUSE = String.raw`(?:(?!(?:and|but)\b)[\w-]+|\(\w+\))`;

/**
 * `keyword` within a few words after a negation: "do not require a CLA", "no
 * need to be assigned". "without" is not a negation here: "merged without a
 * signed CLA" states the rule. `gapWord` is what may stand in between: pass
 * {@link SAME_CLAUSE} where "not accepted and will be closed" must keep "closed".
 * A gap word may have a hyphen: "no AI-assistance label is required".
 */
export function negated(keyword: string, gapWord = String.raw`[\w-]+`): RegExp {
  return new RegExp(String.raw`(?:\bno|\bnot|n't)\s+(?:${gapWord}\s+){0,3}?${keyword}`, 'gi');
}

/**
 * `line` with the negated spans blanked, so a positive phrase elsewhere on the
 * line still counts. A blank is as long as what it replaces, so offsets into
 * the result point at the same text. Known over-match: a negated mention plus
 * a bare re-mention ("no CLA needed, see CLA.md") reads as positive. Accepted:
 * the readings it feeds are unreviewed, and those only warn or need
 * confirmation.
 */
export function affirmed(line: string, none: RegExp | undefined): string {
  return none ? line.replaceAll(none, (span) => ' '.repeat(span.length)) : line;
}
