---
name: oss
description: "Daily OSS contribution check - uses CLI with --json for structured data"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Task, AskUserQuestion, mcp__plugin_oss-autopilot_*
---

# OSS Autopilot Daily Check

This command checks your open source PRs and provides a summary of what needs attention.

## Workflow Architecture

This command (`oss.md`) is the **core router** that orchestrates the entire flow. It delegates complex actions to external workflow files:

```
/oss (this file)
 │
 ├─ Startup ──► workflows/startup-and-build.md
 │   Build CLI, run startup command, parse output, error recovery
 │
 ├─ Summary ─── First-Run Welcome (if no PRs)
 │
 ├─ Action Menu ──► workflows/action-menu.md
 │   Display PRs, present menu, parse input ───┐
 │                                              │
 │   ┌─────────────────────────────────────────┘
 │   │
 │   ├─ "Work through all issues" ──► workflows/work-through-issues.md
 │   │   Parallel investigation → consolidated results → sequential execution
 │   │
 │   ├─ "Pick from your issue list" ──► workflows/work-through-issues.md
 │   │   Display curated list → vet → implement → draft-first workflow
 │   │
 │   ├─ Specific PR (via "Other") ──► workflows/work-through-issues.md
 │   │   Dispatch agents for selected PRs only
 │   │
 │   ├─ "Search for new issues" ──► /oss-search command
 │   │   Parallel multi-strategy search with vetting
 │   │
 │   ├─ "Review issue replies" ──► workflows/review-issue-replies.md
 │   │   Issue reply triage handler
 │   │
 │   ├─ "Follow up on dormant PRs" ──► workflows/dormant-pr-follow-up.md
 │   │   Surface waiting-on-maintainer PRs past the 7/14/30-day cadence and draft
 │   │   a polite follow-up as a draft file, posted only after the user approves it
 │   │
 │   ├─ "Post status update on linked issue" ──► workflows/closed-pr-status-update.md
 │   │   Own PR closed unmerged: draft what was found on the linked issue as
 │   │   a draft file, posted after approval; claim released if tracked
 │   │
 │   ├─ "Merged PRs with maintainer notes" ──► workflows/merged-pr-notes.md
 │   │   A maintainer thanked the user or changed what shipped at merge time:
 │   │   classify, draft one ack per thanks-only repo group or a reply naming
 │   │   the change, as draft files posted only after the user approves them
 │   │
 │   ├─ "Review follow-ups" ──► workflows/review-follow-ups.md
 │   │   A PR the user reviewed moved on: the author pushed or replied. Show the
 │   │   range since the review (or the commit list after a rebase), re-review
 │   │   via review-panel, answer questions as draft files posted after approval
 │   │
 │   ├─ "Thank contributors" ──► workflows/contributor-thanks.md
 │   │   Someone else's PR merged into one of the user's own repos and the user
 │   │   has not thanked them: draft a short thank-you naming what the PR did,
 │   │   as a draft file posted only after the user approves it
 │   │
 │   ├─ "Collect finished implementations" ──► workflows/draft-first-workflow.md
 │   │   A background implementation reported its branch ready: enter the
 │   │   review cycle at Step 3 in that worktree, then push + PR as usual
 │   │
 │   └─ "Done for now" ──► Session End (one refresh first; new maintainer
 │       comments return to the Action Menu once)
 │
 ├─ Pre-Commit Review (after any code changes) ──┐
 │   │                                             │
 │   ├─ New contribution? ──► workflows/draft-first-workflow.md
 │   │   Steps 1-10: pre-flight → commit → review → integration check →
 │   │   manual testing → human review → squash → push + create PR → compliance → list update
 │   │
 │   └─ Existing PR update? ──► workflows/pre-commit-review.md
 │       Gather diff → dispatch review agents → consolidate → commit/push → post comment
 │
 └─ Session End
```

| Workflow File | Purpose | When Invoked |
|---------------|---------|-------------|
| `workflows/startup-and-build.md` | CLI build, startup command, output parsing, error recovery | On entry (Startup phase) |
| `workflows/action-menu.md` | PR display, menu rendering, input parsing, informational questions | After Summary, after each action |
| `workflows/review-issue-replies.md` | Issue reply triage and dismiss handler | User selects "Review issue replies" |
| `workflows/dormant-pr-follow-up.md` | Drafts a polite follow-up for PRs waiting on maintainer (7/14/30-day cadence) | User selects "Follow up on dormant PRs" or invokes from action menu |
| `workflows/work-through-issues.md` | Orchestrate actionable PR resolution and issue list browsing | User selects "Work through all issues", "Pick from list", or specific PRs |
| `workflows/draft-first-workflow.md` | Full new contribution pipeline (10 steps) | After selecting an issue and implementing changes |
| `workflows/pre-commit-review.md` | Code review gate for existing PR updates | After Tier 2 code changes to an existing PR |
| `workflows/reference.md` | CLI command syntax, agent name reference, AskUserQuestion Validation Protocol | On demand when command syntax or validation rules are needed |
| `workflows/draft-files.md` | Draft files, the check before drafting a comment, and the one approval rule for posting | Before staging any text to post or store |

## Startup

Read `${CLAUDE_PLUGIN_ROOT}/workflows/startup-and-build.md` and follow the instructions. After startup completes, continue to **Summary** below.

---

## Summary

The CLI returns structured data with new fields for the action-first flow:

```json
{
  "success": true,
  "data": {
    "version": "<version>",
    "setupComplete": true,
    "daily": {
      "briefSummary": "16 Active PRs | 3 need attention | Dashboard opened in browser",
      "actionableIssues": [
        {
          "type": "ci_failing",
          "label": "[CI Failing]",
          "prUrl": "https://github.com/owner/repo/pull/123"
        }
      ],
      "actionMenu": {
        "items": [
          { "key": "address_all", "label": "Work through all 3 issues (Recommended)", "description": "Run maintenance in parallel, then address code changes one at a time" },
          { "key": "search", "label": "Search for new issues", "description": "Look for new contribution opportunities" },
          { "key": "done", "label": "Done for now", "description": "End session with summary" }
        ],
        "context": { "hasActionableIssues": true, "actionableCount": 3, "hasCapacity": true, "hasIssueResponses": false, "issueResponseCount": 0 }
      },
      "capacity": { "hasCapacity": true, ... },
      "digest": {
        "openPRs": [ { "url": "https://github.com/owner/repo/pull/123", "repo": "owner/repo", "number": 123, "title": "...", ... } ],
        "needsAddressingPRs": ["https://github.com/owner/repo/pull/456"],
        "waitingOnMaintainerPRs": ["https://github.com/owner/repo/pull/123"],
        ...
      }
    },
    "dashboardUrl": "http://127.0.0.1:3000",
    "issueList": { "path": "/home/me/notes/open-source/potential-issue-list.md", "source": "configured", "availableCount": 5, "completedCount": 3, "blockedCount": 0 }
  }
}
```

**Important: Compact JSON format (#287)**

The JSON output uses a deduplicated format to reduce payload size:
- Full PR objects live **only** in `digest.openPRs`.
- Category arrays (`needsAddressingPRs`, `waitingOnMaintainerPRs`) contain **PR URL strings**, not full objects. Look up full PR details via: `data.daily.digest.openPRs.find(pr => pr.url === url)`.
- `actionableIssues[].prUrl` is a URL string. Look up the full PR via: `data.daily.digest.openPRs.find(pr => pr.url === issue.prUrl)`.
- `repoGroups[].prUrls` are URL string arrays. Look up each PR from `digest.openPRs`.

**Display the `briefSummary` field with the version from `data.version`:**

```
data.daily.briefSummary + " | v" + data.version
```

Example output:
> 📊 16 Active PRs | 3 need attention | Interactive dashboard opened in browser | v0.42.6

If `data.dashboardUrl` is present, show it on a separate line so the user can re-open it:
```
Dashboard: data.dashboardUrl
```

If `data.staleData.oldWorktrees` or `data.staleData.rejected` is non-zero (#2049), add one line: `{oldWorktrees} long-idle overnight worktree(s) and {rejected} old rejected state copy(ies) may be removable; oss-autopilot cleanup lists what is (a dry run; --apply removes it).` Skip it when both are zero or `data.staleData` is absent.

Then run **Auto-extract learnings** (below), check for auto-detected welcome, first-run, or proceed to **Action Menu**.

---

### Auto-extract learnings (#1696)

**If `data.daily.pendingLearnings` is present**, the CLI found recently merged PRs whose review feedback has not been distilled into per-repo guidelines, and `autoExtractLearnings` is on. Start the extraction now, in the background, and keep going; never ask first. The extraction only **proposes**: guidelines are distilled from other people's PR comments and later read back by agents, so nothing is stored until the user has read the exact text and approved it (#1929). `workflows/extract-learnings.md` is the procedure; this section adds only what the background run needs.

**Which repos.** `pendingLearnings.proposals` has one entry per pending repo (#2041); use only entries whose `repo` matches `^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`, and use each entry's `proposalPath` as that repo's proposal path:

- `proposalAgeDays` is null: dispatch this repo;
- `proposalOnThisMachine` is true: a proposal is waiting for review at `proposalPath`. Do not extract again; count it among the proposals below;
- otherwise another machine holds a proposal for these PRs. Do not extract; show `{repo}: guideline proposal waiting for review on another machine ({proposalAgeDays} days old)` once and move on.

The CLI expires old proposals; never delete one to get a repo re-extracted. Never compute a path yourself, never list the directory to find work, never derive a repo or a path from a file name, and leave every other file there alone. A proposal for a repo that is not pending is never read.

If any repo is left to dispatch, print one line and dispatch per Steps 2 to 4 of the workflow with `run_in_background: true`:

```
Drafting guidelines from {prCount} merged PR(s) in {repos.join(", ")} in the background...
```

One agent, repos sequential: this respects the host's subagent cap and keeps the token cost bounded. Do not dispatch a second extraction agent while one is running.

When the agent's result arrives (it lands as a task notification while you are doing other things), handle the report as the workflow says: write each dispatched repo's proposal to its `proposalPath` and then run `node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" guidelines mark-proposed --repo <repo> --json` for it, so other machines do not extract it again, and run `node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" guidelines mark-extracted --repo <repo> --json` for each dispatched repo that reported `no signal`, and for no other repo. Then show a single line and continue whatever you were doing:

```
Proposed guidelines ready for review: {repos with a proposal} ({total PRs}).
```

At the next point where you would wait for the user anyway (never mid-task), review the proposals, including those waiting from an earlier run. With more than one, ask a single question first: "Review {N} guideline proposals now" / "Later". On "Later", leave the files alone; the next `/oss` run asks again without re-extracting. Otherwise take each repo through Steps 5 to 7 of the workflow. Do not store on the agent's word, and do not approve on the user's behalf.

A repo that reported `failed` keeps its PRs unstamped, so the next `/oss` run retries it; mention it in the same line ("owner/repo failed: <reason>; set autoExtractLearnings=false to stop retrying") and move on. If the agent crashed or returned no per-repo lines, print `Learnings: extraction returned no result for {repos}; retried next run`. Never block the action menu on extraction.

**If `data.daily.pendingLearnings` is absent**, there is nothing to extract (or `autoExtractLearnings` is `false`, in which case the action menu carries an `extract_learnings` item instead). A `merge-loop` warning with operation `auto-extract learnings` means Gist persistence is off; surface it like any other warning, once.

---

### Auto-Detected Welcome

If `data.autoDetected === true`, this is a zero-config first run. Show a welcome message before proceeding:

```
Welcome to OSS Autopilot! I detected your GitHub account and fetched your PRs automatically.

Run /setup-oss anytime to customize your preferences (languages, labels, PR limits, etc.).
```

Then continue to either **First-Run Welcome** (if 0 PRs) or **Action Menu** (if PRs exist).

---

### First-Run Welcome (Empty State)

If `data.daily.digest.summary.totalActivePRs === 0` AND setup is complete, this is likely the user's first run or they have no open PRs. Instead of showing an empty dashboard and action menu, show a welcome message:

```
Welcome to OSS Autopilot! You don't have any open PRs right now.

Let's get started — what would you like to do?
```

Use AskUserQuestion with these options:

| Option | Description |
|--------|-------------|
| "Search for issues to contribute to (Recommended)" | "Find open source issues matching your skills and interests" |
| "My PRs are missing" | "You have open PRs that are not shown here: check the username and the filters" |
| "Just exploring" | "Take a look around — run /oss again anytime" |

**Routing:**
- **Search for issues** → Invoke `/oss-search` directly (passing session state: `hasIssueList`, `availableCount`, `completedCount`, `issueListPath`). No intermediate hop.
- **My PRs are missing** → There is nothing to import: every run fetches the user's open PRs fresh from GitHub. Find out why some are left out:
  1. Read the username in use with `node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" config username --json` (the `value` field) and the signed-in account with `gh api user --jq '.login'`. If they differ (ignoring case), show both and ask which one is right. Only when the user picks the other one, save it with `node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" setup --set username=USERNAME --json`.
  2. Read `node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" config untrackedOrgs --json`. PRs to repos of those orgs are not tracked. If a missing PR is in one of them, offer to take that org off the list: `node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" setup --set untrackedOrgs="<the remaining orgs, comma-separated>" --json` (an empty value clears the list).
  3. Say what else is left out by design: PRs the user did not author, PRs to repos the user owns, PRs in private repos (the search covers public ones only), and shelved PRs (`data.daily.digest.shelvedPRs`), which do not count as active. `excludeRepos`, `excludeOrgs` and `minStars` never hide the user's own PRs.

  If a setting changed, re-run `startup --json` (`OSS_LOG_DIR="$HOME/.oss-autopilot/logs"; mkdir -p -m 700 "$OSS_LOG_DIR"; GITHUB_TOKEN=$(gh auth token 2>/dev/null || echo "$GITHUB_TOKEN") node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" startup --json 2>"$OSS_LOG_DIR/oss-startup-stderr.log"`) and parse the result from the top (same routing as the initial startup call). If a command fails, show the error and suggest checking `gh auth status`. If nothing changed, return to the options above.
- **Just exploring** → Show a brief tip: "Run `/oss` whenever you want to check on your contributions. It works best when you have a few open PRs to track." Then end.

**Skip this step** if `totalActivePRs > 0` — go directly to **Action Menu**.

---

## Action Menu

**If `data.daily.strategySummary` is present and non-null** (#1270), render a brief snapshot inline ahead of the action options. The cadence gate fires every 30 days OR after 5+ PRs merge since the last snapshot, whichever comes first; below the merge floor (`STRATEGY_MIN_PRS = 10`) the field is omitted.

Format:

```
## Strategy snapshot
- {profile.totalPRs} PRs tracked, {profile.mergedCount} merged ({Math.round(profile.mergeRate × 100)}% merge rate). Profile: {profile.style}.
- {capacity.dormantPRCount} dormant PR(s) across {capacity.dormantRepoCount} repo(s). {SUGGESTED_ACTION_PROSE}
- Top languages: {profile.primaryLanguages.join(', ')}. Top repos: {profile.favoriteRepos.join(', ')}.
- Pattern: {patterns.trajectoryDirection}.

For a deeper dive, ask the contribution-strategist agent.
```

`SUGGESTED_ACTION_PROSE` is a fixed mapping from `capacity.suggestedAction` — render exactly the matching string, do NOT paraphrase:

| `suggestedAction` | Prose |
|---|---|
| `'open_more'` | "Capacity to open more PRs." |
| `'follow_up_dormant'` | "Follow up on dormant PRs before opening more." |
| `'wait_on_maintainers'` | "Wait on maintainers; don't open new PRs yet." |
| `null` | omit the sentence (and the trailing period after `repo(s)`) |

If `recommendations.avoidPatterns` is non-empty, append a fifth bullet `- Watch for: {recommendations.avoidPatterns[0]}` — those strings come from `computeStrategy()` pre-formatted, render verbatim.

Then read `${CLAUDE_PLUGIN_ROOT}/workflows/action-menu.md` and follow the instructions to display PRs and present the action menu. After the user selects an action, continue to **Execute** below.

---

## Execute

### Action Tiers

| Tier | Scope | Examples | Agent Behavior |
|------|-------|----------|---------------|
| **Tier 1** — Routine Maintenance | Non-destructive, no code logic changes | Rebase, clone, fetch upstream | Execute directly (with user consent). Report result. |
| **Tier 2** — Code Changes | Changes code or posts public content | CI fixes, conflict resolution, review responses, missing files | Investigate and recommend. All writes require explicit user approval. |

**After Tier 2 code changes, ALWAYS proceed to Pre-Commit Review before committing or pushing.**

**Claim a PR before Tier 2 work on it (#1852).** When this session starts Tier 2 work on a PR (drafting a response, fixing CI, resolving a conflict, adding a missing file), record it first so a concurrent session on this or another machine sees "handled in session {sessionName}" instead of duplicating the work:

```bash
node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" work claim "{prUrl}" --kind pr --session "{sessionName}" --json
```

`outcome` is `claimed`, `renewed` (this session already held it) or `took-over` (another session's claim was replaced: only after the user picked "Take it over here" in the Action Menu, which adds `--takeover`; without the flag the command fails with "already claimed ... session X", so ask and re-run or leave it). `synced: false` means the claim is on this machine only (Gist push failed or Gist persistence degraded): say "claimed locally only; another machine may start the same work" and let the user decide whether to proceed. Release it when the PR's action completes (`work release "{prUrl}" --json`); Session End releases whatever is left. A failed claim command is not a blocker: say so once and continue.

### Phase Routing Table

When the user selects an action from the menu above, **read the relevant workflow file** using the Read tool:

| User Action | Workflow File | Entry Point |
|-------------|---------------|-------------|
| "Work through all issues" | `${CLAUDE_PLUGIN_ROOT}/workflows/work-through-issues.md` | "Handle Work Through All Issues" |
| "Pick from your issue list" | `${CLAUDE_PLUGIN_ROOT}/workflows/work-through-issues.md` | "Handle Pick Issue From List" |
| Specific PR selection (via "Other") | `${CLAUDE_PLUGIN_ROOT}/workflows/work-through-issues.md` | "Handle Specific PR Selection" |
| "Review issue replies" | `${CLAUDE_PLUGIN_ROOT}/workflows/review-issue-replies.md` | "Handle Review Issue Replies" |
| "Follow up on stuck-CI / dormant PRs" (`follow_up`) | `${CLAUDE_PLUGIN_ROOT}/workflows/dormant-pr-follow-up.md` | "Trigger" |
| "Extract learnings from recently merged PRs" (`extract_learnings`, only when `autoExtractLearnings` is `false`) | `${CLAUDE_PLUGIN_ROOT}/workflows/extract-learnings.md` | "Steps" |
| "Post status update on linked issue" (`closed_pr_status`) | `${CLAUDE_PLUGIN_ROOT}/workflows/closed-pr-status-update.md` | "Steps" |
| "Merged PRs with maintainer notes" (`merged_pr_notes`) | `${CLAUDE_PLUGIN_ROOT}/workflows/merged-pr-notes.md` | "Steps" |
| "Review follow-ups" (`review_follow_ups`) | `${CLAUDE_PLUGIN_ROOT}/workflows/review-follow-ups.md` | "Steps" |
| "Thank contributors" (`thank_contributors`) | `${CLAUDE_PLUGIN_ROOT}/workflows/contributor-thanks.md` | "Steps" |
| "Collect finished implementations" (`collect_implementations`) | `${CLAUDE_PLUGIN_ROOT}/workflows/draft-first-workflow.md` | "Collecting a Finished Implementation" (enters at Step 3) |
| "Search for new issues" | Handled in core (below) | "Handle Find New Issues" |
| "Done for now" | Handled in core (below) | "Session End" |

**After completing any workflow**, return here for "After Each Action" and "Session End" logic.

**If a workflow file fails to load** (Read tool returns error): Tell the user which file could not be loaded and the error. Suggest reinstalling the plugin (`/plugin install oss-autopilot@oss-autopilot`). Do NOT attempt to reconstruct the workflow from memory.

For CLI command syntax and agent names, read: `${CLAUDE_PLUGIN_ROOT}/workflows/reference.md`

### Handle "Find New Issues"

The full search workflow is in the `/oss-search` command. Tell the user:
> "Starting issue search — this uses the `/oss-search` workflow."

Then invoke `/oss-search`, passing session state (`hasIssueList`, `availableCount`, `completedCount`, `issueListPath`).

When the user selects any issue found through search and starts implementing, set `isNewContribution = true` and `issueContext = { title, url, description }`. This activates the draft-first workflow (see **Pre-Commit Review** below).

### After Each Action

**Dispatching an implementation is an action (#1856).** When `work-through-issues.md` Step 6 dispatches an implementation to a worktree or a remote worker, it records a `work claim` and returns here in the same turn; do not wait for the run. Treat it as a Tier 2 action with no refresh needed, and return to the **Action Menu**, whose header shows the run. A run that finishes while the session is elsewhere surfaces through the menu's `work list` refresh as "Collect finished implementations".

**A push to a PR starts a background CI watch (#1907).** Right after `pr-create` opens a PR (ready or draft) or any push to a PR branch (a fix, a Tier 1 rebase, also when an agent did the push), start one watch on that PR with the Bash tool's `run_in_background: true`, so its exit is the event:

```bash
gh pr checks <n> --repo <owner/repo> --watch --interval 60
```

Keep `--interval 60` or longer: the default 3 s interval can exhaust the REST quota. Do not wait for it: finish the current step and return to the **Action Menu** in the same turn, and never end a turn on "waiting for CI". When the watch exits, report one line: all checks green, or the names of the failing checks; on failure, offer the CI fix flow for that PR from whatever menu state the session is in. "Ready means CI green" still holds for claiming a PR is done: until its watch reports green, call the PR "open, CI running", never ready or done. Only interactive sessions start watches: headless and overnight runs never push.

**No checks yet (#2146).** Right after a push, the watch can exit at once with `no checks reported on the '<branch>' branch`: the checks have not registered yet, or a first-time contributor's workflows wait for a maintainer to approve them. That is neither green nor failing. Start the watch once more after 60 seconds (`sleep 60; gh pr checks <n> --repo <owner/repo> --watch --interval 60`, again in the background). If it says so again, report "no CI yet; the workflows may need a maintainer's approval", call the PR "open, CI not started", and do not offer the CI fix flow.

1. **If ANY Tier 1 actions were taken** (rebases, force pushes), regardless of whether Tier 2 actions also occurred:
   - Re-run the daily check to refresh state
   - Return to **Action Menu** with updated action choices
2. **If ONLY Tier 2 actions were taken** (comment responses, code fixes, missing file additions) with no Tier 1 actions in this round:
   - Skip the daily re-run — the existing data is still valid, unless the last digest's `generatedAt` is more than 60 minutes before now (`date -u`): then re-run it so maintainer comments that landed mid-session surface (#1852)
   - Remove completed items from the current action list
   - When skipping, inform the user: "Skipping full refresh — showing locally updated action list."
   - Return to **Action Menu** with current action choices
   - **Exception:** If any completed action involved merge conflict resolution (issue type `merge_conflict` from the actionableIssues list), treat the entire batch as Tier 1 and re-run the daily check
3. If `hasIssueList`, re-read the list file to get updated available/completed counts
4. Continue until user selects "Done for now"

---

## Pre-Commit Review

**Trigger:** After ANY Tier 2 code changes are made (code modified but not yet committed/pushed). This includes CI fixes, conflict resolution, addressing review feedback, adding missing files, or any other code modification.

This is a quality gate that catches issues before they reach the maintainer.

### Routing

**Check `isNewContribution`** (set in Execute when the user selects an issue and starts implementing):

- **If `isNewContribution === true`:** The feature branch MUST have been created from the upstream default branch per the Branch Setup Protocol in `${CLAUDE_PLUGIN_ROOT}/workflows/work-through-issues.md` Step 6. If no feature branch exists yet (e.g., the user started coding on the default branch), create one before proceeding. Read `${CLAUDE_PLUGIN_ROOT}/workflows/draft-first-workflow.md` and follow the Draft-First Path. This covers Steps 1 (pre-flight) → 2 (commit) → 3 (review cycle) → 4 (integration check) → 5 (manual testing) → 6 (human review) → 7 (squash) → 8 (push + create PR) → 9 (compliance) → 10 (list updates).
- **If `isNewContribution === false` (or not set):** Read `${CLAUDE_PLUGIN_ROOT}/workflows/pre-commit-review.md` and follow the Standard Path for existing PR updates.

---

## Session End

When user selects "Done for now":

0. **Release this session's PR claims (#1852).** Run:

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" work release --session "{sessionName}" --kind pr --json
   ```

   Only `pr` claims: an implementation this session dispatched keeps its claim so another session (or the next run here) can collect it. If the command fails, say so and continue; the claims expire on their own (12 h).

   **Stranded local runs (#1856).** Then run `work list --json` and, for each `implementation` claim with `status: "running"`, a `worktree` and this session's `sessionName`, check the worktree (the agent may have finished without running `work finish`, died, or still be running: background agents end with this session):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" pr-preflight --local --dir "{claim.worktree}" --json
   ```

   `--local` makes no GitHub call. Read the `ahead` field of its output: the number of commits the worktree's branch has on top of the upstream default branch ("commits listed" below means `ahead` is 1 or more; "no commits" means 0). Its `checks` are not acted on here, so the exit code does not matter (exit 1 with `success: true` is a `fail` verdict and the fields are valid). `success: false` means it did not run (the worktree is gone) and `ahead` of `null` means no base branch was found: in both cases say so and ask as in the "No commits" case, never release on your own.

   - Commits listed and the agent's report said the branch is ready (its `work finish` did not record, e.g. it returned a `null` claim) → run `work finish "{claim.url}" --session "{sessionName}" --json` so it is offered as "Collect finished implementations" next time.
   - Commits listed otherwise (the agent is still running, so this session's end stops it, or it stopped without reporting the branch ready) → the run is partial. Do not mark it finished (`finished` means the agent declared the branch ready). Leave the claim `running` and record it in the summary as `agent stopped, may be incomplete`; the next session's "Collecting a Finished Implementation" entry offers it as a `running` claim with commits from another session and says so when collecting. The claim keeps its running TTL (24 h by default), so say when it expires.
   - No commits (or the worktree is gone) → ask: "Release the claim (drop the run)" / "Leave it running" (keep the claim; note it in the summary so the user knows a run is still open). Never release a claim held by another session here.

   Finally, list every implementation still `running` or `finished` in the summary below so the user knows what is still in flight, and every PR whose background CI watch has not exited (the watch stops with the session, so the user checks it with `gh pr checks <n> --repo <owner/repo>`).

1. **Refresh once before closing (#1852).** Skip this step if it already ran this session (a second "Done for now" always closes), or if the last digest's `generatedAt` is less than 5 minutes before now (`date -u`). Otherwise re-run the daily check and list the PRs in `openPRs` whose `lastMaintainerComment.createdAt` is newer than the `generatedAt` of the previous digest shown to the user. (any non-bot commenter other than the user, so label them "new comments", not "maintainer comments"). If there are any, show them and return to the **Action Menu**; the user can handle them (via "Other: #N" when a PR has no menu item) or pick "Done for now" again to close.
2. Print the summary:

```markdown
## Session Complete

Today's session:
- Checked X PRs
- Rebased Y PRs
- Capacity: [hasCapacity ? "Ready for new work" : "X critical issues remaining"]
- [List any actions taken: "Rebased 4 PRs", "Posted response to repo#123"]
- [Still in flight, if any: "1 implementation running: owner/repo#N (worktree /path); collect it with /oss", or "owner/repo#N: agent stopped, may be incomplete (3 commits in /path); offered for collection until {expiresAt}"]
- [CI still running, if any: "owner/repo#N: CI watch still running (14 min); check with `gh pr checks N --repo owner/repo`"]

Your PRs are tracked. Run /oss anytime to check again.
```

---

## Rules

### Human-in-the-Loop
1. **Tier 1 (maintenance)**: a local rebase is allowed after the user selects "Work through all issues". Pushing it is a force-push under the user's identity: it runs only under the "Rebase Push Protocol" in `workflows/reference.md`, when the PR has no active review and the user approved pushing that PR's branch by name (one question may cover several PRs). "Work through all issues" approves the rebases, not the pushes. Same rule in `agents/pr-health-checker.md` and `workflows/work-through-issues.md` (#2161)
2. **Tier 2 (code/comments)**: NEVER push code or post comments without explicit per-action approval
3. **Agents report results** for Tier 1, **investigate and recommend** for Tier 2
4. When working through actionable issues (see `workflows/work-through-issues.md` Phase C), present Tier 2 items one at a time for sequential approval and execution

### Workflow Control (CRITICAL)
5. **After workflow actions, always ask what's next** - after completing a workflow action (addressing a PR, running maintenance, searching for issues), prompt the user for the next step. **Exception:** If the user asked a simple informational question (e.g., "show me a link to issue #1", "what's the status of PR #5"), respond with text only — no AskUserQuestion. See "Handling Informational Questions" in `workflows/action-menu.md`.
6. **Drive the conversation** - Claude controls the flow, user responds to prompts
7. **Session ends ONLY when user selects "Done for now"** - never assume user is finished
8. **ALWAYS include "Done for now"** in every AskUserQuestion (when one is used — see rule 14 for the informational exception)
9. **Draft-first workflow is mandatory** — complete all draft-first workflow steps (Steps 1–7 in `draft-first-workflow.md`) in order before reaching Step 8 (Push + Create PR). The `pr-create` call belongs exclusively in Step 8. Never push or create a PR before all review gates pass.

### UX Guidelines
10. Keep responses professional and concise
11. **NEVER add AI attribution** to commits, comments, or PRs — no `Co-Authored-By` trailers, no "Generated with Claude Code", no robot emoji, no mentions of AI assistance
12. **Display information before prompting** - show all PRs as text FIRST, then ask for action
13. **Parse "Other" input flexibly** - accept PR numbers, URLs, repo refs like "ink#861"
14. **Don't prompt after informational responses** - see "Handling Informational Questions" in `workflows/action-menu.md` for details

### Failure Protocol
15. **When a task or approach fails, STOP and report back to the user.** Do not silently switch to a fallback strategy, skip the failed step, or improvise a workaround. Explain what failed, why it failed, and what the options are — then let the user decide how to proceed. This applies to tool failures, automation failures, file operations, CI issues, agent failures, or any other task that does not succeed as intended. **Exception:** Fallbacks that are explicitly documented in the workflow or agent instructions (e.g., gh CLI fallback when the TypeScript CLI fails) are permitted, but ONLY if the user is informed before the fallback executes. Undocumented or improvised fallbacks are never permitted.

### Issue List Continuity
16. **After completing a PR from the issue list**, always offer to: (a) update the issue list to mark the item as done, (b) return to the remaining items on the list, or (c) find new issues. Never end the flow without offering to continue through the issue list. If the issue list file cannot be read or written, report the error and file path to the user — do NOT attempt to reconstruct the list from memory or other sources. Then offer: (a) specify a new path, (b) switch to search-based discovery, or (c) done for now.
17. **Context retention** — when working through the issue list, track which items have been addressed this session and which remain. Use this to avoid re-presenting completed items and to provide accurate remaining counts.

### Parallel Execution
18. **Group PRs by repository** - one agent per repo, not per PR, to avoid branch checkout conflicts
19. **Parallel execution** - when addressing multiple repos, launch ALL agents in a SINGLE message, then present consolidated results table

### Input Validation
20. **Validate every AskUserQuestion response** per the "AskUserQuestion Validation Protocol" in `workflows/reference.md`.
