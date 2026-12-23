// #913 — "Undo button doesn't work during setup deployment." (online, Empire)
//
// The Setup panel's Undo restored a local snapshot of the board. Offline that
// IS the game; online the server owns the state, so nothing was sent and the
// next poll put the unit straight back. Online now never snapshots: Undo sends
// a setupUndoDeployUnit move for setupUndoTarget(), and Reset sends one per
// placed unit. This pins that the target is always one the server accepts,
// including after an auto-fill (which logs no per-unit placements) and with
// the Death Star under construction's escort, and that the online shim really
// submits the move.
// Run: node scripts/test-setup-undo-online-913.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api');
register();

const { createGame } = await import('../src/engine/setup.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
const { makeOnlinePhases } = await import('../src/online/onlineEngine.ts');
const { setupUndoTarget, setupPlacedUnits } = await import('../src/play/setupUndo.ts');

const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = {
  systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'),
  actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'),
  tactics: j('tactics.json'), probes: j('probes.json'),
};

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { console.log(`  ✓ ${name}`); pass++; }
  else { console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); fail++; }
};
const fresh = (seed) => createGame(data, { seed, autoSetupUnits: false });
const apply = (G, a, side) => Object.assign(G, rebellionAdapter.applyAction(G, a, side));
const pending = (G, s) => G.pendingDeployment?.[s]?.length ?? 0;

console.log('\n[ the online shim submits the take-back instead of touching local state ]');
{
  const sent = [];
  const ph = makeOnlinePhases(async (a) => { sent.push(a); }, () => true);
  ph.setupUndoDeployUnit({}, 'Empire', 'tie-fighter', 'coruscant');
  check('setupUndoDeployUnit goes to the server', sent.length === 1 && sent[0].kind === 'setupUndoDeployUnit'
    && sent[0].typeId === 'tie-fighter' && sent[0].systemId === 'coruscant', JSON.stringify(sent));
}

for (const side of ['Empire', 'Rebel']) {
  for (const seed of [1, 7, 13]) {
    console.log(`\n[ ${side}, seed ${seed}: auto-fill, then Undo until nothing is left ]`);
    const G = fresh(seed);
    const total = pending(G, side);
    apply(G, { kind: 'setupAutoFill' }, side);
    check('auto-fill placed everything', pending(G, side) === 0, `left=${pending(G, side)}`);
    let steps = 0, refused = 0;
    for (; steps < 80; steps++) {
      const t = setupUndoTarget(G, side);
      if (!t) break;
      const before = pending(G, side);
      try { apply(G, { kind: 'setupUndoDeployUnit', typeId: t.typeId, systemId: t.systemId }, side); }
      catch { refused++; break; }
      if (pending(G, side) <= before) { refused++; break; }
    }
    check('every Undo target is accepted by the server', refused === 0, `refused after ${steps} steps`);
    check('all units are back to place', pending(G, side) === total && setupPlacedUnits(G, side).length === 0,
      `pending=${pending(G, side)}/${total} onBoard=${setupPlacedUnits(G, side).length}`);
  }
}

console.log('\n[ hand placement: Undo takes back the most recent one ]');
{
  const G = fresh(5);
  apply(G, { kind: 'setupAutoFill' }, 'Empire');
  // Pull one unit back, then place it again by hand: that is now the latest.
  const t = setupUndoTarget(G, 'Empire');
  apply(G, { kind: 'setupUndoDeployUnit', typeId: t.typeId, systemId: t.systemId }, 'Empire');
  const back = G.pendingDeployment.Empire.find((x) => x !== 'death-star-under-construction');
  const dest = setupPlacedUnits(G, 'Empire').find((u) => u.typeId !== 'death-star-under-construction')?.systemId;
  if (back && dest) {
    apply(G, { kind: 'setupDeployUnit', typeId: back, systemId: dest }, 'Empire');
    const u = setupUndoTarget(G, 'Empire');
    check('the target is the unit just placed', u?.typeId === back && u?.systemId === dest, JSON.stringify(u));
  } else {
    check('fixture has a non-DSUC unit to re-place', false, JSON.stringify({ back, dest }));
  }
}

console.log(`\n${fail ? 'FAIL' : 'ALL PASS'} — ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
