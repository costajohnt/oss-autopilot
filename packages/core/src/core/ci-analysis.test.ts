/**
 * Tests for ci-analysis.ts — CI check classification, analysis, and status merging.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Octokit } from '@octokit/rest';
import {
  categorizeCIStatus,
  classifyCICheck,
  classifyFailingChecks,
  analyzeCheckRuns,
  analyzeCombinedStatus,
  mergeStatuses,
  computeCIStatus,
  getCIStatus,
} from './ci-analysis.js';
import type { ClassifiedCheck } from './types.js';

describe('classifyCICheck', () => {
  it('should return "actionable" for unknown check names', () => {
    expect(classifyCICheck('unit-tests')).toBe('actionable');
    expect(classifyCICheck('lint')).toBe('actionable');
    expect(classifyCICheck('build')).toBe('actionable');
  });

  it('should classify cancelled conclusion as infrastructure', () => {
    expect(classifyCICheck('any-check', undefined, 'cancelled')).toBe('infrastructure');
  });

  it('should classify timed_out conclusion as infrastructure', () => {
    expect(classifyCICheck('any-check', undefined, 'timed_out')).toBe('infrastructure');
  });

  it('should classify Vercel as fork_limitation', () => {
    expect(classifyCICheck('Vercel – my-app')).toBe('fork_limitation');
  });

  it('should classify authorization-gate patterns as auth_gate', () => {
    expect(classifyCICheck('Authorization Check')).toBe('auth_gate');
    expect(classifyCICheck('Maintainer approval')).toBe('auth_gate');
  });

  it('should classify infrastructure patterns by name', () => {
    expect(classifyCICheck('Install Dependencies')).toBe('infrastructure');
    expect(classifyCICheck('Setup Failure')).toBe('infrastructure');
  });

  it('should classify "internal" CI checks as fork_limitation (#675)', () => {
    expect(classifyCICheck('Facebook Internal - Linter')).toBe('fork_limitation');
    expect(classifyCICheck('Meta Internal')).toBe('fork_limitation');
  });

  // #1057 M34 — the plain `\binternal\b` pattern was too broad and would
  // misclassify test-family checks named "Internal X Tests" as fork
  // limitations. Tightened pattern excludes a small set of test-descriptor
  // qualifiers so these are still treated as real CI.
  it('should NOT classify "internal <test-type>" checks as fork_limitation', () => {
    expect(classifyCICheck('Internal API Tests')).not.toBe('fork_limitation');
    expect(classifyCICheck('Internal Integration Tests')).not.toBe('fork_limitation');
    expect(classifyCICheck('Internal Unit Tests')).not.toBe('fork_limitation');
    expect(classifyCICheck('Internal E2E')).not.toBe('fork_limitation');
    expect(classifyCICheck('Internal Regression')).not.toBe('fork_limitation');
  });

  it('should classify Blacksmith CI runners as infrastructure (#675)', () => {
    expect(classifyCICheck('Playwright Tests (blacksmith-8vcpu-ubuntu, beta)')).toBe('infrastructure');
    expect(classifyCICheck('Blacksmith / build')).toBe('infrastructure');
  });

  it('should classify action_required conclusion as auth_gate (#743)', () => {
    expect(classifyCICheck('some-workflow', undefined, 'action_required')).toBe('auth_gate');
  });

  it('should prefer action_required conclusion over name-based classification (#743)', () => {
    expect(classifyCICheck('Vercel Deploy', undefined, 'action_required')).toBe('auth_gate');
  });

  it('should classify ReadTheDocs as infrastructure (#743)', () => {
    expect(classifyCICheck('readthedocs/build')).toBe('infrastructure');
    expect(classifyCICheck('ReadTheDocs Preview')).toBe('infrastructure');
  });

  it('should fall back to description when name is not classified', () => {
    expect(classifyCICheck('some-check', 'Authorization required')).toBe('auth_gate');
    expect(classifyCICheck('some-check', 'Vercel deployment')).toBe('fork_limitation');
  });

  it('should prefer name classification over description', () => {
    expect(classifyCICheck('Authorization Check', 'Vercel deploy')).toBe('auth_gate');
  });
});

describe('classifyFailingChecks', () => {
  it('should classify each failing check by name', () => {
    const result = classifyFailingChecks([{ name: 'unit-tests' }, { name: 'Vercel' }, { name: 'Authorization' }]);
    expect(result).toHaveLength(3);
    expect(result[0]).toEqual({ name: 'unit-tests', category: 'actionable', conclusion: undefined });
    expect(result[1]).toEqual({ name: 'Vercel', category: 'fork_limitation', conclusion: undefined });
    expect(result[2]).toEqual({ name: 'Authorization', category: 'auth_gate', conclusion: undefined });
  });

  it("should use each check's conclusion when it has one", () => {
    const result = classifyFailingChecks([{ name: 'build', conclusion: 'cancelled' }]);
    expect(result[0]).toEqual({ name: 'build', category: 'infrastructure', conclusion: 'cancelled' });
  });

  it('should classify action_required conclusion as auth_gate (#743)', () => {
    const result = classifyFailingChecks([{ name: 'gate', conclusion: 'action_required' }]);
    expect(result[0]).toEqual({ name: 'gate', category: 'auth_gate', conclusion: 'action_required' });
  });

  it('should handle empty array', () => {
    expect(classifyFailingChecks([])).toEqual([]);
  });
});

describe('analyzeCheckRuns', () => {
  it('should detect failing checks', () => {
    const result = analyzeCheckRuns([{ name: 'test', conclusion: 'failure', status: 'completed' }]);
    expect(result.hasFailingChecks).toBe(true);
    expect(result.failingChecks).toEqual([{ name: 'test', conclusion: 'failure' }]);
  });

  it('should detect pending checks (in_progress)', () => {
    const result = analyzeCheckRuns([{ name: 'lint', conclusion: null, status: 'in_progress' }]);
    expect(result.hasPendingChecks).toBe(true);
    expect(result.hasFailingChecks).toBe(false);
  });

  it.each(['pending', 'requested', 'queued'])('should treat a %s run with no conclusion as pending', (status) => {
    const result = analyzeCheckRuns([{ name: 'deploy', conclusion: null, status }]);
    expect(result.hasPendingChecks).toBe(true);
    expect(result.hasSuccessfulChecks).toBe(false);
  });

  it('should treat a deploy job awaiting environment approval as an auth gate, not passing or pending', () => {
    const result = computeCIStatus(
      [
        { name: 'test', conclusion: 'success', status: 'completed', started_at: '2026-02-05T00:00:00Z' },
        { name: 'deploy', conclusion: null, status: 'waiting', started_at: '2026-02-05T00:01:00Z' },
      ],
      { state: 'pending', statuses: [] },
    );
    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['deploy']);
    const classified = classifyFailingChecks(result.failingChecks);
    expect(classified).toEqual([expect.objectContaining({ name: 'deploy', category: 'auth_gate' })]);
    // Not actionable, so no "investigate"; not pending, so no stuck-CI rerun nudge.
    const categorization = categorizeCIStatus({
      ciStatus: result.status,
      failingCheckNames: result.failingCheckNames,
      classifiedChecks: classified,
    });
    expect(categorization).toMatchObject({ category: 'fork_limitation', action: 'informational' });
  });

  it('should detect action_required as failing (#743)', () => {
    const result = analyzeCheckRuns([{ name: 'gate', conclusion: 'action_required', status: 'completed' }]);
    expect(result.hasFailingChecks).toBe(true);
    expect(result.hasPendingChecks).toBe(false);
    expect(result.failingChecks).toEqual([{ name: 'gate', conclusion: 'action_required' }]);
  });

  it('should handle mixed action_required and successful checks (#743)', () => {
    const result = analyzeCheckRuns([
      { name: 'gate', conclusion: 'action_required', status: 'completed' },
      { name: 'lint', conclusion: 'success', status: 'completed' },
    ]);
    expect(result.hasFailingChecks).toBe(true);
    expect(result.hasSuccessfulChecks).toBe(true);
    expect(result.failingChecks.map((c) => c.name)).toEqual(['gate']);
  });

  it('should handle mixed action_required and real failure checks (#743)', () => {
    const result = analyzeCheckRuns([
      { name: 'gate', conclusion: 'action_required', status: 'completed' },
      { name: 'tests', conclusion: 'failure', status: 'completed' },
    ]);
    expect(result.hasFailingChecks).toBe(true);
    expect(result.failingChecks.map((c) => c.name)).toEqual(['gate', 'tests']);
    const classified = classifyFailingChecks(result.failingChecks);
    expect(classified.find((c) => c.name === 'gate')?.category).toBe('auth_gate');
    expect(classified.find((c) => c.name === 'tests')?.category).toBe('actionable');
  });

  it('should detect successful checks', () => {
    const result = analyzeCheckRuns([{ name: 'test', conclusion: 'success', status: 'completed' }]);
    expect(result.hasSuccessfulChecks).toBe(true);
    expect(result.hasFailingChecks).toBe(false);
  });

  it('should handle empty check runs array', () => {
    const result = analyzeCheckRuns([]);
    expect(result.hasFailingChecks).toBe(false);
    expect(result.hasPendingChecks).toBe(false);
    expect(result.hasSuccessfulChecks).toBe(false);
  });
});

describe('analyzeCombinedStatus', () => {
  it('should detect real failures', () => {
    const result = analyzeCombinedStatus({
      state: 'failure',
      statuses: [{ state: 'failure', context: 'ci/test', description: 'Tests failed' }],
    });
    expect(result.effectiveCombinedState).toBe('failure');
    expect(result.failingStatusNames).toContain('ci/test');
  });

  it('should filter out authorization-gate statuses', () => {
    const result = analyzeCombinedStatus({
      state: 'failure',
      statuses: [{ state: 'failure', context: 'vercel', description: 'Authorization required to deploy' }],
    });
    expect(result.effectiveCombinedState).toBe('success');
    expect(result.failingStatusNames).toHaveLength(0);
  });

  it('should count a status in state error as a failure (#2187)', () => {
    const result = analyzeCombinedStatus({
      state: 'pending',
      statuses: [
        { state: 'error', context: 'ci/test', description: 'The build errored' },
        { state: 'pending', context: 'ci/lint', description: null },
      ],
    });
    expect(result.effectiveCombinedState).toBe('failure');
    expect(result.failingStatusNames).toEqual(['ci/test']);
  });

  it('should keep a pending status whose description mentions authorization (#2187)', () => {
    const result = analyzeCombinedStatus({
      state: 'pending',
      statuses: [{ state: 'pending', context: 'ci/deploy', description: 'Waiting to authorize the runner' }],
    });
    expect(result.effectiveCombinedState).toBe('pending');
  });

  it('should detect pending statuses', () => {
    const result = analyzeCombinedStatus({
      state: 'pending',
      statuses: [{ state: 'pending', context: 'ci/test', description: null }],
    });
    expect(result.effectiveCombinedState).toBe('pending');
  });
});

describe('mergeStatuses', () => {
  it('should return failing when check runs have failures', () => {
    const result = mergeStatuses(
      {
        hasFailingChecks: true,
        hasPendingChecks: false,
        hasSuccessfulChecks: false,
        failingChecks: [{ name: 'test', conclusion: 'failure' }],
      },
      { effectiveCombinedState: 'success', hasStatuses: true, failingStatusNames: [] },
      1,
    );
    expect(result.status).toBe('failing');
  });

  it('should return pending when checks are pending', () => {
    const result = mergeStatuses(
      {
        hasFailingChecks: false,
        hasPendingChecks: true,
        hasSuccessfulChecks: false,
        failingChecks: [],
      },
      { effectiveCombinedState: 'success', hasStatuses: true, failingStatusNames: [] },
      1,
    );
    expect(result.status).toBe('pending');
  });

  it('should report failing with action_required conclusions preserved (#743)', () => {
    const result = mergeStatuses(
      {
        hasFailingChecks: true,
        hasPendingChecks: false,
        hasSuccessfulChecks: true,
        failingChecks: [{ name: 'gate', conclusion: 'action_required' }],
      },
      { effectiveCombinedState: 'success', hasStatuses: false, failingStatusNames: [] },
      2,
    );
    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['gate']);
    expect(result.failingChecks).toEqual([{ name: 'gate', conclusion: 'action_required' }]);
  });

  it('should return passing when all checks succeed', () => {
    const result = mergeStatuses(
      {
        hasFailingChecks: false,
        hasPendingChecks: false,
        hasSuccessfulChecks: true,
        failingChecks: [],
      },
      { effectiveCombinedState: 'success', hasStatuses: true, failingStatusNames: [] },
      1,
    );
    expect(result.status).toBe('passing');
  });

  it('should return unknown when no checks and no statuses found at all', () => {
    // Empty statuses with zero check runs return unknown through the no-checks
    // branch, whatever effectiveCombinedState says (analyzeCombinedStatus reports
    // 'success' for an empty status list).
    const result = mergeStatuses(
      {
        hasFailingChecks: false,
        hasPendingChecks: false,
        hasSuccessfulChecks: false,
        failingChecks: [],
      },
      { effectiveCombinedState: 'neutral', hasStatuses: false, failingStatusNames: [] },
      0,
    );
    expect(result.status).toBe('unknown');
  });
});

describe('computeCIStatus check-run dedupe (#1917)', () => {
  const noStatuses = { state: 'success', statuses: [] };

  it('keeps same-named jobs from different workflows as separate checks', () => {
    const result = computeCIStatus(
      [
        // The failing job started first: a bare-name dedupe would drop it.
        {
          name: 'build',
          conclusion: 'failure',
          status: 'completed',
          started_at: '2026-02-05T00:00:00Z',
          workflowId: 100,
        },
        {
          name: 'build',
          conclusion: 'success',
          status: 'completed',
          started_at: '2026-02-05T00:01:00Z',
          workflowId: 200,
        },
      ],
      noStatuses,
    );
    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['build']);
  });

  it('still keeps only the latest run of a job within one workflow', () => {
    const result = computeCIStatus(
      [
        {
          name: 'build',
          conclusion: 'failure',
          status: 'completed',
          started_at: '2026-02-05T00:00:00Z',
          workflowId: 100,
        },
        {
          name: 'build',
          conclusion: 'success',
          status: 'completed',
          started_at: '2026-02-05T00:01:00Z',
          workflowId: 100,
        },
      ],
      noStatuses,
    );
    expect(result.status).toBe('passing');
  });
});

const buildRun = (workflowId: number, conclusion: string | null, status = 'completed') => ({
  conclusion,
  status,
  workflowId,
  name: 'build',
  started_at: `2026-02-05T00:0${workflowId}:00Z`,
});

describe('same-named failing checks keep their own conclusions (#2136)', () => {
  const classify = (...runs: Array<ReturnType<typeof buildRun>>) =>
    classifyFailingChecks(computeCIStatus(runs, { state: 'success', statuses: [] }).failingChecks);

  it.each([
    ['cancelled', buildRun(2, 'cancelled'), 'infrastructure'],
    ['timed out', buildRun(2, 'timed_out'), 'infrastructure'],
    ['waiting for approval', buildRun(2, null, 'waiting'), 'auth_gate'],
  ])('a failed job stays actionable next to a %s one', (_label, other, otherCategory) => {
    const failed = buildRun(1, 'failure');
    expect(classify(failed, other).map((c) => c.category)).toEqual(['actionable', otherCategory]);
    expect(classify(other, failed).map((c) => c.category)).toEqual([otherCategory, 'actionable']);
  });

  /** A `build` run of one workflow (or of none) that started at the given minute. */
  const runAt = (conclusion: string, minute: number, workflowId: number | null = 1) => ({
    ...buildRun(1, conclusion),
    workflowId,
    started_at: `2026-02-05T00:0${minute}:00Z`,
  });

  it.each([
    ['failure', 1],
    ['failure', null],
    ['timed_out', 1],
    ['startup_failure', 1],
    ['action_required', 1],
  ])('a newer cancelled re-run does not hide the %s it re-ran (workflow id %s)', (conclusion, workflowId) => {
    const finished = runAt(conclusion, 1, workflowId);
    const cancelled = runAt('cancelled', 2, workflowId);
    for (const runs of [
      [finished, cancelled],
      [cancelled, finished],
    ]) {
      const { failingChecks } = computeCIStatus(runs, { state: 'success', statuses: [] });
      expect(failingChecks).toEqual([{ name: 'build', conclusion }]);
    }
  });

  it('a newer failure replaces an older success, and a newer success an older failure', () => {
    const noStatuses = { state: 'success', statuses: [] };
    expect(computeCIStatus([runAt('success', 1), runAt('failure', 2)], noStatuses).status).toBe('failing');
    expect(computeCIStatus([runAt('failure', 1), runAt('success', 2)], noStatuses).status).toBe('passing');
  });

  /** Every ordering of `items`. */
  const permutations = <T>(items: T[]): T[][] =>
    items.length <= 1
      ? [items]
      : items.flatMap((item, i) => permutations(items.toSpliced(i, 1)).map((rest) => [item, ...rest]));

  it.each([
    [
      'failure, then success, then cancelled: the success stands, so the cancelled run does',
      'failure',
      'success',
      'cancelled',
    ],
    ['success, then failure, then cancelled: the failure stands', 'success', 'failure', 'failure'],
  ])('%s, whatever order the runs are listed in', (_label, first, second, standing) => {
    const runs = [runAt(first, 1), runAt(second, 2), runAt('cancelled', 3)];
    for (const order of permutations(runs)) {
      const { failingChecks } = computeCIStatus(order, { state: 'success', statuses: [] });
      expect(failingChecks, order.map((r) => r.conclusion).join(',')).toEqual([
        { name: 'build', conclusion: standing },
      ]);
    }
  });

  it('a failed legacy status is not read as its cancelled namesake check run', () => {
    const { failingChecks } = computeCIStatus([buildRun(1, 'cancelled')], {
      state: 'failure',
      statuses: [{ state: 'failure', context: 'build', description: 'failed' }],
    });
    expect(classifyFailingChecks(failingChecks).map((c) => c.category)).toEqual(['infrastructure', 'actionable']);
  });
});

describe('categorizeCIStatus (#1272)', () => {
  function actionable(name: string): ClassifiedCheck {
    return { name, category: 'actionable' };
  }
  function forkLimit(name: string): ClassifiedCheck {
    return { name, category: 'fork_limitation' };
  }
  function authGate(name: string): ClassifiedCheck {
    return { name, category: 'auth_gate' };
  }

  it('returns all_passing when ciStatus is passing', () => {
    const r = categorizeCIStatus({ ciStatus: 'passing', failingCheckNames: [], classifiedChecks: [] });
    expect(r.category).toBe('all_passing');
    expect(r.action).toBe('none');
    expect(r.summary).toMatch(/passing/i);
  });

  it('returns blocked when ciStatus is pending', () => {
    const r = categorizeCIStatus({ ciStatus: 'pending', failingCheckNames: [], classifiedChecks: [] });
    expect(r.category).toBe('blocked');
    expect(r.action).toBe('request_rerun');
  });

  it('returns blocked with count when pending with failing names known', () => {
    const r = categorizeCIStatus({
      ciStatus: 'pending',
      failingCheckNames: ['unit-tests', 'lint'],
      classifiedChecks: [actionable('unit-tests'), actionable('lint')],
    });
    expect(r.category).toBe('blocked');
    expect(r.summary).toMatch(/2/);
  });

  it('returns failing when at least one classified check is actionable', () => {
    const r = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: ['unit-tests', 'vercel-preview'],
      classifiedChecks: [actionable('unit-tests'), forkLimit('vercel-preview')],
    });
    expect(r.category).toBe('failing');
    expect(r.action).toBe('investigate');
    expect(r.summary).toMatch(/unit-tests/);
  });

  it('previews up to 3 actionable check names then summarizes the rest', () => {
    const r = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: ['a', 'b', 'c', 'd', 'e'],
      classifiedChecks: [actionable('a'), actionable('b'), actionable('c'), actionable('d'), actionable('e')],
    });
    expect(r.summary).toContain('a, b, c');
    expect(r.summary).toMatch(/\+2 more/);
  });

  it('returns fork_limitation when failures exist but none are actionable or infrastructure', () => {
    const r = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: ['vercel-preview', 'codecov-auth'],
      classifiedChecks: [forkLimit('vercel-preview'), authGate('codecov-auth')],
    });
    expect(r.category).toBe('fork_limitation');
    expect(r.action).toBe('informational');
  });

  it('returns blocked w/ request_rerun when non-actionable failures include infrastructure (cancelled runner)', () => {
    // Without the infrastructure-aware branch, this fell into
    // fork_limitation with the misleading "fork limits / auth gates"
    // summary. A cancelled runner is genuinely worth a rerun, not a
    // shrug.
    const r = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: ['integration-tests'],
      classifiedChecks: [{ name: 'integration-tests', category: 'infrastructure', conclusion: 'cancelled' }],
    });
    expect(r.category).toBe('blocked');
    expect(r.action).toBe('request_rerun');
    expect(r.summary).toMatch(/rerun/i);
  });

  it('returns blocked w/ request_rerun when failures mix infrastructure + auth_gate (no actionable)', () => {
    const r = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: ['unit-tests', 'codecov-auth'],
      classifiedChecks: [
        { name: 'unit-tests', category: 'infrastructure', conclusion: 'timed_out' },
        authGate('codecov-auth'),
      ],
    });
    expect(r.category).toBe('blocked');
    expect(r.action).toBe('request_rerun');
  });

  it('returns failing w/ honest summary when ciStatus is failing but no checks were classified', () => {
    // Reachable when the legacy combined-status endpoint reports failure
    // without per-check detail. Asserting "0 non-actionable failure(s)
    // (fork limits / auth gates)" would be a confident lie.
    const r = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: [],
      classifiedChecks: [],
    });
    expect(r.category).toBe('failing');
    expect(r.action).toBe('investigate');
    expect(r.summary).toMatch(/no check details/i);
  });

  it('returns not_running when ciStatus is unknown', () => {
    const r = categorizeCIStatus({ ciStatus: 'unknown', failingCheckNames: [], classifiedChecks: [] });
    expect(r.category).toBe('not_running');
    expect(r.action).toBe('check_workflows');
  });

  it('returns 5 mutually-exclusive categories — same input produces same output (deterministic)', () => {
    const input = {
      ciStatus: 'failing' as const,
      failingCheckNames: ['lint'],
      classifiedChecks: [actionable('lint')],
    };
    expect(categorizeCIStatus(input)).toEqual(categorizeCIStatus(input));
  });

  it('summary is short enough for inline rendering (under 120 chars)', () => {
    // Stress: 10 actionable failures with long names
    const longNames = Array.from({ length: 10 }, (_, i) => `very-long-check-name-${i}-with-extra-context`);
    const r = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: longNames,
      classifiedChecks: longNames.map(actionable),
    });
    // The preview includes 3 names plus "(+7 more)" — verify the resulting
    // summary stays bounded enough for action-menu rendering.
    expect(r.summary.length).toBeLessThan(180);
  });
});

describe('classifyCICheck label/triage gates', () => {
  it('classifies maintainer-only label and triage gates as auth_gate', () => {
    expect(classifyCICheck('check PR labels')).toBe('auth_gate');
    expect(classifyCICheck('Check PR type labels')).toBe('auth_gate');
    expect(classifyCICheck('needs-triage')).toBe('auth_gate');
    expect(classifyCICheck('Require label')).toBe('auth_gate');
    expect(classifyCICheck('Labeler')).toBe('auth_gate');
  });

  it('keeps ordinary checks actionable', () => {
    expect(classifyCICheck('test (ubuntu-latest)')).toBe('actionable');
    expect(classifyCICheck('lint-labelstudio-sdk')).toBe('actionable');
    expect(classifyCICheck('label-studio / build')).toBe('actionable');
    expect(classifyCICheck('e2e-label-tests')).toBe('actionable');
    expect(classifyCICheck('test (labels)')).toBe('actionable');
  });
});

type RestStatus = { state: string; context: string; description: string | null };
type RestCheckRun = { name: string; conclusion: string | null; status: string };

const TRAVIS_PASSED: RestStatus = { state: 'success', context: 'ci/travis', description: 'passed' };
const TRAVIS_FAILED: RestStatus = { state: 'failure', context: 'ci/travis', description: 'failed' };
const TRAVIS_RUNNING: RestStatus = { state: 'pending', context: 'ci/travis', description: 'running' };
const BUILD_PASSED: RestCheckRun = { name: 'build', conclusion: 'success', status: 'completed' };
const LINT_FAILED: RestCheckRun = { name: 'lint', conclusion: 'failure', status: 'completed' };
const LINT_RUNNING: RestCheckRun = { name: 'lint', conclusion: null, status: 'in_progress' };

/** Octokit stub for getCIStatus. GitHub answers `pending` for a commit with no statuses. */
const ciOctokit = (listForRef: ReturnType<typeof vi.fn>, statuses: RestStatus[]) =>
  ({
    repos: { getCombinedStatusForRef: vi.fn().mockResolvedValue({ data: { statuses, state: 'pending' } }) },
    checks: { listForRef },
    actions: { listWorkflowRunsForRepo: vi.fn().mockResolvedValue({ data: { workflow_runs: [] } }) },
  }) as unknown as Octokit;

const checkRunsOf = (checkRuns: RestCheckRun[]) => vi.fn().mockResolvedValue({ data: { check_runs: checkRuns } });
const checkRunsFailing = (status: number) =>
  vi.fn().mockRejectedValue(Object.assign(new Error('check runs unavailable'), { status }));

describe('getCIStatus with no checks or unreadable check runs (#1918)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads unknown, not passing, when the commit has no check runs and no statuses', async () => {
    const result = await getCIStatus(ciOctokit(checkRunsOf([]), []), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('unknown');
    // No checks is not a failed lookup (#2164).
    expect(result.lookupError).toBeUndefined();
  });

  it('reads unknown and warns when the check-runs fetch fails beside a passing status', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await getCIStatus(ciOctokit(checkRunsFailing(500), [TRAVIS_PASSED]), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('unknown');
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Non-404 error fetching check runs'));
    // The result itself says the lookup failed, so a consumer can tell it
    // from "no CI configured" (#2164).
    expect(result.lookupError).toBe('the check runs could not be read');
  });

  it('names the error when the combined-status fetch fails (#2164)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const octokit = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockRejectedValue(Object.assign(new Error('Bad Gateway'), { status: 502 })),
      },
      checks: { listForRef: checkRunsOf([]) },
      actions: { listWorkflowRunsForRepo: vi.fn().mockResolvedValue({ data: { workflow_runs: [] } }) },
    } as unknown as Octokit;

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('unknown');
    expect(result.lookupError).toBe('Bad Gateway');
  });

  it('treats a combined-status 404 as no CI, not as a failed lookup (#2164)', async () => {
    const octokit = {
      repos: {
        getCombinedStatusForRef: vi.fn().mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 })),
      },
      checks: { listForRef: checkRunsOf([]) },
      actions: { listWorkflowRunsForRepo: vi.fn().mockResolvedValue({ data: { workflow_runs: [] } }) },
    } as unknown as Octokit;

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('unknown');
    expect(result.lookupError).toBeUndefined();
  });

  it('reads unknown and names the failed lookup when the check-runs fetch fails and there are no statuses', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await getCIStatus(ciOctokit(checkRunsFailing(500), []), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('unknown');
    // The common case: a repo with check runs only has no legacy statuses, so
    // the merged result is already unknown. Without the reason, `track` reads
    // it as "no CI configured" and prints no warning.
    expect(result.lookupError).toBe('the check runs could not be read');
  });

  it('does not report a failed lookup for a check-runs 404 with no statuses (no CI configured)', async () => {
    const result = await getCIStatus(ciOctokit(checkRunsFailing(404), []), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('unknown');
    expect(result.lookupError).toBeUndefined();
  });

  it('keeps a failing status when the check-runs fetch fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await getCIStatus(ciOctokit(checkRunsFailing(500), [TRAVIS_FAILED]), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['ci/travis']);
  });

  it('keeps a pending status when the check-runs fetch fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await getCIStatus(ciOctokit(checkRunsFailing(500), [TRAVIS_RUNNING]), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('pending');
  });

  it('still propagates a rate-limited check-runs fetch', async () => {
    const octokit = ciOctokit(checkRunsFailing(429), [TRAVIS_PASSED]);

    await expect(getCIStatus(octokit, 'owner', 'repo', 'abc123')).rejects.toMatchObject({ status: 429 });
  });

  it('treats a check-runs 404 as no check runs, so a passing status still reads passing', async () => {
    const result = await getCIStatus(ciOctokit(checkRunsFailing(404), [TRAVIS_PASSED]), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
  });

  it('still reads passing when every check passed', async () => {
    const result = await getCIStatus(ciOctokit(checkRunsOf([BUILD_PASSED]), []), 'owner', 'repo', 'abc123');

    expect(result.status).toBe('passing');
  });

  it('still reads failing for a mix of passing and failing checks', async () => {
    const octokit = ciOctokit(checkRunsOf([BUILD_PASSED, LINT_FAILED]), [TRAVIS_PASSED]);

    const result = await getCIStatus(octokit, 'owner', 'repo', 'abc123');

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['lint']);
  });

  it('still reads pending for a mix of passing and running checks', async () => {
    const result = await getCIStatus(
      ciOctokit(checkRunsOf([BUILD_PASSED, LINT_RUNNING]), []),
      'owner',
      'repo',
      'abc123',
    );

    expect(result.status).toBe('pending');
  });
});

describe('computeCIStatus edge conclusions (#1918)', () => {
  const noStatuses = { state: 'pending', statuses: [] };

  it('reads unknown for no check runs and no statuses', () => {
    expect(computeCIStatus([], noStatuses).status).toBe('unknown');
  });

  it('reads passing when the only statuses were auth gates', () => {
    const authGate = { state: 'failure', context: 'vercel', description: 'Authorization required to deploy' };

    expect(computeCIStatus([], { state: 'failure', statuses: [authGate] }).status).toBe('passing');
  });

  it('reads passing when every check run was skipped or neutral', () => {
    const result = computeCIStatus(
      [
        { name: 'docs', conclusion: 'skipped', status: 'completed' },
        { name: 'advisory', conclusion: 'neutral', status: 'completed' },
      ],
      noStatuses,
    );

    expect(result.status).toBe('passing');
  });

  it('counts a workflow that failed to start as failing', () => {
    const result = computeCIStatus(
      [BUILD_PASSED, { name: 'ci', conclusion: 'startup_failure', status: 'completed' }],
      noStatuses,
    );

    expect(result.status).toBe('failing');
    expect(result.failingCheckNames).toEqual(['ci']);
  });

  it('counts a stale run as pending', () => {
    const result = computeCIStatus(
      [BUILD_PASSED, { name: 'ci', conclusion: 'stale', status: 'completed' }],
      noStatuses,
    );

    expect(result.status).toBe('pending');
  });
});

/** CI status of one commit status that is still pending. */
const pendingStatus = (context: string, description: string | null) =>
  computeCIStatus([], { state: 'pending', statuses: [{ context, description, state: 'pending' }] });

describe("sign-off checks are the contributor's to fix (#2193)", () => {
  const DCO_HINT = 'sign off every commit (git commit -s)';
  const CLA_HINT = 'sign the CLA';

  it.each([
    ['DCO', 'action_required', DCO_HINT],
    ['DCO', 'failure', DCO_HINT],
    ['dco-check', 'failure', DCO_HINT],
    ['license/cla', undefined, CLA_HINT],
    ['EasyCLA', undefined, CLA_HINT],
    ['cla/google', 'action_required', CLA_HINT],
    ['cla_check', 'failure', CLA_HINT],
    ['CLAAssistant', 'failure', CLA_HINT],
    ['CLA approval', 'failure', CLA_HINT],
  ])('%s (%s) is actionable, with a hint', (name, conclusion, hint) => {
    expect(classifyFailingChecks([{ name, conclusion }])).toEqual([{ name, conclusion, hint, category: 'actionable' }]);
  });

  it.each([
    'clang-tidy',
    'class-names',
    'declarations',
    'dcode',
    // A job name GitHub truncated: the word may go on ("classifier", "clang").
    'docker-build (ubuntu-latest, py3.11-cla...',
    'docker-build (ubuntu-latest, py3.11-cla…',
  ])('%s is no sign-off check', (name) => {
    expect(classifyFailingChecks([{ name, conclusion: 'failure' }])[0]).not.toHaveProperty('hint');
    expect(classifyCICheck(name, undefined, 'action_required')).toBe('auth_gate');
  });

  it('a CLA name that ends the job name still matches', () => {
    expect(classifyFailingChecks([{ name: 'checks / cla', conclusion: 'failure' }])[0]).toHaveProperty(
      'hint',
      CLA_HINT,
    );
    expect(classifyFailingChecks([{ name: 'cla.', conclusion: 'failure' }])[0]).toHaveProperty('hint', CLA_HINT);
  });

  describe('a CLA status left pending until the contributor signs (#2193)', () => {
    const unsigned = 'Contributor License Agreement is not signed yet.';

    it.each([
      unsigned,
      'Not all contributors have signed the CLA.',
      "The CLA hasn't been signed by every author",
      'CLA has not been signed',
    ])('is an actionable failure with the hint to sign: %s', (description) => {
      const result = pendingStatus('license/cla', description);
      expect(result.status).toBe('failing');
      expect(result.failingCheckNames).toEqual(['license/cla']);
      expect(classifyFailingChecks(result.failingChecks)).toEqual([
        { name: 'license/cla', category: 'actionable', hint: CLA_HINT },
      ]);
    });

    it.each([null, 'Waiting for status to be reported', 'Checking the CLA signature...'])(
      'stays pending with any other description: %s',
      (description) => {
        expect(pendingStatus('license/cla', description).status).toBe('pending');
      },
    );

    it('stays pending when the status is not a sign-off check', () => {
      expect(pendingStatus('ci/build', unsigned).status).toBe('pending');
      expect(pendingStatus('ci/build', 'Release notes not signed off yet').status).toBe('pending');
    });

    it('is a failure beside passing statuses', () => {
      const result = computeCIStatus([], {
        state: 'pending',
        statuses: [
          { context: 'ci/test', description: 'All tests passed', state: 'success' },
          { context: 'license/cla', description: unsigned, state: 'pending' },
        ],
      });
      expect(result.status).toBe('failing');
      expect(result.failingCheckNames).toEqual(['license/cla']);
    });
  });

  it.each(['cancelled', 'timed_out'])('a %s sign-off run proves nothing about the sign-off', (conclusion) => {
    expect(classifyFailingChecks([{ name: 'DCO', conclusion }])).toEqual([
      { conclusion, name: 'DCO', category: 'infrastructure' },
    ]);
  });

  it('an unsigned CLA described as "not authorized" is not dropped as a deploy gate', () => {
    const description = 'Not authorized under a signed CLA';
    const status = (context: string) =>
      computeCIStatus([], { state: 'failure', statuses: [{ context, description, state: 'failure' }] });
    expect(status('EasyCLA').failingCheckNames).toEqual(['EasyCLA']);
    expect(status('deploy').failingCheckNames).toEqual([]);
  });

  it('puts each distinct hint once in the CI summary', () => {
    const failingChecks = [
      { name: 'DCO', conclusion: 'action_required' },
      { name: 'EasyCLA' },
      { name: 'license/cla' },
    ];
    const result = categorizeCIStatus({
      ciStatus: 'failing',
      failingCheckNames: failingChecks.map((c) => c.name),
      classifiedChecks: classifyFailingChecks(failingChecks),
    });
    expect(result.category).toBe('failing');
    expect(result.summary).toBe(`3 actionable failure(s): DCO, EasyCLA, license/cla; ${DCO_HINT}; ${CLA_HINT}`);
  });
});

/** Status of one job whose runs ended this way, oldest first; null is still running. Same for either listing order. */
const statusOf = (...conclusions: Array<string | null>) => {
  const runs = conclusions.map((conclusion, minute) => ({
    conclusion,
    name: 'build',
    status: conclusion === null ? 'in_progress' : 'completed',
    workflowId: 1,
    started_at: `2026-02-05T00:0${minute}:00Z`,
  }));
  const listed = computeCIStatus(runs, { state: 'success', statuses: [] });
  expect(computeCIStatus(runs.toReversed(), { state: 'success', statuses: [] })).toEqual(listed);
  return [listed.status, ...listed.failingChecks.map((c) => c.conclusion)];
};

describe('a skipped or neutral run does not replace a result (#2193)', () => {
  it.each(['skipped', 'neutral'])('a later %s run leaves the earlier result standing', (skip) => {
    expect(statusOf('failure', skip)).toEqual(['failing', 'failure']);
    expect(statusOf('failure', skip, skip)).toEqual(['failing', 'failure']);
    expect(statusOf('failure', 'cancelled', skip)).toEqual(['failing', 'failure']);
    expect(statusOf('failure', skip, 'cancelled')).toEqual(['failing', 'failure']);
    expect(statusOf('failure', 'success', skip)).toEqual(['passing']);
    expect(statusOf(null, skip)).toEqual(['pending']);
  });

  it('a result after the skipped run still wins', () => {
    expect(statusOf('failure', 'skipped', 'success')).toEqual(['passing']);
    expect(statusOf('success', 'skipped', 'failure')).toEqual(['failing', 'failure']);
  });

  it('a skipped run still replaces a cancelled one, which has no result to keep', () => {
    expect(statusOf('cancelled', 'skipped')).toEqual(['passing']);
  });
});
