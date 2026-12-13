// Polls send only what the browser doesn't have (src/online/viewDelta.ts).
//
// Follow-up to the 2026-12-01 CPU-limit fix: every 8 s poll re-sent the static
// catalog (~110 KB) and the whole redacted log (~150 KB in a long game). Now the
// client sends a cursor and the server answers with what's new. The one thing
// that must never happen is the browser ending up with a view that differs
// from the one the server would have sent in full. The redacted log is not append-only (a base
// reveal un-hides older entries for the Empire), so this checks the rebuild
// against the full view for every pair of positions in a real game, for both
// seats and a spectator, including a forced reveal.
//
// Run: node scripts/test-online-view-delta.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api');
register();

const { createGame } = await import('../src/engine/setup.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
const { stepOnce } = await import('../src/play/randomAI.ts');
const { trimView, mergeView, viewCursorQuery, catalogKey } = await import('../src/online/viewDelta.ts');
const { makeGameClient } = await import('../src/online/gameClient.ts');

const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = {
  systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'),
  actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'),
  tactics: j('tactics.json'), probes: j('probes.json'),
};

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { console.log(`  ✓ ${name}`); pass++; }
  else { console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); fail++; }
};
// Key order differs once the cached catalog is re-attached; compare values.
const same = (a, b) => isDeepStrictEqual(a, b);
// A view result as the routes return it, after a JSON round-trip (what the
// browser actually holds).
const result = (S, viewer) => JSON.parse(JSON.stringify({ view: rebellionAdapter.viewFor(S, viewer), yourTurn: false, turn: 1 }));
// The cache a client holds after receiving view result `r` in full.
const cacheOf = (r) => ({ log: r.view.turnLog, catalog: { key: catalogKey(G.catalog), value: r.view.catalog } });
const urlFor = (cache) => new URL(`https://x/api/games/g?t=k${viewCursorQuery(cache)}`);

const G = createGame(data, { seed: 5 });
const states = [];
for (let i = 0; i < 3000 && !G.isGameOver && G.timeMarker < 5; i++) {
  const actor = rebellionAdapter.currentActor(G);
  if (!actor) break;
  if (i % 10 === 0) states.push(structuredClone(G));
  if (!stepOnce(G, actor)) break;
}
// Plant one public entry that says where the base is, mid-log. Real games
// rarely have one since 2026-12-12 (the scrub now drops only entries that
// locate the base, not every public event at its system), but the log must
// still rebuild correctly when a reveal un-hides an entry in the middle.
// It replaces one entry in place, in every sampled position that has it, so
// the history stays consistent.
states.push(structuredClone(G));
{
  const m = Math.floor(G.turnLog.length / 2);
  for (const S of [G, ...states]) {
    const e = S.turnLog[m];
    if (e) S.turnLog[m] = { ...e, side: undefined, kind: 'reveal-base', payload: { reason: 'fixture', systemId: G.rebelBaseSystemId } };
  }
}
// The same final position with the base revealed: entries that named the base
// become visible to the Empire, in the MIDDLE of its log.
const revealed = structuredClone(G);
revealed.rebelBaseRevealed = true;
states.push(revealed);
for (const s of states) s.catalog = G.catalog;

console.log('\n[ fixture ]');
check(`a played game sampled at ${states.length} positions`, states.length >= 10 && G.turnLog.length > 100,
  `positions=${states.length} log=${G.turnLog.length}`);
{
  const hidden = result(states[states.length - 2], 'Empire').view.turnLog.length;
  const shown = result(revealed, 'Empire').view.turnLog.length;
  check('the forced reveal really adds earlier entries to the Empire\'s log', shown > hidden, `${hidden} -> ${shown}`);
}

console.log('\n[ rebuilt view === full view, for every pair of positions ]');
for (const viewer of ['Rebel', 'Empire', null]) {
  const views = states.map((S) => result(S, viewer));
  let pairs = 0, deltas = 0, bad = 0, noCat = 0, fullBytes = 0, sentBytes = 0;
  for (let i = 0; i < views.length; i++) {
    for (let k = 0; k < views.length; k++) {
      const cache = cacheOf(views[i]);
      const full = views[k];
      const wire = JSON.parse(JSON.stringify(trimView(full, urlFor(cache))));
      const { result: merged } = mergeView(wire, cache);
      pairs++;
      if (typeof wire.logFrom === 'number') deltas++;
      if (!('catalog' in wire.view)) noCat++;
      if (!same(merged, full)) bad++;
      if (k === i + 1) { fullBytes += JSON.stringify(full).length; sentBytes += JSON.stringify(wire).length; }
    }
  }
  const who = viewer ?? 'spectator';
  check(`${who}: all ${pairs} rebuilt views equal the full view`, bad === 0, `${bad} differed`);
  check(`${who}: the log delta was used where it is safe (${deltas} of ${pairs})`, deltas > pairs / 3);
  check(`${who}: the catalog was never re-sent to a client that had it`, noCat === pairs);
  console.log(`    next-poll bytes: ${sentBytes} sent vs ${fullBytes} full (${(100 * sentBytes / fullBytes).toFixed(1)}%)`);
}

console.log('\n[ the server refuses a cursor it can\'t vouch for ]');
{
  const full = result(states[states.length - 2], 'Rebel');
  const log = full.view.turnLog;
  const key = catalogKey(G.catalog);
  const cases = {
    'no cursor (older page)': new URL('https://x/?t=k'),
    'log cursor past the end': new URL(`https://x/?t=k&logFrom=${log.length + 5}&logLast=x`),
    'wrong last entry': new URL(`https://x/?t=k&logFrom=${log.length - 3}&logLast=${encodeURIComponent('999999:nope:')}`),
    'zero / junk': new URL('https://x/?t=k&logFrom=0&logLast=&cat='),
    'missing logLast': new URL(`https://x/?t=k&logFrom=3`),
    'stale catalog key (new deploy)': new URL('https://x/?t=k&cat=old.key'),
  };
  for (const [name, url] of Object.entries(cases)) {
    const r = trimView(full, url);
    check(`${name}: full log + catalog, no logFrom`, same(r.view, full.view) && !('logFrom' in r) && r.catalogKey === key);
  }
  const upToDate = trimView(full, urlFor(cacheOf(full)));
  check('an up-to-date client gets an empty tail and no catalog',
    upToDate.logFrom === log.length && upToDate.view.turnLog.length === 0 && !('catalog' in upToDate.view));
  check('trimming never modifies the server\'s view', same(full, result(states[states.length - 2], 'Rebel')));
}

console.log('\n[ the real client: cursor on the wire, full log in the view ]');
{
  const seq = [states[3], states[6], revealed, states[8]].map((S) => result(S, 'Empire'));
  const urls = [];
  let n = 0;
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    const full = seq[Math.min(n++, seq.length - 1)];
    const body = JSON.stringify(trimView(full, new URL(String(url), 'https://x')));
    return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = makeGameClient('g1', 'tok');
  const got = [];
  got.push(await client.fetch());
  got.push(await client.submit({ kind: 'pass' }));
  got.push(await client.fetch());
  got.push(await client.fetch());
  check('the first request carries no cursor', !urls[0].includes('logFrom'));
  check('later requests carry a cursor (fetch and submit)',
    urls.slice(1).every((u) => u.includes('cat=') && u.includes('logFrom=') && u.includes('logLast=')));
  check('submit goes to the submit route with the cursor', urls[1].includes('/submit?t=tok&cat='));
  check('every view the page sees is the full view', got.every((r, i) => same(r.view, seq[i].view)));
  check('no cursor fields leak into what the page sees', got.every((r) => !('logFrom' in r) && !('catalogKey' in r)));
  check('every other field is passed through', got.every((r, i) => r.turn === seq[i].turn && r.yourTurn === seq[i].yourTurn));
}

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
