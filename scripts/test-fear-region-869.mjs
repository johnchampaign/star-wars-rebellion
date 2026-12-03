// #869 — "why did the imps just play fear will keep them in line again at the
// very least useful spot? they already had their boot on bothawui, so I
// basically lost nothing. I could have lost utapau and Naboo here."
//
// Fear Will Keep Them In Line: "Attempt in any system that contains a Death
// Star, Star Destroyer or Super Star Destroyer. If successful, gain 1 loyalty
// in 2 systems in this region."
//
// Two faults, both on the reporter's board (round 3, Star Destroyers over
// Toydaria and over Naboo):
//   1. The target was scored as if the loyalty landed in the system the leader
//      goes to: a few points for the target's own icons, so a Rebel leader
//      standing on Naboo was enough to send the card to Toydaria (occupied,
//      neutral) although Naboo's region held two free Rebel-loyal worlds that
//      were building for the Rebel every round.
//   2. Once it succeeded, the two gains went to "any non-Imperial system
//      first": Bothawui (Rebel-loyal but already subjugated) and Kessel, with a
//      free neutral Nal Hutta left unconverted.
//
// Run: node scripts/test-fear-region-869.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const ai = await import('../src/play/randomAI.ts');
const { missionTargets } = await import('../src/engine/missionTargets.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'),
  actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'),
  tactics: j('tactics.json'), probes: j('probes.json') };
const MISSION = 'fear-will-keep-them-in-line';

const board = () => {
  const G = createGame(data, { seed: 7 });
  G.rebelBaseSystemId = 'hoth';
  for (const [id, ss] of Object.entries(G.map.systems)) {
    if (G.catalog.systems[id]?.isCoruscant) continue;
    ss.units = []; ss.loyalty = 'neutral'; ss.subjugated = false; ss.sabotage = false;
  }
  const put = (side, type, id) => M.deployUnit(G, side, type, id);
  // Toydaria's region: a Star Destroyer and garrison on neutral Toydaria, a
  // garrison on Rebel-loyal Bothawui, Kessel and Nal Hutta neutral and empty.
  put('Empire', 'star-destroyer', 'toydaria'); put('Empire', 'stormtrooper', 'toydaria');
  G.map.systems['bothawui'].loyalty = 'rebel'; put('Empire', 'stormtrooper', 'bothawui');
  // Naboo's region: a Star Destroyer in orbit over a free Rebel-loyal Naboo,
  // free Rebel-loyal Utapau, Imperial Sullust.
  G.map.systems['naboo'].loyalty = 'rebel'; put('Empire', 'star-destroyer', 'naboo'); put('Rebel', 'airspeeder', 'naboo');
  G.map.systems['utapau'].loyalty = 'rebel'; put('Rebel', 'y-wing', 'utapau');
  G.map.systems['sullust'].loyalty = 'imperial';
  // Saw Gerrera stood on Naboo, so an attempt there could be opposed on the
  // spot while Toydaria looked undefended. That flat preference was all the
  // old scorer had to go on.
  for (const f of [G.rebel, G.empire]) { f.leadersOnBoard = {}; }
  G.rebel.leaderPool = G.rebel.leaderPool.filter((l) => l !== 'saw-gerrera');
  G.rebel.leadersOnBoard['naboo'] = ['saw-gerrera'];
  M.recomputeSubjugation(G);
  return G;
};
const best = (G) => {
  let b = null, bs = -Infinity;
  for (const t of missionTargets(G, 'Empire', MISSION).systemIds) {
    const s = ai.empireMissionTargetScore(G, MISSION, t);
    if (s > bs) { bs = s; b = t; }
  }
  return b;
};
const aiPick = (G) => {
  const region = G.catalog.systems['toydaria'].region;
  const candidates = Object.values(G.catalog.systems)
    .filter((s) => s.region === region && !s.isCoruscant && !s.isRemote).map((s) => s.id);
  G.pendingChoice = { kind: 'FearWillKeepThemInLinePick', side: 'Empire', candidates, count: 2 };
  const before = Object.fromEntries(candidates.map((id) => [id, G.map.systems[id].loyalty]));
  ai.stepOnce(G, 'Empire');
  return candidates.filter((id) => G.map.systems[id].loyalty !== before[id]).sort();
};

if (process.argv[2] === '--off') {
  console.log(`RESULT ${best(board())} ${aiPick(board()).join('+')}`);
  process.exit(0);
}

let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

console.log('[ setup matches the report ]');
{
  const G = board();
  const legal = missionTargets(G, 'Empire', MISSION).systemIds;
  check('Toydaria and Naboo are both legal (each holds a Star Destroyer)',
    legal.includes('toydaria') && legal.includes('naboo'), legal.join(','));
  check('Bothawui is Rebel-loyal and subjugated', G.map.systems['bothawui'].loyalty === 'rebel' && G.map.systems['bothawui'].subjugated);
  check('Saw Gerrera is on Naboo', (G.rebel.leadersOnBoard['naboo'] ?? []).includes('saw-gerrera'));
  check('Naboo and Utapau are Rebel-loyal and free', !G.map.systems['naboo'].subjugated && !G.map.systems['utapau'].subjugated
    && G.map.systems['naboo'].loyalty === 'rebel' && G.map.systems['utapau'].loyalty === 'rebel');
  check('they are different regions', G.catalog.systems['toydaria'].region !== G.catalog.systems['naboo'].region);
}

console.log('[ what one loyalty gain is worth ]');
{
  const G = board();
  const v = (id) => ai.empireLoyaltyGainValue(G, id);
  console.log(`    naboo=${v('naboo')} utapau=${v('utapau')} bothawui=${v('bothawui')} kessel=${v('kessel')} nal-hutta=${v('nal-hutta')} toydaria=${v('toydaria')} sullust=${v('sullust')}`);
  check('nothing on an Imperial-loyal world', v('sullust') === 0);
  check('nothing on Coruscant', v('coruscant') === 0);
  check('a free Rebel-loyal world outranks an occupied one', v('naboo') > v('bothawui') && v('bothawui') > 0);
  check('a free neutral world outranks stripping an occupied Rebel marker', v('kessel') > v('bothawui') && v('nal-hutta') > v('bothawui'));
  check('occupied one-icon Toydaria unlocks nothing', v('toydaria') === 0);
}

console.log('[ fault 1: where to attempt it ]');
{
  const G = board();
  const toy = ai.empireMissionTargetScore(G, MISSION, 'toydaria');
  const nab = ai.empireMissionTargetScore(G, MISSION, 'naboo');
  console.log(`    toydaria=${toy.toFixed(1)}  naboo=${nab.toFixed(1)}`);
  check('Naboo (strips Naboo + Utapau) outscores Toydaria', nab > toy, `${nab} !> ${toy}`);
  check('the best target is Naboo', best(G) === 'naboo', best(G));
  // A region with nothing left to gain is a wasted card.
  for (const id of ['bothawui', 'kessel', 'nal-hutta', 'toydaria']) { G.map.systems[id].loyalty = 'imperial'; }
  M.recomputeSubjugation(G);
  check('a region that is already all Imperial reads as wasted', ai.empireMissionTargetScore(G, MISSION, 'toydaria') < 0,
    String(ai.empireMissionTargetScore(G, MISSION, 'toydaria')));
}

console.log('[ fault 2: which two systems gain it ]');
{
  const G = board();
  check('ranking puts Kessel and Nal Hutta ahead of Bothawui',
    ai.fearWillKeepThemInLineRanked(G, 'toydaria').slice(0, 2).sort().join('+') === 'kessel+nal-hutta',
    ai.fearWillKeepThemInLineRanked(G, 'toydaria').join(','));
  const got = aiPick(G);
  check('the AI resolves the pick on Kessel + Nal Hutta', got.join('+') === 'kessel+nal-hutta', got.join('+'));
  check('both are now Imperial-loyal', G.map.systems['kessel'].loyalty === 'imperial' && G.map.systems['nal-hutta'].loyalty === 'imperial');
  check('Bothawui keeps its (useless to the Rebel) marker', G.map.systems['bothawui'].loyalty === 'rebel');
}

console.log('[ control: SWR_FEAR_REGION=0 is the reported behaviour ]');
{
  const off = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--off'],
    { env: { ...process.env, SWR_FEAR_REGION: '0' }, encoding: 'utf8' });
  const m = off.stdout.match(/RESULT (\S+) (\S+)/) ?? [];
  check('old target: Toydaria', m[1] === 'toydaria', off.stdout + off.stderr.slice(-300));
  check('old pick spends a gain on Bothawui', (m[2] ?? '').includes('bothawui'), m[2]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
