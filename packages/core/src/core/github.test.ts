/**
 * Tests for github.ts — Octokit client, rate limit checking, and throttle callbacks
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

let mockOctokitInstance: any;
let lastOctokitOptions: any;

vi.mock('@octokit/rest', () => ({
  Octokit: {
    plugin: () =>
      class MockOctokit {
        constructor(options: unknown) {
          lastOctokitOptions = options;
          return mockOctokitInstance;
        }
      },
  },
}));

vi.mock('@octokit/plugin-throttling', () => ({
  throttling: {},
}));

vi.mock('@octokit/plugin-retry', () => ({
  retry: {},
}));

// Must import after mocks are set up
const { checkRateLimit, getOctokit, getRateLimitCallbacks, setMaxRateLimitWait } = await import('./github.js');

describe('checkRateLimit', () => {
  beforeEach(() => {
    // Reset cached octokit instance by providing a new token each test
    mockOctokitInstance = {
      rateLimit: {
        get: vi.fn(),
      },
    };
  });

  it('should return search rate limit info', async () => {
    const resetTimestamp = Math.floor(Date.now() / 1000) + 3600; // 1 hour from now
    mockOctokitInstance.rateLimit.get.mockResolvedValue({
      data: {
        resources: {
          search: {
            remaining: 25,
            limit: 30,
            reset: resetTimestamp,
          },
        },
      },
    });

    const result = await checkRateLimit('test-token-1');
    expect(result.remaining).toBe(25);
    expect(result.limit).toBe(30);
    expect(result.resetAt).toBe(new Date(resetTimestamp * 1000).toISOString());
  });

  it('should return low remaining when quota is nearly exhausted', async () => {
    const resetTimestamp = Math.floor(Date.now() / 1000) + 600;
    mockOctokitInstance.rateLimit.get.mockResolvedValue({
      data: {
        resources: {
          search: {
            remaining: 2,
            limit: 30,
            reset: resetTimestamp,
          },
        },
      },
    });

    const result = await checkRateLimit('test-token-2');
    expect(result.remaining).toBe(2);
    expect(result.limit).toBe(30);
  });

  it('should propagate API errors', async () => {
    mockOctokitInstance.rateLimit.get.mockRejectedValue(new Error('Bad credentials'));
    await expect(checkRateLimit('test-token-3')).rejects.toThrow('Bad credentials');
  });
});

describe('getOctokit', () => {
  beforeEach(() => {
    mockOctokitInstance = {
      rateLimit: {
        get: vi.fn(),
      },
    };
  });

  it('should create and return an Octokit instance', () => {
    const octokit = getOctokit('token-a');
    expect(octokit).toBeDefined();
  });

  it('should return cached instance for the same token', () => {
    const first = getOctokit('token-cached');
    const second = getOctokit('token-cached');
    expect(first).toBe(second);
  });

  it('should accept different tokens without error', () => {
    // Verifies getOctokit handles token changes gracefully.
    // Note: the mock constructor always returns the same mockOctokitInstance,
    // so we cannot assert second !== first here. Caching behavior for the
    // same token is verified in the test above.
    const first = getOctokit('token-x');
    expect(first).toBeDefined();
    const second = getOctokit('token-y');
    expect(second).toBeDefined();
  });

  it('should exclude 429 (and other non-retryable statuses) from plugin-retry so it never fights the throttling plugin', () => {
    getOctokit('token-retry-config');
    expect(lastOctokitOptions.retry.doNotRetry).toEqual([400, 401, 403, 404, 410, 422, 429, 451]);
  });
});

describe('rate limit callbacks', () => {
  it.each(['onRateLimit', 'onSecondaryRateLimit'] as const)(
    '%s waits any time by default, and only up to the maximum once one is set',
    (name) => {
      const callbacks = getRateLimitCallbacks();
      const asked = { method: 'GET', url: '/search/issues' };
      try {
        expect(callbacks[name](3000, asked, {}, 0)).toBe(true);
        // A client that already exists follows the new maximum.
        setMaxRateLimitWait(60);
        expect(callbacks[name](3000, asked, {}, 0)).toBe(false);
        expect(callbacks[name](61, asked, {}, 0)).toBe(false);
        expect(callbacks[name](60, asked, {}, 0)).toBe(true);
      } finally {
        setMaxRateLimitWait(Infinity);
      }
    },
  );

  it('onRateLimit should retry on first attempt', () => {
    const { onRateLimit } = getRateLimitCallbacks();
    const result = onRateLimit(60, { method: 'GET', url: '/search/issues' }, {} as any, 0);
    expect(result).toBe(true);
  });

  it('onRateLimit should retry on second attempt', () => {
    const { onRateLimit } = getRateLimitCallbacks();
    const result = onRateLimit(60, { method: 'GET', url: '/search/issues' }, {} as any, 1);
    expect(result).toBe(true);
  });

  it('onRateLimit should not retry after 2 attempts', () => {
    const { onRateLimit } = getRateLimitCallbacks();
    const result = onRateLimit(60, { method: 'GET', url: '/search/issues' }, {} as any, 2);
    expect(result).toBe(false);
  });

  it('onSecondaryRateLimit should retry on first attempt', () => {
    const { onSecondaryRateLimit } = getRateLimitCallbacks();
    const result = onSecondaryRateLimit(60, { method: 'GET', url: '/search/issues' }, {} as any, 0);
    expect(result).toBe(true);
  });

  it('onSecondaryRateLimit should retry on second attempt', () => {
    const { onSecondaryRateLimit } = getRateLimitCallbacks();
    const result = onSecondaryRateLimit(60, { method: 'GET', url: '/search/issues' }, {} as any, 1);
    expect(result).toBe(true);
  });

  it('onSecondaryRateLimit should retry on third attempt', () => {
    const { onSecondaryRateLimit } = getRateLimitCallbacks();
    const result = onSecondaryRateLimit(60, { method: 'GET', url: '/search/issues' }, {} as any, 2);
    expect(result).toBe(true);
  });

  it('onSecondaryRateLimit should not retry after 3 attempts', () => {
    const { onSecondaryRateLimit } = getRateLimitCallbacks();
    const result = onSecondaryRateLimit(60, { method: 'GET', url: '/search/issues' }, {} as any, 3);
    expect(result).toBe(false);
  });
});
