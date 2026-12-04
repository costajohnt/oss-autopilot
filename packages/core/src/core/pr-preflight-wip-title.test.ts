/** The WIP title markers of the pr-description check (#1910, #2087). */
import { describe, expect, it } from 'vitest';
import { hasWipMarker } from './pr-preflight.js';

describe('hasWipMarker (#2087)', () => {
  it.each([
    'WIP Update README: typo',
    'WIP!: x',
    'WIP fix: handle blank input',
    'WIP feat(parser)!: handle blank input',
    'WIP',
    'WIP \u{2013} fix parser',
    'WIP \u{2014} fix parser',
  ])('refuses %j', (title) => {
    expect(hasWipMarker(title)).toBe(true);
  });

  it.each([
    // A word that starts with "wip" is not a marker, nor is WIP followed by a noun it is the subject of.
    'WIP limit for kanban columns',
    'WIP limits per column',
    'WIP label colour fix',
    'wip-tracker: fix import',
    'WIP.js support',
    'Wipeout animation',
    'WIPO filing helper',
    'wip_tracker: fix',
    'Drafts folder sync',
    '[Draft PR template] add checklist',
    '(wip-limit) fix',
    'docs: [draft] guide',
    // Ambiguous, accepted as passes: the same shape as wip-tracker.
    'WIP-fix parser',
    'WIP.fix parser',
    'WIP -fix',
  ])('passes %j', (title) => {
    expect(hasWipMarker(title)).toBe(false);
  });
});
