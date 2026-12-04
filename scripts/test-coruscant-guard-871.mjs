// Player report #871: 8 Rebel units stood on Ord Mantell, next to a Coruscant held
// by ONE stormtrooper, and the Empire's refresh put 7 new ground units elsewhere.
// Coruscant was legal in every pick. SWR_CORUSCANT_GUARD: while a Rebel unit that
// can move is on or next to Coruscant and fewer than 3 Imperial ground units hold
// it, new ground units deploy there first. John chose ON with fixture evidence
// plus a harm check: the AI Rebel almost never threatens Coruscant (docs/ab-levers.md).
// Run: node scripts/test-coruscant-guard-871.mjs
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
(await import('tsx/esm/api')).register();
const setup = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const phases = await import('../src/engine/phases.ts');
const AI = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const raw = readFileSync(join(ROOT, 'scripts/fixtures/coruscant-guard-871.json'), 'utf8');
const C = 'coruscant';

// The capture is just after the deploy. These are the units placed that refresh.
const DEPLOYED = ['interdictor', 'shield-bunker', 'stormtrooper', 'stormtrooper', 'stormtrooper', 'stormtrooper', 'stormtrooper', 'stormtrooper', 'at-st'];
function board() {
  const G = codec.decode(raw, setup.buildCatalog(data));
  for (const ss of Object.values(G.map.systems)) {
    ss.units = ss.units.filter((u) => !(/^u\d+$/.test(u.instanceId) && Number(u.instanceId.slice(1)) >= 1000136));
  }
  return G;
}
/** Run the AI Empire's whole deploy step; returns the systems by unit type. */
function deploy(G, types = DEPLOYED) {
  G.phase = 'Refresh';
  G.refreshPaused = { logStart: G.turnLog.length, pendingDeployPicks: types.map((typeId) => ({ side: 'Empire', typeId })) };
  phases.promoteNextDeployPick(G);
  const out = [];
  for (let i = 0; i < 40 && G.pendingChoice?.kind === 'DeployUnitPick'; i++) {
    const from = G.turnLog.length;
    if (!AI.stepOnce(G, 'Empire')) break;
    for (const e of G.turnLog.slice(from)) if (e.kind === 'deploy') out.push([e.payload.typeId, e.payload.systemId]);
  }
  return out;
}
const toC = (out) => out.filter(([, s]) => s === C).map(([t]) => t);

if (process.env.CORUSCANT_GUARD_CONTROL) {
  const G = board();
  if (process.env.CORUSCANT_GUARD_CONTROL === 'quiet') quiet(G);
  console.log(JSON.stringify(deploy(G)));
  process.exit(0);
}
/** Clear every Rebel unit on or next to the capital. */
function quiet(G) {
  for (const s of [C, ...G.catalog.adjacency[C]]) {
    G.map.systems[s].units = G.map.systems[s].units.filter((u) => u.side !== 'Rebel');
  }
}
const control = (mode, lever) => {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, SWR_CORUSCANT_GUARD: lever, CORUSCANT_GUARD_CONTROL: mode }, encoding: 'utf8',
  });
  return JSON.parse((r.stdout ?? '').trim().split('\n').pop());
};
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

console.log("[ the reporter's board ]");
{
  const G = board();
  check('rewound: 1 stormtrooper on Coruscant, 8 Rebel units next door',
    G.map.systems[C].units.length === 1 && G.catalog.adjacency[C].includes('ord-mantell')
    && G.map.systems['ord-mantell'].units.filter((u) => u.side === 'Rebel').length === 8);
  const out = deploy(G);
  check('all 9 units deploy', out.length === DEPLOYED.length, JSON.stringify(out));
  check('two ground units land on Coruscant (the deploy limit, and 3 in all)',
    toC(out).length === 2 && toC(out).every((t) => G.catalog.unitTypes[t].theater === 'ground' && G.catalog.unitTypes[t].class !== 'structure'), JSON.stringify(out));
}
console.log('[ control: lever off reproduces the report ]');
check('nothing lands on Coruscant', toC(control('threat', '0')).length === 0, JSON.stringify(control('threat', '0')));
console.log('[ a quiet capital is untouched ]');
{
  const on = JSON.stringify(control('quiet', '1')), off = JSON.stringify(control('quiet', '0'));
  check('same deployment with the lever on and off', on === off, `${on} vs ${off}`);
}
console.log('[ the edges ]');
{
  const term = (G, sys = C, t = 'stormtrooper') => AI.coruscantGuardDeployTerm(G, sys, t);
  const E = (t, i) => ({ instanceId: `g871-${i}`, typeId: t, side: 'Empire', damage: 0 });
  const G = board();
  check('counts a ground unit', term(G) > 0);
  check('ignores a ship', term(G, C, 'star-destroyer') === 0);
  check('ignores a structure', term(G, C, 'shield-bunker') === 0);
  check('ignores other systems', term(G, 'corellia') === 0);
  G.map.systems[C].units.push(E('stormtrooper', 1));
  check('2 ground units: still reinforced', term(G) > 0);
  G.map.systems[C].units.push(E('star-destroyer', 2), E('shield-bunker', 3));
  check('ships and structures are not a garrison', term(G) > 0);
  G.map.systems[C].units.push(E('at-st', 4));
  check('3 ground units: satisfied', term(G) === 0);
  const H = board(); quiet(H);
  check('no Rebels near: off', term(H) === 0);
  H.map.systems['ord-mantell'].units.push({ instanceId: 'g871-9', typeId: 'shield-generator', side: 'Rebel', damage: 0 });
  check('a Rebel structure next door is no threat', term(H) === 0);
  H.map.systems['malastare'].units.push({ instanceId: 'g871-10', typeId: 'mon-cala-cruiser', side: 'Rebel', damage: 0 });
  check('a Rebel ship two jumps out is no threat', H.catalog.adjacency[C].includes('malastare') || term(H) === 0);
  H.map.systems[C].units.push({ instanceId: 'g871-11', typeId: 'x-wing', side: 'Rebel', damage: 0 });
  check('a Rebel ship at Coruscant is a threat', term(H) > 0);
}
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log('all passed');
