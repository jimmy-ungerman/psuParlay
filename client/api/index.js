const BASE = import.meta.env.VITE_API_URL || '/api';

async function request(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include', // send/receive httpOnly cookies
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json();
  if (!res.ok) {
    const err = new Error(data.error || 'Request failed');
    err.data = data; // e.g. the existing pick on a 409
    err.status = res.status;
    throw err;
  }
  return data;
}

export const api = {
  // Auth
  me: () => request('GET', '/auth/me'),
  login: (username, password) => request('POST', '/auth/login', { username, password }),
  logout: () => request('POST', '/auth/logout'),
  register: (username, password, inviteToken) =>
    request('POST', '/auth/register', { username, password, inviteToken }),
  changePassword: (newPassword) => request('POST', '/auth/change-password', { newPassword }),

  // Invites (admin)
  getInvites: () => request('GET', '/invites'),
  createInvite: (label) => request('POST', '/invites', { label }),
  deleteInvite: (id) => request('DELETE', `/invites/${id}`),
  validateInvite: (token) => request('GET', `/invites/validate/${token}`),

  // Games & picks
  getGames: () => request('GET', '/games'),
  getOddsQuota: () => request('GET', '/games/odds-quota'),
  refreshOdds: () => request('POST', '/games/refresh-odds'),
  getPicks: (week, season) => {
    const qs = week && season ? `?week=${week}&season=${season}` : '';
    return request('GET', `/picks${qs}`);
  },
  submitPick: (gameId, pickedTeam, note) => request('POST', '/picks', { gameId, pickedTeam, note }),
  updatePickNote: (note) => request('PATCH', '/picks/note', { note }),
  clearPick: () => request('DELETE', '/picks'),

  // Leaderboard
  getLeaderboard: (season) => request('GET', `/leaderboard${season ? `?season=${season}` : ''}`),
  getHistory: (season) => request('GET', `/leaderboard/history${season ? `?season=${season}` : ''}`),
  getSeasons: () => request('GET', '/leaderboard/seasons'),

  // Season close-out + recap
  getSeasonStatus: (season) => request('GET', `/seasons/${season}/status`),
  getSeasonRecap: (season) => request('GET', `/seasons/${season}/recap`),
  getCloseCheck: (season) => request('GET', `/seasons/${season}/close-check`),
  closeSeason: (season, force) => request('POST', `/seasons/${season}/close`, force ? { force: true } : undefined),
  reopenSeason: (season) => request('DELETE', `/seasons/${season}/close`),

  // Reactions
  getReactions: (week, season) => request('GET', `/reactions?week=${week}&season=${season}`),
  toggleReaction: (pickId, emoji) => request('POST', '/reactions', { pickId, emoji }),

  // Comments
  getComments: (week, season) => request('GET', `/comments?week=${week}&season=${season}`),
  postComment: (content, weekNumber, season) => request('POST', '/comments', { content, weekNumber, season }),
  deleteComment: (id) => request('DELETE', `/comments/${id}`),

  // Users & stats
  getUsers: () => request('GET', '/users'),
  getParlayRecord: () => request('GET', '/stats/parlay-record'),
  getH2H: (userId) => request('GET', `/stats/h2h/${userId}`),
  getPlayerPicks: (userId, season) => request('GET', `/stats/picks/${userId}${season ? `?season=${season}` : ''}`),

  // Consensus PSU vote
  getConsensus: (week, season) => request('GET', `/consensus?week=${week}&season=${season}`),
  voteConsensus: (week, season, vote) => request('POST', '/consensus/vote', { week, season, vote }),

  // User management (admin)
  setLinkAdmin: (userId, enabled) => request('PATCH', `/users/${userId}/link-admin`, { enabled }),
  resetUserPassword: (userId, tempPassword) =>
    request('POST', `/users/${userId}/reset-password`, { tempPassword }),

  // Add a pick on a player's behalf (admin)
  adminWeeks: (season) => request('GET', `/admin/games?season=${season}`),
  adminGames: (season, week) => request('GET', `/admin/games?season=${season}&week=${week}`),
  adminAddPick: (body) => request('POST', '/admin/picks', body),

  // Parlay link
  getParlayLink: (week, season) => {
    const qs = week && season ? `?week=${week}&season=${season}` : '';
    return request('GET', `/parlay-link${qs}`);
  },
  setParlayLink: (week, season, draftkings_url, fanduel_url) =>
    request('PUT', '/parlay-link', { week, season, draftkings_url, fanduel_url }),
};
