/**
 * collectActionableIssues: a maintainer asking whether a person checked the
 * change sorts first (#2101). Kept out of daily-logic.test.ts, which sits at
 * the file-size lint ceiling.
 */

import { describe, it, expect } from 'vitest';
import { collectActionableIssues } from './daily-logic.js';
import { makeFetchedPR } from './test-utils.js';

describe('collectActionableIssues human_verification_requested (#2101)', () => {
  it('puts a needs_response PR asking for human verification ahead of other needs_response PRs', () => {
    const ask = { status: 'needs_addressing', actionReason: 'needs_response' } as const;
    const prs = [
      makeFetchedPR({ ...ask, number: 1 }),
      makeFetchedPR({ ...ask, number: 2, maintainerActionHints: ['human_verification_requested'] }),
      makeFetchedPR({ status: 'needs_addressing', actionReason: 'needs_changes', number: 3 }),
    ];

    expect(collectActionableIssues(prs).map((i) => i.pr.number)).toEqual([2, 1, 3]);
  });

  it('does not lift a needs_changes PR above needs_response', () => {
    const prs = [
      makeFetchedPR({ status: 'needs_addressing', actionReason: 'needs_response', number: 1 }),
      makeFetchedPR({
        status: 'needs_addressing',
        actionReason: 'needs_changes',
        number: 2,
        maintainerActionHints: ['human_verification_requested'],
      }),
    ];

    expect(collectActionableIssues(prs).map((i) => i.pr.number)).toEqual([1, 2]);
  });
});
