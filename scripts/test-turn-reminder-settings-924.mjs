// #924 — an address saved on the wrong seat kept mailing that side's private
// link, and nothing could change it. Each seat's link can now show (masked),
// change or turn off its own reminders, from the game or from a page that shows
// nothing of the game. The route runs for real over a faked database.
// Run: node scripts/test-turn-reminder-settings-924.mjs
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let pass = 0, fail = 0;
const check = (n, ok, e = '') => { console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : ' — ' + e}`); ok ? pass++ : fail++; };
const { register } = await import('tsx/esm/api'); register();
const route = await import('../functions/api/games/[id]/reminders.ts');
const { maskEmail, turnEmail } = await import('../functions/_lib/gameServer.ts');

const row = { game_id: 'g', tokens: { Rebel: 'tr', Empire: 'te' }, emails: { Rebel: 'wrongperson@x.test' }, resolved: false, reminder: { turn: 3 } };
const writes = []; let reads = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  const method = init?.method ?? 'GET';
  const mine = url.searchParams.get('game_id') === 'eq.g';
  if (method === 'GET') { reads.push(url.pathname); return Response.json(mine ? [row] : []); }
  const body = JSON.parse(init.body);
  writes.push({ method, mine, body });
  if (mine) Object.assign(row, body);
  return new Response(null, { status: 204 });
};
const env = { SUPABASE_URL: 'https://db.example.test', SUPABASE_SERVICE_ROLE_KEY: 'test-key' };
const call = async (t, body, id = 'g') => {
  const url = `https://site.example.test/api/games/${id}/reminders?t=${t}`;
  const r = body === undefined
    ? await route.onRequestGet({ request: new Request(url), env, params: { id } })
    : await route.onRequestPost({ request: new Request(url, { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }), env, params: { id } });
  return { status: r.status, text: await r.clone().text(), ...(await r.json()) };
};

console.log('[ the route ]');
{
  const r = await call('tr');
  check('a seat sees its own side and a masked address', r.status === 200 && r.side === 'Rebel' && r.email === 'wr•••@x.test', r.text);
  check('it reads the game row only, never a snapshot', reads.length > 0 && reads.every((p) => p.endsWith('/dbf_games')), reads.join());
  const e = await call('te');
  check("the other seat sees only its own (off), not the Rebel's", e.side === 'Empire' && e.email === null && !e.text.includes('x.test'), e.text);
}
{
  const r = await call('te', { email: '  right.player@y.test ' });
  check('a seat with no address can add one', r.status === 200 && row.emails.Empire === 'right.player@y.test', r.text);
  check('the reply does not repeat the full address', !r.text.includes('right.player'), r.text);
  check("the other seat's address is untouched", row.emails.Rebel === 'wrongperson@x.test');
  check('only the addresses are written', writes.at(-1).method === 'PATCH' && Object.keys(writes.at(-1).body).join() === 'emails', JSON.stringify(writes.at(-1)));
}
{
  const r = await call('tr', { email: null });
  check('turning off removes the address, and only that one', r.email === null && !('Rebel' in row.emails) && row.emails.Empire === 'right.player@y.test', JSON.stringify(row.emails));
}
{
  const n = writes.length;
  for (const [what, t, body, id] of [['a wrong link code', 'nope', { email: 'a@b.test' }], ['no link code', '', { email: 'a@b.test' }], ['another game', 'tr', { email: 'a@b.test' }, 'other'],
    ['a bad address', 'te', { email: 'not an address' }], ['two addresses at once', 'te', { email: 'a@b.test,c@d.test' }], ['an empty body', 'te', '{}'], ['a garbled body', 'te', '{{']]) {
    const r = await call(t, body, id);
    check(`${what} is refused`, r.status === 400 || r.status === 403, `${r.status} ${r.text}`);
  }
  check('none of those wrote anything', writes.length === n, JSON.stringify(writes.slice(n)));
}
check('short names stay hidden too', maskEmail('jo@x.test') === 'j•••@x.test' && maskEmail('a@x.test') === 'a•••@x.test', maskEmail('jo@x.test'));

console.log('[ wiring ]');
{
  const src = (p) => readFileSync(join(ROOT, p), 'utf8');
  check('the email links to the settings page', turnEmail({ gameUrl: 'https://x.test/?g=1&t=2', turn: 7, side: 'Rebel' }).html.includes('href="https://x.test/?g=1&t=2&reminders=1"'));
  check('that page is chosen before the game would load', src('src/App.tsx').indexOf('remindersOnly') < src('src/App.tsx').indexOf('<OnlinePlay '));
  check('the Linode API routes /reminders', /\\\/reminders\$\/, reminders\]/.test(src('server/linode.ts')));
  const server = src('functions/_lib/gameServer.ts');
  const sweep = server.slice(server.indexOf('export async function runBoundedReminderSweep'));
  check("the sweep can't write an old address back", !/store\.putGameMeta/.test(sweep.slice(0, sweep.indexOf('\n}\n'))));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
