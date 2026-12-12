/**
 * computeActionMenu: the thank_contributors item. Kept out of
 * daily-logic.test.ts, which sits at the file-size lint ceiling.
 */

import { describe, it, expect } from 'vitest';
import { computeActionMenu } from './daily-logic.js';
import { makeCapacityAssessment as makeCapacity } from './test-utils.js';

describe('computeActionMenu thank_contributors', () => {
  it('should add a thank_contributors item with the count, after review follow-ups and before search', () => {
    const menu = computeActionMenu([], makeCapacity(), [], undefined, 0, 0, 0, 1, 0, 2);
    const item = menu.items.find((i) => i.key === 'thank_contributors');
    expect(item!.label).toBe('Thank contributors (2)');
    expect(item!.description).toContain('merged into your repos');
    expect(menu.items.map((i) => i.key)).toEqual(['review_follow_ups', 'thank_contributors', 'search', 'done']);
  });

  it('should omit the item when the count is zero or not provided', () => {
    expect(computeActionMenu([], makeCapacity()).items.map((i) => i.key)).toEqual(['search', 'done']);
  });
});
