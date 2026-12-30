// Minimal online-play screen (Phase 4). Drives a server game via the framework
// useGame() hook: polls the redacted view, shows whose turn it is, and submits
// actions. This is the bare loop that proves async two-player-over-network play
// + per-seat redaction end-to-end. Rendering the full PlayTab board against the
// server view (instead of OWNING a local engine) is the larger follow-on
// (PlayTab currently constructs its own engine state).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useGame, useMessages, useIdentity, SignInBar,
  type MessagingClientApi, type ChatMessage,
} from 'digital-boardgame-framework/client';
import { subscribeSupabaseRealtime } from 'digital-boardgame-framework/client/realtime';
import { makeGameClient } from './gameClient';
import TurnReminders from './TurnReminders';
import { UndoPanel } from './UndoPanel';
import PlayTab from '../play/PlayTab';
import { reputationGap } from '../play/reputationGap';
import { waitingFor } from '../adapter/waitingFor';
import type { GameState } from '../engine/types';
import type { RebellionAction } from '../adapter/rebellionAction';
import type { Side } from '../types';

/** How often a window nobody is using checks for moves and chat. */
const IDLE_POLL_MS = 60_000;

export default function OnlinePlay({ gameId, token }: { gameId: string; token: string }) {
  // Ranked identity (anon or signed-in), kept in a ref so each move carries it
  // to the server (per-move attribution — robust + race-free).
  const { identity } = useIdentity();
  const idTokRef = useRef<string | undefined>(undefined);
  idTokRef.current = identity?.token;
  // The poll response also carries opponentAbandoned (the server sets it once
  // they've been away past the grace period) — read it from there.
  const [oppAbandoned, setOppAbandoned] = useState(false);
  const client = useMemo(
    () => makeGameClient(gameId, token, () => idTokRef.current,
      (r) => setOppAbandoned(!!r.opponentAbandoned)),
    [gameId, token],
  );
  // Poll every 8s — quick enough to feel live. A window nobody is using (5 min
  // with no input and no news) drops to once a minute: windows left open made
  // most of the requests on a day that hit 75% of Cloudflare's daily limit
  // (2026-12-29). Input, or a move arriving, returns it to 8s at once.
  // trackLegalActions off: nothing here reads `legal`, and each fetch of it
  // costs the server a full snapshot decode.
  const { view, yourTurn, turn, gameOver, you, ranked, submit, loading, error, refresh } =
    useGame<GameState, RebellionAction>(client, { pollMs: 8000, idlePollMs: IDLE_POLL_MS, trackLegalActions: false });
  // The game's chat, for the downloadable log (#796).
  const fetchChat = useCallback(async () => {
    const r = await fetch(`/api/games/${encodeURIComponent(gameId)}/chat?t=${encodeURIComponent(token)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json() as Promise<ChatMessage[]>;
  }, [gameId, token]);
  // The whole finished game, for the log upload (#865). The server refuses it
  // until the game is over.
  const fetchFullLog = useCallback(async () => {
    const r = await fetch(`/api/games/${encodeURIComponent(gameId)}/full-log?t=${encodeURIComponent(token)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.text();
  }, [gameId, token]);
  const [busy, setBusy] = useState(false);
  const [actErr, setActErr] = useState<string | null>(null);
  // Forfeit (#874) is two clicks: the first only arms the confirmation.
  const [confirmForfeit, setConfirmForfeit] = useState(false);
  const [showReminders, setShowReminders] = useState(false);
  // Setup is concurrent, so the server keeps `yourTurn` true for BOTH seats
  // until setup ends (that is what keeps setup undo alive, #736). Once your own
  // forces are placed, though, "Your turn" reads as "there is still something
  // for you to do" — #789 went hunting for a confirm button. Only the labels
  // change; `yourTurn` still flows to the board untouched.
  const setupWaiting = !!view && !gameOver && view.phase === 'Setup' && (you === 'Rebel' || you === 'Empire')
    && (view.pendingDeployment?.[you]?.length ?? 0) === 0
    && !(you === 'Rebel' && (view.pendingRebelBasePick?.length ?? 0) > 0);

  // The Empire places first by the rules (rr p.15), but online both seats may
  // place at once, so a Rebel who joined first read "Your turn" as a mistake
  // (#935). Tell them they may go ahead or wait and see.
  const empireStillPlacing = !!view && !gameOver && view.phase === 'Setup' && you === 'Rebel'
    && (view.pendingDeployment?.Empire?.length ?? 0) > 0;
  const setupLabel = empireStillPlacing ? 'Setup — both sides can place now' : 'Your turn';

  // Say what the game is waiting for, not just that it is waiting (#928).
  const waitText = (() => {
    if (!view || (you !== 'Rebel' && you !== 'Empire')) return 'Waiting for the next move…';
    const opp: Side = you === 'Rebel' ? 'Empire' : 'Rebel';
    const what = view.pendingChoice?.kind === 'OpponentChoice' ? view.pendingChoice.waitingFor : waitingFor(view, opp);
    return `Waiting for the ${opp} player to ${what}…`;
  })();

  // Re-sync immediately whenever the window regains focus. Browsers throttle or
  // suspend background-tab timers (and a sleeping machine pauses them
  // entirely), so the 8s poll can stall for a long time. Without this,
  // returning to a backgrounded tab shows stale state — e.g. it still says
  // "waiting for opponent" while the server has already handed the turn back to
  // you (and the reminder email fired). useGame itself already refreshes when
  // the tab becomes visible again, so only window focus is handled here (a
  // second visibility listener just doubled every heavy fetch). A ref holds the
  // latest refresh so we subscribe the listener once.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const resync = () => {
      if (document.visibilityState === 'visible') void refreshRef.current?.();
    };
    window.addEventListener('focus', resync);
    return () => window.removeEventListener('focus', resync);
  }, []);

  // A failed INITIAL load (a brief server hiccup) recovers on its own: useGame
  // keeps polling while there is no view. An extra 6 s retry loop here used to
  // run on top of that, for ever and in hidden tabs, for a game that is gone.

  // Abandonment only matters while waiting on the opponent. The flag itself
  // arrives with each poll (see makeGameClient above) — this used to be a
  // second fetch of the same heavy view every 30 s, which kept running even in
  // hidden tabs, where useGame pauses its own poll.
  useEffect(() => {
    if (yourTurn || gameOver) setOppAbandoned(false);
  }, [yourTurn, gameOver]);

  async function abandonAction(kind: 'takeover' | 'claim' | 'forfeit' | 'undo', body?: object) {
    setBusy(true); setActErr(null);
    try {
      const r = await fetch(`/api/games/${encodeURIComponent(gameId)}/${kind}?t=${encodeURIComponent(token)}`, {
        method: 'POST', ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
      await refresh();
    } catch (e) { setActErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  if (loading && !view) return <div style={pad}>Loading game {gameId}…</div>;
  if (error && !view) {
    return (
      <div style={{ ...pad, maxWidth: 560, margin: '40px auto', textAlign: 'center',
        color: '#e8e6f2', fontFamily: 'system-ui, sans-serif' }}>
        <div style={{ fontSize: 40, marginBottom: 8 }}>⚠️</div>
        <h2 style={{ margin: '0 0 8px' }}>Trouble reaching the server</h2>
        <p style={{ color: '#aab', lineHeight: 1.5, margin: '0 0 16px' }}>
          We couldn’t load your game just now — the server may be briefly busy or unavailable.
          Your game is saved and safe; this usually clears on its own in a moment.
          We’ll keep trying automatically.
        </p>
        <button onClick={() => void refresh()} className="tab-button" style={{ padding: '8px 18px' }}>
          Try again now
        </button>
        <details style={{ marginTop: 22, textAlign: 'left' }}>
          <summary style={{ cursor: 'pointer', color: '#778', fontSize: 12 }}>Technical details</summary>
          <pre style={errBox}>{String(error.message)}</pre>
        </details>
      </div>
    );
  }
  if (!view) return <div style={pad}>No game data.</div>;

  // Per-seat mission set (RoE p.2): the first time a human seat enters an
  // expansion game, they pick their own set before the Setup phase ends. Gate
  // the board behind a one-time chooser until this seat has locked its choice.
  const needsMissionChoice = !!(
    you &&
    view.expansion?.enabled &&
    view.phase === 'Setup' &&
    !view.aiSides?.includes(you as Side) &&
    !view.expansion.missionSetLocked?.[you as Side]
  );
  if (needsMissionChoice) {
    const seat = you as Side;
    return (
      <MissionSetChooser
        gameId={gameId}
        token={token}
        you={seat}
        defaultUseRoe={seat === 'Rebel' ? view.expansion!.roeMissionsRebel : view.expansion!.roeMissionsEmpire}
        onDone={() => void refresh()}
      />
    );
  }

  return (
    <div style={{ ...pad, maxWidth: 1280, margin: '0 auto', fontFamily: 'system-ui, sans-serif', color: '#e8e6f2' }}>
      <SignInBar leaderboardHref="https://games-hub-5vo.pages.dev/leaderboard?game=rebellion" />
      {/* Mid-game server hiccup: a poll/submit failed but we still have the last
          good view — keep the board alive and surface a non-blocking, retryable
          banner instead of blacking out the page (the failure mode bobbi hit). */}
      {error && view && (
        <div style={{ background: '#3a2e1a', border: '1px solid #7a5a2a', borderRadius: 6,
          padding: '6px 10px', margin: '0 0 8px', fontSize: 13, color: '#e0c98a',
          display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
          <span>⚠ Connection hiccup — showing your last view and retrying…</span>
          <button onClick={() => void refresh()} className="tab-button"
            style={{ fontSize: 12, padding: '2px 10px' }}>Retry</button>
        </div>
      )}
      {gameOver && ranked && (
        <p style={{ margin: '0 0 8px', fontSize: 14, color: ranked.recorded ? '#6c6' : '#caa' }}>
          {ranked.recorded
            ? '✓ Recorded to the leaderboard.'
            : ranked.reason === 'one-player'
              ? 'Not ranked — both seats were the same player (you need two different people/identities).'
              : ranked.reason === 'no-identities'
                ? 'Not ranked — no identities were attached to the seats.'
                : "Not ranked — couldn't reach the leaderboard."}
        </p>
      )}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h2 style={{ margin: '8px 0' }}>Online game <span style={{ color: '#8a7', fontSize: 14 }}>(preview)</span></h2>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {!gameOver && (you === 'Rebel' || you === 'Empire') && (
            <button onClick={() => setShowReminders((v) => !v)} className="tab-button" aria-expanded={showReminders}
              title="See, change or turn off the emails that tell you it's your turn">Turn emails</button>
          )}
          {!gameOver && (you === 'Rebel' || you === 'Empire') && !confirmForfeit && (
            <button onClick={() => { setActErr(null); setConfirmForfeit(true); }} className="tab-button"
              title="Concede this game to your opponent">Forfeit game</button>
          )}
          <button onClick={() => void refresh()} className="tab-button">Refresh</button>
        </div>
      </div>

      {showReminders && !gameOver && <div style={card}><TurnReminders gameId={gameId} token={token} /></div>}

      {confirmForfeit && !gameOver && (
        <div style={{ ...card, borderColor: '#a55', background: '#2a1c1c' }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Forfeit this game?</div>
          <div style={{ color: '#aab', fontSize: 13, marginBottom: 10 }}>
            The game ends right away and your opponent ({you === 'Rebel' ? 'Empire' : 'Rebel'}) is recorded as the winner. This can't be undone.
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button disabled={busy} onClick={() => void abandonAction('forfeit').then(() => setConfirmForfeit(false))}>Yes, forfeit</button>
            <button disabled={busy} onClick={() => setConfirmForfeit(false)}>Keep playing</button>
          </div>
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-start', margin: '12px 0' }}>
        <div style={{ ...card, flex: '1 1 260px', minWidth: 0, margin: 0 }}>
        <div>
          <b>You are:</b> {you ?? '—'}
          {(() => {
            const opp = you === 'Rebel' ? 'Empire' : you === 'Empire' ? 'Rebel' : null;
            if (!opp) return null;
            const oppIsAI = view.aiSides?.includes(opp);
            return (
              <span style={{ marginLeft: 14 }}>
                <b>Opponent ({opp}):</b>{' '}
                {oppIsAI
                  ? <span style={{ color: '#e0b84f' }}>AI — its turns play automatically. To hand this seat to a person, have them open the {opp} invite link.</span>
                  : <span style={{ color: '#8a7' }}>human</span>}
              </span>
            );
          })()}
        </div>
        <div><b>Phase:</b> {view.phase} &nbsp; <b>Turn marker:</b> {view.timeMarker}/{view.trackLength} &nbsp; <b>Reputation:</b> {view.reputationMarker}{!gameOver && ` (${reputationGap(view)})`}</div>
        <div><b>Move #:</b> {turn} &nbsp; {gameOver ? <span style={{ color: '#f88' }}>Game over{view.winner ? ` — ${view.winner} wins` : ''}</span>
          : <b style={{ color: yourTurn && !setupWaiting ? '#80dc78' : '#e0b84f' }}>{setupWaiting ? 'Your setup is done — waiting for opponent…' : yourTurn ? setupLabel : waitText}</b>}</div>
        </div>
        {you && <ChatPanel gameId={gameId} token={token} you={you as Side} />}
      </div>

      {oppAbandoned && !gameOver && (
        <div style={{ ...card, borderColor: '#7a5', background: '#1f2a1c' }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>Your opponent has been away a while.</div>
          <div style={{ color: '#aab', fontSize: 13, marginBottom: 10 }}>
            You can let the AI finish their side, or claim the win. (If they come back, they get their seat back automatically.)
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button disabled={busy} onClick={() => void abandonAction('takeover')}>Let the AI take over</button>
            <button disabled={busy} onClick={() => void abandonAction('claim')}>Claim victory</button>
          </div>
          {actErr && <pre style={errBox}>{actErr}</pre>}
        </div>
      )}

      {view.undoRule === 'ask' && !gameOver && (you === 'Rebel' || you === 'Empire') && (
        <UndoPanel view={view} you={you} busy={busy} send={(body) => void abandonAction('undo', body)} />
      )}

      {/* The board below is the input surface (its own pass/done/assign
          controls submit to the server). The old quick-action panel that lived
          here was redundant and showed duplicate buttons (e.g. two "Pass"). */}
      {actErr && !oppAbandoned && <div style={card}><pre style={errBox}>{actErr}</pre></div>}

      {/* The real board, rendered from the redacted server view. Read-only for
          now (pointer-events disabled); moves go through the action panel above.
          Per-control submit wiring is the next step (#110). */}
      <div style={{ ...card, padding: 0, overflow: 'auto' }}>
        <div style={{ padding: '8px 12px', color: '#aab', fontSize: 12, borderBottom: '1px solid #333' }}>
          {setupWaiting
            ? 'Your forces are placed — the game starts when your opponent finishes setting up.'
            : empireStillPlacing
              ? 'By the rules the Empire places its forces first. Online you may place yours now to save time, or wait until the Empire is done so you can see where its forces are. The Empire can see units you place early, but never which system your base is in.'
              : yourTurn ? 'Your turn — play directly on the board below.' : `${waitText} The board is read-only until then.`}
        </div>
        {/* Fully interactive at the DOM level so read-only features (probe
            overlays, hover-enlarge, info panels, tooltips) work whether or not
            it's your turn. Turn enforcement lives in the online shim: it only
            SUBMITS an action when it's your turn, so stray board-action clicks on
            the opponent's turn no-op silently instead of being server-rejected. */}
        <div>
          <PlayTab online={{ view, you: you as Side | null, yourTurn, submit, fetchChat, fetchFullLog, gameId }} />
        </div>
      </div>

      <details style={{ ...card, marginTop: 16 }}>
        <summary style={{ cursor: 'pointer', color: '#aab' }}>Redacted game state (debug)</summary>
        <pre style={{ maxHeight: 360, overflow: 'auto', fontSize: 11 }}>{JSON.stringify(view, null, 2)}</pre>
      </details>
    </div>
  );
}


const pad: React.CSSProperties = { padding: 20 };
const card: React.CSSProperties = { background: '#1b1e24', border: '1px solid #333', borderRadius: 8, padding: 14, margin: '12px 0' };
const errBox: React.CSSProperties = { background: '#3a1d1d', color: '#f3b', padding: 10, borderRadius: 6, whiteSpace: 'pre-wrap' };

// ----- Per-seat mission-set chooser (RoE p.2) -----
// Shown once, before the board, the first time a human seat enters an expansion
// game. Each side picks its own set independently; the POST rebuilds just this
// side's mission deck server-side and locks the choice.
function MissionSetChooser({ gameId, token, you, defaultUseRoe, onDone }: {
  gameId: string; token: string; you: Side; defaultUseRoe: boolean; onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  async function choose(useRoe: boolean) {
    setBusy(true); setErr(null);
    try {
      const r = await fetch(`/api/games/${encodeURIComponent(gameId)}/mission-set?t=${encodeURIComponent(token)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ useRoe }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j as { error?: string })?.error || `HTTP ${r.status}`);
      onDone();
    } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }
  const seatColor = you === 'Rebel' ? '#4fc3f7' : '#ff8a80';
  return (
    <div style={{ maxWidth: 640, margin: '48px auto', padding: 24, fontFamily: 'system-ui, sans-serif', color: '#e8e6f2', textAlign: 'center' }}>
      <h2 style={{ marginTop: 0 }}>Choose your mission set</h2>
      <p style={{ color: '#aab', lineHeight: 1.5 }}>
        You’re playing <b style={{ color: seatColor }}>{you}</b>. In Rise of the Empire each side
        picks its own mission set — your choice affects only your own missions, and your opponent
        chooses theirs independently. This is a one-time pick and can’t be changed once the game starts.
      </p>
      <div style={{ display: 'flex', gap: 14, justifyContent: 'center', flexWrap: 'wrap', margin: '22px 0' }}>
        <button disabled={busy} onClick={() => void choose(true)} className="tab-button" style={cardBtn}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>Rise of the Empire</div>
          <div style={{ color: '#aab', fontSize: 12, marginTop: 4 }}>The expansion mission set (Vader-icon missions plus the shared leader missions).</div>
        </button>
        <button disabled={busy} onClick={() => void choose(false)} className="tab-button" style={cardBtn}>
          <div style={{ fontSize: 16, fontWeight: 700 }}>Base game</div>
          <div style={{ color: '#aab', fontSize: 12, marginTop: 4 }}>The original core mission set.</div>
        </button>
      </div>
      <div style={{ color: '#778', fontSize: 12 }}>
        {busy ? 'Saving…' : `If you’re unsure, the game’s default is ${defaultUseRoe ? 'Rise of the Empire' : 'the base game'}.`}
      </div>
      {err && <pre style={{ ...errBox, textAlign: 'left', marginTop: 16 }}>{err}</pre>}
    </div>
  );
}
const cardBtn: React.CSSProperties = { width: 250, padding: 16, textAlign: 'left', whiteSpace: 'normal', lineHeight: 1.3 };

// ----- In-game chat panel (top-right, under Refresh) -----

function relativeTime(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  if (ms < 60_000) return 'just now';
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** Async message channel between the two human seats. Self-contained: polls
 *  the same game endpoint (which now returns `chat`) every 12s + on tab focus,
 *  and posts via /chat. Messages render as plain text (React escapes). */
function ChatPanel({ gameId, token, you }: { gameId: string; token: string; you: Side }) {
  const base = `/api/games/${encodeURIComponent(gameId)}`;
  const q = `?t=${encodeURIComponent(token)}`;

  // MessagingClientApi over our /chat endpoints (backed server-side by the
  // framework's server.postMessage / listMessages on the dbf_messages table).
  const client = useMemo<MessagingClientApi>(() => ({
    listMessages: async () => {
      const r = await fetch(`${base}/chat${q}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json() as Promise<ChatMessage[]>;
    },
    postMessage: async (body: string) => {
      const r = await fetch(`${base}/chat${q}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: body }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((j as { error?: string })?.error || `Couldn't send (HTTP ${r.status})`);
      return j as ChatMessage[];
    },
  }), [base, q]);

  // Optional Supabase Realtime push for instant delivery. Needs the PUBLIC anon
  // key in the client bundle (VITE_SUPABASE_URL + VITE_SUPABASE_ANON_KEY build
  // vars); without them, useMessages just polls.
  const subscribe = useMemo(() => {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
    const url = env.VITE_SUPABASE_URL;
    const anonKey = env.VITE_SUPABASE_ANON_KEY;
    return url && anonKey
      ? subscribeSupabaseRealtime({ supabaseUrl: url, anonKey, gameId, event: 'message' })
      : undefined;
  }, [gameId]);

  const { messages, send, sending, error, refresh } = useMessages(client, {
    pollMs: subscribe ? 30_000 : 12_000,
    idlePollMs: IDLE_POLL_MS,
    subscribe,
  });

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [seenCount, setSeenCount] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);

  // Re-sync immediately when the tab regains focus (background tabs throttle
  // timers; realtime can drop while hidden).
  useEffect(() => {
    const onVis = () => { if (document.visibilityState === 'visible') void refresh(); };
    document.addEventListener('visibilitychange', onVis);
    window.addEventListener('focus', onVis);
    return () => {
      document.removeEventListener('visibilitychange', onVis);
      window.removeEventListener('focus', onVis);
    };
  }, [refresh]);

  // While open, treat everything as read and keep scrolled to the newest.
  useEffect(() => {
    if (open) {
      setSeenCount(messages.length);
      listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
    }
  }, [open, messages.length]);

  const unread = open ? 0 : Math.max(0, messages.length - seenCount);

  async function onSend() {
    const text = draft.trim();
    if (!text || sending) return;
    try { await send(text); setDraft(''); } catch { /* surfaced via `error` below */ }
  }

  const msgs = messages;
  const sendErr = error?.message ?? null;
  const seatColor = (s: string) => (s === 'Rebel' ? '#4fc3f7' : '#ff8a80');

  return (
    <div style={{ width: 220, textAlign: 'left' }}>
      <button onClick={() => setOpen((o) => !o)} className="tab-button"
        style={{ width: '100%', fontSize: 12, padding: '3px 8px' }}>
        💬 Messages{unread > 0 ? ` (${unread})` : ''} {open ? '▾' : '▸'}
      </button>
      {/* Collapsed peek: the last few messages (incl. your own), one line each,
          so recent context is glanceable without expanding. */}
      {!open && msgs.length > 0 && (
        <div style={{ marginTop: 4, padding: 6, background: '#15171c', border: '1px solid #2a2d34',
          borderRadius: 6, display: 'flex', flexDirection: 'column', gap: 3 }}>
          {msgs.slice(-3).map((m, i) => (
            <div key={i} title={`${m.seat === you ? 'You' : m.seat} (${relativeTime(m.at)}): ${m.body}`}
              style={{ fontSize: 11, lineHeight: 1.25, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              <span style={{ color: seatColor(m.seat), fontWeight: 700 }}>{m.seat === you ? 'You' : m.seat}</span>
              <span style={{ color: '#cdd6f4' }}>{' · '}{m.body}</span>
            </div>
          ))}
        </div>
      )}
      {open && (
        <div style={{ border: '1px solid #333', borderTop: 'none', borderRadius: '0 0 6px 6px', background: '#15171c' }}>
          <div ref={listRef} style={{ maxHeight: 150, overflowY: 'auto', padding: 6, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {msgs.length === 0 && (
              <div style={{ color: '#667', fontSize: 11, fontStyle: 'italic' }}>No messages yet — say hi.</div>
            )}
            {msgs.map((m, i) => (
              <div key={i} style={{ fontSize: 12, lineHeight: 1.3 }}>
                <span style={{ color: seatColor(m.seat), fontWeight: 700 }}>{m.seat === you ? 'You' : m.seat}</span>
                <span style={{ color: '#667', marginLeft: 5, fontSize: 9.5 }}>{relativeTime(m.at)}</span>
                <span style={{ color: '#e8e6f2', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{' · '}{m.body}</span>
              </div>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 4, padding: 6, borderTop: '1px solid #333' }}>
            <input
              value={draft}
              maxLength={500}
              placeholder="Message…"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') void onSend(); }}
              style={{ flex: 1, minWidth: 0, background: '#0c0d10', color: '#e8e6f2', border: '1px solid #3a3d44', borderRadius: 4, padding: '3px 6px', fontSize: 12 }}
            />
            <button onClick={() => void onSend()} disabled={sending || !draft.trim()} className="tab-button" style={{ fontSize: 11, padding: '3px 8px' }}>Send</button>
          </div>
          {sendErr && (
            <div style={{ padding: '0 6px 6px', fontSize: 10.5, color: '#e57373', lineHeight: 1.3 }}>{sendErr}</div>
          )}
        </div>
      )}
    </div>
  );
}
