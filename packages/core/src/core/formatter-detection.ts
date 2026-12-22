/**
 * Formatter Detection Module (#703)
 *
 * Programmatically detects formatters/linters configured in a local repo directory
 * and diagnoses CI formatting failures from log output.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { errorMessage } from './errors.js';
import { debug } from './logger.js';

const MODULE = 'formatter-detection';

export type FormatterName =
  'prettier' | 'eslint' | 'biome' | 'black' | 'ruff' | 'rustfmt' | 'gofmt' | 'clang-format' | 'rubocop' | 'oxfmt';

export interface DetectedFormatter {
  name: FormatterName;
  /** Relative to repo root */
  configPath: string;
  /** e.g., "npx prettier --write ." */
  fixCommand: string;
  /** e.g., "npx prettier --check ." */
  checkCommand: string;
  /** Whether the formatter accepts individual file paths as arguments */
  supportsFileArgs: boolean;
}

export interface FormatterDetectionResult {
  formatters: DetectedFormatter[];
  packageJsonScripts: { name: string; command: string }[];
  repoPath: string;
}

export interface CIFormatterDiagnosis {
  isFormattingFailure: boolean;
  formatter?: FormatterName;
  fixCommand?: string;
  evidence: string[];
}

// ── Prettier config file patterns ──────────────────────────────────────────

const PRETTIER_CONFIG_PATTERNS = [
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.yml',
  '.prettierrc.yaml',
  '.prettierrc.json5',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  '.prettierrc.toml',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
];

// ── ESLint config file patterns ────────────────────────────────────────────

const ESLINT_CONFIG_PATTERNS = [
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.yml',
  '.eslintrc.yaml',
  '.eslintrc.json',
  'eslint.config.js',
  'eslint.config.cjs',
  'eslint.config.mjs',
  'eslint.config.ts',
];

// ── oxfmt config file patterns ─────────────────────────────────────────────

const OXFMT_CONFIG_PATTERNS = ['.oxfmtrc.json', '.oxfmtrc.jsonc', 'oxfmt.config.ts', 'oxfmt.config.mts'];

// ── package.json script names that indicate formatting ─────────────────────

const FORMAT_SCRIPT_NAMES = ['lint:fix', 'format', 'fmt', 'lint', 'format:check', 'format:fix'];

// ── CI log patterns for each formatter ────────────────────────────────────

/**
 * What each tool prints when a file is badly formatted. Never the command
 * itself: a CI log echoes that before every run, a passing one included (#2171).
 */
const CI_PATTERNS: { formatter: FormatterName; patterns: RegExp[] }[] = [
  {
    formatter: 'prettier',
    patterns: [/code style issues? found/i, /forgot to run prettier/i],
  },
  {
    formatter: 'oxfmt',
    patterns: [/format issues found in above \d+ files?/i],
  },
  {
    // "Would reformat: src/app.py" is ruff; black prints the path with no colon.
    formatter: 'ruff',
    patterns: [/\bwould reformat: \S+/i, /ruff format[^\n]{0,200}? would reformat/i],
  },
  {
    // The count is on the line after "Oh no!", behind a timestamp in GitHub logs.
    formatter: 'black',
    patterns: [
      /oh no![^\n]{0,100}? files? would be reformatted/i,
      /oh no![^\n]{0,100}\n[^\n]{0,100}? files? would be reformatted/i,
      /\bwould reformat [\w./\\-]+\.pyi?\b/i,
    ],
  },
  {
    formatter: 'rustfmt',
    patterns: [/\bdiff in [^\n]{1,300}?\.rs\b/i],
  },
  {
    formatter: 'biome',
    patterns: [
      /formatter would have printed the following content/i,
      /file content differs from formatting output/i,
      /found [1-9]\d* fixable diagnostics?/i,
      /biome (?:check|ci|format)\b[^\n]{0,100}? failed\b/i,
    ],
  },
  {
    // Only errors fail the run, so "3 problems (0 errors, 3 warnings)" is a pass.
    formatter: 'eslint',
    patterns: [
      /eslint\D{1,200}\d+ problems? \([1-9]\d* errors?/i,
      /\b[1-9]\d{0,6} errors? and \d{1,7} warnings? potentially fixable with the `--fix` option/i,
    ],
  },
  {
    // `gofmt -d` prints a diff header; golangci-lint names the linter.
    formatter: 'gofmt',
    patterns: [
      /\bdiff (?:-u )?\S{1,300}\.go\.orig\b/i,
      /file is not [`'"]?(?:gofmt|gofumpt|goimports)\b/i,
      /file is not properly formatted \((?:gofmt|gofumpt|goimports)\)/i,
    ],
  },
  {
    formatter: 'clang-format',
    patterns: [/code should be clang-formatted/i],
  },
  {
    formatter: 'rubocop',
    patterns: [/\b[1-9]\d{0,6} offenses? (?:detected|corrected)/i],
  },
];

/**
 * Safely read and parse a JSON file. Returns undefined on failure.
 */
function readJsonFile(filePath: string): unknown | undefined {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(content);
  } catch (err) {
    debug(MODULE, `Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/**
 * Safely read a text file. Returns undefined on failure.
 */
function readTextFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    debug(MODULE, `Failed to read ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
}

/**
 * Find the first existing file from a list of candidates in a directory.
 */
function findFirstExisting(dir: string, candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(dir, candidate))) {
      return candidate;
    }
  }
  return undefined;
}

interface ParsedPackageJson {
  scripts?: Record<string, string>;
  devDependencies?: Record<string, string>;
  dependencies?: Record<string, string>;
}

/**
 * Read and parse package.json once. Returns undefined if not found or invalid.
 */
function readPackageJson(repoPath: string): ParsedPackageJson | undefined {
  return readJsonFile(path.join(repoPath, 'package.json')) as ParsedPackageJson | undefined;
}

/**
 * Extract formatting-related scripts from a parsed package.json.
 */
function extractPackageJsonScripts(pkg: ParsedPackageJson | undefined): { name: string; command: string }[] {
  if (!pkg?.scripts) return [];

  const results: { name: string; command: string }[] = [];
  for (const scriptName of FORMAT_SCRIPT_NAMES) {
    const command = pkg.scripts[scriptName];
    if (command) {
      results.push({ name: scriptName, command });
    }
  }
  return results;
}

/**
 * Check if a package is listed in devDependencies or dependencies.
 */
function hasDependency(pkg: ParsedPackageJson | undefined, name: string): boolean {
  return Object.hasOwn({ ...pkg?.dependencies, ...pkg?.devDependencies }, name);
}

/** A config file's text, each line without its `#` comment and indentation; empty when there is no such file. */
function configText(repoPath: string, fileName: string): string {
  if (!fs.existsSync(path.join(repoPath, fileName))) return '';
  const lines = (readTextFile(path.join(repoPath, fileName)) ?? '').split('\n');
  return lines.map((line) => line.replace(/(?:^|\s)#.*/, '').trim()).join('\n');
}

const WORKFLOW_DIR = path.join('.github', 'workflows');

/** The files of `folder` whose name matches, relative to the repo root. */
function filesIn(repoPath: string, folder: string, name: RegExp): string[] {
  const dir = path.join(repoPath, folder);
  if (!fs.existsSync(dir)) return [];
  try {
    const names = fs.readdirSync(dir);
    return names.filter((file) => name.test(file)).map((file) => path.join(folder, file));
  } catch (err) {
    debug(MODULE, `Failed to list ${dir}: ${errorMessage(err)}`);
    return [];
  }
}

const PRE_COMMIT_CONFIGS = ['.pre-commit-config.yaml', '.pre-commit-config.yml'];

/** The first of `files` with a line one of `signs` matches. */
function fileWith(repoPath: string, files: readonly string[], signs: readonly RegExp[]): string | undefined {
  return files.find((file) => signs.some((sign) => sign.test(configText(repoPath, file))));
}

/** The first file with its TOML table. */
function fileWithTable(repoPath: string, tables: ReadonlyArray<{ file: string; table: string }>): string | undefined {
  return tables.find((t) => configText(repoPath, t.file).split('\n').includes(t.table))?.file;
}

const BLACK_HOOK = /^(?:-\s+)?id:\s+["']?black(?:-jupyter)?["']?$/m;
/** What may stand before a tool's name when it is run: `uv run`, `python -m`. */
const RUNNER = String.raw`(?:(?:uv|poetry|pdm|hatch|pipenv|pipx) run (?:-\S+ )*|uvx |python3? -m )?`;
/** A local hook: `entry: uv run black`. Not `entry: grep -r black`. */
const BLACK_ENTRY = new RegExp(String.raw`^entry:\s+["']?${RUNNER}black(?=[\s"']|$)`, 'm');
/** `black .`, `run: black mypkg tests`, `pip install x && black -l 100 src`. Not `pip install black`. */
const BLACK_COMMAND = new RegExp(
  String.raw`(?:^(?:- )?(?:run: ["']?)?|&& )${RUNNER}black (?!--?(?:version|help|V|h)\b)[\w./-]|\bblack (?:--(?!version|help)|\.)|\bpsf/black@`,
  'm',
);
const RUFF_HOOK = /^(?:-\s+)?id:\s+["']?ruff-format["']?$/m;
// The action takes the subcommand as `args`, a few lines down in the same step.
const RUFF_COMMAND =
  /\bruff format\b|\bruff-action@[^\n]{0,100}\n(?:(?!- |args:)[^\n]{0,200}\n){0,8}args: ["']?format\b/;
/** `["ruff", "format"]`: how a lint script runs it. */
const RUFF_ARGUMENTS = /["']ruff["'],\s*["']format["']/;
/** darker runs the formatter it is given. */
const DARKER_WITH_RUFF = /\bdarker [^\n]{0,200}?--formatter[= ]ruff\b/;
const RUFF_RUNS = [RUFF_COMMAND, RUFF_ARGUMENTS, DARKER_WITH_RUFF];
const RUFF_TABLES = [
  { file: 'pyproject.toml', table: '[tool.ruff.format]' },
  { file: 'ruff.toml', table: '[format]' },
  { file: '.ruff.toml', table: '[format]' },
];

/**
 * black when a hook or CI step runs it, else ruff when something shows `ruff
 * format` is used, else black for a `[tool.black]` table: projects that moved
 * to ruff often leave that table behind. A `[tool.ruff]` table alone only says
 * the project lints with ruff (#2195).
 */
function detectPythonFormatter(repoPath: string): DetectedFormatter | undefined {
  const workflows = filesIn(repoPath, WORKFLOW_DIR, /\.ya?ml$/);
  const ruff =
    fileWithTable(repoPath, RUFF_TABLES) ??
    fileWith(repoPath, PRE_COMMIT_CONFIGS, [RUFF_HOOK, ...RUFF_RUNS]) ??
    fileWith(repoPath, workflows, RUFF_RUNS) ??
    fileWith(repoPath, filesIn(repoPath, 'scripts', /format|lint/i), RUFF_RUNS) ??
    fileWith(repoPath, filesIn(repoPath, 'tools', /format|lint/i), RUFF_RUNS);
  const blackInUse =
    fileWith(repoPath, PRE_COMMIT_CONFIGS, [BLACK_HOOK, BLACK_ENTRY, BLACK_COMMAND]) ??
    fileWith(repoPath, workflows, [BLACK_COMMAND]);
  const blackTable = ruff ? undefined : fileWithTable(repoPath, [{ file: 'pyproject.toml', table: '[tool.black]' }]);
  const black = blackInUse ?? blackTable;
  if (black) {
    return {
      name: 'black',
      configPath: black,
      fixCommand: 'black .',
      checkCommand: 'black --check .',
      supportsFileArgs: true,
    };
  }
  if (!ruff) return undefined;
  return {
    name: 'ruff',
    configPath: ruff,
    fixCommand: 'ruff format .',
    checkCommand: 'ruff format --check .',
    supportsFileArgs: true,
  };
}

/**
 * Detect formatters and linters configured in a repository.
 *
 * Checks config files in priority order using fs.existsSync() / fs.readFileSync().
 * Returns all detected formatters, plus any formatting-related package.json scripts.
 *
 * @param repoPath - Absolute path to the repository root directory
 * @returns Detection result with formatters ordered by priority and extracted package.json scripts
 * @throws {Error} If repoPath does not exist or is not a directory
 */
export function detectFormatters(repoPath: string): FormatterDetectionResult {
  if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
    throw new Error(`Repository path does not exist or is not a directory: ${repoPath}`);
  }

  const formatters: DetectedFormatter[] = [];
  const pkg = readPackageJson(repoPath);

  // 1. Biome (highest priority for JS/TS — replaces prettier + eslint)
  const biomeConfig = findFirstExisting(repoPath, ['biome.json', 'biome.jsonc']);
  if (biomeConfig) {
    formatters.push({
      name: 'biome',
      configPath: biomeConfig,
      fixCommand: 'npx @biomejs/biome check --write',
      checkCommand: 'npx @biomejs/biome check',
      supportsFileArgs: true,
    });
  }

  // oxfmt, before Prettier: a repo that moved to it may still list Prettier
  const oxfmtConfig = findFirstExisting(repoPath, OXFMT_CONFIG_PATTERNS);
  if (oxfmtConfig || hasDependency(pkg, 'oxfmt')) {
    formatters.push({
      name: 'oxfmt',
      configPath: oxfmtConfig ?? 'package.json',
      fixCommand: 'npx oxfmt .',
      checkCommand: 'npx oxfmt --check .',
      supportsFileArgs: true,
    });
  }

  // 2. Prettier
  const prettierConfig = findFirstExisting(repoPath, PRETTIER_CONFIG_PATTERNS);
  if (prettierConfig) {
    formatters.push({
      name: 'prettier',
      configPath: prettierConfig,
      fixCommand: 'npx prettier --write .',
      checkCommand: 'npx prettier --check .',
      supportsFileArgs: true,
    });
  } else if (hasDependency(pkg, 'prettier')) {
    formatters.push({
      name: 'prettier',
      configPath: 'package.json',
      fixCommand: 'npx prettier --write .',
      checkCommand: 'npx prettier --check .',
      supportsFileArgs: true,
    });
  }

  // 3. ESLint
  const eslintConfig = findFirstExisting(repoPath, ESLINT_CONFIG_PATTERNS);
  if (eslintConfig) {
    formatters.push({
      name: 'eslint',
      configPath: eslintConfig,
      fixCommand: 'npx eslint --fix .',
      checkCommand: 'npx eslint .',
      supportsFileArgs: true,
    });
  }

  // 4. Rust (Cargo.toml → rustfmt)
  if (fs.existsSync(path.join(repoPath, 'Cargo.toml'))) {
    formatters.push({
      name: 'rustfmt',
      configPath: 'Cargo.toml',
      fixCommand: 'cargo fmt',
      checkCommand: 'cargo fmt --check',
      supportsFileArgs: false,
    });
  }

  // 5. Python
  const pythonFormatter = detectPythonFormatter(repoPath);
  if (pythonFormatter) formatters.push(pythonFormatter);

  // 6. Go
  if (fs.existsSync(path.join(repoPath, 'go.mod'))) {
    formatters.push({
      name: 'gofmt',
      configPath: 'go.mod',
      fixCommand: 'gofmt -w .',
      checkCommand: 'gofmt -d .',
      supportsFileArgs: true,
    });
  }

  // 7. Clang-format
  if (fs.existsSync(path.join(repoPath, '.clang-format'))) {
    formatters.push({
      name: 'clang-format',
      configPath: '.clang-format',
      fixCommand: 'clang-format -i',
      checkCommand: 'clang-format --dry-run --Werror',
      supportsFileArgs: true,
    });
  }

  // 8. RuboCop
  if (fs.existsSync(path.join(repoPath, '.rubocop.yml'))) {
    formatters.push({
      name: 'rubocop',
      configPath: '.rubocop.yml',
      fixCommand: 'rubocop -a',
      checkCommand: 'rubocop',
      supportsFileArgs: true,
    });
  }

  // Extract package.json scripts
  const packageJsonScripts = extractPackageJsonScripts(pkg);

  debug(MODULE, `Detected ${formatters.length} formatters in ${repoPath}`);

  return { formatters, packageJsonScripts, repoPath };
}

/**
 * Diagnose whether CI log output indicates a formatting failure.
 *
 * Pattern-matches known formatter error strings. When repoPath is provided,
 * cross-references with {@link detectFormatters} to provide a targeted fix command.
 *
 * @param logOutput - Raw CI log output to analyze
 * @param repoPath - Optional repo path for cross-referencing with local formatter config
 * @returns Diagnosis with matched formatter, fix command, and evidence strings
 */
export function diagnoseCIFormatterFailure(logOutput: string, repoPath?: string): CIFormatterDiagnosis {
  if (!logOutput.trim()) {
    return { isFormattingFailure: false, evidence: [] };
  }

  const evidence: string[] = [];
  let matchedFormatter: FormatterName | undefined;

  for (const { formatter, patterns } of CI_PATTERNS) {
    for (const pattern of patterns) {
      const match = logOutput.match(pattern);
      if (match) {
        evidence.push(match[0]);
        if (!matchedFormatter) {
          matchedFormatter = formatter;
        }
      }
    }
  }

  if (!matchedFormatter) {
    return { isFormattingFailure: false, evidence: [] };
  }

  // Cross-reference with local detection to get the fix command
  let fixCommand: string | undefined;
  if (repoPath) {
    try {
      const detected = detectFormatters(repoPath);
      const localMatch = detected.formatters.find((f) => f.name === matchedFormatter);
      if (localMatch) {
        fixCommand = localMatch.fixCommand;
      }
    } catch (err) {
      debug(MODULE, `Cross-reference failed for ${repoPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Fallback fix commands when CI-matched formatter wasn't found locally or no repoPath provided
  if (!fixCommand) {
    const fallbackCommands: Record<FormatterName, string> = {
      prettier: 'npx prettier --write .',
      eslint: 'npx eslint --fix .',
      biome: 'npx @biomejs/biome check --write',
      black: 'black .',
      ruff: 'ruff format .',
      rustfmt: 'cargo fmt',
      gofmt: 'gofmt -w .',
      'clang-format': 'clang-format -i',
      rubocop: 'rubocop -a',
      oxfmt: 'npx oxfmt .',
    };
    fixCommand = fallbackCommands[matchedFormatter];
  }

  return {
    isFormattingFailure: true,
    formatter: matchedFormatter,
    fixCommand,
    evidence,
  };
}

/**
 * Return the first (highest-priority) detected formatter, or undefined if none found.
 *
 * @param result - Detection result from {@link detectFormatters}
 * @returns The highest-priority formatter, or undefined if none detected
 */
export function getPreferredFormatter(result: FormatterDetectionResult): DetectedFormatter | undefined {
  return result.formatters[0];
}
