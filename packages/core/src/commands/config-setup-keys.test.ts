/**
 * `config <key> <value>` against real local state (#1887, #1913): every key
 * `config --list-keys` reports either changes what is stored or fails. A
 * success that stored nothing is the bug.
 */

import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

import { isBotAuthor } from '../core/comment-utils.js';
import { resetStateManager } from '../core/state.js';
import { CONFIG_KEY_REGISTRY } from '../core/config-registry.js';
import { ValidationError } from '../core/errors.js';
import { runConfig } from './config.js';
import { runSetup } from './setup.js';

const home = os.homedir();
const dataDir = path.join(home, '.oss-autopilot');
const listFile = path.join(home, 'issues.md');
const skipFile = path.join(home, 'skipped.md');
const scanDir = path.join(home, 'src');

/** A value for each key that differs from the default, so an applied write is visible. */
const SAMPLE: Record<string, string> = {
  username: 'octocat',
  maxActivePRs: '5',
  maxOpenPRsPerRepo: '3',
  maxOpenPRsColdRepo: '2',
  maxConcurrentImplementations: '4',
  maxNewPrsPerDay: '5',
  maxNewForksPerDay: '2',
  dormantDays: '45',
  approachingDays: '20',
  languages: 'rust,go',
  labels: 'bug',
  scope: 'beginner',
  minStars: '100',
  includeDocIssues: 'false',
  maxIssueAgeDays: '180',
  skipBroadWhenSufficientResults: '0',
  complexIssues: 'warm',
  minRepoScoreThreshold: '6',
  projectCategories: 'devtools',
  preferredOrgs: 'a,b',
  untrackedOrgs: 'acme',
  botAccounts: 'acme-builds',
  aiPolicyBlocklist: 'matplotlib/matplotlib,o/r',
  keepForks: 'me/vendored-grammar',
  avoidRepos: 'o/r',
  boostIssueTypes: 'bug',
  slmTriageModel: 'gemma4:e4b',
  slmTriageHost: 'http://192.168.1.20:11434',
  'add-language': 'python',
  'add-label': 'bug',
  'remove-label': 'help wanted',
  'add-scope': 'advanced',
  'remove-scope': 'beginner',
  'exclude-repo': 'o/r',
  'exclude-org': 'acme',
  'remove-exclude-repo': 'o/r',
  'remove-exclude-org': 'acme',
  'add-avoid-repo': 'o/r',
  'remove-avoid-repo': 'o/r',
  'add-boost-issue-type': 'bug',
  'remove-boost-issue-type': 'bug',
  issueListPath: listFile,
  skippedIssuesPath: skipFile,
  localRepoScanPaths: scanDir,
  diffTool: 'vscode',
  diffToolCustomCommand: 'code --diff {old} {new}',
  squashByDefault: 'ask',
  persistence: 'gist',
  autoExtractLearnings: 'false',
  reviewMaxPasses: '4',
  complete: 'true',
};

/** A path with a shell metacharacter, which the path settings refuse. */
const unsafePath = path.join(home, '$x');

/**
 * A value each validating key refuses. Keys missing here store any value as
 * given (free-form lists).
 */
const INVALID: Record<string, string> = {
  username: 'not a user!',
  maxActivePRs: '-1',
  maxOpenPRsPerRepo: '-1',
  maxOpenPRsColdRepo: '-1',
  maxConcurrentImplementations: '-1',
  maxNewPrsPerDay: '-1',
  maxNewForksPerDay: 'many',
  dormantDays: '0',
  approachingDays: '0',
  minStars: '-5',
  maxIssueAgeDays: 'soon',
  skipBroadWhenSufficientResults: '-1',
  complexIssues: 'hot',
  minRepoScoreThreshold: '50',
  includeDocIssues: 'yes',
  squashByDefault: 'no',
  scope: 'Beginner',
  projectCategories: 'dev-tools',
  preferredOrgs: 'vercel/next.js',
  untrackedOrgs: 'my employer',
  aiPolicyBlocklist: 'foo',
  keepForks: 'foo',
  avoidRepos: 'foo',
  slmTriageHost: 'ftp://192.168.1.20',
  'remove-label': 'nope',
  'add-scope': 'expert',
  'remove-scope': 'expert',
  'exclude-repo': 'foo',
  'exclude-org': 'a/b',
  'remove-exclude-repo': 'nope/x',
  'remove-exclude-org': 'nope',
  'add-avoid-repo': 'foo',
  'remove-avoid-repo': 'nope/x',
  'remove-boost-issue-type': 'nope',
  issueListPath: unsafePath,
  skippedIssuesPath: unsafePath,
  localRepoScanPaths: unsafePath,
  diffTool: 'emacs',
  persistence: 'cloud',
  autoExtractLearnings: 'maybe',
  reviewMaxPasses: '0',
  complete: 'false',
};

const LISTED_KEYS = CONFIG_KEY_REGISTRY.filter((d) => d.settableVia !== 'auto').map((d) => d.key);

async function shown(): Promise<string> {
  return JSON.stringify(await runConfig({}));
}

/** A fresh process with default local state. */
function freshState(): void {
  fs.rmSync(dataDir, { recursive: true, force: true });
  resetStateManager();
}

beforeEach(() => {
  fs.writeFileSync(listFile, '');
  fs.writeFileSync(skipFile, '');
  fs.mkdirSync(scanDir, { recursive: true });
  freshState();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  freshState();
});

describe('config with every listed key (#1887)', () => {
  it('has a sample value for every key --list-keys reports', () => {
    expect(LISTED_KEYS.filter((key) => SAMPLE[key] === undefined)).toEqual([]);
  });

  it.each(LISTED_KEYS)('config %s changes the stored value or fails', async (key) => {
    const before = await shown();
    let wasReportedSet = true;
    try {
      await runConfig({ key, value: SAMPLE[key] });
    } catch {
      wasReportedSet = false;
    }
    const isChanged = (await shown()) !== before;
    expect(wasReportedSet && !isChanged).toBe(false);
  });

  it.each(Object.keys(INVALID))('config %s rejects an invalid value and stores nothing', async (key) => {
    const before = await shown();

    // A ValidationError, so --json reports VALIDATION and not UNKNOWN (#2184).
    await expect(runConfig({ key, value: INVALID[key] })).rejects.toBeInstanceOf(ValidationError);
    expect(await shown()).toBe(before);
  });

  it.each([
    ['exclude-repo', 'remove-exclude-repo', 'excludeRepos', 'Owner/Repo', 'kept/one'],
    ['exclude-org', 'remove-exclude-org', 'excludeOrgs', 'Acme', 'kept'],
  ])('undoes %s with %s, whatever the letter case (#2182)', async (add, remove, field, value, kept) => {
    await runConfig({ key: add, value: kept });
    await runConfig({ key: add, value });
    await runConfig({ key: remove, value: value.toLowerCase() });

    resetStateManager();
    expect(await runConfig({})).toMatchObject({ config: { [field]: [kept] } });
  });

  it.each([
    ['avoidRepos', 'o/r'],
    ['aiPolicyBlocklist', 'matplotlib/matplotlib'],
    ['keepForks', 'me/vendored-grammar'],
    ['scope', 'beginner'],
    ['projectCategories', 'devtools'],
    ['preferredOrgs', 'vercel'],
    ['untrackedOrgs', 'acme'],
  ])('config %s with only invalid entries fails and keeps the list', async (key, seeded) => {
    await runConfig({ key, value: seeded });

    await expect(runConfig({ key, value: 'foo_' })).rejects.toThrow(`${key} was not changed`);
    resetStateManager();
    expect(await runConfig({})).toMatchObject({ config: { [key]: [seeded] } });
  });

  it('applies a setup-scoped key instead of rejecting it', async () => {
    const result = await runConfig({ key: 'maxIssueAgeDays', value: '180' });

    expect(result).toEqual({ success: true, key: 'maxIssueAgeDays', value: '180' });
    resetStateManager();
    expect(await runConfig({})).toMatchObject({ config: { maxIssueAgeDays: 180 } });
  });

  it('botAccounts takes effect at once and after a reload, and skips invalid logins (#2192)', async () => {
    expect(isBotAuthor('acme-builds')).toBe(false);

    const result = await runConfig({ key: 'botAccounts', value: '@Acme-Builds, not/a/login, acme-builds' });

    expect(result).toMatchObject({ value: 'acme-builds', warnings: [expect.stringContaining('not/a/login')] });
    expect(isBotAuthor('acme-builds')).toBe(true);
    resetStateManager();
    expect(await runConfig({})).toMatchObject({ config: { botAccounts: ['acme-builds'] } });
    expect(isBotAuthor('Acme-Builds')).toBe(true);

    await expect(runConfig({ key: 'botAccounts', value: 'not/a/login' })).rejects.toThrow(
      'botAccounts was not changed',
    );
    expect(isBotAuthor('acme-builds')).toBe(true);
    await runSetup({ set: ['botAccounts='] });
    expect(isBotAuthor('acme-builds')).toBe(false);
  });

  it.each(['192.168.1.20:11434', 'http://', 'ollama'])('refuses slmTriageHost %s (#2256)', async (value) => {
    await expect(runConfig({ key: 'slmTriageHost', value })).rejects.toThrow('Must be an http(s) URL');
  });

  it('sets and clears the triage model and host, and not from an unattended run (#2256)', async () => {
    await runSetup({ set: ['slmTriageModel=gemma4:e4b', 'slmTriageHost=http://localhost:11434//'] });
    vi.stubEnv('OSS_AUTOPILOT_UNATTENDED', '1');
    for (const setting of ['slmTriageModel=other', 'slmTriageHost=http://10.0.0.9:11434', 'slmTriageHost=']) {
      await expect(runSetup({ set: [setting] })).rejects.toThrow('during an unattended run');
    }
    vi.unstubAllEnvs();
    expect(await runConfig({})).toMatchObject({
      config: { slmTriageModel: 'gemma4:e4b', slmTriageHost: 'http://localhost:11434' },
    });

    await runSetup({ set: ['slmTriageModel=', 'slmTriageHost='] });
    expect(await runConfig({})).toMatchObject({ config: { slmTriageModel: '', slmTriageHost: '' } });
  });

  it('persists preferredOrgs as a list (#1913)', async () => {
    await runConfig({ key: 'preferredOrgs', value: 'a,b' });

    resetStateManager();
    expect(await runConfig({})).toMatchObject({ config: { preferredOrgs: ['a', 'b'] } });
  });

  it("returns setup's warnings for skipped entries", async () => {
    const result = await runConfig({ key: 'preferredOrgs', value: 'a,vercel/next.js' });

    expect(result).toMatchObject({ value: 'a', warnings: [expect.stringContaining('looks like a repo path')] });
  });

  it('fails when setup would store nothing', async () => {
    await expect(runConfig({ key: 'complete', value: 'false' })).rejects.toThrow(/complete was not changed/);
  });

  it('still validates a setup-scoped value', async () => {
    await expect(runConfig({ key: 'maxIssueAgeDays', value: 'soon' })).rejects.toThrow(/must be a positive integer/i);
  });
});
