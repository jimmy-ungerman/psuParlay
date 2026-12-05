import { useState, useEffect } from 'react';
import { api } from '../api/index.js';

const STYLE = {
  error: { mark: '✕', cls: 'text-bust' },
  warn: { mark: '!', cls: 'text-favor' },
  note: { mark: 'i', cls: 'text-chalk-dim' },
};

function itemLine(i) {
  const grade = i.stored ? `  stored ${i.stored}${i.expected ? `, line says ${i.expected}` : ''}` : '';
  return `${i.who} · wk ${i.week} · ${i.pick}${grade}${i.by_admin_tool ? ' · added with the admin tool' : ''}`;
}

// What to look at before closing out a season (admin only; the server enforces it).
// Advisory: it never blocks closing. `onResult` receives the error/warning/note counts.
export default function CloseCheck({ season, onResult }) {
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    setReport(null); setError('');
    onResult?.(null);
    api.getCloseCheck(season)
      .then(r => { if (current) { setReport(r); onResult?.(r.summary); } })
      .catch(err => { if (current) setError(err.message); });
    return () => { current = false; };
  }, [season]); // eslint-disable-line react-hooks/exhaustive-deps

  if (error) return <p className="text-xs text-bust">Couldn't run the check: {error}</p>;
  if (!report) return <p className="text-xs text-chalk-faint">Checking {season}…</p>;

  const needsLook = report.findings.some(f => f.level !== 'note');
  return (
    <div className="flex flex-col gap-1.5">
      {!needsLook && (
        <p className="text-xs text-cash">
          ✓ {report.picks} picks across {report.weeks} weeks check out
          {report.findings.length > 0 && ' — one note below'}
        </p>
      )}
      {report.findings.map(f => (
        <details key={f.code} className="text-xs" open={f.level === 'error'}>
          <summary className={`cursor-pointer ${STYLE[f.level].cls}`}>
            {STYLE[f.level].mark} {f.items.length} · {f.text}
          </summary>
          <ul className="mt-1 ml-3 flex flex-col gap-0.5 font-mono text-[0.68rem] text-chalk-dim">
            {f.items.map(i => <li key={i.id}>{itemLine(i)}</li>)}
          </ul>
        </details>
      ))}
    </div>
  );
}
