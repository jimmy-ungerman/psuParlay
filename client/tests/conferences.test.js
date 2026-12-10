import { describe, expect, test } from 'vitest';
import { getConference, matchesSearch } from '../utils/conferences.js';

const game = { home_team: 'Ohio State Buckeyes', away_team: 'Michigan Wolverines' };

describe('getConference', () => {
  test('resolves an exact ESPN displayName', () => {
    expect(getConference('Penn State Nittany Lions')).toBe('Big Ten');
    expect(getConference('Georgia Bulldogs')).toBe('SEC');
  });

  test('ignores case and stray whitespace', () => {
    expect(getConference('ohio state buckeyes')).toBe('Big Ten');
    expect(getConference('  Michigan Wolverines ')).toBe('Big Ten');
  });

  test('ignores accents', () => {
    // Both real San Jose spellings are listed in TEAMS, so they never test the
    // normalizer. An accent that no listed key has only resolves when folded away.
    expect(getConference('Sán Jose State Spartans')).toBe('Mtn West');
  });

  test('an unknown or missing team is Other', () => {
    expect(getConference('')).toBe('Other');
    expect(getConference(null)).toBe('Other');
    expect(getConference('Nowhere University')).toBe('Other');
  });
});

describe('matchesSearch', () => {
  test('an empty query matches everything', () => {
    expect(matchesSearch(game, '')).toBe(true);
    expect(matchesSearch(game, null)).toBe(true);
    expect(matchesSearch(game, '   ')).toBe(true);
  });

  test('matches a team name by substring, any case', () => {
    expect(matchesSearch(game, 'michigan')).toBe(true);
    expect(matchesSearch(game, 'BUCKEYES')).toBe(true);
    expect(matchesSearch(game, 'wolverines')).toBe(true);
  });

  test('expands an abbreviation to its teams', () => {
    // "osu" is not a substring of either team name; it only matches because the
    // OSU nickname maps to Ohio State (and Oklahoma State).
    expect(matchesSearch(game, 'osu')).toBe(true);
    expect(matchesSearch(game, 'os')).toBe(true); // a prefix of the OSU nickname
    expect(matchesSearch({ home_team: 'Oklahoma State Cowboys', away_team: 'x' }, 'osu')).toBe(true);
  });

  test('a query that matches neither team nor nickname is false', () => {
    expect(matchesSearch(game, 'zzz')).toBe(false);
    expect(matchesSearch(game, 'tennessee')).toBe(false);
  });
});