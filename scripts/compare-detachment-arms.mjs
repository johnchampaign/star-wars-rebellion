// Compare two tournament output dirs (paired by game file name) for the
// SWR_DETACHMENT screen: Empire wins, flips, rounds, passes, base found,
// non-combat activation size, and per-round spread. Usage:
//   node scripts/compare-detachment-arms.mjs <offDir> <onDir>
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const [offDir, onDir] = process.argv.slice(2);
const load = (dir) => new Map(readdirSync(dir).filter((f) => /^game-\d+\.json$/.test(f))
  .map((f) => [f, JSON.parse(readFileSync(join(dir, f), 'utf8'))]));
const A = load(offDir), B = load(onDir);
const names = [...A.keys()].filter((k) => B.has(k)).sort();
function summarize(g) {
  let n = 0, units = 0, big = 0, fights = 0;
  const log = g.log ?? [];
  for (let i = 0; i < log.length; i++) {
    const e = log[i];
    if (e.kind !== 'activate-system' || e.side !== 'Empire' || !e.payload?.unitsMoved) continue;
    const tgt = e.payload.targetSystemId;
    if (log.slice(i + 1, i + 3).some((x) => x.kind === 'combat-begin' && x.payload?.systemId === tgt)) { fights++; continue; }
    const revealedBefore = log.slice(0, i).some((x) => x.kind === 'reveal-base');
    if (revealedBefore) continue;
    n++; units += e.payload.unitsMoved; if (e.payload.unitsMoved >= 8) big++;
  }
  return { n, units, big, fights };
}
const agg = (games) => {
  const r = { games: 0, emp: 0, rounds: 0, passes: 0, found: 0, foundTurn: 0, subj: 0, acts: 0, units: 0, big: 0, fights: 0, spread: {} };
  for (const g of games) {
    r.games++; if (g.result === 'Empire') r.emp++;
    r.rounds += g.rounds;
    const log = g.log ?? [];
    r.passes += log.filter((e) => e.kind === 'pass' && e.side === 'Empire').length;
    r.subj += log.filter((e) => e.kind === 'subjugated').length;
    const rb = log.find((e) => e.kind === 'reveal-base');
    if (rb) { r.found++; r.foundTurn += rb.turn; }
    const s = summarize(g); r.acts += s.n; r.units += s.units; r.big += s.big; r.fights += s.fights;
    for (const sp of g.spread ?? []) {
      if (sp.round < 2 || sp.round > 8) continue;
      const b = (r.spread[sp.round] ??= { n: 0, occ: 0, top: 0, held: 0, outer: 0, mid: 0 });
      b.n++; b.occ += sp.occ; b.top += sp.topShare; b.held += sp.held; b.outer += sp.outerHeld ?? 0; b.mid += sp.middleShare ?? 0;
    }
  }
  return r;
};
const ra = agg(names.map((k) => A.get(k))), rb = agg(names.map((k) => B.get(k)));
let toOn = 0, toOff = 0, diff = 0;
for (const k of names) {
  const a = A.get(k), b = B.get(k);
  if (a.result !== b.result) { if (b.result === 'Empire') toOn++; else if (a.result === 'Empire') toOff++; }
  if (a.result !== b.result || a.rounds !== b.rounds || a.steps !== b.steps) diff++;
}
const f = (x, d = 2) => x.toFixed(d);
console.log(`paired games: ${names.length}, differ: ${diff}, flips to Empire with lever: ${toOn}, flips away: ${toOff}`);
console.log('metric                     off        on');
const row = (label, x, y) => console.log(label.padEnd(26), String(x).padStart(8), String(y).padStart(9));
row('Empire wins', `${ra.emp}`, `${rb.emp}`);
row('mean rounds', f(ra.rounds / ra.games), f(rb.rounds / rb.games));
row('Empire passes / game', f(ra.passes / ra.games), f(rb.passes / rb.games));
row('base found', `${ra.found}`, `${rb.found}`);
row('base found turn (mean)', f(ra.foundTurn / (ra.found || 1)), f(rb.foundTurn / (rb.found || 1)));
row('subjugations / game', f(ra.subj / ra.games), f(rb.subj / rb.games));
row('non-combat moves / game', f(ra.acts / ra.games), f(rb.acts / rb.games));
row('units per non-combat move', f(ra.units / (ra.acts || 1)), f(rb.units / (rb.acts || 1)));
row('moves of 8+ units', `${f(100 * ra.big / (ra.acts || 1), 1)}%`, `${f(100 * rb.big / (rb.acts || 1), 1)}%`);
row('attacks / game', f(ra.fights / ra.games), f(rb.fights / rb.games));
console.log('round  occ(off/on)     largest-share(off/on)   held(off/on)  outer4-held(off/on)  middle-share(off/on)');
for (const t of Object.keys(ra.spread)) {
  const a = ra.spread[t], b = rb.spread[t]; if (!b) continue;
  console.log(`${t.padStart(5)}  ${f(a.occ / a.n, 1)}/${f(b.occ / b.n, 1)}`.padEnd(22) + `${f(100 * a.top / a.n, 1)}%/${f(100 * b.top / b.n, 1)}%`.padEnd(24) + `${f(a.held / a.n, 1)}/${f(b.held / b.n, 1)}`.padEnd(14) + `${f(a.outer / a.n, 2)}/${f(b.outer / b.n, 2)}`.padEnd(21) + `${f(100 * a.mid / a.n, 1)}%/${f(100 * b.mid / b.n, 1)}%`);
}
