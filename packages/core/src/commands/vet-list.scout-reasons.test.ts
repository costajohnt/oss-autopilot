/**
 * The vet-list fallback reads scout's free-text skip reasons (#2141). This
 * pins every reason @oss-scout/core 1.14 can emit (`deriveRecommendation` and
 * its caller in scout's issue-vetting module) to the status it must give.
 */

import { describe, it, expect } from 'vitest';
import type { VetOutput } from '../formatters/json.js';
import { classifyListStatus } from './vet-list.js';

function skipped(...reasonsToSkip: string[]): VetOutput {
  return {
    issue: { repo: 'o/r', number: 1, title: 'T', url: 'https://github.com/o/r/issues/1', labels: [] },
    recommendation: 'skip',
    reasonsToApprove: [],
    reasonsToSkip,
    projectHealth: {},
    vettingResult: {},
    grade: { score: 7, reason: 'test fixture' },
  };
}

describe('classifyListStatus on the reasons scout emits (#2141)', () => {
  it.each([
    ['Issue is closed', 'closed'],
    ['You already have a PR in flight', 'own_open_pr'],
    ['Linked PR already merged', 'has_pr'],
    ['Linked PR closed without merge', 'has_pr'],
    ['Has existing PR', 'has_pr'],
    ['Already claimed', 'claimed'],
    ['Open PR #7, #9 mentions this issue', 'at_risk'],
    ['Inactive project', 'still_available'],
    ['Unclear requirements', 'still_available'],
    ['Repo has no recent merged PRs', 'still_available'],
    ['Filed by a bot account', 'still_available'],
    ['Reporter offered to send the fix', 'still_available'],
    ['Author login looks like a bot', 'still_available'],
    ['AI contribution policy in CONTRIBUTING.md', 'still_available'],
  ])('maps %j to %s', (reason, status) => {
    expect(classifyListStatus(skipped(reason))).toBe(status);
  });

  it('reports a closed issue as closed whatever else applies, and the own PR before a claim', () => {
    expect(classifyListStatus(skipped('Linked PR already merged', 'Issue is closed'))).toBe('closed');
    expect(classifyListStatus(skipped('You already have a PR in flight', 'Already claimed'))).toBe('own_open_pr');
  });

  it('prefers the enum over the text when scout sends one', () => {
    expect(classifyListStatus(skipped('Issue is closed'), 'claimed')).toBe('claimed');
  });
});
