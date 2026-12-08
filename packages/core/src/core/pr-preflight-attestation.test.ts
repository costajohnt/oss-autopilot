/** The ticked-attestation part of the pr-description check (#2101). */
import { describe, expect, it } from 'vitest';
import { checkPrDescription, type PreflightFacts } from './pr-preflight.js';
import type { RepoPolicy } from './repo-policy.js';

const FILLED = '## Description\nThe parser now returns an empty list for blank input.\n\n## Checklist\n';

function facts(
  prBody: string,
  prTemplate: string | null = null,
  policy: Partial<RepoPolicy> | null = null,
): PreflightFacts {
  const partial: Partial<PreflightFacts> = { prBody, prTemplate, prTitle: null, isDraft: false };
  return { ...partial, policy } as PreflightFacts;
}

describe('checkPrDescription: ticked attestation boxes (#2101)', () => {
  it('denies a ticked "I tested this change locally"', () => {
    const result = checkPrDescription(facts(`${FILLED}- [x] I tested this change locally\n`));
    expect(result.status).toBe('fail');
    expect(result.summary).toMatch(/^ticked attestation: 1 checkbox/);
  });

  it.each([
    '- [x] I understand and can explain every change',
    '* [X] Self-reviewed the diff',
    '- [x] My code follows the AI contribution guidance',
    '> - [x] I have read the contributing guide',
  ])('denies %j', (box) => {
    expect(checkPrDescription(facts(`${FILLED}${box}\n`)).status).toBe('fail');
  });

  it('passes unticked attestations, ticked pick-one boxes and boxes inside code fences', () => {
    const body = `${FILLED}- [ ] I tested this change locally\n- [x] Bug fix (non-breaking change)\n\n\`\`\`\n- [x] I tested it\n\`\`\`\n`;
    expect(checkPrDescription(facts(body)).status).toBe('pass');
  });

  it("passes a box the repo's template ships ticked, compared case-insensitively", () => {
    const shipped = '- [x] I agree to the code of conduct\n';
    expect(checkPrDescription(facts(`${FILLED}${shipped}`)).status).toBe('fail');
    expect(checkPrDescription(facts(`${FILLED}${shipped}`, `## Checklist\n${shipped}`)).status).toBe('pass');
    expect(checkPrDescription(facts(`${FILLED}- [X] I agree\n`, '- [x] I agree\n')).status).toBe('pass');
  });

  it('passes the AI-use disclosure box a disclosure-required repo asks for', () => {
    const line = 'I used AI tools to help write this PR';
    const policy = { aiPolicy: 'disclosure-required' as const, disclosureText: line };
    expect(checkPrDescription(facts(`${FILLED}- [x] ${line}\n`, null, policy)).status).toBe('pass');
    // Unrecorded AI-use wording passes only where the repo requires a disclosure.
    const unrecorded = `${FILLED}- [x] I used Claude to draft this change\n`;
    expect(checkPrDescription(facts(unrecorded, null, { aiPolicy: 'disclosure-required' })).status).toBe('pass');
    expect(checkPrDescription(facts(unrecorded)).status).toBe('fail');
    const both = `${FILLED}- [x] ${line}\n- [x] I tested this change locally\n`;
    expect(checkPrDescription(facts(both, null, policy)).summary).toMatch(/^ticked attestation: 1 checkbox/);
  });

  it.each([
    '- [x] I reviewed and tested all AI-generated code',
    '- [x] I used AI and I manually tested every change',
    '- [x] I understand every line, including code written with Copilot',
  ])('denies AI wording that also claims a check, even in a disclosure-required repo: %j', (box) => {
    const policy = {
      aiPolicy: 'disclosure-required' as const,
      disclosureText: 'I used AI tools to help write this PR',
    };
    expect(checkPrDescription(facts(`${FILLED}${box}\n`, null, policy)).status).toBe('fail');
  });

  it('denies a box that is only part of the recorded disclosure line', () => {
    const policy = {
      aiPolicy: 'disclosure-required' as const,
      disclosureText: 'I used Claude to write this PR and I tested it',
    };
    expect(checkPrDescription(facts(`${FILLED}- [x] I tested it\n`, null, policy)).status).toBe('fail');
  });

  it.each([
    ['I/O', '- [x] I/O'],
    ['a code span', '- [x] `my-plugin`'],
    ['a roman numeral', '- [x] Part I'],
    ['a roman numeral before a word', '- [x] Part I of the migration'],
    ['a phase numeral', '- [x] Phase I complete'],
    ['an indented code block', '\n    - [x] I tested it locally'],
  ])('passes %s', (_name, box) => {
    expect(checkPrDescription(facts(`${FILLED}${box}\n`)).status).toBe('pass');
  });
});
