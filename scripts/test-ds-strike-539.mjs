// #539 SWR_DS_STRIKE — the committed Death Star plan: march the station to the
// worlds the hidden base can still be on, give Superlaser Online a leader the
// round it can fire there, arrive without ground, fire.
//
// Each block is paired with a control (lever off, or the state that must NOT
// trigger it). Run: node scripts/test-ds-strike-539.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const SELF = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SELF), '..');

if (!process.env.DS539_CHILD) {
  let bad = 0;
  for (const lever of ['1', '0']) {
    const r = spawnSync(process.execPath, [SELF], { stdio: 'inherit',
      env: { ...process.env, DS539_CHILD: '1', SWR_DS_STRIKE: lever, SWR_EMPIRE_PLANNER: '1', SWR_HUNT_OCCUPY: '1', SWR_MCTS_BELIEF: '1' } });
    if (r.status !== 0) bad++;
  }
  console.log(bad ? `\nFAIL — ${bad} arm(s) failed` : '\nALL PASS');
  process.exit(bad ? 1 : 0);
}

const ON = process.env.SWR_DS_STRIKE === '1';
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const AI = await import('../src/play/randomAI.ts');
const mcts = await import('../src/play/mctsAI.ts');
const MT = await import('../src/engine/missionTargets.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

const BASE = 'ilum', OTHER = 'dagobah';
/** Empire Command turn, base hidden at `base`, candidates cut to `cands`. */
const build = ({ station, cands = [BASE, OTHER], base = BASE, hand = ['superlaser-online'], assigned = [], phase = 'Command' }) => {
  const G = createGame(data, { seed: 5, expansion: { enabled: true, roeUnits: true } });
  for (const ss of Object.values(G.map.systems)) { ss.units = []; ss.subjugated = false; ss.loyalty = 'neutral'; }
  G.pendingRebelBasePick = undefined; G.pendingChoice = null;
  G.rebelBaseSystemId = base; G.rebelBaseRevealed = false;
  G.phase = phase; G.currentPlayer = 'Empire'; G.passedThisCommand = []; G.timeMarker = 6; G.reputationMarker = 13;
  G.empire.actionHand = []; G.rebel.actionHand = [];
  G.empire.leadersOnBoard = {}; G.rebel.leadersOnBoard = {}; G.empire.leadersOnMissions = [];
  G.empireSearchedRuledOut = Object.keys(G.map.systems).filter((s) => !cands.includes(s) && s !== 'coruscant');
  G.map.systems[station].units = [];
  // Ground on the base's own world would reveal it.
  for (const t of ['death-star', 'tie-fighter', ...(station === base ? [] : ['stormtrooper', 'stormtrooper'])]) M.deployUnit(G, 'Empire', t, station);
  G.map.rebelBaseSpace.units = [];
  for (const t of ['rebel-trooper', 'rebel-trooper', 'x-wing']) M.deployUnit(G, 'Rebel', t, 'rebel-base-space');
  G.empire.leaderPool = ['grand-moff-tarkin', 'darth-vader', 'general-tagge'];
  G.empire.missionHand = hand.slice(); G.empire.leadersOnMissions = assigned.map((m) => ({ missionId: m, leaderIds: ['grand-moff-tarkin'] }));
  if (assigned.length) G.empire.leaderPool = G.empire.leaderPool.filter((l) => l !== 'grand-moff-tarkin');
  return G;
};
const adj = data.adjacency.adjacency ?? data.adjacency;
const nextTo = (s) => (createGame(data, { seed: 1 }).catalog.adjacency[s]);
const hops = (from) => { const a = createGame(data, { seed: 1 }).catalog.adjacency; const d = { [from]: 0 }; const q = [from]; while (q.length) { const c = q.shift(); for (const n of a[c] ?? []) if (d[n] == null) { d[n] = d[c] + 1; q.push(n); } } return d; };
void adj;
const dIlum = hops(BASE);
const FAR = Object.keys(dIlum).find((s) => dIlum[s] === 4 && s !== 'coruscant' && s !== OTHER);
const NEAR = nextTo(BASE).find((s) => s !== 'coruscant' && s !== OTHER);
const step = (G) => AI.deathStarPlanAction(G);

console.log(`\n[ lever ${ON ? 'ON' : 'OFF'} — station ${FAR} (4 jumps), ${NEAR} (next door) ]`);
check('fixture leaders exist', ['grand-moff-tarkin', 'darth-vader', 'general-tagge'].every((l) => data.leaders.leaders?.some?.((x) => x.id === l) ?? true));
if (!ON) {
  check('no plan step with the lever off', step(build({ station: FAR })) === null);
  const G = build({ station: NEAR, phase: 'Assignment' });
  check('the card gets no leader with the lever off', !AI.__testPlanAssignment(G, 'Empire').some((p) => p.missionId === 'superlaser-online'));
  const H = build({ station: BASE, assigned: ['superlaser-online'], hand: [] });
  const r = AI.bestCommandAction(H, 'Empire').find((a) => a.kind === 'reveal' && a.missionId === 'superlaser-online');
  check('and is never a live option on an empty-looking candidate', !r || r.score < 0, JSON.stringify(r));
} else {
  {
    const G = build({ station: FAR, cands: [BASE] });
    const s = step(G);
    check('MARCH: the station jumps closer', s?.kind === 'activate' && dIlum[s.targetSystemId] === 3, JSON.stringify(s));
    check('…and the search follows it outright', JSON.stringify(mcts.searchMctsCommand(G, 'Empire')?.chosen) === JSON.stringify(s));
    check('…and the move really carries the station', AI.tryCommandAction(G, 'Empire', s)
      && G.map.systems[s.targetSystemId].units.some((u) => u.typeId === 'death-star'));
    check('one jump a round (its leader pins it)', step(G) === null, JSON.stringify(step(G)));
  }
  check('control: no station card, no march', step(build({ station: FAR, hand: [] })) === null);
  check('HOLD: next door with no card on a leader it waits', step(build({ station: NEAR, cands: [BASE] })) === null);
  {
    const pick = (o) => AI.__testPlanAssignment(build({ phase: 'Assignment', ...o }), 'Empire').some((p) => p.missionId === 'superlaser-online');
    check('RESERVE: next door, the card gets a leader', pick({ station: NEAR, cands: [BASE] }));
    check('control: four jumps out it stays in hand', !pick({ station: FAR, cands: [BASE] }));
    const many = Object.keys(dIlum).filter((s) => s !== 'coruscant' && s !== NEAR).slice(0, 12);
    check('control: twelve worlds left, it stays in hand', !pick({ station: NEAR, cands: [...new Set([BASE, ...many])] }));
  }
  {
    const G = build({ station: NEAR, cands: [BASE], hand: [], assigned: ['superlaser-online'] });
    const s = step(G);
    check('STRIKE: the station jumps onto the target', s?.kind === 'activate' && s.targetSystemId === BASE, JSON.stringify(s));
    AI.tryCommandAction(G, 'Empire', s);
    check('…without ground, so the base stays hidden', !G.rebelBaseRevealed
      && !G.map.systems[BASE].units.some((u) => u.side === 'Empire' && u.typeId === 'stormtrooper'));
    G.currentPlayer = 'Empire';
    const f = step(G);
    check('FIRE: the next action reveals Superlaser Online there', f?.kind === 'reveal' && f.targetSystemId === BASE, JSON.stringify(f));
    AI.tryCommandAction(G, 'Empire', f);
    for (let i = 0; i < 10 && !G.isGameOver && G.pendingChoice; i++) if (!AI.stepOnce(G, G.pendingChoice.side)) break;
    check('…and the Empire wins', G.winner === 'Empire' && G.winReason === 'base-destroyed', `${G.winner} ${G.winReason} ${JSON.stringify(G.pendingChoice)} ${G.turnLog.slice(-9).map((e) => e.kind + JSON.stringify(e.payload).slice(0, 110))} pend=${JSON.stringify(G.pendingMission)} cp=${G.currentPlayer}`);
  }
  {
    // The plan may not know more than the player: same board, other true base.
    const a = step(build({ station: FAR, base: BASE })), b = step(build({ station: FAR, base: OTHER }));
    check('the plan never reads the hidden base', JSON.stringify(a) === JSON.stringify(b), JSON.stringify([a, b]));
  }
}
{
  // Both arms, shared with the play UI's "won't accomplish anything" warning.
  const G = build({ station: BASE });
  check('firing at a possible base is not "pointless"', !MT.missionRevealIsPointless(G, 'Empire', 'superlaser-online', BASE));
  G.empireSearchedRuledOut.push(BASE);
  check('control: at a ruled-out empty world it is', MT.missionRevealIsPointless(G, 'Empire', 'superlaser-online', BASE));
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
