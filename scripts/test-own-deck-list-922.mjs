// Issue #922 — a player can list the cards left in their OWN decks, and the
// list never gives away draw order, boxed objectives, or the opponent's cards.
// Run: node scripts/test-own-deck-list-922.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api');
register();
const { createGame } = await import('../src/engine/setup.ts');
const { ownDeckLists } = await import('../src/engine/ownDecks.ts');
const { redactStateForViewer, HIDDEN } = await import('../src/adapter/redact.ts');
const load = (n) => JSON.parse(readFileSync(join(ROOT, 'assets', `${n}.json`), 'utf-8'));
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes'].map((n) => [n, load(n)]));
let fail = 0;
const check = (name, ok) => { if (!ok) fail++; console.log(`  ${ok ? '✓' : '✗'} ${name}`); };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sort = (a) => [...a].sort();

for (const expansion of [{ enabled: false }, { enabled: true, roeUnits: true }]) {
  const label = expansion.enabled ? 'RoE' : 'base';
  const G = createGame(data, { seed: 922, expansion });
  const reb = redactStateForViewer(G, 'Rebel');
  const emp = redactStateForViewer(G, 'Empire');
  check(`${label}: Empire sees its missions, projects and actions`,
    same(emp.ownDeckLists.missions, sort(G.empire.missionDeck)) && same(emp.ownDeckLists.projects, sort(G.empire.projectDeck))
    && same(emp.ownDeckLists.actions, sort(G.empire.actionDeck)) && G.empire.missionDeck.length > 0);
  check(`${label}: Rebel sees its missions and actions`,
    same(reb.ownDeckLists.missions, sort(G.rebel.missionDeck)) && same(reb.ownDeckLists.actions, sort(G.rebel.actionDeck)));
  check(`${label}: each seat gets only its own list`,
    emp.ownDeckLists.side === 'Empire' && emp.ownDeckLists.objectives === undefined
    && reb.ownDeckLists.side === 'Rebel' && reb.ownDeckLists.projects === undefined);
  check(`${label}: spectators get none`, redactStateForViewer(G, null).ownDeckLists === undefined);
  check(`${label}: the decks themselves stay masked`,
    [...emp.empire.missionDeck, ...emp.empire.projectDeck, ...emp.empire.actionDeck, ...reb.rebel.objectiveDeck].every((x) => x === HIDDEN));

  // Reordering every deck must not change what either seat receives.
  const R = structuredClone(G);
  for (const f of [R.rebel, R.empire]) for (const k of ['missionDeck', 'actionDeck', 'projectDeck', 'objectiveDeck']) f[k]?.reverse();
  check(`${label}: the lists don't depend on draw order`,
    same(ownDeckLists(R, 'Rebel'), ownDeckLists(G, 'Rebel')) && same(ownDeckLists(R, 'Empire'), ownDeckLists(G, 'Empire')));

  // Objectives: everything unseen, whichever ones setup returned to the box.
  const unseen = ownDeckLists(G, 'Rebel').objectives;
  const pool = Object.values(G.catalog.objectives).filter((o) => expansion.enabled || o.set !== 'rote').map((o) => o.id);
  check(`${label}: unseen objectives = every objective not in hand`,
    same(unseen, sort(pool.filter((id) => !G.rebel.objectiveHand.includes(id)))));
  check(`${label}: the deck is ${expansion.enabled ? 'only part of' : 'exactly'} that list`,
    G.rebel.objectiveDeck.every((id) => unseen.includes(id)) && (unseen.length > G.rebel.objectiveDeck.length) === expansion.enabled);
  // A scored card leaves the list; one that went back under the deck returns.
  const id = G.rebel.objectiveHand.shift();
  G.rebel.scoredObjectives = [{ objectiveId: id }];
  check(`${label}: a scored objective is not listed`, !ownDeckLists(G, 'Rebel').objectives.includes(id));
  G.rebel.objectiveDeck.push(id);
  check(`${label}: a scored objective returned to the deck is listed again`, ownDeckLists(G, 'Rebel').objectives.includes(id));
}
console.log(fail ? `\n${fail} FAILED` : '\nALL PASS');
process.exit(fail ? 1 : 0);
