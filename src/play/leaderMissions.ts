// Which missions picture a leader (+2 successes when that leader is on them),
// in words, so nobody has to match portraits by eye (#944).

import type { GameState } from '../engine/types';
import type { Side } from '../types';

/** "Boba Fett: +2 successes", or undefined for a mission with no portrait. */
export function portraitLine(G: GameState, missionId: string): string | undefined {
  const lid = G.catalog.missions[missionId]?.leaderPortrait;
  return lid ? `${G.catalog.leaders[lid]?.name ?? lid}: +2 successes` : undefined;
}

/** A mission's rules text for a tooltip, with the pictured leader named. */
export function missionHoverText(G: GameState, missionId: string): string | undefined {
  const rules = G.catalog.missions[missionId]?.rulesText;
  const line = portraitLine(G, missionId);
  return line ? `${rules ? `${rules} ` : ''}(${line}.)` : rules;
}

export interface LeaderMission { missionId: string; name: string; where: 'in your hand' | 'in your discard pile' | 'still in your deck' }

/** `side`'s own missions that picture this leader, and where each one is now.
 *  Only for showing to `side`: a hand and a deck are private. */
export function missionsPicturing(G: GameState, side: Side, leaderId: string): LeaderMission[] {
  const f = side === 'Rebel' ? G.rebel : G.empire;
  const out: LeaderMission[] = [];
  const add = (ids: readonly string[] | undefined, where: LeaderMission['where']) => {
    for (const id of new Set(ids ?? [])) {
      const m = G.catalog.missions[id];
      if (m?.leaderPortrait === leaderId) out.push({ missionId: id, name: m.name, where });
    }
  };
  add(f.missionHand, 'in your hand');
  add(f.missionDiscard, 'in your discard pile');
  // Online the deck itself is hidden; the owner gets a sorted copy.
  add(G.ownDeckLists?.missions ?? f.missionDeck, 'still in your deck');
  return out;
}
