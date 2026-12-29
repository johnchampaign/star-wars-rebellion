// Per-request GameServer factory for Cloudflare Pages Functions (online play).
//
// CF Functions run as V8 isolates that persist module-level state across
// requests within an isolate, so we cache the Supabase client, the asset
// DataBundle, and the built catalog at module scope. The GameServer itself is
// cheap to construct per request.
//
// Required env (Cloudflare Pages → Settings → Environment variables, encrypted;
// already set for the Production scope — add the same to the Preview scope to
// test a branch preview):
//   SUPABASE_URL               — https://<ref>.supabase.co
//   SUPABASE_SERVICE_ROLE_KEY  — service-role key (NEVER shipped to the client)
// Optional:
//   PUBLIC_BASE_URL            — absolute origin for invite/turn links;
//                                falls back to the request origin.
//
// Apply the framework schema once to the Supabase project:
//   node_modules/digital-boardgame-framework/supabase/schema.sql  (idempotent)
//
// Import the framework server pieces from the './server' barrel — in 0.5.0 the
// node-only FsStore lives in './server/node', so the barrel is Workers-safe.

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { GameServer, SupabaseStore, NoopNotifier, ResendNotifier, SupabaseBroadcaster, verifyIdentityToken } from 'digital-boardgame-framework/server';
import type { Notifier, SnapshotStore, Jwks } from 'digital-boardgame-framework/server';
import type { Codec } from 'digital-boardgame-framework';
import type { GameState, GameCatalog } from '../../src/engine/types';
import type { Side } from '../../src/types';
import type { RebellionAction } from '../../src/adapter/rebellionAction';
import { rebellionAdapter } from '../../src/adapter/rebellionAdapter';
import { makeRebellionCodec } from '../../src/adapter/codec';
import { buildCatalog, createGame, rebuildMissionDeck, type DataBundle } from '../../src/engine/setup';
import { stampLogFrom } from '../../src/engine/log';
import { askUndo, closeUndo, forgetSteps, restoreFor } from '../../src/adapter/undo';
import { resignGame } from '../../src/engine/phases';
import { stepOnce } from '../../src/play/randomAI';

const HUB = 'https://games-hub-5vo.pages.dev';
let _jwks: Jwks | undefined;
let _jwksAt = 0;
async function getJwks(): Promise<Jwks> {
  if (!_jwks || Date.now() - _jwksAt > 3_600_000) {
    _jwks = (await (await fetch(`${HUB}/id/jwks`)).json()) as Jwks;
    _jwksAt = Date.now();
  }
  return _jwks;
}

export interface Env {
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  /** Shared secret matching the hub's RATINGS_INGEST_KEY (enables ranked play). */
  RATINGS_INGEST_KEY?: string;
  PUBLIC_BASE_URL?: string;
  // Optional — when both are set, players get a "your turn" email (Phase 5).
  // Until then we use NoopNotifier and nothing is sent.
  RESEND_API_KEY?: string;
  RESEND_FROM?: string; // a verified Resend sender, e.g. "Rebellion <play@yourdomain>"
  // Abandonment grace (ms) before the present player may take over / claim.
  // Default 3 days; lower it for testing.
  ABANDON_GRACE_MS?: string;
  // Optional shared token gating the /api/cron/sweep-reminders endpoint. When
  // unset the endpoint is open (a sweep is idempotent and only sends already-
  // due reminders — "we send an email at most"). When set, callers must send
  // a matching `x-cron-key` header. Set the SAME value on the cron Worker if
  // you enable it.
  CRON_SECRET?: string;
  // Shared secret gating the /api/admin/ai-* endpoints, which let an off-
  // Cloudflare AI worker (e.g. the Linode box) fetch full game state and submit
  // computed moves. Unlike the idempotent, read-only cron sweep (which fails
  // OPEN), these endpoints expose unredacted secret state and accept writes, so
  // they MUST fail CLOSED: if SWR_ADMIN_TOKEN is unset, every request is denied.
  SWR_ADMIN_TOKEN?: string;
  // When set (any value), Cloudflare stops advancing AI seats inline (on submit
  // and on the poll self-heal), handing sole AI-move ownership to the off-
  // Cloudflare worker so its stronger depth-2 moves aren't pre-empted by the
  // inline heuristic. Leave UNSET until the worker is verified running — with it
  // set and no worker up, AI turns pause until a worker appears. (Running both
  // is safe — optimistic concurrency prevents double-moves — this only decides
  // who plays the AI's move.)
  AI_WORKER_ENABLED?: string;
  // Set on the Linode only (which has no Resend key): invite emails are POSTed
  // here — the Pages endpoint functions/api/admin/send-invite.ts, gated by
  // SWR_ADMIN_TOKEN — and sent by Cloudflare with the key it already holds.
  INVITE_EMAIL_RELAY?: string;
}

/** Resend turn-alert emails when configured, else a no-op. The framework's
 *  GameServer fires notifier.notifyYourTurn whenever a submit hands the turn to
 *  a new actor that has an email on file. */
function makeNotifier(env: Env): Notifier {
  if (!env.RESEND_API_KEY || !env.RESEND_FROM) return new NoopNotifier();
  return new ResendNotifier({
    apiKey: env.RESEND_API_KEY,
    from: env.RESEND_FROM,
    subject: (a) => turnEmail(a).subject,
    htmlBody: (a) => turnEmail(a).html,
  });
}

/** What the wrong recipient needs to know BEFORE clicking: the link opens that
 *  side's seat, hidden cards and all (#924 — an Empire player was getting the
 *  Rebel seat's nudges, and nothing in them said so). */
function wrongSeatNote(side: Side, gameUrl: string): string {
  return `<p style="color:#888;font-size:12px">Not playing the ${side} side of this game? Please don't open the game: ` +
    `it shows that side's hidden cards. Your address is saved for the ${side} seat.</p>` +
    `<p style="color:#888;font-size:12px"><a href="${gameUrl}&reminders=1">Stop or change these emails</a> (this does not open the game).</p>`;
}

/** The "your turn" nudge. `side` is the seat the link opens; the framework's
 *  notifier type doesn't know about it, so it is optional here. */
export function turnEmail(a: { gameUrl: string; turn: number; side?: Side }): { subject: string; html: string } {
  return {
    subject: `It's your turn${a.side ? ` as the ${a.side}` : ''} — Star Wars: Rebellion`,
    html:
      `<p>Your move is ready in your game of <b>Star Wars: Rebellion</b>` +
      `${a.side ? `, where you play the <b>${a.side}</b>` : ''} (turn ${a.turn}).</p>` +
      `<p><a href="${a.gameUrl}">Open the game</a> and take your turn.</p>` +
      `<p style="color:#888;font-size:12px">You're receiving this because someone created an async game with your email. The link above is your private seat — don't share it.</p>` +
      (a.side ? wrongSeatNote(a.side, a.gameUrl) : ''),
  };
}

/** Invite email, sent once at game creation to each seat that has an email on
 *  file. Distinct from the turn nudge: this is "here's your private link, come
 *  play". Best-effort — no-ops if Resend isn't configured. */
export async function sendInviteEmail(
  env: Env,
  args: { to: string; gameUrl: string; side: Side },
): Promise<void> {
  if (!env.RESEND_API_KEY && env.INVITE_EMAIL_RELAY && env.SWR_ADMIN_TOKEN) {
    const r = await fetch(env.INVITE_EMAIL_RELAY, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.SWR_ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    if (!r.ok) throw new Error(`invite relay failed: ${r.status} ${await r.text()}`);
    return;
  }
  if (!env.RESEND_API_KEY || !env.RESEND_FROM) return;
  const { to, gameUrl, side } = args;
  const html =
    `<p>You've been invited to play <b>Star Wars: Rebellion</b> as the <b>${side}</b>.</p>` +
    `<p><a href="${gameUrl}">Open your game</a> and take your first turn.</p>` +
    `<p>It's a play-by-cloud game: take your turn whenever you like, then it's your opponent's move. ` +
    `If it becomes your turn and you've been away a while, we'll email you a nudge.</p>` +
    `<p style="color:#888;font-size:12px">The link above is your private seat — don't share it.</p>` +
    wrongSeatNote(side, gameUrl);
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: env.RESEND_FROM, to,
      subject: `You're invited to a game of Star Wars: Rebellion (${side})`,
      html,
    }),
  });
  if (!res.ok) throw new Error(`Resend invite failed: ${res.status} ${await res.text()}`);
}

type Server = GameServer<GameState, RebellionAction, Side>;

let _supabase: SupabaseClient | null = null;
let _dataBundle: DataBundle | null = null;
let _catalog: GameCatalog | null = null;

function getSupabase(env: Env): SupabaseClient {
  if (_supabase) return _supabase;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error(
      'Missing SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY. Set them in Cloudflare ' +
      'Pages → Settings → Environment variables (and the Preview scope for branch previews).',
    );
  }
  _supabase = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return _supabase;
}

/** Load the asset DataBundle by fetching the catalog JSON that ships in the
 *  deploy under /dev-assets/ (vite copies assets/ → dist/dev-assets/, and the
 *  strip-images step keeps the .json files). Cached per isolate. */
async function getDataBundle(request: Request): Promise<DataBundle> {
  return getDataBundleFromOrigin(new URL(request.url).origin);
}

/** Origin-based DataBundle loader (no Request needed) — used by the cron
 *  Worker, which has no incoming request to derive an origin from. */
async function getDataBundleFromOrigin(origin: string): Promise<DataBundle> {
  if (_dataBundle) return _dataBundle;
  const files = ['systems', 'adjacency', 'leaders', 'actions', 'missions', 'objectives', 'tactics', 'probes'] as const;
  const responses = await Promise.all(files.map((f) => fetch(`${origin}/dev-assets/${f}.json`)));
  responses.forEach((r, i) => {
    if (!r.ok) throw new Error(`Failed to load /dev-assets/${files[i]}.json (${r.status})`);
  });
  const [systems, adjacency, leaders, actions, missions, objectives, tactics, probes] =
    await Promise.all(responses.map((r) => r.json()));
  _dataBundle = { systems, adjacency, leaders, actions, missions, objectives, tactics, probes } as DataBundle;
  return _dataBundle;
}

async function getCatalog(request: Request): Promise<GameCatalog> {
  if (_catalog) return _catalog;
  _catalog = buildCatalog(await getDataBundle(request));
  return _catalog;
}

/** Minimal deps for the admin/worker endpoints. They operate at the store/codec
 *  level (listAiDueGames / applyAiWorkerMove) and never use the GameServer, its
 *  notifier, identity verification, or the Realtime broadcaster — so building
 *  the full makeServer on every ~5s worker poll is pure overhead (and opens a
 *  Realtime connection the admin path doesn't use). This builds only store +
 *  codec + supabase. */
export async function makeAdminDeps(request: Request, env: Env): Promise<{
  store: SnapshotStore; codec: Codec<GameState>; supabase: SupabaseClient;
}> {
  const catalog = await getCatalog(request);
  const codec = makeRebellionCodec(catalog);
  const supabase = getSupabase(env);
  const store: SnapshotStore = new SupabaseStore(supabase);
  return { store, codec, supabase };
}

/** Build a GameServer for this request, plus the DataBundle (needed to mint a
 *  fresh initial state when creating a game). */
type GameUrl = (gameId: string, token: string) => string;

export async function makeServer(request: Request, env: Env): Promise<{
  server: Server; store: SnapshotStore; codec: Codec<GameState>; dataBundle: DataBundle;
  supabase: SupabaseClient; notifier: Notifier; gameUrl: GameUrl;
}> {
  const catalog = await getCatalog(request);
  const dataBundle = await getDataBundle(request);
  const base = env.PUBLIC_BASE_URL || new URL(request.url).origin;
  const codec = makeRebellionCodec(catalog);
  const supabase = getSupabase(env);
  const store: SnapshotStore = new SupabaseStore(supabase);
  const gameUrl: GameUrl = (gameId, token) => `${base}/?g=${encodeURIComponent(gameId)}&t=${encodeURIComponent(token)}`;
  // The request path never emails turn nudges (the framework would email on
  // EVERY handoff — spammy). All turn-reminder email is done by the scheduled
  // sweep (makeCronServer's GameServer, with the real Resend notifier), so the
  // per-request server gets a NoopNotifier. `notifier` is still returned for
  // the invite path, though sendInviteEmail talks to Resend directly.
  const notifier = makeNotifier(env);
  // Realtime broadcaster: server.postMessage / submit fan a signal-only ping
  // over Supabase Realtime so clients refresh instantly (they still poll as a
  // fallback). Service-key, server-side only.
  const broadcaster = new SupabaseBroadcaster({
    supabaseUrl: env.SUPABASE_URL!,
    serviceKey: env.SUPABASE_SERVICE_ROLE_KEY!,
  });
  const server = new GameServer<GameState, RebellionAction, Side>({
    snapshotHistory: 20,   // cap per-game snapshot history (framework >=0.32)
    adapter: rebellionAdapter,
    codec,
    store,
    notifier: new NoopNotifier(),
    broadcaster,
    gameUrl,
    // Best-effort play counter: createGame fires an 'online' beacon to the
    // games hub so it can tally games-played per game. Never affects
    // createGame's result (failures/timeouts are swallowed). Hotseat/AI
    // starts call recordPlay() client-side instead.
    playBeacon: { appId: 'rebellion' },
    // Ranked play: verify hub identity tokens (claimSeat) + auto-report results.
    verifyIdentity: async (t) => verifyIdentityToken(t, await getJwks()),
    ...(env.RATINGS_INGEST_KEY
      ? { ratings: { game: 'rebellion', ingestKey: env.RATINGS_INGEST_KEY } }
      : {}),
  });
  return { server, store, codec, dataBundle, supabase, notifier, gameUrl };
}

/** Request-free GameServer for the scheduled stale-turn-reminder cron. Unlike
 *  makeServer (per-request, NoopNotifier — the request path never emails turn
 *  nudges), the cron's server is given the REAL Resend notifier, since
 *  sweepTurnReminders fires `notifier.notifyYourTurn` itself. This is the ONLY
 *  path that sends turn-reminder email. Needs PUBLIC_BASE_URL (or a request
 *  origin) — used to load the asset bundle and mint the seat links. */
export async function makeCronServer(env: Env, originFallback?: string): Promise<{ server: Server }> {
  const base = env.PUBLIC_BASE_URL || originFallback;
  if (!base) {
    throw new Error('PUBLIC_BASE_URL (or a request origin) is required for the reminder sweep.');
  }
  const dataBundle = await getDataBundleFromOrigin(base);
  const catalog = _catalog ?? (_catalog = buildCatalog(dataBundle));
  const codec = makeRebellionCodec(catalog);
  const store: SnapshotStore = new SupabaseStore(getSupabase(env));
  const gameUrl: GameUrl = (gameId, token) => `${base}/?g=${encodeURIComponent(gameId)}&t=${encodeURIComponent(token)}`;
  const server = new GameServer<GameState, RebellionAction, Side>({
    adapter: rebellionAdapter,
    codec,
    store,
    notifier: makeNotifier(env), // REAL Resend — the sweep sends directly
    gameUrl,
  });
  return { server };
}

// ---------------------------------------------------------------------------
// Bounded stale-turn-reminder sweep (#683: "turn nudge emails do not send").
//
// The framework's GameServer.sweepTurnReminders does `listActiveGames()` —
// EVERY resolved=false row, unbounded — then serially getLatest()s and DECODES
// each game's full snapshot. That is the same shape that already killed the
// ai-due endpoint ("Decoding N full snapshots per poll is what pushed this
// endpoint past Cloudflare's per-request CPU limit", listAiDueGames above),
// and it killed this one worse: games are only marked `resolved` BY THIS
// SWEEP, so the first time the backlog grew past the request budget the sweep
// started dying mid-run, nothing got marked resolved, and the set could never
// shrink again. Externally: /api/cron/sweep-reminders hangs with no response
// while /api/report answers in 0.1s, and no nudge has ever been delivered.
//
// This version is the same medicine ai-due got: bounded work per tick, with
// the cron's 5-minute cadence draining the backlog across ticks.
//  - one NEWEST chunk (recent games are where live players await nudges)
//  - one small OLDEST chunk (so the ancient finished-but-unmarked rows drain)
//  - a wall-clock deadline with per-call raceTimeouts inside it
//  - per-game failures skipped, never fatal (same contract as the framework)
// Reminder-clock semantics (turn/since/sent) are copied from the framework
// loop verbatim so a later return to the stock sweep stays compatible.
//
// It STILL died (Pages exceededCpu on every tick, Oct 2026): the deadline is
// wall-clock, and Workers' clock does not advance during pure CPU work, so it
// never fired while the sweep decoded 38 late-game snapshots (~1 MB each,
// ~0.5 s CPU per tick). So the sweep now runs on turn NUMBERS — one cheap
// batch query — and decodes a snapshot only for a game whose reminder is
// actually due, at most `maxDecodes` per tick (a count, not a clock). Game-over
// is detected at that point too, so finished games still get marked resolved;
// the backlog drains at `maxDecodes` per tick.
// ---------------------------------------------------------------------------
export interface SweepDeps {
  /** Two bounded, non-overlapping chunks of unresolved games. */
  listChunks(): Promise<GameMetaLike[]>;
  /** Latest turn per game — turn numbers only, no snapshot bodies. */
  listLatestTurns(gameIds: string[]): Promise<Map<string, number>>;
  /** Full latest snapshot. Expensive (fetch + decode): only for due games. */
  getLatest(gameId: string): Promise<{ turn: number; state: string } | null>;
  putGameMeta(meta: GameMetaLike): Promise<void>;
  /** Decoded state → whose turn (null = game over). */
  actorOf(rawState: string): Side | null;
  notifyYourTurn(args: { email: string; meta: GameMetaLike; actor: Side; turn: number }): Promise<void>;
  now(): number;
}
export interface GameMetaLike {
  gameId: string;
  players: unknown; tokens: Record<string, string>; emails?: Partial<Record<Side, string>>;
  createdAt: string; resolved: boolean;
  reminder?: { turn: number; since: string; sent: boolean };
  identities?: unknown;
}

export async function boundedReminderSweep(
  deps: SweepDeps,
  opts: { olderThanMs: number; deadlineMs: number; maxDecodes: number },
): Promise<{ scanned: number; reminded: number; resolvedMarked: number; truncated: boolean; msElapsed: number }> {
  const t0 = deps.now();
  const games = await deps.listChunks();
  const turns = await raceTimeout(deps.listLatestTurns(games.map((g) => g.gameId)), 8000, 'sweep-listLatestTurns');
  let reminded = 0, resolvedMarked = 0, scanned = 0, decodes = 0, truncated = false;
  const restartClock = (meta: GameMetaLike, turn: number) => deps.putGameMeta({
    ...meta,
    reminder: { turn, since: new Date(deps.now()).toISOString(), sent: false },
  });
  for (const meta of games) {
    if (deps.now() - t0 > opts.deadlineMs) { truncated = true; break; }
    scanned++;
    try {
      const turn = turns.get(meta.gameId);
      if (turn === undefined) continue;
      const r = meta.reminder;
      if (!r || r.turn !== turn) {
        // Activity since we last looked → restart the clock, don't email yet.
        await restartClock(meta, turn);
        continue;
      }
      if (r.sent) continue;
      if (deps.now() - new Date(r.since).getTime() < opts.olderThanMs) continue;
      // Due. Only now pay for the snapshot, and only `maxDecodes` per tick.
      if (decodes >= opts.maxDecodes) { truncated = true; continue; }
      decodes++;
      const latest = await raceTimeout(deps.getLatest(meta.gameId), 8000, `sweep-getLatest:${meta.gameId}`);
      if (!latest) continue;
      if (latest.turn !== r.turn) { await restartClock(meta, latest.turn); continue; }
      const actor = deps.actorOf(latest.state);
      if (actor === null) {
        // Game over → mark resolved so it leaves the unresolved set for good.
        if (!meta.resolved) { await deps.putGameMeta({ ...meta, resolved: true }); resolvedMarked++; }
        continue;
      }
      const email = meta.emails?.[actor];
      if (email) {
        try {
          await raceTimeout(
            deps.notifyYourTurn({ email, meta, actor, turn: latest.turn }),
            8000, `sweep-notify:${meta.gameId}`);
          reminded++;
        } catch (e) {
          console.error('[sweep] turn reminder failed:', e);
        }
      }
      // Mark sent regardless (no email on file → nothing to retry; avoid re-spin).
      await deps.putGameMeta({ ...meta, reminder: { ...r, sent: true } });
    } catch (e) {
      console.error(`[sweep] failed for game ${meta.gameId}:`, e);
    }
  }
  return { scanned, reminded, resolvedMarked, truncated, msElapsed: deps.now() - t0 };
}

/** Wire boundedReminderSweep to the real Supabase + Resend + codec. */
export async function runBoundedReminderSweep(
  env: Env, originFallback?: string,
): Promise<{ scanned: number; reminded: number; resolvedMarked: number; truncated: boolean; msElapsed: number }> {
  const base = env.PUBLIC_BASE_URL || originFallback;
  if (!base) throw new Error('PUBLIC_BASE_URL (or a request origin) is required for the reminder sweep.');
  const dataBundle = await getDataBundleFromOrigin(base);
  const catalog = _catalog ?? (_catalog = buildCatalog(dataBundle));
  const codec = makeRebellionCodec(catalog);
  const supabase = getSupabase(env);
  const store: SnapshotStore = new SupabaseStore(supabase);
  const notifier = makeNotifier(env);
  const NEWEST = 30, OLDEST = 8;
  const rowToMeta = (d: Record<string, unknown>): GameMetaLike => ({
    gameId: d.game_id as string, players: d.players,
    tokens: d.tokens as Record<string, string>,
    emails: d.emails as GameMetaLike['emails'],
    createdAt: d.created_at as string, resolved: d.resolved as boolean,
    reminder: (d.reminder ?? undefined) as GameMetaLike['reminder'],
    identities: d.identities,
  });
  return boundedReminderSweep({
    listChunks: async () => {
      const sel = 'game_id,players,tokens,emails,created_at,resolved,reminder,identities';
      const [newest, oldest] = await Promise.all([
        supabase.from('dbf_games').select(sel).eq('resolved', false)
          .order('created_at', { ascending: false }).limit(NEWEST),
        supabase.from('dbf_games').select(sel).eq('resolved', false)
          .order('created_at', { ascending: true }).limit(OLDEST),
      ]);
      if (newest.error) throw new Error(newest.error.message);
      if (oldest.error) throw new Error(oldest.error.message);
      const seen = new Set<string>();
      const out: GameMetaLike[] = [];
      for (const d of [...(newest.data ?? []), ...(oldest.data ?? [])]) {
        const m = rowToMeta(d as Record<string, unknown>);
        if (!seen.has(m.gameId)) { seen.add(m.gameId); out.push(m); }
      }
      return out;
    },
    listLatestTurns: (gameIds) => store.listLatestTurns!(gameIds),
    getLatest: async (gameId) => {
      const latest = await store.getLatest(gameId);
      return latest ? { turn: latest.turn, state: latest.state } : null;
    },
    putGameMeta: async (meta) => {
      // Only the two columns the sweep owns. Writing the whole row back would
      // undo an address a player changed since listChunks read it (#924).
      const { error } = await supabase.from('dbf_games')
        .update({ resolved: meta.resolved, reminder: meta.reminder ?? null }).eq('game_id', meta.gameId);
      if (error) throw new Error(error.message);
    },
    actorOf: (raw) => rebellionAdapter.currentActor(decodeSnapshot(codec, raw)),
    notifyYourTurn: async ({ email, meta, actor, turn }) => {
      // Same link the framework sweep would mint: the game with the ACTOR's
      // seat token, so the click lands them in their own seat.
      const token = meta.tokens?.[actor] ?? '';
      const args = {
        email, gameId: meta.gameId, turn, side: actor, // `side` is read by turnEmail
        gameUrl: `${base}/?g=${encodeURIComponent(meta.gameId)}&t=${encodeURIComponent(token)}`,
      };
      await notifier.notifyYourTurn(args);
    },
    now: () => Date.now(),
  }, { olderThanMs: 15 * 60 * 1000, deadlineMs: 15_000, maxDecodes: 2 });
}

/** "john@example.com" → "jo•••@example.com": enough to recognise your own
 *  address, not enough to learn someone else's. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at < 1 ? '•••' : `${email.slice(0, at > 3 ? 2 : 1)}•••${email.slice(at)}`;
}

async function seatRow(env: Env, gameId: string, token: string): Promise<{ side: Side; emails: Partial<Record<Side, string>> } | null> {
  if (!token) return null;
  const { data, error } = await getSupabase(env).from('dbf_games').select('tokens,emails').eq('game_id', gameId).maybeSingle();
  if (error) throw new Error(error.message);
  const tokens = (data?.tokens ?? {}) as Partial<Record<Side, string>>;
  const side = (['Rebel', 'Empire'] as const).find((s) => tokens[s] === token);
  return side ? { side, emails: (data?.emails ?? {}) as Partial<Record<Side, string>> } : null;
}

/** The turn-reminder address of the seat `token` opens, masked (#924).
 *  null = the token opens no seat of this game. */
export async function seatReminder(env: Env, gameId: string, token: string): Promise<{ side: Side; email: string | null } | null> {
  const r = await seatRow(env, gameId, token);
  return r && { side: r.side, email: r.emails[r.side] ? maskEmail(r.emails[r.side]!) : null };
}

/** Change (or, with null, turn off) that seat's reminders. The other seat's
 *  address is left alone. */
export async function setSeatReminder(env: Env, gameId: string, token: string, email: string | null): Promise<{ side: Side; email: string | null } | null> {
  const r = await seatRow(env, gameId, token);
  if (!r) return null;
  const emails = { ...r.emails };
  if (email) emails[r.side] = email; else delete emails[r.side];
  const { error } = await getSupabase(env).from('dbf_games').update({ emails }).eq('game_id', gameId);
  if (error) throw new Error(error.message);
  return { side: r.side, email: email ? maskEmail(email) : null };
}

/** Record who is on the clock and since when, per game (table
 *  swr_turn_notify). Called on every fetch and submit. When the actor changes,
 *  the clock restarts with a fresh `started_at` = the real moment the turn was
 *  handed over.
 *
 *  This NO LONGER sends email — turn-reminder emails are handled solely by the
 *  scheduled sweep (GameServer.sweepTurnReminders, fired by the cron Worker),
 *  so a player gets at most one nudge per turn whether or not a client is open.
 *  The timing recorded here is still used by abandonment detection
 *  (isSideAbandoned / turnStartedAt). Best-effort. */
export async function recordTurnTiming(
  supabase: SupabaseClient,
  gameId: string,
  currentActor: Side | null,
  actorIsAi = false,
  // Set when a move was just made and an AI seat is up next. The row can be
  // wrong at that moment: a poll that read the board before the AI's last move
  // may write "AI's turn" after it, so the human's next move looks like no
  // handoff at all. Keeping the old started_at then told the AI worker it had
  // already handled this turn, and it skipped the game for 30 minutes (#914).
  forceRestart = false,
): Promise<void> {
  try {
    if (!currentActor) return; // game over / nobody on the clock
    const { data: row } = await supabase
      .from('swr_turn_notify').select('actor').eq('game_id', gameId).maybeSingle();
    if (!forceRestart && row && row.actor === currentActor) return; // same actor — clock already running
    // New player on the clock — (re)start it from this real handoff moment. Also
    // stamp actor_is_ai so /api/admin/ai-due can find AI-due games with a single
    // indexed query instead of scanning + decoding every active game (#perf). The
    // column is optional: if the migration hasn't run yet, retry without it so
    // timing bookkeeping (abandonment) still works.
    const full = {
      game_id: gameId, actor: currentActor,
      started_at: new Date().toISOString(), emailed: false, actor_is_ai: actorIsAi,
    };
    const { error } = await supabase.from('swr_turn_notify').upsert(full);
    if (error) {
      const { actor_is_ai: _drop, ...base } = full;
      void _drop;
      await supabase.from('swr_turn_notify').upsert(base);
    }
  } catch {
    /* best-effort — never fail the request over timing bookkeeping */
  }
}

/** A fresh two-player initial state. autoSetupUnits=false runs the real
 *  interactive Setup phase online: the Empire deploys first, then the Rebel
 *  deploys and secretly picks the hidden base (the base location and the 5
 *  candidates are redacted from the Empire). The same setup actions, adapter
 *  dispatch, online shim, UI, and AI all support this. `aiSide`, when set,
 *  marks that seat as server-AI-controlled (the AI handles its own setup). */
export function newInitialState(
  dataBundle: DataBundle,
  aiSide?: Side,
  expansion?: Partial<import('../../src/types').ExpansionConfig>,
  undo?: boolean,
): GameState {
  const seed = Math.floor(Math.random() * 2 ** 31);
  const state = createGame(dataBundle, { seed, autoSetupUnits: false, expansion });
  if (aiSide) state.aiSides = [aiSide];
  // Take-backs need an opponent who can agree to them (#934).
  else if (undo) state.undoRule = 'ask';
  // Per-seat mission set (RoE p.2): in an online game each HUMAN seat picks its
  // own set the first time it enters (see setSeatMissionSet + the OnlinePlay
  // chooser), so both human seats start UNLOCKED. An AI seat has no one to
  // choose for it, so lock it now with a random set (mirrors the single-player
  // AI). No-op in a base game (rebuildMissionDeck only changes RoE decks).
  if (state.expansion?.enabled) {
    state.expansion.missionSetLocked = state.expansion.missionSetLocked ?? {};
    if (aiSide) {
      const aiRoe = Math.random() < 0.5;
      rebuildMissionDeck(state, aiSide, aiRoe, (seed ^ 0x9e3779b9) >>> 0);
    }
  }
  return state;
}

/** Step the server-side heuristic AI — the SAME stepOnce() that drives the
 *  single-player hotseat — while it's an AI seat's turn. Mutates `state`;
 *  returns whether it advanced the game. Bounded to avoid any spin. */
export function runServerAI(state: GameState): boolean {
  const ai = state.aiSides;
  if (!ai || ai.length === 0) return false;
  let advanced = false;
  const logStart = state.turnLog?.length ?? 0;
  for (let i = 0; i < 4000; i++) {
    if (state.isGameOver) break;
    const actor = rebellionAdapter.currentActor(state);
    if (!actor || !ai.includes(actor)) break; // human's turn (or no actor) — stop.
    let did = false;
    try { did = stepOnce(state, actor); } catch { break; }
    if (!did) break; // AI couldn't resolve its own step — stop rather than spin.
    advanced = true;
  }
  if (advanced) stampLogFrom(state, logStart, Date.now()); // #796
  return advanced;
}

/** After a human move (or at game creation), let the AI take its turn(s) and
 *  persist the result as the next snapshot. Returns true if it advanced (caller
 *  should re-fetch the human's view). Operates at the state/store level —
 *  deliberately bypassing the token-gated server.submit, since the AI has no
 *  client token. */
// The framework wraps each stored snapshot as `v<schemaVersion>:` + codec
// output (GameServer.encode/decodeSnapshot). We must match that format when we
// read/write snapshots directly for AI moves, or the framework can't decode our
// writes (and we can't decode its reads).
function snapshotPrefix(): string {
  return `v${rebellionAdapter.schemaVersion ?? 1}:`;
}
export function decodeSnapshot(codec: Codec<GameState>, raw: string): GameState {
  const m = /^v\d+:/.exec(raw);
  return codec.decode(m ? raw.slice(m[0].length) : raw);
}
export function encodeSnapshot(codec: Codec<GameState>, state: GameState): string {
  return snapshotPrefix() + codec.encode(state);
}

export async function advanceAIAndStore(store: SnapshotStore, codec: Codec<GameState>, gameId: string): Promise<boolean> {
  const latest = await store.getLatest(gameId);
  if (!latest) return false;
  const state = decodeSnapshot(codec, latest.state);
  if (!runServerAI(state)) return false;
  await store.putSnapshot(gameId, { turn: latest.turn + 1, state: encodeSnapshot(codec, state) });
  return true;
}

// ---------------------------------------------------------------------------
// AI-worker admin surface (/api/admin/ai-*). Lets an off-Cloudflare worker
// (the Linode box) fetch full state, compute a stronger move with no CPU limit,
// and submit it back. The worker authenticates with SWR_ADMIN_TOKEN.
// ---------------------------------------------------------------------------

/** Constant-time string compare (avoids leaking the token via timing). */
function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Gate an admin request. Returns a 401 Response to return, or null if allowed.
 *  FAILS CLOSED: an unset SWR_ADMIN_TOKEN denies everything (these endpoints
 *  expose secret state + accept writes, so they must never be open by default).
 *  Accepts the token via `Authorization: Bearer <t>` or an `x-admin-token`
 *  header. */
export function requireAdmin(request: Request, env: Env): Response | null {
  const expected = env.SWR_ADMIN_TOKEN;
  if (!expected) return json({ error: 'admin endpoint disabled (no SWR_ADMIN_TOKEN configured)' }, 503);
  const auth = request.headers.get('authorization') ?? '';
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1];
  const supplied = bearer ?? request.headers.get('x-admin-token') ?? '';
  if (!supplied || !timingSafeEqual(supplied, expected)) return json({ error: 'unauthorized' }, 401);
  return null;
}

export interface AiDueGame { gameId: string; turn: number; actor: Side; snapshot: string; }

/** Every active game where it's an AI seat's turn (and the game isn't over),
 *  with the raw latest snapshot so the worker can decode + compute locally.
 *
 *  Candidate selection: when `supabase` is given, ONE indexed query on
 *  swr_turn_notify(actor_is_ai) narrows to just the AI-due games (written by
 *  recordTurnTiming), so we decode a handful, not every active game. If that
 *  column doesn't exist yet (migration not run) the query throws and we fall
 *  back to the full listActiveGames scan — correct, just slower. Either way each
 *  candidate is RE-VERIFIED by decoding (the flag is a superset — a game the
 *  worker just moved may still be flagged until the next timing write). A decode
 *  failure on one game is skipped, never fatal. */
// Cap how many AI-due games we return per call. Each entry costs a snapshot
// read; the worker drains a backlog across successive polls. Also the CPU-safety
// bound for the fallback scan below (see AI_DUE_LIMIT usage).
const AI_DUE_LIMIT = 8;
// The refs-only list (listAiDueRefs) carries no snapshots, so it can afford a
// much larger window. It MUST also be ordered newest-turn-first: with a small
// unordered limit, a handful of long-dead flagged games (stuck since July:
// snapshot 503s, abandoned seats) filled all 8 slots, every NEW AI-due game
// fell outside the window, and the worker never saw it — "the Rebel AI never
// deploys after the Empire does" (#812). The worker skips already-seen turns
// cheaply, so stale rows cost one snapshot fetch per turn, not per poll.
const AI_DUE_REFS_LIMIT = 100;

/** Reject with a labeled error if `p` doesn't settle within `ms`. Temporary
 *  diagnostic so a hung ai-due request returns WHERE it stalled instead of
 *  hanging until the platform kills it. */
export function raceTimeout<T>(p: Promise<T> | PromiseLike<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`ai-due-hang:${label}:${ms}ms`)), ms)),
  ]);
}

/** Store + client only — NO catalog build. ai-due / ai-snapshot never decode a
 *  snapshot, yet makeAdminDeps fetched and parsed the whole data bundle on every
 *  cold start to build one; that plus shipping 8 raw ~170 KB snapshots through
 *  JSON.parse/stringify per poll is what kept ai-due tripping Cloudflare's
 *  per-request CPU limit (1102 → 503) on ~1 in 8 polls for a month. */
export function makeAdminStore(env: Env): { store: SnapshotStore; supabase: SupabaseClient } {
  const supabase = getSupabase(env);
  return { store: new SupabaseStore(supabase), supabase };
}

/** `since` is swr_turn_notify.started_at — it changes exactly when a seat's turn
 *  begins, so the worker can treat (gameId, since) as "this AI turn" and fetch
 *  the snapshot ONCE per turn rather than on every 5-second poll. Without it the
 *  per-game snapshot fetches alone ran ~100k requests/day — the free plan's
 *  whole daily budget. */
export interface AiDueRef { gameId: string; actor: Side; since?: string; }

/** Flag-only list: which games have an AI seat on the clock. ONE indexed query,
 *  no snapshots — the worker then fetches each snapshot with
 *  GET /api/admin/ai-snapshot?gameId=, one per request, so no single request
 *  ever carries more than one snapshot. Returns null if the flag column is
 *  unavailable (caller falls back to the capped decode scan). */
export async function listAiDueRefs(supabase: SupabaseClient): Promise<AiDueRef[] | null> {
  const { data, error } = await raceTimeout(
    supabase.from('swr_turn_notify').select('game_id, actor, started_at').eq('actor_is_ai', true)
      .order('started_at', { ascending: false }).limit(AI_DUE_REFS_LIMIT),
    7000, 'flag-query',
  );
  if (error || !data) {
    if (error) console.warn(`[ai-due] flag query failed (actor_is_ai column?): ${error.message}`);
    return null;
  }
  return data.filter((r) => r.actor).map((r) => ({
    gameId: r.game_id as string, actor: r.actor as Side,
    ...(r.started_at ? { since: String(r.started_at) } : {}),
  }));
}

export async function listAiDueGames(
  store: SnapshotStore, codec: Codec<GameState>, supabase?: SupabaseClient,
): Promise<AiDueGame[]> {
  // FAST PATH (indexed): trust the `actor_is_ai` flag + stored `actor` that
  // recordTurnTiming wrote, and return the RAW snapshot WITHOUT decoding it.
  // Decoding N full snapshots per poll (JSON.parse + reseed + repairProbeState)
  // is what pushed this endpoint past Cloudflare's per-request CPU limit
  // (error 1102) once AI-due games backed up. Skipping the decode is safe: the
  // off-Cloudflare worker decodes locally (no CPU cap) and re-checks it's an AI
  // turn, and applyAiWorkerMove re-verifies again before persisting — a stale
  // flag just costs the worker one wasted (cheap, local) decode.
  if (supabase) {
    const { data, error } = await raceTimeout(
      supabase.from('swr_turn_notify').select('game_id, actor').eq('actor_is_ai', true).limit(AI_DUE_LIMIT),
      7000, 'flag-query',
    );
    if (error) {
      // The indexed fast path is unavailable — almost always because the
      // actor_is_ai column/index was never created (migration not applied). We
      // MUST NOT silently fall through to decode every active game (that blows
      // Cloudflare's CPU limit → 1102). Surface it loudly and take the CAPPED
      // fallback below.
      console.warn(`[ai-due] flag query failed (actor_is_ai column?): ${error.message}`);
    }
    if (!error && data) {
      const results = await raceTimeout(Promise.all(data.map(async (row) => {
        const gameId = row.game_id as string;
        const actor = row.actor as Side | null;
        if (!actor) return null;
        const latest = await store.getLatest(gameId);
        if (!latest) return null;
        return { gameId, turn: latest.turn, actor, snapshot: latest.state } as AiDueGame;
      })), 7000, 'getLatest');
      return results.filter((r): r is AiDueGame => r !== null);
    }
  }
  // FALLBACK (no supabase / column missing): scan active games and decode to
  // find AI-due ones. HARD-capped at MAX_FALLBACK_DECODES *total* decodes (not
  // "until 8 due found") so a large game table can never blow the per-request
  // CPU budget — decoding is the expensive part (JSON.parse + reseed +
  // repairProbeState per game), and that is exactly what produced the ai-due
  // 1102. With the actor_is_ai column present the fast path above runs instead
  // and this is never reached; without it, we scan a bounded slice per poll.
  const MAX_FALLBACK_DECODES = 12;
  const ids = (await store.listActiveGames()).map((m) => m.gameId);
  const due: AiDueGame[] = [];
  let decoded = 0;
  for (const gameId of ids) {
    if (due.length >= AI_DUE_LIMIT || decoded >= MAX_FALLBACK_DECODES) break;
    try {
      const latest = await store.getLatest(gameId);
      if (!latest) continue;
      decoded++;
      const state = decodeSnapshot(codec, latest.state);
      if (state.isGameOver) continue;
      const actor = rebellionAdapter.currentActor(state);
      if (actor && state.aiSides?.includes(actor)) {
        due.push({ gameId, turn: latest.turn, actor, snapshot: latest.state });
      }
    } catch { /* skip a game whose snapshot won't decode */ }
  }
  return due;
}

/** Store a worker-computed snapshot with optimistic concurrency. Rejects if:
 *  the game is gone, another writer advanced it (baseTurn stale — the inline
 *  path or a second worker moved first), the CURRENT actor wasn't an AI seat
 *  (never let the worker move a human's turn), or the new snapshot won't decode.
 *  Returns a {ok, reason, status} the endpoint maps to HTTP. */
export async function applyAiWorkerMove(
  store: SnapshotStore, codec: Codec<GameState>,
  gameId: string, baseTurn: number, newSnapshot: string,
  // Optional: when given, refresh swr_turn_notify with the NEW actor after the
  // move, so this game's actor_is_ai flag stops matching the ai-due query the
  // moment the turn passes back to a human (otherwise the fast path keeps
  // returning an already-moved game until the human's next fetch).
  supabase?: SupabaseClient,
): Promise<{ ok: boolean; reason?: string; status: number }> {
  const latest = await store.getLatest(gameId);
  if (!latest) return { ok: false, reason: 'game-not-found', status: 404 };
  if (latest.turn !== baseTurn) return { ok: false, reason: `stale:${latest.turn}!=${baseTurn}`, status: 409 };
  let priorActor: Side | null;
  let priorLogLen = 0;
  try {
    const prior = decodeSnapshot(codec, latest.state);
    priorLogLen = prior.turnLog?.length ?? 0;
    if (prior.isGameOver) return { ok: false, reason: 'game-over', status: 409 };
    priorActor = rebellionAdapter.currentActor(prior);
    if (!priorActor || !prior.aiSides?.includes(priorActor)) {
      return { ok: false, reason: 'not-an-ai-turn', status: 409 };
    }
  } catch { return { ok: false, reason: 'prior-decode-failed', status: 500 }; }
  // Validate the incoming snapshot actually decodes to a real state before we
  // persist it — a trusted-but-buggy worker must not be able to corrupt a game.
  // Reuse this decode to learn the NEW actor (no extra CPU).
  let nextActor: Side | null = null;
  let nextIsAi = false;
  let toStore = newSnapshot;
  try {
    const next = decodeSnapshot(codec, newSnapshot);
    nextActor = next.isGameOver ? null : rebellionAdapter.currentActor(next);
    nextIsAi = !!(nextActor && next.aiSides?.includes(nextActor));
    // The worker runs off-site and doesn't stamp times; stamp its move's new
    // log entries here, as they are stored (#796).
    if ((next.turnLog?.length ?? 0) > priorLogLen) {
      stampLogFrom(next, priorLogLen, Date.now());
      toStore = encodeSnapshot(codec, next);
    }
  } catch { return { ok: false, reason: 'new-snapshot-invalid', status: 400 }; }
  await store.putSnapshot(gameId, { turn: baseTurn + 1, state: toStore });
  // Keep the ai-due flag accurate: once the turn passes back to a human, drop
  // this game from the actor_is_ai candidate set (best-effort — abandonment
  // timing already tolerates a lost write).
  if (supabase) {
    try { await recordTurnTiming(supabase, gameId, nextActor, nextIsAi); } catch { /* best-effort */ }
  }
  return { ok: true, status: 200 };
}


// ----- Abandonment handling (Part 2) -----

const DEFAULT_GRACE_MS = 3 * 24 * 60 * 60 * 1000; // 3 days

export function otherSide(s: Side): Side { return s === 'Rebel' ? 'Empire' : 'Rebel'; }

/** When did the current turn start? (from swr_turn_notify). null if unknown. */
export async function turnStartedAt(supabase: SupabaseClient, gameId: string): Promise<string | null> {
  const { data } = await supabase.from('swr_turn_notify').select('started_at').eq('game_id', gameId).maybeSingle();
  return data?.started_at ?? null;
}

/** True if `side` is the current actor AND has been on the clock past the grace
 *  period — i.e. the opponent may take over or claim the win. */
export async function isSideAbandoned(supabase: SupabaseClient, gameId: string, side: Side, env: Env): Promise<boolean> {
  const grace = Number(env.ABANDON_GRACE_MS) || DEFAULT_GRACE_MS;
  const { data } = await supabase.from('swr_turn_notify').select('*').eq('game_id', gameId).maybeSingle();
  if (!data || data.actor !== side) return false;
  return Date.now() - new Date(data.started_at).getTime() >= grace;
}

async function mutateStored(
  store: SnapshotStore, codec: Codec<GameState>, gameId: string, fn: (s: GameState) => boolean,
): Promise<boolean> {
  const latest = await store.getLatest(gameId);
  if (!latest) return false;
  const state = decodeSnapshot(codec, latest.state);
  const logStart = state.turnLog?.length ?? 0;
  if (!fn(state)) return false;
  stampLogFrom(state, logStart, Date.now()); // #796
  await store.putSnapshot(gameId, { turn: latest.turn + 1, state: encodeSnapshot(codec, state) });
  return true;
}

/** Hand a seat to the server AI (abandonment takeover); play its turn at once. */
export function setSeatAI(store: SnapshotStore, codec: Codec<GameState>, gameId: string, side: Side): Promise<boolean> {
  return mutateStored(store, codec, gameId, (s) => {
    const set = new Set<Side>(s.aiSides ?? []);
    // A person's seat (not one the AI has held since creation): remember that.
    if (!set.has(side)) s.aiTakeovers = [...new Set<Side>([...(s.aiTakeovers ?? []), side])];
    set.add(side);
    s.aiSides = [...set];
    forgetSteps(s);
    runServerAI(s);
    return true;
  });
}

/** Return an AI-held seat to its human (they came back). */
export function reclaimSeat(store: SnapshotStore, codec: Codec<GameState>, gameId: string, side: Side): Promise<boolean> {
  return mutateStored(store, codec, gameId, (s) => {
    if (!s.aiSides?.includes(side)) return false;
    s.aiSides = s.aiSides.filter((x) => x !== side);
    return true;
  });
}

/** End the game in `winner`'s favour (abandonment claim). */
export function claimVictory(store: SnapshotStore, codec: Codec<GameState>, gameId: string, winner: Side): Promise<boolean> {
  return mutateStored(store, codec, gameId, (s) => {
    if (s.isGameOver) return false;
    s.isGameOver = true;
    s.winner = winner;
    s.winReason = 'Opponent abandoned the game';
    return true;
  });
}

/** `loser` concedes (#874): the game ends as a win for the other seat, logged
 *  as a resignation like the hotseat AI's (#677). */
export function forfeitGame(store: SnapshotStore, codec: Codec<GameState>, gameId: string, loser: Side): Promise<boolean> {
  return mutateStored(store, codec, gameId, (s) => resignGame(s, loser, ['forfeit']).ok);
}

export type UndoRequestBody =
  | { op: 'ask'; count: number }
  | { op: 'allow' | 'refuse' | 'withdraw'; to: number };

/** Ask for, allow, refuse or withdraw a take-back (#934, src/adapter/undo.ts).
 *  Returns why not, or null once stored. Allowing writes the earlier position as
 *  a NEW snapshot, so a move submitted at the same moment conflicts on the turn
 *  number instead of being lost. `to` names the request being answered: a page
 *  that is behind can't allow a different one. */
export async function undoMove(
  store: SnapshotStore, codec: Codec<GameState>, gameId: string, side: Side, body: UndoRequestBody,
): Promise<string | null> {
  const latest = await store.getLatest(gameId);
  if (!latest) return 'unknown game';
  let state = decodeSnapshot(codec, latest.state);
  if (state.undoRule !== 'ask') return 'This game was created without undo.';
  if (state.isGameOver) return 'The game is over.';
  if (body.op === 'ask') {
    const r = askUndo(state, side, body.count);
    if (!r.ok) return r.reason!;
  } else {
    const req = state.undoRequest;
    if (!req || req.to !== body.to) return 'There is no undo request to answer.';
    if (body.op !== 'allow') {
      const r = closeUndo(state, side, body.op);
      if (!r.ok) return r.reason!;
    } else {
      if (req.by === side) return 'Only your opponent can allow it.';
      const rows = await store.getHistory(gameId);
      let earlier: GameState | undefined;
      for (let i = rows.length - 1; i >= 0 && !earlier; i--) {
        if (rows[i].turn >= latest.turn) continue;
        const s = decodeSnapshot(codec, rows[i].state);
        if ((s.undoHead ?? 0) === req.to) earlier = s;
      }
      if (!earlier) return 'That position is no longer stored, so it can’t be restored.';
      state = restoreFor(earlier, state, Date.now());
    }
  }
  await store.putSnapshot(gameId, { turn: latest.turn + 1, state: encodeSnapshot(codec, state) });
  return null;
}

/** Tell both pages to refresh now rather than at their next poll. */
export async function pingMoved(env: Env, gameId: string, turn: number): Promise<void> {
  try {
    await new SupabaseBroadcaster({ supabaseUrl: env.SUPABASE_URL!, serviceKey: env.SUPABASE_SERVICE_ROLE_KEY! })
      .gameMoved(gameId, { turn });
  } catch { /* the poll covers it */ }
}

/** Online per-seat mission-set choice (RoE p.2). A human seat picks its own set
 *  the first time it enters; the server rebuilds just that side's mission deck
 *  and locks the choice. Refuses (returns false) unless: the expansion is on,
 *  the game is still in the Setup phase (missions unused), the seat is human,
 *  and it hasn't already locked. Optimistic-concurrency via mutateStored. */
export function setSeatMissionSet(
  store: SnapshotStore, codec: Codec<GameState>, gameId: string, side: Side, useRoe: boolean, seed: number,
): Promise<boolean> {
  return mutateStored(store, codec, gameId, (s) => {
    if (!s.expansion?.enabled) return false;
    if (s.phase !== 'Setup') return false;              // window closed (missions may be in use)
    if (s.aiSides?.includes(side)) return false;        // AI seat is locked at creation
    if (s.expansion.missionSetLocked?.[side]) return false; // already chosen — idempotent no-op
    rebuildMissionDeck(s, side, useRoe, seed);
    return true;
  });
}

/** Whose turn it is, derived from a ViewResult (2-player). */
export function currentActorOf(v: { you?: string; yourTurn: boolean; gameOver: boolean; view?: GameState }): Side | null {
  if (v.gameOver || !v.you) return null;
  // Setup is concurrent: canAct (and so yourTurn) is true for BOTH seats for
  // the whole phase (#736 setup undo), so yourTurn can't say whose clock it
  // is. Reading it here booked the human as the actor after they finished
  // placing, the AI-due flag never went up, and the AI worker never deployed
  // the AI seat's forces (#797). Ask the state itself instead — phase and
  // currentPlayer survive redaction.
  if (v.view?.phase === 'Setup') return rebellionAdapter.currentActor(v.view);
  const you = v.you as Side;
  const opp: Side = you === 'Rebel' ? 'Empire' : 'Rebel';
  // An early tactic pick (#929) is open to `you`, but the game is still on the
  // opponent's clock. Calling it yours would restart the clock on every poll
  // and leave an AI opponent unasked.
  const pc = v.view?.pendingChoice;
  if (pc?.kind === 'CinematicTacticSelect' && pc.early) return opp;
  return v.yourTurn ? you : opp;
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

/** Map a thrown error to a JSON response. Bad token / illegal action / missing
 *  game surface as 400s; missing config as 500. */
export function fail(e: unknown): Response {
  const msg = e instanceof Error ? e.message : String(e);
  const status = /missing supabase|env/i.test(msg) ? 500 : 400;
  return json({ error: msg }, status);
}
