// #886 (jniabn, online Rebel vs a human Empire): "Action card for boba fett to
// prevent any leader sent to oppose mission is not shown in log."
//
// Blindside is a Special-timing action card. RR "Action Cards": "When a player
// uses an action card, he flips the card faceup, resolves its ability, and then
// returns it to the game box" — so the play is public. But the Special-timing
// cards (played from an offer mid-mission or mid-combat) only logged their own
// '<card>-applied' kind, never the public 'action-card-play' entry the other
// timings log. Online, per-seat redaction default-denies unknown kinds, so the
// opponent's log carried no trace that the card had been played.
//
// Pins: playing Blindside logs 'action-card-play', the Rebel seat's redacted
// log keeps it, declining logs nothing public, and every Special card that
// goes from hand to the discard logs the same entry.
// Run: node scripts/test-special-card-play-public-886.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

/** Boba Fett reveals an Empire attempt mission while the Empire holds
 *  Blindside; returns the game paused on the Blindside offer. */
function blindsideOffer() {
  const probe = createGame(data, { seed: 886, autoSetupUnits: true });
  const attempts = Object.values(probe.catalog.missions).filter((m) => m.side === 'Empire' && m.isAttempt).map((m) => m.id);
  const systems = Object.keys(probe.map.systems);
  for (const missionId of attempts) {
    for (const sys of systems) {
      const G = createGame(data, { seed: 886, autoSetupUnits: true });
      if (sys === G.rebelBaseSystemId) continue;
      G.empire.leaderPool = G.empire.leaderPool.filter((l) => l !== 'boba-fett');
      if (!G.empire.missionHand.includes(missionId)) G.empire.missionHand.push(missionId);
      G.empire.leadersOnMissions.push({ missionId, leaderIds: ['boba-fett'] });
      if (!G.empire.actionHand.includes('blindside')) G.empire.actionHand.push('blindside');
      G.phase = 'Command'; G.currentPlayer = 'Empire'; G.passedThisCommand = [];
      let r; try { r = phases.revealMission(G, 'Empire', missionId, sys); } catch { continue; }
      if (r.ok && G.pendingChoice?.kind === 'BlindsideOffer') return { G, missionId };
    }
  }
  throw new Error('no Empire attempt mission reached the Blindside offer');
}
const plays = (log) => log.filter((e) => e.kind === 'action-card-play' && e.payload?.cardId === 'blindside');

console.log('[ playing Blindside is on the public record ]');
{
  const { G, missionId } = blindsideOffer();
  console.log(`  (mission used: ${missionId})`);
  check('nothing is logged as played before the Empire decides', plays(G.turnLog).length === 0);
  const r = phases.resolveBlindsideOffer(G, true);
  check('the play is accepted', r.ok === true, JSON.stringify(r));
  check('the card left the hand for the discard', !G.empire.actionHand.includes('blindside') && G.empire.actionDiscard.includes('blindside'));
  const p = plays(G.turnLog);
  check("it logs one 'action-card-play' for Blindside", p.length === 1 && p[0].side === 'Empire', JSON.stringify(p));
  const rebelView = redactStateForViewer(G, 'Rebel');
  check("the Rebel seat's log keeps it (the reported gap)", plays(rebelView.turnLog).length === 1);
}

console.log('[ declining it tells the Rebel nothing ]');
{
  const { G } = blindsideOffer();
  phases.resolveBlindsideOffer(G, false);
  check('no play is logged', plays(G.turnLog).length === 0);
  check('the card stays in hand', G.empire.actionHand.includes('blindside'));
  const rebelView = redactStateForViewer(G, 'Rebel');
  check('the Rebel seat sees no Blindside entry at all', !JSON.stringify(rebelView.turnLog).includes('blindside'));
}

console.log('[ every Special card that is played from hand logs the public entry ]');
{
  const special = Object.values(createGame(data, { seed: 1 }).catalog.actions).filter((c) => c.timing === 'Special').map((c) => c.id);
  const src = readFileSync(join(ROOT, 'src/engine/phases.ts'), 'utf8') + readFileSync(join(ROOT, 'src/engine/combat.ts'), 'utf8');
  check('the catalog lists Special-timing cards', special.length > 0, String(special.length));
  for (const id of special) {
    // Only cards with a hand -> discard play path; ring cards discard their ring instead.
    const discards = (src.match(new RegExp(`actionHand\\.splice[^\\n]*\\n?[^\\n]*actionDiscard\\.push\\('${id}'\\)`, 'g')) ?? []).length;
    if (discards === 0) continue;
    const logged = (src.match(new RegExp(`kind: 'action-card-play', side: '(Rebel|Empire)', payload: \\{ cardId: '${id}'`, 'g')) ?? []).length;
    check(`${id}: ${discards} play path(s), each logged`, logged === discards, `logged ${logged}`);
  }
}

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
