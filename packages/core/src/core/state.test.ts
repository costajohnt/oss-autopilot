/**
 * Tests for StateManager
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StateManager, getStateManager, resetStateManager, maybeCheckpoint } from './state.js';
import { MAX_PICK_SNAPSHOTS } from './state-prune.js';
import { GistConcurrencyError, GistFileSizeError } from './errors.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';

// ─── File-System Persistence Mock Setup ──────────────────────────────────────
//
// Module-level variable shared between the vi.mock factory and test helpers.
// Each describe block resets this in beforeEach / afterEach. The mock redirects
// getStatePath / getBackupDir / getDataDir away from ~/.oss-autopilot/ so every
// file-system persistence test operates in a throwaway temp directory.
// ─────────────────────────────────────────────────────────────────────────────

let mockTmpDir = '';

vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paths.js')>();
  return {
    ...actual,
    getDataDir: () => {
      if (!mockTmpDir) throw new Error('mockTmpDir not set');
      if (!fs.existsSync(mockTmpDir)) {
        fs.mkdirSync(mockTmpDir, { recursive: true, mode: 0o700 });
      }
      return mockTmpDir;
    },
    getStatePath: () => {
      if (!mockTmpDir) throw new Error('mockTmpDir not set');
      if (!fs.existsSync(mockTmpDir)) {
        fs.mkdirSync(mockTmpDir, { recursive: true, mode: 0o700 });
      }
      return path.join(mockTmpDir, 'state.json');
    },
    getBackupDir: () => {
      if (!mockTmpDir) throw new Error('mockTmpDir not set');
      const backupDir = path.join(mockTmpDir, 'backups');
      if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      }
      return backupDir;
    },
  };
});

describe('StateManager', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    // Create a fresh in-memory state manager for each test
    stateManager = new StateManager(true);
  });

  describe('Issue Management', () => {
    it('should add an issue to active list', () => {
      const mockIssue = {
        id: 1,
        url: 'https://github.com/owner/repo/issues/1',
        repo: 'owner/repo',
        number: 1,
        title: 'Test issue',
        status: 'candidate' as const,
        labels: [],
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        vetted: false,
      };
      stateManager.addIssue(mockIssue);
      const state = stateManager.getState();
      expect(state.activeIssues).toHaveLength(1);
    });

    it('releaseIssue removes the claim and reports whether anything was removed (#1863)', () => {
      const url = 'https://github.com/owner/repo/issues/2';
      stateManager.addIssue({
        url,
        id: 2,
        repo: 'owner/repo',
        number: 2,
        title: 'Claimed issue',
        status: 'claimed',
        labels: [],
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        vetted: false,
      });
      expect(stateManager.releaseIssue(url)).toBe('released');
      expect(stateManager.getState().activeIssues).toHaveLength(0);
      // Idempotent: re-seeing the closed PR on a later run is a no-op.
      expect(stateManager.releaseIssue(url)).toBe('not_tracked');
    });

    it('releaseIssue matches the tracked URL case-insensitively and ignores trailing slash and fragment (#1863)', () => {
      stateManager.addIssue({
        url: 'https://github.com/Owner/Repo/issues/2',
        id: 2,
        repo: 'Owner/Repo',
        number: 2,
        title: 'Claimed issue',
        status: 'claimed',
        labels: [],
        createdAt: '2024-01-01T00:00:00Z',
        updatedAt: '2024-01-01T00:00:00Z',
        vetted: false,
      });
      expect(stateManager.releaseIssue('https://github.com/owner/repo/issues/2/#issuecomment-5')).toBe('released');
      expect(stateManager.getState().activeIssues).toHaveLength(0);
    });

    it('releaseIssue keeps a claim recorded at or after the close so a re-claim survives (#1863)', () => {
      const url = 'https://github.com/owner/repo/issues/2';
      const closedAt = '2024-02-01T00:00:00Z';
      const claim = {
        url,
        id: 2,
        repo: 'owner/repo',
        number: 2,
        title: 'Claimed issue',
        status: 'claimed' as const,
        labels: [],
        // createdAt is the issue's GitHub creation date in the claim path;
        // updatedAt is the claim stamp. Only the latter decides.
        createdAt: '2023-01-01T00:00:00Z',
        updatedAt: '2024-02-01T00:00:00Z',
        vetted: false,
      };
      stateManager.addIssue(claim);
      expect(stateManager.releaseIssue(url, closedAt)).toBe('newer_claim');
      expect(stateManager.getState().activeIssues).toHaveLength(1);

      stateManager.getState().activeIssues[0].updatedAt = 'not-a-date';
      expect(stateManager.releaseIssue(url, closedAt)).toBe('newer_claim');
      expect(stateManager.getState().activeIssues).toHaveLength(1);

      stateManager.getState().activeIssues[0].updatedAt = '2024-01-31T23:59:59Z';
      expect(stateManager.releaseIssue(url, closedAt)).toBe('released');
      expect(stateManager.getState().activeIssues).toHaveLength(0);
    });

    it('addIssue refreshes the claim stamp of a tracked issue so a re-claim after the close survives releaseIssue (#1863)', () => {
      const url = 'https://github.com/owner/repo/issues/2';
      const closedAt = '2024-02-01T00:00:00Z';
      const base = {
        url,
        id: 2,
        repo: 'owner/repo',
        number: 2,
        title: 'Claimed issue',
        labels: [],
        createdAt: '2023-01-01T00:00:00Z',
        vetted: false,
      };
      // Original claim, then the PR closes, then the user claims again.
      stateManager.addIssue({ ...base, status: 'candidate', updatedAt: '2024-01-15T00:00:00Z' });
      stateManager.addIssue({ ...base, status: 'claimed', updatedAt: '2024-02-02T00:00:00Z' });

      const { activeIssues } = stateManager.getState();
      expect(activeIssues).toHaveLength(1);
      expect(activeIssues[0].updatedAt).toBe('2024-02-02T00:00:00Z');
      expect(activeIssues[0].status).toBe('claimed');
      expect(stateManager.releaseIssue(url, closedAt)).toBe('newer_claim');
      expect(stateManager.getState().activeIssues).toHaveLength(1);
    });

    it('addIssue matches a tracked issue by issueRefKey, so a re-claim through another URL spelling adds no duplicate (#1863)', () => {
      const base = {
        id: 2,
        repo: 'owner/repo',
        number: 2,
        title: 'Claimed issue',
        status: 'claimed' as const,
        labels: [],
        createdAt: '2023-01-01T00:00:00Z',
        vetted: false,
      };
      stateManager.addIssue({
        ...base,
        url: 'https://github.com/Owner/Repo/issues/2',
        updatedAt: '2024-01-15T00:00:00Z',
      });
      stateManager.addIssue({
        ...base,
        url: 'https://github.com/owner/repo/issues/2/',
        updatedAt: '2024-02-02T00:00:00Z',
      });

      const { activeIssues } = stateManager.getState();
      expect(activeIssues).toHaveLength(1);
      // The first spelling stays; only the claim fields move.
      expect(activeIssues[0].url).toBe('https://github.com/Owner/Repo/issues/2');
      expect(activeIssues[0].updatedAt).toBe('2024-02-02T00:00:00Z');
    });

    it('releaseIssue leaves other claims untouched', () => {
      const keep = 'https://github.com/owner/repo/issues/3';
      for (const [id, url] of [
        [3, keep],
        [4, 'https://github.com/owner/repo/issues/4'],
      ] as const) {
        stateManager.addIssue({
          id,
          url,
          repo: 'owner/repo',
          number: id,
          title: `Issue ${id}`,
          status: 'claimed',
          labels: [],
          createdAt: '2024-01-01T00:00:00Z',
          updatedAt: '2024-01-01T00:00:00Z',
          vetted: false,
        });
      }
      expect(stateManager.releaseIssue('https://github.com/owner/repo/issues/4')).toBe('released');
      expect(stateManager.getState().activeIssues.map((i) => i.url)).toEqual([keep]);
    });
  });

  describe('Statistics', () => {
    it('should return 0% merge rate when no completed PRs', () => {
      const stats = stateManager.getStats();
      expect(stats.mergeRate).toBe('0.0%');
    });

    it('should return 0 for needsResponse in v2 (PRs fetched fresh from GitHub)', () => {
      // In v2, PRs are not tracked locally - they're fetched fresh
      // needsResponse is always 0 in getStats()
      const stats = stateManager.getStats();
      expect(stats.needsResponse).toBe(0);
    });
  });

  describe('Trusted Projects', () => {
    it('should add trusted project', () => {
      stateManager.addTrustedProject('owner/repo');
      const state = stateManager.getState();
      expect(state.config.trustedProjects).toContain('owner/repo');
    });

    it('should not add duplicate trusted projects', () => {
      stateManager.addTrustedProject('owner/repo');
      stateManager.addTrustedProject('owner/repo');
      const state = stateManager.getState();
      expect(state.config.trustedProjects.filter((p) => p === 'owner/repo')).toHaveLength(1);
    });
  });

  describe('Configuration', () => {
    it('should update config', () => {
      stateManager.updateConfig({ githubUsername: 'testuser' });
      const state = stateManager.getState();
      expect(state.config.githubUsername).toBe('testuser');
    });

    it('should merge config without overwriting other values', () => {
      stateManager.updateConfig({ githubUsername: 'testuser' });
      stateManager.updateConfig({ languages: ['rust'] });
      const state = stateManager.getState();
      expect(state.config.githubUsername).toBe('testuser');
      expect(state.config.languages).toContain('rust');
    });

    it('should add to excludeRepos', () => {
      stateManager.updateConfig({ excludeRepos: ['owner/repo'] });
      const state = stateManager.getState();
      expect(state.config.excludeRepos).toContain('owner/repo');
    });

    it('should store and retrieve skippedIssuesPath', () => {
      const sm = new StateManager(true);
      sm.updateConfig({ skippedIssuesPath: '/path/to/skipped-issues.md' });
      expect(sm.getState().config.skippedIssuesPath).toBe('/path/to/skipped-issues.md');
    });
  });

  describe('Edge Cases', () => {
    it('should isolate state between instances', () => {
      const sm1 = new StateManager(true);
      const sm2 = new StateManager(true);
      sm1.updateRepoScore('owner/repo', { mergedPRCount: 1 });
      expect(Object.keys(sm1.getState().repoScores)).toHaveLength(1);
      expect(Object.keys(sm2.getState().repoScores)).toHaveLength(0);
    });
  });
});

// Event logging tests removed — events field dropped in v3 schema

// ── Shelve / Unshelve ──────────────────────────────────────
describe('shelvePR / unshelvePR / isPRShelved', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  it('should shelve a PR and mark it as shelved', () => {
    const url = 'https://github.com/owner/repo/pull/1';
    expect(stateManager.shelvePR(url)).toBe(true);
    expect(stateManager.isPRShelved(url)).toBe(true);
  });

  it('should return false when shelving an already-shelved PR (idempotent)', () => {
    const url = 'https://github.com/owner/repo/pull/1';
    stateManager.shelvePR(url);
    expect(stateManager.shelvePR(url)).toBe(false);
  });

  it('should unshelve a shelved PR', () => {
    const url = 'https://github.com/owner/repo/pull/1';
    stateManager.shelvePR(url);
    expect(stateManager.unshelvePR(url)).toBe(true);
    expect(stateManager.isPRShelved(url)).toBe(false);
  });

  it('should return false when unshelving a PR that is not shelved', () => {
    const url = 'https://github.com/owner/repo/pull/1';
    expect(stateManager.unshelvePR(url)).toBe(false);
  });

  it('should handle multiple shelved PRs independently', () => {
    const url1 = 'https://github.com/owner/repo/pull/1';
    const url2 = 'https://github.com/owner/repo/pull/2';
    stateManager.shelvePR(url1);
    stateManager.shelvePR(url2);
    expect(stateManager.isPRShelved(url1)).toBe(true);
    expect(stateManager.isPRShelved(url2)).toBe(true);

    stateManager.unshelvePR(url1);
    expect(stateManager.isPRShelved(url1)).toBe(false);
    expect(stateManager.isPRShelved(url2)).toBe(true);
  });

  it('records the shelve time and reasons, re-records on a repeat shelve and drops the record on unshelve (#1922)', () => {
    const url = 'https://github.com/owner/repo/pull/1';
    const old = '2020-01-01T00:00:00.000Z';
    stateManager.shelvePR(url, ['failing_ci']);
    const first = stateManager.getState().config.shelvedPRInfo['owner/repo#1'];
    expect(first.reasons).toEqual(['failing_ci']);
    expect(Date.parse(first.at)).toBeGreaterThan(Date.parse(old));

    first.at = old;
    expect(stateManager.shelvePR(url)).toBe(false);
    const second = stateManager.getState().config.shelvedPRInfo['owner/repo#1'];
    expect(second.reasons).toBeUndefined();
    expect(Date.parse(second.at)).toBeGreaterThan(Date.parse(old));
    expect(stateManager.getState().config.shelvedPRUrls).toEqual([url]);

    stateManager.unshelvePR(url);
    expect(stateManager.getState().config.shelvedPRInfo).toEqual({});
  });

  it('fillShelvedPRReasons fills an unset record once and never changes it after (#1922)', () => {
    const url = 'https://github.com/owner/repo/pull/1';
    const reasons = () => stateManager.getState().config.shelvedPRInfo['owner/repo#1']?.reasons;
    stateManager.fillShelvedPRReasons(url, ['failing_ci']);
    expect(stateManager.getState().config.shelvedPRInfo).toEqual({});

    stateManager.shelvePR(url);
    stateManager.fillShelvedPRReasons('https://github.com/Owner/Repo/pull/1', ['failing_ci']);
    expect(reasons()).toEqual(['failing_ci']);
    stateManager.fillShelvedPRReasons(url, []);
    stateManager.fillShelvedPRReasons(url, ['merge_conflict']);
    expect(reasons()).toEqual(['failing_ci']);

    // Healthy at shelve time is a recorded (empty) set, not an unset one.
    stateManager.shelvePR(url, []);
    stateManager.fillShelvedPRReasons(url, ['failing_ci']);
    expect(reasons()).toEqual([]);
  });

  it('matches a shelved PR regardless of URL casing or a trailing slash (#1922)', () => {
    stateManager.shelvePR('https://github.com/Owner/Repo/pull/1/');
    const canonical = 'https://github.com/owner/repo/pull/1';
    expect(stateManager.isPRShelved(canonical)).toBe(true);
    expect(stateManager.shelvePR(canonical)).toBe(false);
    expect(stateManager.getState().config.shelvedPRUrls).toHaveLength(1);
    expect(stateManager.unshelvePR(canonical)).toBe(true);
    expect(stateManager.getState().config.shelvedPRUrls).toEqual([]);
    expect(stateManager.getState().config.shelvedPRInfo).toEqual({});
  });

  it('should handle isPRShelved when shelvedPRUrls is undefined', () => {
    // Simulate legacy state without shelvedPRUrls
    (stateManager.getState().config as any).shelvedPRUrls = undefined;
    expect(stateManager.isPRShelved('https://github.com/owner/repo/pull/1')).toBe(false);
  });

  it('should initialize shelvedPRUrls array when first shelving', () => {
    (stateManager.getState().config as any).shelvedPRUrls = undefined;
    const url = 'https://github.com/owner/repo/pull/1';
    expect(stateManager.shelvePR(url)).toBe(true);
    expect(stateManager.getState().config.shelvedPRUrls).toEqual([url]);
  });
});

// ── Dismiss / Undismiss Issues ──────────────────────────────────────
describe('dismissIssue / undismissIssue / getIssueDismissedAt', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  it('should dismiss an issue and store the timestamp', () => {
    const url = 'https://github.com/owner/repo/issues/1';
    const timestamp = '2025-01-15T10:00:00.000Z';
    expect(stateManager.dismissIssue(url, timestamp)).toBe(true);
    expect(stateManager.getIssueDismissedAt(url)).toBe(timestamp);
  });

  it('should return false when dismissing an already-dismissed issue (idempotent)', () => {
    const url = 'https://github.com/owner/repo/issues/1';
    stateManager.dismissIssue(url, '2025-01-15T10:00:00.000Z');
    expect(stateManager.dismissIssue(url, '2025-01-16T10:00:00.000Z')).toBe(false);
    // Original timestamp is preserved
    expect(stateManager.getIssueDismissedAt(url)).toBe('2025-01-15T10:00:00.000Z');
  });

  it('records the dismiss head for a PR, replaces it on re-dismiss, and drops it on a dismiss without one (#1857)', () => {
    const url = 'https://github.com/owner/repo/pull/42';
    const head1 = '1'.repeat(40);
    const head2 = '2'.repeat(40);
    expect(stateManager.getDismissedPRHead(url)).toBeUndefined();
    expect(stateManager.dismissIssue(url, '2025-01-15T10:00:00.000Z', { refresh: true, headSha: head1 })).toBe(true);
    expect(stateManager.getDismissedPRHead(url)).toBe(head1);
    expect(stateManager.dismissIssue(url, '2025-01-16T10:00:00.000Z', { refresh: true, headSha: head2 })).toBe(true);
    expect(stateManager.getDismissedPRHead(url)).toBe(head2);
    // A re-dismiss that names no head goes back to the stamp-only rule.
    expect(stateManager.dismissIssue(url, '2025-01-17T10:00:00.000Z', { refresh: true })).toBe(true);
    expect(stateManager.getDismissedPRHead(url)).toBeUndefined();
    expect(stateManager.getIssueDismissedAt(url)).toBe('2025-01-17T10:00:00.000Z');
  });

  it('does not record a head when the dismiss is a no-op (already dismissed, no refresh)', () => {
    const url = 'https://github.com/owner/repo/issues/1';
    stateManager.dismissIssue(url, '2025-01-15T10:00:00.000Z');
    expect(stateManager.dismissIssue(url, '2025-01-16T10:00:00.000Z', { headSha: 'f'.repeat(40) })).toBe(false);
    expect(stateManager.getDismissedPRHead(url)).toBeUndefined();
  });

  it('clears the recorded head on undismiss (#1857)', () => {
    const url = 'https://github.com/owner/repo/pull/42';
    stateManager.dismissIssue(url, '2025-01-15T10:00:00.000Z', { refresh: true, headSha: 'a'.repeat(40) });
    expect(stateManager.undismissIssue(url)).toBe(true);
    expect(stateManager.getDismissedPRHead(url)).toBeUndefined();
    expect(stateManager.getState().config.dismissedPRHeads).toEqual({});
  });

  it('should move the stamp forward on re-dismiss when refresh is set (merged-PR notes skip, #1861)', () => {
    const url = 'https://github.com/owner/repo/pull/42';
    stateManager.dismissIssue(url, '2025-01-15T10:00:00.000Z');
    expect(stateManager.dismissIssue(url, '2025-01-16T10:00:00.000Z', { refresh: true })).toBe(true);
    expect(stateManager.getIssueDismissedAt(url)).toBe('2025-01-16T10:00:00.000Z');
    // Without refresh the second call is still a no-op.
    expect(stateManager.dismissIssue(url, '2025-01-17T10:00:00.000Z')).toBe(false);
    expect(stateManager.getIssueDismissedAt(url)).toBe('2025-01-16T10:00:00.000Z');
  });

  it('should undismiss a dismissed issue', () => {
    const url = 'https://github.com/owner/repo/issues/1';
    stateManager.dismissIssue(url, '2025-01-15T10:00:00.000Z');
    expect(stateManager.undismissIssue(url)).toBe(true);
    expect(stateManager.getIssueDismissedAt(url)).toBeUndefined();
  });

  it('should return false when undismissing an issue that is not dismissed', () => {
    const url = 'https://github.com/owner/repo/issues/1';
    expect(stateManager.undismissIssue(url)).toBe(false);
  });

  it('should handle multiple dismissed issues independently', () => {
    const url1 = 'https://github.com/owner/repo/issues/1';
    const url2 = 'https://github.com/owner/repo/issues/2';
    stateManager.dismissIssue(url1, '2025-01-15T10:00:00.000Z');
    stateManager.dismissIssue(url2, '2025-01-16T10:00:00.000Z');
    expect(stateManager.getIssueDismissedAt(url1)).toBe('2025-01-15T10:00:00.000Z');
    expect(stateManager.getIssueDismissedAt(url2)).toBe('2025-01-16T10:00:00.000Z');

    stateManager.undismissIssue(url1);
    expect(stateManager.getIssueDismissedAt(url1)).toBeUndefined();
    expect(stateManager.getIssueDismissedAt(url2)).toBe('2025-01-16T10:00:00.000Z');
  });

  it('should handle getIssueDismissedAt when dismissedIssues is undefined', () => {
    (stateManager.getState().config as any).dismissedIssues = undefined;
    expect(stateManager.getIssueDismissedAt('https://github.com/owner/repo/issues/1')).toBeUndefined();
  });

  it('should initialize dismissedIssues object when first dismissing', () => {
    (stateManager.getState().config as any).dismissedIssues = undefined;
    const url = 'https://github.com/owner/repo/issues/1';
    const timestamp = '2025-01-15T10:00:00.000Z';
    expect(stateManager.dismissIssue(url, timestamp)).toBe(true);
    expect(stateManager.getState().config.dismissedIssues).toEqual({ [url]: timestamp });
  });
});

// ── URL key normalisation (#2001) ────────────────────────────────────────────
describe('dismiss and status-override keys match by issueRefKey (#2001)', () => {
  let stateManager: StateManager;
  const canonical = 'https://github.com/Owner/Repo/pull/7';
  const typed = 'https://github.com/owner/repo/issues/7';
  const head = 'b'.repeat(40);

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  it('finds a dismiss written with a mixed-case /issues/N URL through the canonical /pull/N URL', () => {
    expect(stateManager.dismissIssue(typed, '2026-11-01T00:00:00.000Z', { headSha: head })).toBe(true);
    expect(stateManager.getIssueDismissedAt(canonical)).toBe('2026-11-01T00:00:00.000Z');
    expect(stateManager.getDismissedPRHead(canonical)).toBe(head);
  });

  it('re-dismisses and undismisses the existing entry instead of adding a second key', () => {
    stateManager.dismissIssue(canonical, '2026-11-01T00:00:00.000Z');
    expect(stateManager.dismissIssue(typed, '2026-11-02T00:00:00.000Z')).toBe(false);
    expect(stateManager.dismissIssue(typed, '2026-11-03T00:00:00.000Z', { refresh: true, headSha: head })).toBe(true);
    expect(stateManager.getState().config.dismissedIssues).toEqual({ [canonical]: '2026-11-03T00:00:00.000Z' });
    expect(stateManager.getState().config.dismissedPRHeads).toEqual({ [canonical]: head });
    expect(stateManager.undismissIssue(typed)).toBe(true);
    expect(stateManager.getState().config.dismissedIssues).toEqual({});
    expect(stateManager.getState().config.dismissedPRHeads).toEqual({});
  });

  it('sets, finds and clears a status override across URL forms of the same PR', () => {
    stateManager.setStatusOverride(typed, 'waiting_on_maintainer', '2026-11-01T00:00:00Z');
    expect(stateManager.getStatusOverride(canonical)?.status).toBe('waiting_on_maintainer');
    stateManager.setStatusOverride(canonical, 'needs_addressing', '2026-11-02T00:00:00Z');
    expect(Object.keys(stateManager.getState().config.statusOverrides ?? {})).toEqual([typed]);
    expect(stateManager.clearStatusOverride(canonical)).toBe(true);
    expect(stateManager.getState().config.statusOverrides).toEqual({});
  });
});

// ── Status overrides (#575) ─────────────────────────────────────────────────
describe('setStatusOverride / clearStatusOverride / getStatusOverride', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  it('should set and retrieve a status override', () => {
    stateManager.setStatusOverride('https://github.com/o/r/pull/1', 'needs_addressing', '2026-01-10T00:00:00Z');
    const override = stateManager.getStatusOverride('https://github.com/o/r/pull/1');
    expect(override).toBeDefined();
    expect(override!.status).toBe('needs_addressing');
    expect(override!.lastActivityAt).toBe('2026-01-10T00:00:00Z');
  });

  it('should return undefined for non-existent override', () => {
    expect(stateManager.getStatusOverride('https://github.com/o/r/pull/99')).toBeUndefined();
  });

  it('should clear an existing override', () => {
    stateManager.setStatusOverride('https://github.com/o/r/pull/1', 'needs_addressing', '2026-01-10T00:00:00Z');
    const cleared = stateManager.clearStatusOverride('https://github.com/o/r/pull/1');
    expect(cleared).toBe(true);
    expect(stateManager.getStatusOverride('https://github.com/o/r/pull/1')).toBeUndefined();
  });

  it('should return false when clearing non-existent override', () => {
    expect(stateManager.clearStatusOverride('https://github.com/o/r/pull/99')).toBe(false);
  });

  it('should auto-clear override when PR has new activity', () => {
    stateManager.setStatusOverride('https://github.com/o/r/pull/1', 'needs_addressing', '2026-01-10T00:00:00Z');
    // PR was updated after the override was set
    const override = stateManager.getStatusOverride('https://github.com/o/r/pull/1', '2026-01-11T00:00:00Z');
    expect(override).toBeUndefined();
    // Override should be removed from state
    expect(stateManager.getStatusOverride('https://github.com/o/r/pull/1')).toBeUndefined();
  });

  it('should keep override when PR has no new activity', () => {
    stateManager.setStatusOverride('https://github.com/o/r/pull/1', 'needs_addressing', '2026-01-10T00:00:00Z');
    // PR updatedAt is same as when override was set
    const override = stateManager.getStatusOverride('https://github.com/o/r/pull/1', '2026-01-10T00:00:00Z');
    expect(override).toBeDefined();
    expect(override!.status).toBe('needs_addressing');
  });

  it('should keep override when no currentUpdatedAt is provided', () => {
    stateManager.setStatusOverride('https://github.com/o/r/pull/1', 'waiting_on_maintainer', '2026-01-10T00:00:00Z');
    const override = stateManager.getStatusOverride('https://github.com/o/r/pull/1');
    expect(override).toBeDefined();
    expect(override!.status).toBe('waiting_on_maintainer');
  });

  it('should overwrite an existing override', () => {
    stateManager.setStatusOverride('https://github.com/o/r/pull/1', 'needs_addressing', '2026-01-10T00:00:00Z');
    stateManager.setStatusOverride('https://github.com/o/r/pull/1', 'waiting_on_maintainer', '2026-01-12T00:00:00Z');
    const override = stateManager.getStatusOverride('https://github.com/o/r/pull/1');
    expect(override!.status).toBe('waiting_on_maintainer');
    expect(override!.lastActivityAt).toBe('2026-01-12T00:00:00Z');
  });
});

// ── getStats() exclusion filtering (#211) ──────────────────────────────────
describe('StateManager getStats exclusion filtering', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  it('should include repos in excludeRepos in merged/closed totals (#591)', () => {
    stateManager.updateRepoScore('owner/included', {
      mergedPRCount: 3,
      closedWithoutMergeCount: 1,
      stargazersCount: 100,
    });
    stateManager.updateRepoScore('owner/excluded', {
      mergedPRCount: 10,
      closedWithoutMergeCount: 5,
      stargazersCount: 100,
    });
    stateManager.updateConfig({ excludeRepos: ['owner/excluded'] });

    const stats = stateManager.getStats();
    // excludeRepos only affects issue discovery, not stats
    expect(stats.mergedPRs).toBe(13);
    expect(stats.closedPRs).toBe(6);
    expect(stats.totalTracked).toBe(2);
  });

  it('should include repos from excludeOrgs in stats (#591)', () => {
    stateManager.updateRepoScore('bad-org/repo-a', { mergedPRCount: 5, stargazersCount: 100 });
    stateManager.updateRepoScore('bad-org/repo-b', { mergedPRCount: 3, stargazersCount: 100 });
    stateManager.updateRepoScore('good-org/repo-c', { mergedPRCount: 2, stargazersCount: 100 });
    stateManager.updateConfig({ excludeOrgs: ['bad-org'] });

    const stats = stateManager.getStats();
    expect(stats.mergedPRs).toBe(10);
    expect(stats.totalTracked).toBe(3);
  });

  it('should work when excludeOrgs is undefined', () => {
    stateManager.updateRepoScore('owner/repo', { mergedPRCount: 2, stargazersCount: 100 });
    // excludeOrgs is not set (undefined) — should not crash
    const stats = stateManager.getStats();
    expect(stats.mergedPRs).toBe(2);
    expect(stats.totalTracked).toBe(1);
  });

  it('should not filter trustedProjects count by excludeRepos (#591)', () => {
    stateManager.addTrustedProject('owner/kept');
    stateManager.addTrustedProject('owner/excluded');
    stateManager.updateConfig({ excludeRepos: ['owner/excluded'] });

    const stats = stateManager.getStats();
    expect(stats.trustedProjects).toBe(2);
  });

  it('should not filter trustedProjects count by excludeOrgs (#591)', () => {
    stateManager.addTrustedProject('bad-org/repo-a');
    stateManager.addTrustedProject('bad-org/repo-b');
    stateManager.addTrustedProject('good-org/repo-c');
    stateManager.updateConfig({ excludeOrgs: ['bad-org'] });

    const stats = stateManager.getStats();
    expect(stats.trustedProjects).toBe(3);
  });

  it('should include excluded repos in mergeRate computation (#591)', () => {
    stateManager.updateRepoScore('owner/included', {
      mergedPRCount: 1,
      closedWithoutMergeCount: 1,
      stargazersCount: 100,
    });
    stateManager.updateRepoScore('owner/excluded', {
      mergedPRCount: 100,
      closedWithoutMergeCount: 0,
      stargazersCount: 100,
    });
    stateManager.updateConfig({ excludeRepos: ['owner/excluded'] });

    const stats = stateManager.getStats();
    // All repos included: 101 merged / 102 total = 99.0%
    expect(stats.mergeRate).toBe('99.0%');
  });

  it('should exclude repos with fewer than 50 stars or unknown star count', () => {
    stateManager.updateRepoScore('owner/big-repo', { mergedPRCount: 5, stargazersCount: 100 });
    stateManager.updateRepoScore('owner/small-repo', { mergedPRCount: 3, stargazersCount: 10 });
    stateManager.updateRepoScore('owner/no-stars', { mergedPRCount: 2 }); // stargazersCount undefined — excluded

    const stats = stateManager.getStats();
    expect(stats.mergedPRs).toBe(5); // only big-repo; small-repo (10 stars) and no-stars (undefined) excluded
    expect(stats.totalTracked).toBe(1);
  });

  it('should include repos with exactly 50 stars', () => {
    stateManager.updateRepoScore('owner/boundary-repo', { mergedPRCount: 4, stargazersCount: 50 });

    const stats = stateManager.getStats();
    expect(stats.mergedPRs).toBe(4);
    expect(stats.totalTracked).toBe(1);
  });

  it('should return all repos when no exclusions are set', () => {
    stateManager.updateRepoScore('a/b', { mergedPRCount: 2, stargazersCount: 100 });
    stateManager.updateRepoScore('c/d', { mergedPRCount: 1, stargazersCount: 100 });

    const stats = stateManager.getStats();
    expect(stats.mergedPRs).toBe(3);
    expect(stats.totalTracked).toBe(2);
  });

  it('should store stargazersCount via updateRepoScore (#216)', () => {
    stateManager.updateRepoScore('owner/repo', { mergedPRCount: 1, stargazersCount: 500 });
    const score = stateManager.getRepoScore('owner/repo');
    expect(score?.stargazersCount).toBe(500);
  });

  it('should update stargazersCount without affecting other fields (#216)', () => {
    stateManager.updateRepoScore('owner/repo', { mergedPRCount: 3, closedWithoutMergeCount: 1 });
    stateManager.updateRepoScore('owner/repo', { stargazersCount: 1000 });
    const score = stateManager.getRepoScore('owner/repo');
    expect(score?.stargazersCount).toBe(1000);
    expect(score?.mergedPRCount).toBe(3);
    expect(score?.closedWithoutMergeCount).toBe(1);
  });

  it('should store language via updateRepoScore (#677)', () => {
    stateManager.updateRepoScore('owner/repo', { mergedPRCount: 1, language: 'TypeScript' });
    const score = stateManager.getRepoScore('owner/repo');
    expect(score?.language).toBe('TypeScript');
  });

  it('should store null language (repo with no detected language) (#677)', () => {
    stateManager.updateRepoScore('owner/repo', { language: null });
    const score = stateManager.getRepoScore('owner/repo');
    expect(score?.language).toBeNull();
  });

  it('should not clobber language when updating other fields (#677)', () => {
    stateManager.updateRepoScore('owner/repo', { mergedPRCount: 2, language: 'Rust' });
    stateManager.updateRepoScore('owner/repo', { stargazersCount: 500 });
    const score = stateManager.getRepoScore('owner/repo');
    expect(score?.language).toBe('Rust');
    expect(score?.stargazersCount).toBe(500);
    expect(score?.mergedPRCount).toBe(2);
  });
});

// ── cleanupExcludedData (#591) ──────────────────────────────────────────────
describe('StateManager cleanupExcludedData', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  it('should remove matching repo from trustedProjects', () => {
    stateManager.addTrustedProject('owner/repo-a');
    stateManager.addTrustedProject('owner/repo-b');
    stateManager.cleanupExcludedData(['owner/repo-a'], []);

    expect(stateManager.getState().config.trustedProjects).toEqual(['owner/repo-b']);
  });

  it('should preserve repoScores for excluded repos (#591)', () => {
    stateManager.updateRepoScore('owner/repo-a', { mergedPRCount: 1 });
    stateManager.updateRepoScore('owner/repo-b', { mergedPRCount: 2 });
    stateManager.cleanupExcludedData(['owner/repo-a'], []);

    expect(stateManager.getState().repoScores['owner/repo-a']).toBeDefined();
    expect(stateManager.getState().repoScores['owner/repo-b']).toBeDefined();
  });

  it('should remove org repos from trustedProjects but preserve repoScores (#591)', () => {
    stateManager.addTrustedProject('bad-org/repo-a');
    stateManager.addTrustedProject('bad-org/repo-b');
    stateManager.addTrustedProject('good-org/repo-c');
    stateManager.updateRepoScore('bad-org/repo-a', { mergedPRCount: 1 });
    stateManager.updateRepoScore('bad-org/repo-b', { mergedPRCount: 2 });
    stateManager.updateRepoScore('good-org/repo-c', { mergedPRCount: 3 });

    stateManager.cleanupExcludedData([], ['bad-org']);

    expect(stateManager.getState().config.trustedProjects).toEqual(['good-org/repo-c']);
    expect(stateManager.getState().repoScores['bad-org/repo-a']).toBeDefined();
    expect(stateManager.getState().repoScores['bad-org/repo-b']).toBeDefined();
    expect(stateManager.getState().repoScores['good-org/repo-c']).toBeDefined();
  });

  it('should match repo name case-insensitively', () => {
    stateManager.addTrustedProject('facebook/react');
    stateManager.updateRepoScore('facebook/react', { mergedPRCount: 1 });

    stateManager.cleanupExcludedData(['Facebook/React'], []);

    expect(stateManager.getState().config.trustedProjects).toEqual([]);
    expect(stateManager.getState().repoScores['facebook/react']).toBeDefined();
  });

  it('should match org name case-insensitively', () => {
    stateManager.addTrustedProject('MyOrg/repo');
    stateManager.updateRepoScore('MyOrg/repo', { mergedPRCount: 1 });

    stateManager.cleanupExcludedData([], ['myorg']);

    expect(stateManager.getState().config.trustedProjects).toEqual([]);
    expect(stateManager.getState().repoScores['MyOrg/repo']).toBeDefined();
  });

  it('should be a no-op when no repos match', () => {
    stateManager.addTrustedProject('owner/repo');
    stateManager.updateRepoScore('owner/repo', { mergedPRCount: 1 });

    stateManager.cleanupExcludedData(['other/repo'], ['other-org']);

    expect(stateManager.getState().config.trustedProjects).toEqual(['owner/repo']);
    expect(stateManager.getState().repoScores['owner/repo']).toBeDefined();
  });

  it('should handle empty repos and orgs arrays', () => {
    stateManager.addTrustedProject('owner/repo');
    stateManager.cleanupExcludedData([], []);
    expect(stateManager.getState().config.trustedProjects).toEqual(['owner/repo']);
  });

  it('should handle both repos and orgs simultaneously', () => {
    stateManager.addTrustedProject('org-a/repo-1');
    stateManager.addTrustedProject('org-b/repo-2');
    stateManager.addTrustedProject('org-c/repo-3');
    stateManager.updateRepoScore('org-a/repo-1', { mergedPRCount: 1 });
    stateManager.updateRepoScore('org-b/repo-2', { mergedPRCount: 2 });
    stateManager.updateRepoScore('org-c/repo-3', { mergedPRCount: 3 });

    stateManager.cleanupExcludedData(['org-b/repo-2'], ['org-a']);

    expect(stateManager.getState().config.trustedProjects).toEqual(['org-c/repo-3']);
    // repoScores preserved for all repos (#591)
    expect(Object.keys(stateManager.getState().repoScores).sort()).toEqual([
      'org-a/repo-1',
      'org-b/repo-2',
      'org-c/repo-3',
    ]);
  });
});

describe('getStateManager / resetStateManager singleton', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-autopilot-test-'));
    resetStateManager();
  });

  afterEach(() => {
    resetStateManager();
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
  });

  it('should return a StateManager instance', () => {
    const sm = getStateManager();
    expect(sm).toBeInstanceOf(StateManager);
  });

  it('should return the same instance on subsequent calls', () => {
    const sm1 = getStateManager();
    const sm2 = getStateManager();
    expect(sm1).toBe(sm2);
  });

  it('should return a new instance after resetStateManager', () => {
    const sm1 = getStateManager();
    resetStateManager();
    const sm2 = getStateManager();
    expect(sm1).not.toBe(sm2);
  });
});

describe('StateManager initializeWithDefaults', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  it('should set username and mark setup complete', () => {
    stateManager.initializeWithDefaults('testuser');
    const state = stateManager.getState();
    expect(state.config.githubUsername).toBe('testuser');
    expect(state.config.setupComplete).toBe(true);
    expect(state.config.setupCompletedAt).toBeDefined();
    // Verify it's a valid ISO timestamp
    expect(new Date(state.config.setupCompletedAt!).toISOString()).toBe(state.config.setupCompletedAt);
  });

  it('should NOT overwrite existing config if setup already complete', () => {
    // First initialization
    stateManager.initializeWithDefaults('firstuser');
    const firstTimestamp = stateManager.getState().config.setupCompletedAt;

    // Second initialization attempt — should be a no-op
    stateManager.initializeWithDefaults('seconduser');
    const state = stateManager.getState();
    expect(state.config.githubUsername).toBe('firstuser');
    expect(state.config.setupCompletedAt).toBe(firstTimestamp);
  });

  it('should use sensible defaults', () => {
    stateManager.initializeWithDefaults('testuser');
    const state = stateManager.getState();
    expect(state.config.maxActivePRs).toBe(10);
    expect(state.config.languages).toEqual(['typescript', 'javascript']);
    expect(state.config.labels).toEqual(['good first issue', 'help wanted']);
  });

  it('should call save()', () => {
    const saveSpy = vi.spyOn(stateManager, 'save');
    stateManager.initializeWithDefaults('testuser');
    expect(saveSpy).toHaveBeenCalledOnce();
    saveSpy.mockRestore();
  });
});

describe('StateManager merged PRs', () => {
  let stateManager: StateManager;

  beforeEach(() => {
    stateManager = new StateManager(true);
  });

  describe('getMergedPRs', () => {
    it('returns empty array when no merged PRs stored', () => {
      expect(stateManager.getMergedPRs()).toEqual([]);
    });

    it('returns stored merged PRs', () => {
      const prs = [{ url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' }];
      stateManager.addMergedPRs(prs);
      expect(stateManager.getMergedPRs()).toEqual(prs);
    });
  });

  describe('pick snapshots (#1824)', () => {
    const issueUrl = 'https://github.com/a/b/issues/7';
    const snap = (url: string, grade = 7) => ({
      issueUrl: url,
      grade,
      recommendation: 'approve',
      source: 'vet' as const,
      capturedAt: '2025-06-01T00:00:00Z',
    });

    it('keeps the first prediction for an issue (case-insensitive)', () => {
      stateManager.recordPickSnapshots([snap(issueUrl, 5)]);
      stateManager.recordPickSnapshots([snap('https://github.com/A/B/issues/7', 8), snap(issueUrl, 9)]);
      expect(stateManager.getPickSnapshots()).toHaveLength(1);
      expect(stateManager.getPickSnapshots()[0].grade).toBe(5);
    });

    it('drops the oldest snapshots past MAX_PICK_SNAPSHOTS', () => {
      const many = Array.from({ length: MAX_PICK_SNAPSHOTS + 5 }, (_, i) => snap(`https://github.com/a/b/issues/${i}`));
      stateManager.recordPickSnapshots(many);
      const kept = stateManager.getPickSnapshots();
      expect(kept).toHaveLength(MAX_PICK_SNAPSHOTS);
      expect(kept[0].issueUrl).toBe('https://github.com/a/b/issues/5');
    });

    it('attaches the snapshot to merged and closed entries that close a vetted issue', () => {
      stateManager.recordPickSnapshots([snap(issueUrl)]);
      stateManager.addMergedPRs([
        { url: 'https://github.com/a/b/pull/1', title: 'm', mergedAt: '2025-06-10T00:00:00Z', issueUrl },
        { url: 'https://github.com/a/b/pull/2', title: 'other', mergedAt: '2025-06-09T00:00:00Z' },
      ]);
      stateManager.addClosedPRs([
        { url: 'https://github.com/a/b/pull/3', title: 'c', closedAt: '2025-06-10T00:00:00Z', issueUrl },
      ]);
      const [linked, unlinked] = stateManager.getMergedPRs();
      expect(linked.pick?.grade).toBe(7);
      expect(unlinked.pick).toBeUndefined();
      expect(stateManager.getClosedPRs()[0].pick?.issueUrl).toBe(issueUrl);
    });

    it('fills issueUrl, pick and review state on a re-seen entry without overwriting', () => {
      const url = 'https://github.com/a/b/pull/1';
      stateManager.addMergedPRs([{ url, title: 'm', mergedAt: '2025-06-10T00:00:00Z', lastCiStatus: 'passing' }]);
      stateManager.recordPickSnapshots([snap(issueUrl)]);
      stateManager.addMergedPRs([
        {
          url,
          title: 'm',
          mergedAt: '2025-06-10T00:00:00Z',
          issueUrl,
          lastReviewDecision: 'approved',
          lastCiStatus: 'failing',
        },
      ]);
      const [entry] = stateManager.getMergedPRs();
      expect(entry).toMatchObject({ issueUrl, lastReviewDecision: 'approved', lastCiStatus: 'passing' });
      expect(entry.pick?.grade).toBe(7);
    });
  });

  describe('addMergedPRs', () => {
    it('deduplicates by URL', () => {
      const pr1 = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };
      const pr1Dup = { url: 'https://github.com/a/b/pull/1', title: 'PR 1 updated', mergedAt: '2025-06-11T00:00:00Z' };
      const pr2 = { url: 'https://github.com/a/b/pull/2', title: 'PR 2', mergedAt: '2025-06-09T00:00:00Z' };

      stateManager.addMergedPRs([pr1]);
      stateManager.addMergedPRs([pr1Dup, pr2]);

      const result = stateManager.getMergedPRs();
      expect(result).toHaveLength(2);
      expect(result.map((p) => p.url)).toEqual(['https://github.com/a/b/pull/1', 'https://github.com/a/b/pull/2']);
      // Original title preserved (not overwritten by duplicate)
      expect(result.find((p) => p.url === pr1.url)?.title).toBe('PR 1');
    });

    it('sorts by mergedAt descending (newest first)', () => {
      const prs = [
        { url: 'https://github.com/a/b/pull/1', title: 'Old', mergedAt: '2025-01-01T00:00:00Z' },
        { url: 'https://github.com/a/b/pull/2', title: 'New', mergedAt: '2025-06-15T00:00:00Z' },
        { url: 'https://github.com/a/b/pull/3', title: 'Mid', mergedAt: '2025-03-10T00:00:00Z' },
      ];

      stateManager.addMergedPRs(prs);

      const result = stateManager.getMergedPRs();
      expect(result.map((p) => p.title)).toEqual(['New', 'Mid', 'Old']);
    });

    it('does nothing when passed empty array', () => {
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };
      stateManager.addMergedPRs([pr]);
      const before = stateManager.getMergedPRs();

      stateManager.addMergedPRs([]);

      expect(stateManager.getMergedPRs()).toEqual(before);
    });

    it('does nothing when all PRs are duplicates', () => {
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };
      stateManager.addMergedPRs([pr]);

      const saveSpy = vi.spyOn(stateManager, 'save');
      stateManager.addMergedPRs([pr]);
      // save is not called because no new PRs were added (early return)
      expect(saveSpy).not.toHaveBeenCalled();
      saveSpy.mockRestore();
    });

    it('initializes mergedPRs array when undefined', () => {
      // Force undefined state
      (stateManager as any).state.mergedPRs = undefined;
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };

      stateManager.addMergedPRs([pr]);

      expect(stateManager.getMergedPRs()).toHaveLength(1);
    });

    it('drops entries with invalid URLs and reports the count (#1120)', () => {
      const valid = { url: 'https://github.com/a/b/pull/1', title: 'Valid', mergedAt: '2025-06-10T00:00:00Z' };
      const bogus = { url: 'not-a-real-url', title: 'Bogus', mergedAt: '2025-06-09T00:00:00Z' };
      const nonGithub = {
        url: 'https://example.com/foo/bar/pull/1',
        title: 'Non-GitHub',
        mergedAt: '2025-06-08T00:00:00Z',
      };

      const result = stateManager.addMergedPRs([valid, bogus, nonGithub]);

      expect(result).toEqual({ added: 1, dropped: 2 });
      expect(stateManager.getMergedPRs()).toEqual([valid]);
    });

    it('returns added/dropped counts on a normal add', () => {
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };
      expect(stateManager.addMergedPRs([pr])).toEqual({ added: 1, dropped: 0 });
    });

    it('returns zero counts on empty input', () => {
      expect(stateManager.addMergedPRs([])).toEqual({ added: 0, dropped: 0 });
    });

    it('returns zero added when all inputs are duplicates of stored entries', () => {
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };
      stateManager.addMergedPRs([pr]);
      expect(stateManager.addMergedPRs([pr])).toEqual({ added: 0, dropped: 0 });
    });

    it('upgrades a stored minimal entry with ledger fields when re-seen richer (#1461)', () => {
      const minimal = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };
      stateManager.addMergedPRs([minimal]);

      const saveSpy = vi.spyOn(stateManager, 'save');
      const result = stateManager.addMergedPRs([
        {
          ...minimal,
          openedAt: '2025-06-01T00:00:00Z',
          firstMaintainerResponseAt: '2025-06-03T00:00:00Z',
        },
      ]);

      expect(result).toEqual({ added: 0, dropped: 0 });
      // Upgrade mutates state, so it must persist even with zero new entries
      expect(saveSpy).toHaveBeenCalled();
      saveSpy.mockRestore();

      const stored = stateManager.getMergedPRs();
      expect(stored).toHaveLength(1);
      expect(stored[0].openedAt).toBe('2025-06-01T00:00:00Z');
      expect(stored[0].firstMaintainerResponseAt).toBe('2025-06-03T00:00:00Z');
    });

    it('never overwrites existing ledger fields on a re-seen entry (#1461)', () => {
      const enriched = {
        url: 'https://github.com/a/b/pull/1',
        title: 'PR 1',
        mergedAt: '2025-06-10T00:00:00Z',
        openedAt: '2025-06-01T00:00:00Z',
        firstMaintainerResponseAt: '2025-06-03T00:00:00Z',
      };
      stateManager.addMergedPRs([enriched]);

      stateManager.addMergedPRs([
        {
          ...enriched,
          openedAt: '2024-01-01T00:00:00Z',
          firstMaintainerResponseAt: '2024-01-02T00:00:00Z',
        },
      ]);

      const stored = stateManager.getMergedPRs();
      expect(stored[0].openedAt).toBe('2025-06-01T00:00:00Z');
      expect(stored[0].firstMaintainerResponseAt).toBe('2025-06-03T00:00:00Z');
    });

    it('deduplicates by URL within a single input batch (#1461)', () => {
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', mergedAt: '2025-06-10T00:00:00Z' };
      const richer = { ...pr, openedAt: '2025-06-01T00:00:00Z' };

      const result = stateManager.addMergedPRs([pr, richer]);

      expect(result).toEqual({ added: 1, dropped: 0 });
      const stored = stateManager.getMergedPRs();
      expect(stored).toHaveLength(1);
      // The duplicate in the same batch upgraded the first occurrence
      expect(stored[0].openedAt).toBe('2025-06-01T00:00:00Z');
    });
  });

  describe('getMergedPRWatermark', () => {
    it('returns undefined when no merged PRs stored', () => {
      expect(stateManager.getMergedPRWatermark()).toBeUndefined();
    });

    it('returns most recent mergedAt (first element after sort)', () => {
      stateManager.addMergedPRs([
        { url: 'https://github.com/a/b/pull/1', title: 'Old', mergedAt: '2025-01-01T00:00:00Z' },
        { url: 'https://github.com/a/b/pull/2', title: 'New', mergedAt: '2025-06-15T00:00:00Z' },
      ]);

      expect(stateManager.getMergedPRWatermark()).toBe('2025-06-15T00:00:00Z');
    });

    it('returns undefined when mergedPRs is undefined', () => {
      (stateManager as any).state.mergedPRs = undefined;
      expect(stateManager.getMergedPRWatermark()).toBeUndefined();
    });

    it('returns undefined when most recent mergedAt is empty string', () => {
      (stateManager as any).state.mergedPRs = [{ url: 'https://github.com/a/b/pull/1', title: 'Bad', mergedAt: '' }];
      expect(stateManager.getMergedPRWatermark()).toBeUndefined();
    });
  });

  describe('getClosedPRs', () => {
    it('returns empty array when no closed PRs stored', () => {
      expect(stateManager.getClosedPRs()).toEqual([]);
    });

    it('returns stored closed PRs', () => {
      const prs = [{ url: 'https://github.com/a/b/pull/1', title: 'PR 1', closedAt: '2025-06-10T00:00:00Z' }];
      stateManager.addClosedPRs(prs);
      expect(stateManager.getClosedPRs()).toEqual(prs);
    });
  });

  describe('addClosedPRs', () => {
    it('deduplicates by URL', () => {
      const pr1 = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', closedAt: '2025-06-10T00:00:00Z' };
      const pr1Dup = { url: 'https://github.com/a/b/pull/1', title: 'PR 1 updated', closedAt: '2025-06-11T00:00:00Z' };
      const pr2 = { url: 'https://github.com/a/b/pull/2', title: 'PR 2', closedAt: '2025-06-09T00:00:00Z' };

      stateManager.addClosedPRs([pr1]);
      stateManager.addClosedPRs([pr1Dup, pr2]);

      const result = stateManager.getClosedPRs();
      expect(result).toHaveLength(2);
      expect(result.map((p) => p.url)).toEqual(['https://github.com/a/b/pull/1', 'https://github.com/a/b/pull/2']);
      // Original title preserved (not overwritten by duplicate)
      expect(result.find((p) => p.url === pr1.url)?.title).toBe('PR 1');
    });

    it('sorts by closedAt descending (newest first)', () => {
      const prs = [
        { url: 'https://github.com/a/b/pull/1', title: 'Old', closedAt: '2025-01-01T00:00:00Z' },
        { url: 'https://github.com/a/b/pull/2', title: 'New', closedAt: '2025-06-15T00:00:00Z' },
        { url: 'https://github.com/a/b/pull/3', title: 'Mid', closedAt: '2025-03-10T00:00:00Z' },
      ];

      stateManager.addClosedPRs(prs);

      const result = stateManager.getClosedPRs();
      expect(result.map((p) => p.title)).toEqual(['New', 'Mid', 'Old']);
    });

    it('does nothing when passed empty array', () => {
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', closedAt: '2025-06-10T00:00:00Z' };
      stateManager.addClosedPRs([pr]);
      const before = stateManager.getClosedPRs();

      stateManager.addClosedPRs([]);

      expect(stateManager.getClosedPRs()).toEqual(before);
    });

    it('does nothing when all PRs are duplicates', () => {
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', closedAt: '2025-06-10T00:00:00Z' };
      stateManager.addClosedPRs([pr]);

      const saveSpy = vi.spyOn(stateManager, 'save');
      stateManager.addClosedPRs([pr]);
      // save is not called because no new PRs were added (early return)
      expect(saveSpy).not.toHaveBeenCalled();
      saveSpy.mockRestore();
    });

    it('initializes closedPRs array when undefined', () => {
      // Force undefined state
      (stateManager as any).state.closedPRs = undefined;
      const pr = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', closedAt: '2025-06-10T00:00:00Z' };

      stateManager.addClosedPRs([pr]);

      expect(stateManager.getClosedPRs()).toHaveLength(1);
    });

    it('upgrades a stored minimal entry with ledger fields when re-seen richer (#1461)', () => {
      const minimal = { url: 'https://github.com/a/b/pull/1', title: 'PR 1', closedAt: '2025-06-10T00:00:00Z' };
      stateManager.addClosedPRs([minimal]);

      const result = stateManager.addClosedPRs([
        {
          ...minimal,
          openedAt: '2025-06-01T00:00:00Z',
          firstMaintainerResponseAt: '2025-06-03T00:00:00Z',
        },
      ]);

      expect(result).toEqual({ added: 0, dropped: 0 });
      const stored = stateManager.getClosedPRs();
      expect(stored).toHaveLength(1);
      expect(stored[0].openedAt).toBe('2025-06-01T00:00:00Z');
      expect(stored[0].firstMaintainerResponseAt).toBe('2025-06-03T00:00:00Z');
    });

    it('never overwrites existing ledger fields on a re-seen entry (#1461)', () => {
      const enriched = {
        url: 'https://github.com/a/b/pull/1',
        title: 'PR 1',
        closedAt: '2025-06-10T00:00:00Z',
        openedAt: '2025-06-01T00:00:00Z',
        firstMaintainerResponseAt: '2025-06-03T00:00:00Z',
      };
      stateManager.addClosedPRs([enriched]);

      stateManager.addClosedPRs([
        { ...enriched, openedAt: '2024-01-01T00:00:00Z', firstMaintainerResponseAt: '2024-01-02T00:00:00Z' },
      ]);

      const stored = stateManager.getClosedPRs();
      expect(stored[0].openedAt).toBe('2025-06-01T00:00:00Z');
      expect(stored[0].firstMaintainerResponseAt).toBe('2025-06-03T00:00:00Z');
    });

    it('drops entries with invalid URLs and reports the count (#1120)', () => {
      const valid = { url: 'https://github.com/a/b/pull/1', title: 'Valid', closedAt: '2025-06-10T00:00:00Z' };
      const bogus = { url: 'garbage', title: 'Bogus', closedAt: '2025-06-09T00:00:00Z' };

      const result = stateManager.addClosedPRs([valid, bogus]);

      expect(result).toEqual({ added: 1, dropped: 1 });
      expect(stateManager.getClosedPRs()).toEqual([valid]);
    });
  });

  describe('getClosedPRWatermark', () => {
    it('returns undefined when no closed PRs stored', () => {
      expect(stateManager.getClosedPRWatermark()).toBeUndefined();
    });

    it('returns most recent closedAt (first element after sort)', () => {
      stateManager.addClosedPRs([
        { url: 'https://github.com/a/b/pull/1', title: 'Old', closedAt: '2025-01-01T00:00:00Z' },
        { url: 'https://github.com/a/b/pull/2', title: 'New', closedAt: '2025-06-15T00:00:00Z' },
      ]);

      expect(stateManager.getClosedPRWatermark()).toBe('2025-06-15T00:00:00Z');
    });

    it('returns undefined when closedPRs is undefined', () => {
      (stateManager as any).state.closedPRs = undefined;
      expect(stateManager.getClosedPRWatermark()).toBeUndefined();
    });

    it('returns undefined when most recent closedAt is empty string', () => {
      (stateManager as any).state.closedPRs = [{ url: 'https://github.com/a/b/pull/1', title: 'Bad', closedAt: '' }];
      expect(stateManager.getClosedPRWatermark()).toBeUndefined();
    });
  });

  describe('closed ledger eviction (#1923)', () => {
    const url = 'https://github.com/a/b/pull/1';
    const other = 'https://github.com/a/b/pull/2';

    it('addMergedPRs removes a PR recorded closed that later merged, and the closed count drops', () => {
      stateManager.addClosedPRs([
        { url, title: 'reopened', closedAt: '2025-06-01T00:00:00Z' },
        { url: other, title: 'really closed', closedAt: '2025-06-02T00:00:00Z' },
      ]);
      expect(stateManager.getRepoScore('a/b')?.closedWithoutMergeCount).toBe(2);

      stateManager.addMergedPRs([{ url, title: 'reopened', mergedAt: '2025-06-10T00:00:00Z' }]);

      expect(stateManager.getClosedPRs().map((pr) => pr.url)).toEqual([other]);
      expect(stateManager.getRepoScore('a/b')).toMatchObject({ mergedPRCount: 1, closedWithoutMergeCount: 1 });
    });

    it('evictClosedPRs removes a PR seen open again and keeps the ones it was not given', () => {
      stateManager.addClosedPRs([
        { url, title: 'reopened', closedAt: '2025-06-01T00:00:00Z' },
        { url: other, title: 'really closed', closedAt: '2025-06-02T00:00:00Z' },
      ]);

      expect(stateManager.evictClosedPRs([url])).toBe(1);
      expect(stateManager.evictClosedPRs([url])).toBe(0);

      expect(stateManager.getClosedPRs().map((pr) => pr.url)).toEqual([other]);
      expect(stateManager.getRepoScore('a/b')?.closedWithoutMergeCount).toBe(1);
    });
  });

  describe('addClosedPRs merged-ledger guard (#1923)', () => {
    it('does not put back a merged PR when a backfill re-adds a pre-eviction copy of the closed ledger', () => {
      const url = 'https://github.com/a/b/pull/1';
      const other = 'https://github.com/a/b/pull/2';
      stateManager.addClosedPRs([
        { url, title: 'reopened', closedAt: '2025-06-01T00:00:00Z' },
        { url: other, title: 'really closed', closedAt: '2025-06-02T00:00:00Z' },
      ]);
      stateManager.addMergedPRs([{ url, title: 'reopened', mergedAt: '2025-06-10T00:00:00Z' }]);
      const staleClosedCopy = [
        { url, title: 'reopened', closedAt: '2025-06-01T00:00:00Z', openedAt: '2025-05-01T00:00:00Z' },
        { url: other, title: 'really closed', closedAt: '2025-06-02T00:00:00Z', openedAt: '2025-05-02T00:00:00Z' },
      ];

      // Backfill shape: upgrade an existing merged entry, then re-add the closed list read earlier.
      stateManager.addMergedPRs([
        { url, title: 'reopened', mergedAt: '2025-06-10T00:00:00Z', openedAt: '2025-05-01T00:00:00Z' },
      ]);
      const result = stateManager.addClosedPRs(staleClosedCopy);

      expect(result).toEqual({ added: 0, dropped: 0 });
      expect(stateManager.getClosedPRs()).toEqual([staleClosedCopy[1]]);
      expect(stateManager.getRepoScore('a/b')).toMatchObject({ mergedPRCount: 1, closedWithoutMergeCount: 1 });
    });

    it('skips a closed entry whose URL is already in the merged ledger', () => {
      const url = 'https://github.com/a/b/pull/1';
      stateManager.addMergedPRs([{ url, title: 'm', mergedAt: '2025-06-10T00:00:00Z' }]);

      expect(stateManager.addClosedPRs([{ url, title: 'm', closedAt: '2025-06-01T00:00:00Z' }])).toEqual({
        added: 0,
        dropped: 0,
      });

      expect(stateManager.getClosedPRs()).toEqual([]);
      expect(stateManager.getRepoScore('a/b')?.closedWithoutMergeCount).toBe(0);
    });
  });

  describe('markPRCommentsFetched / markPRLearningsExtracted (#867)', () => {
    const URL_M = 'https://github.com/a/b/pull/1';
    const URL_C = 'https://github.com/a/b/pull/2';

    beforeEach(() => {
      stateManager.addMergedPRs([{ url: URL_M, title: 'merged', mergedAt: '2026-01-01T00:00:00Z' }]);
      stateManager.addClosedPRs([{ url: URL_C, title: 'closed', closedAt: '2026-01-01T00:00:00Z' }]);
    });

    it('stamps commentsFetchedAt on the matching merged PR', () => {
      stateManager.markPRCommentsFetched(URL_M, '2026-04-26T00:00:00Z');
      expect(stateManager.getMergedPRs()[0].commentsFetchedAt).toBe('2026-04-26T00:00:00Z');
    });

    it('stamps commentsFetchedAt on the matching closed PR', () => {
      stateManager.markPRCommentsFetched(URL_C, '2026-04-26T00:00:00Z');
      expect(stateManager.getClosedPRs()[0].commentsFetchedAt).toBe('2026-04-26T00:00:00Z');
    });

    it('is a no-op when the URL matches no stored PR', () => {
      const before = JSON.stringify(stateManager.getState());
      stateManager.markPRCommentsFetched('https://github.com/a/b/pull/9999', '2026-04-26T00:00:00Z');
      expect(JSON.stringify(stateManager.getState())).toBe(before);
    });

    it('stamps learningsExtractedAt on the matching merged PR', () => {
      stateManager.markPRLearningsExtracted(URL_M, '2026-04-26T01:00:00Z');
      expect(stateManager.getMergedPRs()[0].learningsExtractedAt).toBe('2026-04-26T01:00:00Z');
    });

    it('stamps learningsExtractedAt on the matching closed PR', () => {
      stateManager.markPRLearningsExtracted(URL_C, '2026-04-26T01:00:00Z');
      expect(stateManager.getClosedPRs()[0].learningsExtractedAt).toBe('2026-04-26T01:00:00Z');
    });

    it('stamps the proposal time and machine on merged and closed PRs, dropping the machine when unknown (#2041)', () => {
      stateManager.markPRLearningsProposed(URL_M, '2026-04-26T02:00:00Z', 'machine-a');
      stateManager.markPRLearningsProposed(URL_C, '2026-04-26T02:00:00Z', 'machine-a');
      expect(stateManager.getMergedPRs()[0]).toMatchObject({
        learningsProposedAt: '2026-04-26T02:00:00Z',
        learningsProposedOn: 'machine-a',
      });
      expect(stateManager.getClosedPRs()[0].learningsProposedOn).toBe('machine-a');

      stateManager.markPRLearningsProposed(URL_M, '2026-04-27T02:00:00Z', undefined);
      expect(stateManager.getMergedPRs()[0].learningsProposedAt).toBe('2026-04-27T02:00:00Z');
      expect(stateManager.getMergedPRs()[0]).not.toHaveProperty('learningsProposedOn');
    });
  });

  describe('per-repo guidelines (#867)', () => {
    it('isGuidelinesAvailable returns false in local mode', () => {
      // Default StateManager constructed in this file is local-only.
      expect(stateManager.isGuidelinesAvailable()).toBe(false);
    });

    it('getGuidelines returns null in local mode', () => {
      expect(stateManager.getGuidelines('owner/repo')).toBeNull();
    });

    it('listGuidelinesRepos returns [] in local mode', () => {
      expect(stateManager.listGuidelinesRepos()).toEqual([]);
    });

    it('setGuidelines throws GuidelinesNotAvailableError in local mode', () => {
      expect(() => stateManager.setGuidelines('owner/repo', 'x')).toThrow(
        /Per-repo guidelines require Gist persistence/,
      );
    });

    it('deleteGuidelines throws GuidelinesNotAvailableError in local mode', () => {
      expect(() => stateManager.deleteGuidelines('owner/repo')).toThrow(/Per-repo guidelines require Gist persistence/);
    });

    it('records one review stamp per repo and returns undefined for a repo never reviewed (#1929)', () => {
      expect(stateManager.getGuidelinesReview('owner/repo')).toBeUndefined();
      stateManager.markGuidelinesReviewed('owner/repo', 'aa', '2026-11-19T10:00:00.000Z');
      stateManager.markGuidelinesReviewed('other/repo', 'bb', '2026-11-19T11:00:00.000Z');
      stateManager.markGuidelinesReviewed('owner/repo', 'cc', '2026-11-19T12:00:00.000Z');
      expect(stateManager.getGuidelinesReview('owner/repo')).toEqual({
        reviewedAt: '2026-11-19T12:00:00.000Z',
        sha256: 'cc',
      });
      expect(stateManager.getGuidelinesReview('other/repo')?.sha256).toBe('bb');
    });

    it('keeps one review stamp for a repo typed in different letter case (#2179)', () => {
      stateManager.markGuidelinesReviewed('Owner/Repo', 'aa', '2026-11-19T10:00:00.000Z');
      stateManager.markGuidelinesReviewed('owner/repo', 'bb', '2026-11-19T11:00:00.000Z');
      expect(stateManager.getGuidelinesReview('Owner/Repo')?.sha256).toBe('bb');
      expect(Object.keys(stateManager.getState().guidelinesReviews ?? {})).toEqual(['Owner/Repo']);
    });

    it('ignores an unreadable review entry on read and keeps the readable ones (#1929)', () => {
      stateManager.markGuidelinesReviewed('owner/repo', 'aa', '2026-11-19T10:00:00.000Z');
      const reviews = stateManager.getState().guidelinesReviews as Record<string, unknown>;
      reviews['bad/entry'] = { reviewedAt: 5 };
      expect(stateManager.getGuidelinesReview('bad/entry')).toBeUndefined();
      expect(stateManager.getGuidelinesReview('owner/repo')?.sha256).toBe('aa');
      stateManager.markGuidelinesReviewed('other/repo', 'bb', '2026-11-19T11:00:00.000Z');
      expect(Object.keys(stateManager.getState().guidelinesReviews ?? {})).toEqual([
        'owner/repo',
        'bad/entry',
        'other/repo',
      ]);
    });
  });
});

describe('StateManager Gist staleness marker (#1193)', () => {
  let manager: StateManager;
  let mockGistStore: {
    refreshFromGist: ReturnType<typeof vi.fn>;
    cachedFiles: Map<string, string>;
    lastRefreshError: Error | null;
  };

  beforeEach(() => {
    manager = new StateManager(true);
    mockGistStore = {
      refreshFromGist: vi.fn(),
      cachedFiles: new Map([
        [
          'state.json',
          JSON.stringify({
            version: 4,
            activeIssues: [],
            repoScores: {},
            config: {
              setupComplete: true,
              githubUsername: 'testuser',
              maxActivePRs: 10,
              dormantThresholdDays: 30,
              approachingDormantDays: 25,
              maxIssueAgeDays: 90,
              languages: ['typescript'],
              labels: ['good first issue'],
              excludeRepos: [],
              trustedProjects: [],
              minRepoScoreThreshold: 4,
              starredRepos: [],
              squashByDefault: true,
              minStars: 50,
              includeDocIssues: true,
              aiPolicyBlocklist: [],
              shelvedPRUrls: [],
              dismissedIssues: {},
              projectCategories: [],
              preferredOrgs: [],
            },
            lastRunAt: '2026-04-30T00:00:00.000Z',
          }),
        ],
      ]),
      lastRefreshError: null,
    };
    // Wire the mock gist store onto the manager (protected field).
    (manager as unknown as { gistStore: unknown }).gistStore = Object.assign(mockGistStore, { getGistId: () => 'g1' });
  });

  it('returns null when state is current', () => {
    expect(manager.getStateStaleness()).toBeNull();
  });

  it('sets a staleness marker when refreshFromGist fails', async () => {
    mockGistStore.refreshFromGist.mockResolvedValue({ status: 'error', error: new Error('mocked refresh failure') });
    mockGistStore.lastRefreshError = new Error('GitHub API: rate limited');

    await manager.refreshFromGist();

    const staleness = manager.getStateStaleness();
    expect(staleness).not.toBeNull();
    expect(staleness?.source).toBe('cache');
    expect(staleness?.reason).toContain('rate limited');
    expect(staleness?.detectedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(staleness?.lastSuccessfulRefresh).toBeNull();
  });

  it('clears the marker on a successful refresh', async () => {
    // Seed with a staleness marker first.
    mockGistStore.refreshFromGist.mockResolvedValueOnce({
      status: 'error',
      error: new Error('mocked refresh failure'),
    });
    mockGistStore.lastRefreshError = new Error('boom');
    await manager.refreshFromGist();
    expect(manager.getStateStaleness()).not.toBeNull();

    // Now a successful refresh.
    mockGistStore.refreshFromGist.mockResolvedValueOnce({ status: 'refreshed' });
    mockGistStore.lastRefreshError = null;
    await manager.refreshFromGist();

    expect(manager.getStateStaleness()).toBeNull();
  });

  it('sets a marker when a successful HTTP fetch returns a parse-invalid payload', async () => {
    mockGistStore.refreshFromGist.mockResolvedValue({ status: 'refreshed' });
    mockGistStore.cachedFiles.set('state.json', '{ not valid json');

    const refreshed = await manager.refreshFromGist();
    expect(refreshed).toBe(false);

    const staleness = manager.getStateStaleness();
    expect(staleness).not.toBeNull();
    expect(staleness?.reason).toMatch(/payload was invalid/);
  });

  it('throws the update error when the refreshed payload is from a newer release (#1951)', async () => {
    mockGistStore.refreshFromGist.mockResolvedValue({ status: 'refreshed' });
    mockGistStore.cachedFiles.set('state.json', JSON.stringify({ version: 5 }));

    await expect(manager.refreshFromGist()).rejects.toThrow(/Gist state was written by a newer oss-autopilot release/);
  });

  it('sets a marker when refreshFromGist returns true but state.json is missing', async () => {
    mockGistStore.refreshFromGist.mockResolvedValue({ status: 'refreshed' });
    mockGistStore.cachedFiles.delete('state.json');

    const refreshed = await manager.refreshFromGist();
    expect(refreshed).toBe(false);

    const staleness = manager.getStateStaleness();
    expect(staleness).not.toBeNull();
    expect(staleness?.reason).toContain('no state.json');
  });

  it('preserves an existing marker when the refresh is throttled (no new error)', async () => {
    // First, seed a marker via a real failure.
    mockGistStore.refreshFromGist.mockResolvedValueOnce({
      status: 'error',
      error: new Error('mocked refresh failure'),
    });
    mockGistStore.lastRefreshError = new Error('initial failure');
    await manager.refreshFromGist();
    const before = manager.getStateStaleness();
    expect(before).not.toBeNull();

    // Now simulate a throttled refresh (false return, no error).
    mockGistStore.refreshFromGist.mockResolvedValueOnce({
      status: 'error',
      error: new Error('mocked refresh failure'),
    });
    mockGistStore.lastRefreshError = null;
    await manager.refreshFromGist();

    // Marker should not have been cleared by a throttle.
    expect(manager.getStateStaleness()).toEqual(before);
  });
});

// StateManager-shaped stub for maybeCheckpoint tests (#1370). Outer scope to
// satisfy unicorn/consistent-function-scoping.
const makeCheckpointStub = (overrides: { isGistMode?: () => boolean; checkpoint?: ReturnType<typeof vi.fn> }) => {
  const checkpoint = overrides.checkpoint ?? vi.fn();
  return {
    checkpoint,
    isGistMode: overrides.isGistMode ?? (() => true),
    isChangeKept: () => true,
    checkpointNow: checkpoint,
    queuePush: (task: () => Promise<unknown>) => task(),
  } as unknown as StateManager;
};

describe('maybeCheckpoint (#1370)', () => {
  it('returns null without calling checkpoint when not in Gist mode', async () => {
    const checkpoint = vi.fn();
    const stub = makeCheckpointStub({ isGistMode: () => false, checkpoint });

    await expect(maybeCheckpoint(stub, 'test')).resolves.toBeNull();
    expect(checkpoint).not.toHaveBeenCalled();
  });

  it('returns the push-failed warning when checkpoint resolves false', async () => {
    const stub = makeCheckpointStub({ checkpoint: vi.fn().mockResolvedValue(false) });

    const warning = await maybeCheckpoint(stub, 'test');
    expect(warning).toMatch(/push failed after retry/);
    expect(warning).toMatch(/kept in state-unsynced\.json/);
    expect(warning).toMatch(/NOT synced/);
    expect(warning).not.toMatch(/will sync on the next/);
  });

  it('returns null when checkpoint resolves true', async () => {
    const stub = makeCheckpointStub({ checkpoint: vi.fn().mockResolvedValue(true) });

    await expect(maybeCheckpoint(stub, 'test')).resolves.toBeNull();
  });

  it('returns the failure warning (with the error message) when checkpoint throws', async () => {
    const stub = makeCheckpointStub({ checkpoint: vi.fn().mockRejectedValue(new Error('socket hang up')) });

    const warning = await maybeCheckpoint(stub, 'test');
    expect(warning).toMatch(/Gist checkpoint failed/);
    expect(warning).toMatch(/socket hang up/);
  });
});

const conflict = () => new GistConcurrencyError('"etag-a"', '"etag-b"');
const makeStub = (checkpoint: ReturnType<typeof vi.fn>, refreshFromGist: ReturnType<typeof vi.fn>) =>
  ({
    checkpoint,
    refreshFromGist,
    isGistMode: () => true,
    isChangeKept: () => false,
    hasOlderUnsyncedChange: () => false,
    checkpointNow: checkpoint,
    runMutation: (fn: () => Promise<unknown>) => fn(),
    queuePush: (task: () => Promise<unknown>) => task(),
  }) as unknown as StateManager;

describe('maybeCheckpoint Gist conflict recovery (audit 2026-10-30 H1)', () => {
  it('force-refreshes, re-applies the mutation, then pushes again on a cross-machine conflict', async () => {
    const checkpoint = vi.fn().mockRejectedValueOnce(conflict()).mockResolvedValueOnce(true);
    const refreshFromGist = vi.fn().mockResolvedValue(true);
    const reapply = vi.fn();

    await expect(maybeCheckpoint(makeStub(checkpoint, refreshFromGist), 'test', reapply)).resolves.toBeNull();

    expect(refreshFromGist).toHaveBeenCalledWith({ force: true });
    // Once before the first push (sibling-recovery guard), once after the refresh.
    expect(reapply).toHaveBeenCalledTimes(2);
    expect(checkpoint).toHaveBeenCalledTimes(2);
    // refresh, then re-apply, then the second push: any other order clobbers.
    expect(refreshFromGist.mock.invocationCallOrder[0]).toBeLessThan(reapply.mock.invocationCallOrder[1]);
    expect(reapply.mock.invocationCallOrder[1]).toBeLessThan(checkpoint.mock.invocationCallOrder[1]);
  });

  it('reports the mutation as NOT synced (no phantom retry) when the second push conflicts too', async () => {
    const checkpoint = vi.fn().mockRejectedValue(conflict());
    const refreshFromGist = vi.fn().mockResolvedValue(true);

    const warning = await maybeCheckpoint(makeStub(checkpoint, refreshFromGist), 'test', vi.fn());

    expect(checkpoint).toHaveBeenCalledTimes(2);
    expect(warning).toMatch(/Gist checkpoint failed/);
    expect(warning).toMatch(/NOT saved or synced: run the command again/);
    expect(warning).not.toMatch(/will retry/);
  });

  it('does not refresh or claim a retry when the caller passed no reapply', async () => {
    const checkpoint = vi.fn().mockRejectedValueOnce(conflict());
    const refreshFromGist = vi.fn();

    const warning = await maybeCheckpoint(makeStub(checkpoint, refreshFromGist), 'test');

    expect(refreshFromGist).not.toHaveBeenCalled();
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(warning).toMatch(/NOT saved or synced/);
  });

  it('skips the re-apply and reports not synced when the forced refresh fails', async () => {
    const checkpoint = vi.fn().mockRejectedValueOnce(conflict());
    const refreshFromGist = vi.fn().mockResolvedValue(false);
    const reapply = vi.fn();

    const warning = await maybeCheckpoint(makeStub(checkpoint, refreshFromGist), 'test', reapply);

    expect(reapply).toHaveBeenCalledTimes(1); // only the pre-push guard
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(warning).toMatch(/NOT saved or synced/);
  });

  it('says the mutation was LOST (not saved) when reapply throws after the refresh', async () => {
    const checkpoint = vi.fn().mockRejectedValueOnce(conflict());
    const refreshFromGist = vi.fn().mockResolvedValue(true);
    const reapply = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockImplementationOnce(() => {
        throw new Error('schema rejected');
      });

    const warning = await maybeCheckpoint(makeStub(checkpoint, refreshFromGist), 'test', reapply);

    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(warning).toMatch(/LOST/);
    expect(warning).toMatch(/schema rejected/);
    expect(warning).not.toMatch(/saved/);
  });

  it('a forced refresh outside any mutation refuses to discard un-pushed changes', async () => {
    const { manager, store } = makeManager();
    manager.dismissIssue('https://github.com/o/r/issues/7', '2026-10-31T00:00:00.000Z');
    expect(manager.hasUnpushedChanges()).toBe(true);

    await expect(manager.refreshFromGist({ force: true })).resolves.toBe(false);
    expect(store.refreshFromGist).not.toHaveBeenCalled();
    expect(manager.getIssueDismissedAt('https://github.com/o/r/issues/7')).toBe('2026-10-31T00:00:00.000Z');
  });

  it('a non-forced refresh pushes un-pushed changes before pulling (audit 2026-11-07 H1)', async () => {
    const { manager, store } = makeManager();
    const staged: string[] = [];
    Object.assign(store, {
      stageState: (state: unknown) => staged.push(JSON.stringify(state)),
      push: vi.fn().mockResolvedValue(true),
    });
    manager.dismissIssue('https://github.com/o/r/issues/7', '2026-10-31T00:00:00.000Z');

    await expect(manager.refreshFromGist()).resolves.toBe(true);
    expect(staged.at(-1)).toContain('https://github.com/o/r/issues/7');
    expect(manager.getStateStaleness()).toBeNull();
  });

  it('a non-forced refresh keeps un-pushed changes when the push-before-pull fails (audit 2026-11-07 H1)', async () => {
    const { manager, store } = makeManager();
    Object.assign(store, { stageState: vi.fn(), push: vi.fn().mockResolvedValue(false) });
    manager.dismissIssue('https://github.com/o/r/issues/7', '2026-10-31T00:00:00.000Z');

    await expect(manager.refreshFromGist()).resolves.toBe(false);
    expect(store.refreshFromGist).not.toHaveBeenCalled();
    expect(manager.getIssueDismissedAt('https://github.com/o/r/issues/7')).toBe('2026-10-31T00:00:00.000Z');
    expect(manager.hasUnpushedChanges()).toBe(true);
    expect(manager.getStateStaleness()?.reason).toMatch(/not pushed yet/);
  });

  it('skips the pull when a mutation started during the push-before-pull', async () => {
    const { manager, store } = makeManager();
    let release!: () => void;
    Object.assign(store, {
      stageState: vi.fn(),
      push: async () => {
        void manager.runMutation(() => new Promise<void>((resolve) => (release = resolve)));
        return true;
      },
    });
    manager.dismissIssue('https://github.com/o/r/issues/7', '2026-10-31T00:00:00.000Z');

    await expect(manager.refreshFromGist()).resolves.toBe(false);
    expect(store.refreshFromGist).not.toHaveBeenCalled();
    release();
  });

  it('forgetUnpushedChanges marks the saves disposable so a refresh may replace them', async () => {
    const { manager, store } = makeManager();
    manager.dismissIssue('https://github.com/o/r/issues/7', '2026-10-31T00:00:00.000Z');
    manager.forgetUnpushedChanges();
    expect(manager.hasUnpushedChanges()).toBe(false);

    await manager.refreshFromGist({ force: true });
    expect(store.refreshFromGist).toHaveBeenCalled();
  });

  it('non-conflict errors are not retried even with reapply', async () => {
    const checkpoint = vi.fn().mockRejectedValueOnce(new Error('socket hang up'));
    const refreshFromGist = vi.fn();

    const warning = await maybeCheckpoint(makeStub(checkpoint, refreshFromGist), 'test', vi.fn());

    expect(refreshFromGist).not.toHaveBeenCalled();
    expect(warning).toMatch(/socket hang up/);
  });
});

const makeManager = () => {
  const manager = new StateManager(true);
  const store = {
    refreshFromGist: vi.fn().mockResolvedValue({ status: 'refreshed' }),
    cachedFiles: new Map([['state.json', JSON.stringify(manager.getState())]]),
    lastRefreshError: null,
    getGistId: () => 'g1',
    syncedState: () => null,
  };
  (manager as unknown as { gistStore: unknown }).gistStore = store;
  return { manager, store };
};

describe('StateManager.runMutation blocks refreshFromGist mid-mutation (audit 2026-10-30 M2)', () => {
  it('a non-forced refresh is skipped while a mutation is in flight, and resumes after', async () => {
    const { manager, store } = makeManager();
    let inside: boolean | undefined;
    await manager.runMutation(async () => {
      inside = await manager.refreshFromGist();
    });
    expect(inside).toBe(false);
    expect(store.refreshFromGist).not.toHaveBeenCalled();

    await expect(manager.refreshFromGist()).resolves.toBe(true);
    expect(store.refreshFromGist).toHaveBeenCalledTimes(1);
  });

  it('a forced refresh (the conflict-recovery path) goes through mid-mutation', async () => {
    const { manager, store } = makeManager();
    await manager.runMutation(async () => {
      await expect(manager.refreshFromGist({ force: true })).resolves.toBe(true);
    });
    expect(store.refreshFromGist).toHaveBeenCalledWith({ force: true });
  });

  it('the guard is released when the mutation throws', async () => {
    const { manager, store } = makeManager();
    await expect(manager.runMutation(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(manager.refreshFromGist()).resolves.toBe(true);
    expect(store.refreshFromGist).toHaveBeenCalledTimes(1);
  });
});

describe('StateManager.checkpoint gistDegraded (#1510)', () => {
  const makeMockGistStore = (push: ReturnType<typeof vi.fn>) => ({
    stageState: vi.fn(),
    push,
    getGistId: () => 'g1',
    syncedState: () => null,
  });

  it('flips gistDegraded to true when push fails after retries', async () => {
    const manager = new StateManager(true);
    const mockGistStore = makeMockGistStore(vi.fn().mockResolvedValue(false));
    (manager as unknown as { gistStore: unknown }).gistStore = mockGistStore;

    expect(manager.isGistDegraded()).toBe(false);

    const pushed = await manager.checkpoint();

    expect(pushed).toBe(false);
    expect(manager.isGistDegraded()).toBe(true);
    expect(mockGistStore.stageState).toHaveBeenCalledTimes(1);
  });

  it('leaves gistDegraded false on a successful push', async () => {
    const manager = new StateManager(true);
    const mockGistStore = makeMockGistStore(vi.fn().mockResolvedValue(true));
    (manager as unknown as { gistStore: unknown }).gistStore = mockGistStore;

    const pushed = await manager.checkpoint();

    expect(pushed).toBe(true);
    expect(manager.isGistDegraded()).toBe(false);
  });

  it('flips gistDegraded to true and rethrows when a file is too large to sync', async () => {
    const manager = new StateManager(true);
    const mockGistStore = makeMockGistStore(vi.fn().mockRejectedValue(new GistFileSizeError('too big')));
    (manager as unknown as { gistStore: unknown }).gistStore = mockGistStore;

    await expect(manager.checkpoint()).rejects.toBeInstanceOf(GistFileSizeError);
    expect(manager.isGistDegraded()).toBe(true);
    expect(await maybeCheckpoint(manager, 'test')).toMatch(/Gist checkpoint failed.*too big/);
  });

  it('leaves gistDegraded untouched on a GistConcurrencyError', async () => {
    const manager = new StateManager(true);
    const mockGistStore = makeMockGistStore(vi.fn().mockRejectedValue(new GistConcurrencyError(null, null)));
    (manager as unknown as { gistStore: unknown }).gistStore = mockGistStore;

    await expect(manager.checkpoint()).rejects.toBeInstanceOf(GistConcurrencyError);
    expect(manager.isGistDegraded()).toBe(false);
  });

  it('clears gistDegraded on a successful push after a prior failure (#1510)', async () => {
    const push = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const manager = new StateManager(true);
    const mockGistStore = makeMockGistStore(push);
    (manager as unknown as { gistStore: unknown }).gistStore = mockGistStore;

    // A transient push failure latches degraded...
    await manager.checkpoint();
    expect(manager.isGistDegraded()).toBe(true);

    // ...but the next successful push proves the Gist is authoritative again
    // and must clear it, otherwise one blip degrades the process for its
    // whole lifetime and can trigger an unnecessary re-bootstrap.
    await manager.checkpoint();
    expect(manager.isGistDegraded()).toBe(false);
  });
});
