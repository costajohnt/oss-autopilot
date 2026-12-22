import { describe, it, expect } from 'vitest';
import { findHumanAttestationPolicy, scanForAntiLLMPolicy, scanAIDisclosureRequirement } from './anti-llm-policy.js';

describe('scanForAntiLLMPolicy', () => {
  it('returns matched=false for empty text', () => {
    const result = scanForAntiLLMPolicy('');
    expect(result.matched).toBe(false);
    expect(result.matches).toEqual([]);
  });

  it('returns matched=false for text with no policy signals', () => {
    const result = scanForAntiLLMPolicy('Welcome! Please read our contributing guide.');
    expect(result.matched).toBe(false);
    expect(result.matches).toEqual([]);
  });

  describe('explicit LLM ban signals', () => {
    it('matches "no AI-generated code"', () => {
      const result = scanForAntiLLMPolicy('We do not accept no AI-generated code in this repo.');
      expect(result.matched).toBe(true);
      expect(
        result.matches.some((m) => m.category === 'explicit_ban' && m.phrase.toLowerCase().includes('ai-generated')),
      ).toBe(true);
    });

    it('matches "no LLM-generated"', () => {
      const result = scanForAntiLLMPolicy('We accept no LLM-generated code.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'explicit_ban' && m.phrase.toLowerCase().includes('llm'))).toBe(
        true,
      );
    });

    it('matches "no AI contributions"', () => {
      const result = scanForAntiLLMPolicy('This project does not accept no AI contributions.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'explicit_ban')).toBe(true);
    });

    it('matches "LLMs must not be used" modal prohibition phrasing', () => {
      const result = scanForAntiLLMPolicy(
        'Use of generative AI\n\nLLMs must not be used to write contributions. Those PRs will be closed automatically.',
      );
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'explicit_ban')).toBe(true);
    });

    it('does not read a rule for one issue label as a ban (#2131)', () => {
      const result = scanForAntiLLMPolicy(
        'Use of generative AI\n\nLLMs must not be used to fix GitHub issues labelled good first issue. This is forbidden, and those PRs will be closed automatically.',
      );
      expect(result.matches).toEqual([]);
    });
  });

  describe('tool-specific bans', () => {
    it('matches "no Copilot"', () => {
      const result = scanForAntiLLMPolicy('Policy: no Copilot-generated code accepted.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'tool_ban')).toBe(true);
    });

    it('matches "no ChatGPT"', () => {
      const result = scanForAntiLLMPolicy('Contributing: no ChatGPT or similar tools.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'tool_ban')).toBe(true);
    });

    it('matches tool bans case-insensitively', () => {
      const result = scanForAntiLLMPolicy('NO COPILOT allowed here.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'tool_ban')).toBe(true);
    });
  });

  describe('reject-framing signals', () => {
    it('matches "AI contributions will be closed"', () => {
      const result = scanForAntiLLMPolicy('Any AI contributions will be closed without review.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'reject_framing')).toBe(true);
    });

    it('matches "we do not accept AI"', () => {
      const result = scanForAntiLLMPolicy('Please note: we do not accept AI-assisted PRs.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'reject_framing')).toBe(true);
    });
  });

  describe('excerpt extraction', () => {
    it('includes an excerpt showing the match in context', () => {
      const text =
        'Lorem ipsum dolor sit amet. We do not accept AI-generated code in this repo. Consectetur adipiscing elit.';
      const result = scanForAntiLLMPolicy(text);
      expect(result.matched).toBe(true);
      expect(result.matches[0].excerpt).toContain('AI-generated');
      expect(result.matches[0].excerpt.length).toBeLessThan(text.length);
    });
  });

  describe('multiple matches', () => {
    it('returns all matched patterns', () => {
      const text = 'We do not accept AI-generated code. Also, no Copilot allowed.';
      const result = scanForAntiLLMPolicy(text);
      expect(result.matched).toBe(true);
      const categories = new Set(result.matches.map((m) => m.category));
      expect(categories.has('explicit_ban') || categories.has('reject_framing')).toBe(true);
      expect(categories.has('tool_ban')).toBe(true);
    });

    it('deduplicates identical phrases that match multiple times in the same text', () => {
      const text = 'no Copilot. no Copilot. no Copilot.';
      const result = scanForAntiLLMPolicy(text);
      expect(result.matched).toBe(true);
      const copilotMatches = result.matches.filter((m) => m.phrase.toLowerCase().includes('copilot'));
      expect(copilotMatches.length).toBe(1);
    });
  });

  describe('false-positive resistance', () => {
    it('does not match a positive statement about AI use', () => {
      const result = scanForAntiLLMPolicy('We welcome AI-assisted contributions! Just disclose them.');
      expect(result.matched).toBe(false);
    });

    it('does not match a mention of Copilot without negation', () => {
      const result = scanForAntiLLMPolicy('This project supports GitHub Copilot integration.');
      expect(result.matched).toBe(false);
    });

    it('does not match "AI will be closed" without a contribution-noun', () => {
      // Business announcement, not a contribution policy.
      const result = scanForAntiLLMPolicy('The AI division will be closed at the end of Q4.');
      expect(result.matched).toBe(false);
    });

    it('does not match an unrelated mention of "closed" near "AI"', () => {
      const result = scanForAntiLLMPolicy('We use AI. The issue tracker was closed for maintenance.');
      expect(result.matched).toBe(false);
    });

    it('does not match "no copilot-style autocomplete"', () => {
      const result = scanForAntiLLMPolicy('no copilot-style autocomplete is enabled by default.');
      expect(result.matched).toBe(false);
    });

    it('does not match "AI PRs are closed to new comments"', () => {
      const result = scanForAntiLLMPolicy('The old AI PRs are closed to new comments.');
      expect(result.matched).toBe(false);
    });

    it('does not match "does not accept AI suggestions from your IDE"', () => {
      const result = scanForAntiLLMPolicy('This plugin does not accept AI suggestions from your IDE as-is.');
      expect(result.matched).toBe(false);
    });

    it('does not match "forbidden" and "AI" separated by a sentence boundary', () => {
      // The dot between "forbidden after push." and "We use AI" prevents the
      // forbidden pattern from crossing sentence boundaries.
      const result = scanForAntiLLMPolicy(
        'Commit message rewriting is forbidden after push. We use AI tools internally.',
      );
      expect(result.matched).toBe(false);
    });
  });

  describe('unicode and whitespace normalization', () => {
    it('matches across non-breaking hyphen (U+2011)', () => {
      const result = scanForAntiLLMPolicy('Policy: no AI\u{2011}generated code accepted.');
      expect(result.matched).toBe(true);
    });

    it('matches across non-breaking space', () => {
      const result = scanForAntiLLMPolicy('Policy: no\u{A0}Copilot allowed.');
      expect(result.matched).toBe(true);
    });
  });

  describe('input validation', () => {
    it('throws on non-string input rather than silently returning matched=false', () => {
      // @ts-expect-error — runtime contract check
      expect(() => scanForAntiLLMPolicy(null)).toThrow(TypeError);
      // @ts-expect-error — runtime contract check
      expect(() => scanForAntiLLMPolicy(undefined)).toThrow(TypeError);
      // @ts-expect-error — runtime contract check
      expect(() => scanForAntiLLMPolicy(Buffer.from('hello'))).toThrow(TypeError);
    });
  });
});

describe('scanAIDisclosureRequirement (#1269)', () => {
  it('returns matched=false for empty text', () => {
    const result = scanAIDisclosureRequirement('');
    expect(result.matched).toBe(false);
    expect(result.matches).toEqual([]);
  });

  it('returns matched=false for ordinary contributing prose', () => {
    const result = scanAIDisclosureRequirement(
      'Welcome! Please read the contributing guide. Open a PR with tests and a clear description.',
    );
    expect(result.matched).toBe(false);
  });

  describe('mandatory disclosure signals', () => {
    it('matches "must disclose AI use"', () => {
      const result = scanAIDisclosureRequirement('Contributors must disclose AI use in the PR description.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'mandatory')).toBe(true);
    });

    it('matches "required to indicate AI assistance"', () => {
      const result = scanAIDisclosureRequirement('You are required to indicate AI assistance when submitting a PR.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'mandatory')).toBe(true);
    });

    it('matches "PRs using AI must be labeled"', () => {
      const result = scanAIDisclosureRequirement('PRs using AI tools must be labeled with [ai].');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'mandatory')).toBe(true);
    });

    it('matches passive form "disclosure of AI is required"', () => {
      const result = scanAIDisclosureRequirement('Disclosure of AI use is required in commit messages.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'mandatory')).toBe(true);
    });

    it('matches "must credit Copilot" (named tool)', () => {
      const result = scanAIDisclosureRequirement('All contributors must credit Copilot when used.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'mandatory')).toBe(true);
    });
  });

  describe('recommended disclosure signals', () => {
    it('matches "should disclose AI"', () => {
      const result = scanAIDisclosureRequirement('You should disclose AI use in your PR.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'recommended')).toBe(true);
    });

    it('matches "we ask you to indicate AI"', () => {
      const result = scanAIDisclosureRequirement('We ask you to indicate AI assistance for transparency.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'recommended')).toBe(true);
    });

    it('matches "we strongly encourage acknowledging AI"', () => {
      const result = scanAIDisclosureRequirement('We strongly encourage acknowledging AI tools.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'recommended')).toBe(true);
    });

    it('matches imperative "credit AI tools you used"', () => {
      const result = scanAIDisclosureRequirement('Credit AI tools you used.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'recommended')).toBe(true);
    });
  });

  describe('invited disclosure signals', () => {
    it('matches "feel free to mention AI"', () => {
      const result = scanAIDisclosureRequirement('Feel free to mention AI tools you used in the PR description.');
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'invited')).toBe(true);
    });

    it('matches "you are welcome to disclose AI"', () => {
      const result = scanAIDisclosureRequirement(
        'You are welcome to disclose AI assistance, though it is not required.',
      );
      expect(result.matched).toBe(true);
      expect(result.matches.some((m) => m.category === 'invited')).toBe(true);
    });
  });

  describe('false-positive resistance', () => {
    it('does not match anti-AI policy as disclosure', () => {
      // The text bans AI; it should not also register as inviting AI disclosure.
      const result = scanAIDisclosureRequirement('We do not accept AI-generated code.');
      expect(result.matched).toBe(false);
    });

    it('does not match incidental "AI" mentions without a disclosure verb', () => {
      const result = scanAIDisclosureRequirement(
        'Our team uses AI tools internally. The release process is documented in RELEASING.md.',
      );
      expect(result.matched).toBe(false);
    });

    it('does not match a feature description with "credit" in unrelated context', () => {
      // "credit" appears, but not paired with an AI-tool noun.
      const result = scanAIDisclosureRequirement('See the CREDITS file for our list of contributors.');
      expect(result.matched).toBe(false);
    });

    it('does not link a first sentence to the last one', () => {
      const result = scanAIDisclosureRequirement('It must be disclosed. Run the tests. We use AI to label issues.');
      expect(result.matches).toEqual([]);
    });

    it('does not match "we use AI to label issues" (workflow description, not policy)', () => {
      const result = scanAIDisclosureRequirement('Our triage bot uses AI to label issues automatically.');
      expect(result.matched).toBe(false);
    });
  });

  describe('input validation', () => {
    it('throws on non-string input rather than silently returning matched=false', () => {
      // @ts-expect-error — runtime contract check
      expect(() => scanAIDisclosureRequirement(null)).toThrow(TypeError);
      // @ts-expect-error — runtime contract check
      expect(() => scanAIDisclosureRequirement(undefined)).toThrow(TypeError);
    });
  });

  describe('excerpt extraction', () => {
    it('returns the matched phrase and a windowed excerpt', () => {
      const text =
        'Lots of preamble here describing the project. Contributors must disclose AI use in the PR. Then more text follows.';
      const result = scanAIDisclosureRequirement(text);
      expect(result.matched).toBe(true);
      const match = result.matches[0];
      expect(match.excerpt).toContain('disclose');
      expect(match.excerpt.length).toBeLessThan(text.length);
    });
  });
});

describe('findHumanAttestationPolicy (#2101)', () => {
  it.each([
    "AI tools are fine, but the AI doesn't contribute, you do. Keep a human in the loop.",
    'You own every line you submit.',
    'If you use AI, you must personally test and understand the change.',
    'Contributions written with Copilot should be reviewed by you before you open a PR.',
    // #2103: "responsible for" as the ask, a sentence wrapped over two lines, a human named as the checker.
    'If you used an LLM, you are responsible for understanding every line.',
    'If you use AI to write code,\nyou must test it yourself before opening a PR.',
    'All AI-generated code must be reviewed by a human before it is submitted.',
    // A rule that names nobody but speaks of submitting, and the contributor's duty beside the project's.
    'Any AI-generated code must be thoroughly reviewed and tested before submission.',
    'If you use AI, you must test and understand your change, and it will then be reviewed by maintainers.',
    'If you used AI, we also need to see that you tested it yourself.',
    'If you use AI, maintainers should review it more closely, and you must test it yourself.',
    'AI-generated code must be reviewed by a human first.',
    'If you use AI to write code,\r\nyou must test it yourself before opening a PR.',
    // The contributor's check comes first; a maintainer's review is only mentioned after it.
    'You must self-review any AI output before requesting review by a maintainer.',
    'If you use AI, you must test the code yourself before it is reviewed by maintainers.',
    'AI-generated code must be reviewed by you before maintainers look at it.',
    'Copilot output should be reviewed by yourself and other reviewers.',
  ])('flags %s', (text) => {
    expect(findHumanAttestationPolicy(text)).not.toBeNull();
  });

  it.each([
    'Please test your changes before opening a PR.',
    'We use AI to label issues. You must run the tests.',
    'No AI-generated contributions.',
    '',
    // #2103: a check that is the project's job, and "ai" as a module name.
    'AI-generated PRs should be reviewed carefully by maintainers.',
    'We use AI to triage issues; maintainers should review the labels.',
    'The ai module must be tested with the integration suite.',
    'If you use AI, maintainers should review your PR more carefully.',
    '- We use AI to label issues\n- You must test your change',
    '## Copilot setup\nYou must test your change locally',
    'We use AI to label issues\n\nYou must test your change',
    'Your AI-assisted PR must be reviewed by two maintainers before merge.',
    'If you use AI, you must make sure the tests pass.',
    'If you use AI, you must say so in the PR so reviewers know.',
    'AI-generated code from a human contributor must be reviewed and tested by the maintainers.',
    '**Copilot setup**\nYou must test your change locally.',
    'Notes on AI:\nYou must test your change locally.',
  ])('does not flag %s', (text) => {
    expect(findHumanAttestationPolicy(text)).toBeNull();
  });

  it('points the excerpt at the rule when the sentence is wrapped over two lines, deep in a longer text', () => {
    const filler = 'This project welcomes patches of every size from everyone.\n';
    const rule = 'If you use AI to write code,\nyou must test it yourself before opening a PR.';
    const excerpt = findHumanAttestationPolicy(`${filler.repeat(4)}\n${rule}\n\n${filler.repeat(4)}`) ?? '';
    expect(excerpt).toContain('you must test it yourself');
    expect(excerpt.startsWith('…')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(excerpt.length).toBeLessThan(140);
  });

  it('stays linear on whitespace-only lines and on one long repeating sentence', () => {
    const started = performance.now();
    expect(findHumanAttestationPolicy(`a${'\r\n'.repeat(200_000)}`)).toBeNull();
    expect(findHumanAttestationPolicy(`If you use AI ${'we must test '.repeat(40_000)}`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('returns an excerpt around the match', () => {
    expect(findHumanAttestationPolicy('Intro text. Keep a human in the loop at all times.')).toContain(
      'human in the loop',
    );
  });
});
