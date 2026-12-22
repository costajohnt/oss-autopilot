/**
 * Stylesheet contracts for the dashboard the server serves (#2189).
 *
 * jsdom computes no layout and vitest serves `.css` imports as empty modules,
 * so the narrow-screen fixes are pinned as text: each declaration below was
 * missing when the page scrolled sideways under 900 px. Lives in core, like
 * version-sources-contract.test.ts, because this package has Node types and
 * the dashboard's test environment does not.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const css = fs.readFileSync(path.resolve(__dirname, '../../../dashboard/src/styles.css'), 'utf8');

/** The body of the first `@media (<query>)` block in the stylesheet. */
function mediaBlock(query: string): string {
  const start = css.indexOf(`@media (${query})`);
  expect(start, `no @media (${query}) block`).toBeGreaterThanOrEqual(0);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unterminated @media (${query}) block`);
}

/** The declarations of the first rule for exactly `selector` inside `sheet` (prettier writes `selector {` on its own line). */
function rule(sheet: string, selector: string): string {
  const escaped = selector.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const pattern = new RegExp(String.raw`\n[ \t]*${escaped} \{([^}]*)\}`);
  const match = pattern.exec(sheet);
  expect(match, `no rule for ${selector}`).not.toBeNull();
  return match![1]!;
}

describe('dashboard styles.css below 900 px (#2189)', () => {
  const narrow = mediaBlock('max-width: 900px');

  it('stretches the stacked content column so the list cannot take the width of its longest title', () => {
    expect(rule(narrow, '.dashboard-content')).toContain('align-items: stretch');
  });

  it('shortens a long repo name and gives the title its own line, so title, status and age all stay visible', () => {
    expect(rule(narrow, '.pr-row')).toContain('grid-template-columns: auto minmax(0, 1fr) auto auto');
    expect(rule(narrow, '.pr-row-id')).toContain('text-overflow: ellipsis');
    expect(rule(narrow, '.pr-row-title')).toContain('grid-row: 2');
  });

  it('wraps the header stats so the theme button stays inside a phone-width window', () => {
    expect(rule(css, '.header-stats')).toContain('flex-wrap: wrap');
  });

  it('lets chart cards shrink again after the window narrows', () => {
    expect(rule(css, '.chart-panel > *')).toContain('min-width: 0');
  });
});
