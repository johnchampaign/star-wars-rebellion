// #837 (mrvvfh, playing Rebel): "the military occupation and rule by fear (for
// loyalty) should have been done in correllia turn 1 ... the empire has not built
// a single star destroyer yet, and we are in round 3!" Measured on the archive
// (2026-12-11): the AI Empire played Rule by Fear on turn 1 in 0 of 408 games
// though it always holds it; human Empires did in 40%, and held the Star
// Destroyer worlds Imperial-loyal at the turn-2 build about twice as often. An
// SD world builds into slot 3, so only loyalty by the turn-2 / turn-4 build
// puts a Star Destroyer on the board before most games end (~turn 8.5).
//
// Cause: on turn 1 the Empire keeps 3 of its 4 leaders back, so it assigns ONE
// mission, and Rule by Fear and Research & Development both scored 8.2 — hand
// order broke the tie. The Rebel's loyalty missions carry an early-game bonus
// (a flip builds on every remaining build turn); the Empire's had none.
// SWR_EMPIRE_LOYALTY_EARLY mirrors it, scaled by what the best target unlocks.
//
// Fixtures are two real human-Empire turn-1 boards (base game) from the archive:
// one where Corellia (Star Destroyer icon) is one Rule by Fear from Imperial
// loyalty, one where the best conversion is Sullust (no capital-ship icon).
// Run: node scripts/test-empire-loyalty-early-837.mjs
process.env.SWR_EMPIRE_LOYALTY_EARLY ??= '1';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const codec = await import('../src/engine/codec.ts');
const ai = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const catalog = createGame(data, { seed: 1, autoSetupUnits: true }).catalog;
const board = (w) => codec.decode(readFileSync(join(ROOT, `scripts/fixtures/empire-loyalty-early-837-${w}.json`), 'utf8'), catalog);
const plan = (G) => ai.__testPlanAssignment(G, 'Empire').map((p) => p.missionId);

if (process.argv[2] === '--off') { console.log(`RESULT ${plan(board(process.argv[3])).join(',')}`); process.exit(0); }
const off = (w) => {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--off', w], { env: { ...process.env, SWR_EMPIRE_LOYALTY_EARLY: '0' }, encoding: 'utf8' });
  return ((r.stdout.match(/RESULT (\S*)/) ?? [])[1] ?? 'ERR ' + r.stderr.slice(-300)).split(',');
};

let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

console.log('[ turn 1, Corellia one Rule by Fear from Imperial loyalty ]');
{
  const G = board('corellia');
  check('it is turn 1 with a 4-leader pool', G.timeMarker === 1 && G.empire.leaderPool.length === 4, `${G.timeMarker} / ${G.empire.leaderPool.length}`);
  check('Corellia is neutral and subjugated', G.map.systems.corellia.loyalty === 'neutral' && G.map.systems.corellia.subjugated);
  check('the Empire holds Rule by Fear and Research & Development', ['rule-by-fear', 'research-and-development'].every((m) => G.empire.missionHand.includes(m)));
  const p = plan(G);
  check('the one turn-1 assignment is Rule by Fear', p.length === 1 && p[0] === 'rule-by-fear', p.join(','));
  const o = off('corellia');
  check('control: with SWR_EMPIRE_LOYALTY_EARLY=0 it is Research & Development (the old tie-break)', o.length === 1 && o[0] === 'research-and-development', o.join(','));
}

console.log('[ turn 1, the best conversion is Sullust (no capital-ship icon) ]');
{
  const G = board('sullust');
  const p = plan(G);
  check('Research & Development keeps the slot', p.length === 1 && p[0] === 'research-and-development', p.join(','));
  check('same as with the lever off', off('sullust').join(',') === p.join(','), off('sullust').join(','));
}

console.log('[ the bonus fades as the build turns run out ]');
{
  const G = board('corellia');
  G.timeMarker = 16; // no build turns left: the bonus is gone, so the old tie-break is back
  const p = plan(G);
  check('with no build turns left Corellia no longer outbids Research & Development', p[0] === 'research-and-development', p.join(','));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
