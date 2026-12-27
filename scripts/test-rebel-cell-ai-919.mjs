// #919: the AI Rebel uses Rebel Cell (SWR_CELL_DISCARD, on by default).
//  - It burns its least useful objective for 1
//    reputation each Refresh, but declines when a met objective would score 2+,
//    or when the met card is the only one it could burn.
//  And the AI Empire (SWR_CELL_CLEAR, on by default) values a landing on the marked
//  world more, but only when it can bring ground units.
// Run: node scripts/test-rebel-cell-ai-919.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const setup = await import('../src/engine/setup.ts');
const AI = await import('../src/play/randomAI.ts');
const phases = await import('../src/engine/phases.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const G = setup.createGame(data, { seed: 919, expansion: { enabled: true, roeUnits: true }, forcedBaseSystem: 'dagobah',
  forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'], forcedImperialLoyalty: ['rodia', 'saleucami', 'mustafar', 'mandalore', 'sullust'] });
const pick = (legal, scorable = []) => AI.rebelCellDiscardPick(G, legal, scorable);

check('nothing to score: burns a card', pick(['uprising-3', 'death-star-plans-2']) !== null);
check('keeps Death Star Plans over a card it is far from meeting (0 of 5+ systems)', pick(['death-star-plans-2', 'support-of-the-hutts-1']) === 'support-of-the-hutts-1', String(pick(['death-star-plans-2', 'support-of-the-hutts-1'])));
check('a 2-reputation objective is ready: declines, so it scores', pick(['popular-support-2', 'death-star-plans-2'], [{ id: 'popular-support-2', rep: 2 }]) === null);
check('a 1-reputation objective is ready: burns another card and keeps it for next round', pick(['regional-support-1', 'support-of-the-hutts-1'], [{ id: 'regional-support-1', rep: 1 }]) === 'support-of-the-hutts-1');
check('the only card is ready to score: declines and scores it', pick(['regional-support-1'], [{ id: 'regional-support-1', rep: 1 }]) === null);

// Through the engine: the AI answers the offer and the reputation arrives.
G.phase = 'Refresh';
G.map.systems.naboo.targetMarkers = [{ source: 'rebel-cell-2', placedBy: 'Rebel', placedAt: 1 }];
G.rebel.objectiveHand = ['rebel-cell-2', 'support-of-the-hutts-1', 'death-star-plans-2'];
const rep = G.reputationMarker;
G.pendingChoice = { kind: 'RebelCellDiscard', side: 'Rebel', legal: ['support-of-the-hutts-1', 'death-star-plans-2'], logStart: G.turnLog.length, scorable: [] };
AI.seedAI(1); AI.stepOnce(G, 'Rebel');
check('the AI Rebel takes the offer and gains 1 reputation', G.turnLog.some((e) => e.kind === 'rebel-cell-discard' && e.payload.discarded === 'support-of-the-hutts-1') && G.reputationMarker !== rep, `${rep} -> ${G.reputationMarker}`);

// The Empire, one jump from a marked world held by a single trooper.
{
  const M = await import('../src/engine/mechanics.ts');
  const score = (marked, ground) => {
    const g = setup.createGame(data, { seed: 919, expansion: { enabled: true, roeUnits: true }, forcedBaseSystem: 'dagobah',
      forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'], forcedImperialLoyalty: ['rodia', 'saleucami', 'mustafar', 'mandalore', 'sullust'] });
    for (const ss of Object.values(g.map.systems)) ss.units = [];
    M.deployUnit(g, 'Rebel', 'rebel-trooper', 'geonosis');
    const from = g.catalog.adjacency.geonosis[0];
    for (let i = 0; i < 2; i++) M.deployUnit(g, 'Empire', 'star-destroyer', from);
    if (ground) for (let i = 0; i < 6; i++) M.deployUnit(g, 'Empire', 'stormtrooper', from);
    if (marked) g.map.systems.geonosis.targetMarkers = [{ source: 'rebel-cell-2', placedBy: 'Rebel', placedAt: 1 }];
    g.phase = 'Command'; g.currentPlayer = 'Empire';
    return AI.bestCommandAction(g, 'Empire').find((a) => a.kind === 'activate' && a.targetSystemId === 'geonosis')?.score;
  };
  const plain = score(false, true), marked = score(true, true);
  check('with troops to land, the marked world is worth more to the Empire', marked > plain, `${plain} -> ${marked}`);
  check('with ships only, the marker adds nothing', score(true, false) === score(false, false), `${score(false, false)} -> ${score(true, false)}`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
