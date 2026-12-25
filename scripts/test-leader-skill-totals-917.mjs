// Issue #917 — the system view and the mission list show the combined skill
// icons of the leaders there, through the engine's own count.
// Run: node scripts/test-leader-skill-totals-917.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api');
register();
const { createGame } = await import('../src/engine/setup.ts');
const { leaderSkillTotalsText } = await import('../src/play/leaderInfo.ts');
const load = (n) => JSON.parse(readFileSync(join(ROOT, 'assets', `${n}.json`), 'utf-8'));
const data = Object.fromEntries(['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes'].map((n) => [n, load(n)]));
let fail = 0;
const check = (name, got, want) => {
  const ok = got === want; if (!ok) fail++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : ` — got "${got}", want "${want}"`}`);
};
const G = createGame(data, { seed: 1, expansion: { enabled: false } });
// The player's own example: Leia (2/2/1/0) + Rieekan (1/0/1/1).
check('Leia + Rieekan', leaderSkillTotalsText(G, ['princess-leia', 'general-rieekan']), 'Dip 3 · Int 2 · Ops 2 · Log 1');
check('no leaders', leaderSkillTotalsText(G, []), '');
const R = createGame(data, { seed: 1, expansion: { enabled: true, roeUnits: true } });
R.leaderAttachments = { 'princess-leia': ['k2so'] };
const withRing = leaderSkillTotalsText(R, ['princess-leia']);
check('K-2SO ring adds minor Intel and Spec-Ops', /Int 2\+\d minor/.test(withRing) && /Ops 1\+\d minor/.test(withRing), true);
process.exit(fail ? 1 : 0);
