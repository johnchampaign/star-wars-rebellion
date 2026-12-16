// Empire strike-fleet plan layer (#539) — the delivery executor.
//
// WHY THIS EXISTS
// The AI Empire finds the Rebel base on schedule but cannot finish: at reveal
// ~9.6 mobile ground is staged within 2 hops of the base, yet only ~5.1 is
// DELIVERED to the assault (consolidation-bench). Capturing the base is a
// multi-turn logistics sequence — co-locate a carrier with each stranded ground
// stack, ferry it inward, mass the ground theater, then dash — and the greedy
// per-action Command scorer has no memory, so consecutive activations never
// compose into one maneuver. Ten scoring nudges were tried and came back inert
// or negative because they lacked a STABLE, DOMINANT aim point that persists
// across turns.
//
// SCOPE: POST-REVEAL ONLY. Firing a dominant aim point BEFORE the base is
// revealed collapses the Empire (measured 60g A/B: win 55%→25%, base-found
// 30→19) because it pulls every leader toward one suspect region and starves the
// hunt — the net-negative "blanket pre-reveal ferry" the diagnosis warned about.
// The delivery failure this fixes (#538: base revealed 3 turns, force never
// composed) is post-reveal, so the planner leaves the hunt scoring untouched and
// only engages once the base is exposed.
//
// WHAT THIS IS
// `derivePlan(G)` is a PURE function recomputed deterministically from public
// state each turn (no serialized plan state → codec/online schema untouched,
// seeded A/Bs stay reproducible). It reports the force requirement and a mode
// (STAGE → READY → STRIKE). `planSystemBonus` turns the plan into a dominant,
// stable bonus the Command scorer adds when activating a system: carrier↔ground
// co-location and an inward gradient toward the base every turn (so ground
// actually reaches the assault), plus a force-gated dash in STRIKE.
//
// HARD CONSTRAINTS (violating these has measurably hurt Empire win rate before):
//   - Never strip the last garrison unit from a subjugated system — the executor
//     (tryCommandAction groundReserve) enforces this; the planner's accounting
//     excludes that reserved ground so it never counts on it.
//   - Never suppress lone-leader scouting moves (#446) — the planner only ADDS
//     positive bonuses; it never zeroes or penalizes a hunting activation.
//   - No under-strength rush: the base-dash bonus fires ONLY in STRIKE (force
//     already sufficient); in STAGE/READY the plan adds nothing on the base
//     itself, leaving the scorer's own readiness gate to decide when to assault.
//
// Env-gated (SWR_EMPIRE_PLANNER=1) for A/B. Off by default → byte-identical to
// the pre-planner scorer.

import type { GameState, SystemId } from '../engine/types';

export type PlanMode = 'STAGE' | 'READY' | 'STRIKE';

export interface StrikeFleetPlan {
  /** Reporting-only labels (STAGE/READY/STRIKE) — the modes NO LONGER gate the
   *  attack. Doctrine correction from John (playtest #1 review): "stage first"
   *  is the wrong attitude — the force grows WHILE moving (build/deploy en
   *  route, merge converging groups), and attacking with an inferior force is
   *  usually worthwhile (Imperial production wins the attrition trade, and a
   *  space-only win denies the Rebel future deploys at the base). The base
   *  bonus below therefore scales with the deliverable WAVE, from the first
   *  real wave up — STRIKE just adds a kicker when the wave is decisive. */
  mode: PlanMode;
  /** The revealed Rebel base — the sink all delivery flows toward. */
  targetSystemId: SystemId;
  /** Ground defenders to clear + margin, in the ground theater. */
  neededGround: number;
  /** Empire free ground deliverable to the base in ONE activation (already at
   *  the base + liftable from base-adjacent co-located carriers). */
  massedGround: number;
  /** Empire mobile SPACE units deliverable in one activation (at the base +
   *  base-adjacent, leader-free). A ships-only wave has real value: winning the
   *  base's space theater blocks Rebel deployment there (doctrine). */
  massedShips: number;
  /** Empire free mobile ground within 2 hops of the base (the staging pool). */
  stagedGround: number;
  /** Hop distance from the base for every reachable system — computed once per
   *  plan so the per-system bonus never re-runs a BFS. Runtime-only (the plan
   *  is derived, never serialized). */
  distFromBase: Map<string, number>;
  /** SWR_NARROW_CONVERGE: the target is the Empire's narrowed guess at a still
   *  HIDDEN base, not the revealed base. Landing there reveals it (or rules it
   *  out), so only a decisive wave earns the target bonus. */
  hidden?: boolean;
}

// ---- enable gate ----
// Two independent switches, OR'd (each guarded so the other runtime is safe):
//   - node harnesses (tournament/bench/fixtures): SWR_EMPIRE_PLANNER=1 env var,
//     exactly as before.
//   - browser (live playtest): visit any URL with ?planner=1 once — it persists
//     to localStorage['swr-empire-planner'] so the flag survives reloads and new
//     games; ?planner=0 clears it. Evaluated once at module load, so mid-game
//     toggles don't half-apply: set the flag, THEN start/reload the game.
// Default (no env, no flag): OFF — production behavior is byte-identical.
// PlayTab shows a visible "EMPIRE PLANNER ON" badge and stamps the flag into
// the archived game record, so playtest logs are attributable when mining.
// SHIPPED DEFAULT-ON in the browser 2026-07-13 (with the MCTS default flip):
// under MCTS the planner benched neutral (81.3% vs 87.5% self-play, captures
// equal — one game of noise), but it's +6pt for the heuristic that ?mcts=0
// opt-outs get, and John's live-validated playtest config had it on. `?planner=0`
// opts out (sticky); node default stays OFF so benches A/B explicitly.
export const PLANNER_ENABLED: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_EMPIRE_PLANNER === '1') return true;
    if (proc?.env?.SWR_EMPIRE_PLANNER === '0') return false;
  } catch { /* browser: no process */ }
  try {
    const g = globalThis as { location?: { search?: string }; localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } };
    const q = g.location?.search ? new URLSearchParams(g.location.search).get('planner') : null;
    if (q === '0') g.localStorage?.setItem('swr-empire-planner-off', '1');
    else if (q === '1') g.localStorage?.removeItem('swr-empire-planner-off');
    if (g.localStorage?.getItem('swr-empire-planner-off') === '1') return false;
    if (typeof g.location !== 'undefined') return true; // browser: default ON
  } catch { /* node without env flag, or storage blocked */ }
  return false; // node without SWR_EMPIRE_PLANNER: benches opt in explicitly
})();

// Occupy-to-clear hunt economy (base-HUNT fix, expert-hunt-spec). Independent
// A/B flag, same resolution as PLANNER_ENABLED (env SWR_HUNT_OCCUPY=1 for node
// harnesses; ?hunt=1 / localStorage['swr-hunt-occupy'] in the browser). Off by
// default → production byte-identical. Shapes the EARLY candidate-clearing
// economy (NOT a late march — see deriveHuntTarget post-mortem): (1) a base
// candidate is only "searched"/ruled-out when the Empire has GROUND or
// loyalty/subjugation there — matching the engine's reveal condition
// (recomputeRebelBaseReveal), so a space-only tap no longer drops the candidate
// and the AI is steered to land ground; (2) occupying a still-LIVE base
// candidate is exempt from the WEAKNESS-3 subjugation cap so the force frontier
// keeps rolling through candidate space until the base is found.
// SHIPPED DEFAULT-ON in the browser 2026-07-13 (same rationale and pattern as
// PLANNER_ENABLED above; `?hunt=0` opts out, node default stays OFF).
export const HUNT_OCCUPY_ENABLED: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_HUNT_OCCUPY === '1') return true;
    if (proc?.env?.SWR_HUNT_OCCUPY === '0') return false;
  } catch { /* browser: no process */ }
  try {
    const g = globalThis as { location?: { search?: string }; localStorage?: { getItem(k: string): string | null; setItem(k: string, v: string): void; removeItem(k: string): void } };
    const q = g.location?.search ? new URLSearchParams(g.location.search).get('hunt') : null;
    if (q === '0') g.localStorage?.setItem('swr-hunt-occupy-off', '1');
    else if (q === '1') g.localStorage?.removeItem('swr-hunt-occupy-off');
    if (g.localStorage?.getItem('swr-hunt-occupy-off') === '1') return false;
    if (typeof g.location !== 'undefined') return true; // browser: default ON
  } catch { /* node without env flag, or storage blocked */ }
  return false; // node without SWR_HUNT_OCCUPY: benches opt in explicitly
})();

/** SWR_NARROW_CONVERGE (#539): run the strike-fleet plan BEFORE the reveal once
 *  the Empire's public candidate list is down to SWR_NARROW_CONVERGE_MAX
 *  (default 2) worlds, aimed at the likeliest one.
 *
 *  Measured 2026-12-15 against the same opponent (the AI Rebel): human Empires
 *  (116 RoE archive games since October) and the AI Empire (60 RoE self-play
 *  games, browser flags) narrow the base at the SAME pace — 3.4 vs 2.5
 *  candidates left at round 7, the true base always among them — and field the
 *  same army (~34 mobile ground by round 8). Then they part ways. With the base
 *  narrowed to two worlds or fewer and still hidden, humans spend 38% of their
 *  activations on a candidate and hold 0.90x the Rebel garrison's ground within
 *  one jump (1.71x within two, 12 transport slots adjacent); the AI spends 12%,
 *  holds 0.24x (0.84x within two, 4 slots) and sits there 2-5 rounds (humans
 *  usually 1) while the Rebel scores. The AI found the base in 65% of games,
 *  humans 99%.
 *
 *  The July pre-reveal march (deriveHuntTarget, post-mortem below) engaged at
 *  ten candidates and starved the hunt of the activations it spends clearing
 *  them; its replays said the clock left too few rounds once candidates
 *  narrowed. The hunt narrows two rounds sooner now, and at two candidates
 *  there is no hunt left to starve.
 *
 *  DEFAULT ON since 2026-12-16 (A/B in docs/ab-levers.md). On the 98 narrowed
 *  boards (49 self-play boards x 2 seeds, 4 rounds forward) the Empire captured
 *  27 vs 23 and the Rebel won 58 vs 67 in the window (paired Rebel wins 8 only
 *  with the lever, 17 only without). Full self-play, 60 paired games, browser
 *  flags: base captured 22/60 vs 15/60, paired Empire wins 13 only with the
 *  lever vs 6 only without, game length unchanged (9.2 rounds).
 *  Tried and REJECTED alongside it: handing the narrowed-hunt Command decisions
 *  from the search to the heuristic (as after a reveal) — captures fell to
 *  12/98 and the base escaped twice as often (16 vs 8).
 *  It acts only through the planner, so node benches still need
 *  SWR_EMPIRE_PLANNER=1; SWR_NARROW_CONVERGE=0 opts out. */
export const NARROW_CONVERGE_ENABLED: boolean = (() => {
  try {
    const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SWR_NARROW_CONVERGE;
    if (v === '1') return true;
    if (v === '0') return false;
  } catch { /* browser: no process */ }
  return true;
})();
const NARROW_CONVERGE_MAX: number = (() => {
  try { const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SWR_NARROW_CONVERGE_MAX; if (v && Number.isFinite(Number(v))) return Number(v); } catch { /* browser */ }
  return 2;
})();

// ---------------------------------------------------------------------------
// Unit helpers (mirror the scorer's classification exactly).
// ---------------------------------------------------------------------------
function isMobileGround(G: GameState, typeId: string): boolean {
  const t = G.catalog.unitTypes[typeId];
  return !!t && t.theater === 'ground' && t.class !== 'structure' && !t.transport.immobile;
}
function carrierCapacity(G: GameState, typeId: string): number {
  const t = G.catalog.unitTypes[typeId];
  return t && !t.transport.immobile ? (t.transport.capacity ?? 0) : 0;
}

function bfs(G: GameState, origin: SystemId, maxHops: number): Map<string, number> {
  const dist = new Map<string, number>([[origin, 0]]);
  let frontier = [origin];
  for (let d = 1; d <= maxHops; d++) {
    const next: string[] = [];
    for (const s of frontier) {
      for (const a of (G.catalog.adjacency[s] ?? [])) {
        if (!dist.has(a)) { dist.set(a, d); next.push(a); }
      }
    }
    frontier = next;
  }
  return dist;
}

/** Empire free mobile ground at a system — total mobile ground minus the one
 *  garrison unit the executor reserves at a still-subjugated system (never
 *  counted on, per the hard constraint). Post-reveal the executor commits every
 *  ground unit, so nothing is reserved. */
function freeGroundAt(G: GameState, sysId: SystemId): number {
  const ss = G.map.systems[sysId];
  if (!ss) return 0;
  let g = 0;
  for (const u of ss.units) if (u.side === 'Empire' && isMobileGround(G, u.typeId)) g++;
  if (!G.rebelBaseRevealed && ss.subjugated && g > 0) g -= 1; // reserved garrison
  return g;
}
function carrierCapacityAt(G: GameState, sysId: SystemId): number {
  const ss = G.map.systems[sysId];
  if (!ss) return 0;
  let c = 0;
  for (const u of ss.units) if (u.side === 'Empire') c += carrierCapacity(G, u.typeId);
  return c;
}
function hasEmpireCarrierAt(G: GameState, sysId: SystemId): boolean {
  return carrierCapacityAt(G, sysId) > 0;
}

// ---------------------------------------------------------------------------
// deriveHuntTarget — ⚠️ UNWIRED (post-mortem below). The PRE-reveal final-mile
// of the hunt (playtest #3, log f1eb6cec): probes narrowed the base to 7
// candidates by t6, John's actual base (ryloth) was the loudest one
// (Rebel-loyal, 6 visible defenders), and a 44-unit army sat TWO hops away
// shuffling between owned systems for the rest of the game. Two mechanisms,
// read straight from the decision traces:
//   1. The scorer's don't-start-losing-battles penalty (-24/-30) REPELS the AI
//      from a defended candidate while it has no adjacent force — and nothing
//      rewarded getting force adjacent.
//   2. The old suspect gradient (+9/+5) lost to stack-consolidation (24-39)
//      every single turn.
// The attempted fix: aim the pull-target march (validated post-reveal) at the
// hunt's top suspect, gated on narrowing (≤10 candidates) + a real signal.
//
// ⚠️ POST-MORTEM (2026-07-11, why it is unwired): the smoke suite + standard
// bench KILLED it —
//   • standard bench: Empire win 52.0→43.3 (−8.7pt), base-found 70→66. The
//     march burns the activations the hunt economy spends CLEARING candidates
//     (stepping on them + subjugating); vs a relocating Rebel the suspect goes
//     stale and the march chases ghosts.
//   • hold-defender smoke: base-found 122→111 (gate FAIL).
//   • hunt-replays from real positions (t4-t6): NEITHER arm finds the base —
//     by the time candidates narrow enough to pick a suspect, the reputation
//     clock leaves too few rounds to march 3+ hops and assault. "Final-mile"
//     is the wrong frame: a real hunt fix must shape the EARLY game (candidate-
//     clearing economy / probe tempo), not add a late march.
// Kept (with huntMarchBonus) as the documented starting point for that future
// effort; the smoke suite's hunt gates + replay cases are the standing judge.
// ---------------------------------------------------------------------------
export interface HuntTarget {
  suspectId: SystemId;
  candidatesLeft: number;
  distFromSuspect: Map<string, number>;
}

const HUNT_NARROW = 10;   // candidates ≤ this → the march may engage
const HUNT_SWEEP = 3;     // candidates ≤ this → march even without a signal
// March weight vs the post-reveal gradient. 0.7 was inert — max +14 at d3 lost
// to stack-consolidation scores (28-38) every turn in the f1eb6cec replay, the
// exact "nudge that doesn't bite" failure mode. 1.2 lets a full 8-pull march
// (a real army moving toward a strong-signal suspect) win: d1 +33.6 / d2 +28.8
// / d3 +24 — while a token 1-2-unit pull (+4-8) still loses to everything, so
// scouting/subjugation keep their turns when no army is in motion.
const HUNT_SCALE = 1.2;

/** SWR_SEARCH_MEMORY (#806, eu46ho playing Rebel: "Imperials seem to be going
 *  back to trying to keep all their forces in one bunch"). The Empire's hunt
 *  built its list of places the base could be from the probe cards in hand and
 *  where its units stood RIGHT NOW — so a world its army had already searched
 *  became a suspect again the moment the army left. In the reporter's game the
 *  34-unit stack walked Yavin → Dathomir → Yavin → Dathomir, searching the same
 *  two remote worlds four times, while the base sat at Ryloth. The engine keeps
 *  the cumulative record (empireSearchedRuledOut — reset when the base moves);
 *  this makes the heuristic hunt read it too (MCTS baseCandidates already did).
 *
 *  ON (John, 2026-10-16). Measured: 30-seed `--realistic --deterministic` pairs
 *  with the browser's planner / hunt-occupy / belief flags on. Dropping searched
 *  worlds from the candidate set lost (12/30 vs 18/30 for the record alone): the
 *  narrowing / hunt gates count that set. The narrower form below (cleared, left
 *  in the count) is FLAT over 60 seeds — 15 vs 18 on seeds 1-30, 20 vs 16 on
 *  31-60, 35/60 vs 34/60 pooled, discordant 10-9. Self-play barely reaches the
 *  revisit (1-4 per 30 games); the real games do: 84 revisits by the AI Empire in
 *  446 archive games vs 0 by human Empires, and with it ON both reporter boards
 *  make the right move (#806 Dantooine; #809 Yavin, the real base, 12/12 seeds).
 *  SWR_SEARCH_MEMORY=0 is the counterfactual. */
export const SEARCH_MEMORY_ENABLED: boolean = (() => {
  try { const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SWR_SEARCH_MEMORY; if (v === '1') return true; if (v === '0') return false; } catch { /* browser */ }
  return true;
})();

/** Systems the Empire has already searched since the base last moved. */
export function empireSearchedSet(G: GameState): Set<string> {
  return SEARCH_MEMORY_ENABLED ? new Set(G.empireSearchedRuledOut ?? []) : new Set();
}

export function deriveHuntTarget(G: GameState): HuntTarget | null {
  if (G.rebelBaseRevealed || !G.rebelBaseSystemId) return null;
  const eliminated = new Set(
    (G.empire.probeHand ?? []).map((pid) => G.catalog.probes[pid]?.systemId).filter((s): s is string => !!s),
  );
  const candidates: string[] = [];
  for (const sid of Object.keys(G.map.systems)) {
    if (sid === 'coruscant' || eliminated.has(sid) || !G.catalog.systems[sid]) continue;
    if (G.map.systems[sid]?.units.some((u) => u.side === 'Empire')) continue;
    candidates.push(sid);
  }
  if (candidates.length === 0 || candidates.length > HUNT_NARROW) return null;
  // Pick past worlds already searched since the base moved (#806), but leave
  // them in the count: HUNT_NARROW / HUNT_SWEEP were tuned on it.
  const searched = empireSearchedSet(G);
  let best: string | null = null, bestScore = -1;
  for (const cid of candidates) {
    const ss = G.map.systems[cid];
    if (!ss || searched.has(cid)) continue;
    let s = 0;
    if (ss.loyalty === 'rebel') s += 12;
    if (ss.units.some((u) => u.side === 'Rebel')) s += 6;
    if (!G.catalog.systems[cid]?.isRemote) s += 2;
    if (s > bestScore || (s === bestScore && best !== null && cid < best)) { bestScore = s; best = cid; }
  }
  if (!best) return null;
  // Signal gate: march only toward a candidate that LOOKS like a base, unless
  // the sweep is nearly finished anyway.
  if (bestScore < 12 && candidates.length > HUNT_SWEEP) return null;
  return { suspectId: best as SystemId, candidatesLeft: candidates.length, distFromSuspect: bfs(G, best as SystemId, 12) };
}

/** Pull-target march bonus toward the hunt suspect (pre-reveal twin of
 *  planSystemBonus part 3, scaled by HUNT_SCALE). Additive only. */
export function huntMarchBonus(G: GameState, hunt: HuntTarget, sysId: SystemId): number {
  if (sysId === hunt.suspectId) return 0; // the candidate's own scoring owns the final step
  const ss = G.map.systems[sysId];
  if (!ss) return 0;
  if ((G.empire.leadersOnBoard[sysId] ?? []).length > 0) return 0;
  const d = hunt.distFromSuspect.get(sysId) ?? 99;
  if (d < 1 || d > 90) return 0;
  let pull = 0;
  for (const n of (G.catalog.adjacency[sysId] ?? [])) {
    if ((G.empire.leadersOnBoard[n] ?? []).length > 0) continue;
    if ((hunt.distFromSuspect.get(n) ?? 99) <= d) continue;
    pull += Math.min(freeGroundAt(G, n), carrierCapacityAt(G, n));
  }
  if (pull <= 0) return 0;
  const w = (MARCH_W[d] ?? MARCH_W_FAR) * HUNT_SCALE;
  return Math.min(pull, MARCH_PULL_CAP) * w;
}

// ---------------------------------------------------------------------------
// derivePlan — the pure planner. Empire perspective. null = no plan this turn
// (base not revealed, or no base id).
// ---------------------------------------------------------------------------
export function derivePlan(G: GameState): StrikeFleetPlan | null {
  if (!G.rebelBaseRevealed || !G.rebelBaseSystemId) return null;
  const target = G.rebelBaseSystemId as SystemId;

  // Force requirement: real Rebel ground + structures at the base + a margin so
  // we win the ground fight (matches the scorer's own assault gate). Structures
  // must be destroyed to take the system even though they don't attack.
  let rebelGround = 0;
  for (const u of G.map.systems[target]?.units ?? []) {
    const t = G.catalog.unitTypes[u.typeId];
    if (u.side === 'Rebel' && t?.theater === 'ground') rebelGround++;
  }
  return planToward(G, target, rebelGround + 2, false);
}

/** SWR_NARROW_CONVERGE: the plan toward a narrowed, still-hidden base. Reads
 *  only what the Empire knows — `liveCandidates` is its own candidate list, and
 *  the defence is the public Rebel Base space plus Rebel ground on the
 *  candidate (never G.rebelBaseSystemId). */
export function deriveNarrowPlan(G: GameState, liveCandidates: SystemId[]): StrikeFleetPlan | null {
  if (!NARROW_CONVERGE_ENABLED || G.rebelBaseRevealed) return null;
  if (liveCandidates.length === 0 || liveCandidates.length > NARROW_CONVERGE_MAX) return null;
  const rebelGroundAt = (sid: SystemId): number => {
    let n = 0;
    for (const u of [...(G.map.rebelBaseSpace?.units ?? []), ...(G.map.systems[sid]?.units ?? [])]) {
      if (u.side === 'Rebel' && G.catalog.unitTypes[u.typeId]?.theater === 'ground') n++;
    }
    return n;
  };
  // Likeliest first (the scorer's own suspect signal: Rebel loyalty, visible
  // Rebel units), then the one the Empire's free ground is closest to, then id
  // so the choice is stable from one decision to the next.
  let best: SystemId | null = null; let bestKey: [number, number] | null = null;
  for (const cid of liveCandidates) {
    const ss = G.map.systems[cid];
    if (!ss) continue;
    const suspicion = (ss.loyalty === 'rebel' ? 12 : 0) + (ss.units.some((u) => u.side === 'Rebel') ? 6 : 0);
    const dist = bfs(G, cid, 3);
    let near = 0;
    for (const [sid, d] of dist) near += freeGroundAt(G, sid as SystemId) / (1 + d);
    const key: [number, number] = [suspicion, near];
    if (!bestKey || key[0] > bestKey[0] || (key[0] === bestKey[0] && (key[1] > bestKey[1] || (key[1] === bestKey[1] && best !== null && cid < best)))) {
      best = cid; bestKey = key;
    }
  }
  if (!best) return null;
  return planToward(G, best, rebelGroundAt(best) + 2, true);
}

/** SWR_NARROW_MASS (#539 follow-up): the leaf-eval input. For a narrowed,
 *  still-hidden candidate, the Empire ground ONE activation could land there —
 *  per neighbouring system, its free mobile ground up to the capacity of the
 *  Empire carriers alongside — and what a landing needs (the public Rebel
 *  ground it would face, Rebel Base space included, + 2, the narrow plan's own
 *  bar). Public information only. The search's leaf credits landable force up
 *  to the need, so massing next to the guess is visible within its horizon. */
export function narrowLandable(G: GameState, sid: SystemId): { landable: number; need: number } {
  let need = 2;
  for (const u of [...(G.map.rebelBaseSpace?.units ?? []), ...(G.map.systems[sid]?.units ?? [])]) {
    if (u.side === 'Rebel' && G.catalog.unitTypes[u.typeId]?.theater === 'ground') need++;
  }
  let landable = 0;
  for (const a of (G.catalog.adjacency[sid] ?? [])) {
    if (G.map.systems[a as SystemId]?.destroyed) continue;
    landable += Math.min(freeGroundAt(G, a as SystemId), carrierCapacityAt(G, a as SystemId));
  }
  return { landable, need };
}
export const NARROW_MAX: number = NARROW_CONVERGE_MAX;

function planToward(G: GameState, target: SystemId, neededGround: number, hidden: boolean): StrikeFleetPlan {

  // Ground already at the base, plus what a co-located carrier on a base-adjacent
  // system can lift in one activation → the one-activation deliverable force.
  // Ships counted separately: space units self-move, and a ships-only wave that
  // wins the base's space theater blocks Rebel deployment there (doctrine).
  const groundAtBase = freeGroundAt(G, target);
  const shipsAt = (sid: SystemId): number => {
    let s = 0;
    for (const u of G.map.systems[sid]?.units ?? []) {
      if (u.side !== 'Empire') continue;
      const t = G.catalog.unitTypes[u.typeId];
      if (t && t.theater === 'space' && !t.transport.immobile) s++;
    }
    return s;
  };
  let liftableAdjacent = 0;
  let massedShips = shipsAt(target);
  for (const n of (G.catalog.adjacency[target] ?? [])) {
    // A leader on the neighbor blocks pulling its units into the base.
    if ((G.empire.leadersOnBoard[n] ?? []).length > 0) continue;
    liftableAdjacent += Math.min(freeGroundAt(G, n), carrierCapacityAt(G, n));
    massedShips += shipsAt(n);
  }
  const massedGround = groundAtBase + liftableAdjacent;

  // Map-wide distance from the base (one BFS per plan; the march gradient needs
  // it for every system, not just the 2-hop ring).
  const distFromBase = bfs(G, target, 12);

  // Staging pool: free ground within 2 hops of the base.
  let stagedGround = 0;
  for (const sid of Object.keys(G.map.systems)) {
    if (sid === target) continue;
    if ((distFromBase.get(sid) ?? 99) <= 2) stagedGround += freeGroundAt(G, sid);
  }
  stagedGround += groundAtBase;

  let mode: PlanMode;
  if (massedGround >= neededGround) mode = 'STRIKE';      // dash: deliverable force wins the ground fight
  else if (stagedGround >= neededGround) mode = 'READY';  // force is near — co-locate + mass it inward
  else mode = 'STAGE';                                    // consolidate more force toward the base

  return { mode, targetSystemId: target, neededGround, massedGround, massedShips, stagedGround, distFromBase, hidden };
}

// ---------------------------------------------------------------------------
// planSystemBonus — the dominant, stable bonus the Command scorer ADDS for
// activating `sysId`. Only positive (never suppresses a hunting move). Returns 0
// when the planner is disabled or plan is null (caller also guards).
// ---------------------------------------------------------------------------

// Dominant over the pre-planner staging/converge bonuses (+18 stage, +10/+5
// gradient) so the SAME sink wins the activation turn after turn — that
// stability is the point (a fixed aim composes into multi-turn logistics where a
// thrashing per-turn nudge can't). Deliberately NOT larger than the scorer's own
// base-converge readiness gate on the base system, which still governs the
// assault trigger.
const B_COLOCATE = 30;      // co-locate a carrier with a stranded free-ground stack near the base
// Attack-wave floor: the minimum deliverable ground that counts as a real wave.
// Below this (and without a fleet) the planner adds nothing on the base — a
// near-empty activation is the measured leader-gift failure (68% of leader-only
// base invasions in lost games), not doctrine aggression.
const WAVE_FLOOR_GROUND = 3;
const RAID_FLOOR_SHIPS = 4;
// March-pull gradient weight by the pull-target's distance from the base. The
// bonus is weight × liftable force pulled inward (capped), so marching a real
// strike stack dominates subjugation/mission scores (~12-29 post-reveal) while
// a token 1-unit shuffle doesn't. Map-wide on purpose: John's live playtest
// (mon-calamari, t3 reveal) had 16 ground + 6 carriers co-located THREE hops
// out and the old ≤3-hop, holds-units-only gradient never out-scored a
// subjugation — the army sat still for the whole 2-turn reveal window.
const MARCH_W: Record<number, number> = { 1: 3.5, 2: 3.0, 3: 2.5, 4: 2.0, 5: 1.5 };
const MARCH_W_FAR = 1.0;    // 6+ hops — still marches, just softer
const MARCH_PULL_CAP = 8;   // force units of pull that count toward the bonus

export function planSystemBonus(G: GameState, plan: StrikeFleetPlan, sysId: SystemId): number {
  const { mode, targetSystemId, distFromBase } = plan;
  const ss = G.map.systems[sysId];
  if (!ss) return 0;

  // A leader already here can't pull units out (activating moves nothing), so
  // never reward parking a second leader on a feeder/co-location system.
  const leaderHere = (G.empire.leadersOnBoard[sysId] ?? []).length > 0;

  // 1) The base itself — attack-wave bonus, scaled by what's DELIVERABLE now.
  //    Doctrine (John, playtest #1 review): don't wait to be "ready". The
  //    Empire out-produces the Rebels, so throwing a real-but-inferior wave at
  //    the base is usually worthwhile (attrition trade + every wave the march
  //    keeps feeding), and a ships-only wave that wins the space theater blocks
  //    Rebel deployment at the base. So:
  //      - deliverable ground ≥ WAVE_FLOOR: assault wave — bonus grows with the
  //        wave's ground + ships; STRIKE (decisive force) adds a kicker.
  //      - else deliverable ships ≥ RAID_FLOOR: space-denial raid — smaller
  //        bonus; the scorer's own no-ground penalty (−12) stays as the
  //        counterweight, so raids fire only with a real fleet.
  //      - else 0: never reward a near-empty activation (the leader-gift trap).
  if (sysId === targetSystemId) {
    const g = plan.massedGround, s = plan.massedShips;
    // Hidden target: a landing reveals the base, and a weak one just tells the
    // Rebel to run (escapes were 45% of AI reveals vs 35% for humans). Only a
    // wave that already beats the visible garrison earns the target bonus, and
    // a ships-only raid searches nothing.
    if (plan.hidden) return mode === 'STRIKE' ? 8 + 2 * Math.min(g, 8) + Math.min(s, 6) + 8 : 0;
    if (g >= WAVE_FLOOR_GROUND) {
      return 8 + 2 * Math.min(g, 8) + Math.min(s, 6) + (mode === 'STRIKE' ? 8 : 0);
    }
    if (s >= RAID_FLOOR_SHIPS) return 4 + 1.5 * Math.min(s, 8);
    return 0;
  }

  const dBase = distFromBase.get(sysId) ?? 99;
  if (leaderHere || dBase < 1 || dBase > 90) return 0;

  // 2) Carrier↔ground co-location: a base-adjacent-ish system holding stranded
  //    free ground with NO local carrier but a carrier one hop away — activating
  //    it pulls the carrier in so next turn the ground ferries to the base.
  //    ≤2 hops only, so we never ferry lift away from the hunt elsewhere.
  if (dBase <= 2) {
    const stranded = freeGroundAt(G, sysId);
    if (stranded > 0 && !hasEmpireCarrierAt(G, sysId)) {
      const carrierAdjacent = (G.catalog.adjacency[sysId] ?? []).some((a) => hasEmpireCarrierAt(G, a));
      if (carrierAdjacent) return B_COLOCATE + Math.min(stranded, 4);
    }
  }

  // 3) March-pull gradient — reward activating the PULL-TARGET: the (usually
  //    empty) system one hop closer to the base than a strike stack. RAW moves
  //    units INTO the activated system from its neighbors, so this — not
  //    "activate where the units are" (the old, wrong formulation, which can't
  //    move a stack at all) — is the actual marching move. Pull counts only
  //    force that would move INWARD (neighbor strictly farther from the base),
  //    only from leader-free neighbors (RAW: leaders pin their system's units),
  //    and only ground a co-located carrier can actually lift (RAW: ground
  //    crosses space inside a carrier from its own system).
  let pull = 0;
  for (const n of (G.catalog.adjacency[sysId] ?? [])) {
    if ((G.empire.leadersOnBoard[n] ?? []).length > 0) continue;
    if ((distFromBase.get(n) ?? 99) <= dBase) continue; // lateral/inner — not an inward march
    pull += Math.min(freeGroundAt(G, n), carrierCapacityAt(G, n));
  }
  if (pull > 0) {
    const w = MARCH_W[dBase] ?? MARCH_W_FAR;
    return Math.min(pull, MARCH_PULL_CAP) * w;
  }
  return 0;
}

// ---------------------------------------------------------------------------
// deployProximityScore — the BUILD-phase lever. Once the base is revealed, the
// doctrine deploys the strongest GROUND (ATAT) and CAPITAL ships (SD/SSD — they
// win the space fight AND carry ground) ADJACENT to the base so they join the
// assault this round, and only where there's transport to carry ground in. The
// AI's default deploy placement is transport-aware but base-blind; this adds the
// base pull. Returns a bonus the DeployUnitPick handler adds to its per-system
// score. 0 when disabled, base hidden, or the system isn't near the base.
// ---------------------------------------------------------------------------
function spareCapacityAt(G: GameState, sysId: SystemId): number {
  const ss = sysId === 'rebel-base-space' ? undefined : G.map.systems[sysId];
  if (!ss) return 0;
  let capacity = 0, needs = 0;
  for (const u of ss.units) {
    if (u.side !== 'Empire') continue;
    const t = G.catalog.unitTypes[u.typeId];
    if (!t) continue;
    if (t.transport.capacity > 0) capacity += t.transport.capacity;
    else if ((t.theater === 'ground' && t.class !== 'structure') || t.transport.restriction) needs++;
  }
  return capacity - needs;
}

export function deployProximityScore(G: GameState, sysId: SystemId, typeId: string, narrowTarget?: SystemId | null): number {
  if (!PLANNER_ENABLED) return 0;
  // Revealed base, or (SWR_NARROW_CONVERGE) the narrowed guess at a hidden one
  // — the caller passes the plan's target, never the true hidden location.
  const aim = G.rebelBaseRevealed ? G.rebelBaseSystemId : (narrowTarget ?? null);
  if (!aim) return 0;
  const t = G.catalog.unitTypes[typeId];
  if (!t) return 0;
  const dBase = bfs(G, aim as SystemId, 3).get(sysId);
  if (dBase == null || dBase < 1 || dBase > 3) return 0; // base ring out to 3 hops
  // Build-en-route (doctrine): the attack force GROWS as it marches — new units
  // deploy into the column's path, not just the final ring. d3 is one build
  // cycle out: a unit deployed there joins the second wave.
  const prox = dBase === 1 ? 1 : dBase === 2 ? 0.4 : 0.2;
  const strength = (t.attack.red ?? 0) + (t.attack.black ?? 0) + (t.attack.green ?? 0) + (t.health?.value ?? 0);

  // Capital / transport-provider (SD, SSD, Death Star, carrier): always wants to
  // be adjacent — it wins space (denying Rebel deploys) and ferries ground in.
  if (!t.transport.immobile && t.transport.capacity > 0) {
    return prox * (12 + strength);
  }
  // Ground (ATAT strongest): adjacent to the base is ideal, BUT only if there's
  // transport capacity here to actually carry it into the assault — deploying a
  // strong ground unit where nothing can lift it just strands it (doctrine).
  if (t.theater === 'ground' && t.class !== 'structure' && !t.transport.immobile) {
    if (spareCapacityAt(G, sysId) <= 0) return 0;
    return prox * (8 + strength);
  }
  return 0; // fighters etc. — no special base pull (they can't take the ground)
}
