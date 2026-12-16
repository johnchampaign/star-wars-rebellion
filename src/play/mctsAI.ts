// Determinized Monte-Carlo Command policy (#Phase-1 prototype) — the search
// alternative to the greedy per-action scorer.
//
// WHY THIS EXISTS
// The heuristic AI is a memoryless one-ply scorer: it cannot value a move by
// where it LEADS (mass → ferry → strike, occupy-to-clear hunting), which is
// exactly the documented failure class (#538 delivery, 0/17 hunt replays in
// docs/ai-health.md). Depth-2 eval-beam tied the heuristic — the gap is
// multi-turn, so this policy plays each candidate action out with FULL-GAME
// heuristic rollouts and picks the action whose futures score best.
//
// HIDDEN INFORMATION (the base) is handled by DETERMINIZATION, the standard
// technique for hidden-target games (Cowling/Powley/Whitehouse 2012, ISMCTS):
// each rollout samples a base location uniformly from the systems the Empire
// has not ruled out (probe cards + searched rule-outs + reveal-implied), plays
// the rollout in that world, and the action's value is averaged across worlds.
// Occupy-to-clear then emerges by expectation: marching onto a candidate wins
// the worlds where the base IS there and shrinks the candidate set in the
// rest — no hand-coded hunt weights. The search NEVER reads the true base
// location pre-reveal (the one determinization-consistency exception: the
// sampled world's probe deck swaps the sampled system's card for the real
// base's card, so rollout probe draws stay consistent with the sampled world).
//
// SHAPE: flat determinized Monte-Carlo over the heuristic's own top-K root
// candidates (UCB1 allocation), heuristic playout policy for BOTH sides,
// horizon-capped rollouts, leaf = boardEval.evaluate + a candidate-count
// information term. This is a policy-improvement step over the heuristic
// rollout policy rather than a full ISMCTS tree — deliberate prototype scope.
//
// INTEGRATION: registered via setCommandPolicyOverride('Empire', ...), same
// hook as the depth-2 Rebel policy; a re-entrancy guard makes rollouts fall
// through to the plain heuristic. Off unless SWR_MCTS=1 (node) or ?mcts=1
// (browser, sticky via localStorage like ?planner= / ?hunt=).

import type { GameState, Side, SystemId } from '../engine/types';
import * as phases from '../engine/phases';
import { log as logEvent } from '../engine/log';
import { bestCommandAction, tryCommandAction, stepOnce } from './randomAI';
import { rankCandidates, rankerPriors, RANKER_PRIOR_W, RANKER_TOPK, getRankerFinal } from './candidateRanker';
import { evaluate, leafEvaluate } from './boardEval';
import { narrowLandable, NARROW_MAX } from './empirePlanner';

// ---------------------------------------------------------------------------
// Enablement flag. SHIPPED DEFAULT-ON in the browser (John's call after the
// 2026-07-13 live playtest: "certainly not worse than the old AI — ship it and
// start getting MCTS games from real players"). `?mcts=0` opts out (sticky via
// localStorage, `?mcts=1` clears the opt-out). In node the default stays OFF
// so benches/tournaments A/B explicitly via SWR_MCTS=1.
// ---------------------------------------------------------------------------
export const MCTS_ENABLED: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_MCTS === '1') return true;
    if (proc?.env?.SWR_MCTS === '0') return false;
  } catch { /* browser: no process */ }
  try {
    const g = globalThis as { location?: { search?: string }; localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } };
    const q = g.location?.search ? new URLSearchParams(g.location.search).get('mcts') : null;
    if (q === '0') g.localStorage?.setItem('swr-mcts-off', '1');
    if (q === '1') g.localStorage?.removeItem('swr-mcts-off');
    if (g.localStorage?.getItem('swr-mcts-off') === '1') return false;
    if (typeof g.location !== 'undefined') return true; // browser: default ON
  } catch { /* no localStorage */ }
  return false; // node without SWR_MCTS: benches opt in explicitly
})();

// ---------------------------------------------------------------------------
// MCTS-Rebel flag. DEFAULT ON since 2026-08-31 (John's call). Before this the
// shipped Rebel was evalCommandStepDeep depth-2, and the recorded human-vs-AI
// archive showed why that had to change: the AI Rebel won 0 of its last 53
// games (3.6% all-time) while the MCTS Empire ran at 7-10%. The Rebel search
// is the same searchMctsCommand with NO determinization — the Rebel knows its
// own base, so worlds = reality. `?mctsrebel=0` opts back to the depth-2 eval
// (sticky; `?mctsrebel=1` clears); SWR_MCTS_REBEL=0/1 for node benches.
// ---------------------------------------------------------------------------
export const MCTS_REBEL_ENABLED: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_MCTS_REBEL === '1') return true;
    if (proc?.env?.SWR_MCTS_REBEL === '0') return false;
  } catch { /* browser */ }
  try {
    const g = globalThis as { location?: { search?: string }; localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } };
    const q = g.location?.search ? new URLSearchParams(g.location.search).get('mctsrebel') : null;
    if (q === '0') g.localStorage?.setItem('swr-mcts-rebel-off', '1');
    if (q === '1') g.localStorage?.removeItem('swr-mcts-rebel-off');
    if (g.localStorage?.getItem('swr-mcts-rebel-off') === '1') return false;
  } catch { /* no localStorage */ }
  return true; // default ON (2026-08-31)
})();

// ---------------------------------------------------------------------------
// Tunables (env-overridable so benches can sweep without code edits).
// ---------------------------------------------------------------------------
/** SWR_MCTS_DEBUG=1 (node only): per-arm rollout outcome dump after each
 *  decision — how many rollouts ended in a terminal win/loss vs. horizon cut,
 *  and each arm's mean. Built to diagnose the pass-over-attack reports
 *  (#580/#581: pass mc=1.0 beating score-43 reveals). */
function envDebug(): boolean {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    return proc?.env?.SWR_MCTS_DEBUG === '1';
  } catch { return false; }
}

function envInt(name: string, dflt: number): number {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const v = proc?.env?.[name];
    if (v !== undefined) { const n = parseInt(v, 10); if (Number.isFinite(n)) return n; }
  } catch { /* browser */ }
  return dflt;
}

export interface MctsConfig {
  /** Total rollouts per Command decision. */
  budget: number;
  /** Root candidates taken from the heuristic's scored enumeration. */
  topK: number;
  /** Rollout horizon in time-marker advances (refresh boundaries). */
  horizonRounds: number;
  /** Max distinct sampled base worlds per decision (pre-reveal). */
  maxDets: number;
  /** UCB1 exploration constant (values live in [0,1]). */
  ucbC: number;
  /** Wall-clock safety cap per decision, ms. */
  msCap: number;
}

export function defaultConfig(): MctsConfig {
  // Defaults = the validated sweep winner (2026-07-13 mcts-bench): horizon 4 /
  // budget 64 / dets 8 beat both the heuristic and the horizon-2 config —
  // replays 5/23 captures vs heuristic 2/23 (every found base converted), and
  // hold-defender self-play Empire win 56.3% → 87.5% (16 games/arm). Costs
  // ~1.4s per Empire Command decision (same order as the depth-2 Rebel).
  return {
    budget: envInt('SWR_MCTS_BUDGET', 64),
    topK: envInt('SWR_MCTS_TOPK', 12),
    horizonRounds: envInt('SWR_MCTS_HORIZON', 4),
    maxDets: envInt('SWR_MCTS_DETS', 8),
    ucbC: 0.7,
    msCap: envInt('SWR_MCTS_MS', 8000),
  };
}

// Own RNG (separate from seedAI's) so benches can reproduce search decisions
// without coupling to how many aiRand() calls the heuristic makes.
let _rng: (() => number) | null = null;
export function seedMCTS(seed: number): void {
  let s = seed >>> 0;
  _rng = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function rand(): number { return _rng ? _rng() : Math.random(); }

// Decision telemetry for benches (reset per run if desired).
// `passRescues` counts pass-margin overrides; `keepPlaying` counts the
// lost-position fallback (#630). Both are narrow guards, so a high firing rate
// is itself a signal that something is wrong — watch them in benches.
// `noiseRescues` counts the subset the measured noise floor caught that the
// fixed constants would have let pass through.
export const mctsStats = { decisions: 0, pulls: 0, ms: 0, disagreements: 0, passRescues: 0, keepPlaying: 0, revealRescues: 0, noiseRescues: 0, recheckRescues: 0 };
export function resetMctsStats(): void {
  mctsStats.decisions = 0; mctsStats.pulls = 0; mctsStats.ms = 0; mctsStats.disagreements = 0;
  mctsStats.passRescues = 0; mctsStats.keepPlaying = 0; mctsStats.revealRescues = 0;
  mctsStats.noiseRescues = 0; mctsStats.recheckRescues = 0;
}

// ---------------------------------------------------------------------------
// State plumbing.
// ---------------------------------------------------------------------------

/** Clone the state cheaply (catalog reattached by reference — it's immutable).
 *  The turnLog is cloned WITHOUT its 'state' snapshot entries (~1MB each, one
 *  per game turn): cloning them 64×/decision made late-game decisions take
 *  tens of seconds (#569). The AI only reads reveal-mission history from the
 *  log, so decisions are unchanged. The clone is also marked ephemeral so
 *  logState() skips snapshot writes during rollouts. */
function cloneState(G: GameState): GameState {
  const { catalog, turnLog, ...rest } = G;
  const c = structuredClone(rest) as GameState;
  c.catalog = catalog;
  c.turnLog = structuredClone(turnLog.filter((e) => e.kind !== 'state'));
  c.ephemeralSearchClone = true;
  return c;
}

/** Systems the hidden base could be in, from the EMPIRE's public knowledge:
 *  every system with a probe card, minus probe-card rule-outs in hand, minus
 *  searched rule-outs, minus worlds where the base would already have revealed
 *  itself (imperial loyalty or Empire ground — mechanics.checkBaseReveal),
 *  minus destroyed systems. Never reads the true base location. */
export function baseCandidates(G: GameState): SystemId[] {
  const ruledOut = new Set<string>();
  for (const pid of G.empire.probeHand ?? []) {
    const sys = G.catalog.probes[pid]?.systemId;
    if (sys) ruledOut.add(sys);
  }
  for (const sid of G.empireSearchedRuledOut ?? []) ruledOut.add(sid);
  const universe = new Set<string>();
  for (const p of Object.values(G.catalog.probes)) if (p?.systemId) universe.add(p.systemId);
  const out: SystemId[] = [];
  for (const sid of universe) {
    if (ruledOut.has(sid)) continue;
    const ss = G.map.systems[sid as SystemId];
    if (!ss || ss.destroyed) continue;
    if (ss.loyalty === 'imperial' && !ss.subjugated) continue; // would have revealed
    const empireGround = ss.units.some((u) => u.side === 'Empire'
      && G.catalog.unitTypes[u.typeId]?.theater === 'ground');
    if (empireGround) continue; // would have revealed
    out.push(sid as SystemId);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base-location belief (the post-RM re-hunt lever). Uniform sampling wastes
// rollouts on worlds no human would pick. Empirical grounding from the
// human-Rebel corpus (scripts/analyze-base-choices.mjs, 24 placements + 4
// relocations): humans are NOT remote-biased (29% vs 31% pool — the "hides at
// Dagobah" intuition is false), ARE loyalty-biased (rebel-loyal at ~2x pool
// rate), and ARE distance-biased (~1 hop farther from Empire ground than the
// average candidate). Weights use FEATURES only — no system identities — so
// the model generalizes beyond the one recorded player.
//
// STATUS: SHIPPED DEFAULT-ON in the browser (2026-07-16) after the RM
// conditioning fixed the parked version's failure. History:
// - UNCONDITIONED (2026-07-14): 3-seed replay A/B measured NO gain — the
//   setup-fitted peaked weights over-committed after the base relocated,
//   because an RM destination is the best of 4 RANDOM probe draws (near-flat
//   posterior), not a free feature-biased choice.
// - CONDITIONED (2026-07-16): peaked pre-RM / uniform post-RM (see
//   beliefWeights). 3-seed replay A/B vs uniform: finds 6/9/8 vs 5/5/5,
//   captures 8/11/10 vs 7/7/9 — better on every seed, both metrics.
// `?belief=0` opts out (sticky), `?belief=1` clears the opt-out. In node the
// default stays OFF so benches A/B explicitly via SWR_MCTS_BELIEF=1/0.
// Side lesson baked into the bench: single-run replay counts swing 5-13 on
// seed alone — always compare multi-seed (--ai-seed).
// ---------------------------------------------------------------------------
/** Post-reveal policy switch (#538/#539 follow-through, 2026-09-05). On the 43
 *  real base reveals in the archive the plain heuristic Empire converted 12/43
 *  and the MCTS Empire 7/43 (paired 6-1 against the search). With this on, the
 *  Empire's Command decisions go to the heuristic once the base is revealed —
 *  searchMctsCommand declines, and every caller (harness, main thread, worker
 *  bridge) already falls back to the heuristic on a declined search.
 *  SWR_POSTREVEAL_HEURISTIC=1/0 in scripts; ?postreveal=0 opts out in the
 *  browser (sticky; ?postreveal=1 clears it). DEFAULT ON since 2026-09-05: on
 *  the same 43 boards the switch captured 12/43 (the heuristic's own 12/43)
 *  against the shipped search's 7/43 — paired, 5 boards captured only with the
 *  switch and 0 only without it. */
export const POSTREVEAL_HEURISTIC: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_POSTREVEAL_HEURISTIC === '1') return true;
    if (proc?.env?.SWR_POSTREVEAL_HEURISTIC === '0') return false;
  } catch { /* browser */ }
  try {
    const g = globalThis as { location?: { search?: string }; localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } };
    const q = g.location?.search ? new URLSearchParams(g.location.search).get('postreveal') : null;
    if (q === '0') g.localStorage?.setItem('swr-postreveal-off', '1');
    if (q === '1') g.localStorage?.removeItem('swr-postreveal-off');
    if (q === '0') return false;
    if (g.localStorage?.getItem('swr-postreveal-off') === '1') return false;
  } catch { /* no localStorage */ }
  return true;
})();
let postRevealHeuristic: boolean = POSTREVEAL_HEURISTIC;
/** SWR_NARROW_MASS — leaf weight per landable Empire ground unit beside a
 *  narrowed hidden-base candidate (see leafValue). 0 = off. */
const NARROW_MASS_W: number = (() => {
  try {
    const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SWR_NARROW_MASS;
    if (v !== undefined) { const n = parseFloat(v); if (Number.isFinite(n)) return Math.max(0, n); }
  } catch { /* browser */ }
  return 0;
})();

/** Saturation guard (#752, 2026-09-08). Late in a game the self-play rollouts
 *  can all end the same way — in the #752 log every Rebel arm from turn 7 on
 *  had mean EXACTLY 1.0 (every rollout a Rebel clock win) — so the final pick
 *  by visits/mean is decided by prior and noise: a score-3 activation beat a
 *  score-12 one and a lone X-wing attacked Corellia. When the live arms carry
 *  no signal, the heuristic's own ordering decides. SWR_MCTS_SATURATION=0 off. */
const SATURATION_GUARD: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_MCTS_SATURATION === '0') return false;
  } catch { /* browser */ }
  return true;
})();
export const SATURATION_EPS = 0.02;
/** The arm the guard would pick, or null when the arms still disagree (or the
 *  guard is off). Exported for tests. Pass is never the fallback while an
 *  actionable arm exists. */
export function saturatedPick<T extends { a: { kind: string; score: number }; n: number; sum: number }>(alive: T[]): T | null {
  if (!SATURATION_GUARD || alive.length < 2) return null;
  const means = alive.map((x) => x.sum / x.n);
  if (Math.max(...means) - Math.min(...means) >= SATURATION_EPS) return null;
  const acts = alive.filter((x) => x.a.kind !== 'pass');
  const pool = acts.length ? acts : alive;
  return pool.reduce((b, x) => (x.a.score > b.a.score ? x : b), pool[0]);
}
/** Last-reserve guard (#834, 2026-11-12). Opposing an enemy mission needs a
 *  leader in the pool, so the LAST pool leader is the side's whole answer to
 *  the missions the opponent has yet to reveal. On the reporter's board the
 *  Rebel held only General Rieekan, had four face-down missions of its own
 *  (best reveal score 37), and spent him first on a score-1 activation that
 *  moved one X-wing. Its own search rated the reveals higher (0.21 vs 0.19);
 *  the ranker prior (94% on the two Rieekan moves) plus final-by-visits
 *  overrode it on every seed. Self-play shows the same shape in ~9% of Rebel
 *  activations.
 *
 *  So while the side still has a reveal to make, a near-worthless activation
 *  by its last pool leader waits until the reveals are done. Nothing is lost:
 *  reveals don't use the pool, and the move is still on offer afterwards.
 *  Real activations (score >= floor) are untouched. SWR_RESERVE_LEADER=0 off;
 *  SWR_RESERVE_FLOOR sets the floor. */
const RESERVE_LEADER_GUARD: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_RESERVE_LEADER === '0') return false;
  } catch { /* browser */ }
  return true;
})();
const RESERVE_FLOOR: number = envInt('SWR_RESERVE_FLOOR', 5);
/** The candidate list with the last-reserve guard applied. Exported for tests. */
export function deferIdleLastLeader<T extends { kind: string; score: number }>(G: GameState, side: Side, cands: T[]): T[] {
  if (!RESERVE_LEADER_GUARD) return cands;
  const f = side === 'Rebel' ? G.rebel : G.empire;
  if (f.leaderPool.length !== 1 || !cands.some((a) => a.kind === 'reveal')) return cands;
  return cands.filter((a) => a.kind !== 'activate' || a.score >= RESERVE_FLOOR);
}
/** Worker-side setter (the worker cannot read the main thread's query/localStorage). */
export function setPostRevealHeuristic(on: boolean): void { postRevealHeuristic = on; }
export function isPostRevealHeuristic(): boolean { return postRevealHeuristic; }

const BELIEF_ENABLED: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_MCTS_BELIEF === '1') return true;
    if (proc?.env?.SWR_MCTS_BELIEF === '0') return false;
  } catch { /* browser */ }
  try {
    const g = globalThis as { location?: { search?: string }; localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } };
    const q = g.location?.search ? new URLSearchParams(g.location.search).get('belief') : null;
    if (q === '0') g.localStorage?.setItem('swr-belief-off', '1');
    if (q === '1') g.localStorage?.removeItem('swr-belief-off');
    if (g.localStorage?.getItem('swr-belief-off') === '1') return false;
    if (typeof g.location !== 'undefined') return true; // browser: default ON
  } catch { /* no localStorage */ }
  return false; // node without SWR_MCTS_BELIEF: benches opt in explicitly
})();

/** Has the base publicly relocated? Rapid Mobilization resolves in the open —
 *  the Empire watches the mission and the "new base established" moment even
 *  though the destination stays hidden — so conditioning the belief on this
 *  uses only public knowledge. Scanned from the tail (relocations are recent
 *  events; the tail hit exits fast). */
function baseHasRelocated(G: GameState): boolean {
  for (let i = G.turnLog.length - 1; i >= 0; i--) {
    if (G.turnLog[i].kind === 'rapid-mobilization-base-established') return true;
  }
  return false;
}

/** Per-candidate belief weights (unnormalized). One BFS from the Empire's
 *  ground presence, shared across all candidates.
 *
 *  CONDITIONED ON RELOCATION (the parked A/B's post-mortem, now confirmed by
 *  the grown corpus — 30 initial placements vs 6 relocations):
 *  - PRE-RM the base sits where the human freely placed it at setup, and setup
 *    choices are strongly feature-biased (rebel-loyal 37% vs 13% pool, dist
 *    2.2 vs 1.3) → the peaked feature weights fit.
 *  - POST-RM the destination was the best of 4 UNIFORM probe draws, and the
 *    corpus shows the choices sitting AT the pool average on our features
 *    (dist 1.5 vs 1.4, remote below pool, loyal only mildly up) — i.e. the
 *    human's in-draw pick criterion is not predictable by our feature score.
 *    A draw-pick posterior ranked by our features was tried here and came out
 *    MORE peaked than setup (rank-1 wins 33% of draws under a perfect proxy)
 *    — the opposite of what the data supports — so post-RM is simply UNIFORM.
 *    Revisit the draw-pick model only when the relocation corpus is big
 *    enough to fit the human's actual pick criterion (>6 events). */
export function beliefWeights(G: GameState, candidates: SystemId[]): Map<SystemId, number> {
  const out = new Map<SystemId, number>();
  if (!BELIEF_ENABLED) { for (const sid of candidates) out.set(sid, 1); return out; }
  // BFS distances from every system with Empire ground.
  const dist: Record<string, number> = {};
  let frontier: string[] = [];
  for (const [sid, ss] of Object.entries(G.map.systems)) {
    if (ss.units.some((u) => u.side === 'Empire' && G.catalog.unitTypes[u.typeId]?.theater === 'ground')) {
      dist[sid] = 0; frontier.push(sid);
    }
  }
  let d = 0;
  while (frontier.length) {
    d++; const next: string[] = [];
    for (const s of frontier) for (const a of (G.catalog.adjacency[s] ?? [])) {
      if (dist[a] === undefined) { dist[a] = d; next.push(a); }
    }
    frontier = next;
  }
  const feature = (sid: SystemId): number => {
    const far = Math.min(dist[sid] ?? 6, 6); // unreachable/no-Empire-ground = max
    const loyal = G.map.systems[sid]?.loyalty === 'rebel' ? 2 : 1;
    // (1+far)^1.5: corpus shows chosen bases ~1 hop beyond the candidate mean;
    // a superlinear ramp reproduces that shift without zeroing near systems.
    return Math.pow(1 + far, 1.5) * loyal;
  };
  const relocated = baseHasRelocated(G);
  for (const sid of candidates) out.set(sid, relocated ? 1 : feature(sid));
  return out;
}

/** Weighted sample WITHOUT replacement of up to n candidates. */
function sampleWorlds(candidates: SystemId[], weights: Map<SystemId, number>, n: number): SystemId[] {
  const pool = candidates.map((sid) => ({ sid, w: weights.get(sid) ?? 1 }));
  const out: SystemId[] = [];
  while (out.length < n && pool.length > 0) {
    let total = 0; for (const p of pool) total += p.w;
    let r = rand() * total;
    let idx = pool.length - 1;
    for (let i = 0; i < pool.length; i++) { r -= pool[i].w; if (r <= 0) { idx = i; break; } }
    out.push(pool[idx].sid);
    pool.splice(idx, 1);
  }
  return out;
}

/** Rewrite a CLONE into the world where the base is at `sampled`. Keeps the
 *  probe deck consistent: the sampled system's card leaves the deck (its base
 *  card would have been pulled at placement) and the real base's card returns
 *  in its place, so rollout probe draws can rule out the real system but never
 *  the sampled base. Units/leaders in rebelBaseSpace ride along untouched —
 *  they live wherever "the base" is. */
function determinize(c: GameState, sampled: SystemId, pidBySystem: Map<string, string>): void {
  const real = c.rebelBaseSystemId;
  if (sampled === real) return;
  c.rebelBaseSystemId = sampled;
  const sPid = pidBySystem.get(sampled);
  const rPid = pidBySystem.get(real);
  if (sPid) {
    const i = c.probeDeck.indexOf(sPid);
    if (i >= 0) {
      const inHand = (c.empire.probeHand ?? []).includes(rPid ?? '');
      if (rPid && !inHand && !c.probeDeck.includes(rPid)) c.probeDeck[i] = rPid;
      else c.probeDeck.splice(i, 1);
    }
  }
}

// ---------------------------------------------------------------------------
// Rollout + leaf evaluation.
// ---------------------------------------------------------------------------

/** Play the clone forward with the heuristic (both sides) until game end or
 *  the horizon. Mirrors the tournament driver's step loop. */
function rollout(c: GameState, horizonRounds: number): void {
  const endTM = c.timeMarker + horizonRounds;
  const stepCap = 220 * Math.max(1, horizonRounds); // ~50 steps/round observed; generous
  let steps = 0;
  while (!c.isGameOver && c.timeMarker < endTM && steps < stepCap) {
    const sd = c.currentPlayer;
    if (stepOnce(c, sd)) { steps++; continue; }
    const o: Side = sd === 'Rebel' ? 'Empire' : 'Rebel';
    if (stepOnce(c, o)) { steps++; continue; }
    break; // nobody can act — evaluate what we have
  }
}

/** Leaf value in [0,1] from `side`'s perspective. Terminal results dominate;
 *  otherwise boardEval.evaluate plus an INFORMATION term — each still-alive
 *  base candidate is bad for the Empire (the hunt's whole currency), which is
 *  what makes rule-out progress visible inside a bounded horizon. */
function leafValue(c: GameState, side: Side, refWeight = 1): number {
  if (c.winner === side) return 1;
  if (c.winner && c.winner !== side) return 0;
  let v = leafEvaluate(c, side);
  if (!c.rebelBaseRevealed) {
    // Information term as BELIEF MASS, not raw count: ruling out a system a
    // human would actually pick (far, rebel-loyal) is worth more than ruling
    // out one they wouldn't. refWeight is the ROOT decision's mean candidate
    // weight — a fixed scale across all leaves of one search, so the term
    // equals the old per-candidate count under a flat belief and drops by
    // w/refWeight (>1 for likely systems) per cleared candidate otherwise.
    // Normalizing by the LEAF's own mean would cancel the weights entirely.
    const cand = baseCandidates(c);
    const w = beliefWeights(c, cand);
    let sum = 0; for (const sid of cand) sum += w.get(sid) ?? 1;
    v += (side === 'Empire' ? -1 : 1) * 2 * (sum / Math.max(1e-6, refWeight));
    // Narrowed-hunt massing (SWR_NARROW_MASS, #539): with the base down to the
    // narrow plan's few candidates, Empire ground that one activation could
    // land on a candidate counts, belief-weighted, up to what the landing
    // needs. Without it the 2-round leaf saw no value in massing — the plan
    // changed the search's choices but not the ground beside the base.
    if (NARROW_MASS_W > 0 && cand.length > 0 && cand.length <= NARROW_MAX) {
      let mass = 0;
      for (const sid of cand) {
        const { landable, need } = narrowLandable(c, sid);
        mass += ((w.get(sid) ?? 1) / Math.max(1e-6, sum)) * Math.min(landable, need);
      }
      v += (side === 'Empire' ? 1 : -1) * NARROW_MASS_W * mass;
    }
  }
  // Scale-free squash to (0,1): robust to evaluate()'s unbounded range.
  return 0.5 + 0.5 * (v / (Math.abs(v) + 60));
}

// ---------------------------------------------------------------------------
// The decision procedure.
// ---------------------------------------------------------------------------

let searching = false; // re-entrancy guard: rollouts use the plain heuristic

/** A completed search, decoupled from the commit so the search can run on a
 *  DECODED COPY in a web worker while the real G stays on the main thread.
 *  Everything here is plain JSON (postMessage-safe). */
export interface MctsSearchResult {
  chosen: ReturnType<typeof bestCommandAction>[number];
  /** Ready-to-log 'ai-decision' payload; null for the single-candidate
   *  shortcut (which never logged a trace). */
  trace: Record<string, unknown> | null;
}

/** Determinized flat-MC Command decision for `side` (built for the Empire; the
 *  math is side-symmetric). Returns true if it committed an action on G; false
 *  to fall through to the heuristic (not a clean Command decision, or search
 *  found nothing legal). Safe as a setCommandPolicyOverride policy. */
export function mctsCommandStep(G: GameState, side: Side, cfg?: Partial<MctsConfig>): boolean {
  const res = searchMctsCommand(G, side, cfg);
  if (!res) return false;
  return commitMctsCommand(G, side, res);
}

/** Commit a search result on the REAL state. Kept separate so the worker
 *  bridge can post a result across threads and apply it here. Returns false
 *  if the executor rejects it (caller falls back to the heuristic). */
export function commitMctsCommand(G: GameState, side: Side, res: MctsSearchResult): boolean {
  const committed = res.chosen.kind === 'pass'
    ? phases.pass(G, side).ok
    : tryCommandAction(G, side, res.chosen);
  if (committed && res.trace) {
    // Same 'ai-decision' trace the heuristic writes (no new registry kind) —
    // logged after commit, like the heuristic's (we only know the choice
    // stuck once the engine accepts it).
    logEvent(G, { kind: 'ai-decision', side, payload: res.trace });
  }
  return committed;
}

/** PASS RECHECK (#861). The Rebel searches ONE world (it knows its own base),
 *  and the search clone inherits the live game's dice, so every pull of an arm
 *  is the same rollout: n pulls, one sample, a measured SE of exactly 0. Pass
 *  can then "beat" every committed mission on a single unlucky roll. Reseeding
 *  EVERY search (SWR_MCTS_RESEED) cured that but touched every Rebel decision
 *  and cost 5.8 points of win rate over 260 games. This touches one decision
 *  only: the search is about to PASS while a mission can still be revealed.
 *  Then pass and each reveal are replayed with dice that vary by rollout index
 *  (the k-th rollout of every arm shares its dice), and the reveal margin rule
 *  (gap >= max(SWR_MCTS_REVEAL_MARGIN, z x SE)) is applied to those means.
 *  Pass survives only if it still clears the bar. */
const PASS_RECHECK_DEFAULT = 1;
interface PassRecheck {
  pick: ReturnType<typeof bestCommandAction>[number] | null;
  passMean: number; bestMean: number; eff: number; pulls: number;
}
function passRecheck(
  G: GameState, side: Side, world: SystemId, pidBySystem: Map<string, string>,
  passAction: ReturnType<typeof bestCommandAction>[number],
  reveals: ReturnType<typeof bestCommandAction>, conf: MctsConfig, refWeight: number,
): PassRecheck | null {
  if (reveals.length === 0) return null;
  const t0 = Date.now();
  // The best few reveals only (the search's order): about one more search's
  // worth of rollouts in all, yet enough per arm to tell pass from a reveal.
  const rows = [passAction, ...reveals.slice(0, 3)].map((a) => ({ a, n: 0, sum: 0, vals: [] as number[], dead: false }));
  const per = Math.max(4, envInt('SWR_PASS_RECHECK_N', 16));
  let pulls = 0;
  for (let k = 0; k < per; k++) {
    // Whole rounds only, so every arm is judged on the same dice.
    if (Date.now() - t0 > conf.msCap) break;
    for (const x of rows) {
      if (x.dead) continue;
      const c = cloneState(G);
      determinize(c, world, pidBySystem);
      c.rng = { state: (Math.imul((G.rng.state ^ 0x9e3779b9) >>> 0, 2654435761) + Math.imul(k + 1, 0x85ebca6b)) >>> 0 };
      let ok = false;
      searching = true;
      try {
        ok = x.a.kind === 'pass' ? phases.pass(c, side).ok : tryCommandAction(c, side, x.a);
        if (ok) rollout(c, conf.horizonRounds);
      } catch {
        ok = false;
      } finally {
        searching = false;
      }
      if (!ok) { x.dead = true; continue; }
      const lv = leafValue(c, side, refWeight);
      x.n++; x.sum += lv; x.vals.push(lv); pulls++;
    }
  }
  const pass = rows[0];
  const alive = rows.slice(1).filter((x) => !x.dead && x.n > 1);
  if (pass.dead || pass.n < 2 || alive.length === 0) return null;
  alive.sort((x, y) => y.sum / y.n - x.sum / x.n);
  const best = alive[0];
  // The arms share dice by index, so the SE is that of the PAIRED difference.
  const passMean = pass.sum / pass.n, bestMean = best.sum / best.n;
  const n = Math.min(pass.n, best.n);
  const diffs = Array.from({ length: n }, (_, k) => pass.vals[k] - best.vals[k]);
  const dm = diffs.reduce((p, d) => p + d, 0) / n;
  const se = Math.sqrt(diffs.reduce((p, d) => p + (d - dm) ** 2, 0) / (n - 1) / n);
  const eff = Math.max(envInt('SWR_MCTS_REVEAL_MARGIN', 15) / 100, envInt('SWR_MCTS_PASS_Z', 300) / 100 * se);
  return { pick: passMean - bestMean < eff ? best.a : null, passMean, bestMean, eff, pulls };
}

/** SEARCH ONLY — no mutation of G beyond none (rollouts run on clones).
 *  Returns null when this isn't a searchable spot / nothing legal. */
export function searchMctsCommand(G: GameState, side: Side, cfg?: Partial<MctsConfig>): MctsSearchResult | null {
  if (searching) return null;
  if (G.isGameOver || G.phase !== 'Command' || G.currentPlayer !== side) return null;
  if (G.pendingChoice || G.pendingMission || G.pendingCombat) return null;
  // Post-reveal switch: a declined search is the heuristic's turn (see above).
  if (postRevealHeuristic && side === 'Empire' && G.rebelBaseRevealed) return null;

  const conf = { ...defaultConfig(), ...cfg };
  const t0 = Date.now();

  // Imitation ranker (candidateRanker.ts): when on, the heuristic's candidates
  // are re-ordered by a model of the recorded human decisions BEFORE the topK
  // cut, so the search spends its pulls on what a winning player would look
  // at. Off by default; see docs/imitation-plan.md.
  let candidates = rankCandidates(G, side, deferIdleLastLeader(G, side, bestCommandAction(G, side))).slice(0, conf.topK);
  if (candidates.length === 0) return null; // heuristic will pass
  // Ranker PRIOR (docs/imitation-plan.md). Re-ordering alone was measured
  // flat end-to-end: topK (12) exceeds the ~6 candidates offered, so every
  // candidate becomes an arm and gets pulled uniformly — order steered
  // nothing, and the search overrode the ranker's #1 pick 69% of the time.
  // A prior has to change WHICH arms get pulls: (a) an optional cut to the
  // ranker's top-N arms, and (b) a PUCT-style term in the selection rule so
  // arms the human would favour are explored first and longer. Null when the
  // ranker is off or does not cover this side (then nothing here applies).
  let priors = rankerPriors(G, side, candidates);
  if (priors && RANKER_TOPK > 0 && candidates.length > RANKER_TOPK) {
    const keep = priors.map((p, i) => [p, i] as const).sort((a, b) => b[0] - a[0]).slice(0, RANKER_TOPK).map((x) => x[1]).sort((a, b) => a - b);
    candidates = keep.map((i) => candidates[i]);
    priors = rankerPriors(G, side, candidates);
  }
  // Nothing to search over — return the only option without burning rollouts.
  if (candidates.length === 1) {
    return { chosen: candidates[0], trace: null };
  }

  // Determinization pool: sampled base worlds (pre-reveal) or reality (post).
  const pidBySystem = new Map<string, string>();
  for (const [pid, p] of Object.entries(G.catalog.probes)) {
    if (p?.systemId) pidBySystem.set(p.systemId, pid);
  }
  let worlds: SystemId[];
  let refWeight = 1; // root mean belief weight — the leaf info term's scale
  if (G.rebelBaseRevealed || side === 'Rebel') {
    // Post-reveal everyone knows the base; the REBEL always does — its search
    // needs no determinization at all (MCTS-Rebel), just reality.
    worlds = [G.rebelBaseSystemId];
    if (side === 'Rebel' && !G.rebelBaseRevealed) {
      // Still normalize the leaf info term (surviving candidates are GOOD for
      // the Rebel) by the same root-mean scale the Empire search uses, so the
      // term's magnitude matches the belief weights computed at each leaf.
      const pool = baseCandidates(G);
      if (pool.length > 0) {
        const rootW = beliefWeights(G, pool);
        let wSum = 0; for (const sid of pool) wSum += rootW.get(sid) ?? 1;
        refWeight = wSum / pool.length;
      }
    }
  } else {
    const pool = baseCandidates(G);
    if (pool.length === 0) worlds = [G.rebelBaseSystemId];
    else {
      // Belief-weighted sample (without replacement): spend rollouts on the
      // worlds a human would actually pick, not uniformly across the map.
      const rootW = beliefWeights(G, pool);
      worlds = sampleWorlds(pool, rootW, Math.max(1, conf.maxDets));
      let wSum = 0; for (const sid of pool) wSum += rootW.get(sid) ?? 1;
      refWeight = pool.length ? wSum / pool.length : 1;
    }
  }

  // UCB1 across root actions; each pull rolls one world (cycled round-robin so
  // every action's mean averages over the same belief distribution).
  // `sumsq` exists only so an arm can report its own measurement error to the
  // pass guard below — a mean with no spread attached cannot say whether it
  // beat the field or beat the dice.
  const arms = candidates.map((a) => ({ a, n: 0, sum: 0, sumsq: 0, dead: false }));
  const dbg = envDebug();
  const dbgOutcomes = new Map<(typeof arms)[number], { win: number; loss: number; cut: number; endTM: number }>();
  const totalBudget = Math.max(arms.length, conf.budget);
  let pulls = 0;
  for (let t = 0; t < totalBudget; t++) {
    if (Date.now() - t0 > conf.msCap) break;
    let arm = null as (typeof arms)[number] | null;
    let bestU = -Infinity;
    for (const x of arms) {
      if (x.dead) continue;
      const prior = priors ? RANKER_PRIOR_W * priors[arms.indexOf(x)] * Math.sqrt(pulls + 1) / (1 + x.n) : 0;
      const u = x.n === 0
        ? Infinity
        : x.sum / x.n + conf.ucbC * Math.sqrt(Math.log(Math.max(2, pulls)) / x.n) + prior;
      if (u > bestU) { bestU = u; arm = x; }
    }
    if (!arm) break;

    const c = cloneState(G);
    // Pair worlds by the ARM's own pull count (common random numbers): every
    // arm's k-th rollout plays the same sampled base, so arm means differ by
    // action quality, not by which worlds the global pull order dealt them.
    determinize(c, worlds[arm.n % worlds.length], pidBySystem);
    // SWR_MCTS_RESEED (#861, default OFF pending a screen). The clone carries
    // the real game's dice state, so every pull of an arm in the SAME world
    // replays byte-identical dice — and the heuristic rollout is deterministic
    // given the dice. The Empire pre-reveal gets variety from its sampled base
    // worlds; the Rebel (worlds = reality, one world) and the Empire post-reveal
    // get NONE: n pulls of an arm are one rollout repeated n times. On #861's
    // board every sabotage / infiltration reveal "lost 9 of 9" and pass won by
    // 0.179 with a measured SE of exactly 0, so the noise floor above (z x SE)
    // saw certainty where there was a single sample, and the Rebel forfeited
    // three assigned missions on turn 1. With the dice varied the same arms
    // lose 2-5 of 6-11 and the search reveals instead.
    //
    // =1 derives the clone's dice from the arm's own pull index, so the k-th
    // rollout of every arm still shares its dice (common random numbers hold)
    // while successive pulls differ. It touches EVERY single-world decision,
    // so it stays off until a tournament screen says which way it moves wins.
    if (envInt('SWR_MCTS_RESEED', 0) === 1) {
      c.rng = { state: (Math.imul((G.rng.state ^ 0x9e3779b9) >>> 0, 2654435761) + Math.imul(arm.n + 1, 0x85ebca6b)) >>> 0 };
    }
    let ok = false;
    searching = true;
    try {
      ok = arm.a.kind === 'pass' ? phases.pass(c, side).ok : tryCommandAction(c, side, arm.a);
      if (ok) rollout(c, conf.horizonRounds);
    } catch {
      ok = false; // a rollout crash kills the arm, never the game
    } finally {
      searching = false;
    }
    if (!ok) { arm.dead = true; continue; }
    const lv = leafValue(c, side, refWeight);
    arm.n++;
    arm.sum += lv;
    arm.sumsq += lv * lv;
    pulls++;
    if (dbg) {
      const d = (dbgOutcomes.get(arm) ?? { win: 0, loss: 0, cut: 0, endTM: 0 });
      if (c.winner === side) d.win++; else if (c.winner) d.loss++; else d.cut++;
      d.endTM += c.timeMarker;
      dbgOutcomes.set(arm, d);
    }
  }

  if (dbg) {
    const rows = arms.filter((x) => x.n > 0).map((x) => {
      const d = dbgOutcomes.get(x) ?? { win: 0, loss: 0, cut: 0, endTM: 0 };
      const a = x.a as { kind: string; missionId?: string; leaderId?: string; targetSystemId?: string; score: number };
      return {
        action: a.kind + (a.missionId ? `:${a.missionId}` : '') + (a.leaderId ? `:${a.leaderId}` : '') + (a.targetSystemId ? `@${a.targetSystemId}` : ''),
        score: Math.round(a.score * 10) / 10,
        n: x.n, mean: Math.round((x.sum / x.n) * 1000) / 1000,
        win: d.win, loss: d.loss, cut: d.cut,
        avgEndTM: Math.round((d.endTM / Math.max(1, x.n)) * 10) / 10,
      };
    }).sort((p, q) => q.mean - p.mean);
    // eslint-disable-next-line no-console
    console.log('[mcts-debug] tm=%d decision arms:', G.timeMarker);
    // eslint-disable-next-line no-console
    for (const r of rows) console.log('  ', JSON.stringify(r));
  }

  const alive = arms.filter((x) => !x.dead && x.n > 0);
  if (alive.length === 0) return null; // heuristic takes over
  // Final pick. Arm means tie at the median after ~4 pulls each (gap 0.000,
  // p75 0.01), so argmax-mean is decided by rollout noise. When a ranker prior
  // is present, SWR_RANKER_FINAL lets it break those ties (λ blend) or picks
  // the most-visited arm (standard PUCT). Default: argmax mean, unchanged.
  const priorOf = (x: (typeof arms)[number]): number => (priors ? priors[arms.indexOf(x)] ?? 0 : 0);
  const finalMode = getRankerFinal();
  if (priors && finalMode === 'visits') alive.sort((x, y) => (y.n - x.n) || (y.sum / y.n - x.sum / x.n));
  else if (priors && typeof finalMode === 'number' && finalMode > 0) {
    const lam = finalMode;
    alive.sort((x, y) => (y.sum / y.n + lam * priorOf(y)) - (x.sum / x.n + lam * priorOf(x)));
  } else alive.sort((x, y) => y.sum / y.n - x.sum / x.n);
  let chosen = alive[0].a;
  const sat = saturatedPick(alive);
  if (sat) chosen = sat.a;
  // PASS-MARGIN (#580/#581/#516): with ~5-15 pulls per arm and near-binary
  // rollout outcomes (terminal win 1.0 vs horizon-cut ~0.7-0.8), one lucky
  // rollout swings an arm's mean by more than the whole field's spread —
  // which is how 'pass' kept topping the list against score-40 attacks
  // (reporters watched the Empire pass with fleets next to targets; traces
  // showed pass mc=1.0 over tiny n). Passing forfeits the rest of the
  // Empire's round, so a statistical tie must NOT go to pass: it wins only
  // by beating the best actionable arm by a real margin. When the
  // alternatives are genuinely bad their means sit clearly lower and pass
  // still goes through.
  // Recorded for the trace so a future "why did it pass?" report can be read
  // off the log instead of re-derived by replaying the board.
  let passGuard: { gap: number; se: number; eff: number } | null = null;
  if (chosen.kind === 'pass' && alive.length > 1) {
    const acts = alive.filter((x) => x.a.kind !== 'pass');
    const bestAct = acts[0];
    if (bestAct) {
      const margin = envInt('SWR_MCTS_PASS_MARGIN', 5) / 100;
      const passMean = alive[0].sum / alive[0].n;
      const actMean = bestAct.sum / bestAct.n;
      // REVEAL-MARGIN (#649). Forfeiting a REVEAL is not symmetric with
      // forfeiting an activation: the leaders are ALREADY committed to that
      // mission, so passing spends them for the round and buys nothing — the
      // card just returns to hand. And after the assignment gate (ddaa0af) a
      // reveal candidate only exists because assignment judged the mission
      // worth playing and its targets aren't pointless.
      //
      // Meanwhile the search cannot actually tell these apart. On #649's board
      // the two arms sat at ~0.52-0.58 with almost every rollout horizon-cut,
      // and the pass-vs-reveal gap wandered from -0.025 to +0.063 across seeds
      // on RNG alone. With ~30 pulls per arm near p=0.5 the sampling error on
      // the difference is roughly +/-0.09 — WIDER than the 0.05 base margin, so
      // the guard was calibrated tighter than the measurement it guards, and
      // ~28% of seeds forfeited Vader's whole round to noise.
      //
      // So require a gap that actually clears the noise before throwing a
      // committed mission away. Set SWR_MCTS_REVEAL_MARGIN=5 to collapse this
      // back onto the base margin (the A/B control).
      const revealMargin = envInt('SWR_MCTS_REVEAL_MARGIN', 15) / 100;
      // SOLE REVEAL. A tuned margin only works while it stays wider than the
      // noise it filters, and this one did not: 140 commits of engine changes
      // after the fix above, #649's board no longer wanders around zero — the
      // search now prefers pass by more than the base margin on EVERY seed, and
      // by more than 0.15 on a quarter of them. Chasing that with a bigger
      // constant just buys time until the next drift.
      //
      // When the reveal is the ONLY actionable arm there is nothing to defer
      // to, so no gap justifies passing: the leaders are already committed, so
      // pass spends their round and hands the card back for nothing. That is a
      // structural fact about the position, not a quantity to measure, so it
      // does not belong behind a threshold.
      //
      // Deliberately narrow — it requires a SINGLE actionable arm, so boards
      // with a real choice (#630 has 5, #639 has 6) are untouched and still go
      // through the margin path below. SWR_MCTS_REVEAL_SOLE=0 to A/B it off.
      const soleReveal = acts.length === 1 && bestAct.a.kind === 'reveal'
        && envInt('SWR_MCTS_REVEAL_SOLE', 1) === 1;
      // MEASURED NOISE (#705 and the wider pass-with-plays cluster: #706 #702
      // #695 #629 #617 #600 #581 #580). Both margins above are CONSTANTS
      // standing in for how big the search's sampling error is, and #649's note
      // recorded the hazard in that: "the guard was calibrated tighter than the
      // measurement it guards." Nothing in the code could check that, because
      // an arm carried a mean with no spread attached.
      //
      // Now it can. `stderr` is the standard error of an arm's own mean and
      // `noiseSE` the SE of the pass-vs-best-action difference, recorded on
      // every guarded decision via the trace's `passGuard`. Read them before
      // touching either constant.
      //
      // First reading, on #705's board over 20 seeds (2026-08-11): SE ~0.03-0.04
      // against a pass-vs-action gap of 0.02-0.09, passing on 30% of seeds. That
      // read as a real ~2-SE preference for pass, i.e. a LEAF EVALUATION fault,
      // so no threshold here was changed.
      //
      // RE-MEASURED 2026-08-16 across all ten reporter boards that carry an
      // encoded state (#580 #581 #600 #617 #629 #649 #705 #706 #711 #720), and
      // the leaf-eval reading no longer holds — those commits landed. Paired
      // 16-rollout arm means (scripts/diag-pass-decompose.mjs) now put the best
      // ACTION above pass on seven boards, tie on two, and prefer pass on one
      // (#706, where every action arm rolls out at 0 and keep-playing below is
      // what handles it). End-to-end (scripts/diag-pass-margin.mjs, 12 seeds):
      // nine of ten boards pass 0% of the time, #705 included — it was 30%.
      //
      // What is LEFT is one shape, and it is a measurement problem, not an
      // evaluation one. #580 (Vader + Tagge in the pool, a score-44 reveal on
      // the table) still forfeits on 2/24 seeds, and its own numbers say why:
      //   true gap over 16 paired rollouts  +0.007   — a tie
      //   single-search gap, 24 seeds        0.001 .. 0.088  (median 0.044)
      //   SE of that difference              0.019 .. 0.033  (median 0.027)
      // A 64-pull search cannot resolve this board at all; it just draws a
      // number from a distribution straddling the 0.05 constant. Worse, WHICH
      // side of the guard it lands on is decided by which arm happens to top the
      // means: when a reveal does, #649's 0.15 margin (~5 SE) rescues gaps up to
      // 0.088; when an activation does, the 0.05 margin (~1.9 SE) lets 0.054 and
      // 0.071 through. Same board, same tie, opposite answer.
      //
      // So the activation margin gets the noise robustness #649 already gave
      // reveals — not as a bigger constant (the next drift just walks past it)
      // but as a floor that scales with the search's OWN measured error, via the
      // SWR_MCTS_PASS_Z hook that was built and instrumented for exactly this
      // and shipped off pending evidence. z=3 is a DECISION-THEORETIC bar, not a
      // statistical one: a wrong pass forfeits the whole round and is what ~20
      // reports are about, while a wrong action costs one slightly-off move, so
      // ties must not go to pass. It clears every noise-driven pass measured on
      // #580 (3 x 0.025 = 0.075 > 0.071) and leaves genuine preferences alone —
      // #706's 0.62 gap against SE ~0.1 is 6 SE and still passes freely.
      //
      // SWR_MCTS_PASS_Z=0 restores the old constants-only behaviour (the A/B
      // control). Read the trace's `passGuard {gap, se, eff}` before touching
      // any of this — every guarded decision records all three.
      const stderr = (x: { n: number; sum: number; sumsq: number }): number => {
        if (x.n < 1) return 0;
        const m = x.sum / x.n;
        // n<2 has no sample variance; fall back to the Bernoulli bound, an
        // over-estimate for the horizon-cut values that cluster tightly.
        if (x.n < 2) return Math.sqrt(Math.max(0, m * (1 - m)));
        const v = Math.max(0, (x.sumsq - x.n * m * m) / (x.n - 1));
        return Math.sqrt(v / x.n);
      };
      // SE of the difference of two means. Common random numbers pair the arms'
      // rollouts, so treating them as independent OVER-states this slightly.
      const noiseSE = Math.hypot(stderr(alive[0]), stderr(bestAct));
      const z = envInt('SWR_MCTS_PASS_Z', 300) / 100;
      const baseMargin = bestAct.a.kind === 'reveal' ? Math.max(margin, revealMargin) : margin;
      const effMargin = soleReveal ? Infinity : Math.max(baseMargin, z * noiseSE);
      passGuard = { gap: passMean - actMean, se: noiseSE, eff: effMargin };
      if (passMean - actMean < effMargin) {
        chosen = bestAct.a;
        mctsStats.passRescues++;
        if (passMean - actMean >= margin) mctsStats.revealRescues++;
        if (passMean - actMean >= baseMargin) mctsStats.noiseRescues++;
      } else if (
        envInt('SWR_MCTS_KEEP_PLAYING', 1) === 1
        && acts.every((x) => x.sum / x.n <= envInt('SWR_MCTS_LOST_FLOOR', 1) / 100)
      ) {
        // KEEP-PLAYING (#630). The margin rule above assumes the means carry
        // information. In a position the search rates as LOST they carry none:
        // every action arm rolls out at exactly 0 while pass picks up a couple
        // of stray wins purely because ending the round early lands the rollout
        // in a different part of the tree. #630's own trace is pass 2/17 = 0.118
        // against five action arms at 0/9..0/10 = 0.000 — a gap of 0.118 that
        // sails past the 0.05 margin on no evidence at all.
        //
        // With no gradient there is nothing to defer TO, and passing makes the
        // AI visibly down tools with legal moves on the table (the reporter:
        // "the empire gave up on turn 6 and passed after one action despite
        // having several leaders and missions"). So when NO action arm ever won
        // a rollout, fall back to the heuristic's own ranking, which is the only
        // signal left. Deliberately narrow: one action arm above the floor and
        // the search has a real preference again, so this stops firing.
        //
        // Picked by heuristic SCORE rather than by arm order: with every mean
        // tied at 0 the sort above is arbitrary among them.
        chosen = acts.reduce((best, x) => (x.a.score > best.a.score ? x : best), bestAct).a;
        mctsStats.keepPlaying++;
      }
    }
  }

  // PASS RECHECK (#861). See SWR_PASS_RECHECK above passRecheck().
  let recheck: PassRecheck | null = null;
  if (chosen.kind === 'pass' && side === 'Rebel' && worlds.length === 1 && envInt('SWR_PASS_RECHECK', PASS_RECHECK_DEFAULT) === 1) {
    recheck = passRecheck(G, side, worlds[0], pidBySystem, chosen,
      alive.map((x) => x.a).filter((x) => x.kind === 'reveal'), conf, refWeight);
    if (recheck?.pick) {
      chosen = recheck.pick;
      mctsStats.recheckRescues++;
    }
  }

  mctsStats.decisions++;
  mctsStats.pulls += pulls;
  mctsStats.ms += Date.now() - t0;
  if (chosen !== candidates[0]) mctsStats.disagreements++;

  // Trace payload with policy:'mcts' + search stats — John's first ?mcts=1
  // playtest could only be attributed by the ABSENCE of traces, which is
  // exactly the forensics the trace exists to avoid.
  const r2 = (x: number) => Math.round(x * 100) / 100;
  const r3 = (x: number) => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : null);
  const brief = (a: (typeof candidates)[number]): Record<string, unknown> => {
    const arm = arms.find((x) => x.a === a);
    const mean = arm && arm.n > 0 ? r2(arm.sum / arm.n) : null;
    return a.kind === 'reveal'
      ? { kind: a.kind, missionId: a.missionId, target: a.targetSystemId, score: r2(a.score), mc: mean }
      : a.kind === 'activate'
        ? { kind: a.kind, leaderId: a.leaderId, target: a.targetSystemId, score: r2(a.score), mc: mean }
        : { kind: a.kind, score: r2(a.score), mc: mean };
  };
  return {
    chosen,
    trace: {
      policy: 'mcts',
      chose: brief(chosen),
      alts: alive.filter((x) => x.a !== chosen).slice(0, 5).map((x) => brief(x.a)),
      search: {
        pulls, worlds: worlds.length, ms: Date.now() - t0, heuristicRank: candidates.indexOf(chosen),
        ...(priors ? { rankerPrior: r3(priors[candidates.indexOf(chosen)] ?? 0), rankerTop: priors.indexOf(Math.max(...priors)) === candidates.indexOf(chosen) } : {}),
        ...(passGuard ? { passGuard: { gap: r3(passGuard.gap), se: r3(passGuard.se), eff: r3(passGuard.eff) } } : {}),
        ...(sat ? { saturated: true } : {}),
        ...(recheck ? { passRecheck: { pass: r3(recheck.passMean), best: r3(recheck.bestMean), eff: r3(recheck.eff), pulls: recheck.pulls, kept: !recheck.pick } } : {}),
      },
    },
  };
}
