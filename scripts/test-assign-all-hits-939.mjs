// #939 — "if you roll a number of hits in excess of the HP of any given unit, the
// extra dice are unassigned. This can really bite you … if you leave dice
// unassigned that later get blocked." RR p.5 step 3: "Players must assign all
// dice that they are able to assign"; "A unit can be assigned more damage than it
// has health remaining." Blocks come afterwards, so a spare hit is what stops one
// block saving the unit.
// Run: node scripts/test-assign-all-hits-939.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const combat = await import('../src/engine/combat.ts');
const { stepOnce, seedAI } = await import('../src/play/randomAI.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));

const base = createGame(data, { seed: 3 });
/** A prompt in felucia against `types`, with `hits`. */
function prompt(types, hits) {
  const G = createGame(data, { seed: 3 });
  G.map.systems.felucia.units = [];
  for (const t of types) M.deployUnit(G, 'Empire', t, 'felucia');
  const units = G.map.systems.felucia.units;
  const color = (u) => G.catalog.unitTypes[u.typeId].health.color;
  const choice = { kind: 'CombatAssignDamage', side: 'Rebel', theater: 'space', systemId: 'felucia', hits, blocksApplied: 0,
    targetsByHit: hits.map((h) => units.filter((u) => h.face === 'direct-hit' || color(u) === h.color).map((u) => u.instanceId)) };
  return { G, choice, units, fill: (a = hits.map(() => null)) => combat.completeAssignments(G, choice, a) };
}
const black = { color: 'black', face: 'hit' }, red = { color: 'red', face: 'hit' }, any = (source) => ({ color: null, face: 'direct-hit', source });
const count = (a, id) => a.filter((x) => x === id).length;

console.log('[ where hits go ]');
{
  const p = prompt(['tie-fighter'], [black, black, black]);
  check('three hits on one TIE Fighter all go on it', count(p.fill(), p.units[0].instanceId) === 3, JSON.stringify(p.fill()));
  const q = prompt(['tie-fighter', 'tie-fighter'], [black, black, black, black]);
  check('four hits on two TIE Fighters go two each', q.units.every((u) => count(q.fill(), u.instanceId) === 2), JSON.stringify(q.fill()));
  const r = prompt(['tie-fighter'], [red, black]);
  check('a red hit with no red-health ship stays off', r.fill()[0] === null && r.fill()[1] !== null, JSON.stringify(r.fill()));
  const s = prompt(['tie-fighter', 'tie-fighter'], [black, black, black]);
  const chosen = [s.units[1].instanceId, s.units[1].instanceId, null];
  check("the player's own picks are left alone", s.fill(chosen).slice(0, 2).join() === chosen.slice(0, 2).join());
  check('an open die goes to a unit that can still use it before a spare', s.fill(chosen)[2] === s.units[0].instanceId);
}
{
  const star = 'star-destroyer';
  const hp = base.catalog.unitTypes[star].health.value;
  const p = prompt([star, 'tie-fighter'], Array.from({ length: hp + 2 }, () => any()));
  const f = p.fill();
  check('with one spare, the more valuable ship gets it', count(f, p.units[0].instanceId) === hp + 1 && count(f, p.units[1].instanceId) === 1, JSON.stringify(f));
}
{
  const p = prompt(['tie-fighter', 'tie-fighter'], [any('space-take-it-down'), any('space-take-it-down')]);
  check('Take It Down keeps both hits on one unit', new Set(p.fill()).size === 1 && !p.fill().includes(null), JSON.stringify(p.fill()));
  const q = prompt(['tie-fighter'], [any('space-onslaught'), any('space-onslaught')]);
  check('Onslaught never doubles up, even with a hit left over', q.fill().filter((x) => x !== null).length === 1, JSON.stringify(q.fill()));
}

console.log('[ in a battle ]');
{
  // Eight X-wings against TIE Fighters, until the Rebel has more hits than needed.
  const drive = (G) => {
    for (let i = 0; i < 2000 && G.pendingCombat; i++) {
      const c = G.pendingChoice;
      if (c?.kind === 'CombatAssignDamage' && c.side === 'Rebel') return c;
      if (!c) { combat.runCombat(G); continue; }
      if (c.kind === 'CombatAddLeaderPick') combat.resolveCombatAddLeaderPick(G, null);
      else if (c.kind === 'CombatStartActionCards') combat.resolveCombatStartActionCards(G, []);
      else if (c.kind === 'SpecialDieSpend') combat.resolveSpecialDieSpend(G, { draws: 0, playCardIds: [] });
      else if (c.kind === 'CombatAttackerTactics') combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: null, damageBoostCardIds: [] });
      else if (c.kind === 'CombatDefenderTactics') combat.resolveCombatDefenderTactics(G, { blockCardIds: [], sacrificeCardIds: [] });
      else return null;
    }
    return null;
  };
  let done = null;
  for (let seed = 1; seed <= 200 && !done; seed++) {
    const G = createGame(data, { seed, forcedBaseSystem: 'sullust' });
    G.map.systems.felucia.units = [];
    for (let i = 0; i < 8; i++) M.deployUnit(G, 'Rebel', 'x-wing', 'felucia');
    for (let i = 0; i < 2; i++) M.deployUnit(G, 'Empire', 'tie-fighter', 'felucia');
    combat.beginCombat(G, 'Rebel', 'naboo', 'felucia');
    const c = drive(G);
    if (c && c.targetsByHit.filter((t) => t.length).length >= 4) done = { G, c };
  }
  check('found a roll with spare hits', !!done);
  if (done) {
    const { G, c } = done;
    const ties = G.map.systems.felucia.units.filter((u) => u.typeId === 'tie-fighter').map((u) => u.instanceId);
    // What the old screen sent: one hit each, the rest left open.
    let n = 0;
    const old = c.hits.map((_, i) => (n < 2 && c.targetsByHit[i].includes(ties[n]) ? ties[n++] : null));
    const r = combat.resolveCombatAssignDamage(G, old);
    const w = G.pendingChoice;
    check('an answer that leaves spares off is accepted and completed', r.ok && w?.kind === 'CombatDefenderTactics'
      && w.incomingHits === c.targetsByHit.filter((t) => t.length).length, `${r.reason} ${w?.kind} ${w?.incomingHits}`);
    G.pendingCombat.defenderHand = ['space-defensive-formation'];
    combat.resolveCombatDefenderTactics(G, { blockCardIds: ['space-defensive-formation'], sacrificeCardIds: [] });
    const dead = ties.filter((id) => { const u = G.map.systems.felucia.units.find((x) => x.instanceId === id); return !u || u.damage >= 1; });
    check('one block no longer saves a TIE Fighter', dead.length === 2, String(dead.length));
  }
}
{
  // Whole AI games: whenever the block window opens, nothing assignable was left off.
  let windows = 0, short = 0;
  for (const seed of [4, 5, 6]) {
    seedAI(seed);
    const G = createGame(data, { seed });
    let want = null;
    for (let i = 0; i < 1500 && !G.isGameOver; i++) {
      const c = G.pendingChoice;
      want = c?.kind === 'CombatAssignDamage' && !c.hits.some((h) => h.source) ? c.targetsByHit.filter((t) => t.length).length : null;
      if (!stepOnce(G, G.currentPlayer) && !stepOnce(G, 'Rebel') && !stepOnce(G, 'Empire')) break;
      if (want !== null && G.pendingChoice?.kind === 'CombatDefenderTactics') { windows++; if (G.pendingChoice.incomingHits !== want) short++; }
    }
  }
  check('the computer assigns every hit too', windows > 5 && short === 0, `${windows} windows, ${short} short`);
}

console.log('[ the screen ]');
{
  const ui = readFileSync(join(ROOT, 'src/play/CombatBoardLive.tsx'), 'utf8');
  check('it no longer offers to skip hits', !ui.includes('skip unassigned'));
  // Online, `combat` is a stand-in that sends moves; the pure helper must work
  // on the page itself.
  check('the screen works out the spares with the real rules', /[^_]combat\.completeAssignments/.test(ui) === false && ui.includes('_combat.completeAssignments'));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
