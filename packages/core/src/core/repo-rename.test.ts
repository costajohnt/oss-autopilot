/**
 * A repo that GitHub moved to a new owner or name (#2198): nothing in the
 * state may keep the old name, and what the user decided under either name
 * has to go on applying under the new one.
 */

import { describe, expect, it } from 'vitest';
import { renameRepo } from './repo-rename.js';
import { effectivePolicy } from './repo-policy.js';
import { StateManager } from './state.js';
import { AgentStateSchema } from './state-schema.js';
import { makeDailyDigest, makeFetchedPR, makeRepoScore } from './test-utils.js';
import type { AgentState, TrackedIssue, WorkClaim } from './types.js';

const OLD = 'Acme/widget';
const NEW = 'NewOrg/gadget';
const OLD_URL = `https://github.com/${OLD}`;
const NEW_URL = `https://github.com/${NEW}`;
const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-02-01T00:00:00.000Z';

const policy = (overrides: Record<string, unknown> = {}) => ({
  aiPolicy: 'banned',
  cla: 'none',
  commitRules: [],
  prGate: 'none',
  source: [],
  reviewedByUser: true,
  updatedAt: T1,
  ...overrides,
});

const claim = (url: string, session: string): WorkClaim => ({
  url,
  session,
  kind: 'pr',
  status: 'running',
  startedAt: T1,
  expiresAt: '2999-01-01T00:00:00.000Z',
  branch: 'fix/x',
});

const issue = (url: string, repo: string, updatedAt: string): TrackedIssue => ({
  url,
  repo,
  updatedAt,
  id: 1,
  number: 5,
  title: 'An issue',
  status: 'claimed',
  labels: [],
  createdAt: T1,
  vetted: false,
});

const pick = (issueUrl: string, grade: number) => ({
  issueUrl,
  grade,
  recommendation: 'approve',
  source: 'vet' as const,
});

/** The config lists that hold languages, labels or organisations, not repos. */
const LISTS_WITHOUT_REPOS = [
  'boostIssueTypes',
  'botAccounts',
  'labels',
  'languages',
  'preferredOrgs',
  'projectCategories',
  'untrackedOrgs',
];

/** A state that names `repo` in every field that can hold a repo name or URL. */
function fullState(repo: string): Record<string, unknown> {
  const url = `https://github.com/${repo}`;
  const lower = repo.toLowerCase();
  const pr = makeFetchedPR({ repo, number: 9 });
  const ref = { url: `${url}/pull/9`, repo, number: 9, title: 'x' };
  const shelvedRef = { ...ref, daysSinceActivity: 1, status: 'waiting_on_maintainer' };
  const pickSnapshot = pick(`${url}/issues/5`, 7);
  return {
    version: 4,
    gistId: 'g1',
    lastRunAt: T1,
    lastDigestAt: T1,
    lastStrategyAt: T1,
    monthlyMergedCounts: { '2026-01': 1 },
    monthlyClosedCounts: { '2026-01': 1 },
    monthlyOpenedCounts: { '2026-01': 1 },
    repoScores: { [repo]: makeRepoScore({ repo, mergedPRCount: 1, lastEvaluatedAt: T1 }) },
    config: {
      setupComplete: true,
      excludeRepos: [repo, 'other/repo'],
      avoidRepos: [repo],
      trustedProjects: [repo],
      starredRepos: [repo],
      aiPolicyBlocklist: [repo],
      keepForks: [repo],
      shelvedPRUrls: [`${url}/pull/9`],
      shelvedPRInfo: { [`${lower}#9`]: { at: T1, reasons: ['ci_failing'] } },
      dismissedIssues: { [`${url}/issues/5`]: T1 },
      dismissedPRHeads: { [`${url}/pull/9`]: 'abc' },
      statusOverrides: { [`${url}/pull/9`]: { status: 'waiting_on_maintainer', setAt: T1, lastActivityAt: T1 } },
    },
    lastDigest: makeDailyDigest({
      openPRs: [pr],
      carriedPRs: { [pr.url]: T1 },
      recentlyClosedPRs: [{ ...ref, closedAt: T1, issueUrl: `${url}/issues/5` }],
      recentlyMergedPRs: [{ ...ref, mergedAt: T1 }],
      shelvedPRs: [shelvedRef],
      autoUnshelvedPRs: [shelvedRef],
    } as Parameters<typeof makeDailyDigest>[0]),
    localRepoCache: {
      repos: { [repo]: { path: '/src/w', exists: true, currentBranch: 'main' } },
      scanPaths: [],
      cachedAt: T1,
    },
    mergedPRs: [{ url: `${url}/pull/1`, title: 'm', mergedAt: T1, issueUrl: `${url}/issues/5`, pick: pickSnapshot }],
    closedPRs: [{ url: `${url}/pull/2`, title: 'c', closedAt: T1 }],
    activeIssues: [issue(`${url}/issues/5`, repo, T1)],
    searchSeen: [{ url: `${url}/issues/6`, lastSeenAt: T1 }],
    searchRotation: { languageOffset: 1 },
    pickSnapshots: [pickSnapshot],
    lastOvernight: {
      runAt: T1,
      reportPath: '/r.md',
      prepareCount: 1,
      judgmentCount: 0,
      prepared: [{ url: `${url}/pull/9`, branch: 'fix/x', recordedAt: T1 }],
      implementUrl: `${url}/issues/5`,
      implementAttempts: [{ url: `${url}/issues/5`, attemptedAt: T1, outcome: 'prepared' }],
    },
    workClaims: [claim(`${url}/pull/9`, 's1')],
    recentNewPRs: [{ url: `${url}/pull/9`, openedAt: T1 }],
    guidelinesReviews: { [repo]: { reviewedAt: T1, sha256: 'x' } },
    repoPolicies: { [lower]: policy() },
    fromNewerRelease: { byRepo: { [repo]: true }, urls: [`${url}/discussions/3#x`] },
  };
}

const waitingSince = (at: string) => ({ setAt: at, lastActivityAt: at, status: 'waiting_on_maintainer' as const });

const parse = (raw: unknown): AgentState => AgentStateSchema.parse(raw);

function blank(overrides: Partial<AgentState> = {}, config: Partial<AgentState['config']> = {}): AgentState {
  const state = parse({ version: 4, lastRunAt: T1 });
  return { ...state, ...overrides, config: { ...state.config, ...config } };
}

describe('renameRepo', () => {
  it('leaves the old name nowhere in the state', () => {
    const state = parse(fullState(OLD));
    // A field added to the schema later has to be added to fullState, or this fails.
    expect(Object.keys(fullState(OLD))).toEqual(expect.arrayContaining(Object.keys(AgentStateSchema.shape)));
    const lists = Object.entries(state.config).filter(([, value]) => typeof value === 'object');
    const unnamed = lists.filter(([, value]) => !JSON.stringify(value).toLowerCase().includes(OLD.toLowerCase()));
    expect(unnamed.map(([key]) => key).toSorted()).toEqual(LISTS_WITHOUT_REPOS);

    renameRepo(state, OLD, NEW);
    expect(JSON.stringify(state).toLowerCase()).not.toContain(OLD.toLowerCase());
    // Nothing was dropped on the way: it is the state of a repo that always had the new name.
    expect(state).toEqual(parse(fullState(NEW)));
  });

  it('finds entries written with other casing, and leaves names that only look alike', () => {
    const others = ['acme/widget-pro', 'acme/widgets', 'other/widget'];
    const urls = others.map((repo) => `https://github.com/${repo}/pull/1`);
    const state = blank(
      { workClaims: [{ ...claim(`${OLD_URL}/pull/9`, 's1'), branch: 'acme/widget', worktree: '/src/acme/widget' }] },
      { excludeRepos: ['ACME/Widget', ...others], shelvedPRUrls: urls },
    );
    renameRepo(state, OLD, NEW);
    expect(state.config.excludeRepos).toEqual([NEW, ...others]);
    expect(state.config.shelvedPRUrls).toEqual(urls);
    // A branch and a directory keep the name they were given.
    expect(state.workClaims[0]).toMatchObject({ url: `${NEW_URL}/pull/9`, branch: 'acme/widget' });
    expect(state.workClaims[0].worktree).toBe('/src/acme/widget');
  });

  it('keeps every entry when only the casing of the name changed', () => {
    const state = parse(fullState(OLD));
    renameRepo(state, OLD, 'acme/Widget');
    expect(state).toEqual(parse(fullState('acme/Widget')));
  });
});

describe('renameRepo when both names have an entry', () => {
  it.each([
    { label: 'the old name', at: { old: T2, new: T1 }, head: 'old-head' },
    { label: 'the new name', at: { old: T1, new: T2 }, head: 'new-head' },
  ])('keeps the later choice, made under $label', ({ at, head }) => {
    const state = blank(
      {},
      {
        dismissedIssues: { [`${OLD_URL}/pull/9`]: at.old, [`${NEW_URL}/pull/9`]: at.new },
        dismissedPRHeads: { [`${OLD_URL}/pull/9`]: 'old-head', [`${NEW_URL}/pull/9`]: 'new-head' },
        statusOverrides: { [`${OLD_URL}/pull/9`]: waitingSince(at.old), [`${NEW_URL}/pull/9`]: waitingSince(at.new) },
        shelvedPRUrls: [`${OLD_URL}/pull/9`, `${NEW_URL}/pull/9`],
        shelvedPRInfo: { 'acme/widget#9': { at: at.old }, 'neworg/gadget#9': { at: at.new } },
      },
    );
    renameRepo(state, OLD, NEW);
    const key = `${NEW_URL}/pull/9`;
    expect(state.config).toMatchObject({
      dismissedIssues: { [key]: T2 },
      dismissedPRHeads: { [key]: head },
      statusOverrides: { [key]: { setAt: T2 } },
      shelvedPRUrls: [key],
      shelvedPRInfo: { 'neworg/gadget#9': { at: T2 } },
    });
  });

  it.each([
    {
      label: "the user's ban over a later reading of the docs",
      old: policy(),
      new: policy({ aiPolicy: 'allowed', reviewedByUser: false, updatedAt: T2 }),
      kept: 'banned',
    },
    {
      label: 'an unreviewed ban over a later reading',
      old: policy({ reviewedByUser: false }),
      new: policy({ aiPolicy: 'unknown', reviewedByUser: false, updatedAt: T2 }),
      kept: 'banned',
    },
    {
      label: "the user's later record",
      old: policy(),
      new: policy({ aiPolicy: 'allowed', updatedAt: T2 }),
      kept: 'allowed',
    },
  ])('keeps $label', ({ old, new: current, kept }) => {
    const state = blank({ repoPolicies: { 'acme/widget': old, 'neworg/gadget': current } });
    renameRepo(state, OLD, NEW);
    expect(Object.keys(state.repoPolicies ?? {})).toEqual(['neworg/gadget']);
    expect(effectivePolicy(state, NEW)?.aiPolicy).toBe(kept);
  });

  it.each([
    ['old', null, policy()],
    ['new', policy(), null],
  ])('keeps the readable policy when the one under the %s name is null', (_, old, current) => {
    const state = blank({ repoPolicies: { 'acme/widget': old, 'neworg/gadget': current } });
    renameRepo(state, OLD, NEW);
    expect(effectivePolicy(state, NEW)?.aiPolicy).toBe('banned');
  });

  it('lists each item once, with the first prediction and the later claim stamp, and shows both work claims', () => {
    const state = blank({
      pickSnapshots: [pick(`${OLD_URL}/issues/5`, 8), pick(`${NEW_URL}/issues/5`, 3)],
      activeIssues: [issue(`${OLD_URL}/issues/5`, OLD, T1), issue(`${NEW_URL}/issues/5`, NEW, T2)],
      searchSeen: [
        { url: `${OLD_URL}/issues/6`, lastSeenAt: T1 },
        { url: `${NEW_URL}/issues/6`, lastSeenAt: T2 },
      ],
      recentNewPRs: [
        { url: `${NEW_URL}/pull/9`, openedAt: T2 },
        { url: `${OLD_URL}/pull/9`, openedAt: T1 },
      ],
      workClaims: [claim(`${OLD_URL}/pull/9`, 's1'), claim(`${NEW_URL}/pull/9`, 's2')],
    });
    renameRepo(state, OLD, NEW);
    expect(state.pickSnapshots).toEqual([pick(`${NEW_URL}/issues/5`, 8)]);
    expect(state.activeIssues).toEqual([issue(`${NEW_URL}/issues/5`, NEW, T2)]);
    expect(state.searchSeen).toHaveLength(1);
    expect(state.recentNewPRs).toEqual([{ url: `${NEW_URL}/pull/9`, openedAt: T1 }]);
    expect(state.workClaims.map((c) => c.session)).toEqual(['s1', 's2']);
  });
});

describe('StateManager.renameRepo', () => {
  it('moves the guidelines file of the repo, and its review with it', () => {
    const files = new Map([['guidelines--Acme--widget.md', '# Rules']]);
    const manager = new StateManager(true);
    (manager as unknown as { gistStore: unknown }).gistStore = {
      getDocument: (name: string) => files.get(name) ?? null,
      setDocument: (name: string, content: string) => files.set(name, content),
      listDocuments: (prefix: string) => [...files.keys()].filter((name) => name.startsWith(prefix)),
    };
    manager.markGuidelinesReviewed(NEW, 'stale', T1);
    manager.markGuidelinesReviewed(OLD, 'hash', T1);
    manager.renameRepo(OLD, NEW);
    expect(manager.getGuidelines(NEW)).toBe('# Rules');
    expect(manager.getGuidelines(OLD)).toBeNull();
    expect(manager.getGuidelinesReview(NEW)?.sha256).toBe('hash');
  });

  it('leaves the guidelines the new name has already', () => {
    const files = new Map([
      ['guidelines--Acme--widget.md', 'old'],
      ['guidelines--NewOrg--gadget.md', 'new'],
    ]);
    const manager = new StateManager(true);
    (manager as unknown as { gistStore: unknown }).gistStore = {
      getDocument: (name: string) => files.get(name) ?? null,
    };
    manager.renameRepo(OLD, NEW);
    expect(manager.getGuidelines(NEW)).toBe('new');
  });
});
