#!/usr/bin/env node
/**
 * Ratchet on inline disables of vitest lint rules (#2056).
 *
 *   node scripts/check-vitest-disables.mjs --max <baseline> [root]
 *
 * Counts the `eslint-disable` comments (line, next-line or block) that name a
 * `vitest/` rule in source files under packages/ and scripts/, and fails when
 * the count is above the baseline. The baseline lives next to `--max-warnings`
 * in the root `lint` script; lower it when a disable goes away, never raise it
 * to land a new one. Fix the test instead (pin with an unconditional
 * assertion, or split a table-driven branch into its own test).
 */

import fs from 'node:fs';
import path from 'node:path';

const SCAN_DIRS = ['packages', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git']);
const EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
// The directive, then its comma-separated rule list up to a `vitest/` rule.
// Built from parts so this file does not count itself.
const DISABLE = new RegExp(
  ['eslint', 'disable'].join('-') + String.raw`(?:-next-line|-line)?\s+(?:[\w@/-]+\s*,\s*)*vitest/`,
);

function* sourceFiles(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (SKIP_DIRS.has(entry.name)) continue;
    if (entry.isDirectory()) yield* sourceFiles(full);
    if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) yield full;
  }
}

/** `[file, hits]` for every source file with at least one vitest disable. */
function countDisables(root) {
  const perFile = [];
  for (const dir of SCAN_DIRS) {
    const start = path.join(root, dir);
    if (!fs.existsSync(start)) continue;
    for (const file of sourceFiles(start)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      const hits = lines.filter((line) => DISABLE.test(line)).length;
      if (hits > 0) perFile.push([path.relative(root, file).split(path.sep).join('/'), hits]);
    }
  }
  return perFile;
}

function main(argv) {
  const at = argv.indexOf('--max');
  const max = at === -1 ? NaN : Number(argv[at + 1]);
  if (!Number.isSafeInteger(max) || max < 0) {
    console.error('usage: check-vitest-disables.mjs --max <baseline> [root]');
    return 2;
  }
  const rootArg = argv.find((_, i) => i !== at && i !== at + 1);
  const root = path.resolve(rootArg ?? '.');

  const perFile = countDisables(root);
  const count = perFile.reduce((sum, [, hits]) => sum + hits, 0);
  if (count > max) {
    console.error(
      `vitest eslint-disable comments: ${count}, baseline ${max}. A new disable of a vitest/ rule was added.`,
    );
    console.error('Fix the test instead of disabling the rule. Files with vitest disables:');
    const sorted = perFile.toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [file, hits] of sorted) console.error(`  ${hits}  ${file}`);
    return 1;
  }
  console.log(`vitest eslint-disable comments: ${count}, baseline ${max}.`);
  if (count < max) console.log(`Lower the baseline to ${count} in the root package.json lint script.`);
  return 0;
}

process.exitCode = main(process.argv.slice(2));
