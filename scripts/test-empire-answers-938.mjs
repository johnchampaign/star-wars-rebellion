// #938 lever SWR_EMPIRE_ANSWERS: the AI Empire uses what the Rebel had to say about
// where the base is. Off (the default until its A/B is in), nothing changes.
// Run: node scripts/test-empire-answers-938.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

if (process.argv[2] === 'probe') {
  const { register } = await import('tsx/esm/api'); register();
  const { createGame } = await import('../src/engine/setup.ts');
  const { log } = await import('../src/engine/log.ts');
  const { baseCandidates } = await import('../src/play/mctsAI.ts');
  const { empireSearchedSet } = await import('../src/play/empirePlanner.ts');
  const { empireLiveBaseCandidates } = await import('../src/play/randomAI.ts');
  const { rebelPublicBaseCandidates } = await import('../src/play/randomAI.ts');
  const { ruledOutByAnswers } = await import('../src/engine/baseAnswers.ts');
  const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
    .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
  const G = createGame(data, { seed: 5, forcedBaseSystem: 'ryloth', expansion: { enabled: true, roeUnits: true, roeMissions: true } });
  G.phase = 'Command'; G.rebelBaseSystemId = 'ryloth'; G.rebelBaseRevealed = false; G.turnLog = G.turnLog ?? [];
  const region = (id) => G.catalog.systems[id].region;
  const snap = () => ({ empire: baseCandidates(G), rebel: baseCandidates(G, 'Rebel').length, live: empireLiveBaseCandidates(G), pub: rebelPublicBaseCandidates(G).length,
    searched: empireSearchedSet(G).size, regions: [...new Set(baseCandidates(G).map(region))], agree: [...ruledOutByAnswers(G)].every((id) => !baseCandidates(G).includes(id)) });
  const out = { home: region('ryloth'), start: snap() };
  const other = Object.keys(G.catalog.systems).find((id) => region(id) !== region('ryloth') && baseCandidates(G).includes(id));
  log(G, { kind: 'break-their-will-probe', side: 'Empire', payload: { systemId: other, region: region(other), baseInRegion: false } });
  out.otherRegion = region(other); out.no = snap();
  log(G, { kind: 'break-their-will-probe', side: 'Empire', payload: { systemId: 'ryloth', region: region('ryloth'), baseInRegion: true } });
  out.yes = snap();
  log(G, { kind: 'probe-result', side: 'Empire', payload: { systemId: 'ryloth', isBase: true, source: 'long-range-probe' } });
  out.exact = snap();
  // A search clone (its own copy of the log) sees the same thing.
  const clone = { ...G, turnLog: structuredClone(G.turnLog) }; out.clone = baseCandidates(clone);
  log(G, { kind: 'rapid-mobilization-base-established', side: 'Rebel', payload: {} });
  out.moved = snap(); out.cloneAfter = baseCandidates(clone);
  G.rebelBaseRevealed = true; out.revealed = empireSearchedSet(G).size;
  console.log('@@' + JSON.stringify(out)); process.exit(0);
}
const run = (v) => {
  const env = { ...process.env, SWR_HUNT_OCCUPY: '1', SWR_EMPIRE_PLANNER: '1' }; delete env.SWR_EMPIRE_ANSWERS; if (v) env.SWR_EMPIRE_ANSWERS = v;
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'probe'], { env, encoding: 'utf8', maxBuffer: 1e8 });
  const line = r.stdout.split('\n').find((l) => l.startsWith('@@'));
  if (!line) throw new Error(r.stderr.slice(0, 800)); return JSON.parse(line.slice(2));
};
const [off, zero, on] = [run(null), run('0'), run('1')];
console.log('[ lever off ]');
check('unset and =0 are the same', JSON.stringify(off) === JSON.stringify(zero));
check('off: answers change nothing the AI Empire believes', ['no', 'yes', 'exact', 'moved'].every((k) => JSON.stringify(off[k].empire) === JSON.stringify(off.start.empire) && off[k].searched === off.start.searched));
console.log('[ lever on ]');
check('no answers yet: identical to off', JSON.stringify(on.start) === JSON.stringify(off.start));
check('a "no" region drops out of the search', on.no.empire.length < on.start.empire.length && !on.no.regions.includes(on.otherRegion), JSON.stringify(on.no.regions));
check('a "yes" region is all that is left', on.yes.regions.length === 1 && on.yes.regions[0] === on.home, JSON.stringify(on.yes.regions));
check('an exact "yes" leaves one world', on.exact.empire.join() === 'ryloth' && on.exact.live.join() === 'ryloth', on.exact.empire.join());
check('it matches what the players are shown', on.no.agree && on.yes.agree && on.exact.agree);
check('a search copy of the game believes the same', on.clone.join() === 'ryloth' && on.cloneAfter.join() === 'ryloth');
check('the answers lapse when the base moves', on.moved.empire.length === on.start.empire.length && on.moved.searched === on.start.searched);
check('and stop mattering once it is revealed', on.revealed === off.revealed);
check("the Rebel AI's own view is unchanged", ['no', 'yes', 'exact'].every((k) => on[k].rebel === off[k].rebel && on[k].pub === off[k].pub));
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
