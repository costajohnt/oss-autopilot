/** The human_verification_requested hint (#2101): questions asking whether a person checked the change. */
import { describe, it, expect } from 'vitest';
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
  ])('stays quiet on %j', (comment) => {
    expect(hints(comment)).not.toContain('human_verification_requested');
  });

  it('ignores a question that sits in a quote or a code block', () => {
    expect(hasHumanCheckQuestion('> Did you test it manually?\n\nI did, see below.')).toBe(false);
    expect(hasHumanCheckQuestion('```\nDid you run it yourself?\n```')).toBe(false);
  });
});
