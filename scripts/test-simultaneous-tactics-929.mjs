// Player report #929: online, the defender had to wait for the attacker's
// cinematic tactic pick before choosing their own. RoE p.9: "Each player
// simultaneously chooses 1 tactic card from his deck ... and places it facedown."
//
// Plays real cinematic games to each tactic prompt, then answers it in both
// orders through the online adapter: the result must be the same game. Also
// covers what must stay sequential, whose clock it is, and #935/#937 wording.
// Run: node scripts/test-simultaneous-tactics-929.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const { stepOnce, seedAI } = await import('../src/play/randomAI.ts');
const { rebellionAdapter: A } = await import('../src/adapter/rebellionAdapter.ts');
const { earlyCinematicSelect } = await import('../src/engine/combat.ts');
const { currentActorOf } = await import('../functions/_lib/gameServer.ts');
const { waitingFor } = await import('../src/adapter/waitingFor.ts');
const { reputationGap } = await import('../src/play/reputationGap.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
let pass = 0, fail = 0; const failures = new Map();
const check = (n, ok, d = '') => { if (ok) { pass++; return; } fail++; if (!failures.has(n)) failures.set(n, d); };
const other = (s) => (s === 'Rebel' ? 'Empire' : 'Rebel');
// The two orders log the same events; only the prompts and timestamps differ.
const essence = (G) => JSON.stringify({ ...G, catalog: 0, turnLog: G.turnLog
  .filter((e) => e.kind !== 'choice-request' && e.kind !== 'cinematic-deck-recycle').map((e) => [e.kind, e.side, e.payload]),
  pendingCombat: G.pendingCombat && { ...G.pendingCombat, cinematicSelections: Object.entries(G.pendingCombat.cinematicSelections ?? {}).sort() } });

let prompts = 0;
for (const seed of [4, 5, 6]) {
  const G = createGame(data, { seed, autoSetupUnits: true, expansion: { enabled: true, roeUnits: true, roeMissions: true, cinematicCombat: true } });
  seedAI(seed);
  for (let i = 0; i < 20000 && !G.isGameOver; i++) {
    const pc = G.pendingChoice;
    if (pc?.kind === 'CinematicTacticSelect') {
      const first = pc.side, second = other(first);
      const before = JSON.stringify({ ...G, catalog: 0 });
      const early = earlyCinematicSelect(G, second);
      check('offering the early pick changes nothing', before === JSON.stringify({ ...G, catalog: 0 }));
      check('the side being asked has no "early" pick', earlyCinematicSelect(G, first) === null);
      if (early) {
        prompts++;
        const v = A.viewFor(G, second);
        check('both may act', A.canAct(G, first) && A.canAct(G, second));
        check('the clock stays on the side asked first',
          currentActorOf({ you: second, yourTurn: true, gameOver: false, view: v }) === first
          && currentActorOf({ you: first, yourTurn: true, gameOver: false, view: A.viewFor(G, first) }) === first);
        const o1 = pc.options[0].cardId, o2 = early.options[early.options.length - 1].cardId;
        const pick = (cardId) => ({ kind: 'resolveCinematicTacticSelect', cardId, useTop: false });
        const E1 = A.applyAction(G, pick(o2), second);
        check('after an early pick the other side is still asked', E1.pendingChoice?.kind === 'CinematicTacticSelect' && E1.pendingChoice.side === first);
        check('...the early picker is done', !A.canAct(E1, second) && !A.tryApplyAction(E1, pick(o2), second).ok);
        check('...and the opponent is not shown the pick', !JSON.stringify({ ...A.viewFor(E1, first), catalog: 0 }).includes(`"${second}:${pc.theater}:${pc.round}":{`));
        const viaEarly = A.applyAction(E1, pick(o1), first);
        const S1 = A.applyAction(G, pick(o1), first);
        check('normal order asks the second side next', S1.pendingChoice?.kind === 'CinematicTacticSelect' && S1.pendingChoice.side === second);
        check('normal order offers the same cards', JSON.stringify(S1.pendingChoice.options) === JSON.stringify(early.options));
        const viaNormal = A.applyAction(S1, pick(o2), second);
        check('both orders give the same game', essence(viaEarly) === essence(viaNormal));
        check('a card from the wrong deck is refused', !A.tryApplyAction(G, pick(o1), second).ok);
        const intel = { ...G, pendingCombat: { ...G.pendingCombat, flags: { ...G.pendingCombat.flags, goodIntelActive: true } } };
        check('Good Intel stays one after the other', earlyCinematicSelect(intel, second) === null);
        check('an extra card stays one after the other', earlyCinematicSelect({ ...G, pendingChoice: { ...pc, extra: true } }, second) === null);
      }
    }
    if (stepOnce(G, G.currentPlayer)) continue;
    if (!stepOnce(G, other(G.currentPlayer))) break;
  }
}
check('met enough tactic prompts', prompts >= 10, `${prompts}`);

// #937: the card is already faceup, so say its name.
const G = createGame(data, { seed: 937, autoSetupUnits: true, expansion: { enabled: true } });
G.phase = 'Assignment';
const says = (pendingChoice, side) => waitingFor({ ...G, pendingChoice }, side);
check('#937 names Early Promotion', says({ kind: 'StartingCardBranch', side: 'Empire', cardId: 'early-promotion', canDraw: true }, 'Empire') === 'resolve “Early Promotion”');
check('#937 and its placement step', says({ kind: 'Choice', side: 'Empire', tag: 'early-promotion-place' }, 'Empire') === 'resolve “Early Promotion”');
check('#937 and Rebel Extremist', says({ kind: 'StartingCardBranch', side: 'Rebel', cardId: 'rebel-extremist', canDraw: true }, 'Rebel') === 'resolve “Rebel Extremist”');
check('other generic choices stay general', says({ kind: 'Choice', side: 'Empire', tag: 'anything' }, 'Empire') === 'finish the Assignment phase');
check('#933 gap', reputationGap({ reputationMarker: 12, timeMarker: 7 }).startsWith('5 away'));

for (const [n, d] of failures) console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`);
console.log(`${prompts} prompts; ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
