// #934 — take-backs in online games, opt-in at creation, with the opponent's OK.
//   1. whyFinal over real AI games: nothing that rolled, drew, revealed a mission,
//      played a card or narrowed the base down is ever judged undoable, and plain
//      steps (assigning, passing, deploying) still are.
//   2. The real submit + undo routes over a faked database that keeps history:
//      ask, allow, refuse, withdraw, play on, several steps, undo twice.
//   3. Secrecy: the trail never reaches either page.
// Run: node scripts/test-online-undo-934.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const { createGame, buildCatalog } = await import('../src/engine/setup.ts');
const { makeRebellionCodec } = await import('../src/adapter/codec.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
const { whyFinal, undoOffer } = await import('../src/adapter/undo.ts');
const { trimView, mergeView, viewCursorQuery } = await import('../src/online/viewDelta.ts');
const { newInitialState, setSeatAI } = await import('../functions/_lib/gameServer.ts');
const { stepOnce, seedAI } = await import('../src/play/randomAI.ts');
const undoRoute = await import('../functions/api/games/[id]/undo.ts');
const submitRoute = await import('../functions/api/games/[id]/submit.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
const codec = makeRebellionCodec(buildCatalog(data));
const copy = (G) => codec.decode(codec.encode(G));

console.log('[ what is final ]');
{
  const REVEALS = ['mission-reveal', 'reveal-mission', 'action-card-play', 'play-objective', 'reveal-base', 'probe-result', 'combat-begin'];
  const bad = new Map(); const seen = { final: 0, assign: 0, pass: 0, deploy: 0, reveal: 0, roll: 0, search: 0 };
  const undoable = { assign: 0, pass: 0, deploy: 0 };
  for (const [seed, expansion] of [[1, {}], [2, { enabled: true }], [3, { enabled: true, cinematicCombat: true }]]) {
    seedAI(seed);
    const G = createGame(data, { seed, expansion });
    for (let i = 0; i < 700 && !G.isGameOver; i++) {
      const { catalog, ...rest } = G;
      const b = { ...structuredClone(rest), catalog };
      if (!stepOnce(G, G.currentPlayer) && !stepOnce(G, 'Rebel') && !stepOnce(G, 'Empire')) break;
      if (b.phase === 'Setup') continue;
      const why = whyFinal(b, G);
      const fresh = G.turnLog.slice(b.turnLog.length);
      const has = (k) => fresh.some((e) => e.kind === k);
      const hold = (S, s) => s.leadersOnMissions.length;
      const shown = fresh.some((e) => REVEALS.slice(0, 5).includes(e.kind))
        || b.rebel.leadersOnMissions.length > hold(G, G.rebel) || b.empire.leadersOnMissions.length > hold(G, G.empire);
      const rolled = b.rng.state !== G.rng.state;
      const landed = !b.rebelBaseRevealed && fresh.some((e) => e.kind === 'move-unit' && e.payload.to !== 'rebel-base-space'
        && ['stormtrooper', 'at-st', 'at-at', 'assault-tank'].includes(e.payload.typeId)
        && !b.map.systems[e.payload.to]?.units.some((u) => u.side === 'Empire')
        && !b.map.systems[e.payload.to]?.subjugated && b.map.systems[e.payload.to]?.loyalty !== 'imperial'
        && !(b.empireSearchedRuledOut ?? []).includes(e.payload.to) && !b.empire.probeHand?.some((p) => catalog.probes[p]?.systemId === e.payload.to)
        && !(b.empireProbeRuledOut ?? []).includes(e.payload.to));
      if (why) seen.final++;
      if (rolled) { seen.roll++; if (!why) bad.set('rolled', fresh.map((e) => e.kind).join()); }
      if (shown) { seen.reveal++; if (!why && !has('leader-pool-cap-eliminate')) bad.set('revealed', fresh.map((e) => e.kind).join()); }
      if (landed) { seen.search++; if (!why) bad.set('landed', JSON.stringify(fresh.find((e) => e.kind === 'move-unit'))); }
      for (const [k, kind] of [['assign', 'assign-leader'], ['pass', 'pass'], ['deploy', 'deploy']]) {
        if (has(kind)) { seen[k]++; if (!why) undoable[k]++; }
      }
    }
  }
  check('no step that rolled or shuffled is undoable', !bad.has('rolled'), bad.get('rolled'));
  check('no step that turned up a mission or played a card is undoable', !bad.has('revealed'), bad.get('revealed'));
  check('no landing that told the Empire where the base is not is undoable', !bad.has('landed'), bad.get('landed'));
  check('the games covered all of those', seen.roll > 50 && seen.reveal > 50 && seen.search > 5, JSON.stringify(seen));
  check('assigning, passing and deploying stay undoable', undoable.assign > 50 && undoable.pass > 5 && undoable.deploy > 30, JSON.stringify({ undoable, seen }));
}

// ---- the routes ----
const db = {};
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const method = init?.method ?? (typeof input === 'string' ? 'GET' : input.method ?? 'GET');
  const asset = /\/dev-assets\/(\w+)\.json$/.exec(url.pathname);
  if (asset) return new Response(readFileSync(join(ROOT, 'assets', `${asset[1]}.json`)));
  const id = (url.searchParams.get('game_id') ?? '').replace(/^eq\./, '');
  if (method !== 'GET') {
    const raw = init?.body ?? null;
    const row = raw ? [JSON.parse(raw)].flat()[0] : null;
    if (url.pathname.endsWith('/dbf_snapshots')) {
      if (method === 'DELETE') return Response.json([]);
      const g = db[row.game_id];
      if (g.snaps.some((s) => s.turn === row.turn)) return Response.json({ code: '23505', message: 'duplicate key value' }, { status: 409 });
      g.snaps.push(row);
    }
    return Response.json(row ? [row] : [], { status: 201 });
  }
  const g = db[id];
  if (url.pathname.endsWith('/dbf_games')) return Response.json(g ? [g.meta] : []);
  if (url.pathname.endsWith('/dbf_snapshots')) {
    if (!g) return Response.json([]);
    return Response.json(/desc/.test(url.searchParams.get('order') ?? '') ? [g.snaps.at(-1)] : g.snaps);
  }
  return Response.json([]);
};
const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_SERVICE_ROLE_KEY: 'test-key', AI_WORKER_ENABLED: '1' };
const TOK = { Rebel: 'tr', Empire: 'te' };
function put(id, G) {
  db[id] = {
    meta: { game_id: id, players: ['Rebel', 'Empire'], tokens: { ...TOK }, emails: {}, created_at: 'x', resolved: true, identities: {} },
    snaps: [{ game_id: id, turn: 1, state: 'v1:' + codec.encode(G) }],
  };
}
const now = (id) => codec.decode(db[id].snaps.at(-1).state.replace(/^v1:/, ''));
const call = async (route, name, id, side, body, q = '') => {
  const jobs = [];
  const r = await route.onRequestPost({
    request: new Request(`https://site.example.test/api/games/${id}/${name}?t=${TOK[side] ?? side}${q}`, { method: 'POST', body: JSON.stringify(body) }),
    env, params: { id }, waitUntil: (p) => jobs.push(p),
  });
  await Promise.all(jobs);
  return { status: r.status, body: await r.json() };
};
const play = (id, side, action, q) => call(submitRoute, 'submit', id, side, { action }, q);
const undo = (id, side, body) => call(undoRoute, 'undo', id, side, body);
const board = (G) => { const { catalog, turnLog, undoTrail, undoSeq, undoHead, undoRequest, undoRefusedAt, ...r } = G; return JSON.stringify(r, (k, v) => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v); };
const start = (rule = 'ask') => { const G = createGame(data, { seed: 21 }); if (rule) G.undoRule = rule; return G; };
/** `n` assignments `side` could make one after another. */
const assign = (G, side, n) => {
  let g = G; const out = [];
  const f = () => (side === 'Rebel' ? g.rebel : g.empire);
  for (const missionId of [...new Set(f().missionHand)]) {
    for (const l of f().leaderPool) {
      if (out.length === n) return out;
      const a = { kind: 'assignLeader', missionId, leaderIds: [l.id ?? l.leaderId ?? l] };
      const r = rebellionAdapter.tryApplyAction(g, a, side);
      if (r.ok) { g = r.state; out.push(a); break; }
    }
  }
  return out;
};

console.log('[ ask, allow ]');
{
  const G0 = start(); put('a', G0);
  check('the game starts with the Rebel assigning', G0.phase === 'Assignment' && G0.currentPlayer === 'Rebel', `${G0.phase} ${G0.currentPlayer}`);
  const before = board(now('a'));
  const [x, y] = assign(G0, 'Rebel', 2);
  check('two different assignments are available', !!x && !!y);
  const r1 = await play('a', 'Rebel', x);
  check('the first one is accepted', r1.status === 200, JSON.stringify(r1.body).slice(0, 200));
  const afterOne = board(now('a'));
  const r2 = await play('a', 'Rebel', y);
  check('the player is offered both steps, newest first', r2.body.view.undoOffer?.steps.length === 2, JSON.stringify(r2.body.view.undoOffer));
  check('their own list names the mission', r2.body.view.undoOffer.steps[0].includes(G0.catalog.missions[y.missionId].name), r2.body.view.undoOffer.steps[0]);
  const cacheLog = r2.body.view.turnLog;

  const bad = await undo('a', 'Rebel', { op: 'ask', count: 3 });
  check('asking for more than is offered is refused', bad.status === 400 && !now('a').undoRequest);
  const ask = await undo('a', 'Rebel', { op: 'ask', count: 1 });
  check('asking is stored', ask.status === 200 && now('a').undoRequest?.by === 'Rebel', JSON.stringify(ask.body).slice(0, 200));
  const seen = rebellionAdapter.viewFor(now('a'), 'Empire');
  const text = JSON.stringify({ r: seen.undoRequest, o: seen.undoOffer, t: seen.undoTrail });
  check('the opponent is told, without the face-down mission', seen.undoRequest.steps.length === 1
    && !text.includes(y.missionId) && !text.includes(G0.catalog.missions[y.missionId].name), text);
  check('the trail is in neither view', ['Rebel', 'Empire'].every((s) => rebellionAdapter.viewFor(now('a'), s).undoTrail === undefined));
  const self = await undo('a', 'Rebel', { op: 'allow', to: now('a').undoRequest.to });
  check('you cannot allow your own request', self.status === 400 && !!now('a').undoRequest);
  const stale = await undo('a', 'Empire', { op: 'allow', to: 99 });
  check('an answer to some other request is refused', stale.status === 400 && !!now('a').undoRequest);
  const wrong = await undo('a', 'nope', { op: 'allow', to: now('a').undoRequest.to });
  check('a wrong link code changes nothing', wrong.status >= 400 && !!now('a').undoRequest);

  const n = db.a.snaps.length;
  const ok = await undo('a', 'Empire', { op: 'allow', to: now('a').undoRequest.to });
  check('allowed: the board is exactly as it was before that step', ok.status === 200 && board(now('a')) === afterOne, JSON.stringify(ok.body).slice(0, 200));
  check('it is stored as a new move, not by rewriting history', db.a.snaps.length === n + 1 && ok.body.turn === db.a.snaps.at(-1).turn);
  check('the log says so to both sides', ['Rebel', 'Empire'].every((s) => rebellionAdapter.viewFor(now('a'), s).turnLog.at(-1).kind === 'move-undone'));
  check('the mission is back in the hand', now('a').rebel.missionHand.includes(y.missionId));

  // A page still holding the longer log must not keep the undone entries.
  const full = rebellionAdapter.viewFor(now('a'), 'Rebel');
  const sent = { log: cacheLog };
  const merged = mergeView(trimView({ view: full }, new URL('https://x.test/?t=1' + viewCursorQuery(sent))), sent).result.view.turnLog;
  check('a page with the old log ends up with the new one', JSON.stringify(merged) === JSON.stringify(full.turnLog));

  // Play something else, then take back everything: ids of the abandoned step
  // must not be mistaken for the new one.
  const again = await play('a', 'Rebel', y);
  check('play goes on after an undo', again.status === 200 && again.body.view.undoOffer.steps.length === 2, JSON.stringify(again.body).slice(0, 200));
  const ids = now('a').undoTrail.map((s) => s.id);
  check('step ids are never reused', ids.join() === '1,3', ids.join());
  await undo('a', 'Rebel', { op: 'ask', count: 2 });
  await undo('a', 'Empire', { op: 'allow', to: now('a').undoRequest.to });
  check('two steps back restores the start', board(now('a')) === before);
}

console.log('[ refuse, withdraw, play on ]');
{
  const G0 = start(); put('b', G0);
  const [x, y] = assign(G0, 'Rebel', 2);
  await play('b', 'Rebel', x);
  await undo('b', 'Rebel', { op: 'ask', count: 1 });
  const keep = board(now('b'));
  const no = await undo('b', 'Empire', { op: 'refuse', to: now('b').undoRequest.to });
  check('refused: the board stands', no.status === 200 && !now('b').undoRequest && board(now('b')) === keep);
  const nag = await undo('b', 'Rebel', { op: 'ask', count: 1 });
  check('the same request cannot be repeated', nag.status === 400 && undoOffer(now('b'), 'Rebel').blocked === 'refused');
  await play('b', 'Rebel', y);
  check('after another step it can be asked again', undoOffer(now('b'), 'Rebel').steps.length === 2);
  await undo('b', 'Rebel', { op: 'ask', count: 1 });
  const notMine = await undo('b', 'Empire', { op: 'withdraw', to: now('b').undoRequest.to });
  check("the opponent cannot withdraw it for you", notMine.status === 400 && !!now('b').undoRequest);
  await undo('b', 'Rebel', { op: 'withdraw', to: now('b').undoRequest.to });
  check('the asker can withdraw', !now('b').undoRequest);
  const done = await play('b', 'Rebel', { kind: 'skipAssignment' });
  check('finishing the assignment can be asked back', done.body.view.undoOffer?.steps.length >= 1, JSON.stringify(done.body).slice(0, 300));
  await undo('b', 'Rebel', { op: 'ask', count: 1 });
  const e = assign(now('b'), 'Empire', 1)[0];
  const on = await play('b', 'Empire', e ?? { kind: 'skipAssignment' });
  check('the opponent playing on drops the request', on.status === 200 && !now('b').undoRequest, JSON.stringify(on.body).slice(0, 200));
  check('and there is nothing left to ask for', undoOffer(now('b'), 'Rebel').blocked === 'opponent');
}

console.log('[ who has it ]');
{
  put('c', start(null));
  const [x] = assign(now('c'), 'Rebel', 1);
  const r = await play('c', 'Rebel', x);
  check('a game without the option records and offers nothing', r.status === 200 && !now('c').undoTrail && now('c').undoSeq === undefined && r.body.view.undoOffer === undefined);
  const no = await undo('c', 'Rebel', { op: 'ask', count: 1 });
  check('and refuses the request', no.status === 400);
  check('two people who tick it get it', newInitialState(data, undefined, undefined, true).undoRule === 'ask');
  check('leaving it unticked does not', newInitialState(data, undefined, undefined).undoRule === undefined);
  check('a game against the AI never has it', newInitialState(data, 'Empire', undefined, true).undoRule === undefined);
  put('d', start());
  await play('d', 'Rebel', assign(now('d'), 'Rebel', 1)[0]);
  const store = { getLatest: async () => ({ turn: 2, state: db.d.snaps.at(-1).state }), putSnapshot: async (_, s) => { db.d.snaps.push({ game_id: 'd', ...s }); } };
  await setSeatAI(store, codec, 'd', 'Empire');
  check('the AI taking a seat clears it', !now('d').undoTrail && undoOffer(now('d'), 'Rebel').blocked === 'ai');
}

console.log('[ wiring ]');
{
  const src = (p) => readFileSync(join(ROOT, p), 'utf8');
  check('the Linode API routes /undo', /\\\/undo\$\/, undo\]/.test(src('server/linode.ts')));
  check('creating a game passes the choice on', src('functions/api/games/index.ts').includes('body.undo === true') && src('src/online/Lobby.tsx').includes('undo: undo && !aiSide'));
  check('the game page shows the panel', src('src/online/OnlinePlay.tsx').includes('<UndoPanel'));
}
void copy;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
