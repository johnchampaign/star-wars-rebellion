// #881 — the Refresh report dropped everything before the deploy step.
//        The deploy step re-created the paused-refresh record with a log
//        window starting at the CURRENT log length whenever the recruit/build
//        resolvers had already cleared it (or the turn had neither), so once a
//        deploy pick was posted the report only saw the deploys: "Mission cards
//        drawn (none)", "no recruit this turn", "nothing could be queued" on a
//        turn where the player drew, recruited and built.
// Run: node scripts/test-refresh-report-window-881.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const { stepOnce } = await import('../src/play/randomAI.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { if (ok) { console.log(`  ✓ ${n}`); pass++; } else { console.log(`  ✗ ${n}${e ? ' — ' + e : ''}`); fail++; } };

// Self-play until the Refresh that advances onto time 2 (the first build +
// recruit space) and the one onto time 3 (no build, no recruit) have reported.
const G = createGame(data, { seed: 881, autoSetupUnits: true, expansion: { enabled: false } });
const seen = new Map(); // newTurn -> { Rebel, Empire, logAtReport }
for (let i = 0; i < 20000 && !G.isGameOver && !seen.has(3); i++) {
  if (G.refreshReports?.length) {
    for (const r of G.refreshReports) {
      const e = seen.get(r.newTurn) ?? {};
      e[r.side] = r; e.log = G.turnLog.slice();
      seen.set(r.newTurn, e);
    }
    G.refreshReports = [];
  }
  G.combatReports = []; G.missionReports = []; G.objectiveReports = []; G.activationReports = [];
  const a = stepOnce(G, 'Rebel'); const b = stepOnce(G, 'Empire');
  if (!a && !b) break;
}

for (const turn of [2, 3]) {
  console.log(`\n[ Refresh onto time ${turn} ]`);
  const e = seen.get(turn);
  check('both sides reported', !!e?.Rebel && !!e?.Empire);
  if (!e?.Rebel || !e?.Empire) continue;
  // Ground truth: the log entries of this refresh (from its phase marker on).
  const log = e.log;
  let start = -1;
  for (let i = log.length - 1; i >= 0; i--) {
    if (log[i].kind === 'phase' && log[i].payload?.phase === 'Refresh') { start = i; break; }
  }
  const slice = log.slice(start);
  const deployPicked = slice.some((x) => x.kind === 'choice-request' && x.payload?.kind === 'DeployUnitPick');
  check('a deploy pick was posted this refresh (the trigger for the bug)', deployPicked);
  for (const side of ['Rebel', 'Empire']) {
    const of = (k) => slice.filter((x) => x.kind === k && x.side === side);
    const drawn = of('draw-mission').reduce((n, x) => n + (x.payload?.count ?? 0), 0);
    const builds = of('build-queue').length;
    const recruits = of('recruit-leader').length + of('recruit-action-only').length;
    const r = e[side];
    check(`${side}: missions drawn matches the log (${drawn})`, r.missionsDrawn.count === drawn, `report ${r.missionsDrawn.count}`);
    check(`${side}: build-queue additions match the log (${builds})`, r.builds.length === builds, `report ${r.builds.length}`);
    check(`${side}: recruits match the log (${recruits})`, r.recruits.length === recruits, `report ${r.recruits.length}`);
    if (turn === 2) {
      check(`${side}: drew missions on the first refresh`, r.missionsDrawn.count > 0);
      check(`${side}: queued builds on the first build space`, r.builds.length > 0);
    }
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
