// #883 — Seek Yoda resolved by Leia AND Luke put the Master Yoda ring on Leia
//        without asking. "Attach the Master Yoda ring to this leader": with two
//        leaders on the mission the Rebel player picks which; the engine used
//        to hand it silently to whoever was assigned first.
// Run: node scripts/test-seek-yoda-ring-choice-883.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const { stepOnce } = await import('../src/play/randomAI.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const rings = (G, lid) => G.leaderAttachments?.[lid] ?? [];

/** A Command-phase board with Seek Yoda assigned to `leaders`, then revealed. */
function reveal(leaders, seed = 883) {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion: { enabled: false } });
  const r = G.rebel;
  for (const l of leaders) if (!r.leaderPool.includes(l)) r.leaderPool.push(l);
  r.leaderPool = r.leaderPool.filter((l) => !leaders.includes(l));
  r.leadersOnMissions = [{ missionId: 'seek-yoda', leaderIds: [...leaders] }];
  r.missionHand = r.missionHand.filter((m) => m !== 'seek-yoda');
  G.empire.leadersOnMissions = [];
  G.empire.leaderPool = []; // nobody to oppose (it is a Resolve mission anyway)
  G.phase = 'Command'; G.currentPlayer = 'Rebel'; G.pendingChoice = undefined;
  const res = phases.revealMission(G, 'Rebel', 'seek-yoda', 'dagobah');
  return { G, res };
}

console.log('\n[ two leaders: the Rebel is asked who gets the ring ]');
{
  const { G, res } = reveal(['princess-leia', 'luke-skywalker']);
  check('reveal accepted', res.ok === true, JSON.stringify(res));
  const pc = G.pendingChoice;
  check('an AttachRingPick is posted for the Rebel', pc?.kind === 'AttachRingPick' && pc.side === 'Rebel', pc?.kind);
  check('candidates are Leia and Luke (Jedi)',
    JSON.stringify([...(pc?.candidates ?? [])].sort()) === JSON.stringify(['luke-skywalker-jedi', 'princess-leia']),
    JSON.stringify(pc?.candidates));
  check('nobody has the ring yet', rings(G, 'princess-leia').length === 0 && rings(G, 'luke-skywalker-jedi').length === 0);
  check('the mission is still open while the choice is pending', !!G.pendingMission);
  check('an outsider is rejected', phases.resolveAttachRing(G, 'mon-mothma').ok === false);
  const hand = G.rebel.actionHand.slice();
  const r = rebellionAdapter.tryApplyAction(G, { kind: 'resolveAttachRing', leaderId: 'luke-skywalker-jedi' }, 'Rebel');
  check('picking Luke (Jedi) through the online adapter resolves', r.ok, r.reason);
  const S = r.state;
  check('Luke (Jedi) wears the Yoda ring', rings(S, 'luke-skywalker-jedi').includes('yoda'), JSON.stringify(S.leaderAttachments));
  check('Leia does not', !rings(S, 'princess-leia').includes('yoda'));
  check('no action card left the hand', JSON.stringify(S.rebel.actionHand) === JSON.stringify(hand));
  check('the choice is cleared and the mission finished', !S.pendingChoice && !S.pendingMission, `${S.pendingChoice?.kind} / ${!!S.pendingMission}`);
  check('the turn passed to the Empire', S.currentPlayer === 'Empire' || S.phase !== 'Command', `${S.phase} ${S.currentPlayer}`);
  check('Seek Yoda left play', !S.rebel.leadersOnMissions.some((m) => m.missionId === 'seek-yoda'));
}

console.log('\n[ the player can give it to Leia instead ]');
{
  const { G } = reveal(['luke-skywalker', 'princess-leia']);
  check('picking Leia resolves', phases.resolveAttachRing(G, 'princess-leia').ok);
  check('Leia wears the ring', rings(G, 'princess-leia').includes('yoda'));
  check('Luke still became a Jedi, without the ring',
    (G.rebel.leadersOnBoard['dagobah'] ?? []).includes('luke-skywalker-jedi') && rings(G, 'luke-skywalker-jedi').length === 0);
}

console.log('\n[ one leader: no question asked ]');
{
  const a = reveal(['luke-skywalker']).G;
  check('Luke alone: ring lands on Luke (Jedi), no prompt', !a.pendingChoice && rings(a, 'luke-skywalker-jedi').includes('yoda'), a.pendingChoice?.kind);
  const b = reveal(['princess-leia']).G;
  check('Leia alone: ring lands on Leia, no prompt', !b.pendingChoice && rings(b, 'princess-leia').includes('yoda'), b.pendingChoice?.kind);
}

console.log('\n[ an AI Rebel resolves the prompt (no deadlock) and prefers Luke ]');
{
  const { G } = reveal(['princess-leia', 'luke-skywalker']);
  check('AI steps', stepOnce(G, 'Rebel') === true);
  check('prompt gone', G.pendingChoice?.kind !== 'AttachRingPick', G.pendingChoice?.kind);
  check('Luke (Jedi) got the ring', rings(G, 'luke-skywalker-jedi').includes('yoda'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
