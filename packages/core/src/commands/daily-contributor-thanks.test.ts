/**
 * Daily Phase 3.9: merged outside contributions to thank the author for.
 * Runs the phase against a real StateManager over a temp dir (paths.js
 * redirected, same pattern as daily-reviewed-prs.dismiss.test.ts), so the
 * dismiss check reads what the real `dismiss` command wrote.
 */

import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import path from 'node:path';
import * as os from 'node:os';
import type { MergedContribution } from '../core/contributor-thanks.js';
import type { DailyWarning } from '../formatters/json.js';

/** Temp data dir for the real StateManager; a holder so the hooks mutate a property, not a module binding. */
const tmp = { dir: '' };

vi.mock('../core/paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/paths.js')>();
  const dir = () => {
    if (!tmp.dir) throw new Error('tmp.dir not set');
    if (!fs.existsSync(tmp.dir)) fs.mkdirSync(tmp.dir, { recursive: true, mode: 0o700 });
    return tmp.dir;
  };
  return {
    ...actual,
    getDataDir: dir,
    getStatePath: () => path.join(dir(), 'state.json'),
    getBackupDir: () => {
      const backupDir = path.join(dir(), 'backups');
      if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      return backupDir;
    },
    getLegacyStatePath: () => path.join(dir(), 'legacy-data', 'state.json'),
    getLegacyBackupDir: () => path.join(dir(), 'legacy-data', 'backups'),
  };
});

import { getStateManager, resetStateManager } from '../core/index.js';
import { runDismiss } from './dismiss.js';
import {
  CONTRIBUTOR_THANKS_MAX_PER_RUN,
  runContributorThanksPhase,
  type ContributorThanksSource,
} from './daily-contributor-thanks.js';

const USER = 'testuser';
const MERGED_AT = '2026-06-02T12:00:00Z';

function contribution(number: number): MergedContribution {
  return {
    number,
    prUrl: `https://github.com/${USER}/app/pull/${number}`,
    repo: `${USER}/app`,
    title: `PR ${number}`,
    author: 'contributor',
    mergedAt: MERGED_AT,
  };
}

const NO_ACTIVITY = { comments: [], reviews: [], reviewComments: [], commits: [], truncatedLists: [] };
const THANKED = {
  ...NO_ACTIVITY,
  comments: [{ body: 'Thanks for this!', user: { login: USER }, created_at: MERGED_AT }],
};

function source(
  contributions: MergedContribution[],
  fetchMergedPRActivity: ContributorThanksSource['fetchMergedPRActivity'] = vi.fn().mockResolvedValue(NO_ACTIVITY),
  warning?: string,
): ContributorThanksSource {
  return { fetchMergedPRActivity, fetchMergedContributions: vi.fn().mockResolvedValue({ contributions, warning }) };
}

async function runPhase(phaseSource: ContributorThanksSource) {
  const warnings: DailyWarning[] = [];
  const entries = await runContributorThanksPhase(phaseSource, warnings);
  return { entries, warnings };
}

describe('contributor thanks phase', () => {
  beforeEach(() => {
    tmp.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contributor-thanks-'));
    resetStateManager();
    getStateManager().updateConfig({ githubUsername: USER });
  });

  afterEach(() => {
    resetStateManager();
    fs.rmSync(tmp.dir, { recursive: true, force: true });
    tmp.dir = '';
  });

  it('lists merged contributions the user has not thanked, in search order', async () => {
    const [first, second, third] = [contribution(1), contribution(2), contribution(3)];
    const fetchActivity = vi.fn((prUrl: string) => Promise.resolve(prUrl === second.prUrl ? THANKED : NO_ACTIVITY));
    const { entries, warnings } = await runPhase(source([first, second, third], fetchActivity));
    expect(entries).toEqual([first, third]);
    expect(warnings).toEqual([]);
  });

  it('hides a dismissed PR without fetching it', async () => {
    const pr = contribution(1);
    await runDismiss({ url: pr.prUrl });
    const fetchActivity = vi.fn().mockResolvedValue(NO_ACTIVITY);
    const { entries, warnings } = await runPhase(source([pr], fetchActivity));
    expect(entries).toEqual([]);
    expect(fetchActivity).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });

  it('checks only the most recently merged up to the cap and says how many were left', async () => {
    const all = Array.from({ length: CONTRIBUTOR_THANKS_MAX_PER_RUN + 2 }, (_, index) => contribution(index + 1));
    const { entries, warnings } = await runPhase(source(all));
    expect(entries).toEqual(all.slice(0, CONTRIBUTOR_THANKS_MAX_PER_RUN));
    expect(warnings).toEqual([
      {
        phase: 'contributor-thanks',
        operation: 'merged contributions to thank',
        message: `2 merged contribution(s) beyond the per-run cap of ${CONTRIBUTOR_THANKS_MAX_PER_RUN} were not checked (the least recently merged)`,
      },
    ]);
  });

  it('drops a PR whose activity fetch failed and passes a partial-search warning on', async () => {
    const [first, second] = [contribution(1), contribution(2)];
    const fetchActivity = vi.fn((prUrl: string) =>
      prUrl === first.prUrl
        ? Promise.reject(Object.assign(new Error('Bad Gateway'), { status: 502 }))
        : Promise.resolve(NO_ACTIVITY),
    );
    const { entries, warnings } = await runPhase(source([first, second], fetchActivity, 'search is partial'));
    expect(entries).toEqual([second]);
    expect(warnings).toEqual([
      {
        phase: 'contributor-thanks',
        operation: 'search merged contributions to thank (incomplete)',
        message: 'search is partial',
      },
      {
        phase: 'contributor-thanks',
        operation: `fetch activity on ${first.prUrl}`,
        message: 'HTTP 502: Bad Gateway; dropped',
      },
    ]);
  });

  it('turns a failed search into one warning and an empty list', async () => {
    const failing: ContributorThanksSource = {
      fetchMergedContributions: vi.fn().mockRejectedValue(Object.assign(new Error('Unavailable'), { status: 503 })),
      fetchMergedPRActivity: vi.fn(),
    };
    const { entries, warnings } = await runPhase(failing);
    expect(entries).toEqual([]);
    expect(warnings).toEqual([
      {
        phase: 'contributor-thanks',
        operation: 'prepare merged contributions to thank',
        message: 'HTTP 503: Unavailable',
      },
    ]);
  });

  it('lets a rate-limit error end the run', async () => {
    const limited: ContributorThanksSource = {
      fetchMergedContributions: vi.fn().mockRejectedValue(Object.assign(new Error('rate limit'), { status: 429 })),
      fetchMergedPRActivity: vi.fn(),
    };
    await expect(runContributorThanksPhase(limited, [])).rejects.toThrow('rate limit');
  });

  it('lets a rate-limit error from a per-PR fetch end the run', async () => {
    const limited = vi.fn().mockRejectedValue(Object.assign(new Error('rate limit'), { status: 429 }));
    const phaseSource = source([contribution(1)], limited);
    await expect(runContributorThanksPhase(phaseSource, [])).rejects.toThrow('rate limit');
  });

  it('drops only the PR whose thread cannot be read, naming it', async () => {
    const [first, second] = [contribution(1), contribution(2)];
    const malformed = { ...NO_ACTIVITY, commits: [{}] } as unknown as typeof NO_ACTIVITY;
    const fetchActivity = vi.fn((prUrl: string) => Promise.resolve(prUrl === first.prUrl ? malformed : NO_ACTIVITY));
    const { entries, warnings } = await runPhase(source([first, second], fetchActivity));
    expect(entries).toEqual([second]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({ phase: 'contributor-thanks', operation: `read activity on ${first.prUrl}` });
  });

  it('does nothing without a configured username', async () => {
    getStateManager().updateConfig({ githubUsername: '' });
    const phaseSource = source([contribution(1)]);
    const { entries, warnings } = await runPhase(phaseSource);
    expect(entries).toEqual([]);
    expect(warnings).toEqual([]);
    expect(phaseSource.fetchMergedContributions).not.toHaveBeenCalled();
  });
});
