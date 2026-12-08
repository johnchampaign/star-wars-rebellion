// #890 ("the imps just played their research and development although they
// could have activated other leaders - and they did not even do it in
// corellia! ... this mission has to be saved for the last possible turn").
// SWR_RND_HOLD: the Empire keeps an assigned Research and Development face
// down while the Rebel still has an unrevealed mission, nothing is sabotaged
// yet and it has another worthwhile action. Fixture is the reporter's board
// (turn 1), rewound to the decision: Tagge back on the mission, Palpatine and
// Tarkin in the pool, the Rebel holding Sabotage and Build Alliance face down.
// Run: node scripts/test-rnd-hold-890.mjs
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const HERE = fileURLToPath(import.meta.url);
const ROOT = join(dirname(HERE), '..');
const mode = process.env.RND_TEST_MODE;
const BROWSER = { SWR_EMPIRE_PLANNER: '1', SWR_HUNT_OCCUPY: '1', SWR_MCTS_BELIEF: '1' };
if (!mode) {
  let pass = 0, fail = 0;
  for (const [m, flag] of [['on', '1'], ['off', '0']]) {
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, ...BROWSER, RND_TEST_MODE: m, SWR_RND_HOLD: flag }, encoding: 'utf8' });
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
const board = () => {
  const G = codec.decode(readFileSync(join(ROOT, 'scripts/fixtures/rnd-hold-890.json'), 'utf8'), cat);
  delete G.empire.leadersOnBoard.sullust;
  G.empire.leadersOnMissions.push({ missionId: 'research-and-development', leaderIds: ['general-tagge'] });
  G.empire.missionHand = G.empire.missionHand.filter((m) => m !== 'research-and-development');
  return G;
};
const rnd = (G) => AI.bestCommandAction(G, 'Empire').filter((a) => a.kind === 'reveal' && a.missionId === 'research-and-development');
console.log(`#890 Research and Development hold ${mode}`);
{
  const G = board();
  check('fixture: Rebel has face-down missions, Empire has leaders in the pool, nothing sabotaged',
    G.rebel.leadersOnMissions.length === 2 && G.empire.leaderPool.length === 2);
  const acts = AI.bestCommandAction(G, 'Empire');
  check('other worthwhile actions exist', acts.some((a) => a.kind === 'activate' && a.score >= 5));
  if (mode === 'on') check('R&D is held back', rnd(G).length === 0, JSON.stringify(rnd(G)));
  else check('control: R&D is offered (the reported play)', rnd(G).length > 0);
}
if (mode === 'on') {
  { // Nothing else to do: play it rather than pass with it in hand.
    const G = board(); G.empire.leaderPool = [];
    const r = rnd(G);
    check('pool empty -> R&D is played', r.length > 0);
    check('...at the loyal world that builds the most (Corellia)', r[0]?.targetSystemId === 'corellia', r[0]?.targetSystemId);
  }
  { // The Rebel has no face-down mission left: nothing to wait for.
    const G = board(); G.rebel.leadersOnMissions = [];
    check('Rebel has no unrevealed mission -> R&D is offered', rnd(G).length > 0);
  }
  { // The Rebel passed.
    const G = board(); G.passedThisCommand = ['Rebel'];
    check('Rebel passed -> R&D is offered', rnd(G).length > 0);
  }
  { // The Sabotage landed: answer it now, on that world.
    const G = board(); G.map.systems.sullust.sabotage = true;
    const r = rnd(G);
    check('a loyal world is sabotaged -> R&D is offered there', r[0]?.targetSystemId === 'sullust', r[0]?.targetSystemId);
  }
}
console.log(`${pass} passed, ${fail} failed`);
