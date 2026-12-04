import { test } from 'node:test';
import assert from 'node:assert/strict';
import { currentSeason } from '../src/services/season.js';

test('the season rolls over in August, not January', () => {
  assert.equal(currentSeason(new Date(2026, 7, 1)), 2026);   // Aug 1 2026
  assert.equal(currentSeason(new Date(2026, 11, 4)), 2026);  // Dec 2026
  assert.equal(currentSeason(new Date(2027, 0, 1)), 2026);   // Jan 1 2027
  assert.equal(currentSeason(new Date(2027, 6, 31)), 2026);  // Jul 31 2027
  assert.equal(currentSeason(new Date(2027, 7, 1)), 2027);   // Aug 1 2027
});
