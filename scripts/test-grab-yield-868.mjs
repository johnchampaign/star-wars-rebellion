// #856 / #868 follow-up to SWR_STAGING_GATE. SWR_GRAB_YIELD prices an Empire
// land grab by what subjugating the world changes in production: the Empire's
// leftmost icon (a subjugated, non-Imperial world builds only that one) plus
// the Rebel production it blocks (all of a Rebel-loyal world's icons, half of
// a neutral world's). Fixtures are two exact round-1 human-Empire boards from
// the archive: the human went to Naboo where the old scorer took Kashyyyk, and
// to Mon Calamari where it took Geonosis.
// Run: node scripts/test-grab-yield-868.mjs
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(import.meta.url);
const ROOT = join(dirname(HERE), '..');
const mode = process.env.GRAB_TEST_MODE;
const BROWSER = { SWR_EMPIRE_PLANNER: '1', SWR_HUNT_OCCUPY: '1', SWR_MCTS_BELIEF: '1' };
if (!mode) {
  let pass = 0, fail = 0;
  for (const [m, flag] of [['on', '1'], ['off', '0']]) {
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, ...BROWSER, GRAB_TEST_MODE: m, SWR_GRAB_YIELD: flag }, encoding: 'utf8' });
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
const cat = setup.buildCatalog(data);
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const board = (f) => codec.decode(readFileSync(join(ROOT, 'scripts/fixtures', f), 'utf8'), cat);
const topTarget = (G) => AI.bestCommandAction(G, 'Empire').find((a) => a.kind === 'activate')?.targetSystemId;
const cases = [['grab-yield-naboo-868.json', 'naboo', 'kashyyyk'], ['grab-yield-moncal-868.json', 'mon-calamari', 'geonosis']];
console.log(`#868 grab yield ${mode}`);
for (const [f, human, old] of cases) {
  const G = board(f);
  check(`${f}: round 1, base hidden`, G.timeMarker === 1 && !G.rebelBaseRevealed, `t${G.timeMarker}`);
  const t = topTarget(G);
  if (mode === 'on') check(`AI goes where the human went: ${human}`, t === human, t);
  else check(`control reproduces the old pick: ${old}`, t === old, t);
}
if (mode === 'on') {
  const G = board('grab-yield-moncal-868.json');
  const y = (sid) => AI.empireGrabYield(G, sid);
  const set = (sid, loyalty) => { G.map.systems[sid].loyalty = loyalty; };
  // Mon Calamari: space triangle + space square. Neutral -> leftmost (a TIE)
  // plus half the Rebel cruiser and fighter it would otherwise build.
  set('mon-calamari', 'neutral'); const neutral = y('mon-calamari');
  set('mon-calamari', 'rebel'); const rebel = y('mon-calamari');
  set('mon-calamari', 'imperial'); const imperial = y('mon-calamari');
  check(`a Rebel-loyal world blocks more than a neutral one (${rebel} > ${neutral} > 0)`, rebel > neutral && neutral > 0);
  check(`an Imperial-loyal world is worth only the leftmost icon (${imperial} < ${neutral})`, imperial > 0 && imperial < neutral);
  // Kashyyyk (two ground triangles): Rebel-loyal = trooper gain + both Rebel
  // icons blocked (1 + 2); neutral = 1 + half of that.
  set('kashyyyk', 'rebel'); const kr = y('kashyyyk');
  set('kashyyyk', 'neutral'); const kn = y('kashyyyk');
  check(`Kashyyyk: Rebel-loyal 3, neutral 2 (${kr}, ${kn})`, kr === 3 && kn === 2);
  set('mon-calamari', 'neutral'); G.map.systems['mon-calamari'].subjugated = false;
  check('a neutral Mon Calamari is worth more than a neutral Kashyyyk (the cruiser it would build)', y('mon-calamari') > kn, `${y('mon-calamari')} vs ${kn}`);
  check('Coruscant-style no-slot worlds yield nothing', Object.entries(cat.systems).filter(([, d]) => !d.buildSlot).every(([sid]) => y(sid) === 0));
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
