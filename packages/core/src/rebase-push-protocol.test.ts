/**
 * The Rebase Push Protocol in workflows/reference.md, run for real (#2160).
 *
 * The protocol is four fenced bash blocks an agent runs one Bash call each
 * before force-pushing a rebased PR branch on someone else's repository. A
 * mistake there loses a maintainer's commit or publishes one the user never
 * approved, so this test extracts the blocks from the markdown, fills in the
 * placeholders, and runs them with bash against throwaway repositories: a
 * bare `upstream` (the project), a bare `fork` (the user's, `origin`), the
 * contributor's clone and a maintainer's clone of the fork. `gh` is a stub
 * on PATH that answers from the bare fork, and Git reads no config outside
 * the repositories.
 *
 * Every scenario checks the one invariant the protocol exists for: no commit
 * from either side disappears from the fork's branch unless a block printed
 * `STOP:` and exited non-zero before the push.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PROTOCOL_FILE = path.join(REPO_ROOT, 'workflows/reference.md');
const PROTOCOL_HEADING = '## Rebase Push Protocol';
/** One Git or bash call; the whole test is capped separately below. */
const COMMAND_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 20_000;

const BRANCH = 'fix/cursor';
const BASE = 'main';
const PR_NUMBER = '42';
const PR_REPO = 'upstream-org/widget';

// ── The protocol's blocks ──────────────────────────────────────────────────

/**
 * The fenced bash blocks of the protocol section, keyed by their first-line
 * comment (`# Rebase Push Protocol, step N` or `…, refresh`). A block without
 * one is keyed `unlabelled-<n>`, which the first test rejects.
 */
function protocolBlocks(): Map<string, string> {
  const text = fs.readFileSync(PROTOCOL_FILE, 'utf8');
  const start = text.indexOf(PROTOCOL_HEADING);
  if (start === -1) throw new Error(`${PROTOCOL_HEADING} missing from workflows/reference.md`);
  const rest = text.slice(start + PROTOCOL_HEADING.length);
  const end = rest.indexOf('\n## ');
  const section = end === -1 ? rest : rest.slice(0, end);
  const blocks = new Map<string, string>();
  for (const match of section.matchAll(/```bash\n([\s\S]*?)```/g)) {
    const body = match[1]
      .split('\n')
      .map((line) => line.replace(/^ {3}/, ''))
      .join('\n');
    const first = body.split('\n', 1)[0];
    const key = /^# Rebase Push Protocol, (step \d|refresh)/.exec(first)?.[1] ?? `unlabelled-${blocks.size}`;
    blocks.set(key, body);
  }
  return blocks;
}

const blocks = protocolBlocks();

function fillPlaceholders(block: string): string {
  return block
    .replaceAll('<branch>', () => BRANCH)
    .replaceAll('<base>', () => BASE)
    .replaceAll('<number>', () => PR_NUMBER)
    .replaceAll('<owner/repo>', () => PR_REPO);
}

// ── Throwaway repositories ────────────────────────────────────────────────

interface Lab {
  root: string;
  upstream: string;
  fork: string;
  contrib: string;
  maintainer: string;
  env: NodeJS.ProcessEnv;
}

interface RunResult {
  status: number | null;
  output: string;
}

/** The suite's temp directory and the `bin` with the `gh` stub, created in beforeAll. */
const suite = { root: '', bin: '' };

/** Git identity and isolation for every Git call: no global or system config, no prompts. */
function labEnv(root: string, fork: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    PATH: `${suite.bin}${path.delimiter}${process.env.PATH ?? ''}`,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'user.name',
    GIT_CONFIG_VALUE_0: 'Test User',
    GIT_CONFIG_KEY_1: 'user.email',
    GIT_CONFIG_VALUE_1: 'test@example.com',
    GIT_CONFIG_KEY_2: 'commit.gpgsign',
    GIT_CONFIG_VALUE_2: 'false',
    GIT_TERMINAL_PROMPT: '0',
    GH_STUB_FORK: fork,
    GH_STUB_BRANCH: BRANCH,
    GH_STUB_REVIEW_DECISION: '',
  };
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): RunResult {
  const result = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: COMMAND_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** A Git command that must succeed (fixture setup and assertions). */
function git(lab: Pick<Lab, 'env'>, cwd: string, ...args: string[]): string {
  const result = run('git', args, cwd, lab.env);
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd} failed:\n${result.output}`);
  return result.output.trim();
}

/** Commit `content` to `file` with `subject`, in `cwd`. */
function commit(lab: Pick<Lab, 'env'>, cwd: string, file: string, content: string, subject: string): void {
  fs.writeFileSync(path.join(cwd, file), content);
  git(lab, cwd, 'add', '--', file);
  git(lab, cwd, 'commit', '-q', '-m', subject);
}

/**
 * upstream main: A, B (with old.txt), then U1 (deletes old.txt) after the fork
 * was taken. fork: main at B, `fix/cursor` at F1 on B. The contributor's clone
 * has both remotes and the branch checked out; the maintainer's clone has the
 * fork as origin.
 */
function makeLab(options: { shallow?: boolean } = {}): Lab {
  const root = fs.mkdtempSync(path.join(suite.root, 'lab-'));
  const upstream = path.join(root, 'upstream.git');
  const fork = path.join(root, 'fork.git');
  const contrib = path.join(root, 'contrib');
  const maintainer = path.join(root, 'maintainer');
  const env = labEnv(root, fork);
  const lab: Lab = { root, upstream, fork, contrib, maintainer, env };

  git(lab, root, 'init', '-q', '--bare', '-b', BASE, upstream);
  git(lab, root, 'init', '-q', '--bare', '-b', BASE, fork);
  const seed = path.join(root, 'seed');
  git(lab, root, 'clone', '-q', upstream, seed);
  commit(lab, seed, 'README.md', 'widget\n', 'A');
  fs.writeFileSync(path.join(seed, 'old.txt'), 'old\n');
  git(lab, seed, 'add', '--', 'old.txt');
  commit(lab, seed, 'cursor.ts', 'base\n', 'B');
  git(lab, seed, 'push', '-q', 'origin', BASE);
  git(lab, seed, 'push', '-q', fork, BASE);
  git(lab, seed, 'checkout', '-q', '-b', BRANCH);
  commit(lab, seed, 'cursor.ts', 'base\nfix\n', 'F1');
  git(lab, seed, 'push', '-q', fork, BRANCH);
  git(lab, seed, 'checkout', '-q', BASE);
  git(lab, seed, 'rm', '-q', 'old.txt');
  commit(lab, seed, 'util.ts', 'u1\n', 'U1');
  git(lab, seed, 'push', '-q', 'origin', BASE);

  if (options.shallow) {
    git(lab, root, 'clone', '-q', '--depth', '1', '-b', BRANCH, `file://${fork}`, contrib);
  } else {
    git(lab, root, 'clone', '-q', fork, contrib);
    git(lab, contrib, 'checkout', '-q', BRANCH);
  }
  git(lab, contrib, 'remote', 'add', 'upstream', options.shallow ? `file://${upstream}` : upstream);
  git(lab, contrib, 'fetch', '-q', 'upstream');

  git(lab, root, 'clone', '-q', fork, maintainer);
  git(lab, maintainer, 'checkout', '-q', BRANCH);
  git(lab, maintainer, 'remote', 'add', 'upstream', upstream);
  return lab;
}

/** Run one protocol block in the contributor's clone. */
function runStep(lab: Lab, key: string, env: NodeJS.ProcessEnv = {}): RunResult {
  const block = blocks.get(key);
  if (block === undefined) throw new Error(`protocol block "${key}" missing`);
  return run('bash', ['-c', fillPlaceholders(block)], lab.contrib, { ...lab.env, ...env });
}

/** Run the whole protocol; stops at the first failing block and returns every result so far. */
function runProtocol(lab: Lab): RunResult[] {
  const results: RunResult[] = [];
  for (const key of ['step 0', 'step 1', 'step 2', 'step 3']) {
    const result = runStep(lab, key);
    results.push(result);
    if (result.status !== 0) break;
  }
  return results;
}

/** Steps 0 to 2: rebased locally, push not yet attempted. */
function rebaseLocally(lab: Lab): void {
  for (const key of ['step 0', 'step 1', 'step 2']) expectOk(runStep(lab, key));
}

const subjects = (lab: Lab, repo: string, ref: string): string[] =>
  git(lab, repo, 'log', '--format=%s', ref).split('\n').filter(Boolean);

const forkTip = (lab: Lab): string => git(lab, lab.fork, 'rev-parse', `refs/heads/${BRANCH}`);

function expectStop(result: RunResult): void {
  expect(result.status, `expected a non-zero exit, got:\n${result.output}`).not.toBe(0);
  expect(result.output, 'a refusal must be a printed STOP: line').toMatch(/^STOP:/m);
}

function expectOk(result: RunResult): void {
  expect(result.status, `expected exit 0, got ${result.status}:\n${result.output}`).toBe(0);
  expect(result.output).not.toMatch(/^STOP:/m);
  // A block that printed a Git error and still exited 0 swallowed a failure.
  expect(result.output, 'a passing block must not have printed a Git error').not.toMatch(/^(?:fatal|error):/m);
}

/**
 * The invariant: after a push that exited 0, every commit subject that was on
 * the fork's branch or on the local branch before the run is still reachable
 * from the fork's branch, and the branch now sits on upstream's base.
 */
function expectNothingLost(lab: Lab, before: { remote: string[]; local: string[] }): void {
  const after = subjects(lab, lab.fork, `refs/heads/${BRANCH}`);
  const wanted = new Set([before.remote, before.local].flat());
  for (const subject of wanted) {
    expect(after, `commit "${subject}" is gone from the fork's ${BRANCH}`).toContain(subject);
  }
  const upstreamTip = git(lab, lab.upstream, 'rev-parse', `refs/heads/${BASE}`);
  const onBase = run('git', ['merge-base', '--is-ancestor', upstreamTip, forkTip(lab)], lab.fork, lab.env);
  expect(onBase.status, 'the pushed branch does not contain the upstream base').toBe(0);
}

beforeAll(() => {
  suite.root = fs.mkdtempSync(path.join(os.tmpdir(), 'rebase-push-protocol-'));
  suite.bin = path.join(suite.root, 'bin');
  fs.mkdirSync(suite.bin);
  // `gh` as the protocol uses it: the PR head is the bare fork's branch tip,
  // the review decision comes from the environment, anything else fails.
  fs.writeFileSync(
    path.join(suite.bin, 'gh'),
    [
      '#!/bin/sh',
      '[ -z "$GH_STUB_FAIL" ] || { echo "gh stub: GitHub unreachable" >&2; exit 1; }',
      'case "$*" in',
      '  *"--json headRefOid"*) exec git -C "$GH_STUB_FORK" rev-parse "refs/heads/$GH_STUB_BRANCH" ;;',
      '  *"--json reviewDecision"*) printf \'%s\\n\' "$GH_STUB_REVIEW_DECISION" ;;',
      '  *) echo "gh stub: unexpected arguments: $*" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
});

afterAll(() => {
  fs.rmSync(suite.root, { recursive: true, force: true });
});

describe(
  'Rebase Push Protocol blocks, run with bash: pushes that keep every commit (#2160)',
  { timeout: TEST_TIMEOUT_MS },
  () => {
    it('has the four steps and the refresh block, in order', () => {
      expect(Object.keys(Object.fromEntries(blocks))).toEqual(['step 0', 'step 1', 'refresh', 'step 2', 'step 3']);
    });

    it('normal rebase: pushes the rebased branch, which now sits on upstream', () => {
      const lab = makeLab();
      const before = { remote: subjects(lab, lab.fork, BRANCH), local: subjects(lab, lab.contrib, BRANCH) };

      const results = runProtocol(lab);

      for (const result of results) expectOk(result);
      expect(results).toHaveLength(4);
      expect(results[1].output).toMatch(/saved remote tip [0-9a-f]{40}/);
      expect(results[1].output).toContain('local commits not on GitHub (the push publishes them too): 0');
      expectNothingLost(lab, before);
      expect(forkTip(lab)).toBe(git(lab, lab.contrib, 'rev-parse', BRANCH));
      // The file upstream deleted stays deleted.
      expect(git(lab, lab.fork, 'ls-tree', '--name-only', `refs/heads/${BRANCH}`)).not.toContain('old.txt');
      // The saved ref is gone after the push.
      const saved = run(
        'git',
        ['rev-parse', '--verify', '--quiet', `refs/oss-autopilot/pre-rebase/${BRANCH}`],
        lab.contrib,
        lab.env,
      );
      expect(saved.status).not.toBe(0);
    });

    it('maintainer pushed before the run: fast-forwards to their commit, then rebases and keeps it', () => {
      const lab = makeLab();
      commit(lab, lab.maintainer, 'maint.ts', 'm1\n', 'M1');
      git(lab, lab.maintainer, 'push', '-q', 'origin', BRANCH);
      const before = { remote: subjects(lab, lab.fork, BRANCH), local: subjects(lab, lab.contrib, BRANCH) };
      expect(before.remote).toContain('M1');
      expect(before.local).not.toContain('M1');

      const results = runProtocol(lab);

      for (const result of results) expectOk(result);
      expect(results).toHaveLength(4);
      expect(results[1].output).toContain(`fast-forwarded ${BRANCH} to origin/${BRANCH}`);
      expectNothingLost(lab, before);
      expect(subjects(lab, lab.fork, BRANCH)).toContain('M1');
    });

    it('maintainer pushes during the run: the lease rejects the push and the next run stops', () => {
      const lab = makeLab();
      rebaseLocally(lab);
      // Someone pushes after step 1 saved the tip and before step 3 pushes.
      commit(lab, lab.maintainer, 'maint.ts', 'm1\n', 'M1');
      git(lab, lab.maintainer, 'push', '-q', 'origin', BRANCH);
      const remoteBefore = subjects(lab, lab.fork, BRANCH);
      // The agent (or anything else) fetched in between: the tracking ref now
      // matches the remote, so a bare lease would pass. That is #2160.
      git(lab, lab.contrib, 'fetch', '-q', 'origin');

      const push = runStep(lab, 'step 3');

      expectStop(push);
      expect(push.output).toMatch(/stale info|rejected/);
      expect(subjects(lab, lab.fork, BRANCH)).toEqual(remoteBefore);
      // The saved tip stays, and a new run neither pushes nor rebases over M1.
      expectOk(runStep(lab, 'step 0'));
      const again = runStep(lab, 'step 1');
      expectStop(again);
      expect(again.output).toContain('M1');
      expect(again.output).toContain('someone pushed');
      expect(subjects(lab, lab.fork, BRANCH)).toEqual(remoteBefore);
    });

    it('maintainer merged the base with an extra change: step 2 stops before the rebase could flatten it', () => {
      const lab = makeLab();
      // A conflict-free merge of upstream main into the branch, carrying a change
      // of its own (a file only the merge commit adds).
      git(lab, lab.maintainer, 'fetch', '-q', 'upstream');
      git(lab, lab.maintainer, 'merge', '-q', '--no-commit', '--no-ff', `upstream/${BASE}`);
      fs.writeFileSync(path.join(lab.maintainer, 'extra.ts'), 'merge-only change\n');
      git(lab, lab.maintainer, 'add', '--', 'extra.ts');
      git(lab, lab.maintainer, 'commit', '-q', '-m', 'Merge upstream main');
      git(lab, lab.maintainer, 'push', '-q', 'origin', BRANCH);
      const tipBefore = forkTip(lab);

      const results = runProtocol(lab);

      expect(results).toHaveLength(3);
      expectOk(results[0]);
      expectOk(results[1]);
      expectStop(results[2]);
      expect(results[2].output).toContain('merge commit');
      expect(results[2].output).toContain('Merge upstream main');
      expect(forkTip(lab)).toBe(tipBefore);
      expect(git(lab, lab.fork, 'ls-tree', '--name-only', `refs/heads/${BRANCH}`)).toContain('extra.ts');
      // Nobody pushed, so the local branch still holds the merge too.
      expect(git(lab, lab.contrib, 'rev-list', '--merges', '--count', `upstream/${BASE}..${BRANCH}`)).toBe('1');
    });

    it('declined, then retried unchanged: step 1 takes the retry path and step 3 pushes', () => {
      const lab = makeLab();
      const before = { remote: subjects(lab, lab.fork, BRANCH), local: subjects(lab, lab.contrib, BRANCH) };
      rebaseLocally(lab);
      const rebasedTip = git(lab, lab.contrib, 'rev-parse', BRANCH);
      // The user declined; a later run starts again.

      expectOk(runStep(lab, 'step 0'));
      const retry = runStep(lab, 'step 1');
      expectOk(retry);
      expect(retry.output).toContain('retry:');
      expect(retry.output).not.toMatch(/^[<>] /m);
      expect(git(lab, lab.contrib, 'rev-parse', BRANCH)).toBe(rebasedTip);
      expectOk(runStep(lab, 'step 3'));
      expectNothingLost(lab, before);
      expect(forkTip(lab)).toBe(rebasedTip);
    });

    it('retried after a local WIP commit: the commit is named as published, and is pushed', () => {
      const lab = makeLab();
      const before = { remote: subjects(lab, lab.fork, BRANCH), local: subjects(lab, lab.contrib, BRANCH) };
      rebaseLocally(lab);
      commit(lab, lab.contrib, 'wip.ts', 'wip\n', 'WIP: not on GitHub');

      expectOk(runStep(lab, 'step 0'));
      const retry = runStep(lab, 'step 1');
      expectOk(retry);
      // The approval question must be able to name it: a `>` line with its subject.
      expect(retry.output).toMatch(/^> [0-9a-f]+ WIP: not on GitHub$/m);
      expect(retry.output).toContain('also publishes');
      expectOk(runStep(lab, 'step 3'));
      expectNothingLost(lab, before);
      expect(subjects(lab, lab.fork, BRANCH)).toContain('WIP: not on GitHub');
    });
  },
);

describe('Rebase Push Protocol blocks, run with bash: refusals (#2160, #2161)', { timeout: TEST_TIMEOUT_MS }, () => {
  it("local branch lost a maintainer's commit after the saved rebase: step 1 stops, nothing is pushed", () => {
    const lab = makeLab();
    commit(lab, lab.maintainer, 'maint.ts', 'm1\n', 'M1');
    git(lab, lab.maintainer, 'push', '-q', 'origin', BRANCH);
    git(lab, lab.contrib, 'pull', '-q', '--ff-only', 'origin', BRANCH);
    rebaseLocally(lab);
    expect(subjects(lab, lab.contrib, BRANCH)[0]).toBe('M1');
    // An interactive rebase, a reset, a bad conflict resolution: M1 is gone locally.
    git(lab, lab.contrib, 'reset', '-q', '--hard', 'HEAD~1');
    const remoteBefore = subjects(lab, lab.fork, BRANCH);

    expectOk(runStep(lab, 'step 0'));
    const retry = runStep(lab, 'step 1');

    expectStop(retry);
    expect(retry.output).toMatch(/^< [0-9a-f]+ M1$/m);
    // Even if an agent ran step 3 anyway, the saved tip equals the remote and
    // the push would succeed: the STOP above is the only guard, so it must hold.
    expect(subjects(lab, lab.fork, BRANCH)).toEqual(remoteBefore);
  });

  it('shallow clone: step 0 completes the clone, and the rebase does not bring back deleted files', () => {
    const lab = makeLab({ shallow: true });
    expect(git(lab, lab.contrib, 'rev-parse', '--is-shallow-repository')).toBe('true');
    const before = { remote: subjects(lab, lab.fork, BRANCH), local: [] as string[] };

    const results = runProtocol(lab);

    for (const result of results) expectOk(result);
    expect(results).toHaveLength(4);
    expect(git(lab, lab.contrib, 'rev-parse', '--is-shallow-repository')).toBe('false');
    expectNothingLost(lab, before);
    expect(git(lab, lab.fork, 'ls-tree', '--name-only', `refs/heads/${BRANCH}`)).not.toContain('old.txt');
    // Full history, one F1 on top of upstream: A, B, U1, F1.
    expect(subjects(lab, lab.fork, BRANCH)).toEqual(['F1', 'U1', 'B', 'A']);
  });

  it('branch checked out in another worktree: step 0 stops, and step 2 alone would also fail', () => {
    const lab = makeLab();
    git(lab, lab.contrib, 'checkout', '-q', BASE);
    git(lab, lab.contrib, 'worktree', 'add', '-q', path.join(lab.root, 'wt'), BRANCH);
    const tipBefore = forkTip(lab);

    const precondition = runStep(lab, 'step 0');

    expectStop(precondition);
    expect(precondition.output).toContain('another worktree');
    // An agent that skipped step 0 must not rebase `main`, which is checked out here.
    const mainBefore = git(lab, lab.contrib, 'rev-parse', BASE);
    const rebase = runStep(lab, 'step 2');
    expectStop(rebase);
    expect(git(lab, lab.contrib, 'rev-parse', BASE)).toBe(mainBefore);
    expect(forkTip(lab)).toBe(tipBefore);
  });

  it('dirty working tree: step 0 stops, and step 2 alone would also fail', () => {
    const lab = makeLab();
    fs.appendFileSync(path.join(lab.contrib, 'cursor.ts'), 'uncommitted\n');
    const tipBefore = forkTip(lab);

    expectStop(runStep(lab, 'step 0'));
    const rebase = runStep(lab, 'step 2');
    expectStop(rebase);
    expect(fs.readFileSync(path.join(lab.contrib, 'cursor.ts'), 'utf8')).toContain('uncommitted');
    expect(forkTip(lab)).toBe(tipBefore);
  });

  it('step 1 stops when origin is not the PR head or GitHub cannot be read', () => {
    const lab = makeLab();
    expectOk(runStep(lab, 'step 0'));

    const unreachable = runStep(lab, 'step 1', { GH_STUB_FAIL: '1' });
    expectStop(unreachable);
    expect(unreachable.output).toContain('not the head of PR');

    // The PR's head lives in another fork: the stub answers with a different SHA.
    const otherHead = git(lab, lab.upstream, 'rev-parse', `refs/heads/${BASE}`);
    const wrongRemote = runStep(lab, 'step 1', { GH_STUB_BRANCH: BASE });
    expect(otherHead).not.toBe(forkTip(lab));
    expectStop(wrongRemote);
    const saved = run(
      'git',
      ['rev-parse', '--verify', '--quiet', `refs/oss-autopilot/pre-rebase/${BRANCH}`],
      lab.contrib,
      lab.env,
    );
    expect(saved.status, 'nothing may be saved when the remote tip is not the PR head').not.toBe(0);
  });

  it('step 3 repeats the review check: changes requested or a failed lookup means no push', () => {
    const lab = makeLab();
    rebaseLocally(lab);
    const tipBefore = forkTip(lab);

    const requested = runStep(lab, 'step 3', { GH_STUB_REVIEW_DECISION: 'CHANGES_REQUESTED' });
    expectStop(requested);
    expect(requested.output).toContain('changes requested');
    const unreachable = runStep(lab, 'step 3', { GH_STUB_FAIL: '1' });
    expectStop(unreachable);
    expect(unreachable.output).toContain('review lookup failed');
    expect(forkTip(lab)).toBe(tipBefore);
    // The saved tip survives both refusals, so a later run can still push.
    const saved = run(
      'git',
      ['rev-parse', '--verify', '--quiet', `refs/oss-autopilot/pre-rebase/${BRANCH}`],
      lab.contrib,
      lab.env,
    );
    expect(saved.status).toBe(0);
  });

  it('step 3 without a saved tip stops instead of guessing a lease', () => {
    const lab = makeLab();
    git(lab, lab.contrib, 'rebase', '-q', `upstream/${BASE}`, BRANCH);
    const tipBefore = forkTip(lab);

    const push = runStep(lab, 'step 3');

    expectStop(push);
    expect(push.output).toContain('no saved tip');
    expect(forkTip(lab)).toBe(tipBefore);
  });

  it('refresh block re-saves the remote tip, after which the retry path verifies by patch', () => {
    const lab = makeLab();
    rebaseLocally(lab);
    commit(lab, lab.maintainer, 'maint.ts', 'm1\n', 'M1');
    git(lab, lab.maintainer, 'push', '-q', 'origin', BRANCH);
    expectOk(runStep(lab, 'step 0'));
    expectStop(runStep(lab, 'step 1'));
    // The user folds M1 in (cherry-pick) and confirms; only then is the ref refreshed.
    git(lab, lab.contrib, 'cherry-pick', `origin/${BRANCH}`);
    expectOk(runStep(lab, 'refresh'));
    const before = { remote: subjects(lab, lab.fork, BRANCH), local: subjects(lab, lab.contrib, BRANCH) };

    const retry = runStep(lab, 'step 1');
    expectOk(retry);
    expect(retry.output).toContain('retry:');
    expectOk(runStep(lab, 'step 3'));
    expectNothingLost(lab, before);
    expect(subjects(lab, lab.fork, BRANCH)).toContain('M1');
  });
});

describe('Rebase Push Protocol blocks, run with bash: failures inside the blocks', { timeout: TEST_TIMEOUT_MS }, () => {
  it('nothing to push: step 3 treats "Everything up-to-date" as a failure and keeps the saved tip', () => {
    const lab = makeLab();
    expectOk(runStep(lab, 'step 0'));
    expectOk(runStep(lab, 'step 1'));
    // No rebase happened (step 2 skipped): the local branch equals the remote.
    const tipBefore = forkTip(lab);

    const push = runStep(lab, 'step 3');

    expectStop(push);
    expect(push.output).toContain('nothing was pushed');
    expect(forkTip(lab)).toBe(tipBefore);
    const saved = run(
      'git',
      ['rev-parse', '--verify', '--quiet', `refs/oss-autopilot/pre-rebase/${BRANCH}`],
      lab.contrib,
      lab.env,
    );
    expect(saved.status).toBe(0);
  });

  it('refresh confirmed wrongly while the remote carries a merge: the retry path stops', () => {
    const lab = makeLab();
    rebaseLocally(lab);
    git(lab, lab.maintainer, 'fetch', '-q', 'upstream');
    git(lab, lab.maintainer, 'merge', '-q', '--no-commit', '--no-ff', `upstream/${BASE}`);
    fs.writeFileSync(path.join(lab.maintainer, 'extra.ts'), 'merge-only change\n');
    git(lab, lab.maintainer, 'add', '--', 'extra.ts');
    git(lab, lab.maintainer, 'commit', '-q', '-m', 'Merge upstream main');
    git(lab, lab.maintainer, 'push', '-q', 'origin', BRANCH);
    const tipBefore = forkTip(lab);
    expectOk(runStep(lab, 'step 0'));
    expectStop(runStep(lab, 'step 1'));
    // The user says the remote commits are folded in, but nothing was done.
    expectOk(runStep(lab, 'refresh'));

    const retry = runStep(lab, 'step 1');

    expectStop(retry);
    expect(retry.output).toContain('merge commits');
    expect(retry.output).toContain('Merge upstream main');
    expect(forkTip(lab)).toBe(tipBefore);
  });

  it("upstream's fetch refspec does not cover the base on a retry: step 1 stops before comparing", () => {
    const lab = makeLab();
    rebaseLocally(lab);
    // Between runs the upstream remote was re-added with a narrow refspec, so
    // the fetch succeeds but leaves no refs/remotes/upstream/<base> for the
    // retry comparison to exclude.
    git(lab, lab.contrib, 'config', 'remote.upstream.fetch', '+refs/heads/other:refs/remotes/upstream/other');
    git(lab, lab.contrib, 'update-ref', '-d', `refs/remotes/upstream/${BASE}`);
    const tipBefore = forkTip(lab);
    expectOk(runStep(lab, 'step 0'));

    const record = runStep(lab, 'step 1');

    expectStop(record);
    expect(record.output).toContain(`refs/remotes/upstream/${BASE}`);
    expect(record.output).not.toContain('retry:');
    expect(forkTip(lab)).toBe(tipBefore);
  });

  it('saving the tip fails: step 1 stops instead of continuing to the rebase', () => {
    const lab = makeLab();
    // A leftover ref for a branch named `fix` blocks `refs/.../fix/cursor`.
    git(lab, lab.contrib, 'update-ref', 'refs/oss-autopilot/pre-rebase/fix', `refs/heads/${BRANCH}`);
    const localBefore = git(lab, lab.contrib, 'rev-parse', BRANCH);
    expectOk(runStep(lab, 'step 0'));

    const record = runStep(lab, 'step 1');

    expectStop(record);
    expect(record.output).toContain('could not save');
    expect(git(lab, lab.contrib, 'rev-parse', BRANCH)).toBe(localBefore);
  });
});
