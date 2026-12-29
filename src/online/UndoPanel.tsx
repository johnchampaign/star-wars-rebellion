// Take-backs in an online game that was created with them on (#934): ask for
// one, answer one, or see why there is nothing to take back. What may be undone
// is decided by the server (src/adapter/undo.ts); this only shows it.

import { useState } from 'react';
import type { GameState } from '../engine/types';
import type { Side } from '../types';

type Blocked = NonNullable<NonNullable<GameState['undoOffer']>['blocked']>;
const WHY_NOT: Record<Blocked, string> = {
  dice: 'Your last step rolled dice or shuffled cards, so it can’t be taken back.',
  cards: 'You drew or looked at cards in your last step, so it can’t be taken back.',
  base: 'Your last step gave away something about the Rebel base, so it can’t be taken back.',
  shown: 'Your last step showed something that was hidden, so it can’t be taken back.',
  over: 'The game is over.',
  ai: 'Undo is off while the computer plays a side.',
  opponent: 'Nothing to take back: your opponent has played since your last step.',
  refused: 'That request was turned down or withdrawn. You can ask again after another step.',
  none: 'You have no steps to take back yet.',
};

export function UndoPanel({ view, you, busy, send }: {
  view: GameState; you: Side; busy: boolean; send: (body: object) => void;
}) {
  const [open, setOpen] = useState(false);
  const opp: Side = you === 'Rebel' ? 'Empire' : 'Rebel';
  const req = view.undoRequest;

  if (req) {
    const mine = req.by === you;
    return (
      <div style={{ ...box, borderColor: '#b08a3a', background: '#2a2416', ...(mine ? {} : overAll) }} role="status">
        <div style={{ fontWeight: 600, marginBottom: 6 }}>
          {mine ? `Waiting for the ${opp} player to answer your undo request` : `The ${opp} player asks to take back ${req.steps.length === 1 ? 'a step' : `${req.steps.length} steps`}`}
        </div>
        <ul style={{ margin: '0 0 8px', paddingLeft: 20, color: '#ddd', fontSize: 13 }}>
          {req.steps.map((s, i) => <li key={i}>{s}</li>)}
        </ul>
        <div style={{ color: '#aab', fontSize: 13, marginBottom: 10, lineHeight: 1.4 }}>
          {mine
            ? 'If either of you plays on instead, the request is dropped.'
            : 'No dice were rolled, no cards were drawn and nothing hidden was shown. If you play on instead, that counts as a no.'}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {mine
            ? <button className="tab-button" style={btn} disabled={busy} onClick={() => send({ op: 'withdraw', to: req.to })}>Withdraw request</button>
            : <>
              <button className="tab-button" style={btn} disabled={busy} onClick={() => send({ op: 'allow', to: req.to })}>Allow undo</button>
              <button className="tab-button" style={btn} disabled={busy} onClick={() => send({ op: 'refuse', to: req.to })}>Refuse</button>
            </>}
        </div>
      </div>
    );
  }

  const offer = view.undoOffer;
  if (!offer) return null;
  return (
    <div style={{ margin: '12px 0' }}>
      <button className="tab-button" style={btn} aria-expanded={open} onClick={() => setOpen((v) => !v)}>Undo…</button>
      {open && (
        <div style={{ ...box, marginTop: 8 }}>
          {offer.steps.length === 0
            ? <div style={{ color: '#aab', fontSize: 13 }}>{WHY_NOT[offer.blocked ?? 'none']}</div>
            : <>
              <div style={{ fontWeight: 600, marginBottom: 4 }}>Take back to before…</div>
              <div style={{ color: '#aab', fontSize: 13, marginBottom: 8, lineHeight: 1.4 }}>
                The {opp} player has to agree. Everything you did after the step you pick is taken back too.
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                {offer.steps.map((s, i) => (
                  <button key={i} className="tab-button" disabled={busy} style={{ ...btn, textAlign: 'left', whiteSpace: 'normal' }}
                    onClick={() => { setOpen(false); send({ op: 'ask', count: i + 1 }); }}>
                    {s}{i > 0 ? ` (${i + 1} steps back)` : ''}
                  </button>
                ))}
              </div>
            </>}
        </div>
      )}
    </div>
  );
}

const box: React.CSSProperties = { background: '#1b1e24', border: '1px solid #333', borderRadius: 8, padding: 14, margin: '12px 0' };
const btn: React.CSSProperties = { border: '1px solid #555', background: '#262a33' };
/** The opponent's request sits above the battle board and every pop-up (z-index
 *  up to 8000), which cover the page: they'd never see it otherwise. */
const overAll: React.CSSProperties = {
  position: 'fixed', top: 58, /* below the Peek board button */ left: '50%', transform: 'translateX(-50%)', zIndex: 9000, margin: 0,
  width: 'min(460px, calc(100vw - 16px))', boxSizing: 'border-box', maxHeight: '60dvh', overflowY: 'auto',
  boxShadow: '0 6px 24px rgba(0,0,0,0.7)',
};
