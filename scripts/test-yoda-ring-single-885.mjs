// #885 — "Luke Skywalker got a Yoda ring even though Jyn Erso already had a
// Yoda ring (mission Seek Yoda was retrieved)". RR Component Limitations:
// attachment rings are limited to those in the game, and there is one Master
// Yoda ring. A second Seek Yoda cannot attach a ring another leader wears; it
// stays where it is, and Luke still becomes Luke (Jedi).
// Run: node scripts/test-yoda-ring-single-885.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const rings = (G, lid) => G.leaderAttachments?.[lid] ?? [];
const holders = (G) => Object.entries(G.leaderAttachments ?? {}).filter(([, r]) => r.includes('yoda')).map(([l]) => l);

console.log('[ the reporter\'s board ]');
{
  const fx = JSON.parse(readFileSync(join(ROOT, 'scripts/fixtures/yoda-ring-885.json'), 'utf8')).state;
  const h = Object.entries(fx.leaderAttachments ?? {}).filter(([, r]) => r.includes('yoda')).map(([l]) => l);
  check('the saved game shows two Yoda rings (Jyn Erso and Luke Jedi)', h.length === 2 && h.includes('jyn-erso') && h.includes('luke-skywalker-jedi'), JSON.stringify(h));
}

/** Seek Yoda assigned to `leaders` and revealed, with Jyn Erso already wearing the ring. */
function reveal(leaders, wearer = 'jyn-erso', seed = 885) {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion: { enabled: true, roeMissions: true, roeMissionsRebel: true } });
  const r = G.rebel;
  r.leaderPool = r.leaderPool.filter((l) => !leaders.includes(l));
  r.leadersOnMissions = [{ missionId: 'seek-yoda', leaderIds: [...leaders] }];
  r.missionHand = r.missionHand.filter((m) => m !== 'seek-yoda');
  G.empire.leadersOnMissions = []; G.empire.leaderPool = [];
  G.leaderAttachments = wearer ? { [wearer]: ['yoda'] } : {};
  G.phase = 'Command'; G.currentPlayer = 'Rebel'; G.pendingChoice = undefined;
  const res = phases.revealMission(G, 'Rebel', 'seek-yoda', 'dagobah');
  return { G, res };
}

console.log('[ Luke resolves a second Seek Yoda while Jyn wears the ring ]');
{
  const { G, res } = reveal(['luke-skywalker']);
  check('reveal accepted', res.ok, JSON.stringify(res));
  check('Luke still becomes Luke (Jedi)', (G.rebel.leadersOnBoard.dagobah ?? []).includes('luke-skywalker-jedi'));
  check('exactly one Yoda ring, still on Jyn', JSON.stringify(holders(G)) === '["jyn-erso"]', JSON.stringify(holders(G)));
  check('the log says why', G.turnLog.some((e) => e.kind === 'ring-unavailable' && e.payload?.wornBy === 'jyn-erso'));
  check('the mission finished', !G.pendingChoice && !G.pendingMission, G.pendingChoice?.kind);
}
console.log('[ two other leaders: no ring to hand out, so no question ]');
{
  const { G } = reveal(['luke-skywalker', 'princess-leia']);
  check('no AttachRingPick is posted', G.pendingChoice?.kind !== 'AttachRingPick', G.pendingChoice?.kind);
  check('still one ring, on Jyn', JSON.stringify(holders(G)) === '["jyn-erso"]', JSON.stringify(holders(G)));
}
console.log('[ the wearer is on the mission: the ring can stay or move between them ]');
{
  const { G } = reveal(['jyn-erso', 'princess-leia']);
  check('the pick is offered', G.pendingChoice?.kind === 'AttachRingPick', G.pendingChoice?.kind);
  phases.resolveAttachRing(G, 'princess-leia');
  check('moving it to Leia leaves exactly one ring', JSON.stringify(holders(G)) === '["princess-leia"]', JSON.stringify(holders(G)));
}
console.log('[ control: nobody wears it ]');
{
  const { G } = reveal(['luke-skywalker'], null);
  check('Luke (Jedi) gets the ring', JSON.stringify(holders(G)) === '["luke-skywalker-jedi"]', JSON.stringify(holders(G)));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
