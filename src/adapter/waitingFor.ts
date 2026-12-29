// What the game is waiting for, in words the OTHER player may read (#928).
//
// Online, "Empire's turn" stayed on screen while the game was really waiting for
// the Rebel to resolve Rapid Mobilization, so the Empire couldn't tell what was
// holding things up. This turns the open choice into one short phrase.
//
// SECURITY: the phrase goes to the opponent. It may only describe steps both
// players can see happening at the table. A prompt that exists only because its
// owner HOLDS a particular card (an objective they could score, a reaction card
// they could play) must fall through to the general wording — naming it, or even
// naming the kind of card, would give the hand away.

import type { GameState } from '../engine/types';
import type { Side } from '../types';

/** Reads after "Waiting for the Rebel player to …". */
export function waitingFor(G: GameState, owner: Side): string {
  const pc = G.pendingChoice;
  const mission = (id: string | undefined) => {
    const name = id ? G.catalog.missions[id]?.name : undefined;
    return name ? `“${name}”` : 'a mission';
  };
  switch (pc?.kind) {
    // End of the Command phase. The mission was revealed when it was attempted,
    // so its name is public; which of its two options was picked is not said.
    case 'RapidMobilizationBranch':
    case 'RapidMobilizationMovePick':
    case 'RapidMobilizationBasePick': return 'resolve “Rapid Mobilization”';
    // An armed card lies faceup; only the probe card under it is secret.
    case 'ArmedCardRevealOffer':
      return `decide whether to use “${G.catalog.actions[pc.cardId]?.name ?? 'an armed card'}”`;
    case 'OpposeMission': return `decide whether to oppose ${mission(pc.missionId)}`;
    // Early Promotion / Rebel Extremist (#937). Drawing one plays it at once: it
    // is already faceup in the discard pile while its owner decides.
    case 'StartingCardBranch':
      return `resolve “${G.catalog.actions[pc.cardId]?.name ?? 'an action card'}”`;
    case 'Choice':
      if (pc.tag === 'early-promotion-place') return 'resolve “Early Promotion”';
      break;
    // Can't be declined, and the ring shows on its leader a moment later.
    case 'AttachRingPick': return 'choose a leader for an attachment ring';
    // Refresh steps everyone goes through.
    case 'BuildPick': return 'choose which units to build';
    case 'DeployUnitPick': return 'deploy units';
    case 'HandLimitDiscard': return 'discard down to the mission hand limit';
    case 'RecruitActionCardPick':
    case 'RecruitLeaderPick': return 'recruit a leader';
    // Battle steps every battle has.
    case 'CombatAssignDamage': return 'assign damage';
    case 'RetreatDecision': return 'decide whether to retreat';
    case 'CinematicTacticSelect': return 'choose a tactic card';
    default: break;
  }
  if (G.pendingCombat) return 'make a battle decision';
  // Only a mission already turned faceup is ever in pendingMission.
  if (pc && G.pendingMission) return `finish resolving ${mission(G.pendingMission.missionId)}`;
  if (pc && G.phase === 'Command' && G.passedThisCommand.length >= 2) return 'finish the Command phase';
  if (G.phase === 'Setup') return 'finish setting up';
  if (G.phase === 'Assignment') return 'finish the Assignment phase';
  if (G.phase === 'Refresh') return 'finish the Refresh phase';
  return pc || owner !== G.currentPlayer ? 'make a decision' : 'take a turn';
}
