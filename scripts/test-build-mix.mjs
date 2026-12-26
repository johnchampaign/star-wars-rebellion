// When one build icon can make more than one unit, the AI weighs them
// (SWR_BUILD_MIX) instead of taking the first on the list, which built Assault
// Tanks, TIE Strikers and Nebulon-Bs only once the other unit had run out.
// Run: node scripts/test-build-mix.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.SWR_BUILD_MIX = process.env.TEST_BUILD_MIX ?? '1';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const setup = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const AI = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const game = () => setup.createGame(data, { seed: 922, expansion: { enabled: true, roeUnits: true }, forcedBaseSystem: 'dagobah',
  forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'], forcedImperialLoyalty: ['rodia', 'saleucami', 'mustafar', 'mandalore', 'sullust'] });
const LEGAL = { E: { space: ['tie-fighter', 'tie-striker'], ground: ['stormtrooper', 'assault-tank'], circle: ['at-st', 'shield-bunker'] },
  R: { space: ['x-wing', 'y-wing', 'rebel-transport', 'u-wing'], ground: ['rebel-trooper', 'rebel-vanguard'], circle: ['airspeeder', 'golan-arms-turret'] } };
/** Offer `n` icons of one kind and return what the AI queued for them. */
function builds(G, side, type, n, shape = 'triangle') {
  const legal = LEGAL[side[0]][shape === 'circle' ? 'circle' : type];
  G.phase = 'Refresh';
  const picks = Array.from({ length: n }, () => ({ sourceSystemId: 'sullust', slot: 1, iconType: type, iconShape: shape, legalUnitTypes: legal }));
  G.refreshPaused = { logStart: G.turnLog.length, pendingBuildPicks: [{ side, picks, autoApplied: [] }] };
  G.pendingChoice = { kind: 'BuildPick', side, picks, autoApplied: [] };
  const from = G.turnLog.length;
  AI.seedAI(1);
  try { AI.stepOnce(G, side); } catch (e) { console.log('   ', e.message); }
  // The Refresh runs on after the pick, so read what was queued off the log.
  return G.turnLog.slice(from).filter((e) => e.kind === 'build-queue' && e.side === side).map((e) => e.payload.typeId).slice(0, n);
}
const count = (a, t) => a.filter((x) => x === t).length;

for (const [side, type, first, second] of [['Empire', 'ground', 'stormtrooper', 'assault-tank'], ['Empire', 'space', 'tie-fighter', 'tie-striker'], ['Rebel', 'ground', 'rebel-trooper', 'rebel-vanguard'], ['Rebel', 'space', 'x-wing', 'y-wing']]) {
  const got = builds(game(), side, type, 6);
  check(`${side}, 6 ${type} triangles: some ${second}, not all ${first}`, got.length === 6 && count(got, second) > 0 && count(got, first) < 6, got.join());
}
{
  const G = game();
  while (M.unitsAvailableInSupply(G, 'assault-tank') > 0) M.deployUnit(G, 'Empire', 'assault-tank', 'sullust');
  const got = builds(G, 'Empire', 'ground', 3);
  check('no tanks left: all Stormtroopers', count(got, 'stormtrooper') === 3, got.join());
}
check('a circle icon still builds an army unit, not a structure', builds(game(), 'Rebel', 'ground', 1, 'circle')[0] === 'airspeeder');
{
  // The hidden base is secret: what stands in it must not steer the Empire.
  const a = game(), b = game();
  for (const u of b.map.rebelBaseSpace.units) if (u.typeId === 'rebel-trooper') u.typeId = 'airspeeder';
  const v = (G) => ['stormtrooper', 'assault-tank'].map((t) => AI.buildUnitValue(G, 'Empire', t, 5)).join();
  check('units in a hidden base do not change the Empire\'s choice', v(a) === v(b));
}
{
  const V = (t, n) => AI.buildUnitValue(game(), 'Rebel', t, n);
  check('each copy owned makes the next worth less', V('x-wing', 6) < V('x-wing', 2));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
