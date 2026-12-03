// #865 — reports sent from an online game carried the wrong side and game id
// (both were read from the last LOCAL game), the dialog was invisible while
// peeking at the board, and the online notice gate used the same stale side.
// The server half runs the real handler; the React half is pinned by source.
// Run: node scripts/test-online-report-labels-865.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const { onRequestPost } = await import('../functions/api/report.ts');

async function issueBodyFor(report) {
  let sent = null;
  const real = globalThis.fetch;
  globalThis.fetch = async (_u, o) => { sent = JSON.parse(o.body); return new Response(JSON.stringify({ html_url: 'x', number: 1 })); };
  try {
    const request = new Request('http://localhost/api/report', { method: 'POST', body: JSON.stringify({ description: 'test', ...report }) });
    const r = await onRequestPost({ request, env: { SWR_BUGREPORT_TOKEN: 'test', SWR_BUGREPORT_REPO: 'o/r' } });
    return { status: r.status, body: sent?.body ?? '' };
  } finally { globalThis.fetch = real; }
}
console.log('#865 report handler');
const human = await issueBodyFor({ online: true, humanSide: 'Empire', gameId: 'srv-1' });
check('online vs a person does not claim an AI opponent', human.status === 200
  && human.body.includes('**Reporter played: Empire** (online opponent: human)') && human.body.includes('- online: `true`'), human.body);
const ai = await issueBodyFor({ online: true, humanSide: 'Empire', aiSide: 'Rebel' });
check('online vs AI names the AI side', ai.body.includes('**Reporter played: Empire** (AI: Rebel)'));
const local = await issueBodyFor({ online: false, humanSide: 'Rebel', aiSide: 'Empire' });
check('local report unchanged', local.body.includes('**Reporter played: Rebel** (AI: Empire)') && local.body.includes('- online: `false`'));
const old = await issueBodyFor({ humanSide: 'Rebel' });
check('older client still labelled', old.body.includes('(AI: Empire)') && old.body.includes('- online: `?`'));

console.log('#865 dialog and notices');
const src = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf8');
check('side comes from the seat online', /const humanSide = online \? \(online\.you \?\? undefined\)/.test(src));
check('game id comes from the server online', /gameId: online \? online\.gameId/.test(src));
check('the dialog receives the online seat', /online=\{online \? \{ you: online\.you, gameId: online\.gameId \} : undefined\}/.test(src));
check('notices use the online seat first', /if \(onlineSeatRef\.current\) return onlineSeatRef\.current;/.test(src));
const peek = src.indexOf("<div style={{ display: peekBoard ? 'none' : 'contents' }}>");
check('dialog renders outside the peek wrapper', peek > 0 && src.indexOf('{showReport && (') > 0 && src.indexOf('{showReport && (') < peek);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
