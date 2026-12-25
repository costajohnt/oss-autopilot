/**
 * Setup command
 * Interactive setup / configuration
 */

import {
  getStateManager,
  type StateManager,
  DEFAULT_CONFIG,
  formatUnknownKeyError,
  getKeyTrust,
  getSetupKeys,
  maybeCheckpoint,
} from '../core/index.js';
import { ValidationError, assertAttended } from '../core/errors.js';
import { MACHINE_PATH_KEYS, assertSafeMachinePath, setMachinePath, setMachineScanPaths } from '../core/local-config.js';
import { runStateUnlink } from './state-cmd.js';
import { validateGitHubUsername } from './validation.js';
import { PROJECT_CATEGORIES, type AgentConfig, ISSUE_SCOPES, DIFF_TOOLS } from '../core/types.js';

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
  // Number('') is 0, so an empty value would be stored as a real setting.
  if (value.trim() === '' || !Number.isInteger(parsed) || parsed < 0) {
    throw new ValidationError(`Invalid value for ${settingName}: "${value}". Must be a non-negative integer.`);
  }
  return parsed;
}

/** The one parser for true/false settings (#2154): any other word is refused, never read as one of the two. */
function parseBoolean(value: string, settingName: string): boolean {
  if (value !== 'true' && value !== 'false') {
    throw new ValidationError(`Invalid value for ${settingName}: "${value}". Must be "true" or "false".`);
  }
  return value === 'true';
}

function parseSquashByDefault(value: string): boolean | 'ask' {
  if (value === 'ask') return 'ask';
  if (value !== 'true' && value !== 'false') {
    throw new ValidationError(`Invalid value for squashByDefault: "${value}". Must be "true", "false" or "ask".`);
  }
  return value === 'true';
}

/** Highest repo score (docs/repo-scores.md); a threshold above it would hide every repo. */
const MAX_REPO_SCORE = 10;

function parseRepoScoreThreshold(value: string): number {
  const threshold = Number(value);
  if (value.trim() === '' || !Number.isInteger(threshold) || threshold < 0 || threshold > MAX_REPO_SCORE) {
    throw new ValidationError(
      `Invalid value for minRepoScoreThreshold: "${value}". Must be an integer from 0 to ${MAX_REPO_SCORE}.`,
    );
  }
  return threshold;
}

function parseDiffTool(value: string): string {
  if (!(DIFF_TOOLS as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid diffTool "${value}". Valid: ${DIFF_TOOLS.join(', ')}`);
  }
  return value;
}

/** Split a comma-separated value, without empty or repeated entries. An empty value is an empty list. */
function parseList(value: string): string[] {
  const entries = value.split(',').map((entry) => entry.trim());
  return [...new Set(entries.filter(Boolean))];
}

function listForOutput(entries: readonly string[]): string {
  return entries.length > 0 ? entries.join(', ') : '(empty)';
}

/** A list value with its invalid entries left out; `warnings` names them. */
interface ParsedList {
  valid: string[];
  warnings: string[];
}

/** Refuse a value whose every entry is invalid: storing what is left would empty the list over a typo (#2182). */
function requireValidEntry(key: string, parsed: ParsedList): ParsedList {
  if (parsed.valid.length === 0 && parsed.warnings.length > 0) {
    throw new ValidationError(`${key} was not changed: no valid entry. ${parsed.warnings.join(' ')}`);
  }
  return parsed;
}

/** Parse `projectCategories` or `scope`, whose entries come from a fixed set. */
function parseChoices(key: 'projectCategories' | 'scope', value: string): ParsedList {
  const choices: readonly string[] = key === 'scope' ? ISSUE_SCOPES : PROJECT_CATEGORIES;
  const label = key === 'scope' ? 'issue scopes' : 'project categories';
  const entries = parseList(value);
  const invalid = entries.filter((entry) => !choices.includes(entry));
  return requireValidEntry(key, {
    valid: entries.filter((entry) => choices.includes(entry)),
    warnings: invalid.length > 0 ? [`Unknown ${label}: ${invalid.join(', ')}. Valid: ${choices.join(', ')}`] : [],
  });
}

/** Parse `preferredOrgs` or `untrackedOrgs` into lowercase org names. */
function parseOrgs(key: string, value: string): ParsedList {
  const valid = new Set<string>();
  const warnings: string[] = [];
  for (const org of parseList(value)) {
    if (org.includes('/')) {
      warnings.push(`"${org}" looks like a repo path. Use org name only (e.g., "vercel" not "vercel/next.js").`);
    } else if (/^[\da-z](?:[\da-z-]*[\da-z])?$/i.test(org)) {
      valid.add(org.toLowerCase());
    } else {
      warnings.push(`"${org}" is not a valid GitHub organization name. Skipping.`);
    }
  }
  return requireValidEntry(key, { valid: [...valid], warnings });
}

/** `complete` only ever marks setup finished; anything else used to be ignored with a success. */
function assertCompleteTrue(value: string): void {
  if (value !== 'true') {
    throw new ValidationError(`complete was not changed: "${value}" is not a value it accepts (expected true).`);
  }
}

function parsePersistence(value: string): 'local' | 'gist' {
  if (value !== 'local' && value !== 'gist') {
    throw new ValidationError(`Invalid value for persistence: "${value}". Must be "local" or "gist".`);
  }
  return value;
}

/** Which model and server get the issue text is the user's choice, so an unattended run may not change it. */
function parseTriageSetting(value: string, key: string): string {
  assertAttended(`change ${key}`);
  let setting = value.trim();
  if (key === 'slmTriageHost' && setting !== '' && !(/^https?:\/\//i.test(setting) && URL.canParse(setting))) {
    throw new ValidationError(
      `Invalid value for slmTriageHost: "${value}". Must be an http(s) URL, for example http://192.168.1.20:11434.`,
    );
  }
  // Scout 1.14 appends `/api/chat` as is, and `//api/chat` fails without a word.
  while (setting.endsWith('/')) setting = setting.slice(0, -1);
  return setting;
}

/**
 * Value checks run before any pair is applied. A key whose value can be
 * refused belongs here, in {@link MACHINE_LOCAL_KEYS}, or in the safeguard
 * and pacing checks of {@link prevalidateSettings}.
 */
const VALUE_CHECKS: Readonly<Record<string, (value: string, key: string) => unknown>> = {
  username: (value) => validateGitHubUsername(value),
  maxActivePRs: parseNonNegativeInt,
  maxOpenPRsPerRepo: parseNonNegativeInt,
  maxOpenPRsColdRepo: parseNonNegativeInt,
  maxConcurrentImplementations: parseNonNegativeInt,
  minStars: parseNonNegativeInt,
  skipBroadWhenSufficientResults: parseNonNegativeInt,
  dormantDays: parsePositiveInt,
  approachingDays: parsePositiveInt,
  maxIssueAgeDays: parsePositiveInt,
  reviewMaxPasses: parsePositiveInt,
  persistence: parsePersistence,
  complexIssues: parseComplexIssues,
  autoExtractLearnings: parseBoolean,
  includeDocIssues: parseBoolean,
  squashByDefault: parseSquashByDefault,
  minRepoScoreThreshold: parseRepoScoreThreshold,
  diffTool: parseDiffTool,
  projectCategories: (value) => parseChoices('projectCategories', value),
  scope: (value) => parseChoices('scope', value),
  preferredOrgs: (value, key) => parseOrgs(key, value),
  untrackedOrgs: (value, key) => parseOrgs(key, value),
  slmTriageModel: parseTriageSetting,
  slmTriageHost: parseTriageSetting,
  complete: assertCompleteTrue,
};

/**
 * Compare the two dormancy thresholds as they will be once `settings` are
 * applied, whatever order the pairs come in. Both count days of silence, so
 * an `approachingDays` at or above `dormantDays` never takes effect (#2182).
 * Refused when `settings` sets it. When only `dormantDays` was lowered past
 * the stored value the result is a warning, because the setup wizard sets the
 * two one after the other.
 */
function checkDormancy(settings: readonly string[], config: Readonly<AgentConfig>): string | undefined {
  const given = new Map(settings.map((setting) => [setting.split('=', 1)[0], setting.slice(setting.indexOf('=') + 1)]));
  const dormantValue = given.get('dormantDays');
  const approachingValue = given.get('approachingDays');
  if (dormantValue === undefined && approachingValue === undefined) return undefined;

  const dormant =
    dormantValue === undefined ? config.dormantThresholdDays : parsePositiveInt(dormantValue, 'dormantDays');
  const approaching =
    approachingValue === undefined
      ? config.approachingDormantDays
      : parsePositiveInt(approachingValue, 'approachingDays');
  if (approaching < dormant) return undefined;
  if (approachingValue !== undefined) {
    throw new ValidationError(
      `Invalid value for approachingDays: "${approachingValue}". It counts days of inactivity, so it must be below dormantDays (${dormant}).`,
    );
  }
  return (
    `approachingDays (${approaching}) is not below dormantDays (${dormant}), so no PR will be flagged as ` +
    'approaching dormant. Set approachingDays to a lower number.'
  );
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
 * Refuse, during an unattended run, writing a setting of the `path` or
 * `command` trust tier (#2251). The `safeguard` tier has its own checks,
 * because an unattended run may still tighten a safeguard.
 */
export function assertTierAttended(key: string, value: string): void {
  const trust = getKeyTrust(key, value);
  if (trust === 'path' || trust === 'command') assertAttended(`set ${key}`);
}

/**
 * Refuse unknown keys, values a setting cannot store (#2154, #2182), path
 * values with a shell metacharacter (#1934), and an unattended run setting a
 * path or a command (#2251) or shrinking aiPolicyBlocklist (#2036), before any
 * pair is applied.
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
    // Without this, `--set languages` would read as `languages=` and clear the list.
    if (!setting.includes('=')) {
      throw new ValidationError(`Invalid setting "${setting}". Expected ${key}=<value>.`);
    }
    assertTierAttended(key, setting.slice(key.length + 1));
    VALUE_CHECKS[key]?.(setting.slice(key.length + 1), key);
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

    // Pre-validate before mutating anything. `stateManager.batch()` undoes state
    // changes when a later pair is refused (#2159), but not a path already
    // written to this machine's local file.
    prevalidateSettings(options.set, config);
    const isOnGist = config.persistence !== 'local' || stateManager.isGistMode();
    let isUnlinking = false;
    // Only the last pair of a repeated key: maybeCheckpoint runs the set again,
    // and `cap=4 cap=2` would then refuse 4 against the 2 it stored itself.
    const settings = [...new Map(options.set.map((setting) => [setting.split('=', 1)[0], setting])).values()];

    // Named so the Gist conflict path can re-apply the same settings on a
    // refreshed baseline (maybeCheckpoint below).
    const applySettings = (): void => {
      warnings.length = 0;
      // First, so a refusal applies nothing, also on a refreshed baseline.
      const current = stateManager.getState().config;
      prevalidateSettings(settings, current);
      const dormancyWarning = checkDormancy(settings, current);
      if (dormancyWarning) warnings.push(dormancyWarning);
      for (const setting of settings) {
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
          case 'languages':
          case 'labels':
          case 'boostIssueTypes': {
            // Free-form entries; an empty value clears the list.
            const entries = parseList(value);
            stateManager.updateConfig({ [key]: entries });
            results[key] = listForOutput(entries);
            break;
          }
          case 'squashByDefault': {
            const squash = parseSquashByDefault(value);
            stateManager.updateConfig({ squashByDefault: squash });
            results[key] = String(squash);
            break;
          }
          case 'minStars': {
            const stars = parseNonNegativeInt(value, key);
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
            const threshold = parseRepoScoreThreshold(value);
            stateManager.updateConfig({ minRepoScoreThreshold: threshold });
            results[key] = String(threshold);
            break;
          }
          case 'autoExtractLearnings':
          case 'includeDocIssues': {
            const enabled = parseBoolean(value, key);
            stateManager.updateConfig({ [key]: enabled });
            results[key] = String(enabled);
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
          case 'projectCategories':
          case 'preferredOrgs':
          case 'untrackedOrgs': {
            const parsed = key === 'projectCategories' ? parseChoices(key, value) : parseOrgs(key, value);
            warnings.push(...parsed.warnings);
            stateManager.updateConfig({ [key]: parsed.valid });
            results[key] = listForOutput(parsed.valid);
            break;
          }
          case 'scope': {
            const parsed = parseChoices(key, value);
            warnings.push(...parsed.warnings);
            stateManager.updateConfig({ scope: parsed.valid.length > 0 ? parsed.valid : undefined });
            results[key] = parsed.valid.length > 0 ? parsed.valid.join(', ') : '(empty — using labels only)';
            break;
          }
          case 'persistence': {
            const persistence = parsePersistence(value);
            results[key] = persistence;
            isUnlinking = persistence === 'local' && isOnGist;
            // Leaving the Gist is runStateUnlink's job, below: the setting alone
            // would be synced to other machines and not switch this one (#2157).
            if (!isUnlinking) stateManager.updateConfig({ persistence });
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
            const tool = parseDiffTool(value);
            stateManager.updateConfig({ diffTool: tool });
            results[key] = tool;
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
          case 'slmTriageModel':
          case 'slmTriageHost': {
            const setting = parseTriageSetting(value, key);
            stateManager.updateConfig({ [key]: setting });
            results[key] = setting || '(cleared)';
            break;
          }
          case 'reviewMaxPasses': {
            const passes = parsePositiveInt(value, 'reviewMaxPasses');
            stateManager.updateConfig({ reviewMaxPasses: passes });
            results[key] = String(passes);
            break;
          }
          case 'complete': {
            assertCompleteTrue(value);
            stateManager.markSetupComplete();
            results[key] = 'true';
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
    // a call that sets nothing else has nothing to push. Nor does one that only leaves the Gist.
    const isOnlyUnlinking = isUnlinking && options.set.every((setting) => setting.startsWith('persistence='));
    const gistSyncWarning =
      isOnlyUnlinking || isMachineLocalOnly(options.set)
        ? null
        : await maybeCheckpoint(stateManager, MODULE, () => stateManager.batch(applySettings));
    if (isUnlinking) {
      const { localStatePath, warning } = await runStateUnlink();
      if (warning) warnings.push(warning);
      warnings.push(
        `Gist sync is off on this machine; its state is now in ${localStatePath}. The Gist was not deleted, and other ` +
          'machines keep using it. A running dashboard or MCP server switches with its next request.',
      );
    }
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
        prompt:
          'After how many days of inactivity should we warn that a PR is approaching dormancy? (must be below dormantDays)',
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
