/**
 * The dashboard refresh against a real server and a real StateManager under
 * the isolated test home (#2149, #2150, #2187). Only the GitHub fetch, the
 * token getters and the Gist calls are faked: which of the three callers
 * starts a refresh, what it reloads first and what the next request sees are
 * the behaviour under test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  servers: [] as import('node:http').Server[],
  fetchDashboardData: vi.fn(),
  getGitHubToken: vi.fn((): string | null => null),
  refetchGitHubToken: vi.fn(async (): Promise<string | null> => null),
  ensureGistPersistence: vi.fn(async () => 'degraded'),
  maybeCheckpoint: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock('node:http', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:http')>();
  return {
    ...actual,
    createServer: (handler: import('node:http').RequestListener) => {
      const server = actual.createServer(handler);
      mocks.servers.push(server);
      return server;
    },
  };
});

vi.mock('../core/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/index.js')>()),
  getGitHubToken: mocks.getGitHubToken,
  refetchGitHubToken: mocks.refetchGitHubToken,
  ensureGistPersistence: mocks.ensureGistPersistence,
  maybeCheckpoint: mocks.maybeCheckpoint,
}));

vi.mock('./dashboard-data.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dashboard-data.js')>()),
  fetchDashboardData: mocks.fetchDashboardData,
}));

import * as http from 'node:http';
import { getStateManager, resetStateManager, StateManager } from '../core/index.js';
import { ConfigurationError } from '../core/errors.js';
import { makeDailyDigest } from '../core/test-utils.js';
import type { DashboardFetchResult } from './dashboard-data.js';
import { getDashboardPidPath, startDashboardServer } from './dashboard-server.js';

const CACHED_AT = '2026-01-01T00:00:00.000Z';
const SAVED_BY_CLI_AT = '2026-01-01T12:00:00.000Z';
const FETCHED_AT = '2026-01-02T00:00:00.000Z';
const SIGNALS = ['SIGINT', 'SIGTERM'] as const;

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: { lastUpdated?: string; error?: string; code?: string };
}

/** Set up afresh for each test. */
const env = {
  assetsDir: '',
  base: '',
  signalListeners: [] as Array<ReturnType<typeof process.listeners>>,
};

function fetched(): DashboardFetchResult {
  return {
    digest: makeDailyDigest({ generatedAt: FETCHED_AT }),
    commentedIssues: [],
    allMergedPRs: [],
    allClosedPRs: [],
    partialFailures: [],
  };
}

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

async function start(token: string | null): Promise<void> {
  await startDashboardServer({ token, assetsDir: env.assetsDir, port: 0, open: false });
  const address = mocks.servers.at(-1)?.address();
  if (!address || typeof address === 'string') throw new Error('server is not listening');
  env.base = `http://127.0.0.1:${address.port}`;
}

/** The Host and Origin checks know the requested port, 0, not the one the OS chose. */
function request(method: string, urlPath: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(env.base + urlPath, { method, headers: { host: 'localhost:0', ...headers } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: JSON.parse(body) as Reply['body'] });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const getData = () => request('GET', '/api/data');

/** The data age the page would show after loading now. */
async function shownAge(): Promise<string | undefined> {
  const { body } = await getData();
  return body.lastUpdated;
}

/** POST /api/refresh with the CSRF token of an earlier GET, or of a new one. */
async function postRefresh(earlier?: Reply): Promise<Reply> {
  const primed = earlier ?? (await getData());
  const csrf = String(primed.headers['x-csrf-token']);
  return request('POST', '/api/refresh', { origin: 'http://localhost:0', 'x-csrf-token': csrf });
}

/** What a `daily` in a terminal does: load the state file, change it, save it. */
function saveDailyRunFromCli(): void {
  const cli = new StateManager();
  cli.setLastDigest(makeDailyDigest({ generatedAt: SAVED_BY_CLI_AT }));
}

/** GitHub answers 401 to `old` and accepts any other token. */
function rejectOldToken(): void {
  mocks.fetchDashboardData.mockImplementation(async (token: string) => {
    if (token === 'old') throw httpError(401, 'Bad credentials');
    return fetched();
  });
}

/** gh has a new login; the real refetchGitHubToken also caches it for the getter. */
function logInAgain(): void {
  mocks.refetchGitHubToken.mockImplementationOnce(async () => {
    mocks.getGitHubToken.mockReturnValue('new');
    return 'new';
  });
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.fetchDashboardData.mockReset().mockImplementation(async () => fetched());
  mocks.getGitHubToken.mockReset().mockReturnValue(null);
  mocks.refetchGitHubToken.mockReset().mockResolvedValue(null);
  mocks.ensureGistPersistence.mockReset().mockResolvedValue('degraded');
  mocks.maybeCheckpoint.mockReset().mockResolvedValue(null);
  env.assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-refresh-'));
  env.signalListeners = SIGNALS.map((signal) => process.listeners(signal));
  resetStateManager();
  const manager = getStateManager();
  manager.setLastDigest(makeDailyDigest({ generatedAt: CACHED_AT }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of mocks.servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
  }
  // startDashboardServer registers shutdown handlers it never removes.
  for (const [index, signal] of SIGNALS.entries()) {
    const added = process.listeners(signal).filter((listener) => !env.signalListeners[index].includes(listener));
    for (const listener of added) process.removeListener(signal, listener);
  }
  fs.rmSync(getDashboardPidPath(), { force: true });
  fs.rmSync(env.assetsDir, { recursive: true, force: true });
  resetStateManager();
});

describe('one refresh at a time (#2149)', () => {
  it("joins the page's refresh to the one startup began", async () => {
    let finish!: () => void;
    mocks.fetchDashboardData.mockReturnValueOnce(
      new Promise<DashboardFetchResult>((resolve) => {
        finish = () => resolve(fetched());
      }),
    );
    await start('tok');
    // Runs after the server's own handler, which has asked for the refresh by then.
    let received = 0;
    mocks.servers.at(-1)?.on('request', (req) => {
      if (req.url === '/api/refresh') received++;
    });
    const page = postRefresh();
    const secondTab = postRefresh();
    await vi.waitFor(() => expect(received).toBe(2));
    finish();

    const replies = await Promise.all([page, secondTab]);

    expect(replies.map((reply) => reply.status)).toEqual([200, 200]);
    expect(replies.map((reply) => reply.body.lastUpdated)).toEqual([FETCHED_AT, FETCHED_AT]);
    expect(mocks.fetchDashboardData).toHaveBeenCalledTimes(1);
  });

  it('starts a new one after the last has settled, failed or not', async () => {
    await start(null);
    mocks.getGitHubToken.mockReturnValue('tok');
    mocks.fetchDashboardData.mockRejectedValueOnce(new Error('GitHub is down'));

    const failed = await postRefresh();
    expect(failed.status).toBe(500);
    const next = await postRefresh();
    expect(next.status).toBe(200);
    expect(mocks.fetchDashboardData).toHaveBeenCalledTimes(2);
  });
});

describe('a daily run in a terminal (#2149)', () => {
  it('shows on the next load', async () => {
    await start(null);
    expect(await shownAge()).toBe(CACHED_AT);

    saveDailyRunFromCli();

    expect(await shownAge()).toBe(SAVED_BY_CLI_AT);
  });

  it('shows even when the refresh that reloaded it then fails', async () => {
    await start(null);
    const primed = await getData();
    mocks.getGitHubToken.mockReturnValue('tok');
    mocks.fetchDashboardData.mockRejectedValue(new Error('GitHub is down'));
    saveDailyRunFromCli();

    const failed = await postRefresh(primed);
    expect(failed.status).toBe(500);

    expect(await shownAge()).toBe(SAVED_BY_CLI_AT);
  });
});

describe('startup refresh (#2187)', () => {
  it('serves what it fetched', async () => {
    await start('tok');

    await vi.waitFor(async () => expect(await shownAge()).toBe(FETCHED_AT));
    expect(mocks.fetchDashboardData).toHaveBeenCalledWith('tok');
  });

  it('fetches nothing without a token', async () => {
    await start(null);

    expect(await shownAge()).toBe(CACHED_AT);
    expect(mocks.fetchDashboardData).not.toHaveBeenCalled();
  });

  it('records a failure for the page', async () => {
    mocks.fetchDashboardData.mockRejectedValueOnce(new Error('GitHub is down'));
    await start('tok');

    await vi.waitFor(async () => {
      const reply = await getData();
      expect(reply.headers['x-dashboard-stale-reason']).toBe('refresh-failed: GitHub is down');
    });
  });

  it('reloads state another process wrote before it fetches', async () => {
    const manager = getStateManager();
    saveDailyRunFromCli();
    const seen: Array<string | undefined> = [];
    mocks.fetchDashboardData.mockImplementationOnce(async () => {
      seen.push(manager.getState().lastDigest?.generatedAt);
      return fetched();
    });

    await start('tok');

    await vi.waitFor(() => expect(seen).toEqual([SAVED_BY_CLI_AT]));
  });

  it('tries to recover a Gist setup that fell back to local state, before it fetches', async () => {
    const steps: string[] = [];
    const manager = getStateManager();
    manager.updateConfig({ persistence: 'gist' });
    mocks.ensureGistPersistence.mockImplementation(async () => {
      steps.push('recover');
      return 'degraded';
    });
    mocks.fetchDashboardData.mockImplementation(async () => {
      steps.push('fetch');
      return fetched();
    });

    await start('tok');

    await vi.waitFor(() => expect(steps).toEqual(['recover', 'fetch']));
    expect(mocks.ensureGistPersistence).toHaveBeenCalledWith('tok');
  });

  it('in Gist mode pushes before it pulls, and pushes what it fetched', async () => {
    const steps: string[] = [];
    const manager = getStateManager();
    vi.spyOn(manager, 'isGistMode').mockReturnValue(true);
    vi.spyOn(manager, 'getGistHealth').mockReturnValue({ mode: 'gist', degraded: null });
    vi.spyOn(manager, 'hasUnpushedChanges').mockReturnValue(true);
    vi.spyOn(manager, 'refreshFromGist').mockImplementation(async () => {
      steps.push('pull');
      return false;
    });
    mocks.maybeCheckpoint.mockImplementation(async () => {
      steps.push('push');
      return null;
    });
    mocks.fetchDashboardData.mockImplementation(async () => {
      steps.push('fetch');
      return fetched();
    });

    await start('tok');

    await vi.waitFor(() => expect(steps).toEqual(['push', 'pull', 'fetch', 'push']));
  });
});

describe('a changed GitHub token (#2150)', () => {
  it('retries once with the token gh has now, and keeps using it', async () => {
    rejectOldToken();
    logInAgain();
    await start('old');
    await vi.waitFor(async () => expect(await shownAge()).toBe(FETCHED_AT));

    const reply = await postRefresh();

    expect(reply.status).toBe(200);
    expect(mocks.fetchDashboardData.mock.calls.map(([token]) => token as string)).toEqual(['old', 'new', 'new']);
    expect(mocks.refetchGitHubToken).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['gh has the same token', 'old'],
    ['gh has none', null],
  ])('tells the page to log in when %s, without fetching again', async (_label, fromGh) => {
    rejectOldToken();
    await start(null);
    mocks.getGitHubToken.mockReturnValue('old');
    mocks.refetchGitHubToken.mockResolvedValue(fromGh);

    const reply = await postRefresh();

    expect(reply.status).toBe(401);
    expect(reply.body).toEqual({ code: 'AUTH_REQUIRED', error: expect.stringContaining('gh auth login') });
    expect(mocks.fetchDashboardData).toHaveBeenCalledTimes(1);
  });

  it('stops after one retry when the renewed token is rejected too', async () => {
    mocks.fetchDashboardData.mockRejectedValue(httpError(401, 'Bad credentials'));
    await start(null);
    mocks.getGitHubToken.mockReturnValue('old');
    mocks.refetchGitHubToken.mockResolvedValue('new');

    const reply = await postRefresh();

    expect(reply.status).toBe(401);
    expect(mocks.fetchDashboardData).toHaveBeenCalledTimes(2);
  });

  it('does not ask gh when the failure is not about the token', async () => {
    mocks.fetchDashboardData.mockRejectedValue(httpError(403, 'API rate limit exceeded'));
    await start(null);
    mocks.getGitHubToken.mockReturnValue('tok');

    const reply = await postRefresh();

    expect(reply.body.code).toBe('RATE_LIMITED');
    expect(mocks.refetchGitHubToken).not.toHaveBeenCalled();
  });

  it('picks up a login made after the server started without a token', async () => {
    await start(null);
    mocks.refetchGitHubToken.mockResolvedValue('first-login');

    const reply = await postRefresh();

    expect(reply.status).toBe(200);
    expect(mocks.fetchDashboardData).toHaveBeenCalledWith('first-login');
  });

  it('hands the renewed token to Gist recovery the rejected one had halted', async () => {
    rejectOldToken();
    logInAgain();
    mocks.ensureGistPersistence.mockRejectedValueOnce(new ConfigurationError('no gist scope'));
    const manager = getStateManager();
    manager.updateConfig({ persistence: 'gist' });
    // Past the 30s recovery throttle on every look, so each reload may retry.
    let now = Date.parse('2030-01-01T00:00:00Z');
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 31_000));

    await start('old');
    await vi.waitFor(async () => expect(await shownAge()).toBe(FETCHED_AT));
    await getData();

    expect(mocks.ensureGistPersistence).toHaveBeenLastCalledWith('new');
  });
});
