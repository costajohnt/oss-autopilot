/**
 * pr-create command (#2085): the one way the plugin opens a pull request.
 * It runs the pr-preflight checks on the staged title and body, so the
 * description and WIP-title gate always runs, refuses on a `fail` verdict,
 * then opens the PR with the same title, body and draft value it checked.
 * A GitHub write: refused during an unattended run.
 */

import { getOctokit, requireGitHubToken, splitRepo } from '../core/index.js';
import { ValidationError, assertAttended } from '../core/errors.js';
import type { PreflightCheck, PreflightVerdict } from '../core/pr-preflight.js';
import { runPreflightOnText } from './pr-preflight.js';
import { BRANCH_NAME_PATTERN, validateMessage } from './validation.js';

export interface PrCreateOptions {
  /** Local clone or worktree whose checked-out branch is the PR's head; defaults to the current directory. */
  dir?: string;
  /** Issue URL, or an issue number in the upstream repository. */
  issue?: string;
  /** Branch the PR targets; defaults to the upstream default branch. */
  base?: string;
  /** `owner:branch` for a fork, or `branch`; the branch must be the one checked out in `dir`. */
  head: string;
  title: string;
  body: string;
  /** The repo's PR template text; body lines copied from it are not a description. */
  template?: string;
  draft: boolean;
  allowScriptMismatch?: boolean;
}

export interface PrCreateOutput {
  prUrl: string;
  number: number;
  repo: string;
  base: string;
  head: string;
  draft: boolean;
  verdict: PreflightVerdict;
  checks: PreflightCheck[];
}

const HEAD_PATTERN = /^(?:[\w-]+:)?(.+)$/;

/** Check the staged PR, then open it with exactly the checked title, body and draft value. */
export async function runPrCreate(options: PrCreateOptions): Promise<PrCreateOutput> {
  assertAttended('create a pull request');
  const title = options.title.trim();
  if (title === '') throw new ValidationError('The PR title is empty');
  validateMessage(title);
  validateMessage(options.body);
  const headBranch = HEAD_PATTERN.exec(options.head)?.[1] ?? '';
  if (!BRANCH_NAME_PATTERN.test(headBranch)) throw new ValidationError(`Invalid head: ${options.head}`);
  const token = requireGitHubToken();

  const preflight = await runPreflightOnText(
    {
      dir: options.dir,
      issue: options.issue,
      base: options.base,
      fetch: false,
      local: false,
      draft: options.draft,
      allowScriptMismatch: options.allowScriptMismatch,
    },
    { prTitle: title, prBody: options.body, prTemplate: options.template ?? null },
  );
  if (preflight.verdict === 'fail') {
    const failed = preflight.checks.filter((c) => c.status === 'fail').map((c) => `${c.id}: ${c.summary}`);
    throw new ValidationError(`Preflight failed, no PR was created. Failed checks: ${failed.join('; ')}`);
  }
  // The checks ran on the checked-out branch; a PR from any other branch would not be what was checked.
  if (preflight.branch !== headBranch) {
    throw new ValidationError(
      `The head branch ${headBranch} is not the branch checked out in ${preflight.dir} (${preflight.branch ?? 'detached HEAD'}); no PR was created`,
    );
  }
  const { repo, base } = preflight;
  if (!repo || !base) throw new ValidationError('Could not resolve the target repository and base branch');

  const { data } = await getOctokit(token).pulls.create({
    ...splitRepo(repo),
    title,
    body: options.body,
    head: options.head,
    base,
    draft: options.draft,
  });
  return {
    repo,
    base,
    prUrl: data.html_url,
    number: data.number,
    head: options.head,
    draft: data.draft === true,
    verdict: preflight.verdict,
    checks: preflight.checks,
  };
}

/** Text mode: the new PR, then any check that warned. */
export function printPrCreate(data: PrCreateOutput): void {
  console.log(`${data.draft ? 'Draft PR' : 'PR'} #${data.number} created: ${data.prUrl}`);
  for (const check of data.checks) {
    if (check.status === 'warn') console.log(`  [warn] ${check.id}: ${check.summary}`);
  }
}
