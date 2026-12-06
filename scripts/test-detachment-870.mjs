// Player report #870 (and #868, #855, #856): the AI Empire moved everything in
// reach into one stack. On the reporter's board Palpatine took Mygeeto with 12
// units from two systems: the Death Star, 5 TIEs, 4 stormtroopers, an assault
// carrier and an AT-ST, leaving Ord Mantell on 2 stormtroopers. Mygeeto was an
// empty neutral world: one carrier and a trooper would have taken it.
// SWR_DETACHMENT: while the base is hidden, a move that is not a fight sends a
// detachment from ONE neighbouring system (up to 2 ground, 2 fighters, the
// smallest carrier that holds them). The fixture is the reporter's board just
// after the move; the test winds it back.
// Run: node scripts/test-detachment-870.mjs
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(import.meta.url);
const ROOT = join(dirname(HERE), '..');
const mode = process.env.DETACH_TEST_MODE;

if (!mode) {
  // Parent: run each arm in a child, since the flag is read at module load.
  let pass = 0, fail = 0;
  for (const [m, flag] of [['on', '1'], ['off', '0']]) {
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, DETACH_TEST_MODE: m, SWR_DETACHMENT: flag }, encoding: 'utf8' });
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
const raw = readFileSync(join(ROOT, 'scripts/fixtures/detachment-870.json'), 'utf8');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

const FROM_DANTOOINE = ['u1000099', 's100056', 's100057', 's100058', 's100059', 's100060', 'u1000116'];
const FROM_ORD = ['s100072', 's100078', 's100062', 's100084', 's100090'];
/** The board before Palpatine's move: units home, Mygeeto empty and neutral. */
function before() {
  const G = codec.decode(raw, setup.buildCatalog(data));
  const my = G.map.systems.mygeeto;
  for (const [ids, home] of [[FROM_DANTOOINE, 'dantooine'], [FROM_ORD, 'ord-mantell']]) {
    for (const id of ids) {
      const i = my.units.findIndex((u) => u.instanceId === id);
      G.map.systems[home].units.push(...my.units.splice(i, 1));
    }
  }
  my.subjugated = false;
  delete G.empire.leadersOnBoard.mygeeto;
  G.empire.leaderPool.push('emperor-palpatine');
  G.currentPlayer = 'Empire';
  return G;
}
const unitsOf = (G, orders) => orders.flatMap((o) => o.unitInstanceIds.map((id) =>
  ({ from: o.fromSystemId, u: G.map.systems[o.fromSystemId].units.find((x) => x.instanceId === id) })));
const T = (G, x) => G.catalog.unitTypes[x.u.typeId];
const isGround = (t) => t.theater === 'ground' && t.class !== 'structure';
/** Every order must be a legal lift: passengers fit the carriers it brings. */
function legal(G, orders) {
  return orders.every((o) => {
    const us = unitsOf(G, [o]); let cap = 0, pax = 0;
    for (const x of us) { const t = T(G, x); cap += t.transport.capacity; if (isGround(t) || t.transport.restriction) pax++; }
    return pax <= cap;
  });
}

const G = before();
check('rewound board: Mygeeto empty, 12 units back home',
  G.map.systems.mygeeto.units.length === 0
  && G.map.systems.dantooine.units.filter((u) => u.side === 'Empire').length === 8
  && G.map.systems['ord-mantell'].units.length === 7);
const orders = AI.plannedMoveOrders(G, 'Empire', 'mygeeto');
const moved = unitsOf(G, orders);
if (mode === 'off') {
  console.log('#870 control (SWR_DETACHMENT=0)');
  check('control reproduces the report: all 12 units from both systems', moved.length === 12 && orders.length === 2,
    `${moved.length} units, ${orders.length} orders`);
  check('control drags the Death Star along', moved.some((x) => x.u.typeId === 'death-star'));
} else {
  console.log('#870 detachment (SWR_DETACHMENT=1)');
  check('detachment applies to an empty neutral world', AI.detachmentApplies(G, 'mygeeto'));
  check('one source only', orders.length === 1, JSON.stringify(orders.map((o) => o.fromSystemId)));
  const ground = moved.filter((x) => isGround(T(G, x))).length;
  const fighters = moved.filter((x) => T(G, x).transport.restriction).length;
  const carriers = moved.filter((x) => T(G, x).transport.capacity > 0);
  check('brings ground to take the world (1-2)', ground >= 1 && ground <= 2, `ground=${ground}`);
  check('at most 2 fighters', fighters <= 2, `fighters=${fighters}`);
  check('one carrier, and not the Death Star', carriers.length === 1 && carriers[0].u.typeId !== 'death-star',
    carriers.map((x) => x.u.typeId).join(','));
  check('5 units or fewer', moved.length <= 5, `${moved.length}`);
  check('the lift is legal', legal(G, orders));
  const src = orders[0]?.fromSystemId;
  const left = (sid) => G.map.systems[sid].units.filter((u) => u.side === 'Empire'
    && !moved.some((x) => x.u.instanceId === u.instanceId) && isGround(G.catalog.unitTypes[u.typeId])).length;
  check('Ord Mantell keeps more than the 2 stormtroopers the report left', left('ord-mantell') > 2, `${left('ord-mantell')} (source ${src})`);
  check('the Death Star stays at Dantooine', !moved.some((x) => x.u.typeId === 'death-star'));

  console.log('#870 exemptions');
  {
    const H = before();
    H.map.systems.mygeeto.units.push({ instanceId: 'rx1', typeId: 'rebel-trooper', side: 'Rebel', damage: 0 });
    check('a fight brings the full force', !AI.detachmentApplies(H, 'mygeeto')
      && unitsOf(H, AI.plannedMoveOrders(H, 'Empire', 'mygeeto')).length >= 11);
  }
  {
    const H = before(); H.rebelBaseRevealed = true;
    check('a revealed base turns it off', !AI.detachmentApplies(H, 'mygeeto'));
  }
  {
    const H = before();
    H.map.systems['ord-mantell'].units.push({ instanceId: 'rx2', typeId: 'x-wing', side: 'Rebel', damage: 0 });
    H.map.systems.coruscant.units = H.map.systems.coruscant.units.filter((u) => u.side === 'Empire');
    const corAdj = H.catalog.adjacency.coruscant;
    H.map.systems[corAdj[0]].units.push({ instanceId: 'rx3', typeId: 'x-wing', side: 'Rebel', damage: 0 });
    check('defending a threatened Coruscant is exempt', !AI.detachmentApplies(H, 'coruscant'));
  }
  {
    // Superlaser Online in hand: the Death Star goes along (it must move to fire).
    const H = before();
    H.empire.missionHand = [...(H.empire.missionHand ?? []), 'superlaser-online'];
    const o = AI.plannedMoveOrders(H, 'Empire', 'mygeeto');
    const ds = unitsOf(H, o).some((x) => x.u.typeId === 'death-star');
    const src = o.map((x) => x.fromSystemId);
    // The detachment's one source may not be Dantooine; check the station's own source.
    const H2 = before();
    H2.empire.missionHand = [...(H2.empire.missionHand ?? []), 'superlaser-online'];
    H2.map.systems['ord-mantell'].units = [];
    const o2 = AI.plannedMoveOrders(H2, 'Empire', 'mygeeto');
    check('with Superlaser Online in hand, the Death Star flies with the detachment',
      unitsOf(H2, o2).some((x) => x.u.typeId === 'death-star') && legal(H2, o2), JSON.stringify(o2) + ' (first board: ' + ds + ' from ' + src + ')');
  }
  {
    // Every legal Empire move on this board stays a legal lift.
    const H = before();
    const bad = Object.keys(H.map.systems).filter((sid) => !legal(H, AI.plannedMoveOrders(H, 'Empire', sid)));
    check('every planned move on the board is a legal lift', bad.length === 0, bad.join(','));
  }
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
