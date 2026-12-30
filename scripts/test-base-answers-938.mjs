// #938 — what the Rebel had to answer about the base (Local Rumors, Break Their
// Will, Long Range Probe, Homing Beacon, Interrogation Droid):
//   - both players can read the answer afterwards, online too, not only in a
//     pop-up; the Rebel is told that they answered, and what;
//   - every answer counts in the Empire's base search, "yes" as well as "no",
//     until the base moves;
//   - it never says more than the answers do, and the AI's own ruled-out list is
//     untouched.
// Cards are resolved through their real engine entry points.
// Run: node scripts/test-base-answers-938.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const M = await import('../src/engine/mechanics.ts');
const { log } = await import('../src/engine/log.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
const { baseAnswers, ruledOutByAnswers, answerOf, answerText } = await import('../src/engine/baseAnswers.ts');
const { readableEntry } = await import('../src/play/logExport.ts');
const { lastOpponentCues } = await import('../src/play/opponentCues.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
const fresh = (seed = 21) => {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: false } });
  G.phase = 'Command'; G.currentPlayer = 'Empire'; G.pendingNotices = [];
  return G;
};
const base = (G) => G.rebelBaseSystemId;
const region = (G, s) => G.catalog.systems[s].region;
const systems = (G) => Object.values(G.catalog.systems);
const inBaseRegion = (G) => systems(G).find((s) => s.region === region(G, base(G)) && s.id !== base(G) && !s.isCoruscant).id;
const elsewhere = (G) => systems(G).find((s) => s.region !== region(G, base(G)) && !s.isCoruscant).id;
const rumors = (G, sys) => {
  G.empire.actionHand.push('local-rumors');
  G.pendingChoice = { kind: 'ActionCardSystemPick', side: 'Empire', cardId: 'local-rumors', candidates: [sys] };
  return phases.resolveActionCardSystemPick(G, sys);
};
const will = (G, sys) => { G.pendingChoice = { kind: 'BreakTheirWillPick', side: 'Empire', candidates: [sys] }; return phases.resolveBreakTheirWillPick(G, sys); };
const same = (a, b) => [...a].sort().join() === [...b].sort().join();
const outside = (G) => systems(G).filter((s) => s.region !== region(G, base(G))).map((s) => s.id);

for (const [name, play, kind] of [['Local Rumors', rumors, 'local-rumors-reveal'], ['Break Their Will', will, 'break-their-will-probe']]) {
  console.log(`[ ${name} ]`);
  const G = fresh();
  const aiList = JSON.stringify(G.empireSearchedRuledOut ?? []);
  const r = play(G, inBaseRegion(G));
  check('a yes is accepted', r.ok, r.reason);
  check('a yes rules out every other region, and nothing in the base\'s own', same(ruledOutByAnswers(G), outside(G)));
  check("a yes leaves the AI's own list as it was", JSON.stringify(G.empireSearchedRuledOut ?? []) === aiList);
  const rn = G.pendingNotices.filter((n) => n.side === 'Rebel');
  check('the Rebel is told they answered yes', rn.length === 1 && / IS in /.test(rn[0].details), JSON.stringify(rn));
  for (const seat of ['Empire', 'Rebel']) {
    const v = redactStateForViewer(G, seat);
    const e = v.turnLog.find((x) => x.kind === kind);
    check(`${seat}: the answer stays in the online log`, !!e && / IS in /.test(answerText(v, answerOf(e))));
    check(`${seat}: gets only their own pop-up`, v.pendingNotices.every((n) => n.side === seat) && v.pendingNotices.length === 1);
  }
  check('someone without a seat sees neither', (() => { const v = redactStateForViewer(G, null); return !v.baseAnswers && !v.turnLog.some((x) => x.kind === kind); })());
  const ev = redactStateForViewer(G, 'Empire');
  check('the Empire\'s online page works out the same ruled-out systems', same(ruledOutByAnswers(ev), outside(G)));

  const N = fresh(); play(N, elsewhere(N));
  check('a no rules out that region only', same(ruledOutByAnswers(N), systems(N).filter((s) => s.region === region(N, elsewhere(N))).map((s) => s.id)));
  check('the Rebel is told they answered no', / is NOT in /.test(N.pendingNotices.find((n) => n.side === 'Rebel')?.details ?? ''));
}

console.log('[ the other three ]');
{
  const G = fresh();
  const decoys = systems(G).filter((s) => s.id !== base(G) && !s.isCoruscant).slice(0, 2).map((s) => s.id);
  G.pendingChoice = { kind: 'InterrogationDroidDecoyPick', side: 'Rebel', candidates: decoys, count: 2 };
  phases.resolveInterrogationDroidDecoyPick(G, decoys);
  check('Interrogation Droid leaves exactly the three named systems', same(ruledOutByAnswers(G), systems(G).map((s) => s.id).filter((s) => s !== base(G) && !decoys.includes(s))));
  const v = redactStateForViewer(G, 'Empire');
  const e = v.turnLog.find((x) => x.kind === 'interrogation-droid-named-systems');
  check('the Empire can read the three names back online', !!e && [...decoys, base(G)].every((s) => answerText(v, answerOf(e)).includes(G.catalog.systems[s].name)));
}
{
  const G = fresh();
  const leader = G.rebel.leaderPool[0];
  M.captureLeader(G, leader, 'captured');
  G.pendingChoice = { kind: 'HomingBeaconPlace', side: 'Rebel', leaderCandidates: [leader], systemCandidates: [inBaseRegion(G)] };
  const r = phases.resolveHomingBeaconPlace(G, leader, inBaseRegion(G));
  check('Homing Beacon rules out every other region', r.ok && same(ruledOutByAnswers(G), outside(G)), r.reason);
}
{
  const G = fresh();
  const no = elsewhere(G);
  log(G, { kind: 'probe-result', side: 'Empire', payload: { systemId: no, isBase: false } });
  check('Long Range Probe: a no rules out one system', same(ruledOutByAnswers(G), [no]));
  log(G, { kind: 'probe-result', side: 'Empire', payload: { systemId: base(G), isBase: true } });
  check('Long Range Probe: a yes rules out all the others', same(ruledOutByAnswers(G), systems(G).map((s) => s.id).filter((s) => s !== base(G))));
}

console.log('[ until the base moves ]');
{
  const G = fresh(); rumors(G, inBaseRegion(G));
  log(G, { kind: 'rapid-mobilization-base-established', side: 'Rebel', payload: {} });
  check('after a move the old answers no longer count', baseAnswers(G).length === 0 && ruledOutByAnswers(G).size === 0);
  check('nor on the online page, which cannot see the move entry', (() => { const v = redactStateForViewer(G, 'Empire'); return baseAnswers(v).length === 0 && ruledOutByAnswers(v).size === 0; })());
  check('they can still be read in the log', redactStateForViewer(G, 'Empire').turnLog.some((e) => e.kind === 'local-rumors-reveal'));
  will(G, elsewhere(G));
  check('a new answer counts again', baseAnswers(G).length === 1);
  G.rebelBaseRevealed = true;
  check('none are shown once the base is revealed', baseAnswers(G).length === 0);
}

console.log('[ the truth is never ruled out ]');
{
  let bad = 0;
  for (let seed = 1; seed <= 12; seed++) for (const play of [rumors, will]) for (const pick of [inBaseRegion, elsewhere]) {
    const G = fresh(seed); play(G, pick(G)); if (ruledOutByAnswers(G).has(base(G))) bad++;
  }
  check('over 48 answers the real base stays possible', bad === 0, String(bad));
}

console.log('[ what the Rebel sees of it ]');
{
  const G = fresh(); rumors(G, inBaseRegion(G));
  G.currentPlayer = 'Rebel';
  const run = lastOpponentCues(redactStateForViewer(G, 'Rebel'), 'Rebel');
  const text = JSON.stringify(run?.cues ?? []);
  check('the opponent\'s last action says what they had to answer', /You had to answer: the Rebel base IS in/.test(text), text.slice(0, 300));
  const e = G.turnLog.find((x) => x.kind === 'local-rumors-reveal');
  const line = readableEntry(G, e, { visible: () => true, redacted: () => false, countOnly: () => false });
  check('the downloaded log spells it out', /Local Rumors: the Rebel base IS in/.test(line), line);
  const ui = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf8');
  const hidden = ui.slice(ui.indexOf('const ONSCREEN_REDACTED_KINDS'), ui.indexOf('const COUNT_ONLY_KINDS'));
  check('the on-screen log no longer hides it', !hidden.includes("'local-rumors-reveal'"));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
