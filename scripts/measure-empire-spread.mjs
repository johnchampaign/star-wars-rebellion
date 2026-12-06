// Instrument for the "one big stack" reports (#870, #868, #855, #856, #763):
// how spread out are Empire forces, human vs AI, and how many units does a
// non-combat Empire activation bring? Reads the play-log archive only (no
// engine). Confound: AI Empires face human Rebels, human Empires face the AI
// Rebel. Usage:
//   node scripts/measure-empire-spread.mjs [logsDir] [--since=2026-11-21]
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--')) ?? 'logs';
const since = (args.find((a) => a.startsWith('--since=')) ?? '').slice(8);
const STRUCT = new Set(['shield-bunker', 'shield-generator', 'ion-cannon', 'golan-arms-turret', 'death-star-under-construction']);
const mobile = (u) => !STRUCT.has(u.typeId);

const games = new Map();
for (const f of readdirSync(dir)) {
  if (!f.endsWith('.json')) continue;
  let d; try { d = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { continue; }
  if (!d?.timeline?.length || !d.meta?.humanSide) continue;
  if (d.meta.expansion?.cinematicCombat === undefined && false) continue;
  const at = d.meta.encodedAt ?? '';
  const prev = games.get(d.gameId);
  if (!prev || d.timeline.length > prev.timeline.length) games.set(d.gameId, d);
}
const arms = { human: newArm(), AI: newArm() };
function newArm() { return { games: 0, snaps: {}, acts: { n: 0, units: 0, big: 0, hist: {} }, fight: { n: 0, units: 0 } }; }
for (const d of games.values()) {
  const humanEmpire = d.meta.humanSide === 'Empire';
  const online = d.meta.source && /online/.test(d.meta.source);
  if (!humanEmpire && since && (d.meta.encodedAt ?? '') < since) continue;
  if (d.meta.humanSide !== 'Empire' && d.meta.humanSide !== 'Rebel') continue;
  const arm = arms[humanEmpire ? 'human' : 'AI'];
  arm.games++;
  for (const t of d.timeline) {
    const s = t.snapshot; if (!s?.map) continue;
    if (t.turn < 2 || t.turn > 8) continue;
    const revealed = !!s.rebelBaseRevealed;
    // Snapshot: spread of Empire mobile units.
    let total = 0, top = 0, occ = 0, held = 0;
    for (const [sid, ss] of Object.entries(s.map.systems)) {
      const n = ss.units.filter((u) => u.side === 'Empire' && mobile(u)).length;
      if (n > 0) occ++;
      total += n; top = Math.max(top, n);
      if (ss.loyalty === 'imperial' || ss.subjugated) held++;
    }
    if (!revealed && total > 0) {
      const b = (arm.snaps[t.turn] ??= { n: 0, occ: 0, topShare: 0, held: 0, total: 0 });
      b.n++; b.occ += occ; b.topShare += top / total; b.held += held; b.total += total;
    }
    // Activations this turn (base still hidden at turn start).
    if (revealed) continue;
    const ev = t.events ?? [];
    for (let i = 0; i < ev.length; i++) {
      const e = ev[i];
      if (e.kind !== 'activate-system' || e.side !== 'Empire') continue;
      const units = e.payload?.unitsMoved ?? 0;
      if (!units) continue;
      const tgt = e.payload?.targetSystemId;
      const fight = ev.slice(i + 1, i + 3).some((x) => x.kind === 'combat-begin' && x.payload?.systemId === tgt);
      if (fight) { arm.fight.n++; arm.fight.units += units; continue; }
      arm.acts.n++; arm.acts.units += units; if (units >= 8) arm.acts.big++;
      const k = units >= 12 ? '12+' : units >= 8 ? '8-11' : units >= 4 ? '4-7' : '1-3';
      arm.acts.hist[k] = (arm.acts.hist[k] ?? 0) + 1;
    }
  }
}
const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '-';
for (const [name, a] of Object.entries(arms)) {
  console.log(`\n== ${name} Empire: ${a.games} games${name === 'AI' && since ? ` (since ${since})` : ''}`);
  console.log('turn  snaps  systems-with-units  largest-stack-share  mobile-units  held-systems');
  for (const [turn, b] of Object.entries(a.snaps)) {
    console.log(`${turn.padStart(4)}  ${String(b.n).padStart(5)}  ${(b.occ / b.n).toFixed(2).padStart(18)}  ${(100 * b.topShare / b.n).toFixed(1).padStart(18)}%  ${(b.total / b.n).toFixed(1).padStart(12)}  ${(b.held / b.n).toFixed(1).padStart(12)}`);
  }
  console.log(`non-combat activations (base hidden): ${a.acts.n}, mean units ${(a.acts.units / a.acts.n).toFixed(2)}, 8+ units ${pct(a.acts.big, a.acts.n)}`);
  console.log('  size histogram', JSON.stringify(Object.fromEntries(['1-3', '4-7', '8-11', '12+'].map((k) => [k, pct(a.acts.hist[k] ?? 0, a.acts.n)]))));
  console.log(`attack activations: ${a.fight.n}, mean units ${(a.fight.units / (a.fight.n || 1)).toFixed(2)}`);
}
