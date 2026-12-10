import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const g = (id, home, away, commence_time) => ({
  id, home_team: home, away_team: away, home_abbr: home.slice(0, 3).toUpperCase(), away_abbr: away.slice(0, 3).toUpperCase(),
  home_spread: -3, total: 50, commence_time, status: 'scheduled', home_rank: null, away_rank: null,
});

// Week of Sat 2026-10-03 (ET).
const games = [
  g(1, 'Ohio State Buckeyes', 'Michigan Wolverines', '2026-10-03T16:00:00Z'),    // Sat noon ET
  g(2, 'Hawaii Rainbow Warriors', 'Fresno State Bulldogs', '2026-10-04T04:15:00Z'), // Sun 12:15 AM ET: not pickable
  g(3, 'Oregon Ducks', 'Washington Huskies', '2026-10-04T00:00:00Z'),            // Sat 8 PM ET: pickable
];

const api = { getGames: vi.fn(), getPicks: vi.fn(), getSeasonStatus: vi.fn(), getConsensus: vi.fn() };
vi.mock('../api/index.js', () => ({ api }));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann' } }) }));

const { default: WeekPicker } = await import('../components/WeekPicker.jsx');

const ORIGINAL_TZ = process.env.TZ;
beforeEach(() => {
  api.getGames.mockResolvedValue({ games, week: 5, season: 2026 });
  api.getPicks.mockResolvedValue({ picks: [] });
  api.getSeasonStatus.mockResolvedValue({ closed: false });
  api.getConsensus.mockResolvedValue({ consensusReached: false });
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(new Date('2026-10-01T12:00:00Z')); // before the deadline
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  if (ORIGINAL_TZ === undefined) delete process.env.TZ; else process.env.TZ = ORIGINAL_TZ;
});

// What the server enforces: only Saturday-in-ET games are listed, whatever the viewer's zone.
for (const tz of ['America/Los_Angeles', 'Pacific/Auckland', 'America/New_York']) {
  test(`${tz}: lists the Saturday-in-ET games and hides the Sunday-in-ET one`, async () => {
    process.env.TZ = tz;
    render(<WeekPicker />);
    expect(await screen.findByText('Michigan Wolverines')).toBeTruthy();
    expect(screen.getByText('Washington Huskies')).toBeTruthy(); // Sat 8 PM ET, already Sunday in Auckland
    expect(screen.queryByText('Fresno State Bulldogs')).toBeNull(); // Sun 12:15 AM ET, Saturday night in LA
  });
}

test('an Auckland viewer still gets the Saturday-night game and its 11:30 AM ET lock', async () => {
  process.env.TZ = 'Pacific/Auckland';
  // Only game: Sat 8 PM ET, which is already Sunday for this viewer. It locks Sat 11:30 AM ET = 15:30Z.
  api.getGames.mockResolvedValue({ games: [games[2]], week: 5, season: 2026 });
  vi.setSystemTime(new Date('2026-10-03T15:29:58Z')); // 2s before the lock
  render(<WeekPicker />);

  const huskies = async () => (await screen.findByText('Washington Huskies')).closest('button');
  expect((await huskies()).disabled).toBe(false);
  // Countdown sets its state in an effect, so the label lands a render after the button.
  expect(await screen.findByText('Pick deadline')).toBeTruthy();

  await act(async () => { vi.advanceTimersByTime(3000); });
  expect((await huskies()).disabled).toBe(true);
  expect(screen.getByText('Locked')).toBeTruthy();
});
