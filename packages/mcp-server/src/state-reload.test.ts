/**
 * Regression tests for the per-tool-call state reload and the
 * reload-reapply concurrency retry (#1439).
 *
 * A long-lived stdio MCP server used to load state once at boot and never
 * reload it. In local mode, any external CLI write bumped the state.json
 * mtime, and every subsequent MCP mutation failed the save-time
 * compare-and-swap with ConcurrencyError until process restart — the
 * baseline mtime only updates on a successful save or reload, neither of
 * which happened after the throw. Reads served boot-time state forever.
 *
 * The fix mirrors the dashboard server's contract (#1397): reload
 * externally-written state before every tool body (reloadIfChanged in
 * local mode, throttled refreshFromGist in gist mode), and on a
 * concurrency conflict reload once more and re-run the command's own
 * mutation — a second consecutive conflict surfaces as the normal error.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';

const {
  mockGetGitHubTokenAsync,
  mockEnsureGistPersistence,
  mockRunStatus,
  mockRunMove,
  mockStateManager,
  MockConcurrencyError,
  MockStateLockTimeoutError,
  MockNewerStateVersionError,
  MockGistConcurrencyError,
} = vi.hoisted(() => {
  // Stand-ins for the core error classes (the whole module is mocked, so
  // tools.ts's instanceof checks run against THESE classes).
  class MockConcurrencyError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'ConcurrencyError';
    }
  }
  class MockGistConcurrencyError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'GistConcurrencyError';
    }
  }
  // As in core: a lock timeout IS a ConcurrencyError.
  class MockStateLockTimeoutError extends MockConcurrencyError {
    constructor(message: string) {
      super(message);
      this.name = 'MockStateLockTimeoutError';
    }
  }
  class MockNewerStateVersionError extends Error {
    constructor(message: string, options?: ErrorOptions) {
      super(message, options);
      this.name = 'MockNewerStateVersionError';
    }
  }
  return {
    mockGetGitHubTokenAsync: vi.fn(),
    mockEnsureGistPersistence: vi.fn(),
    mockRunStatus: vi.fn(),
    mockRunMove: vi.fn(),
    mockStateManager: {
      getState: vi.fn(),
      isGistMode: vi.fn(),
      isGistDegraded: vi.fn(),
      needsGistBootstrap: vi.fn(),
      reloadIfChanged: vi.fn(),
      refreshFromGist: vi.fn(),
      runMutation: (fn: () => Promise<unknown>) => fn(),
    },
    MockConcurrencyError,
    MockStateLockTimeoutError,
    MockNewerStateVersionError,
    MockGistConcurrencyError,
  };
});

vi.mock('@oss-autopilot/core/commands', () => ({
  runDaily: vi.fn(),
  runStatus: mockRunStatus,
  runStrategy: vi.fn(),
  runEval: vi.fn(),
  runSearch: vi.fn(),
  runFeatures: vi.fn(),
  runVet: vi.fn(),
  runVerifyIssue: vi.fn(),
  runIssueThread: vi.fn(),
  runVetList: vi.fn(),
  runTrack: vi.fn(),
  runComplianceScore: vi.fn(),
  runRepoVet: vi.fn(),
  runComments: vi.fn(),
  runPost: vi.fn(),
  runClaim: vi.fn(),
  runConfig: vi.fn(),
  runInit: vi.fn(),
  runSetup: vi.fn(),
  runCheckSetup: vi.fn(),
  runStartup: vi.fn(),
  runDismiss: vi.fn(),
  runUndismiss: vi.fn(),
  runWorkClaim: vi.fn(),
  runWorkFinish: vi.fn(),
  runWorkRelease: vi.fn(),
  runWorkList: vi.fn(),
  runMove: mockRunMove,
  runGuidelinesList: vi.fn(),
  runStateShow: vi.fn(),
  runStateSync: vi.fn(),
  runStateUnlink: vi.fn(),
  runGuidelinesView: vi.fn(),
  runGuidelinesStore: vi.fn(),
  runGuidelinesReset: vi.fn(),
  runFetchCorpus: vi.fn(),
  MAX_SEARCH_RESULTS: 100,
  DEFAULT_SEARCH_RESULTS: 15,
  MAX_FEATURES_RESULTS: 100,
}));

vi.mock('@oss-autopilot/core', () => ({
  errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  fenceTitlesDeep: (value: unknown) => value,
  getStateManager: vi.fn(() => mockStateManager),
  getGitHubTokenAsync: mockGetGitHubTokenAsync,
  ensureGistPersistence: mockEnsureGistPersistence,
  unknownPersistenceModeWarning: () => null,
  renderGistWarning: (cause: unknown) => `Gist warning: ${String(cause)}`,
  peekStateNotices: () => [],
  takeStateNotices: () => [],
  getSetupKeys: () => ['username'],
  getConfigKeys: () => ['username'],
  getKeyTrust: () => 'preference',
  CONFIG_KEY_REGISTRY: [],
  ConcurrencyError: MockConcurrencyError,
  StateLockTimeoutError: MockStateLockTimeoutError,
  NewerStateVersionError: MockNewerStateVersionError,
  GistConcurrencyError: MockGistConcurrencyError,
  ConfigurationError: class ConfigurationError extends Error {},
}));

const PR_URL = 'https://github.com/octocat/hello-world/pull/42';

/**
 * Build a fresh server + client pair from a fresh module graph so the
 * module-level init memo in tools.ts starts clean for every test.
 */
async function freshClient(): Promise<Client> {
  const { createServer } = await import('./server.js');
  const server = createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'state-reload-test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

describe('per-tool-call state reload + concurrency retry (#1439)', () => {
  let client: Client;

  beforeEach(async () => {
    vi.resetModules();
    mockGetGitHubTokenAsync.mockReset().mockResolvedValue('test-token');
    mockEnsureGistPersistence.mockReset().mockResolvedValue('local-mode');
    mockRunStatus.mockReset();
    mockRunMove.mockReset();
    mockStateManager.getState.mockReset().mockReturnValue({ lastDigest: { openPRs: [], shelvedPRs: [] } });
    mockStateManager.isGistMode.mockReset().mockReturnValue(false);
    mockStateManager.isGistDegraded.mockReset().mockReturnValue(false);
    mockStateManager.needsGistBootstrap.mockReset().mockReturnValue(false);
    mockStateManager.reloadIfChanged.mockReset().mockReturnValue(false);
    mockStateManager.refreshFromGist.mockReset().mockResolvedValue(false);
    client = await freshClient();
  });

  afterEach(async () => {
    await client.close();
  });

  it('an external state.json write between two MCP calls does not brick the second mutation', async () => {
    // Simulated mtime CAS: the mutation conflicts iff an external write has
    // not been absorbed by a reload; reloadIfChanged absorbs it — exactly
    // the StateManager contract (reloadIfChanged updates the mtime baseline).
    let externalWritePending = false;
    mockStateManager.reloadIfChanged.mockImplementation(() => {
      const hadExternalWrite = externalWritePending;
      externalWritePending = false;
      return hadExternalWrite;
    });
    mockRunMove.mockImplementation(async () => {
      if (externalWritePending) throw new MockConcurrencyError('state.json was modified by another process');
      return { url: PR_URL, target: 'shelved', description: 'Shelved' };
    });

    const first = await client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });
    expect(first.isError).toBeFalsy();

    // External CLI write lands between the two MCP calls. Pre-fix, every
    // mutation from here on failed with ConcurrencyError until restart.
    externalWritePending = true;

    const second = await client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });
    expect(second.isError).toBeFalsy();
    // The pre-body reload absorbed the write — no conflict, no retry needed.
    expect(mockRunMove).toHaveBeenCalledTimes(2);
  });

  it('a conflict during the body reloads and retries once, producing a clean success', async () => {
    mockRunMove
      .mockRejectedValueOnce(new MockConcurrencyError('state.json was modified by another process'))
      .mockResolvedValueOnce({ url: PR_URL, target: 'shelved', description: 'Shelved' });

    const result = await client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });

    expect(result.isError).toBeFalsy();
    const payload = JSON.parse((result.content as Array<{ text: string }>)[0].text);
    expect(payload.description).toBe('Shelved');
    expect(payload.gistInitWarning).toBeUndefined();
    expect(mockRunMove).toHaveBeenCalledTimes(2);
    // Reload ran before the first attempt AND again before the retry.
    expect(mockStateManager.reloadIfChanged).toHaveBeenCalledTimes(2);
  });

  it('a second consecutive conflict surfaces as the normal error result', async () => {
    mockRunMove.mockRejectedValue(new MockConcurrencyError('sustained contention'));

    const result = await client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain('sustained contention');
    // Exactly one retry — no retry loop.
    expect(mockRunMove).toHaveBeenCalledTimes(2);
  });

  it('non-concurrency errors are not retried', async () => {
    mockRunMove.mockRejectedValueOnce(new Error('GitHub API rate limit'));

    const result = await client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain('GitHub API rate limit');
    expect(mockRunMove).toHaveBeenCalledTimes(1);
  });

  it('read-only tools reload before serving — stale reads were part of #1439', async () => {
    mockRunStatus.mockResolvedValueOnce({ ok: true });

    await client.callTool({ name: 'status', arguments: {} });

    expect(mockStateManager.reloadIfChanged).toHaveBeenCalledTimes(1);
    expect(mockStateManager.reloadIfChanged.mock.invocationCallOrder[0]).toBeLessThan(
      mockRunStatus.mock.invocationCallOrder[0],
    );
  });

  it('resource reads reload state too', async () => {
    mockRunStatus.mockResolvedValueOnce({ ok: true });

    const result = await client.readResource({ uri: 'oss://status' });

    expect(result.contents).toHaveLength(1);
    expect(mockStateManager.reloadIfChanged).toHaveBeenCalledTimes(1);
  });

  it('a resource read serves cached state when the reload fails: it changes nothing (#1951)', async () => {
    mockStateManager.reloadIfChanged.mockImplementation(() => {
      throw new Error('EIO: i/o error, read');
    });
    mockRunStatus.mockResolvedValueOnce({ ok: true });

    const result = await client.readResource({ uri: 'oss://status' });

    expect(result.contents).toHaveLength(1);
  });

  it('a resource read still fails on state from a newer release (#1951)', async () => {
    mockStateManager.reloadIfChanged.mockImplementation(() => {
      throw new MockNewerStateVersionError('update this client');
    });

    await expect(client.readResource({ uri: 'oss://status' })).rejects.toThrow(/update this client/);
  });

  it('gist mode refreshes (throttled inside GistStateStore) instead of reading the local file', async () => {
    mockEnsureGistPersistence.mockResolvedValue('gist');
    mockStateManager.isGistMode.mockReturnValue(true);
    mockRunStatus.mockResolvedValueOnce({ ok: true });

    const result = await client.callTool({ name: 'status', arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(mockStateManager.refreshFromGist).toHaveBeenCalledTimes(1);
    expect(mockStateManager.reloadIfChanged).not.toHaveBeenCalled();
  });

  it('GistConcurrencyError is retried once like ConcurrencyError', async () => {
    mockEnsureGistPersistence.mockResolvedValue('gist');
    mockStateManager.isGistMode.mockReturnValue(true);
    mockRunMove
      .mockRejectedValueOnce(new MockGistConcurrencyError('Gist was modified concurrently'))
      .mockResolvedValueOnce({ url: PR_URL, target: 'shelved', description: 'Shelved' });

    const result = await client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });

    expect(result.isError).toBeFalsy();
    expect(mockRunMove).toHaveBeenCalledTimes(2);
    expect(mockStateManager.refreshFromGist).toHaveBeenCalledTimes(2);
    // The retry must bypass the 30s refresh throttle the first reload just
    // stamped, or it re-runs against the same stale baseline (audit M1).
    expect(mockStateManager.refreshFromGist).toHaveBeenLastCalledWith({ force: true });
  });

  it('a failed Gist refresh never fails the call — degraded read serves cached state', async () => {
    mockEnsureGistPersistence.mockResolvedValue('gist');
    mockStateManager.isGistMode.mockReturnValue(true);
    mockStateManager.refreshFromGist.mockRejectedValue(new Error('socket hang up'));
    mockRunStatus.mockResolvedValueOnce({ ok: true });

    const result = await client.callTool({ name: 'status', arguments: {} });

    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as Array<{ text: string }>)[0].text).ok).toBe(true);
  });

  // #1951: serving old in-memory state after these ends in writing it over newer data.
  it('a local state file reload failure fails the call with the real error', async () => {
    mockStateManager.reloadIfChanged.mockImplementation(() => {
      throw new Error('EIO: i/o error, read');
    });

    const result = await client.callTool({ name: 'status', arguments: {} });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain('EIO: i/o error');
    expect(mockRunStatus).not.toHaveBeenCalled();
  });

  it('Gist state from a newer release fails the call instead of serving cached state', async () => {
    mockEnsureGistPersistence.mockResolvedValue('gist');
    mockStateManager.isGistMode.mockReturnValue(true);
    mockStateManager.refreshFromGist.mockRejectedValue(new MockNewerStateVersionError('update this client'));

    const result = await client.callTool({ name: 'status', arguments: {} });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain('update this client');
    expect(mockRunStatus).not.toHaveBeenCalled();
  });

  describe('when the reload finds that Gist init no longer holds', () => {
    const move = () => client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });
    const payloadOf = (result: Awaited<ReturnType<typeof move>>) =>
      JSON.parse((result.content as Array<{ text: string }>)[0].text) as Record<string, unknown>;
    /** How many inits had run when each body started. */
    let initsAtBody: number[];

    beforeEach(async () => {
      initsAtBody = [];
      mockRunMove.mockImplementation(async () => {
        initsAtBody.push(mockEnsureGistPersistence.mock.calls.length);
        return { url: PR_URL };
      });
      await move();
    });

    /** Another process moved state.json away: the reload lands on the offline copy. */
    function joinedElsewhere(): void {
      mockStateManager.reloadIfChanged.mockReturnValueOnce(true);
      mockStateManager.isGistDegraded.mockReturnValueOnce(true);
    }

    it('connects to a Gist another process joined before the body runs, not on the next call', async () => {
      joinedElsewhere();
      mockEnsureGistPersistence.mockResolvedValue('gist');
      expect(payloadOf(await move())).toEqual({ url: PR_URL });
      expect(initsAtBody).toEqual([1, 2]);
    });

    it('warns in that very response when it cannot connect', async () => {
      joinedElsewhere();
      mockEnsureGistPersistence.mockResolvedValue('no-token');
      expect(payloadOf(await move()).gistInitWarning).toMatch(/no-token/);
    });

    it('does the same for the reload after a conflict', async () => {
      mockStateManager.reloadIfChanged.mockReturnValueOnce(false).mockReturnValueOnce(true);
      mockStateManager.isGistDegraded.mockReturnValueOnce(true);
      mockRunMove.mockRejectedValueOnce(new MockConcurrencyError('switched to Gist sync'));
      mockEnsureGistPersistence.mockResolvedValue('gist');
      expect(payloadOf(await move())).toEqual({ url: PR_URL });
      expect(initsAtBody).toEqual([1, 2]);
    });

    it('bootstraps again when the Gist was deleted', async () => {
      mockStateManager.isGistMode.mockReturnValue(true);
      mockStateManager.needsGistBootstrap.mockReturnValueOnce(true);
      mockEnsureGistPersistence.mockResolvedValue('gist');
      expect(payloadOf(await move())).toEqual({ url: PR_URL });
      expect(initsAtBody).toEqual([1, 2]);
    });

    it('does not try twice in one call when init itself was degraded', async () => {
      joinedElsewhere();
      mockEnsureGistPersistence.mockResolvedValue('degraded');
      await move();
      expect(mockEnsureGistPersistence).toHaveBeenCalledTimes(2);
      mockStateManager.isGistMode.mockReturnValue(true);
      mockStateManager.needsGistBootstrap.mockReturnValue(true);
      await move();
      expect(mockEnsureGistPersistence).toHaveBeenCalledTimes(3);
    });
  });

  it('a state lock timeout is not retried: a reload cannot free the lock', async () => {
    mockRunMove.mockRejectedValue(new MockStateLockTimeoutError('State file is locked by another process'));

    const result = await client.callTool({ name: 'move', arguments: { prUrl: PR_URL, target: 'shelved' } });

    expect(result.isError).toBe(true);
    expect((result.content as Array<{ text: string }>)[0].text).toContain('locked by another process');
    expect(mockRunMove).toHaveBeenCalledTimes(1);
    expect(mockStateManager.reloadIfChanged).toHaveBeenCalledTimes(1);
  });
});
