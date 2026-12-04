#!/usr/bin/env node
/**
 * Ratchet on inline disables of vitest lint rules (#2056).
 *
 *   node scripts/check-vitest-disables.mjs --max <baseline> [root]
 *
 * Counts the `eslint-disable` comments (line, next-line or block) that name a
 * `vitest/` rule in source files under packages/ and scripts/, and fails when
 * the count differs from the baseline: above it, a disable was added (fix the
 * test instead: pin with an unconditional assertion, or split a table-driven
 * branch into its own test); below it, lower `--max` in the root `lint`
 * script to the new count so the slack cannot be spent later.
 *
 * In a file the vitest rules apply to (eslint.config.js), a disable with no
 * rule list turns off the vitest rules too, so any such disable fails.
 *
 * Limit: a text scan. Directive text inside a string or template literal is
 * counted too (an over-count, so it fails safe).
 *
 * The root defaults to this script's repository, not the current directory.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_DIRS = ['packages', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
// Directive text is built from parts so this file does not count itself.
const DIRECTIVE = ['eslint', 'disable'].join('-') + '(?:-next-line|-line)?';
// The directive, then its comma-separated rule list (across lines too) up to a `vitest/` rule.
const VITEST_DISABLE = new RegExp(DIRECTIVE + String.raw`\s+(?:[\w@/-]+\s*,\s*)*vitest/`, 'g');
// A directive with no rule list: a block comment that closes (or starts its
// `--` reason) right after it, or a line comment that ends there.
const BARE_DISABLE = new RegExp(
  String.raw`/\*\s*` + DIRECTIVE + String.raw`\s*(?:\*/|--)|//[ \t]*` + DIRECTIVE + String.raw`[ \t]*(?:--|$)`,
  'gm',
);
// The files eslint.config.js applies the vitest rules to.
const VITEST_SCOPE =
  /\.test\.tsx?$|\/src\/test-lib\/.*\.ts$|(?:^|\/)(?:vitest\.config|vitest\.setup|vite\.config)\.ts$/;

function* sourceFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) yield* sourceFiles(full);
    if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) yield full;
  }
}

/** Vitest disables per file, and the vitest-scoped files with a rule-less disable. */
function scan(root, dirs) {
  const perFile = [];
  const bare = [];
  for (const dir of dirs) {
    const start = path.join(root, dir);
    for (const file of sourceFiles(start)) {
      const rel = path.relative(root, file).split(path.sep).join('/');
      const text = fs.readFileSync(file, 'utf8');
      const hits = text.match(VITEST_DISABLE)?.length ?? 0;
      if (hits > 0) perFile.push([rel, hits]);
      const bareHits = VITEST_SCOPE.test(rel) ? (text.match(BARE_DISABLE)?.length ?? 0) : 0;
      if (bareHits > 0) bare.push([rel, bareHits]);
    }
  }
  return { perFile, bare };
}

/** Prints why the counts fail; returns the exit status (0 when they pass). */
function report({ perFile, bare }, max) {
  const count = perFile.reduce((sum, [, hits]) => sum + hits, 0);
  let status = 0;
  if (bare.length > 0) {
    console.error('eslint-disable with no rule list in a test file (it turns off the vitest rules too).');
    console.error('Name the rule you disable. Files:');
    for (const [file, hits] of bare) console.error(`  ${hits}  ${file}`);
    status = 1;
  }
  if (count > max) {
    console.error(
      `vitest eslint-disable comments: ${count}, baseline ${max}. A new disable of a vitest/ rule was added.`,
    );
    console.error('Fix the test instead of disabling the rule. Files with vitest disables:');
    const sorted = perFile.toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [file, hits] of sorted) console.error(`  ${hits}  ${file}`);
    return 1;
  }
  if (count < max) {
    console.error(
      `vitest eslint-disable comments: ${count}, baseline ${max}. Set \`--max ${count}\` for check-vitest-disables.mjs in the root package.json lint script.`,
    );
    return 1;
  }
  console.log(`vitest eslint-disable comments: ${count}, baseline ${max}.`);
  return status;
}

function main(argv) {
  const at = argv.indexOf('--max');
  const max = at === -1 ? NaN : Number(argv[at + 1]);
  if (!Number.isSafeInteger(max) || max < 0) {
    console.error('usage: check-vitest-disables.mjs --max <baseline> [root]');
    return 2;
  }
  const rootArg = argv.find((_, i) => i !== at && i !== at + 1);
  const root = path.resolve(rootArg ?? fileURLToPath(new URL('..', import.meta.url)));
  const dirs = SCAN_DIRS.filter((dir) => fs.existsSync(path.join(root, dir)));
  if (dirs.length === 0) {
    console.error(`check-vitest-disables: no ${SCAN_DIRS.join('/ or ')}/ under ${root}`);
    return 2;
  }
  return report(scan(root, dirs), max);
}

process.exitCode = main(process.argv.slice(2));
