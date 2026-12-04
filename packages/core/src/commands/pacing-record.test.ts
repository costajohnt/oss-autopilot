/**
 * `work release --pr` records a new PR for the pacing caps (#1911), against
 * real local state under the test's temp HOME.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

import { StateManager, getStateManager, resetStateManager } from '../core/state.js';
import { AgentStateSchema } from '../core/state-schema.js';
import { createFreshState } from '../core/state-persistence.js';
import { PACING_WINDOW_MS, getPacingStatus, isoAt } from '../core/pacing.js';
import { runWorkRelease } from './work.js';

const NOW = Date.parse('2026-12-04T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const dataDir = path.join(os.homedir(), '.oss-autopilot');

function prUrl(owner: string): string {
  return `https://github.com/${owner}/proj/pull/1`;
}

async function recordAt(ms: number, url: string) {
  vi.setSystemTime(ms);
  return runWorkRelease({ pr: url });
}

function recorded(): string[] {
  return (getStateManager().getState().recentNewPRs ?? []).map((e) => e.url);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  fs.rmSync(dataDir, { recursive: true, force: true });
  resetStateManager();
  getStateManager().updateConfig({ githubUsername: 'me', maxNewPrsPerDay: 5, untrackedOrgs: ['work'] });
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dataDir, { recursive: true, force: true });
  resetStateManager();
});

describe('work release --pr (#1911)', () => {
  it('counts five records on a fresh state with no digest, so a sixth new PR is at the cap', async () => {
    for (let i = 1; i <= 5; i++) await recordAt(NOW - i * HOUR, prUrl(`org${i}`));

    expect(getStateManager().getState().lastDigest).toBeUndefined();
    expect(getPacingStatus(getStateManager().getState(), NOW)?.prs).toEqual({
      atCap: true,
      cap: 5,
      count: 5,
      freesAt: isoAt(NOW - 5 * HOUR + PACING_WINDOW_MS),
    });
  });

  it('records a PR once, keeping its first open time', async () => {
    await recordAt(NOW - HOUR, prUrl('org'));
    const again = await recordAt(NOW, prUrl('org'));

    expect(again).toMatchObject({ released: [], recordedPR: prUrl('org') });
    expect(getStateManager().getState().recentNewPRs).toEqual([{ url: prUrl('org'), openedAt: isoAt(NOW - HOUR) }]);
  });

  it('prunes records older than 24 hours on the next write', async () => {
    await recordAt(NOW - 25 * HOUR, prUrl('old'));
    await recordAt(NOW, prUrl('new'));

    expect(recorded()).toEqual([prUrl('new')]);
  });

  it('does not record a PR to your own repo', async () => {
    const result = await recordAt(NOW, prUrl('Me'));

    expect(result).toEqual({ released: [] });
    expect(recorded()).toEqual([]);
  });

  it('counts a recorded PR to an untracked org, which the digest leaves out', async () => {
    await recordAt(NOW - HOUR, prUrl('work'));

    expect(getPacingStatus(getStateManager().getState(), NOW)?.prs?.count).toBe(1);
  });

  it('keeps the records across a save and reload', async () => {
    await recordAt(NOW, prUrl('org'));
    resetStateManager();

    expect(recorded()).toEqual([prUrl('org')]);
  });

  it('still needs a URL, a session or a PR', async () => {
    await expect(runWorkRelease({})).rejects.toThrow(/needs a URL, --session <name> or --pr <url>/);
    await expect(runWorkRelease({ pr: 'https://github.com/o/r/issues/1' })).rejects.toThrow();
  });
});

describe('records stamped by a host whose clock runs ahead', () => {
  it('counts a record 5 minutes in the future now', () => {
    const sm = new StateManager(true);
    sm.updateConfig({ githubUsername: 'me', maxNewPrsPerDay: 5 });
    (sm.getState() as { recentNewPRs?: unknown }).recentNewPRs = [
      { url: prUrl('ahead'), openedAt: isoAt(NOW + 5 * 60 * 1000) },
    ];

    expect(getPacingStatus(sm.getState(), NOW)?.prs?.count).toBe(1);
  });

  it('prunes a record stamped a year ahead once 24 hours have passed after it was clamped', () => {
    const sm = new StateManager(true);
    (sm.getState() as { recentNewPRs?: unknown }).recentNewPRs = [
      { url: prUrl('future'), openedAt: isoAt(NOW + 365 * 24 * HOUR) },
    ];

    sm.recordNewPR(prUrl('a'), NOW);
    expect(sm.getState().recentNewPRs).toContainEqual({ url: prUrl('future'), openedAt: isoAt(NOW) });
    sm.recordNewPR(prUrl('b'), NOW + 24 * HOUR + 1);
    expect(sm.getState().recentNewPRs?.map((e) => e.url)).toEqual([prUrl('b')]);
  });
});

describe('recentNewPRs in the state schema', () => {
  it.each([null, 'x', {}, 42, [null, 5, { url: 1 }]])('reads %j as no records', (value) => {
    const parsed = AgentStateSchema.parse({ ...createFreshState(), recentNewPRs: value });

    expect(parsed.recentNewPRs ?? []).toEqual([]);
  });

  it('drops an unreadable entry instead of rejecting the state', () => {
    const parsed = AgentStateSchema.parse({
      ...createFreshState(),
      recentNewPRs: [{ url: 7 }, { url: prUrl('org'), openedAt: isoAt(NOW) }],
    });

    expect(parsed.recentNewPRs).toEqual([{ url: prUrl('org'), openedAt: isoAt(NOW) }]);
  });
});
