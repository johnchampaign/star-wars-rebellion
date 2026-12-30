// The hidden-base log scrub must not BE the leak.
//
// Online, each seat gets a redacted view. Until 2026-12-12, while the Rebel
// base was hidden, redact.ts dropped every surviving log entry (and activation
// report) whose JSON mentioned the base's system or the Rebel Base space. That
// guarded nothing the board didn't already show (those were all public kinds:
// moves, missions, battles, loyalty) and it created a tell: the public events
// that went missing were exactly the ones at the base's system. In AI games the
// Empire's OWN Gather Intel, fleet move or completed Death Star there vanished
// from its own log, and its activation report never appeared — a player could
// read the base off the gaps.
//
// The precise invariant, checked here on real AI games (base + Rise of the
// Empire): a seat's redacted log and activation reports are IDENTICAL whichever
// system the base is really in. We take each position, move the base to another
// unrevealed system (the board is unchanged — the base is not on it), and
// compare the Empire's and a spectator's views. Plus: nothing a non-owner keeps
// says where the base is, the Empire keeps every one of its own entries, and
// the games really did put public events at the base system (so the symmetry
// check is not vacuous).
//
// Run: node scripts/test-base-scrub-symmetry.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const { stepOnce: aiStep, seedAI } = await import('../src/play/randomAI.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');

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
  if (failures.length < 10) failures.push(`  ✗ ${name}${detail ? ' — ' + detail : ''}`);
};

const BASE_INTEL = new Set(['pick-rebel-base', 'setup', 'probe-result', 'local-rumors-reveal',
  'break-their-will-probe', 'homing-beacon-place', 'interrogation-droid-named-systems', 'show-no-fear-revealed']);
const DROID_NOTE = 'One of these contains the Rebel base.';
const seen = { positions: 0, publicAtBase: 0, ownAtBase: 0, droidAnswers: 0 };

function viewKey(G, viewer) {
  const v = redactStateForViewer(G, viewer);
  return JSON.stringify({ log: v.turnLog, act: v.activationReports ?? [] });
}

function checkPosition(G) {
  const A = G.rebelBaseSystemId;
  const revealedBefore = new Set(G.turnLog.filter((e) => e.kind === 'reveal-base').map((e) => e.payload?.systemId));
  const B = Object.keys(G.map.systems).find((s) => s !== A && !revealedBefore.has(s)
    && !G.catalog.systems[s]?.isCoruscant && !G.map.systems[s].destroyed);
  if (!B) return;
  seen.positions++;
  const moved = { ...G, rebelBaseSystemId: B };
  for (const viewer of ['Empire', null]) {
    const a = viewKey(G, viewer), b = viewKey(moved, viewer);
    check(`${viewer ?? 'spectator'} view does not depend on where the base is`, a === b,
      `turn ${G.timeMarker}: base ${A} vs ${B} — ${a.length} vs ${b.length} chars`);
  }
  // Nothing a non-owner keeps says where the base is; the Empire keeps all its own entries.
  const emp = redactStateForViewer(G, 'Empire');
  const spec = redactStateForViewer(G, null);
  for (const [who, e] of [...spec.turnLog.map((x) => ['spectator', x]), ...emp.turnLog.filter((x) => x.side !== 'Empire').map((x) => ['Empire', x])]) {
    // One exception: Interrogation Droid's answer is SPOKEN to the Empire, so its
    // log keeps the three names (#938) — and only them, never which is the base.
    if (who === 'Empire' && e.kind === 'interrogation-droid-named-systems') {
      seen.droidAnswers++;
      check('Interrogation Droid tells the Empire three names and nothing else',
        e.payload?.named?.length === 3 && e.payload.named.includes(A) && Object.keys(e.payload).every((k) => k === 'named' || k === 'note')
          && (e.payload.note ?? '') === DROID_NOTE, JSON.stringify(e.payload));
      continue;
    }
    check('no base-intel entry reaches a non-owner', !BASE_INTEL.has(e.kind), `${who}: ${e.kind}`);
    check('no kept reveal-base names the hidden base', !(e.kind === 'reveal-base' && e.payload?.systemId === A));
  }
  const ownAll = G.turnLog.filter((e) => e.side === 'Empire').length;
  check('the Empire keeps every one of its own entries', emp.turnLog.filter((e) => e.side === 'Empire').length === ownAll);
  const atBase = emp.turnLog.filter((e) => JSON.stringify(e.payload ?? {}).includes(`"${A}"`));
  seen.publicAtBase += atBase.length;
  seen.ownAtBase += atBase.filter((e) => e.side === 'Empire').length;
}

const GAMES = [
  { seed: 101, expansion: undefined }, { seed: 102, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: false } },
  { seed: 103, expansion: undefined }, { seed: 104, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: false } },
];
for (const { seed, expansion } of GAMES) {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion });
  seedAI(seed);
  let steps = 0;
  while (!G.isGameOver && steps < 200000) {
    if (G.phase !== 'Setup' && !G.rebelBaseRevealed && steps % 7 === 0) checkPosition(G);
    const side = G.currentPlayer;
    if (aiStep(G, side)) { steps++; continue; }
    if (aiStep(G, side === 'Rebel' ? 'Empire' : 'Rebel')) { steps++; continue; }
    break;
  }
}

check('positions with a hidden base were checked', seen.positions > 50, String(seen.positions));
check('the games put public events at the hidden base system (the check is not vacuous)', seen.publicAtBase > 0);
check('…including the Empire\'s own actions there', seen.ownAtBase > 0);
console.log(`coverage: ${JSON.stringify(seen)}`);
for (const f of failures) console.log(f);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
