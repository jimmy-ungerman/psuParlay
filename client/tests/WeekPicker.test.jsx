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
