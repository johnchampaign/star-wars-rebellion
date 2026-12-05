// #877 — Concentrate Fire: "Reroll up to 2 of your dice." The player picks
//        WHICH dice (it used to take the first two blanks, so a red blank was
//        rerolled ahead of the black one the player actually wanted).
// #880 — the "Death Star Plans — no fighter left" notice is posted once per
//        combat, not after every round's space step.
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
const data = { systems: loadJson('systems.json'), adjacency: loadJson('adjacency.json'), leaders: loadJson('leaders.json'),
  actions: loadJson('actions.json'), missions: loadJson('missions.json'), objectives: loadJson('objectives.json'),
  tactics: loadJson('tactics.json'), probes: loadJson('probes.json') };
let pass=0,fail=0; const check=(n,ok,x='')=>{console.log(`  ${ok?'✓':'✗'} ${n}${ok?'':' — '+x}`);ok?pass++:fail++;};
const opts = (seed) => ({ seed, roeUnits: true, forcedBaseSystem: 'sullust',
  forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'],
  forcedImperialLoyalty: ['alderaan', 'malastare', 'mygeeto', 'rodia', 'utapau'] });

/** A combat parked on the attacker's tactics step with a known roll + hand. */
function parked(seed, dice) {
  const G = createGame(data, opts(seed));
  const sys = 'felucia';
  G.map.systems[sys].units = G.map.systems[sys].units.filter(u => u.side !== 'Empire' && u.side !== 'Rebel');
  M.deployUnit(G, 'Empire', 'star-destroyer', sys);
  M.deployUnit(G, 'Rebel', 'mon-cala-cruiser', sys);
  M.deployUnit(G, 'Rebel', 'x-wing', sys);
  combat.beginCombat(G, 'Rebel', 'mon-calamari', sys);
  for (let i = 0; i < 50 && G.pendingCombat && G.pendingChoice?.kind !== 'CombatAttackerTactics'; i++) {
    const c = G.pendingChoice;
    if (!c) { combat.runCombat(G); continue; }
    if (c.kind === 'CombatAddLeaderPick') combat.resolveCombatAddLeaderPick(G, null);
    else if (c.kind === 'SpecialDieSpend') combat.resolveSpecialDieSpend(G, { draws: 0, playCardIds: [] });
    else if (c.kind === 'CombatStartActionCards') combat.resolveCombatStartActionCards(G, []);
    else throw new Error(`unexpected choice ${c.kind}`);
  }
  const pc = G.pendingChoice;
  if (pc?.kind !== 'CombatAttackerTactics') throw new Error('never reached attacker tactics');
  const cs = G.pendingCombat;
  const pa = cs.pendingAttack;
  pa.dice = dice.map(([color, face]) => ({ color, face }));
  const hand = pa.side === cs.attackerSide ? cs.attackerHand : cs.defenderHand;
  hand.length = 0; hand.push('space-concentrate-fire');
  return { G, pa, hand };
}
const D = [['red', 'blank'], ['red', 'hit'], ['black', 'blank'], ['black', 'blank'], ['black', 'special']];

console.log('\n[ #877 — the player picks which dice Concentrate Fire rerolls ]');
{
  const { G, pa, hand } = parked(7, D);
  const r = combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: 'space-concentrate-fire', concentrateFireDice: [3, 2] });
  check('accepted', r.ok, r.reason);
  check('the red blank was left alone', pa.dice[0].color === 'red' && pa.dice[0].face === 'blank');
  check('the hit was left alone', pa.dice[1].face === 'hit');
  check('rerolled dice kept their colour', pa.dice[2].color === 'black' && pa.dice[3].color === 'black');
  check('card discarded', !hand.includes('space-concentrate-fire'));
  const e = [...G.turnLog].reverse().find((x) => x.kind === 'combat-tactic');
  check('log records 2 rerolls from blank', e?.payload?.rerolls === 2 && e.payload.before.join() === 'blank,blank');
}
{
  const { G, pa } = parked(8, D);
  const r = combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: 'space-concentrate-fire', concentrateFireDice: [1] });
  check('a hit may be rerolled (card says "your dice", not "blanks")', r.ok, r.reason);
  check('only that one die changed position-wise', pa.dice[0].face === 'blank' && pa.dice[2].face === 'blank' && pa.dice[3].face === 'blank');
  const e = [...G.turnLog].reverse().find((x) => x.kind === 'combat-tactic');
  check('log records what it was', e?.payload?.rerolls === 1 && e.payload.before[0] === 'hit');
}
{
  const { G, hand } = parked(9, D);
  check('3 dice refused', combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: 'space-concentrate-fire', concentrateFireDice: [0, 2, 3] }).ok === false);
  check('special die refused', combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: 'space-concentrate-fire', concentrateFireDice: [4] }).ok === false);
  check('out-of-range refused', combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: 'space-concentrate-fire', concentrateFireDice: [9] }).ok === false);
  check('card still in hand after refusals', hand.includes('space-concentrate-fire'));
  check('still on the tactics step', G.pendingChoice?.kind === 'CombatAttackerTactics');
}
{
  const { G, pa, hand } = parked(10, D);
  const r = combat.resolveCombatAttackerTactics(G, { concentrateFireCardId: 'space-concentrate-fire' });
  check('no pick sent → first two blanks, as before', r.ok && pa.dice[3].face === 'blank' && pa.dice[1].face === 'hit'
    && !hand.includes('space-concentrate-fire'), JSON.stringify(pa.dice));
  const e = [...G.turnLog].reverse().find((x) => x.kind === 'combat-tactic');
  check('default logged 2 rerolls', e?.payload?.rerolls === 2);
}

console.log('\n[ #880 — "no fighter left" notice is posted once per combat ]');
{
  const G = createGame(data, opts(11));
  const sys = 'felucia';
  G.map.systems[sys].units = G.map.systems[sys].units.filter(u => u.side !== 'Empire' && u.side !== 'Rebel');
  // A finished Death Star: it outlasts the escorts, so the window is checked
  // (and, before the fix, the notice re-posted) round after round.
  M.deployUnit(G, 'Empire', 'death-star', sys);
  for (let i = 0; i < 3; i++) M.deployUnit(G, 'Empire', 'star-destroyer', sys);
  for (let i = 0; i < 3; i++) M.deployUnit(G, 'Rebel', 'mon-cala-cruiser', sys);
  G.rebel.objectiveHand = ['death-star-plans-2'];
  combat.beginCombat(G, 'Rebel', 'mon-calamari', sys);
  let rounds = 0;
  for (let i = 0; i < 2000 && G.pendingCombat; i++) {
    G.pendingNotices = []; // the player reads + dismisses each notice at once
    rounds = Math.max(rounds, G.pendingCombat.round ?? 0);
    const c = G.pendingChoice;
    if (!c) { combat.runCombat(G); continue; }
    switch (c.kind) {
      case 'CombatAttackerTactics': combat.resolveCombatAttackerTactics(G, {}); break;
      case 'CombatDefenderTactics': combat.resolveCombatDefenderTactics(G, { blockCardIds: [], sacrificeCardIds: [] }); break;
      case 'SpecialDieSpend': combat.resolveSpecialDieSpend(G, { draws: 0, playCardIds: [] }); break;
      case 'CombatAddLeaderPick': combat.resolveCombatAddLeaderPick(G, null); break;
      case 'CombatStartActionCards': combat.resolveCombatStartActionCards(G, []); break;
      case 'RetreatDecision': combat.resolveRetreatDecision(G, null, null); break;
      case 'CombatAssignDamage': {
        const ss = G.map.systems[c.systemId];
        const queued = new Map();
        combat.resolveCombatAssignDamage(G, c.hits.map((_, hi) => {
          for (const tid of (c.targetsByHit[hi] ?? [])) {
            const u = ss?.units.find((x) => x.instanceId === tid); if (!u) continue;
            const t = G.catalog.unitTypes[u.typeId];
            if ((t?.health.value ?? 1) - (u.damage ?? 0) - (queued.get(tid) ?? 0) <= 0) continue;
            queued.set(tid, (queued.get(tid) ?? 0) + 1); return tid;
          }
          return null;
        })); break;
      }
      default: throw new Error(`unexpected choice ${c.kind}`);
    }
  }
  const n = G.turnLog.filter((x) => x.kind === 'notice' && String(x.payload?.id).startsWith('dsp-no-fighter')).length;
  check('combat ran more than one round', rounds > 1, `rounds=${rounds}`);
  check('notice posted exactly once', n === 1, `posted ${n} times over ${rounds} rounds`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail?1:0);
