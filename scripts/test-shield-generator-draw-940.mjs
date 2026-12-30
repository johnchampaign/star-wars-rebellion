// #940: the Shield Generator's ability. Faction sheet: "At the start of each ground
// battle step, draw 1 ground tactic card." RoE p.9: with cinematic combat the Rebel
// takes that many cards of their choice back from the discard pile, "immediately
// before players choose their ground tactic cards".
// Run: node scripts/test-shield-generator-draw-940.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { register } from 'tsx/esm/api'; register();
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { createGame } = await import('../src/engine/setup.ts');
const M = await import('../src/engine/mechanics.ts');
const combat = await import('../src/engine/combat.ts');
const { stepOnce } = await import('../src/play/randomAI.ts');
const { shieldGeneratorDrawForCombat } = await import('../src/play/combatTacticsStrip.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
const SYS = 'mon-calamari';
const DISC = ['cin-rebel-ground-tow-cables', 'cin-rebel-ground-take-cover', 'cin-rebel-ground-planetary-shield'];

function fight({ cinematic = true, gens = 1, attacker = 'Empire', discard = [], eliminated = [], ground = true, space = false }) {
  const G = createGame(data, { seed: 31, autoSetupUnits: true,
    expansion: cinematic ? { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: true } : { enabled: false } });
  G.phase = 'Command'; G.map.systems[SYS].units = [];
  G.rebel.actionHand = []; G.empire.actionHand = []; G.rebel.leaderPool = []; G.empire.leaderPool = [];
  if (ground) {
    for (let i = 0; i < 4; i++) { M.deployUnit(G, 'Rebel', 'rebel-trooper', SYS); M.deployUnit(G, 'Empire', 'stormtrooper', SYS); }
  }
  if (space) { M.deployUnit(G, 'Rebel', 'x-wing', SYS); M.deployUnit(G, 'Empire', 'tie-fighter', SYS); }
  for (let i = 0; i < gens; i++) M.deployUnit(G, 'Rebel', 'shield-generator', SYS);
  if (cinematic) { G.rebel.cinematicTacticDiscard = [...discard]; G.rebel.cinematicTacticEliminated = [...eliminated]; }
  G.turnLog.length = 0;
  const deck = [...G.groundTacticDeck];
  combat.beginCombat(G, attacker, 'kessel', SYS);
  combat.runCombat(G);
  return { G, deck };
}
const draws = (G) => G.turnLog.filter((e) => e.kind === 'shield-generator-draw');
const rebelGround = (G) => G.rebel.cinematicTacticDiscard;

console.log('\n[ Cinematic combat ]');
{
  const { G } = fight({ discard: DISC });
  const pc = G.pendingChoice;
  check('the Rebel is asked first, before anyone picks a ground card', pc?.kind === 'MoreDangerousRetrievePick' && pc.side === 'Rebel' && pc.cardId === 'shield-generator', pc?.kind);
  check('one card, from the ground discards', pc?.count === 1 && pc.candidates.length === 3, JSON.stringify(pc));
  check('two cards for one generator is refused', !combat.resolveMoreDangerousRetrievePick(G, DISC.slice(0, 2)).ok);
  check('the pick is accepted', combat.resolveMoreDangerousRetrievePick(G, [DISC[1]]).ok);
  check('that card left the discard pile, the others stayed', !rebelGround(G).includes(DISC[1]) && rebelGround(G).length === 2, JSON.stringify(rebelGround(G)));
  check('then the ground cards are chosen, same round', G.pendingChoice?.kind === 'CinematicTacticSelect' && G.pendingChoice.theater === 'ground' && G.pendingCombat.round === 1, G.pendingChoice?.kind);
  check('the board can say what came back', JSON.stringify(shieldGeneratorDrawForCombat(G)) === JSON.stringify({ count: 1, cards: [DISC[1]] }), JSON.stringify(shieldGeneratorDrawForCombat(G)));
  // Play on with the AI for both seats: once per round, never twice.
  for (let i = 0; i < 400 && G.pendingCombat; i++) {
    if (G.missionReports?.length) G.missionReports = [];
    const s = G.pendingChoice?.side; if (!s || !stepOnce(G, s)) break;
  }
  const rounds = draws(G).map((e) => e.payload.round);
  check('the battle finishes', !G.pendingCombat, G.pendingChoice?.kind);
  check('never twice in a round', new Set(rounds).size === rounds.length, JSON.stringify(rounds));
}
{
  const { G } = fight({ discard: DISC.slice(0, 1), attacker: 'Rebel' });
  check('one discard: it comes back without a question', rebelGround(G).length === 0 && draws(G).length === 1 && G.pendingChoice?.kind === 'CinematicTacticSelect', G.pendingChoice?.kind);
  // Round 2: the card played in round 1 is the one to take back.
  for (let i = 0; i < 200 && G.pendingCombat && G.pendingCombat.round === 1; i++) { const s = G.pendingChoice?.side; if (!s || !stepOnce(G, s)) break; }
  if (G.pendingCombat?.round === 2) check('and again in round 2', draws(G).some((e) => e.payload.round === 2) || G.pendingChoice?.cardId === 'shield-generator', JSON.stringify(draws(G)));
  else check('the battle reached round 2', false, 'pick another seed');
}
{
  const { G } = fight({ gens: 2, discard: DISC });
  check('two generators: two cards', G.pendingChoice?.count === 2, JSON.stringify(G.pendingChoice));
}
{
  const { G } = fight({ discard: DISC, eliminated: [DISC[0]] });
  check('an eliminated card cannot come back', !G.pendingChoice?.candidates?.includes(DISC[0]) && G.pendingChoice?.candidates?.length === 2);
}
{
  const { G } = fight({ discard: [] });
  check('empty discard pile: nothing happens', draws(G).length === 0 && G.pendingChoice?.kind === 'CinematicTacticSelect');
}
{
  const { G } = fight({ gens: 0, discard: DISC });
  check('no generator: nothing happens', draws(G).length === 0 && G.pendingChoice?.kind === 'CinematicTacticSelect');
}
{
  const { G } = fight({ discard: DISC, ground: false, space: true });
  check('space battle only: nothing happens', draws(G).length === 0 && G.pendingChoice?.cardId !== 'shield-generator');
}
{
  const { G } = fight({ discard: DISC });
  const before = [...G.pendingChoice.candidates];
  check('the AI answers it', stepOnce(G, 'Rebel') && draws(G).length === 1 && before.includes(draws(G)[0].payload.retrieved[0]));
}

console.log('\n[ Base game ]');
for (const attacker of ['Empire', 'Rebel']) {
  const { G, deck } = fight({ cinematic: false, gens: 2, attacker });
  const c = G.pendingCombat;
  const e = draws(G)[0];
  const rebelHand = attacker === 'Rebel' ? c?.attackerHand : c?.defenderHand;
  const used = [...(rebelHand ?? []), ...G.groundTacticDiscard];
  check(`${attacker} attacks: the Rebel drew the top 2 ground cards`, e?.payload.count === 2 && deck.slice(0, 2).every((id) => used.includes(id)), JSON.stringify({ e, used, top: deck.slice(0, 2) }));
  check(`${attacker} attacks: the log keeps the cards secret`, e && !('retrieved' in e.payload) && !JSON.stringify(e.payload).includes(deck[0]));
}

console.log('\n[ Online ]');
{
  const { G } = fight({ discard: DISC });
  const reb = redactStateForViewer(structuredClone(G), 'Rebel').pendingChoice;
  const emp = redactStateForViewer(structuredClone(G), 'Empire').pendingChoice;
  check('the Rebel player gets the question', reb?.kind === 'MoreDangerousRetrievePick' && reb.candidates.length === 3, reb?.kind);
  check('the Empire player just waits', emp?.kind === 'OpponentChoice' && emp.side === 'Rebel', emp?.kind);
  combat.resolveMoreDangerousRetrievePick(G, [DISC[0]]);
  const seen = shieldGeneratorDrawForCombat(redactStateForViewer(structuredClone(G), 'Empire'));
  check('and can read which faceup card came back', seen?.cards[0] === DISC[0], JSON.stringify(seen));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
