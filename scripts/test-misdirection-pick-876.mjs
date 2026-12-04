// Player report #876: the AI Rebel revealed Misdirection and protected Obi-Wan,
// who was already on the board with his mission done, while Leia's Daring
// Rescue was still face down. Misdirection only stops Imperial pool leaders
// from OPPOSING, and only attempts can be opposed, so the protection was
// wasted. The AI now protects a leader whose attempt is still face down, and
// Misdirection counts as pointless when no such leader exists.
// The fixture is the reporter's board just after both missions resolved; the
// test winds it back to the moment of the pick.
// Run: node scripts/test-misdirection-pick-876.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
(await import('tsx/esm/api')).register();
const setup = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const AI = await import('../src/play/randomAI.ts');
const { missionRevealIsPointless } = await import('../src/engine/missionTargets.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const raw = readFileSync(join(ROOT, 'scripts/fixtures/misdirection-pick-876.json'), 'utf8');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

/** The reporter's board at the Misdirection pick: Obi-Wan on Mustafar (he ran
 *  Misdirection), Leia still assigned to Daring Rescue, Han captured. */
function atPick() {
  const G = codec.decode(raw, setup.buildCatalog(data));
  G.rebel.leadersOnBoard['rebel-base-space'] = [];
  G.rebel.leadersOnMissions = [{ missionId: 'daring-rescue', leaderIds: ['princess-leia'] }];
  G.misdirectionProtected = [];
  G.currentPlayer = 'Rebel';
  return G;
}
function candidates(G) {
  return Array.from(new Set([...G.rebel.leaderPool, ...Object.values(G.rebel.leadersOnBoard).flat(),
    ...G.rebel.leadersOnMissions.flatMap((m) => m.leaderIds)]));
}
function pick(G) {
  G.pendingChoice = { kind: 'MisdirectionPick', side: 'Rebel', candidates: candidates(G) };
  const ok = AI.stepOnce(G, 'Rebel');
  return { ok, protectedIds: G.misdirectionProtected ?? [] };
}

console.log('#876 Misdirection pick on the reporter\'s board');
{
  const G = atPick();
  check('Obi-Wan is on the board and is a candidate', candidates(G).includes('obi-wan-kenobi'));
  check('the Empire has a pool leader who could oppose', G.empire.leaderPool.length > 0, JSON.stringify(G.empire.leaderPool));
  const r = pick(G);
  check('AI resolved the pick', r.ok && G.pendingChoice?.kind !== 'MisdirectionPick', G.pendingChoice?.kind);
  check('AI protects Leia, whose Daring Rescue is still face down', r.protectedIds.includes('princess-leia'), JSON.stringify(r.protectedIds));
  check('AI does not protect Obi-Wan', !r.protectedIds.includes('obi-wan-kenobi'));
}
{
  // An attempt beats a non-attempt (a non-attempt can't be opposed at all).
  const G = atPick();
  G.rebel.leadersOnBoard['naboo'] = [];
  G.rebel.leadersOnMissions = [
    { missionId: 'seek-yoda', leaderIds: ['luke-skywalker'] },
    { missionId: 'daring-rescue', leaderIds: ['princess-leia'] },
  ];
  const r = pick(G);
  check('a pending attempt wins over a pending non-attempt', r.protectedIds.includes('princess-leia'), JSON.stringify(r.protectedIds));
}
{
  // No mission pending: still resolves (the choice is mandatory), any leader.
  const G = atPick();
  G.rebel.leadersOnMissions = [];
  const r = pick(G);
  check('with nothing pending the pick still resolves', r.ok && r.protectedIds.length === 1, JSON.stringify(r.protectedIds));
}

console.log('#876 Misdirection is pointless with no face-down attempt to protect');
{
  const G = atPick();
  G.rebel.leadersOnMissions.push({ missionId: 'misdirection', leaderIds: ['obi-wan-kenobi'] });
  check('not pointless while Leia\'s attempt is face down', !missionRevealIsPointless(G, 'Rebel', 'misdirection', 'mustafar'));
  G.rebel.leadersOnMissions = [{ missionId: 'misdirection', leaderIds: ['obi-wan-kenobi'] }];
  check('pointless when Misdirection is the only mission left', missionRevealIsPointless(G, 'Rebel', 'misdirection', 'mustafar'));
  G.rebel.leadersOnMissions.push({ missionId: 'seek-yoda', leaderIds: ['luke-skywalker'] });
  check('pointless when only a non-attempt mission is left', missionRevealIsPointless(G, 'Rebel', 'misdirection', 'mustafar'));
  G.rebel.leadersOnMissions.push({ missionId: 'daring-rescue', leaderIds: ['princess-leia'] });
  G.empire.leaderPool = [];
  check('still pointless with an empty Imperial pool (#728)', missionRevealIsPointless(G, 'Rebel', 'misdirection', 'mustafar'));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
