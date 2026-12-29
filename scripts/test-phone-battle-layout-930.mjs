// #930: on a phone held upright, the battle screen drew both sides next to each
// other. The attacker's lanes ran off the LEFT edge, which can't be scrolled to,
// so its undamaged units were invisible, and the decision panel covered most of
// what was left. On a narrow screen the sides are now stacked and the panel can
// be folded away. A computer screen keeps the old layout.
//
// Renders the real CombatBoardLive for a battle reached through the engine.
// Run: node scripts/test-phone-battle-layout-930.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, x = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + x}`); ok ? pass++ : fail++; };
const data = Object.fromEntries(
  ['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
    .map((k) => [k, JSON.parse(readFileSync(join(ROOT, 'assets', `${k}.json`), 'utf-8'))]));

// A stand-in for the browser's own media-query matching.
let size = { w: 1280, h: 800 };
const matches = (q) => q.split(',').some((part) => {
  const m = /max-(width|height): (\d+)px/.exec(part);
  return m[1] === 'width' ? size.w <= +m[2] : size.h <= +m[2];
});
globalThis.window = {
  get innerWidth() { return size.w; }, get innerHeight() { return size.h; },
  matchMedia: (q) => ({ matches: matches(q), addEventListener() {}, removeEventListener() {} }),
  addEventListener() {}, removeEventListener() {},
};
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };

const vite = await createServer({
  root: ROOT, configFile: false, plugins: [react()], appType: 'custom', logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  const { createGame } = await vite.ssrLoadModule('/src/engine/setup.ts');
  const { stepOnce, seedAI } = await vite.ssrLoadModule('/src/play/randomAI.ts');
  const { CombatBoardLive } = await vite.ssrLoadModule('/src/play/CombatBoardLive.tsx');

  const G = createGame(data, { seed: 3, autoSetupUnits: true });
  seedAI(3);
  let found = false;
  for (let i = 0; i < 8000 && !G.isGameOver && !found; i++) {
    found = G.pendingChoice?.kind === 'CombatAssignDamage';
    if (!found && !stepOnce(G, G.currentPlayer) && !stepOnce(G, G.currentPlayer === 'Rebel' ? 'Empire' : 'Rebel')) break;
  }
  check('reached a battle with damage to assign', found, G.pendingChoice?.kind);

  const render = (w, h) => {
    size = { w, h };
    return renderToStaticMarkup(createElement(CombatBoardLive, {
      G, humanSide: G.pendingChoice.side, onPersist() {}, online: true,
    }));
  };
  const SIDE_BY_SIDE = 'grid-template-columns:1fr auto 1fr';
  const FOLD = 'Hide this to see the units';

  const desktop = render(1280, 800), phone = render(375, 812), sideways = render(812, 375);
  check('computer: the two sides are next to each other', desktop.includes(SIDE_BY_SIDE));
  check('computer: no fold button', !desktop.includes(FOLD));
  check('phone: the two sides are stacked', !phone.includes(SIDE_BY_SIDE));
  check('phone: no lane has a fixed minimum width', !/grid-template-columns:repeat\(\d+, minmax\(56px/.test(phone));
  check('phone: the decision panel can be folded', phone.includes(FOLD));
  check('phone: the decision is shown unfolded at first', phone.includes('Assign damage'));
  check('phone on its side: sides next to each other, panel can be folded',
    sideways.includes(SIDE_BY_SIDE) && sideways.includes(FOLD));
} finally { await vite.close(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
