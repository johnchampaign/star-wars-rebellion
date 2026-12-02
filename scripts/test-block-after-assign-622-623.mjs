// #622 / #623 — RR p.5 resolves combat damage as: step 3 "Assign Damage"
// ("Players must assign all dice that they are able to assign"), THEN step 4
// "Block Damage" ("for each damage blocked, remove one damage that was
// assigned to one of his units").
//
// We used to pre-slice the first N hits off the roll before the attacker ever
// saw them. Two player-visible bugs fell out of that:
//   #622 — a 4-hit roll against 2 blocks only offered 2 dice for assignment.
//   #623 — Take It Down's 2 bonus hits sit at the head of the hit list, so a
//          single block ate one of them and the card looked like +1 damage.
//
// Run: node scripts/test-block-after-assign-622-623.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const combat = await import('../src/engine/combat.ts');
const loadJson = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = {
  systems: loadJson('systems.json'), adjacency: loadJson('adjacency.json'),
  leaders: loadJson('leaders.json'), actions: loadJson('actions.json'),
  missions: loadJson('missions.json'), objectives: loadJson('objectives.json'),
  tactics: loadJson('tactics.json'), probes: loadJson('probes.json'),
};
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + x}`); ok ? pass++ : fail++; };

/** Build a base-game space combat where the Empire attacks with a big fleet. */
function setup(seed) {
  const G = createGame(data, {
    seed, forcedBaseSystem: 'sullust',
    forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'],
    forcedImperialLoyalty: ['alderaan', 'malastare', 'mygeeto', 'rodia', 'utapau'],
  });
  G.map.systems.felucia.units = [];
  for (let i = 0; i < 4; i++) M.deployUnit(G, 'Empire', 'star-destroyer', 'felucia');
  for (let i = 0; i < 4; i++) M.deployUnit(G, 'Rebel', 'corellian-corvette', 'felucia');
  combat.beginCombat(G, 'Empire', 'mustafar', 'felucia');
  return G;
}

/** Drive combat until the Empire is asked to assign damage. Every other
 *  prompt is answered with the do-nothing option. */
function driveToEmpireAssign(G) {
  for (let i = 0; i < 3000 && G.pendingCombat; i++) {
    const c = G.pendingChoice;
    if (c && c.kind === 'CombatAssignDamage' && c.side === 'Empire') return c;
    if (!c) { combat.runCombat(G); continue; }
    switch (c.kind) {
      case 'CombatAddLeaderPick': combat.resolveCombatAddLeaderPick(G, null); break;
      case 'CombatStartActionCards': combat.resolveCombatStartActionCards(G, []); break;
      case 'SpecialDieSpend': combat.resolveSpecialDieSpend(G, { draws: 0, playCardIds: [] }); break;
      case 'OneInAMillionOffer': combat.resolveOneInAMillionCombat(G, null); break;
      case 'CombatAttackerTactics':
        combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: null, damageBoostCardIds: [] });
        break;
      case 'CombatDefenderTactics':
        combat.resolveCombatDefenderTactics(G, { blockCardIds: [], sacrificeCardIds: [] });
        break;
      case 'RetreatDecision': combat.resolveRetreatDecision(G, null, null); break;
      case 'CombatAssignDamage':
        combat.resolveCombatAssignDamage(G, c.hits.map((_, hi) => (c.targetsByHit[hi] ?? [])[0] ?? null));
        break;
      default: return null;
    }
  }
  return null;
}

/** A combat paused on an Empire assignment of at least `minHits` rolled hits. */
function findAssign(minHits) {
  for (let seed = 1; seed <= 300; seed++) {
    const G = setup(seed);
    if (!G.pendingCombat) continue;
    const c = driveToEmpireAssign(G);
    if (!c) continue;
    const pa = G.pendingCombat.pendingAttack;
    const rolledHits = pa.dice.filter((d) => d.face === 'hit' || d.face === 'direct-hit').length;
    if (rolledHits < minHits) continue;
    return { G, c, pa, rolledHits, seed };
  }
  return null;
}
const damageOn = (G) => new Map(G.map.systems.felucia.units.map((u) => [u.instanceId, u.damage]));
const dealtSince = (G, before) => G.map.systems.felucia.units
  .reduce((acc, u) => acc + Math.max(0, u.damage - (before.get(u.instanceId) ?? 0)), 0);

console.log('\n[ #622 / #864 the attacker assigns every hit BEFORE the defender blocks ]');
{
  const found = findAssign(2);
  check('found an Empire assignment with 2+ hits', !!found, 'none in 300 seeds');
  if (found) {
    const { G, c, pa, rolledHits } = found;
    check('the attacker is offered EVERY hit',
      c.hits.length === rolledHits + pa.bonusDamage,
      `offered=${c.hits.length} rolled=${rolledHits} bonus=${pa.bonusDamage}`);
    check('the attacker is not told about blocks (none have been played yet)',
      !c.blocksApplied, `choice.blocksApplied=${c.blocksApplied}`);

    const before = damageOn(G);
    const assignments = c.hits.map((_, hi) => (c.targetsByHit[hi] ?? [])[0] ?? null);
    const assignable = assignments.filter((a) => a !== null).length;
    const r = combat.resolveCombatAssignDamage(G, assignments);
    check('assignment accepted', r.ok, r.reason);
    const w = G.pendingChoice;
    check('the defender\'s block window opens AFTER the assignment',
      w?.kind === 'CombatDefenderTactics' && w.side === 'Rebel', `pending=${w?.kind}`);
    check('no damage has landed while the block window is open',
      dealtSince(G, before) === 0, `dealt=${dealtSince(G, before)}`);
    const shown = (w?.assigned ?? []).reduce((acc, x) => acc + x.hits, 0);
    check('the window shows where every assigned damage went',
      shown === assignable && w.incomingHits === assignable,
      `shown=${shown} incoming=${w?.incomingHits} assigned=${assignable}`);

    // Play one free block; exactly one assigned damage must come off.
    G.pendingCombat.defenderHand = ['space-defensive-formation'];
    const r2 = combat.resolveCombatDefenderTactics(G, {
      blockCardIds: ['space-defensive-formation'], sacrificeCardIds: [],
    });
    check('block accepted', r2.ok, r2.reason);
    check('exactly 1 of the assigned damage was removed',
      dealtSince(G, before) === assignable - 1, `dealt=${dealtSince(G, before)} assigned=${assignable}`);
  }
}

console.log('\n[ #864 the defender chooses WHICH assigned damage a block removes ]');
{
  // Split 2 hits over two Corvettes, then block the damage on the SECOND one.
  // The automatic pick is deterministic, so run it both ways: whichever unit
  // the defender names must be the one that is spared.
  const run = (pickIdx) => {
    const found = findAssign(2);
    if (!found) return null;
    const { G, c } = found;
    const targets = [...new Set(c.targetsByHit.flat())].slice(0, 2);
    if (targets.length < 2) return null;
    let n = 0;
    const assignments = c.hits.map((_, hi) => {
      if (n >= 2) return null;
      const t = targets[n];
      if (!c.targetsByHit[hi].includes(t)) return null;
      n++; return t;
    });
    if (n < 2) return null;
    const before = damageOn(G);
    combat.resolveCombatAssignDamage(G, assignments);
    if (G.pendingChoice?.kind !== 'CombatDefenderTactics') return null;
    G.pendingCombat.defenderHand = ['space-defensive-formation'];
    const r = combat.resolveCombatDefenderTactics(G, {
      blockCardIds: ['space-defensive-formation'], sacrificeCardIds: [],
      removals: { [targets[pickIdx]]: 1 },
    });
    const dmg = (id) => (G.map.systems.felucia.units.find((u) => u.instanceId === id)?.damage ?? 0) - (before.get(id) ?? 0);
    return { ok: r.ok, spared: dmg(targets[pickIdx]), other: dmg(targets[1 - pickIdx]) };
  };
  for (const pickIdx of [0, 1]) {
    const res = run(pickIdx);
    check(`set up a 2-target split (defender spares target ${pickIdx + 1})`, !!res && res.ok);
    if (res) {
      check(`  the named unit took no damage, the other took its hit`,
        res.spared === 0 && res.other === 1, `spared=${res.spared} other=${res.other}`);
    }
  }

  // A removal the defender has no block for, or on a unit nothing was assigned
  // to, cancels nothing.
  const found = findAssign(2);
  if (found) {
    const { G, c } = found;
    const before = damageOn(G);
    const assignments = c.hits.map((_, hi) => (c.targetsByHit[hi] ?? [])[0] ?? null);
    const assignable = assignments.filter((a) => a !== null).length;
    combat.resolveCombatAssignDamage(G, assignments);
    const r = combat.resolveCombatDefenderTactics(G, {
      blockCardIds: [], sacrificeCardIds: [], removals: { [assignments.find((a) => a)]: 5, bogus: 3 },
    });
    check('removals without a block card cancel nothing',
      r.ok && dealtSince(G, before) === assignable, `dealt=${dealtSince(G, before)} assigned=${assignable}`);
  }
}

console.log('\n[ #623 Take It Down still lands 2 damage when the defender blocks 1 ]');
{
  // Drive a combat to the assignment step with no blocks, then hand-build the
  // pending attack the way #623 saw it (and the way a game saved before #864,
  // with its block already played up front, still resumes): one blank die, Take It Down (+2) and
  // Critical Hit (+1) as bonus damage, and 1 block from the defender.
  let G = null, c = null;
  for (let seed = 1; seed <= 300 && !c; seed++) {
    G = setup(seed);
    c = driveToEmpireAssign(G);
  }
  check('reached an Empire damage assignment', !!c);
  if (c) {
    const ss = G.map.systems.felucia;
    // Needs 4+ health so "3 assigned, 1 blocked → 2 landed" is distinguishable
    // from "2 landed then the unit died and the 3rd hit was skipped".
    M.deployUnit(G, 'Rebel', 'mon-cala-cruiser', 'felucia');
    const target = ss.units.filter((u) => u.side === 'Rebel').slice(-1)[0];
    target.damage = 0;
    const hp = G.catalog.unitTypes[target.typeId].health.value;
    check('target survives 3 damage so the block is observable', hp > 3, `hp=${hp}`);

    const pa = G.pendingCombat.pendingAttack;
    pa.bonusDamage = 3;
    pa.bonusDamageSources = [
      { source: 'ground-take-it-down', amount: 2 },
      { source: 'ground-critical-hit', amount: 1 },
    ];
    const hits = [
      { color: null, face: 'direct-hit', source: 'ground-take-it-down' },
      { color: null, face: 'direct-hit', source: 'ground-take-it-down' },
      { color: null, face: 'direct-hit', source: 'ground-critical-hit' },
    ];
    pa.pendingAssignment = { blocksApplied: 1, applicableHits: hits };
    G.pendingChoice = {
      kind: 'CombatAssignDamage', side: 'Empire', theater: pa.theater,
      systemId: 'felucia', hits,
      targetsByHit: hits.map(() => [target.instanceId]),
      blocksApplied: 1,
    };
    const r = combat.resolveCombatAssignDamage(G, [
      target.instanceId, target.instanceId, target.instanceId,
    ]);
    check('assignment accepted (Take It Down same-target rule satisfied)', r.ok, r.reason);
    // 3 damage assigned, 1 blocked → 2 lands. Under the old slice-first code
    // the block ate a Take It Down hit BEFORE assignment and only 2 hits were
    // ever offered, so the card read as +1.
    check('2 of the 3 assigned damage landed (Take It Down kept both points)',
      target.damage === 2, `damage=${target.damage}`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
