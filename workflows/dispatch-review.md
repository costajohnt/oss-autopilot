# Dispatch Review Agents — Shared Template

**Canonical reference for the multi-agent review dispatch.** Both
`draft-first-workflow.md` (Step 3) and `pre-commit-review.md` (sub-step 3)
delegate to this file. Any change to the agent roster, prompt templates,
convergence loop, or fallback goes here — not in the calling workflows.

## Preconditions

Before dispatching agents, the caller must provide:

- `mode` (#1275) — `'diff'` (default) or `'plan'`. Determines the
  agent roster, the prompt-template family, and the default
  convergence cap. The convergence loop, dedup policy, and fallback
  chain are mode-agnostic.
- `mergeBase` — the merge base commit for the full branch diff
  (`mode: 'diff'` only).
  Callers typically compute `mergeBase=$(git merge-base "$remote/$baseBranch" HEAD)` and use `git diff $mergeBase..HEAD`.
- `artifact` — the thing being reviewed. For `mode: 'diff'` this is
  the full diff string (formerly `reviewDiff`). For `mode: 'plan'`
  this is the plan markdown text. The variable name `reviewDiff`
  remains a backwards-compat alias for `mode: 'diff'` callers.
- `artifactPath` — optional. Path on disk for the artifact (plan
  file path, or repo working directory for diff mode).
- `changedFiles` — list of changed file paths (`mode: 'diff'` only).
- `workingDir` — absolute path of the local repository.
- `issueContext` — `{ url }` when this review is scoped to a
  specific issue. Used for the SCOPE block, which never carries the issue
  title: anyone can write it, and the block is trusted instruction text (#2250). Omit when running a
  generic pre-commit review.
- `reviewPass` — integer, initialized to 1 by the caller.
- `agentsWithFindings` — empty array, initialized by the caller.
  Used for targeted re-dispatch on pass 2+.
- `maxPasses` (#1275) — optional override. Defaults to
  `config.reviewMaxPasses` when set, otherwise to a per-mode
  default (`5` for diff, `3` for plan).

## SCOPE Block

**Include this SCOPE block at the top of every agent prompt when `issueContext` is provided** (new contribution flow in draft-first-workflow Step 3):

```
SCOPE: This PR addresses the issue {issueContext.url}. Judge what is related from the
diff and its commits; you do not need the issue text, so do not fetch it.
Focus findings on changes related to this issue. Flag pre-existing issues only
if they are Critical severity. Do NOT suggest improvements outside the scope of this PR.
FORMATTING RULE: Flag any diff hunks that are formatting-only (whitespace, quote style,
trailing commas, import reordering) and unrelated to the issue fix. These must be reverted
before the PR is submitted. Do not flag formatting that is part of the functional fix.
```

Omit the SCOPE block for generic pre-commit reviews (`pre-commit-review.md` sub-step 3 when no issue context is present). In that case, the caller's sub-step 4b runs a Scope Discipline Check after consolidation to catch unrelated changes.

## Dispatch Rule

**CRITICAL: Dispatch ALL agents in a SINGLE message for true parallelism.** Always dispatch the full base agent suite — do not scale down based on diff size; the convergence loop depends on comprehensive coverage.

**Always include `Working directory: {workingDir}` in every agent prompt.** Without it, agents inherit the parent session's working directory and file lookups fail.

## Base Agents (always dispatched)

The roster depends on `mode`:

- **`mode: 'diff'` (default)** — `code-reviewer`, `silent-failure-hunter`, `code-simplifier`, `pr-test-analyzer`. Conditional: `type-design-analyzer` when the diff includes `.ts`/`.tsx` files (existing rule); `comment-analyzer` when the diff adds or changes comments or docstrings, or changes code inside a function or block that carries a docstring or non-trivial comment (the comment-rot case: behavior changed, comment did not).
- **`mode: 'plan'`** — `code-reviewer` (design-level critique against the plan), `silent-failure-hunter` (edge-case coverage in the plan), `code-simplifier` (scope-shrink opportunities), `devils-advocate` (adversarial scenarios). The plan-mode roster intentionally omits `pr-test-analyzer` and `comment-analyzer` — both are diff-shaped.

The prompt templates below are the diff-mode defaults. Plan-mode dispatch swaps in plan-shaped prompts (see `workflows/plan-review.md` for the per-agent plan-mode prompt text).

```
Task(pr-review-toolkit:code-reviewer,
  "[SCOPE block if applicable]

   Review the following code changes for bugs, logic errors, security vulnerabilities,
   and adherence to project conventions.
   Repository: {repo name}
   Working directory: {workingDir}
   Convention notes: {any CONTRIBUTING.md or lint config findings}
   Changed files: {changedFiles}

   Additional checks:
   - API naming conventions: If new public API surface is added, flag double-negative
     booleans (e.g., nonInteractive when the codebase uses positive booleans).
   - JS/TS truthiness: flag !obj.prop when the intent is strictly false, and === false
     vs !prop inconsistencies. Flag boolean coercion of values that could be 0, '', or null.
   - Formatting hygiene: flag diff hunks that are formatting-only (whitespace, quotes,
     trailing commas, import reordering). Do not flag formatting that is part of the
     functional fix.
   - Documentation accuracy: cross-reference doc/README/JSDoc claims against code; check
     option descriptions match defaults; flag stale docs when code behavior changed.

   Diff:
   {reviewDiff}")

Task(pr-review-toolkit:silent-failure-hunter,
  "[SCOPE block if applicable]

   Review the following code changes for silent failures, inadequate error handling,
   and inappropriate fallback behavior.
   Working directory: {workingDir}
   Changed files: {changedFiles}

   Diff:
   {reviewDiff}")

Task(pr-review-toolkit:code-simplifier,
  "[SCOPE block if applicable]

   Review the following code changes for dead code, unnecessary complexity, and
   simplification opportunities. Do NOT modify files — report findings only.
   Do NOT suggest cosmetic changes (import reordering, quote style, trailing commas,
   whitespace) as improvements — only flag them for reversion per the FORMATTING RULE.
   Working directory: {workingDir}
   Changed files: {changedFiles}

   Diff:
   {reviewDiff}")

Task(pr-review-toolkit:pr-test-analyzer,
  "[SCOPE block if applicable]

   Analyze test coverage and assertion quality for the following code changes.
   Working directory: {workingDir}
   Test directory: {test dir path}
   Changed files: {changedFiles}

   Coverage: check if modified code paths have tests; identify gaps. Report a gap
   only when you can name the concrete, plausible regression a test would catch.
   Adding entries to a map/list/registry, constants, icons, copy, or config is not a
   gap. Never report 'no tests were added' on its own as a finding.

   Necessity: for each new test in the diff, name the regression it guards. If you
   cannot (it restates data, checks only that something exists or parses, or tests the
   language/framework), flag it as Recommended: remove the test. Do not suggest
   strengthening it.

   Assertion strength: for each new/modified test, ask 'if I broke the feature under
   test, would this test actually catch it?' Flag:
   - Assertions too broad (only checking final output, not intermediate states)
   - Test names claiming comprehensive coverage but only checking a subset
   - Tests that would still pass if the feature regressed (e.g., .toBeDefined() when a
     specific value is expected)
   - Override/disable tests that don't prove the override works, only that the code runs

   Diff:
   {reviewDiff}")

Task(pr-review-toolkit:comment-analyzer,  # when the diff adds/changes comments, or changes code under an existing docstring/comment
  "[SCOPE block if applicable]

   Review the comments and docstrings added or changed in the following code changes, and the
   existing ones on functions or blocks whose code changed.
   Flag comments that are wrong or stale against the code. Do not request new comments.
   Working directory: {workingDir}
   Changed files: {changedFiles}

   Diff:
   {reviewDiff}")
```

## Conditional Agents (dispatch in the SAME message)

- **`pr-review-toolkit:type-design-analyzer`** — dispatch when changed files include TypeScript (`.ts`, `.tsx`) or other typed languages.

  ```
  Task(pr-review-toolkit:type-design-analyzer,
    "[SCOPE block if applicable]

     Review type design in the following TypeScript changes. Check for proper
     encapsulation, invariant expression, and type safety.
     Working directory: {workingDir}
     Changed files: {changed .ts/.tsx files}

     Diff:
     {reviewDiff filtered to .ts/.tsx files}")
  ```

## Fallback

If the PR review toolkit agents are unavailable (Task tool returns an error for those agent types), inform the user and dispatch the local `pre-commit-reviewer` agent instead:

> "PR review toolkit agents are not available. Falling back to the built-in pre-commit reviewer. This provides a general code review but does not include specialized checks for silent failures, type design, or test coverage."

```
Task(pre-commit-reviewer,
  "Review my pending code changes before committing.
   Repository: {repo name}
   Working directory: {workingDir}")
```

**Partial failure:** if some toolkit agents succeed and others fail, consolidate the successful results and note which reviews were skipped:
> "Note: The following specialized reviews could not be completed: {list}."

**Total failure:** if all agents fail, offer "Proceed (skip review)" / "Retry" / "Done for now".

## Consolidated Report

After all agents complete, merge outputs into a unified report. Deduplicate findings that multiple agents flagged.

**Track which agents found issues:** for each agent that reported Critical or Recommended findings, add its name to `agentsWithFindings`. This enables targeted re-dispatch on subsequent passes.

If any agent failed to complete, note it in the report:
> "Warning: {agent-name} did not complete. Its findings are not included."

```
## Review Summary — Pass {reviewPass}

### Critical ({count}) — Must fix before committing
- **{file}:{line}** — {description} (found by: {agent})
  Suggestion: {fix}

### Recommended ({count}) — Should fix
- **{file}:{line}** — {description} (found by: {agent})
  Suggestion: {fix}

### Minor ({count}) — Nice to have
- **{file}:{line}** — {description}

### Test Coverage & Quality
- {assessment from pr-test-analyzer, including assertion strength concerns}

### Documentation Accuracy
- {any doc/README claims that don't match the code, or stale docs}

### Convention Alignment
- {any style/convention/naming mismatches}
```

**In-scope vs out-of-scope split** (when `issueContext` is provided):
- Separate findings into **In-Scope** (Critical/Recommended/Minor) and **Out-of-Scope** (pre-existing issues flagged as Critical-severity only).

If NO issues:
```
## Review Summary

All agents passed. No issues found — changes are clean and ready to commit.
```

## Automatic Convergence Loop

After consolidating findings, automatically fix and re-review until convergence. **Do not prompt the user during this loop** — it runs fully autonomously.

**Loop bound:** maximum `maxPasses` total (including the initial pass). The default resolves from `config.reviewMaxPasses` first, then to a per-mode default of `5` for `mode: 'diff'` or `3` for `mode: 'plan'`. Plan-mode converges faster than diff-mode (text-only, no code-recheck loop) so it ships with a tighter cap. If convergence is not reached, present remaining findings and proceed to the caller's user-decision step.

**Convergence criteria:** zero Critical AND zero Recommended findings in the latest pass. Minor findings do not block convergence.

**Procedure:**

1. **Check convergence.** If zero Critical and zero Recommended: report
   > "Review converged on pass {reviewPass}. {minor_count} minor finding(s) noted, {rejected_count} rejected with reasons — changes are clean."
   List each rejected finding and its reason under the summary so the user can overrule it.
   Proceed to the caller's decision step.

2. **If Critical or Recommended exist:** report
   > "Pass {reviewPass}: {critical} Critical, {recommended} Recommended, {minor} Minor. Fixing actionable findings..."

   **Judge step (`mode: 'diff'`, pass 1 only).** Before resolving, dispatch `devils-advocate` once with the diff (include `Working directory: {workingDir}`) and only the Recommended findings whose sole requested action is to add or strengthen a test, or to add or edit a comment. Eligibility is decided by what the finding asks for, not which agent reported it: a finding that also claims the code behaves wrongly (wrong output, a comment that contradicts the code's behavior, a test that would fail) is never eligible, and neither is any Critical or security finding or a test request for an auth, permission, or input-validation path. For each eligible finding the judge returns `keep`, `refute`, or `remove-test`, and every `refute` or `remove-test` must cite the line, test, or data that shows the requested test or comment adds no regression protection; a verdict without that evidence, or "cannot verify", counts as `keep`. A refuted finding goes to the **Rejected findings** list with the cited evidence. `remove-test` applies only to a test this change added; resolve it in step 3 by deleting that test. If `devils-advocate` is unavailable, skip this step and say so in the pass report.

3. **Resolve all Critical and Recommended findings.** Minor findings are noted but not auto-fixed. Each finding is resolved one of three ways: fix it; remove the code, test, or comment the finding is about (prefer this when the artifact was added by this change and isn't needed); or, for a **Recommended** finding only, reject it with a one-line reason (e.g. "test would restate data; no regression to guard"). Critical findings are never rejected: fix them or remove the code, and if you believe one is wrong, stop the loop with status `disputed` and show it to the user. A rejected finding is recorded in a **Rejected findings** list (finding + reason) that goes in the final report, and is not re-raised in later passes. A test finding (coverage gap or weak assertion) is fixed by writing or strengthening a test only when the finding names a concrete regression that test would catch; otherwise the fix is to delete the test. Never add or grow a test just to clear a finding.

4. **Increment `reviewPass`.** Re-gather the updated diff (caller's context-gather step).

5. **Targeted re-dispatch (pass 2+):** re-run only agents in `agentsWithFindings` from the previous pass plus `code-reviewer` as a baseline quality gate. Include the **Rejected findings** list in each re-dispatched prompt and tell the agent not to re-raise those exact items unless the lines they cite changed in this pass's diff; every other finding is reported as usual. Reset `agentsWithFindings` before collecting new results. Report:
   > "Re-review pass {reviewPass}: re-dispatching {agent list} (targeted) + code-reviewer (baseline). Agents that passed cleanly are skipped."

6. **Re-consolidate** and return to step 1.

**Cross-pass deduplication:** findings referencing the same file, line range (±5 lines), and substantially similar description are duplicates — do not re-report. Only new or materially changed findings count toward convergence.

**If max passes reached without convergence:**
> "Review did not converge after 5 passes. {remaining_count} finding(s) remain — presenting for manual review."
List any rejected findings and their reasons as well.

## After the Loop

Return control to the caller with:
- final consolidated report
- convergence status (`converged`, `max_passes_reached`, or `disputed`)
- rejected findings with their reasons (the caller shows these at its decision step)
- `reviewPass` count
- `agentsWithFindings` from the final pass

The caller decides the next user-facing action (commit / show diff / done for now).
