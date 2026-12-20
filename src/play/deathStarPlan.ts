// The Death Star strike plan (#539, SWR_DS_STRIKE) — a committed multi-round
// plan: march the station to where the base can still be, then fire.
//
// WHY. Superlaser Online resolves in the Death Star's own system, cannot be
// opposed, and destroys the system; if the Rebel base is there the Empire wins,
// hidden base or not (RR "Destroyed Systems", mechanics.recomputeGameEnd).
// Measured 2026-12-19 on RoE games against the same AI Rebel: both human
// Empires and the AI have a completed station by round 4 in ~97% of games, but
// at the moment the base is narrowed to two worlds the humans' station is
// within two jumps of it in 19 of 49 games and the AI's in 2 of 52 — while the
// AI is HOLDING Superlaser Online in 29 of those 52. 18 of 106 human captures
// ended on the superlaser or Single Reactor Ignition, none of the AI's 22.
//
// The station moves one jump a round (its own activation leaves a leader on
// it), so no two-round search ever credits the first steps. This is the plan
// layer that does: pure, recomputed from the board every decision, and built
// so consecutive decisions agree.
//
// Public information only: callers pass the Empire's own candidate list. Never
// reads G.rebelBaseSystemId while the base is hidden.

import type { GameState, SystemId } from '../engine/types';

function envNum(name: string, dflt: number): number {
  try {
    const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
    if (v != null && v !== '' && Number.isFinite(Number(v))) return Number(v);
  } catch { /* browser: no process */ }
  return dflt;
}

/** 0 = off; 1 = the plan is committed (search follows it); 2 = scored only. */
export const DS_STRIKE: number = envNum('SWR_DS_STRIKE', 0);
/** Fire only once this few worlds are left (a miss burns a card and a world). */
export const DS_STRIKE_FIRE_MAX: number = envNum('SWR_DS_STRIKE_FIRE_MAX', 4);

export const DS_STRIKE_CARDS = ['superlaser-online', 'single-reactor-ignition'] as const;

export interface DeathStarPlan {
  /** Where the station is now. */
  from: SystemId;
  /** Its next step: `from` itself when it should stay (or fire from here). */
  hop: SystemId;
  /** The short-list world to fire on, or null while the list is too long. */
  fireAt: SystemId | null;
  /** Jumps from `from` to `fireAt` (Infinity when null). */
  fireDist: number;
  /** Superlaser Online is already on a leader this round. */
  superlaserAssigned: boolean;
  /** A leader in the station's system keeps it from leaving this round. */
  pinned: boolean;
}

function distances(G: GameState, origin: SystemId): Map<string, number> {
  const dist = new Map<string, number>([[origin, 0]]);
  let frontier: string[] = [origin];
  while (frontier.length) {
    const next: string[] = [];
    for (const s of frontier) for (const a of (G.catalog.adjacency[s] ?? [])) {
      if (!dist.has(a)) { dist.set(a, dist.get(s)! + 1); next.push(a); }
    }
    frontier = next;
  }
  return dist;
}

/** How likely a candidate looks, from the board: the same two signals the
 *  strike plan reads (Rebel loyalty, visible Rebel units). */
function suspicion(G: GameState, sid: SystemId): number {
  const ss = G.map.systems[sid];
  return 1 + (ss?.loyalty === 'rebel' ? 1 : 0) + (ss?.units.some((u) => u.side === 'Rebel') ? 0.5 : 0);
}

const rebelFighterNear = (G: GameState, sid: SystemId): boolean =>
  [sid, ...(G.catalog.adjacency[sid] ?? [])].some((s) => (G.map.systems[s]?.units ?? [])
    .some((u) => u.side === 'Rebel' && G.catalog.unitTypes[u.typeId]?.class === 'fighter'));

/** Any card that fires the station, in hand or already on a leader. */
export function holdsStationCard(G: GameState): boolean {
  return DS_STRIKE_CARDS.some((id) => (G.empire.missionHand ?? []).includes(id)
    || (G.empire.leadersOnMissions ?? []).some((m) => m.missionId === id));
}

/** The plan, or null when the Empire has no completed station, no card to fire
 *  it, or nothing left to aim at. `candidates` = the Empire's own list of
 *  worlds the base can still be on ([base] once it is revealed). */
export function deriveDeathStarPlan(G: GameState, candidates: SystemId[]): DeathStarPlan | null {
  if (!DS_STRIKE || candidates.length === 0 || !holdsStationCard(G)) return null;
  const stations = (Object.keys(G.map.systems) as SystemId[]).filter((sid) =>
    G.map.systems[sid].units.some((u) => u.side === 'Empire' && u.typeId === 'death-star')).sort();
  if (stations.length === 0) return null;
  const roundsLeft = G.reputationMarker - G.timeMarker;
  const toCand = new Map(candidates.map((c) => [c, distances(G, c)]));
  const shortList = candidates.length <= DS_STRIKE_FIRE_MAX;
  const cardAssigned = (G.empire.leadersOnMissions ?? []).some((m) => (DS_STRIKE_CARDS as readonly string[]).includes(m.missionId));
  const superlaserAssigned = (G.empire.leadersOnMissions ?? []).some((m) => m.missionId === 'superlaser-online');

  // Pull of a position: every candidate attracts by likelihood, halving with
  // each jump, so a station settles among them and never orbits one.
  const pull = (s: SystemId): number => candidates.reduce((a, c) =>
    a + suspicion(G, c) * Math.pow(0.5, toCand.get(c)!.get(s) ?? 99), 0);

  let best: DeathStarPlan | null = null; let bestV = -1;
  for (const from of stations) {
    const pinned = (G.empire.leadersOnBoard[from] ?? []).length > 0;
    let fireAt: SystemId | null = null; let fireDist = Infinity;
    if (shortList) {
      let v = -1;
      for (const c of [...candidates].sort()) {
        const d = toCand.get(c)!.get(from) ?? 99;
        if (d > Math.max(1, roundsLeft)) continue; // the clock beats it there
        const s = suspicion(G, c) * Math.pow(0.6, d);
        if (s > v) { v = s; fireAt = c; fireDist = d; }
      }
    }
    let hop = from;
    if (!pinned && fireDist !== 0) {
      let hv = fireAt ? -Infinity : pull(from) * 1.02; // long list: move only to improve
      for (const n of [...(G.catalog.adjacency[from] ?? [])].sort() as SystemId[]) {
        if (!G.map.systems[n]) continue;
        if ((G.empire.leadersOnBoard[n] ?? []).length > 0) continue;
        // Death Star Plans needs a Rebel fighter to reach the station: on the
        // way there, never stop beside one. The firing hop takes the risk.
        if (n !== fireAt && rebelFighterNear(G, n)) continue;
        if (fireAt && (toCand.get(fireAt)!.get(n) ?? 99) >= fireDist) continue;
        // On a short list any stop on a candidate may be the base itself, whose
        // fleet then comes out to the station. Wait next door until a card is on
        // a leader and can fire the same round.
        if (shortList && !G.rebelBaseRevealed && candidates.includes(n) && !(n === fireAt && cardAssigned)) continue;
        const v = pull(n);
        if (v > hv) { hv = v; hop = n; }
      }
    }
    const value = fireAt ? 100 - fireDist : pull(hop);
    if (value > bestV) { bestV = value; best = { from, hop, fireAt, fireDist, superlaserAssigned, pinned }; }
  }
  return best;
}

/** Can a station card assigned NOW be fired this round: the station stands on a
 *  short-list world, or is one open jump from it? */
export function stationFireReady(plan: DeathStarPlan | null): boolean {
  return !!plan && plan.fireAt != null && (plan.fireDist === 0 || (plan.fireDist === 1 && !plan.pinned));
}
