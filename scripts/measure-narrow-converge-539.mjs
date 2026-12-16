// #539 SWR_NARROW_CONVERGE rig: from real boards where the AI Empire had the
// hidden base narrowed to <= 2 candidates and was sitting on it, play forward
// with the shipped pairing (MCTS both sides, fast-search, browser Empire flags)
// and record what happens to the base in the next few rounds.
//
// Boards: the first such Command-start of each self-play game in the given
// tournament-log directories (`tournament.mjs` writes a turn-start snapshot
// into every game log).
//
// Usage (one process per arm, the lever is read at module load):
//   SWR_NARROW_CONVERGE=0 node scripts/measure-narrow-converge-539.mjs --dirs a,b --out off.json
//   SWR_NARROW_CONVERGE=1 node scripts/measure-narrow-converge-539.mjs --dirs a,b --out on.json
//   node scripts/measure-narrow-converge-539.mjs --compare off.json on.json
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { snapshotToCodec } from './lib/log-reader.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };

if (process.argv.includes('--compare')) {
  const i = process.argv.indexOf('--compare');
  const [A, B] = [process.argv[i + 1], process.argv[i + 2]].map((p) => JSON.parse(readFileSync(p, 'utf8')));
  const key = (r) => `${r.board}#${r.seed}`;
  const bMap = new Map(B.map((r) => [key(r), r]));
  const sum = (rs, label) => {
    const n = rs.length; const c = (f) => rs.filter(f).length;
    const med = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : '-'; };
    console.log(`${label}: n=${n} revealed ${c((r) => r.revealT != null)} | captured ${c((r) => r.captured)} | base escaped (moved) ${c((r) => r.baseMoved)} | Rebel won in window ${c((r) => r.winner === 'Rebel')} | stuck ${c((r) => r.stuck)}`);
    console.log(`   Empire ground str within 1 hop of the real base after 1 round: median ${med(rs.map((r) => r.rounds[1]?.str1 ?? r.rounds.at(-1).str1))}, after 2: ${med(rs.map((r) => r.rounds[2]?.str1 ?? r.rounds.at(-1).str1))}; activations onto the target per round ${(rs.reduce((a, r) => a + r.actsOnCand, 0) / rs.reduce((a, r) => a + r.roundsPlayed, 0)).toFixed(2)}`);
  };
  sum(A, 'A ' + process.argv[i + 1]); sum(B, 'B ' + process.argv[i + 2]);
  let aOnly = 0, bOnly = 0, same = 0, changed = 0;
  for (const a of A) { const b = bMap.get(key(a)); if (!b) continue; if (a.captured && !b.captured) aOnly++; else if (b.captured && !a.captured) bOnly++; else same++; if (JSON.stringify(a.trace) !== JSON.stringify(b.trace)) changed++; }
  console.log(`paired captures: A-only ${aOnly}, B-only ${bOnly}, same ${same}; boards whose play changed: ${changed}`);
  process.exit(0);
}

process.env.SWR_MCTS_BUDGET ??= '24';
process.env.SWR_MCTS_HORIZON ??= '2';
process.env.SWR_MCTS_MS ??= '600000';
const DIRS = String(arg('--dirs', '')).split(',').filter(Boolean);
const CAP = Number(arg('--rounds', 4)), SEEDS = Number(arg('--seeds', 1)), MAXB = Number(arg('--boards', 999));
const OUT = arg('--out', 'reports/narrow-converge.json');

const { register } = await import('tsx/esm/api'); register();
const setup = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const AI = await import('../src/play/randomAI.ts');
const phases = await import('../src/engine/phases.ts');
const mcts = await import('../src/play/mctsAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const catalog = setup.buildCatalog({ systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') });
const bfs = (adj, s) => { const d = { [s]: 0 }; const q = [s]; while (q.length) { const c = q.shift(); for (const n of adj[c] ?? []) if (d[n] == null) { d[n] = d[c] + 1; q.push(n); } } return d; };
const strOf = (G, u) => { const t = G.catalog.unitTypes[u.typeId]; return t ? (t.attack.red ?? 0) + (t.attack.black ?? 0) + (t.attack.green ?? 0) + (t.health?.value ?? 0) : 0; };
const isMobileGround = (G, u) => { const t = G.catalog.unitTypes[u.typeId]; return !!t && t.theater === 'ground' && t.class !== 'structure' && !t.transport.immobile; };

// Boards.
const boards = [];
for (const d of DIRS) for (const f of readdirSync(d).filter((x) => x.endsWith('.json')).sort()) {
  const g = JSON.parse(readFileSync(join(d, f), 'utf8'));
  for (const e of g.log) {
    if (e.kind !== 'state' || !e.payload?.codec) continue;
    const state = JSON.parse(e.payload.codec).state;
    const G = codec.decode(snapshotToCodec(state), catalog);
    if (G.rebelBaseRevealed || G.isGameOver) continue;
    if (mcts.baseCandidates(G).length > 2) continue;
    boards.push({ board: `${d.split('/').pop()}/${f}@t${G.timeMarker}`, state });
    break;
  }
  if (boards.length >= MAXB) break;
}
process.stderr.write(`${boards.length} narrowed boards; lever SWR_NARROW_CONVERGE=${process.env.SWR_NARROW_CONVERGE ?? '(default)'}\n`);

function playForward(G, seed) {
  AI.setCommandPolicyOverride('Empire', (g, s) => mcts.mctsCommandStep(g, s));
  AI.setCommandPolicyOverride('Rebel', (g, s) => mcts.mctsCommandStep(g, s));
  AI.seedAI(seed); mcts.seedMCTS?.(seed * 29 + 3);
  // Turn-start snapshots are taken inside the Refresh chain; finish it first.
  phases.resumeRefreshTurnStart(G);
  const base0 = G.rebelBaseSystemId; const dist = bfs(G.catalog.adjacency, base0);
  const str1 = () => { let n = 0; for (const [sid, ss] of Object.entries(G.map.systems)) if ((dist[sid] ?? 99) <= 1) for (const u of ss.units) if (u.side === 'Empire' && isMobileGround(G, u)) n += strOf(G, u); return n; };
  const startT = G.timeMarker; const rounds = [{ t: startT, str1: str1() }];
  let lastT = startT, steps = 0, revealT = null, stuck = null, actsOnCand = 0;
  const trace = [];
  const logStart = G.turnLog.length;
  while (!G.isGameOver && G.timeMarker < startT + CAP && steps < 20000) {
    if (revealT == null && G.rebelBaseRevealed) revealT = G.timeMarker;
    if (G.timeMarker !== lastT) { rounds.push({ t: G.timeMarker, str1: str1() }); lastT = G.timeMarker; }
    const sd = G.currentPlayer; const o = sd === 'Rebel' ? 'Empire' : 'Rebel';
    if (AI.stepOnce(G, sd)) steps++; else if (AI.stepOnce(G, o)) steps++; else { stuck = G.phase; break; }
  }
  rounds.push({ t: G.timeMarker, str1: str1() });
  for (const e of G.turnLog.slice(logStart)) {
    if (e.kind === 'activate-system' && e.side === 'Empire') {
      trace.push(`${e.turn}:${e.payload?.targetSystemId}`);
      if (e.payload?.targetSystemId === base0) actsOnCand++;
    }
  }
  return { rounds, revealT, captured: G.winner === 'Empire' && G.winReason === 'base-captured', winner: G.winner ?? null,
    baseMoved: G.rebelBaseSystemId !== base0, stuck, steps, trace, actsOnCand, roundsPlayed: Math.max(1, G.timeMarker - startT + 1) };
}

const results = [];
let i = 0;
for (const b of boards) {
  i++;
  for (let s = 1; s <= SEEDS; s++) {
    const G = codec.decode(snapshotToCodec(b.state), catalog);
    const t0 = Date.now();
    const r = playForward(G, 5390000 + i * 101 + s);
    results.push({ board: b.board, seed: s, ...r });
    process.stderr.write(`[${i}/${boards.length}] ${b.board} s${s}: reveal=${r.revealT ?? '-'} captured=${r.captured} moved=${r.baseMoved} str1 ${r.rounds.map((x) => x.str1).join('>')} acts@base=${r.actsOnCand} (${((Date.now() - t0) / 1000).toFixed(0)}s)${r.stuck ? ' STUCK ' + r.stuck : ''}\n`);
    writeFileSync(OUT, JSON.stringify(results));
  }
}
