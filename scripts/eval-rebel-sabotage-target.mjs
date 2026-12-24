// Position instrument for #867 (SWR_SABOTAGE_YIELD): on the exact positions
// where a recorded HUMAN Rebel revealed Sabotage, which target does the Rebel
// target scorer pick, and how often does it match the human? One line for turn 1
// and one for all turns; "square" = a space-square (Star Destroyer) world.
//
//   SWR_SABOTAGE_YIELD=1 node scripts/eval-rebel-sabotage-target.mjs [reports/human-decisions.jsonl]
//   SWR_SABOTAGE_YIELD=0 node scripts/eval-rebel-sabotage-target.mjs   (baseline)
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
process.env.SWR_RANKER = '0';
const { register } = await import('tsx/esm/api'); register();
const setup = await import('../src/engine/setup.ts'); const codec = await import('../src/engine/codec.ts');
const AI = await import('../src/play/randomAI.ts'); const MT = await import('../src/engine/missionTargets.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const catalog = setup.buildCatalog({ systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') });
const SABOTAGE = new Set(['sabotage']);
const rows = readFileSync(process.argv[2] ?? join(ROOT, 'reports', 'human-decisions.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((r) => r.humanSide === 'Rebel' && r.quality === 'exact' && r.humanAction?.kind === 'reveal-mission' && SABOTAGE.has(r.humanAction.missionId));

function bfs(G, origin, maxHops) {
  const d = new Map([[origin, 0]]); let frontier = [origin];
  for (let h = 1; h <= maxHops; h++) {
    const next = [];
    for (const s of frontier) for (const a of G.catalog.adjacency[s] ?? []) if (!d.has(a)) { d.set(a, h); next.push(a); }
    frontier = next;
  }
  return d;
}
const sqWorld = (G, sid) => (G.catalog.systems[sid]?.resources ?? []).some((r) => r.type === 'space' && r.shape === 'square');

const B = { 'turn 1': null, 'all': null };
for (const k of Object.keys(B)) B[k] = { n: 0, agree: 0, rr: 0, aiSq: 0, humSq: 0, ai: {}, hum: {} };
for (const r of rows) {
  let G; try { G = codec.decode(r.state, catalog); } catch { continue; }
  const human = r.humanAction.targetSystemId;
  const t = MT.missionTargets(G, 'Rebel', 'sabotage');
  const cands = (t.permissive ? Object.keys(G.map.systems) : t.systemIds).filter((sid) => !MT.missionRevealIsPointless(G, 'Rebel', 'sabotage', sid));
  if (!cands.includes(human) || cands.length < 2) continue;
  const baseDist = (G.rebelBaseSystemId && !G.rebelBaseRevealed && !AI.rebelBaseExposed(G)) ? bfs(G, G.rebelBaseSystemId, 3) : null;
  const scored = cands.map((sid) => ({ sid, s: AI.rebelMissionTargetScore(G, 'sabotage', sid, baseDist) })).sort((a, b) => b.s - a.s);
  const top = scored[0].sid, hs = scored.find((x) => x.sid === human).s;
  // Mid-rank for ties, so a flat score earns no credit from candidate order.
  const rank = scored.filter((x) => x.s > hs).length + (scored.filter((x) => x.s === hs).length + 1) / 2;
  const tops = scored.filter((x) => x.s === scored[0].s);
  for (const k of r.turn === 1 ? ['turn 1', 'all'] : ['all']) {
    const b = B[k]; b.n++; b.rr += 1 / rank;
    if (hs === scored[0].s) b.agree += 1 / tops.length;
    b.aiSq += tops.filter((x) => sqWorld(G, x.sid)).length / tops.length; if (sqWorld(G, human)) b.humSq++;
    b.ai[top] = (b.ai[top] ?? 0) + 1; b.hum[human] = (b.hum[human] ?? 0) + 1;
  }
}
for (const [k, b] of Object.entries(B)) {
  const pct = (a) => (100 * a / Math.max(1, b.n)).toFixed(1) + '%';
  console.log(`${k.padEnd(7)} positions ${b.n}  exact-agree ${pct(b.agree)}  MRR ${(b.rr / Math.max(1, b.n)).toFixed(3)}  square: scorer ${pct(b.aiSq)} human ${pct(b.humSq)}`);
  if (process.env.VERBOSE) for (const w of ['ai', 'hum']) console.log(`   ${w}:`, Object.entries(b[w]).sort((x, y) => y[1] - x[1]).slice(0, 8).map((x) => x.join(' ')).join('  '));
}
