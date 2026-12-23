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
import { makeDailyDigest, makeFetchedPR, makeRepoScore } from './test-utils.js';
import type { AgentState, RepoScore, WorkClaim } from './types.js';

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

  it('merges ledger rows by URL and by field, newest first', () => {
    const base = stateWith({}, { mergedPRs: [merged(1, '01')] });
    const ours = stateWith({}, { mergedPRs: [merged(3, '03'), { ...merged(1, '01'), openedAt: MID }] });
    const theirs = stateWith(
      {},
      { mergedPRs: [merged(4, '04'), merged(2, '02'), { ...merged(1, '01'), commentsFetchedAt: LATER }] },
    );
    const rows = merge(base, ours, theirs).mergedPRs ?? [];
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
