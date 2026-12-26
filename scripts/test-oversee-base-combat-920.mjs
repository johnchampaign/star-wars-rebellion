// #920 (o0wp2p, playing Empire): "Imperial played Oversee Project in a system
// that only had Imperial Space units and no rebel units. An imperial ground unit
// was deployed via the mission card. This revealed the rebels base … Logically a
// combat should ensue." #835 fixed this for effects that resolve at once; Oversee
// Project (and Imperial Might with 5+ queued units) pauses for a choice first, so
// the base was revealed after that check had run. FAQ: "Any combat resulting from
// playing a mission card is resolved after all mission steps are complete."
// Board: the #835 fixture, rewound to a hidden base at Nal Hutta with TIEs above it.
// Run: node scripts/test-oversee-base-combat-920.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const codec = await import('../src/engine/codec.ts');
const setup = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const M = await import('../src/engine/mechanics.ts');
const AI = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const catalog = setup.buildCatalog(data);
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const SYS = 'nal-hutta';
const raw = readFileSync(join(ROOT, 'scripts/fixtures/base-reveal-combat-835.json'), 'utf8');

function board(missionId, slot1, { baseHere = true, rebels = null } = {}) {
  const G = codec.decode(raw, catalog);
  const ss = G.map.systems[SYS];
  const reb = ss.units.filter((u) => u.side === 'Rebel');
  ss.units = []; ss.subjugated = false; ss.sabotage = false;
  G.rebelBaseRevealed = false;
  G.map.rebelBaseSpace.units = rebels ? reb.filter(rebels) : reb;
  if (!baseHere) G.rebelBaseSystemId = 'dagobah';
  delete G.empire.leadersOnBoard[SYS];
  M.deployUnit(G, 'Empire', 'tie-fighter', SYS);
  if (missionId === 'imperial-might') M.deployUnit(G, 'Empire', 'death-star', SYS); // its target needs one
  // Motti: 1 logistics (Oversee Project, Imperial Might); Palpatine for Deployment.
  const lid = missionId === 'deployment' ? 'emperor-palpatine' : 'motti';
  G.empire.leaderPool = G.empire.leaderPool.filter((l) => l !== lid);
  G.empire.leadersOnMissions.push({ missionId, leaderIds: [lid] });
  G.empire.missionDiscard = G.empire.missionDiscard.filter((m) => m !== missionId);
  G.empire.missionHand = G.empire.missionHand.filter((m) => m !== missionId);
  G.empire.missionHand.push(missionId);
  G.empire.buildQueue[1] = [...slot1];
  G.currentPlayer = 'Empire';
  return G;
}
function reveal(G, missionId) {
  const r = phases.revealMission(G, 'Empire', missionId, SYS);
  if (!r.ok) throw new Error(`reveal refused: ${r.reason}`);
  if (G.pendingChoice?.kind === 'OpposeMission') phases.resolveOpposition(G, null);
}
function playOut(G) {
  for (let i = 0; i < 600 && (G.pendingCombat || G.pendingChoice) && !G.isGameOver; i++) AI.stepOnce(G, G.pendingChoice?.side ?? G.currentPlayer);
}
/** How often the mission card left play, and whose turn it is afterwards. */
const ended = (G, m, from) => {
  const n = G.turnLog.slice(from).filter((e) => (e.kind === 'mission-discard' || e.kind === 'mission-return-to-hand') && e.payload?.missionId === m).length;
  return !G.pendingCombat && !G.pendingMission && n === 1 && (G.isGameOver || G.currentPlayer === 'Rebel');
};

console.log('[ Oversee Project, a Stormtrooper onto the hidden base ]');
{
  const G = board('oversee-project', ['tie-fighter', 'stormtrooper']);
  const from = G.turnLog.length;
  check('ships alone do not reveal the base', !G.rebelBaseRevealed);
  reveal(G, 'oversee-project');
  check('the mission asks which queued unit to deploy', G.pendingChoice?.kind === 'OverseeProjectPick');
  // An online game stores the state between moves; the marker must survive it.
  const H = codec.decode(codec.encodeFull(G), catalog);
  for (const [name, X] of [['', G], [' (after a save and reload)', H]]) {
    const r = phases.resolveOverseeProjectPick(X, 1, 1);
    check(`the deploy reveals the base${name}`, r.ok && X.rebelBaseRevealed);
    check(`a combat starts at the base, the Empire attacking${name}`, X.pendingCombat?.systemId === SYS && X.pendingCombat?.attackerSide === 'Empire');
    check(`the system is not subjugated while contested${name}`, X.map.systems[SYS].subjugated === false);
  }
  check('the turn has not passed yet', G.currentPlayer === 'Empire' && G.pendingMission?.missionId === 'oversee-project');
  AI.seedAI(920); playOut(G);
  check('a battle was fought', (G.combatReports ?? []).some((r) => r.systemId === SYS && r.totalRounds >= 1));
  check('then the card is discarded once and the turn passes once', ended(G, 'oversee-project', from));
}

console.log('[ Imperial Might, 5 queued units (pick 4) ]');
{
  const G = board('imperial-might', ['stormtrooper', 'stormtrooper', 'at-st', 'tie-fighter', 'tie-fighter']);
  reveal(G, 'imperial-might');
  check('the mission asks which 4 units', G.pendingChoice?.kind === 'ImperialMightUnits', G.pendingChoice?.kind);
  phases.resolveImperialMightUnits(G, [0, 1, 2, 3]);
  check('the base is revealed and a combat starts', G.rebelBaseRevealed && G.pendingCombat?.systemId === SYS);
}

console.log('[ controls ]');
{
  const G = board('oversee-project', ['stormtrooper'], { baseHere: false }); const from = G.turnLog.length;
  reveal(G, 'oversee-project'); phases.resolveOverseeProjectPick(G, 0, 1);
  check('no base there: no combat, mission done, turn passed', !G.pendingCombat && ended(G, 'oversee-project', from));
  const S = board('oversee-project', ['tie-fighter']); const f2 = S.turnLog.length;
  reveal(S, 'oversee-project'); phases.resolveOverseeProjectPick(S, 0, 1);
  check('a ship deployed over the base: still hidden, no combat', !S.rebelBaseRevealed && !S.pendingCombat && ended(S, 'oversee-project', f2));
  const E = board('oversee-project', ['stormtrooper'], { rebels: () => false }); const f3 = E.turnLog.length;
  reveal(E, 'oversee-project'); phases.resolveOverseeProjectPick(E, 0, 1);
  check('an empty base: revealed, nothing to fight', E.rebelBaseRevealed && !E.pendingCombat && (E.isGameOver || ended(E, 'oversee-project', f3)));
}

console.log('[ many fights, small and large: the mission always ends exactly once ]');
for (const [m, q, pick] of [['oversee-project', ['stormtrooper'], (G) => phases.resolveOverseeProjectPick(G, 0, 1)], ['deployment', [], () => {}]]) {
  const bad = []; let captured = 0;
  for (let seed = 1; seed <= 40; seed++) {
    let one = false;
    const G = board(m, q, seed % 2 ? {} : { rebels: (u) => u.typeId === 'rebel-trooper' && !one && (one = true) });
    G.rng.state = seed * 7919; AI.seedAI(seed); const from = G.turnLog.length;
    reveal(G, m); pick(G); playOut(G);
    // Taking the base wins the Empire the game on the spot; nothing is left to finish.
    if (G.isGameOver) { captured++; if (G.winner !== 'Empire') bad.push(`${seed}:over:${G.winner}`); continue; }
    if (!ended(G, m, from)) bad.push(`${seed}:${G.currentPlayer}:${G.pendingChoice?.kind ?? G.pendingMission?.missionId ?? 'turn/discard'}`);
  }
  check(`${m}, 40 fights (${captured} won the Empire the game)`, bad.length === 0 && captured < 40, bad.slice(0, 6).join(' '));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
