// #947 — "Did I lose my rep when Luke was seduced to the dark side?" The card:
// "If successful against Luke Skywalker, the Rebel player loses 1 reputation."
// RR p.8: "Treat Luke Skywalker (Jedi) as Luke Skywalker for all card abilities
// and action card restrictions." Jedi Luke used to cost the Rebels nothing.
// Run: node scripts/test-lure-luke-947.mjs
import { readFileSync } from 'node:fs';
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(new URL(`../assets/${k}.json`, import.meta.url), 'utf8'))]));
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

/** The Empire succeeds at Lure against the captives at Coruscant. A captive
 *  rolls in their own defence, so try seeds until the attempt succeeds. */
function lure(captives) {
  for (let seed = 1; seed <= 60; seed++) {
    const x = attempt(captives, seed);
    if (report(x.G)?.result !== 'failure') return x;
  }
  throw new Error('no seed succeeded');
}
function attempt(captives, seed) {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion: { enabled: true, roeMissions: true, roeUnits: true } });
  G.phase = 'Command'; G.currentPlayer = 'Empire'; G.pendingChoice = undefined;
  for (const l of captives) G.rebel.leaderPool = G.rebel.leaderPool.filter((x) => x !== l);
  G.rebel.leadersOnBoard = {}; G.rebel.leadersOnMissions = []; G.rebel.actionHand = []; G.empire.actionHand = [];
  G.map.systems.coruscant.units = [{ instanceId: 'e0', typeId: 'stormtrooper', side: 'Empire', damage: 0 }];
  G.empire.capturedLeaders = captives.map((leaderId) => ({ leaderId, ring: 'captured', systemId: 'coruscant' }));
  G.empire.leaderPool = G.empire.leaderPool.filter((l) => l !== 'emperor-palpatine');
  G.empire.leadersOnBoard = {};
  G.empire.leadersOnMissions = [{ missionId: 'lure-of-the-dark-side', leaderIds: ['emperor-palpatine'] }];
  G.empire.missionHand = G.empire.missionHand.filter((m) => m !== 'lure-of-the-dark-side');
  const before = G.reputationMarker;
  const r = phases.revealMission(G, 'Empire', 'lure-of-the-dark-side', 'coruscant');
  if (!r.ok) throw new Error(`reveal: ${r.reason}`);
  if (G.pendingChoice?.kind === 'OpposeMission') {
    const o = phases.resolveOpposition(G, null);
    if (!o.ok) throw new Error(`oppose: ${o.reason}`);
  }
  return { G, before };
}
const report = (G) => (G.missionReports ?? []).filter((r) => r.missionId === 'lure-of-the-dark-side').at(-1);
const turned = (G, l) => (G.empire.leadersOnBoard.coruscant ?? []).includes(l);

for (const [luke, name] of [['luke-skywalker', 'Luke'], ['luke-skywalker-jedi', 'Jedi Luke']]) {
  console.log(`[ ${name} ]`);
  const { G, before } = lure([luke]);
  check('turned to the Empire', turned(G, luke));
  check('the Rebels lose exactly 1 reputation', G.reputationMarker === before + 1, `${before} → ${G.reputationMarker}`);
  const seen = redactStateForViewer(G, 'Rebel').missionReports?.at(-1)?.outcome ?? [];
  check('and the Rebel player is told, with the numbers', seen.some((t) => t.includes('lose 1 reputation') && t.includes(`from ${before} to ${before + 1}`)), JSON.stringify(seen));
}

console.log('[ picking Jedi Luke from two captives ]');
{
  const { G, before } = lure(['princess-leia', 'luke-skywalker-jedi']);
  check('the Empire is asked who', G.pendingChoice?.kind === 'LureOfTheDarkSidePick', G.pendingChoice?.kind);
  phases.resolveLureOfTheDarkSidePick(G, 'luke-skywalker-jedi');
  check('the Rebels lose exactly 1 reputation', G.reputationMarker === before + 1, `${before} → ${G.reputationMarker}`);
  check('the report says so', report(G).outcome?.length === 2);
}

console.log('[ anyone else costs nothing ]');
{
  const { G, before } = lure(['princess-leia']);
  check('Leia turned, reputation unchanged', turned(G, 'princess-leia') && G.reputationMarker === before);
  check('the report names her and no loss', report(G).outcome?.length === 1 && report(G).outcome[0].includes('Leia'), JSON.stringify(report(G).outcome));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
