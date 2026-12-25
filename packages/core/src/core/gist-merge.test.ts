/** A conflict in the shared Gist is merged against the state this machine last read (#1957). */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeGists, TempMachine, userState } from '../test-lib/fake-gists.js';

const t = {} as { gists: FakeGists; a: TempMachine; b: TempMachine };

vi.mock('./github.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./github.js')>()),
  getOctokit: () => t.gists.octokit,
}));

import { GistConcurrencyError } from './errors.js';
import { mergeStates } from './gist-merge.js';
import { AgentStateSchema } from './state-schema.js';
import { StateManager, ensureGistPersistence, getStateManager, resetStateManager } from './state.js';
import { calculateScore } from './repo-score-manager.js';
import { takeStateNotices } from './state-notices.js';
import { MAX_PICK_SNAPSHOTS } from './state-prune.js';
import { makeDailyDigest, makeFetchedPR, makeRepoScore } from './test-utils.js';
import type { AgentState, RepoScore, TrackedIssue, WorkClaim } from './types.js';

const MID = '2026-06-01T00:00:00.000Z';
const LATER = '2026-06-05T00:00:00.000Z';
const pr = (n: number) => `https://github.com/o/r/pull/${n}`;
const issue = (n: number) => `https://github.com/o/r/issues/${n}`;
const merged = (n: number, day: string) => ({ url: pr(n), title: `PR ${n}`, mergedAt: `2026-05-${day}T00:00:00.000Z` });

type Config = Partial<AgentState['config']>;

function stateWith(config: Config = {}, extra: Partial<AgentState> = {}): AgentState {
  return AgentStateSchema.parse({ ...userState(MID, config), ...extra }) as AgentState;
}

const merge = (base: AgentState, ours: AgentState, theirs: AgentState) => mergeStates(base, ours, theirs).state;

const mergeConfigs = (base: Config, ours: Config, theirs: Config) =>
  merge(stateWith(base), stateWith(ours), stateWith(theirs)).config;

describe('mergeStates', () => {
  it('keeps what each side added to a list', () => {
    const { excludeRepos } = mergeConfigs(
      { excludeRepos: ['old/x'] },
      { excludeRepos: ['old/x', 'mine/x'] },
      { excludeRepos: ['old/x', 'theirs/x'] },
    );
    expect(excludeRepos).toEqual(['old/x', 'theirs/x', 'mine/x']);
  });

  it.each([
    ['here', { excludeRepos: ['mine/x'] }, { excludeRepos: ['old/x', 'theirs/x'] }],
    ['there', { excludeRepos: ['old/x', 'mine/x'] }, { excludeRepos: ['theirs/x'] }],
  ])('an entry removed %s stays removed', (_, ours, theirs) => {
    expect(mergeConfigs({ excludeRepos: ['Old/X'] }, ours, theirs).excludeRepos).toEqual(['theirs/x', 'mine/x']);
  });

  it('a removal wins over a change of the same entry on the other side', () => {
    const base = { dismissedIssues: { [issue(1)]: MID, [issue(2)]: MID } };
    const { dismissedIssues } = mergeConfigs(
      base,
      { dismissedIssues: { [issue(2)]: LATER } },
      { dismissedIssues: { [issue(1)]: LATER } },
    );
    expect(dismissedIssues).toEqual({});
  });

  describe('a shelve or an override removed on one side (#2247)', () => {
    const EARLIER = '2026-05-01T00:00:00.000Z';
    const LATEST = '2026-06-09T00:00:00.000Z';
    const override = (setAt: string, url = pr(1)): Config => ({
      statusOverrides: { [url]: { setAt, status: 'waiting_on_maintainer', lastActivityAt: setAt } },
    });
    const shelf = (at: string | null, url = pr(1)): Config => ({
      shelvedPRUrls: [url],
      shelvedPRInfo: at === null ? {} : { 'o/r#1': { at } },
    });
    /** What is left of the entry when one side removed it and the other holds `kept`, whichever side that is. */
    const leftOf = (base: Config, kept: Config, gone: Config = {}) => {
      const [first, second] = [mergeConfigs(base, kept, gone), mergeConfigs(base, gone, kept)];
      expect(first).toEqual(second);
      const { statusOverrides, shelvedPRUrls, shelvedPRInfo } = first;
      return { statusOverrides: statusOverrides ?? {}, shelvedPRUrls, shelvedPRInfo };
    };
    const NOTHING = { statusOverrides: {}, shelvedPRUrls: [], shelvedPRInfo: {} };
    const other = 'https://github.com/O/R/issues/1';

    it.each([
      ['an override', override],
      ['a shelve', shelf],
    ])('%s stays when it was set again since, and is gone when it was not', (_, set) => {
      expect(leftOf(set(MID), set(LATER))).toEqual({ ...NOTHING, ...set(LATER) });
      expect(leftOf(set(MID), set(MID))).toEqual(NOTHING);
      expect(leftOf(set(MID), set(EARLIER))).toEqual(NOTHING);
      expect(leftOf(set(MID), { ...set(MID), minStars: 7 })).toEqual(NOTHING);
    });

    it.each([
      ['an override', override],
      ['a shelve', shelf],
    ])('%s is the same one under another form of the URL', (_, set) => {
      expect(leftOf(set(MID, other), set(LATER))).toEqual({ ...NOTHING, ...set(LATER) });
      expect(leftOf(set(MID, other), set(MID))).toEqual(NOTHING);
    });

    it('goes by the record of a shelve, which older releases did not write', () => {
      expect(leftOf(shelf(null), shelf(null))).toEqual(NOTHING);
      expect(leftOf(shelf(MID), shelf(null))).toEqual(NOTHING);
      expect(leftOf(shelf(null), shelf(MID))).toEqual({ ...NOTHING, ...shelf(MID) });
    });

    it('a record that only gained its reasons is no new shelve', () => {
      const withReasons = { ...shelf(MID), shelvedPRInfo: { 'o/r#1': { at: MID, reasons: ['ci_failing'] } } };
      expect(leftOf(shelf(MID), withReasons)).toEqual(NOTHING);
    });

    it('the later move wins when one side shelved the PR and the other gave it a status', () => {
      expect(leftOf(shelf(MID), shelf(LATER), override(LATEST))).toEqual({ ...NOTHING, ...override(LATEST) });
      expect(leftOf(shelf(MID), shelf(LATEST), override(LATER))).toEqual({ ...NOTHING, ...shelf(LATEST) });
      expect(leftOf(override(MID), override(LATER), shelf(LATEST))).toEqual({ ...NOTHING, ...shelf(LATEST) });
      expect(leftOf({}, override(LATEST), shelf(LATER))).toEqual({ ...NOTHING, ...override(LATEST) });
    });

    it('leaves a PR that one side has both shelved and overridden as it is', () => {
      const both = { ...shelf(LATER), ...override(MID) };
      expect(leftOf(both, both, { ...both, minStars: 7 })).toEqual({ ...NOTHING, ...both });
    });

    it('keeps a shelve without a record beside an override, since nothing says which is later', () => {
      expect(leftOf({}, shelf(null), override(LATER))).toEqual({ ...NOTHING, ...shelf(null), ...override(LATER) });
    });

    it.each([
      ['new on both sides', {}],
      ['known without a record', shelf(null)],
    ])('takes the record when only one side has one, %s', (_, base) => {
      expect(leftOf(base, shelf(MID), shelf(null))).toEqual({ ...NOTHING, ...shelf(MID) });
      const older = { ...stateWith(shelf(null)), lastRunAt: LATER };
      expect(merge(stateWith(base), older, stateWith(shelf(MID))).config).toMatchObject(shelf(MID));
    });

    it('keeps a shelved PR once, with the later record, and no record of a PR that is not shelved', () => {
      const orphan = { ...shelf(MID, other), shelvedPRInfo: { 'o/r#1': { at: MID }, 'o/r#2': { at: MID } } };
      for (const [ours, theirs] of [
        [shelf(LATER), orphan],
        [orphan, shelf(LATER)],
      ]) {
        const { shelvedPRUrls, shelvedPRInfo } = mergeConfigs({}, ours, theirs);
        expect(shelvedPRUrls).toEqual(theirs.shelvedPRUrls);
        expect(shelvedPRInfo).toEqual(shelf(LATER).shelvedPRInfo);
      }
    });
  });

  it.each([
    ['later', { reviewedByUser: true, aiPolicy: 'allowed' }, { reviewedByUser: false, aiPolicy: 'banned' }],
    ['later', { reviewedByUser: false, aiPolicy: 'banned' }, { reviewedByUser: false, aiPolicy: 'allowed' }],
    ['earlier', { reviewedByUser: true, aiPolicy: 'allowed' }, { reviewedByUser: true, aiPolicy: 'banned' }],
  ])('keeps the stronger of two policies beside a %s one (#2247)', (when, stronger, weaker) => {
    const holding = (policy: unknown) => stateWith({}, { repoPolicies: { 'o/r': policy } });
    const [strong, weak] = [
      { ...stronger, updatedAt: MID },
      { ...weaker, updatedAt: when === 'later' ? LATER : '2026-05-01T00:00:00.000Z' },
    ];
    for (const base of [stateWith(), holding({ ...weaker, updatedAt: '2026-04-01T00:00:00.000Z' })]) {
      expect(merge(base, holding(strong), holding(weak)).repoPolicies).toEqual({ 'o/r': strong });
      expect(merge(base, holding(weak), holding(strong)).repoPolicies).toEqual({ 'o/r': strong });
    }
    // Changed on one side only: that side, whatever the ranks. The other repo makes both maps differ from the base.
    const [old, now] = [MID, LATER].map((updatedAt) => ({ ...weaker, updatedAt }));
    const pair = (a: unknown, b: unknown) => stateWith({}, { repoPolicies: { 'o/r': a, 'o/other': b } });
    const oneEach = merge(pair(strong, old), pair(weak, old), pair(strong, now)).repoPolicies;
    expect(oneEach).toEqual({ 'o/r': weak, 'o/other': now });
    // An entry this release cannot read does no harm.
    expect(() => merge(stateWith(), holding(null), holding(strong))).not.toThrow();
  });

  it('takes the head, or its absence, from the dismissal that won (#2247)', () => {
    const dismissed = (at: string, head?: string, url = pr(1)): Config => ({
      dismissedIssues: { [url]: at },
      dismissedPRHeads: head === undefined ? {} : { [url]: head },
    });
    const both = (base: Config, a: Config, b: Config) => {
      const [first, second] = [mergeConfigs(base, a, b), mergeConfigs(base, b, a)];
      expect(first).toEqual(second);
      return { dismissedIssues: first.dismissedIssues, dismissedPRHeads: first.dismissedPRHeads };
    };
    for (const base of [{}, dismissed('2026-05-01T00:00:00.000Z', 'old')]) {
      expect(both(base, dismissed(MID, 'aaa'), dismissed(LATER, 'bbb'))).toEqual(dismissed(LATER, 'bbb'));
      expect(both(base, dismissed(MID, 'aaa'), dismissed(LATER))).toEqual(dismissed(LATER));
      expect(both(base, dismissed(MID), dismissed(LATER, 'bbb'))).toEqual(dismissed(LATER, 'bbb'));
    }
    const upper = 'https://github.com/O/R/pull/1';
    expect(both(dismissed(MID, 'aaa', upper), {}, dismissed(LATER, 'bbb'))).toEqual({
      dismissedIssues: {},
      dismissedPRHeads: {},
    });
  });

  describe('pick snapshots (#2247)', () => {
    const picked = (n: number, capturedAt?: string, grade = 5) => ({
      grade,
      issueUrl: issue(n),
      recommendation: 'approve',
      source: 'vet' as const,
      ...(capturedAt && { capturedAt }),
    });
    const mergePicks = (...sides: Array<AgentState['pickSnapshots']>) => {
      const [base, ours, theirs] = sides.map((pickSnapshots) => stateWith({}, { pickSnapshots }));
      return merge(base, { ...ours, lastRunAt: LATER }, theirs).pickSnapshots;
    };

    it('keep the first prediction for an issue, whichever machine saved later', () => {
      const [first, second] = [picked(1, MID, 8), picked(1, LATER, 3)];
      expect(mergePicks([], [first], [second])).toEqual([first]);
      expect(mergePicks([], [second], [first])).toEqual([first]);
    });

    it('stay oldest first and capped', () => {
      const day = (n: number) => new Date(Date.UTC(2025, 0, n)).toISOString();
      const old = Array.from({ length: MAX_PICK_SNAPSHOTS }, (_, i) => picked(i, i === 5 ? undefined : day(i + 1)));
      const [early, late] = [picked(1001, day(1001)), picked(1002, day(1002))];
      const merged = mergePicks(old, [...old.slice(1), early], [...old.slice(1), late]);
      expect(merged).toEqual([...old.slice(2), early, late]);
    });
  });

  it('takes a setting from the side that changed it, and from the state saved later when both did', () => {
    const config = mergeConfigs(
      { minStars: 50, maxActivePRs: 10, dormantThresholdDays: 30 },
      { minStars: 7, maxActivePRs: 10, dormantThresholdDays: 20 },
      { minStars: 50, maxActivePRs: 3, dormantThresholdDays: 25 },
    );
    expect(config).toMatchObject({ minStars: 7, maxActivePRs: 3, dormantThresholdDays: 20 });

    const newer = { ...stateWith({ dormantThresholdDays: 25 }), lastRunAt: LATER };
    const held = merge(stateWith(), stateWith({ dormantThresholdDays: 20 }), newer);
    expect(held.config.dormantThresholdDays).toBe(25);
  });

  it.each([
    ['mergedPRs', 'mergedAt'],
    ['closedPRs', 'closedAt'],
  ] as const)('merges %s by URL and by field, newest first', (ledger, stamp) => {
    const row = (n: number, extra = {}) => ({
      url: pr(n),
      title: `PR ${n}`,
      [stamp]: `2026-05-0${n}T00:00:00.000Z`,
      ...extra,
    });
    const holding = (...rows: unknown[]) => stateWith({}, { [ledger]: rows });
    const ours = holding(row(3), row(1, { openedAt: MID }));
    const theirs = holding(row(4), row(2), row(1, { commentsFetchedAt: LATER }));
    const rows = merge(holding(row(1)), ours, theirs)[ledger] ?? [];
    expect(rows.map((row) => row.url)).toEqual([pr(4), pr(3), pr(2), pr(1)]);
    expect(rows[3]).toMatchObject({ openedAt: MID, commentsFetchedAt: LATER });
  });

  it('takes the later of two overrides of one PR, however new the state around it is', () => {
    const override = (status: string, setAt: string) =>
      ({ statusOverrides: { [pr(1)]: { status, setAt, lastActivityAt: MID } } }) as Config;
    const ours = { ...stateWith(override('needs_addressing', MID)), lastRunAt: '2026-06-09T00:00:00.000Z' };
    const theirs = stateWith(override('waiting_on_maintainer', LATER));
    expect(merge(stateWith(), ours, theirs).config.statusOverrides?.[pr(1)].status).toBe('waiting_on_maintainer');
  });

  const tracked: TrackedIssue = {
    id: 1,
    url: issue(1),
    repo: 'o/r',
    number: 1,
    title: 'Issue 1',
    status: 'candidate',
    labels: [],
    createdAt: MID,
    updatedAt: MID,
    vetted: false,
  };

  const override = { status: 'needs_addressing' as const, lastActivityAt: MID };

  it.each<[string, (at: string) => AgentState]>([
    ['at', (at) => stateWith({ shelvedPRUrls: [pr(1)], shelvedPRInfo: { 'o/r#1': { at } } })],
    ['setAt', (setAt) => stateWith({ statusOverrides: { [pr(1)]: { ...override, setAt } } })],
    ['updatedAt', (at) => stateWith({}, { activeIssues: [{ ...tracked, updatedAt: at }] })],
    ['reviewedAt', (at) => stateWith({}, { guidelinesReviews: { 'o/r': { reviewedAt: at, sha256: 'x' } } })],
  ])('goes by `%s`, not by the age of the state around it', (_, holding) => {
    const lastRunAt = '2026-06-09T00:00:00.000Z';
    const merged = merge(stateWith(), { ...holding(MID), lastRunAt }, holding(LATER));
    expect(merged).toEqual({ ...holding(LATER), lastRunAt });
  });

  const claim = (session: string, n: number): WorkClaim => ({
    session,
    kind: 'implementation',
    url: issue(n),
    status: 'running',
    startedAt: MID,
    expiresAt: '2999-01-01T00:00:00.000Z',
  });

  it('refuses a claim on an item another session has claimed, and keeps the others', () => {
    const ours = stateWith({}, { workClaims: [claim('a', 1), claim('a', 2)] });
    const theirs = stateWith({}, { workClaims: [claim('b', 1)] });
    const { state, refusedClaims } = mergeStates(stateWith(), ours, theirs);
    expect(state.workClaims.map(({ session, url }) => [session, url])).toEqual([
      ['b', issue(1)],
      ['a', issue(2)],
    ]);
    expect(refusedClaims.map(({ url }) => url)).toEqual([issue(1)]);
  });

  it('takes one whole overnight record or digest, not a mix of two', () => {
    const records = (at: string, url: string): Partial<AgentState> => ({
      lastDigest: makeDailyDigest({ generatedAt: at, openPRs: [makeFetchedPR({ url })] }),
      lastOvernight: { runAt: at, reportPath: url, prepareCount: 0, judgmentCount: 0, prepared: [] },
    });
    const theirs = stateWith({}, records(LATER, pr(2)));
    const result = merge(stateWith(), stateWith({}, records(MID, pr(1))), theirs);
    expect(result.lastOvernight).toEqual(theirs.lastOvernight);
    expect(result.lastDigest?.openPRs).toHaveLength(1);
  });

  it('keeps a list exactly as the one side that changed it has it', () => {
    const { languages, localRepoScanPaths } = mergeConfigs(
      { languages: ['go', 'rust'], localRepoScanPaths: ['/a'] },
      { languages: ['rust', 'go'], localRepoScanPaths: ['/a'] },
      { languages: ['go', 'rust'], localRepoScanPaths: ['/a', '/A'] },
    );
    expect(languages).toEqual(['rust', 'go']);
    expect(localRepoScanPaths).toEqual(['/a', '/A']);
  });

  it.each([
    ['unchanged', {}],
    ['finished meanwhile', { status: 'finished' as const, finishedAt: LATER }],
  ])('a claim taken over here does not go down with the one it replaced, %s', (_, change) => {
    const base = stateWith({}, { workClaims: [claim('b', 1)] });
    const ours = stateWith({}, { workClaims: [claim('a', 1)] });
    const theirs = stateWith({ minStars: 7 }, { workClaims: [{ ...claim('b', 1), ...change }] });
    const { state, refusedClaims } = mergeStates(base, ours, theirs);
    expect(state.workClaims.map(({ session }) => session)).toEqual(['a']);
    expect(refusedClaims).toEqual([]);
  });

  describe('repo scores', () => {
    const score = (repo: string, fields: Partial<RepoScore>) => ({ [repo]: makeRepoScore({ repo, ...fields }) });
    const mergeScores = (...sides: Array<Record<string, RepoScore>>) => {
      const [base, ours, theirs] = sides.map((repoScores) => stateWith({}, { repoScores }));
      return merge(base, ours, theirs).repoScores;
    };

    it('are merged by field and computed again', () => {
      const merged = mergeScores(
        score('o/r', {}),
        score('o/r', { mergedPRCount: 3, score: 9 }),
        score('o/r', { closedWithoutMergeCount: 4, score: 1 }),
      )['o/r'];
      expect(merged).toMatchObject({ mergedPRCount: 3, closedWithoutMergeCount: 4 });
      expect(merged.score).toBe(calculateScore(merged));
    });

    it('come back when pruned for their age, and not when removed', () => {
      const old = { lastEvaluatedAt: '2026-01-01T00:00:00.000Z', mergedPRCount: 0, closedWithoutMergeCount: 0 };
      const fresh = { lastEvaluatedAt: new Date().toISOString(), mergedPRCount: 2 };
      const merged = mergeScores(
        { ...score('o/pruned', old), ...score('o/evicted', { mergedPRCount: 1 }) },
        { ...score('o/pruned', fresh), ...score('o/evicted', fresh) },
        {},
      );
      expect(Object.keys(merged)).toEqual(['o/pruned']);
    });
  });

  it('keeps a field only a newer release knows', () => {
    const theirs = { ...stateWith(), fromTheFuture: { a: 1 } } as AgentState;
    expect(merge(stateWith(), stateWith({ minStars: 7 }), theirs)).toMatchObject({ fromTheFuture: { a: 1 } });
  });

  it('changes nothing when nothing changed', () => {
    const state = stateWith({ excludeRepos: ['a/b'] }, { mergedPRs: [merged(1, '01')] });
    expect(merge(state, state, state)).toEqual(state);
  });
});

describe('a checkpoint that meets a change of another machine', () => {
  beforeEach(() => {
    t.gists = new FakeGists();
    t.a = new TempMachine();
    t.b = new TempMachine();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const state = userState(MID, { excludeRepos: ['old/x'], dismissedIssues: { [issue(1)]: MID } });
    t.gists.setState('g1', state);
    for (const machine of [t.a, t.b]) {
      machine.write('gist-id', 'g1');
      machine.write('state-cache.json', state);
    }
  });

  afterEach(() => {
    resetStateManager();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    t.a.remove();
    t.b.remove();
  });

  async function start(machine: TempMachine): Promise<StateManager> {
    vi.stubEnv('HOME', machine.home);
    resetStateManager();
    await ensureGistPersistence('token');
    return getStateManager();
  }

  const stored = () => t.gists.state('g1');

  it('a daily keeps its results, and what was removed elsewhere stays removed', async () => {
    const daily = await start(t.a);
    const other = await start(t.b);
    other.undismissIssue(issue(1));
    other.dismissIssue(issue(2), MID);
    other.updateConfig({ excludeRepos: [] });
    await other.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    const generation = daily.refreshGeneration;
    daily.batch(() => {
      daily.addMergedPRs([merged(1, '01')]);
      daily.setLastDigest(makeDailyDigest({ generatedAt: LATER }));
    });
    expect(await daily.checkpoint()).toBe(true);

    expect(stored().mergedPRs?.map((row) => row.url)).toEqual([pr(1)]);
    expect(stored().config).toMatchObject({ excludeRepos: [], dismissedIssues: { [issue(2)]: MID } });
    expect(daily.getState().config.dismissedIssues).toEqual({ [issue(2)]: MID });
    expect(daily.getState().lastDigest?.generatedAt).toBe(LATER);
    expect(daily.hasUnpushedChanges()).toBe(false);
    // The run's changes are still in the state, so it must not be told that they were swapped out.
    expect(daily.refreshGeneration).toBe(generation);
  });

  it.each([
    ['it pushed itself', (server: StateManager) => server.checkpoint()],
    ['it read in a refresh', (server: StateManager) => server.refreshFromGist({ force: true })],
  ])('an entry %s and another machine removed since stays removed (#2248)', async (how, sync) => {
    const server = await start(t.a);
    const isPush = how.includes('pushed');
    const first = isPush ? server : await start(t.b);
    first.dismissIssue(issue(2), MID);
    if (!isPush) await first.checkpoint();
    vi.stubEnv('HOME', t.a.home);
    expect(await sync(server)).toBe(true);
    expect(server.getState().config.dismissedIssues).toHaveProperty([issue(2)]);

    const other = await start(t.b);
    other.undismissIssue(issue(2));
    await other.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    server.updateConfig({ minStars: 7 });
    expect(await server.checkpoint()).toBe(true);
    expect(stored().config.minStars).toBe(7);
    expect(stored().config.dismissedIssues).toEqual({ [issue(1)]: MID });
  });

  it.each([
    ['another machine removed an entry of it', true],
    ['another machine did so only while the next push ran', false],
  ])('a push stored without a reply or a check counts as the base when %s (#2247)', async (_, isRemovedFirst) => {
    const server = await start(t.a);
    server.dismissIssue(issue(2), MID);
    t.gists.loseNextReply = {
      afterwards: () => {
        t.gists.failure = Object.assign(new Error('Bad Gateway'), { status: 502 });
        t.gists.failOnly = ['get'];
      },
    };
    expect(await server.checkpoint()).toBe(false);
    t.gists.failure = null;

    const removeElsewhere = () => {
      const state = stored();
      const { [issue(2)]: removed, ...rest } = state.config.dismissedIssues;
      expect(removed).toBe(MID);
      t.gists.setState('g1', { ...state, lastRunAt: LATER, config: { ...state.config, dismissedIssues: rest } });
    };
    if (isRemovedFirst) removeElsewhere();
    else t.gists.beforeNextUpdate = removeElsewhere;
    server.updateConfig({ minStars: 7 });
    expect(await server.checkpoint()).toBe(true);
    expect(stored().config).toMatchObject({ minStars: 7 });
    expect(stored().config.dismissedIssues).toEqual({ [issue(1)]: MID });
  });

  it('a push another machine wrote on before its check read counts as the base too (#2247)', async () => {
    const server = await start(t.a);
    server.dismissIssue(issue(2), MID);
    t.gists.loseNextReply = {
      afterwards: () => {
        const state = stored();
        expect(state.config.dismissedIssues).toHaveProperty([issue(2)]);
        const config = { ...state.config, dismissedIssues: { [issue(1)]: MID } };
        t.gists.setState('g1', { ...state, config, lastRunAt: LATER });
      },
    };
    expect(await server.checkpoint()).toBe(true);
    expect(stored().config.dismissedIssues).toEqual({ [issue(1)]: MID });
    expect(server.getState().config.dismissedIssues).toEqual({ [issue(1)]: MID });
  });

  it('a lost push found later does not replace a newer base (#2247)', async () => {
    const server = await start(t.a);
    server.dismissIssue(issue(2), MID);
    t.gists.loseNextReply = {
      afterwards: () => {
        t.gists.failure = Object.assign(new Error('Bad Gateway'), { status: 502 });
        t.gists.failOnly = ['get'];
      },
    };
    expect(await server.checkpoint()).toBe(false);
    t.gists.failure = null;
    const writeElsewhere = (config: Config, lastRunAt: string) => {
      const state = stored();
      t.gists.setState('g1', { ...state, lastRunAt, config: { ...state.config, ...config } });
    };
    writeElsewhere({ excludeRepos: ['old/x', 'theirs/x'] }, LATER);
    // What a claim does first: a forced refresh inside a mutation, with the lost push still unconfirmed.
    expect(await server.runMutation(() => server.refreshFromGist({ force: true }))).toBe(true);
    server.updateConfig({ excludeRepos: ['old/x'] });
    writeElsewhere({ minStars: 7 }, '2026-06-06T00:00:00.000Z');
    expect(await server.checkpoint()).toBe(true);
    expect(stored().config).toMatchObject({ minStars: 7, excludeRepos: ['old/x'] });
  });

  it('an override set again elsewhere outlives the one this run cleared (#2247)', async () => {
    const old = stored();
    const statusOverrides = {
      [pr(1)]: { setAt: MID, status: 'waiting_on_maintainer' as const, lastActivityAt: MID },
    };
    t.gists.setState('g1', { ...old, config: { ...old.config, statusOverrides, shelvedPRUrls: [pr(2)] } });
    const daily = await start(t.a);
    const other = await start(t.b);
    other.setStatusOverride(pr(1), 'waiting_on_maintainer', LATER);
    other.shelvePR(pr(2));
    await other.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    expect(daily.getStatusOverride(pr(1), LATER)).toBeUndefined();
    daily.unshelvePR(pr(2));
    expect(await daily.checkpoint()).toBe(true);
    expect(stored().config.statusOverrides?.[pr(1)].lastActivityAt).toBe(LATER);
    expect(stored().config.shelvedPRUrls).toEqual([pr(2)]);
    expect(Object.keys(stored().config.shelvedPRInfo)).toEqual(['o/r#2']);
  });

  it('keeps a change made while the Gist is read again', async () => {
    const server = await start(t.a);
    const other = await start(t.b);
    other.dismissIssue(issue(2), MID);
    await other.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    server.updateConfig({ minStars: 7 });
    // The first read is the one that finds the conflict, the second the one the merge makes.
    t.gists.beforeNextGet = () => {
      t.gists.beforeNextGet = () => server.dismissIssue(issue(3), MID);
    };
    await server.checkpoint();
    await server.checkpoint();
    expect(Object.keys(stored().config.dismissedIssues)).toEqual([issue(1), issue(2), issue(3)]);
    expect(stored().config.minStars).toBe(7);
  });

  it('keeps a document that was waiting for the push', async () => {
    const server = await start(t.a);
    const other = await start(t.b);
    other.dismissIssue(issue(2), MID);
    await other.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    server.setOvernightReportDocument('# Report');
    server.updateConfig({ minStars: 7 });
    await server.checkpoint();
    expect(t.gists.gists.get('g1')?.['overnight-report.md']).toBe('# Report');
  });

  it('does not overwrite the other machine after a merge that failed', async () => {
    const server = await start(t.a);
    const other = await start(t.b);
    other.dismissIssue(issue(2), MID);
    await other.checkpoint();

    vi.stubEnv('HOME', t.a.home);
    server.updateConfig({ minStars: 7 });
    const internals = server as unknown as { syncedState: string };
    const synced = internals.syncedState;
    internals.syncedState = '{"version":';
    await expect(server.checkpoint()).rejects.toBeInstanceOf(GistConcurrencyError);
    await expect(server.checkpoint()).rejects.toBeInstanceOf(GistConcurrencyError);
    expect(stored().config.dismissedIssues).toHaveProperty([issue(2)]);

    internals.syncedState = synced;
    expect(await server.checkpoint()).toBe(true);
    expect(stored().config).toMatchObject({ minStars: 7, dismissedIssues: { [issue(2)]: MID } });
  });

  it('merges from a Gist an old release wrote before the state version changed', async () => {
    const old = JSON.parse(JSON.stringify(stored())) as Record<string, unknown>;
    t.gists.setState('g1', { ...old, version: 3 } as never);
    const server = await start(t.a);
    t.gists.setState('g1', userState(LATER, { excludeRepos: ['theirs/x'] }));
    server.updateConfig({ minStars: 7 });
    expect(await server.checkpoint()).toBe(true);
    expect(stored().config).toMatchObject({ minStars: 7, excludeRepos: ['theirs/x'] });
  });

  it('names a claim it had to drop', async () => {
    const server = await start(t.a);
    const claim = (session: string): WorkClaim => ({
      session,
      kind: 'implementation',
      url: issue(5),
      status: 'running',
      startedAt: MID,
      expiresAt: '2999-01-01T00:00:00.000Z',
    });
    t.gists.setState('g1', { ...stored(), workClaims: [claim('theirs')] });
    server.upsertWorkClaim(claim('mine'));
    await server.checkpoint();
    expect(stored().workClaims.map(({ session }) => session)).toEqual(['theirs']);
    expect(takeStateNotices().join('\n')).toContain(`${issue(5)} (session mine)`);
  });

  it('gives up when other machines keep writing, and keeps the change for the next sync', async () => {
    const server = await start(t.a);
    server.updateConfig({ minStars: 7 });
    let writes = 0;
    const write = () => {
      writes++;
      const state = stored();
      t.gists.setState('g1', { ...state, config: { ...state.config, maxActivePRs: writes } });
      t.gists.beforeNextGet = write;
    };
    t.gists.beforeNextGet = write;
    await expect(server.checkpoint()).rejects.toBeInstanceOf(GistConcurrencyError);
    expect(server.isChangeKept()).toBe(true);
    // Files with one stamp count as one copy, and then the offline change would be lost.
    expect(t.a.readState('state-unsynced.json').lastRunAt).not.toBe(t.a.readState('state-cache.json').lastRunAt);
    t.gists.beforeNextGet = null;
    expect(await server.checkpoint()).toBe(true);
    expect(stored().config).toMatchObject({ minStars: 7, maxActivePRs: writes });
  });
});
