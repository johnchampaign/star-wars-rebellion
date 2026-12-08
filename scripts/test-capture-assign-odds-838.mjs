// @timeout 120000
// #838 (mrvvfh, playing Rebel): "if the rebel wants to capture a leader, that
// can be a very strong action - but not with general tagge. why not Darth
// Vader, if he is only used to move units around anyways?"
//
// Capture Rebel Operative is opposed by construction: the target leader stands
// in the system and rolls against the attempt. SWR_ASSIGN_OPP staffs missions
// by the cheapest tactic total, so Tagge (1 spec ops die, tactics 3) beat Vader
// (3 dice, tactics 5) and the roll in the reporter's game failed, 1 die against
// Obi-Wan, Leia and Rieekan. SWR_ASSIGN_ODDS adds the set's odds of winning the
// roll (mission value x P(success) against an average opposing leader) to the
// comparison, for missions aimed at an enemy leader only.
//
// Board: the reporter's own (fixtures/capture-assign-838.json, turn 3 Command),
// rewound to the start of the Assignment phase. A child process runs the same
// boards with the lever OFF as the control.
// Run: node scripts/test-capture-assign-odds-838.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CHILD = process.env.CA_CHILD === '1';
process.env.SWR_ASSIGN_ODDS = CHILD ? '0' : '1';
const { register } = await import('tsx/esm/api'); register();
const setup = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const AI = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };

function board(hand) {
  const G = codec.decode(readFileSync(join(ROOT, 'scripts/fixtures/capture-assign-838.json'), 'utf8'), setup.buildCatalog(data));
  for (const f of [G.empire, G.rebel]) {
    for (const l of Object.values(f.leadersOnBoard).flat()) f.leaderPool.push(l);
    f.leadersOnBoard = {};
  }
  G.phase = 'Assignment';
  if (hand) G.empire.missionHand = [...hand];
  return G;
}
const plan = (hand) => AI.__testPlanAssignment(board(hand), 'Empire');
const capturer = (p) => p.find((x) => x.missionId === 'capture-rebel-operative')?.leaderIds ?? null;
function run() {
  return {
    captureOnly: capturer(plan(['capture-rebel-operative'])),
    smallHand: plan(['capture-rebel-operative', 'gather-intel', 'research-and-development']),
    fullHand: plan(null),
    noCapture: plan(['gather-intel', 'research-and-development', 'rule-by-fear']),
  };
}
if (CHILD) { console.log(JSON.stringify(run())); process.exit(0); }

let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const G0 = board(null);
console.log('[ premise: the reporter\'s board ]');
check('Vader and Tagge are both free at Assignment', G0.empire.leaderPool.includes('darth-vader') && G0.empire.leaderPool.includes('general-tagge'));
check('Vader rolls 3 spec ops dice, Tagge 1', G0.catalog.leaders['darth-vader'].skills.specOps === 3 && G0.catalog.leaders['general-tagge'].skills.specOps === 1);
check('Boba Fett is not in play (he would be the obvious pick)', !G0.empire.leaderPool.includes('boba-fett'));
const on = run();
const off = JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, CA_CHILD: '1' }, encoding: 'utf8' }).trim().split('\n').pop());
console.log('[ control: lever OFF reproduces the report ]');
check('Capture Rebel Operative goes to Tagge', JSON.stringify(off.captureOnly) === '["general-tagge"]', JSON.stringify(off.captureOnly));
check('same with a three-mission hand', JSON.stringify(capturer(off.smallHand)) === '["general-tagge"]', JSON.stringify(off.smallHand));
console.log('[ lever ON ]');
check('Capture Rebel Operative goes to Vader', JSON.stringify(on.captureOnly) === '["darth-vader"]', JSON.stringify(on.captureOnly));
check('same with a three-mission hand', JSON.stringify(capturer(on.smallHand)) === '["darth-vader"]', JSON.stringify(on.smallHand));
check('the same missions are chosen either way (only the leader changes)',
  JSON.stringify(on.smallHand.map((p) => p.missionId).sort()) === JSON.stringify(off.smallHand.map((p) => p.missionId).sort()));
console.log('[ untouched: missions not aimed at a leader ]');
check('a hand with no capture mission is staffed identically', JSON.stringify(on.noCapture) === JSON.stringify(off.noCapture), `${JSON.stringify(on.noCapture)} vs ${JSON.stringify(off.noCapture)}`);
check('the full hand (no capture picked) is staffed identically', JSON.stringify(on.fullHand) === JSON.stringify(off.fullHand), `${JSON.stringify(on.fullHand)} vs ${JSON.stringify(off.fullHand)}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
