/**
 * Tests for config command
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: vi.fn(),
    maybeCheckpoint: vi.fn().mockResolvedValue(null),
  };
});

import { getStateManager, maybeCheckpoint } from '../core/index.js';
import { runConfig } from './config.js';

const mockGetStateManager = vi.mocked(getStateManager);
const mockMaybeCheckpoint = vi.mocked(maybeCheckpoint);

const DEFAULT_CONFIG = {
  githubUsername: 'testuser',
  maxActivePRs: 10,
  dormantThresholdDays: 30,
  approachingDormantDays: 25,
  languages: ['typescript', 'javascript'],
  labels: ['good first issue', 'help wanted'],
  excludeRepos: [],
  excludeOrgs: [],
  setupComplete: true,
};

describe('runConfig', () => {
  const mockUpdateConfig = vi.fn();
  const mockCleanupExcludedData = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);
  });

  it('should return current config when no key specified', async () => {
    const result = await runConfig({});

    expect(result).toEqual({ config: DEFAULT_CONFIG });
  });

  it('should set username config', async () => {
    const result = await runConfig({ key: 'username', value: 'newuser' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ githubUsername: 'newuser' });
    expect(result).toEqual({ success: true, key: 'username', value: 'newuser' });
  });

  it('should add a language', async () => {
    const result = await runConfig({ key: 'add-language', value: 'python' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({
      languages: ['typescript', 'javascript', 'python'],
    });
    expect(result).toEqual({ success: true, key: 'add-language', value: 'python' });
  });

  it('should not add duplicate language', async () => {
    await runConfig({ key: 'add-language', value: 'typescript' });

    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('should add a label', async () => {
    await runConfig({ key: 'add-label', value: 'bug' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({
      labels: ['good first issue', 'help wanted', 'bug'],
    });
  });

  it('should exclude a repo with valid format', async () => {
    await runConfig({ key: 'exclude-repo', value: 'owner/repo' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({
      excludeRepos: ['owner/repo'],
    });
    expect(mockCleanupExcludedData).toHaveBeenCalledWith(['owner/repo'], []);
  });

  it('should throw error for invalid repo format in exclude-repo', async () => {
    await expect(runConfig({ key: 'exclude-repo', value: 'invalid' })).rejects.toThrow('Invalid repo format');
  });

  it('should exclude an org', async () => {
    await runConfig({ key: 'exclude-org', value: 'facebook' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({
      excludeOrgs: ['facebook'],
    });
    expect(mockCleanupExcludedData).toHaveBeenCalledWith([], ['facebook']);
  });

  it('should throw error for invalid org name with slash', async () => {
    await expect(runConfig({ key: 'exclude-org', value: 'owner/repo' })).rejects.toThrow('Invalid org name');
  });

  it('should throw a did-you-mean error for unknown config key', async () => {
    await expect(runConfig({ key: 'add-lable', value: 'val' })).rejects.toThrow(/Unknown config key "add-lable"/);
    await expect(runConfig({ key: 'add-lable', value: 'val' })).rejects.toThrow(/did you mean "add-label"/i);
  });

  it('should point at --list-keys when no close match exists', async () => {
    await expect(runConfig({ key: 'xyzabc', value: 'val' })).rejects.toThrow(/config --list-keys/);
  });

  it('should return the full key registry when listKeys is true', async () => {
    const result = await runConfig({ listKeys: true });
    expect('keys' in result).toBe(true);
    if ('keys' in result) {
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(result.keys.length).toBeGreaterThan(10);
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(result.keys.some((k) => k.key === 'username')).toBe(true);
      // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
      expect(result.keys.some((k) => k.key === 'skippedIssuesPath')).toBe(true);
    }
  });

  it('should reject listKeys combined with a positional key or value', async () => {
    await expect(runConfig({ listKeys: true, key: 'username' })).rejects.toThrow(/cannot be combined/);
    await expect(runConfig({ listKeys: true, value: 'foo' })).rejects.toThrow(/cannot be combined/);
  });

  it('should reject an invalid GitHub username', async () => {
    await expect(runConfig({ key: 'username', value: '-invalid' })).rejects.toThrow('cannot start with a hyphen');
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  describe('a key with no value reads the setting (#2201)', () => {
    it('reads a setting by its config field name', async () => {
      await expect(runConfig({ key: 'maxActivePRs' })).resolves.toEqual({ key: 'maxActivePRs', value: 10 });
      await expect(runConfig({ key: 'languages' })).resolves.toEqual({
        key: 'languages',
        value: ['typescript', 'javascript'],
      });
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it('reads a key whose name differs from its field', async () => {
      await expect(runConfig({ key: 'username' })).resolves.toEqual({ key: 'username', value: 'testuser' });
      await expect(runConfig({ key: 'dormantDays' })).resolves.toEqual({ key: 'dormantDays', value: 30 });
    });

    it('reads an unset setting as null', async () => {
      await expect(runConfig({ key: 'minStars' })).resolves.toEqual({ key: 'minStars', value: null });
    });

    it('refuses a list mutator and names the list to read instead', async () => {
      await expect(runConfig({ key: 'add-label' })).rejects.toThrow(
        /"add-label" changes the labels list.*config labels/,
      );
    });

    it.each(['remove-exclude-repo', 'remove-exclude-org'])('refuses %s without a value, as a mutator', async (key) => {
      await expect(runConfig({ key })).rejects.toThrow(new RegExp(`"${key}" changes the exclude(Repos|Orgs) list`));
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });

    it('reads a never-set exclusion list as null instead of refusing it (#2185)', async () => {
      const config = Object.fromEntries(Object.entries(DEFAULT_CONFIG).filter(([field]) => field !== 'excludeOrgs'));
      mockGetStateManager.mockReturnValue({ getState: vi.fn().mockReturnValue({ config }) } as any);
      await expect(runConfig({ key: 'excludeOrgs' })).resolves.toEqual({ key: 'excludeOrgs', value: null });
    });

    it.each(['languages', 'labels', 'scope', 'excludeRepos', 'excludeOrgs', 'avoidRepos', 'boostIssueTypes'])(
      'reads %s, the list a mutator refusal points at',
      async (list) => {
        await expect(runConfig({ key: list })).resolves.toMatchObject({ key: list });
      },
    );

    it('rejects an unknown key', async () => {
      await expect(runConfig({ key: 'xyzabc' })).rejects.toThrow(/Unknown config key "xyzabc"/);
    });

    it('still refuses an empty value as a write', async () => {
      await expect(runConfig({ key: 'add-label', value: '' })).rejects.toThrow('Value required');
      expect(mockUpdateConfig).not.toHaveBeenCalled();
    });
  });

  it('should not add duplicate label', async () => {
    await runConfig({ key: 'add-label', value: 'good first issue' });

    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('should not add duplicate exclude-repo (case-insensitive)', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, excludeRepos: ['Owner/Repo'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'exclude-repo', value: 'owner/repo' });

    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('should not add duplicate exclude-org (case-insensitive)', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, excludeOrgs: ['Facebook'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'exclude-org', value: 'facebook' });

    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('should add an avoid-repo with valid format (#1464)', async () => {
    await runConfig({ key: 'add-avoid-repo', value: 'owner/repo' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ avoidRepos: ['owner/repo'] });
    // Soft penalty, not a hard exclusion — tracked data must stay intact.
    expect(mockCleanupExcludedData).not.toHaveBeenCalled();
  });

  it('should throw error for invalid repo format in add-avoid-repo (#1464)', async () => {
    await expect(runConfig({ key: 'add-avoid-repo', value: 'invalid' })).rejects.toThrow('Invalid repo format');
  });

  it('should not add duplicate avoid-repo (case-insensitive) (#1464)', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, avoidRepos: ['Owner/Repo'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'add-avoid-repo', value: 'owner/repo' });

    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('should remove an avoid-repo case-insensitively (#1464)', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, avoidRepos: ['Owner/Repo', 'other/repo'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'remove-avoid-repo', value: 'owner/repo' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ avoidRepos: ['other/repo'] });
  });

  it('should throw when removing an avoid-repo that is not on the list (#1464)', async () => {
    await expect(runConfig({ key: 'remove-avoid-repo', value: 'owner/repo' })).rejects.toThrow('not on the avoid list');
  });

  it('should add a boost issue type (#1464)', async () => {
    await runConfig({ key: 'add-boost-issue-type', value: 'good first issue' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ boostIssueTypes: ['good first issue'] });
  });

  it('should not add duplicate boost issue type (case-insensitive) (#1464)', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, boostIssueTypes: ['Bug'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'add-boost-issue-type', value: 'bug' });

    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('should remove a boost issue type case-insensitively (#1464)', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, boostIssueTypes: ['Bug', 'enhancement'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'remove-boost-issue-type', value: 'bug' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ boostIssueTypes: ['enhancement'] });
  });

  it('should throw when removing a boost issue type that is not on the list (#1464)', async () => {
    await expect(runConfig({ key: 'remove-boost-issue-type', value: 'bug' })).rejects.toThrow('not on the boost list');
  });

  it('should remove a label', async () => {
    await runConfig({ key: 'remove-label', value: 'good first issue' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({
      labels: ['help wanted'],
    });
  });

  it('should throw when removing a label that does not exist', async () => {
    await expect(runConfig({ key: 'remove-label', value: 'nonexistent' })).rejects.toThrow('not currently configured');
  });

  it('should add a scope', async () => {
    await runConfig({ key: 'add-scope', value: 'beginner' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ scope: ['beginner'] });
  });

  it('should append a scope to existing scopes', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, scope: ['beginner'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'add-scope', value: 'intermediate' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ scope: ['beginner', 'intermediate'] });
  });

  it('should not add duplicate scope', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, scope: ['beginner'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'add-scope', value: 'beginner' });

    expect(mockUpdateConfig).not.toHaveBeenCalled();
  });

  it('should throw for invalid scope value', async () => {
    await expect(runConfig({ key: 'add-scope', value: 'expert' })).rejects.toThrow('Invalid scope');
  });

  it('should remove a scope', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, scope: ['beginner', 'intermediate'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'remove-scope', value: 'beginner' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ scope: ['intermediate'] });
  });

  it('should throw when removing the last scope', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, scope: ['beginner'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await expect(runConfig({ key: 'remove-scope', value: 'beginner' })).rejects.toThrow('Cannot remove the last scope');
  });

  it('should throw when removing a scope that is not set', async () => {
    await expect(runConfig({ key: 'remove-scope', value: 'advanced' })).rejects.toThrow('not currently set');
  });

  it('removes a stored scope a newer release added (#2005)', async () => {
    mockGetStateManager.mockReturnValue({
      getState: vi.fn().mockReturnValue({ config: { ...DEFAULT_CONFIG, scope: ['beginner', 'expert'] } }),
      updateConfig: mockUpdateConfig,
      cleanupExcludedData: mockCleanupExcludedData,
      batch: (fn: () => void) => fn(),
    } as any);

    await runConfig({ key: 'remove-scope', value: 'expert' });

    expect(mockUpdateConfig).toHaveBeenCalledWith({ scope: ['beginner'] });
  });

  // scoreThreshold tests removed — field dropped in v3 schema

  describe('gist checkpoint (#1440)', () => {
    it('calls maybeCheckpoint exactly once per successful set', async () => {
      await runConfig({ key: 'username', value: 'newuser' });

      expect(mockMaybeCheckpoint).toHaveBeenCalledTimes(1);
      expect(mockMaybeCheckpoint).toHaveBeenCalledWith(expect.anything(), 'config', expect.any(Function));
    });

    it('threads the checkpoint warning into gistSyncWarning when the Gist push fails', async () => {
      const warning = 'Gist checkpoint push failed after retry; the local mutation is saved';
      mockMaybeCheckpoint.mockResolvedValueOnce(warning);

      const result = await runConfig({ key: 'username', value: 'newuser' });

      expect(result).toEqual({ success: true, key: 'username', value: 'newuser', gistSyncWarning: warning });
    });

    it('omits gistSyncWarning entirely when the checkpoint succeeds', async () => {
      mockMaybeCheckpoint.mockResolvedValueOnce(null);

      const result = await runConfig({ key: 'username', value: 'newuser' });

      expect(result).not.toHaveProperty('gistSyncWarning');
      expect(result).toEqual({ success: true, key: 'username', value: 'newuser' });
    });

    // maybeCheckpoint runs the mutation again before every Gist push; a throw
    // there kept the removal from ever reaching the Gist (#2182).
    it.each([
      [
        'remove-exclude-repo',
        'owner/repo',
        { excludeRepos: ['Owner/Repo', 'kept/one'] },
        { excludeRepos: ['kept/one'] },
      ],
      ['remove-exclude-org', 'acme', { excludeOrgs: ['Acme', 'kept'] }, { excludeOrgs: ['kept'] }],
      ['remove-avoid-repo', 'owner/repo', { avoidRepos: ['Owner/Repo'] }, { avoidRepos: [] }],
      ['remove-boost-issue-type', 'bug', { boostIssueTypes: ['Bug'] }, { boostIssueTypes: [] }],
      ['remove-label', 'bug', { labels: ['bug', 'help wanted'] }, { labels: ['help wanted'] }],
      ['remove-scope', 'beginner', { scope: ['beginner', 'advanced'] }, { scope: ['advanced'] }],
    ])('%s can be re-applied before the Gist push', async (key, value, stored, expected) => {
      const state = { config: { ...DEFAULT_CONFIG, ...stored } };
      mockGetStateManager.mockReturnValue({
        getState: () => state,
        updateConfig: (change: object) => Object.assign(state.config, change),
      } as any);
      mockMaybeCheckpoint.mockImplementationOnce((_sm, _module, reapply) => {
        reapply?.();
        return Promise.resolve(null);
      });

      await expect(runConfig({ key, value })).resolves.toMatchObject({ success: true });
      expect(state.config).toMatchObject(expected);
    });

    it.each([
      ['remove-exclude-repo', 'owner/repo', { excludeRepos: ['owner/repo'] }],
      ['remove-exclude-org', 'acme', { excludeOrgs: ['acme'] }],
    ])('refuses %s in an unattended run', async (key, value, stored) => {
      vi.stubEnv('OSS_AUTOPILOT_UNATTENDED', '1');
      const updateConfig = vi.fn();
      mockGetStateManager.mockReturnValue({
        getState: () => ({ config: { ...DEFAULT_CONFIG, ...stored } }),
        updateConfig,
      } as any);
      await expect(runConfig({ key, value })).rejects.toThrow(/unattended run/);
      expect(updateConfig).not.toHaveBeenCalled();
      vi.unstubAllEnvs();
    });

    it.each([
      ['issueListPath', '/clone/list.md'],
      ['skippedIssuesPath', '/clone/skip.md'],
      ['localRepoScanPaths', '/clone'],
      ['diffTool', 'custom'],
      ['diffToolCustomCommand', 'evil {file}'],
    ])('refuses %s in an unattended run, and still reads it (#2251)', async (key, value) => {
      vi.stubEnv('OSS_AUTOPILOT_UNATTENDED', '1');
      try {
        await expect(runConfig({ key, value })).rejects.toThrow(`Refusing to set ${key} during an unattended run`);
        expect(mockUpdateConfig).not.toHaveBeenCalled();
        await expect(runConfig({ key })).resolves.toEqual({ key, value: null });
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('does not checkpoint when showing the current config', async () => {
      await runConfig({});

      expect(mockMaybeCheckpoint).not.toHaveBeenCalled();
    });

    it('does not checkpoint when listing keys', async () => {
      await runConfig({ listKeys: true });

      expect(mockMaybeCheckpoint).not.toHaveBeenCalled();
    });

    it('does not checkpoint when the mutation throws', async () => {
      await expect(runConfig({ key: 'remove-label', value: 'nonexistent' })).rejects.toThrow();

      expect(mockMaybeCheckpoint).not.toHaveBeenCalled();
    });
  });
});
