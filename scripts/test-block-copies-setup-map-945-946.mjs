// #945 — two Defensive Formations in hand, two damage assigned: both may be
// played (RR p.5 step 4: "can play tactic cards to block damage"). The battle
// board only ever offered one copy.
// #946 — a starting unit's destinations, shared by the setup panel's buttons and
// the clickable map, must be exactly what the engine accepts.
// Run: node scripts/test-block-copies-setup-map-945-946.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
globalThis.window = { innerWidth: 1280, innerHeight: 800, addEventListener() {}, removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };
// Vite's loader, not tsx: the battle board reads import.meta.env. No port is opened.
const vite = await createServer({
  root: ROOT, configFile: false, plugins: [react()], appType: 'custom', logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
const load = (p) => vite.ssrLoadModule(p);
const { createGame } = await load('/src/engine/setup.ts');
const M = await load('/src/engine/mechanics.ts');
const combat = await load('/src/engine/combat.ts');
const phases = await load('/src/engine/phases.ts');
const { planBlocks } = await load('/src/play/blockPlan.ts');
const { setupTargets } = await load('/src/play/setupTargets.ts');

const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const eq = (n, got, want) => check(n, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);

const DF = 'space-defensive-formation', OM = 'space-outmaneuver', CH = 'space-critical-hit';
const plan = (hand, free, sacs) => {
  const p = planBlocks(hand, 'space', free, sacs);
  return { play: p.blockCardIds, discard: p.sacrificeCardIds, block: p.blockCount };
};

console.log('[ #945: which block cards can be played together ]');
eq('two Defensive Formations block 2', plan([DF, DF], 2, []), { play: [DF, DF], discard: [], block: 2 });
eq('three block 3', plan([DF, DF, DF], 3, []), { play: [DF, DF, DF], discard: [], block: 3 });
eq('never more copies than are held', plan([DF, CH], 5, []), { play: [DF], discard: [], block: 1 });
eq('nothing ticked plays nothing', plan([DF, DF, OM], 0, []), { play: [], discard: [], block: 0 });
eq('#750: discard one copy, play the other', plan([OM, DF, DF], 2, [DF]), { play: [DF, OM], discard: [DF], block: 3 });
eq('a lone copy cannot do both jobs', plan([OM, DF], 1, [DF]), { play: [OM], discard: [DF], block: 2 });
eq('#565: a second Outmaneuver can be the discard', plan([OM, OM], 0, [OM]), { play: [OM], discard: [OM], block: 2 });
eq('two Outmaneuvers with two discards block 4', plan([OM, OM, CH, DF], 1, [CH, DF]), { play: [OM, OM], discard: [CH, DF], block: 4 });
eq('Outmaneuver alone has nothing to discard', plan([OM], 0, [CH]), { play: [], discard: [], block: 0 });
eq('...and is not offered', planBlocks([OM], 'space', 0, []).nextPaidOptions, []);
eq('its discard choices list a duplicate once', planBlocks([OM, DF, DF, CH], 'space', 0, []).nextPaidOptions, [DF, CH]);

/** A space battle paused at the defender's block window with `cards` in hand. */
function blockWindow(cards) {
  for (const seed of [11, 23, 41, 77, 101, 203, 311, 404]) {
    const G = createGame(data, {
      seed, forcedBaseSystem: 'sullust', forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'],
      forcedImperialLoyalty: ['alderaan', 'malastare', 'mygeeto', 'rodia', 'utapau'],
    });
    for (let i = 0; i < 3; i++) M.deployUnit(G, 'Empire', 'star-destroyer', 'felucia');
    for (let i = 0; i < 4; i++) M.deployUnit(G, 'Rebel', 'mon-cala-cruiser', 'felucia');
    combat.beginCombat(G, 'Empire', 'malastare', 'felucia');
    for (let i = 0; i < 60 && G.pendingCombat; i++) {
      const ch = G.pendingChoice;
      if (!ch) combat.runCombat(G);
      else if (ch.kind === 'CombatAddLeaderPick') combat.resolveCombatAddLeaderPick(G, null);
      else if (ch.kind === 'SpecialDieSpend') combat.resolveSpecialDieSpend(G, { draws: 0, playCardIds: [] });
      else if (ch.kind === 'CombatAttackerTactics') combat.resolveCombatAttackerTactics(G, { damageBoostCardIds: [] });
      else if (ch.kind === 'CombatAssignDamage') {
        combat.resolveCombatAssignDamage(G, ch.hits.map((_, k) => (ch.targetsByHit[k] ?? [])[0] ?? null));
      } else break;
    }
    const c = G.pendingCombat, ch = G.pendingChoice;
    if (ch?.kind !== 'CombatDefenderTactics' || ch.incomingHits < 2) continue;
    const hand = c.pendingAttack.side === c.attackerSide ? c.defenderHand : c.attackerHand;
    hand.splice(0, hand.length, ...cards);
    ch.hand = [...cards];
    return { G, ch, hand, pa: c.pendingAttack };
  }
  return null;
}
const damageOf = (G, ids) => ids.map((id) => G.map.systems.felucia.units.find((x) => x.instanceId === id)?.damage ?? 'dead');

console.log('\n[ #945: the engine blocks once per copy ]');
{
  const w = blockWindow([DF, DF]);
  check('reached a block window with 2+ damage assigned', !!w);
  if (w) {
    const { G, ch, hand, pa } = w;
    const before = ch.assigned.map((a) => a.damage);
    const p = planBlocks(ch.hand, 'space', 2, []);
    combat.resolveCombatDefenderTactics(G, { blockCardIds: p.blockCardIds, sacrificeCardIds: p.sacrificeCardIds });
    eq('both cards left the hand', hand.filter((x) => x === DF), []);
    eq('both are credited', pa.tacticsPlayed.filter((t) => t.card === DF).length, 2);
    if (ch.incomingHits === 2) {
      eq('no damage landed', damageOf(G, ch.assigned.map((a) => a.unitId)), before);
    } else {
      eq('two blocks applied', pa.pendingAssignment?.blocksApplied ?? 2, 2);
    }
  }
}

console.log('\n[ #945: the battle board offers every copy ]');
{
  const { CombatBoardLive } = await load('/src/play/CombatBoardLive.tsx');
  const boxes = (cards) => {
    const w = blockWindow(cards);
    const html = renderToStaticMarkup(createElement(CombatBoardLive, { G: w.G, humanSide: w.ch.side, onPersist: () => {} }));
    const panel = html.slice(html.indexOf('Defender tactics:'));
    return { boxes: (panel.match(/type="checkbox"/g) ?? []).length, free: (panel.match(/free block 1/g) ?? []).length };
  };
  eq('two Defensive Formations: two tick boxes', boxes([DF, DF]), { boxes: 2, free: 2 });
  eq('one: one tick box', boxes([DF]), { boxes: 1, free: 1 });
  eq('two plus Outmaneuver: three', boxes([DF, OM, DF]), { boxes: 3, free: 2 });
}

console.log('\n[ #946: setup destinations match the engine, unit by unit ]');
const roe = { enabled: true, roeUnits: true, roeMissions: true };
for (const [label, expansion] of [['base game', undefined], ['Rise of the Empire', roe]]) {
  for (const side of ['Empire', 'Rebel']) {
    const G = createGame(data, { seed: 5, autoSetupUnits: false, ...(expansion ? { expansion } : {}) });
    if (side === 'Rebel' && G.pendingRebelBasePick?.length) phases.pickRebelBase(G, G.pendingRebelBasePick[0]);
    let wrong = [], placed = 0;
    const everywhere = [...Object.keys(G.map.systems), 'rebel-base-space'];
    while (G.pendingDeployment?.[side]?.length > 0 && placed < 60) {
      const typeId = G.pendingDeployment[side][0];
      const offered = new Set(setupTargets(G, side, typeId).map((t) => t.id));
      for (const id of everywhere) {
        const trial = structuredClone(G);
        const ok = phases.setupDeployUnit(trial, side, typeId, id).ok;
        if (ok !== offered.has(id)) wrong.push(`${typeId}@${id}: engine ${ok}`);
      }
      if (wrong.length > 0) break;
      const pick = [...offered][placed % offered.size];
      if (!phases.setupDeployUnit(G, side, typeId, pick).ok) { wrong.push(`could not place ${typeId}@${pick}`); break; }
      placed++;
    }
    check(`${label}, ${side}: ${placed} units, offered = accepted`, wrong.length === 0 && placed > 3, wrong.slice(0, 5).join('; '));
  }
}

await vite.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
