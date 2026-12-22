/**
 * Backfill the outcome ledger (#1824 step 2).
 *
 * Entries written before the ledger carried `openedAt`, `issueUrl`, `pick`
 * and `closeReason` have none of them, so the eval report (#1825) would have
 * no history to calibrate against. This fills what can still be recovered:
 *
 * - `openedAt` and `issueUrl` (GitHub's `closingIssuesReferences`) via
 *   batched GraphQL; each answered PR is stamped `backfilledAt` so later
 *   runs only query new entries.
 * - `firstMaintainerResponseAt` (earliest maintainer comment or review, by
 *   the dormancy clock's rule), which feeds each repo's `avgResponseDays`.
 *   Each lookup stamps `responseRule`; entries with an older or missing rule
 *   (never looked up, or recorded under the old any-non-author rule) are
 *   re-queried once and their value overwritten. When the first page has no
 *   maintainer response, later pages are fetched (up to RESPONSE_MAX_PAGES).
 * - `closeReason` for closed-unmerged entries, from who closed the PR and its
 *   last comments (core/close-reason.ts).
 * - `pick` for entries with no vet-time snapshot, from the curated issue list
 *   and its sibling archives: an entry whose status line links the PR carries
 *   the vet score as `**Tier (N/10)**`.
 *
 * Before any of that it adds the merged (#1924) and closed (#1925) PRs the
 * ledgers are missing: the daily run and the dashboard only fetch forward from
 * each ledger's newest entry, so a hole behind it stays until this command
 * walks the full history.
 *
 * Only missing fields are filled (addMergedPRs/addClosedPRs never overwrite),
 * so the command is safe to re-run; the weekly eval job runs it first.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Octokit } from '@octokit/rest';
import { classifyCloseReason, classifySelfClose, type CloseContext } from '../core/close-reason.js';
import { errorMessage, isRateLimitOrAuthError } from '../core/errors.js';
import {
  fetchClosedPRsSince,
  fetchMergedPRsSince,
  type LedgerFetchConfig,
  type PRsSinceResult,
} from '../core/github-stats.js';
import { getOctokit, requireGitHubToken, getStateManager, parseGitHubUrl } from '../core/index.js';
import { isGraphqlRateLimited } from '../core/pr-graphql.js';
import { getFirstMaintainerResponseAt, MAINTAINER_RESPONSE_RULE } from '../core/review-analysis.js';
import { maybeCheckpoint } from '../core/state.js';
import type { PickSnapshot, StoredClosedPR, StoredMergedPR } from '../core/types.js';
import { detectIssueListPath } from './locate-issue-list.js';
import { findListEntryUrlByPrUrl } from './merge-loop.js';
import { parseIssueList } from './parse-list.js';

const MODULE = 'ledger-backfill';
const BATCH_SIZE = 40;
/** The curated list keeps issues scored at least this (see /oss-search's score filter). */
const LIST_KEEP_SCORE = 6;

export interface LedgerBackfillOutput {
  /** Merged PRs GitHub lists that the ledger did not hold, added in this run (#1924). */
  mergedAdded: number;
  /** Closed-without-merge PRs GitHub lists that the ledger did not hold, added in this run (#1925). */
  closedAdded: number;
  /** Ledger PRs sent to GitHub because they had not been backfilled yet. */
  queried: number;
  /** Entries that gained each field in this run. */
  filled: { openedAt: number; issueUrl: number; closeReason: number; pick: number; firstMaintainerResponseAt: number };
  /** Curated-list files scanned for vet scores. */
  listFiles: string[];
  /** PRs GitHub returned nothing for this run; retried next run. */
  unresolved: number;
  /** Partial failures: failed batches, missing PRs by error type, unreadable list files. */
  warnings: string[];
  gistSyncWarning?: string;
}

interface Login {
  __typename?: string;
  login: string;
}

interface PRNode {
  createdAt?: string;
  author?: Login | null;
  closingIssuesReferences?: { nodes: Array<{ url: string } | null> };
  timelineItems?: { nodes: Array<{ actor?: Login | null } | null> };
  comments?: { nodes: Array<{ author?: Login | null; body: string } | null> };
  firstComments?: Page<{ author?: Login | null; authorAssociation?: string | null; createdAt: string }>;
  reviews?: Page<{ author?: Login | null; submittedAt?: string | null }>;
}

interface Page<T> {
  pageInfo?: { hasNextPage: boolean; endCursor?: string | null };
  nodes: Array<T | null>;
}

/** Comments and reviews fetched per page when looking for the first maintainer response. */
const RESPONSE_PAGE_SIZE = 10;
/**
 * Pages of each scanned before a PR is recorded as unanswered.
 * ponytail: a PR with 50+ non-maintainer comments and reviews before the
 * first maintainer reply reads as unanswered; raise this if that shows up.
 */
const RESPONSE_MAX_PAGES = 5;

const responseSelection = (isPaged: boolean) => `
  firstComments: comments(first: ${RESPONSE_PAGE_SIZE}${isPaged ? `, after: $c` : ''}) {
    pageInfo { hasNextPage endCursor } nodes { author { __typename login } authorAssociation createdAt } }
  reviews(first: ${RESPONSE_PAGE_SIZE}${isPaged ? `, after: $rc` : ''}) {
    pageInfo { hasNextPage endCursor } nodes { author { __typename login } submittedAt } }`;

const PR_FIELDS = `
  createdAt
  author { __typename login }
  closingIssuesReferences(first: 1) { nodes { url } }
  timelineItems(itemTypes: [CLOSED_EVENT], last: 1) { nodes { ... on ClosedEvent { actor { __typename login } } } }
  comments(last: 5) { nodes { author { __typename login } body } }${responseSelection(false)}`;

const MORE_RESPONSES_QUERY = `query($o: String!, $r: String!, $n: Int!, $c: String, $rc: String) {
  repository(owner: $o, name: $r) { pullRequest(number: $n) {${responseSelection(true)}} } }`;

/** GraphQL actor in the REST `user` shape; `type: 'Bot'` lets isBotAuthor drop bots without a `[bot]` suffix. */
const restUser = (a: Login | null | undefined) => (a ? { login: a.login, type: a.__typename } : null);

/** Earliest maintainer comment or review, by the same rule as live enrichment and the dormancy clock. */
function firstResponseAt(node: PRNode): string | undefined {
  const comments = (node.firstComments?.nodes ?? [])
    .filter((c) => c !== null)
    .map((c) => ({ user: restUser(c.author), author_association: c.authorAssociation, created_at: c.createdAt }));
  const reviews = (node.reviews?.nodes ?? [])
    .filter((r) => r !== null)
    .map((r) => ({ user: restUser(r.author), submitted_at: r.submittedAt }));
  return node.author?.login ? getFirstMaintainerResponseAt(comments, reviews, node.author.login) : undefined;
}

const hasMore = (node: PRNode) => !!(node.firstComments?.pageInfo?.hasNextPage || node.reviews?.pageInfo?.hasNextPage);

/** The next page of comments and reviews after the cursors `node` holds. */
async function fetchNextResponsePage(
  octokit: Octokit,
  ref: { owner: string; repo: string; number: number },
  node: PRNode,
): Promise<PRNode | null | undefined> {
  const data = await octokit.graphql<{ repository: { pullRequest: PRNode | null } | null }>(MORE_RESPONSES_QUERY, {
    o: ref.owner,
    r: ref.repo,
    n: ref.number,
    c: node.firstComments?.pageInfo?.endCursor ?? null,
    rc: node.reviews?.pageInfo?.endCursor ?? null,
  });
  return data.repository?.pullRequest;
}

/**
 * First maintainer response for `node`, fetching later comment/review pages
 * while none is found and more exist. Returns `isPending` when a page fetch
 * failed, so the entry is left for the next run instead of recorded as
 * unanswered. Rate-limit and auth errors rethrow.
 */
async function resolveFirstResponse(
  octokit: Octokit,
  url: string,
  node: PRNode,
  warnings: string[],
): Promise<{ at?: string; isPending: boolean }> {
  const ref = parseGitHubUrl(url);
  let at = firstResponseAt(node);
  for (let page = 1; !at && ref && page < RESPONSE_MAX_PAGES && hasMore(node); page++) {
    let more: PRNode | null | undefined;
    try {
      more = await fetchNextResponsePage(octokit, ref, node);
    } catch (err) {
      if (isRateLimitOrAuthError(err) || isGraphqlRateLimited(err)) throw err;
      warnings.push(`response lookup for ${url} failed: ${errorMessage(err)}`);
      return { isPending: true };
    }
    if (!more) return { isPending: true };
    // Earlier pages held no response, so only the new page matters. An
    // exhausted connection re-queried past its last cursor comes back empty.
    node.firstComments = more.firstComments;
    node.reviews = more.reviews;
    at = firstResponseAt(node);
  }
  return { at, isPending: false };
}

/** Record each fetched node's first response (URL -> at) in `responses`; pending lookups are left out. */
async function resolveResponses(
  octokit: Octokit,
  nodes: Map<string, PRNode> | null,
  responses: Map<string, string | undefined>,
  warnings: string[],
): Promise<void> {
  if (!nodes) return;
  for (const [url, node] of nodes) {
    const { at, isPending } = await resolveFirstResponse(octokit, url, node, warnings);
    if (!isPending) responses.set(url, at);
  }
}

/** Lookups in `responses` that found a response. */
function countFound(responses: Map<string, string | undefined>): number {
  let found = 0;
  for (const at of responses.values()) if (at) found++;
  return found;
}

/** True when the entry's first response was never computed under the current maintainer rule. */
const isResponseStale = (e: StoredMergedPR | StoredClosedPR) => e.responseRule !== MAINTAINER_RESPONSE_RULE;

type GraphqlError = { type?: string; path?: Array<string | number> };

/** One aliased GraphQL query for a batch of PR URLs. Fatal errors rethrow; null means the batch failed outright. */
async function fetchBatch(octokit: Octokit, urls: string[], warnings: string[]): Promise<Map<string, PRNode> | null> {
  const varDefs: string[] = [];
  const selections: string[] = [];
  const variables: Record<string, string | number> = {};
  urls.forEach((url, i) => {
    const ref = parseGitHubUrl(url);
    if (!ref) return;
    varDefs.push(`$o${i}: String!, $r${i}: String!, $n${i}: Int!`);
    Object.assign(variables, { [`o${i}`]: ref.owner, [`r${i}`]: ref.repo, [`n${i}`]: ref.number });
    selections.push(`p${i}: repository(owner: $o${i}, name: $r${i}) { pullRequest(number: $n${i}) {${PR_FIELDS}} }`);
  });
  if (selections.length === 0) return new Map();
  const query = `query ledgerBackfill(${varDefs.join(', ')}) {\n${selections.join('\n')}\n}`;

  type Response = Record<string, { pullRequest: PRNode | null } | null>;
  let data: Response;
  try {
    data = await octokit.graphql<Response>(query, variables);
  } catch (err) {
    if (isRateLimitOrAuthError(err) || isGraphqlRateLimited(err)) throw err;
    const partial = (err as { data?: Response }).data;
    if (!partial) {
      warnings.push(`batch of ${urls.length} PRs failed: ${errorMessage(err)}`);
      return null;
    }
    // Some aliases failed (repo deleted, made private, SSO-gated): count by type.
    const types = new Map<string, number>();
    for (const e of (err as { errors?: GraphqlError[] }).errors ?? []) {
      const type = e.type ?? 'ERROR';
      types.set(type, (types.get(type) ?? 0) + 1);
    }
    warnings.push(`PRs GitHub did not return: ${[...types].map(([t, n]) => `${t} x${n}`).join(', ') || 'unknown'}`);
    data = partial;
  }
  const out = new Map<string, PRNode>();
  urls.forEach((url, i) => {
    const node = data[`p${i}`]?.pullRequest;
    if (node) out.set(url, node);
  });
  return out;
}

/** The curated list plus sibling files sharing its name stem (`<stem>-archive-*.md`). */
function readListFiles(issueListPath: string, warnings: string[]): Array<{ file: string; content: string }> {
  const dir = path.dirname(issueListPath);
  const stem = path.basename(issueListPath, '.md');
  return fs
    .readdirSync(dir)
    .filter((f) => f.startsWith(stem) && f.endsWith('.md'))
    .sort()
    .flatMap((f) => {
      const file = path.join(dir, f);
      try {
        return [{ file, content: fs.readFileSync(file, 'utf8') }];
      } catch (err) {
        warnings.push(`skipped list file ${file}: ${errorMessage(err)}`);
        return [];
      }
    });
}

/** The list's vet score for the issue whose entry links `prUrl`, if any. */
function listPick(lists: Array<{ content: string }>, prUrl: string): PickSnapshot | undefined {
  for (const { content } of lists) {
    const issueUrl = findListEntryUrlByPrUrl(content, prUrl);
    // The entry line's first URL can be a PR when an entry tracks one directly.
    if (!issueUrl?.includes('/issues/')) continue;
    const parsed = parseIssueList(content);
    const item = [...parsed.available, ...parsed.completed, ...parsed.blocked].find(
      (i) => i.url === issueUrl && i.score !== undefined,
    );
    if (item?.score !== undefined) {
      const recommendation = item.score >= LIST_KEEP_SCORE ? 'approve' : 'skip';
      return { issueUrl, grade: item.score, recommendation, source: 'list' };
    }
  }
  return undefined;
}

function countFilled(entries: Array<StoredMergedPR | StoredClosedPR>) {
  return {
    openedAt: entries.filter((e) => e.openedAt).length,
    issueUrl: entries.filter((e) => e.issueUrl).length,
    closeReason: entries.filter((e) => 'closeReason' in e && e.closeReason).length,
    pick: entries.filter((e) => e.pick).length,
  };
}

/**
 * Every merged or closed PR GitHub lists for the user, with no result limit,
 * so holes anywhere in the ledger can be filled (#1924, #1925). Empty with a
 * warning when the walk fails: a partial history is never returned, because
 * storing a recent row without the rows before it would hide them from the
 * daily gap fetch. Rate-limit and auth errors rethrow.
 */
async function fetchHistory<T>(
  kind: 'merged' | 'closed',
  fetchSince: (
    octokit: Octokit,
    config: LedgerFetchConfig,
    watermark: undefined,
    max: number,
  ) => Promise<PRsSinceResult<T>>,
  octokit: Octokit,
  config: LedgerFetchConfig,
  warnings: string[],
): Promise<T[]> {
  let history: PRsSinceResult<T>;
  try {
    history = await fetchSince(octokit, config, undefined, Infinity);
  } catch (err) {
    if (isRateLimitOrAuthError(err)) throw err;
    warnings.push(`${kind} PR history fetch failed, no missing PRs were added: ${errorMessage(err)}`);
    return [];
  }
  if (history.truncated) warnings.push(`${kind} PR history could not be walked to the end; no missing PRs were added`);
  return history.prs;
}

/** `err` itself, so its status still classifies it, saying also that the rows kept so far did not reach the Gist. */
function withSyncWarning(err: unknown, warning: string | null): unknown {
  if (warning && err instanceof Error) err.message = `${err.message}. ${warning}`;
  return err;
}

export async function runLedgerBackfill(options: { issueListPath?: string } = {}): Promise<LedgerBackfillOutput> {
  const stateManager = getStateManager();
  const warnings: string[] = [];

  // Lists first: a bad path should fail before any GitHub work.
  if (options.issueListPath && !fs.existsSync(options.issueListPath)) {
    throw new Error(`Issue list not found: ${options.issueListPath}`);
  }
  const listPath = options.issueListPath ?? detectIssueListPath()?.path;
  if (!listPath) warnings.push('no curated issue list found; list vet scores were not imported');
  const lists = listPath ? readListFiles(listPath, warnings) : [];

  // 0. History: add the merged and closed PRs the ledgers are missing, so the
  // steps below enrich them in the same run.
  const octokit = getOctokit(requireGitHubToken());
  const { config } = stateManager.getState();
  // Merged rows are stored before the closed walk starts, so a rate limit on
  // that walk keeps them; storing them first also keeps a PR that has since
  // merged out of the closed ledger.
  const history = await fetchHistory('merged', fetchMergedPRsSince, octokit, config, warnings);
  // Each walk is long: without a reload, a write by another process in that
  // time fails the save and the walk is lost (#2159).
  stateManager.reloadIfChanged();
  const { added: mergedAdded } = stateManager.addMergedPRs(history);
  let closedHistory: StoredClosedPR[];
  try {
    closedHistory = await fetchHistory('closed', fetchClosedPRsSince, octokit, config, warnings);
  } catch (err) {
    // In Gist mode the merged rows are only in the cache so far, and the next bootstrap overwrites that.
    throw withSyncWarning(err, await maybeCheckpoint(stateManager, MODULE, () => stateManager.addMergedPRs(history)));
  }
  stateManager.reloadIfChanged();
  const { added: closedAdded } = stateManager.addClosedPRs(closedHistory);

  // 1. GitHub: openedAt, closing issue, close reason, first response, for
  // entries not yet backfilled, plus one-time re-fetches for fields added
  // later: selfCloseReason on self-closed entries, and firstMaintainerResponseAt
  // on entries not looked up under the current maintainer rule.
  const needsFetch = [
    ...stateManager.getMergedPRs().filter((e) => !e.backfilledAt || isResponseStale(e)),
    ...stateManager
      .getClosedPRs()
      .filter((e) => !e.backfilledAt || isResponseStale(e) || (e.closeReason === 'self-closed' && !e.selfCloseReason)),
  ].map((e) => e.url);
  const nodes = new Map<string, PRNode>();
  const responses = new Map<string, string | undefined>();
  let fatal: Error | undefined;
  if (needsFetch.length > 0) {
    let failedBatches = 0;
    for (let i = 0; i < needsFetch.length; i += BATCH_SIZE) {
      try {
        const batch = await fetchBatch(octokit, needsFetch.slice(i, i + BATCH_SIZE), warnings);
        if (!batch) failedBatches++;
        for (const [url, node] of batch ?? []) nodes.set(url, node);
        await resolveResponses(octokit, batch, responses, warnings);
      } catch (err) {
        // Rate limit or auth: keep what earlier batches got, persist it, then rethrow.
        fatal = err as Error;
        break;
      }
    }
    if (!fatal && failedBatches === Math.ceil(needsFetch.length / BATCH_SIZE)) {
      // Thrown after the checkpoint below, so the history rows added above are kept.
      fatal = new Error(`Every GitHub batch failed: ${warnings.join('; ')}`);
    }
  }

  // 2. Merge into fresh state: the GitHub phase can take a while, and upgrades
  // only fill missing fields, so re-applying them to reloaded state is safe.
  stateManager.reloadIfChanged();
  const before = countFilled([...stateManager.getMergedPRs(), ...stateManager.getClosedPRs()]);
  const snapshotFor = (issueUrl: string | undefined) =>
    issueUrl && stateManager.getPickSnapshots().some((p) => p.issueUrl.toLowerCase() === issueUrl.toLowerCase());
  const now = new Date().toISOString();

  const recovered = (entry: StoredMergedPR | StoredClosedPR) => {
    const node = nodes.get(entry.url);
    const fromList = entry.pick ? undefined : listPick(lists, entry.url);
    const issueUrl = node?.closingIssuesReferences?.nodes[0]?.url ?? entry.pick?.issueUrl ?? fromList?.issueUrl;
    // A vet-time snapshot (joined by addMergedPRs/addClosedPRs) beats the list
    // score, and a list score for a different issue than the PR closes is dropped.
    const pick = fromList && fromList.issueUrl === issueUrl && !snapshotFor(issueUrl) ? fromList : undefined;
    return {
      openedAt: node?.createdAt,
      issueUrl,
      pick,
      ...(node && { backfilledAt: now }),
    };
  };

  const applyLedger = (): void => {
    // Again, in case the reload above or a Gist conflict retry dropped them.
    stateManager.addMergedPRs(history);
    stateManager.addClosedPRs(closedHistory);
    // Read here, not before: rows read before a Gist conflict would bring back ones another machine removed (#2178).
    stateManager.addMergedPRs(
      stateManager.getMergedPRs().map((e) => ({ url: e.url, title: e.title, mergedAt: e.mergedAt, ...recovered(e) })),
    );
    stateManager.addClosedPRs(
      stateManager.getClosedPRs().map((e) => {
        const node = nodes.get(e.url);
        const closedEvent = node?.timelineItems?.nodes.at(-1);
        // No closed event in the answer: leave the reason unset rather than guess.
        const context: CloseContext | undefined = closedEvent
          ? {
              author: node?.author?.login,
              closer: closedEvent.actor?.login,
              closerIsBot: closedEvent.actor?.__typename === 'Bot',
              comments: (node?.comments?.nodes ?? []).flatMap((c) =>
                c ? [{ author: c.author?.login, isBot: c.author?.__typename === 'Bot', body: c.body }] : [],
              ),
            }
          : undefined;
        const closeReason = context && classifyCloseReason(context);
        const selfCloseReason =
          context && (e.closeReason ?? closeReason) === 'self-closed' ? classifySelfClose(context) : undefined;
        return { url: e.url, title: e.title, closedAt: e.closedAt, ...recovered(e), closeReason, selfCloseReason };
      }),
    );
    // Overwrite, not fill-missing: a value recorded under an older rule is replaced.
    for (const [url, at] of responses) stateManager.setLedgerResponse(url, at, MAINTAINER_RESPONSE_RULE);
  };
  stateManager.batch(applyLedger);

  const after = countFilled([...stateManager.getMergedPRs(), ...stateManager.getClosedPRs()]);
  const gistSyncWarning = await maybeCheckpoint(stateManager, MODULE, () => stateManager.batch(applyLedger));
  if (fatal) throw withSyncWarning(fatal, gistSyncWarning);
  return {
    mergedAdded,
    closedAdded,
    queried: needsFetch.length,
    filled: {
      openedAt: after.openedAt - before.openedAt,
      issueUrl: after.issueUrl - before.issueUrl,
      closeReason: after.closeReason - before.closeReason,
      pick: after.pick - before.pick,
      // Lookups that found a response (overwrites included), not a before/after delta.
      firstMaintainerResponseAt: countFound(responses),
    },
    listFiles: lists.map((l) => l.file),
    unresolved: needsFetch.length - nodes.size,
    warnings,
    ...(gistSyncWarning && { gistSyncWarning }),
  };
}
