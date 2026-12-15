import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const api = {
  getPicks: vi.fn(), getUsers: vi.fn(async () => ({ users: [] })), getParlayRecord: vi.fn(async () => ({})),
  getLeaderboard: vi.fn(async () => ({ leaderboard: [] })), getReactions: vi.fn(async () => ({ reactions: [] })),
  getParlayLink: vi.fn(async () => ({})), getConsensus: vi.fn(async () => ({ consensusReached: false })),
  getComments: vi.fn(async () => ({ comments: [] })),
};
vi.mock('../api/index.js', () => ({ api }));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann' } }) }));

const { default: ParlayCard } = await import('../components/ParlayCard.jsx');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  api.getPicks.mockResolvedValueOnce({ picks: [], week: 3, season: 2027 });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

// Regression: every 60s poll flipped `loading` back on, which replaced the whole slip
// (and the trash-talk draft inside it) with the loading text until the fetch returned.
test('the 60s poll refreshes in place instead of unmounting the slip', async () => {
  render(<ParlayCard />);
  await screen.findByText('Week 3');

  api.getPicks.mockReturnValueOnce(new Promise(() => {})); // the poll is still in flight
  await act(async () => { vi.advanceTimersByTime(60000); });

  expect(api.getPicks).toHaveBeenCalledTimes(2);
  expect(screen.getByText('Week 3')).toBeTruthy();
  expect(screen.queryByText('Loading the slip…')).toBeNull();
});

const pick = { id: 1, user_id: 1, display_name: 'ann', picked_team: 'home', result: 'pending', home_team: 'Ohio State', away_team: 'Michigan', current_line: -3, game_status: 'scheduled', commence_time: '2027-09-04T16:00:00Z' };
const weekOf = (week) => ({ picks: [pick], week, season: 2027 });
const poll = () => act(async () => { vi.advanceTimersByTime(60000); });

test('a trash-talk draft survives a same-week poll but not a rollover to the next week', async () => {
  api.getPicks.mockReset();
  api.getPicks.mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(4));
  render(<ParlayCard />);
  const box = await screen.findByPlaceholderText('Say something…');
  fireEvent.change(box, { target: { value: 'hail state' } });

  await poll();
  expect(screen.getByPlaceholderText('Say something…').value).toBe('hail state');

  await poll();
  await screen.findByText('Week 4');
  expect(screen.getByPlaceholderText('Say something…').value).toBe('');
});

test('a poll that rolls over keeps the old week and its links until the new links arrive', async () => {
  api.getPicks.mockReset();
  api.getPicks.mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(4));
  api.getParlayLink.mockResolvedValueOnce({ draftkings_url: 'https://dk.test/wk3' });
  let release;
  api.getParlayLink.mockReturnValueOnce(new Promise(r => { release = r; }));
  render(<ParlayCard />);
  await screen.findByText('Week 3');

  await poll();
  expect(screen.getByText('Week 3')).toBeTruthy(); // not Week 4 over wk3's links

  await act(async () => { release({ draftkings_url: 'https://dk.test/wk4' }); });
  await screen.findByText('Week 4');
});
