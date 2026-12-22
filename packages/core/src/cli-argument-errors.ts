/**
 * Keeps the `--json` contract for errors commander finds while parsing argv
 * (#2184): a missing argument or required option, an unknown option or
 * command. Commander reports those as text on stderr and exits before any
 * action runs, so executeAction never sees them. Lives outside cli.ts because
 * cli.ts parses argv at import time and cannot be imported by a test.
 */

import type { Command } from 'commander';
import { outputJsonError } from './formatters/json.js';

/**
 * Print the standard error envelope for commander's own errors when `argv`
 * asks for JSON; without `--json` nothing changes. Call it before any command
 * is registered: subcommands copy these settings when they are created.
 */
export function installArgumentErrors(program: Command, argv: readonly string[]): void {
  if (!argv.includes('--json')) return;
  program.configureOutput({
    // The envelope carries the message, as for every other --json error.
    outputError: () => {},
  });
  program.exitOverride((err) => {
    // Exit code 0 is --help or --version, which print their own text.
    if (err.exitCode !== 0) outputJsonError(err.message.replace(/^error: /, ''), 'VALIDATION');
    // Commander exits with err.exitCode once this returns.
  });
}
