// #867 — "is it possible to make the ai more aggressive, for example, that the
// rebel searches out a weak spot and crushes it with mon cal and more in round
// 4?" The AI Rebel only ever looked one activation ahead (is there a winnable
// fight next door right now?), so a stack two jumps from a weak Imperial world
// never went for it. The Rebel offensive planner (src/play/rebelPlanner.ts,
// SWR_REBEL_PLANNER) picks the target, gathers next to it, then strikes.
//
// Fixture: a Rebel stack two jumps from a lightly held Imperial production
// world, no missions or cards in play. Round 1: the top activation gathers the
// stack next to the target. Round 2: it strikes, and a fight starts there.
// Safety: no staging next to the hidden base, no plan once the base is
// revealed, no strike at a defence the force cannot beat.
//
// Run: node scripts/test-rebel-planner-867.mjs
process.env.SWR_REBEL_PLANNER ??= '1'; // SWR_REBEL_PLANNER=0 runs the control
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const AI = await import('../src/play/randomAI.ts');
const { deriveRebelStrikePlan, REBEL_PLANNER } = await import('../src/play/rebelPlanner.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'),
  actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'),
  tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

let uid = 0;
const unit = (typeId, side) => ({ instanceId: `t${String(++uid).padStart(6, '0')}`, typeId, side, damage: 0 });

function bfs(G, from) {
  const d = new Map([[from, 0]]); const q = [from];
  while (q.length) { const x = q.shift(); for (const y of G.catalog.adjacency[x] ?? []) if (!d.has(y)) { d.set(y, d.get(x) + 1); q.push(y); } }
  return d;
}

/** A target T (resources, not Coruscant), a staging S next to it, a source R
 *  next to S but NOT next to T, and a base B at least 3 jumps from S and T. */
function findTriple(G) {
  const sys = Object.keys(G.map.systems).filter((s) => s !== 'rebel-base-space' && !G.catalog.systems[s]?.isCoruscant && s !== 'coruscant');
  for (const T of sys) {
    if ((G.catalog.systems[T]?.resources?.length ?? 0) < 2) continue;
    const adjT = new Set(G.catalog.adjacency[T] ?? []);
    for (const S of adjT) {
      if (!sys.includes(S)) continue;
      for (const R of G.catalog.adjacency[S] ?? []) {
        if (R === T || adjT.has(R) || !sys.includes(R)) continue;
        const B = sys.find((b) => { const d = bfs(G, b); return d.get(S) >= 3 && d.get(T) >= 3 && d.get(R) >= 2; });
        if (B) return { T, S, R, B };
      }
    }
  }
  throw new Error('no fixture triple');
}

function fixture({ baseNextToStaging = false } = {}) {
  const G = createGame(data, { seed: 867, autoSetupUnits: true });
  const { T, S, R, B: farBase } = findTriple(G);
  const B = baseNextToStaging ? (G.catalog.adjacency[S] ?? []).find((x) => x !== T && x !== R && !(G.catalog.adjacency[T] ?? []).includes(x)) ?? farBase : farBase;
  for (const ss of Object.values(G.map.systems)) ss.units = [];
  G.rebelBaseSystemId = B; G.rebelBaseRevealed = false;
  G.map.systems[B].units.push(unit('rebel-trooper', 'Rebel'));
  G.map.systems[T].units.push(unit('stormtrooper', 'Empire'), unit('tie-fighter', 'Empire'));
  G.map.systems[T].loyalty = 'imperial';
  G.map.systems[R].units.push(unit('rebel-trooper', 'Rebel'), unit('rebel-trooper', 'Rebel'),
    unit('corellian-corvette', 'Rebel'), unit('x-wing', 'Rebel'), unit('x-wing', 'Rebel'));
  // An Imperial presence elsewhere so nothing reads "Empire has no units".
  const far = Object.keys(G.map.systems).find((x) => x !== T && x !== S && x !== R && x !== B && !(G.catalog.adjacency[T] ?? []).includes(x) && !(G.catalog.adjacency[S] ?? []).includes(x));
  G.map.systems[far].units.push(unit('star-destroyer', 'Empire'));
  // Leaders all free, no missions or cards to compete with the move.
  for (const side of ['rebel', 'empire']) {
    const f = G[side];
    for (const m of f.leadersOnMissions) f.leaderPool.push(...m.leaderIds);
    f.leadersOnMissions = [];
    for (const list of Object.values(f.leadersOnBoard)) f.leaderPool.push(...list);
    f.leadersOnBoard = {};
    f.actionHand = [];
  }
  G.rebel.objectiveHand = [];
  G.phase = 'Command'; G.currentPlayer = 'Rebel'; G.passedThisCommand = [];
  G.pendingChoice = undefined; G.pendingMission = undefined; G.pendingCombat = undefined;
  return { G, T, S, R, B };
}

const topActivation = (G) => AI.bestCommandAction(G, 'Rebel').filter((a) => a.kind === 'activate').sort((a, b) => b.score - a.score)[0];
const planOf = (G) => {
  const deps = {
    planned: (sid) => AI.plannedMoveOrders(G, 'Rebel', sid).map((o) => ({ fromSystemId: o.fromSystemId,
      units: o.unitInstanceIds.map((id) => G.map.systems[o.fromSystemId].units.find((u) => u.instanceId === id)).filter(Boolean) })),
    distFromBase: (sid) => bfs(G, G.rebelBaseSystemId).get(sid) ?? Infinity,
    objectiveMatches: () => 0,
  };
  return deriveRebelStrikePlan(G, deps);
};

console.log('[ the flag is on for this test ]');
check('SWR_REBEL_PLANNER is read', REBEL_PLANNER === true);

console.log('[ round 1: gather next to the weak spot ]');
const { G, T, S, R } = fixture();
console.log(`    target ${T}, staging ${S}, stack at ${R}, base ${G.rebelBaseSystemId}`);
const p1 = planOf(G);
check('the plan is to STAGE for the target', p1?.mode === 'STAGE' && p1.targetSystemId === T, JSON.stringify(p1));
check('…gathering on a system next to it', !!p1 && (G.catalog.adjacency[T] ?? []).includes(p1.stagingSystemId), JSON.stringify(p1));
const a1 = topActivation(G);
check('the top activation is the staging system', a1?.targetSystemId === p1?.stagingSystemId, JSON.stringify(a1));
check('executing it moves the stack', AI.tryCommandAction(G, 'Rebel', a1)
  && G.map.systems[p1.stagingSystemId].units.filter((u) => u.side === 'Rebel').length >= 4,
  JSON.stringify(G.map.systems[p1.stagingSystemId].units.map((u) => u.typeId)));

console.log('[ round 2: strike ]');
for (const list of Object.values(G.rebel.leadersOnBoard)) G.rebel.leaderPool.push(...list);
G.rebel.leadersOnBoard = {};
G.phase = 'Command'; G.currentPlayer = 'Rebel'; G.passedThisCommand = [];
const p2 = planOf(G);
check('the plan is now to STRIKE the target', p2?.mode === 'STRIKE' && p2.targetSystemId === T, JSON.stringify(p2));
const a2 = topActivation(G);
check('the top activation is the target', a2?.targetSystemId === T, JSON.stringify(a2));
const logLen = G.turnLog.length;
AI.tryCommandAction(G, 'Rebel', a2);
check('a fight starts at the target', G.turnLog.slice(logLen).some((e) => e.kind === 'combat-begin' && e.payload?.systemId === T)
  || G.pendingCombat?.systemId === T, G.turnLog.slice(logLen).map((e) => e.kind).join(','));

console.log('[ safety ]');
{
  const f = fixture({ baseNextToStaging: true });
  const p = planOf(f.G);
  check('never stages on a system next to the hidden base', !p || p.mode !== 'STAGE'
    || !(f.G.catalog.adjacency[f.G.rebelBaseSystemId] ?? []).includes(p.stagingSystemId) && p.stagingSystemId !== f.G.rebelBaseSystemId,
    JSON.stringify({ p, base: f.G.rebelBaseSystemId }));
}
{
  const f = fixture();
  f.G.rebelBaseRevealed = true;
  check('no plan once the base is revealed', planOf(f.G) === null);
}
{
  const f = fixture();
  f.G.map.systems[f.T].units.push(unit('star-destroyer', 'Empire'), unit('at-at', 'Empire'));
  const p = planOf(f.G);
  check('no plan against a defence the stack cannot beat', !p || p.targetSystemId !== f.T, JSON.stringify(p));
}

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
