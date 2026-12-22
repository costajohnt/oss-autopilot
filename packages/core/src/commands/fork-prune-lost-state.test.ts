/** fork-prune must not run on a state that is blank because the user's could not be read: `keepForks` would be empty. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TempMachine } from '../test-lib/fake-gists.js';

const mockGetOctokit = vi.hoisted(() => vi.fn());
vi.mock('../core/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/index.js')>()),
  getOctokit: mockGetOctokit,
  requireGitHubToken: () => 'token',
}));

import { ConfigurationError } from '../core/errors.js';
import { getStateManager, resetStateManager } from '../core/state.js';
import { runForkPrune } from './fork-prune.js';

const t = {} as { machine: TempMachine };

beforeEach(() => {
  t.machine = new TempMachine();
  vi.stubEnv('HOME', t.machine.home);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mockGetOctokit.mockReset().mockImplementation(() => {
    throw new Error('asked GitHub');
  });
  resetStateManager();
});

afterEach(() => {
  resetStateManager();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  t.machine.remove();
});

describe('fork-prune without the saved state', () => {
  it.each([
    ['a Gist machine with no copy of its state', 'gist-id', 'g1'],
    ['a damaged state.json without a backup', 'state.json', '{broken'],
  ])('refuses on %s', async (_what, file, content) => {
    t.machine.write(file, content);
    for (const options of [{}, { apply: true, expect: 'digest' }]) {
      await expect(runForkPrune(options)).rejects.toThrow(ConfigurationError);
    }
    expect(mockGetOctokit).not.toHaveBeenCalled();
  });

  it('refuses after another command has saved over the loss', async () => {
    t.machine.write('state.json', '{broken');
    getStateManager().updateConfig({ minStars: 7 });
    resetStateManager();
    await expect(runForkPrune()).rejects.toThrow(ConfigurationError);
  });

  it('runs for a new user, whose state is blank because there is none', async () => {
    await expect(runForkPrune()).rejects.toThrow('asked GitHub');
  });
});
