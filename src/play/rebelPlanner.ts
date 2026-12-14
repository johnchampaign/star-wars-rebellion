// Rebel offensive planner (#867) — mass on a weak Imperial position, then hit it.
//
// WHY THIS EXISTS
// The reporter (playing Empire) asked for a Rebel that "searches out a weak spot
// and crushes it with Mon Cal and more in round 4". The archive says the gap is
// real and is about MASSING, not willingness:
//
//                      attacks/game  units/attack  att:def strength  2+ origins  <0.8x (won)
//   human Rebel           5.2          median 5–6     median 1.6–1.8    20–25%     23% (29–35%)
//   AI Rebel (recent)     1.9          median 4       median 1.0        11%        44% (18%)
//
// (964 human-Rebel and 1010 AI-Rebel archived games; pre-reveal attacks away
// from the base, read against the turn-start snapshot. The human faces the AI
// Empire and the AI faces humans, so the win rates are confounded; the force
// shape is not.) Humans' attacks peak in rounds 4–7 and 40% go in at 2x or more,
// winning 84–86%. The AI's Command scorer only ever looks one activation ahead
// — "is there a winnable fight next door right now" — so its units stay spread
// and it attacks with whatever happens to be adjacent.
//
// WHAT THIS IS
// `deriveRebelStrikePlan` is a PURE function of the public board, recomputed
// every decision (no serialized plan, so the codec and seeded A/Bs are
// untouched — the same discipline as empirePlanner.ts). It picks ONE target:
// the most valuable Imperial-held system the Rebel can hit at `STRIKE_RATIO`
// or better, either now (STRIKE) or after one staging activation (STAGE).
//   - STRIKE: the force the executor would deliver into the target this
//     activation already clears it → bonus on activating the target.
//   - STAGE: an empty system next to the target would gather enough extra force
//     (units the strike could not reach directly) → bonus on activating that
//     staging system. Its leader returns to the pool at Refresh, so the stack
//     can strike next round together with everything else adjacent.
// The bonuses only ADD to an activation's score; they never zero or penalise
// another option, and the rout guard and no-op guard in bestCommandAction still
// sink a hopeless or empty activation afterwards.
//
// HARD CONSTRAINTS
//   - Base hidden only. Once the base is revealed (or exposed and threatened)
//     the Rebel's job is defence, and the existing gradient owns it.
//   - Neither a strike nor a staging move ever draws on the base system or the
//     Rebel Base space, and neither targets nor stages next to the base. The
//     first A/B let strikes use the base fleet: base captures rose 15 -> 24/60.
//   - No Coruscant and no Death Star targets: neither is a "weak spot".
//
// Env-gated: SWR_REBEL_PLANNER=1 enables (default OFF until A/B'd).

import type { GameState, SystemId } from '../engine/types';

export type RebelPlanMode = 'STRIKE' | 'STAGE';

export interface RebelStrikePlan {
  mode: RebelPlanMode;
  targetSystemId: SystemId;
  /** Where to gather in STAGE mode (adjacent to the target, no Imperial units). */
  stagingSystemId?: SystemId;
  /** Imperial strength at the target (attack dice + health, structures included). */
  defense: number;
  /** Rebel strength deliverable into the target this activation (incl. units already there). */
  strikeForce: number;
  /** STAGE: strikeForce plus what the staging activation would add. */
  projectedForce: number;
  value: number;
}

export const REBEL_PLANNER: boolean = (() => {
  try {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env?.SWR_REBEL_PLANNER === '1') return true;
    if (proc?.env?.SWR_REBEL_PLANNER === '0') return false;
  } catch { /* browser: no process */ }
  return false;
})();

function envNum(name: string, dflt: number): number {
  try {
    const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
    if (v !== undefined && v !== '' && Number.isFinite(Number(v))) return Number(v);
  } catch { /* browser */ }
  return dflt;
}

/** Strike only at this many times the defender's strength or better. Humans'
 *  attacks at 1.2–2x won ~60%, at 2x+ ~85%; 1.5x for a strike now, and the
 *  staging projection must reach STAGE_RATIO because the Empire sees the stack
 *  gather and can reinforce before the strike lands. */
const STRIKE_RATIO = envNum('SWR_REBEL_PLANNER_RATIO', 1.5);
const STAGE_RATIO = envNum('SWR_REBEL_PLANNER_STAGE_RATIO', 2.0);
const STRIKE_BONUS = envNum('SWR_REBEL_PLANNER_STRIKE', 16);
const STAGE_BONUS = envNum('SWR_REBEL_PLANNER_STAGE', 10);

export interface PlannerDeps {
  /** Units the activation executor would move into `sid` (plannedMoveOrders). */
  planned: (sid: SystemId) => Array<{ fromSystemId: SystemId; units: Array<{ typeId: string }> }>;
  /** Hop distance from the hidden base, or Infinity. */
  distFromBase: (sid: SystemId) => number;
  /** Held Rebel objectives the target would advance (count of matching cards). */
  objectiveMatches: (sid: SystemId) => number;
}

function strength(G: GameState, u: { typeId: string }): number {
  const t = G.catalog.unitTypes[u.typeId];
  if (!t) return 0;
  return (t.attack.red ?? 0) + (t.attack.black ?? 0) + (t.attack.green ?? 0) + (t.health?.value ?? 0);
}
const isGround = (G: GameState, u: { typeId: string }) => G.catalog.unitTypes[u.typeId]?.theater === 'ground';

export function deriveRebelStrikePlan(G: GameState, deps: PlannerDeps): RebelStrikePlan | null {
  if (G.rebelBaseRevealed || !G.rebelBaseSystemId) return null;
  const base = G.rebelBaseSystemId;
  let best: RebelStrikePlan | null = null;
  for (const [sid, ss] of Object.entries(G.map.systems)) {
    if (!ss || ss.destroyed || sid === base || sid === 'rebel-base-space') continue;
    if (G.catalog.systems[sid]?.isCoruscant || sid === 'coruscant') continue;
    const imp = ss.units.filter((u) => u.side === 'Empire');
    if (imp.length === 0) continue;
    if (imp.some((u) => u.typeId === 'death-star' || u.typeId === 'death-star-under-construction')) continue;
    let defense = 0, defGround = 0;
    for (const u of imp) { const s = strength(G, u); defense += s; if (isGround(G, u)) defGround += s; }
    if (defense <= 0) continue;
    // Never pick a fight next to the hidden base: the executor would pull the
    // base garrison into it, and the base falls while its fleet is away.
    if (deps.distFromBase(sid) <= 1) continue;

    // Force the executor would deliver now (plus Rebel units already there).
    let force = 0, forceGround = 0;
    for (const u of ss.units) if (u.side === 'Rebel') { const s = strength(G, u); force += s; if (isGround(G, u)) forceGround += s; }
    const direct = deps.planned(sid);
    const drawsOnBase = direct.some((o) => o.fromSystemId === base || o.fromSystemId === 'rebel-base-space');
    for (const o of direct) for (const u of o.units) { const s = strength(G, u); force += s; if (isGround(G, u)) forceGround += s; }
    const groundOk = (g: number) => defGround === 0 || g >= defGround;

    const def = G.catalog.systems[sid];
    const held = ss.loyalty === 'imperial' || ss.subjugated;
    const value = 6
      + (held ? 2 * (def?.resources?.length ?? 0) : 0)
      + (ss.subjugated ? 4 : 0)
      + (imp.some((u) => u.typeId === 'star-destroyer') ? 3 : 0)
      + 8 * deps.objectiveMatches(sid)
      - 0.3 * defense;

    let plan: RebelStrikePlan | null = null;
    if (!drawsOnBase && force >= STRIKE_RATIO * defense && groundOk(forceGround)) {
      plan = { mode: 'STRIKE', targetSystemId: sid, defense, strikeForce: force, projectedForce: force, value };
    } else if (!drawsOnBase) {
      // One staging activation: gather, next to the target, units the strike
      // cannot reach directly. Units already adjacent join the strike anyway.
      const adj = G.catalog.adjacency[sid] ?? [];
      const adjSet = new Set(adj);
      for (const s of adj) {
        const st = G.map.systems[s];
        if (!st || st.destroyed || s === base || s === 'rebel-base-space') continue;
        if (st.units.some((u) => u.side === 'Empire')) continue;
        if (deps.distFromBase(s) <= 1) continue; // gathering next to the base telegraphs it
        const orders = deps.planned(s);
        if (orders.some((o) => o.fromSystemId === base || o.fromSystemId === 'rebel-base-space')) continue;
        let add = 0, addGround = 0;
        for (const o of orders) {
          if (adjSet.has(o.fromSystemId)) continue; // already counted in the direct strike
          for (const u of o.units) { const x = strength(G, u); add += x; if (isGround(G, u)) addGround += x; }
        }
        if (add <= 0) continue;
        const projected = force + add;
        if (projected >= STAGE_RATIO * defense && groundOk(forceGround + addGround)) {
          if (!plan || projected > plan.projectedForce) {
            plan = { mode: 'STAGE', targetSystemId: sid, stagingSystemId: s, defense, strikeForce: force, projectedForce: projected, value: value - 2 };
          }
        }
      }
    }
    if (!plan) continue;
    if (!best || plan.value > best.value
        || (plan.value === best.value && plan.projectedForce / plan.defense > best.projectedForce / best.defense)) {
      best = plan;
    }
  }
  return best && best.value > 0 ? best : null;
}

/** Score added to activating `sid` under the plan. */
export function rebelPlanBonus(plan: RebelStrikePlan | null, sid: SystemId): number {
  if (!plan) return 0;
  if (plan.mode === 'STRIKE' && sid === plan.targetSystemId) return STRIKE_BONUS;
  if (plan.mode === 'STAGE' && sid === plan.stagingSystemId) return STAGE_BONUS;
  return 0;
}
