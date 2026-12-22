/**
 * One dashboard server per machine (#2201): a server that binds its port but
 * finds another healthy server recorded in the PID file stops before it
 * fetches anything, so the launcher that started it reuses the other one.
 * Four `dashboard launch` runs at once used to leave four servers running.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeAgentState } from '../core/test-utils.js';
import type { DailyDigest } from '../core/types.js';

const mockServer = {
  listen: vi.fn((_port: number, _host: string, cb: () => void) => cb()),
  close: vi.fn((cb?: () => void) => cb?.()),
  on: vi.fn(),
  once: vi.fn(),
};

vi.mock('node:http', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:http')>()),
  createServer: vi.fn(() => mockServer),
}));

const mockStateManager = {
  getState: vi.fn(),
  getMergedPRs: vi.fn().mockReturnValue([]),
  getClosedPRs: vi.fn().mockReturnValue([]),
  reloadIfChanged: vi.fn().mockReturnValue(false),
  isGistMode: vi.fn().mockReturnValue(false),
  isGistDegraded: vi.fn().mockReturnValue(false),
  refreshFromGist: vi.fn().mockResolvedValue(false),
  hasUnpushedChanges: vi.fn().mockReturnValue(false),
  runMutation: (fn: () => Promise<unknown>) => fn(),
  getStateStaleness: vi.fn().mockReturnValue(null),
  getGistHealth: vi.fn(() => ({ mode: 'local', degraded: null })),
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-single-'));

vi.mock('../core/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../core/index.js')>();
  return {
    getStateManager: vi.fn(() => mockStateManager),
    getGitHubToken: vi.fn(() => 'test-token'),
    refetchGitHubToken: vi.fn(async () => null),
    getDataDir: vi.fn(() => dataDir),
    getCLIVersion: vi.fn(() => '3.46.0'),
    applyStatusOverrides: vi.fn((prs: unknown[]) => prs),
    maybeCheckpoint: vi.fn().mockResolvedValue(null),
    ensureGistPersistence: vi.fn().mockResolvedValue('local-mode'),
    classifyAttentionBucket: actual.classifyAttentionBucket,
    CRITICAL_STATUSES: actual.CRITICAL_STATUSES,
    shouldAutoUnshelve: actual.shouldAutoUnshelve,
    toShelvedPRRef: vi.fn((pr: unknown) => pr),
  };
});

const mockFetchDashboardData = vi.fn();
vi.mock('./dashboard-data.js', async (importActual) => {
  const actual = await importActual<typeof import('./dashboard-data.js')>();
  return {
    fetchDashboardData: (...args: unknown[]) => mockFetchDashboardData(...args),
    computePRsByRepo: vi.fn(() => ({})),
    computeTopRepos: vi.fn(() => []),
    getMonthlyData: vi.fn(() => ({ monthlyMerged: {}, monthlyClosed: {}, monthlyOpened: {} })),
    buildDashboardStats: vi.fn(() => ({ activePRs: 0, shelvedPRs: 0, mergedPRs: 0, closedPRs: 0, mergeRate: '0%' })),
    storedToMergedPRs: vi.fn(() => []),
    storedToClosedPRs: vi.fn(() => []),
    reconcileShelvePartition: actual.reconcileShelvePartition,
    isDormantShelved: actual.isDormantShelved,
  };
});

const mockClaim = vi.fn();
vi.mock('./dashboard-process.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dashboard-process.js')>()),
  claimDashboardServerInfo: (...args: unknown[]) => mockClaim(...args),
}));

const mockOpenInBrowser = vi.fn();
vi.mock('./startup.js', () => ({ openInBrowser: (...args: unknown[]) => mockOpenInBrowser(...args) }));

const { startDashboardServer } = await import('./dashboard-server.js');

const digest: DailyDigest = {
  generatedAt: '2026-01-15T12:00:00Z',
  openPRs: [],
  needsAddressingPRs: [],
  waitingOnMaintainerPRs: [],
  recentlyClosedPRs: [],
  recentlyMergedPRs: [],
  shelvedPRs: [],
  autoUnshelvedPRs: [],
  summary: { totalActivePRs: 0, totalNeedingAttention: 0, totalMergedAllTime: 0, mergeRate: 0 },
};

describe('a dashboard server that finds another one recorded (#2201)', () => {
  let assetsDir: string;
  let consoleError: ReturnType<typeof vi.spyOn>;

  beforeAll(() => {
    assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-single-assets-'));
    fs.writeFileSync(path.join(assetsDir, 'index.html'), '<html></html>');
    consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterAll(() => {
    consoleError.mockRestore();
    fs.rmSync(assetsDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockStateManager.getState.mockReturnValue(makeAgentState({ lastDigest: digest }));
  });

  it('records itself and starts its GitHub refresh when it claims the PID file', async () => {
    mockClaim.mockResolvedValue(null);
    mockFetchDashboardData.mockRejectedValue(new Error('offline'));

    await startDashboardServer({ port: 4300, assetsDir, token: 'test-token', open: false });

    expect(mockClaim).toHaveBeenCalledWith(
      expect.objectContaining({ pid: process.pid, port: 4300, version: '3.46.0' }),
    );
    expect(mockServer.close).not.toHaveBeenCalled();
    // The refresh runs in the background once the port is bound.
    await vi.waitFor(() => expect(mockFetchDashboardData).toHaveBeenCalledWith('test-token'));
    process.removeAllListeners('SIGINT');
    process.removeAllListeners('SIGTERM');
  });

  it('stops without fetching, naming the server that is already running', async () => {
    mockClaim.mockResolvedValue({ port: 4300, url: 'http://127.0.0.1:4300' });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    await startDashboardServer({ port: 4301, assetsDir, token: 'test-token', open: false });

    expect(mockServer.listen).toHaveBeenCalledWith(4301, '127.0.0.1', expect.any(Function));
    expect(mockServer.close).toHaveBeenCalledTimes(1);
    expect(mockFetchDashboardData).not.toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      expect.stringContaining('Another dashboard server is already running at http://127.0.0.1:4300; this one stops.'),
    );
    // `dashboard serve` in a terminal still learns where the dashboard is.
    expect(consoleLog).toHaveBeenCalledWith('Dashboard already running at http://127.0.0.1:4300');
    expect(mockOpenInBrowser).not.toHaveBeenCalled();
    consoleLog.mockRestore();
  });

  it('opens the running server in the browser when asked to open one', async () => {
    mockClaim.mockResolvedValue({ port: 4300, url: 'http://127.0.0.1:4300' });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});

    await startDashboardServer({ port: 4301, assetsDir, token: 'test-token', open: true });

    expect(mockOpenInBrowser).toHaveBeenCalledWith('http://127.0.0.1:4300');
    consoleLog.mockRestore();
  });
});
