/**
 * CLI Command Registry
 *
 * All CLI command definitions live here as a flat array of CLICommandDef objects.
 * Each command declares its name, localOnly flag (skip GitHub token check), and
 * a register function that wires up the Commander command with display logic.
 *
 * Heavy command modules are lazy-loaded via dynamic import() in action handlers
 * so that only the invoked command's dependencies are evaluated.
 */

import type { Command } from 'commander';
import { ConcurrencyError, ValidationError, errorMessage, resolveErrorCode } from './core/errors.js';
import { outputJson, outputJsonError, outputJsonValidated } from './formatters/json.js';
import type { ZodType } from 'zod';
import { debug } from './core/logger.js';
import { pacingLines } from './core/pacing.js';

const MODULE = 'cli';

/** Options commander parses for `search`; typed so reads are not `any`. */
interface SearchCliOptions {
  json?: boolean;
  strategy?: string;
  full?: boolean;
  record?: boolean;
  excludeFile?: string;
}

/** Options commander parses for `pr-preflight`. */
interface PrPreflightCliOptions {
  json?: boolean;
  dir?: string;
  base?: string;
  fetch?: boolean;
  local?: boolean;
  bodyFile?: string;
  titleFile?: string;
  templateFile?: string;
  draft?: boolean;
  allowScriptMismatch?: boolean;
}

/** Options commander parses for `pr-create`. */
interface PrCreateCliOptions {
  json?: boolean;
  dir?: string;
  base?: string;
  head?: string;
  titleFile: string;
  bodyFile: string;
  expectTitleSha256: string;
  expectBodySha256: string;
  templateFile?: string;
  draft?: boolean;
  allowScriptMismatch?: boolean;
  accept?: string;
}

/** Options commander parses for `policy set`. */
interface PolicySetCliOptions {
  json?: boolean;
  repo: string;
  aiPolicy?: string;
  disclosureText?: string;
  gateLabel?: string;
  cla?: string;
  prGate?: string;
  commitRules?: string;
  maxOpenAiPrs?: number;
  source?: string;
}

interface CLICommandDef {
  /** Command name (used to build the local-only set for the preAction hook). */
  name: string;
  /** If true, skip the preAction GitHub token check. */
  localOnly?: boolean;
  /** Register this command on the given Commander program. */
  register(program: Command): void;
}

/**
 * Shared error handler for CLI action catch blocks. Exported so cli.ts can
 * route preAction-hook rejections (corrupt Gist, missing gist scope, rate
 * limit during bootstrap) through the same formatting instead of letting
 * them surface as raw unhandled rejections (#1386). argv is read too: a
 * variadic option (`setup --set --json`) takes the flag as its value.
 */
export function handleCommandError(err: unknown, json?: boolean): never {
  const msg = errorMessage(err);
  if (json || process.argv.includes('--json')) {
    outputJsonError(msg, resolveErrorCode(err));
  } else {
    console.error(`Error: ${msg}`);
  }
  process.exit(1);
}

/** Parse a whole-number argument. `label` names it in the error, e.g. `count`. Trailing text (`5abc`) is refused. */
function parsePositiveInteger(value: string, label: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new ValidationError(`Invalid ${label} "${value}". Must be a positive integer.`);
  }
  return parsed;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new ValidationError(`Invalid port number: "${value}". Must be an integer between 1 and 65535.`);
  }
  return port;
}

/**
 * Shared action wrapper: runs the command, routes to JSON or display output,
 * and uniformly handles errors (#999).
 *
 * Captures the try/catch + `--json` branching boilerplate that was
 * duplicated in every command action. Commands with non-standard output
 * modes (e.g. `--compact`, `--markdown`, `--badge`) inline their own
 * branching rather than squeezing through this helper.
 *
 * ── `--json` output validation tiers (#1453) ──────────────────────────────
 *
 * Two tiers gate the shape of `--json` output. When adding a command, pick
 * a tier consciously:
 *
 * 1. **Runtime-validated**: the registration passes an exported Zod schema
 *    (from `formatters/json.ts`) as `executeAction`'s 4th argument — or
 *    calls `outputJsonValidated` directly — so a drifted shape throws at
 *    the `--json` boundary instead of silently shipping (#1105).
 *    Commands: manifest, daily, status, strategy, search, features,
 *    verify-issue, issue-thread, skip-add, list-move-tier, list-mark-done,
 *    compliance-score, post, claim, config, init, setup, checkSetup,
 *    parse-issue-list, orphan-files, doctor, local-repos, move,
 *    pr-template, repo-cap, pr-preflight, repo-vet, detect-formatters, work (claim/finish/release/list),
 *    dashboard launch,
 *    policy (get/set).
 *    `pr-create` checks its schema itself after the PR exists and only warns
 *    on a mismatch, so a drift never reports a created PR as failed (#2085).
 *
 * 2. **Goldens-only**: no Zod schema exists; the command returns a TS
 *    interface and its `*.contract.test.ts` golden snapshot is the only
 *    shape gate. Nothing fires at runtime if the producer drifts after
 *    the goldens were last updated.
 *    Commands: state (show/sync/unlink), vet, vet-list, ledger-backfill, eval, track, comments,
 *    startup, dismiss, undismiss, stats, policy reset, and the
 *    guidelines subcommands (list/view/store/reset/fetch-corpus/mark-extracted/mark-proposed).
 *
 * (`dashboard serve` is exempt: it has no `--json` mode.)
 * (`draft path` / `draft show` have neither: their shapes are pinned by `commands/draft.test.ts`.)
 *
 * To promote a command to tier 1: export a Zod schema from
 * `formatters/json.ts`, assert it in the command's contract test alongside
 * the goldens, and pass it to `executeAction` here.
 */
async function executeAction<T>(
  options: { json?: boolean },
  run: () => Promise<T>,
  display: (data: T) => void | Promise<void>,
  /** Optional Zod schema. When provided, the JSON output is validated against
   * it (#1105). On mismatch, executeAction throws and the standard error
   * envelope fires — surfacing a contract drift instead of silently shipping
   * a broken shape.
   *
   * Typed as `ZodType<unknown>` because validation is a runtime concern: the
   * schema runs `safeParse(data: unknown)`, and Zod-inferred union types do
   * not always structurally match hand-written TS union interfaces. The test
   * harness still catches drift via `safeParse`. */
  schema?: ZodType<unknown>,
): Promise<void> {
  try {
    const data = await run();
    if (options.json) {
      if (schema) {
        outputJsonValidated(schema, data);
      } else {
        outputJson(data);
      }
    } else {
      await display(data);
    }
  } catch (err) {
    handleCommandError(err, options.json);
  }
}

/** How many times a state-only command is run before a concurrent write is reported (#2200). */
const CONFLICT_ATTEMPTS = 5;

/**
 * Run a command again when another process wrote state meanwhile (#2200):
 * reload what it wrote, then re-run the command, up to CONFLICT_ATTEMPTS
 * times. Only for commands that record a value in state and nothing else
 * (no GitHub call, no file): each of their mutations is an absolute set, so a
 * re-run on the reloaded state costs one more save. A search that conflicts
 * keeps its results instead (search.ts). Twenty-four `dismiss` runs at once
 * used to end with most of them failing with CONCURRENCY.
 *
 * The re-run happens only when the reload replaced the state held here. A
 * failed save leaves its mutation in memory, so with nothing new on disk (a
 * lock timeout, a lock taken over) the re-run would find the value already
 * set, save nothing and report success for a write that never happened.
 */
export function withConflictRetry<T>(run: () => Promise<T>): () => Promise<T> {
  return async () => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (err) {
        if (!(err instanceof ConcurrencyError) || attempt >= CONFLICT_ATTEMPTS) throw err;
        const { getStateManager } = await import('./core/index.js');
        if (!getStateManager().reloadIfChanged()) throw err;
        debug(MODULE, `Another process wrote state; attempt ${attempt} of ${CONFLICT_ATTEMPTS} is run again`);
      }
    }
  };
}

/** Print local repos in human-readable format (used by local-repos command). */
function printRepos(repos: Record<string, { path: string; currentBranch: string | null }>): void {
  const entries = Object.entries(repos).sort(([a], [b]) => a.localeCompare(b));
  for (const [remote, info] of entries) {
    const branch = info.currentBranch ? ` (${info.currentBranch})` : '';
    console.log(`  ${remote}${branch}`);
    console.log(`    ${info.path}`);
  }
}

/** Print a deprecation note on stderr for commands kept only for semver (#1948); stdout and `--json` are untouched. */
function warnDeprecatedCommand(name: string): void {
  console.error(`Warning: \`${name}\` is deprecated and will be removed in the next major version.`);
}

export const commands: CLICommandDef[] = [
  // ── Manifest (#1190) ───────────────────────────────────────────────────
  // Exposes the registered commands for CLI/plugin contract checks —
  // cli-registry.docs.test.ts diffs them against `.claude-plugin/expected-cli-contract.json`
  // at CI time and fails when the markdown layer references commands the CLI no
  // longer exposes. Local-only: no GitHub access needed.
  {
    name: 'manifest',
    localOnly: true,
    register(program) {
      program
        .command('manifest')
        .description('Print the CLI contract (registered commands + version) for plugin/MCP introspection (#1190)')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { ManifestOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const { getCLIVersion } = await import('./core/index.js');
              return {
                schemaVersion: 1 as const,
                cliVersion: getCLIVersion(),
                commands: commands
                  .map((c) => ({ name: c.name, localOnly: !!c.localOnly }))
                  .sort((a, b) => a.name.localeCompare(b.name)),
              };
            },
            (data) => {
              console.log(`oss-autopilot v${data.cliVersion} (${data.commands.length} commands)`);
            },
            ManifestOutputSchema,
          );
        });
    },
  },

  // ── Daily ──────────────────────────────────────────────────────────────
  {
    name: 'daily',
    register(program) {
      program
        .command('daily')
        .description('Run daily check on all tracked PRs')
        .option('--json', 'Output as JSON')
        .option('--compact', 'Reduce JSON payload by omitting summary, repoGroups, and full failure details')
        .action(async (options) => {
          try {
            // Stop an old-version dashboard server before it can overwrite
            // this run's classifications with its own refresh (#1709).
            const { stopStaleDashboardServer } = await import('./commands/dashboard-lifecycle.js');
            await stopStaleDashboardServer();
            if (options.json) {
              const { runDaily } = await import('./commands/daily.js');
              const data = await runDaily();
              if (options.compact) {
                const { toCompactDailyOutput, outputJsonValidated, CompactDailyOutputSchema } =
                  await import('./formatters/json.js');
                outputJsonValidated(CompactDailyOutputSchema, toCompactDailyOutput(data));
              } else {
                const { outputJsonValidated, DailyOutputSchema } = await import('./formatters/json.js');
                outputJsonValidated(DailyOutputSchema, data);
              }
            } else {
              const { runDailyForDisplay, printDigest } = await import('./commands/daily.js');
              const result = await runDailyForDisplay();
              printDigest(result.digest, result.capacity, result.commentedIssues);
            }
          } catch (err) {
            handleCommandError(err, options.json);
          }
        });
    },
  },

  // ── Status ─────────────────────────────────────────────────────────────
  {
    name: 'status',
    localOnly: true,
    register(program) {
      program
        .command('status')
        .description('Show current status and stats')
        .option('--json', 'Output as JSON')
        .option(
          '--offline',
          'Show cache-freshness metadata (lastUpdated). Status always reads local state — no GitHub API calls are made either way.',
        )
        .action(async (options) => {
          const { StatusOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const { runStatus } = await import('./commands/status.js');
              return runStatus({ offline: options.offline });
            },
            (data) => {
              console.log('\n\u{1F4CA} OSS Status\n');
              console.log(`Merged PRs: ${data.stats.mergedPRs}`);
              console.log(`Closed PRs: ${data.stats.closedPRs}`);
              console.log(`Merge Rate: ${data.stats.mergeRate}`);
              console.log(`Needs Response: ${data.stats.needsResponse}`);
              const pacing = pacingLines(data.pacing ?? null);
              for (const line of pacing) console.log(`Pacing: ${line}`);
              if (data.offline) {
                console.log(`\nLast Updated: ${data.lastUpdated || 'Never'}`);
                console.log('(Status reads from local state — no GitHub API calls)');
              } else {
                console.log(`\nLast Run: ${data.lastRunAt || 'Never'}`);
              }
              console.log('\nRun with --json for structured output');
            },
            StatusOutputSchema,
          );
        });
    },
  },

  // ── Strategy ───────────────────────────────────────────────────────────
  {
    name: 'strategy',
    localOnly: true,
    register(program) {
      program
        .command('strategy')
        .description(
          'On-demand contribution-strategy snapshot via the typed `computeStrategy` function (#1243). ' +
            'Always runs against local state regardless of the auto-display cadence gate; returns ' +
            'null + message when fewer than the minimum tracked PRs are available.',
        )
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { StrategyOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/strategy.js')).runStrategy(),
            (data) => {
              if (!data.strategy) {
                console.log(`\n${data.message ?? 'Strategy unavailable.'}\n`);
                return;
              }
              const { profile, capacity, patterns, recommendations } = data.strategy;
              const mergeRatePct = Math.round(profile.mergeRate * 100);
              console.log(`\nProfile: ${profile.style}`);
              console.log(
                `${profile.totalPRs} PRs tracked, ${profile.mergedCount} merged (${mergeRatePct}% merge rate).`,
              );
              if (profile.primaryLanguages.length > 0) {
                console.log(`Top languages: ${profile.primaryLanguages.join(', ')}`);
              }
              if (profile.favoriteRepos.length > 0) {
                console.log(`Top repos: ${profile.favoriteRepos.join(', ')}`);
              }
              console.log(
                `\nCapacity: ${capacity.openPRCount} open, ${capacity.dormantPRCount} dormant across ${capacity.dormantRepoCount} repo(s).`,
              );
              if (capacity.overExtended) {
                console.log(`Overextended — suggested action: ${capacity.suggestedAction ?? 'review dormant PRs'}.`);
              }
              console.log(`\nTrajectory: ${patterns.trajectoryDirection}`);
              const dist = patterns.prTypeDistribution;
              const parts: Array<[string, number]> = [];
              for (const [k, v] of Object.entries(dist)) {
                if (typeof v === 'number' && v > 0) parts.push([k, v]);
              }
              if (parts.length > 0) {
                console.log(`PR types (recent): ${parts.map(([k, v]) => `${k}=${v}`).join(', ')}`);
              }
              if (recommendations.avoidPatterns.length > 0) {
                console.log(`\nWatch for: ${recommendations.avoidPatterns.join('; ')}`);
              }
              console.log('\nRun with --json for structured output');
            },
            StrategyOutputSchema,
          );
        });
    },
  },

  // ── State ──────────────────────────────────────────────────────────────
  {
    name: 'state',
    localOnly: true,
    register(program) {
      program
        .command('state')
        .description(
          'Manage state persistence (local/gist). Gist mode uses ETag-based optimistic concurrency: ' +
            'a concurrent push from another machine surfaces as a CONCURRENCY error rather than silently overwriting (#1115).',
        )
        .option('--show', 'Display current persistence mode and Gist ID')
        .option('--sync', 'Force push state to Gist (no-op if not in Gist mode)')
        .option('--unlink', 'Switch from Gist back to local persistence')
        .option('--validate', 'When used with --show, also report stored PR entries with unparseable URLs')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          if (options.unlink) {
            await executeAction(
              options,
              async () => (await import('./commands/state-cmd.js')).runStateUnlink(),
              (data) => {
                console.log(`State written to ${data.localStatePath}`);
                if (data.warning) console.error(`Warning: ${data.warning}`);
                console.log('Persistence switched to local mode.');
                if (data.previousGistId) {
                  console.log(`Previous Gist (${data.previousGistId}) was NOT deleted.`);
                }
                console.log('Restart any running processes (e.g. dashboard server) to pick up the change.');
              },
            );
          } else if (options.sync) {
            await executeAction(
              options,
              async () => (await import('./commands/state-cmd.js')).runStateSync(),
              (data) => {
                if (data.pushed) {
                  console.log(`State pushed to Gist ${data.gistId}`);
                } else {
                  console.log('Not in Gist mode. Nothing to sync.');
                }
              },
            );
          } else {
            // Default: --show
            await executeAction(
              options,
              async () => (await import('./commands/state-cmd.js')).runStateShow({ validate: !!options.validate }),
              (data) => {
                console.log(
                  `\nPersistence: ${data.persistence}` +
                    (data.storedPersistence
                      ? ` (stored mode '${data.storedPersistence}' is from a newer release; upgrade oss-autopilot to sync)`
                      : ''),
                );
                if (data.gistId) console.log(`Gist ID: ${data.gistId}`);
                if (data.gistDegraded) console.log('Status: DEGRADED (using local cache)');
                console.log(`Last saved: ${data.lastRunAt ?? 'Never'}`);
                if (data.invalidEntries) {
                  if (data.invalidEntries.length === 0) {
                    console.log('Validation: no invalid PR URLs in stored state.');
                  } else {
                    console.log(`Validation: ${data.invalidEntries.length} stored PR(s) with invalid URLs:`);
                    for (const e of data.invalidEntries) {
                      console.log(`  [${e.kind}] ${e.url}  ${e.title}`);
                    }
                  }
                }
                console.log('');
              },
            );
          }
        });
    },
  },

  // ── Search ─────────────────────────────────────────────────────────────
  {
    name: 'search',
    register(program) {
      program
        .command('search [count]')
        .description('Search for new issues to work on')
        .option('--json', 'Output as JSON')
        .option(
          '--strategy <strategies>',
          'Comma-separated discovery phases to rotate through (merged,orgs,starred,broad,maintained,all). Omit for all. Each search runs one of them in turn unless --full is set.',
        )
        .option(
          '--full',
          'Run every enabled strategy in this search instead of one per search in rotation. More API calls, can take a few minutes.',
        )
        .option(
          '--no-record',
          "Don't save surfaced issues or the rotation cursor to shared state. For scheduled searches on a second machine, so they don't hide issues from your own searches. Use with --full.",
        )
        .option(
          '--exclude-file <path>',
          'Leave out every GitHub issue URL found in this file, matched exactly as search prints them. For scheduled searches that keep their own seen list (see --no-record).',
        )
        .action(async (count: string | undefined, options: SearchCliOptions) => {
          const { SearchOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const { runSearch, MAX_SEARCH_RESULTS, DEFAULT_SEARCH_RESULTS, parseSearchStrategies, readExcludeFile } =
                await import('./commands/search.js');
              const strategies = parseSearchStrategies(options.strategy);
              let maxResults = count === undefined ? DEFAULT_SEARCH_RESULTS : parsePositiveInteger(count, 'count');
              if (maxResults > MAX_SEARCH_RESULTS) {
                console.warn(`Capping search to ${MAX_SEARCH_RESULTS} results (requested: ${maxResults})`);
                maxResults = MAX_SEARCH_RESULTS;
              }
              if (!options.json) {
                console.log(`\nSearching for issues (max ${maxResults})...\n`);
              }
              const excludeUrls = options.excludeFile === undefined ? undefined : readExcludeFile(options.excludeFile);
              return runSearch({ maxResults, strategies, full: options.full, record: options.record, excludeUrls });
            },
            (data) => {
              if (data.hiddenOwnPRCount > 0) {
                console.log(`Hidden: ${data.hiddenOwnPRCount} candidate(s) were issues you already have open PRs for.`);
              }
              if (data.reposAtCap.length > 0) {
                console.log(`Skipped repos at your open-PR cap: ${data.reposAtCap.join(', ')}.`);
              }
              // The results are complete; what could not be saved is said once (#2200).
              if (data.seenRecordError) console.warn(`Warning: ${data.seenRecordError}`);
              if (data.candidates.length === 0) {
                if (data.rateLimitWarning) {
                  console.warn(`\n${data.rateLimitWarning}\n`);
                } else {
                  console.log(data.noResultsMessage ?? 'No matching issues found.');
                }
                return;
              }

              if (data.rateLimitWarning) {
                console.warn(`\n${data.rateLimitWarning}\n`);
              }

              console.log(`Found ${data.candidates.length} candidates:\n`);

              for (const candidate of data.candidates) {
                const { issue, recommendation, reasonsToApprove, reasonsToSkip, viabilityScore } = candidate;
                console.log(`[${recommendation.toUpperCase()}] ${issue.repo}#${issue.number}: ${issue.title}`);
                console.log(`  URL: ${issue.url}`);
                console.log(`  Viability: ${viabilityScore}/100`);
                // #1244: say WHY a result surfaced so the user can calibrate
                // trust in the strategy bias — and see the counterweight work.
                if (candidate.boostReasons && candidate.boostReasons.length > 0) {
                  console.log(`  Why surfaced: ${candidate.boostReasons.join(', ')}`);
                }
                if (candidate.diversitySlot) {
                  console.log('  Diversity slot: outside your usual languages/repos');
                }
                if (reasonsToApprove.length > 0) console.log(`  Approve: ${reasonsToApprove.join(', ')}`);
                if (reasonsToSkip.length > 0) console.log(`  Skip: ${reasonsToSkip.join(', ')}`);
                console.log('---');
              }
            },
            SearchOutputSchema,
          );
        });
    },
  },

  // ── Features ───────────────────────────────────────────────────────────
  // scout 0.9.0 (#97/#98/#99): feature-scoped opportunities in repos with
  // 3+ merged PRs, split into quick-wins / bigger-bets buckets.
  {
    name: 'features',
    register(program) {
      program
        .command('features [count]')
        .description('Find feature-scoped opportunities in repos with 3+ merged PRs')
        .option('--json', 'Output as JSON')
        .option('--anchor-threshold <n>', 'Override featuresAnchorThreshold (1-50)')
        .option('--split-ratio <r>', 'Override featuresSplitRatio (0-1)')
        .action(async (count, options) => {
          const { FeaturesOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const { runFeatures, MAX_FEATURES_RESULTS } = await import('./commands/features.js');
              let maxResults = count === undefined ? 10 : parsePositiveInteger(count, 'count');
              if (maxResults > MAX_FEATURES_RESULTS) {
                console.warn(`Capping features to ${MAX_FEATURES_RESULTS} results (requested: ${maxResults})`);
                maxResults = MAX_FEATURES_RESULTS;
              }
              let anchorThreshold: number | undefined;
              if (options.anchorThreshold !== undefined) {
                const parsed = Number(options.anchorThreshold);
                if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
                  throw new ValidationError(
                    `Invalid --anchor-threshold "${options.anchorThreshold}". Must be an integer in [1, 50].`,
                  );
                }
                anchorThreshold = parsed;
              }
              let splitRatio: number | undefined;
              if (options.splitRatio !== undefined) {
                const parsed = Number(options.splitRatio);
                if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
                  throw new ValidationError(
                    `Invalid --split-ratio "${options.splitRatio}". Must be a number in [0, 1].`,
                  );
                }
                splitRatio = parsed;
              }
              if (!options.json) {
                console.log(`\nSearching for feature opportunities (max ${maxResults})...\n`);
              }
              return runFeatures({ maxResults, anchorThreshold, splitRatio });
            },
            (data) => {
              if (data.anchorRepos.length > 0) {
                console.log(`Anchor repos (${data.anchorRepos.length}): ${data.anchorRepos.join(', ')}`);
                console.log('');
              }
              if (data.quickWins.length === 0 && data.biggerBets.length === 0) {
                if (data.rateLimitWarning) {
                  console.warn(`\n${data.rateLimitWarning}\n`);
                } else if (data.message) {
                  console.log(data.message);
                } else {
                  console.log('No feature opportunities found.');
                }
                return;
              }
              if (data.rateLimitWarning) {
                console.warn(`\n${data.rateLimitWarning}\n`);
              }
              const printBucket = (heading: string, candidates: typeof data.quickWins) => {
                if (candidates.length === 0) return;
                console.log(`${heading} (${candidates.length}):\n`);
                for (const candidate of candidates) {
                  const { issue, recommendation, reasonsToApprove, reasonsToSkip, viabilityScore } = candidate;
                  console.log(`[${recommendation.toUpperCase()}] ${issue.repo}#${issue.number}: ${issue.title}`);
                  console.log(`  URL: ${issue.url}`);
                  console.log(`  Viability: ${viabilityScore}/100`);
                  if (reasonsToApprove.length > 0) console.log(`  Approve: ${reasonsToApprove.join(', ')}`);
                  if (reasonsToSkip.length > 0) console.log(`  Skip: ${reasonsToSkip.join(', ')}`);
                  console.log('---');
                }
                console.log('');
              };
              printBucket('Quick wins', data.quickWins);
              printBucket('Bigger bets', data.biggerBets);
            },
            FeaturesOutputSchema,
          );
        });
    },
  },

  // ── Vet ────────────────────────────────────────────────────────────────
  {
    name: 'vet',
    register(program) {
      program
        .command('vet <issue-url>')
        .description('Vet a specific issue before working on it')
        .option('--json', 'Output as JSON')
        .action((issueUrl, options) =>
          executeAction(
            options,
            async () => (await import('./commands/vet.js')).runVet({ issueUrl }),
            (data) => {
              const { issue, recommendation, reasonsToApprove, reasonsToSkip, grade, verification, verifyError } = data;
              console.log(`\nVetting issue: ${issueUrl}\n`);
              console.log(`[${recommendation.toUpperCase()}] ${issue.repo}#${issue.number}: ${issue.title}`);
              console.log(`  URL: ${issue.url}`);
              console.log(`  Success score: ${grade.score}/10 (${grade.reason})`);
              if (verification) console.log(`  Availability: ${verification.verdict} — ${verification.verdictReason}`);
              if (verifyError) console.log(`  Availability: not verified (${verifyError}); check before starting`);
              if (reasonsToApprove.length > 0) console.log(`  Approve: ${reasonsToApprove.join(', ')}`);
              if (reasonsToSkip.length > 0) console.log(`  Skip: ${reasonsToSkip.join(', ')}`);
            },
          ),
        );
    },
  },

  // ── Verify Issue ───────────────────────────────────────────────────────
  {
    name: 'verify-issue',
    register(program) {
      program
        .command('verify-issue <issue-url>')
        .description('Deterministically verify issue state and linked-PR claims before vetting (#1353, #1354)')
        .option('--json', 'Output as JSON')
        .action(async (issueUrl, options) => {
          const { VerifyIssueOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/verify-issue.js')).runVerifyIssue({ issueUrl }),
            (data) => {
              console.log(`\n${data.owner}/${data.repo}#${data.number}: ${data.title}`);
              const reasonLabel = data.stateReason ? ` (${data.stateReason})` : '';
              console.log(`  State: ${data.state}${reasonLabel}${data.closedAt ? ` — closed ${data.closedAt}` : ''}`);
              console.log(`  Verdict: ${data.verdict} — ${data.verdictReason}`);
              if (data.assignees.length > 0) console.log(`  Assignees: ${data.assignees.join(', ')}`);
              for (const pr of data.linkedPRs) {
                const own = pr.isOwn ? ' (yours)' : '';
                const draft = pr.isDraft ? ' [draft]' : '';
                console.log(
                  `  PR #${pr.number} [${pr.state}]${draft} ${pr.linkType} by ${pr.author ?? 'ghost'}${own}: ${pr.url}`,
                );
              }
            },
            VerifyIssueOutputSchema,
          );
        });
    },
  },

  // ── Issue Thread ───────────────────────────────────────────────────────
  {
    name: 'issue-thread',
    register(program) {
      program
        .command('issue-thread <issue-url>')
        .description('Read an issue title, body and comments, each fenced as untrusted content (#1932)')
        .option('--json', 'Output as JSON')
        .action(async (issueUrl: string, options: { json?: boolean }) => {
          const { IssueThreadOutputSchema } = await import('./formatters/json.js');
          const { runIssueThread, fenceIssueThreadTitle } = await import('./commands/issue-thread.js');
          await executeAction(
            options,
            async () => fenceIssueThreadTitle(await runIssueThread({ issueUrl })),
            (data) => {
              // Fences stay on in text mode: an agent that drops --json must
              // still get stranger-written text inside its fence.
              console.log(`\n${data.owner}/${data.repo}#${data.number} [${data.state}]: ${data.title}`);
              console.log(`\n${data.body}`);
              for (const comment of data.comments) {
                console.log(`\n${comment.createdAt}\n${comment.body}`);
              }
              if (!data.warnings) return;
              for (const warning of data.warnings) {
                console.log(`\nWarning: ${warning.message}`);
              }
            },
            IssueThreadOutputSchema,
          );
        });
    },
  },

  // ── Vet List ──────────────────────────────────────────────────────────
  {
    name: 'vet-list',
    register(program) {
      program
        .command('vet-list')
        .description('Re-vet all available issues in your curated issue list (#764)')
        .option('--path <file>', 'Path to issue list file (auto-detected if not specified)')
        .option('--concurrency <n>', 'Max parallel vet operations (default: 5)')
        .option('--prune', 'After vetting, remove completed/skipped/low-score items from the file')
        .option('--json', 'Output as JSON')
        .action((options) =>
          executeAction(
            options,
            async () => {
              const { runVetList } = await import('./commands/vet-list.js');
              const concurrency =
                options.concurrency === undefined
                  ? undefined
                  : parsePositiveInteger(options.concurrency, 'concurrency');
              return runVetList({ issueListPath: options.path, concurrency, prune: options.prune });
            },
            (data) => {
              console.log(`\nRe-vetted ${data.summary.total} issues:\n`);
              console.log(`  Still available: ${data.summary.stillAvailable}`);
              console.log(`  At risk:         ${data.summary.atRisk}`);
              console.log(`  Claimed:         ${data.summary.claimed}`);
              console.log(`  Own open PR:     ${data.summary.ownOpenPr}`);
              console.log(`  Closed:          ${data.summary.closed}`);
              console.log(`  Has PR:          ${data.summary.hasPR}`);
              console.log(`  Stalled PR:      ${data.summary.hasStalledPR}`);
              console.log(`  Errors:          ${data.summary.errors}`);
              console.log('');
              for (const result of data.results) {
                const status =
                  result.listStatus === 'still_available' && result.recommendation === 'approve'
                    ? '\u{2705}'
                    : result.listStatus === 'error'
                      ? '\u{274C}'
                      : '\u{26A0}\u{FE0F}';
                const annotation =
                  result.listStatus === 'has_stalled_pr'
                    ? ' (stalled PR, revive opportunity)'
                    : result.listStatus === 'at_risk'
                      ? ' (at risk, mention only)'
                      : result.listStatus === 'own_open_pr'
                        ? ' (you already have an open PR)'
                        : '';
                console.log(
                  `${status} [${result.listStatus}] [${result.recommendation}] ${result.issue.repo}#${result.issue.number}: ${result.issue.title}${annotation}`,
                );
                if (result.errorMessage) {
                  console.log(`   Error: ${result.errorMessage}`);
                  continue;
                }
                // The status alone hid a repo that bans AI work, and a row whose check failed (#2227).
                if (result.verifyError) console.log(`   Not verified (${result.verifyError}); check before starting`);
                if (result.reasonsToSkip.length > 0) console.log(`   Skip: ${result.reasonsToSkip.join(', ')}`);
              }
              if (data.pruneResult) {
                console.log(`\nPruned ${data.pruneResult.removedCount} items from issue list.`);
              }
            },
          ),
        );
    },
  },

  // ── Ledger Backfill ────────────────────────────────────────────────────
  {
    name: 'ledger-backfill',
    register(program) {
      program
        .command('ledger-backfill')
        .description(
          'Fill missing outcome-ledger fields: opened date, closing issue, close reason, list vet score (#1824)',
        )
        .option('--path <file>', 'Path to issue list file (auto-detected if not specified)')
        .option('--json', 'Output as JSON')
        .action((options) =>
          executeAction(
            options,
            async () => {
              const { runLedgerBackfill } = await import('./commands/ledger-backfill.js');
              return runLedgerBackfill({ issueListPath: options.path });
            },
            (data) => {
              console.log(`\nQueried ${data.queried} ledger PRs (${data.unresolved} unresolved).`);
              const f = data.filled;
              console.log(
                `  Filled: openedAt ${f.openedAt}, issueUrl ${f.issueUrl}, closeReason ${f.closeReason}, pick ${f.pick}, firstMaintainerResponseAt ${f.firstMaintainerResponseAt}`,
              );
              console.log(`  List files scanned: ${data.listFiles.length}`);
              if (data.gistSyncWarning) console.log(`  Warning: ${data.gistSyncWarning}`);
            },
          ),
        );
    },
  },

  // ── Eval ───────────────────────────────────────────────────────────────
  {
    name: 'eval',
    localOnly: true,
    register(program) {
      program
        .command('eval')
        .description('Calibration and outcome report from the outcome ledger (#1825)')
        .option('--json', 'Output as JSON')
        .action((options) =>
          executeAction(
            options,
            async () => {
              const { runEval } = await import('./commands/eval.js');
              return runEval();
            },
            (data) => console.log(data.markdown),
          ),
        );
    },
  },

  // ── Skip Add ───────────────────────────────────────────────────────────
  {
    name: 'skip-add',
    localOnly: true,
    register(program) {
      program
        .command('skip-add <issue-url>')
        .description('Append an issue URL to the skipped-issues file (idempotent)')
        .option('--path <file>', 'Skipped-issues file path (falls back to config.skippedIssuesPath)')
        .option('--json', 'Output as JSON')
        .action(async (issueUrl, options) => {
          const { SkipAddOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/skip-add.js')).runSkipAdd({ issueUrl, skipFilePath: options.path }),
            (data) => {
              if (data.added) {
                console.log(`Added to skip list: ${data.url} (${data.date})`);
                console.log(`  File: ${data.path}`);
              } else {
                console.log(`Already on skip list: ${data.url}`);
                console.log(`  File: ${data.path}`);
              }
            },
            SkipAddOutputSchema,
          );
        });
    },
  },

  // ── List Move Tier ─────────────────────────────────────────────────────
  {
    name: 'list-move-tier',
    localOnly: true,
    register(program) {
      program
        .command('list-move-tier <issue-url>')
        .description('Move an issue between Pursue / Maybe / Skip sections of a curated list (#1107)')
        .requiredOption('--tier <tier>', 'Target tier: pursue, maybe, or skip')
        .option('--list-path <file>', 'Path to the markdown issue list (defaults to the configured issueListPath)')
        .option('--json', 'Output as JSON')
        .action(async (issueUrl, options) => {
          const { ListMoveTierOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const tier = String(options.tier).toLowerCase();
              if (tier !== 'pursue' && tier !== 'maybe' && tier !== 'skip') {
                throw new ValidationError(`Invalid --tier "${options.tier}". Must be one of: pursue, maybe, skip.`);
              }
              return (await import('./commands/list-move-tier.js')).runListMoveTier({
                issueUrl,
                tier,
                listPath: options.listPath,
              });
            },
            (data) => {
              if (data.moved) {
                const fromLabel = data.fromTier ? ` (from ${data.fromTier})` : '';
                const countLabel = data.count > 1 ? ` × ${data.count}` : '';
                console.log(`Moved ${data.url} to ${data.toTier}${fromLabel}${countLabel}`);
                console.log(`  File: ${data.filePath}`);
              } else {
                console.log(`No move: ${data.url} — ${data.reason ?? 'unchanged'}`);
                console.log(`  File: ${data.filePath}`);
              }
            },
            ListMoveTierOutputSchema,
          );
        });
    },
  },

  // ── List Mark Done ─────────────────────────────────────────────────────
  {
    name: 'list-mark-done',
    localOnly: true,
    register(program) {
      program
        .command('list-mark-done <issue-url>')
        .description('Mark an issue line in a curated list as done with strikethrough + Done sub-bullet (#1299)')
        .requiredOption('--pr-url <url>', 'PR URL to record on the Done sub-bullet')
        .requiredOption('--pr-status <text>', 'Trailing status, e.g. "merged" or "CI passing"')
        .option('--list-path <file>', 'Path to the markdown issue list (defaults to the configured issueListPath)')
        .option('--json', 'Output as JSON')
        .action(async (issueUrl, options) => {
          const { ListMarkDoneOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              // Not-found now throws ValidationError inside the command (#1406),
              // so library and CLI consumers see the same failure — no CLI-layer
              // re-throw needed (mirrors list-move-tier after #1355).
              return await (
                await import('./commands/list-mark-done.js')
              ).runMarkIssueListItemDone({
                issueUrl,
                prUrl: options.prUrl,
                prStatus: options.prStatus,
                listPath: options.listPath,
              });
            },
            (data) => {
              if (data.marked) {
                const headingNote = data.repoHeadingStruck ? ' (repo heading also struck)' : '';
                console.log(`Marked ${data.url} done${headingNote}`);
                console.log(`  File: ${data.filePath}`);
                console.log(`  Remaining under repo: ${data.remainingUnderRepo}`);
              } else {
                // Reach here only on the idempotent "already marked done" path.
                console.log(`No mark: ${data.url} — ${data.reason ?? 'unchanged'}`);
                console.log(`  File: ${data.filePath}`);
              }
            },
            ListMarkDoneOutputSchema,
          );
        });
    },
  },

  // ── Track ──────────────────────────────────────────────────────────────
  {
    name: 'track',
    register(program) {
      program
        .command('track <pr-url>')
        .description('Inspect a PR (read-only metadata lookup — nothing is persisted; v2 has no local tracking list)')
        .option('--json', 'Output as JSON')
        .action((prUrl, options) =>
          executeAction(
            options,
            async () => (await import('./commands/track.js')).runTrack({ prUrl }),
            (data) => {
              console.log(`\nPR: ${data.pr.repo}#${data.pr.number} - ${data.pr.title}`);
              console.log('Note: In v2, PRs are discovered automatically on each daily run — this command only');
              console.log('fetches metadata for inspection. Nothing is persisted locally.');
            },
          ),
        );
    },
  },

  // The v1→v2 `untrack` and `read` stubs were removed in v4 (#1133). Use
  // `move <pr-url> shelved|auto` to hide/restore PRs in the daily digest.
  // Scripts that hard-coded these commands now get an "unknown command"
  // error from commander.

  // ── Compliance Score ───────────────────────────────────────────────────
  {
    name: 'compliance-score',
    register(program) {
      program
        .command('compliance-score <pr-url>')
        .description('Score a PR against opensource.guide best practices (#1245)')
        .option('--json', 'Output as JSON')
        .action(async (prUrl, options) => {
          const { ComplianceScoreOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/compliance-score.js')).runComplianceScore({ prUrl }),
            (data) => {
              console.log(`\n${data.emoji} PR ${data.pr.repo}#${data.pr.number}: ${data.pr.title}`);
              console.log(`Score: ${data.score}/100 — ${data.rating.replaceAll('_', ' ')}\n`);
              console.log('Checks:');
              for (const [name, check] of Object.entries(data.checks)) {
                const icon = check.status === 'pass' ? 'OK ' : check.status === 'warn' ? 'WARN' : 'FAIL';
                console.log(`  [${icon}] ${name} (${check.weight}%) — ${check.detail}`);
              }
            },
            ComplianceScoreOutputSchema,
          );
        });
    },
  },

  // ── Comments ───────────────────────────────────────────────────────────
  {
    name: 'comments',
    register(program) {
      program
        .command('comments <pr-url>')
        .description('Show all comments on a PR')
        .option('--bots', 'Include bot comments')
        .option('--include-own', 'Include your own comments and reviews')
        .option('--json', 'Output as JSON')
        .action((prUrl: string, options: { bots?: boolean; includeOwn?: boolean; json?: boolean }) =>
          executeAction(
            options,
            async () =>
              (await import('./commands/comments.js')).runComments({
                prUrl,
                showBots: options.bots,
                includeOwn: options.includeOwn,
              }),
            async (data) => {
              const { formatRelativeTime } = await import('./core/dates.js');
              // Bodies arrive `<github-content>`-fenced for agent consumers
              // (#1372); unwrap for human terminal display.
              const { safeExtractFromFence } = await import('./core/untrusted-content.js');
              console.log(`\nFetching comments for: ${prUrl}\n`);
              console.log(`## ${data.pr.title}\n`);
              console.log(`**Status:** ${data.pr.state} | **Mergeable:** ${data.pr.mergeable ?? 'checking...'}`);
              console.log(`**Branch:** ${data.pr.head} -> ${data.pr.base}`);
              console.log(`**URL:** ${data.pr.url}\n`);

              const REVIEW_STATE_LABELS: Record<string, string> = {
                APPROVED: '[Approved]',
                CHANGES_REQUESTED: '[Changes]',
              };
              if (data.reviews.length > 0) {
                console.log('### Reviews (newest first)\n');
                for (const review of data.reviews) {
                  const state = REVIEW_STATE_LABELS[review.state] ?? '[Comment]';
                  const time = review.submittedAt ? formatRelativeTime(review.submittedAt) : '';
                  console.log(`${state} **@${review.user}** (${review.state}) - ${time}`);
                  if (review.body) {
                    console.log(`> ${safeExtractFromFence(review.body).replaceAll('\n', '\n> ')}\n`);
                  }
                }
              }

              if (data.reviewComments.length > 0) {
                console.log('### Inline Comments (newest first)\n');
                for (const comment of data.reviewComments) {
                  const time = formatRelativeTime(comment.createdAt);
                  console.log(`**@${comment.user}** on \`${comment.path}\` - ${time}`);
                  console.log(`> ${safeExtractFromFence(comment.body).replaceAll('\n', '\n> ')}`);
                  console.log('');
                }
              }

              if (data.issueComments.length > 0) {
                console.log('### Discussion (newest first)\n');
                for (const comment of data.issueComments) {
                  const time = formatRelativeTime(comment.createdAt);
                  console.log(`**@${comment.user}** - ${time}`);
                  console.log(
                    `> ${comment.body == null ? '' : safeExtractFromFence(comment.body).replaceAll('\n', '\n> ')}\n`,
                  );
                }
              }

              if (data.reviewComments.length === 0 && data.issueComments.length === 0 && data.reviews.length === 0) {
                console.log('No comments from other users.\n');
              }

              console.log('---');
              console.log(
                `**Summary:** ${data.summary.reviewCount} reviews, ${data.summary.inlineCommentCount} inline comments, ${data.summary.discussionCommentCount} discussion comments`,
              );
            },
          ),
        );
    },
  },

  // ── Post ───────────────────────────────────────────────────────────────
  {
    name: 'post',
    register(program) {
      program
        .command('post <url> [message...]')
        .description('Post a comment to a PR or issue')
        .option('--stdin', 'Read message from stdin')
        .option('--body-file <path>', BODY_FILE_HELP)
        .option('--expect-sha256 <hex>', EXPECT_SHA256_HELP)
        .option('--allow-script-mismatch', ALLOW_SCRIPT_MISMATCH_HELP)
        .option('--json', 'Output as JSON')
        .action(async (url: string, messageParts: string[], options: MessageCliOptions) => {
          const { PostOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const message = await readMessage(options, messageParts);
              const { runPost } = await import('./commands/comments.js');
              return runPost({
                url,
                message,
                expectSha256: options.expectSha256,
                allowScriptMismatch: options.allowScriptMismatch,
              });
            },
            (data) => {
              console.log(`Comment posted: ${data.commentUrl}`);
              if (data.scriptMismatchWarning) console.log(`Warning: ${data.scriptMismatchWarning}`);
            },
            PostOutputSchema,
          );
        });
    },
  },

  // ── Claim ──────────────────────────────────────────────────────────────
  {
    name: 'claim',
    register(program) {
      program
        .command('claim <issue-url> [message...]')
        .description('Claim an issue by posting a comment')
        .option('--body-file <path>', BODY_FILE_HELP)
        .option('--expect-sha256 <hex>', EXPECT_SHA256_HELP)
        .option('--allow-script-mismatch', ALLOW_SCRIPT_MISMATCH_HELP)
        .option('--json', 'Output as JSON')
        .action(async (issueUrl: string, messageParts: string[], options: MessageCliOptions) => {
          const { ClaimOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const { runClaim } = await import('./commands/comments.js');
              // No words and no file means the default claim message.
              const message = (await readMessage(options, messageParts)) || undefined;
              return runClaim({
                issueUrl,
                message,
                expectSha256: options.expectSha256,
                allowScriptMismatch: options.allowScriptMismatch,
              });
            },
            (data) => {
              console.log(`Issue claimed: ${data.commentUrl}`);
              if (data.scriptMismatchWarning) console.log(`Warning: ${data.scriptMismatchWarning}`);
            },
            ClaimOutputSchema,
          );
        });
    },
  },

  // ── Config ─────────────────────────────────────────────────────────────
  {
    name: 'config',
    localOnly: true,
    register(program) {
      program
        .command('config [key] [value]')
        .description('Show configuration, read one setting (key only) or update it (key and value)')
        .option('--json', 'Output as JSON')
        .option('--list-keys', 'List every known config key with descriptions')
        .action(async (key, value, options) => {
          const { ConfigCommandOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            withConflictRetry(async () =>
              (await import('./commands/config.js')).runConfig({
                key,
                value,
                listKeys: options.listKeys,
              }),
            ),
            (data) => {
              if ('keys' in data) {
                console.log('\nConfig keys\n');
                console.log(
                  '  `config <key> <value>` sets every key below except (auto); [setup] and [both] keys also work with `setup --set key=value`.\n',
                );
                for (const def of data.keys) {
                  const flag = def.settableVia === 'auto' ? '(auto)' : `[${def.settableVia}]`;
                  console.log(`  ${def.key.padEnd(28)} ${flag.padEnd(10)} ${def.description}`);
                  console.log(`  ${''.padEnd(28)} ${''.padEnd(10)} value: ${def.valueHint}`);
                }
                console.log('');
              } else if ('config' in data) {
                console.log('\n\u{2699}\u{FE0F} Current Configuration:\n');
                console.log(JSON.stringify(data.config, null, 2));
              } else if ('success' in data) {
                console.log(`Set ${data.key} to: ${data.value}`);
                if (data.warnings) {
                  for (const w of data.warnings) console.warn(w);
                }
              } else {
                console.log(`${data.key}: ${JSON.stringify(data.value)}`);
              }
            },
            ConfigCommandOutputSchema,
          );
        });
    },
  },

  // ── Init ───────────────────────────────────────────────────────────────
  {
    name: 'init',
    register(program) {
      program
        .command('init <username>')
        .description('Save your GitHub username (open PRs are fetched fresh by `daily`, nothing is imported)')
        .option('--json', 'Output as JSON')
        .action(async (username, options) => {
          const { InitOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/init.js')).runInit({ username }),
            (data) => {
              console.log(`\nUsername set to @${data.username}.`);
              console.log('Run `oss-autopilot daily` to fetch your open PRs from GitHub.');
            },
            InitOutputSchema,
          );
        });
    },
  },

  // ── Setup ──────────────────────────────────────────────────────────────
  {
    name: 'setup',
    localOnly: true,
    register(program) {
      program
        .command('setup')
        .description('Interactive setup / configuration')
        .option('--reset', 'Re-run setup even if already complete')
        .option('--set <settings...>', 'Set specific values (key=value)')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { SetupOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            withConflictRetry(async () =>
              (await import('./commands/setup.js')).runSetup({ reset: options.reset, set: options.set }),
            ),
            (data) => {
              if ('success' in data) {
                // --set mode
                for (const [key, value] of Object.entries(data.settings)) {
                  console.log(`\u{2713} ${key}: ${value}`);
                }
                if (data.warnings) {
                  for (const w of data.warnings) {
                    console.warn(w);
                  }
                }
              } else if ('setupComplete' in data && data.setupComplete) {
                // Already complete
                console.log('\n\u{2699}\u{FE0F}  OSS Autopilot Setup\n');
                console.log('\u{2713} Setup already complete!\n');
                console.log('Current settings:');
                console.log(`  GitHub username:    ${data.config.githubUsername || '(not set)'}`);
                console.log(`  Max active PRs:     ${data.config.maxActivePRs}`);
                console.log(`  Dormant threshold:  ${data.config.dormantThresholdDays} days`);
                console.log(`  Approaching dormant: ${data.config.approachingDormantDays} days`);
                console.log(`  Languages:          ${data.config.languages.join(', ')}`);
                console.log(`  Labels:             ${data.config.labels.join(', ')}`);
                console.log(`\nRun 'setup --reset' to reconfigure.`);
              } else if ('setupRequired' in data) {
                // Needs setup
                console.log('\n\u{2699}\u{FE0F}  OSS Autopilot Setup\n');
                console.log('SETUP_REQUIRED');
                console.log('---');
                console.log('Please configure the following settings:\n');
                for (const prompt of data.prompts) {
                  console.log(`SETTING: ${prompt.setting}`);
                  console.log(`PROMPT: ${prompt.prompt}`);
                  const currentVal = Array.isArray(prompt.current) ? prompt.current.join(', ') : prompt.current;
                  console.log(`CURRENT: ${currentVal ?? '(not set)'}`);
                  if (prompt.required) console.log('REQUIRED: true');
                  if (prompt.default !== undefined) {
                    const defaultVal = Array.isArray(prompt.default) ? prompt.default.join(', ') : prompt.default;
                    console.log(`DEFAULT: ${defaultVal}`);
                  }
                  if (prompt.type) console.log(`TYPE: ${prompt.type}`);
                  console.log('');
                }
                console.log('---');
                console.log('END_SETUP_PROMPTS');
              }
            },
            SetupOutputSchema,
          );
        });
    },
  },

  // ── Check Setup ────────────────────────────────────────────────────────
  {
    name: 'checkSetup',
    localOnly: true,
    register(program) {
      program
        .command('checkSetup')
        .description('Check if setup is complete')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { CheckSetupOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/setup.js')).runCheckSetup(),
            (data) => {
              if (data.setupComplete) {
                console.log('SETUP_COMPLETE');
                console.log(`username=${data.username}`);
              } else {
                console.log('SETUP_INCOMPLETE');
              }
            },
            CheckSetupOutputSchema,
          );
        });
    },
  },

  // ── Dashboard Serve ────────────────────────────────────────────────────
  {
    name: 'serve',
    localOnly: true,
    register(program) {
      const dashboardCmd = program.command('dashboard').description('Dashboard commands');
      dashboardCmd
        .command('serve')
        .description('Start interactive dashboard server')
        .option('--port <port>', 'Port to listen on', '3000')
        .option('--no-open', 'Do not open browser automatically')
        .action(async (options) => {
          try {
            const port = parsePort(options.port);
            const { serveDashboard } = await import('./commands/dashboard.js');
            await serveDashboard({ port, open: options.open });
          } catch (err) {
            handleCommandError(err);
          }
        });
      dashboardCmd
        .command('launch')
        .description('Start the dashboard server in the background, or reuse the running one')
        .option('--port <port>', 'Port to try first', '3000')
        .option('--json', 'Output as JSON')
        .action(async (options: { port: string; json?: boolean }) => {
          const { DashboardLaunchOutputSchema } = await import('./formatters/json.js');
          const { runDashboardLaunch } = await import('./commands/dashboard-lifecycle.js');
          await executeAction(
            options,
            async () => runDashboardLaunch({ port: parsePort(options.port) }),
            (data) => {
              const note = data.status === 'already_running' ? ' (already running)' : '';
              console.log(`Dashboard: ${data.url}${note}`);
            },
            DashboardLaunchOutputSchema,
          );
        });
    },
  },

  // ── Parse Issue List ───────────────────────────────────────────────────
  {
    name: 'parse-issue-list',
    localOnly: true,
    register(program) {
      program
        .command('parse-issue-list <path>')
        .description('Parse a markdown issue list into structured JSON')
        .option('--json', 'Output as JSON')
        .action(async (filePath, options) => {
          const { ParseIssueListOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/parse-list.js')).runParseList({ filePath }),
            async (data) => {
              const path = await import('node:path');
              const resolvedPath = path.resolve(filePath);
              console.log(`\n\u{1F4CB} Issue List: ${resolvedPath}\n`);
              console.log(
                `Available: ${data.availableCount} | Completed: ${data.completedCount} | Blocked: ${data.blockedCount}\n`,
              );
              if (data.available.length > 0) {
                console.log('--- Available ---');
                for (const item of data.available) {
                  console.log(`  [${item.tier}] ${item.repo}#${item.number}: ${item.title}`);
                }
              }
              if (data.blocked.length > 0) {
                console.log('\n--- Blocked ---');
                for (const item of data.blocked) {
                  console.log(`  [${item.tier}] ${item.repo}#${item.number}: ${item.title}`);
                }
              }
              if (data.completed.length > 0) {
                console.log('\n--- Completed ---');
                for (const item of data.completed) {
                  console.log(`  [${item.tier}] ${item.repo}#${item.number}: ${item.title}`);
                }
              }
            },
            ParseIssueListOutputSchema,
          );
        });
    },
  },

  // ── Check Integration ──────────────────────────────────────────────────
  {
    name: 'orphan-files',
    localOnly: true,
    register(program) {
      program
        .command('orphan-files')
        .alias('check-integration')
        .description('(deprecated) Detect new files on this branch that no other file references')
        .option('--base <branch>', 'Base branch to compare against', 'main')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          warnDeprecatedCommand('orphan-files');
          const { CheckIntegrationOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/check-integration.js')).runCheckIntegration({ base: options.base }),
            (data) => {
              if (data.newFiles.length === 0) {
                console.log('\nNo new code files to check.');
                return;
              }
              console.log(`\n\u{1F50D} Integration Check (base: ${options.base})\n`);
              console.log(`New files: ${data.newFiles.length} | Unreferenced: ${data.unreferencedCount}\n`);
              for (const file of data.newFiles) {
                const status = file.isIntegrated ? '\u{2705}' : '\u{26A0}\u{FE0F}';
                console.log(`${status} ${file.path}`);
                if (file.isIntegrated) {
                  console.log(`   Referenced by: ${file.referencedBy.join(', ')}`);
                } else {
                  console.log('   Not referenced by any file');
                  if (file.suggestedEntryPoints && file.suggestedEntryPoints.length > 0) {
                    console.log(`   Suggested entry points: ${file.suggestedEntryPoints.join(', ')}`);
                  }
                }
              }
            },
            CheckIntegrationOutputSchema,
          );
        });
    },
  },

  // ── Doctor ─────────────────────────────────────────────────────────────
  {
    name: 'doctor',
    localOnly: true,
    register(program) {
      program
        .command('doctor')
        .description('Run a system-health diagnostic (token, bundle, state, scout, rate limit)')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { DoctorOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/doctor.js')).runDoctor(),
            (data) => {
              console.log('\nSystem health\n');
              for (const check of data.checks) {
                const icon = check.status === 'ok' ? '[OK]   ' : check.status === 'warning' ? '[WARN] ' : '[ERR]  ';
                console.log(`${icon}${check.name}: ${check.message}`);
                if (check.remediation) {
                  console.log(`       ↳ ${check.remediation}`);
                }
              }
              console.log(
                `\n${data.summary.ok} ok / ${data.summary.warnings} warning / ${data.summary.errors} error\n`,
              );
            },
            DoctorOutputSchema,
          );
        });
    },
  },

  // ── Cleanup (#1956) ────────────────────────────────────────────────────
  {
    name: 'cleanup',
    localOnly: true,
    register(program) {
      program
        .command('cleanup')
        .description('List stale overnight worktrees and rejected state copies; --apply removes the safe ones')
        .option('--apply', 'Remove what the dry run lists (clean, pushed, idle worktrees only)')
        .option('--json', 'Output as JSON')
        .action(async (options: { apply?: boolean; json?: boolean }) => {
          const { runCleanup, printCleanup } = await import('./commands/cleanup.js');
          const run = () => {
            const data = runCleanup({ apply: options.apply === true });
            // A scheduler or a script only sees the exit code; the output still prints in full.
            if (data.errors.length > 0) process.exitCode = 1;
            return Promise.resolve(data);
          };
          await executeAction(options, run, printCleanup);
        });
    },
  },

  // ── Local Repos ────────────────────────────────────────────────────────
  {
    name: 'local-repos',
    localOnly: true,
    register(program) {
      program
        .command('local-repos')
        .description('Scan filesystem for local git clones')
        .option('--scan', 'Force re-scan (ignores cache)')
        .option('--paths <dirs...>', 'Directories to scan')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { LocalReposOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () =>
              (await import('./commands/local-repos.js')).runLocalRepos({
                scan: options.scan,
                paths: options.paths,
              }),
            (data) => {
              if (data.fromCache) {
                console.log(`\n\u{1F4C1} Local Repos (cached ${data.cachedAt})\n`);
                printRepos(data.repos);
              } else {
                console.log(`Found ${Object.keys(data.repos).length} repos:\n`);
                printRepos(data.repos);
              }
            },
            LocalReposOutputSchema,
          );
        });
    },
  },

  // ── Startup ────────────────────────────────────────────────────────────
  {
    name: 'startup',
    localOnly: true,
    register(program) {
      program
        .command('startup')
        .description('Run all pre-flight checks and daily fetch in one call')
        .option('--json', 'Output as JSON')
        .option('--compact', 'Reduce JSON payload by omitting summary, repoGroups, and full failure details')
        .action(async (options) => {
          try {
            const { runStartup } = await import('./commands/startup.js');
            const data = await runStartup();
            if (options.json) {
              if (options.compact) {
                const { toCompactStartupOutput } = await import('./formatters/json.js');
                outputJson(toCompactStartupOutput(data), { clearStateNotices: true });
              } else {
                outputJson(data, { clearStateNotices: true });
              }
            } else {
              if (!data.setupComplete) {
                console.log('Setup incomplete. Run /setup-oss first.');
              } else if (data.authError) {
                console.error(`Error: ${data.authError}`);
              } else {
                console.log(`OSS Autopilot v${data.version}`);
                console.log(data.daily?.briefSummary ?? '');
              }
            }
          } catch (err) {
            handleCommandError(err, options.json);
          }
        });
    },
  },

  // The `shelve`/`unshelve` command aliases were retired in #1466 — they
  // duplicated `move <pr-url> shelved|auto`. Use `move` directly.

  // ── Move ───────────────────────────────────────────────────────────
  {
    name: 'move',
    localOnly: true,
    register(program) {
      program
        .command('move <pr-url> <target>')
        .description('Move a PR between states: attention, waiting, shelved, or auto (reset to computed)')
        .option('--json', 'Output as JSON')
        .action(async (prUrl, target, options) => {
          const { MoveOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            withConflictRetry(async () => (await import('./commands/move.js')).runMove({ prUrl, target })),
            (data) => {
              console.log(data.description);
            },
            MoveOutputSchema,
          );
        });
    },
  },

  // ── Dismiss ────────────────────────────────────────────────────────────
  {
    name: 'dismiss',
    localOnly: true,
    register(program) {
      program
        .command('dismiss <url>')
        .description('Dismiss notifications for an issue or PR (resurfaces on new activity)')
        .option(
          '--head <sha>',
          "PR URLs only: the PR's full head SHA now, so the review follow-up stays hidden until a new push or comment",
        )
        .option('--json', 'Output as JSON')
        .action((url: string, options: { head?: string; json?: boolean }) =>
          executeAction(
            options,
            withConflictRetry(async () =>
              (await import('./commands/dismiss.js')).runDismiss({ url, head: options.head }),
            ),
            (data) => {
              if (data.dismissed) {
                console.log(`Dismissed: ${url}`);
                if (data.warning) {
                  // An open PR stays in Needs Attention: the mute lines would be false (#1885).
                  console.log(`Warning: ${data.warning}`);
                } else {
                  console.log('Notifications are now muted.');
                  console.log(
                    options.head
                      ? 'A new push or a comment after this point will resurface it automatically.'
                      : 'New responses after this point will resurface automatically.',
                  );
                }
              } else {
                console.log('Already dismissed.');
              }
            },
          ),
        );
    },
  },

  // ── Undismiss ──────────────────────────────────────────────────────────
  {
    name: 'undismiss',
    localOnly: true,
    register(program) {
      program
        .command('undismiss <url>')
        .description('Undismiss an issue or PR (re-enable notifications)')
        .option('--json', 'Output as JSON')
        .action((url, options) =>
          executeAction(
            options,
            withConflictRetry(async () => (await import('./commands/dismiss.js')).runUndismiss({ url })),
            (data) => {
              if (data.undismissed) {
                console.log(`Undismissed: ${url}`);
                console.log('Notifications are active again.');
              } else {
                console.log('Was not dismissed.');
              }
            },
          ),
        );
    },
  },

  // The `override`/`clear-override` command aliases were retired in #1466 —
  // they wrapped `move <pr-url> attention|waiting|auto`. Use `move` directly.

  // ── Work claims (#1856, #1852) ───────────────────────────────────────
  // State only: claims live in state.json (and the Gist); no GitHub access.
  {
    name: 'work',
    localOnly: true,
    register(program) {
      const group = program
        .command('work')
        .description(
          'Record which items are being worked on: background implementations and PRs under Tier 2 work (#1856, #1852)',
        );

      group
        .command('claim <url>')
        .description(
          'Claim an issue (--kind implementation, while a fix is built) or a PR (--kind pr, while this session works it)',
        )
        .requiredOption('--kind <kind>', 'implementation (issue URL) or pr (PR URL)')
        .requiredOption('--session <name>', 'Name of the session taking the claim')
        .option('--branch <name>', 'Branch the implementation is on')
        .option('--worktree <path>', 'Checkout the implementation runs in (one running implementation per checkout)')
        .option('--run-id <id>', 'Remote worker run id, when the implementation runs off-machine')
        .option('--ttl <hours>', 'Claim lifetime in hours (default: 24 for implementation, 12 for pr)', Number)
        .option('--takeover', 'Replace a live claim another session holds on this item (refused without it)')
        .option('--json', 'Output as JSON')
        .action(
          async (
            url: string,
            options: {
              kind: string;
              session: string;
              branch?: string;
              worktree?: string;
              runId?: string;
              ttl?: number;
              takeover?: boolean;
              json?: boolean;
            },
          ) => {
            const { WorkClaimOutputSchema } = await import('./formatters/json.js');
            const { runWorkClaim } = await import('./commands/work.js');
            const verbs = { claimed: 'Claimed', renewed: 'Renewed', 'took-over': 'Took over' } as const;
            await executeAction(
              options,
              withConflictRetry(() =>
                runWorkClaim({
                  url,
                  kind: options.kind as 'implementation' | 'pr',
                  session: options.session,
                  branch: options.branch,
                  worktree: options.worktree,
                  runId: options.runId,
                  ttlHours: options.ttl,
                  takeover: options.takeover,
                }),
              ),
              (data) => {
                console.log(
                  `${verbs[data.outcome]} ${data.claim.kind} on ${data.claim.url} for session ${data.claim.session} (expires ${data.claim.expiresAt})`,
                );
                if (!data.synced) console.log('Claimed locally only: other machines cannot see this claim yet.');
                if (data.gistSyncWarning) console.log(`Warning: ${data.gistSyncWarning}`);
              },
              WorkClaimOutputSchema,
            );
          },
        );

      group
        .command('finish <url>')
        .description('Mark the implementation claim on an issue finished: its branch is ready to collect and review')
        .option('--session <name>', 'Refuse unless the live claim belongs to this session')
        .option('--json', 'Output as JSON')
        .action(async (url: string, options: { session?: string; json?: boolean }) => {
          const { WorkFinishOutputSchema } = await import('./formatters/json.js');
          const { runWorkFinish } = await import('./commands/work.js');
          await executeAction(
            options,
            withConflictRetry(() => runWorkFinish({ url, session: options.session })),
            (data) => {
              console.log(data.claim ? `Finished: ${url} (session ${data.claim.session})` : `No live claim on ${url}.`);
              if (data.gistSyncWarning) console.log(`Warning: ${data.gistSyncWarning}`);
            },
            WorkFinishOutputSchema,
          );
        });

      group
        .command('release [url]')
        .description('Drop the claim on a URL, or every claim a session holds (--session, optionally --kind)')
        .option('--session <name>', 'Release every claim this session holds')
        .option('--kind <kind>', 'With --session: only claims of this kind (implementation or pr)')
        .option('--pr <url>', 'Record a PR just opened, for the pacing caps (maxNewPrsPerDay, maxNewForksPerDay)')
        .option('--json', 'Output as JSON')
        .action(
          async (
            url: string | undefined,
            options: { session?: string; kind?: string; pr?: string; json?: boolean },
          ) => {
            const { WorkReleaseOutputSchema } = await import('./formatters/json.js');
            const { runWorkRelease } = await import('./commands/work.js');
            await executeAction(
              options,
              withConflictRetry(() =>
                runWorkRelease({
                  url,
                  session: options.session,
                  kind: options.kind as 'implementation' | 'pr' | undefined,
                  pr: options.pr,
                }),
              ),
              (data) => {
                if (data.recordedPR) console.log(`Recorded new PR ${data.recordedPR} for the pacing caps.`);
                const lines = data.released.map((u) => '  ' + u).join('\n');
                console.log(
                  data.released.length === 0
                    ? 'No live claims matched; nothing released.'
                    : `Released ${data.released.length} claim(s):\n${lines}`,
                );
                if (data.gistSyncWarning) console.log(`Warning: ${data.gistSyncWarning}`);
              },
              WorkReleaseOutputSchema,
            );
          },
        );

      group
        .command('list')
        .description('List live claims across sessions and machines')
        .option('--json', 'Output as JSON')
        .action(async (options: { json?: boolean }) => {
          const { WorkListOutputSchema } = await import('./formatters/json.js');
          const { runWorkList } = await import('./commands/work.js');
          await executeAction(
            options,
            () => runWorkList(),
            (data) => {
              if (data.claims.length === 0) {
                console.log('No live work claims.');
              } else {
                console.log(`${data.claims.length} live work claim(s):`);
                for (const claim of data.claims) {
                  const where = claim.worktree ?? claim.runId ?? '';
                  console.log(
                    `  [${claim.kind}/${claim.status}] ${claim.url} — session ${claim.session} ${where}`.trimEnd(),
                  );
                }
              }
              if (data.expiredCount > 0)
                console.log(`${data.expiredCount} expired claim(s) will be pruned on the next write.`);
              const staleness = data.warnings ?? [];
              for (const warning of staleness) console.log(`Warning (may be stale): ${warning.message}`);
            },
            WorkListOutputSchema,
          );
        });
    },
  },

  // ── PR Template ──────────────────────────────────────────────────────
  {
    name: 'pr-template',
    register(program) {
      program
        .command('pr-template <repo>')
        .description("Fetch a repository's PR description template")
        .option('--json', 'Output as JSON')
        .action(async (repo, options) => {
          const { PRTemplateOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/pr-template.js')).runPRTemplate({ repo }),
            (data) => {
              if (data.template) {
                console.log(`\nPR template found at: ${data.source}\n`);
                console.log(data.template);
                if (data.error) console.error(`\nWarning: ${data.error}`);
              } else if (data.error) {
                console.error(`\nWarning: Could not check for PR template: ${data.error}`);
              } else if (data.templates.length > 0) {
                console.log('\nThis repository has no default PR template; pick one of these when it fits:');
                for (const t of data.templates) console.log(`\n--- ${t.source}\n${t.template}`);
              } else {
                console.log('\nNo PR template found for this repository.');
              }
            },
            PRTemplateOutputSchema,
          );
        });
    },
  },

  // ── Repo Cap ─────────────────────────────────────────────────────────
  {
    name: 'repo-cap',
    register(program) {
      program
        .command('repo-cap <repo>')
        .description(
          'Check `owner/repo` against your per-repo open-PR cap (live open-PR count from GitHub) and excludeRepos',
        )
        .option('--json', 'Output as JSON')
        .action(async (repo: string, options: { json?: boolean }) => {
          const { RepoCapStatusSchema } = await import('./formatters/json.js');
          const { runRepoCap } = await import('./commands/repo-cap.js');
          await executeAction(
            options,
            () => runRepoCap({ repo }),
            (data) => {
              const capText = data.cap > 0 ? `${data.openPRCount}/${data.cap}` : `${data.openPRCount} (no cap)`;
              console.log(`\n${data.repo}: ${capText} open PRs, ${data.mergedPRCount} merged`);
              if (data.reason) console.log(`  Warning: ${data.reason}`);
            },
            RepoCapStatusSchema,
          );
        });
    },
  },

  // ── Fork Prune (#1912) ───────────────────────────────────────────────
  {
    name: 'fork-prune',
    register(program) {
      program
        .command('fork-prune')
        .description(
          'List your forks that back no open PR and hold no unmerged work of yours (dry run); --apply deletes exactly the set a dry run printed',
        )
        .option(
          '--apply',
          'Delete the prunable forks. Needs --expect from a dry run and the delete_repo token scope; refused when the set changed since that dry run, and each fork is re-checked right before its delete',
        )
        .option(
          '--expect <digest>',
          'The setDigest a dry run printed: apply refuses unless the prunable set still matches it',
        )
        .option('--json', 'Output as JSON')
        .action(async (options: { apply?: boolean; expect?: string; json?: boolean }) => {
          const { ForkPruneOutputSchema } = await import('./formatters/json.js');
          const { runForkPrune, printForkPrune } = await import('./commands/fork-prune.js');
          const run = async () => {
            const data = await runForkPrune({
              apply: options.apply === true,
              expect: options.expect,
              // Text mode prints each delete as it happens; --json keeps the single envelope.
              ...(!options.json && { onDeleted: (repo: string) => console.log(`Deleted ${repo}`) }),
            });
            // A stopped apply (a delete refused) still prints what it did, then fails the command.
            if (data.error) process.exitCode = 1;
            return data;
          };
          await executeAction(options, run, printForkPrune, ForkPruneOutputSchema);
        });
    },
  },

  // ── PR Preflight (#1952) ─────────────────────────────────────────────
  {
    name: 'pr-preflight',
    // Skips the auth gate, not GitHub: without a token the network checks come back `skipped`.
    localOnly: true,
    register(program) {
      program
        .command('pr-preflight [issue]')
        .description(
          'Gate before opening a PR: upstream drift, base and head branch, working tree, competing work on the issue, repo cap',
        )
        .option('--dir <path>', 'Local clone or worktree to check (default: current directory)')
        .option('--base <branch>', 'Branch the PR will target (default: the upstream default branch)')
        .option('--fetch', 'Fetch the upstream target branch first instead of reporting a stale ref')
        .option('--local', 'Skip every GitHub read: local checks and numbers only')
        .option(
          '--body-file <path>',
          'Staged PR body (a file in the draft directory) to check for a description and the disclosure rule',
        )
        .option('--title-file <path>', 'Staged PR title (a file in the draft directory) to check for a WIP marker')
        .option(
          '--template-file <path>',
          "The repo's PR template (a file in the draft directory); body lines copied from it are not a description",
        )
        .option('--draft', 'The PR will be opened as a draft, which may keep a WIP title')
        .option('--allow-script-mismatch', ALLOW_SCRIPT_MISMATCH_HELP)
        .option('--json', 'Output as JSON')
        .action(async (issue: string | undefined, options: PrPreflightCliOptions) => {
          const { PrPreflightOutputSchema } = await import('./formatters/json.js');
          const { runPrPreflight, printPrPreflight } = await import('./commands/pr-preflight.js');
          const run = async () => {
            const data = await runPrPreflight({
              issue,
              dir: options.dir,
              base: options.base,
              fetch: options.fetch === true,
              local: options.local === true,
              bodyFile: options.bodyFile,
              titleFile: options.titleFile,
              templateFile: options.templateFile,
              draft: options.draft === true,
              allowScriptMismatch: options.allowScriptMismatch === true,
            });
            // A caller that only sees the exit code still stops on a failed gate; the output prints in full.
            if (data.verdict === 'fail') process.exitCode = 1;
            return data;
          };
          await executeAction(options, run, printPrPreflight, PrPreflightOutputSchema);
        });
    },
  },

  // ── PR Create (#2085) ───────────────────────────────────────────────
  {
    name: 'pr-create',
    register(program) {
      program
        .command('pr-create [issue]')
        .description(
          'Run the PR preflight checks on the staged title and body, then open the PR with exactly that title, body and draft value; nothing is created on a failed check',
        )
        .option(
          '--head <head>',
          'The PR head: <fork-owner>:<branch>, or <branch> in the same repo (default: the checked-out branch in the repo origin points at)',
        )
        .requiredOption('--title-file <path>', 'Staged PR title (a file in the draft directory)')
        .requiredOption('--body-file <path>', 'Staged PR body (a file in the draft directory)')
        .requiredOption(
          '--expect-title-sha256 <hex>',
          'The sha256 `draft show` returned for the title the user approved; nothing is created when the file changed since',
        )
        .requiredOption(
          '--expect-body-sha256 <hex>',
          'The sha256 `draft show` returned for the body the user approved; nothing is created when the file changed since',
        )
        .option(
          '--template-file <path>',
          "The repo's PR template (a file in the draft directory); body lines copied from it are not a description, as far as the repo's own templates have them",
        )
        .option('--dir <path>', 'Local clone or worktree with the head branch checked out (default: current directory)')
        .option('--base <branch>', 'Branch the PR will target (default: the upstream default branch)')
        .option('--draft', 'Open the PR as a draft, which may keep a WIP title')
        .option('--allow-script-mismatch', ALLOW_SCRIPT_MISMATCH_HELP)
        .option(
          '--accept <keys>',
          "Comma-separated <id>:<state> keys the user agreed to: each check's acceptKeys, as a refusal prints them in brackets (repo-cap:at-cap, repo-policy:cla, competing-work:at-risk); a competing-work fail only by its exact verdict",
        )
        .option('--json', 'Output as JSON')
        .action(async (issue: string | undefined, options: PrCreateCliOptions) => {
          const { PrCreateOutputSchema } = await import('./formatters/json.js');
          const { runPrCreate, printPrCreate } = await import('./commands/pr-create.js');
          const { assertSha256, readDraft } = await import('./commands/draft.js');
          /** The staged text, only when it is still what the user approved (#2145). */
          const approved = (file: string, sha256: string, flag: string) => {
            const { content } = readDraft(file);
            assertSha256(content, sha256, flag);
            return content;
          };
          const run = async () =>
            runPrCreate({
              issue,
              dir: options.dir,
              base: options.base,
              head: options.head,
              title: approved(options.titleFile, options.expectTitleSha256, '--expect-title-sha256'),
              body: approved(options.bodyFile, options.expectBodySha256, '--expect-body-sha256'),
              template: options.templateFile === undefined ? undefined : readDraft(options.templateFile).content,
              draft: options.draft === true,
              allowScriptMismatch: options.allowScriptMismatch === true,
              accept: options.accept?.split(',').map((id) => id.trim()),
            });
          // The PR exists once run() returns, so a shape mismatch warns instead of reporting a failure.
          const checked = async () => {
            const data = await run();
            if (!PrCreateOutputSchema.safeParse(data).success)
              console.warn('Warning: pr-create output drifted from its schema');
            return data;
          };
          await executeAction(options, checked, printPrCreate);
        });
    },
  },

  // ── Repo Vet (#1271) ────────────────────────────────────────────────
  {
    name: 'repo-vet',
    register(program) {
      program
        .command('repo-vet <repo>')
        .description(
          'Compute the fresh repo health rubric (1–10 score + verdict) for `owner/repo`; includes the cached history score when one exists',
        )
        .option('--json', 'Output as JSON')
        .action(async (repo, options) => {
          const { RepoVetOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/repo-vet.js')).runRepoVet({ repo }),
            (data) => {
              const verdictEmoji =
                data.rubricVerdict === 'recommended'
                  ? '✅'
                  : data.rubricVerdict === 'proceed_with_caution'
                    ? '⚠️'
                    : '❌';
              console.log(
                `\n${verdictEmoji} ${data.repoSlug}: health ${data.rubricScore.toFixed(1)}/10 — ${data.rubricVerdict}`,
              );
              if (data.historyScore !== undefined) {
                // Two different 1–10 scores (#1465) — label both so neither
                // reads as "the" repo score. See docs/repo-scores.md.
                console.log(
                  `  History score (your past PRs here): ${data.historyScore}/10 — cached, distinct from the fresh health score above`,
                );
              }
              console.log(`  Stars: ${data.repoMeta.stars}  Last push: ${data.repoMeta.lastPushed}`);
              if (data.prMergeTime.medianDays !== null) {
                console.log(
                  `  Median merge time (90d): ${data.prMergeTime.medianDays.toFixed(1)} days (${data.prMergeTime.sampleSize} samples)`,
                );
              }
              if (data.mergeRate.percent !== null) {
                console.log(
                  `  Merge rate (90d): ${data.mergeRate.percent.toFixed(0)}% (${data.mergeRate.merged}/${data.mergeRate.opened})`,
                );
              }
              if (data.mergeRate.unknownReason === 'lands_by_closing') {
                console.log(
                  `  Merge rate (90d): unknown (${data.mergeRate.merged}/${data.mergeRate.opened} marked merged, most others closed): the repo may land PRs by closing them, or reject them; look at a few closed PRs`,
                );
              }
              if (data.mergeRate.unknownReason === 'too_early') {
                console.log(
                  data.mergeRate.opened === 0
                    ? '  Merge rate (90d): unknown (no PRs opened)'
                    : `  Merge rate (90d): unknown (${data.mergeRate.opened} PRs opened, none old enough to judge)`,
                );
              }
              if (data.mergeRate.coveredSince) {
                console.log(
                  data.mergeRate.unknownReason
                    ? `  Too many PRs to read: the counts cover only PRs opened since ${data.mergeRate.coveredSince}`
                    : `  Too many PRs to read: merge time, merge rate and score cover only PRs opened since ${data.mergeRate.coveredSince}, and lean low`,
                );
              }
            },
            RepoVetOutputSchema,
          );
        });
    },
  },

  // ── Detect Formatters ────────────────────────────────────────────────
  {
    name: 'detect-formatters',
    localOnly: true,
    register(program) {
      program
        .command('detect-formatters [repo-path]')
        .description('(deprecated) Detect formatters and linters configured in a repository')
        .option('--ci-log <path>', 'Analyze CI log file for formatting failures')
        .option('--json', 'Output as JSON')
        .action(async (repoPath, options) => {
          warnDeprecatedCommand('detect-formatters');
          const { DetectFormattersOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () =>
              (await import('./commands/detect-formatters.js')).runDetectFormatters({
                repoPath,
                ciLog: options.ciLog,
              }),
            (data) => {
              if (data.formatters.length === 0) {
                console.log('\nNo formatters detected.');
              } else {
                console.log(`\nDetected ${data.formatters.length} formatter(s):\n`);
                for (const f of data.formatters) {
                  console.log(`  ${f.name} (${f.configPath})`);
                  console.log(`    Fix:   ${f.fixCommand}`);
                  console.log(`    Check: ${f.checkCommand}`);
                }
              }
              if (data.packageJsonScripts.length > 0) {
                console.log('\npackage.json scripts:');
                for (const s of data.packageJsonScripts) {
                  console.log(`  ${s.name}: ${s.command}`);
                }
              }
              if (data.ciDiagnosis) {
                console.log('');
                if (data.ciDiagnosis.isFormattingFailure) {
                  console.log(`CI Diagnosis: Formatting failure detected (${data.ciDiagnosis.formatter})`);
                  console.log(`  Fix: ${data.ciDiagnosis.fixCommand}`);
                  console.log(`  Evidence: ${data.ciDiagnosis.evidence.join(', ')}`);
                } else {
                  console.log('CI Diagnosis: No formatting failure detected.');
                }
              }
            },
            DetectFormattersOutputSchema,
          );
        });
    },
  },

  // ── Overnight (#1574) ─────────────────────────────────────────────────
  {
    name: 'overnight',
    register(program) {
      const group = program
        .command('overnight')
        .description('Overnight prepare-and-queue run: daily check, morning report, no external side effects (#1574)');

      group
        .command('run', { isDefault: true })
        .description('Run the check, bucket items into prepare vs judgment, write the morning report')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () => (await import('./commands/overnight.js')).runOvernight(),
            (data) => {
              console.log(`Overnight report: ${data.reportPath}`);
              console.log(`  ${data.prepare.length} to prepare, ${data.judgment.length} need your judgment`);
              if (data.carriedPrepared > 0)
                console.log(`  ${data.carriedPrepared} branch(es) carried over from an earlier run`);
              if (data.failures.length > 0)
                console.log(`  ${data.failures.length} PR(s) could not be fetched (listed in the report)`);
              if (data.gistSyncWarning) console.log(`  Warning: ${data.gistSyncWarning}`);
            },
          );
        });

      group
        .command('record')
        .description('Record a branch an agent prepared for the latest overnight run')
        .requiredOption('--url <url>', 'PR or issue URL the branch is for')
        .option('--branch <name>', 'Local branch name (required unless --from-report supplies it)')
        .option('--worktree <path>', 'Worktree path holding the branch')
        .option('--note <text>', 'One-line summary of what was prepared')
        .option(
          '--from-report <file>',
          "File holding the preparer's four-line report; supplies branch, worktree and note without putting agent text on the command line",
        )
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () =>
              (await import('./commands/overnight.js')).runOvernightRecord({
                url: options.url,
                branch: options.branch,
                worktree: options.worktree,
                note: options.note,
                fromReport: options.fromReport,
              }),
            (data) => {
              console.log(`Recorded (${data.preparedCount} prepared): ${data.reportPath}`);
              if (data.reportRecreated)
                console.log('  Report file was missing and has been recreated with only the prepared section');
              if (data.gistSyncWarning) console.log(`  Warning: ${data.gistSyncWarning}`);
            },
          );
        });

      group
        .command('implement-blocked')
        .description("Record that tonight's list issue could not be implemented, so the next run moves on (#1715)")
        .requiredOption('--url <url>', 'The issue URL from the report\'s "Implement tonight" line')
        .option('--note <text>', 'Why it was blocked')
        .option('--from-report <file>', "File holding the preparer's four-line report; supplies the note")
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () =>
              (await import('./commands/overnight.js')).runOvernightImplementBlocked({
                url: options.url,
                note: options.note,
                fromReport: options.fromReport,
              }),
            (data) => {
              console.log(`Recorded as blocked (${data.attemptCount} attempts on the list): ${data.url}`);
              if (data.gistSyncWarning) console.log(`  Warning: ${data.gistSyncWarning}`);
            },
          );
        });

      group
        .command('publish')
        .description(
          'Publish the morning report as it is now to the Gist and the handoff directory (last step of a run)',
        )
        .requiredOption('--report <path>', 'The `reportPath` that `overnight run` returned')
        .requiredOption('--run-at <iso>', 'The `runAt` that `overnight run` returned')
        .option('--json', 'Output as JSON')
        .action(async (options: { json?: boolean; report: string; runAt: string }) => {
          const { runOvernightPublish } = await import('./commands/overnight.js');
          await executeAction(
            options,
            async () => runOvernightPublish({ report: options.report, runAt: options.runAt }),
            (data) => {
              console.log(`Published where configured: ${data.reportPath}`);
              if (data.gistSyncWarning) console.log(`  Warning: ${data.gistSyncWarning}`);
            },
          );
        });

      group
        .command('report')
        .description(
          'Print the latest morning report: the local file, or the copy the overnight machine published to the Gist (#1698)',
        )
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { OvernightReportOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => (await import('./commands/overnight.js')).runOvernightReport(),
            (data) => {
              if (data.content === null) {
                console.log(
                  `No overnight report readable: ${data.reportPath} is not on this machine and nothing has been published to the Gist`,
                );
                return;
              }
              if (data.source === 'gist')
                console.log(`(from the Gist; the file lives on the overnight machine at ${data.reportPath})\n`);
              process.stdout.write(data.content.endsWith('\n') ? data.content : `${data.content}\n`);
            },
            OvernightReportOutputSchema,
          );
        });

      group
        .command('push-prep')
        .description(
          'Push the prepared branches of the latest run to prep/* on your fork (#1698). Post-tick step for a scheduler; the model never runs it',
        )
        .option('--dry-run', 'Resolve targets and print the plan without pushing')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          const { OvernightPushPrepOutputSchema } = await import('./formatters/json.js');
          await executeAction(
            options,
            async () => {
              const data = await (
                await import('./commands/overnight-push-prep.js')
              ).runOvernightPushPrep({
                dryRun: Boolean(options.dryRun),
              });
              // Unattended: a scheduler only sees the exit code. The output
              // (JSON or text) still prints in full.
              if (data.failed > 0) process.exitCode = 1;
              return data;
            },
            (data) => {
              console.log(
                `${data.dryRun ? 'Plan' : 'Pushed'} as @${data.login}: ${data.pushed} pushed, ${data.planned} planned, ${data.skipped} skipped, ${data.failed} failed`,
              );
              for (const r of data.results) {
                const where = r.ref ? ` -> ${r.remote} ${r.ref}` : '';
                console.log(`  [${r.status}] ${r.url} (${r.branch})${where}${r.reason ? `: ${r.reason}` : ''}`);
                if (r.compareUrl) console.log(`    compare: ${r.compareUrl}`);
              }
              if (data.reportRecreated) console.log('  Warning: the report was missing and has been recreated');
              if (data.reportWarning) console.log(`  Warning: ${data.reportWarning}`);
              if (data.gistSyncWarning) console.log(`  Warning: ${data.gistSyncWarning}`);
            },
            OvernightPushPrepOutputSchema,
          );
        });

      group
        .command('schedule')
        .description('Render (or with --install, write) the launchd plist that runs /oss-overnight nightly')
        .option('--hour <n>', 'Local hour to run, 0-23', '2')
        .option('--claude-path <path>', 'Path to the claude binary', 'claude')
        .option('--install', 'Write the plist to ~/Library/LaunchAgents (does not load it)')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () =>
              (await import('./commands/overnight.js')).runOvernightSchedule({
                hour: Number(options.hour),
                claudePath: options.claudePath,
                install: Boolean(options.install),
              }),
            (data) => {
              if (data.installed) console.log(`Wrote ${data.plistPath} and ${data.settingsPath}`);
              else console.log(data.plist);
              console.log(`
Load it with:
  ${data.loadCommand}`);
            },
          );
        });
    },
  },

  // ── Stats ─────────────────────────────────────────────────────────────
  {
    name: 'stats',
    localOnly: true,
    register(program) {
      program
        .command('stats')
        .description('Show contribution statistics')
        .option('--json', 'Output as JSON')
        .option('--markdown', 'Output as shareable markdown report')
        .option('--badge', 'Output as shields.io endpoint JSON')
        .action(async (options) => {
          try {
            const { runStats, formatStatsMarkdown, formatStatsBadge } = await import('./commands/stats.js');
            const data = await runStats();
            if (options.badge) {
              console.log(JSON.stringify(formatStatsBadge(data), null, 2));
            } else if (options.markdown) {
              console.log(formatStatsMarkdown(data));
            } else if (options.json) {
              outputJson(data);
            } else {
              console.log(`\nOSS Contribution Stats (@${data.username})\n`);
              console.log(`  Merged PRs:        ${data.totalMerged}`);
              console.log(`  Closed PRs:        ${data.totalClosed}`);
              console.log(`  Merge Rate:        ${data.mergeRateFormatted}`);
              console.log(`  Active PRs:        ${data.activePRs}`);
              console.log(`  Repos Contributed: ${data.reposContributed}`);
              if (data.topRepos.length > 0) {
                console.log('\n  Top Repos:');
                for (const repo of data.topRepos.slice(0, 5)) {
                  console.log(`    ${repo.repo}: ${repo.mergedCount} merged`);
                }
              }
              console.log('\n  Use --markdown for a shareable report or --badge for shields.io');
            }
          } catch (err) {
            handleCommandError(err, options.json);
          }
        });
    },
  },

  // ── Draft files (#1930) ────────────────────────────────────────────────
  // Local-only and read-only: where to stage text for the user's approval,
  // and one read that yields both the text to show and the hash to pass back.
  {
    name: 'draft',
    localOnly: true,
    register(program) {
      const group = program
        .command('draft')
        .description('Stage text for approval in the owner-only draft directory (~/.oss-autopilot/tmp)');

      group
        .command('path <name>')
        .description('Print the path for a draft file name, creating the draft directory (mode 0700) if needed')
        .option('--json', 'Output as JSON')
        .action(async (name: string, options: { json?: boolean }) => {
          await executeAction(
            options,
            async () => {
              const { runDraftPath } = await import('./commands/draft.js');
              return runDraftPath({ name });
            },
            (data) => {
              console.log(data.path);
            },
          );
        });

      group
        .command('show <file>')
        .description('Read a draft once and return its text with the SHA-256 to pass back as --expect-sha256')
        .option(
          '--untrusted',
          "Wrap the text in the untrusted-content fence (text distilled from other people's writing)",
        )
        .option('--json', 'Output as JSON')
        .action(async (file: string, options: { json?: boolean; untrusted?: boolean }) => {
          await executeAction(
            options,
            async () => {
              const { runDraftShow } = await import('./commands/draft.js');
              return runDraftShow({ file, untrusted: options.untrusted === true });
            },
            (data) => {
              console.log(data.content);
              console.log(`\nsha256: ${data.sha256}`);
            },
          );
        });
    },
  },

  // ── Guidelines (#867) ──────────────────────────────────────────────────
  {
    name: 'guidelines',
    // Skip the preAction auth gate so `guidelines view` works in local mode
    // (returns storageMode: 'local-unavailable'). Subcommands that DO need
    // GitHub auth — `store`/`reset` (Gist) and `fetch-corpus` (PR comment
    // fetch) — call `requireGitHubToken()` themselves and surface a clear
    // error. Pairs with the parent-chain walk in cli.ts preAction (#1208 M2).
    localOnly: true,
    register(program) {
      const group = program
        .command('guidelines')
        .description('Manage per-repo learning guidelines extracted from PR feedback (#867)');

      group
        .command('list')
        .description('List repos with stored guidelines (always empty in local mode)')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () => (await import('./commands/guidelines.js')).runGuidelinesList(),
            (data) => {
              if (data.count === 0) {
                console.log(`No guidelines stored for any repo (storage: ${data.storageMode}).`);
              } else {
                console.log(`${data.count} repo(s) with stored guidelines:`);
                for (const repo of data.repos) console.log(`  ${repo}`);
              }
            },
          );
        });

      group
        .command('view')
        .description('Read the per-repo guidelines file (returns null when none exists or in local mode)')
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () => (await import('./commands/guidelines.js')).runGuidelinesView({ repo: options.repo }),
            (data) => {
              if (data.content === null) {
                console.log(`No guidelines stored for ${data.repo} (storage: ${data.storageMode}).`);
              } else {
                console.log(`# Guidelines for ${data.repo} (${data.byteSize} bytes)\n`);
                console.log(data.content);
              }
            },
          );
        });

      group
        .command('store')
        .description(
          'Persist per-repo guidelines (overwrites). Reads markdown content from --from-file, --content or stdin.',
        )
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option(
          '--from-file <path>',
          'Read the markdown from a draft file (see `draft path`). Needs --expect-sha256; not with --content.',
        )
        .option('--content <markdown>', 'Markdown content. If omitted, reads from stdin.')
        .option('--expect-sha256 <hex>', EXPECT_SHA256_HELP)
        .option('--reviewed', 'Assert the user saw this exact text and approved it. Required; refused when unattended.')
        .option('--json', 'Output as JSON')
        .action(async (options: GuidelinesStoreCliOptions) => {
          await executeAction(
            options,
            async () => {
              const content = await readGuidelinesContent(options);
              const { repo, reviewed = false, expectSha256 } = options;
              const { runGuidelinesStore } = await import('./commands/guidelines.js');
              return runGuidelinesStore({ repo, content, reviewed, expectSha256 });
            },
            (data) => {
              console.log(`Stored ${data.byteSize} bytes of guidelines for ${data.repo}.`);
            },
          );
        });

      group
        .command('mark-extracted')
        .description(
          'Stamp learningsExtractedAt on fetched PRs of a repo so daily stops reporting them as unextracted (#1696)',
        )
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            withConflictRetry(async () =>
              (await import('./commands/guidelines.js')).runMarkExtracted({ repo: options.repo }),
            ),
            (data) => {
              console.log(`Marked ${data.marked} PR(s) in ${data.repo} as extracted.`);
            },
          );
        });

      group
        .command('mark-proposed')
        .description(
          'Record that the guideline proposal file for a repo waits for review on this machine, so other machines do not re-extract it (#2041)',
        )
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--json', 'Output as JSON')
        .action(async (options: { repo: string; json?: boolean }) => {
          await executeAction(
            options,
            withConflictRetry(async () => {
              const { runMarkProposed } = await import('./commands/guidelines.js');
              return runMarkProposed({ repo: options.repo });
            }),
            (data) => {
              console.log(`Marked ${data.marked} PR(s) in ${data.repo} as proposed (${data.path}).`);
            },
          );
        });

      group
        .command('reset')
        .description('Tombstone the guidelines file for a repo (subsequent reads return null)')
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () => (await import('./commands/guidelines.js')).runGuidelinesReset({ repo: options.repo }),
            (data) => {
              console.log(
                data.deleted
                  ? `Reset guidelines for ${data.repo}.`
                  : `No guidelines existed for ${data.repo}; nothing to reset.`,
              );
            },
          );
        });

      group
        .command('fetch-corpus')
        .description('Fetch raw PR comment bundles for the host extract-learnings prompt to consume')
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--limit <n>', 'Max PRs to process (1-10, default 5)')
        .option('--force', 'Re-fetch even when commentsFetchedAt is already set')
        .option('--json', 'Output as JSON')
        .action(async (options) => {
          await executeAction(
            options,
            async () =>
              (await import('./commands/guidelines.js')).runFetchCorpus({
                repo: options.repo,
                limit: options.limit === undefined ? undefined : parsePositiveInteger(options.limit, 'limit'),
                forceRefetch: options.force,
              }),
            (data) => {
              console.log(`Fetched ${data.prCount} PR comment bundle(s) for ${data.repo}.`);
              if (data.skipped > 0) {
                console.log(`  Skipped ${data.skipped} PR(s) already processed (use --force to re-fetch).`);
              }
              // A truncated bundle, or stamps that could not be saved (#2200).
              if (data.warnings) {
                for (const warning of data.warnings) console.log(`  Warning: ${warning}`);
              }
            },
          );
        });
    },
  },

  // ── Open PRs under a human-check policy (#2101) ──────────────────────
  {
    name: 'attestation-prs',
    register(program) {
      program
        .command('attestation-prs')
        .description(
          'List your open PRs in repos whose docs ask contributors to personally test, review or explain their change (reads GitHub; stores nothing)',
        )
        .option('--json', 'Output as JSON')
        .action(async (options: { json?: boolean }) => {
          const { AttestationPRsOutputSchema } = await import('./formatters/json.js');
          const { runAttestationPRs } = await import('./commands/attestation-prs.js');
          await executeAction(options, runAttestationPRs, printAttestationPRs, AttestationPRsOutputSchema);
        });
    },
  },

  // ── Repo contribution policy (#1953) ─────────────────────────────────
  {
    name: 'policy',
    // State only: no GitHub call.
    localOnly: true,
    register(program) {
      const group = program
        .command('policy')
        .description('Per-repo contribution policy: AI policy, disclosure, CLA, commit rules, PR gate (#1953)');

      group
        .command('get')
        .description(
          'Show the policy that applies to a repo (aiPolicyBlocklist read as a ban; quoted repo text fenced)',
        )
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--json', 'Output as JSON')
        .action(async (options: { repo: string; json?: boolean }) => {
          const { PolicyGetOutputSchema } = await import('./formatters/json.js');
          const { runPolicyGet } = await import('./commands/policy.js');
          await executeAction(options, () => runPolicyGet({ repo: options.repo }), printPolicy, PolicyGetOutputSchema);
        });

      group
        .command('set')
        .description('Record the policy you confirmed for a repo (merged over what is stored; refused when unattended)')
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--ai-policy <value>', 'allowed | disclosure-required | banned | unknown')
        .option(
          '--disclosure-text <text>',
          'The disclosure line to put in the PR body; pr-preflight checks the body for it',
        )
        .option('--cla <value>', 'none | required | unknown')
        .option('--pr-gate <value>', 'none | claim-first | maintainer-label | collaborators-only | unknown')
        .option(
          '--gate-label <name>',
          'The issue label a maintainer-label gate waits for; pr-preflight passes only on this exact label ("" clears)',
        )
        .option(
          '--commit-rules <ids>',
          'Comma-separated: conventional-commits, dco-signoff, no-closing-keyword-in-commit ("" clears)',
        )
        .option('--max-open-ai-prs <n>', 'Open AI-assisted PRs the repo allows at once (0 clears)', Number)
        .option('--source <text>', 'Where the rule came from, e.g. a maintainer comment (stored as a short quote)')
        .option('--json', 'Output as JSON')
        .action(async (options: PolicySetCliOptions) => {
          const { PolicyGetOutputSchema } = await import('./formatters/json.js');
          const { runPolicySet } = await import('./commands/policy.js');
          // Commander camel-cases --max-open-ai-prs as maxOpenAiPrs.
          const { maxOpenAiPrs, ...rest } = options;
          await executeAction(
            options,
            withConflictRetry(() => runPolicySet({ ...rest, maxOpenAiPRs: maxOpenAiPrs })),
            (data) => {
              printPolicy(data);
              const change = { added: `  Added ${data.repo} to`, removed: `  Removed ${data.repo} from` };
              if (data.blocklistChange) console.log(`${change[data.blocklistChange]} aiPolicyBlocklist.`);
              if (data.policy?.blocklisted && data.blocklistChange === undefined) {
                console.log('  Banned by aiPolicyBlocklist; set --ai-policy to another value to take it off the list.');
              }
            },
            PolicyGetOutputSchema,
          );
        });

      group
        .command('reset')
        .description('Delete the stored policy for a repo (refused when unattended)')
        .requiredOption('--repo <owner/repo>', 'Repository identifier')
        .option('--json', 'Output as JSON')
        .action(async (options: { repo: string; json?: boolean }) => {
          const { runPolicyReset } = await import('./commands/policy.js');
          await executeAction(
            options,
            withConflictRetry(() => runPolicyReset({ repo: options.repo })),
            (data) => {
              console.log(data.deleted ? `Deleted the policy for ${data.repo}.` : `No policy stored for ${data.repo}.`);
            },
          );
        });
    },
  },
];

const BODY_FILE_HELP =
  'Read the message from a draft file (see `draft path`). Needs --expect-sha256; not with --stdin or positional words.';
const EXPECT_SHA256_HELP = 'Fail before doing anything unless the text hashes to this SHA-256 (from `draft show`)';
const ALLOW_SCRIPT_MISMATCH_HELP =
  "Proceed when the text's script differs from the repo's README and CONTRIBUTING; the mismatch is reported as a warning";

/** Options of the commands that post a message (`post`, `claim`). */
interface MessageCliOptions {
  json?: boolean;
  stdin?: boolean;
  bodyFile?: string;
  expectSha256?: string;
  allowScriptMismatch?: boolean;
}

interface GuidelinesStoreCliOptions {
  json?: boolean;
  repo: string;
  fromFile?: string;
  content?: string;
  reviewed?: boolean;
  expectSha256?: string;
}

/** The message for `post` / `claim`: an approved draft file, stdin (trimmed), or the positional words. */
async function readMessage(options: MessageCliOptions, parts: string[]): Promise<string> {
  if (options.bodyFile !== undefined) {
    const { readApprovedDraft } = await import('./commands/draft.js');
    return readApprovedDraft({
      file: options.bodyFile,
      flag: '--body-file',
      expectSha256: options.expectSha256,
      hasOtherInput: options.stdin === true || parts.length > 0,
    });
  }
  if (options.stdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  return parts.join(' ');
}

async function readGuidelinesContent(options: GuidelinesStoreCliOptions): Promise<string> {
  if (options.fromFile !== undefined) {
    const { readApprovedDraft } = await import('./commands/draft.js');
    return readApprovedDraft({
      file: options.fromFile,
      flag: '--from-file',
      expectSha256: options.expectSha256,
      hasOtherInput: options.content !== undefined,
    });
  }
  return options.content ?? readStdin();
}

/** Text mode for `attestation-prs`. The quoted repo line stays fenced; PR titles are left to `--json`. */
function printAttestationPRs(data: import('./commands/attestation-prs.js').AttestationPRsOutput): void {
  if (data.warning) console.log(`Warning: ${data.warning}`);
  const judged = data.reposChecked - data.unreadRepos.length;
  if (data.reposChecked === 0) console.log('No open PRs found outside your own repos and untracked orgs.');
  if (data.reposChecked > 0 && data.repos.length === 0) {
    console.log(
      `No personal-check rule found: ${judged} of ${data.reposChecked} repo(s) with your open PRs were read in full.`,
    );
  }
  for (const entry of data.repos) {
    console.log(`\n${entry.repo}: contributors must personally test, review or explain their change`);
    console.log(`  ${entry.source}`);
    for (const pr of entry.prs) console.log(`  #${pr.number} ${pr.url}`);
  }
  if (data.unreadRepos.length > 0) {
    console.log(`\nNot judged (a doc could not be read): ${data.unreadRepos.join(', ')}`);
  }
}

/** Text mode for `policy get` / `policy set`. Quoted repo text stays fenced. */
function printPolicy(data: import('./commands/policy.js').PolicyGetOutput): void {
  const { policy } = data;
  if (!policy) {
    console.log(`No contribution policy recorded for ${data.repo}.`);
    return;
  }
  const reviewed = policy.reviewedByUser ? 'set by you' : 'read from repo docs, not reviewed';
  console.log(`\n${data.repo} (${reviewed}, ${policy.updatedAt.slice(0, 10)})`);
  console.log(`  AI policy: ${policy.aiPolicy}${policy.blocklisted ? ' (aiPolicyBlocklist)' : ''}`);
  console.log(`  CLA: ${policy.cla}   PR gate: ${policy.prGate}`);
  if (policy.commitRules.length > 0) console.log(`  Commit rules: ${policy.commitRules.join(', ')}`);
  if (policy.maxOpenAiPRs !== undefined) console.log(`  Max open AI-assisted PRs: ${policy.maxOpenAiPRs}`);
  if (policy.disclosureText) console.log(`  Disclosure: ${policy.disclosureText}`);
  if (policy.gateLabel) console.log(`  Gate label: ${policy.gateLabel}`);
  if (policy.sources) console.log(`  Sources: ${policy.sources}`);
}

/** Read full stdin content. Used when `guidelines store` content isn't passed inline. */
async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new ValidationError('No --content provided and stdin is a TTY. Pipe content or pass --content "...".');
  }
  let data = '';
  for await (const chunk of process.stdin) data += chunk;
  return data;
}
