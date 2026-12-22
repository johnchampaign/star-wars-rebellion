// #912 (online Rebel player): (1) when deciding whether to cash in Rebel Cell,
// the player could not tell which objectives in hand were scorable this
// Refresh; (2) after declining, the "objective completed" popup never showed.
// (1) The RebelCellDiscard choice now carries `scorable`, computed by the
// engine when it is posted. (2) Online, the report modal only shows to the
// seat whose turn it is, and that seat dismissed the report for BOTH players,
// so a Rebel score often reached only the Empire's screen. Objective reports
// are now acknowledged per seat (allowed out of turn) and leave the queue once
// every human seat has seen them.
// Run: node scripts/test-rebel-cell-scorable-912.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
(await import('tsx/esm/api')).register();
const { createGame } = await import('../src/engine/setup.ts');
const P = await import('../src/engine/phases.ts');
const { rebellionAdapter: AD } = await import('../src/adapter/rebellionAdapter.ts');
const { objectiveReportsFor } = await import('../src/play/reportQueue.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

/** A game at the end of Command with Rebel Cell's marker standing; both sides
 *  pass, which enters Refresh for real and posts the discard offer. */
function toRebelCellOffer(hand) {
  const G = createGame(data, { seed: 3, roeMissions: true, roeUnits: true, forcedBaseSystem: 'sullust', forcedRebelLoyalty: ['naboo', 'corellia', 'kashyyyk'] });
  P.setupAutoFill(G, 'Empire'); P.setupAutoFill(G, 'Rebel');
  G.phase = 'Command'; G.currentPlayer = 'Rebel';
  G.rebel.objectiveHand = ['rebel-cell-2', ...hand];
  G.rebel.activatedPersistentObjectives = ['rebel-cell-2'];
  G.map.systems.naboo.targetMarkers = [{ source: 'rebel-cell-2', placedBy: 'Rebel', placedAt: 0 }];
  P.pass(G, 'Rebel'); P.pass(G, 'Empire');
  return G;
}

console.log('[ the offer says what declining would score ]');
{
  const G = toRebelCellOffer(['leave-no-one-behind-2', 'uprising-3']);
  const pc = G.pendingChoice;
  check('Refresh posted the Rebel Cell offer', pc?.kind === 'RebelCellDiscard', pc?.kind);
  check('Leave No One Behind (no captured leaders) is listed as scorable for 1',
    JSON.stringify(pc?.scorable) === JSON.stringify([{ id: 'leave-no-one-behind-2', rep: 1 }]), JSON.stringify(pc?.scorable));
  check('Uprising (needs 9 Rebel systems) is not', !pc?.scorable?.some((e) => e.id === 'uprising-3'));
  const rep0 = G.reputationMarker;
  P.resolveRebelCellDiscard(G, null);
  check('declining scores it', G.reputationMarker === rep0 - 1 && !G.rebel.objectiveHand.includes('leave-no-one-behind-2'), `rep ${rep0} -> ${G.reputationMarker}`);
  check('…and queues its report', (G.objectiveReports ?? []).some((r) => r.objectiveId === 'leave-no-one-behind-2'));
}
{
  const G = toRebelCellOffer(['uprising-3', 'popular-support-2']);
  check('nothing scorable: an empty list, not a missing one', Array.isArray(G.pendingChoice?.scorable) && G.pendingChoice.scorable.length === 0, JSON.stringify(G.pendingChoice?.scorable));
}

console.log('[ objective reports are acknowledged per seat online ]');
const withReport = (aiSides) => {
  const G = toRebelCellOffer(['leave-no-one-behind-2']);
  P.resolveRebelCellDiscard(G, null);
  G.objectiveReports = [{ objectiveId: 'leave-no-one-behind-2', reputation: 1, via: 'refresh', seq: 5 }];
  if (aiSides) G.aiSides = aiSides;
  return G;
};
{
  const G = withReport();
  check('the Empire dismissing its copy leaves the Rebel\'s', P.acknowledgeReport(G, 'objective', 'Empire').ok && G.objectiveReports.length === 1);
  check('…and the Empire has nothing left to see', objectiveReportsFor(G.objectiveReports, 'Empire').length === 0);
  check('…while the Rebel still does', objectiveReportsFor(G.objectiveReports, 'Rebel').length === 1);
  check('the Empire cannot dismiss it twice', !P.acknowledgeReport(G, 'objective', 'Empire').ok);
  check('once the Rebel dismisses too, it leaves the queue', P.acknowledgeReport(G, 'objective', 'Rebel').ok && G.objectiveReports.length === 0);
}
{
  const G = withReport(['Empire']);
  check('vs the online AI, the human seat alone clears it', P.acknowledgeReport(G, 'objective', 'Rebel').ok && G.objectiveReports.length === 0);
}
{
  const G = withReport();
  check('single-player (no seat) still dismisses outright', P.acknowledgeReport(G, 'objective').ok && G.objectiveReports.length === 0);
}
{
  const G = withReport();
  const ack = { kind: 'acknowledgeReport', reportType: 'objective' };
  check('the server lets a seat dismiss its objective report out of turn', AD.allowsOutOfTurn(ack) === true);
  check('…but not other report kinds', AD.allowsOutOfTurn({ kind: 'acknowledgeReport', reportType: 'combat' }) === false);
  const after = AD.applyAction(G, ack, 'Empire');
  check('an Empire acknowledgement through the adapter marks only its copy',
    JSON.stringify(after.objectiveReports?.[0]?.ackedBy) === '["Empire"]', JSON.stringify(after.objectiveReports));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
