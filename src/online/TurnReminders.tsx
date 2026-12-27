// Where this seat's "it's your turn" emails go: see it, change it, turn it off
// (#924). Used inside the online game, and on its own page (?…&reminders=1, linked
// from the emails) so someone getting the wrong side's emails can stop them
// without opening that side's hidden cards.

import { useEffect, useState } from 'react';

interface Reminder { side: 'Rebel' | 'Empire'; email: string | null }

export default function TurnReminders({ gameId, token }: { gameId: string; token: string }) {
  const url = `/api/games/${encodeURIComponent(gameId)}/reminders?t=${encodeURIComponent(token)}`;
  const [saved, setSaved] = useState<Reminder | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(true);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  async function call(init?: RequestInit, done?: string) {
    setBusy(true); setErr(null); setNote(null);
    try {
      const r = await fetch(url, init);
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j as { error?: string }).error || `HTTP ${r.status}`);
      setSaved(j as Reminder);
      if (done) { setNote(done); setDraft(''); }
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => { void call(); }, [url]);
  const save = (email: string | null) => call({
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }),
  }, email === null ? 'Turn emails are off for this side.' : 'Saved. Turn emails for this side go to the new address.');

  return (
    <div>
      {saved && (
        <p style={{ margin: '0 0 10px', lineHeight: 1.5 }}>
          {saved.email
            ? <>Turn emails for the <b>{saved.side}</b> side go to <b>{saved.email}</b>.</>
            : <>Turn emails for the <b>{saved.side}</b> side are <b>off</b>.</>}{' '}
          <span style={{ color: '#aab' }}>Each one contains the {saved.side} player’s private link, so the address should be theirs.</span>
        </p>
      )}
      {saved && (
        <form onSubmit={(e) => { e.preventDefault(); if (draft.trim()) void save(draft); }}
          style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input type="email" required value={draft} onChange={(e) => setDraft(e.target.value)}
            aria-label={`New address for the ${saved.side} side`} placeholder={`${saved.side} player's email`}
            style={{ flex: '1 1 220px', padding: 7, borderRadius: 4, border: '1px solid #444', background: '#11131a', color: '#e8e6f2' }} />
          <button type="submit" className="tab-button" disabled={busy || !draft.trim()}>{saved.email ? 'Change address' : 'Turn on'}</button>
          {saved.email && <button type="button" className="tab-button" disabled={busy} onClick={() => void save(null)}>Turn off</button>}
        </form>
      )}
      {!saved && busy && <p style={{ margin: 0, color: '#aab' }}>Loading…</p>}
      {note && <p role="status" style={{ margin: '10px 0 0', color: '#80dc78' }}>{note}</p>}
      {err && <p role="alert" style={{ margin: '10px 0 0', color: '#f88' }}>Couldn’t do that: {err}</p>}
    </div>
  );
}

/** The page the emails link to. It never loads the game. */
export function TurnRemindersPage({ gameId, token }: { gameId: string; token: string }) {
  return (
    <div style={{ maxWidth: 560, margin: '40px auto', padding: 20, fontFamily: 'system-ui, sans-serif', color: '#e8e6f2' }}>
      <h2 style={{ marginTop: 0 }}>Star Wars: Rebellion turn emails</h2>
      <TurnReminders gameId={gameId} token={token} />
      <p style={{ color: '#aab', fontSize: 13, marginTop: 18 }}>
        This page shows nothing from the game itself. If these emails were meant for your opponent, turn them off
        here and ask your opponent to add their own address from inside the game.
      </p>
    </div>
  );
}
