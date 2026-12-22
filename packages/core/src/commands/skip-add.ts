import * as fs from 'node:fs';
import path from 'node:path';
import { loadSkippedIssues } from './skip-file-parser.js';
import { getStateManager } from '../core/index.js';
import { getMachinePath } from '../core/local-config.js';
import { ValidationError } from '../core/errors.js';
import { canonicalGitHubUrl } from '../core/urls.js';

const FILE_HEADER = '# Skipped Issues — permanent\n# Format: YYYY-MM-DD URL\n\n';

export interface SkipAddOptions {
  issueUrl: string;
  /** Override the configured `skippedIssuesPath`. */
  skipFilePath?: string;
  /** Injected for deterministic tests. Defaults to `new Date()`. */
  now?: Date;
}

export interface SkipAddOutput {
  added: boolean;
  alreadyPresent: boolean;
  url: string;
  path: string;
  /** Populated only when an entry was appended. */
  date?: string;
}

function formatUtcDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Append an issue URL to the skipped-issues file, in its canonical form (no
 * query, fragment or trailing path, #2184).
 *
 * Creates the file with the standard header if it doesn't exist. If the URL
 * is already present (per the skip-file-parser's view of the file), this is
 * a no-op and returns `alreadyPresent: true`. An entry in another letter case
 * does not count: scout filters by exact URL, so that one may have no effect.
 *
 * @throws when no path can be resolved or the URL isn't a GitHub issue/PR URL.
 */
export function runSkipAdd(options: SkipAddOptions): SkipAddOutput {
  const skipFilePath = options.skipFilePath ?? getMachinePath('skippedIssuesPath', getStateManager().getState().config);

  if (!skipFilePath) {
    throw new Error(
      'No skipped-issues path configured. Set one via `oss-autopilot setup --set skippedIssuesPath=<path>` or pass --path.',
    );
  }

  const url = canonicalGitHubUrl(options.issueUrl);
  if (!url) {
    throw new ValidationError(`Invalid GitHub issue or PR URL: ${options.issueUrl}`);
  }

  const existing = loadSkippedIssues(skipFilePath);
  if (existing.some((entry) => entry.url === url)) {
    return {
      url,
      added: false,
      alreadyPresent: true,
      path: skipFilePath,
    };
  }

  if (!fs.existsSync(skipFilePath)) {
    // A path whose directory is missing is usually another machine's synced
    // value (#1950): say so instead of failing with a bare ENOENT, and never
    // create directories for it.
    if (!fs.existsSync(path.dirname(path.resolve(skipFilePath)))) {
      throw new Error(
        `Skipped-issues file ${skipFilePath} cannot be created: its directory does not exist on this machine. ` +
          'Set the path for this machine via `oss-autopilot setup --set skippedIssuesPath=<path>` or pass --path.',
      );
    }
    fs.writeFileSync(skipFilePath, FILE_HEADER);
  }

  const date = formatUtcDate(options.now ?? new Date());
  // A hand-edited file may lack the final newline: without one, the new entry
  // would run into the last line and spoil both.
  const separator = /[^\n]$/.test(fs.readFileSync(skipFilePath, 'utf8')) ? '\n' : '';
  fs.appendFileSync(skipFilePath, `${separator}${date} ${url}\n`);

  return {
    added: true,
    alreadyPresent: false,
    path: skipFilePath,
    url,
    date,
  };
}
