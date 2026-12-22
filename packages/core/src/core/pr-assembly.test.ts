/**
 * Tests for pr-assembly.ts: dormancy clock, informational checklist, issue
 * links, and comments on an approved PR.
 */

import { describe, it, expect } from 'vitest';
import type { BranchCommit } from './commit-date.js';
import { assembleFetchedPR, type PRSignals, type AssemblyConfig, type BranchHistory } from './pr-assembly.js';
import { shouldSuggestClose } from './pr-attention.js';

const CONFIG: AssemblyConfig = { githubUsername: 'contributor', dormantThresholdDays: 30, approachingDormantDays: 25 };

function daysAgo(n: number): string {
  const date = new Date(Date.now() - n * 86_400_000);
  return date.toISOString();
}

function signals(overrides: Partial<PRSignals> = {}): PRSignals {
  return {
    prUrl: 'https://github.com/o/r/pull/7',
    owner: 'o',
    repo: 'r',
    number: 7,
    id: 7,
    title: 'Fix thing',
    body: '',
    createdAt: daysAgo(60),
    updatedAt: daysAgo(60),
    hasMergeConflict: false,
    comments: [],
    reviews: [],
    reviewComments: [],
    ciStatus: { status: 'passing', failingCheckNames: [], failingChecks: [] },
    ...overrides,
  };
}

/** A branch known only by its HEAD commit, authored by the contributor. */
const headOnly = (authorDate: string): BranchHistory => ({
  commits: [{ authorDate, authorLogin: 'contributor', isMerge: false }],
});

describe('assembleFetchedPR dormancy clock', () => {
  it("the contributor's own pings do not reset dormancy", async () => {
    const pr = await assembleFetchedPR(
      signals({
        // The pings bump updatedAt, which used to keep the PR "active" forever.
        updatedAt: daysAgo(1),
        comments: [
          { user: { login: 'maintainer' }, body: 'Will take a look', created_at: daysAgo(50) },
          { user: { login: 'contributor' }, body: 'Friendly ping', created_at: daysAgo(20) },
          { user: { login: 'contributor' }, body: 'Any update?', created_at: daysAgo(1) },
        ],
      }),
      CONFIG,
      undefined,
    );

    expect(pr.daysSinceActivity).toBeLessThanOrEqual(1);
    expect(pr.daysSinceMaintainerActivity).toBeGreaterThanOrEqual(49);
    expect(pr.stalenessTier).toBe('dormant');
    expect(pr.authorPingsSinceMaintainerActivity).toBe(2);
    expect(pr.status).toBe('waiting_on_maintainer');
    expect(shouldSuggestClose(pr)).toBe(true);
  });

  it('a maintainer comment keeps the PR active', async () => {
    const pr = await assembleFetchedPR(
      signals({
        updatedAt: daysAgo(3),
        comments: [
          { user: { login: 'contributor' }, body: 'Addressed', created_at: daysAgo(2) },
          { user: { login: 'maintainer' }, body: 'Thanks', created_at: daysAgo(3) },
        ],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.stalenessTier).toBe('active');
    expect(shouldSuggestClose(pr)).toBe(false);
  });

  it('counts a maintainer force-push and commit (activityEvents) as maintainer activity', async () => {
    // uutils/coreutils#13331 shape: no maintainer comments for months, but a
    // maintainer committed and later force-pushed to the PR branch.
    const pr = await assembleFetchedPR(
      signals({
        createdAt: daysAgo(120),
        updatedAt: daysAgo(1),
        comments: [{ user: { login: 'contributor' }, body: 'ping', created_at: daysAgo(1) }],
        activityEvents: [
          { login: 'maintainer', at: daysAgo(65) },
          { login: 'maintainer', type: 'User', at: daysAgo(4) },
        ],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.daysSinceMaintainerActivity).toBeLessThanOrEqual(4);
    expect(pr.stalenessTier).toBe('active');
  });

  it('measures from PR creation when nobody else has engaged', async () => {
    const pr = await assembleFetchedPR(signals({ createdAt: daysAgo(40), updatedAt: daysAgo(2) }), CONFIG, undefined);
    expect(pr.lastMaintainerActivityAt).toBe(pr.createdAt);
    expect(pr.stalenessTier).toBe('dormant');
  });
});

describe('assembleFetchedPR maintainer hints (#2171)', () => {
  it('reads a request past the 200 characters kept for display', async () => {
    const body = `${'Thanks, the approach looks right to me. '.repeat(8)}Please add tests for the retry path.`;
    const comments = [{ user: { login: 'maintainer' }, body, created_at: daysAgo(1) }];
    const pr = await assembleFetchedPR(signals({ comments }), CONFIG, undefined);
    expect(pr.maintainerActionHints).toEqual(['tests_requested']);
    expect(pr.lastMaintainerComment?.body).toBe(`${body.slice(0, 200)}...`);
  });
});

describe('assembleFetchedPR incomplete checklist', () => {
  it('keeps the PR waiting and shows the checklist as a note', async () => {
    const pr = await assembleFetchedPR(
      signals({ createdAt: daysAgo(2), updatedAt: daysAgo(2), body: '- [x] Tests added\n- [ ] Docs updated\n' }),
      CONFIG,
      undefined,
    );
    expect(pr.hasIncompleteChecklist).toBe(true);
    expect(pr.status).toBe('waiting_on_maintainer');
    expect(pr.actionReasons).toBeUndefined();
    expect(pr.displayDescription).toContain('(note: checklist 1/2)');
  });
});

describe('assembleFetchedPR issue link (#1863)', () => {
  it('parses the closing keyword in the body into issueUrl', async () => {
    const pr = await assembleFetchedPR(signals({ body: 'Fixes #12\n\nDetails.' }), CONFIG, undefined);
    expect(pr.issueUrl).toBe('https://github.com/o/r/issues/12');
  });

  it('leaves issueUrl undefined when the body has no closing keyword', async () => {
    const pr = await assembleFetchedPR(signals({ body: 'See #12 for context.' }), CONFIG, undefined);
    expect(pr.issueUrl).toBeUndefined();
  });

  it('collects every mention from title and body into mentionedIssueUrls, keyword or not', async () => {
    const pr = await assembleFetchedPR(
      signals({ title: 'Supersedes #9', body: 'See #12 for context. Fixes other/lib#3.' }),
      CONFIG,
      undefined,
    );
    expect(pr.mentionedIssueUrls).toEqual([
      'https://github.com/o/r/issues/9',
      'https://github.com/o/r/issues/12',
      'https://github.com/other/lib/issues/3',
    ]);
  });

  it('leaves mentionedIssueUrls empty when nothing is mentioned', async () => {
    const pr = await assembleFetchedPR(signals({ body: 'No links here.' }), CONFIG, undefined);
    expect(pr.mentionedIssueUrls).toEqual([]);
  });
});

function approvalBy(login: string, days: number, body = '') {
  return { body, user: { login }, state: 'APPROVED', submitted_at: daysAgo(days), id: days };
}

describe('assembleFetchedPR approved PR with a maintainer comment (#1920)', () => {
  const question = { user: { login: 'maintainer' }, body: 'Can you add a test for the empty case?' };
  const noChecks = { status: 'unknown' as const, failingCheckNames: [], failingChecks: [] };

  it('someone else approving before the question does not settle it', async () => {
    const pr = await assembleFetchedPR(
      signals({ reviews: [approvalBy('drive-by', 10)], comments: [{ ...question, created_at: daysAgo(5) }] }),
      CONFIG,
      undefined,
    );
    expect(pr.reviewDecision).toBe('approved');
    expect(pr.status).toBe('needs_addressing');
    expect(pr.actionReason).toBe('needs_response');
    expect(pr.actionReasons).toEqual(['needs_response']);
  });

  it('someone else approving before the question does not settle it when the PR has no CI checks', async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [approvalBy('drive-by', 10)],
        comments: [{ ...question, created_at: daysAgo(5) }],
        ciStatus: noChecks,
      }),
      CONFIG,
      undefined,
    );
    expect(pr.actionReason).toBe('needs_response');
  });

  it('someone else approving after the question does not settle it', async () => {
    const pr = await assembleFetchedPR(
      signals({ reviews: [approvalBy('drive-by', 10)], comments: [{ ...question, created_at: daysAgo(15) }] }),
      CONFIG,
      undefined,
    );
    expect(pr.reviewDecision).toBe('approved');
    expect(pr.actionReason).toBe('needs_response');
  });

  it('the commenter approving after their question settles it', async () => {
    const pr = await assembleFetchedPR(
      signals({ reviews: [approvalBy('maintainer', 10)], comments: [{ ...question, created_at: daysAgo(15) }] }),
      CONFIG,
      undefined,
    );
    expect(pr.hasUnrespondedComment).toBe(true);
    expect(pr.waitReason).toBe('pending_merge');
    expect(pr.actionReasons).toBeUndefined();
  });

  it('matches the commenter to their approval case-insensitively', async () => {
    const pr = await assembleFetchedPR(
      signals({ reviews: [approvalBy('Maintainer', 10)], comments: [{ ...question, created_at: daysAgo(15) }] }),
      CONFIG,
      undefined,
    );
    expect(pr.waitReason).toBe('pending_merge');
  });

  it("the approving review's own note stays pending_merge (#1507)", async () => {
    const note = 'Nice work. I will merge this after the release is cut.';
    const pr = await assembleFetchedPR(signals({ reviews: [approvalBy('maintainer', 10, note)] }), CONFIG, undefined);
    expect(pr.hasUnrespondedComment).toBe(true);
    expect(pr.waitReason).toBe('pending_merge');
  });

  it('the approver asking a separate question after approving needs a response', async () => {
    const pr = await assembleFetchedPR(
      signals({ reviews: [approvalBy('maintainer', 10)], comments: [{ ...question, created_at: daysAgo(5) }] }),
      CONFIG,
      undefined,
    );
    expect(pr.actionReason).toBe('needs_response');
  });

  it("the commenter's later approval does not settle it once that approval is dismissed", async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [
          approvalBy('drive-by', 20),
          approvalBy('maintainer', 10),
          { user: { login: 'maintainer' }, state: 'DISMISSED', body: '', submitted_at: daysAgo(9), id: 99 },
        ],
        comments: [{ ...question, created_at: daysAgo(15) }],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.reviewDecision).toBe('approved');
    expect(pr.actionReason).toBe('needs_response');
  });

  it("one commenter's approval does not settle another commenter's earlier question", async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [approvalBy('maintainer', 10)],
        comments: [
          { user: { login: 'other-maintainer' }, body: 'Does this handle Windows paths?', created_at: daysAgo(20) },
          { ...question, created_at: daysAgo(15) },
        ],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.lastMaintainerComment?.author).toBe('maintainer');
    expect(pr.actionReason).toBe('needs_response');
    expect(pr.actionReasons).toEqual(['needs_response']);
  });

  it('the commenter approving after two questions of their own settles both', async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [approvalBy('maintainer', 10)],
        comments: [
          { ...question, created_at: daysAgo(20) },
          { ...question, body: 'And one for the null case, if it is cheap.', created_at: daysAgo(15) },
        ],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.hasUnrespondedComment).toBe(true);
    expect(pr.waitReason).toBe('pending_merge');
  });

  it('a comment, then a changes request, then an approval, all by one reviewer, is settled', async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [
          { user: { login: 'maintainer' }, state: 'CHANGES_REQUESTED', body: '', submitted_at: daysAgo(15), id: 2 },
          approvalBy('maintainer', 10),
        ],
        comments: [{ ...question, created_at: daysAgo(20) }],
      }),
      CONFIG,
      headOnly(daysAgo(30)),
    );
    expect(pr.reviewDecision).toBe('approved');
    expect(pr.hasUnrespondedComment).toBe(true);
    expect(pr.waitReason).toBe('pending_merge');
  });

  it("an inline review-thread reply after the reviewer's approval needs a response", async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [
          approvalBy('maintainer', 10),
          { user: { login: 'maintainer' }, state: 'COMMENTED', body: '', submitted_at: daysAgo(5), id: 3 },
        ],
        reviewComments: [
          {
            id: 31,
            user: { login: 'maintainer' },
            body: 'This branch still looks unreachable to me.',
            created_at: daysAgo(5),
            pull_request_review_id: 3,
          },
        ],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.reviewDecision).toBe('approved');
    expect(pr.actionReason).toBe('needs_response');
  });

  it.each(['Thanks!', 'LGTM'])('a pure acknowledgment after the approval (%s) stays pending_merge', async (body) => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [approvalBy('drive-by', 10)],
        comments: [{ body, user: { login: 'maintainer' }, created_at: daysAgo(5) }],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.hasUnrespondedComment).toBe(false);
    expect(pr.waitReason).toBe('pending_merge');
  });

  it('a question after the approval that the author answered stays pending_merge', async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [approvalBy('drive-by', 10)],
        comments: [
          { ...question, created_at: daysAgo(5) },
          { user: { login: 'contributor' }, body: 'Added in the latest push.', created_at: daysAgo(4) },
        ],
      }),
      CONFIG,
      undefined,
    );
    expect(pr.waitReason).toBe('pending_merge');
  });

  it('a standing changes request still wins over another reviewer approving', async () => {
    const pr = await assembleFetchedPR(
      signals({
        reviews: [
          approvalBy('drive-by', 10),
          { user: { login: 'maintainer' }, state: 'CHANGES_REQUESTED', body: '', submitted_at: daysAgo(5), id: 2 },
        ],
      }),
      CONFIG,
      headOnly(daysAgo(20)),
    );
    expect(pr.reviewDecision).toBe('changes_requested');
    expect(pr.status).toBe('needs_addressing');
    expect(pr.actionReasons).toEqual(['needs_response', 'needs_changes']);
  });
});

/** A commit made (and committed) `days` ago; `rewrittenDays` moves only its committer date. */
function commit(sha: string, days: number, parentSha: string, overrides: Partial<BranchCommit> = {}): BranchCommit {
  return {
    sha,
    parentSha,
    isMerge: false,
    authorDate: daysAgo(days),
    committerDate: daysAgo(days),
    authorLogin: 'contributor',
    committerLogin: 'contributor',
    ...overrides,
  };
}

const MAINTAINER = { authorLogin: 'maintainer', committerLogin: 'maintainer' };
/** A commit by an author whose email is linked to no GitHub account, so it carries no login. */
const unlinked = (sha: string, days: number, parentSha: string, email: string) =>
  commit(sha, days, parentSha, { authorLogin: undefined, committerLogin: undefined, authorEmail: email });
const REVIEWED = commit('reviewed', 20, 'base');
const REVIEWED_PARENTS = new Map([['reviewed', 'base']]);
/** The reviewed commit after its author rewrote it 5 days ago, on `parentSha`. */
const rewritten = (parentSha: string) => commit('rewritten', 20, parentSha, { committerDate: daysAgo(5) });

function reviewOf(state: string, commitId = 'reviewed', days = 10) {
  return {
    state,
    id: days,
    user: { login: 'maintainer' },
    body: 'This misses the empty case.',
    submitted_at: daysAgo(days),
    commit_id: commitId,
  };
}

const afterReview = (history: BranchHistory) =>
  assembleFetchedPR(signals({ reviews: [reviewOf('CHANGES_REQUESTED')] }), CONFIG, history);

describe('assembleFetchedPR: which commits answer a change request (#2135)', () => {
  it('merging the base branch does not', async () => {
    const merge = commit('merge', 5, 'reviewed', { isMerge: true });
    const pr = await afterReview({ commits: [REVIEWED, merge] });
    expect(pr.status).toBe('needs_addressing');
    expect(pr.actionReasons).toEqual(['needs_response', 'needs_changes']);
    // HEAD is still what the PR records, so a status override clears on it (#1713).
    expect(pr.latestCommitDate).toBe(merge.committerDate);
  });

  it.each([
    ['branch update', commit('head', 4, 'fix', { ...MAINTAINER, isMerge: true })],
    ['own commit', commit('head', 4, 'fix', MAINTAINER)],
  ])("a fix still does under a maintainer's %s", async (_label, head) => {
    const pr = await afterReview({ commits: [REVIEWED, commit('fix', 5, 'reviewed'), head] });
    expect(pr.waitReason).toBe('changes_addressed');
  });

  it("a maintainer's own commit does not", async () => {
    const pr = await afterReview({ commits: [REVIEWED, commit('head', 5, 'reviewed', MAINTAINER)] });
    expect(pr.actionReasons).toContain('needs_changes');
  });

  it("a CI-fix bot's commit after a base merge does not", async () => {
    const bot = { authorLogin: 'pre-commit-ci[bot]', committerLogin: 'pre-commit-ci[bot]' };
    const merge = commit('merge', 6, 'reviewed', { isMerge: true });
    const pr = await afterReview({ commits: [REVIEWED, merge, commit('autofix', 5, 'merge', bot)] });
    expect(pr.actionReasons).toContain('needs_changes');
  });

  describe('a commit whose author email is linked to no GitHub account', () => {
    it("does not count when it is a stranger's, followed by the maintainer's branch update", async () => {
      const pr = await afterReview({
        commits: [
          REVIEWED,
          unlinked('stranger', 5, 'reviewed', 'someone@example.com'),
          commit('update', 4, 'stranger', { ...MAINTAINER, isMerge: true }),
        ],
      });
      expect(pr.actionReasons).toContain('needs_changes');
    });

    it("counts when its email is the contributor's, known from a commit with their login", async () => {
      const reviewed = { ...REVIEWED, authorEmail: 'me@example.com' };
      const pr = await afterReview({ commits: [reviewed, unlinked('fix', 5, 'reviewed', 'me@example.com')] });
      expect(pr.waitReason).toBe('changes_addressed');
    });

    it('counts when no commit on the branch has a login', async () => {
      const pr = await afterReview({
        commits: [unlinked('reviewed', 20, 'base', 'me@example.com'), unlinked('fix', 5, 'reviewed', 'me@example.com')],
      });
      expect(pr.waitReason).toBe('changes_addressed');
    });

    it("still counts under a maintainer's branch update, the only commit with a login", async () => {
      const pr = await afterReview({
        commits: [
          unlinked('reviewed', 20, 'base', 'me@example.com'),
          unlinked('fix', 5, 'reviewed', 'me@example.com'),
          commit('update', 4, 'fix', { ...MAINTAINER, isMerge: true }),
        ],
      });
      expect(pr.waitReason).toBe('changes_addressed');
    });

    it("does not count once a maintainer's own commit shows the branch has linked authors", async () => {
      const pr = await afterReview({
        commits: [
          unlinked('reviewed', 20, 'base', 'me@example.com'),
          unlinked('fix', 5, 'reviewed', 'me@example.com'),
          commit('nit', 4, 'fix', MAINTAINER),
        ],
      });
      expect(pr.actionReasons).toContain('needs_changes');
    });
  });

  it('a commit written before the review but committed after it, on top of the reviewed one, does', async () => {
    const late = commit('late', 15, 'other', { committerDate: daysAgo(5) });
    const pr = await afterReview({
      commits: [REVIEWED, commit('other', 12, 'reviewed'), late],
      reviewedParents: REVIEWED_PARENTS,
    });
    expect(pr.waitReason).toBe('changes_addressed');
  });
});

describe('assembleFetchedPR: a rebase does not answer a comment, an amend does (#2135)', () => {
  const pushedAt = daysAgo(5);
  const comment = { user: { login: 'maintainer' }, body: 'This misses the empty case.', created_at: daysAgo(10) };

  it.each([
    ['rebase', 'newbase', 'needs_addressing'],
    ['amend', 'base', 'waiting_on_maintainer'],
  ])('after a COMMENTED review: %s', async (_label, parentSha, status) => {
    const pr = await assembleFetchedPR(signals({ reviews: [reviewOf('COMMENTED')] }), CONFIG, {
      commits: [rewritten(parentSha)],
      reviewedParents: REVIEWED_PARENTS,
    });
    expect(pr.status).toBe(status);
  });

  it.each([
    ['rebase', 'newbase', 'needs_addressing'],
    ['amend', 'base', 'waiting_on_maintainer'],
  ])('after a plain comment, judged by the HEAD the force-push replaced: %s', async (_label, parentSha, status) => {
    const pr = await assembleFetchedPR(signals({ comments: [comment] }), CONFIG, {
      commits: [rewritten(parentSha)],
      reviewedParents: REVIEWED_PARENTS,
      forcePushes: [
        { at: daysAgo(12), beforeSha: 'older' },
        { at: pushedAt, beforeSha: 'reviewed' },
      ],
    });
    expect(pr.status).toBe(status);
  });

  it.each([
    ['only the force-push', [], 'needs_addressing'],
    ['a new commit too', [commit('fix', 4, 'rewritten')], 'waiting_on_maintainer'],
  ])('after a plain comment and a force-push that names no replaced HEAD (REST): %s', async (_label, more, status) => {
    const pr = await assembleFetchedPR(signals({ comments: [comment] }), CONFIG, {
      commits: [rewritten('newbase'), ...more],
      forcePushes: [{ at: pushedAt }],
    });
    expect(pr.status).toBe(status);
  });

  describe('when force-pushes older than the listed ones were not fetched', () => {
    it.each([
      ['no listed force-push', []],
      ['the oldest listed force-push after the comment', [{ at: daysAgo(3), beforeSha: 'rewritten-once' }]],
    ])('a rewrite is not taken as an answer: %s', async (_label, forcePushes) => {
      // The one that replaced the commented-on HEAD is among the missing, so the amend/rebase question is open.
      const pr = await assembleFetchedPR(signals({ comments: [comment] }), CONFIG, {
        forcePushes,
        commits: [rewritten('base')],
        reviewedParents: REVIEWED_PARENTS,
        hasOlderForcePushes: true,
      });
      expect(pr.status).toBe('needs_addressing');
    });

    it('a new commit still answers', async () => {
      const pr = await assembleFetchedPR(signals({ comments: [comment] }), CONFIG, {
        commits: [rewritten('newbase'), commit('fix', 4, 'rewritten')],
        forcePushes: [],
        hasOlderForcePushes: true,
      });
      expect(pr.status).toBe('waiting_on_maintainer');
    });

    it.each([
      ['rebase', 'newbase', 'needs_addressing'],
      ['amend', 'base', 'waiting_on_maintainer'],
    ])(
      'a listed force-push from before the comment means every later one is listed: %s',
      async (_l, parent, status) => {
        const pr = await assembleFetchedPR(signals({ comments: [comment] }), CONFIG, {
          commits: [rewritten(parent)],
          reviewedParents: REVIEWED_PARENTS,
          forcePushes: [
            { at: daysAgo(12), beforeSha: 'older' },
            { at: pushedAt, beforeSha: 'reviewed' },
          ],
          hasOlderForcePushes: true,
        });
        expect(pr.status).toBe(status);
      },
    );
  });

  it('a rebase followed by a new commit does', async () => {
    const pr = await assembleFetchedPR(signals({ reviews: [reviewOf('COMMENTED')] }), CONFIG, {
      commits: [rewritten('newbase'), commit('fix', 4, 'rewritten')],
      reviewedParents: REVIEWED_PARENTS,
    });
    expect(pr.waitReason).toBe('changes_addressed');
  });

  it('a later comment on the rebased branch does not make the rebase answer the change request', async () => {
    // Changes requested on `reviewed`, only rebased since, then a comment on the rebased commit.
    const pr = await assembleFetchedPR(
      signals({ reviews: [reviewOf('CHANGES_REQUESTED'), reviewOf('COMMENTED', 'rewritten', 3)] }),
      CONFIG,
      { commits: [rewritten('newbase')], reviewedParents: REVIEWED_PARENTS },
    );
    expect(pr.actionReasons).toEqual(['needs_response', 'needs_changes']);
  });
});

describe('assembleFetchedPR: an approval from someone without write access (#2192)', () => {
  const note = 'Tested this on my machine and it fixes the crash for me.';
  const visitor = { ...approvalBy('visitor', 10, note), author_can_push: false };

  it('leaves the PR waiting for a review, and its note needs no answer', async () => {
    const pr = await assembleFetchedPR(signals({ reviews: [visitor] }), CONFIG, undefined);
    expect(pr.reviewDecision).toBe('review_required');
    expect(pr.waitReason).toBe('pending_review');
    expect(pr.actionReasons).toBeUndefined();
  });

  it('counts once someone with write access approves too', async () => {
    const reviews = [visitor, { ...approvalBy('maintainer', 9), author_can_push: true }];
    const pr = await assembleFetchedPR(signals({ reviews }), CONFIG, undefined);
    expect(pr.waitReason).toBe('pending_merge');
  });
});

const failing = (name: string, conclusion: string) => ({
  status: 'failing' as const,
  failingCheckNames: [name],
  failingChecks: [{ name, conclusion }],
});

describe('assembleFetchedPR: a missing DCO sign-off (#2193)', () => {
  it('needs the contributor however long it has been failing', async () => {
    const pr = await assembleFetchedPR(signals({ ciStatus: failing('DCO', 'action_required') }), CONFIG, undefined);
    expect(pr.daysSinceActivity).toBeGreaterThan(5);
    expect(pr.status).toBe('needs_addressing');
    expect(pr.actionReason).toBe('failing_ci');
    expect(pr.displayLabel).toBe('[CI Failing]');
    expect(pr.displayDescription).toBe('1 check failed: DCO; sign off every commit (git commit -s)');
  });

  it('an ordinary old failure is still demoted', async () => {
    const pr = await assembleFetchedPR(signals({ ciStatus: failing('build', 'failure') }), CONFIG, undefined);
    expect(pr.waitReason).toBe('stale_ci_failure');
  });
});
