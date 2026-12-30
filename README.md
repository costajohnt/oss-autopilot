<p align="center">
  <img src="assets/hero-light.svg" alt="OSS Autopilot" width="600">
</p>

<p align="center">
  <em>Find issues likely to get merged, keep your open PRs moving, and learn what each maintainer wants. A Claude Code plugin, an MCP server, and a standalone CLI.</em>
</p>

<p align="center">
  <img src="https://github.com/costajohnt/oss-autopilot/actions/workflows/ci.yml/badge.svg" alt="CI">
  <a href="https://www.npmjs.com/package/@oss-autopilot/core"><img src="https://img.shields.io/npm/v/@oss-autopilot/core" alt="npm @oss-autopilot/core"></a>
  <a href="https://www.npmjs.com/package/@oss-autopilot/mcp"><img src="https://img.shields.io/npm/v/@oss-autopilot/mcp" alt="npm @oss-autopilot/mcp"></a>
  <img src="https://img.shields.io/node/v/@oss-autopilot/core" alt="Node.js">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License">
  <a href="https://github.com/hesreallyhim/awesome-claude-code"><img src="https://awesome.re/mentioned-badge.svg" alt="Mentioned in Awesome Claude Code"></a>
</p>

---

Getting a PR merged as an outside contributor depends on more than the code: picking an issue the maintainers actually want fixed, in a repo that reviews outside work, then keeping up with the review until it lands. OSS Autopilot helps with each part.

- **Finds issues likely to get merged.** Search scores each candidate on your history with the repo (past merges and closures), the maintainers' recent activity, review speed and merge rate, and whether the repo has contribution guidelines. Issues that are already claimed or have a linked PR are filtered out. See [Finding new issues](#finding-new-issues).
- **Keeps your open PRs moving.** Every open PR you have is checked and sorted into what needs you (changes requested, an unanswered maintainer comment, failing CI, a merge conflict) and what is waiting on someone else, so replies go out promptly and branches don't go stale. See [The daily check](#the-daily-check).
- **Shows all of it in a dashboard.** PRs by status, contribution charts, and controls to shelve or re-prioritize. See [Dashboard](#dashboard).
- **Learns how each repo wants code written.** Maintainers have different preferences. After a PR merges, the feedback from its review is distilled into per-repo guidelines that inform your next contribution there. See [`/oss-guidelines`](#commands).

![OSS Autopilot demo](docs/images/demo.gif)

## Contents

- [Requirements](#requirements)
- [Quick start (Claude Code)](#quick-start-claude-code)
- [Other ways to run it](#other-ways-to-run-it)
- [The daily check](#the-daily-check)
- [Commands](#commands)
- [Finding new issues](#finding-new-issues)
- [Overnight mode](#overnight-mode)
- [Dashboard](#dashboard)
- [Configuration](#configuration)
- [How it works](#how-it-works)
- [What it will and will not do on its own](#what-it-will-and-will-not-do-on-its-own)
- [Troubleshooting](#troubleshooting)
- [Limitations](#limitations)
- [Contributing](#contributing)

## Requirements

- Node.js 22 or newer
- [GitHub CLI](https://cli.github.com/) installed and logged in (`gh auth login`), or a `GITHUB_TOKEN` in your environment
- For the plugin: [Claude Code](https://claude.com/claude-code)

CI runs on Ubuntu and macOS. Windows is untested.

## Quick start (Claude Code)

```
/plugin marketplace add costajohnt/oss-autopilot
/plugin install oss-autopilot@oss-autopilot
```

Restart Claude Code, then:

```
/setup-oss
```

Setup asks for your GitHub username, the languages and labels you care about, and how many PRs you want open at once. After that, run `/oss` whenever you want to check in.

**About the first run.** The marketplace install ships the CLI and dashboard prebuilt, taken from the published `@oss-autopilot/core` package. Nothing is installed or built in the plugin directory. The plugin's MCP server ships prebuilt in the same tree and runs with `node`, on the same core version as the CLI. (A source checkout of this repo has no built MCP bundle, so its `.mcp.json` fetches `@oss-autopilot/mcp` by `npx` at a pinned version instead.)

## Other ways to run it

<details>
<summary><strong>MCP server</strong> (Cursor, Claude Desktop, Codex, Windsurf, any MCP client)</summary>

Save your GitHub username once:

```bash
npx @oss-autopilot/core@latest init <your-github-username>
```

Then add the server to your MCP client config:

```json
{
  "mcpServers": {
    "oss-autopilot": {
      "command": "npx",
      "args": ["@oss-autopilot/mcp@latest"]
    }
  }
}
```

The MCP server exposes 39 tools, 6 resources, and 4 prompts. `@latest` means you get new releases automatically; pin a version (`@oss-autopilot/mcp@<version>`) if you would rather update on your own schedule.

</details>

<details>
<summary><strong>Standalone CLI</strong></summary>

```bash
npx @oss-autopilot/core@latest init <your-github-username>
npx @oss-autopilot/core@latest daily          # human-readable digest
npx @oss-autopilot/core@latest daily --json   # structured output
npx @oss-autopilot/core@latest doctor         # check token, state, rate limit
npx @oss-autopilot/core@latest cleanup        # list stale overnight worktrees; --apply removes the safe ones
npx @oss-autopilot/core@latest policy get --repo owner/repo   # contribution policy recorded for a repo

# or install it
npm install -g @oss-autopilot/core
oss-autopilot --help
```

Every command except `dashboard serve` accepts `--json` and returns `{ success, data, error, timestamp }`, so it is easy to script. `stats --badge` prints shields.io endpoint JSON instead of that envelope.

</details>

<details>
<summary><strong>As a library</strong></summary>

```bash
npm install @oss-autopilot/core
```

```typescript
import { ensureGistPersistence, requireGitHubToken } from '@oss-autopilot/core';
import { runDaily, runSearch } from '@oss-autopilot/core/commands';

// The CLI runs this before every command. Skip it and a machine set up for Gist sync reads and writes local state only.
await ensureGistPersistence(requireGitHubToken());
const digest = await runDaily();
const issues = await runSearch({ maxResults: 10 });
```

API reference: [jcosta.tech/oss-autopilot](https://jcosta.tech/oss-autopilot/).

</details>

## The daily check

<p align="center">
  <img src="docs/diagrams/daily-workflow.svg" alt="The /oss daily check: you run /oss, the CLI fetches and classifies your open PRs, the plugin shows an action menu, an agent drafts a reply or fix, you approve, and only then is anything pushed or posted" width="720">
</p>

1. Run `/oss`.
2. The CLI fetches your open PRs from GitHub and classifies each one: failing CI, changes requested, unanswered maintainer comment, merge conflict, incomplete checklist, or waiting on the maintainer.
3. You get a short list with the PRs that need you first, and a menu of actions.
4. Pick one. An agent reads the thread and the diff, then drafts a reply or prepares a fix.
5. You read the draft and approve, edit, or discard it. Nothing is pushed or posted until you approve that specific action.
6. Repeat, or stop. Most days this is a few minutes.

If you are new to this, set `maxActivePRs` to 3 to 5. A few PRs you respond to quickly do better than many you let sit.

## Commands

The plugin adds 9 slash commands:

| Command | What it does |
|---------|--------------|
| `/oss` | Daily check: what needs attention, then an action menu |
| `/oss-search` | Find issues to work on, matched to your languages and history |
| `/oss-overnight` | Unattended run that prepares fix branches locally and writes a morning report |
| `/oss-dashboard` | Open the local dashboard in your browser |
| `/oss-guidelines` | View or edit what the tool has learned about each repo's review preferences |
| `/pr-ready` | Pre-push loop: lint, tests, parallel review agents, fix, repeat until clean |
| `/plan-ready` | The same review loop for an implementation plan, before you write code |
| `/setup-oss` | Configure preferences |
| `/oss-help` | Quick reference |

**Commands:** `/oss`, `/oss-search`, `/oss-overnight`, `/oss-dashboard`, `/oss-guidelines`, `/pr-ready`, `/plan-ready`, `/setup-oss`, `/oss-help`

The plugin also ships 9 specialized agents that Claude dispatches for you:

| Agent | Job |
|-------|-----|
| `pr-responder` | Drafts replies to maintainer feedback |
| `pr-health-checker` | Diagnoses CI failures, conflicts, stale reviews; rebases when needed |
| `pr-compliance-checker` | Checks a PR against [opensource.guide](https://opensource.guide) practices and the repo's own guidelines |
| `pre-commit-reviewer` | Reviews your diff before you commit |
| `issue-scout` | Searches for and vets issues |
| `repo-evaluator` | Judges whether a repo is worth your time before you start |
| `contribution-strategist` | Looks at your history and suggests where to focus |
| `overnight-preparer` | Prepares one fix branch in a local worktree during `/oss-overnight` |
| `learnings-extractor` | Drafts per-repo guideline proposals from past PR feedback for you to approve; has no shell, file or store tool |

Agents exist only in the Claude Code plugin. MCP and CLI users get the same underlying data through tools and commands.

For a deeper pre-push review, install the optional `pr-review-toolkit` plugin from the Claude Code marketplace. `/pr-ready` uses its reviewers in parallel when present and falls back to the built-in `pre-commit-reviewer` when not.

## Finding new issues

`/oss-search` (or `oss-autopilot search`) looks for open issues that match your configured languages and labels, then vets each candidate: is it already claimed, is there a linked PR, does the repo merge outside contributions, how fast do maintainers respond. Search and vetting live in a separate package, [oss-scout](https://github.com/costajohnt/oss-scout).

Two documents explain the scoring so you can see why a repo did or did not show up:

- [Repo scores](docs/repo-scores.md): the history score (your own merged and closed PRs in that repo) and the health score (the repo's current activity, review speed, and merge rate).
- [Anti-LLM policy detection](docs/anti-llm-policy.md): repos whose CONTRIBUTING, CODE_OF_CONDUCT, or README say they do not accept AI-assisted contributions are flagged. Search keeps listing such a repo until you confirm the ban, then leaves it out.

## Overnight mode

`/oss-overnight` runs the daily check unattended. For PRs with a CI failure, a conflict, or requested changes, it prepares a fix branch in a local git worktree and runs the project's tests. It writes a report to `~/.oss-autopilot/reports/`, and your next `/oss` shows it so you can decide what ships.

To schedule it on macOS:

```bash
oss-autopilot overnight schedule --install --hour 2
```

`--install` writes a launchd plist to `~/Library/LaunchAgents/` and prints the `launchctl bootstrap` command that loads it. It does not load it for you. Without `--install` it only prints the plist. There is no built-in scheduler for Linux yet; [`commands/oss-overnight.md`](commands/oss-overnight.md) describes the invocation to put in a systemd timer.

**Read this before scheduling it.** The unattended run is started with an allowlist of tools and a deny list that blocks `git push`, `gh pr comment`, `gh api`, `npm publish`, and similar commands, and it cannot ask you questions. That stops a well-behaved model from writing to GitHub. It is not a sandbox: the run executes each project's test suite with your credentials available, the same as if you ran those tests yourself. If that is more trust than you want to give, run the job as a separate OS user with no push credentials. See [`commands/oss-overnight.md`](commands/oss-overnight.md) for the full threat model.

## Dashboard

![Dashboard](https://github.com/user-attachments/assets/680ce6d6-8192-499a-b85e-f2686319b961)

`/oss-dashboard` opens a local web UI at `http://127.0.0.1:3000` with your PRs by status, contribution charts, and buttons to shelve or re-prioritize a PR. It binds to loopback only.

Without Claude Code, run it from the CLI (needs `@oss-autopilot/core` 3.28.1 or newer, and one `daily` run so there is data to show):

```bash
npx @oss-autopilot/core@latest daily
npx @oss-autopilot/core@latest dashboard serve
```

## Configuration

Settings live in `~/.oss-autopilot/state.json` under `config`. Change them with `/setup-oss`, or from the CLI:

```bash
oss-autopilot config                     # show everything
oss-autopilot config maxActivePRs        # read one setting
oss-autopilot config maxActivePRs 5      # set one value
oss-autopilot config --list-keys         # every key, with what it accepts
```

Each row names the setting as `config` reads and sets it. `excludeRepos` and `excludeOrgs` are read by those names but changed one entry at a time, with the keys their rows give.

| Setting | Default | Description |
|---------|---------|-------------|
| `username` | (detected) | Your GitHub username (stored as `githubUsername`) |
| `maxActivePRs` | 10 | Open-PR count at which the tool suggests finishing before starting more |
| `maxOpenPRsColdRepo` | 1 | While none of your PRs in a repo have merged, search leaves the repo out once you have this many open PRs there, and the PR workflow warns before pushing another (0 = off) |
| `maxOpenPRsPerRepo` | 0 (off) | Same cap for every repo, including ones where your PRs have merged |
| `maxNewPrsPerDay` | (unset) | Optional cap on new PRs to repos you don't own in any rolling 24 hours. `pr-create` (CLI and MCP) and the `pr-preflight` gate defer a new PR past it, with or without an issue, and say when the window frees; the branch stays local. Counted from local state: PRs `pr-create` records when it opens them, plus the PRs your last `daily` run saw (a PR you open outside the tool counts once a `daily` run has seen it, and one to an org in `untrackedOrgs` only when the tool opened it). Unset or 0 = no cap. Only the terminal can set it (not the MCP server), and an unattended run can't raise or clear it. Older releases keep the setting but don't enforce it, so every machine that opens PRs needs this version for the cap to hold |
| `maxNewForksPerDay` | (unset) | Same for new forks, as a soft limit: the tool does not create forks itself, so it counts the first known PR into a repo as one new fork, and the gate defers only a PR from a clone with no fork remote of yours. A repo you forked long ago counts on its first PR. Unset or 0 = no cap |
| `maxConcurrentImplementations` | 2 | How many implementations may run in the background at once, across sessions and machines (0 = off). Two never share a checkout |
| `dormantDays` | 30 | Days without activity before a PR is marked dormant |
| `minStars` | 50 | Minimum repo stars for a repo to show up in issue search and to count in stats and charts |
| `languages` | (chosen at setup) | Languages for issue search |
| `labels` | (chosen at setup) | Issue labels for issue search |
| `squashByDefault` | `true` | Squash your local commits into one before the branch is pushed and the PR opened (`true`, `false`, or `"ask"` to be asked each time) |
| `excludeRepos` | `[]` | Repos to leave out of issue discovery. PRs already open there are still tracked; the pre-push `pr-preflight` gate (its `repo-cap` check) warns before opening a new one. Add with `config exclude-repo owner/repo`, undo with `config remove-exclude-repo owner/repo` |
| `excludeOrgs` | `[]` | Orgs to leave out of issue discovery. PRs already open there are still tracked. Add with `config exclude-org name`, undo with `config remove-exclude-org name` |
| `untrackedOrgs` | `[]` | Orgs whose PRs are not tracked at all (for example, your employer). Discovery is unaffected |
| `botAccounts` | `[]` | GitHub logins to treat as bots when the built-in rules miss them. Their comments and reviews never count as maintainer activity |
| `avoidRepos` | `[]` | Repos to rank lower in search without excluding them |
| `boostIssueTypes` | `[]` | Issue label types to rank higher in search (for example `bug`) |
| `includeDocIssues` | `true` | Include documentation issues in search |
| `complexIssues` | `off` | `warm` relaxes issue vetting in repos where you already have a merged PR, so larger and maintainer-filed issues surface there |
| `slmTriageModel` | (none, off) | [Ollama](https://ollama.com) model (for example `gemma4:e4b`) that gives a first opinion on each vetted issue. Set in a terminal only, not through MCP or an unattended run |
| `slmTriageHost` | (none, uses `http://127.0.0.1:11434`) | `http(s)` URL of the Ollama server, at localhost or a private address; other addresses are ignored. It receives the text of the issues you vet. Set in a terminal only, like `slmTriageModel` |
| `autoExtractLearnings` | `true` | After a PR merges, extract what the maintainers asked for into per-repo guidelines |
| `issueListPath` | (none) | Path to your own curated issue list (set per machine, not synced) |
| `projectCategories` | `[]` | Categories to prioritize (nonprofit, devtools, and so on) |
| `preferredOrgs` | `[]` | Orgs to prioritize |
| `keepForks` | `[]` | Forks (or their parents, `owner/repo`) that `fork-prune` never deletes; an entry still matches after the repository is renamed or transferred, and `--apply` is refused while an entry names no repository GitHub returns. Set in a terminal only; an unattended run cannot remove entries |

**Stats and badges.** `oss-autopilot stats` prints your merged-PR numbers; `--markdown` gives a shareable report and `--badge` gives shields.io endpoint JSON.

**Sync across machines (optional).** State can be stored in a secret GitHub gist instead of only on disk. See `oss-autopilot state --help`. A secret gist is unlisted, not access-controlled, so anyone with the URL can read it. When the gist cannot be reached, commands keep working on this machine's copy (`state-cache.json`) and a change is kept in `state-unsynced.json`; the command's output says when a change did not sync. The next run carries over exclusions, bans, dismissals and shelves from there (a running MCP server or dashboard retries the whole push); repeat any other change once the gist is reachable. When another machine changed the gist first, the command re-reads it and applies your change on top instead of overwriting theirs.

## How it works

<p align="center">
  <img src="docs/diagrams/architecture.svg" alt="Architecture: the Claude Code plugin, the MCP server, and the dashboard all sit on one core library and CLI, which talks to the GitHub API, delegates issue search to oss-scout, and stores state in ~/.oss-autopilot" width="820">
</p>

- **One core, three front ends.** The plugin calls the CLI with `--json`. The MCP server imports the same functions. The dashboard is served by the CLI. They share one state file.
- **The logic is code, not prompts.** PR status, CI failure categories (your bug, fork limitation, auth gate, flaky infrastructure), staleness, and repo scores are computed in TypeScript with tests. The model reads structured JSON and does the parts that need language: reading a review thread, drafting a reply, proposing a fix.
- **Every run fetches your PRs fresh.** Each daily run gets your open PRs from GitHub's Search API and enriches them with CI status, review decisions, and conflict state. The last result is kept in local state (and synced, if you turn sync on) so the dashboard can open at once and the open-PR caps can count. Local state also holds your config, your merged and closed history, per-repo scores, and learned guidelines.
- **It is careful with the API.** ETag-based HTTP caching, rate-limit backoff, bounded concurrency, and GraphQL batching keep a daily run well inside GitHub's limits.
- **Text from GitHub is treated as untrusted.** Issue bodies, comments, and review text are fenced and labeled before an agent sees them.

More detail: [ARCHITECTURE.md](ARCHITECTURE.md). Security model and reporting: [SECURITY.md](SECURITY.md).

## What it will and will not do on its own

| | Interactive (`/oss`, MCP, CLI) | Unattended (`/oss-overnight`) |
|---|---|---|
| Read your PRs, issues, CI logs | Yes | Yes |
| Edit files in a local clone or worktree | When you pick an action | Yes, in a worktree it creates |
| Run a project's tests | When you pick an action | Yes |
| Push a branch | Only after you approve | Direct `git push` is blocked; the CLI's own `overnight push-prep` refuses |
| Post a comment, open or merge a PR | Only after you approve | Direct `gh` writes are blocked; the CLI's own `post` and `claim` refuse |
| Send data anywhere other than GitHub | No | No |

In interactive use, approval is per action. Approving one reply does not approve the next one.

All data stays in `~/.oss-autopilot/` (files are written `0600`, the directory `0700`). There is no telemetry.

## Troubleshooting

Start here. It checks your token, the CLI bundle, the state file, and your rate limit:

```bash
npx @oss-autopilot/core@latest doctor
```

**`gh` is missing or not logged in**

```bash
brew install gh        # macOS; see https://cli.github.com for other platforms
gh auth login
```

**`BUILD_FAILED` when a command starts**

Installed from the marketplace: the prebuilt CLI bundle is missing from the plugin directory. Reinstall the plugin.

Running a source checkout (`claude --plugin-dir .`): the bundle is built from `pnpm-lock.yaml` and needs pnpm. There is no `npm install` fallback.

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @oss-autopilot/core run bundle
```

**My PRs do not show up**

- Run `/setup-oss` and confirm the GitHub username.
- Only PRs you authored in public repos are tracked, and PRs to repos you own are skipped.
- Check `untrackedOrgs`. `excludeRepos`, `excludeOrgs` and `minStars` never change which of your PRs are tracked.

**Updating**

- Plugin: `/plugin update oss-autopilot`
- MCP and CLI via `npx ...@latest`: nothing to do
- Your configuration carries over. Changelogs: [core](packages/core/CHANGELOG.md), [mcp](packages/mcp-server/CHANGELOG.md)

Found a bug? [Open an issue](https://github.com/costajohnt/oss-autopilot/issues) with the output of `doctor --json`.

## Limitations

- **GitHub only.** No GitLab, Bitbucket, or other forges.
- **1,000-result cap.** GitHub's Search API returns at most 1,000 results per query. If you have more than 1,000 open, merged, or closed PRs, the oldest are not counted.
- **Single user.** It tracks one person's PRs. No team views or shared state.
- **Overnight scheduling is macOS only** out of the box.

## Contributing

Bug fixes, new agents, CLI improvements, and documentation are all welcome. [CONTRIBUTING.md](CONTRIBUTING.md) has setup instructions.

```bash
git clone https://github.com/costajohnt/oss-autopilot.git
cd oss-autopilot
pnpm install
pnpm run build                  # the dashboard and MCP tests need it
pnpm test
pnpm start daily --json         # run the CLI from source
claude --plugin-dir .           # load your checkout as the plugin
```

The diagrams in this README are generated from the JSON files in [`docs/diagrams/`](docs/diagrams/) with [archify](https://github.com/tt-a1i/archify). Regenerate them with `node docs/diagrams/export-svg.mjs`.

## About

Built and used daily by [costajohnt](https://github.com/costajohnt).

## License

MIT
