import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const getSeasonRecap = vi.fn();
vi.mock('../api/index.js', () => ({ api: { getSeasonRecap: (...a) => getSeasonRecap(...a) } }));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann' } }) }));

const { default: SeasonRecap } = await import('../components/SeasonRecap.jsx');

const recap = {
  season: 2026,
  champion: { id: 1, display_name: 'ann', wins: 5, losses: 1, pushes: 0, spread_total: 12, rank: 1, pct: 83 },
  standings: [
    { id: 1, display_name: 'ann', wins: 5, losses: 1, pushes: 0, spread_total: 12, rank: 1, pct: 83, best: null, worst: null },
  ],
  group: { weeks: 6, cashed: 2, busted: 4, pushed: 0, longestCashStreak: 1, picks: 6, wins: 5, losses: 1, pushes: 0, coverPct: 83 },
  superlatives: [],
};

afterEach(cleanup);

// Regression: Right Arrow before the recap loaded drove the slide index to -1,
// so the first slide crashed the render once the data arrived.
test('Right Arrow while the recap is loading still lands on the first slide', async () => {
  let resolve;
  getSeasonRecap.mockReturnValue(new Promise(r => { resolve = r; }));

  render(<SeasonRecap season={2026} onClose={() => {}} />);
  expect(screen.getByText('Loading recap…')).toBeTruthy();

  fireEvent.keyDown(window, { key: 'ArrowRight' });
  fireEvent.keyDown(window, { key: ' ' });
  resolve(recap);

  expect(await screen.findByText('Season wrapped')).toBeTruthy();
});
