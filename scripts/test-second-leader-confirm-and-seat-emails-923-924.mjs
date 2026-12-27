// #923 — the "assign a second leader?" prompt after Proceeding As Planned / Our
// Most Desperate Hour committed on ONE click, right where the previous list had
// been, so a stray click put a second leader on the project unnoticed.
// #924 — turn emails never said which side they were for, so a player whose
// address was saved on the opponent's seat opened the opponent's hidden cards.
// Run: node scripts/test-second-leader-confirm-and-seat-emails-923-924.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api'); register();
const { turnEmail, sendInviteEmail } = await import('../functions/_lib/gameServer.ts');

let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };

for (const side of ['Rebel', 'Empire']) {
  const m = turnEmail({ gameUrl: 'https://x.test/?g=1&t=2', turn: 7, side });
  check(`${side} nudge names the side in the subject`, m.subject.includes(side), m.subject);
  check(`${side} nudge names it in the body and warns the wrong recipient`,
    m.html.includes(`you play the <b>${side}</b>`) && m.html.includes(`Not playing the ${side} side`), m.html);
  check(`${side} nudge keeps the link`, m.html.includes('href="https://x.test/?g=1&t=2"'));
}
const bare = turnEmail({ gameUrl: 'u', turn: 1 });
check('no side known: still a sane email', !/undefined/.test(bare.subject + bare.html));

const realFetch = globalThis.fetch;
let body;
globalThis.fetch = async (_u, init) => { body = JSON.parse(init.body); return new Response('{}'); };
try {
  await sendInviteEmail({ RESEND_API_KEY: 'k', RESEND_FROM: 'f' }, { to: 'a@x.test', gameUrl: 'u', side: 'Rebel' });
} finally { globalThis.fetch = realFetch; }
check('invite warns the wrong recipient too', body?.html.includes('Not playing the Rebel side'), JSON.stringify(body));

const src = readFileSync(join(ROOT, 'src/play/PlayTab.tsx'), 'utf-8').replace(/\r\n/g, '\n');
const at = src.indexOf('function AssignSecondLeaderModal(');
const modal = src.slice(at, src.indexOf('\nfunction ', at + 10));
check('clicking a leader only selects it', modal.includes('setPicked(') && !modal.includes('onPick(lid)'));
check('a separate button commits the selection', modal.includes('if (picked) onPick(picked)'));
check('declining is still one click', modal.includes('onPick(null)'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
