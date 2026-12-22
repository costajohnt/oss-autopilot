/** The pacing check (#1911); kept apart from pr-preflight.test.ts, which is at its length limit. */
import { describe, expect, it } from 'vitest';
import { checkPacing, type PreflightFacts } from './pr-preflight.js';
import { getPacingStatus, isoAt } from './pacing.js';
import type { AgentState } from './state-schema.js';

describe('checkPacing (#1911)', () => {
  const NOW = Date.parse('2026-12-04T12:00:00Z');
  const HOUR = 60 * 60 * 1000;
  const ago = (hours: number) => isoAt(NOW - hours * HOUR);
  // Five PRs to repos the user does not own, opened 20, 10, 5, 2 and 1 hours ago.
  const openPRs = [20, 10, 5, 2, 1].map((h, i) => ({
    url: `https://github.com/org${i}/proj/pull/1`,
    repo: `org${i}/proj`,
    number: 1,
    status: 'healthy',
    createdAt: ago(h),
  }));
  function pacingAt(config: Partial<AgentState['config']>, nowMs = NOW) {
    const state = {
      config: { githubUsername: 'me', ...config },
      lastDigestAt: ago(1),
      lastDigest: { openPRs, recentlyMergedPRs: [], recentlyClosedPRs: [] },
    } as unknown as AgentState;
    return getPacingStatus(state, nowMs);
  }
  // Only the facts checkPacing reads: a fork clone (the user's remote exists) for a new PR to up/proj.
  const READY = {
    repo: 'up/proj',
    login: 'me',
    pushRemote: 'origin',
    github: { defaultBranch: 'main', parent: null, canPush: false, baseHeadSha: null },
    issueUrl: null,
    isNewPr: false,
    pacing: null,
  } as unknown as PreflightFacts;
  // With no issue: the caps gate every new PR (#2130).
  const NEW_PR = { ...READY, isNewPr: true };

  it('passes when no cap is set', () => {
    expect(checkPacing({ ...NEW_PR, pacing: pacingAt({}) })).toEqual({
      id: 'pacing',
      status: 'pass',
      summary: 'no pacing cap set',
    });
  });

  it('defers a sixth new PR with the cap, the count and when the window frees', () => {
    const result = checkPacing({ ...NEW_PR, pacing: pacingAt({ maxNewPrsPerDay: 5 }) });

    expect(result.status).toBe('fail');
    expect(result.summary).toBe(
      `deferred: 5 new PRs in the last 24 hours, at the cap of 5 (maxNewPrsPerDay); the window frees at ${isoAt(NOW + 4 * HOUR)}. Keep the branch and open the PR after that`,
    );
  });

  it('lets the PR through once the oldest PR falls out of the window', () => {
    const later = NOW + 4 * HOUR + 1;
    expect(checkPacing({ ...NEW_PR, pacing: pacingAt({ maxNewPrsPerDay: 5 }, later) })).toMatchObject({
      status: 'pass',
      summary: '4/5 new PRs in the last 24 hours',
    });
  });

  it('passes a PR to your own repo, which never counts', () => {
    const own = { ...NEW_PR, repo: 'Me/tool', pacing: pacingAt({ maxNewPrsPerDay: 5 }) };
    expect(checkPacing(own)).toMatchObject({ status: 'pass', summary: expect.stringContaining('own repos') });
  });

  it('defers a PR that needs a new fork at the fork cap', () => {
    const pacing = pacingAt({ maxNewForksPerDay: 5 });
    const needsFork = { ...NEW_PR, pushRemote: null, pacing };

    expect(checkPacing(needsFork)).toMatchObject({
      status: 'fail',
      summary: expect.stringContaining('5 new forks in the last 24 hours, at the cap of 5 (maxNewForksPerDay)'),
      details: { needsFork: true },
    });
  });

  it('lets a PR that needs a new fork through once the first fork falls out of the window', () => {
    const pacing = pacingAt({ maxNewForksPerDay: 5 }, NOW + 4 * HOUR + 1);
    expect(checkPacing({ ...NEW_PR, pushRemote: null, pacing }).status).toBe('pass');
  });

  it('ignores the fork cap when the fork already exists', () => {
    const pacing = pacingAt({ maxNewForksPerDay: 5 });
    expect(checkPacing({ ...NEW_PR, pacing })).toMatchObject({ status: 'pass', details: { needsFork: false } });
  });

  it('is skipped when the run is not about a new PR', () => {
    expect(checkPacing({ ...READY, pacing: pacingAt({ maxNewPrsPerDay: 5 }) })).toMatchObject({
      status: 'skipped',
      summary: 'no issue, title or body given (the pacing caps gate a new PR)',
    });
  });
});
