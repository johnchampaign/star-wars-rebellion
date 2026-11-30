// Player report #860 — "Every time I refresh the page, the usual [VASSAL art
// prompt] is there along with the notification about me doing Research and
// Development getting a Construct Factory card. Any way to disable both?"
//
// Two separate causes, both in PlayTab:
//  1. ONLINE, PlayTab mounts straight onto the server's view of a game already
//     in progress. The notice scanner's log cursor started at 0 and nothing
//     fast-forwarded it (resumeSaved() does that for local saves only), so the
//     first refresh() re-queued every "Project card drawn" (and Rebel
//     objective-draw / rescue) notice since turn 1 — on every page load.
//  2. With no art loaded, the "Load VASSAL Art" modal auto-opened on every
//     load, with no way to say "I'm fine without it".
//
// The notice scan lives inside a React callback, so the cursor behaviour is
// pinned by source shape, plus a direct check that a redacted online view still
// carries the Empire's own project-draw entries (which is why it re-fired).
// Run: node scripts/test-reload-notices-860.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const src = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf8');

console.log('#860 online notice cursor');
const decl = src.match(/const seenObjectiveLogIdxRef = useRef<number>\(([^;]*)\);/);
check('cursor ref is declared', !!decl);
check('cursor starts at the online view\'s end of log',
  !!decl && /online\?\.view\?\.turnLog\?\.length/.test(decl[1]), decl?.[1]);
check('cursor still starts at 0 for a local game (fallback ?? 0)', !!decl && /\?\?\s*0\s*$/.test(decl[1]), decl?.[1]);
check('project-draw notices are still produced from the scan',
  /e\.kind === 'project-draw' && humanSidePref === 'Empire'/.test(src));
check('scan still starts from the cursor',
  /for \(let i = seenObjectiveLogIdxRef\.current; i < G\.turnLog\.length; i\+\+\)/.test(src));

// Why it mattered: the Empire's own project-draw survives redaction, so an
// online Empire view of any game past an R&D carries it in turnLog.
const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const { redactStateForViewer } = await import('../src/adapter/redact.ts');
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const G = createGame(data, { seed: 860 });
G.turnLog.push({ kind: 'project-draw', side: 'Empire', turn: 3, payload: { count: 1, drawn: ['construct-factory'] } });
const view = redactStateForViewer(G, 'Empire');
check('Empire\'s online view keeps its own project-draw entry (the replayed notice)',
  view.turnLog.some((e) => e.kind === 'project-draw'));

console.log('#860 art prompt');
check('auto-open is gated on the dismissed flag',
  /if \(!dismissed\) setShowLoadArt\(true\);/.test(src));
check('flag is read from localStorage before auto-opening',
  /dismissed = localStorage\.getItem\(LS_ART_PROMPT_DISMISSED\) === '1'/.test(src));
check('closing the modal without art sets the flag',
  /if \(!artLoaded\.loaded\) \{ try \{ localStorage\.setItem\(LS_ART_PROMPT_DISMISSED, '1'\)/.test(src));
check('toolbar art button still opens the modal unconditionally',
  /onClick=\{\(\) => setShowLoadArt\(true\)\}/.test(src));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
