import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const api = { getSeasons: vi.fn(), getLeaderboard: vi.fn(), getSeasonStatus: vi.fn() };
vi.mock('../api/index.js', () => ({ api }));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann' } }) }));

const { default: Leaderboard } = await import('../components/Leaderboard.jsx');

const entry = (over) => ({ id: 1, display_name: 'glenngrasha', wins: 6, losses: 4, pushes: 0, pending: 0, spread_total: 77, streak: null, missed: 0, ...over });

beforeEach(() => {
  api.getSeasons.mockResolvedValue({ seasons: [2026] });
  api.getSeasonStatus.mockResolvedValue({ closed: false });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const renderBoard = async (leaderboard, ranking) => {
  api.getLeaderboard.mockResolvedValue({ leaderboard, season: '2026', ranking });
  render(<Leaderboard />);
  await screen.findByText('glenngrasha');
};

test('shows how many weeks a player skipped, only when they skipped some', async () => {
  await renderBoard([entry({ missed: 3 }), entry({ id: 2, display_name: 'jimmy', wins: 6, losses: 7, missed: 0, spread_total: -24.5 })], 'wins-losses-spread');
  expect(screen.getByText(/3 missed/)).toBeTruthy();
  expect(screen.getAllByText(/missed/)).toHaveLength(1);
});

test('footnote names the ranking rule in use: wins, then spread', async () => {
  await renderBoard([entry()], 'wins-spread');
  expect(screen.getByText(/Ranked by wins, then spread/)).toBeTruthy();
  expect(screen.queryByText(/fewest losses/)).toBeNull();
});

test('footnote names the original rule for seasons that used it', async () => {
  await renderBoard([entry()], 'wins-losses-spread');
  expect(screen.getByText(/Ranked by wins, then fewest losses, then spread/)).toBeTruthy();
});
