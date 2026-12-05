import { useState, useEffect } from 'react';
import { api } from '../api/index.js';
import { currentSeason } from '../utils/season.js';

const CURRENT_YEAR = currentSeason();

const signed = (n) => (n > 0 ? `+${n}` : `${n}`);

function gameLabel(g) {
  const where = `${g.away_abbr || g.away_team} @ ${g.home_abbr || g.home_team}`;
  const state = g.status === 'complete' ? `Final ${g.away_score}–${g.home_score}`
    : g.status === 'in_progress' ? 'Live' : 'Not played';
  const line = g.home_spread != null ? `${g.home_abbr || 'home'} ${signed(-g.home_spread)}` : null;
  return [where, state, line, g.claimed_by ? `has: ${g.claimed_by}` : null].filter(Boolean).join(' · ');
}

// Admin only (the server enforces it): add a pick on a player's behalf for a week
// they missed. A pick on a game that's already final grades immediately.
export default function AddPickForm() {
  const [users, setUsers] = useState([]);
  const [seasons, setSeasons] = useState([CURRENT_YEAR]);
  const [season, setSeason] = useState(CURRENT_YEAR);
  const [weeks, setWeeks] = useState([]);
  const [week, setWeek] = useState('');
  const [games, setGames] = useState([]);
  const [gameId, setGameId] = useState('');
  const [userId, setUserId] = useState('');
  const [side, setSide] = useState('home');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // { kind: 'ok' | 'error' | 'confirm', text }

  useEffect(() => {
    api.getUsers().then(r => setUsers(r.users || [])).catch(() => {});
    api.getSeasons().then(r => {
      const list = r.seasons || [];
      if (!list.includes(CURRENT_YEAR)) list.unshift(CURRENT_YEAR);
      setSeasons(list);
    }).catch(() => {});
  }, []);

  useEffect(() => {
    setWeek(''); setGames([]); setGameId('');
    api.adminWeeks(season).then(r => setWeeks(r.weeks || [])).catch(() => setWeeks([]));
  }, [season]);

  useEffect(() => {
    setGames([]); setGameId('');
    if (!week) return;
    api.adminGames(season, week).then(r => setGames(r.games || [])).catch(() => setGames([]));
  }, [season, week]);

  const game = games.find(g => String(g.id) === String(gameId));
  const sideOptions = game ? [
    ['home', `${game.home_team} ${signed(game.home_spread ?? 0)}`],
    ['away', `${game.away_team} ${signed(-(game.home_spread ?? 0))}`],
    ...(game.total ? [['over', `Over ${game.total}`], ['under', `Under ${game.total}`]] : []),
  ] : [];

  async function submit(replace) {
    setBusy(true);
    setMsg(null);
    try {
      const res = await api.adminAddPick({
        userId: Number(userId), gameId: Number(gameId), pickedTeam: side, note, replace,
      });
      const result = res.pick.result === 'pending' ? 'pending until the game is final' : `graded ${res.pick.result.toUpperCase()}`;
      setMsg({ kind: 'ok', text: `Added ${res.username}'s pick — ${result}.` });
      api.adminGames(season, week).then(r => setGames(r.games || [])).catch(() => {});
    } catch (err) {
      setMsg(err.data?.existing ? { kind: 'confirm', text: err.message } : { kind: 'error', text: err.message });
    } finally {
      setBusy(false);
    }
  }

  const ready = userId && gameId && !busy;
  const sel = 'field !py-2 text-sm';

  return (
    <div>
      <p className="eyebrow mb-3">Add a pick</p>
      <div className="card p-3 flex flex-col gap-2.5">
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-chalk-faint flex flex-col gap-1">Season
            <select aria-label="Season" className={sel} value={season} onChange={e => setSeason(Number(e.target.value))}>
              {seasons.map(y => <option key={y} value={y}>{y}</option>)}
            </select>
          </label>
          <label className="text-xs text-chalk-faint flex flex-col gap-1">Week
            <select aria-label="Week" className={sel} value={week} onChange={e => setWeek(e.target.value)}>
              <option value="">Choose…</option>
              {weeks.map(w => <option key={w} value={w}>Week {w}</option>)}
            </select>
          </label>
        </div>
        <label className="text-xs text-chalk-faint flex flex-col gap-1">Game
          <select aria-label="Game" className={sel} value={gameId} onChange={e => { setGameId(e.target.value); setSide('home'); }} disabled={!week}>
            <option value="">{week ? 'Choose…' : 'Pick a week first'}</option>
            {games.map(g => <option key={g.id} value={g.id}>{gameLabel(g)}</option>)}
          </select>
        </label>
        <div className="grid grid-cols-2 gap-2">
          <label className="text-xs text-chalk-faint flex flex-col gap-1">Player
            <select aria-label="Player" className={sel} value={userId} onChange={e => setUserId(e.target.value)}>
              <option value="">Choose…</option>
              {users.map(u => <option key={u.id} value={u.id}>{u.username}</option>)}
            </select>
          </label>
          <label className="text-xs text-chalk-faint flex flex-col gap-1">Side
            <select aria-label="Side" className={sel} value={side} onChange={e => setSide(e.target.value)} disabled={!game}>
              {sideOptions.length === 0 && <option value="home">—</option>}
              {sideOptions.map(([v, label]) => <option key={v} value={v}>{label}</option>)}
            </select>
          </label>
        </div>
        <input
          type="text" value={note} maxLength={100} placeholder="Note (optional)" aria-label="Note"
          onChange={e => setNote(e.target.value)} className="field !py-2 text-sm"
        />
        <div className="flex items-center gap-2">
          <button onClick={() => submit(false)} disabled={!ready} className="btn btn-primary">{busy ? '…' : 'Add pick'}</button>
          {msg?.kind === 'ok' && <p className="text-cash text-xs">{msg.text}</p>}
          {msg?.kind === 'error' && <p className="text-bust text-xs">{msg.text}</p>}
        </div>
        {msg?.kind === 'confirm' && (
          <div className="rounded-lg border border-favor/40 bg-favor/10 p-2.5 flex items-center justify-between gap-2">
            <p className="text-xs text-chalk">{msg.text}. Replace it?</p>
            <button onClick={() => submit(true)} disabled={busy} className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-favor/20 text-favor flex-shrink-0">Replace it</button>
          </div>
        )}
      </div>
    </div>
  );
}
