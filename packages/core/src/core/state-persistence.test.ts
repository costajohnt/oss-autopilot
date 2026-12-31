/**
 * Tests for StateManager file-system persistence, locking, and reload
 * (extracted from state.test.ts)
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StateManager, acquireLock, releaseLock, atomicWriteFileSync, resetStateManager } from './state.js';
import { saveState, createFreshState, loadState, reloadStateIfChanged } from './state-persistence.js';
import { ConcurrencyError } from './errors.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { isRoot } from '../test-lib/is-root.js';

// ─── File-System Persistence Mock Setup ──────────────────────────────────────
//
// Module-level variable shared between the vi.mock factory and test helpers.
// Each describe block resets this in beforeEach / afterEach. The mock redirects
// getStatePath / getBackupDir / getDataDir away from ~/.oss-autopilot/ so every
// file-system persistence test operates in a throwaway temp directory.
// ─────────────────────────────────────────────────────────────────────────────

let mockTmpDir = '';

vi.mock('./paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./paths.js')>();
  return {
    ...actual,
    getDataDir: () => {
      if (!mockTmpDir) throw new Error('mockTmpDir not set');
      if (!fs.existsSync(mockTmpDir)) {
        fs.mkdirSync(mockTmpDir, { recursive: true, mode: 0o700 });
      }
      return mockTmpDir;
    },
    getStatePath: () => {
      if (!mockTmpDir) throw new Error('mockTmpDir not set');
      if (!fs.existsSync(mockTmpDir)) {
        fs.mkdirSync(mockTmpDir, { recursive: true, mode: 0o700 });
      }
      return path.join(mockTmpDir, 'state.json');
    },
    getBackupDir: () => {
      if (!mockTmpDir) throw new Error('mockTmpDir not set');
      const backupDir = path.join(mockTmpDir, 'backups');
      if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      }
      return backupDir;
    },
  };
});

// Shared config shape used by both makeCurrentState and makeV1State.
function makeBaseConfig(): Record<string, unknown> {
  return {
    setupComplete: false,
    maxActivePRs: 10,
    dormantThresholdDays: 30,
    approachingDormantDays: 25,
    maxIssueAgeDays: 90,
    languages: ['typescript'],
    labels: ['good first issue'],
    excludeRepos: [],
    trustedProjects: [],
    githubUsername: '',
    minRepoScoreThreshold: 4,
    starredRepos: [],
    squashByDefault: true,
    minStars: 50,
    includeDocIssues: true,
    aiPolicyBlocklist: [],
    shelvedPRUrls: [],
    dismissedIssues: {},
  };
}

// Helper: build a minimal valid v3 state object for writing to disk in tests.
function makeCurrentState(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 4,
    activeIssues: [],
    mergedPRs: [],
    closedPRs: [],
    repoScores: {},
    config: makeBaseConfig(),
    lastRunAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Concurrent State Write Protection', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-lock-test-'));
  });

  afterEach(() => {
    // Clean up temp directory
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('atomicWriteFileSync', () => {
    it('should write file content correctly', () => {
      const filePath = path.join(tmpDir, 'test.json');
      const data = JSON.stringify({ hello: 'world' }, null, 2);

      atomicWriteFileSync(filePath, data);

      expect(fs.readFileSync(filePath, 'utf8')).toBe(data);
    });

    it('should not leave a .tmp file after successful write', () => {
      const filePath = path.join(tmpDir, 'test.json');

      atomicWriteFileSync(filePath, '{"ok":true}');

      expect(fs.existsSync(filePath)).toBe(true);
      expect(fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    });

    it('should overwrite existing file atomically', () => {
      const filePath = path.join(tmpDir, 'test.json');
      fs.writeFileSync(filePath, '{"version":1}');

      atomicWriteFileSync(filePath, '{"version":3}');

      expect(fs.readFileSync(filePath, 'utf8')).toBe('{"version":3}');
    });

    it('should apply the specified file mode', () => {
      const filePath = path.join(tmpDir, 'test.json');

      atomicWriteFileSync(filePath, '{}', 0o600);

      const stats = fs.statSync(filePath);
      // Check owner read/write bits (mask out non-owner bits)
      expect(stats.mode & 0o777).toBe(0o600);
    });
  });

  describe('acquireLock / releaseLock', () => {
    it('should create a lock file on acquire and remove it on release', () => {
      const lockPath = path.join(tmpDir, 'state.json.lock');

      const held = acquireLock(lockPath);
      expect(fs.existsSync(lockPath)).toBe(true);

      const lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      expect(lockData.pid).toBe(process.pid);
      expect(typeof lockData.timestamp).toBe('number');

      releaseLock(lockPath, held);
      expect(fs.existsSync(lockPath)).toBe(false);
    });

    it('should throw when lock is held by another process', () => {
      const lockPath = path.join(tmpDir, 'state.json.lock');
      // Simulate a lock from another process that is NOT stale
      const lockData = JSON.stringify({ pid: 999_999, timestamp: Date.now() });
      fs.writeFileSync(lockPath, lockData, { flag: 'wx' });

      expect(() => acquireLock(lockPath)).toThrow('State file is locked by another process');

      // Clean up (use unlinkSync directly since releaseLock checks PID ownership)
      fs.unlinkSync(lockPath);
    });

    it('should recover from stale locks', () => {
      const lockPath = path.join(tmpDir, 'state.json.lock');
      // Simulate a stale lock (timestamp 60 seconds ago, well past the 30s timeout)
      const staleLockData = JSON.stringify({ pid: 999_999, timestamp: Date.now() - 60_000 });
      fs.writeFileSync(lockPath, staleLockData, { flag: 'wx' });

      // Should succeed because the lock is stale
      const held = acquireLock(lockPath);
      expect(fs.existsSync(lockPath)).toBe(true);

      const newLockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      expect(newLockData.pid).toBe(process.pid);

      releaseLock(lockPath, held);
    });

    it('should recover from corrupt lock files', () => {
      const lockPath = path.join(tmpDir, 'state.json.lock');
      // Write invalid JSON to simulate a corrupt lock file
      fs.writeFileSync(lockPath, 'NOT VALID JSON', { flag: 'wx' });
      // A corrupt lock is aged by its mtime (#1951): a fresh unreadable lock
      // may be one its owner is still writing.
      const aged = new Date(Date.now() - 60_000);
      fs.utimesSync(lockPath, aged, aged);

      // Should succeed because the corrupt lock is past the stale threshold
      const held = acquireLock(lockPath);
      expect(fs.existsSync(lockPath)).toBe(true);

      const newLockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      expect(newLockData.pid).toBe(process.pid);

      releaseLock(lockPath, held);
    });

    it('should not release a lock owned by another process', () => {
      const lockPath = path.join(tmpDir, 'state.json.lock');
      // Simulate a lock from another process
      const lockData = JSON.stringify({ pid: 999_999, timestamp: Date.now() });
      fs.writeFileSync(lockPath, lockData, { flag: 'wx' });

      // releaseLock should not remove it: it is not the lock this caller holds
      releaseLock(lockPath, 'a lock this caller never took');
      expect(fs.existsSync(lockPath)).toBe(true);

      // Clean up
      fs.unlinkSync(lockPath);
    });

    it('should silently handle releasing a non-existent lock', () => {
      const lockPath = path.join(tmpDir, 'non-existent.lock');
      // Should not throw
      expect(() => releaseLock(lockPath, 'never taken')).not.toThrow();
    });
  });
});

describe('StateManager file-system persistence (save / load)', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-persist-'));
  });

  afterEach(() => {
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('should write state.json to disk when save() is called', () => {
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'alice' });
    sm.save();

    const statePath = path.join(mockTmpDir, 'state.json');
    expect(fs.existsSync(statePath)).toBe(true);
    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.config.githubUsername).toBe('alice');
  });

  it('should set file permissions to 0o600 when writing state', () => {
    const sm = new StateManager(false);
    sm.save();

    const statePath = path.join(mockTmpDir, 'state.json');
    const stats = fs.statSync(statePath);
    expect(stats.mode & 0o777).toBe(0o600);
  });

  it('should update lastRunAt on every save()', () => {
    const sm = new StateManager(false);
    const before = new Date().toISOString();
    sm.save();
    const after = new Date().toISOString();

    const statePath = path.join(mockTmpDir, 'state.json');
    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.lastRunAt >= before).toBe(true);
    // One millisecond later at most: a save in the millisecond of the last one is stamped just after it.
    expect(Date.parse(written.lastRunAt)).toBeLessThanOrEqual(Date.parse(after) + 1);
  });

  it('should load previously saved state from disk', () => {
    // First instance: save some state
    const sm1 = new StateManager(false);
    sm1.updateConfig({ githubUsername: 'bob' });
    sm1.updateRepoScore('owner/repo', { mergedPRCount: 3 });
    sm1.save();

    // Second instance reading the same file
    const sm2 = new StateManager(false);
    const state = sm2.getState();
    expect(state.config.githubUsername).toBe('bob');
    expect(state.repoScores['owner/repo']).toBeDefined();
    expect(state.repoScores['owner/repo'].mergedPRCount).toBe(3);
  });

  it('should create a backup of the existing state before saving a new one', () => {
    const sm = new StateManager(false);
    sm.save(); // First save: no prior state → no backup yet

    sm.updateConfig({ githubUsername: 'carol' });
    sm.save(); // Second save: existing state.json → creates a backup

    const backupDir = path.join(mockTmpDir, 'backups');
    const backups = fs.readdirSync(backupDir).filter((f) => f.startsWith('state-') && f.endsWith('.json'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
  });

  it('should set backup file permissions to 0o600', () => {
    const sm = new StateManager(false);
    sm.save(); // Create the initial state.json

    sm.updateConfig({ githubUsername: 'dave' });
    sm.save(); // Triggers backup of first save

    const backupDir = path.join(mockTmpDir, 'backups');
    const backups = fs.readdirSync(backupDir).filter((f) => f.startsWith('state-') && f.endsWith('.json'));
    expect(backups.length).toBeGreaterThanOrEqual(1);
    for (const backup of backups) {
      const stats = fs.statSync(path.join(backupDir, backup));
      expect(stats.mode & 0o777).toBe(0o600);
    }
  });

  it('should return fresh state when no state file exists', () => {
    // No state.json pre-created — should initialize from scratch
    const sm = new StateManager(false);
    const state = sm.getState();
    expect(state.version).toBe(4);

    expect(typeof state.config).toBe('object');
  });

  it('should not leave a .tmp file on disk after save()', () => {
    const sm = new StateManager(false);
    sm.save();

    const tmpFile = path.join(mockTmpDir, 'state.json.tmp');
    expect(fs.existsSync(tmpFile)).toBe(false);
  });

  it('should prune old backups keeping only the 10 most recent', () => {
    // Pre-populate 12 fake backup files with distinct timestamps
    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 0; i < 12; i++) {
      const name = `state-2024-01-${String(i + 1).padStart(2, '0')}T00-00-00-000Z-aabbcc.json`;
      fs.writeFileSync(path.join(backupDir, name), JSON.stringify(makeCurrentState()));
    }

    // Write state.json so save() has something to back up, then save to trigger cleanup
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeCurrentState()), { mode: 0o600 });

    const sm = new StateManager(false);
    sm.save(); // Backs up the existing state.json (13 total) and then prunes to 10

    const remaining = fs.readdirSync(backupDir).filter((f) => f.startsWith('state-'));
    // 12 pre-existing + 1 new backup from save() = 13 total, pruned to exactly 10
    expect(remaining.length).toBe(10);
  });
});

describe('StateManager recovery from corrupt state files', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-corrupt-'));
  });

  afterEach(() => {
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('should start fresh when state.json contains invalid JSON', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, '{ this is not valid json }', { mode: 0o600 });

    // No backup exists → falls back to fresh state
    const sm = new StateManager(false);
    const state = sm.getState();
    expect(state.version).toBe(4);
  });

  it('should restore from backup when state.json is corrupt but a valid backup exists', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT', { mode: 0o600 });

    // Create a valid backup with a custom username
    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const fullBackup = makeCurrentState();
    (fullBackup.config as Record<string, unknown>)['githubUsername'] = 'restored-user';
    fs.writeFileSync(path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc123.json'), JSON.stringify(fullBackup), {
      mode: 0o600,
    });

    const sm = new StateManager(false);
    const state = sm.getState();
    expect(state.config.githubUsername).toBe('restored-user');
  });

  it('should overwrite corrupt state.json with restored backup contents', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT', { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const fullBackup = makeCurrentState();
    (fullBackup.config as Record<string, unknown>)['githubUsername'] = 'from-backup';
    fs.writeFileSync(path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc123.json'), JSON.stringify(fullBackup), {
      mode: 0o600,
    });

    new StateManager(false);

    // state.json should now contain the restored backup data
    const restoredOnDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(restoredOnDisk.config.githubUsername).toBe('from-backup');
  });

  it('should skip corrupt backups and use the next valid one', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT', { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });

    // Newer backup (sorted last = most recent after reverse) is corrupt
    fs.writeFileSync(path.join(backupDir, 'state-2024-02-01T00-00-00-000Z-zzz000.json'), 'ALSO CORRUPT', {
      mode: 0o600,
    });

    // Older backup is valid
    const validBackup = makeCurrentState();
    (validBackup.config as Record<string, unknown>)['githubUsername'] = 'valid-older-backup';
    fs.writeFileSync(path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-aaa000.json'), JSON.stringify(validBackup), {
      mode: 0o600,
    });

    const sm = new StateManager(false);
    expect(sm.getState().config.githubUsername).toBe('valid-older-backup');
  });

  it('should start fresh when both state.json and all backups are corrupt', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT', { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc000.json'), 'ALSO CORRUPT', {
      mode: 0o600,
    });

    const sm = new StateManager(false);
    const state = sm.getState();
    expect(state.version).toBe(4);
  });

  it('should start fresh when state.json has invalid structure (missing required fields)', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    // Valid JSON but missing required fields (no version, no config)
    fs.writeFileSync(statePath, JSON.stringify({ hello: 'world' }), { mode: 0o600 });

    const sm = new StateManager(false);
    const state = sm.getState();
    expect(state.version).toBe(4);
    expect(typeof state.config).toBe('object');
  });
});

describe('StateManager reloadIfChanged', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-reload-'));
  });

  afterEach(() => {
    resetStateManager();
    if (mockTmpDir) {
      fs.rmSync(mockTmpDir, { recursive: true, force: true });
      mockTmpDir = '';
    }
  });

  function makeMinimalState(): Record<string, unknown> {
    return {
      version: 4,
      activeIssues: [],
      repoScores: {},
      config: {
        trustedProjects: [],
        excludeOrgs: [],
        excludeRepos: [],
        shelvedPRUrls: [],
        statusOverrides: {},
        dismissedIssues: {},
        minStars: 50,
      },
      mergedPRs: [],
      closedPRs: [],
    };
  }

  it('should return false when file has not changed', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeMinimalState()), { mode: 0o600 });

    const sm = new StateManager(false);
    expect(sm.reloadIfChanged()).toBe(false);
  });

  it('should return true and reload when file was modified externally', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const initial = makeMinimalState();
    fs.writeFileSync(statePath, JSON.stringify(initial), { mode: 0o600 });

    const sm = new StateManager(false);
    expect(sm.getState().config.trustedProjects).toEqual([]);

    // Simulate external CLI write — bump mtime forward to ensure it differs
    const modified = makeMinimalState();
    (modified.config as Record<string, unknown>).trustedProjects = ['ext-org/ext-repo'];
    fs.writeFileSync(statePath, JSON.stringify(modified), { mode: 0o600 });
    const futureTime = new Date(Date.now() + 10_000);
    fs.utimesSync(statePath, futureTime, futureTime);

    expect(sm.reloadIfChanged()).toBe(true);
    expect(sm.getState().config.trustedProjects).toEqual(['ext-org/ext-repo']);
  });

  it('should return false in in-memory mode', () => {
    const sm = new StateManager(true);
    expect(sm.reloadIfChanged()).toBe(false);
  });

  it('should return false after own save() (self-writes do not trigger reload)', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeMinimalState()), { mode: 0o600 });

    const sm = new StateManager(false);
    sm.addTrustedProject('my-org/my-repo');
    sm.save();

    expect(sm.reloadIfChanged()).toBe(false);
  });

  it('should return false and not throw when state file is deleted', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeMinimalState()), { mode: 0o600 });

    const sm = new StateManager(false);
    fs.unlinkSync(statePath);

    expect(sm.reloadIfChanged()).toBe(false);
  });

  it('should handle corrupted state file during reload without throwing', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeMinimalState()), { mode: 0o600 });

    const sm = new StateManager(false);
    fs.writeFileSync(statePath, '{corrupted json!!!', { mode: 0o600 });
    const futureTime = new Date(Date.now() + 10_000);
    fs.utimesSync(statePath, futureTime, futureTime);

    // Should not throw — load() handles corruption internally (backup restore / fresh state)
    expect(() => sm.reloadIfChanged()).not.toThrow();
  });
});

describe('batch and auto-save', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-batch-'));
  });

  afterEach(() => {
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('should auto-save to disk on a single mutation', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'alice' });

    // auto-save should have persisted the change
    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.config.githubUsername).toBe('alice');
  });

  it('should defer save until batch completes (single save)', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const sm = new StateManager(false);

    sm.batch(() => {
      sm.updateConfig({ githubUsername: 'bob' });
      sm.updateConfig({ maxActivePRs: 3 });
      sm.updateConfig({ languages: ['rust'] });

      // Mid-batch: file should not yet reflect all changes (or may not exist at all)
      // We test the final result after batch
    });

    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.config.githubUsername).toBe('bob');
    expect(written.config.maxActivePRs).toBe(3);
    expect(written.config.languages).toEqual(['rust']);
  });

  it('should flatten nested batch() calls — only outermost saves', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const sm = new StateManager(false);

    const saveSpy = vi.spyOn(sm, 'save');

    sm.batch(() => {
      sm.updateConfig({ githubUsername: 'carol' });
      sm.batch(() => {
        sm.updateConfig({ maxActivePRs: 7 });
      });
      sm.updateConfig({ languages: ['go'] });
    });

    // save() should be called exactly once (by the outermost batch)
    expect(saveSpy).toHaveBeenCalledTimes(1);

    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.config.githubUsername).toBe('carol');
    expect(written.config.maxActivePRs).toBe(7);
    saveSpy.mockRestore();
  });

  it('should not persist partial state when inner function throws', () => {
    const sm = new StateManager(false);
    const saveSpy = vi.spyOn(sm, 'save');

    expect(() =>
      sm.batch(() => {
        sm.updateConfig({ githubUsername: 'dave' });
        throw new Error('boom');
      }),
    ).toThrow('boom');

    // save() is in the try block, so it's skipped on throw — partial state not persisted
    expect(saveSpy).not.toHaveBeenCalled();
    // Undone in memory too: the next save would write it (#2159).
    expect(sm.getState().config.githubUsername).toBe('');
    saveSpy.mockRestore();
  });

  it('should not save when batch has no mutations', () => {
    const sm = new StateManager(false);
    const saveSpy = vi.spyOn(sm, 'save');

    sm.batch(() => {
      // no mutations
    });

    expect(saveSpy).not.toHaveBeenCalled();
    saveSpy.mockRestore();
  });

  it('should not auto-save boolean methods when no actual change (e.g. unshelvePR twice)', () => {
    const sm = new StateManager(false);
    const url = 'https://github.com/owner/repo/pull/1';
    sm.shelvePR(url);
    const saveSpy = vi.spyOn(sm, 'save');

    sm.unshelvePR(url); // first time: actual change → save
    expect(saveSpy).toHaveBeenCalledTimes(1);

    saveSpy.mockClear();
    sm.unshelvePR(url); // second time: no change → no save
    expect(saveSpy).not.toHaveBeenCalled();

    saveSpy.mockRestore();
  });

  it('should auto-save on in-memory mode as a no-op (no crash)', () => {
    const sm = new StateManager(true);
    // In-memory save() is a no-op — just ensure no error
    expect(() => sm.updateConfig({ githubUsername: 'test' })).not.toThrow();
    expect(sm.getState().config.githubUsername).toBe('test');
  });
});

// ── State recovery and backup edge cases ────────────────────────────────────
describe('state recovery and backup edge cases', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-recovery-'));
  });

  afterEach(() => {
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('should restore from backup when state has invalid structure', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    // Valid JSON but structurally invalid (config is null -> fails isValidState)
    fs.writeFileSync(statePath, JSON.stringify({ version: 4, config: null, repoScores: {} }), { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc123.json'),
      JSON.stringify(makeCurrentState({ config: { ...makeBaseConfig(), githubUsername: 'backup-user' } })),
      { mode: 0o600 },
    );

    const sm = new StateManager(false);
    expect(sm.getState().config.githubUsername).toBe('backup-user');
  });

  it('should return fresh state when no valid backup files exist', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT JSON', { mode: 0o600 });

    // getBackupDir mock auto-creates the directory, but it will be empty
    const sm = new StateManager(false);
    expect(sm.getState().version).toBe(4);
    expect(sm.getState().config.githubUsername).toBe('');
  });

  it('should report recovery details when state has invalid structure (Zod path)', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify({ version: 4, config: null, repoScores: {} }), { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc123.json'),
      JSON.stringify(makeCurrentState({ config: { ...makeBaseConfig(), githubUsername: 'backup-user' } })),
      { mode: 0o600 },
    );

    const result = loadState();
    expect(result.state.config.githubUsername).toBe('backup-user');
    expect(result.recovery).toBeDefined();
    expect(result.recovery?.source).toBe('backup');
    expect(result.recovery?.rejectedPath).toMatch(/state\.json\.rejected-\d+$/);
    expect(result.recovery?.reason).toContain('Invalid state file structure');
  });

  it('should handle backup containing non-object JSON', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT', { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'state-2024-02-01T00-00-00-000Z-zzz000.json'), 'null', { mode: 0o600 });
    fs.writeFileSync(path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-aaa000.json'), '42', { mode: 0o600 });

    const sm = new StateManager(false);
    expect(sm.getState().version).toBe(4);
    expect(sm.getState().config.githubUsername).toBe('');
  });
});

// ── Rejected-file preservation and recovery metadata (#1371) ────────────────
describe('loadState rejected-file preservation and recovery metadata (#1371)', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-rejected-'));
  });

  afterEach(() => {
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  function listRejectedFiles(): string[] {
    return fs.readdirSync(mockTmpDir).filter((f) => f.startsWith('state.json.rejected-'));
  }

  it('preserves a .rejected copy with the corrupt content when restoring from backup', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, '{ this is not valid json }', { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(
      path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc123.json'),
      JSON.stringify(makeCurrentState({ config: { ...makeBaseConfig(), githubUsername: 'rescued' } })),
      { mode: 0o600 },
    );

    const result = loadState();

    // Restored from backup
    expect(result.state.config.githubUsername).toBe('rescued');
    expect(result.recovery?.source).toBe('backup');

    // The corrupt original is preserved verbatim before the overwrite
    const rejected = listRejectedFiles();
    expect(rejected.length).toBe(1);
    expect(fs.readFileSync(path.join(mockTmpDir, rejected[0]), 'utf8')).toBe('{ this is not valid json }');
    expect(result.recovery?.rejectedPath).toBe(path.join(mockTmpDir, rejected[0]));
    expect(result.recovery?.reason).toContain('Error loading state');
  });

  it('prunes rejected copies past retention when it writes a new one (#1956)', () => {
    for (let ts = 1; ts <= 7; ts++) {
      const old = path.join(mockTmpDir, `state.json.rejected-${ts}`);
      fs.writeFileSync(old, 'old');
      fs.utimesSync(old, ts, ts);
    }
    fs.writeFileSync(path.join(mockTmpDir, 'state.json'), 'CORRUPT', { mode: 0o600 });

    const result = loadState();

    // The new copy, the 4 newest old ones and the very oldest stay; the 2 between go.
    const rejected = listRejectedFiles();
    expect(rejected).toHaveLength(6);
    expect(rejected).toContain('state.json.rejected-1');
    expect(rejected).toContain(path.basename(result.recovery?.rejectedPath ?? ''));
    expect(rejected).not.toContain('state.json.rejected-2');
    expect(rejected).not.toContain('state.json.rejected-3');
    expect(rejected).toContain('state.json.rejected-4');
  });

  it('preserves a .rejected copy and reports fresh recovery when no valid backup exists', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT', { mode: 0o600 });

    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc000.json'), 'ALSO CORRUPT', {
      mode: 0o600,
    });

    const result = loadState();

    expect(result.state.version).toBe(4);
    expect(result.recovery?.source).toBe('fresh');

    const rejected = listRejectedFiles();
    expect(rejected.length).toBe(1);
    expect(fs.readFileSync(path.join(mockTmpDir, rejected[0]), 'utf8')).toBe('CORRUPT');
    expect(result.recovery?.rejectedPath).toBe(path.join(mockTmpDir, rejected[0]));
  });

  it('returns no recovery metadata for a healthy state file', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeCurrentState()), { mode: 0o600 });

    const result = loadState();

    expect(result.recovery).toBeUndefined();
    expect(listRejectedFiles().length).toBe(0);
  });

  it('returns no recovery metadata when no state file exists (fresh start is not a recovery)', () => {
    const result = loadState();

    expect(result.state.version).toBe(4);
    expect(result.recovery).toBeUndefined();
    expect(listRejectedFiles().length).toBe(0);
  });

  // Root ignores file modes, so the chmod-000 setup cannot produce EACCES there.
  it.skipIf(isRoot)('throws an actionable error on EACCES instead of treating it as corruption', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const original = JSON.stringify(makeCurrentState({ config: { ...makeBaseConfig(), githubUsername: 'keep-me' } }));
    fs.writeFileSync(statePath, original, { mode: 0o600 });
    fs.chmodSync(statePath, 0o000);

    try {
      expect(() => loadState()).toThrow(/permission/i);
      expect(() => loadState()).toThrow(/state\.json/);

      // No forensic copy, no clobbering — the file is untouched.
      expect(listRejectedFiles().length).toBe(0);
    } finally {
      fs.chmodSync(statePath, 0o600);
    }

    // After restoring permissions the original content is intact.
    expect(fs.readFileSync(statePath, 'utf8')).toBe(original);
  });

  it.skipIf(isRoot)('StateManager construction propagates the permission error', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeCurrentState()), { mode: 0o600 });
    fs.chmodSync(statePath, 0o000);

    try {
      expect(() => new StateManager(false)).toThrow(/permission/i);
    } finally {
      fs.chmodSync(statePath, 0o600);
    }
  });

  // ── Enum values a newer release added (#2005) ──
  const prUrl = 'https://github.com/o/r/pull/1';
  const shelvedRef = {
    number: 2,
    url: 'https://github.com/o/r/pull/2',
    title: 't',
    repo: 'o/r',
    daysSinceActivity: 40,
  };
  const newerConfig = {
    ...makeBaseConfig(),
    githubUsername: 'newer',
    persistence: 'gist-v2',
    diffTool: 'zed',
    scope: ['beginner', 'expert'],
    projectCategories: ['devtools', 'gaming'],
    statusOverrides: {
      [prUrl]: { status: 'snoozed', setAt: '2026-11-01T00:00:00Z', lastActivityAt: '2026-11-01T00:00:00Z' },
    },
  };
  const newerParts = {
    activeIssues: [
      {
        id: 1,
        url: 'https://github.com/o/r/issues/9',
        repo: 'o/r',
        number: 9,
        title: 'i',
        status: 'abandoned',
        labels: [],
        createdAt: '2026-11-01T00:00:00Z',
        updatedAt: '2026-11-01T00:00:00Z',
        vetted: false,
      },
    ],
    lastDigest: {
      generatedAt: '2026-11-01T00:00:00Z',
      openPRs: [{ url: prUrl, repo: 'o/r', number: 1, status: 'needs_rebase' }],
      needsAddressingPRs: [],
      waitingOnMaintainerPRs: [],
      recentlyClosedPRs: [],
      recentlyMergedPRs: [],
      shelvedPRs: [{ ...shelvedRef, status: 'needs_rebase' }],
      autoUnshelvedPRs: [],
      summary: { totalActivePRs: 1, totalNeedingAttention: 0, totalMergedAllTime: 0, mergeRate: 0 },
    },
    lastOvernight: {
      runAt: '2026-11-01T00:00:00Z',
      reportPath: 'report.md',
      prepareCount: 0,
      judgmentCount: 0,
      prepared: [],
      implementAttempts: [
        { url: 'https://github.com/o/r/issues/9', attemptedAt: '2026-11-01T00:00:00Z', outcome: 'skipped' },
      ],
    },
  };

  it('loads the state instead of restoring a backup over it, and writes every newer value back unchanged', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeCurrentState({ config: newerConfig, ...newerParts })), {
      mode: 0o600,
    });
    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const olderBackup = makeCurrentState({ config: { ...makeBaseConfig(), githubUsername: 'older-backup' } });
    fs.writeFileSync(path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-abc123.json'), JSON.stringify(olderBackup), {
      mode: 0o600,
    });

    const loaded = loadState();
    expect(loaded.recovery).toBeUndefined();
    expect(loaded.state.config.githubUsername).toBe('newer');
    // A digest PR with an unknown status counts as needing attention, not hidden.
    expect(loaded.state.lastDigest?.needsAddressingPRs.map((pr) => pr.url)).toEqual([prUrl]);

    saveState(loaded.state, loaded.fileId);
    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.config).toMatchObject({
      persistence: 'gist-v2',
      diffTool: 'zed',
      scope: ['beginner', 'expert'],
      projectCategories: ['devtools', 'gaming'],
      statusOverrides: newerConfig.statusOverrides,
    });
    expect(written.activeIssues[0].status).toBe('abandoned');
    expect(written.lastDigest.openPRs[0].status).toBe('needs_rebase');
    expect(written.lastDigest.shelvedPRs[0].status).toBe('needs_rebase');
    expect(written.lastOvernight.implementAttempts[0].outcome).toBe('skipped');
  });
});

// ── StateManager.getLoadRecovery (#1371) ────────────────────────────────────
describe('StateManager.getLoadRecovery', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-loadrecovery-'));
  });

  afterEach(() => {
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('returns recovery info after constructing against a corrupt state file', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, 'CORRUPT', { mode: 0o600 });

    const sm = new StateManager(false);
    const recovery = sm.getLoadRecovery();

    expect(recovery).not.toBeNull();
    expect(recovery?.source).toBe('fresh');
    expect(recovery?.rejectedPath).toMatch(/state\.json\.rejected-\d+$/);
    expect(recovery?.reason).toContain('Error loading state');
  });

  it('returns null against a healthy state file', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeCurrentState()), { mode: 0o600 });

    const sm = new StateManager(false);
    expect(sm.getLoadRecovery()).toBeNull();
  });

  it('returns null in in-memory mode', () => {
    const sm = new StateManager(true);
    expect(sm.getLoadRecovery()).toBeNull();
  });
});

// ── Save resilience when backup operations fail ─────────────────────────────
describe('save resilience when backup operations fail', () => {
  function createBackupFiles(backupDir: string, count: number): void {
    fs.mkdirSync(backupDir, { recursive: true });
    for (let i = 0; i < count; i++) {
      const name = `state-2024-01-${String(i + 1).padStart(2, '0')}T00-00-00-000Z-aabbcc.json`;
      fs.writeFileSync(path.join(backupDir, name), JSON.stringify(makeCurrentState()));
    }
  }

  function writeInitialState(): string {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeCurrentState()), { mode: 0o600 });
    return statePath;
  }

  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-save-resilience-'));
  });

  afterEach(() => {
    const backupDir = path.join(mockTmpDir, 'backups');
    if (fs.existsSync(backupDir)) {
      fs.chmodSync(backupDir, 0o700);
    }
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('should handle unlinkSync failure during backup cleanup', () => {
    const backupDir = path.join(mockTmpDir, 'backups');
    createBackupFiles(backupDir, 12);

    // Replace the oldest backup with a directory so unlinkSync fails (EISDIR)
    const oldestBackup = path.join(backupDir, 'state-2024-01-01T00-00-00-000Z-aabbcc.json');
    fs.unlinkSync(oldestBackup);
    fs.mkdirSync(oldestBackup);

    const statePath = writeInitialState();
    const sm = new StateManager(false);
    expect(() => sm.save()).not.toThrow();

    // The directory-as-file should still exist (unlinkSync failed, error was caught)
    expect(fs.existsSync(oldestBackup)).toBe(true);
    expect(fs.statSync(oldestBackup).isDirectory()).toBe(true);

    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.version).toBe(4);
  });

  it('should handle readdirSync failure during backup cleanup', () => {
    const backupDir = path.join(mockTmpDir, 'backups');
    createBackupFiles(backupDir, 12);

    const statePath = writeInitialState();
    const sm = new StateManager(false);

    // Make backup dir unreadable so both backup copy and cleanup fail
    fs.chmodSync(backupDir, 0o000);

    expect(() => sm.save()).not.toThrow();

    fs.chmodSync(backupDir, 0o700);
    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.version).toBe(4);
  });

  it('should save state even when backup creation fails', () => {
    const statePath = writeInitialState();
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'updated-user' });

    // Make backup dir read-only so copyFileSync to backup fails
    const backupDir = path.join(mockTmpDir, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.chmodSync(backupDir, 0o555);

    sm.save();

    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.config.githubUsername).toBe('updated-user');
  });
});

// ── reloadStateIfChanged additional edge cases ──────────────────────────────
describe('reloadStateIfChanged additional edge cases', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-reload-edge-'));
  });

  afterEach(() => {
    resetStateManager();
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('should return false when state file becomes unreadable', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    fs.writeFileSync(statePath, JSON.stringify(makeCurrentState()), { mode: 0o600 });

    const sm = new StateManager(false);
    fs.chmodSync(statePath, 0o000);

    expect(sm.reloadIfChanged()).toBe(false);

    fs.chmodSync(statePath, 0o600);
  });

  describe('when there is no state file (#2282)', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      errorSpy.mockRestore();
    });

    it('does not warn when no file was ever loaded', () => {
      expect(reloadStateIfChanged(null)).toBeNull();
      expect(errorSpy).not.toHaveBeenCalled();
    });

    it('warns when a file that was loaded has disappeared', () => {
      const statePath = path.join(mockTmpDir, 'state.json');
      fs.writeFileSync(statePath, JSON.stringify(makeCurrentState()), { mode: 0o600 });
      const { fileId } = loadState();
      expect(fileId).not.toBeNull();
      fs.rmSync(statePath);
      errorSpy.mockClear();

      expect(reloadStateIfChanged(fileId)).toBeNull();
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to reload state from disk'));
    });
  });
});

// ── Cross-process optimistic concurrency (#1030) ────────────────────────────
//
// The advisory lock in saveState() blocks concurrent *writers*, but before
// this fix there was no guard against the classic lost-update race:
// process A and process B both load at time T1, both mutate in memory, both
// queue behind the lock, and whichever writes last silently clobbers the
// other's changes. saveState now compares the caller-supplied expected mtime
// against the on-disk mtime inside the lock and throws ConcurrencyError on
// mismatch. StateManager.save() propagates that error up.
describe('saveState optimistic compare-and-swap (#1030)', () => {
  beforeEach(() => {
    mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oss-state-cas-'));
  });

  afterEach(() => {
    resetStateManager();
    fs.rmSync(mockTmpDir, { recursive: true, force: true });
    mockTmpDir = '';
  });

  it('saves normally when no external write happened between load and save', () => {
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'alice' });
    sm.save(); // seeds the file + lastLoadedFileId

    // In-process mutate + save again — mtime still matches because we
    // were the last writer.
    sm.updateConfig({ githubUsername: 'bob' });
    expect(() => sm.save()).not.toThrow();

    const statePath = path.join(mockTmpDir, 'state.json');
    const written = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(written.config.githubUsername).toBe('bob');
  });

  it('throws ConcurrencyError when another process wrote between load and save', async () => {
    // Seed state + capture loaded mtime.
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'alice' });
    sm.save();

    // Simulate another process writing the file.
    const statePath = path.join(mockTmpDir, 'state.json');
    const raw = fs.readFileSync(statePath, 'utf8');
    const otherProcState = JSON.parse(raw);
    otherProcState.config.githubUsername = 'bob-wrote-this-from-another-process';
    // Sleep briefly so the new mtime is meaningfully different from the
    // last write. macOS tmpfs has low mtime resolution; a short sleep +
    // utimesSync forces a detectable new mtime.
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.writeFileSync(statePath, JSON.stringify(otherProcState, null, 2), { mode: 0o600 });
    const future = new Date(Date.now() + 1000);
    fs.utimesSync(statePath, future, future);

    // updateConfig calls autoSave → save → saveState, which throws.
    // Wrap the mutation itself since that's where the throw originates.
    expect(() => sm.updateConfig({ githubUsername: 'alice-would-clobber-bob' })).toThrow(ConcurrencyError);

    // The on-disk file still has bob's write — alice did NOT clobber it.
    const final = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(final.config.githubUsername).toBe('bob-wrote-this-from-another-process');
  });

  it('does not pair stale content with a fresh mtime when a write lands mid-load', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const ours = createFreshState();
    ours.config.githubUsername = 'alice';
    saveState(ours, null);

    // Another process writes after loadState has read the file but before it
    // has recorded the baseline mtime. JSON.parse sits exactly in that gap.
    const realParse = JSON.parse;
    let landed = false;
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text: string, ...rest: []) => {
      if (!landed) {
        landed = true;
        const theirs = createFreshState();
        theirs.config.githubUsername = 'bob-wrote-mid-load';
        fs.writeFileSync(statePath, JSON.stringify(theirs, null, 2));
        const future = new Date(Date.now() + 5000);
        fs.utimesSync(statePath, future, future);
      }
      return realParse(text, ...rest) as unknown;
    });

    let loaded: ReturnType<typeof loadState>;
    try {
      loaded = loadState();
    } finally {
      parseSpy.mockRestore();
    }

    // We hold alice's content. Saving it must not silently replace bob's write.
    expect(loaded.state.config.githubUsername).toBe('alice');
    expect(() => saveState(loaded.state, loaded.fileId)).toThrow(ConcurrencyError);
    expect(realParse(fs.readFileSync(statePath, 'utf8')).config.githubUsername).toBe('bob-wrote-mid-load');
  });

  it('reloadIfChanged before a batch keeps both writers\u{2019} changes; without it the batch is rejected', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'alice' });

    const externalWrite = (maxActivePRs: number) => {
      const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      onDisk.config.maxActivePRs = maxActivePRs;
      fs.writeFileSync(statePath, JSON.stringify(onDisk, null, 2));
      const future = new Date(Date.now() + 5000 * maxActivePRs);
      fs.utimesSync(statePath, future, future);
    };

    // The dashboard (say) writes while a long daily run is on the network.
    externalWrite(3);
    expect(() => sm.batch(() => sm.updateConfig({ dormantThresholdDays: 45 }))).toThrow(ConcurrencyError);

    // The pattern daily uses: refresh the baseline, then batch.
    externalWrite(4);
    expect(sm.reloadIfChanged()).toBe(true);
    sm.batch(() => sm.updateConfig({ dormantThresholdDays: 60 }));

    const final = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(final.config.maxActivePRs).toBe(4); // the other writer's change survived
    expect(final.config.dormantThresholdDays).toBe(60); // and so did ours
  });

  it('reloadIfChanged keeps the pre-read baseline too, so a write landing mid-reload is not overwritten', () => {
    const statePath = path.join(mockTmpDir, 'state.json');
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'alice' });

    const externalWrite = (username: string, aheadMs: number) => {
      const onDisk = realParse(fs.readFileSync(statePath, 'utf8'));
      onDisk.config.githubUsername = username;
      fs.writeFileSync(statePath, JSON.stringify(onDisk, null, 2));
      const future = new Date(Date.now() + aheadMs);
      fs.utimesSync(statePath, future, future);
    };
    const realParse = JSON.parse;

    // First writer: this is what makes reloadIfChanged reload at all.
    externalWrite('bob', 5000);

    // Second writer lands while that reload is between its read and its return.
    let landed = false;
    const parseSpy = vi.spyOn(JSON, 'parse').mockImplementation((text: string, ...rest: []) => {
      const out = realParse(text, ...rest) as unknown;
      if (!landed) {
        landed = true;
        externalWrite('carol-wrote-mid-reload', 10_000);
      }
      return out;
    });
    try {
      expect(sm.reloadIfChanged()).toBe(true);
    } finally {
      parseSpy.mockRestore();
    }

    // We hold bob's content. Saving over carol must be refused, not silent.
    expect(sm.getState().config.githubUsername).toBe('bob');
    expect(() => sm.updateConfig({ maxActivePRs: 7 })).toThrow(ConcurrencyError);
    expect(realParse(fs.readFileSync(statePath, 'utf8')).config.githubUsername).toBe('carol-wrote-mid-reload');
  });

  it('saveState bypasses the check when the expected identity is null (first write path)', () => {
    const fresh = createFreshState();
    // No file on disk; passing null means "skip CAS" — should succeed.
    expect(() => saveState(fresh, null)).not.toThrow();
    const statePath = path.join(mockTmpDir, 'state.json');
    expect(fs.existsSync(statePath)).toBe(true);
  });

  it('saveState with a matching identity succeeds, with a mismatching one throws', async () => {
    const fresh = createFreshState();
    const firstId = saveState(fresh, null);
    expect(firstId.mtimeMs).toBeGreaterThan(0);

    // Matching identity — writes fine.
    const secondId = saveState(fresh, firstId);
    expect(secondId.mtimeMs).toBeGreaterThan(0);

    // Force the on-disk mtime forward without going through saveState.
    const statePath = path.join(mockTmpDir, 'state.json');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(statePath, future, future);

    // Now saveState with the stale mtime must throw.
    expect(() => saveState(fresh, secondId)).toThrow(ConcurrencyError);
  });

  it('allowReloadAndLoseMutation downgrades ConcurrencyError to a reload warning', async () => {
    const sm = new StateManager(false);
    sm.updateConfig({ githubUsername: 'alice' });
    sm.save();

    // External writer races in.
    const statePath = path.join(mockTmpDir, 'state.json');
    const other = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    other.config.githubUsername = 'carol';
    await new Promise((resolve) => setTimeout(resolve, 50));
    fs.writeFileSync(statePath, JSON.stringify(other, null, 2), { mode: 0o600 });
    const future = new Date(Date.now() + 1000);
    fs.utimesSync(statePath, future, future);

    // Directly mutate state without going through autoSave so the
    // mutation survives long enough to call save() explicitly with the
    // bypass flag. This simulates a caller that has set the flag up-front
    // for idempotent / observer-only mutations.
    const st = sm.getState() as typeof sm.getState extends () => infer S ? S : never;
    // Typing gymnastics — getState returns Readonly<AgentState>, but we
    // need to mutate for the test. Cast through any.
    (sm.getState() as unknown as { config: { githubUsername: string } }).config.githubUsername =
      'alice-overwrite-attempt';
    void st;

    expect(() => sm.save({ allowReloadAndLoseMutation: true })).not.toThrow();

    // In-memory state now reflects the external write, NOT our stale mutation.
    expect(sm.getState().config.githubUsername).toBe('carol');
    const onDisk = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    expect(onDisk.config.githubUsername).toBe('carol');
  });
});
