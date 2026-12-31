// Which block cards a defender may play together, and what they add up to.
//
// RR p.5 step 4: the defender "can play tactic cards to block damage" — any
// number of them, so every copy of Defensive Formation (3 per theatre) and of
// Dig In / Outmaneuver (2) in hand is playable (#945). Copies share one card
// id, so everything here counts copies instead of comparing ids (#565, #750).

import type { Theater } from '../engine/types';

export type BlockPlan = {
  freeId: string | null;
  freeCopies: number;
  /** Copies of the free block not spent as a Dig In / Outmaneuver discard. */
  freeAvailable: number;
  /** Free blocks actually played (the wish, capped to what is available). */
  freePlayed: number;
  paidId: string | null;
  /** One entry per Dig In / Outmaneuver played, in order: the card it discards
   *  and the cards it could discard instead. */
  paid: { sacrifice: string; options: string[] }[];
  /** What one MORE Dig In / Outmaneuver could discard; empty = can't play one. */
  nextPaidOptions: string[];
  /** Arguments for resolveCombatDefenderTactics. */
  blockCardIds: string[];
  sacrificeCardIds: string[];
  blockCount: number;
};

const without = (hand: readonly string[], cid: string): string[] => {
  const i = hand.indexOf(cid);
  return i < 0 ? [...hand] : [...hand.slice(0, i), ...hand.slice(i + 1)];
};

/** Turn the player's ticks into a legal set of plays. `freeWanted` is how many
 *  Defensive Formations they ticked; `sacrificesWanted` has one entry per Dig In
 *  / Outmaneuver ticked, naming its discard. A discard wins over a free block
 *  when they want the same copy, as the panel has always done. */
export function planBlocks(
  hand: readonly string[], theater: Theater, freeWanted: number, sacrificesWanted: readonly string[],
): BlockPlan {
  const freeId = hand.find((c) => c.includes('defensive-formation')) ?? null;
  const paidId = hand.find((c) => c.includes(theater === 'ground' ? 'dig-in' : 'outmaneuver')) ?? null;

  let rest = [...hand];
  const sacrifices: string[] = [];
  for (const wanted of paidId ? sacrificesWanted : []) {
    if (!rest.includes(paidId!)) break;
    const afterPlay = without(rest, paidId!);
    if (afterPlay.length === 0) break; // nothing left to discard
    const s = afterPlay.includes(wanted) ? wanted : afterPlay[0];
    sacrifices.push(s);
    rest = without(afterPlay, s);
  }
  const freeAvailable = freeId ? rest.filter((c) => c === freeId).length : 0;
  const freePlayed = Math.max(0, Math.min(freeWanted, freeAvailable));
  return {
    freeId,
    freeCopies: freeId ? hand.filter((c) => c === freeId).length : 0,
    freeAvailable,
    freePlayed,
    paidId,
    // Swapping one discard: anything still unspent, or what it discards now.
    paid: sacrifices.map((sacrifice) => ({ sacrifice, options: [...new Set([sacrifice, ...rest])] })),
    nextPaidOptions: paidId && rest.includes(paidId) ? [...new Set(without(rest, paidId))] : [],
    blockCardIds: [
      ...Array<string>(freePlayed).fill(freeId ?? ''),
      ...sacrifices.map(() => paidId!),
    ],
    sacrificeCardIds: sacrifices,
    blockCount: freePlayed + 2 * sacrifices.length,
  };
}
