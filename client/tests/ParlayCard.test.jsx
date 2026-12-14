import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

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
