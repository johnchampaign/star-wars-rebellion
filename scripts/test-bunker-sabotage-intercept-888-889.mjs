// #888 (0rrh3z, Empire): "Game allowed deployment of a shield bunker to a
// sabotaged system which should not be allowed."
//   He is right. The Rise of the Empire Shield Bunker rule widens where a
//   bunker (and, at an established remote bunker, any unit) may deploy "in
//   addition to normal deployment rules"; it does not lift the sabotage ban.
//   RR Deploying Units: "A player cannot deploy units to a system that
//   contains a sabotage marker". RR Sabotage Markers: "Abilities cannot
//   'build' or 'deploy' units in a system that contains a sabotage marker."
//   The widening loop never looked at the marker.
//
// #889 (same player): "I played intercept but did not have an option to
// destroy a rebel triangle unit."
//   Rules-correct: the card scan (images/Intercept_s.png) reads "Destroy 1 ▲
//   ground unit", and the Rebel fleet had landed no troops. But the picker
//   offered the Top with no hint that it would hit nothing. It now says how
//   many units the Top can destroy.
// Run: node scripts/test-bunker-sabotage-intercept-888-889.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const combat = await import('../src/engine/combat.ts');
const M = await import('../src/engine/mechanics.ts');
const { cinematicTopConditionNote } = await import('../src/engine/cinematicTactics.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const opts = (seed) => ({ seed, forcedBaseSystem: 'sullust', expansion: { enabled: true, cinematicCombat: true } });
const can = (G, type, sys) => phases.legalDeployTargets(G, 'Empire', type).includes(sys);

console.log('[ #888 a Shield Bunker cannot deploy to a sabotaged system ]');
{
  const G = createGame(data, opts(888));
  const remote = Object.keys(G.map.systems).find((s) => G.catalog.systems[s]?.isRemote && s !== G.rebelBaseSystemId);
  const populous = Object.keys(G.map.systems).find((s) => !G.catalog.systems[s]?.isRemote && s !== G.rebelBaseSystemId && s !== 'coruscant');
  for (const [name, sys] of [['remote', remote], ['unsubjugated populous', populous]]) {
    const ss = G.map.systems[sys];
    ss.units = []; ss.loyalty = 'neutral'; ss.subjugated = false; ss.sabotage = false;
    M.deployUnit(G, 'Empire', 'stormtrooper', sys);
    check(`${name}: a bunker may deploy beside an Imperial ground unit`, can(G, 'shield-bunker', sys));
    ss.sabotage = true;
    check(`${name}: not once the system is sabotaged (the report)`, !can(G, 'shield-bunker', sys));
    ss.sabotage = false;
    check(`${name}: and again once the marker is gone`, can(G, 'shield-bunker', sys));
  }
  // Local reinforcement at an established remote bunker.
  const ss = G.map.systems[remote];
  M.deployUnit(G, 'Empire', 'shield-bunker', remote);
  check('an established remote bunker lets other units deploy there', can(G, 'tie-fighter', remote));
  ss.sabotage = true;
  check('…but not while the system is sabotaged', !can(G, 'tie-fighter', remote) && !can(G, 'shield-bunker', remote));
}

console.log('[ #889 Intercept says whether it has anything to destroy ]');
{
  const INTERCEPT = 'cin-empire-space-intercept';
  const card = (data.tactics.tactics ?? data.tactics).find?.((t) => t.id === INTERCEPT);
  check('card text still reads "triangle ground unit" (matches the scan)', /Destroy 1 triangle ground unit/.test(card?.primaryText ?? ''), card?.primaryText);
  const noteFor = (rebelTypes) => {
    const G = createGame(data, opts(889));
    const sys = 'felucia';
    G.map.systems[sys].units = [];
    M.deployUnit(G, 'Empire', 'tie-striker', sys);
    for (const t of rebelTypes) M.deployUnit(G, 'Rebel', t, sys);
    combat.beginCombat(G, 'Rebel', G.catalog.adjacency[sys][0], sys);
    return cinematicTopConditionNote(G, G.pendingCombat, 'Empire', 'space', INTERCEPT);
  };
  const shipsOnly = noteFor(['mon-cala-cruiser', 'x-wing', 'x-wing', 'rebel-transport']);
  check('a ships-only Rebel fleet: the note says nothing would be destroyed (the report)',
    !!shipsOnly && shipsOnly.met === false && /No Rebel triangle ground units here/.test(shipsOnly.text), JSON.stringify(shipsOnly));
  const withTroops = noteFor(['mon-cala-cruiser', 'rebel-trooper', 'rebel-trooper', 'airspeeder']);
  check('with two Rebel troopers landed: the note counts 2 (an Airspeeder is not a triangle)',
    !!withTroops && withTroops.met === true && /here — 2 ✓/.test(withTroops.text), JSON.stringify(withTroops));
}

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
