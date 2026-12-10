import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';

const api = { getGames: vi.fn(), getConsensus: vi.fn(), voteConsensus: vi.fn() };
vi.mock('../api/index.js', () => ({ api }));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann' } }) }));

const { default: ConsensusVote } = await import('../components/ConsensusVote.jsx');

const psuGame = (over = {}) => ({
  id: 7, home_team: 'Penn State Nittany Lions', away_team: 'Ohio State Buckeyes',
  home_spread: -3.5, commence_time: '2027-09-04T16:00:00Z', status: 'scheduled',
  home_score: null, away_score: null, status_note: null, ...over,
});
const consensus = (over = {}) => ({
  game: psuGame(), psuSpread: -3.5, votes: [], totalUsers: 3, yesVotes: 0, noVotes: 0,
  consensusReached: false, myVote: null, ...over,
});

beforeEach(() => {
  api.getGames.mockResolvedValue({ week: 5, season: 2027 });
  api.getConsensus.mockResolvedValue(consensus());
  api.voteConsensus.mockResolvedValue({ action: 'added', clearedPickUserIds: [], consensusDropped: false });
});
afterEach(cleanup);

test('a scheduled game offers the vote', async () => {
  render(<ConsensusVote />);
  expect(await screen.findByText('Put Penn State on the slip this week?')).toBeTruthy();
  expect(screen.getByText('Put it on')).toBeTruthy();
  expect(screen.getByText('Pass')).toBeTruthy();
});

test('a started game locks voting', async () => {
  api.getConsensus.mockResolvedValue(consensus({ game: psuGame({ status: 'in_progress' }) }));
  render(<ConsensusVote />);
  expect(await screen.findByText(/Voting locked/)).toBeTruthy();
  expect(screen.queryByText('Put it on')).toBeNull();
});

test('the tally counts down to the majority', async () => {
  // 3 users, 1 yes: need 2, so one more locks it; the other two haven't voted.
  api.getConsensus.mockResolvedValue(consensus({ yesVotes: 1 }));
  render(<ConsensusVote />);
  expect(await screen.findByText('1 more to lock it in')).toBeTruthy();
  expect(screen.getByText("2 haven't voted")).toBeTruthy();
});

test('a reached consensus says it is locked in', async () => {
  api.getConsensus.mockResolvedValue(consensus({ yesVotes: 2, consensusReached: true }));
  render(<ConsensusVote />);
  expect(await screen.findByText('Locked in')).toBeTruthy();
  expect(screen.queryByText(/more to lock it in/)).toBeNull();
});

test('a week with no Penn State game has nothing to vote on', async () => {
  api.getConsensus.mockResolvedValue(consensus({ game: null, psuSpread: null }));
  render(<ConsensusVote />);
  expect(await screen.findByText('No Penn State game')).toBeTruthy();
  expect(screen.queryByText('Put it on')).toBeNull();
});

test('voting that clears your pick tells you to choose again', async () => {
  api.voteConsensus.mockResolvedValue({ action: 'added', clearedPickUserIds: [1], consensusDropped: false });
  render(<ConsensusVote />);
  const button = await screen.findByText('Put it on');
  await act(async () => { button.closest('button').click(); });
  expect(await screen.findByText(/has been cleared/)).toBeTruthy();
  expect(api.voteConsensus).toHaveBeenCalledWith(5, 2027, 'yes');
});