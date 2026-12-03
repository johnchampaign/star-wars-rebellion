// Cloudflare Pages Function — GET /api/games/:id/full-log?t=<token>
// The complete stored state of a FINISHED online game, for either player, so
// the browser can upload its log (the redacted view lacks the opponent's half
// of the history). Refused until the game is over: the state is unredacted.
// Player emails, tokens and chat are stored elsewhere and are not in it.

import { makeServer, json, fail, type Env } from '../../../_lib/gameServer';

export const onRequestGet: PagesFunction<Env> = async (ctx) => {
  try {
    const { request, env, params } = ctx;
    const id = String(params.id);
    const token = new URL(request.url).searchParams.get('t') ?? '';
    const { server, store } = await makeServer(request, env);
    const r = await server.fetch(id, token); // authenticates the seat
    if (!r.gameOver) return json({ error: 'game not over' }, 403);
    const latest = await store.getLatest(id);
    if (!latest) return json({ error: 'no snapshot' }, 404);
    // Stored snapshots carry a 'v<N>:' schema prefix (GameServer.encodeSnapshot).
    return new Response(latest.state.replace(/^v\d+:/, ''), { headers: { 'content-type': 'application/json' } });
  } catch (e) {
    return fail(e);
  }
};
