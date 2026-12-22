// #856 / #868 ("the imperials always move their troops to the middle of the
// board ... why do the imps not try to take the rebel planets on the outer
// parts of the galaxy?"). SWR_STAGING_GATE: the +6 "marching column" bonus and
// the pre-reveal staging gradient only apply once the base search has narrowed
// (<= 10 candidates). Fixtures are two exact human-Empire boards from the
// archive where the human went to an outer production world and the AI did
// not: round 2 (human Utapau, AI Kashyyyk) and round 3 (human Mon Calamari,
// AI Nal Hutta). The =0 control also pins SWR_GRAB_YIELD=0 (#868 follow-up):
// with that lever on, even the ungated scorer already goes to Utapau.
// Run: node scripts/test-staging-gate-868.mjs
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(import.meta.url);
const ROOT = join(dirname(HERE), '..');
const mode = process.env.GATE_TEST_MODE;
const BROWSER = { SWR_EMPIRE_PLANNER: '1', SWR_HUNT_OCCUPY: '1', SWR_MCTS_BELIEF: '1' };
if (!mode) {
  let pass = 0, fail = 0;
  for (const [m, flag] of [['on', '1'], ['off', '0']]) {
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, ...BROWSER, GATE_TEST_MODE: m, SWR_STAGING_GATE: flag, ...(flag === '0' ? { SWR_GRAB_YIELD: '0' } : {}) }, encoding: 'utf8' });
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
const cases = [['staging-gate-utapau-868.json', 'utapau', 'kashyyyk'], ['staging-gate-moncal-868.json', 'mon-calamari', 'nal-hutta']];
console.log(`#868 staging gate ${mode}`);
for (const [f, human, old] of cases) {
  const G = board(f);
  check(`${f}: base hidden, search not narrowed (${AI.empireLiveBaseCandidates(G).length} candidates)`, !G.rebelBaseRevealed && AI.empireLiveBaseCandidates(G).length > 10);
  const t = topTarget(G);
  if (mode === 'on') check(`AI goes where the human went: ${human}`, t === human, t);
  else check(`control reproduces the old pick: ${old}`, t === old, t);
}
if (mode === 'on') {
  // Narrowed: the pulls are back. Rule out all but a few candidates and the
  // staging bonus must apply again (the pick is no longer forced outward).
  const G = board('staging-gate-utapau-868.json');
  const live = AI.empireLiveBaseCandidates(G);
  G.empireSearchedRuledOut = [...new Set([...(G.empireSearchedRuledOut ?? []), ...live.slice(4)])];
  G.turnLog.push({ kind: 'note', payload: {} }); // bust the candidate memo
  check('narrowed search (<= 10 candidates) is reachable on this board', AI.empireLiveBaseCandidates(G).length <= 10, String(AI.empireLiveBaseCandidates(G).length));
  check('still produces an activation once narrowed', !!topTarget(G));
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
