// Instrument for #856 / #868 ("the imps always move their troops to the middle
// of the board ... why not take the rebel planets on the outer parts"): where
// do Empire units sit, human vs AI, and how often does the Empire hold the
// outer production worlds? Centrality = a system's mean jump distance to every
// other system (Malastare/Kashyyyk ~2.2 = the middle; Endor/Dantooine ~4.2).
// Reads the play-log archive only. Confound: AI Empires face human Rebels.
// Usage: node scripts/measure-empire-reach.mjs [logsDir] [--since=2026-09-01]
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--')) ?? join(ROOT, 'logs');
const since = (args.find((a) => a.startsWith('--since=')) ?? '').slice(8);
const sysRaw = JSON.parse(readFileSync(join(ROOT, 'assets/systems.json'), 'utf8'));
const systems = Array.isArray(sysRaw) ? sysRaw : (sysRaw.systems ?? Object.values(sysRaw));
const adj = JSON.parse(readFileSync(join(ROOT, 'assets/adjacency.json'), 'utf8')).neighbors;
const cent = {};
for (const s of systems) {
  const d = { [s.id]: 0 }; const q = [s.id];
  while (q.length) { const u = q.shift(); for (const v of adj[u] ?? []) if (d[v] === undefined) { d[v] = d[u] + 1; q.push(v); } }
  const vals = Object.values(d); cent[s.id] = vals.reduce((a, b) => a + b, 0) / (vals.length - 1);
}
const OUTER_PROD = ['utapau', 'mon-calamari', 'geonosis', 'mygeeto'];
const MIDDLE = ['malastare', 'kashyyyk', 'cato-neimoidia', 'toydaria', 'sullust', 'alderaan', 'mandalore'];
const STRUCT = new Set(['shield-bunker', 'shield-generator', 'ion-cannon', 'golan-arms-turret', 'death-star-under-construction']);
const games = new Map();
for (const f of readdirSync(dir)) {
  if (!f.endsWith('.json')) continue;
  let d; try { d = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
  if (!d?.timeline?.length || !['Empire', 'Rebel'].includes(d.meta?.humanSide)) continue;
  const prev = games.get(d.gameId);
  if (!prev || d.timeline.length > prev.timeline.length) games.set(d.gameId, d);
}
const arms = { human: {}, AI: {} }; const nGames = { human: 0, AI: 0 };
for (const d of games.values()) {
  const human = d.meta.humanSide === 'Empire';
  if (!human && since && (d.meta.encodedAt ?? '') < since) continue;
  const arm = arms[human ? 'human' : 'AI']; nGames[human ? 'human' : 'AI']++;
  for (const t of d.timeline) {
    const s = t.snapshot; if (!s?.map || t.turn < 2 || t.turn > 8 || s.rebelBaseRevealed) continue;
    const b = (arm[t.turn] ??= { n: 0, cent: 0, units: 0, mid: 0, outerUnits: 0, outerHeld: 0, outerPresent: 0 });
    b.n++;
    let cs = 0, n = 0, mid = 0, outer = 0, held = 0, present = 0;
    for (const [sid, ss] of Object.entries(s.map.systems)) {
      const k = ss.units.filter((u) => u.side === 'Empire' && !STRUCT.has(u.typeId)).length;
      cs += k * (cent[sid] ?? 3); n += k;
      if (MIDDLE.includes(sid)) mid += k;
      if (OUTER_PROD.includes(sid)) {
        outer += k; if (k > 0) present++;
        if (ss.loyalty === 'imperial' || ss.subjugated) held++;
      }
    }
    if (n) { b.cent += cs / n; b.mid += mid / n; b.outerUnits += outer / n; }
    b.outerHeld += held; b.outerPresent += present;
  }
}
for (const [name, arm] of Object.entries(arms)) {
  console.log(`\n== ${name} Empire (${nGames[name]} games${name === 'AI' && since ? ', since ' + since : ''}), base hidden`);
  console.log('turn  snaps  mean-centrality  share-in-middle-7  share-on-outer-4  outer-4-held  outer-4-occupied');
  for (const [t, b] of Object.entries(arm)) {
    console.log(`${t.padStart(4)}  ${String(b.n).padStart(5)}  ${(b.cent / b.n).toFixed(2).padStart(15)}  ${(100 * b.mid / b.n).toFixed(1).padStart(16)}%  ${(100 * b.outerUnits / b.n).toFixed(1).padStart(15)}%  ${(b.outerHeld / b.n).toFixed(2).padStart(12)}  ${(b.outerPresent / b.n).toFixed(2).padStart(16)}`);
  }
}
