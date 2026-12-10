import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'tsx/esm/api';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const M = await import('../src/engine/mechanics.ts');
const { encodeFull, decode } = await import('../src/engine/codec.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
const { BoardActionOverlay, OpponentActionRecap } = await import('../src/play/OpponentActionRecap.tsx');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map(name => [name, JSON.parse(readFileSync(new URL(`../assets/${name}.json`, import.meta.url), 'utf8'))]));
function game() {
  const G = createGame(data, { seed: 894, autoSetupUnits: true, expansion: { enabled: true } });
  G.phase = 'Command';
  G.currentPlayer = 'Rebel';
  G.rebelBaseSystemId = 'dantooine';
  G.empire.actionHand = [];
  G.rebel.actionHand = [];
  return G;
}
function attempt(G, mission) {
  G.rebel.leadersOnMissions.push({ missionId: mission, leaderIds: ['mon-mothma'] });
  assert.equal(phases.revealMission(G, 'Rebel', mission, 'naboo').ok, true);
  if (G.pendingChoice?.kind === 'OpposeMission') assert.equal(phases.resolveOpposition(G, null).ok, true);
}
function online(G, side) {
  return redactStateForViewer(decode(encodeFull(G), G.catalog), side);
}

{
  const G = game();
  G.currentPlayer = 'Empire';
  for (const s of Object.values(G.map.systems)) s.units = [];
  const target = 'coruscant';
  const origins = G.catalog.adjacency[target].filter(s => s !== G.rebelBaseSystemId).slice(0, 2);
  assert.equal(origins.length, 2);
  const orders = origins.map(from => {
    M.deployUnit(G, 'Empire', 'star-destroyer', from);
    return { fromSystemId: from, unitInstanceIds: G.map.systems[from].units.map(u => u.instanceId) };
  });
  assert.equal(phases.activateSystem(G, 'Empire', 'darth-vader', target, orders).ok, true);
  assert.equal(phases.acknowledgeReport(G, 'activation').ok, true);
  const view = online(G, 'Rebel');
  const move = view.boardActions.at(-1);
  assert.equal(move.kind, 'move');
  assert.deepEqual(move.moves, origins.map(fromSystemId => ({ fromSystemId, units: [{ typeId: 'star-destroyer', count: 1 }] })));
  const systems = new Map(data.systems.systems.map(s => [s.id, s]));
  const overlay = renderToStaticMarkup(createElement('svg', null,
    createElement(BoardActionOverlay, { action: move, systems, scale: 1 })));
  assert.equal((overlay.match(/marker-end=/g) ?? []).length, 2);
  const markup = renderToStaticMarkup(createElement(OpponentActionRecap, {
    history: view.boardActions, viewer: 'Rebel', catalog: view.catalog, children: () => null,
  }));
  assert.match(markup, /Last opponent action/);
  for (const from of origins) assert.ok(markup.includes(G.catalog.systems[from].name));
  assert.match(markup, /Star Destroyer/);
}
{
  const G = game();
  G.map.systems.naboo.units = [];
  G.map.systems.naboo.loyalty = 'neutral';
  attempt(G, 'build-alliance');
  const action = online(G, 'Empire').boardActions.at(-1);
  assert.equal(action.result, 'auto-success');
  assert.deepEqual(action.effects, [{ kind: 'loyalty', system: 'naboo', value: 'rebel' }]);
}
{
  let G = game();
  G.map.systems.naboo.units = [];
  G.map.systems.naboo.loyalty = 'rebel';
  G.map.systems.naboo.subjugated = false;
  G.rebel.buildQueue = { 1: ['x-wing', 'x-wing'], 2: [], 3: [] };
  attempt(G, 'safe-haven');
  assert.equal(G.pendingChoice?.kind, 'SafeHavenPick');
  const before = online(G, 'Empire').boardActions.at(-1);
  assert.deepEqual(before.effects, []);
  assert.equal(phases.acknowledgeReport(G, 'mission').ok, true);
  G = decode(encodeFull(G), G.catalog);
  assert.equal(phases.resolveSafeHavenPick(G, [0, 1]).ok, true);
  const after = online(G, 'Empire').boardActions.at(-1);
  assert.equal(after.id, before.id);
  assert.deepEqual(after.effects, [{ kind: 'placed', system: 'naboo', unit: 'x-wing', count: 2 }]);
}
{
  const G = game();
  delete G.boardActions; // previous save version
  M.buildToQueue(G, 'Rebel', 'x-wing', 1);
  M.deployUnit(G, 'Rebel', 'x-wing', 'rebel-base-space');
  M.deployUnit(G, 'Rebel', 'x-wing', G.rebelBaseSystemId);
  M.drawMission(G, 'Rebel');
  assert.deepEqual(online(G, 'Empire').boardActions ?? [], []);
  M.deployUnit(G, 'Rebel', 'x-wing', 'naboo');
  const action = online(G, 'Empire').boardActions.at(-1);
  assert.equal(action.kind, 'placement');
  assert.deepEqual(action.units, [{ typeId: 'x-wing', count: 1 }]);
}
console.log('Opponent board recap passed: moves, SVG routes, dismissal, reconnect, placement, immediate and delayed mission effects, and hidden information.');
