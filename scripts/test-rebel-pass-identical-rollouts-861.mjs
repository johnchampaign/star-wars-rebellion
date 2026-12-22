// #861 — "Rebel AI passes early in round 1 after playing just one mission
// leaving three leaders unused on facedown missions." Replayed from the
// reporter's own board (scripts/fixtures/rebel-pass-identical-rollouts-861.json).
//
// Cause: the search clone inherits the live game's dice state, and the Rebel
// searches a single world (it knows its own base), so every pull of an arm is
// the SAME rollout. Each reveal arm "lost" every time, pass won by 0.179, and
// the measured standard error was exactly 0 — one sample dressed up as nine.
//
// SWR_MCTS_RESEED=1 varies the dice by the arm's pull index on EVERY search; it
// failed its win-rate rule and stays OFF. The fix that shipped is narrower:
// SWR_PASS_RECHECK (default ON, 2026-12-03) replays only a Rebel pass that
// leaves a mission to reveal, with fresh dice per rollout. This test pins (a)
// the legacy behaviour as the control, so the fixture is known to exercise the
// fault, (b) that each lever removes it, and (c) that the default build plays on.
//
// Run: node scripts/test-rebel-pass-identical-rollouts-861.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Browser-equivalent search config; must be set before the modules load.
// SWR_DETACHMENT=0, SWR_STAGING_GATE=0 and SWR_GRAB_YIELD=0: the reporter's board must replay with
// the Empire planner it was captured under (both change the Empire moves inside
// the rollouts).
Object.assign(process.env, { SWR_MCTS: '1', SWR_MCTS_REBEL: '1', SWR_RANKER: '1', SWR_DETACHMENT: '0', SWR_STAGING_GATE: '0', SWR_GRAB_YIELD: '0' });
const { register } = await import('tsx/esm/api'); register();
const codec = await import('../src/engine/codec.ts');
const setup = await import('../src/engine/setup.ts');
const AI = await import('../src/play/randomAI.ts');
const mcts = await import('../src/play/mctsAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

const raw = readFileSync(join(ROOT, 'scripts/fixtures/rebel-pass-identical-rollouts-861.json'), 'utf8');
const catalog = setup.buildCatalog(data);
const board = () => {
  // Captured just AFTER the pass — rewind the one bit it changed.
  const g = codec.decode(raw, catalog);
  g.passedThisCommand = (g.passedThisCommand ?? []).filter((x) => x !== 'Rebel');
  g.currentPlayer = 'Rebel';
  return g;
};
const search = (seed) => {
  const g = board();
  AI.seedAI(seed); mcts.seedMCTS(seed);
  return mcts.searchMctsCommand(g, 'Rebel')?.trace ?? null;
};

console.log('\n[ the board ]');
{
  const g = board();
  check('Rebel pool is empty', g.rebel.leaderPool.length === 0);
  check('three missions still face down', g.rebel.leadersOnMissions.length === 3);
}

console.log('\n[ control: lever off — identical rollouts, pass wins with SE 0 ]');
{
  delete process.env.SWR_MCTS_RESEED;
  process.env.SWR_PASS_RECHECK = '0';
  const t = search(1);
  delete process.env.SWR_PASS_RECHECK;
  check('search ran', !!t);
  check('chose pass (the reported fault)', t?.chose.kind === 'pass', JSON.stringify(t?.chose));
  check('measured SE is exactly 0', t?.search.passGuard?.se === 0, JSON.stringify(t?.search.passGuard));
}

console.log('\n[ SWR_MCTS_RESEED=1 — the Rebel plays a committed mission ]');
{
  process.env.SWR_MCTS_RESEED = '1';
  process.env.SWR_PASS_RECHECK = '0';
  let passes = 0;
  for (const seed of [1, 2, 3]) {
    const t = search(seed);
    if (!t || t.chose.kind === 'pass') passes++;
  }
  check('no forfeit on any of 3 seeds', passes === 0, `passed on ${passes}/3`);
  delete process.env.SWR_MCTS_RESEED;
  delete process.env.SWR_PASS_RECHECK;
}

console.log('\n[ default build (SWR_PASS_RECHECK on) — the recheck overturns the pass ]');
// The recheck's dice come from the board, not the AI seed, so these three seeds
// vary the main search only: they show the recheck fires whatever that search
// did, not three independent dice samples.
{
  let passes = 0, rechecked = 0;
  for (const seed of [1, 2, 3]) {
    const t = search(seed);
    if (!t || t.chose.kind === 'pass') passes++;
    if (t?.search.passRecheck && t.search.passRecheck.kept === false) rechecked++;
  }
  check('no forfeit on any of 3 seeds', passes === 0, `passed on ${passes}/3`);
  check('each time it was the recheck that played on', rechecked === 3, `${rechecked}/3`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
