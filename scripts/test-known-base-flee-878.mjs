// Player report #878 (reporter playing Empire): his Long Range Probe had
// confirmed the hidden base at Endor and an 18-unit stack sat one jump away at
// Bespin, yet the AI Rebel spent its turn on Sabotage instead of Rapid
// Mobilization. RM was only scored as an escape for a REVEALED base, and its
// branch pick always kept a hidden base. SWR_KNOWN_BASE_FLEE: a confirmed base
// facing a force that outmatches its garrison is treated as revealed. The
// fixture is the reporter's board.
// Run: node scripts/test-known-base-flee-878.mjs
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(import.meta.url);
const ROOT = join(dirname(HERE), '..');
const mode = process.env.FLEE_TEST_MODE;
if (!mode) {
  let pass = 0, fail = 0;
  for (const [m, flag] of [['on', '1'], ['off', '0']]) {
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, FLEE_TEST_MODE: m, SWR_KNOWN_BASE_FLEE: flag }, encoding: 'utf8' });
    process.stdout.write(r.stdout); process.stderr.write(r.stderr);
    const mm = r.stdout.match(/(\d+) passed, (\d+) failed/);
    if (!mm || r.status !== 0) fail += mm ? Number(mm[2]) || 1 : 1;
    if (mm) pass += Number(mm[1]);
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
(await import('tsx/esm/api')).register();
const setup = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const AI = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const raw = readFileSync(join(ROOT, 'scripts/fixtures/known-base-rm-878.json'), 'utf8');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const board = () => { const G = codec.decode(raw, setup.buildCatalog(data)); G.currentPlayer = 'Rebel'; return G; };
const top = (G) => AI.bestCommandAction(G, 'Rebel')[0];
const branch = (G) => {
  G.pendingChoice = { kind: 'RapidMobilizationBranch', side: 'Rebel', twoLeaders: false, baseRevealed: false, moveUnitsAvailable: true };
  AI.stepOnce(G, 'Rebel');
  return G.pendingChoice?.kind;
};

{
  const G = board();
  check('fixture: base hidden at Endor, confirmed by the Empire', G.rebelBaseSystemId === 'endor' && !G.rebelBaseRevealed && G.empireBaseConfirmed === 'endor');
  check('fixture: Rapid Mobilization is assigned', G.rebel.leadersOnMissions.some((m) => m.missionId === 'rapid-mobilization'));
}
if (mode === 'off') {
  console.log('#878 control (SWR_KNOWN_BASE_FLEE=0)');
  const G = board();
  const a = top(G);
  check('control reproduces the report: RM is not the top play', !(a.kind === 'reveal' && a.missionId === 'rapid-mobilization'), JSON.stringify(a));
  check('control keeps the hidden base (move-units)', branch(board()) === 'RapidMobilizationMovePick');
} else {
  console.log('#878 known-base flee (SWR_KNOWN_BASE_FLEE=1)');
  {
    const G = board();
    check('the base should flee on this board', AI.knownBaseShouldFlee(G));
    const a = top(G);
    check('Rapid Mobilization is the top play', a.kind === 'reveal' && a.missionId === 'rapid-mobilization', JSON.stringify(a));
  }
  {
    // On the reporter's board the next four probe cards are all Imperial-held,
    // so the relocation would find no legal site (RR: the base then stays).
    const G = board();
    branch(G);
    check('no legal site drawn: the base stays and play goes on', G.rebelBaseSystemId === 'endor'
      && G.turnLog.some((e) => e.kind === 'rapid-mobilization-base-no-legal-candidate')
      && G.pendingChoice?.kind !== 'RapidMobilizationBasePick');
  }
  {
    // Put the deck's legal sites on top to check the relocation itself.
    const G = board();
    G.probeDeck = [...G.probeDeck.slice(4), ...G.probeDeck.slice(0, 4)];
    const garrison = G.map.rebelBaseSpace.units.length;
    check('RM resolves to establish a new base', branch(G) === 'RapidMobilizationBasePick', G.pendingChoice?.kind);
    AI.stepOnce(G, 'Rebel');
    check('the base moved off Endor', G.rebelBaseSystemId !== 'endor', G.rebelBaseSystemId);
    check('the new base is not next to the Bespin stack', !G.catalog.adjacency.bespin.includes(G.rebelBaseSystemId) && G.rebelBaseSystemId !== 'bespin', G.rebelBaseSystemId);
    // RAW rr p.11: the base-space units stay at the old base system.
    check('the garrison stays at Endor (rr p.11), the new base space is empty',
      G.map.rebelBaseSpace.units.length === 0
      && G.map.systems.endor.units.filter((u) => u.side === 'Rebel').length === garrison);
    check('the Empire\'s confirmation no longer applies', G.empireBaseConfirmed === undefined);
  }
  console.log('#878 no flee without a threat, or without a confirmation');
  {
    const G = board();
    const stack = G.map.systems.bespin.units.filter((u) => u.side === 'Empire');
    G.map.systems.bespin.units = G.map.systems.bespin.units.filter((u) => u.side !== 'Empire');
    G.map.systems.kessel.units.push(...stack);
    for (const sid of ['endor', ...G.catalog.adjacency.endor]) G.map.systems[sid].units = G.map.systems[sid].units.filter((u) => u.side !== 'Empire');
    check('confirmed but nothing in reach: hold', !AI.knownBaseShouldFlee(G));
    check('…and RM keeps the hidden base', branch(G) === 'RapidMobilizationMovePick');
  }
  {
    const G = board(); delete G.empireBaseConfirmed;
    check('threat but no confirmation: no flee', !AI.knownBaseShouldFlee(G));
  }
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
