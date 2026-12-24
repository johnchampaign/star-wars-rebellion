// Off-Cloudflare AI worker (runs on the Linode box). Polls /api/admin/ai-due for
// games waiting on an AI seat, computes the move locally with the STRONG depth-2
// board-eval policy (no Cloudflare CPU limit), and posts it back via
// /api/admin/ai-move. Uses the SWR_ADMIN_TOKEN to authenticate.
//
// Safe to run alongside Cloudflare's inline AI advance during rollout: both go
// through optimistic concurrency (ai-move rejects a stale baseTurn 409) and the
// "is it still an AI turn?" check, so the worst case is a wasted computation,
// never a double-move. Flip AI_WORKER_ENABLED on Cloudflare to make the worker
// the sole mover once it's verified.
//
// Config (env, or a KEY=VALUE env file passed as argv[2]):
//   SWR_BASE_URL      e.g. https://star-wars-rebellion.pages.dev   (required)
//   SWR_ADMIN_TOKEN   the admin token                               (required)
//   AI_POLL_MS        poll interval, default 5000
//   AI_IDLE_POLL_MS   longest interval while nothing is due, default 60000
//                     (the API path only — see the main loop)
//   AI_DEPTH          search depth, default 2
//   AI_MAX_STEPS      per-turn safety cap, default 4000
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY  (optional) read the AI-due flags
//                     straight from Supabase instead of polling /api/admin/ai-due
//                     — see dueRefs below
// Run: node scripts/ai-worker.mjs [path/to/env-file]
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

// Optional env file (KEY=VALUE lines) so secrets live in a locked-down file, not
// the process table / shell history.
if (process.argv[2]) {
  for (const line of readFileSync(process.argv[2], 'utf-8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}
const BASE = (process.env.SWR_BASE_URL || '').replace(/\/$/, '');
const TOKEN = process.env.SWR_ADMIN_TOKEN || '';
const POLL_MS = Number(process.env.AI_POLL_MS || 5000);
const IDLE_POLL_MS = Number(process.env.AI_IDLE_POLL_MS || 60000);
const DEPTH = Number(process.env.AI_DEPTH || 2);
const MAX_STEPS = Number(process.env.AI_MAX_STEPS || 4000);
if (!BASE || !TOKEN) { console.error('[ai-worker] SWR_BASE_URL and SWR_ADMIN_TOKEN are required'); process.exit(1); }

const { register } = await import('tsx/esm/api'); register();
const { createGame } = await import('../src/engine/setup.ts');
const { makeRebellionCodec } = await import('../src/adapter/codec.ts');
const { rebellionAdapter } = await import('../src/adapter/rebellionAdapter.ts');
const { stepOnce, seedAI, setCommandPolicyOverride } = await import('../src/play/randomAI.ts');
const { evalCommandStepDeep } = await import('../src/play/boardEval.ts');

// Build the catalog + codec once (same data bundle the game ships).
const j = (p) => JSON.parse(readFileSync(join(ROOT, 'assets', p), 'utf-8'));
const data = { systems: j('systems.json'), adjacency: j('adjacency.json'), leaders: j('leaders.json'), actions: j('actions.json'), missions: j('missions.json'), objectives: j('objectives.json'), tactics: j('tactics.json'), probes: j('probes.json') };
const catalog = createGame(data, { seed: 1, autoSetupUnits: true }).catalog;
const codec = makeRebellionCodec(catalog);

// Register the strong depth-2 policy for BOTH sides (the worker is the "strong
// AI" node; depth-2 helps the Rebel a lot and is neutral-or-better for the
// Empire). Wrapped so a search throw falls back to the heuristic, never stalls.
for (const side of ['Rebel', 'Empire']) setCommandPolicyOverride(side, (g, s) => evalCommandStepDeep(g, s, DEPTH));

const strip = (s) => s.replace(/^v\d+:/, '');
const prefix = `v${rebellionAdapter.schemaVersion ?? 1}:`;

/** Play the AI's whole turn on a decoded state (mirrors gameServer.runServerAI
 *  but with the depth-2 policy registered above). Returns whether it advanced. */
function computeAiTurn(state) {
  const ai = state.aiSides;
  if (!ai || ai.length === 0) return false;
  let advanced = false;
  for (let i = 0; i < MAX_STEPS; i++) {
    if (state.isGameOver) break;
    const actor = rebellionAdapter.currentActor(state);
    if (!actor || !ai.includes(actor)) break; // handed back to a human — stop
    let did = false;
    try { did = stepOnce(state, actor); } catch (e) { console.warn('[ai-worker] step threw', e?.message); break; }
    if (!did) break;
    advanced = true;
  }
  return advanced;
}

const REQ_TIMEOUT_MS = Number(process.env.AI_REQ_TIMEOUT_MS || 30000);
async function api(path, init) {
  // Bound every request so a hung endpoint (e.g. a degraded Supabase) can't
  // wedge the poll loop — an abort just throws, the loop logs it and retries.
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  try {
    const r = await fetch(`${BASE}${path}`, {
      ...init,
      signal: ctrl.signal,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...(init?.headers || {}) },
    });
    const body = await r.json().catch(() => ({}));
    return { status: r.status, body };
  } finally {
    clearTimeout(timer);
  }
}

// One snapshot fetch PER AI TURN, not per poll. `since` (the server's
// turn-start stamp) identifies the turn; once a game has been evaluated for a
// given `since` — moved, already advanced, or judged not actionable (a stale
// flag) — it is skipped until `since` changes. Re-checked anyway every
// RECHECK_MS as a backstop, and after RETRY_MS following an error. Before this,
// ~6 stale-flagged games were re-fetched every 5 s: ~100k requests/day, which
// is the Cloudflare free plan's entire daily budget.
// Errors back off exponentially from RETRY_MS up to RECHECK_MS: a late-game
// ai-move that dies on Cloudflare's CPU limit would otherwise be retried every
// minute, forever, and each retry is another kill.
const RECHECK_MS = 30 * 60_000;
const RETRY_MS = 60_000;
// A turn that began recently is re-checked much sooner: someone is probably
// sitting at the board, and if the server's stamp ever fails to change on a real
// handoff, the 30-minute skip looks like a dead game (#914). Old flags (long-
// abandoned games) keep the 30-minute interval, so they cost no more than before.
const FRESH_RECHECK_MS = Number(process.env.AI_FRESH_RECHECK_MS || 2 * 60_000);
const FRESH_WINDOW_MS = 60 * 60_000;
const recheckMs = (since) => (Date.now() - Date.parse(since) < FRESH_WINDOW_MS ? FRESH_RECHECK_MS : RECHECK_MS);
const seen = new Map(); // gameId → { since, until, fails }

// Which games have an AI seat on the clock. With the Supabase keys this is the
// same one indexed query /api/admin/ai-due runs (listAiDueRefs), made directly:
// a 5 s poll through Cloudflare was ~17k Pages Function requests a day, the
// biggest single share of the free plan's 100k/day account-wide budget. The
// snapshot fetch and the move still go through the API (once per AI turn).
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
async function dueRefs() {
  if (!SB_URL || !SB_KEY) {
    const due = await api('/api/admin/ai-due', { method: 'GET' });
    if (due.status !== 200) { console.warn(`[ai-worker] ai-due ${due.status}: ${JSON.stringify(due.body).slice(0, 120)}`); return null; }
    return due.body.games ?? [];
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT_MS);
  try {
    const r = await fetch(`${SB_URL}/rest/v1/swr_turn_notify?select=game_id,actor,started_at&actor_is_ai=eq.true&order=started_at.desc&limit=100`, {
      signal: ctrl.signal, headers: { apikey: SB_KEY, authorization: `Bearer ${SB_KEY}` },
    });
    if (!r.ok) { console.warn(`[ai-worker] ai-due flags ${r.status}: ${(await r.text()).slice(0, 120)}`); return null; }
    return (await r.json()).filter((x) => x.actor).map((x) => ({ gameId: x.game_id, actor: x.actor, ...(x.started_at ? { since: String(x.started_at) } : {}) }));
  } finally {
    clearTimeout(timer);
  }
}

/** One poll; returns whether any game needed work (a snapshot was fetched). */
async function tick() {
  const games = await dueRefs();
  if (!games) return false;
  let worked = false;
  const now = Date.now();
  for (const id of seen.keys()) if (!games.some((g) => g.gameId === id)) seen.delete(id); // no longer due → forget
  for (const g of games) {
    const s = g.since ? seen.get(g.gameId) : null;
    if (s && s.since === g.since && now < s.until) continue;
    worked = true;
    const settle = (ms) => { if (g.since) seen.set(g.gameId, { since: g.since, until: Date.now() + ms, fails: 0 }); };
    const settleFail = () => {
      if (!g.since) return;
      const fails = (s && s.since === g.since ? s.fails ?? 0 : 0) + 1;
      seen.set(g.gameId, { since: g.since, until: Date.now() + Math.min(RETRY_MS * 2 ** (fails - 1), RECHECK_MS), fails });
    };
    try {
      // Server returns refs only ({ gameId, actor, since }); fetch the snapshot
      // per game. Older servers still inline it — use that when present.
      let turn = g.turn, raw = g.snapshot;
      if (raw == null) {
        const s = await api(`/api/admin/ai-snapshot?gameId=${encodeURIComponent(g.gameId)}`, { method: 'GET' });
        if (s.status !== 200) { console.warn(`[ai-worker] ai-snapshot ${s.status} for ${g.gameId}: ${JSON.stringify(s.body).slice(0, 120)}`); settleFail(); continue; }
        turn = s.body.turn; raw = s.body.snapshot;
      }
      // Deterministic per (game, turn) so a retry recomputes identically.
      seedAI((hashStr(g.gameId) ^ (turn * 2654435761)) >>> 0);
      const state = codec.decode(strip(raw));
      const actor = rebellionAdapter.currentActor(state);
      if (!actor || !state.aiSides?.includes(actor)) { settle(recheckMs(g.since)); continue; } // stale flag — already moved
      if (!computeAiTurn(state)) { settle(recheckMs(g.since)); continue; }
      const snapshot = prefix + codec.encode(state);
      const res = await api('/api/admin/ai-move', {
        method: 'POST', body: JSON.stringify({ gameId: g.gameId, baseTurn: turn, snapshot }),
      });
      if (res.status === 200) { console.log(`[ai-worker] moved ${g.gameId} (${actor}) turn ${turn}→${turn + 1}`); settle(recheckMs(g.since)); }
      else if (res.status === 409) { console.log(`[ai-worker] ${g.gameId} already advanced (409) — skipping`); settle(recheckMs(g.since)); }
      else { console.warn(`[ai-worker] ai-move ${res.status} for ${g.gameId}: ${JSON.stringify(res.body).slice(0, 120)}`); settleFail(); }
    } catch (e) { console.warn(`[ai-worker] error on ${g.gameId}:`, e?.message); settleFail(); }
  }
  return worked;
}

function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`[ai-worker] up — base=${BASE} depth=${DEPTH} poll=${POLL_MS}ms due=${SB_URL && SB_KEY ? 'supabase' : 'api'}`);
// Polling /api/admin/ai-due every 5 s was ~17k Cloudflare requests a day even
// with no game waiting. On that path the interval doubles while nothing is due
// (5 s → 60 s) and snaps back to POLL_MS as soon as a game needs a move, so an
// AI turn after a quiet spell can start up to IDLE_POLL_MS late. Reading the
// flags from Supabase costs no Cloudflare request, so that path stays at POLL_MS.
const direct = Boolean(SB_URL && SB_KEY);
let wait = POLL_MS;
for (;;) {
  let worked = false;
  try { worked = await tick(); } catch (e) { console.warn('[ai-worker] tick error:', e?.message); }
  wait = direct || worked ? POLL_MS : Math.min(wait * 2, IDLE_POLL_MS);
  await sleep(wait);
}
