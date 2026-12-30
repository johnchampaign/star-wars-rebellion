// #942 — card titles on screen must read like the printed cards. The names
// were first derived from image file names, which dropped punctuation ("Were
// The Bait") and kept file-name typos ("The Milleninium Falcon"). Every action,
// mission and tactic title with a scan was checked against it on 2026-12-30;
// these are the ones that were wrong. Ids keep their old spelling on purpose:
// saved games refer to them.
// Run: node scripts/test-card-titles-942.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { console.log(`  ✓ ${name}`); pass++; }
  else { console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); fail++; }
};

const names = new Map();
for (const f of ['actions', 'missions', 'leaders']) {
  (function walk(o) {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== 'object') return;
    if (typeof o.id === 'string' && typeof o.name === 'string') names.set(o.id, o.name);
    Object.values(o).forEach(walk);
  })(JSON.parse(readFileSync(join(ROOT, 'assets', `${f}.json`), 'utf-8')));
}

const PRINTED = {
  'were-the-bait': "We're the Bait",
  'boba-fett-where': 'Boba Fett? Where?',
  'human-cyborg-relations': 'Human-Cyborg Relations',
  'its-a-trap': "It's A Trap",
  'point-blank-assault': 'Point-Blank Assault',
  'the-milleninium-falcon': 'The Millennium Falcon',
  'wookie-guardian': 'Wookiee Guardian',
  'wookie-uprising': 'Wookiee Uprising',
  'long-range-probe': 'Long-Range Probe',
  'subversion-new': 'Subversion',
  'subversion-original': 'Subversion',
  'subversion-new-rebel': 'Subversion',
  'subversion-original-rebel': 'Subversion',
  'obi-wan-kenobi': 'Obi-Wan Kenobi',
};
for (const [id, want] of Object.entries(PRINTED)) {
  check(`${id} reads "${want}"`, names.get(id) === want, `got ${JSON.stringify(names.get(id))}`);
}
// The printed title is singular.
check('Intercept Transmission is singular', [...names.values()].includes('Intercept Transmission')
  && ![...names.values()].includes('Intercept Transmissions'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
