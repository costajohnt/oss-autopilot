/** The human_verification_requested hint (#2101): questions asking whether a person checked the change. */
import { describe, it, expect } from 'vitest';
import { HUMAN_CHECK_HELD_OUT, HUMAN_CHECK_TUNED, type LabeledComment } from './__fixtures__/human-check-comments.js';
import { hasHumanCheckQuestion, extractMaintainerActionHints } from './maintainer-analysis.js';

const hints = (comment: string) => extractMaintainerActionHints(comment, 'approved');

describe('human_verification_requested (#2101)', () => {
  it.each([
    'Did you manually check these in storybook or docs?',
    'Has anyone actually clicked through this in the UI?',
    'Did you look at the rendered page?',
    'Were you able to reproduce the original bug and confirm it is fixed?',
    'Have you used this yourself on a real project?',
    'Did a human review this before you opened the PR?',
    'Is this tested in a real browser or only in jsdom?',
    'Can you confirm this works on Windows?',
    'Do you understand what this change does?',
    'Was this tested?',
    'Did you open the story and see the new variant render?',
    'Have you actually tried this?',
    'Did you run it yourself?',
    'Was this tested by hand?',
    'Did someone do a manual test of the new flag?',
    // #2103: a tool word as a contrast, requests without a question mark, a negation after the ask, abbreviations.
    'Did you test this manually or just rely on CI?',
    'Please verify this in Storybook before I merge.',
    "Can you confirm this doesn't break the dark theme in Storybook?",
    'Has anybody on your side actually run this against a real Postgres instance?',
    'Did you try the build locally and click through the new page?',
    'Have you personally verified the migration on a copy of real data?',
    'Did you test this on an actual iPhone, e.g. Safari on iOS 17?',
    // The change as the object, in the forms the matcher before #2103 accepted.
    'Did you test these changes?',
    'Did you test that?',
    'Have you tried this commit?',
    // A lead-in before the ask, and the verb and its object on either side of a colon.
    'One request: open the Storybook story and click each variant yourself.',
    'Can you check one thing: does the modal render correctly on mobile?',
    'I checked the code, but please verify this in Safari yourself.',
    'Before merge:\n1) squash\n2) confirm you played through level 3 with a gamepad',
    'Please check, e.g. in Safari, that the header stays put.',
    // A tool named after the contrast is not the topic.
    'Did you open the page in a real browser rather than rely on the unit tests?',
    'Did you look at it in Safari, or only run the tests?',
    // A negation that is not on the check.
    "Can you confirm you don't see the flicker in Safari?",
    // Understanding and authorship.
    'Did you fully understand the code you submitted?',
    'Walk me through the retry loop.',
    'Did you write this yourself?',
    'Has this been verified?',
    "Did you reproduce it first and confirm it's gone now?",
    // By hand outweighs a word that only names what is being tested.
    'Did you manually test the failure case?',
    'Did you manually test the new schema migration?',
  ])('fires on %j', (comment) => {
    expect(hints(comment)).toContain('human_verification_requested');
  });

  it.each([
    // Tool questions and other work.
    'Did you run `pnpm lint`? CI is complaining about formatting.',
    'Have you tried rebasing on main?',
    'Did you check the CI logs?',
    'Have you run the benchmarks?',
    'Did you verify the generated types with tsc?',
    'Did you try the approach I suggested?',
    'Did you check whether `foo` is null here?',
    'Did you see my earlier comment?',
    // #2103: references, code questions, another way to run it, an automated suite.
    'Did you check this against the spec in RFC 9110?',
    'Did you see that the render function is now called twice?',
    'Have you checked the page size limit in the API?',
    'Did you try it with the `--strict` flag?',
    'Did you understand my point about the error type?',
    'Could you run the e2e suite locally?',
    'Did you run it through the formatter?',
    // Statements, negations and quotes: not a question to the contributor.
    "Please don't manually edit CHANGELOG.md, it's generated.",
    'You can manually trigger the workflow from the Actions tab.',
    'No need to test this manually, the snapshot covers it.',
    'I tested this manually on my machine and it works, thanks!',
    '> I verified it manually',
    'LGTM. I checked it in the browser and it renders fine.',
    'This must be done by hand-written SQL.',
    'See the manual for the config format.',
    'Please mention this in the docs.',
    'Thanks, looks good!',
    'I tested this manually in Safari, please merge when you can.',
    "Please don't test this manually, the snapshot covers it.",
    // The maintainer's own plan, and a bug described with "if you".
    'Let me test it in Safari first, please hold off merging.',
    "Thanks! I'll test this locally tomorrow, please don't merge yet.",
    "I'll check this locally, let me know if you object.",
    'If you open the settings page in Firefox the dropdown is cut off.',
    "If you run the app locally you'll see the crash on main.",
    "We've checked this by hand already, please just fix the typo.",
    'I already tested this manually, please merge when ready.',
    'I opened it in Firefox by hand, please rebase when you can.',
    // The check, or doing it by hand, is negated.
    "Please don't bother to test this by hand.",
    'Please do not verify this by hand, the bot does it.',
    'There is no need to test it yourself, please just fix the typo.',
    "Please don't manually open every page in the browser.",
    'Please look at the existing story for how we do this.',
    // "that" without a check verb before it: a code change is asked for, not a look.
    'Please use the shared Modal component so that styling stays consistent.',
    'Please open an issue for the dropdown so that we can track it.',
    'Please use the modal that we already have.',
    'Please make sure that the dropdown uses the theme tokens.',
    'Please look at how the sidebar component handles focus and do the same here.',
    'Please see if the modal helper in utils already covers this.',
    // A tool named before the contrast is the topic; so is a command.
    'Could you run the full suite locally rather than only the unit tests?',
    'Could you run `make check` locally?',
    'Do you know why this test is flaky on CI?',
    // A place to look without anything to look for, and objects that are not the change.
    'Please open a ticket for the Windows crash.',
    'Please check the Storybook docs if you have questions.',
    'Did you try this instead?',
    'Did you check this handles null?',
    'Did you check the actual value it returns?',
  ])('stays quiet on %j', (comment) => {
    expect(hints(comment)).not.toContain('human_verification_requested');
  });

  it('stays linear on a long sentence that keeps restarting a pattern', () => {
    const started = performance.now();
    expect(hasHumanCheckQuestion(`${'reproduce '.repeat(6500)}?`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('ignores a question that sits in a quote or a code block', () => {
    expect(hasHumanCheckQuestion('> Did you test it manually?\n\nI did, see below.')).toBe(false);
    expect(hasHumanCheckQuestion('```\nDid you run it yourself?\n```')).toBe(false);
  });
});

/** The first 44 characters of each tuned-set ask the matcher misses, in fixture order. */
const KNOWN_TUNED_MISSES = [
  // A screen recording on a physical phone (demo_requested does fire), and a check with no person or place named.
  'Please attach a short screen recording of th',
  'Quick sanity question: after your change, di',
];
/** The held-out score when last measured: tighten these when the matcher improves, never loosen them to pass. */
const HELD_OUT_MISSED_MAX = 27;
const HELD_OUT_FALSE_FIRES_MAX = 1;

/** The comments the matcher gets wrong, by kind. */
function misjudged(comments: readonly LabeledComment[]): { missed: string[]; falseFires: string[] } {
  const wrong = comments.filter(([asks, text]) => hasHumanCheckQuestion(text) !== asks);
  return {
    missed: wrong.filter(([asks]) => asks).map(([, text]) => text),
    falseFires: wrong.filter(([asks]) => !asks).map(([, text]) => text),
  };
}

describe('labeled comment sets (#2103)', () => {
  // The misses listed are known gaps, not targets. When the matcher starts to find one, delete its line here.
  it('gets the tuned sets right, apart from the asks it is known to miss', () => {
    const { missed, falseFires } = misjudged(HUMAN_CHECK_TUNED);
    expect(falseFires).toEqual([]);
    expect(missed.map((text) => text.slice(0, 44))).toEqual(KNOWN_TUNED_MISSES);
  });

  // Counts only, so a failure here does not show which comments to tune on. See the fixture's header.
  // The matcher before #2103 found 6 of these 48 asks, with 1 false fire.
  it('keeps its score on the held-out set of 48 asks and 37 other comments', () => {
    expect(HUMAN_CHECK_HELD_OUT.filter(([asks]) => asks)).toHaveLength(48);
    expect(HUMAN_CHECK_HELD_OUT).toHaveLength(85);
    const { missed, falseFires } = misjudged(HUMAN_CHECK_HELD_OUT);
    expect(missed.length).toBeLessThanOrEqual(HELD_OUT_MISSED_MAX);
    expect(falseFires.length).toBeLessThanOrEqual(HELD_OUT_FALSE_FIRES_MAX);
  });
});
