import { useState, useEffect, useCallback } from 'react';
import { api } from '../api/index.js';
import { useAuth } from '../context/AuthContext.jsx';

const TINT = {
  cash: 'var(--color-cash)',
  favor: 'var(--color-favor)',
  bust: 'var(--color-bust)',
  navy: 'var(--color-line)',
};

// Which tint each superlative sits on: good-news awards green, pain awards red.
const SUPERLATIVE_TINT = {
  'hot-hand': 'cash', 'biggest-cover': 'cash', 'upset-special': 'favor',
  'cold-snap': 'bust', 'face-plant': 'bust', 'heartbreaker': 'bust', 'parlay-killer': 'bust',
};

// Ties can be long (e.g. eight players who never missed a week) — keep it on the slide.
const names = (players) => (players.length > 3 ? `${players.slice(0, 2).join(', ')} +${players.length - 2} more` : players.join(' & '));
const record = (s) => `${s.wins}–${s.losses}${s.pushes ? `–${s.pushes}` : ''}`;
const signed = (n) => (n > 0 ? `+${n}` : `${n}`);

function Slide({ eyebrow, children }) {
  return (
    <div className="wrapped-slide">
      <p className="eyebrow !text-chalk-dim">{eyebrow}</p>
      {children}
    </div>
  );
}

function buildSlides(recap, me) {
  const { season, group, superlatives, standings, champion } = recap;
  const slides = [];

  slides.push({
    key: 'intro', tint: 'cash',
    node: (
      <Slide eyebrow="psuParlay">
        <h2 className="wrapped-big text-[clamp(4rem,26vw,7.5rem)]">{season}</h2>
        <p className="wrapped-big text-[clamp(1.6rem,9vw,2.6rem)] !text-cash-bright">Season wrapped</p>
        <p className="text-chalk-dim text-sm max-w-[18rem]">
          {group.weeks} weeks, {group.picks} picks, a lot of bad beats. Tap through.
        </p>
      </Slide>
    ),
  });

  slides.push({
    key: 'group', tint: 'favor',
    node: (
      <Slide eyebrow="The group parlay">
        <h2 className="wrapped-big text-[clamp(4rem,26vw,7.5rem)]">{group.cashed}</h2>
        <p className="wrapped-big text-[clamp(1.4rem,8vw,2.2rem)]">
          {group.cashed === 1 ? 'week' : 'weeks'} cashed
        </p>
        <p className="text-chalk-dim text-sm">
          {group.busted} busted{group.pushed ? ` · ${group.pushed} pushed` : ''} out of {group.weeks}.
          The group covered {group.coverPct}% of {group.wins + group.losses} picks
          {group.longestCashStreak > 1 ? `, with a best run of ${group.longestCashStreak} cashed weeks in a row` : ''}.
        </p>
      </Slide>
    ),
  });

  const mine = me && standings.find(s => s.id === me.id);
  if (mine) {
    slides.push({
      key: 'you', tint: 'navy',
      node: (
        <Slide eyebrow="Your season">
          <h2 className="wrapped-big text-[clamp(3rem,20vw,5.5rem)]">#{mine.rank}</h2>
          <p className="wrapped-big text-[clamp(1.4rem,8vw,2.2rem)]">
            {record(mine)} <span className="text-chalk-dim">· {mine.pct}%</span>
          </p>
          <div className="flex flex-col gap-1.5 text-sm text-chalk-dim">
            {mine.best && mine.best.margin > 0 && (
              <p>Best cover: <span className="text-chalk">{mine.best.label}</span> (wk {mine.best.week}, by {mine.best.margin})</p>
            )}
            {mine.worst && mine.worst.margin < 0 && (
              <p>Worst miss: <span className="text-chalk">{mine.worst.label}</span> (wk {mine.worst.week}, by {-mine.worst.margin})</p>
            )}
          </div>
        </Slide>
      ),
    });
  }

  for (const s of superlatives) {
    slides.push({
      key: s.key, tint: SUPERLATIVE_TINT[s.key] || 'navy',
      node: (
        <Slide eyebrow={s.title}>
          <h2 className="wrapped-big text-[clamp(2.2rem,13vw,4rem)]">{names(s.players)}</h2>
          <p className="wrapped-big text-[clamp(1.6rem,9vw,2.6rem)] !text-chalk-dim">{s.stat}</p>
          <p className="text-chalk-dim text-sm">{s.blurb}{s.detail ? ` · ${s.detail}` : ''}</p>
        </Slide>
      ),
    });
  }

  if (champion) {
    slides.push({
      key: 'standings', tint: 'navy',
      node: (
        <Slide eyebrow="Final standings">
          <ol className="flex flex-col">
            {standings.slice(0, 8).map(s => (
              <li key={s.display_name} className="grid grid-cols-[1.6rem_1fr_auto] items-baseline gap-2 py-2 border-t border-line-soft first:border-t-0">
                <span className={`font-display font-extrabold tabular-nums ${s.rank === 1 ? 'text-favor' : 'text-chalk-faint'}`}>{s.rank}</span>
                <span className={`font-semibold truncate ${me && s.id === me.id ? 'text-cash-bright' : 'text-chalk'}`}>{s.display_name}</span>
                <span className="font-mono text-sm tabular-nums text-chalk-dim">
                  {record(s)} <span className="text-[0.7rem]">{signed(s.spread_total)}</span>
                </span>
              </li>
            ))}
          </ol>
        </Slide>
      ),
    });

    const lead = standings[1];
    slides.push({
      key: 'champion', tint: 'favor',
      node: (
        <Slide eyebrow={`${season} champion`}>
          <p className="font-mono text-xs tracking-[0.3em] text-favor">THE WINNER</p>
          <h2 className="wrapped-big text-[clamp(2.6rem,15vw,4.6rem)] !text-favor">{champion.display_name}</h2>
          <p className="wrapped-big text-[clamp(1.6rem,9vw,2.6rem)]">
            {record(champion)} <span className="text-chalk-dim">· {champion.pct}%</span>
          </p>
          <p className="text-chalk-dim text-sm">
            {signed(champion.spread_total)} points against the number
            {lead ? `, ${lead.wins === champion.wins && lead.losses === champion.losses ? 'edging' : 'ahead of'} ${lead.display_name}` : ''}.
          </p>
        </Slide>
      ),
    });
  }

  return slides;
}

export default function SeasonRecap({ season, onClose }) {
  const { user } = useAuth();
  const [recap, setRecap] = useState(null);
  const [error, setError] = useState('');
  const [idx, setIdx] = useState(0);

  useEffect(() => {
    api.getSeasonRecap(season).then(setRecap).catch(err => setError(err.message));
  }, [season]);

  const slides = recap ? buildSlides(recap, user) : [];
  const last = slides.length - 1;

  // No slides yet (still loading) means nothing to advance to — stay at 0.
  const next = useCallback(() => setIdx(i => (last < 0 ? i : Math.min(i + 1, last))), [last]);
  const prev = useCallback(() => setIdx(i => Math.max(i - 1, 0)), []);

  useEffect(() => {
    function onKey(e) {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight' || e.key === ' ') next();
      else if (e.key === 'ArrowLeft') prev();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [next, prev, onClose]);

  const slide = slides[idx];

  return (
    <div className="wrapped" role="dialog" aria-modal="true" aria-label={`${season} season recap`}>
      <div className="wrapped-stage" style={{ '--tint': TINT[slide?.tint] || TINT.cash }}>
        {error ? (
          <div className="wrapped-slide items-start">
            <p className="text-bust">{error}</p>
          </div>
        ) : !recap ? (
          <div className="wrapped-slide"><p className="text-chalk-faint">Loading recap…</p></div>
        ) : !slide ? (
          <div className="wrapped-slide"><p className="text-chalk-faint">Nothing to recap — no settled picks yet.</p></div>
        ) : (
          <>
            <div className="wrapped-bars" aria-hidden="true">
              {slides.map((s, i) => <i key={s.key} className={i <= idx ? 'is-done' : ''} />)}
            </div>
            {/* keyed so each slide re-runs its entrance animation */}
            <div key={slide.key} className="contents">{slide.node}</div>
            <button className="wrapped-zone prev" onClick={prev} aria-label="Previous slide" tabIndex={-1} />
            <button className="wrapped-zone next" onClick={next} aria-label="Next slide" tabIndex={-1} />
          </>
        )}

        <button
          onClick={onClose}
          className="absolute top-5 right-3 z-10 w-9 h-9 grid place-items-center text-chalk-dim hover:text-chalk text-xl"
          aria-label="Close recap"
        >
          ×
        </button>

        {recap && idx === last && slides.length > 0 && (
          <div className="absolute bottom-6 inset-x-0 z-10 flex justify-center gap-2">
            <button onClick={() => setIdx(0)} className="btn btn-ghost">Replay</button>
            <button onClick={onClose} className="btn btn-primary">Done</button>
          </div>
        )}
      </div>
    </div>
  );
}
