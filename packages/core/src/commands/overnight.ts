/**
 * Overnight autonomous mode (#1574): "prepare and queue", never "act externally".
 *
 * `overnight` runs the same check as `daily`, then splits what it found into
 * work an implementation agent can prepare in an isolated worktree without any
 * external side effect (`prepare`) and items that need a human reply or
 * decision (`judgment`). It writes a dated morning report under
 * `~/.oss-autopilot/reports/` and records the run in state so `startup` can
 * surface its freshness.
 *
 * `overnight record` appends one prepared branch to the report and to state;
 * the plugin calls it after each agent finishes. `overnight schedule` renders
 * the launchd plist that runs the plugin command headlessly.
 *
 * Hard gate: nothing in this module pushes, posts, or merges. That gate is the
 * feature, not a limitation. The one deliberate exception, `overnight
 * push-prep` (#1698), lives in `overnight-push-prep.ts` and is never run by
 * the model: a scheduler runs it after the tick, and it only pushes to
 * `prep/*` on the user's own fork.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { errorMessage, getStateManager, maybeCheckpoint, parseGitHubUrl, requireGitHubToken } from '../core/index.js';
import { UNATTENDED_ENV, ValidationError } from '../core/errors.js';
import { warn } from '../core/logger.js';
import type { PRCheckFailure } from '../core/pr-monitor.js';
import { getReportsDir, resolveDataDir } from '../core/paths.js';
import { pruneRejectedCopies } from '../core/stale-data.js';
import type {
  ActionableIssueType,
  EngagementReason,
  IssueEngagement,
  OvernightImplementAttempt,
  OvernightPrepared,
  OvernightRecord,
} from '../core/types.js';
import { detectIssueListPath } from './locate-issue-list.js';
import { parseIssueList } from './parse-list.js';
import type { DailyOutput, DailyWarning, PendingLearnings } from '../formatters/json.js';
import type { AttentionSummary } from '../core/pr-attention.js';
import { executeDailyCheck } from './daily.js';
import { carryOver } from './overnight-carry.js';
import { isPreparerWorktree, worktreesRoot } from './overnight-git.js';
import {
  exportHandoff,
  handoffDir,
  isSamePreparation,
  pruneHandoffBundles,
  writeHandoffBundle,
} from './overnight-handoff.js';
import { OVERNIGHT_ALLOWED_TOOLS, OVERNIGHT_DISALLOWED_TOOLS, OVERNIGHT_GIT_ENV } from './overnight-tool-rules.js';

type OvernightBucket = 'prepare' | 'judgment';

/** One item in either bucket; which bucket is the array it lives in. */
export interface OvernightItem {
  /** PR or issue URL. */
  url: string;
  type: ActionableIssueType | 'issue_reply';
  label: string;
  /** One line of why it landed in its bucket, for the report. */
  reason: string;
}

export interface OvernightOutput {
  runAt: string;
  reportPath: string;
  prepare: OvernightItem[];
  judgment: OvernightItem[];
  attention: AttentionSummary;
  /** PRs the daily check could not fetch; each is absent from the buckets above. */
  failures: PRCheckFailure[];
  warnings: DailyWarning[];
  /** Branches kept from an earlier run: all of them on the same date, else those not pushed yet (#2177). */
  carriedPrepared: number;
  /**
   * The one curated-list issue to implement tonight (#1715): first item of
   * the list's Pursue tier whose repo has no open PR of yours and that no
   * earlier run has attempted. Null when the list is absent or exhausted.
   */
  implement: OvernightImplementItem | null;
  /** Set when the run could not be pushed to the Gist; the local cache has it. */
  gistSyncWarning?: string;
  /** Repos whose merged-PR learnings the overnight run should extract (#1696); absent when none. */
  pendingLearnings?: PendingLearnings;
}

const MODULE = 'overnight';

type ReportBody = Pick<
  OvernightOutput,
  'runAt' | 'prepare' | 'judgment' | 'attention' | 'failures' | 'warnings' | 'implement'
>;

/** Freshness block `startup` surfaces (#1574). */
export interface OvernightFreshness {
  runAt: string;
  reportPath: string;
  /** Whole hours since the run; absent when `runAt` does not parse (see `runAtInvalid`). */
  ageHours?: number;
  runAtInvalid?: true;
  prepareCount: number;
  judgmentCount: number;
  /** Branches on the record: prepared since the run, plus earlier ones still waiting to be pushed. */
  preparedCount: number;
  /** `local`: the file at `reportPath` is here. `gist`: only the published copy, read it with `overnight report`. */
  reportAvailable: ReportAvailability;
}

// ponytail: static table, not a classifier. Every ActionableIssueType is
// listed: the Record key type makes a new variant fail typecheck here.
const BUCKET_BY_TYPE: Record<ActionableIssueType, { bucket: OvernightBucket; reason: string }> = {
  ci_failing: { bucket: 'prepare', reason: 'CI is red: an agent can diagnose and prepare a fix branch' },
  merge_conflict: { bucket: 'prepare', reason: 'merge conflict: an agent can rebase in a worktree' },
  needs_changes: { bucket: 'prepare', reason: 'changes requested: an agent can prepare the requested edits' },
  // The gaps are PR-body checkboxes, and the only way to tick them is
  // `gh pr edit --body`, a write the unattended run must not make. Two
  // nights of preparers spent on these both ended blocked with a suggested
  // body edit for the morning, so that suggestion is now the judgment item.
  incomplete_checklist: {
    bucket: 'judgment',
    reason: 'checklist incomplete: the gaps are PR-body checkboxes, which only you can edit',
  },
  needs_response: { bucket: 'judgment', reason: 'a maintainer is waiting on your reply' },
};

/**
 * Languages whose test suites the headless allowlist can actually run: it
 * grants node, pnpm and npm and nothing else (OVERNIGHT_ALLOWED_TOOLS). A
 * preparer on a Rust or Python repo can diagnose but never reach "Verify", so
 * two nights of that ended blocked (#1697). Repos with a known primary
 * language outside this set go to judgment instead of burning a preparer;
 * a repo whose language is unknown (never scored) is given the benefit of
 * the doubt. GitHub's `language` names, case-insensitive.
 */
export const VERIFIABLE_LANGUAGES = ['javascript', 'typescript'];

/** Pure: null when the repo's suite can be run, else why not. */
export function toolchainSkipReason(language: string | null | undefined): string | null {
  if (!language) return null;
  return VERIFIABLE_LANGUAGES.includes(language.toLowerCase())
    ? null
    : `${language} repo: the headless run cannot execute its test suite (node/pnpm/npm only)`;
}

/** A curated-list issue picked for implementation (#1715). */
export interface OvernightImplementItem {
  url: string;
  repo: string;
  number: number;
  /** Why this one: the tier it came from and the list path. The title is left out: anyone can write it (#2173). */
  reason: string;
}

/** The tier name the curated list uses for issues John already vetted and wants done. */
export const IMPLEMENT_TIER = 'Pursue';

/**
 * Pure: the one list issue to implement tonight, or null. First Pursue item
 * (list order is the user's priority order) whose repo has no open PR of the
 * user's (one PR per repo at a time keeps maintainers' review load sane and
 * respects repos with a one-open-PR rule) and that no earlier run attempted.
 */
export function pickImplementCandidate(
  items: { url: string; repo: string; number: number; tier: string }[],
  openPRs: { repo: string }[],
  attempts: OvernightImplementAttempt[],
  listPath: string,
  languageOf: (repo: string) => string | null | undefined = () => {},
): OvernightImplementItem | null {
  const busyRepos = new Set(openPRs.map((p) => p.repo.toLowerCase()));
  const tried = new Set(attempts.map((a) => a.url));
  for (const it of items) {
    if (it.tier !== IMPLEMENT_TIER) continue;
    if (tried.has(it.url)) continue;
    if (busyRepos.has(it.repo.toLowerCase())) continue;
    if (toolchainSkipReason(languageOf(it.repo))) continue;
    return {
      url: it.url,
      repo: it.repo,
      number: it.number,
      reason: `${IMPLEMENT_TIER} tier of ${listPath}, no open PR of yours on ${it.repo}`,
    };
  }
  return null;
}

/**
 * The curated list's available items, or null when there is no readable list.
 * With no list configured, says so in `warnings` (#1933): a probed file is
 * never used here, so a machine that relied on one needs the path set.
 */
function loadListItems(
  warnings: DailyWarning[],
): { items: ReturnType<typeof parseIssueList>['available']; path: string } | null {
  const located = detectIssueListPath();
  if (!located) {
    warnings.push({
      phase: 'issue-list',
      operation: 'find curated issue list',
      message: 'no curated issue list configured on this machine; run setup --set issueListPath=<abs path>',
    });
    return null;
  }
  try {
    return { items: parseIssueList(fs.readFileSync(located.path, 'utf8')).available, path: located.path };
  } catch (err) {
    warn(MODULE, `Could not read the issue list at ${located.path}: ${errorMessage(err)}`);
    return null;
  }
}

/** How the user is tied to the issue, by engagement reason (#1862). */
const ENGAGEMENT_LABEL: Record<EngagementReason, string> = {
  claim: 'claimed',
  open_pr: 'have an open PR for',
  closed_pr: 'had a PR on',
  merged_pr: 'had a PR on',
};

/** Who replied, and whether the user is working on the issue (#1862) or only commented. */
function issueReplyReason(issue: {
  isFromMaintainer: boolean;
  lastResponseAuthor: string;
  engagement?: IssueEngagement;
}): string {
  const who = issue.isFromMaintainer ? 'a maintainer' : issue.lastResponseAuthor;
  const where = issue.engagement ? ENGAGEMENT_LABEL[issue.engagement.reason] : 'commented on';
  return `${who} replied on an issue you ${where}`;
}

/** Pure: split the daily check into prepare vs judgment items. */
export function bucketize(
  daily: Pick<DailyOutput, 'actionableIssues' | 'commentedIssues'>,
  languageOf: (repo: string) => string | null | undefined = () => {},
): {
  prepare: OvernightItem[];
  judgment: OvernightItem[];
} {
  const prepare: OvernightItem[] = [];
  const judgment: OvernightItem[] = [];

  for (const issue of daily.actionableIssues) {
    const rule = BUCKET_BY_TYPE[issue.type];
    // A CI fix needs the suite to run; a rebase or a requested edit can still
    // be prepared and verified by hand in the morning.
    const parsed = issue.type === 'ci_failing' ? parseGitHubUrl(issue.prUrl) : null;
    const noToolchain = parsed ? toolchainSkipReason(languageOf(`${parsed.owner}/${parsed.repo}`)) : null;
    (rule.bucket === 'prepare' && !noToolchain ? prepare : judgment).push({
      url: issue.prUrl,
      type: issue.type,
      label: issue.label,
      reason: noToolchain ? `${noToolchain}; rerun or fix it from a machine that can` : rule.reason,
    });
  }

  for (const c of daily.commentedIssues) {
    if (c.status !== 'new_response') continue;
    judgment.push({
      url: c.url,
      type: 'issue_reply',
      label: `[Issue reply] ${c.repo}#${c.number}`,
      reason: issueReplyReason(c),
    });
  }

  return { prepare, judgment };
}

const PREPARED_HEADING = '## Prepared branches (';

function pushNote({ pushedRef, compareUrl, pushProblem }: OvernightPrepared): string {
  if (pushedRef) {
    const compare = compareUrl ? `, compare ${compareUrl}` : '';
    return ` (pushed to \`${pushedRef}\`${compare})`;
  }
  return pushProblem ? ` (NOT pushed: ${pushProblem})` : '';
}

function preparedLine(p: OvernightPrepared): string {
  const where = p.worktree ? ` at ${p.worktree}` : '';
  const note = p.note ? `: ${p.note}` : '';
  return `- ${p.url} — branch \`${p.branch}\`${where}${pushNote(p)}${note}`;
}

/** Pure: recorded on an earlier local date than the run, so carried over. An unreadable date counts as this run's. */
function isEarlier(entry: OvernightPrepared, runAt: string): boolean {
  const [recorded, run] = [new Date(entry.recordedAt), new Date(runAt)];
  if (Number.isNaN(recorded.getTime()) || Number.isNaN(run.getTime())) return false;
  return reportDateFor(recorded).localeCompare(reportDateFor(run)) < 0;
}

/**
 * Pure: the "Prepared branches" section; `record` rewrites just this part.
 * Branches from earlier nights go under a level-three heading, so they stay
 * inside the section `replacePreparedSection` swaps.
 */
export function renderPreparedSection(prepared: OvernightPrepared[], runAt: string): string {
  const earlier = prepared.filter((p) => isEarlier(p, runAt));
  const current = prepared.filter((p) => !isEarlier(p, runAt));
  const lines = [`${PREPARED_HEADING}${current.length})`, ''];
  if (current.length === 0) lines.push('_None recorded yet._');
  lines.push(...current.map((p) => preparedLine(p)), '');
  if (earlier.length > 0) {
    lines.push(`### Earlier prepared branches (${earlier.length})`, '', ...earlier.map((p) => preparedLine(p)), '');
  }
  return lines.join('\n');
}

/**
 * Rewrite the "Prepared branches" section of the run's report from `prepared`
 * (state is the source of truth for the list, so the heading count stays
 * right). A report someone deleted is recreated with just this section
 * rather than failing the caller; `reportRecreated` says so.
 */
export function writePreparedSection(
  { reportPath, runAt }: Pick<OvernightRecord, 'reportPath' | 'runAt'>,
  prepared: OvernightPrepared[],
): { reportRecreated: boolean } {
  const reportExists = fs.existsSync(reportPath);
  if (!reportExists) warn(MODULE, `Report ${reportPath} is missing; recreating it with only the prepared section`);
  const reportBody = reportExists ? fs.readFileSync(reportPath, 'utf8') : '';
  const section = renderPreparedSection(prepared, runAt);
  fs.writeFileSync(reportPath, replacePreparedSection(reportBody, section), { mode: 0o600 });
  return { reportRecreated: !reportExists };
}

/** The sections `/oss-overnight` appends to the report file after the run wrote it (commands/oss-overnight.md). */
const APPENDED_HEADINGS = ['## Blocked', '## Learnings'];

/** Pure: one `## ` section of a report, heading included, up to the next one; null when absent. */
function sectionOf(report: string, heading: string): string | null {
  const lines = report.split('\n');
  const start = lines.indexOf(heading);
  if (start === -1) return null;
  const next = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  return lines
    .slice(start, next === -1 ? lines.length : next)
    .join('\n')
    .trimEnd();
}

/**
 * Pure: `report` plus the Blocked and Learnings sections of `earlier`, the
 * report a run on the same date wrote (#2177). The command appended them to
 * that file after its run, so the file this run writes would lose them.
 */
export function keepAppendedSections(report: string, earlier: string): string {
  const kept = APPENDED_HEADINGS.filter((heading) => sectionOf(report, heading) === null)
    .map((heading) => sectionOf(earlier, heading))
    .filter((section): section is string => section !== null);
  return kept.length === 0 ? report : `${report.trimEnd()}\n\n${kept.join('\n\n')}\n`;
}

/** Pure: the morning report. Prepared branches are appended by `record`. */
export function renderReport(out: ReportBody, prepared: OvernightPrepared[] = []): string {
  const lines: string[] = [];
  lines.push(
    `# Overnight report — ${reportDateFor(new Date(out.runAt))}`,
    '',
    `Run at ${out.runAt}. Nothing was pushed, posted, or merged.`,
    '',
    `Attention: ${out.attention.needsAttention} need attention, ${out.attention.stuckCI} stuck CI, ${out.attention.dormantFollowup} dormant, ${out.attention.waiting} waiting.`,
    '',
  );

  lines.push(renderPreparedSection(prepared, out.runAt), `## Implement tonight (${out.implement ? 1 : 0})`, '');
  if (out.implement)
    lines.push(`- ${out.implement.repo}#${out.implement.number} ${out.implement.url} — ${out.implement.reason}`);
  else
    lines.push('_No list issue queued: the Pursue tier is empty, exhausted, or every repo has an open PR of yours._');
  lines.push('', `## Queued for preparation (${out.prepare.length})`, '');
  if (out.prepare.length === 0) lines.push('_Nothing to prepare._');
  for (const i of out.prepare) lines.push(`- ${i.label} ${i.url} — ${i.reason}`);
  lines.push('', `## Needs your judgment (${out.judgment.length})`, '');
  if (out.judgment.length === 0) lines.push('_Nothing waiting on you._');
  for (const i of out.judgment) lines.push(`- ${i.label} ${i.url} — ${i.reason}`);
  lines.push('');

  if (out.failures.length > 0 || out.warnings.length > 0) {
    lines.push('## Check problems', '');
    for (const f of out.failures) lines.push(`- ${f.prUrl} could not be fetched (not bucketed): ${f.error}`);
    for (const w of out.warnings) lines.push(`- [${w.phase}] ${w.operation}: ${w.message}`);
    lines.push('');
  }

  return lines.join('\n');
}

/** Local calendar date: the job fires at a local hour, so the report is filed under the local day. */
export function reportDateFor(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function reportPathFor(d: Date): string {
  return path.join(getReportsDir(), `overnight-${reportDateFor(d)}.md`);
}

export async function runOvernight(): Promise<OvernightOutput> {
  const sm = getStateManager();
  const daily = await executeDailyCheck(requireGitHubToken());
  // The nightly sweep for rejected state copies past retention (#1956); never throws.
  pruneRejectedCopies(resolveDataDir());
  const now = new Date();
  const runAt = now.toISOString();
  const languageOf = (repo: string) => sm.getRepoScore(repo)?.language;
  const { prepare, judgment } = bucketize(daily, languageOf);
  const previous = sm.getLastOvernight();
  const warnings = [...daily.warnings];
  const list = loadListItems(warnings);
  const reportPath = reportPathFor(now);
  const dropDir = handoffDir();
  const { carried, notices, gone } = carryOver(previous, reportPath, dropDir);
  for (const message of notices)
    warnings.push({ phase: 'overnight-carry', operation: 'keep prepared branch', message });
  // Attempts survive across runs. Two kinds are dropped: those whose issue
  // left the list, so a re-added issue can be tried again, and a `prepared`
  // one whose branch is gone, so the issue is offered again (#2177).
  const isOnList = (url: string): boolean => !list || list.items.some((i) => i.url === url);
  const lost = new Set(gone.filter((g) => carried.every((c) => c.url !== g.url)).map((g) => g.url));
  const attempts = (previous?.implementAttempts ?? []).filter(
    (a) => isOnList(a.url) && !(a.outcome === 'prepared' && lost.has(a.url)),
  );
  const implement = list
    ? pickImplementCandidate(list.items, daily.digest.openPRs, attempts, list.path, languageOf)
    : null;
  const body: ReportBody = {
    runAt,
    prepare,
    judgment,
    implement,
    warnings,
    attention: daily.attention,
    failures: daily.failures,
  };
  // A file already there is an earlier run's of the same date (#2177).
  const earlier = fs.existsSync(reportPath) ? fs.readFileSync(reportPath, 'utf8') : '';
  fs.writeFileSync(reportPath, keepAppendedSections(renderReport(body, carried), earlier), { mode: 0o600 });

  // One step, also as the re-apply: a Gist refresh drops the staged report
  // together with the record (#2177). The record the refresh brings may hold
  // what another machine did since this one last synced, so that is kept.
  const apply = (): OvernightRecord => {
    const live = sm.getLastOvernight();
    const prepared = live ? adoptLiveChanges(carried, live.prepared, previous?.prepared ?? []) : carried;
    const record = {
      runAt,
      reportPath,
      prepareCount: prepare.length,
      judgmentCount: judgment.length,
      prepared,
      ...(notices.length > 0 && { carryNotices: notices }),
      ...(implement && { implementUrl: implement.url }),
      implementAttempts: [
        ...attempts,
        ...unseenAttempts(live?.implementAttempts ?? [], previous?.implementAttempts ?? []),
      ],
    };
    sm.setLastOvernight(record);
    writePreparedSection(record, prepared);
    publishReport(sm, reportPath);
    return record;
  };
  const record = apply();
  if (dropDir) {
    pruneHandoffBundles(dropDir, record.prepared);
    exportHandoff(dropDir, record);
  }
  // executeDailyCheck already checkpointed the Gist; this write came after it,
  // and in Gist mode setLastOvernight only reaches the local cache (#1629 class).
  const gistSyncWarning = await maybeCheckpoint(sm, MODULE, apply);

  return {
    ...body,
    reportPath,
    carriedPrepared: carried.length,
    ...(gistSyncWarning && { gistSyncWarning }),
    ...(daily.pendingLearnings && { pendingLearnings: daily.pendingLearnings }),
  };
}

/** The fields of the preparer agent's four-line report (agents/overnight-preparer.md). */
export interface PreparerReport {
  branch?: string;
  worktree?: string;
  status?: string;
  note?: string;
}

/**
 * Parse the preparer's `KEY: value` report. The agent that writes it has read
 * CI logs and review comments from other people's repos, so its text is
 * untrusted. The orchestrating command saves the report with the Write tool and
 * passes the path (`--from-report`); nothing from it is ever spliced into a
 * shell command line, where `$(...)` or backticks inside double quotes would run.
 * Unknown lines are ignored and the first occurrence of a key wins.
 */
export function parsePreparerReport(text: string): PreparerReport {
  const report: PreparerReport = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^(BRANCH|WORKTREE|STATUS|NOTE):(.*)$/.exec(line); // value is trimmed below
    if (!match) continue;
    const key = match[1].toLowerCase() as keyof PreparerReport;
    const value = match[2].trim();
    if (value && report[key] === undefined) report[key] = value;
  }
  return report;
}

function readPreparerReport(reportFile: string): PreparerReport {
  return parsePreparerReport(fs.readFileSync(reportFile, 'utf8'));
}

// Conservative on purpose: a preparer branch is `prep/...`-style. Anything
// outside this set in a name that came from an agent is a reason to stop.
const SAFE_BRANCH = /^(?!-)[\w./@+-]+$/;

/**
 * Why `worktree` cannot be recorded, without repeating the path; null when it
 * is an existing directory below the worktrees root (agents/overnight-preparer.md).
 */
function worktreeProblem(worktree: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(worktree);
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (code === 'ENOENT') return 'does not exist';
    return typeof code === 'string' ? `cannot be read (${code})` : 'cannot be read';
  }
  if (!stat.isDirectory()) return 'is not a directory';
  return isPreparerWorktree(worktree) ? null : `is not under ${worktreesRoot()}`;
}

/**
 * The record a change to `run` belongs on: the live one, unless a Gist refresh
 * put an older run's record in state. A newer run, from another machine, is
 * added to and never replaced: its branches are only there.
 */
export function currentRecord(sm: ReturnType<typeof getStateManager>, run: OvernightRecord): OvernightRecord {
  const live = sm.getLastOvernight();
  if (!live) return run;
  return live.runAt === run.runAt || Date.parse(live.runAt) > Date.parse(run.runAt) ? live : run;
}

/**
 * Pure: the entries of `older`, a record another machine left on this Gist,
 * that still wait for a push there: recorded in a worktree, not pushed, and
 * not in `run`. An entry without a worktree came through a handoff, and the
 * tick decides whether it is carried; one it dropped must not come back (#2177).
 */
export function unpushedElsewhere(older: OvernightRecord, run: OvernightRecord): OvernightPrepared[] {
  return older.prepared.filter(
    (p) => p.worktree && !p.pushedRef && run.prepared.every((r) => !isSamePreparation(r, p)),
  );
}

/** The push fields of `pushed` on `entry`, in place of a failed attempt of its own. */
function withPushOf(entry: OvernightPrepared, pushed: OvernightPrepared): OvernightPrepared {
  const { pushedRef, pushedAt, compareUrl } = pushed;
  const adopted = { ...entry, pushedRef, ...(pushedAt && { pushedAt }), ...(compareUrl && { compareUrl }) };
  delete adopted.pushProblem;
  return adopted;
}

/** Pure: the same recording of the same branch, so a branch recorded again (new commits) counts as another entry. */
function isSameRecording(a: OvernightPrepared, b: OvernightPrepared): boolean {
  return isSamePreparation(a, b) && a.recordedAt === b.recordedAt;
}

/**
 * Pure: `carried` with what the live record gained since `seen` was read
 * (#2177): the push of a carried entry, recorded by push-prep elsewhere; a
 * carried branch recorded again elsewhere, which replaces the carried copy;
 * and recordings `seen` did not have. Recordings `seen` had and `carried`
 * dropped stay dropped.
 */
export function adoptLiveChanges(
  carried: OvernightPrepared[],
  live: OvernightPrepared[],
  seen: OvernightPrepared[],
): OvernightPrepared[] {
  const kept = carried.map((c) => {
    const l = live.find((candidate) => isSamePreparation(candidate, c));
    if (!l) return c;
    if (l.recordedAt !== c.recordedAt) return l;
    return l.pushedRef && !c.pushedRef ? withPushOf(c, l) : c;
  });
  const isNew = (l: OvernightPrepared): boolean =>
    carried.every((c) => !isSamePreparation(c, l)) && seen.every((s) => !isSameRecording(s, l));
  return [...kept, ...live.filter((l) => isNew(l))];
}

/** Pure: the attempts of `live` that `seen` did not have: made on another machine since `seen` was read. */
function unseenAttempts(
  live: OvernightImplementAttempt[],
  seen: OvernightImplementAttempt[],
): OvernightImplementAttempt[] {
  return live.filter((a) => seen.every((s) => s.url !== a.url || s.attemptedAt !== a.attemptedAt));
}

/**
 * Pure: `theirs` with our copy of each entry both hold, plus the entries only
 * we have. A push recorded on either side beats the other side's failed try.
 */
export function mergePrepared(theirs: OvernightPrepared[], ours: OvernightPrepared[]): OvernightPrepared[] {
  const ourCopy = (t: OvernightPrepared): OvernightPrepared | undefined =>
    ours.find((o) => isSamePreparation(o, t) && o.recordedAt === t.recordedAt);
  const pick = (t: OvernightPrepared): OvernightPrepared => {
    const o = ourCopy(t);
    if (!o) return t;
    return t.pushedRef && !o.pushedRef ? t : o;
  };
  const isOnlyOurs = (o: OvernightPrepared): boolean => theirs.every((t) => !isSamePreparation(t, o));
  return [...theirs.map((t) => pick(t)), ...ours.filter((o) => isOnlyOurs(o))];
}

/** Publish the report of `run`, unless the record it would sit next to is a newer run's. */
export function publishRun(sm: ReturnType<typeof getStateManager>, run: OvernightRecord): void {
  if (sm.getLastOvernight()?.runAt === run.runAt) publishReport(sm, run.reportPath);
  else warn(MODULE, `A newer overnight run is on record; ${run.reportPath} stays on this machine`);
}

export interface OvernightImplementBlockedOptions {
  url: string;
  note?: string;
  /** Path to the saved preparer report; supplies `note` when it is not given. */
  fromReport?: string;
}

export interface OvernightImplementBlockedOutput {
  url: string;
  attemptCount: number;
  gistSyncWarning?: string;
}

/**
 * `overnight implement-blocked` (#1715): the preparer could not produce a
 * branch for tonight's list issue. Remember that so the next run picks the
 * next Pursue item instead of retrying this one every night; the note lands
 * in the report's Blocked section like any other blocked item.
 */
export async function runOvernightImplementBlocked(
  options: OvernightImplementBlockedOptions,
): Promise<OvernightImplementBlockedOutput> {
  const sm = getStateManager();
  const last = sm.getLastOvernight();
  if (!last) throw new Error('No overnight run recorded yet; run `overnight` first.');
  if (options.url !== last.implementUrl) {
    throw new ValidationError(`${options.url} is not tonight's implement item (${last.implementUrl ?? 'none queued'})`);
  }
  const note = options.note ?? (options.fromReport ? readPreparerReport(options.fromReport).note : undefined);
  const attempt = { url: options.url, attemptedAt: new Date().toISOString(), outcome: 'blocked' as const, note };
  // Reads the live record each time so a re-apply after a Gist refresh lands
  // on the refreshed copy, not on the `last` captured above; idempotent.
  const apply = (): OvernightRecord => {
    const base = currentRecord(sm, last);
    const attempts = base.implementAttempts ?? [];
    const record = attempts.some((a) => a.attemptedAt === attempt.attemptedAt)
      ? base
      : { ...base, implementAttempts: [...attempts, attempt] };
    sm.setLastOvernight(record);
    // Carries the Blocked line the command appended before calling this.
    publishRun(sm, last);
    return record;
  };
  const record = apply();
  const dropDir = handoffDir();
  if (dropDir) exportHandoff(dropDir, record);
  const gistSyncWarning = await maybeCheckpoint(sm, MODULE, apply);
  return {
    url: options.url,
    attemptCount: record.implementAttempts?.length ?? 0,
    ...(gistSyncWarning && { gistSyncWarning }),
  };
}

export interface OvernightPublishOptions {
  /** The `reportPath` that `overnight run` returned. */
  report: string;
  /** The `runAt` it returned: two machines with the same username file the same date under the same path. */
  runAt: string;
}

export interface OvernightPublishOutput {
  reportPath: string;
  gistSyncWarning?: string;
}

/**
 * `overnight publish` (#2177): the run's last step. The Blocked and Learnings
 * lines are appended to the local file, some of them after the last `record`,
 * so the Gist copy and the handoff copy are refreshed once more at the end.
 */
export async function runOvernightPublish(options: OvernightPublishOptions): Promise<OvernightPublishOutput> {
  const sm = getStateManager();
  const last = sm.getLastOvernight();
  // A run whose Gist push failed is not what a new process loads. Going on
  // would hand over, and publish, the night before, or another machine's run
  // of the same date.
  if (last?.reportPath !== options.report || last.runAt !== options.runAt) {
    const onRecord = last ? `${last.reportPath} run at ${last.runAt}` : 'none';
    throw new ValidationError(`${options.report} run at ${options.runAt} is not the run on record (${onRecord})`);
  }
  // publishReport only warns, and here publishing is the whole job.
  fs.accessSync(last.reportPath, fs.constants.R_OK);
  const apply = (): void => {
    sm.setLastOvernight(currentRecord(sm, last));
    publishRun(sm, last);
  };
  apply();
  const dropDir = handoffDir();
  if (dropDir) exportHandoff(dropDir, last);
  const gistSyncWarning = await maybeCheckpoint(sm, MODULE, apply);
  return { reportPath: last.reportPath, ...(gistSyncWarning && { gistSyncWarning }) };
}

export interface OvernightRecordOptions {
  url: string;
  /** Required unless `fromReport` supplies it. */
  branch?: string;
  worktree?: string;
  note?: string;
  /** Path to the saved preparer report; supplies branch, worktree and note when they are not given. */
  fromReport?: string;
}

export interface OvernightRecordOutput {
  reportPath: string;
  preparedCount: number;
  /** The report file was missing and has been recreated with only the prepared section. */
  reportRecreated?: true;
  gistSyncWarning?: string;
}

/** Append one prepared branch to state and to the report of the latest run. */
export async function runOvernightRecord(options: OvernightRecordOptions): Promise<OvernightRecordOutput> {
  const sm = getStateManager();
  const last = sm.getLastOvernight();
  if (!last) throw new Error('No overnight run recorded yet; run `overnight` first.');

  // The URL lands in the morning report and in commands built from it (#1933).
  const parsed = parseGitHubUrl(options.url);
  if (!parsed || options.url !== `https://github.com/${parsed.owner}/${parsed.repo}/${parsed.type}/${parsed.number}`) {
    throw new ValidationError(`Refusing to record an unusual URL: ${options.url}`);
  }

  const report = options.fromReport ? readPreparerReport(options.fromReport) : {};
  const branch = options.branch ?? report.branch;
  if (!branch) throw new ValidationError('No branch to record: pass --branch, or --from-report with a BRANCH: line.');
  if (!SAFE_BRANCH.test(branch)) throw new ValidationError(`Refusing to record an unusual branch name: ${branch}`);
  // The path is the preparer's text too: it goes into the report, into `git
  // -C` here and in push-prep, and into a warning the next night's unattended
  // agent reads when it is gone (#2177). Only a directory the preparer may
  // make is recorded, and the error leaves the text out.
  const worktree = options.worktree ?? report.worktree;
  const problem = worktree === undefined ? null : worktreeProblem(worktree);
  if (problem) throw new ValidationError(`Refusing to record an unusual worktree: it ${problem}`);

  const entry: OvernightPrepared = {
    branch,
    worktree,
    url: options.url,
    note: options.note ?? report.note,
    recordedAt: new Date().toISOString(),
  };
  // Split-user box: the pusher cannot read this worktree, so the branch
  // travels as a bundle. Written before state, so a branch that could not be
  // bundled is never recorded as prepared.
  const dropDir = handoffDir();
  if (dropDir) {
    if (!entry.worktree)
      throw new ValidationError('No worktree to bundle: pass --worktree, or a report with WORKTREE:.');
    writeHandoffBundle(dropDir, entry.worktree, entry);
  }
  // Reads the live record each time so a re-apply after a Gist refresh lands
  // on the refreshed copy, not on the `last` captured above; idempotent.
  const apply = (): OvernightRecord => {
    const base = currentRecord(sm, last);
    // Replaces an entry for the same branch: a preparer that reused an earlier
    // night's worktree has new commits on it, which still have to be pushed.
    const prepared = [...base.prepared.filter((p) => !isSamePreparation(p, entry)), entry];
    const attempts = base.implementAttempts ?? [];
    // Recording the branch for tonight's list issue is what marks the attempt
    // as prepared, so the next run moves on to the next Pursue item.
    const isNewAttempt = options.url === last.implementUrl && attempts.every((a) => a.attemptedAt !== entry.recordedAt);
    const implementAttempts = isNewAttempt
      ? [...attempts, { url: options.url, attemptedAt: entry.recordedAt, outcome: 'prepared' as const }]
      : base.implementAttempts;
    const record = { ...base, prepared, implementAttempts };
    sm.setLastOvernight(record);
    return record;
  };
  const record = apply();
  const { prepared } = record;

  const { reportRecreated } = writePreparedSection(record, prepared);
  publishRun(sm, last);
  if (dropDir) exportHandoff(dropDir, record);
  const gistSyncWarning = await maybeCheckpoint(sm, MODULE, () => {
    apply();
    publishRun(sm, last);
  });

  return {
    reportPath: last.reportPath,
    preparedCount: prepared.length,
    ...(reportRecreated && { reportRecreated: true as const }),
    ...(gistSyncWarning && { gistSyncWarning }),
  };
}

/** Pure: swap the "Prepared branches" section (up to the next `## `) for `section`. */
export function replacePreparedSection(report: string, section: string): string {
  const start = report.indexOf(PREPARED_HEADING);
  if (start === -1) return report.length === 0 ? section : `${report.trimEnd()}\n\n${section}`;
  const next = report.indexOf('\n## ', start + PREPARED_HEADING.length);
  return report.slice(0, start) + section + (next === -1 ? '' : report.slice(next));
}

/**
 * Stage the report file's current contents as the Gist's `overnight-report.md`
 * (#1698), so `/oss` on another machine can read what a headless box wrote.
 * Callers checkpoint right after. A report that cannot be read is a warning,
 * not a failure: the run itself succeeded.
 */
export function publishReport(sm: ReturnType<typeof getStateManager>, reportPath: string): void {
  if (!sm.isGistMode()) return;
  try {
    sm.setOvernightReportDocument(fs.readFileSync(reportPath, 'utf8'));
  } catch (err) {
    warn(MODULE, `Could not publish ${reportPath} to the Gist: ${errorMessage(err)}`);
  }
}

/** Where `overnight report` can read the morning report from. */
export type ReportAvailability = 'local' | 'gist' | 'none';

/**
 * The morning report's text and where it came from: the local file when it
 * exists (the machine that ran overnight), else the Gist copy (any other
 * machine in Gist mode), else nothing.
 */
export function readReport(
  sm: ReturnType<typeof getStateManager>,
  reportPath: string,
): { source: ReportAvailability; content: string | null } {
  if (fs.existsSync(reportPath)) return { source: 'local', content: fs.readFileSync(reportPath, 'utf8') };
  const gist = sm.getOvernightReportDocument();
  return gist ? { source: 'gist', content: gist } : { source: 'none', content: null };
}

export interface OvernightReportOutput {
  runAt: string;
  reportPath: string;
  source: ReportAvailability;
  content: string | null;
}

/** `overnight report`: print the latest morning report from wherever it is readable. */
export function runOvernightReport(): OvernightReportOutput {
  const sm = getStateManager();
  const last = sm.getLastOvernight();
  if (!last) throw new Error('No overnight run recorded yet; run `overnight` first.');
  return { runAt: last.runAt, reportPath: last.reportPath, ...readReport(sm, last.reportPath) };
}

/** Freshness for `startup` (#1574); undefined before the first overnight run. */
export function overnightFreshness(now: Date = new Date()): OvernightFreshness | undefined {
  const last = getStateManager().getLastOvernight();
  if (!last) return undefined;
  const ageMs = now.getTime() - Date.parse(last.runAt);
  const base = {
    runAt: last.runAt,
    reportPath: last.reportPath,
    prepareCount: last.prepareCount,
    judgmentCount: last.judgmentCount,
    preparedCount: last.prepared.length,
    reportAvailable: readReport(getStateManager(), last.reportPath).source,
  };
  // Never emit a non-finite number into the JSON contract (Infinity serialises as null).
  return Number.isNaN(ageMs)
    ? { ...base, runAtInvalid: true }
    : { ...base, ageHours: Math.max(0, Math.round(ageMs / 36e5)) };
}

export interface ScheduleOptions {
  /** Local hour (0-23) the job fires. */
  hour: number;
  /** Path to the `claude` binary; launchd does not inherit a shell PATH. */
  claudePath: string;
  install: boolean;
}

export const LAUNCHD_LABEL = 'com.oss-autopilot.overnight';

export {
  OVERNIGHT_ALLOWED_TOOLS,
  OVERNIGHT_DISALLOWED_TOOLS,
  OVERNIGHT_GIT_ENV,
  PUSH_DISABLED_URL,
} from './overnight-tool-rules.js';

function xmlEscape(s: string): string {
  return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/**
 * The flags that make the rule lists the only permissions in force. An empty
 * `--setting-sources` is what drops the user's own settings, and Claude Code
 * does not document the empty value: the run depends on behaviour that could
 * change. `--restricted` (managed settings and `--settings` only, file tools
 * confined to working directories) is the documented flag to evaluate instead.
 */
const PERMISSION_FLAGS = ['--permission-mode', 'dontAsk', '--setting-sources', ''];

function plistArg(value: string): string {
  return `    <string>${xmlEscape(value)}</string>`;
}

function plistEnvLine(key: string, value: string): string {
  return `    <key>${key}</key><string>${xmlEscape(value)}</string>`;
}

function gitEnvLines(): string[] {
  return Object.entries(OVERNIGHT_GIT_ENV).map(([key, value]) => plistEnvLine(key, value));
}

/**
 * Pure: whether an installed plist carries the rules and environment this
 * version renders. The lists are baked in when the plist is written, so a
 * schedule installed before an upgrade keeps the old ones (`doctor` warns).
 */
export function isScheduleCurrent(plist: string): boolean {
  const required = [
    PERMISSION_FLAGS.map((flag) => plistArg(flag)).join('\n'),
    plistArg(OVERNIGHT_ALLOWED_TOOLS),
    plistArg(OVERNIGHT_DISALLOWED_TOOLS),
    plistEnvLine(UNATTENDED_ENV, '1'),
    ...gitEnvLines(),
  ];
  return required.every((part) => plist.includes(part));
}

/**
 * The settings layer the scheduled job runs with instead of the user's own
 * (#1697). Permission allow rules union across settings layers, and a user
 * whose day-to-day settings allow bare `Bash` would otherwise void the
 * enumerated allowlist entirely: only the deny list would apply. So the job
 * drops user, project and local settings (`--setting-sources ""`) and gets
 * this file, which carries only what it needs from them: the plugin itself.
 */
export function renderOvernightSettings(): string {
  return `${JSON.stringify({ enabledPlugins: { 'oss-autopilot@oss-autopilot': true } }, null, 2)}\n`;
}

/** Pure: the launchd plist that runs `/oss-overnight` headlessly. */
export function renderLaunchdPlist(
  options: Pick<ScheduleOptions, 'hour' | 'claudePath'>,
  logPath: string,
  settingsPath: string,
): string {
  // Headless `-p` starts in manual permission mode, where any unapproved tool
  // call fails (nobody can answer). `dontAsk` + the enumerated allowlist above
  // is the documented unattended shape and the enforcement half of the gate,
  // and only holds with the user's own settings out of the picture (see
  // renderOvernightSettings).
  const args = [
    options.claudePath,
    '-p',
    '/oss-overnight',
    ...PERMISSION_FLAGS,
    '--settings',
    settingsPath,
    '--allowedTools',
    OVERNIGHT_ALLOWED_TOOLS,
    '--disallowedTools',
    OVERNIGHT_DISALLOWED_TOOLS,
    '--output-format',
    'text',
  ];
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    `  <key>Label</key><string>${LAUNCHD_LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map((a) => plistArg(a)),
    '  </array>',
    '  <key>StartCalendarInterval</key>',
    `  <dict><key>Hour</key><integer>${options.hour}</integer><key>Minute</key><integer>0</integer></dict>`,
    `  <key>StandardOutPath</key><string>${xmlEscape(logPath)}</string>`,
    `  <key>StandardErrorPath</key><string>${xmlEscape(logPath)}</string>`,
    '  <key>EnvironmentVariables</key>',
    // launchd inherits no shell PATH; include the dir of the node that ran
    // `schedule` so a version-manager node resolves for the CLI and tests.
    '  <dict>',
    `    <key>PATH</key><string>${xmlEscape(`${path.dirname(process.execPath)}:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin`)}</string>`,
    // The CLI's own GitHub-writing commands refuse while this is set (see
    // assertAttended): `Bash(node *)` has to stay allowed, so the gate is in code.
    plistEnvLine(UNATTENDED_ENV, '1'),
    ...gitEnvLines(),
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export interface ScheduleOutput {
  plist: string;
  plistPath: string;
  /** The settings layer the job runs with (see renderOvernightSettings); written with --install. */
  settingsPath: string;
  installed: boolean;
  /** The one command the user runs to (re)load the job. */
  loadCommand: string;
}

/**
 * launchd runs the plist with its own PATH, so a bare `claude` that resolves in
 * the user's shell would fail silently at 02:00 into the log. Resolve it now,
 * against this process's PATH, and embed the absolute path.
 */
export function resolveClaudePath(claudePath: string, envPath: string | undefined = process.env.PATH): string {
  const hint = 'pass --claude-path "$(command -v claude)"';
  if (path.isAbsolute(claudePath)) {
    if (!fs.existsSync(claudePath)) throw new ValidationError(`--claude-path ${claudePath} does not exist; ${hint}`);
    return claudePath;
  }
  for (const dir of (envPath ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, claudePath);
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not find "${claudePath}" on PATH; ${hint}`);
}

export function runOvernightSchedule(options: ScheduleOptions): ScheduleOutput {
  if (!Number.isInteger(options.hour) || options.hour < 0 || options.hour > 23) {
    throw new ValidationError(`--hour must be an integer 0-23, got ${options.hour}`);
  }
  const claudePath = resolveClaudePath(options.claudePath);
  const plistPath = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  const logPath = path.join(getReportsDir(), 'overnight-launchd.log');
  const settingsPath = path.join(getReportsDir(), 'overnight-settings.json');
  const plist = renderLaunchdPlist({ hour: options.hour, claudePath }, logPath, settingsPath);
  if (options.install) {
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, plist, { mode: 0o644 });
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, renderOvernightSettings(), { mode: 0o600 });
  }
  return {
    plist,
    plistPath,
    settingsPath,
    installed: options.install,
    loadCommand: `launchctl bootout gui/$(id -u) ${plistPath} 2>/dev/null; launchctl bootstrap gui/$(id -u) ${plistPath}`,
  };
}
