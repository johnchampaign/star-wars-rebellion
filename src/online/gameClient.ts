// Browser-side GameClientApi for online play. Wraps the /api/games/* Pages
// Functions (Phase 3) so the framework's useGame() hook can drive a server
// game. Token travels as the `?t=` query param, matching the route handlers.

import type { GameClientApi } from 'digital-boardgame-framework/client';
import type { GameState } from '../engine/types';
import type { RebellionAction } from '../adapter/rebellionAction';
import { viewCursorQuery, mergeView, type ViewCache } from './viewDelta';

async function asJson(r: Response): Promise<any> {
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`);
  return j;
}

export function makeGameClient(
  gameId: string, token: string, getIdentityToken?: () => string | undefined,
  /** Sees every poll response — e.g. its extra `opponentAbandoned` flag, so the
   *  page needn't re-fetch the whole (CPU-heavy) view just to read it. */
  onFetched?: (r: { opponentAbandoned?: boolean }) => void,
): GameClientApi<GameState, RebellionAction> {
  const base = `/api/games/${encodeURIComponent(gameId)}`;
  const q = `?t=${encodeURIComponent(token)}`;
  // What earlier responses gave us (static catalog + log so far). Polls and
  // moves send a cursor for it and get back only what's new (viewDelta.ts).
  // Each request remembers the cache its cursor described, so an out-of-order
  // response still rebuilds onto the right base.
  let cache: ViewCache = { log: [] };
  const withView = (path: string, init?: RequestInit) => {
    const sent = cache;
    return fetch(`${path}${q}${viewCursorQuery(sent)}`, init).then(asJson).then((r) => {
      const merged = mergeView(r, sent);
      if (merged.cache) cache = merged.cache;
      return merged.result;
    });
  };
  return {
    // Routes return the framework ViewResult/array shapes directly.
    fetch: () => withView(base).then((r) => { onFetched?.(r); return r; }),
    legalActions: () => fetch(`${base}/legal${q}`).then(asJson),
    submit: (action) =>
      withView(`${base}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, identityToken: getIdentityToken?.() }),
      }),
    report: (body) =>
      fetch(`${base}/report${q}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }).then(asJson),
  };
}

/** Read the invite params (?g=<gameId>&t=<token>) the gameUrl deep-links carry.
 *  Returns null when the URL is not an online-game link. */
export function readOnlineInvite(): { gameId: string; token: string; remindersOnly: boolean } | null {
  const p = new URLSearchParams(window.location.search);
  const gameId = p.get('g');
  const token = p.get('t');
  // &reminders=1 (from the emails): the reminder settings, without the game.
  return gameId && token ? { gameId, token, remindersOnly: p.get('reminders') === '1' } : null;
}
