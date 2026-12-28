// #896 — "App won't let me undo last placements. Shield Gen and x wing."
// (online game against a person)
//
// The deploy picker's Undo restored a local snapshot of the board. Offline that
// IS the game; online the server owns the state, so the next poll put the units
// straight back and the button did nothing. Undo is now an engine move
// (undoDeployUnit) the server applies: it takes this side's last deploy-step
// action back and offers the unit again.
//
// Pins: a placement and a "leave on build queue" are both restored exactly;
// undo never reaches the other side's picks or past the end of the step; a
// placement that told someone something (the Empire landing on the hidden
// base) is final; the move goes through the online adapter and both seats'
// views; and the last-unit check still answers on a redacted view.
// Run: node scripts/test-deploy-undo-online-896.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api');
register();

const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const phases = await import('../src/engine/phases.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
const { endsDeployStep } = await import('../src/play/deployFinalCheck.ts');

const loadJson = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = {
  systems: loadJson('systems.json'), adjacency: loadJson('adjacency.json'),
  leaders: loadJson('leaders.json'), actions: loadJson('actions.json'),
  missions: loadJson('missions.json'), objectives: loadJson('objectives.json'),
  tactics: loadJson('tactics.json'), probes: loadJson('probes.json'),
};

let pass = 0, fail = 0;
const check = (n, ok, x = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + x}`); ok ? pass++ : fail++; };

/** Fresh game driven to the first DeployUnitPick of the turn-1 Refresh. The
 *  Rebel deploys first; `stopAt` says whose pick to stop on. */
function toDeploy(seed, rebelUnits, empireUnits, stopAt) {
  const G = createGame(data, { seed });
  for (const t of rebelUnits) M.buildToQueue(G, 'Rebel', t, 1);
  for (const t of empireUnits) M.buildToQueue(G, 'Empire', t, 1);
  phases.skipAssignment(G, 'Rebel'); phases.skipAssignment(G, 'Empire');
  phases.pass(G, 'Rebel'); phases.pass(G, 'Empire');
  for (let i = 0; i < 80 && G.pendingChoice; i++) {
    const pc = G.pendingChoice;
    if (pc.kind === 'RecruitActionCardPick') { phases.resolveRecruitActionCardPick(G, pc.drawnIds[0]); continue; }
    if (pc.kind === 'RecruitLeaderPick') { phases.resolveRecruitLeaderPick(G, pc.candidates[0]); continue; }
    if (pc.kind === 'BuildPick') { phases.resolveBuildPicks(G, (pc.picks ?? []).map(() => '')); continue; }
    if (pc.kind === 'DeployUnitPick' && pc.side !== stopAt) { phases.resolveDeployUnitPick(G, pc.candidates[0]); continue; }
    break;
  }
  return G;
}
/** Everything that matters about the position: not the log (undo appends to
 *  it) and not the history list itself. */
const fingerprint = (G) => {
  const { catalog, turnLog, ...rest } = G; void catalog; void turnLog;
  const c = structuredClone(rest);
  if (c.refreshPaused) delete c.refreshPaused.deployHistory;
  // The Empire's "can't be the base" list is filled in lazily from what it
  // already knows (its own probe cards, its own garrisons) whenever the board
  // is re-checked; a re-check is not a change to the position.
  delete c.empireSearchedRuledOut;
  return JSON.stringify(c);
};
const unitsOf = (G, side) => {
  const out = [];
  for (const [sid, ss] of Object.entries(G.map.systems)) for (const u of ss.units) if (u.side === side) out.push(`${sid}:${u.typeId}`);
  for (const u of G.map.rebelBaseSpace.units) if (u.side === side) out.push(`base:${u.typeId}`);
  return out.sort().join(',');
};

console.log('\n[ the reporter: Rebel places a Shield Generator and an X-wing, then wants them back ]');
{
  const G = toDeploy(896, ['shield-generator', 'x-wing', 'rebel-trooper'], [], 'Rebel');
  check('reached the Rebel deploy step', G.pendingChoice?.kind === 'DeployUnitPick' && G.pendingChoice.side === 'Rebel',
    `pendingChoice=${G.pendingChoice?.kind}/${G.pendingChoice?.side}`);
  check('nothing to undo before the first placement', phases.deployUndoDepth(G, 'Rebel') === 0);
  check('undo is refused then', phases.undoDeployUnit(G).ok === false);

  const s0 = fingerprint(G), u0 = unitsOf(G, 'Rebel');
  const first = G.pendingChoice.typeId;
  phases.resolveDeployUnitPick(G, G.pendingChoice.candidates[0]);
  const s1 = fingerprint(G);
  const second = G.pendingChoice.typeId;
  phases.resolveDeployUnitPick(G, G.pendingChoice.candidates[0]);
  check('two placements can be taken back', phases.deployUndoDepth(G, 'Rebel') === 2, `depth=${phases.deployUndoDepth(G, 'Rebel')}`);
  check('the Empire has nothing to undo on the Rebel\'s step', phases.deployUndoDepth(G, 'Empire') === 0);

  let r = phases.undoDeployUnit(G);
  check('undo of the second placement succeeds', r.ok, r.reason);
  check('the board is exactly as it was after the first', fingerprint(G) === s1);
  check('that unit is offered again', G.pendingChoice?.kind === 'DeployUnitPick' && G.pendingChoice.typeId === second,
    `offered=${G.pendingChoice?.typeId}`);
  r = phases.undoDeployUnit(G);
  check('undo of the first placement succeeds', r.ok, r.reason);
  check('the board is exactly as it was before any placement', fingerprint(G) === s0);
  check('no Rebel unit was left behind', unitsOf(G, 'Rebel') === u0);
  check('the first unit is offered again', G.pendingChoice?.typeId === first, `offered=${G.pendingChoice?.typeId}`);
  check('and there is nothing further to undo', phases.undoDeployUnit(G).ok === false);

  // The step still plays out normally afterwards.
  let guard = 0;
  while (G.pendingChoice?.kind === 'DeployUnitPick' && guard++ < 60) phases.resolveDeployUnitPick(G, G.pendingChoice.candidates[0]);
  check('the step then finishes as usual', G.phase === 'Assignment', `phase=${G.phase}`);
  const added = unitsOf(G, 'Rebel').split(',').length - u0.split(',').length;
  check('the queued units ended up on the board', added >= 3, `added=${added}`);
  const rep = (G.refreshReports ?? []).filter((x) => x.side === 'Rebel').pop();
  check('the Refresh report counts each unit once, undone placements not at all',
    rep?.deployed?.length === added, `deployed=${rep?.deployed?.length} added=${added}`);
  check('nothing can be undone once the step is over', phases.undoDeployUnit(G).ok === false);
}

console.log('\n[ a unit left on the build queue comes back too ]');
{
  const G = toDeploy(897, ['x-wing', 'x-wing', 'rebel-trooper'], [], 'Rebel');
  const s0 = fingerprint(G);
  phases.declineDeployUnit(G);
  check('the declined unit sits on build space 1', G.rebel.buildQueue[1].includes('x-wing'));
  const r = phases.undoDeployUnit(G);
  check('undo succeeds', r.ok, r.reason);
  check('the position is restored exactly', fingerprint(G) === s0);
}

console.log('\n[ the 2-per-system limit is given back ]');
{
  const G = toDeploy(898, ['rebel-trooper', 'rebel-trooper', 'rebel-trooper'], [], 'Rebel');
  const sid = G.pendingChoice.candidates[0];
  phases.resolveDeployUnitPick(G, sid);
  phases.resolveDeployUnitPick(G, sid);
  check('the system is full after two', !G.pendingChoice.candidates.includes(sid));
  phases.undoDeployUnit(G);
  check('after an undo it takes a unit again', G.pendingChoice.candidates.includes(sid));
}

console.log('\n[ the Empire cannot reach back into the Rebel\'s placements ]');
{
  const G = toDeploy(899, ['x-wing'], ['tie-fighter', 'stormtrooper'], 'Empire');
  check('on the Empire\'s pick, with a Rebel placement behind it',
    G.pendingChoice?.side === 'Empire' && (G.refreshPaused?.deployHistory ?? []).some((e) => e.side === 'Rebel'));
  const before = fingerprint(G);
  check('undo is refused', phases.undoDeployUnit(G).ok === false);
  check('and changes nothing', fingerprint(G) === before);
}

console.log('\n[ a placement that reveals the base is final ]');
{
  const G = toDeploy(900, [], ['stormtrooper', 'stormtrooper'], 'Empire');
  const pc = G.pendingChoice;
  // Move the hidden base under one of the Empire's legal targets.
  const target = pc.candidates.find((c) => G.map.systems[c] && !G.map.systems[c].units.some((u) => u.side === 'Empire'))
    ?? pc.candidates[0];
  G.rebelBaseSystemId = target;
  G.rebelBaseRevealed = false;
  phases.resolveDeployUnitPick(G, target);
  if (G.rebelBaseRevealed) {
    check('landing on the base revealed it', true);
    check('that placement cannot be taken back', phases.deployUndoDepth(G, 'Empire') === 0 && phases.undoDeployUnit(G).ok === false);
  } else {
    check('(base not revealed by this board; placement stays undoable)', phases.deployUndoDepth(G, 'Empire') === 1);
  }
}

console.log('\n[ through the online adapter ]');
{
  let G = toDeploy(901, ['x-wing', 'rebel-trooper', 'rebel-trooper'], [], 'Rebel');
  const s0 = fingerprint(G);
  G = rebellionAdapter.applyAction(G, { kind: 'resolveDeployUnitPick', systemId: G.pendingChoice.candidates[0] }, 'Rebel');
  const rebelView = rebellionAdapter.viewFor(G, 'Rebel');
  const empireView = rebellionAdapter.viewFor(G, 'Empire');
  check('the Rebel\'s own view shows one undo available', phases.deployUndoDepth(rebelView, 'Rebel') === 1);
  check('the Empire\'s view offers it none', phases.deployUndoDepth(empireView, 'Empire') === 0);
  check('the last-unit check answers on the redacted view', endsDeployStep(rebelView, rebelView.pendingChoice.candidates[0]) === false);
  check('it is not the Empire\'s move, so the server refuses anything it sends',
    rebellionAdapter.canAct(G, 'Empire') === false && rebellionAdapter.canAct(G, 'Rebel') === true);
  G = rebellionAdapter.applyAction(G, { kind: 'undoDeployUnit' }, 'Rebel');
  check('the Rebel\'s undo restores the position', fingerprint(G) === s0);
  const seen = rebellionAdapter.viewFor(G, 'Empire').turnLog.some((e) => e.kind === 'deploy-undone');
  check('the opponent\'s log records the take-back', seen);
  // Last unit on the redacted view.
  while (G.pendingChoice?.kind === 'DeployUnitPick' && (G.refreshPaused.pendingDeployPicks ?? []).length > 1) {
    G = rebellionAdapter.applyAction(G, { kind: 'resolveDeployUnitPick', systemId: G.pendingChoice.candidates[0] }, 'Rebel');
  }
  // Seen by whoever places it (the Empire here): only the owner is sent the options.
  const v = rebellionAdapter.viewFor(G, G.pendingChoice.side);
  check('the final unit is flagged on the redacted view', endsDeployStep(v, v.pendingChoice.candidates[0]) === true);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
