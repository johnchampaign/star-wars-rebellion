// POST /api/games/:id/forfeit?t=<token>
// The caller concedes: the game ends at once as a win for the other seat (#874).
// Allowed for either seat at any point of an unfinished game, on either
// player's turn — a player who wants out shouldn't have to wait for the
// three-day abandonment window to let their opponent claim the win.

import { makeServer, forfeitGame, json, fail, type Env } from '../../../_lib/gameServer';
import type { Side } from '../../../../src/types';

export const onRequestPost: PagesFunction<Env> = async (ctx) => {
  try {
    const { request, env, params } = ctx;
    const id = String(params.id);
    const token = new URL(request.url).searchParams.get('t') ?? '';
    const deps = await makeServer(request, env);
    const r = await deps.server.fetch(id, token);
    if (r.gameOver) return json({ error: 'game is already over' }, 400);
    const you = r.you as Side | undefined;
    if (you !== 'Rebel' && you !== 'Empire') return json({ error: 'only a seated player can forfeit' }, 403);
    await forfeitGame(deps.store, deps.codec, id, you);
    return json(await deps.server.fetch(id, token));
  } catch (e) {
    return fail(e);
  }
};
