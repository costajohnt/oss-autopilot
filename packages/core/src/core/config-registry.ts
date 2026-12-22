/**
 * Single source of truth for user-configurable state.json config keys.
 *
 * Keys fall into two CLI surfaces:
 *   - `oss-autopilot setup --set key=value` — direct scalar / list-replace sets
 *   - `oss-autopilot config <key> <value>`  — list mutators (add-/remove-) and aliases;
 *     it also applies `setup` keys by delegating to setup (#1913)
 *
 * A key may be settable via one, the other, or both. `auto` means the field is
 * populated by internal code (e.g. starredRepos is fetched from GitHub), never
 * by a user command — it's listed here so `scout-bridge.ts` reads are auditable.
 *
 * When adding a new user-configurable state.json field:
 *   1. Add the field to `AgentConfigSchema` (state-schema.ts).
 *   2. Add an entry here, with its `trust` tier (see {@link ConfigTrust}).
 *   3. Wire the handler in `commands/setup.ts` and/or `commands/config.ts`.
 *   4. The registry test (`config-registry.test.ts`) asserts both commands
 *      handle every non-`auto` key.
 */

export type SettableVia = 'setup' | 'config' | 'both' | 'auto';

/**
 * How far a write of the key has to be trusted (#2035, #2036). Callers that
 * act for someone other than the person at the keyboard (the MCP server)
 * derive what they refuse from this, so a new key is classified where it is
 * defined instead of in a denylist kept somewhere else.
 *
 *   - `preference`: shapes what the tool suggests or how it behaves; anyone may set it.
 *   - `path`: a file or directory the tool then reads as the user's own input
 *     (a value set by the user skips the foreign-checkout check) or rewrites.
 *   - `command`: a value a later workflow runs as a command.
 *   - `safeguard`: a setting that stops the tool from acting (the AI-policy
 *     ban list, the pacing caps, the forks fork-prune keeps, the excluded repos
 *     and orgs); removing an entry, or raising or clearing a cap, lifts a limit.
 */
export type ConfigTrust = 'preference' | 'path' | 'command' | 'safeguard';

export interface ConfigKeyDef {
  /** The key as users type it (may differ from the underlying state field, e.g. `dormantDays` → `dormantThresholdDays`). */
  key: string;
  /** One-line human description — shown by `config --list-keys`. */
  description: string;
  /** Which CLI surface accepts this key. */
  settableVia: SettableVia;
  /** Short hint for the expected value shape (e.g. `"number"`, `"owner/repo"`, `"comma-separated list"`). */
  valueHint: string;
  /** See {@link ConfigTrust}. Required, so a new key's tier is a choice made where it is added. */
  trust: ConfigTrust;
  /** Values that make a write of this otherwise `preference` key a `command` write (e.g. `diffTool=custom`). */
  commandValues?: readonly string[];
}

export const CONFIG_KEY_REGISTRY: readonly ConfigKeyDef[] = [
  // ── Identity ─────────────────────────────────────────────────────────
  {
    key: 'username',
    description: 'Your GitHub username.',
    settableVia: 'both',
    valueHint: 'string',
    trust: 'preference',
  },

  // ── Capacity / dormancy ──────────────────────────────────────────────
  {
    key: 'maxActivePRs',
    description: 'Soft cap on how many active PRs you want to juggle at once. 0 disables the cap.',
    settableVia: 'setup',
    valueHint: 'non-negative integer (0 = no limit)',
    trust: 'preference',
  },
  {
    key: 'maxOpenPRsPerRepo',
    description:
      'Discovery leaves out a repo once you have this many open PRs there, and the pre-push check warns. Default 0 (off).',
    settableVia: 'setup',
    valueHint: 'non-negative integer (0 = no limit)',
    trust: 'preference',
  },
  {
    key: 'maxOpenPRsColdRepo',
    description:
      'Per-repo open-PR cap while none of your PRs in that repo have merged (default 1). Discovery leaves the repo out and the pre-push check warns. 0 disables.',
    settableVia: 'setup',
    valueHint: 'non-negative integer (0 = no limit)',
    trust: 'preference',
  },
  {
    key: 'maxConcurrentImplementations',
    description:
      'How many implementations may run at once across sessions and machines (work claim --kind implementation refuses past it). Default 2; 0 disables the cap.',
    settableVia: 'setup',
    valueHint: 'non-negative integer (0 = no limit)',
    trust: 'preference',
  },
  {
    key: 'maxNewPrsPerDay',
    description:
      'Optional cap on new PRs to repos you do not own per rolling 24 hours; pr-preflight defers a new PR for an issue past it (one without an issue URL is counted, not deferred). Unset or 0 = no cap. Counted from local state: PRs recorded when the tool opened them plus those the last daily run saw.',
    settableVia: 'setup',
    valueHint: 'non-negative integer (0 or empty = no cap)',
    trust: 'safeguard',
  },
  {
    key: 'maxNewForksPerDay',
    description:
      'Optional soft cap on new forks per rolling 24 hours: the first known PR into a repo counts as one new fork, and pr-preflight defers only a PR from a clone with no fork remote of yours. Unset or 0 = no cap.',
    settableVia: 'setup',
    valueHint: 'non-negative integer (0 or empty = no cap)',
    trust: 'safeguard',
  },
  {
    key: 'dormantDays',
    description: 'Alias for dormantThresholdDays: days of inactivity before a PR is considered dormant.',
    settableVia: 'setup',
    valueHint: 'positive integer',
    trust: 'preference',
  },
  {
    key: 'approachingDays',
    description:
      'Alias for approachingDormantDays: days of inactivity after which a PR is flagged as approaching dormant (with dormantDays=30, 25 warns 5 days before).',
    settableVia: 'setup',
    valueHint: 'positive integer below dormantDays',
    trust: 'preference',
  },

  // ── Issue discovery ──────────────────────────────────────────────────
  {
    key: 'languages',
    description: 'Programming languages to filter issue discovery by (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list',
    trust: 'preference',
  },
  {
    key: 'labels',
    description: 'Issue labels to search for (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list',
    trust: 'preference',
  },
  {
    key: 'scope',
    description: 'Issue complexity scope(s) — beginner, intermediate, advanced.',
    settableVia: 'setup',
    valueHint: 'comma-separated list of: beginner,intermediate,advanced',
    trust: 'preference',
  },
  {
    key: 'minStars',
    description: 'Minimum stargazers required for a repo to surface during discovery.',
    settableVia: 'setup',
    valueHint: 'non-negative integer',
    trust: 'preference',
  },
  {
    key: 'includeDocIssues',
    description: 'Whether documentation-only issues should appear in discovery.',
    settableVia: 'setup',
    valueHint: 'true|false',
    trust: 'preference',
  },
  {
    key: 'maxIssueAgeDays',
    description: 'Maximum age (in days) for an issue to be considered in discovery.',
    settableVia: 'setup',
    valueHint: 'positive integer',
    trust: 'preference',
  },
  {
    key: 'skipBroadWhenSufficientResults',
    description:
      'Skip the broad discovery phase once this many candidates from new repos are found (0 = always run the broad phase). Affinity/starred-repo candidates do not count toward it.',
    settableVia: 'setup',
    valueHint: 'non-negative integer (0 disables)',
    trust: 'preference',
  },
  {
    key: 'complexIssues',
    description:
      'Surface larger issues in repos where you already have a merged PR: only a PR that closes the issue counts as an existing PR, and maintainer-filed issues pass without code in the body.',
    settableVia: 'setup',
    valueHint: 'off|warm',
    trust: 'preference',
  },
  {
    key: 'minRepoScoreThreshold',
    description: 'Minimum repo maintainer-health score required for discovery (0–10).',
    settableVia: 'setup',
    valueHint: 'integer from 0 to 10',
    trust: 'preference',
  },
  {
    key: 'projectCategories',
    description: 'Project categories to prioritize (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list of: nonprofit,devtools,infrastructure,web-frameworks,data-ml,education',
    trust: 'preference',
  },
  {
    key: 'preferredOrgs',
    description: 'GitHub orgs to prioritize during discovery (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list',
    trust: 'preference',
  },
  {
    key: 'untrackedOrgs',
    description:
      'GitHub orgs whose PRs are not tracked (e.g. work repos). Discovery is unaffected (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list',
    trust: 'preference',
  },
  {
    key: 'botAccounts',
    description:
      'Automation accounts to treat as bots on top of the built-in rules; their comments and reviews never count as maintainer activity (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list of GitHub logins',
    trust: 'preference',
  },
  {
    key: 'aiPolicyBlocklist',
    description: 'Repos (owner/repo) with anti-AI contribution policies to block from discovery.',
    settableVia: 'setup',
    valueHint: 'comma-separated list of owner/repo',
    trust: 'safeguard',
  },
  {
    key: 'keepForks',
    description: 'Forks (owner/repo, or their parent) that fork-prune never deletes (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list of owner/repo',
    trust: 'safeguard',
  },
  {
    key: 'avoidRepos',
    description:
      'Repos (owner/repo) to softly downrank in discovery results — milder than excludeRepos (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list of owner/repo',
    trust: 'preference',
  },
  {
    key: 'boostIssueTypes',
    description: 'Issue label types to softly boost in discovery ranking (whole-list replace).',
    settableVia: 'setup',
    valueHint: 'comma-separated list (e.g. bug,good first issue)',
    trust: 'preference',
  },

  // ── Exclusion list mutators (config-only) ────────────────────────────
  {
    key: 'add-language',
    description: 'Append a language to the discovery languages list.',
    settableVia: 'config',
    valueHint: 'string',
    trust: 'preference',
  },
  {
    key: 'add-label',
    description: 'Append a label to the discovery labels list.',
    settableVia: 'config',
    valueHint: 'string',
    trust: 'preference',
  },
  {
    key: 'remove-label',
    description: 'Remove a label from the discovery labels list.',
    settableVia: 'config',
    valueHint: 'string (must already be present)',
    trust: 'preference',
  },
  {
    key: 'add-scope',
    description: 'Append a scope to the discovery scope list.',
    settableVia: 'config',
    valueHint: 'one of: beginner,intermediate,advanced',
    trust: 'preference',
  },
  {
    key: 'remove-scope',
    description: 'Remove a scope from the discovery scope list.',
    settableVia: 'config',
    valueHint: 'one of: beginner,intermediate,advanced',
    trust: 'preference',
  },
  {
    key: 'exclude-repo',
    description: 'Exclude a specific repo (owner/repo) from discovery.',
    settableVia: 'config',
    valueHint: 'owner/repo',
    trust: 'preference',
  },
  {
    key: 'exclude-org',
    description: 'Exclude an entire org from discovery.',
    settableVia: 'config',
    valueHint: 'org name (no slash)',
    trust: 'preference',
  },
  {
    key: 'remove-exclude-repo',
    description: 'Remove a repo from the excluded repos, so discovery can show it again.',
    settableVia: 'config',
    valueHint: 'owner/repo (must already be present)',
    trust: 'safeguard',
  },
  {
    key: 'remove-exclude-org',
    description: 'Remove an org from the excluded orgs, so discovery can show it again.',
    settableVia: 'config',
    valueHint: 'org name (must already be present)',
    trust: 'safeguard',
  },
  {
    key: 'add-avoid-repo',
    description: 'Append a repo (owner/repo) to the soft-downrank avoid list.',
    settableVia: 'config',
    valueHint: 'owner/repo',
    trust: 'preference',
  },
  {
    key: 'remove-avoid-repo',
    description: 'Remove a repo from the soft-downrank avoid list.',
    settableVia: 'config',
    valueHint: 'owner/repo (must already be present)',
    trust: 'preference',
  },
  {
    key: 'add-boost-issue-type',
    description: 'Append an issue label type to the discovery ranking boost list.',
    settableVia: 'config',
    valueHint: 'issue label (e.g. bug)',
    trust: 'preference',
  },
  {
    key: 'remove-boost-issue-type',
    description: 'Remove an issue label type from the discovery ranking boost list.',
    settableVia: 'config',
    valueHint: 'issue label (must already be present)',
    trust: 'preference',
  },

  // ── Tooling ──────────────────────────────────────────────────────────
  {
    key: 'issueListPath',
    description: 'Path to a text file of extra issue URLs to surface (per machine, not synced).',
    settableVia: 'both',
    valueHint: 'filesystem path',
    trust: 'path',
  },
  {
    key: 'skippedIssuesPath',
    description: 'Path to the skipped-issues file (entries are permanent; per machine, not synced).',
    settableVia: 'setup',
    valueHint: 'filesystem path',
    trust: 'path',
  },
  {
    key: 'localRepoScanPaths',
    description:
      'Directories local-repos scans for clones (per machine, not synced). Empty clears it and the defaults apply.',
    settableVia: 'setup',
    valueHint: 'comma-separated list of directory paths',
    trust: 'path',
  },
  {
    key: 'diffTool',
    description: 'Default diff renderer for reviews.',
    settableVia: 'both',
    valueHint: 'one of: inline,sourcetree,vscode,custom',
    trust: 'preference',
    commandValues: ['custom'],
  },
  {
    key: 'diffToolCustomCommand',
    description: 'Shell command run when diffTool=custom; the repo path is appended as its last argument.',
    settableVia: 'both',
    valueHint: 'shell command (no placeholders; the repo path is appended)',
    trust: 'command',
  },

  // ── Behavior ─────────────────────────────────────────────────────────
  {
    key: 'squashByDefault',
    description:
      'Squash your local commits into one before the branch is pushed and the PR opened: true, false, or ask each time.',
    settableVia: 'setup',
    valueHint: 'true|false|ask',
    trust: 'preference',
  },
  {
    key: 'persistence',
    description: 'Where to store state.json — local file or GitHub Gist.',
    settableVia: 'setup',
    valueHint: 'one of: local,gist',
    trust: 'preference',
  },
  {
    key: 'autoExtractLearnings',
    description:
      'Extract per-repo learnings from freshly merged PRs automatically at /oss startup and overnight (#1696). false restores the extract_learnings action-menu item.',
    settableVia: 'setup',
    valueHint: 'true|false',
    trust: 'preference',
  },
  {
    key: 'autoFormatBeforePush',
    description:
      'Retired: not read by oss-autopilot since #1642. Accepted and stored for compatibility; will be removed in the next major version.',
    settableVia: 'setup',
    valueHint: 'true|false',
    trust: 'preference',
  },
  {
    key: 'trustOwnRepoWrites',
    description:
      'Retired: not read by oss-autopilot since #1642. Accepted and stored for compatibility; will be removed in the next major version.',
    settableVia: 'setup',
    valueHint: 'true|false',
    trust: 'preference',
  },
  {
    key: 'healthCheckFreshnessMinutes',
    description:
      'Retired: not read by oss-autopilot since #1642. Accepted and stored for compatibility; will be removed in the next major version.',
    settableVia: 'setup',
    valueHint: 'positive integer',
    trust: 'preference',
  },
  {
    key: 'reviewMaxPasses',
    description:
      'Convergence cap for the multi-agent review loop in workflows/dispatch-review.md. Optional; falls back to per-mode defaults (5 for diff, 3 for plan) when unset (#1275).',
    settableVia: 'setup',
    valueHint: 'positive integer',
    trust: 'preference',
  },

  // ── Setup-only completion flag ──────────────────────────────────────
  {
    key: 'complete',
    description:
      'Internal marker that initial setup has finished. Normally set by the wizard — `setup --set complete=true` is a manual override.',
    settableVia: 'setup',
    valueHint: 'true',
    trust: 'preference',
  },

  // ── Auto-managed (listed for auditability; not user-settable) ────────
  {
    key: 'starredRepos',
    description: 'Cache of the user’s starred repos. Refreshed automatically during discovery.',
    settableVia: 'auto',
    valueHint: '(managed internally)',
    trust: 'preference',
  },
  {
    key: 'starredReposLastFetched',
    description: 'Timestamp of the last starredRepos refresh.',
    settableVia: 'auto',
    valueHint: '(managed internally)',
    trust: 'preference',
  },
];

const KEY_INDEX: ReadonlyMap<string, ConfigKeyDef> = new Map(CONFIG_KEY_REGISTRY.map((def) => [def.key, def]));

export function isKnownKey(key: string): boolean {
  return KEY_INDEX.has(key);
}

export function getKeyDef(key: string): ConfigKeyDef | undefined {
  return KEY_INDEX.get(key);
}

/**
 * The trust tier of writing `value` to `key` (see {@link ConfigTrust}).
 * Unknown keys read as `preference`; the commands reject them anyway.
 */
export function getKeyTrust(key: string, value?: string): ConfigTrust {
  const def = KEY_INDEX.get(key);
  if (value !== undefined && def?.commandValues?.includes(value)) return 'command';
  return def?.trust ?? 'preference';
}

/** Keys accepted by the `setup --set` command (includes `both`). */
export function getSetupKeys(): readonly string[] {
  return CONFIG_KEY_REGISTRY.filter((d) => d.settableVia === 'setup' || d.settableVia === 'both').map((d) => d.key);
}

/** Keys accepted by the `config <key> <value>` command (includes `both`). */
export function getConfigKeys(): readonly string[] {
  return CONFIG_KEY_REGISTRY.filter((d) => d.settableVia === 'config' || d.settableVia === 'both').map((d) => d.key);
}

/** Classic iterative Levenshtein. O(n*m) time, O(min(n,m)) space. */
function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  // Ensure b is the shorter (minimizes row width).
  if (a.length < b.length) [a, b] = [b, a];
  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1, // deletion
        curr[j - 1] + 1, // insertion
        prev[j - 1] + cost, // substitution
      );
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
}

/**
 * Find the closest known key for a typo, limited to keys accepted by the given
 * CLI surface. Returns `undefined` when no key is close enough (threshold ≤2
 * edits, case-insensitive) — better to say nothing than suggest a wild guess.
 */
export function suggestKey(key: string, surface: 'setup' | 'config'): string | undefined {
  const candidates = surface === 'setup' ? getSetupKeys() : getConfigKeys();
  const lower = key.toLowerCase();
  let best: { key: string; distance: number } | undefined;
  for (const candidate of candidates) {
    const d = levenshtein(lower, candidate.toLowerCase());
    if (best === undefined || d < best.distance) {
      best = { key: candidate, distance: d };
    }
  }
  if (!best) return undefined;
  // Allow up to 2 edits, or 3 when the typo is long (≥8 chars) — forgives one swap + one drop.
  const threshold = key.length >= 8 ? 3 : 2;
  return best.distance <= threshold ? best.key : undefined;
}

/** Format an "unknown key" error, appending a did-you-mean suggestion when confident. */
export function formatUnknownKeyError(key: string, surface: 'setup' | 'config'): string {
  const suggestion = suggestKey(key, surface);
  const base = surface === 'setup' ? `Unknown setting "${key}"` : `Unknown config key "${key}"`;
  if (suggestion) {
    return `${base}. Did you mean "${suggestion}"? Run \`oss-autopilot config --list-keys\` to see all keys.`;
  }
  return `${base}. Run \`oss-autopilot config --list-keys\` to see all keys.`;
}
