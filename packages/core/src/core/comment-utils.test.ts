/**
 * Tests for comment-utils
 */

import { afterEach, describe, it, expect } from 'vitest';
import {
  isBotAuthor,
  isAcknowledgmentComment,
  isHarmlessBotCommandComment,
  isReactionOnlyComment,
  isQuoteReplyTo,
  isStatusNudge,
  proseWithoutCode,
  setBotAccountSource,
} from './comment-utils.js';

describe('proseWithoutCode (#1857)', () => {
  it('drops quote lines, fenced and indented code, and inline code spans, keeping the prose around them', () => {
    const body = [
      '> @alice wrote this',
      'Thanks @bob, see `@carol` below:',
      '```',
      'echo @dave',
      '```',
      '    @erin indented',
      'and `a` or `b` stay out, @frank stays in.',
    ].join('\n');
    const prose = proseWithoutCode(body);
    expect(prose).toContain('@bob');
    expect(prose).toContain('@frank');
    for (const gone of ['@alice', '@carol', '@dave', '@erin', '`']) expect(prose).not.toContain(gone);
  });
});

describe('isBotAuthor', () => {
  it('should detect authors with [bot] suffix', () => {
    expect(isBotAuthor('dependabot[bot]')).toBe(true);
    expect(isBotAuthor('renovate[bot]')).toBe(true);
    expect(isBotAuthor('codecov[bot]')).toBe(true);
    expect(isBotAuthor('some-custom-app[bot]')).toBe(true);
  });

  it('should detect known bot usernames without [bot] suffix', () => {
    expect(isBotAuthor('allcontributors')).toBe(true);
    expect(isBotAuthor('codecov-commenter')).toBe(true);
    expect(isBotAuthor('greenkeeper')).toBe(true);
    expect(isBotAuthor('imgbot')).toBe(true);
    expect(isBotAuthor('netlify')).toBe(true);
    expect(isBotAuthor('renovate')).toBe(true);
    expect(isBotAuthor('snyk-bot')).toBe(true);
    expect(isBotAuthor('sonarcloud')).toBe(true);
    expect(isBotAuthor('stale')).toBe(true);
    expect(isBotAuthor('vercel')).toBe(true);
    expect(isBotAuthor('changeset-bot')).toBe(true);
    expect(isBotAuthor('claassistant')).toBe(true);
  });

  it('should detect user-account bots with a -bot suffix', () => {
    expect(isBotAuthor('miq-bot')).toBe(true);
    expect(isBotAuthor('Some-Org-Bot')).toBe(true);
    expect(isBotAuthor('Dependabot[BOT]')).toBe(true);
    expect(isBotAuthor('k8s-ci-robot')).toBe(true);
    expect(isBotAuthor('Copilot')).toBe(true);
  });

  it('should treat REST user.type Bot as a bot regardless of login', () => {
    expect(isBotAuthor('some-app', 'Bot')).toBe(true);
    expect(isBotAuthor('octocat', 'User')).toBe(false);
  });

  it('should be case-insensitive for known bot usernames', () => {
    expect(isBotAuthor('Renovate')).toBe(true);
    expect(isBotAuthor('NETLIFY')).toBe(true);
    expect(isBotAuthor('ImgBot')).toBe(true);
    expect(isBotAuthor('Vercel')).toBe(true);
  });

  it('should return false for regular usernames', () => {
    expect(isBotAuthor('johndoe')).toBe(false);
    expect(isBotAuthor('octocat')).toBe(false);
    expect(isBotAuthor('some-developer')).toBe(false);
    expect(isBotAuthor('bot-lover')).toBe(false);
  });

  it('should not match partial bot name substrings', () => {
    // "stale" is a known bot, but "staleman" is not
    expect(isBotAuthor('staleman')).toBe(false);
    // "netlify" is known but "netlify-user" is not
    expect(isBotAuthor('netlify-user')).toBe(false);
  });
});

describe('isAcknowledgmentComment', () => {
  it('should detect basic acknowledgment keywords', () => {
    expect(isAcknowledgmentComment('thanks')).toBe(true);
    expect(isAcknowledgmentComment('thank you')).toBe(true);
    expect(isAcknowledgmentComment('LGTM')).toBe(true);
    expect(isAcknowledgmentComment('looks good')).toBe(true);
    expect(isAcknowledgmentComment('noted')).toBe(true);
    expect(isAcknowledgmentComment('got it')).toBe(true);
  });

  it('should detect review/follow-up acknowledgments', () => {
    expect(isAcknowledgmentComment('will review')).toBe(true);
    expect(isAcknowledgmentComment("we'll review")).toBe(true);
    expect(isAcknowledgmentComment("we'll get to this")).toBe(true);
    expect(isAcknowledgmentComment('will look')).toBe(true);
    expect(isAcknowledgmentComment('will check')).toBe(true);
  });

  it('should be case-insensitive', () => {
    expect(isAcknowledgmentComment('Thanks!')).toBe(true);
    expect(isAcknowledgmentComment('LGTM')).toBe(true);
    expect(isAcknowledgmentComment('Looks Good')).toBe(true);
    expect(isAcknowledgmentComment('Will Review')).toBe(true);
  });

  it('should accept short messages made only of acknowledgment phrases', () => {
    expect(isAcknowledgmentComment('Thanks for the fix!')).toBe(true);
    expect(isAcknowledgmentComment('LGTM, ship it')).toBe(true);
    expect(isAcknowledgmentComment('Looks good to me')).toBe(true);
    expect(isAcknowledgmentComment('Thanks @contributor, great work! 🎉')).toBe(true);
    expect(isAcknowledgmentComment('Got it, thanks. I’ll take a look tomorrow.')).toBe(true);
    expect(isAcknowledgmentComment('LGTM and thanks for working on this')).toBe(true);
  });

  it.each([
    '/lgtm\n/approve',
    'LGTM, approved!',
    'LGTM +1',
    'Thanks, merging',
    'Approved',
    '/approve',
    'Merging, thanks!',
  ])('should accept an approval or merge note as an acknowledgment: %s', (comment) => {
    expect(isAcknowledgmentComment(comment)).toBe(true);
  });

  it.each(['LGTM, but please rename x', 'Approved, please squash first', 'Merging once the tests are green'])(
    'should keep a request that carries an approval word: %s',
    (comment) => {
      expect(isAcknowledgmentComment(comment)).toBe(false);
    },
  );

  it.each([
    'Tests fail on Windows as noted above.',
    'Looks good except the lint failures.',
    'Thanks! Could you rename this to foo.',
    'Thanks, the tests are still failing on Windows.',
    'Thanks for the update, tests fail',
    'Thanks in advance',
    'No thanks',
    'Will review once CI is green',
    'Great work',
    'LGTM\n```\nTypeError: x is undefined\n```',
  ])('should reject a comment that says anything else: %s (#2140)', (comment) => {
    expect(isAcknowledgmentComment(comment)).toBe(false);
  });

  it('should reject comments with question marks', () => {
    expect(isAcknowledgmentComment('thanks?')).toBe(false);
    expect(isAcknowledgmentComment('looks good, but can you fix the tests?')).toBe(false);
    expect(isAcknowledgmentComment('will review - when is the deadline?')).toBe(false);
  });

  it('should reject comments longer than 100 characters', () => {
    const longAck = 'thanks ' + 'a'.repeat(100);
    expect(longAck.length).toBeGreaterThan(100);
    expect(isAcknowledgmentComment(longAck)).toBe(false);
  });

  it('should reject empty or falsy input', () => {
    expect(isAcknowledgmentComment('')).toBe(false);
  });

  it('should reject non-acknowledgment comments', () => {
    expect(isAcknowledgmentComment('Please fix the lint errors')).toBe(false);
    expect(isAcknowledgmentComment('This needs a rebase')).toBe(false);
    expect(isAcknowledgmentComment('Can you add tests')).toBe(false);
    expect(isAcknowledgmentComment('I disagree with this approach')).toBe(false);
  });

  it('should reject short requests that also contain an acknowledgment keyword (#1916)', () => {
    expect(isAcknowledgmentComment("Thanks! Please rebase and I'll merge.")).toBe(false);
    expect(isAcknowledgmentComment('Looks good, please squash')).toBe(false);
    expect(isAcknowledgmentComment('Thanks, but this needs tests.')).toBe(false);
    expect(isAcknowledgmentComment('LGTM, just fix the lint failure')).toBe(false);
  });

  it('should keep thanks for an update or a change as acknowledgments (#1916)', () => {
    expect(isAcknowledgmentComment('Thanks for the update!')).toBe(true);
    expect(isAcknowledgmentComment('Thanks for the change!')).toBe(true);
    expect(isAcknowledgmentComment('Thanks, please update the docs')).toBe(false);
    expect(isAcknowledgmentComment('Looks good, but change the default')).toBe(false);
  });

  // One case per request word.
  it.each([
    ['please', 'Thanks, please fix the tests'],
    ['pls', 'Thanks, pls fix the tests'],
    ['but', 'Thanks, but the tests fail'],
    ['however', 'Thanks, however the tests fail'],
    ['just', 'LGTM, just fix the lint failure'],
    ['need', 'Thanks, we need a test for this'],
    ['needs', 'Thanks, this needs a test'],
    ['should', 'Thanks, this should have a test'],
    ['must', 'Thanks, this must have a test'],
    ['rebase', 'Thanks, rebase onto main'],
    ['squash', 'Thanks, squash the commits'],
    ['add', 'Thanks, add a test for this'],
    ['remove', 'Thanks, remove the debug log'],
  ])('should reject an acknowledgment that carries the request word "%s" (#1916)', (_word, comment) => {
    expect(isAcknowledgmentComment(comment)).toBe(false);
  });
});

describe('isReactionOnlyComment (#1862)', () => {
  it('treats "+1", "same here" and "any update" style comments as reactions', () => {
    expect(isReactionOnlyComment('+1')).toBe(true);
    expect(isReactionOnlyComment('+1!')).toBe(true);
    expect(isReactionOnlyComment('Same here.')).toBe(true);
    expect(isReactionOnlyComment('me too')).toBe(true);
    expect(isReactionOnlyComment('Any update?')).toBe(true);
    expect(isReactionOnlyComment('bump')).toBe(true);
  });

  it('treats emoji-only, shortcode-only and empty comments as reactions', () => {
    expect(isReactionOnlyComment('👍')).toBe(true);
    expect(isReactionOnlyComment('🎉 🎉')).toBe(true);
    expect(isReactionOnlyComment(':+1: :tada:')).toBe(true);
    expect(isReactionOnlyComment('')).toBe(true);
    expect(isReactionOnlyComment('   \n ')).toBe(true);
    expect(isReactionOnlyComment('+1 👍')).toBe(true);
  });

  it('keeps anything that says more', () => {
    expect(isReactionOnlyComment('Same here on Windows 11 with 3.2.0, the probe below reproduces it')).toBe(false);
    expect(isReactionOnlyComment('Thanks for wanting to work on this! I would rather see a flag.')).toBe(false);
    expect(isReactionOnlyComment('+1, and the fix should also cover the CLI path')).toBe(false);
    expect(isReactionOnlyComment('Any update on the review? Happy to rebase.')).toBe(false);
  });
});

describe('isStatusNudge (#1862)', () => {
  it('recognises bare status requests', () => {
    expect(isStatusNudge('Any update?')).toBe(true);
    expect(isStatusNudge('any updates on this?')).toBe(false);
    expect(isStatusNudge('Any news? 🙏')).toBe(true);
    expect(isStatusNudge('ping')).toBe(true);
  });

  it('does not treat reactions addressed to nobody as nudges', () => {
    expect(isStatusNudge('+1')).toBe(false);
    expect(isStatusNudge('same here')).toBe(false);
    expect(isStatusNudge('bump')).toBe(false);
    expect(isStatusNudge('👍')).toBe(false);
    expect(isStatusNudge('Any update? I would like to help if you are stuck.')).toBe(false);
  });
});

describe('isQuoteReplyTo (#1862)', () => {
  const userComment = 'I can take this one.\nPlan: add a `--dry-run` flag and keep the default behaviour unchanged.';

  it('matches a GitHub "Quote reply" of the comment', () => {
    const reply =
      '> Plan: add a `--dry-run` flag and keep the default behaviour unchanged.\n\nPlease do not; a flag is the wrong shape here.';
    expect(isQuoteReplyTo(reply, userComment)).toBe(true);
  });

  it('matches a nested or whitespace-reflowed quote', () => {
    expect(isQuoteReplyTo('>> I can take   this one.\n\nGreat', userComment)).toBe(true);
    expect(isQuoteReplyTo('  >  i CAN take this one.', userComment)).toBe(true);
  });

  it('ignores quotes of someone else and quotes too short to identify a comment', () => {
    expect(isQuoteReplyTo('> We should close this as wontfix.\n\nAgreed', userComment)).toBe(false);
    expect(isQuoteReplyTo('> I can\n\nyes', userComment)).toBe(false);
    expect(isQuoteReplyTo('I can take this one.', userComment)).toBe(false);
  });

  it('needs at least 20 quoted characters: "> LGTM" style quotes identify nobody', () => {
    const source = 'LGTM, ship it.\nThe locale segment is missing from the cache key here.';
    expect(isQuoteReplyTo('> LGTM, ship it.\n\nthanks', source)).toBe(false);
    expect(isQuoteReplyTo('> locale segment is\n\nyes', source)).toBe(false);
    expect(isQuoteReplyTo('> The locale segment is missing from the cache key here.\n\nConfirmed', source)).toBe(true);
  });

  it('does not match a quote of text the user had themselves quoted (quote of a quote)', () => {
    const maintainerLine = 'We should migrate the cache key format before 4.0 ships.';
    const userComment = `> ${maintainerLine}\n\nHappy to take the migration if nobody has started.`;
    const thirdParty = `> ${maintainerLine}\n\nIs that still the plan for 4.0?`;
    expect(isQuoteReplyTo(thirdParty, userComment)).toBe(false);
    // A quote of the user's own prose in the same comment still matches.
    expect(isQuoteReplyTo('> Happy to take the migration if nobody has started.\n\nGo ahead', userComment)).toBe(true);
  });

  it('does not match a pasted error line the user had in a code block', () => {
    const errorLine = 'TypeError: Cannot read properties of undefined (reading "locale")';
    const fenced = `Seeing this on 3.2.0:\n\n\`\`\`\n${errorLine}\n    at render (app.js:12)\n\`\`\`\n\nThe cache key is missing the locale segment.`;
    const indented = `Seeing this on 3.2.0:\n\n    ${errorLine}\n    at render (app.js:12)\n\nThe cache key is missing the locale segment.`;
    const tildeFenced = `Seeing this on 3.2.0:\n\n~~~text\n${errorLine}\n~~~\n\nThe cache key is missing the locale segment.`;
    for (const source of [fenced, indented, tildeFenced]) {
      expect(isQuoteReplyTo(`> ${errorLine}\n\nSame trace here on Windows`, source)).toBe(false);
      expect(isQuoteReplyTo('> The cache key is missing the locale segment.\n\nConfirmed', source)).toBe(true);
    }
  });

  it('never matches a short or empty source comment', () => {
    expect(isQuoteReplyTo('> +1\n\nsame', '+1')).toBe(false);
    expect(isQuoteReplyTo('> anything here at all', '')).toBe(false);
    // Prose that is only a quote leaves nothing of the user's own to match.
    expect(
      isQuoteReplyTo('> We should migrate the cache key format.\n\nok', '> We should migrate the cache key format.'),
    ).toBe(false);
  });
});

describe('isBotAuthor: automation accounts without "-bot" (#2192)', () => {
  afterEach(() => {
    setBotAccountSource(() => []);
  });

  it.each([
    'rust-log-analyzer',
    'ElasticMachine',
    'SparkQA',
    'bors',
    'kibanamachine',
    'rust-timer',
    'rustbot',
    'craterbot',
    'rust-rfcbot',
    'pytorchbot',
    'PyTorchMergeBot',
    'pytorchupdatebot',
    'gopherbot',
    'googlebot',
    'llvmbot',
    'ansibot',
    'ansibullbot',
    'hashibot',
    'terraformbot',
    'grafanabot',
    'opentelemetrybot',
    'muibot',
    'prombot',
    'fossabot',
    'fluttergithubbot',
    'denobot',
    'brewtestbot',
    'golangcibot',
    'stylecibot',
    'azclibot',
    'imgbot',
    'lektribot',
  ])('%s is a bot', (login) => {
    expect(isBotAuthor(login)).toBe(true);
  });

  // GitHub reports these maintainers as type User with a COLLABORATOR
  // association, the same as a user-account bot, so only the name can tell
  // them apart: a login that merely ends in "bot" is a person.
  it.each([
    'paleolimbot',
    'julien-lebot',
    'psobot',
    'olgabot',
    'fronzbot',
    'dawsbot',
    'ninjarobot',
    'thibautsabot',
    'stefanchrobot',
    'bobot',
    'jtalbot',
    'Sam-Abbot',
    'cabot',
    'jchabot',
    'pbarbot',
    'botond',
    'elastic',
  ])('%s is a person', (login) => {
    expect(isBotAuthor(login)).toBe(false);
  });

  it('adds the configured accounts, read on every call, whatever their case', () => {
    let accounts = ['Acme-Builds', 'acmetalbot'];
    setBotAccountSource(() => accounts);
    expect(isBotAuthor('acme-builds')).toBe(true);
    expect(isBotAuthor('ACMETALBOT')).toBe(true);
    expect(isBotAuthor('acme')).toBe(false);
    accounts = [];
    expect(isBotAuthor('acme-builds')).toBe(false);
  });
});

describe('isHarmlessBotCommandComment (#2195)', () => {
  it.each([
    '/ok-to-test',
    '  /retest  ',
    '/OK-to-Test',
    '/ok-to-test\r\n\r\n/kind bug',
    '/assign @alice @bob-smith',
    '/assign-from @alice',
    '/test pull-e2e-gce unit_2',
    '/retest-required',
    '/ci',
    '/rerun',
    '/workflow-approve',
    '/cc @alice',
    '/lgtm',
    '/approve',
    '/triage accepted',
    '/sig node',
    '/area api',
    '/priority important-soon',
    '/label tide/merge-method-squash',
    '/milestone v1.30',
    '/easycla',
    '/remove-kind bug',
    '/remove-label needs-rebase',
    '/remove-label do-not-merge/hold',
    '/hold cancel',
    '/lgtm\n/approve',
    '/label kind/bug',
    '/priority backlog',
  ])('%j asks the contributor nothing', (body) => {
    expect(isHarmlessBotCommandComment(body)).toBe(true);
  });

  // Any command outside the harmless list may be a request to the contributor
  // ("/hold", "/needs-rebase") or a verdict ("/close", "/reject"), so it shows.
  it.each([
    '/hold',
    '/wait',
    '/close',
    '/reject',
    '/needs-rebase',
    '/hold needs-tests',
    '/request-changes missing-tests',
    '/cherry-pick release-1.2',
    '/ok-to-test\n/hold',
    '/hold\n/ok-to-test',
    '/lgtm\n/needs-rebase',
    '/hold cancel-later',
    '/hold cancel please',
    // A label or verdict change that asks the author for something, or takes an approval back.
    '/label needs-rebase',
    '/label do-not-merge/hold',
    '/label Do-Not-Merge/work-in-progress',
    '/triage needs-information',
    '/priority awaiting-more-evidence',
    '/kind wip',
    '/lgtm cancel',
    '/approve cancel',
    '/remove-lgtm',
    '/remove-approve',
    '',
    'Please rebase',
    '/ok-to-test\nPlease add a test',
    '/hold until you add tests',
    "/hold don't merge-yet",
    '/assign me?',
    '/src/index.ts is missing a test',
    '/usr/bin/env',
    '> /ok-to-test',
  ])('%j may need an answer', (body) => {
    expect(isHarmlessBotCommandComment(body)).toBe(false);
  });
});
