# Architecture

OSS Autopilot is a Claude Code plugin with a TypeScript CLI backend for managing open source contributions. It has a three-layer design: a **Plugin Layer** of markdown components that Claude Code executes, a **CLI Layer** that provides structured data via `--json`, and a **Core Domain Layer** of TypeScript modules that fetch GitHub data and manage state.

## Layer Diagram

```
┌─────────────────────────────────────────────────────────┐
│  Plugin Layer (Claude Code)                             │
│  commands/*.md  agents/*.md  skills/  workflows/        │
├─────────────────────────────────────────────────────────┤
│  CLI Layer (Node.js)                                    │
│  packages/core/src/cli.ts → subcommands → --json stdout │
├─────────────────────────────────────────────────────────┤
│  Core Domain Layer (TypeScript)                         │
│  packages/core/src/core/ — fetchers + state management  │
└─────────────────────────────────────────────────────────┘
```

## Plugin Layer

The plugin layer consists of markdown files that Claude Code discovers and executes. These are not code — they are structured prompts with YAML frontmatter that define behavior.

### Commands (`commands/`)

| File | Slash Command | Purpose |
|------|--------------|---------|
| `oss.md` | `/oss` | Core router — startup, summary, action menu, execution |
| `setup-oss.md` | `/setup-oss` | First-run configuration wizard |
| `oss-search.md` | `/oss-search` | Issue discovery with multi-strategy search |
| `oss-overnight.md` | `/oss-overnight` | Unattended prepare-and-queue run with a morning report; never pushes, posts, or merges (#1574) |
| `oss-help.md` | `/oss-help` | Quick reference card for commands, agents, and workflows |
| `oss-dashboard.md` | `/oss-dashboard` | Open the interactive SPA dashboard in the browser |
| `oss-guidelines.md` | `/oss-guidelines` | View / edit / reset per-repo contribution guidelines stored by extract-learnings |
| `pr-ready.md` | `/pr-ready` | Run the pre-commit review loop and signal when the branch is ready to push |
| `plan-ready.md` | `/plan-ready` | Run a review-and-critique convergence loop on an implementation plan before code is written |

Commands invoke the CLI via bash (`node packages/core/dist/cli.bundle.cjs <subcommand> --json`), parse the JSON response, and present results to the user through Claude Code's conversational interface.

### Workflows (`workflows/`)

Workflows contain delegated logic that commands read on demand. They are not standalone commands — they are loaded by `oss.md` when needed.

| File | Trigger | Purpose |
|------|---------|---------|
| `startup-and-build.md` | `/oss` start | CLI build check, auth, startup call, session state setup |
| `action-menu.md` | After startup | Present action menu from pre-computed items |
| `work-through-issues.md` | "Work through all issues" action | Parallel investigation → consolidated display → sequential execution |
| `review-issue-replies.md` | "Review issue replies" action | Review and respond to replies on issues the user commented on or is working on: any substantive non-bot reply on an engaged issue (claimed or linked from one of the user's PRs), maintainer / @mention / quote replies elsewhere (#1862) |
| `pre-commit-review.md` | Before any commit/push | Multi-agent code review gate (existing PR updates) |
| `draft-first-workflow.md` | New contributions | Commit locally → iterative local review → manual test → squash → push and create the PR (ready or draft) |
| `dispatch-review.md` | On request | Dispatch a multi-specialist review of the current branch |
| `dormant-pr-follow-up.md` | Dormant PR detected | Polite, escalating follow-up cadence with maintainers |
| `closed-pr-status-update.md` | Own PR closed unmerged, linked issue not updated | Draft a status comment on the linked issue as a draft file, posted after the user approves it; `daily` released the claim if it was tracked, "skip" dismisses the issue URL (#1863) |
| `merged-pr-notes.md` | Maintainer note (thanks, follow-up, commit on top) on a recently merged PR, unanswered | Classify the note, draft one ack per thanks-only repo group or a reply naming the change, as draft files posted after approval; "skip" dismisses the PR URL (#1861) |
| `review-follow-ups.md` | A PR the user reviewed (not authored) where the author pushed or replied since | Show the compare range since the review (or the commit list after a rebase), re-review via `review-panel`, answer the questions addressed to the user as draft files posted after approval; "skip" dismisses the PR URL (#1857) |
| `contributor-thanks.md` | Someone else's PR merged into one of the user's own repos, no thanks from the user since the contributor's last commit | Read the thread, draft a short thank-you naming what the PR did, as a draft file posted after approval; "skip" dismisses the PR URL |
| `extract-learnings.md` | After PR merge | Distill maintainer feedback into per-repo guidelines via `guidelines fetch-corpus` + extract-learnings prompt (#867) |
| `edit-guidelines.md` | `/oss-guidelines` edit action | Manual edit path for stored per-repo guidelines (no corpus fetch or extraction) (#1283) |
| `plan-review.md` | `/plan-ready` | Plan-phase review convergence loop — catches design problems before code exists (#1249) |
| `reference.md` | On demand | Shared conventions and formatting rules |

### Agents (`agents/`)

9 specialized agents handle specific tasks autonomously:

| Agent | Role |
|-------|------|
| `pr-responder` | Draft responses to maintainer feedback |
| `pr-health-checker` | Diagnose CI, rebase, conflict status |
| `pr-compliance-checker` | Validate PRs against opensource.guide best practices |
| `issue-scout` | Vet issues for claimability and fit |
| `repo-evaluator` | Score repository health and responsiveness |
| `contribution-strategist` | Analyze contribution patterns and advise on strategy |
| `pre-commit-reviewer` | Fallback code review (when toolkit unavailable) |
| `overnight-preparer` | Prepare one fix branch locally for `/oss-overnight`; never pushes, posts, or asks |
| `learnings-extractor` | Draft per-repo guideline proposals from past PR feedback; cannot store them |

### Skills (`skills/`)

- `oss-contribution/SKILL.md` — Index for the contribution skill family. Universal rules: minimal-diff discipline, working on issues, time management, failure protocol.
- `pr-etiquette/SKILL.md` — Review-feedback responses, PR descriptions, dormant-PR follow-up cadence, PR quality checklist, communication style.
- `contribution-ethics/SKILL.md` — AI attribution rules, AI-tell avoidance in maintainer-visible writing, when to defer to a human contributor.

## CLI Layer

### Entry Point (`packages/core/src/cli.ts`)

A Commander program that loads command definitions from `cli-registry.ts`. Each command declares its name, `localOnly` flag, and a `register` function that sets up its Commander options and lazy-loads the implementation module via dynamic `import()`. The `--json` flag on any command switches output to structured JSON.

Key design:
- **Lazy loading** — only the invoked command's module is evaluated (dynamic `import()` inside action handlers).
- **Async token fetch** — the `preAction` hook fetches the GitHub token without blocking.
- **`localOnly` registry flag** — 26 commands that skip the `preAction` GitHub token check. Note: some (like `startup` and `pr-preflight`) still make GitHub API calls but handle auth internally, returning structured errors instead of calling `process.exit`.

### JSON Contract

Every command with a `--json` flag outputs a `JsonOutput<T>` envelope to stdout (`dashboard serve` has no `--json`; `stats --badge` prints shields.io endpoint JSON instead):

```typescript
interface JsonOutput<T> {
  success: boolean;
  data?: T;              // Command-specific payload
  error?: string;        // Human-readable error message
  errorCode?: ErrorCode; // With success: false, see below
  timestamp: string;     // ISO 8601
  gistInitWarning?: string; // Gist sync configured but this process ran local-only (#1433)
  stateNotices?: string[];  // What happened to the state since the last result, until startup has shown it (#2183)
}
```

`errorCode` (mostly from `resolveErrorCode` in `core/errors.ts`; a missing token and bad arguments set theirs directly) is one of `AUTH_REQUIRED` (no token, or HTTP 401), `FORBIDDEN` (HTTP 403 with a valid login, such as a locked thread: signing in again does not help), `RATE_LIMITED`, `VALIDATION`, `CONFIGURATION`, `NETWORK`, `NOT_FOUND`, `STATE_CORRUPTED`, `CONCURRENCY` or `UNKNOWN`.

Debug and warning output goes to stderr via the logger, so it never contaminates the JSON contract on stdout.

### Subcommands (`packages/core/src/commands/`)

| Command | Module | Purpose |
|---------|--------|---------|
| `startup` | `startup.ts` | Combined auth + setup + daily + dashboard (single CLI call) |
| `daily` | `daily.ts` | Fetch all open PRs, compute digest, generate dashboard |
| `search` | `search.ts` | Multi-strategy issue discovery |
| `features` | `features.ts` | Feature-scoped opportunities in repos with 3+ merged PRs, split into quick-wins / bigger-bets |
| `strategy` | `strategy.ts` | On-demand contribution-strategy snapshot from local state (#1243) |
| `state` | `state-cmd.ts` | Manage state persistence: `--show`, `--sync`, `--unlink` (local/Gist) |
| `track` | `track.ts` | Inspect a PR: read-only metadata lookup (despite the name, nothing is tracked or persisted; `untrack` removed in v4 / #1133) |
| `status` | `status.ts` | Show contribution stats from local state |
| `config` | `config.ts` | Read/write user configuration |
| `init` | `init.ts` | Save the GitHub username; nothing is imported, `daily` fetches open PRs fresh |
| `setup` / `checkSetup` | `setup.ts` | First-run setup and setup verification |
| `vet` | `vet.ts` | Vet a single issue for claimability |
| `verify-issue` | `verify-issue.ts` | Deterministic issue state + linked-PR claim verification via GraphQL (#1353, #1354) |
| `issue-thread` | `issue-thread.ts` | Read one issue's title, body and comments, each fenced as untrusted content (#1932) |
| `vet-list` | `vet-list.ts` | Re-vet all issues in a curated issue list |
| `repo-vet` | `repo-vet.ts` | Compute repo health rubric (1–10 score + verdict) for `owner/repo` (#1271) |
| `compliance-score` | `compliance-score.ts` | Score a PR against opensource.guide best practices (#1245) |
| `skip-add` | `skip-add.ts` | Append an issue URL to the skipped-issues file (idempotent) |
| `list-move-tier` | `list-move-tier.ts` | Move an issue between Pursue / Maybe / Skip sections of a curated list (#1107) |
| `list-mark-done` | `list-mark-done.ts` | Mark a curated-list issue line done with strikethrough + Done sub-bullet (#1299) |
| `dashboard serve` | `dashboard.ts` | Launch interactive SPA dashboard (with `dashboard-data.ts`, `dashboard-lifecycle.ts`, `dashboard-process.ts`, `dashboard-server.ts`) |
| `dashboard launch` | `dashboard-lifecycle.ts` | Start the dashboard server in the background or reuse the running one, stopping an older-version server first (`/oss-dashboard` calls it) |
| `move` | `move.ts` | Transition a PR between states: attention, waiting, shelved, auto (the `shelve`/`unshelve` and `override`/`clear-override` aliases were retired in #1466) |
| `dismiss` / `undismiss` | `dismiss.ts` | Dismiss issue reply notifications, or a PR's merged-notes / review follow-up nudge (auto-resurfaces on new activity) |
| `work claim` / `finish` / `release` / `list` | `work.ts` | Record which items are being worked on across sessions and machines: background implementations (cap `maxConcurrentImplementations`, one per worktree) and PRs under Tier 2 work; rules in `core/work-claims.ts` (#1856, #1852) |
| `comments` / `post` / `claim` | `comments.ts` | Track issue conversations, post comments, claim issues |
| `local-repos` | `local-repos.ts` | Scan for locally cloned repos |
| `parse-issue-list` | `parse-list.ts` | Parse a curated issue list file |
| `doctor` | `doctor.ts` | System-health diagnostic — token, bundle, state, scout, rate limit |
| `cleanup` | `cleanup.ts` | List (and with `--apply` remove) stale overnight worktrees and rejected state copies under `~/.oss-autopilot` |
| `stats` | `stats.ts` | Show contribution statistics (merge rate, PR counts) |
| `guidelines list/view/store/mark-extracted/mark-proposed/reset/fetch-corpus` | `guidelines.ts` | Per-repo guidelines persistence + raw PR comment corpus for the host's extract-learnings prompt (#867); `mark-extracted` stamps a repo's fetched PRs so `daily` stops reporting them as unextracted (#1696); `mark-proposed` records that a repo's proposal file waits for review on this machine, so other machines do not re-extract it (#2041) |
| `draft path` / `show` | `draft.ts` | Stage text for the user's approval in the owner-only draft directory (`~/.oss-autopilot/tmp`); `show` returns the text with the SHA-256 to pass back as `--expect-sha256` (#1930) |
| `policy get` / `set` / `reset` | `policy.ts` | Per-repo contribution policy: AI policy, disclosure, CLA, commit rules, PR gate (#1953) |
| `attestation-prs` | `attestation-prs.ts` | List the user's open PRs in repos whose docs ask contributors to personally test, review or explain their change (#2101) |
| `manifest` | `cli-registry.ts` | Print the registered command list + version (used by plugin contract tests) |
| `pr-template` | `pr-template.ts` | Fetch a repository's PR description templates and the default one |
| `ledger-backfill` | `ledger-backfill.ts` | Fill missing outcome-ledger fields: opened date, closing issue, close reason, list vet score (#1824) |
| `eval` | `eval.ts` | Calibration and outcome report from the outcome ledger (#1825) |
| `repo-cap` | `repo-cap.ts` | Check `owner/repo` against the per-repo open-PR cap (live open-PR count from GitHub) and `excludeRepos` |
| `fork-prune` | `fork-prune.ts`, `core/fork-prune.ts` | List the user's forks that back no open PR and hold no unmerged work of theirs, by paginated GraphQL; dry run by default (also the MCP tool). `--apply --expect <digest>` deletes exactly the reviewed set, terminal only, never unattended, after a per-fork re-check and a fresh REST fork check (#1912) |
| `pr-preflight` | `pr-preflight.ts` | Gate before a PR is opened: upstream drift, base and head branch, working tree, competing work on the issue, repo cap, repo policy, commit rules, and a staged title and body that are still an empty template or carry a WIP marker on a non-draft PR, or are mostly in a non-Latin script the repo's docs do not use (Latin is never refused). One `checks` entry per check plus a `verdict`; exits 1 on `fail`. Reads only (`--fetch` refreshes the remote-tracking ref; `--local` makes no GitHub call) |
| `pr-create` | `pr-create.ts` | The only way the plugin opens a PR (#2085): runs the `pr-preflight` checks on the staged title and body and refuses on a failed GitHub read, any `fail`, or a `warn` whose `<id>:<state>` keys (its `acceptKeys`, one per reason it warns) are not all in `--accept` (`competing-work` is the only `fail` it can accept, by its exact verdict), naming each check. The caps on new PRs run with or without an issue, and skipped checks are reported. The title and body must match the hashes `draft show` gave for the approved text. It requires the pushed head (default: the checked-out branch in the repo `origin` points at) to be the checked commit, then creates the PR with exactly that title, body and draft value and records it for the pacing caps. Refused when unattended; the MCP tool runs the checks, then shows the user their results and asks first |
| `overnight run` / `record` / `implement-blocked` / `publish` / `report` / `push-prep` / `schedule` | `overnight.ts`, `overnight-push-prep.ts` | Overnight prepare-and-queue run: daily check, morning report, no external side effects (#1574) |

### Build

```
pnpm run bundle  # from packages/core/; runs the repo-root scripts/bundle.mjs (esbuild, plus a plugin that keeps only zod's `en` locale out of the ~40 it re-exports)
```

The bundle is a single CommonJS file (gitignored, auto-generated). Marketplace installs receive it prebuilt on the `directory` branch. In a source checkout, commands rebuild it on demand via `scripts/build-cli-if-stale.sh` when the sources, `package.json` or `pnpm-lock.yaml` are newer than the bundle, installing only from the frozen lockfile.

## Core Domain Layer (`packages/core/src/core/`)

### State Management (`state.ts`)

`StateManager` is a singleton that reads/writes `~/.oss-autopilot/state.json`. Features:
- **Optimistic concurrency (mtime compare-and-swap)** — `save()` throws `ConcurrencyError` if the file's mtime changed since this instance last loaded/saved; recovery is reload-reapply (`reloadIfChanged()` + re-apply the mutation). No lock is held across the load → mutate → save window.
- **Advisory file locking** (`wx` flag, stale lock detection at 30s) held only during the physical write — the CAS check runs inside it
- **Auto-backups** before every write (stored in `~/.oss-autopilot/backups/`)
- **v1 → v2 → v3 → v4 migration chain** built into the load path (v4 added `commentsFetchedAt` for the #867 corpus pipeline)

### PR Monitoring (`pr-monitor.ts`)

`PRMonitor` fetches all open PRs authored by the user from GitHub's Search API. For each PR, it enriches with:
- CI status (check runs + combined status → classified as passing/failing/blocked/not-running)
- Review decision (approved/changes-requested/commented)
- Merge conflict detection
- Maintainer comment analysis (unresponded comments, action hints)
- Checklist completeness
- Dormancy detection (approaching-dormant / dormant based on inactivity)

Enrichment happens inline within `fetchUserOpenPRs()` via a bounded-concurrency worker pool — there is no separate `enrichPR` method.

Decomposed into focused sub-modules:

| Module | Responsibility |
|--------|---------------|
| `ci-analysis.ts` | CI check classification and failure categorization |
| `review-analysis.ts` | Review decisions, comment detection |
| `checklist-analysis.ts` | PR body checklist parsing |
| `maintainer-analysis.ts` | Extract maintainer action hints |
| `display-utils.ts` | Compute display labels for the dashboard |
| `github-stats.ts` | Merged/closed PR counts, star fetching |

### Issue Discovery (delegated to `@oss-scout/core`)

Issue discovery, vetting, and scoring are handled by the `@oss-scout/core` package. The CLI bridges to it via `commands/scout-bridge.ts`, which maps oss-autopilot's state (preferences, repo scores, merged/closed PRs) into the format oss-scout expects. The `search`, `vet`, and `vet-list` commands all delegate through this bridge.

### GitHub Client (`github.ts`)

Shared `Octokit` instance with `@octokit/plugin-throttling`:
- Automatic retry on rate limits (up to 2 retries)
- Token cached per session (singleton pattern)
- `getOctokit(token).rateLimit.get()` for quota checks (`doctor` uses it)

### HTTP Cache (`http-cache.ts`)

ETag-based caching for GitHub API responses:
- Stores ETags and response bodies in `~/.oss-autopilot/cache/`
- 304 responses don't count against rate limits
- In-flight request deduplication (concurrent calls for the same URL share one round-trip)

### Other Core Modules

| Module | Purpose |
|--------|---------|
| `urls.ts`, `dates.ts`, `auth.ts`, `paths.ts` | GitHub URL parsing, date helpers, token detection, path helpers |
| `errors.ts` | Error hierarchy: `OssAutopilotError` → `ConfigurationError`, `ValidationError` |
| `logger.ts` | Debug/warn logger. Output goes to stderr. Activated by `--debug` flag |
| `concurrency.ts` | `runWorkerPool<T>()` — bounded-concurrency Promise pool |
| `pagination.ts` | GitHub API pagination helper |
| `types.ts` | All type definitions (`FetchedPR`, `DailyDigest`, `AgentState`, etc.) |
| `daily-logic.ts` | Standalone functions for daily digest business logic (action menu computation, summary formatting) |
| `issue-conversation.ts` | `IssueConversationMonitor` — monitors issues the user has commented on or is engaged in for replies that need attention; reads the comments of live engaged issues the comment search misses, most recently updated first under a per-run cap (#1862) |
| `engaged-issues.ts` | `collectEngagedIssues` — the issues the user is working on (claims plus issues linked from open, recently closed/merged and ledger PRs), keyed and ranked for the monitor (#1862) |
| `engaged-issue-lookup.ts` | `lookupEngagedIssues` — one aliased GraphQL query per 50 engaged issues the comment search missed: still open, updated since the engagement, gone, or a pull request (#1862) |
| `reviewed-prs.ts` | `scanReviewedPR` — for an open PR the user reviewed but did not author, what the author pushed or asked since the user's last review, and the head SHA that review was of (#1857) |
| `reviewed-prs-fetch.ts` | The reviewed-PR searches (`reviewed-by:` + `commenter:`), per-PR activity fetch and compare-status call behind `PRMonitor`'s wrappers (#1857) |
| `contributor-thanks.ts` | `fetchMergedContributions` — PRs by other non-bot accounts merged into the user's own repos in the last seven days; `hasThankedContributor` — whether the user posted thanks after the contributor's last commit |
| `status-determination.ts` | Compute `FetchedPRStatus` from CI, review, conflict, and dormancy signals |
| `state-schema.ts` | Zod schemas for all persisted types (`AgentState`, `AgentConfig`, etc.) |
| `state-persistence.ts` | Low-level file I/O: read/write state.json with locking and backups |
| `repo-score-manager.ts` | Repository score tracking with TTL-based staleness |
| `gist-state-store.ts` | Gist-based persistence layer for cross-machine state sync |
| `state-copies.ts` | A Gist machine's own copies: `state-cache.json`, and `state-unsynced.json` for changes the Gist has not taken in yet |
| `gist-caches.ts` | The last digest and the search seen-set, which have their own Gist file, `caches.json` (#1957) |
| `gist-merge.ts` | `mergeStates` — three-way merge of `state.json` when another machine wrote it meanwhile; a removal on either side wins (#1957), except over a shelve or status override set again since (#2247) |
| `gist-adoption.ts` | Merges this machine's exclusions, bans, dismissals and shelves into the Gist it connects to |
| `state-notices.ts` | What happened to the state (recovered, Gist recreated), kept until `startup` has shown it |
| `machine-id.ts` | `getMachineId` — the random UUID in `~/.oss-autopilot/machine-id` (local only) that tells work claims which machine a worktree path is on (#1856) |
| `local-config.ts` | `getMachinePath` / `setMachinePath` / `getMachineRepoCache` — per-machine settings in `~/.oss-autopilot/local-config.json` (local only): the curated list path, the skipped-issues path and the local repo cache (#1950) |
| `stats.ts` | Contribution statistics computation (merge rate, PR counts, timeline) |
| `comment-utils.ts` | Bot detection and acknowledgment comment filtering |
| `pr-template.ts` | Fetch PR description templates from repositories |
| `fork-prune.ts` | The keep conditions of `fork-prune` (`evaluateFork`), its paginated GraphQL reads of forks, branches, tags and PRs, and the REST comparison of branch tips with the parent (#1912, #2128, #2129) |

## Data Flow

A typical `/oss` invocation flows through all three layers:

```
User runs /oss
       │
       ▼
Plugin Layer (oss.md)
  │  Runs bash: node packages/core/dist/cli.bundle.cjs startup --json
  │
  ▼
CLI Layer (startup.ts)
  │  Calls daily.ts orchestration
  │  │
  │  ▼
  │  Core Layer
  │  ├── PRMonitor.fetchUserOpenPRs()     → GitHub Search API + per-PR enrichment
  │  ├── StateManager.load()              → ~/.oss-autopilot/state.json
  │  └── computeActionMenu()              → Pre-computed menu items (daily-logic.ts)
  │
  │  launchDashboardServer()              → http://127.0.0.1:3000 (SPA dashboard)
  │
  │  Returns JsonOutput<StartupOutput> to stdout
  │
  ▼
Plugin Layer (oss.md)
  │  Parses JSON, displays summary
  │  Presents action menu via AskUserQuestion
  │
  ├── "Work through all issues" → reads workflows/work-through-issues.md
  │     Dispatches agents in parallel per repo
  │     Routes to pre-commit-review.md or draft-first-workflow.md
  │
  ├── "Search for new issues" → /oss-search command
  │     Calls: node packages/core/dist/cli.bundle.cjs search --json
  │     Dispatches issue-scout agent to vet candidates
  │
  └── "Done for now" → Session End
```

## State Architecture

### What's Stored Locally (`~/.oss-autopilot/state.json`)

The root `AgentState` interface (see `packages/core/src/core/state-schema.ts` for the canonical Zod schema):

```typescript
interface AgentState {
  version: number;                   // Currently 4 (v4 added commentsFetchedAt for the #867 corpus pipeline)
  gistId?: string;                   // Gist ID for cross-machine state sync
  repoScores: Record<string, RepoScore>;
  config: AgentConfig;              // User preferences + shelved/dismissed state
  lastRunAt: string;
  lastDigestAt?: string;
  lastStrategyAt?: string;          // Last strategy snapshot embedded in a daily run (#1270)
  lastDigest?: DailyDigest;         // The last run's result, with its open PRs (see below)
  monthlyMergedCounts?: Record<string, number>;
  monthlyClosedCounts?: Record<string, number>;
  monthlyOpenedCounts?: Record<string, number>;
  localRepoCache?: LocalRepoCache;  // Legacy: read once for adoption, never written (see Per-Machine Settings)
  mergedPRs?: StoredMergedPR[];     // Stored merged PR records
  closedPRs?: StoredClosedPR[];     // Stored closed PR records
  activeIssues: TrackedIssue[];     // Issues user has claimed
  searchSeen: SearchSeenEntry[];    // Issue URLs surfaced by recent searches, for result rotation (#1528)
  pickSnapshots: PickSnapshot[];    // Vet-time predictions keyed by issue URL (#1824)
  lastOvernight?: OvernightRecord;  // Latest overnight run (#1574)
  searchRotation?: SearchRotation;  // Broad-phase language rotation cursor from oss-scout (#1630)
  workClaims: WorkClaim[];          // In-flight implementations and PRs under Tier 2 work, across sessions/machines (#1856, #1852)
}
```

Shelving, overrides, and dismissing state lives inside `config: AgentConfig`:
- `config.shelvedPRUrls: string[]` — PR URLs manually shelved (excluded from capacity and actionable items, auto-unshelved when maintainers engage)
- `config.shelvedPRInfo: Record<string, { at: string; reasons?: string[] }>` — `issueRefKey` of each shelved PR mapped to when it was shelved and every action reason it had then (#1922). `reasons` is empty when the PR needed nothing, and unset when the PR was not in the last digest at shelve time; the first daily run that sees it then fills `reasons` in and keeps it shelved. Nothing changes `reasons` after that. A shelved PR that needs addressing is auto-unshelved only when maintainer activity is newer than `at` or it has an action reason that is not in `reasons`, so a recorded reason that clears and comes back does not unshelve it. `needs_response` and `needs_changes` only count through maintainer activity newer than `at`, since the digest `reasons` came from can predate a review that landed before the shelve (#2043). Entries without a record (shelved before the key existed) are unshelved as soon as they need addressing
- `config.statusOverrides: Record<string, StatusOverride>` — Manual PR status overrides set via `move` command. Auto-clears when the PR has new activity
- `config.dismissedIssues: Record<string, string>` — Issue URLs (and, since #1861 / #1857, PR URLs for merged-PR notes and review follow-ups) mapped to dismiss timestamps
- `config.dismissedPRHeads: Record<string, string>` — PR URLs mapped to the head SHA recorded by `dismiss <pr-url> --head <sha>` (#1857); a review follow-up with a recorded head stays hidden until the head changes or a qualifying comment lands after the stamp. Cleared by `undismiss` or a dismiss without `--head`

### Gist files

`state.json` holds the state without `lastDigest`, `lastDigestAt` and `searchSeen`. Every run derives those again, so they are in `caches.json` (#1957). A push of `state.json` is compared with the Gist first. When another machine changed it, a command that can redo its change does so on the new state; any other push (`daily`, a dashboard refresh, `state --sync`) is merged by entry against the state this machine last read, and an entry removed on either side stays removed, unless it is a shelve or a status override that was set again on the other side since then: there the newer action wins (#2247). `caches.json` is never refused: what the Gist holds is merged in, and the newest digest is the one used. A run that changed only the caches writes only `caches.json`, so it cannot conflict with a change on another machine. An older release reads such a Gist as state without a digest; one it writes back into `state.json` is used while it is the newest. `~/.oss-autopilot/state-cache.json` holds both together.

### Per-Machine Settings (`~/.oss-autopilot/local-config.json`)

With Gist sync, `state.json` is one document shared by every machine, so a filesystem path stored in it is replaced by whichever machine wrote last. Three values are per-machine and live in `local-config.json`, which no sync path reads or writes (#1950):

- `issueListPath` and `skippedIssuesPath` — read through `getMachinePath(key, state.config)` in `core/local-config.ts`. `setup --set`, `config` and auto-detection write the local file only. Each is stored as `{ "path": "...", "source": "set" | "adopted" | "probe" }`: `set` by the user, `adopted` from the synced config, or found by a `probe` (the `skipped-issues.md` next to a configured list). Writes store absolute paths. A list found under the current directory is only suggested to the user (`source: "auto-detected"` in `startup`, and only when none is configured) and never stored. Detection refuses a relative value, a stored `probe` list path from an earlier build (the synced value applies instead), and a list not `set` on this machine that sits in a git checkout with a remote not owned by the configured user (#1933). `getMachinePathSource` returns the source (`synced` when the shared config is the fallback in effect). A bare string from an earlier file loads as `set`.
- `localRepoCache` — read through `getMachineRepoCache`. Entries whose checkout is gone are dropped on every read; the file is rewritten by the next scan. `local-repos` uses it only when it is under a day old and covers the folders asked for, and never stores the result of a one-off `--paths` scan (#2181).

The synced keys (`config.issueListPath`, `config.skippedIssuesPath`, `localRepoCache`) stay in the schema for clients that have not upgraded, and are only a fallback:

- No local value: the synced value is used as before. If it is an absolute path to a regular file on this machine it is copied into the local file (it was most likely set here); if it does not exist it is not adopted, and the command behaves as it always has for a configured path that is missing.
- A local value, including an explicit clear, always wins over the synced one.
- New clients never write the two synced path keys and leave existing values in place. Any `local-repos` run that stores a scan (`--scan`, or a run with no current local cache, without `--paths`) removes the synced `localRepoCache`, a regenerable cache that only adds to the Gist's size. So does any push of `state.json` (#1957).

Until every machine runs a release with this change, an older client can still overwrite the synced keys; a machine that already holds local values is unaffected.

To correct a wrong local value (for example a path adopted or probed by mistake), run `setup --set issueListPath=<path>` or `setup --set skippedIssuesPath=<path>` on that machine; `=` with no value clears it. An explicit set overrides whatever was adopted. `config` with no arguments shows the two paths in effect on this machine, with their sources under `machinePathSources`. A `local-config.json` that cannot be parsed is renamed to `local-config.json.rejected-<timestamp>` and treated as empty.

### Open PRs Are Fetched Fresh (v2 Design)

There is no tracked-PR list to maintain. Every `daily` run fetches all open PRs from GitHub's Search API and replaces `lastDigest`, which keeps that run's result, open PRs included. With Gist sync the digest is synced too (`caches.json`). The dashboard's first render, the per-repo open-PR caps in discovery, pacing, `strategy` and the `oss://prs` MCP resource read it, so they are as fresh as the last run. The old digest is not a source of PR status, with two exceptions: a PR that a partial fetch could not load is carried over (listed in `carriedPRs`), and a merge-conflict state GitHub leaves unknown keeps its previous value (#1915).

### File Layout

```
~/.oss-autopilot/
├── state.json            # AgentState (see state-schema.ts for fields)
├── backups/              # Auto-backups before each state write
├── cache/                # ETag-based HTTP response cache
├── gist-id               # Gist ID for cross-machine state sync (opt-in)
├── machine-id            # Random UUID identifying this machine on work claims (local only, never synced)
├── local-config.json     # Per-machine paths and local repo cache (local only, never synced)
├── state-cache.json      # Local copy of gist state; the only one read and written while the Gist cannot be used
├── state-unsynced.json   # Changes that could not be pushed to the Gist, until a sync has merged them
├── state-notices.jsonl   # What happened to the state (recovered, Gist recreated), until `startup` has shown it
└── dashboard-server.pid  # Running dashboard server PID + port
```

If this directory is copied to another machine (Migration Assistant, a dotfiles sync) while the old machine stays in use, delete `~/.oss-autopilot/machine-id` on the new one so the two machines stop sharing an id and their work claims stay distinct.

## Security Model

- **Token resolution**: `$GITHUB_TOKEN` env var is checked first; `gh auth token` is the fallback. Token is cached in-memory per session, never written to disk.
- **File permissions**: Data directory created with mode `0o700` (owner-only access). State writes are atomic (temp file + rename) and serialized by an advisory lock; cross-process lost updates are caught by the mtime compare-and-swap in `save()`.
- **Output isolation**: Debug/warning logs go to stderr; JSON output goes to stdout. This prevents log noise from corrupting the structured JSON contract.
