// Player report #914 — "I finished my turn and expected my opponent to run a
// mission, but it got stuck." Online game, human Rebel vs server-AI Empire: the
// AI's reply took 30 minutes. A poll that read the board before the AI's move
// wrote "Empire's turn" after it; the human's next move then looked like no
// handoff, started_at stayed put, and the AI worker (which handles each
// started_at once) skipped the game until its 30-minute re-check.
//
// Part 1 drives the real recordTurnTiming + submit handler wiring through that
// order of events. Part 2 runs the real worker against a stub server.
// Run: node scripts/test-online-ai-stall-914.mjs
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const { register } = await import('tsx/esm/api');
register();
const gs = await import('../functions/_lib/gameServer.ts');

let pass = 0, fail = 0;
const check = (name, ok, extra = '') => {
  if (ok) { console.log(`  ✓ ${name}`); pass++; }
  else { console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`); fail++; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- 1. the turn clock ----
let row = null;
const supabase = { from: () => ({
  select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: row }) }) }),
  upsert: async (r) => { row = { ...row, ...r }; return { error: null }; },
}) };
await gs.recordTurnTiming(supabase, 'g', 'Empire', true);  // human hands over
await gs.recordTurnTiming(supabase, 'g', 'Rebel', false);  // the AI's move hands back
await sleep(5);
await gs.recordTurnTiming(supabase, 'g', 'Empire', true);  // late poll, stale board
const stale = row.started_at;
await sleep(5);
await gs.recordTurnTiming(supabase, 'g', 'Empire', true);  // another poll
check('polls never restart a running clock', row.started_at === stale);
await gs.recordTurnTiming(supabase, 'g', 'Empire', true, true); // the human's real move
check('a real move to an AI seat gets a new stamp even over a stale row', row.started_at !== stale && row.actor_is_ai === true);
const submitSrc = readFileSync(join(ROOT, 'functions/api/games/[id]/submit.ts'), 'utf-8');
check('submit passes the restart flag when an AI is next', /recordTurnTiming\(deps\.supabase, id, a, aiNext, aiNext\)/.test(submitSrc));

// ---- 2. the worker re-checks a fresh turn soon, an old one not ----
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const { makeRebellionCodec } = await import('../src/adapter/codec.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
// Human Empire is on the clock, so an "AI is due" flag on this board is stale.
const state = gs.newInitialState(data, 'Rebel');
const snapshot = `v${rebellionAdapter.schemaVersion ?? 1}:` + makeRebellionCodec(state.catalog).encode(state);
const games = [
  { gameId: 'fresh', actor: 'Rebel', since: new Date().toISOString() },
  { gameId: 'old', actor: 'Rebel', since: new Date(Date.now() - 86_400_000).toISOString() },
];
const hits = { fresh: 0, old: 0 };
const srv = createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  res.setHeader('content-type', 'application/json');
  if (u.pathname.endsWith('/ai-due')) return res.end(JSON.stringify({ games }));
  const id = u.searchParams.get('gameId');
  hits[id]++;
  res.end(JSON.stringify({ gameId: id, turn: 1, snapshot }));
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const worker = spawn(process.execPath, [join(ROOT, 'scripts/ai-worker.mjs')], {
  stdio: ['ignore', 'ignore', 'inherit'],
  env: { ...process.env, SWR_BASE_URL: `http://127.0.0.1:${srv.address().port}`, SWR_ADMIN_TOKEN: 'test',
    SUPABASE_URL: '', SUPABASE_SERVICE_ROLE_KEY: '', AI_POLL_MS: '50', AI_IDLE_POLL_MS: '100', AI_FRESH_RECHECK_MS: '300' },
});
for (let i = 0; i < 150 && hits.fresh < 3; i++) await sleep(200);
worker.kill();
srv.close();
check('worker looks again at a turn that just began', hits.fresh >= 3, `fetched ${hits.fresh}x`);
check('worker leaves a long-dead flag alone', hits.old === 1, `fetched ${hits.old}x`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
