/**
 * Tests for Zod schema validation in state-schema.ts
 */

import { describe, it, expect } from 'vitest';
import {
  AgentStateSchema,
  AgentConfigSchema,
  FetchedPRSchema,
  malformedWorkClaimCount,
  MergedPRSchema,
  ClosedPRSchema,
  ShelvedPRRefSchema,
  RepoScoreSchema,
  TrackedIssueSchema,
  unknownStateKeys,
  type AgentConfig,
} from './state-schema.js';
import { makeFetchedPR } from './test-utils.js';
import { serializeState } from './state-prune.js';

describe('AgentStateSchema', () => {
  describe('missing optional fields get defaults', () => {
    it('should populate all fields with defaults from minimal { version: 4 } input', () => {
      const result = AgentStateSchema.parse({ version: 4 });

      // Top-level defaults
      expect(result.version).toBe(4);
      expect(result.repoScores).toEqual({});
      expect(result.activeIssues).toEqual([]);

      // lastRunAt should be a valid ISO string
      expect(typeof result.lastRunAt).toBe('string');
      expect(new Date(result.lastRunAt).toISOString()).toBe(result.lastRunAt);

      // Config defaults
      expect(result.config.setupComplete).toBe(false);
      expect(result.config.githubUsername).toBe('');
      expect(result.config.maxActivePRs).toBe(10);
      expect(result.config.dormantThresholdDays).toBe(30);
      expect(result.config.approachingDormantDays).toBe(25);
      expect(result.config.maxIssueAgeDays).toBe(90);
      expect(result.config.languages).toEqual(['typescript', 'javascript']);
      expect(result.config.labels).toEqual(['good first issue', 'help wanted']);
      expect(result.config.excludeRepos).toEqual([]);
      expect(result.config.trustedProjects).toEqual([]);
      expect(result.config.minRepoScoreThreshold).toBe(4);
      expect(result.config.starredRepos).toEqual([]);
      expect(result.config.squashByDefault).toBe(true);
      expect(result.config.minStars).toBe(50);
      expect(result.config.includeDocIssues).toBe(true);
      expect(result.config.aiPolicyBlocklist).toEqual(['matplotlib/matplotlib']);
      expect(result.config.shelvedPRUrls).toEqual([]);
      expect(result.config.dismissedIssues).toEqual({});
      expect(result.config.dismissedPRHeads).toEqual({});
      expect(result.config.projectCategories).toEqual([]);
      expect(result.config.preferredOrgs).toEqual([]);
    });

    it('should preserve custom config values while defaulting the rest', () => {
      const result = AgentStateSchema.parse({
        version: 4,
        config: { githubUsername: 'testuser' },
      });

      expect(result.config.githubUsername).toBe('testuser');
      // Other config fields should still get defaults
      expect(result.config.maxActivePRs).toBe(10);
      expect(result.config.languages).toEqual(['typescript', 'javascript']);
      expect(result.config.setupComplete).toBe(false);
    });
  });

  describe('unknown keys pass through (#1831)', () => {
    it('keeps unknown top-level, config and ledger keys so an older client cannot drop them', () => {
      const raw = {
        version: 4,
        fromNewerRelease: { a: 1 },
        config: { githubUsername: 'u', newerConfigFlag: true },
        mergedPRs: [
          { url: 'https://github.com/o/r/pull/1', title: 't', mergedAt: '2026-01-01T00:00:00Z', newerLedgerField: 3 },
        ],
      };
      const result = AgentStateSchema.parse(raw);
      const roundTrip = JSON.parse(serializeState(result));

      expect(roundTrip.fromNewerRelease).toEqual({ a: 1 });
      expect(roundTrip.config.newerConfigFlag).toBe(true);
      expect(roundTrip.mergedPRs[0].newerLedgerField).toBe(3);
      expect(unknownStateKeys(raw)).toEqual(['fromNewerRelease']);
    });

    it('accepts enum values from a newer release instead of rejecting the state', () => {
      const result = AgentStateSchema.safeParse({
        version: 4,
        closedPRs: [
          {
            url: 'https://github.com/o/r/pull/2',
            title: 't',
            closedAt: '2026-01-01T00:00:00Z',
            closeReason: 'brand-new-reason',
          },
        ],
      });
      expect(result.success).toBe(true);
    });

    it('keeps newer overnight and search-rotation fields', () => {
      const raw = {
        version: 4,
        lastOvernight: { runAt: 'x', reportPath: 'p', prepareCount: 0, judgmentCount: 0, newerOvernightField: 1 },
        searchRotation: { languageOffset: 0, newerCursor: 7 },
      };
      const roundTrip = JSON.parse(serializeState(AgentStateSchema.parse(raw)));
      expect(roundTrip.lastOvernight.newerOvernightField).toBe(1);
      expect(roundTrip.searchRotation.newerCursor).toBe(7);
    });

    it('keeps typo protection on the inferred types', () => {
      const config = AgentStateSchema.parse({ version: 4 }).config as AgentConfig;
      // @ts-expect-error a misspelled config key must not compile
      expect(config.githubUsrname).toBeUndefined();
    });

    it('still drops retired config keys', () => {
      const result = AgentStateSchema.parse({ version: 4, config: { githubUsername: '', snoozedPRs: { x: 'y' } } });
      expect(result.config).not.toHaveProperty('snoozedPRs');
    });

    it.each(['autoFormatBeforePush', 'trustOwnRepoWrites', 'healthCheckFreshnessMinutes'])(
      'strips the retired config key %s (#2014)',
      (key) => {
        const result = AgentStateSchema.parse({ version: 4, config: { githubUsername: '', [key]: 'any' } });
        expect(result.config).not.toHaveProperty(key);
      },
    );
  });

  describe('invalid critical fields fail', () => {
    it('should fail for version: 1 (wrong literal)', () => {
      const result = AgentStateSchema.safeParse({ version: 1 });
      expect(result.success).toBe(false);
    });

    it('should fail for version: 2 (old version literal)', () => {
      const result = AgentStateSchema.safeParse({ version: 2 });
      expect(result.success).toBe(false);
    });

    it('should fail for version: "two" (wrong type)', () => {
      const result = AgentStateSchema.safeParse({ version: 'two' });
      expect(result.success).toBe(false);
    });

    it('should fail for config as a string', () => {
      const result = AgentStateSchema.safeParse({ version: 4, config: 'not-an-object' });
      expect(result.success).toBe(false);
    });

    it('should fail for empty object (missing version)', () => {
      const result = AgentStateSchema.safeParse({});
      expect(result.success).toBe(false);
    });

    it('should fail for null', () => {
      const result = AgentStateSchema.safeParse(null);
      expect(result.success).toBe(false);
    });

    it('should fail for a string', () => {
      const result = AgentStateSchema.safeParse('string');
      expect(result.success).toBe(false);
    });
  });

  describe('searchRotation (oss-scout cursors)', () => {
    // z.object strips unknown keys, so any scout cursor missing from the schema
    // is silently dropped on load and scout's rotation restarts at 0 each run.
    it('keeps every oss-scout rotation cursor across a parse', () => {
      const searchRotation = {
        languageOffset: 3,
        phase0Offset: 1,
        starredOffset: 2,
        maintainedOffset: 4,
        strategyOffset: 5,
        lastRotatedAt: '2026-09-19T00:00:00.000Z',
      };
      const result = AgentStateSchema.parse({ version: 4, searchRotation });
      expect(result.searchRotation).toEqual(searchRotation);
    });

    it('defaults the new cursors on state written before oss-scout 1.7.0', () => {
      const result = AgentStateSchema.parse({ version: 4, searchRotation: { languageOffset: 2 } });
      expect(result.searchRotation).toEqual({
        languageOffset: 2,
        phase0Offset: 0,
        starredOffset: 0,
        maintainedOffset: 0,
        strategyOffset: 0,
      });
    });
  });

  describe('new v4 fields', () => {
    it('should accept StoredMergedPR with learningsExtractedAt', () => {
      const result = AgentStateSchema.parse({
        version: 4,
        mergedPRs: [
          {
            url: 'https://github.com/o/r/pull/1',
            title: 'Fix bug',
            mergedAt: '2025-01-01',
            learningsExtractedAt: '2025-02-01T00:00:00Z',
          },
        ],
      });
      expect(result.mergedPRs![0].learningsExtractedAt).toBe('2025-02-01T00:00:00Z');
    });

    it('should accept StoredClosedPR with learningsExtractedAt', () => {
      const result = AgentStateSchema.parse({
        version: 4,
        closedPRs: [
          {
            url: 'https://github.com/o/r/pull/2',
            title: 'Try fix',
            closedAt: '2025-01-01',
            learningsExtractedAt: '2025-02-01T00:00:00Z',
          },
        ],
      });
      expect(result.closedPRs![0].learningsExtractedAt).toBe('2025-02-01T00:00:00Z');
    });

    it('should accept legacy StoredMergedPR/StoredClosedPR entries without ledger fields (#1461)', () => {
      const result = AgentStateSchema.parse({
        version: 4,
        mergedPRs: [{ url: 'https://github.com/o/r/pull/1', title: 'Fix bug', mergedAt: '2025-01-01' }],
        closedPRs: [{ url: 'https://github.com/o/r/pull/2', title: 'Try fix', closedAt: '2025-01-01' }],
      });
      expect(result.mergedPRs![0].openedAt).toBeUndefined();
      expect(result.mergedPRs![0].firstMaintainerResponseAt).toBeUndefined();
      expect(result.closedPRs![0].openedAt).toBeUndefined();
      expect(result.closedPRs![0].firstMaintainerResponseAt).toBeUndefined();
    });

    it('should accept StoredMergedPR with openedAt and firstMaintainerResponseAt (#1461)', () => {
      const result = AgentStateSchema.parse({
        version: 4,
        mergedPRs: [
          {
            url: 'https://github.com/o/r/pull/1',
            title: 'Fix bug',
            mergedAt: '2025-01-10T00:00:00Z',
            openedAt: '2025-01-01T00:00:00Z',
            firstMaintainerResponseAt: '2025-01-03T00:00:00Z',
          },
        ],
      });
      expect(result.mergedPRs![0].openedAt).toBe('2025-01-01T00:00:00Z');
      expect(result.mergedPRs![0].firstMaintainerResponseAt).toBe('2025-01-03T00:00:00Z');
    });

    it('should accept StoredClosedPR with openedAt and firstMaintainerResponseAt (#1461)', () => {
      const result = AgentStateSchema.parse({
        version: 4,
        closedPRs: [
          {
            url: 'https://github.com/o/r/pull/2',
            title: 'Try fix',
            closedAt: '2025-01-10T00:00:00Z',
            openedAt: '2025-01-01T00:00:00Z',
            firstMaintainerResponseAt: '2025-01-03T00:00:00Z',
          },
        ],
      });
      expect(result.closedPRs![0].openedAt).toBe('2025-01-01T00:00:00Z');
      expect(result.closedPRs![0].firstMaintainerResponseAt).toBe('2025-01-03T00:00:00Z');
    });

    it('should accept digest MergedPR/ClosedPR entries with and without openedAt (#1461)', () => {
      const base = {
        url: 'https://github.com/o/r/pull/3',
        repo: 'o/r',
        number: 3,
        title: 'Feat',
      };
      expect(MergedPRSchema.parse({ ...base, mergedAt: '2025-01-10' }).openedAt).toBeUndefined();
      expect(MergedPRSchema.parse({ ...base, mergedAt: '2025-01-10', openedAt: '2025-01-01' }).openedAt).toBe(
        '2025-01-01',
      );
      expect(ClosedPRSchema.parse({ ...base, closedAt: '2025-01-10' }).openedAt).toBeUndefined();
      expect(ClosedPRSchema.parse({ ...base, closedAt: '2025-01-10', openedAt: '2025-01-01' }).openedAt).toBe(
        '2025-01-01',
      );
    });

    it('keeps retired root fields written by older clients verbatim (#1948)', () => {
      const retired = {
        analyzedIssueConversations: [{ url: 'https://github.com/o/r/issues/1', repo: 'o/r', analyzedAt: '2025-03-01' }],
        prFollowUpHistory: {
          'https://github.com/o/r/pull/1': [{ tier: 'light_check_in', timestamp: '2025-03-01T00:00:00Z' }],
        },
        workflowState: { workflowName: 'draft-first', currentStep: '1', lastUpdatedAt: '2025-03-01T00:00:00Z' },
      };
      const result = AgentStateSchema.parse({ version: 4, ...retired });
      expect(result).toMatchObject(retired);
    });

    it('should accept gistId field', () => {
      const result = AgentStateSchema.parse({ version: 4, gistId: 'abc123' });
      expect(result.gistId).toBe('abc123');
    });

    it('should default gistId to undefined', () => {
      const result = AgentStateSchema.parse({ version: 4 });
      expect(result.gistId).toBeUndefined();
    });
  });
});

describe('AgentConfigSchema', () => {
  describe('partial config with defaults', () => {
    it('should produce full config with all defaults from empty object', () => {
      const result = AgentConfigSchema.parse({});

      expect(result.complexIssues).toBe('off');
      expect(result.setupComplete).toBe(false);
      expect(result.maxActivePRs).toBe(10);
      expect(result.dormantThresholdDays).toBe(30);
      expect(result.approachingDormantDays).toBe(25);
      expect(result.maxIssueAgeDays).toBe(90);
      expect(result.languages).toEqual(['typescript', 'javascript']);
      expect(result.labels).toEqual(['good first issue', 'help wanted']);
      expect(result.excludeRepos).toEqual([]);
      expect(result.trustedProjects).toEqual([]);
      expect(result.githubUsername).toBe('');
      expect(result.minRepoScoreThreshold).toBe(4);
      expect(result.starredRepos).toEqual([]);
      expect(result.squashByDefault).toBe(true);
      expect(result.minStars).toBe(50);
      expect(result.includeDocIssues).toBe(true);
      expect(result.aiPolicyBlocklist).toEqual(['matplotlib/matplotlib']);
      expect(result.shelvedPRUrls).toEqual([]);
      expect(result.dismissedIssues).toEqual({});
      expect(result.dismissedPRHeads).toEqual({});
      expect(result.projectCategories).toEqual([]);
      expect(result.preferredOrgs).toEqual([]);
    });

    it('defaults maxConcurrentImplementations to 2 and keeps an explicit value, including 0 (#1856)', () => {
      expect(AgentConfigSchema.parse({}).maxConcurrentImplementations).toBe(2);
      expect(AgentConfigSchema.parse({ maxConcurrentImplementations: 0 }).maxConcurrentImplementations).toBe(0);
      expect(() => AgentConfigSchema.parse({ maxConcurrentImplementations: -1 })).toThrow();
    });

    it('keeps dismissedPRHeads entries and defaults the key for states written before it existed (#1857)', () => {
      const prUrl = 'https://github.com/owner/repo/pull/42';
      const sha = 'a'.repeat(40);
      expect(AgentConfigSchema.parse({ dismissedPRHeads: { [prUrl]: sha } }).dismissedPRHeads).toEqual({
        [prUrl]: sha,
      });
      // A state saved before the key existed: dismissedIssues carries the PR, dismissedPRHeads is filled in empty.
      const legacy = AgentConfigSchema.parse({ dismissedIssues: { [prUrl]: '2026-06-02T12:00:00.000Z' } });
      expect(legacy.dismissedPRHeads).toEqual({});
    });

    it('folds dismiss and status-override keys naming the same issue or PR: newest value, /pull/ key (#2001)', () => {
      const canonical = 'https://github.com/Owner/Repo/pull/7';
      const typed = 'https://github.com/owner/repo/issues/7';
      const other = 'https://github.com/owner/repo/issues/8';
      const newerOverride = { status: 'needs_addressing', setAt: '2026-11-05T00:00:00Z', lastActivityAt: 'z' };
      const config = AgentConfigSchema.parse({
        dismissedIssues: { [typed]: '2026-11-05T00:00:00.000Z', [canonical]: '2026-11-01T00:00:00.000Z', [other]: 'x' },
        dismissedPRHeads: { [canonical]: 'a'.repeat(40), [typed]: 'b'.repeat(40) },
        statusOverrides: {
          [typed]: newerOverride,
          [canonical]: { status: 'waiting_on_maintainer', setAt: '2026-11-04T00:00:00Z', lastActivityAt: 'z' },
        },
      });
      // The newest value is kept under the /pull/ key an older client looks up.
      expect(config.dismissedIssues).toEqual({ [canonical]: '2026-11-05T00:00:00.000Z', [other]: 'x' });
      // The head recorded with the winning (typed) dismiss follows it.
      expect(config.dismissedPRHeads).toEqual({ [canonical]: 'b'.repeat(40) });
      expect(config.statusOverrides).toEqual({ [canonical]: newerOverride });
    });

    it('drops a dismiss head recorded under a losing key: the newest dismiss had none (#2001)', () => {
      const canonical = 'https://github.com/owner/repo/pull/7';
      const typed = 'https://github.com/Owner/Repo/pull/7';
      const config = AgentConfigSchema.parse({
        dismissedIssues: { [canonical]: '2026-11-01T00:00:00.000Z', [typed]: '2026-11-05T00:00:00.000Z' },
        dismissedPRHeads: { [canonical]: 'a'.repeat(40) },
      });
      expect(config.dismissedIssues).toEqual({ [canonical]: '2026-11-05T00:00:00.000Z' });
      expect(config.dismissedPRHeads).toEqual({});
    });

    it('should preserve overridden values while defaulting the rest', () => {
      const result = AgentConfigSchema.parse({ maxActivePRs: 20 });

      expect(result.maxActivePRs).toBe(20);
      // Rest should still be defaults
      expect(result.githubUsername).toBe('');
      expect(result.languages).toEqual(['typescript', 'javascript']);
      expect(result.setupComplete).toBe(false);
    });
  });

  describe('squashByDefault union type', () => {
    it('should accept boolean true', () => {
      const result = AgentConfigSchema.parse({ squashByDefault: true });
      expect(result.squashByDefault).toBe(true);
    });

    it('should accept boolean false', () => {
      const result = AgentConfigSchema.parse({ squashByDefault: false });
      expect(result.squashByDefault).toBe(false);
    });

    it('should accept string "ask"', () => {
      const result = AgentConfigSchema.parse({ squashByDefault: 'ask' });
      expect(result.squashByDefault).toBe('ask');
    });

    it('should reject invalid string "never"', () => {
      const result = AgentConfigSchema.safeParse({ squashByDefault: 'never' });
      expect(result.success).toBe(false);
    });

    it('should reject number 42', () => {
      const result = AgentConfigSchema.safeParse({ squashByDefault: 42 });
      expect(result.success).toBe(false);
    });
  });
});

describe('ShelvedPRRefSchema', () => {
  const validShelvedPR = {
    number: 1,
    url: 'https://github.com/owner/repo/pull/1',
    title: 'Fix bug',
    repo: 'owner/repo',
    daysSinceActivity: 5,
    status: 'needs_addressing' as const,
  };

  describe('enum validation', () => {
    it('should pass for valid ShelvedPRRef with needs_addressing', () => {
      expect(ShelvedPRRefSchema.safeParse(validShelvedPR).success).toBe(true);
    });

    it('should pass for valid ShelvedPRRef with waiting_on_maintainer', () => {
      expect(ShelvedPRRefSchema.safeParse({ ...validShelvedPR, status: 'waiting_on_maintainer' }).success).toBe(true);
    });

    it('keeps a status a newer release added, and rejects a non-string (#2005)', () => {
      expect(ShelvedPRRefSchema.parse({ ...validShelvedPR, status: 'dormant' }).status).toBe('dormant');
      expect(ShelvedPRRefSchema.safeParse({ ...validShelvedPR, status: 3 }).success).toBe(false);
    });
  });
});

describe('FetchedPRSchema (#1456)', () => {
  it('should accept a full real FetchedPR and preserve enrichment fields via passthrough', () => {
    const pr = makeFetchedPR();
    const result = FetchedPRSchema.safeParse(pr);
    expect(result.success).toBe(true);
    // .passthrough() must keep the fields the schema does not pin, so a
    // round-tripped digest loses nothing the dashboard renders.
    expect(result.data).toEqual(pr);
  });

  it('should accept a legacy minimal entry with only the identity/status core', () => {
    const legacy = {
      url: 'https://github.com/owner/repo/pull/7',
      repo: 'owner/repo',
      number: 7,
      status: 'waiting_on_maintainer',
    };
    expect(FetchedPRSchema.safeParse(legacy).success).toBe(true);
  });

  it('should reject an entry missing url', () => {
    const garbage = { repo: 'owner/repo', number: 7, status: 'waiting_on_maintainer' };
    expect(FetchedPRSchema.safeParse(garbage).success).toBe(false);
  });

  it('keeps a status a newer release added, and rejects a missing one (#2005)', () => {
    const entry = { url: 'https://github.com/owner/repo/pull/7', repo: 'owner/repo', number: 7 };
    expect(FetchedPRSchema.parse({ ...entry, status: 'dormant' }).status).toBe('dormant');
    expect(FetchedPRSchema.safeParse(entry).success).toBe(false);
  });

  it('should parse a persisted state whose lastDigest carries populated PR arrays', () => {
    // Regression guard for the load path: tightening the digest arrays from
    // z.any() must not reject states persisted by real producers, where
    // every entry is a full FetchedPR.
    const pr = makeFetchedPR();
    const state = {
      version: 4,
      lastDigest: {
        generatedAt: '2026-06-01T00:00:00Z',
        openPRs: [pr],
        needsAddressingPRs: [],
        waitingOnMaintainerPRs: [pr],
        recentlyClosedPRs: [],
        recentlyMergedPRs: [],
        shelvedPRs: [],
        autoUnshelvedPRs: [],
        summary: { totalActivePRs: 1, totalNeedingAttention: 0, totalMergedAllTime: 5, mergeRate: 83.3 },
      },
    };
    const result = AgentStateSchema.safeParse(state);
    expect(result.success).toBe(true);
    expect(result.data?.lastDigest?.openPRs).toEqual([pr]);
  });
});

describe('RepoScoreSchema', () => {
  const validRepoScore = {
    repo: 'owner/repo',
    score: 8,
    mergedPRCount: 3,
    closedWithoutMergeCount: 1,
    avgResponseDays: 2.5,
    lastMergedAt: '2025-06-01T00:00:00Z',
    lastEvaluatedAt: '2025-06-15T00:00:00Z',
    signals: {
      hasActiveMaintainers: true,
      isResponsive: true,
      hasHostileComments: false,
    },
    stargazersCount: 500,
    language: 'TypeScript',
  };

  describe('validation', () => {
    it('should pass for a valid complete RepoScore', () => {
      const result = RepoScoreSchema.safeParse(validRepoScore);
      expect(result.success).toBe(true);
      if (result.success) {
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.repo).toBe('owner/repo');
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.score).toBe(8);
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.signals.hasActiveMaintainers).toBe(true);
      }
    });

    it('should accept avgResponseDays as null (nullable field)', () => {
      const result = RepoScoreSchema.safeParse({
        ...validRepoScore,
        avgResponseDays: null,
      });
      expect(result.success).toBe(true);
      if (result.success) {
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.avgResponseDays).toBeNull();
      }
    });

    it('should fail when required repo field is missing', () => {
      const { repo: _repo, ...withoutRepo } = validRepoScore;
      const result = RepoScoreSchema.safeParse(withoutRepo);
      expect(result.success).toBe(false);
    });
  });
});

describe('TrackedIssueSchema', () => {
  const validTrackedIssue = {
    id: 42,
    url: 'https://github.com/owner/repo/issues/42',
    repo: 'owner/repo',
    number: 42,
    title: 'Add dark mode support',
    status: 'candidate' as const,
    labels: ['enhancement', 'good first issue'],
    createdAt: '2025-01-15T10:00:00Z',
    updatedAt: '2025-01-20T15:30:00Z',
    vetted: true,
    vettingResult: {
      passedAllChecks: true,
      checks: {
        noExistingPR: true,
        notClaimed: true,
        projectActive: true,
        clearRequirements: true,
        contributionGuidelinesFound: true,
      },
      notes: ['Looks good to contribute'],
    },
  };

  describe('validation', () => {
    it('should pass for a valid TrackedIssue with all fields', () => {
      const result = TrackedIssueSchema.safeParse(validTrackedIssue);
      expect(result.success).toBe(true);
      if (result.success) {
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.id).toBe(42);
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.status).toBe('candidate');
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.vettingResult?.passedAllChecks).toBe(true);
      }
    });

    it('keeps a status a newer release added, and rejects a non-string (#2005)', () => {
      expect(TrackedIssueSchema.parse({ ...validTrackedIssue, status: 'abandoned' }).status).toBe('abandoned');
      expect(TrackedIssueSchema.safeParse({ ...validTrackedIssue, status: null }).success).toBe(false);
    });

    it('should pass when optional vettingResult is omitted', () => {
      const { vettingResult: _vr, ...withoutVetting } = validTrackedIssue;
      const result = TrackedIssueSchema.safeParse(withoutVetting);
      expect(result.success).toBe(true);
      if (result.success) {
        // eslint-disable-next-line vitest/no-conditional-expect -- type guard: the assertion above already pins this branch
        expect(result.data.vettingResult).toBeUndefined();
      }
    });
  });
});

describe('WorkClaimSchema / state.workClaims (#1856, #1852)', () => {
  const claim = {
    kind: 'implementation',
    url: 'https://github.com/owner/repo/issues/1',
    session: 'air/20261102T1200',
    startedAt: '2026-11-02T12:00:00.000Z',
    expiresAt: '2026-11-03T12:00:00.000Z',
    status: 'running',
    worktree: '/work/wt/a',
  };

  it('defaults workClaims to [] for a state written before the key existed (migration)', () => {
    expect(AgentStateSchema.parse({ version: 4 }).workClaims).toEqual([]);
    const legacy = AgentStateSchema.parse({ version: 4, config: { githubUsername: 'u' }, searchSeen: [] });
    expect(legacy.workClaims).toEqual([]);
    expect(legacy.config.maxConcurrentImplementations).toBe(2);
  });

  it('round-trips a claim with its optional fields', () => {
    const full = {
      ...claim,
      branch: 'fix/x',
      runId: 'r1',
      host: 'air',
      machineId: 'm1',
      finishedAt: '2026-11-02T13:00:00.000Z',
    };
    const parsed = AgentStateSchema.parse({ version: 4, workClaims: [full] });
    expect(parsed.workClaims).toEqual([full]);
  });

  it('accepts a kind or status this release does not know, and extra fields, instead of rejecting the state (#1831)', () => {
    const parsed = AgentStateSchema.parse({
      version: 4,
      workClaims: [{ ...claim, kind: 'review', status: 'paused', collectedBy: 'newer-client' }],
    });
    expect(parsed.workClaims[0]).toMatchObject({ kind: 'review', status: 'paused', collectedBy: 'newer-client' });
  });

  it('drops a claim it cannot read and keeps the rest, instead of rejecting the whole state (#1856)', () => {
    const raw = { version: 4, workClaims: [{ url: claim.url }, claim, 'garbage', null] };
    const parsed = AgentStateSchema.parse(raw);
    expect(parsed.workClaims).toEqual([claim]);
    expect(malformedWorkClaimCount(raw, parsed)).toBe(3);
    expect(malformedWorkClaimCount({ version: 4 }, parsed)).toBe(0);
    expect(malformedWorkClaimCount(null, parsed)).toBe(0);
  });

  it('survives serializeState unchanged (not pruned on save)', () => {
    const state = AgentStateSchema.parse({ version: 4, workClaims: [claim] });
    expect(JSON.parse(serializeState(state as never)).workClaims).toEqual([claim]);
  });
});

describe('guidelinesReviews (#1929)', () => {
  it('is absent on state written before the field existed, and survives a round trip once set', () => {
    expect(AgentStateSchema.parse({ version: 4 }).guidelinesReviews).toBeUndefined();
    const reviews = { 'owner/repo': { reviewedAt: '2026-11-19T10:00:00.000Z', sha256: 'aa' } };
    expect(AgentStateSchema.parse({ version: 4, guidelinesReviews: reviews }).guidelinesReviews).toEqual(reviews);
  });

  it('keeps every entry, readable or not, so one bad entry does not cost the others on the next save', () => {
    const good = { reviewedAt: '2026-11-19T10:00:00.000Z', sha256: 'aa' };
    const raw = { 'owner/repo': good, 'bad/entry': 'yes', 'newer/client': { ...good, approvedBy: 'x' } };
    expect(AgentStateSchema.parse({ version: 4, guidelinesReviews: raw }).guidelinesReviews).toEqual(raw);
  });

  it('reads a map that is not an object as no reviews instead of rejecting the state', () => {
    const parsed = AgentStateSchema.parse({ version: 4, guidelinesReviews: 'yes' });
    expect(parsed.guidelinesReviews).toBeUndefined();
    expect(parsed.version).toBe(4);
  });
});
