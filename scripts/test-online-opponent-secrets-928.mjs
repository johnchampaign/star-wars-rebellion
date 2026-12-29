// Found while fixing player report #928 ("it says Empire turn… it would be nice
// if the game indicated what was happening"): online, the view sent to each
// player still carried the choice their OPPONENT was making, in full — the four
// systems drawn for a new hidden base, a tactic hand, the cards to discard —
// plus the opponent's Refresh draws, private notices and armed probe. The screen
// never showed them, but they were in the page's data.
//
// Plays real AI games (base, Rise of the Empire, cinematic combat) and at EVERY
// step checks both seats' views:
//   - the opponent's choice is only { kind, side, waitingFor }; your own is whole;
//   - no card the opponent holds or drew appears anywhere outside the log;
//   - the waiting text never names a card the opponent holds;
//   - the server-side state is not mutated, and the counts the UI shows survive.
// Then pins the wording for the reported moment and for prompts that exist only
// because their owner holds a card. Coverage is asserted, so it can't pass
// without having met the situations.
// Run: node scripts/test-online-opponent-secrets-928.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const { stepOnce, seedAI } = await import('../src/play/randomAI.ts');
const { redactStateForViewer, HIDDEN } = await import('../src/adapter/redact.ts');
const { waitingFor } = await import('../src/adapter/waitingFor.ts');
const { pendingChoiceOwner } = await import('../src/engine/choiceOwner.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));

let pass = 0, fail = 0; const failures = new Map();
const check = (name, ok, detail = '') => { if (ok) { pass++; return; } fail++; if (!failures.has(name)) failures.set(name, detail); };
const seen = { oppChoice: 0, ownChoice: 0, tacticHand: 0, refreshDraws: 0, privateNotice: 0, armed: 0, basePick: 0, picks: 0, earlyPick: 0 };

function walk(v, path, f) {
  if (typeof v === 'string') f(v, path);
  else if (Array.isArray(v)) v.forEach((x) => walk(x, `${path}[]`, f));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`, f);
}
/** Places a card id is public even while a copy sits in a hand: revealed
 *  missions, objectives in play and their markers, the armed (faceup) card. */
const PUBLIC_PATH = /^\.(missionReports|objectiveReports|pendingMission|map|combatReports)\b|activatedPersistentObjectives|scoredObjectives|Discard|armedActionCards\[\]\.cardId|pendingArmedReveals\.remaining\[\]\.cardId|\.pendingCombat\.(report|pendingAttack)/;

function checkpoint(G, viewer) {
  const opp = viewer === 'Rebel' ? 'Empire' : 'Rebel';
  const O = G[opp.toLowerCase()], M = G[viewer.toLowerCase()];
  const v = redactStateForViewer(G, viewer);
  if (G.pendingChoice) {
    const own = pendingChoiceOwner(G, viewer);
    if (own) { seen.ownChoice++; check('your own choice is sent whole', JSON.stringify(v.pendingChoice) === JSON.stringify(G.pendingChoice)); }
    else {
      seen.oppChoice++;
      // #929: a simultaneous tactic pick shows the viewer their OWN options.
      const early = v.pendingChoice.kind === 'CinematicTacticSelect';
      if (early) {
        seen.earlyPick++;
        check('an early tactic pick is the viewer\'s own', v.pendingChoice.early && v.pendingChoice.side === viewer
          && v.pendingChoice.options.every((o) => G.catalog.tactics[o.cardId].side === viewer));
      }
      if (!early) check('the opponent\'s choice has no contents', Object.keys(v.pendingChoice).sort().join() === 'kind,side,waitingFor'
        && v.pendingChoice.kind === 'OpponentChoice' && v.pendingChoice.side === opp, JSON.stringify(v.pendingChoice).slice(0, 200));
      const held = [...O.actionHand, ...O.missionHand, ...(O.objectiveHand ?? [])]
        .map((id) => (G.catalog.actions[id] ?? G.catalog.missions[id] ?? G.catalog.objectives[id])?.name).filter(Boolean);
      const publicNames = new Set([G.pendingMission?.missionId, G.pendingChoice.missionId].map((id) => G.catalog.missions[id]?.name));
      if (/^RapidMob/.test(G.pendingChoice.kind)) publicNames.add('Rapid Mobilization');
      if (!early) check('the waiting text names no held card',
        !held.some((n) => !publicNames.has(n) && v.pendingChoice.waitingFor.includes(n)), v.pendingChoice.waitingFor);
      if (G.pendingChoice.kind === 'RapidMobilizationBasePick') seen.basePick++;
    }
  }
  const c = G.pendingCombat;
  if (c) {
    const mine = c.attackerSide === viewer ? 'attackerHand' : 'defenderHand';
    const theirs = mine === 'attackerHand' ? 'defenderHand' : 'attackerHand';
    if (c[theirs].length) seen.tacticHand++;
    const faceup = opp === 'Rebel' && !!c.flags?.goodIntelActive;
    check('own tactic hand kept', JSON.stringify(v.pendingCombat[mine]) === JSON.stringify(c[mine]));
    check('opponent tactic hand: count only (faceup under Good Intel)', v.pendingCombat[theirs].length === c[theirs].length
      && (faceup || v.pendingCombat[theirs].every((x) => x === HIDDEN)));
    if (Object.keys(c.cinematicSelections ?? {}).some((k) => k.startsWith(`${opp}:`))) seen.picks++;
    check('no facedown cinematic pick of the opponent', !Object.keys(v.pendingCombat.cinematicSelections ?? {}).some((k) => k.startsWith(`${opp}:`)));
  }
  for (const [i, r] of (G.refreshReports ?? []).entries()) {
    const w = v.refreshReports[i];
    if (r.side === viewer) check('own Refresh report whole', JSON.stringify(w) === JSON.stringify(r));
    else {
      if (r.missionsDrawn.missionIds.length) seen.refreshDraws++;
      check('opponent Refresh report hides the cards, keeps the counts',
        [...w.missionsDrawn.missionIds, ...w.probesDrawn.probeIds, ...w.objectivesDrawn.objectiveIds, ...w.recruits.map((x) => x.cardId)].every((x) => x === HIDDEN)
        && w.missionsDrawn.count === r.missionsDrawn.count && w.recruits.every((x, j) => x.leaderId === r.recruits[j].leaderId));
    }
  }
  if ((G.pendingNotices ?? []).some((n) => n.side === opp)) seen.privateNotice++;
  check('no notice addressed to the opponent', !(v.pendingNotices ?? []).some((n) => n.side === opp));
  check('all of the viewer\'s notices', (v.pendingNotices ?? []).length === (G.pendingNotices ?? []).filter((n) => n.side !== opp).length);
  if (O.armedActionCards?.length) { seen.armed++; check('the probe under an armed card is hidden', v[opp.toLowerCase()].armedActionCards.every((a) => a.probeSystemId === HIDDEN)); }
  check('tactic decks are facedown', [...v.spaceTacticDeck, ...v.groundTacticDeck].every((x) => x === HIDDEN) && v.spaceTacticDeck.length === G.spaceTacticDeck.length);

  // The net under all of the above, for fields nobody has thought of yet.
  const secret = new Set([...O.actionHand, ...O.missionHand, ...(O.objectiveHand ?? []), ...O.leadersOnMissions.map((m) => m.missionId),
    ...(O.probeHand ?? []), ...(O.startingActionDeck ?? []), ...(O.heldProbe ? [O.heldProbe] : [])]);
  for (const x of [...M.actionHand, ...M.missionHand, ...(M.objectiveHand ?? []), ...(M.probeHand ?? []), ...M.leadersOnMissions.map((m) => m.missionId)]) secret.delete(x);
  const { catalog, turnLog, ownDeckLists, pendingChoice, refreshReports, ...rest } = v;
  walk({ ...rest, refreshReports: refreshReports?.filter((r) => r.side === opp), pendingChoice: pendingChoice?.kind === 'OpponentChoice' ? pendingChoice : undefined }, '', (s, p) => {
    if (secret.has(s) && !PUBLIC_PATH.test(p)) check('no card the opponent holds is in the view', false, `${viewer} sees ${s} at ${p}`);
  });
  check('no card the opponent holds is in the view', true);
}

const RUN = [
  { seed: 1 }, { seed: 3 },
  { seed: 2, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: false } },
  { seed: 4, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: true } },
];
for (const { seed, expansion } of RUN) {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion });
  seedAI(seed);
  for (let i = 0; i < 20000 && !G.isGameOver; i++) {
    const before = i % 50 === 0 ? JSON.stringify({ ...G, catalog: 0 }) : null;
    checkpoint(G, 'Rebel'); checkpoint(G, 'Empire');
    if (before) check('redaction does not change the game', before === JSON.stringify({ ...G, catalog: 0 }));
    if (stepOnce(G, G.currentPlayer)) continue;
    if (!stepOnce(G, G.currentPlayer === 'Rebel' ? 'Empire' : 'Rebel')) break;
  }
}
for (const [k, n] of Object.entries(seen)) check(`exercised: ${k}`, n > 0);

// ---- the reported moment, and the wording rules
const G = createGame(data, { seed: 928, autoSetupUnits: true });
G.phase = 'Command'; G.currentPlayer = 'Empire'; G.passedThisCommand = ['Rebel', 'Empire'];
const as = (pendingChoice, extra = {}) => redactStateForViewer({ ...G, ...extra, pendingChoice }, 'Empire').pendingChoice.waitingFor;
const rm = [
  { kind: 'RapidMobilizationBranch', side: 'Rebel', twoLeaders: false, baseRevealed: false, moveUnitsAvailable: true },
  { kind: 'RapidMobilizationMovePick', side: 'Rebel' },
  { kind: 'RapidMobilizationBasePick', side: 'Rebel', baseRevealed: false, probeSystemIds: ['hoth'], drawnProbeIds: ['probe-hoth'] },
].map((c) => as(c));
check('#928: names Rapid Mobilization, the same for every option', new Set(rm).size === 1 && rm[0] === 'resolve “Rapid Mobilization”', rm.join(' | '));
// Prompts posted only when their owner holds the card: all read the same, so
// the text can't tell the opponent which one it is.
const held = ['PlayObjective', 'UndercoverOffer', 'BlindsideOffer', 'NobleSacrificeOffer', 'SonOfSkywalkerOffer', 'FalconOffer', 'C3POOffer', 'OneInAMillionOffer'];
for (const extra of [{}, { passedThisCommand: [] }, { phase: 'Refresh' }, { phase: 'Assignment' }]) {
  const texts = new Set(held.map((kind) => as({ kind, side: 'Rebel' }, extra)));
  check('a held-card prompt gets the general wording', texts.size === 1, [...texts].join(' | '));
}
const combat = new Set(['CombatStartActionCards', 'BazesLoyaltyTarget', 'CombatAttackerTactics', 'YodaReroll', 'OneInAMillionOffer']
  .map((kind) => as({ kind, side: 'Rebel' }, { pendingCombat: { attackerSide: 'Rebel', attackerHand: [], defenderHand: [] } })));
check('a battle prompt that depends on a held card gets the general wording', combat.size === 1, [...combat].join(' | '));
check('no choice open: the opponent is to take a turn', waitingFor({ ...G, passedThisCommand: [], pendingChoice: undefined }, 'Empire') === 'take a turn');

console.log(`coverage: ${JSON.stringify(seen)}`);
for (const [n, d] of failures) console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
