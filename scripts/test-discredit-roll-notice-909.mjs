// #909 — a Rebel who chose to roll for Discredit Rebellion never saw the die:
// the roll went straight to the log. Both players now get a notice naming the
// faces and saying whether reputation moved. Also pins the card text, which
// said "on any success" while the printed card (and the engine) trigger only
// on a special.
//
// Run: node scripts/test-discredit-roll-notice-909.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const { register } = await import('tsx/esm/api');
register();

const { createGame } = await import('../src/engine/setup.ts');
const phases = await import('../src/engine/phases.ts');

const loadJson = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = {
  systems: loadJson('systems.json'), adjacency: loadJson('adjacency.json'),
  leaders: loadJson('leaders.json'), actions: loadJson('actions.json'),
  missions: loadJson('missions.json'), objectives: loadJson('objectives.json'),
  tactics: loadJson('tactics.json'), probes: loadJson('probes.json'),
};

let pass = 0, fail = 0;
const check = (n, ok, x = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + x}`); ok ? pass++ : fail++; };

console.log('[ #909 — Discredit Rebellion shows the Rebel roll ]');

const seen = { special: false, plain: false };
for (let seed = 1; seed <= 60 && !(seen.special && seen.plain); seed++) {
  const G = createGame(data, { seed, expansion: { enabled: true, roeUnits: true, roeMissions: true } });
  const sid = Object.keys(G.map.systems)[0];
  G.map.systems[sid].sabotage = true;
  G.pendingNotices = [];
  G.pendingChoice = { kind: 'DiscreditRebellionChoice', side: 'Rebel', diceCount: 1, sabotageSystemIds: [sid] };
  const repBefore = G.reputationMarker;
  const r = phases.resolveDiscreditRebellion(G, 'roll');
  const roll = G.turnLog.filter((e) => e.kind === 'discredit-rebellion-roll').pop();
  const notice = (G.pendingNotices ?? []).find((n) => n.id.startsWith('discredit-roll-'));
  if (!r.ok || !roll || !notice) { check(`seed ${seed}: roll resolved with a notice`, false, JSON.stringify({ r, roll: !!roll, notice: !!notice })); break; }
  const face = roll.payload.faces[0];
  const shown = face === 'direct-hit' ? 'direct hit' : face;
  if (roll.payload.special && !seen.special) {
    seen.special = true;
    check('special: notice names the face', notice.details.includes(shown), notice.details);
    check('special: notice says reputation is lost', /lose 1 reputation/.test(notice.details), notice.details);
    check('special: reputation actually moved', G.reputationMarker !== repBefore, `${repBefore} -> ${G.reputationMarker}`);
  } else if (!roll.payload.special && !seen.plain) {
    seen.plain = true;
    check('no special: notice names the face', notice.details.includes(shown), notice.details);
    check('no special: notice says reputation is kept', /keep their reputation/.test(notice.details), notice.details);
    check('no special: reputation unchanged', G.reputationMarker === repBefore, `${repBefore} -> ${G.reputationMarker}`);
    check('no special: sabotage marker stays', G.map.systems[sid].sabotage === true);
  }
}
check('both outcomes were exercised', seen.special && seen.plain, JSON.stringify(seen));

{
  const G = createGame(data, { seed: 3, expansion: { enabled: true, roeUnits: true, roeMissions: true } });
  const sid = Object.keys(G.map.systems)[0];
  G.map.systems[sid].sabotage = true;
  G.pendingNotices = [];
  G.pendingChoice = { kind: 'DiscreditRebellionChoice', side: 'Rebel', diceCount: 1, sabotageSystemIds: [sid] };
  phases.resolveDiscreditRebellion(G, 'remove');
  check('remove branch: no roll notice', !(G.pendingNotices ?? []).some((n) => n.id.startsWith('discredit-roll-')));
  check('remove branch: marker gone', G.map.systems[sid].sabotage === false);
}

{
  const list = Array.isArray(data.missions) ? data.missions : (data.missions.missions ?? Object.values(data.missions));
  const card = list.find((m) => m.id === 'discredit-rebellion');
  check('card text names the special, not "any success"',
    /at least 1 special/.test(card.rulesText) && !/any success/.test(card.rulesText), card.rulesText);
  check('card text still opens with the sabotaged-system target', card.rulesText.startsWith('Resolve on a sabotaged system.'), card.rulesText);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
