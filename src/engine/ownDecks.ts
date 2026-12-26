// What a player may list from their OWN facedown decks (#922).
//
// The rules keep decks facedown, but a player who knows the card list and has
// watched their own hand and the faceup discards can work out which cards are
// left. This saves them the bookkeeping. It must never say more than that:
//   - Draw ORDER is secret, so every list is sorted by card id.
//   - Rise of the Empire puts 5 random objectives per level in the deck and
//     returns the rest to the box UNSEEN, so the exact objective deck is not
//     deducible. That list is every objective not yet seen, boxed ones included.
//   - Only ever built for the deck's owner (redact.ts gates it online).
import type { GameState } from './types';
import type { Side } from '../types';

export interface OwnDeckLists {
  side: Side;
  missions: string[];
  actions: string[];
  /** Empire only. */
  projects?: string[];
  /** Rebel only: unseen objectives, a superset of the deck when cards were boxed. */
  objectives?: string[];
}

const sorted = (ids: string[] | undefined): string[] => [...(ids ?? [])].sort();

/** Objectives the Rebel cannot rule out of the deck. */
function unseenObjectives(G: GameState): string[] {
  const deck = new Set(G.rebel.objectiveDeck ?? []);
  const seen = new Set([
    ...(G.rebel.objectiveHand ?? []),
    ...(G.rebel.objectiveDiscard ?? []),
    ...(G.rebel.scoredObjectives ?? []).map((s) => s.objectiveId),
  ]);
  return Object.values(G.catalog?.objectives ?? {})
    .filter((o) => G.expansion?.enabled || o.set !== 'rote')
    .map((o) => o.id)
    // A scored card that went back under the deck is in the deck again.
    .filter((id) => deck.has(id) || !seen.has(id))
    .sort();
}

/** Needs the real decks: call it on the full state, not on a redacted view. */
export function ownDeckLists(G: GameState, side: Side): OwnDeckLists {
  const f = side === 'Rebel' ? G.rebel : G.empire;
  return {
    side,
    missions: sorted(f.missionDeck),
    actions: sorted(f.actionDeck),
    ...(side === 'Empire'
      ? { projects: sorted(f.projectDeck) }
      : { objectives: unseenObjectives(G) }),
  };
}
