// @timeout 60000
// #951 (z2duu0): "Point blank assault works not properly and damage not just
// empire units, but rebels too."
//
// Hitting both sides is the card: "All units in this system have -1 health, to a
// minimum of 1" (checked against the scan). But the engine stored the lost health
// as a point of ordinary damage, so in cinematic combat anything that removes
// damage (special dice, Energy Shield, Draw Their Fire, a shield structure)
// healed it straight back, and the board showed an untouched fleet as damaged.
// Run: node scripts/test-point-blank-not-damage-951.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const combat = await import('../src/engine/combat.ts');
const cin = await import('../src/engine/cinematicTactics.ts');
const { unitOutcome, idleDice } = await import('../src/play/combatHints.ts');
const { stepOnce } = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const S = 'utapau';
let k = 0;
const unit = (t, side) => ({ instanceId: `pbd${k++}`, typeId: t, side, damage: 0 });

/** A cinematic fight in which the Rebels have just played the card. */
function played() {
  const G = createGame(data, { seed: 3, autoSetupUnits: true, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: true } });
  for (const ss of Object.values(G.map.systems)) ss.units = [];
  const u = {
    sd: unit('star-destroyer', 'Empire'), ac: unit('assault-carrier', 'Empire'), tie: unit('tie-fighter', 'Empire'),
    atat: unit('at-at', 'Empire'), mc: unit('mon-cala-cruiser', 'Rebel'), xw: unit('x-wing', 'Rebel'),
  };
  G.map.systems[S].units.push(...Object.values(u));
  G.rebel.actionHand = ['point-blank-assault']; G.empire.actionHand = [];
  G.rebel.leaderPool = G.rebel.leaderPool.filter((l) => l !== 'admiral-ackbar');
  G.rebel.leadersOnBoard[S] = ['admiral-ackbar'];
  combat.beginCombat(G, 'Rebel', S, S); combat.runCombat(G);
  for (let i = 0; i < 10 && G.pendingChoice; i++) {
    const pc = G.pendingChoice;
    if (pc.kind === 'CombatAddLeaderPick') combat.resolveCombatAddLeaderPick(G, null);
    else if (pc.kind === 'CombatStartActionCards') {
      combat.resolveCombatStartActionCards(G, pc.side === 'Rebel' ? ['point-blank-assault'] : []);
      if (pc.side === 'Rebel') break;
    } else break;
  }
  return { G, c: G.pendingCombat, u };
}

console.log('[ the card still lowers both sides by 1, never below 1 ]');
{
  const { G, u } = played();
  const left = (x) => unitOutcome(G, x, 0);
  check('the card was played', G.pendingCombat?.flags?.allUnitsMinusOneHealthApplied === true);
  check('Star Destroyer: 3 of 3, undamaged', left(u.sd).before === 3 && left(u.sd).health === 3, JSON.stringify(left(u.sd)));
  check('Rebel cruiser: 3 of 3, undamaged', left(u.mc).before === 3 && left(u.mc).health === 3, JSON.stringify(left(u.mc)));
  check('1-health TIE and X-wing untouched', left(u.tie).health === 1 && left(u.xw).health === 1);
  check('two hits destroy an AT-AT (FAQ)', unitOutcome(G, u.atat, 2).destroyed && !unitOutcome(G, u.atat, 1).destroyed);
}

console.log('[ nothing can heal the lost health back ]');
{
  const { G, c, u } = played();
  const healed = cin.applyCinematicSpecialHeal(G, c, 'Empire', 'space', { red: 3, black: 3 });
  check('special dice find nothing to heal on an unhurt fleet', healed === 0 && u.sd.damage === 1, `healed ${healed}`);
  check('the dice hint agrees', idleDice(G, c, 'Empire', 'space', [{ color: 'red', face: 'special' }])[0] === 'nothing-to-heal');
  u.sd.damage += 1; // one real hit
  check('special dice heal the real hit only', cin.applyCinematicSpecialHeal(G, c, 'Empire', 'space', { red: 3, black: 3 }) === 1 && u.sd.damage === 1, String(u.sd.damage));
}
{
  const { G, c, u } = played();
  c.cinematicDeferredHeal = [{ side: 'Empire', theater: 'space', amount: 2 }];
  cin.applyDeferredCinematicHeals(G, c, 'space');
  check('Energy Shield removes nothing from an unhurt fleet', u.sd.damage === 1 && u.ac.damage === 1, `${u.sd.damage}/${u.ac.damage}`);
}
{
  // Two hurt ships and a budget of 2: a real choice, offering only real damage.
  const { G, c, u } = played();
  u.sd.damage = 3; u.ac.damage = 2; // 2 real on the SD; 1 real on the carrier, lethal at 1 health
  G.pendingChoice = undefined;
  c.cinematicDeferredHeal = [{ side: 'Empire', theater: 'space', amount: 2 }];
  cin.applyDeferredCinematicHeals(G, c, 'space');
  const pc = G.pendingChoice;
  const of = (x) => pc?.candidates?.find((y) => y.instanceId === x.instanceId);
  check('the healing choice offers 2 and 1, not 3 and 2', of(u.sd)?.damage === 2 && of(u.ac)?.damage === 1, JSON.stringify(pc?.candidates));
  check('the carrier is marked as dying and saved first', of(u.ac)?.staged === true && pc.suggested.some((s) => s.instanceId === u.ac.instanceId && s.amount === 1), JSON.stringify(pc?.suggested));
  check('asking for more than the real damage is refused', combat.resolveCinematicDeferredHeal(G, [{ instanceId: u.ac.instanceId, amount: 2 }]).ok === false);
}

console.log('[ the fight finishes, and survivors get their health back ]');
{
  const { G, u } = played();
  let n = 0;
  while (G.pendingCombat && n++ < 400) stepOnce(G, G.pendingChoice?.side ?? 'Empire');
  check('combat ended', !G.pendingCombat, `steps ${n}, ${G.pendingChoice?.kind}`);
  const all = Object.values(G.map.systems).flatMap((s) => s.units).concat(G.map.rebelBaseSpace.units);
  check('no unit keeps lowered health or damage', all.every((x) => !x.healthLoss && !x.damage), JSON.stringify(all.filter((x) => x.healthLoss || x.damage)));
  check('someone survived, so that check means something', all.some((x) => Object.values(u).some((y) => y.instanceId === x.instanceId)));
}
console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
