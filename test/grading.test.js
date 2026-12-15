import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { calculateResult, coverMargin } from '../src/services/results.js';

// Total of 55 (30 + 25) against a posted line of 50.
const final = (total) => ({ status: 'complete', home_score: 30, away_score: 25, home_spread: -3, total });

describe('totals grading', () => {
  test('over wins when the combined score is above the line, loses below, pushes on it', () => {
    assert.equal(calculateResult({ picked_team: 'over' }, final(50)), 'win');
    assert.equal(calculateResult({ picked_team: 'over' }, final(60)), 'loss');
    assert.equal(calculateResult({ picked_team: 'over' }, final(55)), 'push');
  });

  test('under wins when the combined score is below the line, loses above, pushes on it', () => {
    assert.equal(calculateResult({ picked_team: 'under' }, final(60)), 'win');
    assert.equal(calculateResult({ picked_team: 'under' }, final(50)), 'loss');
    assert.equal(calculateResult({ picked_team: 'under' }, final(55)), 'push');
  });

  test('under margin is line minus combined score', () => {
    assert.equal(coverMargin({ picked_team: 'under' }, final(60)), 5);
    assert.equal(coverMargin({ picked_team: 'over' }, final(60)), -5);
  });
});
