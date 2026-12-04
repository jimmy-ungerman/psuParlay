import { test } from 'node:test';
import assert from 'node:assert/strict';
import { weekBadges } from '../src/services/weekBadges.js';

const p = (result, margin) => ({ result, margin });

test('MVP is the biggest cover, biggest miss is the worst loss', () => {
  assert.deepEqual(
    weekBadges([p('win', 3), p('win', 14), p('loss', -2), p('loss', -9.5)]),
    [null, 'mvp', null, 'miss']
  );
});

test('no badges until the whole week is settled', () => {
  assert.deepEqual(weekBadges([p('win', 3), p('pending', null), p('loss', -2)]), [null, null, null]);
});

test('needs at least two picks', () => {
  assert.deepEqual(weekBadges([p('win', 7)]), [null]);
});

test('no MVP in a week nobody covered, no miss in a week nobody missed', () => {
  assert.deepEqual(weekBadges([p('loss', -3), p('loss', -8)]), [null, 'miss']);
  assert.deepEqual(weekBadges([p('win', 3), p('win', 8)]), [null, 'mvp']);
});

test('pushes and unknown margins get nothing; ties share the badge', () => {
  assert.deepEqual(weekBadges([p('push', 0), p('win', 5), p('win', 5), p('win', null)]), [null, 'mvp', 'mvp', null]);
});
