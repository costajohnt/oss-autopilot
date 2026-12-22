/**
 * Writes whose reply is lost (#2196), against a fake GitHub server: the real
 * Octokit client with its retry and throttling plugins sends real requests,
 * and the server carries a write out before it answers 502, drops the
 * connection or breaks off mid-reply. Each must be carried out exactly once.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOctokit } from '../core/github.js';
import { GIST_DESCRIPTION, GistStateStore, STATE_FILE_NAME, type OctokitLike } from '../core/gist-state-store.js';
import { getGistIdPath } from '../core/paths.js';
import { createFreshState } from '../core/state-persistence.js';
import { fakeOctokit, type FakeWorld } from '../test-lib/fake-fork-github.js';
import { runClaim, runPost } from './comments.js';
import { runForkPrune } from './fork-prune.js';

const API = 'https://api.github.com';
const TOKEN = 'ghp_fake';
const ISSUE_URL = 'https://github.com/owner/repo/issues/7';
const ISSUE_PATH = '/repos/owner/repo/issues/7';
/**
 * The plugins wait seconds between writes and before a retry. Those waits are
 * divided by this; what is sent, and in what order, stays the same.
 */
const WAIT_DIVISOR = 100;
const TIMEOUT_MS = 30_000;

/** What the server does with a write: `502`, `drop` and `cut` carry it out and lose the reply. */
type Outcome = 'ok' | '502' | 'drop' | 'cut' | 'secondary-limit';

interface Reply {
  status: number;
  data?: unknown;
  headers?: Record<string, string>;
}

interface Gist {
  id: string;
  description: string;
  public: boolean;
  created_at: string;
  files: Record<string, { filename: string; content: string }>;
}

interface Comment {
  html_url: string;
  body: string;
  created_at: string;
  user: { id: number; login: string };
}

const emptyFake = () => ({
  comments: [] as Comment[],
  gists: [] as Gist[],
  world: { login: 'me', forks: [], openPRHeads: [] } as FakeWorld,
  /** Outcome of each write in order; `ok` after the last one. */
  outcomes: [] as Outcome[],
  writes: 0,
  /** How many of the next reads answer 502. */
  failingReads: 0,
  /** Every read after the first write answers 502. */
  isDownAfterWrite: false,
  /** `METHOD /path` of every request. */
  requests: [] as string[],
});
const fake = emptyFake();

const countOf = (request: string) => fake.requests.filter((r) => r === request).length;
const NOT_FOUND: Reply = { status: 404, data: { message: 'Not Found' } };
const BAD_GATEWAY: Reply = { status: 502, data: { message: 'Server Error' } };

/** The current time as GitHub writes it, in whole seconds. */
function timestamp(): string {
  const now = new Date();
  now.setMilliseconds(0);
  return now.toISOString();
}

function createGist(body: Record<string, unknown>): Reply {
  const files = Object.entries(body.files as Record<string, { content: string }>);
  const gist: Gist = {
    id: `gist-${fake.gists.length + 1}`,
    description: String(body.description),
    public: Boolean(body.public),
    created_at: timestamp(),
    files: Object.fromEntries(files.map(([filename, { content }]) => [filename, { filename, content }])),
  };
  fake.gists.push(gist);
  return { status: 201, data: gist };
}

function createComment(body: Record<string, unknown>): Reply {
  const comment = {
    html_url: `${ISSUE_URL}#issuecomment-${fake.comments.length + 1}`,
    body: String(body.body),
    created_at: timestamp(),
    user: { id: 1, login: 'me' },
  };
  fake.comments.push(comment);
  return { status: 201, data: comment };
}

/** The fork a `/repos/{owner}/{repo}` path names, when it exists. */
function forkAt(path: string): { owner: string; repo: string } | undefined {
  const name = /^\/repos\/([^/]+\/[^/]+)$/.exec(path)?.[1];
  if (!name || fake.world.forks.every((f) => f.repo !== name)) return undefined;
  const [owner, repo] = name.split('/', 2);
  return { owner, repo };
}

/** Carry a write out and return the reply GitHub would send. */
async function write(method: string, path: string, body: Record<string, unknown>): Promise<Reply> {
  if (method === 'POST') return path === '/gists' ? createGist(body) : createComment(body);
  const gist = fake.gists.find((g) => path === `/gists/${g.id}`);
  if (method === 'PATCH' && gist) {
    const files = Object.entries(body.files as Record<string, { content: string }>);
    for (const [filename, { content }] of files) gist.files[filename] = { filename, content };
    return { status: 200, data: gist };
  }
  const fork = forkAt(path);
  if (method !== 'DELETE' || !fork) return NOT_FOUND;
  await fakeOctokit(fake.world).repos.delete(fork);
  return { status: 204 };
}

async function read(path: string): Promise<Reply> {
  if (path === '/user')
    return { status: 200, data: { id: 1, login: 'me' }, headers: { 'x-oauth-scopes': 'delete_repo' } };
  if (path === ISSUE_PATH) return { status: 200, data: { title: 'Fix it', labels: [] } };
  if (path === `${ISSUE_PATH}/comments`) return { status: 200, data: fake.comments };
  if (path === '/gists') return { status: 200, data: fake.gists };
  const gist = fake.gists.find((g) => path === `/gists/${g.id}`);
  if (gist) return { status: 200, data: gist };
  const fork = forkAt(path);
  if (!fork) return NOT_FOUND;
  const { data } = await fakeOctokit(fake.world).repos.get(fork);
  return { status: 200, data };
}

async function query(body: Record<string, unknown>): Promise<Reply> {
  const { graphql } = fakeOctokit(fake.world);
  const data = await graphql(String(body.query), body.variables as Record<string, unknown>);
  return { status: 200, data: { data } };
}

function send(res: http.ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers });
  res.end(reply.data === undefined ? undefined : JSON.stringify(reply.data));
}

/** Answer a write that was carried out, or lose its reply. */
function answerWrite(res: http.ServerResponse, reply: Reply, outcome: Outcome): void {
  if (outcome === 'drop') {
    res.destroy();
  } else if (outcome === 'cut') {
    res.writeHead(reply.status, { 'content-type': 'application/json', 'content-length': '5000' });
    res.write('{"html_', () => res.destroy());
  } else {
    send(res, outcome === '502' ? BAD_GATEWAY : reply);
  }
}

async function bodyOf(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString();
  return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
}

/** Whether the next read answers 502; uses up one of `failingReads`. */
function shouldFailRead(): boolean {
  if (fake.isDownAfterWrite && fake.writes > 0) return true;
  if (fake.failingReads === 0) return false;
  fake.failingReads -= 1;
  return true;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await bodyOf(req);
  const { method = '' } = req;
  const { pathname } = new URL(req.url ?? '/', API);
  fake.requests.push(`${method} ${pathname}`);

  const isQuery = pathname === '/graphql';
  if (isQuery || method === 'GET') {
    const isFailing = shouldFailRead();
    const answer = isQuery ? query : () => read(pathname);
    send(res, isFailing ? BAD_GATEWAY : await answer(body));
    return;
  }

  const outcome = fake.outcomes[fake.writes] ?? 'ok';
  fake.writes += 1;
  if (outcome === 'secondary-limit') {
    const message = 'You have exceeded a secondary rate limit';
    send(res, { status: 403, data: { message }, headers: { 'retry-after': '1' } });
    return;
  }
  answerWrite(res, await write(method, pathname, body), outcome);
}

const server = http.createServer((req, res) => {
  void handle(req, res);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const realFetch = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    realFetch(`http://127.0.0.1:${port}${url.slice(API.length)}`, init),
  );
  const realSetTimeout = setTimeout;
  vi.stubGlobal('setTimeout', (run: (...args: unknown[]) => void, ms = 0, ...args: unknown[]) =>
    realSetTimeout(run, ms / WAIT_DIVISOR, ...args),
  );
  vi.stubEnv('GITHUB_TOKEN', TOKEN);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  server.closeAllConnections();
  await new Promise((resolve) => {
    server.close(resolve);
  });
});

beforeEach(() => {
  Object.assign(fake, emptyFake());
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(getGistIdPath(), { force: true });
});

describe('post and claim when the reply is lost (#2196)', () => {
  it.each<Outcome>(['502', 'drop', 'cut'])(
    'post leaves one comment and reports it after: %s',
    async (outcome) => {
      fake.outcomes = [outcome];
      const out = await runPost({ url: ISSUE_URL, message: 'Thanks!\n' });
      expect(fake.comments).toHaveLength(1);
      expect(out.commentUrl).toBe(fake.comments[0].html_url);
    },
    TIMEOUT_MS,
  );

  it(
    'claim leaves one comment and reports it',
    async () => {
      fake.outcomes = ['502'];
      const out = await runClaim({ issueUrl: ISSUE_URL });
      expect(fake.comments).toHaveLength(1);
      expect(out.commentUrl).toBe(fake.comments[0].html_url);
    },
    TIMEOUT_MS,
  );

  it(
    'claim says the issue is untracked when the lookup fails too',
    async () => {
      fake.outcomes = ['502'];
      fake.isDownAfterWrite = true;
      await expect(runClaim({ issueUrl: ISSUE_URL })).rejects.toThrow(/not recorded as claimed locally/);
      expect(fake.comments).toHaveLength(1);
    },
    TIMEOUT_MS,
  );

  it.each<[string, Outcome]>([
    ['repeats a post rejected by a secondary rate limit, which stored nothing', 'ok'],
    ['does not repeat a post whose reply is lost after a rate-limit retry', '502'],
  ])(
    '%s',
    async (_name, afterLimit) => {
      fake.outcomes = ['secondary-limit', afterLimit];
      const out = await runPost({ url: ISSUE_URL, message: 'Thanks!' });
      expect(countOf(`POST ${ISSUE_PATH}/comments`)).toBe(2);
      expect(fake.comments).toHaveLength(1);
      expect(out.commentUrl).toBe(fake.comments[0].html_url);
    },
    TIMEOUT_MS,
  );
});

const gistStore = () => new GistStateStore(getOctokit(TOKEN) as unknown as OctokitLike);

describe('creating the state Gist when the reply is lost (#2196)', () => {
  it.each<Outcome>(['502', 'drop', 'cut'])(
    'setup makes one Gist and uses it after: %s',
    async (outcome) => {
      fake.outcomes = [outcome];
      const result = await gistStore().bootstrap();
      expect(fake.gists).toHaveLength(1);
      expect(result).toMatchObject({ gistId: fake.gists[0].id, created: true });
      expect(result.degraded).toBeUndefined();
      expect(fs.readFileSync(getGistIdPath(), 'utf8')).toBe(fake.gists[0].id);
    },
    TIMEOUT_MS,
  );

  it.each<Outcome>(['502', 'cut'])(
    'migration makes one Gist holding the local state and counts as migrated after: %s',
    async (outcome) => {
      const local = createFreshState();
      local.config.githubUsername = 'me';
      fake.outcomes = [outcome];
      const result = await gistStore().bootstrapWithMigration(local);
      expect(fake.gists).toHaveLength(1);
      expect(fake.gists[0].description).toBe(GIST_DESCRIPTION);
      expect(fake.gists[0].files[STATE_FILE_NAME].content).toContain('"githubUsername"');
      expect(result).toMatchObject({ gistId: fake.gists[0].id, created: true, migrated: true });
      expect(result.state.config.githubUsername).toBe('me');
    },
    TIMEOUT_MS,
  );
});

describe('pushing to the state Gist when the reply is lost (#2197)', () => {
  it.each<Outcome>(['502', 'drop', 'cut'])(
    'counts the push as done, without sending it again, after: %s',
    async (outcome) => {
      const store = gistStore();
      const { state } = await store.bootstrap();
      const { id } = fake.gists[0];
      fake.outcomes = ['ok', outcome];
      store.setState(JSON.stringify({ ...state, config: { ...state.config, githubUsername: 'pushed' } }));
      expect(await store.push()).toBe(true);
      expect(fake.gists[0].files[STATE_FILE_NAME].content).toContain('"pushed"');
      expect(countOf(`PATCH /gists/${id}`)).toBe(1);
    },
    TIMEOUT_MS,
  );
});

describe('fork-prune --apply when the reply to a delete is lost (#2196)', () => {
  it.each<Outcome>(['502', 'drop'])(
    'counts the fork as deleted and goes on after: %s',
    async (outcome) => {
      fake.world.forks = [
        { repo: 'me/one', parent: 'up/one', branches: [] },
        { repo: 'me/two', parent: 'up/two', branches: [] },
      ];
      const { setDigest } = await runForkPrune();
      fake.outcomes = [outcome];
      const out = await runForkPrune({ apply: true, expect: setDigest });
      expect(out.error).toBeUndefined();
      expect(out.deleted).toEqual(['me/one', 'me/two']);
      expect(fake.world.forks).toEqual([]);
    },
    TIMEOUT_MS,
  );
});

describe('which requests the shared client repeats (#2196)', () => {
  it(
    'repeats a failed read and a failed GraphQL query, also after a write',
    async () => {
      const octokit = getOctokit(TOKEN);
      await octokit.gists.create({ files: { a: { content: 'a' } } });

      fake.failingReads = 1;
      await octokit.users.getAuthenticated();
      expect(countOf('GET /user')).toBe(2);

      fake.failingReads = 1;
      await octokit.graphql('query { viewer { repositories(isFork: true, first: 1) { nodes { id } } } }');
      expect(countOf('POST /graphql')).toBe(2);
    },
    TIMEOUT_MS,
  );

  it(
    'sends a failed GraphQL mutation once',
    async () => {
      fake.failingReads = 1;
      const mutation = 'mutation { addStar(input: { starrableId: "x" }) { clientMutationId } }';
      await expect(getOctokit(TOKEN).graphql(mutation)).rejects.toThrow('Server Error');
      expect(countOf('POST /graphql')).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'sends a failed Gist update once: another machine may have written since (#2197)',
    async () => {
      fake.outcomes = ['502'];
      const update = getOctokit(TOKEN).gists.update({ gist_id: 'g', files: { a: { content: 'a' } } });
      await expect(update).rejects.toThrow('Server Error');
      expect(countOf('PATCH /gists/g')).toBe(1);
    },
    TIMEOUT_MS,
  );

  it(
    'sends any other failed PATCH once',
    async () => {
      fake.outcomes = ['502'];
      const update = getOctokit(TOKEN).issues.update({ owner: 'owner', repo: 'repo', issue_number: 7, title: 'x' });
      await expect(update).rejects.toThrow('Server Error');
      expect(countOf(`PATCH ${ISSUE_PATH}`)).toBe(1);
    },
    TIMEOUT_MS,
  );
});
