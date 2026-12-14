import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const game = {
  id: 1, home_team: 'Ohio State Buckeyes', away_team: 'Michigan Wolverines',
  home_abbr: 'OSU', away_abbr: 'MICH', home_spread: -3, total: 50,
  // Saturday 12:00 ET, so the pick deadline is 11:30 ET = 15:30Z that day
  commence_time: '2027-09-04T16:00:00Z', status: 'scheduled', home_rank: null, away_rank: null,
};

vi.mock('../api/index.js', () => ({
  api: {
    getGames: vi.fn(async () => ({ games: [game], week: 1, season: 2027 })),
    getPicks: vi.fn(async () => ({ picks: [] })),
    getSeasonStatus: vi.fn(async () => ({ closed: false })),
    getConsensus: vi.fn(async () => ({ consensusReached: false })),
  },
}));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann' } }) }));

const { default: WeekPicker } = await import('../components/WeekPicker.jsx');

beforeEach(() => {
  // Fake only the clock and the 1s ticker, so testing-library's own polling still works.
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2027-09-04T15:29:58Z')); // 2s before the deadline
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// Regression: the countdown lives in its own component, so nothing re-rendered
// the slate when the deadline passed and the pick buttons stayed enabled.
test('pick buttons lock the moment the deadline passes, without a refresh', async () => {
  render(<WeekPicker />);

  // Re-query rather than hold a reference: the rows re-create their buttons on every render.
  const michigan = async () => (await screen.findByText('Michigan Wolverines')).closest('button');
  expect((await michigan()).disabled).toBe(false);
  expect(screen.queryByText('Locked')).toBeNull();

  await act(async () => { vi.advanceTimersByTime(3000); });

  expect((await michigan()).disabled).toBe(true);
  expect(screen.getByText('Locked')).toBeTruthy();
});

// Regression: the 1s ticker was never cleared, so after the deadline the slate re-rendered
// (and remounted every pick button) once a second for the rest of game day.
test('the countdown stops ticking once the deadline has passed', async () => {
  render(<WeekPicker />);
  await screen.findByText('Michigan Wolverines');
  expect(vi.getTimerCount()).toBeGreaterThan(0);

  await act(async () => { vi.advanceTimersByTime(3000); });

  expect(screen.getByText('Locked')).toBeTruthy();
  expect(vi.getTimerCount()).toBe(0);
});

test('the pick card says picks lock at 11:30 AM ET, not at kickoff', async () => {
  vi.setSystemTime(new Date('2027-09-04T12:00:00Z'));
  const { api } = await import('../api/index.js');
  api.getPicks.mockResolvedValueOnce({ picks: [{ id: 9, user_id: 1, game_id: 1, picked_team: 'home', result: 'pending', home_team: game.home_team, away_team: game.away_team, home_abbr: 'OSU', away_abbr: 'MICH', current_line: -3, commence_time: game.commence_time, game_status: 'scheduled' }] });
  render(<WeekPicker />);
  await screen.findByText(/Locks at 11:30 AM ET Saturday/);
  expect(screen.queryByText(/Locks at kickoff/)).toBeNull();
});
