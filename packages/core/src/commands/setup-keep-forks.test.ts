/** `setup --set keepForks=...` against real local state (#1912): a safeguard list an unattended run cannot shrink. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getStateManager, resetStateManager } from '../core/state.js';
import { runSetup } from './setup.js';

function keepForks(): string[] {
  return getStateManager().getState().config.keepForks;
}

beforeEach(() => {
  fs.rmSync(path.join(os.homedir(), '.oss-autopilot'), { recursive: true, force: true });
  resetStateManager();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('keepForks (#1912)', () => {
  it('stores owner/repo entries and skips invalid ones with a warning', async () => {
    const result = await runSetup({ set: ['keepForks=me/grammar, not-a-repo'] });
    expect(keepForks()).toEqual(['me/grammar']);
    expect(JSON.stringify(result)).toContain('not-a-repo');
  });

  it('refuses to remove an entry during an unattended run, and still lets one be added', async () => {
    await runSetup({ set: ['keepForks=me/grammar'] });
    vi.stubEnv('OSS_AUTOPILOT_UNATTENDED', '1');

    await expect(runSetup({ set: ['keepForks='] })).rejects.toThrow(
      /Refusing to remove repos from keepForks during an unattended run/,
    );
    expect(keepForks()).toEqual(['me/grammar']);

    await runSetup({ set: ['keepForks=ME/Grammar,me/patches'] });
    expect(keepForks()).toEqual(['ME/Grammar', 'me/patches']);
  });
});
