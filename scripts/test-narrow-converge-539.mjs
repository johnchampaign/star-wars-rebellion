// #539 SWR_NARROW_CONVERGE: once the Empire has the hidden base narrowed to two
// worlds or fewer, run the strike-fleet plan before the reveal, aimed at the
// likeliest one — march the army in, then land in force.
//
// Board: scripts/fixtures/narrow-converge-539.json, round 8 of a self-play game
// (RoE, browser Empire flags). The base is hidden at Ilum and Ilum is the only
// world the Empire has not ruled out. The Rebel garrison it would face is
// strength 24; the Empire has 4 ground strength next to Ilum and five-unit
// stacks two jumps out at Mandalore and Dathomir. With the lever off the AI's
// options rank a one-trooper landing on Ilum above bringing either stack in.
// Pins: flag on, the plan aims at Ilum, the big inward moves outrank the tap,
// the tap itself gets nothing while it is weak, a decisive wave does get the
// target bonus, the plan never reads where the base really is, a broad search
// is untouched, and a revealed base keeps the normal plan.
// Run: node scripts/test-narrow-converge-539.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const setup = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const ai = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const catalog = setup.buildCatalog({ systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') });
const raw = readFileSync(join(ROOT, 'scripts/fixtures/narrow-converge-539.json'), 'utf8');
const board = () => codec.decode(raw, catalog);

/** What the Empire's planner and scorer do on this board under this process's flags. */
function measure() {
  const best = (G, sid) => Math.max(-999, ...ai.bestCommandAction(G, 'Empire').filter((a) => a.kind === 'activate' && a.targetSystemId === sid).map((a) => a.score));
  const planOf = (G) => { const p = ai.empireStrikePlan(G); return p ? { target: p.targetSystemId, mode: p.mode, hidden: !!p.hidden, needed: p.neededGround, massed: p.massedGround } : null; };
  const G = board();
  // The true base moved somewhere the Empire has ruled out: the plan must not notice.
  const moved = board(); moved.rebelBaseSystemId = 'dantooine';
  // A broad search: forget every rule-out.
  const wide = board(); wide.empireSearchedRuledOut = []; wide.empire.probeHand = [];
  // A decisive wave: the Rebel Base space holds no ground, so the 2 ground next door beat it.
  const thin = board(); thin.map.rebelBaseSpace.units = thin.map.rebelBaseSpace.units.filter((u) => catalog.unitTypes[u.typeId]?.theater !== 'ground');
  for (const sid of Object.keys(thin.map.systems)) if (sid === 'ilum') thin.map.systems[sid].units = thin.map.systems[sid].units.filter((u) => u.side !== 'Rebel' || catalog.unitTypes[u.typeId]?.theater !== 'ground');
  const revealed = board(); revealed.rebelBaseRevealed = true;
  return {
    plan: planOf(G), movedPlan: planOf(moved), widePlan: planOf(wide), thinPlan: planOf(thin), revealedPlan: planOf(revealed),
    ilum: best(G, 'ilum'), mandalore: best(G, 'mandalore'), dathomir: best(G, 'dathomir'), thinIlum: best(thin, 'ilum'),
  };
}
if (process.argv[2] === '--measure') { console.log(`RESULT ${JSON.stringify(measure())}`); process.exit(0); }
const arm = (v) => {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--measure'], { encoding: 'utf8',
    env: { ...process.env, SWR_NARROW_CONVERGE: v, SWR_EMPIRE_PLANNER: '1', SWR_HUNT_OCCUPY: '1', SWR_MCTS_BELIEF: '1' } });
  const m = r.stdout.match(/RESULT (.*)/);
  if (!m) throw new Error(r.stdout + r.stderr.slice(-400));
  return JSON.parse(m[1]);
};

let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

console.log('[ the board ]');
{
  const G = board();
  check('the base is hidden at Ilum', G.rebelBaseSystemId === 'ilum' && !G.rebelBaseRevealed);
  check('Ilum is the only world the Empire has not ruled out', ai.empireLiveBaseCandidates(G).join(',') === 'ilum', ai.empireLiveBaseCandidates(G).join(','));
  check('the public garrison it would face is strength 24', ai.rebelGarrisonIfBase(G, 'ilum') === 24, String(ai.rebelGarrisonIfBase(G, 'ilum')));
}

const off = arm('0'), on = arm('1');
console.log('[ control: flag off ]');
check('no plan before the reveal', off.plan === null, JSON.stringify(off.plan));
check('the one-trooper landing on Ilum outranks bringing Mandalore\'s five units in', off.ilum > off.mandalore, `${off.ilum} vs ${off.mandalore}`);

console.log('[ flag on: converge on the narrowed base ]');
check('the plan aims at Ilum, still hidden, still gathering', on.plan?.target === 'ilum' && on.plan.hidden && on.plan.mode === 'STAGE', JSON.stringify(on.plan));
check('bringing Mandalore in now outranks the tap', on.mandalore > on.ilum, `${on.mandalore} vs ${on.ilum}`);
check('…and so does bringing Dathomir in', on.dathomir > on.ilum, `${on.dathomir} vs ${on.ilum}`);
check('the weak landing itself gets no bonus', on.ilum === off.ilum, `${off.ilum} -> ${on.ilum}`);
check('a wave that beats the visible garrison does get the target bonus', on.thinPlan?.mode === 'STRIKE' && on.thinIlum > off.thinIlum, `${JSON.stringify(on.thinPlan)} ${off.thinIlum} -> ${on.thinIlum}`);

console.log('[ it reads only what the Empire knows, and only when the hunt is done ]');
check('moving the real base elsewhere does not move the plan', JSON.stringify(on.movedPlan) === JSON.stringify(on.plan), JSON.stringify(on.movedPlan));
check('with the whole map still possible there is no plan', on.widePlan === null, JSON.stringify(on.widePlan));
check('once the base is revealed the normal plan takes over', on.revealedPlan && !on.revealedPlan.hidden && JSON.stringify(on.revealedPlan) === JSON.stringify(off.revealedPlan), `${JSON.stringify(off.revealedPlan)} vs ${JSON.stringify(on.revealedPlan)}`);

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
