/**
 * A lock file created but not written, as a full disk leaves it (#2201). It
 * used to stay behind empty: every later writer read it as a lock held by
 * nobody and reported "locked by another process" for 30 seconds, instead of
 * the disk error the first writer got.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const { failNextFdWrite } = vi.hoisted(() => ({ failNextFdWrite: { code: null as string | null } }));

// The lock content is written through a descriptor; make that write fail on request.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: (file: Parameters<typeof actual.writeFileSync>[0], ...rest: unknown[]) => {
      if (typeof file === 'number' && failNextFdWrite.code !== null) {
        const code = failNextFdWrite.code;
        failNextFdWrite.code = null;
        throw Object.assign(new Error(`${code}: no space left on device, write`), { code });
      }
      return (actual.writeFileSync as (...args: unknown[]) => void)(file, ...rest);
    },
  };
});

import { acquireLock, isSaveFailure, releaseLock } from './state-persistence.js';
import { ConcurrencyError, ConfigurationError, NewerStateVersionError, StateLockTimeoutError } from './errors.js';

describe('isSaveFailure (#2200)', () => {
  it.each([
    ['a concurrent write', new ConcurrencyError(1, 2)],
    ['a lock timeout', new StateLockTimeoutError('/x/state.json.lock', 1000)],
    ['a full disk', Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })],
  ])('is true for %s, which a command may keep its results on', (_label, error) => {
    expect(isSaveFailure(error)).toBe(true);
  });

  it.each([
    ['a state file from a newer release', new NewerStateVersionError('state file', 9, 4)],
    ['a machine with no local copy', new ConfigurationError('no copy')],
    ['a bug in the mutation', new TypeError('x is not a function')],
    ['a plain error', new Error('boom')],
  ])('is false for %s, which must propagate', (_label, error) => {
    expect(isSaveFailure(error)).toBe(false);
  });
});

describe('a lock whose content cannot be written (#2201)', () => {
  let tmpDir: string;
  let lockPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-lock-write-'));
    lockPath = path.join(tmpDir, 'state.json.lock');
  });

  afterEach(() => {
    failNextFdWrite.code = null;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('passes the disk error on and leaves no lock file behind', () => {
    failNextFdWrite.code = 'ENOSPC';

    expect(() => acquireLock(lockPath)).toThrow(/ENOSPC/);

    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('lets the next writer take the lock at once instead of waiting out an empty one', () => {
    failNextFdWrite.code = 'ENOSPC';
    expect(() => acquireLock(lockPath)).toThrow(/ENOSPC/);

    const startedAt = Date.now();
    const held = acquireLock(lockPath);

    expect(Date.now() - startedAt).toBeLessThan(500);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid).toBe(process.pid);
    releaseLock(lockPath, held);
  });
});
