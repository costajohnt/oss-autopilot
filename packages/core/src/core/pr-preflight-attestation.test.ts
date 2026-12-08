/** The ticked-attestation part of the pr-description check (#2101). */
import { describe, expect, it } from 'vitest';
import { checkPrDescription, type PreflightFacts } from './pr-preflight.js';

const FILLED = '## Description\nThe parser now returns an empty list for blank input.\n\n## Checklist\n';

function facts(prBody: string, prTemplate: string | null = null): PreflightFacts {
  const partial: Partial<PreflightFacts> = { prBody, prTemplate, prTitle: null, isDraft: false };
  return partial as PreflightFacts;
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

  it("passes a box the repo's template ships ticked", () => {
    const shipped = '- [x] I agree to the code of conduct\n';
    expect(checkPrDescription(facts(`${FILLED}${shipped}`)).status).toBe('fail');
    expect(checkPrDescription(facts(`${FILLED}${shipped}`, `## Checklist\n${shipped}`)).status).toBe('pass');
  });
});
