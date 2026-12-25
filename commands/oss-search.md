---
name: oss-search
description: "Search for new open source issues to contribute to — delegates to oss-scout"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Task, AskUserQuestion, mcp__plugin_oss-autopilot_*
---

# OSS Issue Search

This command searches for new open source issues to contribute to by delegating to the `@oss-scout/core` package (via the CLI's `search` command, or `features` for bigger work in repos the user already contributed to, #2147). With `--full`, scout runs every phase in one search (merged-PR repos + open-PR repos → orgs → starred → broad → maintained; without it, one phase per search in rotation) with built-in rate-limit budgeting, skip-list dedup, spam filtering, and vetting — there is no reason for this skill to duplicate any of that logic (#929).

> **Input validation:** See "AskUserQuestion Validation Protocol" in `workflows/reference.md`.

## Session State

**Initialize on entry** (reset each time):
- `searchRoundScores`: number[] = [] (average vetting score per search round)

**Inherited from `/oss` session** (if invoked from there):
- `hasIssueList`, `availableCount`, `completedCount`, `issueListPath` — curated issue list info

## Pre-Search: Issue List Check

**If `hasIssueList` is true and `availableCount > 0`**, present a preamble before searching:

Use AskUserQuestion:
- "Review from your curated list ({availableCount} available)" — "Pick from pre-vetted issues you've already researched"
- "Search GitHub" — "Find new issues via oss-scout"
- "Both — list first, then search" — "Review your list, then search for more"
- "Done for now"

Route based on choice:
- "Review from list" → this command requires `/oss` context. Tell the user: "Returning to `/oss` to browse your issue list." End this command; the parent `/oss` session handles "Pick Issue From List".
- "Search GitHub" → continue with **Run Search** below
- "Both" → show list first (return to `/oss` for "Pick Issue From List"), then continue with **Run Search**
- "Done for now" → end this command. If invoked from `/oss`, return to the parent session. If standalone, exit.

## Run Search

### Pre-Search: Ensure the CLI bundle is current

Marketplace installs ship `cli.bundle.cjs` prebuilt and the helper below is a no-op there. In a source checkout (`claude --plugin-dir .`) the bundle is gitignored and can be stale or missing, and this command runs the bundle directly, so run the canonical helper before any bundle invocation:

```bash
CLI_BUILD_RC=0
OSS_LOG_DIR="$HOME/.oss-autopilot/logs"; mkdir -p -m 700 "$OSS_LOG_DIR"
"${CLAUDE_PLUGIN_ROOT}/scripts/build-cli-if-stale.sh" "${CLAUDE_PLUGIN_ROOT}" >"$OSS_LOG_DIR/oss-search-cli-build.log" 2>&1 || CLI_BUILD_RC=$?
if [ "$CLI_BUILD_RC" = "2" ]; then
  echo "CLI_BUILD_FAILED"; tail -5 "$OSS_LOG_DIR/oss-search-cli-build.log"
fi
```

If the output contains `CLI_BUILD_FAILED` (helper exit code 2), the bundle is missing or stale and could not be rebuilt — **stop** and show the build error, whose `BUILD_FAILED:` line states the fix (reinstall the plugin for a marketplace install; `cd "${CLAUDE_PLUGIN_ROOT}" && pnpm install --frozen-lockfile --ignore-scripts && pnpm --filter @oss-autopilot/core run bundle` for a source checkout). Do NOT run the search against a stale bundle. Exit codes 0 (current) and 1 (rebuilt) are both fine — proceed.

### Pick the Search Kind (#2147)

Two searches exist. The second finds larger work in repos where the user's PRs already merged; repeat work in known repos merges far more often than work in new ones, so these are the better leads, and nothing used to offer it. Use AskUserQuestion:

- "New issues across GitHub (Recommended)" — "Every discovery strategy in one search: merged-PR repos, preferred orgs, starred, broad, maintained"
- "Bigger work in repos you know" — "Feature-scoped issues in repos with 3+ merged PRs, split into quick wins and bigger bets (`features`)"
- "Done for now"

"New issues across GitHub" → **Dispatch Scout Search**. "Bigger work in repos you know" → **Dispatch Features Search**. Both continue at **Present Results**.

### Dispatch Scout Search

Run the CLI search command — one call replaces the old 3-strategy orchestration. Scout handles rate-limit budgeting, skip-list integration, exclude-list filtering, spam detection, and deduplication internally:

```
Task(general-purpose, "Run the CLI search command and return the raw JSON output verbatim:
  ```bash
  GITHUB_TOKEN=$(gh auth token) node \"${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs\" search 25 --full --json
  ```")
```

**Parsing the response:**

1. Check the JSON `success` field. If `success: false`, display the `error` field and offer retry/done.

1a. **Skip-list health (#1528):** If `data.skipListUnavailable` is `true`, the configured skip file could not be loaded (missing or unreadable at its resolved path), so scout searched with an EMPTY skip list and previously-skipped issues may reappear in these results. Warn the user prominently before presenting candidates:
   > ⚠️ Skip list could not be loaded — already-skipped issues may reappear. Check `skippedIssuesPath` (a relative path resolves against the current directory) or run `/oss` from the directory that contains your skip file. See stderr for the exact resolved path.
1b. **Already in progress (#1856):** issues under a live implementation claim (kind `implementation` in the `work list` output) are fed to scout as skipped, so they never appear here; `vet` on such a URL returns `skip` with the session named. Nothing to do unless the user asks why an issue is missing.

2. If `success: true`, each entry in `data.candidates` has this shape:
   ```
   {
     issue: { repo, repoUrl, number, title, url, labels },
     recommendation: "approve" | "skip" | "needs_review",
     viabilityScore: number,
     grade: { score: number /* 1-10 */, reason: string },
     searchPriority: "merged_pr" | "preferred_org" | "starred" | "normal",
     reasonsToApprove: string[],
     reasonsToSkip: string[],
     repoScore?: { score, mergedPRCount, closedWithoutMergeCount, isResponsive, lastMergedAt? },
     linkedPR?: { number, state, url, updatedAt?, isStalled },
     boostScore?: number,        // strategy-biased ranking (#1244)
     boostReasons?: string[],    // human-readable "why surfaced" lines
     diversitySlot?: boolean,    // filled a diversity slot outside the usual stack
     policy?: { aiPolicy, reviewedByUser, ... }  // the repo's stored contribution policy (#1953)
   }
   ```
3. Normalize to `{ repo, number, title, url, labels, source, metadata }` where `source` is derived from `searchPriority`:
   - `merged_pr` → `"established-repo"` (user has merged or open PRs in this repo)
   - `preferred_org` → `"preferred-org-repo"` (repo belongs to a configured preferred org)
   - `starred` → `"starred-repo"` (user starred this repo)
   - `normal` → `"trending-repo"` (discovered via broad/maintained phases)

   Present `diversitySlot: true` candidates normally inside their group with a short "(diversity pick — outside your usual languages/repos)" annotation; the standard skip-file threshold applies during tiering. The counterweight operates at selection time, so no special scoring treatment is needed here.

   When a candidate's `policy.aiPolicy` is `"banned"`, a ban on AI-assisted contributions was read from the repo's docs and nobody has reviewed it (confirmed bans are left out of `search`). Say so next to the candidate; `vet` recommends `skip` for it.

**If `data.candidates` is empty:**
> "No matching issues found. Scout's search returned zero candidates — the skip list, exclude list, or filters may be too narrow."

From the `search --json` output, add `data.noResultsMessage` or `data.rateLimitWarning` when present: it names any search phase that failed. A retry starts from the next rotation position, not the same one. When no phase completed (each one failed, for example with a timeout, or none had anything to search) and scout does not blame rate limits, the search returns `success: false` instead and a retry covers the same slice. With or without candidates, `data.seenRecordError` (#2200) means the surfaced issues and the rotation cursor could not be saved (another process wrote state at that moment, or the disk is full): the candidates are complete, the next search may show the same issues again; mention it in one line and do not re-run the search for it.

Use AskUserQuestion: "Retry" / "Done for now".

### Dispatch Features Search

```
Task(general-purpose, "Run the CLI features command and return the raw JSON output verbatim:
  ```bash
  GITHUB_TOKEN=$(gh auth token) node \"${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs\" features 10 --json
  ```")
```

Check `success` as in step 1 above. `data.quickWins` and `data.biggerBets` hold candidates in the same shape as `search` (step 2 above) plus `horizon: "quick-win" | "bigger-bet"`; `data.anchorRepos` lists the repos that qualified. When both buckets are empty, `data.message` says why (no anchor repos yet, or no open feature work in them): show it and offer "New issues across GitHub" / "Done for now". Otherwise normalize the candidates as in step 3, present them under **Present Results** as two groups, "### Quick wins" and "### Bigger bets", each entry prefixed with its repo, and continue at **Batch Vet Flow**. `features` does not yet apply the skip list (tracked in scout) and `vet` does not read it either, so an issue the user skipped before can come back here as a recommendation: say so when presenting these results, and let the user skip it again (`skip-add`) rather than vetting it twice.

## Present Results

Group candidates by `source` (omit empty groups):

```
## Search Results ({totalCount} candidates)

### From Established Repos ({count})
{results with source: 'established-repo'}

### From Preferred Orgs ({count})
{results with source: 'preferred-org-repo'}

### From Starred Repos ({count})
{results with source: 'starred-repo'}

### From Trending Repos ({count})
{results with source: 'trending-repo'}
```

## Batch Vet Flow

Set `currentRound = searchRoundScores.length + 1`.

Use AskUserQuestion:
- "Add all to list and vet in parallel (Recommended)" — "Add candidates to your issue list as 'Pending vet', then dispatch parallel vet agents"
- "Pick one to vet now" — "Select a single candidate to investigate immediately"
- "Search again" — "Run another search round (scout's skip list carries forward)"
- "Done for now"

**"Add all to list and vet in parallel":**

1. Add each candidate to the curated list under `## Pending Vet`:
   ```markdown
   ### [{owner}/{repo}](https://github.com/{owner}/{repo}) ({stars}★) — {repo description}
   - [#{number}]({url}) — {issue title}
     - **Pending vet** — Found in search round {currentRound}, not yet vetted.
   ```

2. Dispatch parallel vet agents (up to 5 concurrent):
   ```
   Task(issue-scout, "Vet this issue: URL: {issue_url}, Source: search-round-{currentRound}.
     Check: still open, unassigned, no linked PRs, repo health, complexity.
     Return: score (1-10), recommendation (pursue/maybe/skip), red flags.")
   ```

3. **Score Threshold Filter:** After all vet agents return, filter on a fixed threshold of 6/10.

   For each vetted issue:
   - Score **>= 6** → proceed to tier assignment (step 4)
   - Score **< 6** → skip, do NOT add to any tier

   If any filtered, display:
   > "Filtered {count} issue(s) below score threshold (6/10)."

   List filtered issues briefly:
   ```
   - owner/repo#123 (score: 4) — Issue title
   ```

   Append each filtered issue to the skip file. The command reads the configured skipped-issues path itself; never paste a stored path into shell text:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" skip-add "{issue_url}" --json
   ```

   **Important:** `searchRoundScores` should use the **unfiltered** mean (all vetted scores) so diminishing returns detection remains accurate.

4. Update list entries with results — move each surviving issue into its vet-recommended tier (`## Pursue`, `## Maybe`, `## Skip`) using the deterministic CLI helper (#1107):

   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" list-move-tier "{issue_url}" \
     --tier {pursue|maybe|skip} \
     --json
   ```

   Leave out `--list-path`: the command reads the configured issue list path itself, so a stored path is never pasted into shell text.

   The command preserves blank lines and sub-bullets between entries, is idempotent (re-running with the same tier is a no-op), and creates the target tier section if it doesn't already exist. It does NOT create list entries: if the issue URL is missing from the list (e.g. step 1 was skipped or wrote a different URL), the command exits non-zero with `success: false` (#1355) — add the entry under `## Pending Vet` first, then re-run the move.

   After the move, replace the entry's `**Pending vet**` sub-bullet with a status line in this exact format, which `parse-issue-list` reads the score from:

   ```markdown
     - **<Tier> (N/10)** — {one-line reason}
   ```

   `<Tier>` is `Pursue`, `Maybe`, or `Skip`; `N` is the vet score (decimals like `7.5/10` are fine). If the issue is vetted but blocked on something outside your control (a required label, a one-open-PR rule, a repo policy), put it under a `## Queued (vetted, blocked until a condition clears)` section with a `###` heading naming the blocker, or write `blocked` / `wait` in the bold span, so it is not counted as ready.

5. Track round scores: `searchRoundScores.push(mean of all scores)` (unfiltered — includes scores below threshold)

6. Present summary, then proceed to **Diminishing Returns Check**

**"Pick one to vet now":**
- Display results as numbered list, use AskUserQuestion with up to 3 + "Done for now". Include the full GitHub issue URL in each option's description field.
- Dispatch single `issue-scout` agent, present result
- If vet result recommendation is "skip", append the issue to the skip file:
  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/packages/core/dist/cli.bundle.cjs" skip-add "{issue_url}" --json
  ```
- Offer: "Start working on this issue" / "Pick a different one" / "Done for now"
- Record score: `searchRoundScores.push(score)` → **Diminishing Returns Check**

**"Search again":** Route back to **Run Search**, which asks for the search kind again (scout's internal state tracks the skip list across rounds; no manual repo-exclusion bookkeeping required here).

## Diminishing Returns Check

After each vet round, if `searchRoundScores.length >= 2`:
```
dropPercent = (previousAvg - currentAvg) / previousAvg * 100
```

- **> 50% drop**: "Search quality dropped significantly (avg {currentAvg} vs {previousAvg}). Further searching yields diminishing returns. You have {availableCount} vetted issues ready."
- **> 30% drop**: "Lower quality than previous round (avg {currentAvg} vs {previousAvg}). Consider working on vetted issues instead."

Use AskUserQuestion (if `availableCount >= 5` and advisory shown, place list option first with "(Recommended)"):
- "Pick from your issue list ({availableCount} ready)" (if available) — "Start working on a vetted issue"
- "Search for new issues" — "Run another search round"
- "Bigger work in repos you know" — "Feature-scoped issues in repos where your PRs merged (`features`)" → **Dispatch Features Search**
- "Done for now" — end this command; return to parent `/oss` session if applicable

**When the user selects any issue and starts implementing**, set:
- `isNewContribution = true`
- `issueContext = { title, url, description }`

Before writing code, follow the **Branch Setup Protocol** in `${CLAUDE_PLUGIN_ROOT}/workflows/work-through-issues.md` Step 6 to create the feature branch from the upstream default branch. This activates the draft-first workflow (see Pre-Commit Review in `/oss`).
