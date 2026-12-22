/**
 * A used-up quota through the real Octokit plugins (#2180): the request fails
 * at once, says when the quota resets, and is still recognised as a rate limit.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getOctokit } from './github.js';
import { isRateLimitError, isRateLimitOrAuthError, resolveErrorCode } from './errors.js';

const RESET_SECONDS = Math.floor(Date.now() / 1000) + 3000;
const RESET_DATE = new Date(RESET_SECONDS * 1000);
const RESET_AT = RESET_DATE.toISOString();

function respond(status: number, body: unknown, headers: Record<string, string>) {
  return () =>
    Promise.resolve(
      Response.json(body, { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } }),
    );
}

/** The error `request` rejects with. */
async function failureOf(request: Promise<unknown>): Promise<unknown> {
  try {
    await request;
  } catch (error) {
    return error;
  }
  throw new Error('expected the request to fail');
}

const spentQuota = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(RESET_SECONDS) };

describe('a rate limit that resets in 50 minutes (#2180)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([403, 429])('REST %i fails after one request with the reset time', async (status) => {
    fetchMock.mockImplementation(respond(status, { message: 'API rate limit exceeded for user ID 1.' }, spentQuota));

    const error = await failureOf(getOctokit('token-rest').users.getAuthenticated());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ status, resetAt: RESET_AT, message: expect.stringContaining(RESET_AT) });
    expect(isRateLimitError(error)).toBe(true);
    expect(resolveErrorCode(error)).toBe('RATE_LIMITED');
  });

  it('GraphQL, which reports it as HTTP 200, is recognised too', async () => {
    fetchMock.mockImplementation(
      respond(200, { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }, spentQuota),
    );

    const error = await failureOf(getOctokit('token-graphql').graphql('query { viewer { login } }'));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(error).toMatchObject({ resetAt: RESET_AT, message: expect.stringContaining(RESET_AT) });
    expect(isRateLimitOrAuthError(error)).toBe(true);
    expect(resolveErrorCode(error)).toBe('RATE_LIMITED');
  });

  it('a secondary limit names its own retry-after, not the primary quota reset', async () => {
    const headers = { 'retry-after': '600', 'x-ratelimit-remaining': '4000', 'x-ratelimit-reset': '1' };
    fetchMock.mockImplementation(respond(403, { message: 'You have exceeded a secondary rate limit.' }, headers));

    const error = await failureOf(getOctokit('token-secondary').users.getAuthenticated());

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(isRateLimitError(error)).toBe(true);
    const { resetAt } = error as { resetAt: string };
    expect(Math.abs(Date.parse(resetAt) - Date.now() - 600_000)).toBeLessThan(10_000);
  });

  it('leaves other errors as they are', async () => {
    fetchMock.mockImplementation(respond(404, { message: 'Not Found' }, spentQuota));

    const error = await failureOf(getOctokit('token-404').users.getAuthenticated());

    expect(error).not.toHaveProperty('resetAt');
    expect((error as Error).message).not.toContain('resets at');
  });
});
