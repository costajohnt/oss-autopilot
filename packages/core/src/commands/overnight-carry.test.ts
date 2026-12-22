/**
 * What one overnight run keeps from the one before it, and what the Gist holds
 * after a conflict (#2143, #2177). Real Git in worktrees under a temp home.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

const home = vi.hoisted(() => ({ dir: '' }));

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof import('node:os')>('node:os');
  return { ...actual, homedir: () => home.dir };
});
vi.mock('../core/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../core/paths.js')>('../core/paths.js');
  return { ...actual, getReportsDir: () => home.dir };
});
vi.mock('../core/index.js', async () => {
  const actual = await vi.importActual<typeof import('../core/index.js')>('../core/index.js');
  return {
    ...actual,
    getStateManager: vi.fn(),
    requireGitHubToken: () => 'tok',
    maybeCheckpoint: vi.fn(),
  };
});
vi.mock('./daily.js', () => ({ executeDailyCheck: vi.fn() }));
vi.mock('./locate-issue-list.js', () => ({ detectIssueListPath: vi.fn() }));

import { getStateManager, maybeCheckpoint } from '../core/index.js';
import type { OvernightPrepared, OvernightRecord } from '../core/types.js';
import { executeDailyCheck } from './daily.js';
import { referencedRepos } from './fork-prune.js';
import { MAX_CARRIED_HANDOFF } from './overnight-carry.js';
import { GIT_TIMEOUT_MS, git } from './overnight-git.js';
import {
  HANDOFF_ENV,
  HANDOFF_STATE,
  bundleFileFor,
  legacyBundleFileFor,
  writeHandoffBundle,
} from './overnight-handoff.js';
import {
  mergePrepared,
  runOvernight,
  runOvernightImplementBlocked,
  runOvernightPublish,
  runOvernightRecord,
} from './overnight.js';

const IDENTITY = {
  GIT_AUTHOR_NAME: 'T',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 'T',
  GIT_COMMITTER_EMAIL: 't@example.com',
};
const PR = 'https://github.com/o/r/pull/9';
const ISSUE = 'https://github.com/o/b/issues/2';
const FIRST_NIGHT = '2020-01-01T02:00:00.000Z';
const RECORDED_AT = '2020-01-01T03:00:00.000Z';

function useState(initial: OvernightRecord, isGist = false) {
  const held = { last: initial, report: null as string | null };
  const sm = {
    getLastOvernight: () => held.last,
    setLastOvernight: (record: OvernightRecord) => {
      held.last = record;
    },
    isGistMode: () => isGist,
    getRepoScore: vi.fn(),
    setOvernightReportDocument: (content: string) => {
      held.report = content;
    },
  };
  vi.mocked(getStateManager).mockReturnValue(sm as never);
  return held;
}

function run(over: Partial<OvernightRecord> = {}): OvernightRecord {
  const reportPath = path.join(home.dir, 'overnight-2020-01-01.md');
  return { runAt: FIRST_NIGHT, reportPath, prepareCount: 1, judgmentCount: 0, prepared: [], ...over };
}

/** A clone under the worktrees root with one commit on `branch`. */
function prepare(name: string, branch: string): OvernightPrepared & { worktree: string } {
  const worktree = path.join(home.dir, '.oss-autopilot', 'worktrees', name);
  fs.mkdirSync(worktree, { recursive: true });
  git(worktree, ['init', '-q', '-b', branch]);
  git(worktree, ['commit', '-q', '--allow-empty', '-m', name], GIT_TIMEOUT_MS, IDENTITY);
  return { url: `https://github.com/up/${name}/pull/42`, recordedAt: RECORDED_AT, branch, worktree };
}

/** Same, but its `.git` points nowhere, so Git fails in it. */
function prepareBroken(branch: string): OvernightPrepared {
  const entry = prepare('broken', branch);
  const dotGit = path.join(entry.worktree, '.git');
  fs.rmSync(dotGit, { recursive: true });
  fs.writeFileSync(dotGit, 'gitdir: /nonexistent\n');
  return entry;
}

function useHandoff(): string {
  const drop = path.join(home.dir, 'drop');
  fs.mkdirSync(drop);
  vi.stubEnv(HANDOFF_ENV, drop);
  return drop;
}

async function nextNight(previous: OvernightRecord) {
  const held = useState(previous);
  const out = await runOvernight();
  const notices = out.warnings.filter((w) => w.phase === 'overnight-carry').map((w) => w.message);
  return { report: fs.readFileSync(out.reportPath, 'utf8'), kept: held.last.prepared, held, notices, out };
}

const byName = (a: string, b: string): number => a.localeCompare(b);

beforeEach(() => {
  home.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'overnight-carry-'));
  vi.mocked(maybeCheckpoint).mockResolvedValue(null);
  vi.mocked(executeDailyCheck).mockResolvedValue({
    actionableIssues: [],
    commentedIssues: [],
    attention: { needsAttention: 0, stuckCI: 0, dormantFollowup: 0, waiting: 0 },
    digest: { openPRs: [] },
    failures: [],
    warnings: [],
  } as never);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(home.dir, { recursive: true, force: true });
});

describe('branches nobody pushed (#2177)', () => {
  it('stay in state and in the report, so fork-prune still sees the repo', async () => {
    const entry = prepare('waiting', 'overnight/42-a');
    const { out, kept, notices, report } = await nextNight(run({ prepared: [entry] }));
    expect(kept).toEqual([entry]);
    expect(out.carriedPrepared).toBe(1);
    expect(notices).toEqual([]);
    expect(report).toContain('### Earlier prepared branches (1)\n\n- https://github.com/up/waiting/pull/42');
    const repos = referencedRepos({ activeIssues: [], lastOvernight: { prepared: kept } } as never);
    expect(repos).toEqual(new Set(['up/waiting']));
  });

  it('are dropped once push-prep pushed them, or a remote-tracking ref holds the tip', async () => {
    const staged = { ...prepare('staged', 'overnight/42-a'), pushedRef: 'prep/overnight/42-a' };
    const byHand = prepare('byhand', 'overnight/42-b');
    git(byHand.worktree, ['update-ref', 'refs/remotes/fork/fix', 'HEAD']);
    const { kept, notices } = await nextNight(run({ prepared: [staged, byHand] }));
    expect(kept).toEqual([]);
    expect(notices).toEqual([]);
  });

  it('are named in the report when they are gone, also after a re-run on the same date', async () => {
    const noWorktree = { ...prepare('a', 'overnight/1-a'), worktree: undefined };
    const removed = prepare('b', 'overnight/1-b');
    fs.rmSync(removed.worktree, { recursive: true });
    const noBranch = { ...prepare('c', 'overnight/1-c'), branch: 'overnight/deleted' };
    const first = await nextNight(run({ prepared: [noWorktree, removed, noBranch] }));
    expect(first.kept).toEqual([]);
    expect(first.notices).toEqual([
      expect.stringMatching(/^overnight\/1-a for .* no worktree was recorded/),
      expect.stringMatching(/^overnight\/1-b for .* its worktree is not on this machine$/),
      expect.stringMatching(/^overnight\/deleted for .* the branch no longer exists in /),
    ]);
    // The path came from the preparer's report, and the notice reaches the next unattended agent (#2177).
    expect(first.notices[1]).not.toContain(removed.worktree);
    expect(first.report).toContain('- [overnight-carry] keep prepared branch: overnight/1-b for ');

    const again = await nextNight(first.held.last);
    expect(again.notices).toEqual(first.notices);
  });

  it('are kept when Git cannot judge them, and the report says why', async () => {
    const broken = prepareBroken('overnight/42-a');
    const outside = { ...broken, branch: 'overnight/42-b', worktree: os.tmpdir() };
    const { kept, notices } = await nextNight(run({ prepared: [broken, outside] }));
    expect(kept).toEqual([broken, outside]);
    expect(notices).toEqual([
      expect.stringContaining('is kept, but its worktree could not be checked: '),
      expect.stringContaining('is outside the worktrees folder'),
    ]);
  });

  it("a same-date re-run keeps every entry, also from the pusher's copy of the record", async () => {
    const { held } = await nextNight(run());
    const reportPath = path.join('/home/pusher/reports', path.basename(held.last.reportPath));
    const pushed = { url: PR, branch: 'b', recordedAt: RECORDED_AT, pushedRef: 'prep/b' };
    const again = await nextNight({ ...held.last, reportPath, prepared: [pushed] });
    expect(again.kept).toEqual([pushed]);
  });

  it('free the list issue again when its branch was deleted here, and only then', async () => {
    const deleted = { ...prepare('deleted', 'overnight/issue-2'), url: ISSUE, branch: 'overnight/given-up' };
    // A worktree that is not here may be another machine's, or removed after a push by hand: no proof.
    const missingIssue = 'https://github.com/o/b/issues/5';
    const missing = { ...prepare('missing', 'overnight/issue-5'), url: missingIssue };
    fs.rmSync(missing.worktree, { recursive: true });
    const pushedIssue = 'https://github.com/o/b/issues/3';
    const pushed = { ...prepare('pushed', 'overnight/issue-3'), url: pushedIssue, pushedRef: 'prep/overnight/issue-3' };
    const attempts = [
      { url: ISSUE, attemptedAt: RECORDED_AT, outcome: 'prepared' as const },
      { url: missingIssue, attemptedAt: RECORDED_AT, outcome: 'prepared' as const },
      { url: pushedIssue, attemptedAt: RECORDED_AT, outcome: 'prepared' as const },
      { url: 'https://github.com/o/b/issues/4', attemptedAt: RECORDED_AT, outcome: 'blocked' as const },
    ];
    const previous = run({ prepared: [deleted, missing, pushed], implementAttempts: attempts });
    const { held, kept } = await nextNight(previous);
    expect(kept).toEqual([]);
    expect(held.last.implementAttempts).toEqual(attempts.slice(1));
  });
});

describe('branches nobody pushed, with a handoff (#2177)', () => {
  it('keep their bundles, and a missing bundle is made again', async () => {
    const drop = useHandoff();
    const bundled = prepare('bundled', 'overnight/42-a');
    writeHandoffBundle(drop, bundled.worktree, bundled);
    // As the pusher publishes it: no local path, so the bundle is all there is to go by.
    const bundleOnly = { ...bundled, worktree: undefined };
    const unbundled = prepare('unbundled', 'overnight/42-a');
    const lost = { ...prepare('lost', 'overnight/42-a'), worktree: undefined };
    fs.writeFileSync(path.join(drop, 'overnight_42-a_0123abcd.bundle'), 'named the old way');

    const { kept, notices } = await nextNight(run({ prepared: [bundleOnly, unbundled, lost] }));

    expect(kept).toEqual([bundleOnly, unbundled]);
    expect(notices).toEqual([expect.stringMatching(/no worktree was recorded for it, and it has no bundle$/)]);
    const bundles = fs.readdirSync(drop).filter((name) => name.endsWith('.bundle'));
    const expected = [bundleFileFor(bundled), bundleFileFor(unbundled)];
    expect(bundles.toSorted(byName)).toEqual(expected.toSorted(byName));
    const handed = JSON.parse(fs.readFileSync(path.join(drop, HANDOFF_STATE), 'utf8'));
    expect(handed.prepared).toHaveLength(2);
  });

  it('are dropped, by name, when they cannot be bundled or exceed the cap', async () => {
    const drop = useHandoff();
    const many = Array.from({ length: MAX_CARRIED_HANDOFF + 1 }, (_, i) => {
      const entry = { url: `https://github.com/up/r/pull/${i}`, branch: 'b', recordedAt: RECORDED_AT };
      fs.writeFileSync(path.join(drop, bundleFileFor(entry)), 'x');
      return entry;
    });
    const { kept, notices } = await nextNight(run({ prepared: [prepareBroken('overnight/1-a'), ...many] }));
    expect(kept).toEqual(many.slice(1));
    expect(notices).toEqual([
      expect.stringContaining('it could not be bundled again'),
      // The tick cannot see the pusher's pushes, so "dropped" is not "lost" (#2177).
      expect.stringMatching(
        /pull\/0 is no longer tracked: only the newest 25 are handed over; it may already be pushed$/,
      ),
    ]);
  });

  it('rename a bundle written under the name of an earlier version instead of losing it', async () => {
    const drop = useHandoff();
    const bundled = prepare('upgraded', 'overnight/42-a');
    writeHandoffBundle(drop, bundled.worktree, bundled);
    // Before #2143 the bundle was named by branch alone, and the pusher's record has no worktree.
    fs.renameSync(path.join(drop, bundleFileFor(bundled)), path.join(drop, legacyBundleFileFor(bundled.branch)));
    const bundleOnly = { ...bundled, worktree: undefined };

    const { kept, notices } = await nextNight(run({ prepared: [bundleOnly] }));

    expect(kept).toEqual([bundleOnly]);
    expect(notices).toEqual([]);
    expect(fs.readdirSync(drop).filter((name) => name.endsWith('.bundle'))).toEqual([bundleFileFor(bundled)]);
  });

  it('bundle a worktree that is here again rather than trust a bundle under the earlier name', async () => {
    const drop = useHandoff();
    const mine = prepare('mine', 'overnight/42-a');
    // The earlier name held no repository: before #2143 another repo's PR 42 could have written this file.
    const other = prepare('other', 'overnight/42-a');
    writeHandoffBundle(drop, other.worktree, other);
    fs.renameSync(path.join(drop, bundleFileFor(other)), path.join(drop, legacyBundleFileFor(mine.branch)));

    const { kept } = await nextNight(run({ prepared: [mine] }));

    expect(kept).toEqual([mine]);
    expect(fs.readdirSync(drop).filter((name) => name.endsWith('.bundle'))).toEqual([bundleFileFor(mine)]);
    const heads = git(mine.worktree, ['bundle', 'list-heads', path.join(drop, bundleFileFor(mine))]).trim();
    expect(heads).toBe(`${git(mine.worktree, ['rev-parse', 'HEAD']).trim()} refs/heads/${mine.branch}`);
  });
});

describe('recording a branch (#2143)', () => {
  const branch = 'overnight/42-2026-09-05';
  const urls = ['https://github.com/a/x/pull/42', 'https://github.com/b/y/pull/42'];

  it('keeps the same branch name for two repos apart', async () => {
    const held = useState(run());
    for (const url of urls) await runOvernightRecord({ url, branch });
    expect(held.last.prepared.map((p) => p.url)).toEqual(urls);
  });

  it('replaces the entry of the same PR: new commits make an earlier push stale', async () => {
    const pushed = { url: urls[0], pushedRef: 'prep/x', recordedAt: RECORDED_AT, branch };
    const held = useState(run({ prepared: [pushed] }));
    const out = await runOvernightRecord({ url: urls[0], note: 'again', branch });
    expect(out.preparedCount).toBe(1);
    expect(held.last.prepared[0].note).toBe('again');
    expect(held.last.prepared[0]).not.toHaveProperty('pushedRef');
  });

  it('is idempotent when the re-apply runs more than once', async () => {
    const held = useState(run({ implementUrl: ISSUE }));
    vi.mocked(maybeCheckpoint).mockImplementationOnce((_sm, _module, reapply) => {
      reapply?.();
      reapply?.();
      return Promise.resolve(null);
    });
    await runOvernightRecord({ url: ISSUE, branch });
    expect(held.last.prepared).toHaveLength(1);
    expect(held.last.implementAttempts).toHaveLength(1);
  });
});

/** Tonight's run in Gist mode, and a checkpoint that conflicts: a refresh swaps in `remote` and drops the staged report. */
function conflictWith(remote: OvernightRecord) {
  const tonight = run({ runAt: '2020-02-01T02:00:00.000Z', implementUrl: ISSUE });
  fs.writeFileSync(tonight.reportPath, '# tonight\n\n## Blocked\n\n- a line\n');
  const held = useState(tonight, true);
  vi.mocked(maybeCheckpoint).mockImplementationOnce((_sm, _module, reapply) => {
    held.last = remote;
    held.report = '# of the refreshed record';
    reapply?.();
    return Promise.resolve(null);
  });
  return { held, tonight };
}

/** What another machine left in the Gist before tonight. */
function older(): OvernightRecord {
  return run({ reportPath: '/elsewhere/old.md', prepareCount: 9 });
}

describe('the published report after a Gist conflict (#2177)', () => {
  it('overnight run stages its report again with its record', async () => {
    const { held } = conflictWith(older());
    const out = await runOvernight();
    expect(held.last.runAt).toBe(out.runAt);
    expect(held.report).toBe(fs.readFileSync(out.reportPath, 'utf8'));
  });

  it("record does, on tonight's run rather than the older one the refresh brought", async () => {
    const { held, tonight } = conflictWith(older());
    await runOvernightRecord({ url: PR, branch: 'b' });
    expect(held.last).toMatchObject({ runAt: tonight.runAt, prepareCount: 1, prepared: [{ branch: 'b' }] });
    expect(held.report).toBe(fs.readFileSync(tonight.reportPath, 'utf8'));
  });

  it('implement-blocked publishes the Blocked line', async () => {
    const { held, tonight } = conflictWith(older());
    await runOvernightImplementBlocked({ url: ISSUE, note: 'needs design' });
    expect(held.last).toMatchObject({ runAt: tonight.runAt, implementAttempts: [{ outcome: 'blocked' }] });
    expect(held.report).toContain('- a line');
  });

  it('publish sends the file as it is now', async () => {
    const { held, tonight } = conflictWith(older());
    fs.appendFileSync(tonight.reportPath, '\n## Learnings\n\n- late line\n');
    const published = await runOvernightPublish({ report: tonight.reportPath, runAt: tonight.runAt });
    expect(published).toEqual({ reportPath: tonight.reportPath });
    expect(held.last.runAt).toBe(tonight.runAt);
    expect(held.report).toContain('- late line');
  });

  it('overnight run adds what the refreshed record gained: a branch recorded elsewhere, and the push of a shared one', async () => {
    const shared = prepare('shared', 'overnight/42-a');
    const dropped = { ...prepare('dropped', 'overnight/42-b'), worktree: undefined };
    const done = {
      url: 'https://github.com/x/y/pull/2',
      branch: 'again',
      recordedAt: RECORDED_AT,
      pushedRef: 'prep/again',
    };
    const elsewhere = { url: 'https://github.com/x/y/pull/1', branch: 'theirs', recordedAt: RECORDED_AT };
    const attempt = { url: ISSUE, attemptedAt: '2020-01-02T01:00:00.000Z', outcome: 'blocked' as const };
    const previous = run({ prepared: [shared, dropped, done] });
    const held = useState(previous, true);
    vi.mocked(maybeCheckpoint).mockImplementationOnce((_sm, _module, reapply) => {
      // Since this machine last synced, push-prep elsewhere pushed `shared`, another tick recorded `elsewhere`,
      // recorded `done` again with new commits, and marked a list issue blocked.
      const pushed = { ...shared, worktree: undefined, pushedRef: 'prep/overnight/42-a' };
      const redone = { url: done.url, branch: done.branch, recordedAt: '2020-01-02T00:00:00.000Z' };
      held.last = { ...previous, prepared: [pushed, dropped, redone, elsewhere], implementAttempts: [attempt] };
      reapply?.();
      return Promise.resolve(null);
    });

    const out = await runOvernight();

    expect(held.last.runAt).toBe(out.runAt);
    // `dropped` was judged gone by this run and stays dropped, although the refreshed record still lists it.
    const redone = { url: done.url, branch: done.branch, recordedAt: '2020-01-02T00:00:00.000Z' };
    expect(held.last.prepared).toEqual([{ ...shared, pushedRef: 'prep/overnight/42-a' }, redone, elsewhere]);
    expect(held.last.implementAttempts).toEqual([attempt]);
    expect(fs.readFileSync(out.reportPath, 'utf8')).toContain('branch `theirs`');
    expect(held.report).toBe(fs.readFileSync(out.reportPath, 'utf8'));
  });

  it('a newer run from another machine is added to, never replaced, and keeps its report', async () => {
    const theirs = { url: 'https://github.com/x/y/pull/1', branch: 'theirs', recordedAt: RECORDED_AT };
    const { held } = conflictWith(run({ runAt: '2020-03-01T02:00:00.000Z', prepared: [theirs] }));
    await runOvernightRecord({ url: ISSUE, branch: 'ours' });
    expect(held.last.runAt).toBe('2020-03-01T02:00:00.000Z');
    expect(held.last.prepared.map((p) => p.branch)).toEqual(['theirs', 'ours']);
    expect(held.last.implementAttempts).toMatchObject([{ url: ISSUE, outcome: 'prepared' }]);
    expect(held.report).toBe('# of the refreshed record');
  });
});

function entry(branch: string, recordedAt = 'x', note = ''): OvernightPrepared {
  return { url: PR, branch, recordedAt, note };
}

describe('mergePrepared', () => {
  it('takes our copy of a shared entry, their re-recorded one, and what either lacks', () => {
    const theirs = [entry('shared'), entry('again', 'later'), entry('theirs')];
    const ours = [entry('shared', 'x', 'pushed'), entry('again', 'x', 'stale'), entry('ours')];
    expect(mergePrepared(theirs, ours)).toEqual([ours[0], theirs[1], theirs[2], ours[2]]);
  });

  it('keeps their pushed copy when ours only says why our push failed', () => {
    const theirs = [{ ...entry('b'), pushedRef: 'prep/b', pushedAt: 'then' }];
    const ours = [{ ...entry('b'), pushProblem: 'push failed: timed out' }];
    expect(mergePrepared(theirs, ours)).toEqual(theirs);
    // Ours still wins once it is the pushed one.
    expect(mergePrepared(ours, theirs)).toEqual(theirs);
  });
});

describe('overnight publish (#2177)', () => {
  it('refuses a run that is not the one on record, before it touches the handoff', async () => {
    const drop = useHandoff();
    const held = useState(run());
    fs.writeFileSync(held.last.reportPath, '# last night');
    const { reportPath, runAt } = held.last;
    await expect(runOvernightPublish({ report: '/tonight.md', runAt })).rejects.toThrow(/is not the run on record/);
    // Two machines with the same username file the same date under the same path (#2177).
    const other = '2020-01-01T02:30:00.000Z';
    await expect(runOvernightPublish({ report: reportPath, runAt: other })).rejects.toThrow(/is not the run on record/);
    expect(fs.readdirSync(drop)).toEqual([]);
  });

  it('fails when the report cannot be read', async () => {
    const held = useState(run());
    const { reportPath, runAt } = held.last;
    await expect(runOvernightPublish({ report: reportPath, runAt })).rejects.toThrow(/ENOENT/);
  });

  it('refreshes the report in the handoff directory', async () => {
    const drop = useHandoff();
    const { out } = await nextNight(run());
    fs.appendFileSync(out.reportPath, '\n## Blocked\n\n- late line\n');
    await runOvernightPublish({ report: out.reportPath, runAt: out.runAt });
    expect(fs.readFileSync(path.join(drop, 'report.md'), 'utf8')).toContain('- late line');
  });
});
