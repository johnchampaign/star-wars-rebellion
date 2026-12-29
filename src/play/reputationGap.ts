// How far the reputation marker still is from the turn marker (#933). The Rebels
// win when the two meet, so this is the number both players actually watch.
import type { GameState } from '../engine/types';

export function reputationGap(G: Pick<GameState, 'reputationMarker' | 'timeMarker'>): string {
  return `${Math.max(0, G.reputationMarker - G.timeMarker)} away from the turn marker`;
}
