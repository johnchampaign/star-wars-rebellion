// #863 — It's a Trap must also bar the opponent's space tactic cards in
// BASE-GAME combat (the #272 fix only covered the cinematic deck, so a trapped
// Empire could still play Critical Hit in round 1).
// Run: node scripts/test-its-a-trap-base-863.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const { register } = await import('tsx/esm/api');
register();

const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const combat = await import('../src/engine/combat.ts');
const AI = await import('../src/play/randomAI.ts');

function loadJson(p) { return JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8')); }
const data = {
  systems: loadJson('systems.json'), adjacency: loadJson('adjacency.json'),
  leaders: loadJson('leaders.json'), actions: loadJson('actions.json'),
  missions: loadJson('missions.json'), objectives: loadJson('objectives.json'),
  tactics: loadJson('tactics.json'), probes: loadJson('probes.json'),
};

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { console.log(`  ✓ ${name}`); pass++; }
  else { console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); fail++; }
};

const SPACE_HAND = ['space-critical-hit', 'space-defensive-formation', 'space-critical-hit'];

/** Rebel (with Ackbar) attacks an Empire fleet; optionally plays It's a Trap.
 *  Stops at the first window of `kind` owned by `side`. */
function driveTo(seed, trap, kind, side) {
  const G = createGame(data, {
    seed, forcedBaseSystem: 'sullust',
    forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'],
    forcedImperialLoyalty: ['alderaan', 'malastare', 'mygeeto', 'rodia', 'utapau'],
  });
  for (let i = 0; i < 4; i++) M.deployUnit(G, 'Empire', 'star-destroyer', 'felucia');
  for (let i = 0; i < 4; i++) M.deployUnit(G, 'Rebel', 'mon-cala-cruiser', 'felucia');
  G.rebel.actionHand = trap ? ['its-a-trap'] : [];
  G.empire.actionHand = [];
  M.placeLeader(G, 'Rebel', 'admiral-ackbar', 'felucia');
  combat.beginCombat(G, 'Rebel', 'kashyyyk', 'felucia');
  combat.runCombat(G);
  let guard = 0, handsSet = false;
  while (G.pendingCombat && G.pendingChoice && guard++ < 200) {
    const pc = G.pendingChoice;
    const c = G.pendingCombat;
    if (pc.kind === 'CombatStartActionCards') {
      combat.resolveCombatStartActionCards(G,
        pc.side === 'Rebel' && pc.playable.includes('its-a-trap') ? ['its-a-trap'] : []);
      continue;
    }
    if (pc.kind === 'CombatAddLeaderPick') { combat.resolveCombatAddLeaderPick(G, null); continue; }
    // Hands are dealt before round 1; pin the Empire (defender) hand once.
    if (!handsSet && c.step === 'Round') { c.defenderHand = [...SPACE_HAND]; handsSet = true; }
    if (pc.kind === kind && pc.side === side) return G;
    if (pc.kind === 'SpecialDieSpend') { combat.resolveSpecialDieSpend(G, { draws: 0, playCardIds: [] }); continue; }
    if (pc.kind === 'CombatAttackerTactics') { combat.resolveCombatAttackerTactics(G, {}); continue; }
    if (pc.kind === 'CombatDefenderTactics') { combat.resolveCombatDefenderTactics(G, { blockCardIds: [], sacrificeCardIds: [] }); continue; }
    if (!AI.stepOnce(G, pc.side)) break;
  }
  return null;
}

function findSeed(trap, kind, side) {
  for (let seed = 900; seed < 960; seed++) {
    const G = driveTo(seed, trap, kind, side);
    if (G && G.pendingCombat.round === 1 && G.pendingChoice.theater === 'space') return G;
  }
  return null;
}

console.log('\n[ #863 trapped Empire DEFENDING in space, round 1 ]');
{
  const G = findSeed(true, 'CombatDefenderTactics', 'Empire');
  check('reached the Empire block window', !!G);
  if (G) {
    const c = G.pendingCombat, pc = G.pendingChoice;
    check('lock recorded', c.flags?.noSpaceTacticsRound1Side === 'Empire');
    check('window offers no cards', pc.hand.length === 0, JSON.stringify(pc.hand));
    check('window says why', pc.tacticsLocked === 'its-a-trap');
    const before = c.defenderHand.length;
    const r = combat.resolveCombatDefenderTactics(G, { blockCardIds: ['space-defensive-formation'], sacrificeCardIds: [] });
    check('resolve ok', r.ok, r.reason);
    check('Defensive Formation NOT played (still in hand)',
      G.pendingCombat ? G.pendingCombat.defenderHand.filter((x) => x === 'space-defensive-formation').length === 1 : false,
      `hand ${before} → ${G.pendingCombat?.defenderHand.length}`);
  }
}

console.log('\n[ #863 trapped Empire ATTACKING in space, round 1 ]');
{
  const G = findSeed(true, 'CombatAttackerTactics', 'Empire');
  check('reached the Empire attack-tactics window', !!G);
  if (G) {
    const pc = G.pendingChoice;
    check('window offers no cards', pc.hand.length === 0, JSON.stringify(pc.hand));
    check('window says why', pc.tacticsLocked === 'its-a-trap');
    const pa = G.pendingCombat.pendingAttack;
    const r = combat.resolveCombatAttackerTactics(G, { damageBoostCardIds: ['space-critical-hit'] });
    check('resolve ok', r.ok, r.reason);
    check('no bonus damage added', pa.bonusDamage === 0, String(pa.bonusDamage));
    const hand = G.pendingCombat?.defenderHand ?? [];
    check('both Critical Hits still in hand', hand.filter((x) => x === 'space-critical-hit').length === 2, JSON.stringify(hand));
  }
}

console.log('\n[ control: without It\'s a Trap the Empire plays normally ]');
{
  const G = findSeed(false, 'CombatAttackerTactics', 'Empire');
  check('reached the Empire attack-tactics window', !!G);
  if (G) {
    const pc = G.pendingChoice;
    check('window offers the space cards', pc.hand.includes('space-critical-hit'));
    check('no lock marker', pc.tacticsLocked === undefined);
    const pa = G.pendingCombat.pendingAttack;
    combat.resolveCombatAttackerTactics(G, { damageBoostCardIds: ['space-critical-hit'] });
    check('Critical Hit adds +1', pa.bonusDamage === 1, String(pa.bonusDamage));
  }
}

console.log('\n[ helper scope: space + round 1 + locked side only ]');
{
  const c = { round: 1, flags: { noSpaceTacticsRound1Side: 'Empire' } };
  check('Empire space r1 locked', combat.spaceTacticsLocked(c, 'Empire', 'space') === true);
  check('Empire ground r1 free', combat.spaceTacticsLocked(c, 'Empire', 'ground') === false);
  check('Rebel space r1 free', combat.spaceTacticsLocked(c, 'Rebel', 'space') === false);
  check('Empire space r2 free', combat.spaceTacticsLocked({ ...c, round: 2 }, 'Empire', 'space') === false);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
