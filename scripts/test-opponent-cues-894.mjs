// #894: board cues for the opponent's last actions ("When the opponent acts, I
// sometimes see a changed board and have to open the log to work out what
// happened"). lastOpponentCues() turns the PUBLIC log into one cue per opponent
// action since the viewer's last turn: routes per origin, placements, the build
// queue, and mission outcomes with their public effect.
//
// Drives real AI-vs-AI games (base + Rise of the Empire) and, at every point a
// side gets control back, checks for BOTH viewers:
//   - single-player and online agree: cues built from the full state equal the
//     cues built from that seat's redacted online view;
//   - nothing hidden leaks: while the base is hidden from the Empire, its cues
//     are the same whichever system the base is really in, and no cue carries
//     a face-down mission;
//   - routes are real: every activation arrow ends at its target, starts next
//     to it (or in the Rebel Base space), and the arrows add up to the units
//     the log says moved;
//   - the run is fresh exactly when the opponent acted after the viewer;
//   - building cues never mutates the game, and an old log without per-origin
//     move groups draws the same routes from the logged unit moves.
// It also requires the games to have exercised a multi-origin move, an
// on-board placement, a build-queue addition, an unopposed mission that
// changed loyalty, and a rolled mission — so the test can't pass vacuously.
//
// Run: node scripts/test-opponent-cues-894.mjs

import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const { stepOnce: aiStep, seedAI } = await import('../src/play/randomAI.ts');
const { redactStateForViewer, HIDDEN } = await import('../src/adapter/redact.ts');
const { lastOpponentCues, visibleLog } = await import('../src/play/opponentCues.ts');

const load = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = {
  systems: load('systems.json'), adjacency: load('adjacency.json'), leaders: load('leaders.json'),
  actions: load('actions.json'), missions: load('missions.json'), objectives: load('objectives.json'),
  tactics: load('tactics.json'), probes: load('probes.json'),
};

let pass = 0, fail = 0;
const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) { pass++; return; }
  fail++;
  if (failures.length < 12) failures.push(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
};

const seen = { cards: 0, checkpoints: 0, multiOrigin: 0, placed: 0, queued: 0, unopposedLoyalty: 0, rolled: 0, retreat: 0, hiddenBaseCheckpoints: 0 };
const TURN_KINDS = new Set(['activate-system', 'reveal-mission', 'action-card-play', 'pass', 'assign-leader']);

function checkpoint(G, viewer) {
  seen.checkpoints++;
  const opp = viewer === 'Rebel' ? 'Empire' : 'Rebel';
  const before = JSON.stringify(G.turnLog.length) + JSON.stringify(G.map.systems);
  const solo = lastOpponentCues(G, viewer);
  check('building cues does not mutate the game', before === JSON.stringify(G.turnLog.length) + JSON.stringify(G.map.systems));
  const view = redactStateForViewer(G, viewer);
  const online = lastOpponentCues(view, viewer);
  check('single-player and online cues agree', JSON.stringify(solo) === JSON.stringify(online),
    `turn ${G.timeMarker} ${viewer}: solo ${solo?.cues.length ?? 0} cues, online ${online?.cues.length ?? 0}`);
  if (!solo) return;
  const text = JSON.stringify(solo);
  check('no cue carries a face-down mission', !text.includes(HIDDEN));
  if (viewer === 'Empire' && !G.rebelBaseRevealed) {
    seen.hiddenBaseCheckpoints++;
    // The cues may show public events AT the base's system; what must not
    // happen is cues that differ with where the base really is.
    const elsewhere = Object.keys(G.map.systems).find((s) => s !== G.rebelBaseSystemId
      && !G.catalog.systems[s]?.isCoruscant && !G.turnLog.some((e) => e.kind === 'reveal-base' && e.payload?.systemId === s));
    check('cues do not depend on where the hidden base is',
      text === JSON.stringify(lastOpponentCues({ ...G, rebelBaseSystemId: elsewhere }, viewer)),
      `base ${G.rebelBaseSystemId} at turn ${G.timeMarker}`);
  }
  // Fresh exactly when the opponent's latest VISIBLE action is after the
  // viewer's latest turn (a Rebel mission at the hidden base is not visible
  // to the Empire, so it can't make anything fresh).
  let lastOpp = -1, lastMine = -1;
  visibleLog(G, viewer).forEach((e, i) => {
    if (!e.side) return;
    // A card the viewer plays mid-action (One in a Million in a battle) is not a turn.
    const inline = e.kind === 'action-card-play' && ['Special', 'StartOfCombat'].includes(e.payload?.timing);
    if (e.side === viewer && TURN_KINDS.has(e.kind) && !inline) lastMine = i;
    // A response card the opponent plays during the viewer's own turn is news too.
    if (e.side === opp && ['activate-system', 'reveal-mission', 'pass', 'action-card-play'].includes(e.kind)) lastOpp = i;
  });
  if (lastOpp > lastMine && G.phase === 'Command') {
    check('run is fresh when the opponent acted last', solo.fresh, `turn ${G.timeMarker}`);
  }
  if (lastMine > lastOpp && lastMine >= 0) check('run is not fresh once the viewer acted', !solo.fresh);

  const total = (label) => label.split(', ').reduce((a, part) => a + (parseInt(part, 10) || 0), 0);
  for (const cue of solo.cues) {
    check('cue belongs to the opponent', cue.side === opp);
    if (cue.kind === 'move') {
      const act = G.turnLog.find((e) => e.seq === cue.key);
      const moves = cue.arrows.filter((a) => a.kind === 'move');
      for (const a of moves) {
        const adj = G.catalog.adjacency[a.to] ?? [];
        check('route ends at the activated system', a.to === act.payload.targetSystemId);
        check('route starts next to its target', a.from === 'rebel-base-space' || a.to === 'rebel-base-space' || adj.includes(a.from) || a.from === G.rebelBaseSystemId,
          `${a.from} -> ${a.to}`);
      }
      check('routes add up to the units moved', moves.reduce((s, a) => s + total(a.label), 0) === act.payload.unitsMoved,
        `${cue.title}: ${moves.map((a) => a.label).join(' | ')} vs ${act.payload.unitsMoved}`);
      if (new Set(moves.map((a) => a.from)).size >= 2) seen.multiOrigin++;
    }
    if (cue.kind === 'mission') {
      const outcome = cue.details[0] ?? '';
      if (/unopposed/.test(outcome) && cue.marks.some((m) => m.kind === 'loyalty')) seen.unopposedLoyalty++;
      if (/\(\d+ vs \d+\)/.test(outcome)) seen.rolled++;
    }
    if (cue.kind === 'card') {
      // A response card played during the viewer's own mission must not carry
      // that mission's result (the replay of seed 7 filed the Empire's capture
      // of Obi-Wan under the Rebel's Undercover).
      check('a card cue never carries a mission result', !cue.details.some((d) => /^(Succeeded|Failed)/.test(d)) && !cue.marks.some((m) => m.kind === 'captured'),
        `${cue.title}: ${cue.details.join('; ')}`);
      seen.cards++;
    }
    if (cue.marks.some((m) => m.kind === 'placed')) seen.placed++;
    if (cue.marks.some((m) => m.kind === 'queued')) seen.queued++;
    if (cue.arrows.some((a) => a.kind === 'retreat')) seen.retreat++;
  }
}

function oldLogRoutesMatch(G, viewer) {
  const solo = lastOpponentCues(G, viewer);
  if (!solo || !solo.cues.some((c) => c.kind === 'move' && c.arrows.length > 0)) return null;
  const clone = { ...G, turnLog: G.turnLog.map((e) => e.kind === 'activate-system'
    ? { ...e, payload: { ...e.payload, moves: undefined } } : e) };
  const old = lastOpponentCues(clone, viewer);
  const norm = (run) => run.cues.filter((c) => c.kind === 'move')
    .map((c) => c.arrows.map((a) => `${a.from}>${a.to}:${a.label}`).sort().join('|'));
  return JSON.stringify(norm(solo)) === JSON.stringify(norm(old));
}

let oldChecked = 0;
const GAMES = [
  { seed: 3, expansion: undefined },
  { seed: 7, expansion: undefined },
  { seed: 11, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: false } },
];
for (const { seed, expansion } of GAMES) {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion });
  seedAI(seed);
  let steps = 0;
  while (!G.isGameOver && steps < 200000) {
    const side = G.currentPlayer;
    const free = G.phase === 'Command' && !G.pendingChoice && !G.pendingCombat && !G.pendingMission;
    if (free) {
      checkpoint(G, side);
      if (oldChecked < 25) { const r = oldLogRoutesMatch(G, side); if (r !== null) { oldChecked++; check('old logs draw the same routes from unit moves', r); } }
    }
    if (aiStep(G, side)) { steps++; continue; }
    if (aiStep(G, side === 'Rebel' ? 'Empire' : 'Rebel')) { steps++; continue; }
    break;
  }
}

check('exercised a move from two or more origins', seen.multiOrigin > 0);
check('exercised an on-board placement', seen.placed > 0);
check('exercised a build-queue addition', seen.queued > 0);
check('exercised an unopposed mission that changed loyalty', seen.unopposedLoyalty > 0);
check('exercised a rolled mission', seen.rolled > 0);
check('exercised an opponent action card', seen.cards > 0);
check('exercised the hidden-base filter', seen.hiddenBaseCheckpoints > 0);
check('exercised the old-log fallback', oldChecked > 0);

console.log(`coverage: ${JSON.stringify(seen)}, old-log route checks ${oldChecked}`);
for (const f of failures) console.log(f);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
