/**
 * Tests for domain functions extracted to src/core/daily-logic.ts
 *
 * These tests verify the pure/near-pure domain functions directly from the core
 * module, complementing the existing tests in src/commands/daily.test.ts (which
 * import via the re-exports in daily.ts).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  assessCapacity,
  collectActionableIssues,
  toShelvedPRRef,
  computeRepoSignals,
  computeLedgerRepoSignals,
  groupPRsByRepo,
  computeActionMenu,
  applyStatusOverrides,
  latestActivityAt,
  firstMaintainerResponseFromDigest,
  lastReviewStateFromDigest,
  CRITICAL_STATUSES,
  STALE_STATUSES,
} from './daily-logic.js';
import { formatActionHint, formatBriefSummary, formatSummary } from '../commands/daily-render.js';
import { summarizeAttentionBuckets } from './pr-attention.js';
import { MAINTAINER_RESPONSE_RULE } from './review-analysis.js';
import type { FetchedPR, MaintainerActionHint, AgentState, CommentedIssue } from './types.js';
import {
  makeFetchedPR,
  makeDailyDigest,
  makeCapacityAssessment as makeCapacity,
  makeAgentState,
} from './test-utils.js';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

function makePR(overrides: Partial<FetchedPR> & { repo: string }): FetchedPR {
  return makeFetchedPR({ daysSinceActivity: 5, ...overrides });
}

function makeDigest(overrides: Parameters<typeof makeDailyDigest>[0] = {}) {
  return makeDailyDigest({
    summary: { totalActivePRs: 3, totalNeedingAttention: 1, totalMergedAllTime: 10, mergeRate: 80 },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

describe('CRITICAL_STATUSES', () => {
  it('should contain exactly the one critical status', () => {
    expect(CRITICAL_STATUSES.has('needs_addressing')).toBe(true);
    expect(CRITICAL_STATUSES.size).toBe(1);
  });

  it('should not contain non-critical statuses', () => {
    expect(CRITICAL_STATUSES.has('waiting_on_maintainer')).toBe(false);
  });
});

describe('STALE_STATUSES', () => {
  it('should contain dormant and approaching_dormant', () => {
    expect(STALE_STATUSES.has('dormant')).toBe(true);
    expect(STALE_STATUSES.has('approaching_dormant')).toBe(true);
    expect(STALE_STATUSES.size).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// assessCapacity
// ---------------------------------------------------------------------------

describe('assessCapacity', () => {
  it('should report capacity when under limit with no critical issues', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'waiting_on_maintainer' })];
    const result = assessCapacity(prs, 10, 0);

    expect(result.hasCapacity).toBe(true);
    expect(result.activePRCount).toBe(1);
    expect(result.maxActivePRs).toBe(10);
    expect(result.criticalIssueCount).toBe(0);
    expect(result.reason).toContain('You have capacity');
  });

  it('should report no capacity when at PR limit', () => {
    const prs = Array.from({ length: 5 }, (_, i) =>
      makePR({ repo: 'owner/repo', number: i + 1, status: 'waiting_on_maintainer' }),
    );
    const result = assessCapacity(prs, 5, 0);

    expect(result.hasCapacity).toBe(false);
    expect(result.reason).toContain('at PR limit');
  });

  it('treats maxActivePRs of 0 as no limit', () => {
    const prs = Array.from({ length: 40 }, (_, i) =>
      makePR({ repo: 'owner/repo', number: i + 1, status: 'waiting_on_maintainer' }),
    );
    const result = assessCapacity(prs, 0, 3);

    expect(result.hasCapacity).toBe(true);
    expect(result.reason).toBe('You have capacity: 40 active PRs (no limit) + 3 shelved, no critical issues');
  });

  it('should report no capacity when critical issues exist', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'needs_addressing', actionReason: 'needs_response' })];
    const result = assessCapacity(prs, 10, 0);

    expect(result.hasCapacity).toBe(false);
    expect(result.criticalIssueCount).toBe(1);
    expect(result.reason).toContain('critical issue');
  });

  it('should report no capacity when both at limit and critical issues exist', () => {
    const prs = Array.from({ length: 5 }, (_, i) =>
      makePR({
        repo: 'owner/repo',
        number: i + 1,
        ...(i === 0
          ? { status: 'needs_addressing' as const, actionReason: 'needs_response' as const }
          : { status: 'waiting_on_maintainer' as const }),
      }),
    );
    const result = assessCapacity(prs, 5, 0);

    expect(result.hasCapacity).toBe(false);
    expect(result.reason).toContain('at PR limit');
    expect(result.reason).toContain('critical issue');
  });

  it('should count needs_addressing as the critical status', () => {
    const prs = [
      makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing', actionReason: 'needs_response' }),
      makePR({ repo: 'owner/repo', number: 2, status: 'needs_addressing', actionReason: 'needs_changes' }),
      makePR({ repo: 'owner/repo', number: 3, status: 'needs_addressing', actionReason: 'failing_ci' }),
      makePR({ repo: 'owner/repo', number: 4, status: 'needs_addressing', actionReason: 'merge_conflict' }),
    ];
    const result = assessCapacity(prs, 10, 0);

    expect(result.criticalIssueCount).toBe(4);
  });

  it('should include shelved PR count in reason when present', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'waiting_on_maintainer' })];
    const result = assessCapacity(prs, 10, 3);

    expect(result.shelvedPRCount).toBe(3);
    expect(result.reason).toContain('3 shelved');
  });

  it('should not mention shelved when count is zero', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'waiting_on_maintainer' })];
    const result = assessCapacity(prs, 10, 0);

    expect(result.reason).not.toContain('shelved');
  });

  it('should handle empty PR list', () => {
    const result = assessCapacity([], 10, 0);

    expect(result.hasCapacity).toBe(true);
    expect(result.activePRCount).toBe(0);
    expect(result.criticalIssueCount).toBe(0);
  });

  it('should use singular "issue" for exactly 1 critical issue', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'needs_addressing', actionReason: 'failing_ci' })];
    const result = assessCapacity(prs, 10, 0);

    expect(result.reason).toContain('1 critical issue need');
    expect(result.reason).not.toContain('1 critical issues');
  });

  it('should use plural "issues" for multiple critical issues', () => {
    const prs = [
      makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing', actionReason: 'failing_ci' }),
      makePR({ repo: 'owner/repo', number: 2, status: 'needs_addressing', actionReason: 'needs_response' }),
    ];
    const result = assessCapacity(prs, 10, 0);

    expect(result.reason).toContain('2 critical issues need');
  });
});

// ---------------------------------------------------------------------------
// collectActionableIssues
// ---------------------------------------------------------------------------

describe('collectActionableIssues', () => {
  it('covers every needs_addressing PR — count matches the needs_attention bucket by construction (#1352)', () => {
    const prs = [
      makePR({ repo: 'o/r', number: 1, status: 'needs_addressing', actionReason: 'needs_changes' }),
      // Unmapped reason (not in reasonOrder) must still produce an entry, sorted last.
      makePR({ repo: 'o/r', number: 2, status: 'needs_addressing', actionReason: 'needs_rebase' }),
      // Missing actionReason (e.g. a hand-rolled override payload) falls back to needs_response.
      makePR({ repo: 'o/r', number: 3, status: 'needs_addressing', actionReason: undefined }),
      makePR({ repo: 'o/r', number: 4, status: 'waiting_on_maintainer' }),
    ];

    const result = collectActionableIssues(prs);

    expect(result).toHaveLength(3);
    // Known reasons sort by priority; unmapped/missing reasons sort last in stable order.
    expect(result.map((i) => i.pr.number)).toEqual([1, 2, 3]);
    expect(result[1].label).toBe('[needs_rebase]');
    expect(result[2].label).toBe('[Needs Response]'); // missing reason falls back
    expect(result).toHaveLength(summarizeAttentionBuckets(prs).needsAttention);
  });

  it('should return empty array for empty PR list', () => {
    const result = collectActionableIssues([]);
    expect(result).toEqual([]);
  });

  it('should return empty array when no PRs need addressing', () => {
    const prs = [
      makePR({ repo: 'owner/repo', number: 1, status: 'waiting_on_maintainer' }),
      makePR({ repo: 'owner/repo', number: 2, status: 'waiting_on_maintainer' }),
    ];
    const result = collectActionableIssues(prs);
    expect(result).toHaveLength(0);
  });

  it('should collect needs_response issues', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'needs_addressing', actionReason: 'needs_response' })];
    const result = collectActionableIssues(prs);

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('needs_response');
    expect(result[0].label).toBe('[Needs Response]');
  });

  it('should collect needs_changes issues', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'needs_addressing', actionReason: 'needs_changes' })];
    const result = collectActionableIssues(prs);

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('needs_changes');
  });

  it('should collect ci_failing issues', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'needs_addressing',
        actionReason: 'failing_ci',
        failingCheckNames: ['lint', 'build'],
      }),
    ];
    const result = collectActionableIssues(prs);

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('ci_failing');
    expect(result[0].label).toContain('lint');
    expect(result[0].label).toContain('build');
  });

  it('should collect merge_conflict issues', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'needs_addressing', actionReason: 'merge_conflict' })];
    const result = collectActionableIssues(prs);

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('merge_conflict');
  });

  it('should collect incomplete_checklist issues with stats', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'needs_addressing',
        actionReason: 'incomplete_checklist',
        checklistStats: { checked: 2, total: 5 },
      }),
    ];
    const result = collectActionableIssues(prs);

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('incomplete_checklist');
    expect(result[0].label).toContain('2/5');
  });

  it('should order issues by priority: response > changes > ci > conflict > checklist', () => {
    const prs = [
      makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing', actionReason: 'incomplete_checklist' }),
      makePR({ repo: 'owner/repo', number: 2, status: 'needs_addressing', actionReason: 'needs_response' }),
      makePR({ repo: 'owner/repo', number: 3, status: 'needs_addressing', actionReason: 'merge_conflict' }),
      makePR({ repo: 'owner/repo', number: 4, status: 'needs_addressing', actionReason: 'failing_ci' }),
      makePR({ repo: 'owner/repo', number: 5, status: 'needs_addressing', actionReason: 'needs_changes' }),
    ];
    const result = collectActionableIssues(prs);

    expect(result.map((i) => i.type)).toEqual([
      'needs_response',
      'needs_changes',
      'ci_failing',
      'merge_conflict',
      'incomplete_checklist',
    ]);
  });

  it('should mark PR as new contribution when created after last digest', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'needs_addressing',
        actionReason: 'needs_response',
        createdAt: '2026-03-05T00:00:00Z',
      }),
    ];
    const result = collectActionableIssues(prs, '2026-03-01T00:00:00Z');

    expect(result[0].isNewContribution).toBe(true);
  });

  it('should not mark PR as new contribution when created before last digest', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'needs_addressing',
        actionReason: 'needs_response',
        createdAt: '2026-02-15T00:00:00Z',
      }),
    ];
    const result = collectActionableIssues(prs, '2026-03-01T00:00:00Z');

    expect(result[0].isNewContribution).toBe(false);
  });

  it('should not mark PR as new when created at exactly last digest time', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'needs_addressing',
        actionReason: 'needs_response',
        createdAt: '2026-03-01T00:00:00Z',
      }),
    ];
    const result = collectActionableIssues(prs, '2026-03-01T00:00:00Z');

    expect(result[0].isNewContribution).toBe(false);
  });

  it('should mark all PRs as new contribution on first run (no last digest)', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'needs_addressing',
        actionReason: 'needs_response',
        createdAt: '2026-02-15T00:00:00Z',
      }),
    ];
    const result = collectActionableIssues(prs, undefined);

    expect(result[0].isNewContribution).toBe(true);
  });

  it('should assume new contribution when createdAt is invalid', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'needs_addressing',
        actionReason: 'needs_response',
        createdAt: 'invalid-date',
      }),
    ];
    const result = collectActionableIssues(prs, '2026-03-01T00:00:00Z');

    expect(result[0].isNewContribution).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// formatActionHint
// ---------------------------------------------------------------------------

describe('formatActionHint', () => {
  const cases: [MaintainerActionHint, string][] = [
    ['demo_requested', 'demo/screenshot requested'],
    ['tests_requested', 'tests requested'],
    ['changes_requested', 'code changes requested'],
    ['docs_requested', 'documentation requested'],
    ['rebase_requested', 'rebase requested'],
    ['human_verification_requested', 'human verification requested'],
  ];

  for (const [hint, expected] of cases) {
    it(`should format "${hint}" as "${expected}"`, () => {
      expect(formatActionHint(hint)).toBe(expected);
    });
  }
});

// ---------------------------------------------------------------------------
// formatBriefSummary
// ---------------------------------------------------------------------------

describe('formatBriefSummary', () => {
  it('should include active PR count', () => {
    const digest = makeDigest({
      summary: { totalActivePRs: 5, totalNeedingAttention: 0, totalMergedAllTime: 0, mergeRate: 0 },
    });
    const result = formatBriefSummary(digest, 0);
    expect(result).toContain('5 Active PRs');
  });

  it('should say "all on track" when no issues', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 0);
    expect(result).toContain('all on track');
  });

  it('should show issue count with singular "needs"', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 1);
    expect(result).toContain('1 needs attention');
  });

  it('should show issue count with plural "need"', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 3);
    expect(result).toContain('3 need attention');
  });

  it('should include issue reply count when present', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 0, 2);
    expect(result).toContain('2 issue replies');
  });

  it('should use singular reply for count of 1', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 0, 1);
    expect(result).toContain('1 issue reply');
  });

  it('appends stuck CI and dormant follow-up counts when non-zero (#1352)', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 2, 0, { stuckCI: 1, dormantFollowup: 2 });
    expect(result).toContain('2 need attention');
    expect(result).toContain('1 stuck CI');
    expect(result).toContain('2 dormant follow-ups');
  });

  it('uses singular dormant follow-up for count of 1 and omits zero buckets', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 0, 0, { stuckCI: 0, dormantFollowup: 1 });
    expect(result).not.toContain('stuck CI');
    expect(result).toContain('1 dormant follow-up');
    expect(result).toContain('all on track');
  });

  it('should omit issue reply text when count is 0', () => {
    const digest = makeDigest();
    const result = formatBriefSummary(digest, 0, 0);
    expect(result).not.toContain('issue repl');
  });
});

// ---------------------------------------------------------------------------
// formatSummary
// ---------------------------------------------------------------------------

describe('formatSummary', () => {
  it('should include OSS Dashboard header', () => {
    const digest = makeDigest();
    const capacity = makeCapacity();
    const result = formatSummary(digest, capacity);
    expect(result).toContain('## OSS Dashboard');
  });

  it('should include active PR count, merged count, and merge rate', () => {
    const digest = makeDigest({
      summary: { totalActivePRs: 5, totalNeedingAttention: 1, totalMergedAllTime: 20, mergeRate: 90 },
    });
    const capacity = makeCapacity();
    const result = formatSummary(digest, capacity);
    expect(result).toContain('5 Active PRs');
    expect(result).toContain('20 Merged');
    expect(result).toContain('90% Merge Rate');
  });

  it('should include Needs Addressing section when present', () => {
    const pr = makePR({
      repo: 'owner/repo',
      status: 'needs_addressing',
      actionReason: 'failing_ci',
      failingCheckNames: ['test'],
    });
    const digest = makeDigest({ needsAddressingPRs: [pr] });
    const result = formatSummary(digest, makeCapacity());
    expect(result).toContain('Needs Addressing');
  });

  it('should include capacity status', () => {
    const result = formatSummary(makeDigest(), makeCapacity({ hasCapacity: true, activePRCount: 3, maxActivePRs: 10 }));
    expect(result).toContain('Ready for new work');
    expect(result).toContain('3/10 PRs');
  });

  it('should show focus on existing PRs when no capacity', () => {
    const result = formatSummary(makeDigest(), makeCapacity({ hasCapacity: false }));
    expect(result).toContain('Focus on existing PRs');
  });

  it('should include shelved PR count in capacity when present', () => {
    const result = formatSummary(makeDigest(), makeCapacity({ shelvedPRCount: 2 }));
    expect(result).toContain('2 shelved');
  });
});

// ---------------------------------------------------------------------------
// toShelvedPRRef (core module direct import)
// ---------------------------------------------------------------------------

describe('toShelvedPRRef (core)', () => {
  it('should project only display fields', () => {
    const pr = makePR({
      repo: 'owner/repo',
      number: 42,
      title: 'Fix bug',
      daysSinceActivity: 14,
      status: 'waiting_on_maintainer',
      stalenessTier: 'dormant',
    });
    const ref = toShelvedPRRef(pr);

    expect(ref).toEqual({
      number: 42,
      url: 'https://github.com/owner/repo/pull/42',
      title: 'Fix bug',
      repo: 'owner/repo',
      daysSinceActivity: 14,
      status: 'waiting_on_maintainer',
    });
  });

  it('should not include FetchedPR-specific fields', () => {
    const pr = makePR({ repo: 'owner/repo' });
    const ref = toShelvedPRRef(pr) as unknown as Record<string, unknown>;

    expect(ref).not.toHaveProperty('ciStatus');
    expect(ref).not.toHaveProperty('reviewDecision');
    expect(ref).not.toHaveProperty('classifiedChecks');
  });
});

// ---------------------------------------------------------------------------
// computeRepoSignals (core module direct import)
// ---------------------------------------------------------------------------

describe('computeRepoSignals (core)', () => {
  it('should return empty map for empty list', () => {
    expect(computeRepoSignals([]).size).toBe(0);
  });

  it('should mark responsive when maintainer commented on non-stale PR', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'waiting_on_maintainer',
        lastMaintainerComment: { author: 'maint', body: 'LGTM', createdAt: '2026-01-15T00:00:00Z' },
      }),
    ];
    const result = computeRepoSignals(prs);
    expect(result.get('owner/repo')!.isResponsive).toBe(true);
  });

  it('should not mark responsive when PR is dormant', () => {
    const prs = [
      makePR({
        repo: 'owner/repo',
        status: 'waiting_on_maintainer',
        stalenessTier: 'dormant',
        lastMaintainerComment: { author: 'maint', body: 'old', createdAt: '2025-06-01T00:00:00Z' },
      }),
    ];
    const result = computeRepoSignals(prs);
    expect(result.get('owner/repo')!.isResponsive).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// groupPRsByRepo (core module direct import)
// ---------------------------------------------------------------------------

describe('groupPRsByRepo (core)', () => {
  it('should return empty array for no PRs', () => {
    expect(groupPRsByRepo([])).toEqual([]);
  });

  it('should group PRs from the same repo', () => {
    const prs = [makePR({ repo: 'owner/repo', number: 1 }), makePR({ repo: 'owner/repo', number: 2 })];
    const groups = groupPRsByRepo(prs);
    expect(groups).toHaveLength(1);
    expect(groups[0].prs).toHaveLength(2);
  });

  it('should separate PRs from different repos', () => {
    const prs = [makePR({ repo: 'owner/repo-a', number: 1 }), makePR({ repo: 'owner/repo-b', number: 2 })];
    const groups = groupPRsByRepo(prs);
    expect(groups).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// computeActionMenu (core module direct import)
// ---------------------------------------------------------------------------

describe('computeActionMenu (core)', () => {
  it('should use plural phrasing for multiple actionable issues', () => {
    const issues = [
      {
        type: 'ci_failing' as const,
        pr: makePR({ repo: 'owner/repo' }),
        label: '[CI Failing]',
        isNewContribution: false,
      },
      {
        type: 'needs_changes' as const,
        pr: makePR({ repo: 'owner/repo-b' }),
        label: '[Changes Requested]',
        isNewContribution: false,
      },
    ];
    const menu = computeActionMenu(issues, makeCapacity());
    expect(menu.items[0].key).toBe('address_all');
    expect(menu.items[0].label).toBe('Work through all 2 issues (Recommended)');
    expect(menu.items[0].description).toBe('Run maintenance in parallel, then address code changes one at a time');
  });

  it('should use singular phrasing for a single actionable issue', () => {
    const issues = [
      {
        type: 'ci_failing' as const,
        pr: makePR({ repo: 'owner/repo' }),
        label: '[CI Failing]',
        isNewContribution: false,
      },
    ];
    const menu = computeActionMenu(issues, makeCapacity());
    expect(menu.items[0].key).toBe('address_all');
    expect(menu.items[0].label).toBe('Address this issue (Recommended)');
    expect(menu.items[0].description).toBe('Fix the issue blocking your PR');
  });

  it('should always end with done', () => {
    const menu = computeActionMenu([], makeCapacity());
    expect(menu.items.at(-1)?.key).toBe('done');
  });

  it('should always include search', () => {
    const menu = computeActionMenu([], makeCapacity());
    expect(menu.items.find((i) => i.key === 'search')).toBeDefined();
  });

  it('should add capacityWarning to search item when capacity.hasCapacity is false', () => {
    const capacity = makeCapacity({ hasCapacity: false, activePRCount: 5, maxActivePRs: 5 });
    const menu = computeActionMenu([], capacity);
    const searchItem = menu.items.find((i) => i.key === 'search');

    expect(searchItem).toBeDefined();
    expect(searchItem!.capacityWarning).toBe("You're at 5/5 active PRs. Claiming a new issue will exceed your limit.");
  });

  it('never warns about the PR count when maxActivePRs is 0, only about critical issues', () => {
    const capacity = makeCapacity({ hasCapacity: false, activePRCount: 40, maxActivePRs: 0, criticalIssueCount: 2 });
    const menu = computeActionMenu([], capacity);
    const searchItem = menu.items.find((i) => i.key === 'search');

    expect(searchItem!.capacityWarning).toBe(
      'You have 2 critical issue(s) needing attention. Resolve them before claiming new issues.',
    );
  });

  it('should not add capacityWarning to search item when capacity.hasCapacity is true', () => {
    const capacity = makeCapacity({ hasCapacity: true, activePRCount: 2, maxActivePRs: 5 });
    const menu = computeActionMenu([], capacity);
    const searchItem = menu.items.find((i) => i.key === 'search');

    expect(searchItem).toBeDefined();
    expect(searchItem!.capacityWarning).toBeUndefined();
  });

  it('should include follow_up with the stuck-CI count when only stuck_ci is non-zero', () => {
    const menu = computeActionMenu([], makeCapacity(), [], { stuckCI: 2, dormantFollowup: 0 });
    const followUp = menu.items.find((i) => i.key === 'follow_up');

    expect(followUp).toBeDefined();
    expect(followUp!.label).toBe('Follow up on 2 stuck-CI PRs');
  });

  it('should include follow_up with the dormant count when only dormant_followup is non-zero', () => {
    const menu = computeActionMenu([], makeCapacity(), [], { stuckCI: 0, dormantFollowup: 1 });
    const followUp = menu.items.find((i) => i.key === 'follow_up');

    expect(followUp).toBeDefined();
    expect(followUp!.label).toBe('Follow up on 1 dormant PR');
  });

  it('should include follow_up with both counts when both buckets are non-zero', () => {
    const menu = computeActionMenu([], makeCapacity(), [], { stuckCI: 1, dormantFollowup: 2 });
    const followUp = menu.items.find((i) => i.key === 'follow_up');

    expect(followUp).toBeDefined();
    expect(followUp!.label).toBe('Follow up on 1 stuck-CI and 2 dormant PRs');
  });

  it('should include close candidates in follow_up even when no active bucket is non-zero', () => {
    const menu = computeActionMenu([], makeCapacity(), [], { stuckCI: 0, dormantFollowup: 0, closeSuggested: 1 });
    const followUp = menu.items.find((i) => i.key === 'follow_up');

    expect(followUp).toBeDefined();
    expect(followUp!.label).toBe('Follow up on 1 close-candidate PR');
    expect(followUp!.description).toContain('offer to reopen');
  });

  it('should omit follow_up when both buckets are zero', () => {
    const menu = computeActionMenu([], makeCapacity(), [], { stuckCI: 0, dormantFollowup: 0 });
    expect(menu.items.find((i) => i.key === 'follow_up')).toBeUndefined();
    expect(menu.items.map((i) => i.key)).toEqual(['search', 'done']);
  });

  it('should omit follow_up when attention is not provided', () => {
    const menu = computeActionMenu([], makeCapacity());
    expect(menu.items.find((i) => i.key === 'follow_up')).toBeUndefined();
  });

  it('should order follow_up after address_all and issue_replies, before search', () => {
    const issues = [
      {
        type: 'ci_failing' as const,
        pr: makePR({ repo: 'owner/repo' }),
        label: '[CI Failing]',
        isNewContribution: false,
      },
    ];
    const issueResponses: CommentedIssue[] = [
      {
        repo: 'a/b',
        number: 1,
        title: 'T',
        url: 'u',
        status: 'new_response',
        userLastCommentedAt: '',
        userLastCommentBody: '',
        lastResponseAuthor: 'm',
        lastResponseBody: 'x',
        lastResponseAt: '',
        labels: [],
        daysSinceUserComment: 0,
        isFromMaintainer: true,
      },
    ];
    const menu = computeActionMenu(issues, makeCapacity(), issueResponses, { stuckCI: 1, dormantFollowup: 0 });
    expect(menu.items.map((i) => i.key)).toEqual(['address_all', 'issue_replies', 'follow_up', 'search', 'done']);
  });

  it('should accept counts straight from summarizeAttentionBuckets', () => {
    const prs = [
      // stuck_ci: waiting + pending CI past the 3-day threshold
      makePR({ repo: 'owner/repo', status: 'waiting_on_maintainer', ciStatus: 'pending', daysSinceActivity: 4 }),
      // dormant_followup: waiting + review_required past the 14-day threshold
      makePR({
        repo: 'owner/repo',
        status: 'waiting_on_maintainer',
        reviewDecision: 'review_required',
        daysSinceActivity: 20,
      }),
    ];
    const menu = computeActionMenu([], makeCapacity(), [], summarizeAttentionBuckets(prs));
    const followUp = menu.items.find((i) => i.key === 'follow_up');

    expect(followUp).toBeDefined();
    expect(followUp!.label).toBe('Follow up on 1 stuck-CI and 1 dormant PRs');
  });

  it('should include extract_learnings when recently merged PRs lack extracted learnings (#1463)', () => {
    const menu = computeActionMenu([], makeCapacity(), [], undefined, 2);
    const item = menu.items.find((i) => i.key === 'extract_learnings');

    expect(item).toBeDefined();
    expect(item!.label).toBe('Extract learnings from 2 recently merged PRs');
  });

  it('should use singular phrasing for one unextracted merge', () => {
    const menu = computeActionMenu([], makeCapacity(), [], undefined, 1);
    const item = menu.items.find((i) => i.key === 'extract_learnings');

    expect(item).toBeDefined();
    expect(item!.label).toBe('Extract learnings from 1 recently merged PR');
  });

  it('should omit extract_learnings when the unextracted count is zero', () => {
    const menu = computeActionMenu([], makeCapacity(), [], undefined, 0);
    expect(menu.items.find((i) => i.key === 'extract_learnings')).toBeUndefined();
    expect(menu.items.map((i) => i.key)).toEqual(['search', 'done']);
  });

  it('should omit extract_learnings when the count is not provided', () => {
    const menu = computeActionMenu([], makeCapacity());
    expect(menu.items.find((i) => i.key === 'extract_learnings')).toBeUndefined();
  });

  it('should order extract_learnings after follow_up, before search', () => {
    const menu = computeActionMenu([], makeCapacity(), [], { stuckCI: 1, dormantFollowup: 0 }, 1);
    expect(menu.items.map((i) => i.key)).toEqual(['follow_up', 'extract_learnings', 'search', 'done']);
  });
});

// ---------------------------------------------------------------------------
// applyStatusOverrides
// ---------------------------------------------------------------------------

// Mock getStateManager for applyStatusOverrides tests
const mockGetStatusOverride = vi.fn();
const mockSave = vi.fn();
vi.mock('./state.js', () => ({
  getStateManager: vi.fn(() => ({
    getStatusOverride: mockGetStatusOverride,
    save: mockSave,
    batch: (fn: () => void) => fn(),
  })),
}));

/** A manual override record set well after the PR's last activity, so it still applies. */
function overrideTo(status: 'needs_addressing' | 'waiting_on_maintainer') {
  return { status, setAt: '2026-01-01T00:00:00Z', lastActivityAt: '2025-06-15T00:00:00Z' };
}

describe('applyStatusOverrides', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStatusOverride.mockReturnValue(undefined);
  });

  function makeState(
    statusOverrides: Record<
      string,
      { status: 'needs_addressing' | 'waiting_on_maintainer'; setAt: string; lastActivityAt: string }
    > = {},
  ): Readonly<AgentState> {
    return makeAgentState({ config: { statusOverrides } });
  }

  it('should return PRs unchanged when no overrides exist', () => {
    const prs = [makePR({ repo: 'owner/repo', status: 'needs_addressing' })];
    const state = makeState();
    const result = applyStatusOverrides(prs, state);
    expect(result).toBe(prs); // Same reference — early return
  });

  it('should return PRs unchanged when statusOverrides is empty', () => {
    const prs = [makePR({ repo: 'owner/repo' })];
    const state = makeState({});
    const result = applyStatusOverrides(prs, state);
    expect(result).toBe(prs);
  });

  it('should override needs_addressing → waiting_on_maintainer with correct reason fields', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [
      makePR({
        repo: 'owner/repo',
        number: 1,
        status: 'needs_addressing',
        actionReason: 'needs_response',
        waitReason: undefined,
      }),
    ];
    const state = makeState({
      [prUrl]: {
        status: 'waiting_on_maintainer',
        setAt: '2026-01-01T00:00:00Z',
        lastActivityAt: '2025-06-15T00:00:00Z',
      },
    });
    mockGetStatusOverride.mockReturnValue({
      status: 'waiting_on_maintainer',
      setAt: '2026-01-01T00:00:00Z',
      lastActivityAt: '2025-06-15T00:00:00Z',
    });

    const result = applyStatusOverrides(prs, state);

    expect(result[0].status).toBe('waiting_on_maintainer');
    expect(result[0].actionReason).toBeUndefined();
    expect(result[0].waitReason).toBe('pending_review');
  });

  it('moves the label and description with the status (#2172)', () => {
    const toWaiting = makePR({
      repo: 'owner/repo',
      number: 1,
      status: 'needs_addressing',
      actionReason: 'needs_response',
      displayLabel: '[Needs Response]',
      displayDescription: '@maintainer commented',
    });
    const toAttention = makePR({
      repo: 'owner/repo',
      number: 2,
      status: 'waiting_on_maintainer',
      waitReason: 'pending_review',
      displayLabel: '[Waiting on Maintainer]',
      displayDescription: 'Awaiting review',
    });
    const state = makeState({
      [toWaiting.url]: overrideTo('waiting_on_maintainer'),
      [toAttention.url]: overrideTo('needs_addressing'),
    });
    mockGetStatusOverride.mockImplementation((url: string) =>
      url === toWaiting.url ? overrideTo('waiting_on_maintainer') : overrideTo('needs_addressing'),
    );

    const [waiting, attention] = applyStatusOverrides([toWaiting, toAttention], state);

    // A PR moved to waiting no longer wears the red "Needs Response" pill.
    expect(waiting.displayLabel).toBe('[Waiting on Maintainer]');
    expect(waiting.displayDescription).toBe('Moved to waiting by you');
    expect(attention.displayLabel).toBe('[Needs Response]');
    expect(attention.displayDescription).toBe('Moved to need attention by you');
  });

  it('ignores an override status a newer release added (#2005)', () => {
    const prs = [makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing' })];
    const override = { status: 'snoozed', setAt: '2026-01-01T00:00:00Z', lastActivityAt: '2025-06-15T00:00:00Z' };
    const state = makeAgentState({ config: { statusOverrides: { [prs[0].url]: override } } });
    mockGetStatusOverride.mockReturnValue(override);
    expect(applyStatusOverrides(prs, state)[0]).toBe(prs[0]);
  });

  it('should override waiting_on_maintainer → needs_addressing with correct reason fields', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [
      makePR({
        repo: 'owner/repo',
        number: 1,
        status: 'waiting_on_maintainer',
        waitReason: 'pending_review',
        actionReason: undefined,
      }),
    ];
    const state = makeState({
      [prUrl]: { status: 'needs_addressing', setAt: '2026-01-01T00:00:00Z', lastActivityAt: '2025-06-15T00:00:00Z' },
    });
    mockGetStatusOverride.mockReturnValue({
      status: 'needs_addressing',
      setAt: '2026-01-01T00:00:00Z',
      lastActivityAt: '2025-06-15T00:00:00Z',
    });

    const result = applyStatusOverrides(prs, state);

    expect(result[0].status).toBe('needs_addressing');
    expect(result[0].waitReason).toBeUndefined();
    expect(result[0].actionReason).toBe('needs_response');
  });

  it('should auto-clear override when PR has new activity and persist', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [
      makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing', updatedAt: '2026-02-01T00:00:00Z' }),
    ];
    const state = makeState({
      [prUrl]: {
        status: 'waiting_on_maintainer',
        setAt: '2026-01-01T00:00:00Z',
        lastActivityAt: '2026-01-01T00:00:00Z',
      },
    });
    // getStatusOverride returns undefined when auto-cleared (updatedAt > lastActivityAt)
    mockGetStatusOverride.mockReturnValue(undefined);

    const result = applyStatusOverrides(prs, state);

    // PR should keep its original status since override was auto-cleared
    expect(result[0].status).toBe('needs_addressing');
    // Auto-clear persistence is handled by clearStatusOverride's autoSave()
    // inside the batch — the mock's getStatusOverride doesn't trigger it
  });

  it('keys the auto-clear on commit/comment activity, not on updatedAt (#1713)', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [
      makePR({
        repo: 'owner/repo',
        number: 1,
        status: 'needs_addressing',
        // updatedAt moved (base branch advanced) but nothing a person can act on happened
        updatedAt: '2026-02-01T00:00:00Z',
        latestCommitDate: '2026-01-10T00:00:00Z',
        lastMaintainerComment: { author: 'm', body: 'ok', createdAt: '2026-01-12T00:00:00Z' },
      }),
    ];
    const state = makeState({
      [prUrl]: {
        status: 'waiting_on_maintainer',
        setAt: '2026-01-15T00:00:00Z',
        lastActivityAt: '2026-01-15T00:00:00Z',
      },
    });
    mockGetStatusOverride.mockReturnValue({
      status: 'waiting_on_maintainer',
      setAt: '2026-01-15T00:00:00Z',
      lastActivityAt: '2026-01-15T00:00:00Z',
    });

    applyStatusOverrides(prs, state);

    expect(mockGetStatusOverride).toHaveBeenCalledWith(prUrl, '2026-01-12T00:00:00Z');
  });

  it('latestActivityAt picks the newest of commit and maintainer comment, else updatedAt', () => {
    expect(
      latestActivityAt({
        updatedAt: '2026-03-01T00:00:00Z',
        latestCommitDate: '2026-01-10T00:00:00Z',
        lastMaintainerComment: { author: 'm', body: '', createdAt: '2026-01-12T00:00:00Z' },
      }),
    ).toBe('2026-01-12T00:00:00Z');
    expect(latestActivityAt({ updatedAt: '2026-03-01T00:00:00Z', latestCommitDate: '2026-02-01T00:00:00Z' })).toBe(
      '2026-02-01T00:00:00Z',
    );
    expect(latestActivityAt({ updatedAt: '2026-03-01T00:00:00Z' })).toBe('2026-03-01T00:00:00Z');
  });

  it('should not change PR when override matches current status', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [makePR({ repo: 'owner/repo', number: 1, status: 'waiting_on_maintainer' })];
    const state = makeState({
      [prUrl]: {
        status: 'waiting_on_maintainer',
        setAt: '2026-01-01T00:00:00Z',
        lastActivityAt: '2025-06-15T00:00:00Z',
      },
    });
    mockGetStatusOverride.mockReturnValue({
      status: 'waiting_on_maintainer',
      setAt: '2026-01-01T00:00:00Z',
      lastActivityAt: '2025-06-15T00:00:00Z',
    });

    const result = applyStatusOverrides(prs, state);

    expect(result[0].status).toBe('waiting_on_maintainer');
    expect(result[0]).toBe(prs[0]); // Same reference — no mutation
  });

  it('should not save when overrides are applied without auto-clears', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing' })];
    const state = makeState({
      [prUrl]: {
        status: 'waiting_on_maintainer',
        setAt: '2026-01-01T00:00:00Z',
        lastActivityAt: '2025-06-15T00:00:00Z',
      },
    });
    mockGetStatusOverride.mockReturnValue({
      status: 'waiting_on_maintainer',
      setAt: '2026-01-01T00:00:00Z',
      lastActivityAt: '2025-06-15T00:00:00Z',
    });

    const result = applyStatusOverrides(prs, state);

    // Override is applied (status changed)
    expect(result[0].status).toBe('waiting_on_maintainer');
    // No direct save() call — persistence is handled by autoSave() inside mutations
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('collects a failure message when applying an override throws, keeping the PR un-overridden (#1448)', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing' })];
    const state = makeState({
      [prUrl]: {
        status: 'waiting_on_maintainer',
        setAt: '2026-01-01T00:00:00Z',
        lastActivityAt: '2025-06-15T00:00:00Z',
      },
    });
    mockGetStatusOverride.mockImplementation(() => {
      throw new Error('corrupt override record');
    });

    const failures: string[] = [];
    const result = applyStatusOverrides(prs, state, failures);

    // The PR silently shows its un-overridden status — the collector says so.
    expect(result[0].status).toBe('needs_addressing');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain(prUrl);
    expect(failures[0]).toContain('corrupt override record');
  });

  it('leaves the failures collector empty when overrides apply cleanly (#1448)', () => {
    const prUrl = 'https://github.com/owner/repo/pull/1';
    const prs = [makePR({ repo: 'owner/repo', number: 1, status: 'needs_addressing' })];
    const state = makeState({
      [prUrl]: {
        status: 'waiting_on_maintainer',
        setAt: '2026-01-01T00:00:00Z',
        lastActivityAt: '2025-06-15T00:00:00Z',
      },
    });
    mockGetStatusOverride.mockReturnValue({
      status: 'waiting_on_maintainer',
      setAt: '2026-01-01T00:00:00Z',
      lastActivityAt: '2025-06-15T00:00:00Z',
    });

    const failures: string[] = [];
    applyStatusOverrides(prs, state, failures);

    expect(failures).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// firstMaintainerResponseFromDigest (#1461)
// ---------------------------------------------------------------------------

describe('firstMaintainerResponseFromDigest (#1461)', () => {
  const url = 'https://github.com/owner/repo/pull/1';

  it('returns undefined when there is no previous digest', () => {
    expect(firstMaintainerResponseFromDigest(undefined, url)).toBeUndefined();
  });

  it('returns undefined when the PR is not in the digest openPRs', () => {
    const digest = { openPRs: [makePR({ repo: 'owner/repo', number: 2 })] };
    expect(firstMaintainerResponseFromDigest(digest, url)).toBeUndefined();
  });

  it('returns undefined when the digest entry predates the field', () => {
    const pr = makePR({ repo: 'owner/repo', number: 1, url });
    delete pr.firstMaintainerResponseAt;
    expect(firstMaintainerResponseFromDigest({ openPRs: [pr] }, url)).toBeUndefined();
  });

  it('returns the timestamp recorded while the PR was open', () => {
    const pr = makePR({
      repo: 'owner/repo',
      number: 1,
      url,
      firstMaintainerResponseAt: '2025-06-03T00:00:00Z',
    });
    expect(firstMaintainerResponseFromDigest({ openPRs: [pr] }, url)).toBe('2025-06-03T00:00:00Z');
  });
});

describe('lastReviewStateFromDigest (#1824)', () => {
  const url = 'https://github.com/owner/repo/pull/1';

  it('returns nothing when the PR was never seen open', () => {
    expect(lastReviewStateFromDigest(undefined, url)).toEqual({});
    expect(lastReviewStateFromDigest({ openPRs: [makePR({ repo: 'owner/repo', number: 2 })] }, url)).toEqual({});
  });

  it('returns the review decision and CI status from the last digest', () => {
    const pr = makePR({ repo: 'owner/repo', number: 1, url, reviewDecision: 'changes_requested', ciStatus: 'failing' });
    expect(lastReviewStateFromDigest({ openPRs: [pr] }, url)).toEqual({
      lastReviewDecision: 'changes_requested',
      lastCiStatus: 'failing',
    });
  });
});

// ---------------------------------------------------------------------------
// computeLedgerRepoSignals
// ---------------------------------------------------------------------------

const LEDGER_NOW = Date.parse('2026-06-01T00:00:00Z');
const LEDGER_DAY_MS = 86_400_000;
/** ISO timestamp `n` days after `base` (default 2026-01-01). */
function isoDay(n: number, base = '2026-01-01T00:00:00Z'): string {
  const date = new Date(Date.parse(base) + n * LEDGER_DAY_MS);
  return date.toISOString();
}

describe('computeLedgerRepoSignals', () => {
  const NOW = LEDGER_NOW;
  let n = 0;
  const pr = (fields: Omit<Parameters<typeof computeLedgerRepoSignals>[0][number], 'url'> = {}) => {
    n += 1;
    return { url: `https://github.com/o/r/pull/${n}`, ...fields };
  };
  const answered = (days: number) => pr({ openedAt: isoDay(0), firstMaintainerResponseAt: isoDay(days) });
  const signals = (ledger: Array<ReturnType<typeof pr>>, open: Parameters<typeof computeLedgerRepoSignals>[1] = []) =>
    computeLedgerRepoSignals(ledger, open, NOW).get('o/r');

  it('takes the median days to first response, ignoring outliers', () => {
    expect(signals([answered(1), answered(2.5), answered(90)])).toEqual({
      avgResponseDays: 2.5,
      hasHostileComments: false,
    });
  });

  it('does not grade fast when most PRs closed unanswered (censored, not dropped)', () => {
    const stale = Array.from({ length: 5 }, () =>
      pr({ openedAt: isoDay(0), closedAt: isoDay(60), responseRule: MAINTAINER_RESPONSE_RULE, closeReason: 'stale' }),
    );
    const avg = signals([...stale, answered(1)])?.avgResponseDays;
    expect(avg).toBe(60);
    expect(avg).toBeGreaterThanOrEqual(14);
  });

  it('ignores lower bounds under 14 days: PRs opened yesterday do not make a repo look fast', () => {
    const waiting = [1, 2, 3].map((i) => ({
      url: `https://github.com/o/r/pull/${800 + i}`,
      createdAt: isoDay(-1, '2026-06-01T00:00:00Z'),
    }));
    const avg = signals([answered(20), answered(20)], waiting)?.avgResponseDays;
    expect(avg).toBeNull(); // 2 exact samples; the 1-day waits are uninformative
  });

  it('ignores quick unanswered closes and self-closes as lower bounds', () => {
    const quick = pr({
      openedAt: isoDay(0),
      closedAt: isoDay(2),
      responseRule: MAINTAINER_RESPONSE_RULE,
      closeReason: 'rejected',
    });
    const self = pr({
      openedAt: isoDay(0),
      closedAt: isoDay(60),
      responseRule: MAINTAINER_RESPONSE_RULE,
      closeReason: 'self-closed',
    });
    expect(signals([quick, self, answered(20), answered(20)])?.avgResponseDays).toBeNull();
  });

  it('counts a confirmed-unanswered close only under the current maintainer rule', () => {
    const legacy = pr({ openedAt: isoDay(0), closedAt: isoDay(60), responseRule: 1, closeReason: 'stale' });
    expect(signals([legacy, answered(20), answered(20)])?.avgResponseDays).toBeNull();
  });

  it('uses mergedAt for merges without a recorded response and now for open PRs still waiting', () => {
    const merged = pr({ openedAt: isoDay(0), mergedAt: isoDay(4) });
    const open = [
      { url: 'https://github.com/o/r/pull/900', createdAt: isoDay(0), firstMaintainerResponseAt: isoDay(2) },
      { url: 'https://github.com/o/r/pull/901', createdAt: isoDay(-30, '2026-06-01T00:00:00Z') },
    ];
    // samples: 4 (merge), 2 (answered open), 30 (waiting) -> median 4
    expect(signals([merged], open)?.avgResponseDays).toBe(4);
  });

  it('counts a PR in both the ledger and the open list once (#2187)', () => {
    const both = pr({ openedAt: isoDay(0), firstMaintainerResponseAt: isoDay(3) });
    const open = [{ url: both.url, createdAt: isoDay(0), firstMaintainerResponseAt: isoDay(3) }];
    // Two PRs are too few samples; counting `both` twice would make three.
    expect(signals([both, answered(1)], open)?.avgResponseDays).toBeNull();
  });

  it('skips closed PRs not yet checked for a response', () => {
    const unchecked = pr({ openedAt: isoDay(0), closedAt: isoDay(60) });
    expect(signals([unchecked, answered(1), answered(2)])?.avgResponseDays).toBeNull();
  });

  it('is null below 3 samples, and with missing, unparseable, or negative spans', () => {
    expect(signals([answered(1), answered(2)])?.avgResponseDays).toBeNull();
    const unusable = [
      pr({ openedAt: isoDay(0) }),
      pr({ firstMaintainerResponseAt: isoDay(1) }),
      pr({ openedAt: 'garbage', firstMaintainerResponseAt: isoDay(1) }),
      pr({ openedAt: isoDay(5), firstMaintainerResponseAt: isoDay(1) }),
    ];
    expect(signals(unusable)).toEqual({ avgResponseDays: null, hasHostileComments: false });
  });

  it('excludes PRs opened more than 12 months ago', () => {
    const old = pr({ openedAt: '2025-01-01T00:00:00Z', firstMaintainerResponseAt: '2025-01-21T00:00:00Z' });
    expect(signals([old, old, answered(1), answered(1)])?.avgResponseDays).toBeNull();
    expect(signals([old, answered(1), answered(1), answered(1)])?.avgResponseDays).toBe(1);
  });

  it('marks a repo hostile only when a closed PR there has closeReason ai-policy', () => {
    const result = computeLedgerRepoSignals(
      [pr({ closeReason: 'ai-policy' }), { url: 'https://github.com/x/y/pull/1', closeReason: 'rejected' }],
      [],
      NOW,
    );
    expect(result.get('o/r')?.hasHostileComments).toBe(true);
    expect(result.get('x/y')?.hasHostileComments).toBe(false);
  });

  it('skips unparseable URLs', () => {
    expect(computeLedgerRepoSignals([{ url: 'not-a-url', closeReason: 'ai-policy' }], []).size).toBe(0);
  });
});
