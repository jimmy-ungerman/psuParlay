import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = {
  getUsers: vi.fn(), getSeasons: vi.fn(), adminWeeks: vi.fn(), adminGames: vi.fn(), adminAddPick: vi.fn(),
};
vi.mock('../api/index.js', () => ({ api }));

const { default: AddPickForm } = await import('../components/AddPickForm.jsx');

const game = (over) => ({
  id: 10, home_team: 'Northern Illinois Huskies', away_team: 'Illinois State Redbirds', home_abbr: 'NIU', away_abbr: 'ILST',
  home_spread: 3, total: 47.5, status: 'complete', home_score: 24, away_score: 28, claimed_by: null,
  commence_time: '2026-09-12T23:00:00Z', ...over,
});

beforeEach(() => {
  api.getUsers.mockResolvedValue({ users: [{ id: 2, username: 'ann' }, { id: 3, username: 'bob' }] });
  api.getSeasons.mockResolvedValue({ seasons: [2026, 2025] });
  api.adminWeeks.mockResolvedValue({ weeks: [3, 2, 1] });
  api.adminGames.mockResolvedValue({ games: [game(), game({ id: 11, away_abbr: 'OSU', home_abbr: 'PSU', claimed_by: 'bob' })] });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

// Walk the form: week -> game -> player (side defaults to the home team).
async function fill({ gameId = '10', userId = '2' } = {}) {
  render(<AddPickForm />);
  fireEvent.change(await screen.findByLabelText('Week'), { target: { value: '2' } });
  fireEvent.change(await screen.findByLabelText('Game'), { target: { value: gameId } });
  fireEvent.change(screen.getByLabelText('Player'), { target: { value: userId } });
}

test('adds a pick and shows how it graded', async () => {
  api.adminAddPick.mockResolvedValue({ username: 'ann', pick: { result: 'win', picked_team: 'away' } });
  await fill();
  fireEvent.change(screen.getByLabelText('Side'), { target: { value: 'away' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add pick' }));

  await screen.findByText(/Added ann's pick/);
  expect(screen.getByText(/graded WIN/)).toBeTruthy();
  expect(api.adminAddPick).toHaveBeenCalledWith({ userId: 2, gameId: 10, pickedTeam: 'away', note: '', replace: false });
});

test('a game someone already has is marked in the list', async () => {
  render(<AddPickForm />);
  fireEvent.change(await screen.findByLabelText('Week'), { target: { value: '2' } });
  expect(await screen.findByText(/OSU @ PSU.*bob/)).toBeTruthy();
});

test('asks before replacing a player\'s existing pick, then replaces it', async () => {
  const conflict = Object.assign(new Error('ann already has a pick for week 2'), { data: { existing: { game_id: 99 } } });
  api.adminAddPick.mockRejectedValueOnce(conflict).mockResolvedValueOnce({ username: 'ann', pick: { result: 'pending' } });
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Add pick' }));

  await screen.findByText(/already has a pick for week 2/);
  expect(api.adminAddPick).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Replace it' }));
  await waitFor(() => expect(api.adminAddPick).toHaveBeenCalledTimes(2));
  expect(api.adminAddPick.mock.calls[1][0]).toMatchObject({ userId: 2, gameId: 10, replace: true });
  await screen.findByText(/Added ann's pick/);
});

test('other errors are shown and nothing is claimed as added', async () => {
  api.adminAddPick.mockRejectedValue(new Error('bob already has this game'));
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Add pick' }));
  await screen.findByText('bob already has this game');
  expect(screen.queryByText(/Added/)).toBeNull();
});

test('the button stays disabled until a player and a game are chosen', async () => {
  render(<AddPickForm />);
  await screen.findByLabelText('Week');
  expect(screen.getByRole('button', { name: 'Add pick' }).disabled).toBe(true);
});
