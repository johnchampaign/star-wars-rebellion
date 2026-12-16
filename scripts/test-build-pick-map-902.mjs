// #902: "While choosing units to be built, I cannot properly see the map.
// Seeing the map is essential so I can properly plan transport."
//
// The build picker was a centred dialog over a blacked-out board. It now shows
// the board beside the choices, like the deploy step; on a narrow window it
// stays a dialog and points at "Peek board".
//
// Renders the real BuildPickModal for a real BuildPick reached through the
// engine. PlayTab needs Vite's import.meta.env, so it is loaded through Vite's
// module transform (no port is opened).
// Run: node scripts/test-build-pick-map-902.mjs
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
const load = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = Object.fromEntries(
  ['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes']
    .map((k) => [k, load(`${k}.json`)]));

globalThis.window = { innerWidth: 1600, addEventListener() {}, removeEventListener() {} };
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) };

const vite = await createServer({
  root: ROOT, configFile: false, plugins: [react()], appType: 'custom', logLevel: 'error',
  server: { middlewareMode: true, hmr: false, ws: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  const { createGame } = await vite.ssrLoadModule('/src/engine/setup.ts');
  const phases = await vite.ssrLoadModule('/src/engine/phases.ts');
  const { BuildPickModal } = await vite.ssrLoadModule('/src/play/PlayTab.tsx');

  // Expansion units on: base-game Empire icons each have one legal unit, so the
  // Empire is never asked otherwise.
  const toBuildPick = (side, seed) => {
    const G = createGame(data, { seed, expansion: { enabled: true, roeUnits: true, roeMissions: true } });
    const settle = () => {
      for (let i = 0; i < 80 && G.pendingChoice; i++) {
        const pc = G.pendingChoice;
        if (pc.kind === 'StartingCardBranch') phases.resolveStartingCardBranch(G, 'draw');
        else if (pc.kind === 'RecruitActionCardPick') phases.resolveRecruitActionCardPick(G, pc.drawnIds[0]);
        else if (pc.kind === 'RecruitLeaderPick') phases.resolveRecruitLeaderPick(G, pc.candidates[0]);
        else if (pc.kind === 'BuildPick' && pc.side !== side) phases.resolveBuildPicks(G, pc.picks.map((p) => p.legalUnitTypes[0]));
        else if (pc.kind === 'DeployUnitPick' && pc.side !== side) phases.resolveDeployUnitPick(G, pc.candidates[0]);
        else break;
      }
    };
    for (const step of [phases.skipAssignment, phases.pass]) {
      for (const s of ['Rebel', 'Empire']) { settle(); step(G, s); }
    }
    settle();
    return G;
  };

  for (const side of ['Rebel', 'Empire']) {
    const G = toBuildPick(side, 902);
    const choice = G.pendingChoice;
    check(`${side}: reached the build choice`, choice?.kind === 'BuildPick' && choice.side === side, `${choice?.kind}/${choice?.side}`);
    if (choice?.kind !== 'BuildPick') continue;

    const render = (w) => {
      globalThis.window.innerWidth = w;
      return renderToStaticMarkup(createElement(BuildPickModal, {
        G, systems: data.systems.systems, masks: load('board-mask.json').masks, humanSide: side, choice, onSubmit() {},
      }));
    };
    const names = data.systems.systems.map((s) => s.name);
    const shown = (html) => names.filter((n) => html.includes(n.replace(/'/g, '&#x27;'))).length;
    const wide = render(1600), narrow = render(600);
    check(`${side}: wide window shows every system on the map`, shown(wide) === names.length, `${shown(wide)}/${names.length}`);
    check(`${side}: wide window keeps every choice and the confirm button`,
      (wide.match(/type="radio"/g) ?? []).length === choice.picks.reduce((n, p) => n + p.legalUnitTypes.length, 0)
      && wide.includes('Confirm builds'));
    check(`${side}: wide window needs no Peek hint`, !wide.includes('Peek board'));
    check(`${side}: narrow window drops the map and points to Peek board`,
      shown(narrow) < names.length && narrow.includes('Peek board') && narrow.includes('Confirm builds'));
  }
} finally {
  await vite.close();
}
console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
