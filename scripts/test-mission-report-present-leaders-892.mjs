// #892 — "Leaders already present in a system should contribute their icons to
// missions." The engine already rolls for every leader in the system (RR p.8:
// "ALL of his leaders in the system"): Han + Chewbacca sitting at Kashyyyk add
// their specOps icons to a Wookie Uprising staffed by Wedge + Rieekan. But the
// mission result screen listed only the two ASSIGNED leaders (specOps 2 + 1),
// so the panel read "3 icons" against Vader's 3 while 8 dice were thrown, and
// the reporter concluded the present leaders were ignored.
//
// Guards: (a) the roll really uses 8 dice, (b) the report's attacker leaders
// are exactly the leaders whose icons rolled, so the panel adds up, and
// (c) the assigned subset is kept separately for the "already here" tag.
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const phases = await import('../src/engine/phases.ts');
const loadJson = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = { systems: loadJson('systems.json'), adjacency: loadJson('adjacency.json'), leaders: loadJson('leaders.json'),
  actions: loadJson('actions.json'), missions: loadJson('missions.json'), objectives: loadJson('objectives.json'),
  tactics: loadJson('tactics.json'), probes: loadJson('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + x}`); ok ? pass++ : fail++; };

const SYS = 'kashyyyk';
const G = createGame(data, { seed: 892, autoSetupUnits: true });
G.phase = 'Command';
G.currentPlayer = 'Rebel';
G.passedThisCommand = [];
const ensurePool = (side, lid) => {
  const f = side === 'Rebel' ? G.rebel : G.empire;
  if (!f.leaderPool.includes(lid) && !Object.values(f.leadersOnBoard).some((a) => a.includes(lid))) f.leaderPool.push(lid);
};
for (const lid of ['han-solo', 'chewbacca', 'wedge-antilles', 'general-rieekan']) ensurePool('Rebel', lid);
ensurePool('Empire', 'darth-vader');
// Han + Chewbacca are already at Kashyyyk (the reporter got them there via An Old Friend).
M.placeLeader(G, 'Rebel', 'han-solo', SYS);
M.placeLeader(G, 'Rebel', 'chewbacca', SYS);
// Vader is already there to oppose.
M.placeLeader(G, 'Empire', 'darth-vader', SYS);
if (!G.rebel.missionHand.includes('wookie-uprising')) G.rebel.missionHand.push('wookie-uprising');
G.rebel.leadersOnMissions.push({ missionId: 'wookie-uprising', leaderIds: ['wedge-antilles', 'general-rieekan'] });

console.log('[ #892: leaders already in the system roll, and the result screen shows them ]');
const r = phases.revealMission(G, 'Rebel', 'wookie-uprising', SYS);
check('reveal ok', r.ok, r.reason);
if (G.pendingChoice?.kind === 'OpposeMission') {
  check('oppose prompt quotes 8 attacker dice', G.pendingChoice.attackerDice === 8, String(G.pendingChoice.attackerDice));
  phases.resolveOpposition(G, null);
}
const rep = (G.missionReports ?? []).find((x) => x.missionId === 'wookie-uprising');
check('a mission report was produced', !!rep);
if (rep) {
  check('attacker rolled 8 dice (Han 2 + Chewbacca 3 + Wedge 2 + Rieekan 1)', rep.attackerDice?.count === 8, String(rep.attackerDice?.count));
  const listed = [...rep.attackerLeaders].sort();
  check('report lists all four Rebel leaders in the system',
    JSON.stringify(listed) === JSON.stringify(['chewbacca', 'general-rieekan', 'han-solo', 'wedge-antilles']), JSON.stringify(listed));
  const icons = rep.attackerLeaders.reduce((s, l) => s + (G.catalog.leaders[l].skills.specOps ?? 0), 0);
  check('listed leaders\' specOps icons add up to the dice rolled', icons === rep.attackerDice.count, `${icons} vs ${rep.attackerDice.count}`);
  check('assigned subset is just Wedge + Rieekan',
    JSON.stringify([...(rep.assignedLeaders ?? [])].sort()) === JSON.stringify(['general-rieekan', 'wedge-antilles']), JSON.stringify(rep.assignedLeaders));
  check('opposer is Vader with 3 dice', JSON.stringify(rep.opposerLeaders) === '["darth-vader"]' && rep.opposerDice?.count === 3,
    `${JSON.stringify(rep.opposerLeaders)} ${rep.opposerDice?.count}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
