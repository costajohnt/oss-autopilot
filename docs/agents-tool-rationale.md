# Subagents — tool-list rationale

Each agent in `agents/` declares a narrow `tools:` allowlist rather than the `mcp__*`
wildcard. Wildcards grant access to every MCP server the user has installed
(LinkedIn, Gmail, Telegram, Puppeteer, Serena, etc.) in addition to this
plugin's own MCP server — and that includes tools that post publicly on the
user's behalf.

The global CLAUDE.md rule "never post without showing a draft first" is
enforced by this per-agent allowlist, which keeps MCP-mediated posting
tools out of agents' hands. The plugin previously also shipped PreToolUse
hooks that intercepted Bash-based posting (`gh pr comment`, `gh issue
comment`, etc.); those were removed, so Bash-level posting is now governed by
workflow discipline (the draft-file flow in "Draft Files", `workflows/reference.md`) rather than a hard gate.
Prose in the agent body is advisory; the allowlist must be kept narrow.

## Deliberate exclusions

| Tool | Why no agent declares it |
|---|---|
| `mcp__plugin_oss-autopilot_oss-autopilot__post` | Writes a public GitHub comment. All posting goes through the draft-file flow ("Draft Files" in `workflows/reference.md`) so the user reviews the exact body before it ships. |
| `mcp__plugin_oss-autopilot_oss-autopilot__claim` | Posts a claim comment on an issue. Same reason as `post`. |
| `mcp__plugin_oss-autopilot_oss-autopilot__move`, `__dismiss` / `__undismiss` | Mutate `~/.oss-autopilot/state.json`. Agents that need to influence state should produce a recommendation for the parent workflow to act on, not mutate directly. |
| `mcp__linkedin__*`, `mcp__claude_ai_Gmail__*`, `mcp__puppeteer__*`, `mcp__plugin_serena_serena__execute_shell_command` | Out of scope — OSS Autopilot agents should never need cross-channel messaging, arbitrary web control, or sandbox escape. |

## Per-agent allowlists

Every agent except `learnings-extractor` and `overnight-preparer` grants
`AskUserQuestion`: each one runs a mandatory user-confirmation gate (see "AskUserQuestion Validation Protocol" in
`workflows/reference.md`), so the tool is part of the design, not a
convenience. The frontmatter `tools:` line in each agent file is the source of
truth; `packages/core/src/agents-contract.test.ts` enforces that every tool an
agent's body instructs with is actually granted (#1377).

- `contribution-strategist` — `Bash`, `Read`, `AskUserQuestion`, `mcp__...__strategy` (read-only analyzer; emits a markdown report in chat).
- `issue-scout` — `Bash`, `Read`, `AskUserQuestion`, `mcp__...__search`, `mcp__...__verify-issue`, `mcp__...__vet`, `mcp__...__vet-list`, `mcp__...__status`.
- `pr-compliance-checker` — `Bash`, `Read`, `Glob`, `Grep`, `AskUserQuestion`, `mcp__...__track`, `mcp__...__comments`, `mcp__...__compliance-score`, `mcp__...__guidelines-get`.
- `learnings-extractor` — `mcp__...__guidelines-fetch-corpus`, `mcp__...__guidelines-get` (reads strangers' PR comments, so it gets two fetch tools and nothing else: no shell, no file tools, no question tool and no `guidelines-store`. It returns each proposal in its report; the main session writes the file and stores after the user approves, #1929).
- `overnight-preparer` — `Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep` (unattended: no question tool and no MCP tools; the plist deny list blocks git push and every gh write underneath it).
- `pr-health-checker` — `Bash`, `Read`, `Grep`, `AskUserQuestion`, `mcp__...__track`, `mcp__...__comments`. (Reads config via the CLI `config --json`; the MCP config tool is a get-or-set mutator and is deliberately not granted.)
- `pr-responder` — `Bash`, `Read`, `Edit`, `Write`, `Glob`, `Grep`, `AskUserQuestion`, `mcp__...__track`, `mcp__...__comments`, `mcp__...__guidelines-get` (keeps `Write` for drafting response files in the tool's draft directory, `~/.oss-autopilot/tmp`, and `Edit` for formatting reverts; it posts only on the user's explicit request, through the CLI `post --body-file ... --expect-sha256 ...` via `Bash`, which refuses a file that differs from the text the user saw).
- `pre-commit-reviewer` — `Bash`, `Read`, `Glob`, `Grep`, `AskUserQuestion`, `mcp__...__guidelines-get` (local git/diff review).
- `repo-evaluator` — `Bash`, `Read`, `Glob`, `AskUserQuestion`, `mcp__...__vet`, `mcp__...__repo-vet`.

`track` here is the v2 read-only snapshot tool — it no longer mutates
`~/.oss-autopilot/state.json`, which is why it can be granted despite the
state-mutation exclusion above (the mutating tools — `move`, `dismiss` /
`undismiss` — remain excluded).

## Adding a tool

When a new agent genuinely needs a tool not listed above, add it explicitly —
never use `mcp__*`. CI enforces this via the "Guard against `mcp__*` wildcard
in agent tools" step.

---

# Subagents — model tiering

Each agent declares an explicit `model:` value (never `inherit`). The goal is
to pair workload with the right model class: cheap bounded tasks on `haiku`,
judgment-heavy procedures on `sonnet`. A user running `/oss` with Haiku should
not silently degrade `pr-responder`'s claim verification; a user running with
Opus should not burn tokens on `pr-compliance-checker`'s deterministic rubric.

## Current tiering

| Agent | Tier | Workload |
|-------|------|---------|
| `contribution-strategist` | `haiku` | Aggregates `strategy --json` into a markdown summary. Bounded scope, no judgment calls. |
| `issue-scout` | `sonnet` | Judgment on issue viability + anti-AI policy detection; reads scout-bridge output and filters. |
| `pr-compliance-checker` | `haiku` | Deterministic 6-weight rubric emission against a PR. Structured output, minimal ambiguity. |
| `learnings-extractor` | `sonnet` | Separates durable maintainer preferences from PR-specific noise in an untrusted comment corpus, and has to recognize instruction-like comments and leave them out. |
| `overnight-preparer` | `sonnet` | CI log diagnosis, conflict resolution and requested-change edits in a worktree, unattended; needs to reason about failures and know when to stop. |
| `pr-health-checker` | `sonnet` | Git rebase flow + CI log diagnosis; needs to reason about error messages and suggest fixes. |
| `pr-responder` | `sonnet` | Claim verification + tone calibration + multi-step draft-accuracy procedure. Heavy reasoning. |
| `pre-commit-reviewer` | `sonnet` | Five-phase diff review including security scan. Heavy reasoning. |
| `repo-evaluator` | `sonnet` | Weighs repo-health and history signals into a recommendation; needs judgment beyond bounded aggregation. |

Policy: **no agent uses `model: inherit`.** CI enforces this via the "Guard
against `model: inherit` in agent frontmatter" step. If a future agent
genuinely needs to inherit, add an inline frontmatter comment explaining why
and update the CI check to allow that specific file.

## Tuning

These defaults are placeholders informed by workload shape, not benchmarked
quality-per-dollar numbers. If a downstream regression surfaces (e.g., a
`haiku`-tier agent consistently produces low-quality output, or a `sonnet`
agent's cost makes the `/oss` flow unaffordable), bump the tier and document
the rationale in the commit.
