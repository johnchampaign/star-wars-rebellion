// SWR_SABOTAGE_YIELD (#867): the AI Rebel aims Sabotage at what the marker stops
// the Empire BUILDING, not at how many icons a world has. Before, any subjugated
// world scored a flat 16 and an Imperial-loyal two-icon world 14, so a loyal
// Corellia (a Star Destroyer every build) lost to Rodia (one Stormtrooper).
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
const SELF = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SELF), '..');
const { register } = await import('tsx/esm/api'); register();
const setup = await import('../src/engine/setup.ts');
const AI = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };

// Two subjugated worlds (Rodia: one triangle, Saleucami: one circle), three loyal.
const board = () => {
  const G = setup.createGame(data, { seed: 867, forcedBaseSystem: 'dagobah',
    forcedImperialLoyalty: ['rodia', 'saleucami', 'corellia', 'mustafar', 'mandalore'],
    forcedRebelLoyalty: ['alderaan', 'naboo', 'bothawui'] });
  return G;
};
const score = (G, sid) => AI.rebelMissionTargetScore(G, 'sabotage', sid, null);
const G = board();
const S = Object.fromEntries(['rodia', 'saleucami', 'corellia', 'mustafar', 'mandalore', 'alderaan', 'kashyyyk', 'dagobah'].map((s) => [s, score(G, s)]));
if (process.argv[2] === '--scores') { console.log(JSON.stringify(S)); process.exit(0); }

let pass = 0, fail = 0;
const ok = (name, c, extra = '') => { c ? pass++ : fail++; console.log(`${c ? 'ok  ' : 'FAIL'} ${name}${c ? '' : ' ' + extra}`); };
ok('fixture: Rodia subjugated, Corellia loyal and not', G.map.systems.rodia.subjugated && !G.map.systems.corellia.subjugated && G.map.systems.corellia.loyalty === 'imperial');
ok('loyal Corellia (Star Destroyer) is the best target on the board', Object.entries(S).every(([k, v]) => k === 'corellia' || v < S.corellia), JSON.stringify(S));
ok('a subjugated world still beats a loyal world of two triangles (its marker is permanent)', S.rodia > S.mandalore, JSON.stringify(S));
ok('loyal Mustafar (carrier) beats loyal Mandalore (two triangles)', S.mustafar > S.mandalore, JSON.stringify(S));
ok('own, neutral and remote worlds stay far below every Imperial one', Math.max(S.alderaan, S.kashyyyk, S.dagobah) < S.mandalore, JSON.stringify(S));
G.map.systems.corellia.sabotage = true;
ok('an already marked Corellia is worthless', score(G, 'corellia') < S.mandalore);
const off = JSON.parse(execFileSync(process.execPath, [SELF, '--scores'], { env: { ...process.env, SWR_SABOTAGE_YIELD: '0' }, encoding: 'utf8' }));
ok('control: with the switch off, Rodia outranks Corellia', off.rodia > off.corellia, JSON.stringify(off));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
