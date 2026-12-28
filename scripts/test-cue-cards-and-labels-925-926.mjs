// #925: an opponent's action card (Ambush) said only that units died — the panel
//       must carry the card so its text can be printed, with leader and system.
// #926: on Nal Hutta the green and yellow cue labels were drawn on top of each
//       other. The old stacking is kept here as the control: it must overlap.
// Run: node scripts/test-cue-cards-and-labels-925-926.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
const { lastOpponentCues } = await import('../src/play/opponentCues.ts');
const { CueLabelLayout } = await import('../src/play/cueLabelLayout.ts');
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
  .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf8'))]));
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

console.log('#925 Ambush');
{
  const G = createGame(data, { seed: 925, autoSetupUnits: true });
  G.phase = 'Assignment'; G.currentPlayer = 'Rebel'; G.pendingChoice = undefined; G.turnLog.length = 0;
  const [sys] = Object.entries(G.map.systems).find(([, s]) => s.units.filter((u) => u.side === 'Empire' && G.catalog.unitTypes[u.typeId].theater === 'ground').length >= 2);
  if (!G.rebel.leaderPool.includes('general-madine')) G.rebel.leaderPool.push('general-madine');
  G.rebel.actionHand = ['ambush'];
  G.pendingChoice = { kind: 'PlayAssignmentActionCard', side: 'Rebel', candidates: ['ambush'] };
  phases.playAssignmentActionCard(G, 'ambush');
  const r = phases.resolveActionCardSystemPick(G, sys);
  check('Ambush can be played', r.ok, r.reason);
  const pick = G.pendingChoice?.candidates?.slice(0, 1) ?? [];
  const r2 = phases.resolveDestroyUpToHealth(G, pick);
  check('and destroys a unit', r2.ok, r2.reason);
  const cue = lastOpponentCues(redactStateForViewer(G, 'Empire'), 'Empire')?.cues.at(-1);
  const name = G.catalog.systems[sys].name;
  check('the Empire\'s cue carries the card', cue?.cardIds.join() === 'ambush', JSON.stringify(cue));
  check('its text is in the catalog the Empire is sent', /destroy up to 3 health/i.test(redactStateForViewer(G, 'Empire').catalog.actions.ambush.rulesText));
  check('the title names the leader and the system', cue?.title === `Played “Ambush” (${G.catalog.leaders['general-madine'].name}) at ${name}`, cue?.title);
  check('and what was destroyed is listed', cue?.details.some((d) => d.startsWith('Destroyed:') && d.includes(name)), cue?.details.join('; '));
}

console.log('#926 labels');
{
  const W = 1200, H = 600, SCALE = 1200 / 3180, R = 16;
  const nal = data.systems.systems?.find?.((s) => s.id === 'nal-hutta') ?? Object.values(data.systems).flat().find((s) => s?.id === 'nal-hutta');
  const x = nal.boardPos.x * SCALE, y = nal.boardPos.y * SCALE;
  const base = y - R - 14 - 9 - 7; // one row of unit icons
  const texts = ['+2 Rebel Troopers', 'queued: 1 Rebel Vanguard, 1 X-Wing', 'now Rebel', 'Build Alliance'];
  const box = (t, p) => { const h = CueLabelLayout.textWidth(t) / 2; return { l: p.x - h, r: p.x + h, t: p.y - 11, b: p.y + 3 }; };
  const overlaps = (bs) => bs.some((a, i) => bs.some((b, j) => j > i && a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b));
  const inside = (bs) => bs.every((b) => b.l >= 0 && b.r <= W && b.t >= 0 && b.b <= H);
  check('control: the old stacking overlaps at Nal Hutta',
    overlaps(texts.map((t, k) => box(t, { x, y: Math.max(12, base - k * 14) }))));
  const L = new CueLabelLayout(W, H);
  const placed = texts.map((t) => box(t, L.place(x, base, y + R + 36, t)));
  check('the labels no longer overlap', !overlaps(placed), JSON.stringify(placed));
  check('and stay on the map', inside(placed), JSON.stringify(placed));

  // Every system at once, four labels each: nothing overlaps or leaves the map.
  const all = (data.systems.systems ?? Object.values(data.systems).flat()).filter((s) => s?.boardPos);
  const L2 = new CueLabelLayout(W, H);
  const two = all.flatMap((s) => texts.slice(0, 2).map((t) => box(t, L2.place(s.boardPos.x * SCALE, s.boardPos.y * SCALE - R - 30, s.boardPos.y * SCALE + R + 36, t))));
  check(`two labels on each of ${all.length} systems: none overlap`, all.length === 32 && !overlaps(two));
  check('and all stay on the map', inside(two));
  const first = new CueLabelLayout(W, H).place(600, 300, 380, 'now Rebel');
  check('a lone label stays where it always was', first.x === 600 && first.y === 300);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
