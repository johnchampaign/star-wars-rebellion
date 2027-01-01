// What the battle board tells a player before they commit (#944): which dice
// can't do anything, who attacks first, and what their hits or heals will do.
// Pure and display-only: nothing here changes a rule, and the AI doesn't read
// it (its own reroll still takes the engine's `suggested` blanks).

import type { DieColor, GameState, Theater, UnitInstance } from '../engine/types';
import type { Side } from '../types';
import { isLegalHitTarget } from '../engine/combat';
import { combatHealth, realDamage } from '../engine/mechanics';

type Combat = NonNullable<GameState['pendingCombat']>;
const other = (s: Side): Side => (s === 'Rebel' ? 'Empire' : 'Rebel');

export function combatUnits(G: GameState, systemId: string): UnitInstance[] {
  return (G.map.systems[systemId] ?? G.map.rebelBaseSpace)?.units ?? [];
}

/** Which side attacks first in this theatre this round, and whether a tactic
 *  card changed it from the usual attacker-first. */
export function firstToAttack(c: Combat, theater: Theater): { side: Side; changedByCard: boolean } {
  const forced = c.cinematic ? c.cinematicResolveFirst?.[theater] : undefined;
  return { side: forced ?? c.attackerSide, changedByCard: !!forced && forced !== c.attackerSide };
}

export type IdleReason = 'blank' | 'no-target' | 'nothing-to-heal';

/** For each die of `side`'s roll: why it can't do anything as it lies, or null
 *  if it can. A hit is idle when no enemy unit here can take it; a special when
 *  no damaged unit of its colour is left for it to heal. */
export function idleDice(
  G: GameState, c: Combat, side: Side, theater: Theater,
  dice: readonly { color: string; face: string }[],
): (IdleReason | null)[] {
  const here = combatUnits(G, c.systemId).filter((u) => G.catalog.unitTypes[u.typeId]?.theater === theater);
  const enemies = here.filter((u) => u.side === other(side));
  const lands = (h: { color: DieColor | null; face: string; convertible?: boolean }) =>
    enemies.some((u) => isLegalHitTarget(G, c, h, u));
  // Target the Star Destroyers: up to 2 black hits may strike red-health ships.
  let converts = c.flags?.targetTheStarDestroyersActive && side === 'Rebel' && theater === 'space' ? 2 : 0;
  // Damage specials of each colour could still take off.
  const healable: Record<string, number> = { red: 0, black: 0 };
  if (!c.cinematicSpecialLock?.[`${side}:${theater}:${c.round}`]) {
    for (const u of here) {
      const color = G.catalog.unitTypes[u.typeId]?.health.color;
      if (u.side === side && color) healable[color] += realDamage(u);
    }
  }
  return dice.map((d) => {
    if (d.face === 'blank') return 'blank';
    if (d.face === 'special') {
      if ((healable[d.color] ?? 0) <= 0) return 'nothing-to-heal';
      healable[d.color] -= 1;
      return null;
    }
    const hit = { color: d.color as DieColor, face: d.face };
    if (lands(hit)) return null;
    if (converts > 0 && hit.color === 'black' && lands({ ...hit, convertible: true })) { converts -= 1; return null; }
    return 'no-target';
  });
}

/** Dice worth rerolling, best first, up to `allowance`: every idle die, taking
 *  the colours that could land an ordinary hit here before those that need a
 *  direct hit. */
export function rerollSuggestion(
  G: GameState, c: Combat, side: Side, theater: Theater,
  dice: readonly { color: string; face: string }[], allowance: number,
): number[] {
  const idle = idleDice(G, c, side, theater, dice);
  const enemies = combatUnits(G, c.systemId)
    .filter((u) => u.side === other(side) && G.catalog.unitTypes[u.typeId]?.theater === theater);
  const canHit = (color: string) =>
    enemies.some((u) => isLegalHitTarget(G, c, { color: color as DieColor, face: 'hit' }, u));
  return idle.map((why, i) => ({ why, i }))
    .filter((x) => x.why !== null)
    .sort((a, b) => Number(canHit(dice[b.i].color)) - Number(canHit(dice[a.i].color)) || a.i - b.i)
    .slice(0, allowance)
    .map((x) => x.i)
    .sort((a, b) => a - b);
}

export interface UnitOutcome {
  name: string;
  /** How many identical units this line stands for. */
  units: number;
  health: number;
  /** Health left before and after, never below 0. */
  before: number;
  after: number;
  destroyed: boolean;
  /** Hits beyond what destroys it. */
  extra: number;
}

/** What one unit looks like after `delta` more damage (negative = healed). */
export function unitOutcome(G: GameState, u: UnitInstance, delta: number): UnitOutcome {
  const t = G.catalog.unitTypes[u.typeId];
  const health = combatHealth(G, u);
  const damage = realDamage(u) + delta;
  return {
    name: t?.name ?? u.typeId, units: 1, health,
    before: Math.max(0, health - realDamage(u)),
    after: Math.min(health, Math.max(0, health - damage)),
    destroyed: t?.health.color !== null && damage >= health,
    extra: Math.max(0, damage - health),
  };
}

/** The result of assigning these hits, one line per different outcome. */
export function assignmentOutcomes(G: GameState, systemId: string, assignments: readonly (string | null)[]): UnitOutcome[] {
  const hits = new Map<string, number>();
  for (const id of assignments) if (id) hits.set(id, (hits.get(id) ?? 0) + 1);
  const out = new Map<string, UnitOutcome>();
  for (const [id, n] of hits) {
    const u = combatUnits(G, systemId).find((x) => x.instanceId === id);
    if (!u) continue;
    const o = unitOutcome(G, u, n);
    const key = [o.name, o.before, o.after, o.extra].join('|');
    const same = out.get(key);
    if (same) same.units += 1; else out.set(key, o);
  }
  return [...out.values()];
}
