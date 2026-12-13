// The Empire's base-hunting answers must reach the Empire seat.
//
// Interrogation Droid, Break Their Will and Local Rumors each pop a notice
// telling the Empire what it learned about the hidden base (and Proceeding As
// Planned reports an empty project deck). Those notices were pushed with no
// side. Online, acknowledgeNotices(G, side) clears every UNTAGGED notice along
// with the seat's own, so whichever seat dismissed first wiped the Empire's
// answer — exactly the second cause #756 fixed for Long Range Probe. In single
// player an untagged notice also popped for a human Rebel, written for the
// Empire ("Focus your search there").
//
// Each card is resolved through its real engine entry point; the notice must be
// addressed to the Empire, survive the Rebel dismissing, and clear when the
// Empire dismisses.
//
// Run: node scripts/test-empire-intel-notices.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'),
  actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'),
  tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

const roe = { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: false };
const fresh = () => {
  const G = createGame(data, { seed: 21, autoSetupUnits: true, expansion: roe });
  G.phase = 'Command'; G.currentPlayer = 'Empire';
  return G;
};
const otherSystem = (G) => Object.keys(G.map.systems).find((s) => s !== G.rebelBaseSystemId
  && s !== 'rebel-base-space' && !G.catalog.systems[s]?.isCoruscant);

/** Resolve one card; return the notices it added. */
function resolveCard(name, G, run) {
  G.pendingNotices = [];
  const r = run(G);
  if (!r?.ok) throw new Error(`${name}: ${r?.reason}`);
  return G.pendingNotices ?? [];
}

const CASES = [
  ['Interrogation Droid', 'interrogation-droid-t', (G) => {
    const decoys = Object.keys(G.map.systems).filter((s) => s !== G.rebelBaseSystemId).slice(0, 2);
    G.pendingChoice = { kind: 'InterrogationDroidDecoyPick', side: 'Rebel', candidates: Object.keys(G.map.systems).filter((s) => s !== G.rebelBaseSystemId), count: 2 };
    return phases.resolveInterrogationDroidDecoyPick(G, decoys);
  }],
  ['Break Their Will', 'btw-', (G) => {
    const sys = otherSystem(G);
    G.pendingChoice = { kind: 'BreakTheirWillPick', side: 'Empire', candidates: [sys] };
    return phases.resolveBreakTheirWillPick(G, sys);
  }],
  ['Local Rumors', 'local-rumors-t', (G) => {
    const sys = otherSystem(G);
    G.empire.actionHand.push('local-rumors');
    G.pendingChoice = { kind: 'ActionCardSystemPick', side: 'Empire', cardId: 'local-rumors', candidates: [sys] };
    return phases.resolveActionCardSystemPick(G, sys);
  }],
  ['Proceeding As Planned (empty project deck)', 'proceeding-as-planned-no-projects-t', (G) => {
    G.empire.projectDeck = [];
    const req = G.catalog.actions['proceeding-as-planned']?.leaderRequirement ?? [];
    for (const l of req) if (!G.empire.leaderPool.includes(l)) G.empire.leaderPool.push(l);
    G.empire.actionHand.push('proceeding-as-planned');
    G.pendingChoice = { kind: 'PlayAssignmentActionCard', side: 'Empire', candidates: ['proceeding-as-planned'] };
    return phases.playAssignmentActionCard(G, 'proceeding-as-planned');
  }],
];

for (const [name, idPrefix, run] of CASES) {
  console.log(`[ ${name} ]`);
  const G = fresh();
  const notices = resolveCard(name, G, run);
  const n = notices.find((x) => x.id.startsWith(idPrefix));
  check('the result notice exists', !!n, JSON.stringify(notices.map((x) => x.id)));
  check('…and is addressed to the Empire', n?.side === 'Empire', JSON.stringify(n));
  // Single player: PlayTab shows a notice only when it is untagged or for the human's side.
  check('a human Rebel is not shown the Empire\'s answer', !!n && n.side && n.side !== 'Rebel');
  phases.acknowledgeNotices(G, 'Rebel');
  check('the Rebel dismissing their modals cannot wipe it', (G.pendingNotices ?? []).some((x) => x.id === n?.id));
  phases.acknowledgeNotices(G, 'Empire');
  check('the Empire can dismiss it', !(G.pendingNotices ?? []).some((x) => x.id === n?.id));
}

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
