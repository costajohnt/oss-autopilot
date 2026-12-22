/**
 * Tests for status command
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../core/index.js', () => ({
  getStateManager: vi.fn(),
}));

import { getStateManager } from '../core/index.js';
import { runStatus } from './status.js';
import { isoAt } from '../core/pacing.js';

const mockGetStateManager = vi.mocked(getStateManager);

describe('runStatus', () => {
  const mockStats = {
    mergedPRs: 5,
    closedPRs: 2,
    activeIssues: 0,
    trustedProjects: 1,
    mergeRate: '71.4%',
    needsResponse: 0,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStateManager.mockReturnValue({
      getStats: vi.fn().mockReturnValue(mockStats),
      getState: vi.fn().mockReturnValue({
        // The last save; status must not report it as a run (#2184).
        lastRunAt: '2026-01-15T10:00:00Z',
        lastDigestAt: '2026-01-15T09:30:00Z',
      }),
      getStateStaleness: vi.fn().mockReturnValue(null),
    } as any);
  });

  it('should return status data', async () => {
    const result = await runStatus({});

    expect(result).toEqual(
      expect.objectContaining({
        stats: expect.objectContaining({ mergedPRs: 5 }),
        lastRunAt: '2026-01-15T09:30:00Z',
      }),
    );
  });

  it('should exclude totalTracked from output', async () => {
    mockGetStateManager.mockReturnValue({
      getStats: vi.fn().mockReturnValue({ ...mockStats, totalTracked: 11 }),
      getState: vi.fn().mockReturnValue({
        lastRunAt: '2026-01-15T10:00:00Z',
      }),
      getStateStaleness: vi.fn().mockReturnValue(null),
    } as any);

    const result = await runStatus({});

    expect((result.stats as any).totalTracked).toBeUndefined();
  });

  describe('offline mode', () => {
    it('should include offline and lastUpdated when --offline is set', async () => {
      mockGetStateManager.mockReturnValue({
        getStats: vi.fn().mockReturnValue(mockStats),
        getState: vi.fn().mockReturnValue({
          lastRunAt: '2026-01-15T10:00:00Z',
          lastDigestAt: '2026-01-15T09:30:00Z',
        }),
        getStateStaleness: vi.fn().mockReturnValue(null),
      } as any);

      const result = await runStatus({ offline: true });

      expect(result.offline).toBe(true);
      expect(result.lastUpdated).toBe('2026-01-15T09:30:00Z');
    });

    it('reports no run time when daily never ran, although the state was saved (#2184)', async () => {
      mockGetStateManager.mockReturnValue({
        getStats: vi.fn().mockReturnValue(mockStats),
        getState: vi.fn().mockReturnValue({ lastRunAt: '2026-01-15T10:00:00Z' }),
        getStateStaleness: vi.fn().mockReturnValue(null),
      } as any);

      const result = await runStatus({ offline: true });

      expect(result.offline).toBe(true);
      expect(result).not.toHaveProperty('lastUpdated');
      expect(result).not.toHaveProperty('lastRunAt');
    });

    it('should not include offline fields when --offline is not set', async () => {
      const result = await runStatus({});

      expect(result.offline).toBeUndefined();
      expect(result.lastUpdated).toBeUndefined();
    });
  });

  describe('pacing caps (#1911)', () => {
    it('shows the count against a set cap', async () => {
      const createdAt = isoAt(Date.now() - 60 * 60 * 1000);
      mockGetStateManager.mockReturnValue({
        getStats: vi.fn().mockReturnValue(mockStats),
        getState: vi.fn().mockReturnValue({
          lastRunAt: '2026-01-15T10:00:00Z',
          config: { githubUsername: 'me', maxNewPrsPerDay: 5 },
          lastDigest: { openPRs: [{ url: 'https://github.com/o/r/pull/1', createdAt }] },
        }),
        getStateStaleness: vi.fn().mockReturnValue(null),
      } as any);

      const result = await runStatus({});

      expect(result.pacing).toEqual({ prs: { cap: 5, count: 1, atCap: false, freesAt: null }, countedAt: null });
    });

    it('adds nothing when no cap is set', async () => {
      const result = await runStatus({});
      expect(result).not.toHaveProperty('pacing');
    });
  });

  describe('Gist staleness warnings (#1193)', () => {
    it('emits a structured warning when getStateStaleness returns a marker', async () => {
      mockGetStateManager.mockReturnValue({
        getStats: vi.fn().mockReturnValue(mockStats),
        getState: vi.fn().mockReturnValue({ lastRunAt: '2026-01-15T10:00:00Z' }),
        getStateStaleness: vi.fn().mockReturnValue({
          source: 'cache',
          reason: 'GitHub API: rate limited',
          lastSuccessfulRefresh: '2026-04-30T10:00:00Z',
          detectedAt: '2026-04-30T17:00:00Z',
        }),
      } as any);

      const result = await runStatus({});

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings?.[0]).toMatchObject({
        phase: 'gist-staleness',
        operation: 'state refresh',
        timestamp: '2026-04-30T17:00:00Z',
        details: { source: 'cache', lastSuccessfulRefresh: '2026-04-30T10:00:00Z' },
      });
      expect(result.warnings?.[0].message).toContain('rate limited');
    });

    it('omits warnings when state is not stale', async () => {
      const result = await runStatus({});
      expect(result.warnings).toBeUndefined();
    });
  });
});
