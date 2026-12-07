// #856/#868 instrument, opponent-free: on the exact boards where a HUMAN Empire
// made its first Command move of a round (reports/human-decisions.jsonl), where
// did the human activate, and where does the current AI activate? Compares
// target centrality (mean jump distance to all systems; ~2.2 = the middle) and
// how often each goes to the outer production worlds.
// Usage: node scripts/eval-empire-reach-positions.mjs [--corpus file] [--limit N]
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const corpus = opt('--corpus', join(ROOT, '..', 'Star Wars Rebellion', 'reports', 'human-decisions.jsonl'));
const limit = Number(opt('--limit', 1e9));
(await import('tsx/esm/api')).register();
const setup = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const AI = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const cat = setup.buildCatalog(data);
const cent = {};
for (const sid of Object.keys(cat.systems)) {
  const d = { [sid]: 0 }; const q = [sid];
  while (q.length) { const u = q.shift(); for (const v of cat.adjacency[u] ?? []) if (d[v] === undefined) { d[v] = d[u] + 1; q.push(v); } }
  const vals = Object.values(d); cent[sid] = vals.reduce((a, b) => a + b, 0) / (vals.length - 1);
}
const OUTER = new Set(['utapau', 'mon-calamari', 'geonosis', 'mygeeto']);
const MIDDLE = new Set(['malastare', 'kashyyyk', 'cato-neimoidia', 'toydaria', 'sullust', 'alderaan', 'mandalore']);
const tally = () => ({ n: 0, cent: 0, outer: 0, middle: 0, byTurn: {} });
const H = tally(), A = tally();
let rows = 0, used = 0, aiPass = 0, aiMission = 0, both = 0, agree = 0;
let humanOuterAiRank = [];
const add = (t, sid, turn) => {
  t.n++; t.cent += cent[sid] ?? 3; if (OUTER.has(sid)) t.outer++; if (MIDDLE.has(sid)) t.middle++;
  const b = (t.byTurn[turn] ??= { n: 0, outer: 0, middle: 0 }); b.n++; if (OUTER.has(sid)) b.outer++; if (MIDDLE.has(sid)) b.middle++;
};
for (const line of readFileSync(corpus, 'utf8').split('\n')) {
  if (!line) continue;
  if (rows++ >= limit) break;
  const s = JSON.parse(line);
  if (s.humanSide !== 'Empire' || s.quality !== 'exact' || s.humanAction?.kind !== 'activate-system') continue;
  let G; try { G = codec.decode(s.state, cat); } catch { continue; }
  if (G.rebelBaseRevealed) continue;
  used++;
  add(H, s.humanAction.targetSystemId, s.turn);
  let acts; try { acts = AI.bestCommandAction(G, 'Empire'); } catch { continue; }
  const top = acts[0];
  if (!top || top.kind === 'pass') { aiPass++; continue; }
  const activ = acts.filter((a) => a.kind === 'activate');
  if (top.kind !== 'activate') aiMission++;
  const aiAct = activ[0];
  if (!aiAct) continue;
  both++;
  add(A, aiAct.targetSystemId, s.turn);
  if (aiAct.targetSystemId === s.humanAction.targetSystemId) agree++;
  if (OUTER.has(s.humanAction.targetSystemId)) {
    const distinct = [...new Map(activ.map((a) => [a.targetSystemId, a.score])).entries()];
    const r = distinct.findIndex(([sid]) => sid === s.humanAction.targetSystemId);
    if (process.env.REACH_GAP) console.log('  gap', s.humanAction.targetSystemId, 'r' + s.turn, 'rank', r, 'score', r >= 0 ? distinct[r][1] : 'n/a', 'top', distinct.slice(0, 3).map(([sid, sc]) => sid + ':' + sc).join(' '));
    humanOuterAiRank.push(r);
    if (process.env.REACH_DUMP) console.log('  outer miss/rank', s.gameId, 'r' + s.turn, s.humanAction.targetSystemId, 'rank', r, 'AI top', activ.slice(0, 3).map((a) => a.targetSystemId + ':' + a.score).join(' '));
  }
}
const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '-';
console.log(`human-Empire first activations, base hidden: ${used}; AI top = pass ${aiPass}, mission ${aiMission}; AI best activation compared on ${both}`);
for (const [name, t] of [['human', H], ['AI best activation', A]]) {
  console.log(`${name.padEnd(20)} mean target centrality ${(t.cent / t.n).toFixed(2)}  outer-4 ${pct(t.outer, t.n)}  middle-7 ${pct(t.middle, t.n)}`);
}
console.log(`AI best activation = human's target: ${pct(agree, both)}`);
console.log('by round (human outer / AI outer ; human middle / AI middle):');
for (const turn of Object.keys(H.byTurn)) {
  const h = H.byTurn[turn], a = A.byTurn[turn] ?? { n: 0, outer: 0, middle: 0 };
  console.log(`  r${turn}: n=${h.n}/${a.n}  outer ${pct(h.outer, h.n)} / ${pct(a.outer, a.n)}   middle ${pct(h.middle, h.n)} / ${pct(a.middle, a.n)}`);
}
const r = humanOuterAiRank;
// With SWR_CAND_K large, every positive-scoring system is listed, so "not
// offered" means it scored <= 0.
console.log(`when the human went to an outer world (${r.length}): AI ranked it #1 ${r.filter((x) => x === 0).length}, top-3 ${r.filter((x) => x >= 0 && x < 3).length}, not offered ${r.filter((x) => x < 0).length}`);
