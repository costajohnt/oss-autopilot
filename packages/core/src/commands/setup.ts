/**
 * Setup command
 * Interactive setup / configuration
 */

import {
  getStateManager,
  type StateManager,
  DEFAULT_CONFIG,
  formatUnknownKeyError,
  getSetupKeys,
  maybeCheckpoint,
} from '../core/index.js';
import { ValidationError, assertAttended } from '../core/errors.js';
import { MACHINE_PATH_KEYS, assertSafeMachinePath, setMachinePath, setMachineScanPaths } from '../core/local-config.js';
import { validateGitHubUsername } from './validation.js';
import {
  PROJECT_CATEGORIES,
  type AgentConfig,
  type ProjectCategory,
  ISSUE_SCOPES,
  type IssueScope,
  DIFF_TOOLS,
} from '../core/types.js';

const MODULE = 'setup';

/** Parse and validate a positive integer setting value. */
function parsePositiveInt(value: string, settingName: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new ValidationError(`Invalid value for ${settingName}: "${value}". Must be a positive integer.`);
  }
  return parsed;
}

function parseNonNegativeInt(value: string, settingName: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new ValidationError(`Invalid value for ${settingName}: "${value}". Must be a non-negative integer.`);
  }
  return parsed;
}

interface SetupOptions {
  reset?: boolean;
  set?: string[];
}

export interface SetupSetOutput {
  success: true;
  settings: Record<string, string>;
  warnings?: string[];
  /** Set when the post-mutation Gist checkpoint failed; the local mutation succeeded (#1440). */
  gistSyncWarning?: string;
}

export interface SetupCompleteOutput {
  setupComplete: true;
  config: {
    githubUsername: string;
    maxActivePRs: number;
    dormantThresholdDays: number;
    approachingDormantDays: number;
    languages: string[];
    labels: string[];
    /** As stored: may hold values a newer release added (#2005). */
    projectCategories: string[];
    preferredOrgs: string[];
    scope: string[];
    persistence: 'local' | 'gist';
  };
}

export interface SetupPrompt {
  setting: string;
  prompt: string;
  current: string | number | string[] | null;
  required?: boolean;
  default?: string | number | string[];
  type?: string;
}

export interface SetupRequiredOutput {
  setupRequired: true;
  prompts: SetupPrompt[];
}

export type SetupOutput = SetupSetOutput | SetupCompleteOutput | SetupRequiredOutput;

export interface CheckSetupOutput {
  setupComplete: boolean;
  username: string;
}

function parseComplexIssues(value: string): 'off' | 'warm' {
  if (value !== 'off' && value !== 'warm') {
    throw new ValidationError(`Invalid value for complexIssues: "${value}". Must be "off" or "warm".`);
  }
  return value;
}

/** Settings kept in this machine's local file, never synced (#1950, #2010). */
const MACHINE_LOCAL_KEYS: ReadonlySet<string> = new Set([...MACHINE_PATH_KEYS, 'localRepoScanPaths']);

/**
 * Refuse unknown keys, path values with a shell metacharacter (#1934), and
 * an unattended run shrinking aiPolicyBlocklist (#2036), before any pair is
 * applied.
 */
function prevalidateSettings(settings: string[], config: Readonly<AgentConfig>): void {
  const knownKeys = new Set(getSetupKeys());
  // Each safeguard pair is checked against the list the pairs before it
  // leave, so a repeated key cannot shrink the list in two steps.
  const lists: Record<SafeguardList, readonly string[]> = {
    aiPolicyBlocklist: config.aiPolicyBlocklist ?? [],
    keepForks: config.keepForks ?? [],
  };
  for (const setting of settings) {
    const [key] = setting.split('=', 1);
    if (!knownKeys.has(key)) {
      throw new ValidationError(formatUnknownKeyError(key, 'setup'));
    }
    if (MACHINE_LOCAL_KEYS.has(key)) {
      assertSafeMachinePath(key, setting.slice(key.length + 1));
    }
    if (isSafeguardList(key)) {
      const parsed = parseBlocklist(setting.slice(key.length + 1));
      assertBlocklistKept(key, lists[key], parsed);
      lists[key] = parsed.stored ?? lists[key];
    }
    if (isPacingKey(key)) {
      assertPacingKept(key, config[key], parsePacingCap(setting.slice(key.length + 1), key));
    }
  }
}

interface ParsedBlocklist {
  /** Entries in `owner/repo` form, whitespace removed. */
  valid: string[];
  /** Entries that are not, as typed. */
  invalid: string[];
  /** What the setting stores: `valid`, or undefined when every entry was invalid and the list is left as is. */
  stored: string[] | undefined;
}

/** The owner/repo lists that protect something; an unattended run may add to them, never remove (#2036, #1912). */
const SAFEGUARD_LISTS = ['aiPolicyBlocklist', 'keepForks'] as const;
type SafeguardList = (typeof SAFEGUARD_LISTS)[number];

function isSafeguardList(key: string): key is SafeguardList {
  return (SAFEGUARD_LISTS as readonly string[]).includes(key);
}

/** Split an `aiPolicyBlocklist` or `keepForks` value the way the setting stores it. */
function parseBlocklist(value: string): ParsedBlocklist {
  const entries = value
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const entry of entries) {
    const normalized = entry.replaceAll(/\s+/g, '');
    if (/^[\w.-]+\/[\w.-]+$/.test(normalized)) {
      valid.push(normalized);
    } else {
      invalid.push(entry);
    }
  }
  return { valid, invalid, stored: valid.length === 0 && entries.length > 0 ? undefined : valid };
}

/**
 * Refuse, during an unattended run, an `aiPolicyBlocklist` or `keepForks`
 * value whose stored list leaves out a repo now on the list (#2036, #1912).
 * Each repo on the blocklist is a ban and each on keepForks is a fork
 * fork-prune must not delete, and the list is replaced whole, so `key=`
 * lifts them all. `policy set` and `policy reset` refuse unattended runs for
 * the same reason. Adding repos is still allowed. Entries compare
 * case-insensitively, the way both lists are matched.
 */
function assertBlocklistKept(key: SafeguardList, current: readonly string[], parsed: ParsedBlocklist): void {
  if (parsed.stored === undefined) return;
  const next = new Set(parsed.stored.map((repo) => repo.toLowerCase()));
  if (current.some((repo) => !next.has(repo.toLowerCase()))) {
    assertAttended(`remove repos from ${key}`);
  }
}

/**
 * Store an `aiPolicyBlocklist` or `keepForks` value. Invalid entries are
 * skipped with a warning; when every entry is invalid the list is left as is
 * (#1887). Checked again here, not only before the loop: a Gist conflict
 * re-applies on a refreshed list that may hold repos another machine added (#2036).
 */
function applySafeguardList(
  stateManager: ReturnType<typeof getStateManager>,
  key: SafeguardList,
  value: string,
  results: Record<string, string>,
  warnings: string[],
): void {
  const parsed = parseBlocklist(value);
  assertBlocklistKept(key, stateManager.getState().config[key] ?? [], parsed);
  if (parsed.invalid.length > 0) {
    warnings.push(`Warning: Skipping invalid entries (expected "owner/repo" format): ${parsed.invalid.join(', ')}`);
    results[`${key}_invalidEntries`] = parsed.invalid.join(', ');
  }
  if (parsed.stored === undefined) {
    const what = key === 'aiPolicyBlocklist' ? 'Blocklist' : key;
    warnings.push(`Warning: All entries were invalid. ${what} not updated.`);
    // No results entry: nothing was stored (#1887).
    return;
  }
  stateManager.updateConfig({ [key]: parsed.valid });
  results[key] = parsed.valid.length > 0 ? parsed.valid.join(', ') : '(empty)';
}

/** Whether `name` is a well-formed GitHub login, lower-case. */
function isLogin(name: string): boolean {
  return /^[\da-z](?:[\da-z-]*[\da-z])?$/.test(name);
}

/**
 * Store the `botAccounts` logins (#2192), lower-case and without a leading
 * `@`. Invalid ones are skipped with a warning; when every one is invalid the
 * list is left as is (#1887).
 */
function applyBotAccounts(
  stateManager: StateManager,
  value: string,
  results: Record<string, string>,
  warnings: string[],
): void {
  const entries = value
    .split(',')
    .map((name) => name.trim().replace(/^@/, '').toLowerCase())
    .filter(Boolean);
  const accounts = [...new Set(entries.filter((name) => isLogin(name)))];
  const invalid = entries.filter((name) => !isLogin(name));
  if (invalid.length > 0) warnings.push(`Warning: Skipping invalid GitHub logins: ${invalid.join(', ')}`);
  if (accounts.length === 0 && invalid.length > 0) {
    warnings.push('Warning: All entries were invalid. botAccounts not updated.');
    // No results entry: nothing was stored (#1887).
    return;
  }
  stateManager.updateConfig({ botAccounts: accounts });
  results.botAccounts = accounts.length > 0 ? accounts.join(', ') : '(empty)';
}

const PACING_KEYS = ['maxNewPrsPerDay', 'maxNewForksPerDay'] as const;
type PacingKey = (typeof PACING_KEYS)[number];

function isPacingKey(key: string): key is PacingKey {
  return (PACING_KEYS as readonly string[]).includes(key);
}

/** A pacing cap value: empty or 0 clears it (undefined), else a positive integer. */
function parsePacingCap(value: string, key: string): number | undefined {
  return value === '' ? undefined : parseNonNegativeInt(value, key) || undefined;
}

/**
 * Refuse, during an unattended run, raising or clearing a pacing cap that is
 * set (#1911): the cap limits how many PRs and forks the tool opens, so only
 * the user lifts it, as with the AI-policy ban list (#2036). Lowering or
 * setting a first cap is allowed.
 */
function assertPacingKept(key: PacingKey, current: number | undefined, next: number | undefined): void {
  if (current && (next === undefined || next > current)) {
    assertAttended(`raise or clear ${key}`);
  }
}

/** Set or clear a pacing cap; returns what was stored, for the output. */
function applyPacingCap(stateManager: StateManager, key: PacingKey, value: string): string {
  const cap = parsePacingCap(value, key);
  // Again here: a Gist conflict re-applies on a refreshed config.
  assertPacingKept(key, stateManager.getState().config[key], cap);
  stateManager.updateConfig({ [key]: cap });
  return cap === undefined ? '(no cap)' : String(cap);
}

/** True when every `key=value` names a path kept in this machine's local file. */
function isMachineLocalOnly(settings: string[]): boolean {
  return settings.every((setting) => MACHINE_LOCAL_KEYS.has(setting.split('=', 1)[0]));
}

/** Warning for the config keys retired in #1948: still accepted and stored, never read. */
function retiredKeyWarning(key: string): string {
  return `${key} is retired and not read by oss-autopilot; it is kept for compatibility`;
}

/**
 * Interactive setup wizard or direct setting application.
 *
 * Three modes:
 * 1. `--set key=value` — Apply settings directly
 * 2. Setup complete — Return current config
 * 3. Setup required — Return prompts for interactive setup
 *
 * @param options - Setup options
 * @param options.reset - Force re-setup even if already complete
 * @param options.set - Key=value pairs to apply directly
 * @returns Setup result (applied settings, current config, or setup prompts)
 */
export async function runSetup(options: SetupOptions): Promise<SetupOutput> {
  const stateManager = getStateManager();
  const config = stateManager.getState().config;

  // Handle --set mode: apply settings directly
  if (options.set && options.set.length > 0) {
    const results: Record<string, string> = {};
    const warnings: string[] = [];

    // Pre-validate every key before mutating state. `stateManager.batch()` only
    // defers the disk write — it does not snapshot in-memory state, so throwing
    // mid-loop would leave earlier successful updates applied in memory (a real
    // issue for long-running consumers like the MCP server and dashboard that
    // share the StateManager singleton across requests).
    prevalidateSettings(options.set, config);

    // Named so the Gist conflict path can re-apply the same settings on a
    // refreshed baseline (maybeCheckpoint below).
    const applySettings = (): void => {
      warnings.length = 0;
      for (const setting of options.set!) {
        const [key, ...valueParts] = setting.split('=');
        const value = valueParts.join('=');

        if (isSafeguardList(key)) {
          applySafeguardList(stateManager, key, value, results, warnings);
          continue;
        }
        if (isPacingKey(key)) {
          results[key] = applyPacingCap(stateManager, key, value);
          continue;
        }
        if (key === 'botAccounts') {
          applyBotAccounts(stateManager, value, results, warnings);
          continue;
        }
        switch (key) {
          case 'username': {
            validateGitHubUsername(value);
            stateManager.updateConfig({ githubUsername: value });
            results[key] = value;
            break;
          }
          case 'maxActivePRs':
          case 'maxOpenPRsPerRepo':
          case 'maxOpenPRsColdRepo':
          case 'maxConcurrentImplementations': {
            const limit = parseNonNegativeInt(value, key);
            stateManager.updateConfig({ [key]: limit });
            results[key] = String(limit);
            break;
          }
          case 'dormantDays': {
            const dormant = parsePositiveInt(value, 'dormantDays');
            stateManager.updateConfig({ dormantThresholdDays: dormant });
            results[key] = String(dormant);
            break;
          }
          case 'approachingDays': {
            const approaching = parsePositiveInt(value, 'approachingDays');
            stateManager.updateConfig({ approachingDormantDays: approaching });
            results[key] = String(approaching);
            break;
          }
          case 'languages': {
            stateManager.updateConfig({ languages: value.split(',').map((l) => l.trim()) });
            results[key] = value;
            break;
          }
          case 'labels': {
            stateManager.updateConfig({ labels: value.split(',').map((l) => l.trim()) });
            results[key] = value;
            break;
          }
          case 'squashByDefault': {
            if (value === 'ask') {
              stateManager.updateConfig({ squashByDefault: 'ask' });
              results[key] = 'ask';
            } else {
              stateManager.updateConfig({ squashByDefault: value !== 'false' });
              results[key] = value === 'false' ? 'false' : 'true';
            }
            break;
          }
          case 'minStars': {
            const stars = Number(value);
            if (!Number.isInteger(stars) || stars < 0) {
              throw new ValidationError(`Invalid value for minStars: "${value}". Must be a non-negative integer.`);
            }
            stateManager.updateConfig({ minStars: stars });
            results[key] = String(stars);
            break;
          }
          case 'maxIssueAgeDays': {
            const days = parsePositiveInt(value, 'maxIssueAgeDays');
            stateManager.updateConfig({ maxIssueAgeDays: days });
            results[key] = String(days);
            break;
          }
          case 'minRepoScoreThreshold': {
            const threshold = Number(value);
            if (!Number.isInteger(threshold) || threshold < 0) {
              throw new ValidationError(
                `Invalid value for minRepoScoreThreshold: "${value}". Must be a non-negative integer.`,
              );
            }
            stateManager.updateConfig({ minRepoScoreThreshold: threshold });
            results[key] = String(threshold);
            break;
          }
          case 'autoExtractLearnings': {
            if (value !== 'true' && value !== 'false') {
              throw new ValidationError(
                `Invalid value for autoExtractLearnings: "${value}". Must be "true" or "false".`,
              );
            }
            const enabled = value === 'true';
            stateManager.updateConfig({ autoExtractLearnings: enabled });
            results[key] = String(enabled);
            break;
          }
          case 'autoFormatBeforePush': {
            if (value !== 'true' && value !== 'false') {
              throw new ValidationError(
                `Invalid value for autoFormatBeforePush: "${value}". Must be "true" or "false".`,
              );
            }
            const enabled = value === 'true';
            stateManager.updateConfig({ autoFormatBeforePush: enabled });
            results[key] = String(enabled);
            warnings.push(retiredKeyWarning(key));
            break;
          }
          case 'trustOwnRepoWrites': {
            if (value !== 'true' && value !== 'false') {
              throw new ValidationError(`Invalid value for trustOwnRepoWrites: "${value}". Must be "true" or "false".`);
            }
            const trusted = value === 'true';
            stateManager.updateConfig({ trustOwnRepoWrites: trusted });
            results[key] = String(trusted);
            warnings.push(retiredKeyWarning(key));
            break;
          }
          case 'includeDocIssues': {
            stateManager.updateConfig({ includeDocIssues: value === 'true' });
            results[key] = value === 'true' ? 'true' : 'false';
            break;
          }
          case 'avoidRepos': {
            // Same owner/repo validation as aiPolicyBlocklist: skip (and warn
            // about) malformed entries instead of failing the whole set.
            const entries = value
              .split(',')
              .map((r) => r.trim())
              .filter(Boolean);
            const valid: string[] = [];
            const invalid: string[] = [];
            for (const entry of entries) {
              const normalized = entry.replaceAll(/\s+/g, '');
              if (/^[\w.-]+\/[\w.-]+$/.test(normalized)) {
                valid.push(normalized);
              } else {
                invalid.push(entry);
              }
            }
            if (invalid.length > 0) {
              warnings.push(`Warning: Skipping invalid entries (expected "owner/repo" format): ${invalid.join(', ')}`);
            }
            if (valid.length === 0 && entries.length > 0) {
              warnings.push('Warning: All entries were invalid. avoidRepos not updated.');
              // No results entry: nothing was stored (#1887).
              break;
            }
            const dedupedRepos = [...new Set(valid)];
            stateManager.updateConfig({ avoidRepos: dedupedRepos });
            results[key] = dedupedRepos.length > 0 ? dedupedRepos.join(', ') : '(empty)';
            break;
          }
          case 'boostIssueTypes': {
            // Free-form issue labels (scout matches them case-insensitively);
            // an empty value clears the list.
            const types = [
              ...new Set(
                value
                  .split(',')
                  .map((t) => t.trim())
                  .filter(Boolean),
              ),
            ];
            stateManager.updateConfig({ boostIssueTypes: types });
            results[key] = types.length > 0 ? types.join(', ') : '(empty)';
            break;
          }
          case 'projectCategories': {
            const categories = value
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean);
            const validCategories: ProjectCategory[] = [];
            const invalidCategories: string[] = [];
            for (const cat of categories) {
              if ((PROJECT_CATEGORIES as readonly string[]).includes(cat)) {
                validCategories.push(cat as ProjectCategory);
              } else {
                invalidCategories.push(cat);
              }
            }
            if (invalidCategories.length > 0) {
              warnings.push(
                `Unknown project categories: ${invalidCategories.join(', ')}. Valid: ${PROJECT_CATEGORIES.join(', ')}`,
              );
            }
            const dedupedCategories = [...new Set(validCategories)];
            stateManager.updateConfig({ projectCategories: dedupedCategories });
            results[key] = dedupedCategories.length > 0 ? dedupedCategories.join(', ') : '(empty)';
            break;
          }
          case 'preferredOrgs':
          case 'untrackedOrgs': {
            const orgs = value
              .split(',')
              .map((o) => o.trim())
              .filter(Boolean);
            const validOrgs: string[] = [];
            for (const org of orgs) {
              if (org.includes('/')) {
                warnings.push(
                  `"${org}" looks like a repo path. Use org name only (e.g., "vercel" not "vercel/next.js").`,
                );
              } else if (/^[\da-z](?:[\da-z-]*[\da-z])?$/i.test(org)) {
                validOrgs.push(org.toLowerCase());
              } else {
                warnings.push(`"${org}" is not a valid GitHub organization name. Skipping.`);
              }
            }
            const dedupedOrgs = [...new Set(validOrgs)];
            stateManager.updateConfig({ [key]: dedupedOrgs });
            results[key] = dedupedOrgs.length > 0 ? dedupedOrgs.join(', ') : '(empty)';
            break;
          }
          case 'scope': {
            const scopeValues = value
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean);
            const validScopes: IssueScope[] = [];
            const invalidScopes: string[] = [];
            for (const s of scopeValues) {
              if ((ISSUE_SCOPES as readonly string[]).includes(s)) {
                validScopes.push(s as IssueScope);
              } else {
                invalidScopes.push(s);
              }
            }
            if (invalidScopes.length > 0) {
              warnings.push(`Unknown issue scopes: ${invalidScopes.join(', ')}. Valid: ${ISSUE_SCOPES.join(', ')}`);
            }
            const dedupedScopes = [...new Set(validScopes)];
            stateManager.updateConfig({ scope: dedupedScopes.length > 0 ? dedupedScopes : undefined });
            results[key] = dedupedScopes.length > 0 ? dedupedScopes.join(', ') : '(empty — using labels only)';
            break;
          }
          case 'persistence': {
            if (value !== 'local' && value !== 'gist') {
              throw new ValidationError(`Invalid value for persistence: "${value}". Must be "local" or "gist".`);
            }
            stateManager.updateConfig({ persistence: value });
            results[key] = value;
            break;
          }
          case 'issueListPath':
          case 'skippedIssuesPath': {
            results[key] = setMachinePath(key, value || undefined) || '(cleared)';
            break;
          }
          case 'localRepoScanPaths': {
            results[key] = setMachineScanPaths(value).join(', ') || '(cleared, using defaults)';
            break;
          }
          case 'diffTool': {
            if (!(DIFF_TOOLS as readonly string[]).includes(value)) {
              warnings.push(`Invalid diffTool "${value}". Valid: ${DIFF_TOOLS.join(', ')}`);
              break;
            }
            stateManager.updateConfig({ diffTool: value });
            results[key] = value;
            break;
          }
          case 'diffToolCustomCommand': {
            stateManager.updateConfig({ diffToolCustomCommand: value || undefined });
            results[key] = value || '(cleared)';
            break;
          }
          case 'skipBroadWhenSufficientResults': {
            // 0 is valid and meaningful ("always run the broad phase"), so this
            // key allows zero unlike the positive-int keys above.
            const threshold = parseNonNegativeInt(value, 'skipBroadWhenSufficientResults');
            stateManager.updateConfig({ skipBroadWhenSufficientResults: threshold });
            results[key] = String(threshold);
            break;
          }
          case 'complexIssues': {
            const mode = parseComplexIssues(value);
            stateManager.updateConfig({ complexIssues: mode });
            results[key] = mode;
            break;
          }
          case 'healthCheckFreshnessMinutes': {
            const minutes = parsePositiveInt(value, 'healthCheckFreshnessMinutes');
            stateManager.updateConfig({ healthCheckFreshnessMinutes: minutes });
            results[key] = String(minutes);
            warnings.push(retiredKeyWarning(key));
            break;
          }
          case 'reviewMaxPasses': {
            const passes = parsePositiveInt(value, 'reviewMaxPasses');
            stateManager.updateConfig({ reviewMaxPasses: passes });
            results[key] = String(passes);
            break;
          }
          case 'complete': {
            if (value === 'true') {
              stateManager.markSetupComplete();
              results[key] = 'true';
            }
            break;
          }
          default: {
            throw new ValidationError(formatUnknownKeyError(key, 'setup'));
          }
        }
      }
    };
    stateManager.batch(applySettings);

    // Push the settings mutation to the Gist in gist mode (no-op locally).
    // Without this the change only hits the local cache and the next
    // bootstrap reverts it from the Gist (#1440).
    // Path settings are written to this machine's local file only (#1950), so
    // a call that sets nothing else has nothing to push.
    const gistSyncWarning = isMachineLocalOnly(options.set)
      ? null
      : await maybeCheckpoint(stateManager, MODULE, () => stateManager.batch(applySettings));
    return {
      success: true,
      settings: results,
      warnings: warnings.length > 0 ? warnings : undefined,
      ...(gistSyncWarning && { gistSyncWarning }),
    };
  }

  // Show setup status
  if (config.setupComplete && !options.reset) {
    return {
      setupComplete: true,
      config: {
        githubUsername: config.githubUsername,
        maxActivePRs: config.maxActivePRs,
        dormantThresholdDays: config.dormantThresholdDays,
        approachingDormantDays: config.approachingDormantDays,
        languages: config.languages,
        labels: config.labels,
        projectCategories: config.projectCategories ?? [],
        preferredOrgs: config.preferredOrgs ?? [],
        scope: config.scope ?? [],
        persistence: config.persistence === 'gist' ? 'gist' : 'local',
      },
    };
  }

  // Output setup prompts
  return {
    setupRequired: true,
    prompts: [
      {
        setting: 'username',
        prompt: 'What is your GitHub username?',
        current: config.githubUsername || null,
        required: true,
        type: 'string',
      },
      {
        setting: 'maxActivePRs',
        prompt: 'How many PRs do you want to work on at once?',
        current: config.maxActivePRs,
        default: 10,
        type: 'number',
      },
      {
        setting: 'dormantDays',
        prompt: 'After how many days of inactivity should a PR be considered dormant?',
        current: config.dormantThresholdDays,
        default: 30,
        type: 'number',
      },
      {
        setting: 'approachingDays',
        prompt: 'At how many days should we warn about approaching dormancy?',
        current: config.approachingDormantDays,
        default: 25,
        type: 'number',
      },
      {
        setting: 'languages',
        prompt: 'What programming languages do you want to contribute to?',
        current: config.languages,
        default: ['typescript', 'javascript'],
        type: 'list',
      },
      {
        setting: 'labels',
        prompt: 'What issue labels should we search for?',
        current: config.labels,
        default: ['good first issue', 'help wanted'],
        type: 'list',
      },
      {
        setting: 'scope',
        prompt:
          'What scope of issues do you want to discover? (beginner, intermediate, advanced — leave empty for default labels only)',
        current: config.scope ?? [],
        default: [],
        type: 'list',
      },
      {
        setting: 'aiPolicyBlocklist',
        prompt: 'Repos with anti-AI contribution policies to block (owner/repo, comma-separated)?',
        current: config.aiPolicyBlocklist ?? DEFAULT_CONFIG.aiPolicyBlocklist ?? null,
        default: ['matplotlib/matplotlib'],
        type: 'list',
      },
      {
        setting: 'projectCategories',
        prompt:
          'What types of projects interest you? (nonprofit, devtools, infrastructure, web-frameworks, data-ml, education)',
        current: config.projectCategories ?? [],
        default: [],
        type: 'list',
      },
      {
        setting: 'preferredOrgs',
        prompt: 'Any GitHub organizations to prioritize? (org names, comma-separated)',
        current: config.preferredOrgs ?? [],
        default: [],
        type: 'list',
      },
      {
        setting: 'persistence',
        prompt: 'Where should state be stored? "local" for file only, "gist" for GitHub Gist (survives device loss)',
        current: config.persistence ?? 'local',
        default: 'local',
        type: 'string',
      },
    ],
  };
}

/**
 * Check whether initial setup has been completed.
 * @returns Setup status and configured username
 */
// eslint-disable-next-line @typescript-eslint/require-await -- async keeps the Promise-returning contract callers rely on; the body has no await yet
export async function runCheckSetup(): Promise<CheckSetupOutput> {
  const stateManager = getStateManager();

  return {
    setupComplete: stateManager.isSetupComplete(),
    username: stateManager.getState().config.githubUsername,
  };
}
