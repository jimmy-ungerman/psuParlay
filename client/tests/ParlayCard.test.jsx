import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

const api = {
  getPicks: vi.fn(), getUsers: vi.fn(async () => ({ users: [] })), getParlayRecord: vi.fn(async () => ({})),
  getLeaderboard: vi.fn(async () => ({ leaderboard: [] })), getReactions: vi.fn(async () => ({ reactions: [] })),
  getParlayLink: vi.fn(async () => ({})), getConsensus: vi.fn(async () => ({ consensusReached: false })),
  getComments: vi.fn(async () => ({ comments: [] })), setParlayLink: vi.fn(),
};
vi.mock('../api/index.js', () => ({ api }));
vi.mock('../context/AuthContext.jsx', () => ({ useAuth: () => ({ user: { id: 1, username: 'ann', isAdmin: true } }) }));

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

test('a poll that finishes after a newer one does not roll the slip back a week', async () => {
  api.getPicks.mockReset();
  api.getPicks.mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(4));
  render(<ParlayCard />);
  await screen.findByText('Week 3');

  let release;
  api.getConsensus.mockReturnValueOnce(new Promise(r => { release = r; }));
  await poll(); // the week 3 poll is held up on its consensus request
  await poll(); // the next poll publishes week 4 first
  await screen.findByText('Week 4');
  fireEvent.change(screen.getByPlaceholderText('Say something…'), { target: { value: 'new week talk' } });

  await act(async () => { release({ consensusReached: false }); });

  expect(screen.getByText('Week 4')).toBeTruthy();
  expect(screen.getByPlaceholderText('Say something…').value).toBe('new week talk');
});

test('a link save still in flight at rollover does not put its week back on the new slip', async () => {
  api.getPicks.mockReset();
  api.getPicks.mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(4));
  api.getParlayLink.mockResolvedValueOnce({}).mockResolvedValueOnce({ draftkings_url: 'https://dk.test/wk4' });
  let finishSave;
  api.setParlayLink.mockReturnValueOnce(new Promise(r => { finishSave = r; }));
  render(<ParlayCard />);
  await screen.findByText('Week 3');

  fireEvent.click(screen.getByLabelText('Edit sportsbook links'));
  fireEvent.change(screen.getByPlaceholderText('Paste the DraftKings link'), { target: { value: 'https://dk.test/wk3' } });
  fireEvent.click(screen.getByText('Save links'));
  await poll();
  await screen.findByText('Week 4');

  await act(async () => { finishSave({ draftkings_url: 'https://dk.test/wk3' }); });

  const link = screen.getByText('Open in DraftKings');
  expect(link.getAttribute('href')).toBe('https://dk.test/wk4');
});

// Regression: a poll's link GET can be answered before an admin saves the week's links and
// then publish after the save lands, putting the old (empty) links back on the slip.
test('a link save that lands while a poll is in flight is not overwritten by that poll', async () => {
  api.getPicks.mockReset();
  const bob = { ...pick, id: 2, user_id: 2, display_name: 'bob' };
  api.getPicks.mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce({ picks: [pick, bob], week: 3, season: 2027 });
  api.getParlayLink.mockResolvedValue({}); // what the poll's GET sees: nothing saved yet
  render(<ParlayCard />);
  await screen.findByText('Week 3');

  let releasePoll;
  api.getConsensus.mockReturnValueOnce(new Promise(r => { releasePoll = r; }));
  await poll(); // the poll has its link answer and is held up on the consensus request

  api.setParlayLink.mockResolvedValueOnce({ draftkings_url: 'https://dk.test/wk3' });
  fireEvent.click(screen.getByLabelText('Edit sportsbook links'));
  fireEvent.change(screen.getByPlaceholderText('Paste the DraftKings link'), { target: { value: 'https://dk.test/wk3' } });
  fireEvent.click(screen.getByText('Save links'));
  await screen.findByText('Open in DraftKings'); // the save has landed
  expect(screen.getByText('Open in DraftKings').getAttribute('href')).toBe('https://dk.test/wk3');

  await act(async () => { releasePoll({ consensusReached: false }); });

  // The saved link stays, and the rest of that poll still published.
  expect(screen.getByText('Open in DraftKings').getAttribute('href')).toBe('https://dk.test/wk3');
  expect(screen.getAllByText('bob').length).toBeGreaterThan(0);
});

test('a poll with no save in between still picks up links someone else saved', async () => {
  api.getPicks.mockReset();
  api.getPicks.mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(3));
  api.getParlayLink.mockResolvedValueOnce({}).mockResolvedValueOnce({ draftkings_url: 'https://dk.test/from-admin' });
  render(<ParlayCard />);
  await screen.findByText('Week 3');

  await poll();
  await screen.findByText('Open in DraftKings');
  expect(screen.getByText('Open in DraftKings').getAttribute('href')).toBe('https://dk.test/from-admin');
});

test('a save for the old week landing during a rollover poll does not hold back the new week\'s links', async () => {
  api.getPicks.mockReset();
  api.getPicks.mockResolvedValueOnce(weekOf(3)).mockResolvedValueOnce(weekOf(4));
  api.getParlayLink.mockResolvedValueOnce({}).mockResolvedValueOnce({ draftkings_url: 'https://dk.test/wk4' });
  render(<ParlayCard />);
  await screen.findByText('Week 3');

  let releasePoll;
  api.getConsensus.mockReturnValueOnce(new Promise(r => { releasePoll = r; }));
  await poll(); // the poll already knows it is week 4 and is held up on consensus

  api.setParlayLink.mockResolvedValueOnce({ draftkings_url: 'https://dk.test/wk3' });
  fireEvent.click(screen.getByLabelText('Edit sportsbook links'));
  fireEvent.change(screen.getByPlaceholderText('Paste the DraftKings link'), { target: { value: 'https://dk.test/wk3' } });
  fireEvent.click(screen.getByText('Save links'));
  await screen.findByText('Open in DraftKings');

  await act(async () => { releasePoll({ consensusReached: false }); });

  await screen.findByText('Week 4');
  expect(screen.getByText('Open in DraftKings').getAttribute('href')).toBe('https://dk.test/wk4');
});
