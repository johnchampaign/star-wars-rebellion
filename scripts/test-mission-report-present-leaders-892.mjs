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

// Follow-up raised on #892: (1) a CAPTURED leader is "treated as if it is not
// in the system" and adds icons only when a mission is attempted against it
// (RR p.8 / Captured Leaders); (2) a leader turned by Lure of the Dark Side
// rolls for the Empire.
console.log('[ #892 follow-up: captured leaders sit out; a turned leader rolls for the Empire ]');
function fresh(seed) {
  const H = createGame(data, { seed, autoSetupUnits: true });
  H.phase = 'Command'; H.currentPlayer = 'Empire'; H.passedThisCommand = [];
  const ens = (f, lid) => { if (!f.leaderPool.includes(lid) && !Object.values(f.leadersOnBoard).some((a) => a.includes(lid))) f.leaderPool.push(lid); };
  for (const lid of ['chewbacca', 'han-solo']) ens(H.rebel, lid);
  ens(H.empire, 'darth-vader');
  return H;
}
{
  // Chewbacca (specOps 3) captured at Kashyyyk; Han (specOps 2) free there.
  // Vader attempts a specOps mission NOT against a captured leader there.
  const H = fresh(8921);
  M.placeLeader(H, 'Rebel', 'chewbacca', SYS);
  M.placeLeader(H, 'Rebel', 'han-solo', SYS);
  M.captureLeader(H, 'chewbacca', 'captured', { deferAutoRescue: true });
  const plain = Object.values(H.catalog.missions).find((m) => m.side === 'Empire' && m.skill === 'specOps'
    && !m.rulesText.toLowerCase().includes('captured leader') && /attempt in any system/i.test(m.rulesText));
  check('found a plain Empire specOps mission to probe with', !!plain);
  if (plain) {
    if (!H.empire.missionHand.includes(plain.id)) H.empire.missionHand.push(plain.id);
    H.empire.leadersOnMissions.push({ missionId: plain.id, leaderIds: ['darth-vader'] });
    const rr = phases.revealMission(H, 'Empire', plain.id, SYS);
    check(`reveal ${plain.id} ok`, rr.ok, rr.reason);
    if (H.pendingChoice?.kind === 'OpposeMission') phases.resolveOpposition(H, null);
    const rp = (H.missionReports ?? []).find((x) => x.missionId === plain.id);
    check('captured Chewbacca does not oppose; only Han (2 dice) does',
      JSON.stringify(rp?.opposerLeaders) === '["han-solo"]' && rp?.opposerDice?.count === 2,
      `${JSON.stringify(rp?.opposerLeaders)} ${rp?.opposerDice?.count}`);
  }
}
{
  // Chewbacca turned to the Empire at Kashyyyk; Vader attempts there. The
  // Empire roll counts Vader 3 + Chewbacca 3.
  const H = fresh(8922);
  M.placeLeader(H, 'Rebel', 'chewbacca', SYS);
  M.placeLeader(H, 'Rebel', 'han-solo', SYS);
  M.captureLeader(H, 'chewbacca', 'captured', { deferAutoRescue: true });
  check('Chewbacca turned to the Empire', M.flipLeaderToImperial(H, 'chewbacca'));
  const plain = Object.values(H.catalog.missions).find((m) => m.side === 'Empire' && m.skill === 'specOps'
    && !m.rulesText.toLowerCase().includes('captured leader') && /attempt in any system/i.test(m.rulesText));
  if (plain) {
    if (!H.empire.missionHand.includes(plain.id)) H.empire.missionHand.push(plain.id);
    H.empire.leadersOnMissions.push({ missionId: plain.id, leaderIds: ['darth-vader'] });
    phases.revealMission(H, 'Empire', plain.id, SYS);
    if (H.pendingChoice?.kind === 'OpposeMission') phases.resolveOpposition(H, null);
    const rp = (H.missionReports ?? []).find((x) => x.missionId === plain.id);
    check('turned Chewbacca adds his 3 icons to the Empire roll (6 dice)', rp?.attackerDice?.count === 6, String(rp?.attackerDice?.count));
    check('and he is listed on the Empire side, tagged as already there',
      !!rp?.attackerLeaders.includes('chewbacca') && !rp?.assignedLeaders?.includes('chewbacca'), JSON.stringify(rp?.attackerLeaders));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
