// #950 — passing with a leader still free to activate a system gave no warning
// (only unrevealed missions did).
// Run: node scripts/test-pass-warning-950.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { passWarning } = await import('../src/play/passWarning.ts');

let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

const raw = JSON.parse(readFileSync(join(ROOT, 'assets/leaders.json'), 'utf-8'));
const list = Array.isArray(raw) ? raw : raw.leaders ?? Object.values(raw);
const leaders = Object.fromEntries(list.map((l) => [l.id, l]));
const canActivate = (l) => l.tacticValues && l.tacticValues.space + l.tacticValues.ground > 0;
const fighter = list.find((l) => l.side === 'Empire' && canActivate(l));
const noTactics = list.find((l) => l.side === 'Empire' && l.tacticValues && !canActivate(l));
check('fixture leaders found', !!fighter && !!noTactics);

const game = (leaderPool, leadersOnMissions = []) => ({
  catalog: { leaders },
  empire: { leaderPool, leadersOnMissions },
  rebel: { leaderPool: [], leadersOnMissions: [] },
});
const mission = { missionId: 'm', leaderIds: [] };

const w = passWarning(game([fighter.id]), 'Empire', 'Pass anyway?');
check('a free leader triggers the warning and is named', !!w && w.includes(fighter.name) && w.endsWith('Pass anyway?'), String(w));
check('nothing left to do: no warning', passWarning(game([]), 'Empire', 'Q') === null);
check('a leader who cannot activate does not nag', passWarning(game([noTactics.id]), 'Empire', 'Q') === null);
check('an unrevealed mission still warns', /1 assigned mission /.test(passWarning(game([], [mission]), 'Empire', 'Q') ?? ''));
const both = passWarning(game([fighter.id], [mission, mission]), 'Empire', 'Q');
check('both reasons share one dialog', both.includes('2 assigned missions') && both.includes(fighter.name), both);
check("the other side's leaders don't count", passWarning(game([fighter.id]), 'Rebel', 'Q') === null);

const src = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf-8');
check('Pass and the queued online pass both ask', (src.match(/passWarning\(G, /g) ?? []).length === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
