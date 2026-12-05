import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const api = { getSeasons: vi.fn(), getHistory: vi.fn() };
vi.mock('../api/index.js', () => ({ api }));

const { default: History } = await import('../components/History.jsx');

const pick = (over) => ({
  id: 1, display_name: 'ann', result: 'win', picked_team: 'home', current_line: -3, margin: 7,
  home_team: 'Ohio State', away_team: 'Michigan', home_score: 31, away_score: 10, game_status: 'complete', badge: null, ...over,
});

beforeEach(() => api.getSeasons.mockResolvedValue({ seasons: [2026] }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const renderWeek = async (week) => {
  api.getHistory.mockResolvedValue({ history: [{ week_number: 5, season: 2026, is_historical: false, ...week }] });
  render(<History />);
  await screen.findByText('Week 5');
};

test('a cashed week with a voided leg reads 1/1 W, and the voided pick stays listed', async () => {
  await renderWeek({ parlay_result: 'win', picks: [pick(), pick({ id: 2, display_name: 'bob', result: 'void', margin: null, game_status: 'scheduled' })] });
  expect(screen.getByText('PARLAY CASHED')).toBeTruthy();
  expect(screen.getByText('1/1 W')).toBeTruthy();
  expect(screen.getByText('void — game canceled')).toBeTruthy();
});

test('a week where every game was canceled says VOID', async () => {
  await renderWeek({ parlay_result: 'void', picks: [pick({ result: 'void', margin: null, game_status: 'scheduled' })] });
  // once on the week header, once on the voided pick's chip
  expect(screen.getAllByText('VOID')).toHaveLength(2);
  expect(screen.queryByText('PENDING')).toBeNull();
  expect(screen.getByText('0/0 W')).toBeTruthy();
});
