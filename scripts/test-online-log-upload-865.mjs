// #865 — finished online games can be uploaded, and a report from an unfinished
// game against a person gives away none of the reporter's secrets.
// The full-log route and the report handler run for real over a faked database
// and faked GitHub; the React half is pinned by source.
// Run: node scripts/test-online-log-upload-865.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const { createGame, buildCatalog } = await import('../src/engine/setup.ts');
const { makeRebellionCodec } = await import('../src/adapter/codec.ts');
const { buildOnlineGameLog } = await import('../src/play/logFormat.ts');
const fullLog = await import('../functions/api/games/[id]/full-log.ts');
const report = await import('../functions/api/report.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const codec = makeRebellionCodec(buildCatalog(data));

const db = {};
function putGame(id, G) {
  db[id] = {
    meta: { game_id: id, players: ['Rebel', 'Empire'], tokens: { Rebel: 'tr', Empire: 'te' }, emails: { Rebel: 'secret@example.test' }, created_at: 'x', resolved: true, identities: {} },
    snap: { turn: 5, state: 'v1:' + codec.encode(G) },
  };
}
const open = createGame(data, { seed: 11 });
putGame('open', open);
const done = createGame(data, { seed: 12 });
done.isGameOver = true; done.winner = 'Rebel'; done.winReason = 'reputation-time'; done.aiSides = ['Empire'];
putGame('done', done);

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const asset = /\/dev-assets\/(\w+)\.json$/.exec(url.pathname);
  if (asset) return new Response(readFileSync(join(ROOT, 'assets', `${asset[1]}.json`)));
  const id = (url.searchParams.get('game_id') ?? '').replace(/^eq\./, '');
  const g = db[id];
  if (url.pathname.endsWith('/dbf_games')) return Response.json(g ? [g.meta] : []);
  if (url.pathname.endsWith('/dbf_snapshots')) return Response.json(g ? [g.snap] : []);
  throw new Error(`unexpected fetch ${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
};
const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_SERVICE_ROLE_KEY: 'test-key' };
const get = (id, t) => fullLog.onRequestGet({ request: new Request(`https://site.example.test/api/games/${id}/full-log?t=${t}`), env, params: { id }, waitUntil: () => {} });

console.log('[ full-log route ]');
{
  const r = await get('open', 'tr');
  const body = await r.text();
  check('an unfinished game is refused', r.status === 403, `${r.status} ${body.slice(0, 80)}`);
  check('the refusal carries no game state', !body.includes('rebelBaseSystemId'));
  const bad = await get('done', 'nope');
  check('a wrong link code is refused', bad.status >= 400 && !(await bad.text()).includes('rebelBaseSystemId'), String(bad.status));
}
const raws = [];
for (const t of ['tr', 'te']) {
  const r = await get('done', t);
  const raw = await r.text();
  raws.push(raw);
  check(`finished game: the ${t === 'tr' ? 'Rebel' : 'Empire'} seat gets the whole state`, r.status === 200 && JSON.parse(raw).state?.rebelBaseSystemId === done.rebelBaseSystemId, raw.slice(0, 80));
}
check('no email or link codes in it', !raws[0].includes('secret@example.test') && !/"tr"|"te"/.test(raws[0]));

console.log('[ the uploaded log ]');
{
  const a = buildOnlineGameLog(raws[0], 'done'), b = buildOnlineGameLog(raws[1], 'done');
  check('v2 log with the winner', a.schemaVersion === 2 && a.meta.outcome.winner === 'Rebel' && a.gameId === 'done');
  check('says who played each side', a.meta.players.Rebel === 'human' && a.meta.players.Empire === 'ai');
  check('keeps the events', a.timeline.some((t) => t.events.length > 0));
  check('both players upload identical bytes, so the second is a duplicate', JSON.stringify(a) === JSON.stringify(b));
}

console.log('[ report handler ]');
const sends = [];
globalThis.fetch = async (u, o) => { sends.push({ u: String(u), body: o.body }); return Response.json({ html_url: 'x', number: 1, content: { download_url: 'shot' } }); };
const send = async (extra) => {
  sends.length = 0;
  await report.onRequestPost({
    request: new Request('http://localhost/api/report', { method: 'POST', body: JSON.stringify({
      description: 'test', humanSide: 'Rebel', gameId: 'g1', online: true, screenshotBase64: 'AAAA',
      state: { state: { rebelBaseSystemId: 'SECRETBASE', turnLog: [] } }, pending: { mission: 'SECRETBASE' },
      turnLog: [{ turn: 1, side: 'Rebel', kind: 'base-pick', payload: { systemId: 'SECRETBASE' } }], ...extra }) }),
    env: { SWR_BUGREPORT_TOKEN: 'test', SWR_BUGREPORT_REPO: 'o/r' },
  });
  return { all: sends.map((s) => s.body).join(), shot: sends.some((s) => s.u.includes('screenshots')) };
};
{
  const h = await send({});
  check('unfinished vs a person: no secrets, no screenshot', !h.all.includes('SECRETBASE') && !h.shot);
  check('…but the game id and description stay', h.all.includes('g1') && h.all.includes('test'));
  const o = await send({ gameOver: true });
  check('finished vs a person: full report', o.all.includes('SECRETBASE') && o.shot);
  const ai = await send({ aiSide: 'Empire' });
  check('vs the AI: full report', ai.all.includes('SECRETBASE') && ai.shot);
  const taken = await send({ aiSide: 'Empire', vsPerson: true });
  check('a person whose seat the AI took over: no secrets, no screenshot', !taken.all.includes('SECRETBASE') && !taken.shot);
  const takenOver = await send({ aiSide: 'Empire', vsPerson: true, gameOver: true });
  check('…and the full report once that game ends', takenOver.all.includes('SECRETBASE') && takenOver.shot);
  const local = await send({ online: false, aiSide: 'Empire' });
  check('local game: full report', local.all.includes('SECRETBASE') && local.shot);
}
globalThis.fetch = realFetch;

console.log('[ takeover marker ]');
{
  const { setSeatAI, reclaimSeat } = await import('../functions/_lib/gameServer.ts');
  const { redactStateForViewer } = await import('../src/adapter/redact.ts');
  const run = async (aiSides, fn) => {
    const G = createGame(data, { seed: 13, autoSetupUnits: false });
    G.aiSides = aiSides;
    let row = { turn: 1, state: 'v1:' + codec.encode(G) };
    const store = { getLatest: async () => row, putSnapshot: async (_i, r) => { row = r; } };
    await fn(store);
    return codec.decode(row.state.replace(/^v\d+:/, ''));
  };
  const t = await run(undefined, (s) => setSeatAI(s, codec, 'g', 'Empire'));
  check('taking over a person\'s seat marks the game', t.aiTakeovers?.join() === 'Empire' && t.aiSides?.join() === 'Empire', JSON.stringify(t.aiTakeovers));
  check('the other player\'s view carries the mark', redactStateForViewer(t, 'Rebel').aiTakeovers?.join() === 'Empire');
  const back = await run(undefined, async (s) => { await setSeatAI(s, codec, 'g', 'Empire'); await reclaimSeat(s, codec, 'g', 'Empire'); });
  check('the mark stays when they come back', back.aiTakeovers?.join() === 'Empire' && !back.aiSides?.length);
  const ai = await run(['Empire'], (s) => setSeatAI(s, codec, 'g', 'Empire'));
  check('a game that started against the AI is not marked', !ai.aiTakeovers?.length);
}

console.log('[ dialogs ]');
const src = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf8');
check('report dialog hides only unfinished games against a person', /vsPerson: !!online && \(!aiSide \|\| !!G\.aiTakeovers\?\.length\) \};/.test(src) && /return reportSeats\(G, online\)\.vsPerson && !G\.isGameOver;/.test(src) && /const hideSecrets = reportHidesSecrets\(G, online\);/.test(src) && /\n    vsPerson,\n/.test(src));
for (const f of ['state: !hideSecrets', 'turnLog: hideSecrets ? \\[\\]', 'pending: hideSecrets \\? null', 'includeScreenshot && !hideSecrets'.replace(/&/g, '&')]) {
  check(`payload guard: ${f.replace(/\\/g, '')}`, src.includes(f.replace(/\\/g, '')));
}
check('the manual GitHub link hides the state too', /if \(hideSecrets\) lines\.push/.test(src) && /else lines\.push\('', '\*\*State codec/.test(src));
check('upload dialog offers a finished online game once', /online\?\.finished && online\.fetchFullLog && onlineUploadId && !uploadedIds\.has\(onlineUploadId\)/.test(src));
check('the Linode serves the route', /full-log\$\/, fullLog\]/.test(readFileSync(join(ROOT, 'server/linode.ts'), 'utf8')));
check('no screenshot is taken when it would be thrown away (#917)', /reportHidesSecrets\(g, online\) \|\| !screenshotAutoCaptureSafe\(\)\) return;/.test(src));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
