// #941 — after Plant False Lead the Empire can see WHICH probe cards left its
// hand (it held them), but never whether each went on the top or the bottom of
// the deck, nor in what order ("without showing them to the Imperial player").
// Run: node scripts/test-plant-false-lead-empire-941.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
const { readableEntry } = await import('../src/play/logExport.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));

/** Resolve the placement; `arrange` turns the taken cards into placements. */
const play = (arrange) => {
  const G = createGame(data, { seed: 21, autoSetupUnits: true });
  G.phase = 'Command'; G.currentPlayer = 'Rebel'; G.pendingNotices = [];
  const cards = G.probeDeck.splice(0, 4);
  G.pendingChoice = { kind: 'PlantFalseLeadPlacement', side: 'Rebel', cards };
  const r = phases.resolvePlantFalseLeadPlacement(G, arrange(cards));
  check('the placement is accepted', r.ok, r.reason);
  return { G, cards };
};
const bottoms = play((c) => c.map((cardId) => ({ cardId, position: 'bottom' })));
const mixed = play((c) => [...c].reverse().map((cardId, i) => ({ cardId, position: i % 2 ? 'bottom' : 'top' })));

const { G, cards } = bottoms;
const names = cards.map((id) => G.catalog.probes[id].systemName);
const emp = redactStateForViewer(G, 'Empire');
const entry = emp.turnLog.find((e) => e.kind === 'probe-cards-returned');
check('Empire log lists exactly the cards taken', !!entry && [...entry.payload.probeIds].sort().join() === [...cards].sort().join());
check('Empire is told by name', emp.pendingNotices.length === 1 && names.every((n) => emp.pendingNotices[0].details.includes(n)), JSON.stringify(emp.pendingNotices));
const line = entry ? readableEntry(emp, entry, { visible: () => true, redacted: () => false, countOnly: () => false }) : '';
check('the downloaded log names the systems', names.every((n) => line.includes(n)), line);
check('Empire never gets the placement entry', !emp.turnLog.some((e) => e.kind === 'plant-false-lead'));

const seen = (g) => { const v = redactStateForViewer(g, 'Empire');
  return JSON.stringify([v.pendingNotices, v.turnLog.map((e) => [e.kind, e.payload]), v.probeDeck]); };
check('what the Empire sees is the same however the cards were placed', seen(G) === seen(mixed.G));

const reb = redactStateForViewer(G, 'Rebel');
check('Rebel still reads the placement', reb.turnLog.some((e) => e.kind === 'plant-false-lead' && e.payload.bottomIds.length === 4));
check('the notice is not for the Rebel', reb.pendingNotices.length === 0);
const src = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf8');
check('on screen the entry is owner-only', /OWNER_ONLY_KINDS = new Set[\s\S]*?'probe-cards-returned'[\s\S]*?\]\);/.test(src.split('const OPPONENT_SECRET_KINDS')[0]));

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
