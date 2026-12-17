// #903: a Rebel who clicked through Infiltration could never find out which
// objective went on top and which to the bottom — the log entry was hidden from
// everyone. Plant False Lead logged only counts. Both are now owner-only (the
// Rebel re-reads them by name; the Empire never sees them).
// Run: node scripts/test-log-privacy-903.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

const src = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf8');
const setOf = (name) => {
  const m = src.match(new RegExp(`const ${name} = new Set<string>\\(\\[([\\s\\S]*?)\\]\\);`));
  return new Set(m ? [...m[1].replace(/\/\/.*$/gm, '').matchAll(/'([^']+)'/g)].map((x) => x[1]) : []);
};
const OWNER_ONLY = setOf('OWNER_ONLY_KINDS');
const HIDDEN = setOf('ONSCREEN_HIDDEN_KINDS');
const visible = (e, human) => (OWNER_ONLY.has(e.kind) ? e.side === human : !HIDDEN.has(e.kind));

for (const kind of ['objective-peek', 'plant-false-lead']) {
  check(`${kind} is readable by the Rebel`, visible({ kind, side: 'Rebel' }, 'Rebel'));
  check(`${kind} is hidden from the Empire`, !visible({ kind, side: 'Rebel' }, 'Empire'));
}
check('the log panel renders these by name', /entry\.kind === 'objective-peek'[\s\S]{0,600}DeckPlacementEntry/.test(src));

// Online: the server-side scrub keeps the viewer's own side-tagged entries and
// drops them for the opponent (default-deny; neither kind is public).
const red = readFileSync(join(ROOT, 'src/adapter/redact.ts'), 'utf8');
const pub = red.match(/PUBLIC_LOG_KINDS[^=]*= new Set\(\[([\s\S]*?)\]\);/)[1].replace(/\/\/.*$/gm, '');
check('neither kind is public in the online scrub', !/'objective-peek'|'plant-false-lead'/.test(pub));

const eng = readFileSync(join(ROOT, 'src/engine/phases.ts'), 'utf8');
check('Plant False Lead logs the card ids', /kind: 'plant-false-lead'[\s\S]{0,400}topIds: top, bottomIds: bottom/.test(eng));
check('Infiltration logs kept/bottomed', /kind: 'objective-peek'[\s\S]{0,200}kept: onTop/.test(eng));

console.log(fail === 0 ? `\nALL PASS — ${pass} passed, 0 failed` : `\nFAILURES — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
