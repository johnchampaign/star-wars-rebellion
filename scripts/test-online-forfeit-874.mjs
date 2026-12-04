// #874 — "Is there a way to end the game by forfeiting?" An online player can
// concede from either seat, on either player's turn: the game ends at once as
// a win for the other seat. The route runs for real over a faked database; the
// React half and the Linode route table are pinned by source.
// Run: node scripts/test-online-forfeit-874.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const { createGame, buildCatalog } = await import('../src/engine/setup.ts');
const { makeRebellionCodec } = await import('../src/adapter/codec.ts');
const forfeit = await import('../functions/api/games/[id]/forfeit.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const codec = makeRebellionCodec(buildCatalog(data));

const db = {};
const writes = [];
function putGame(id, G) {
  db[id] = {
    meta: { game_id: id, players: ['Rebel', 'Empire'], tokens: { Rebel: 'tr', Empire: 'te' }, emails: {}, created_at: 'x', resolved: true, identities: {} },
    snap: { game_id: id, turn: 5, state: 'v1:' + codec.encode(G) },
  };
}
const stored = (id) => codec.decode(db[id].snap.state.replace(/^v1:/, ''));

globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const method = init?.method ?? (typeof input === 'string' ? 'GET' : input.method ?? 'GET');
  const asset = /\/dev-assets\/(\w+)\.json$/.exec(url.pathname);
  if (asset) return new Response(readFileSync(join(ROOT, 'assets', `${asset[1]}.json`)));
  if (method !== 'GET') {
    const raw = init?.body ?? (typeof input === 'string' ? null : await input.text());
    const body = raw ? JSON.parse(raw) : null;
    const row = Array.isArray(body) ? body[0] : body;
    writes.push({ method, path: url.pathname, row });
    if (url.pathname.endsWith('/dbf_snapshots') && row?.game_id && db[row.game_id]) db[row.game_id].snap = row;
    return Response.json(row ? [row] : []);
  }
  const id = (url.searchParams.get('game_id') ?? '').replace(/^eq\./, '');
  const g = db[id];
  if (url.pathname.endsWith('/dbf_games')) return Response.json(g ? [g.meta] : []);
  if (url.pathname.endsWith('/dbf_snapshots')) return Response.json(g ? [g.snap] : []);
  return Response.json([]);
};
const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_SERVICE_ROLE_KEY: 'test-key', AI_WORKER_ENABLED: '1' };
const post = (id, t) => forfeit.onRequestPost({ request: new Request(`https://site.example.test/api/games/${id}/forfeit?t=${t}`, { method: 'POST' }), env, params: { id }, waitUntil: () => {} });

console.log('[ forfeit route ]');
for (const [id, token, loser, winner] of [['a', 'tr', 'Rebel', 'Empire'], ['b', 'te', 'Empire', 'Rebel']]) {
  putGame(id, createGame(data, { seed: 21 }));
  const r = await post(id, token);
  const body = await r.json().catch(() => ({}));
  check(`${loser} forfeits: accepted`, r.status === 200, `${r.status} ${JSON.stringify(body).slice(0, 120)}`);
  check(`${loser} forfeits: the reply says the game is over`, body.gameOver === true, JSON.stringify(body.gameOver));
  const G = stored(id);
  check(`${loser} forfeits: ${winner} is stored as the winner`, G.isGameOver === true && G.winner === winner, `${G.isGameOver} ${G.winner}`);
  check(`${loser} forfeits: recorded as a resignation`, G.winReason === 'resignation' && G.turnLog.some((e) => e.kind === 'resignation' && e.side === loser), String(G.winReason));
  check(`${loser} forfeits: saved as a new move`, db[id].snap.turn === 6, String(db[id].snap.turn));
}
{
  const before = db.a.snap.state;
  const again = await post('a', 'te');
  check('a finished game cannot be forfeited again', again.status === 400 && db.a.snap.state === before, String(again.status));
  putGame('c', createGame(data, { seed: 22 }));
  const keep = db.c.snap.state;
  const bad = await post('c', 'nope');
  check('a wrong link code is refused and changes nothing', bad.status >= 400 && db.c.snap.state === keep, String(bad.status));
}

console.log('[ wiring ]');
{
  const linode = readFileSync(join(ROOT, 'server/linode.ts'), 'utf8');
  check('the Linode API routes /forfeit', /\\\/forfeit\$\/, forfeit\]/.test(linode));
  const ui = readFileSync(join(ROOT, 'src/online/OnlinePlay.tsx'), 'utf8');
  check('the online page offers Forfeit game', ui.includes('Forfeit game'));
  check('forfeiting needs a second, confirming click', /setConfirmForfeit\(true\)/.test(ui) && /abandonAction\('forfeit'\)/.test(ui) && ui.includes('Yes, forfeit'));
  const play = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf8');
  check('the game-over screen explains a concession', /case 'resignation':/.test(play));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
