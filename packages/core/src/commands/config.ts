/**
 * Config command
 * Shows or updates configuration
 */

import {
  CONFIG_KEY_REGISTRY,
  type ConfigKeyDef,
  formatUnknownKeyError,
  getKeyDef,
  getStateManager,
  maybeCheckpoint,
  type StateManager,
} from '../core/index.js';
import { ValidationError, assertAttended } from '../core/errors.js';
import {
  MACHINE_PATH_KEYS,
  getMachinePath,
  getMachinePathSource,
  getMachineScanPaths,
  setMachinePath,
} from '../core/local-config.js';
import { ISSUE_SCOPES, type IssueScope, DIFF_TOOLS } from '../core/types.js';
import type { ConfigOutput } from '../formatters/json.js';
import { assertTierAttended, runSetup } from './setup.js';
import { validateGitHubUsername } from './validation.js';

const MODULE = 'config';

interface ConfigOptions {
  key?: string;
  value?: string;
  listKeys?: boolean;
}

export interface ConfigSetOutput {
  success: true;
  key: string;
  value: string;
  /** Setup's warnings for a setup-scoped key, e.g. list entries it skipped. */
  warnings?: string[];
  /** Set when the post-mutation Gist checkpoint failed; the local mutation succeeded (#1440). */
  gistSyncWarning?: string;
}

export interface ConfigListKeysOutput {
  keys: readonly ConfigKeyDef[];
}

/** `config <key>` with no value: one setting as this machine uses it (#2201). */
export interface ConfigValueOutput {
  key: string;
  /**
   * The stored value, as `config` shows it; null when the setting is unset and
   * its default applies (`state` shows the persistence mode in effect).
   */
  value: unknown;
}

export type ConfigCommandOutput = ConfigOutput | ConfigSetOutput | ConfigListKeysOutput | ConfigValueOutput;

/** Keys whose name differs from the config field they set (see setup.ts). */
const KEY_FIELDS: Readonly<Record<string, string>> = {
  username: 'githubUsername',
  dormantDays: 'dormantThresholdDays',
  approachingDays: 'approachingDormantDays',
  complete: 'setupComplete',
};

/** The list each list mutator edits, so a read of the mutator can name what to read instead. */
const MUTATOR_LISTS: Readonly<Record<string, string>> = {
  'add-language': 'languages',
  'add-label': 'labels',
  'remove-label': 'labels',
  'add-scope': 'scope',
  'remove-scope': 'scope',
  'exclude-repo': 'excludeRepos',
  'exclude-org': 'excludeOrgs',
  'remove-exclude-repo': 'excludeRepos',
  'remove-exclude-org': 'excludeOrgs',
  'add-avoid-repo': 'avoidRepos',
  'remove-avoid-repo': 'avoidRepos',
  'add-boost-issue-type': 'boostIssueTypes',
  'remove-boost-issue-type': 'boostIssueTypes',
};

/** The lists the mutators edit: readable by name even while unset (`excludeOrgs` has no default). */
const MUTATED_LISTS: ReadonlySet<string> = new Set(Object.values(MUTATOR_LISTS));

/**
 * The current value of `key` (#2201): a registry key, a list a mutator edits
 * (`excludeRepos` has no key of its own), or any other stored config field by
 * its name. A list mutator such as `add-label` is an action, not a setting:
 * it says which to read.
 * @throws {ValidationError} For an unknown key or a list mutator.
 */
function readConfigKey(stateManager: StateManager, key: string): ConfigValueOutput {
  if (Object.hasOwn(MUTATOR_LISTS, key)) {
    const list = MUTATOR_LISTS[key];
    throw new ValidationError(
      `"${key}" changes the ${list} list: pass a value, or read the list with \`config ${list}\`.`,
    );
  }
  const shown = showConfig(stateManager.getState().config).config as Record<string, unknown>;
  const field = Object.hasOwn(KEY_FIELDS, key) ? KEY_FIELDS[key] : key;
  if (!getKeyDef(key) && !MUTATED_LISTS.has(key) && !Object.hasOwn(shown, field)) {
    throw new ValidationError(formatUnknownKeyError(key, 'config'));
  }
  return { key, value: shown[field] ?? null };
}

function validateScope(value: string): IssueScope {
  if (!(ISSUE_SCOPES as readonly string[]).includes(value)) {
    throw new ValidationError(`Invalid scope "${value}". Valid scopes: ${ISSUE_SCOPES.join(', ')}`);
  }
  return value as IssueScope;
}

/**
 * The config as this machine uses it: the two path settings show the value in
 * effect here (local file first, synced value as fallback), not whatever
 * another machine last synced (#1950). `machinePathSources` says where each
 * shown path comes from and is omitted when neither is configured.
 * `localRepoScanPaths` shows this machine's scan roots (source `set` or
 * `adopted`), and is omitted when the defaults are in use (#2010).
 */
function showConfig(config: ConfigOutput['config']): ConfigOutput {
  const shown = { ...config };
  const sources: NonNullable<ConfigOutput['machinePathSources']> = {};
  for (const key of MACHINE_PATH_KEYS) {
    const value = getMachinePath(key, config);
    if (value === undefined) delete shown[key];
    else shown[key] = value;
    const source = getMachinePathSource(key, config);
    if (source) sources[key] = source;
  }
  const scanPaths = getMachineScanPaths(config.localRepoScanPaths);
  if (scanPaths) {
    shown.localRepoScanPaths = scanPaths.paths;
    sources.localRepoScanPaths = scanPaths.source;
  } else {
    delete shown.localRepoScanPaths;
  }
  return { config: shown, ...(Object.keys(sources).length > 0 && { machinePathSources: sources }) };
}

/**
 * Read or write user configuration settings.
 * When called without a key, returns the full config.
 * When called with a key only, returns that setting's current value (#2201).
 * When called with a key and value, updates the setting.
 * When called with --list-keys, returns the full registry of known keys.
 *
 * @param options - Config options
 * @param options.key - Setting key (e.g., 'username', 'add-language', 'exclude-repo')
 * @param options.value - Setting value; without it a setting is read, a list mutator is refused
 * @param options.listKeys - When true, return the registry of known keys
 * @returns Current config, one setting's value, success confirmation, or key registry
 * @throws {Error} If the key is unknown or the value is invalid
 */
export async function runConfig(options: ConfigOptions): Promise<ConfigCommandOutput> {
  if (options.listKeys) {
    if (options.key || options.value) {
      throw new ValidationError(
        '`--list-keys` cannot be combined with a key/value. Run `config --list-keys` on its own.',
      );
    }
    return { keys: CONFIG_KEY_REGISTRY };
  }

  const stateManager = getStateManager();

  if (!options.key) {
    // Show current config
    return showConfig(stateManager.getState().config);
  }

  if (options.value === undefined) {
    return readConfigKey(stateManager, options.key);
  }
  // An empty value never reached a setter before reads were added (#2201); keep it that way.
  if (options.value === '') {
    throw new ValidationError('Value required');
  }
  const { key, value } = options;

  // `config --list-keys` and the MCP tool's key enum advertise setup-scoped
  // keys too, so apply them through setup's validators (#1887, #1913).
  if (getKeyDef(key)?.settableVia === 'setup') {
    return runSetupKey(key, value);
  }

  assertTierAttended(key, value);
  applyConfigKey(stateManager, key, value);

  // Push the config mutation to the Gist in gist mode (no-op locally).
  // Without this the change only hits the local cache and the next
  // bootstrap reverts it from the Gist (#1440).
  const gistSyncWarning = await maybeCheckpoint(stateManager, MODULE, () =>
    applyConfigKey(stateManager, key, value, true),
  );
  return { success: true, key, value, ...(gistSyncWarning && { gistSyncWarning }) };
}

/**
 * Set a setup-scoped key via `setup --set key=value`. Setup skips some
 * values without storing anything (e.g. an `avoidRepos` list with no valid
 * entry); that is an error here, never a success (#1887).
 */
async function runSetupKey(key: string, value: string): Promise<ConfigSetOutput> {
  const result = await runSetup({ set: [`${key}=${value}`] });
  if (!('settings' in result) || result.settings[key] === undefined) {
    const hint = getKeyDef(key)?.valueHint;
    throw new ValidationError(`${key} was not changed: "${value}" is not a value it accepts (expected ${hint}).`);
  }
  return {
    success: true,
    key,
    value: result.settings[key],
    ...(result.warnings && { warnings: result.warnings }),
    ...(result.gistSyncWarning && { gistSyncWarning: result.gistSyncWarning }),
  };
}

/**
 * Apply one config key. Reads the current config fresh so the Gist conflict
 * path can re-run it on a refreshed baseline without stale array merges.
 *
 * `isReapply` marks such a re-run. `maybeCheckpoint` does one before every
 * Gist push, when the first run has already removed the entry a `remove-*` key
 * names, so a missing entry is then the wanted result and not an error (#2182).
 */
function applyConfigKey(stateManager: StateManager, key: string, value: string, isReapply = false): void {
  const currentConfig = stateManager.getState().config;
  switch (key) {
    case 'username': {
      stateManager.updateConfig({ githubUsername: validateGitHubUsername(value) });
      break;
    }
    case 'add-language': {
      if (!currentConfig.languages.includes(value)) {
        stateManager.updateConfig({ languages: [...currentConfig.languages, value] });
      }
      break;
    }
    case 'add-label': {
      if (!currentConfig.labels.includes(value)) {
        stateManager.updateConfig({ labels: [...currentConfig.labels, value] });
      }
      break;
    }
    case 'remove-label': {
      if (!isReapply && !currentConfig.labels.includes(value)) {
        throw new ValidationError(
          `Label "${value}" is not currently configured. Current labels: ${currentConfig.labels.join(', ')}`,
        );
      }
      stateManager.updateConfig({ labels: currentConfig.labels.filter((l) => l !== value) });
      break;
    }
    case 'add-scope': {
      const scope = validateScope(value);
      const currentScopes = currentConfig.scope ?? [];
      if (!currentScopes.includes(scope)) {
        stateManager.updateConfig({ scope: [...currentScopes, scope] });
      }
      break;
    }
    case 'remove-scope': {
      // Not validated: a stored scope a newer release added must be removable (#2005).
      const existingScopes = currentConfig.scope ?? [];
      if (!existingScopes.includes(value)) {
        if (isReapply) break;
        throw new ValidationError(`Scope "${value}" is not currently set`);
      }
      const filtered = existingScopes.filter((s) => s !== value);
      if (filtered.length === 0) {
        throw new ValidationError('Cannot remove the last scope. Use setup to clear scopes entirely.');
      }
      stateManager.updateConfig({ scope: filtered });
      break;
    }
    case 'exclude-repo': {
      const parts = value.split('/');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new ValidationError(
          `Invalid repo format "${value}". Use "owner/repo" format. To exclude an entire org, use: config exclude-org ${value}`,
        );
      }
      const valueLower = value.toLowerCase();
      if (!currentConfig.excludeRepos.some((r) => r.toLowerCase() === valueLower)) {
        stateManager.batch(() => {
          stateManager.updateConfig({ excludeRepos: [...currentConfig.excludeRepos, value] });
          stateManager.cleanupExcludedData([value], []);
        });
      }
      break;
    }
    case 'exclude-org': {
      if (value.includes('/')) {
        throw new ValidationError(
          `Invalid org name "${value}". Use just the org name (e.g., "facebook"), not "owner/repo" format. To exclude a specific repo, use: config exclude-repo ${value}`,
        );
      }
      const currentOrgs = currentConfig.excludeOrgs ?? [];
      if (!currentOrgs.some((o) => o.toLowerCase() === value.toLowerCase())) {
        stateManager.batch(() => {
          stateManager.updateConfig({ excludeOrgs: [...currentOrgs, value] });
          stateManager.cleanupExcludedData([], [value]);
        });
      }
      break;
    }
    case 'remove-exclude-repo': {
      assertAttended('remove an excluded repo');
      const valueLower = value.toLowerCase();
      if (!isReapply && !currentConfig.excludeRepos.some((r) => r.toLowerCase() === valueLower)) {
        throw new ValidationError(
          `Repo "${value}" is not excluded. Excluded repos: ${currentConfig.excludeRepos.join(', ') || '(none)'}`,
        );
      }
      stateManager.updateConfig({
        excludeRepos: currentConfig.excludeRepos.filter((r) => r.toLowerCase() !== valueLower),
      });
      break;
    }
    case 'remove-exclude-org': {
      assertAttended('remove an excluded org');
      const currentOrgs = currentConfig.excludeOrgs ?? [];
      const valueLower = value.toLowerCase();
      if (!isReapply && !currentOrgs.some((o) => o.toLowerCase() === valueLower)) {
        throw new ValidationError(
          `Org "${value}" is not excluded. Excluded orgs: ${currentOrgs.join(', ') || '(none)'}`,
        );
      }
      stateManager.updateConfig({ excludeOrgs: currentOrgs.filter((o) => o.toLowerCase() !== valueLower) });
      break;
    }
    case 'add-avoid-repo': {
      // Same owner/repo shape as exclude-repo, but no cleanupExcludedData
      // call: avoidRepos is a soft ranking penalty, not a hard exclusion,
      // so tracked data for the repo stays intact (#1464).
      const parts = value.split('/');
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new ValidationError(`Invalid repo format "${value}". Use "owner/repo" format.`);
      }
      const currentAvoid = currentConfig.avoidRepos ?? [];
      const valueLower = value.toLowerCase();
      if (!currentAvoid.some((r) => r.toLowerCase() === valueLower)) {
        stateManager.updateConfig({ avoidRepos: [...currentAvoid, value] });
      }
      break;
    }
    case 'remove-avoid-repo': {
      const currentAvoid = currentConfig.avoidRepos ?? [];
      const valueLower = value.toLowerCase();
      if (!isReapply && !currentAvoid.some((r) => r.toLowerCase() === valueLower)) {
        throw new ValidationError(
          `Repo "${value}" is not on the avoid list. Current avoid list: ${currentAvoid.join(', ') || '(empty)'}`,
        );
      }
      stateManager.updateConfig({ avoidRepos: currentAvoid.filter((r) => r.toLowerCase() !== valueLower) });
      break;
    }
    case 'add-boost-issue-type': {
      // Scout matches boostIssueTypes against issue labels case-insensitively,
      // so the duplicate check is case-insensitive too (#1464).
      const currentTypes = currentConfig.boostIssueTypes ?? [];
      const valueLower = value.toLowerCase();
      if (!currentTypes.some((t) => t.toLowerCase() === valueLower)) {
        stateManager.updateConfig({ boostIssueTypes: [...currentTypes, value] });
      }
      break;
    }
    case 'remove-boost-issue-type': {
      const currentTypes = currentConfig.boostIssueTypes ?? [];
      const valueLower = value.toLowerCase();
      if (!isReapply && !currentTypes.some((t) => t.toLowerCase() === valueLower)) {
        throw new ValidationError(
          `Issue type "${value}" is not on the boost list. Current boost list: ${currentTypes.join(', ') || '(empty)'}`,
        );
      }
      stateManager.updateConfig({ boostIssueTypes: currentTypes.filter((t) => t.toLowerCase() !== valueLower) });
      break;
    }
    case 'issueListPath': {
      setMachinePath('issueListPath', value || undefined);
      break;
    }
    case 'diffTool': {
      if (!(DIFF_TOOLS as readonly string[]).includes(value)) {
        throw new ValidationError(`Invalid diffTool "${value}". Valid options: ${DIFF_TOOLS.join(', ')}`);
      }
      stateManager.updateConfig({ diffTool: value });
      break;
    }
    case 'diffToolCustomCommand': {
      stateManager.updateConfig({
        diffToolCustomCommand: value || undefined,
      });
      break;
    }
    default: {
      throw new ValidationError(formatUnknownKeyError(key, 'config'));
    }
  }
}
