// POST /api/games/:id/undo?t=<token>
// Body: { op: 'ask', count } | { op: 'allow' | 'refuse' | 'withdraw', to }
// Take-backs, for games created with them switched on (#934). The rules are in
// src/adapter/undo.ts; docs/online-multiplayer.md "Undo".

import { makeServer, undoMove, pingMoved, recordTurnTiming, currentActorOf, json, fail, type Env, type UndoRequestBody } from '../../../_lib/gameServer';
import type { Side } from '../../../../src/types';

function parse(b: unknown): UndoRequestBody | null {
  const { op, count, to } = (b ?? {}) as { op?: unknown; count?: unknown; to?: unknown };
  if (op === 'ask') return Number.isInteger(count) ? { op, count: count as number } : null;
  if (op === 'allow' || op === 'refuse' || op === 'withdraw') return Number.isInteger(to) ? { op, to: to as number } : null;
  return null;
}

export const onRequestPost: PagesFunction<Env> = async (ctx) => {
  try {
    const { request, env, params, waitUntil } = ctx;
    const id = String(params.id);
    const token = new URL(request.url).searchParams.get('t') ?? '';
    const body = parse(await request.json().catch(() => null));
    if (!body) return json({ error: 'bad undo request' }, 400);
    const deps = await makeServer(request, env);
    const you = (await deps.server.fetch(id, token)).you as Side | undefined;
    if (you !== 'Rebel' && you !== 'Empire') return json({ error: 'only a seated player can do that' }, 403);
    const refused = await undoMove(deps.store, deps.codec, id, you, body);
    if (refused) return json({ error: refused }, 400);
    const r = await deps.server.fetch(id, token);
    // Taking a move back hands the turn back too.
    waitUntil(recordTurnTiming(deps.supabase, id, currentActorOf(r)));
    waitUntil(pingMoved(env, id, r.turn));
    return json(r);
  } catch (e) {
    return fail(e);
  }
};
