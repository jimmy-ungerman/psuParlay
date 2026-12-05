import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const api = {
  // slip
  getPicks: vi.fn(), getUsers: vi.fn(), getParlayRecord: vi.fn(), getLeaderboard: vi.fn(),
  getReactions: vi.fn(), getParlayLink: vi.fn(), getConsensus: vi.fn(), getComments: vi.fn(),
  // pick sheet
  getGames: vi.fn(), getSeasonStatus: vi.fn(),
};
vi.mock('../api/index.js', () => ({ api }));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann' } }) }));

const { default: ParlayCard } = await import('../components/ParlayCard.jsx');
const { default: WeekPicker } = await import('../components/WeekPicker.jsx');

const game = {
  home_team: 'Ohio State Buckeyes', away_team: 'Michigan Wolverines', home_abbr: 'OSU', away_abbr: 'MICH',
  commence_time: '2099-10-10T16:00:00Z', home_spread: -3, total: 50, home_rank: null, away_rank: null,
};
const pick = (over) => ({
  id: 1, user_id: 1, display_name: 'ann', picked_team: 'home', result: 'pending', current_line: -3, margin: null,
  game_id: 1, game_status: 'in_progress', game_status_note: null, home_score: 14, away_score: 7, ...game, ...over,
});

beforeEach(() => {
  api.getUsers.mockResolvedValue({ users: [{ id: 1, username: 'ann' }] });
  api.getParlayRecord.mockResolvedValue({ allTime: { wins: 0, losses: 0, pushes: 0 } });
  api.getLeaderboard.mockResolvedValue({ leaderboard: [] });
  api.getReactions.mockResolvedValue({ reactions: [] });
  api.getComments.mockResolvedValue({ comments: [] });
  api.getParlayLink.mockResolvedValue({ draftkings_url: null, fanduel_url: null });
  api.getConsensus.mockResolvedValue({ consensusReached: false });
  api.getSeasonStatus.mockResolvedValue({ closed: false });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

// The slip header's own "Live" chip is the parlay's verdict (it's alive while any
// pick is pending), so these look at the leg's mark specifically.
const renderSlip = async (p) => {
  api.getPicks.mockResolvedValue({ picks: [p], week: 5, season: 2099 });
  const { container } = render(<ParlayCard />);
  await screen.findByText('Michigan Wolverines', { exact: false });
  return { legMark: () => container.querySelector('.leg .mark'), pulsing: () => !!container.querySelector('.leg .pulse-dot') };
};

// ---- the slip ----
test('slip: a game ESPN reports as postponed mid-game still shows its score', async () => {
  const slip = await renderSlip(pick({ game_status_note: 'postponed' }));
  expect(slip.legMark().textContent).toBe('Postponed');
  expect(slip.pulsing()).toBe(false); // not being played right now
  expect(screen.getByText('MICH 7–14 OSU')).toBeTruthy(); // the score is still going
});

test('slip: a normal live game still says Live', async () => {
  const slip = await renderSlip(pick());
  expect(slip.legMark().textContent).toBe('Live');
  expect(slip.pulsing()).toBe(true);
  expect(screen.queryByText('Postponed')).toBeNull();
});

test('slip: a game postponed before kickoff says Postponed and shows no score', async () => {
  const slip = await renderSlip(pick({ game_status: 'scheduled', game_status_note: 'postponed', home_score: null, away_score: null }));
  expect(slip.legMark().textContent).toBe('Postponed');
  expect(screen.queryByText(/MICH \d/)).toBeNull();
});

test('slip: a settled pick shows its W/L, not the delay note', async () => {
  await renderSlip(pick({ result: 'win', game_status: 'complete', game_status_note: null, home_score: 31, away_score: 10 }));
  expect(screen.getByText('W')).toBeTruthy();
  expect(screen.queryByText('Postponed')).toBeNull();
});

// ---- the pick sheet ----
const renderSheet = async (over) => {
  api.getGames.mockResolvedValue({ games: [{ id: 1, status: 'in_progress', status_note: null, home_score: 14, away_score: 7, ...game, ...over }], week: 5, season: 2099 });
  api.getPicks.mockResolvedValue({ picks: [], week: 5, season: 2099 });
  render(<WeekPicker />);
  await screen.findByText('Michigan Wolverines');
};

test('pick sheet: a delayed live game shows the label and keeps the score', async () => {
  await renderSheet({ status_note: 'delayed' });
  expect(screen.getByText('Delayed · OSU 14–7 MICH')).toBeTruthy();
});

test('pick sheet: a game postponed before kickoff shows the label without a score', async () => {
  await renderSheet({ status: 'scheduled', status_note: 'postponed', home_score: null, away_score: null });
  expect(screen.getByText('Postponed')).toBeTruthy();
});

test('pick sheet: a normal live game still says Live', async () => {
  await renderSheet({});
  expect(screen.getByText('Live')).toBeTruthy();
});

test('slip: a pick on a canceled game is marked void and is not a live leg', async () => {
  const slip = await renderSlip(pick({ result: 'void', game_status: 'scheduled', game_status_note: 'canceled', home_score: null, away_score: null }));
  expect(slip.legMark().textContent).toBe('V');
  expect(slip.pulsing()).toBe(false);
});

const verdictChip = (container) => container.querySelector('.slip-verdict .chip')?.textContent;
const coverage = (container) => container.querySelector('.slip-verdict .cov')?.textContent;

test('slip: a slip of only voided legs says Void, not Push', async () => {
  api.getPicks.mockResolvedValue({ picks: [pick({ result: 'void', game_status: 'scheduled', game_status_note: 'canceled', home_score: null, away_score: null })], week: 5, season: 2099 });
  const { container } = render(<ParlayCard />);
  await screen.findByText('Michigan Wolverines', { exact: false });
  expect(verdictChip(container)).toBe('Void');
  expect(coverage(container)).toContain('No games played');
});

test('slip: a win next to a voided leg cashes and counts only the live leg', async () => {
  api.getPicks.mockResolvedValue({
    picks: [
      pick({ id: 1, result: 'win', game_status: 'complete', home_score: 31, away_score: 10 }),
      pick({ id: 2, user_id: 2, display_name: 'bob', result: 'void', game_status: 'scheduled', game_status_note: 'canceled', home_score: null, away_score: null }),
    ],
    week: 5, season: 2099,
  });
  const { container } = render(<ParlayCard />);
  await screen.findAllByText('Michigan Wolverines', { exact: false });
  expect(verdictChip(container)).toBe('Cashed');
  expect(coverage(container)).toContain('1 of 1 covered');
  expect(container.textContent).toContain('1 void');
  expect(container.querySelectorAll('.leg')).toHaveLength(2); // the voided leg stays on the slip
});

test('slip: a group pick on a canceled Penn State game is out of the parlay', async () => {
  api.getPicks.mockResolvedValue({ picks: [pick({ result: 'win', game_status: 'complete', home_score: 31, away_score: 10 })], week: 5, season: 2099 });
  api.getConsensus.mockResolvedValue({
    consensusReached: true, psuSpread: -3,
    game: { home_team: 'Penn State Nittany Lions', away_team: 'Rutgers', status: 'scheduled', status_note: 'canceled', home_score: null, away_score: null, commence_time: '2099-10-10T16:00:00Z' },
  });
  const { container } = render(<ParlayCard />);
  await screen.findByText('Group pick');
  expect(verdictChip(container)).toBe('Cashed');
  expect(coverage(container)).toContain('1 of 1 covered');
  expect(await screen.findByText('Parlay cashed')).toBeTruthy(); // the recap is not held back
});
