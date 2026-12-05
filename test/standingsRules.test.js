import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  byStandingsLegacy, byStandingsWinsSpread, standingsComparator, rankingFor, missedWeeks, WINS_SPREAD_FROM_SEASON,
} from '../src/services/standings.js';

const p = (display_name, wins, losses, spread_total, pushes = 0) => ({ display_name, wins, losses, pushes, spread_total });
const order = (list, cmp) => [...list].sort(cmp).map(e => e.display_name);

// 2026's actual finish (after the pick fixes): six players tied on 6 wins.
const season2026 = [
  p('glenngrasha', 6, 4, 77), p('Tanner', 6, 4, 25.5), p('Jobin69', 6, 6, 57), p('G_Money24', 6, 6, -4),
  p('Boxmaster69420', 6, 7, -65.5), p('jimmy', 6, 7, -24.5), p('SammyBigBeans', 6, 7, -7.5),
  p('jungerman', 4, 3, -55.5), p('Mitch', 4, 4, 21), p('r-zenti', 2, 1, 25.5), p('Sundy', 0, 4, -29.5),
];

test('legacy: wins, then fewest losses, then spread (rewards skipping weeks)', () => {
  assert.deepEqual(order(season2026, byStandingsLegacy).slice(0, 7),
    ['glenngrasha', 'Tanner', 'Jobin69', 'G_Money24', 'SammyBigBeans', 'jimmy', 'Boxmaster69420']);
  // a 6-4 outranks a 6-7 even with a much worse spread
  assert.deepEqual(order([p('skipper', 6, 4, -50), p('everyweek', 6, 7, 50)], byStandingsLegacy), ['skipper', 'everyweek']);
});

test('wins-then-spread: the number of losses (i.e. weeks played) no longer matters', () => {
  assert.deepEqual(order([p('skipper', 6, 4, -50), p('everyweek', 6, 7, 50)], byStandingsWinsSpread), ['everyweek', 'skipper']);
});

test('wins-then-spread: more wins always beats fewer, whatever the spread', () => {
  assert.deepEqual(order([p('hot', 5, 0, 200), p('steady', 6, 7, -100)], byStandingsWinsSpread), ['steady', 'hot']);
});

test('wins-then-spread on the 2026 finish: same champion, only the order below it shifts', () => {
  assert.deepEqual(order(season2026, byStandingsWinsSpread).slice(0, 7),
    ['glenngrasha', 'Jobin69', 'Tanner', 'G_Money24', 'SammyBigBeans', 'jimmy', 'Boxmaster69420']);
});

test('ties on wins and spread fall to pushes, then name', () => {
  assert.deepEqual(order([p('b', 5, 5, 10, 0), p('a', 5, 5, 10, 1), p('c', 5, 5, 10, 1)], byStandingsWinsSpread), ['a', 'c', 'b']);
});

test('both rules put players with no settled picks last', () => {
  for (const cmp of [byStandingsLegacy, byStandingsWinsSpread]) {
    assert.deepEqual(order([p('none', 0, 0, null), p('some', 0, 1, -3)], cmp), ['some', 'none']);
  }
});

test('the rule applies from 2027; earlier seasons keep their original ranking', () => {
  assert.equal(WINS_SPREAD_FROM_SEASON, 2027);
  for (const s of [2023, 2024, 2025, 2026]) { assert.equal(standingsComparator(s), byStandingsLegacy); assert.equal(rankingFor(s), 'wins-losses-spread'); }
  for (const s of [2027, 2028, 2031]) { assert.equal(standingsComparator(s), byStandingsWinsSpread); assert.equal(rankingFor(s), 'wins-spread'); }
});

// ---- missed weeks ----
const row = (name, week, settled = true) => ({ name, week, settled });

test('missed weeks counts finished weeks where someone made no pick', () => {
  const rows = [row('a', 1), row('b', 1), row('a', 2), row('b', 3), row('a', 3)];
  assert.deepEqual(missedWeeks(rows), { a: 0, b: 1 }); // b skipped week 2
});

test('a week still in progress (any pick pending) is not counted yet', () => {
  const rows = [row('a', 1), row('b', 1), row('a', 2, false), row('b', 2, false), row('a', 3, false)];
  // week 3 is pending and b hasn't picked: not a miss yet
  assert.deepEqual(missedWeeks(rows), { a: 0, b: 0 });
});

test('weeks before a player\'s first pick are not misses (late joiners)', () => {
  const rows = [row('a', 1), row('a', 2), row('a', 3), row('late', 3), row('a', 4)];
  assert.deepEqual(missedWeeks(rows), { a: 0, late: 1 }); // late started in week 3, skipped week 4
});
