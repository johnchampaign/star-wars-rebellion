// Cloudflare "Workers CPU limit exceeded" email, 2026-12-01.
//
// Two long online games (~1,500 log entries each) pushed Rebellion's API past
// the free plan's 10 ms-per-request CPU limit 3,660 times on 2026-11-30. The
// stored state was ~500 KB, 96% of it turnLog, and two things made every
// request pay for all of it:
//   - the online codec kept the once-a-round full-board copies in the log
//     (kind:'state', ~20 KB each, ~40% of the state) that nothing online reads;
//   - the adapter deep-copied the whole state on every move, including the
//     110 KB static catalog and every old log entry (~5 ms of a 10 ms budget).
// This pins both fixes and the invariants they must not break: a move never
// mutates its input, and a codec round-trip keeps turnLog.length and every log
// index (logStart, seq) meaning the same thing.
//
// Run: node scripts/test-online-state-cpu.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api');
register();

const { createGame } = await import('../src/engine/setup.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
const { makeRebellionCodec, withoutLogBoards } = await import('../src/adapter/codec.ts');
const { stepOnce } = await import('../src/play/randomAI.ts');
const { encodeFull } = await import('../src/engine/codec.ts');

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
const boards = (G) => G.turnLog.filter((e) => e.kind === 'state' && typeof e.payload?.codec === 'string').length;
const noCatalog = (G) => { const { catalog, ...rest } = G; void catalog; return JSON.stringify(rest); };

// A real AI-vs-AI game, sampled as it goes, so the log has round board copies,
// combat, choices and refresh-phase log indices in it.
const G = createGame(data, { seed: 11 });
const samples = [];
for (let i = 0; i < 3000 && !G.isGameOver && G.timeMarker < 5; i++) {
  const actor = rebellionAdapter.currentActor(G);
  if (!actor) break;
  if (i % 8 === 0) samples.push(structuredClone(G));
  if (!stepOnce(G, actor)) break;
}
samples.push(structuredClone(G));
for (const s of samples) s.catalog = G.catalog; // decode() shares one catalog

console.log('\n[ fixture: a played game with round board copies in its log ]');
check('the game got past the first rounds', G.timeMarker >= 3, `timeMarker=${G.timeMarker}`);
check('its log holds full-board copies', boards(G) >= 2, `boards=${boards(G)}`);
check(`sampled ${samples.length} positions along the way`, samples.length >= 10);

console.log('\n[ codec: saved online games drop the board copies, nothing else ]');
const codec = makeRebellionCodec(G.catalog);
const before = noCatalog(G);
const raw = codec.encode(G);
const D = codec.decode(raw);
check('encoding does not modify the live state', noCatalog(G) === before && boards(G) >= 2);
check('the saved game is smaller', raw.length < encodeFull(G).length * 0.9,
  `${raw.length} vs ${encodeFull(G).length}`);
check('no board copies survive the round-trip', boards(D) === 0);
check('turnLog.length is unchanged (stored log indices stay valid)', D.turnLog.length === G.turnLog.length,
  `${D.turnLog.length} vs ${G.turnLog.length}`);
check('every entry keeps its kind and seq', D.turnLog.every((e, i) => e.kind === G.turnLog[i].kind && e.seq === G.turnLog[i].seq));
check('each board-copy entry keeps its label',
  D.turnLog.every((e, i) => e.kind !== 'state' || e.payload?.at === G.turnLog[i].payload?.at));
check('every other log entry is identical',
  D.turnLog.every((e, i) => e.kind === 'state' || JSON.stringify(e) === JSON.stringify(G.turnLog[i])));
{
  const { turnLog: a, catalog: c1, ...boardD } = D; const { turnLog: b, catalog: c2, ...boardG } = G;
  void a; void b; void c1; void c2;
  check('the board itself round-trips exactly', JSON.stringify(boardD) === JSON.stringify(boardG));
}
check('a second save of an already-slim game is a no-op', withoutLogBoards(D) === D);

console.log('\n[ adapter: a move never mutates the state it was given ]');
let tried = 0, applied = 0, impure = 0, sharedCat = 0, newLogArr = 0, failedPure = 0;
for (const S of samples) {
  const actor = rebellionAdapter.currentActor(S);
  if (!actor) continue;
  for (const action of [{ kind: 'pass' }, { kind: 'skipAssignment' }, { kind: 'acknowledgeNotices' }]) {
    const snap = noCatalog(S);
    const logLen = S.turnLog.length;
    const r = rebellionAdapter.tryApplyAction(S, action, actor);
    tried++;
    if (noCatalog(S) !== snap || S.turnLog.length !== logLen) impure++;
    if (r.ok) {
      applied++;
      if (r.state.catalog === S.catalog) sharedCat++;
      if (r.state.turnLog !== S.turnLog) newLogArr++;
    } else if (r.state !== S) failedPure++;
  }
}
check(`tried ${tried} moves, ${applied} legal`, tried >= 20 && applied >= 5, `tried=${tried} applied=${applied}`);
check('no move changed its input state (log included)', impure === 0, `${impure} mutated`);
check('the result shares the static catalog', sharedCat === applied);
check('the result has its own log array', newLogArr === applied);
check('a refused move hands back the untouched input', failedPure === 0);

console.log('\n[ the cost it removes ]');
{
  const time = (f, n = 20) => { for (let i = 0; i < 3; i++) f(); const a = performance.now(); for (let i = 0; i < n; i++) f(); return (performance.now() - a) / n; };
  const S = samples[samples.length - 1];
  const actor = rebellionAdapter.currentActor(S) ?? 'Rebel';
  const fast = time(() => rebellionAdapter.tryApplyAction(S, { kind: 'pass' }, actor));
  const deep = time(() => structuredClone(S));
  console.log(`  (a whole move now ${fast.toFixed(2)} ms; the old deep copy alone was ${deep.toFixed(2)} ms)`);
  check('a move costs less than the old copy step alone', fast < deep, `${fast} vs ${deep}`);
}

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
