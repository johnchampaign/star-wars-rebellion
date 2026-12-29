// The game-specific GameAdapter for the digital-boardgame-framework port.
// Bridges the framework's flat (state, action, actor) model onto the existing
// pure-function engine (src/engine/phases.ts + combat.ts), which is driven by
// many discrete entry points returning {ok, reason}.
//
// Status: Phase 1. applyAction/tryApplyAction/currentActor/canAct/result are
// complete. viewFor is a STUB (identity) and is NOT SAFE to send over a
// network — per-seat redaction is Phase 2 (#103). legalActions is intentionally
// minimal (human clients build actions via the existing UI and the server
// validates each submit via tryApplyAction; full enumeration is Phase 4+).

import type { GameAdapter, GameResult } from 'digital-boardgame-framework';
import type { GameState } from '../engine/types';
import type { Side } from '../types';
import type { RebellionAction } from './rebellionAction';
import { assertNever } from './rebellionAction';
import { pendingChoiceOwner } from '../engine/choiceOwner';
import { redactStateForViewer } from './redact';
import * as phases from '../engine/phases';
import * as combat from '../engine/combat';
import { findUnitInvariantViolations } from '../engine/mechanics';
import { stampLogFrom } from '../engine/log';
import { trackStep } from './undo';

type Result = { ok: boolean; reason?: string };

/** Mutation-safe copy. The engine functions mutate G in place and return
 *  {ok, reason}; the framework expects applyAction to be pure, so we always run
 *  the engine against a fresh copy. Two parts are shared instead of deep-copied:
 *  - the catalog: static reference data that decode() attaches by reference
 *    anyway (every decoded state already shares the server's one catalog);
 *  - the log's existing entries: the log is append-only. The engine pushes new
 *    entries and stampLogFrom only touches entries past the old length, so a
 *    fresh array holding the same old entries keeps `state` unchanged.
 *  Deep-copying both was ~5 ms of a move in a long game (110 KB catalog plus
 *  ~1,500 log entries) against a 10 ms per-request CPU limit; this is ~0.2 ms. */
function clone(state: GameState): GameState {
  const { catalog, turnLog, ...rest } = state;
  const G = structuredClone(rest) as GameState;
  G.catalog = catalog;
  G.turnLog = Array.isArray(turnLog) ? turnLog.slice() : turnLog;
  return G;
}

/** Dispatch one action onto a (already-cloned) mutable state `G`, calling the
 *  matching engine entry point. `actor` is supplied by the framework and passed
 *  as `side` to the functions that take one; choice-resolution functions read
 *  the owning side from the state itself. */
function dispatch(G: GameState, a: RebellionAction, actor: Side): Result {
  switch (a.kind) {
    // ---------- Setup ----------
    case 'pickRebelBase':      return phases.pickRebelBase(G, a.systemId);
    case 'setupDeployUnit':    return phases.setupDeployUnit(G, actor, a.typeId, a.systemId);
    case 'setupAutoFill':      return phases.setupAutoFill(G, actor);
    // #912: objective reports are acknowledged per seat (each player sees
    // their own copy); every other kind stays first-come, as before.
    case 'acknowledgeReport':  return phases.acknowledgeReport(G, a.reportType, a.reportType === 'objective' ? actor : undefined);
    case 'acknowledgeNotices': return phases.acknowledgeNotices(G, actor);

    // ---------- Assignment ----------
    case 'assignLeader':       return phases.assignLeader(G, actor, a.missionId, a.leaderIds);
    case 'unassignLeader':     return phases.unassignLeader(G, actor, a.missionId);
    case 'skipAssignment':     return phases.skipAssignment(G, actor);
    case 'requestAssignmentActionCardPlay': return phases.requestAssignmentActionCardPlay(G, actor);
    case 'cancelAssignmentActionCardPlay': return phases.cancelAssignmentActionCardPlay(G);
    case 'playAssignmentActionCard': return phases.playAssignmentActionCard(G, a.cardId);

    // ---------- Command (top-level) ----------
    case 'pass':               return phases.pass(G, actor);
    case 'revealRebelBase':    return phases.revealRebelBaseVoluntarily(G, actor);
    case 'activateSystem':     return phases.activateSystem(G, actor, a.leaderId, a.targetSystemId, a.moveOrders, a.bringCapturedLeaderIds ?? []);
    case 'revealMission':      return phases.revealMission(G, actor, a.missionId, a.targetSystemId, a.targetLeaderId, a.assignedLeaderIds);

    // ---------- Mission resolution (top of flow) ----------
    case 'resolveOpposition':        return phases.resolveOpposition(G, a.opposerLeaderId, a.useSubversion ?? false);
    case 'resolveYodaMissionReroll': return phases.resolveYodaMissionReroll(G, a.rerollIndex);
    case 'resolveR2D2MissionFlip':   return phases.resolveR2D2MissionFlip(G, a.flipIndex);
    case 'resolveStolenPlansPick':   return phases.resolveStolenPlansPick(G, a.cardId);
    case 'resolveInfiltrationPick':  return phases.resolveInfiltrationPick(G, a.keepOnTopId);

    // ---------- Mission-effect sub-choices ----------
    case 'resolvePlanTheAssaultShips':           return phases.resolvePlanTheAssaultShips(G, a.shipIds);
    case 'resolveLeadStrikeTeamUnits':           return phases.resolveLeadStrikeTeamUnits(G, a.unitIds);
    case 'resolveOverseeProjectPick':            return phases.resolveOverseeProjectPick(G, a.queueIndex, a.slot);
    case 'resolveCaptureOperativePick':          return phases.resolveCaptureOperativePick(G, a.leaderId);
    case 'resolveCarbonFreezingPick':            return phases.resolveCarbonFreezingPick(G, a.leaderId);
    case 'resolveLureOfTheDarkSidePick':         return phases.resolveLureOfTheDarkSidePick(G, a.leaderId);
    case 'resolveHomingBeaconPlace':             return phases.resolveHomingBeaconPlace(G, a.leaderId, a.systemId);
    case 'resolveResearchAndDevelopmentOption':  return phases.resolveResearchAndDevelopmentOption(G, a.option);
    case 'resolveResearchAndDevelopmentProjectPick': return phases.resolveResearchAndDevelopmentProjectPick(G, a.keepInHandId);
    case 'resolveDestroyUpToHealth':             return phases.resolveDestroyUpToHealth(G, a.instanceIds);
    case 'resolveRogueSquadronRaidPick':         return phases.resolveRogueSquadronRaidPick(G, a.picks);
    case 'resolveDoubleOurEffortsPick':          return phases.resolveDoubleOurEffortsPick(G, a.picks);
    case 'resolvePlanetaryConquestSourcePick':   return phases.resolvePlanetaryConquestSourcePick(G, a.sourceSystemId, a.unitInstanceIds);
    case 'resolveFearWillKeepThemInLinePick':    return phases.resolveFearWillKeepThemInLinePick(G, a.systemIds);
    case 'resolvePublicUprisingPick':            return phases.resolvePublicUprisingPick(G, a.picks);
    case 'resolveSupportOfMonCalamariPick':      return phases.resolveSupportOfMonCalamariPick(G, a.option);
    case 'resolveMisdirectionPick':              return phases.resolveMisdirectionPick(G, a.leaderId);
    case 'resolveCovertOperationPick':           return phases.resolveCovertOperationPick(G, a.keepInHandId);
    case 'resolvePlantFalseLeadPlacement':       return phases.resolvePlantFalseLeadPlacement(G, a.placements);
    case 'resolveDetainedTargetPick':            return phases.resolveDetainedTargetPick(G, a.leaderId);
    case 'resolveOneInAMillionMission':          return phases.resolveOneInAMillionMission(G, a.picks);
    case 'resolveNobleSacrificeOffer':           return phases.resolveNobleSacrificeOffer(G, a.accept);
    case 'resolveItIsYourDestinyOffer':          return phases.resolveItIsYourDestinyOffer(G, a.leaderId);
    case 'resolveUndercoverOffer':               return phases.resolveUndercoverOffer(G, a.leaderId);
    case 'resolveRescuerReturn':                 return phases.resolveRescuerReturn(G, a.leaderIds);
    case 'resolveGenericChoice':                 return phases.resolveGenericChoice(G, a.selection);
    case 'resolveRegionalAidPick':               return phases.resolveRegionalAidPick(G, a.systemId);
    case 'resolveSuperlaserLoyaltyPick':         return phases.resolveSuperlaserLoyaltyPick(G, a.systemId);
    case 'resolveDrawThemOutPick':               return phases.resolveDrawThemOutPick(G, a.leaderId);
    case 'resolveDestroyedSystemCull':           return phases.resolveDestroyedSystemCull(G, a.instanceIds);
    case 'resolveCinematicTacticSelect':         return combat.resolveCinematicTacticSelect(G, a.cardId, a.useTop, actor);
    case 'resolveCinematicReroll':               return combat.resolveCinematicReroll(G, a.indices);
    case 'resolveCinematicHeal':                 return combat.resolveCinematicHeal(G, a.allocation);
    case 'resolveCinematicDeferredHeal':         return combat.resolveCinematicDeferredHeal(G, a.allocation);
    case 'resolveCinematicTargetPick':           return combat.resolveCinematicTargetPick(G, a.instanceId);
    case 'resolveCinematicDestroyPick':          return combat.resolveCinematicDestroyPick(G, a.instanceId);
    case 'resolveAmbitionsOfPowerOffer':         return phases.resolveAmbitionsOfPowerOffer(G, a.accept);
    case 'resolveArmCardProbePick':              return phases.resolveArmCardProbePick(G, a.probeId);
    case 'resolveBehindEnemyLinesUnits':         return phases.resolveBehindEnemyLinesUnits(G, a.unitIds);
    case 'resolveBreakTheirWillPick':            return phases.resolveBreakTheirWillPick(G, a.systemId);
    case 'resolveDiscreditRebellion':            return phases.resolveDiscreditRebellion(G, a.action);
    case 'resolveEstablishTradeChoice':          return phases.resolveEstablishTradeChoice(G, a.action);
    case 'resolveFalseOrders':                   return phases.resolveFalseOrders(G, a.targetLeaderId);
    case 'resolveHeistChoice':                   return phases.resolveHeistChoice(G, a.action);
    case 'resolveImperialMightUnits':            return phases.resolveImperialMightUnits(G, a.queueIndices);
    case 'resolveMissionRecruitLeaderPick':      return phases.resolveMissionRecruitLeaderPick(G, a.leaderId);
    case 'resolvePostBountyOffer':               return phases.resolvePostBountyOffer(G, a.leaderId);
    case 'resolvePrepareForBattleDeckPick':      return phases.resolvePrepareForBattleDeckPick(G, a.deckKind);
    case 'resolveRaidOutpostsPlace':             return phases.resolveRaidOutpostsPlace(G, a.systemIds);
    case 'resolveRebelCellDiscard':              return phases.resolveRebelCellDiscard(G, a.objectiveId);
    case 'resolveRebelCellPlace':                return phases.resolveRebelCellPlace(G, a.systemId);
    case 'resolveReconnaissancePick':            return phases.resolveReconnaissancePick(G, a.missionId);
    case 'resolveSabotageChoice':                return phases.resolveSabotageChoice(G, a.action);
    case 'resolveSafeHavenPick':                 return phases.resolveSafeHavenPick(G, a.pickedIndices);
    case 'resolveSecretMissionPick':             return phases.resolveSecretMissionPick(G, a.missionId);
    case 'resolveStartingCardBranch':            return phases.resolveStartingCardBranch(G, a.action);
    case 'resolveTrustInTheForceDestroyPick':    return phases.resolveTrustInTheForceDestroyPick(G, a.instanceId);
    case 'resolveUnderTheRadarKeep':             return phases.resolveUnderTheRadarKeep(G, a.probeId);
    case 'resolveUnderTheRadarReorder':          return phases.resolveUnderTheRadarReorder(G, a.placements);
    case 'resolveUnderTheRadarReturn':           return phases.resolveUnderTheRadarReturn(G, a.accept);
    case 'resolveWereTheBaitUnits':              return phases.resolveWereTheBaitUnits(G, a.unitIds);
    case 'requestImmediateActionCardPlay':       return phases.requestImmediateActionCardPlay(G, actor);
    case 'cancelImmediateActionCardPlay':        return phases.cancelImmediateActionCardPlay(G);
    case 'playImmediateActionCard':              return phases.playImmediateActionCard(G, a.cardId);
    case 'setupUndoDeployUnit':                  return phases.setupUndoDeployUnit(G, actor, a.typeId, a.systemId);
    case 'undoStolenPlansPick':                  return phases.undoStolenPlansPick(G);
    case 'resolveBazesLoyaltyTarget':            return combat.resolveBazesLoyaltyTarget(G, a.instanceId);
    case 'resolveConfrontationLeaderPick':       return combat.resolveConfrontationLeaderPick(G, a.leaderId);
    case 'resolveDsPlansOneInAMillion':          return combat.resolveDsPlansOneInAMillion(G, a.picks);
    case 'resolveDsPlansYoda':                   return combat.resolveDsPlansYoda(G, a.blankIndex);
    case 'resolveRogueOneChoice':                return combat.resolveRogueOneChoice(G, a.action);
    case 'resolveSomethingToFightForOffer':      return combat.resolveSomethingToFightForOffer(G, a.objectiveId);
    case 'resolveTrackThemOffer':                return combat.resolveTrackThemOffer(G, a.leaderId);
    case 'resolveTractorBeamCapturePick':        return combat.resolveTractorBeamCapturePick(G, a.leaderId);
    case 'resolveSonOfSkywalkerOffer':           return phases.resolveSonOfSkywalkerOffer(G, a.missionId);
    case 'resolveBlindsideOffer':                return phases.resolveBlindsideOffer(G, a.accept);
    case 'resolveWookieGuardianOffer':           return phases.resolveWookieGuardianOffer(G, a.accept);
    case 'resolveC3POOffer':                     return phases.resolveC3POOffer(G, a.accept);
    case 'resolveFalconOffer':                   return phases.resolveFalconOffer(G, a.leaderId);
    case 'resolveBrilliantAdministratorBuildPick': return phases.resolveBrilliantAdministratorBuildPick(G, a.typeIds);
    case 'resolveCatchThemBySurpriseMovePick':   return phases.resolveCatchThemBySurpriseMovePick(G, a.orders, a.bringCapturedLeaderIds ?? []);
    case 'resolveScoutingMissionTIEPick':        return phases.resolveScoutingMissionTIEPick(G, a.unitInstanceIds);
    case 'resolveOurMostDesperateHourPick':      return phases.resolveOurMostDesperateHourPick(G, a.missionId);
    case 'resolveProceedingAsPlannedPick':       return phases.resolveProceedingAsPlannedPick(G, a.missionId);
    case 'resolveStartEvacuationPick':           return phases.resolveStartEvacuationPick(G, a.targetSystemId, a.unitInstanceIds);
    case 'resolveIndependentOperationEvacPick':  return phases.resolveIndependentOperationEvacPick(G, a.destinationSystemId);
    case 'resolveHiddenFleetUnitPick':           return phases.resolveHiddenFleetUnitPick(G, a.unitInstanceIds);
    case 'resolveTemporaryAllianceBuildPick':    return phases.resolveTemporaryAllianceBuildPick(G, a.typeIds);
    case 'resolveBuildFromIconsPick':            return phases.resolveBuildFromIconsPick(G, a.typeIds);
    case 'resolveContingencyPlanPick':           return phases.resolveContingencyPlanPick(G, a.missionId);
    case 'resolveRetrieveThePlansPick':          return phases.resolveRetrieveThePlansPick(G, a.objectiveId);
    case 'resolveInterrogationDroidDecoyPick':   return phases.resolveInterrogationDroidDecoyPick(G, a.systemIds);
    case 'resolvePlayObjectivePick':             return phases.resolvePlayObjectivePick(G, a.objectiveId);
    case 'resolveRecruitActionCardPick':         return phases.resolveRecruitActionCardPick(G, a.keepCardId);
    case 'resolveRecruitLeaderPick':             return phases.resolveRecruitLeaderPick(G, a.leaderId);
    case 'recruitDrawAnother':                   return phases.recruitDrawAnother(G);
    case 'resolveBuildPicks':                    return phases.resolveBuildPicks(G, a.choices);
    case 'resolveDeployUnitPick':                return phases.resolveDeployUnitPick(G, a.systemId);
    case 'declineDeployUnit':                    return phases.declineDeployUnit(G);
    case 'undoDeployUnit':                       return phases.undoDeployUnit(G);
    case 'resolveHandLimitDiscard':              return phases.resolveHandLimitDiscard(G, a.missionIds);
    case 'resolveLeaderPoolEliminate':           return phases.resolveLeaderPoolEliminate(G, a.leaderId);
    case 'resolveAssignSecondLeader':            return phases.resolveAssignSecondLeader(G, a.leaderId);
    case 'switchDeployType':                     return phases.switchDeployType(G, a.typeId);
    case 'resolveSecretFacilityUnitPick':        return phases.resolveSecretFacilityUnitPick(G, a.typeId);
    case 'resolveArmedCardRevealOffer':          return phases.resolveArmedCardRevealOffer(G, a.reveal);
    case 'resolveAttachRing':                    return phases.resolveAttachRing(G, a.leaderId);
    case 'resolveActionCardSystemPick':          return phases.resolveActionCardSystemPick(G, a.systemId);

    // ---------- Rapid Mobilization ----------
    case 'resolveRapidMobilizationBranch':  return phases.resolveRapidMobilizationBranch(G, a.branch);
    case 'resolveRapidMobilizationMove':    return phases.resolveRapidMobilizationMove(G, a.sourceSystemId, a.unitInstanceIds);
    case 'resolveRapidMobilizationBasePick': return phases.resolveRapidMobilizationBasePick(G, a.systemId);

    // ---------- Combat sub-machine ----------
    case 'resolveCombatStartActionCards':   return combat.resolveCombatStartActionCards(G, a.cardIds);
    case 'resolveCombatAddLeaderPick':      return combat.resolveCombatAddLeaderPick(G, a.leaderId);
    case 'resolveCombatAttackerTactics':    return combat.resolveCombatAttackerTactics(G, a.plays);
    case 'resolveCombatDefenderTactics':    return combat.resolveCombatDefenderTactics(G, a.plays);
    case 'resolveYodaReroll':               return combat.resolveYodaReroll(G, a.rerollIndex);
    case 'resolveR2D2Flip':                 return combat.resolveR2D2Flip(G, a.flipIndex);
    case 'resolveSpecialDieSpend':          return combat.resolveSpecialDieSpend(G, a.plays);
    case 'resolveCombatAssignDamage':       return combat.resolveCombatAssignDamage(G, a.assignments);
    case 'resolveOneInAMillionCombat':      return combat.resolveOneInAMillionCombat(G, a.picks);
    case 'resolveMoreDangerousTheaterPick': return combat.resolveMoreDangerousTheaterPick(G, a.theater);
    case 'resolveMoreDangerousRetrievePick': return combat.resolveMoreDangerousRetrievePick(G, a.cardIds);
    case 'resolveFullyOperationalTargetPick': return combat.resolveFullyOperationalTargetPick(G, a.instanceId);
    case 'resolveTargetTheGeneratorPick':   return combat.resolveTargetTheGeneratorPick(G, a.instanceId);
    case 'resolveReadyForActionLeaderPick': return combat.resolveReadyForActionLeaderPick(G, a.leaderId);
    case 'resolveRetreatDecision':          return combat.resolveRetreatDecision(G, a.destSystemId, a.unitInstanceIds, a.leaderId ?? null);
    case 'resolveCombatObjectivePick':      return combat.resolveCombatObjectivePick(G, a.objectiveId);
    case 'resolveDeathStarPlansAttempt':    return combat.resolveDeathStarPlansAttempt(G, a.attempt, a.deathStarInstanceId);

    default: return assertNever(a);
  }
}

/** Whose input the engine is currently waiting on. When a choice/combat
 *  sub-step is open the actor is the choice owner (NOT G.currentPlayer); when
 *  the game is over there is no actor. */
function currentActor(state: GameState): Side | null {
  if (state.isGameOver || state.phase === 'GameOver') return null;
  if (state.pendingChoice) {
    if (pendingChoiceOwner(state, 'Rebel')) return 'Rebel';
    if (pendingChoiceOwner(state, 'Empire')) return 'Empire';
    return state.currentPlayer; // fallback for any untagged choice
  }
  return state.currentPlayer;
}

/** Did this action INTRODUCE a unit-conservation violation (a duplicated token,
 *  or a type over its physical supply)? Compares before/after so a game that was
 *  already corrupt from an earlier bug doesn't reject every subsequent move —
 *  only the action that newly breaks the invariant is rejected. Returns the new
 *  violation text, or null if clean. Cheap (~one pass over board units). */
function newConservationBreak(before: GameState, after: GameState): string | null {
  const had = new Set(findUnitInvariantViolations(before));
  // Reject only DUPLICATE-token violations: a copied unit is never legal, and a
  // phantom copy at the base system can false-reveal it. Supply-cap overages are
  // surfaced by the verify scripts but not hard-rejected here (a borderline
  // spawn shouldn't lock a live game).
  const fresh = findUnitInvariantViolations(after).filter((v) => v.startsWith('duplicate') && !had.has(v));
  return fresh.length ? fresh.join('; ') : null;
}

export const rebellionAdapter: GameAdapter<GameState, RebellionAction, Side> = {
  applyAction(state, action, actor) {
    const G = clone(state);
    const r = dispatch(G, action, actor);
    if (!r.ok) throw new Error(r.reason ?? `Illegal action: ${action.kind}`);
    const broke = newConservationBreak(state, G);
    if (broke) throw new Error(`action ${action.kind} broke unit conservation: ${broke}`);
    stampLogFrom(G, state.turnLog?.length ?? 0, Date.now()); // #796 — a real move
    trackStep(state, G, action, actor); // #934
    return G;
  },

  tryApplyAction(state, action, actor) {
    const G = clone(state);
    const r = dispatch(G, action, actor);
    if (r.ok) {
      const broke = newConservationBreak(state, G);
      if (broke) return { state, ok: false, reason: `unit-conservation: ${broke}` };
      stampLogFrom(G, state.turnLog?.length ?? 0, Date.now()); // #796 — a real move
      trackStep(state, G, action, actor); // #934
    }
    return { state: r.ok ? G : state, ok: r.ok, reason: r.reason };
  },

  currentActor,

  canAct(state, actor) {
    // Setup is concurrent: each side places ITS OWN starting forces (and the
    // Rebel secretly picks the base) independently — they don't interact, and
    // RAW has no real cross-dependency. For async online play, blocking one
    // player until the other finishes setup would mean sitting idle for hours/
    // days, so a side "may act" during Setup whenever it still has its own setup
    // work pending. Normal turn order resumes once Setup completes.
    //
    // "Whenever it still has work pending" was too narrow: the moment you place
    // your LAST unit, deployLeft hits 0 and this said no — which killed UNDO
    // exactly when you most want it, since the mistake you want to take back is
    // usually the one you just made. Worse, canAct also feeds the client's
    // `yourTurn` flag, so the online shim silently swallowed the undo instead of
    // reporting a rejection: the button did nothing at all (#736). While Setup
    // is running, both seats may act. Setup ends the instant both sides finish
    // (maybeAdvanceFromSetup flips the phase), so this cannot leak into play,
    // and every setup action re-validates itself in the engine anyway —
    // setupDeployUnit needs the unit to still be pending, setupUndoDeployUnit
    // needs it to actually be on the board.
    if (state.phase === 'Setup') return true;
    // Cinematic tactic cards are chosen simultaneously (#929).
    return currentActor(state) === actor || combat.earlyCinematicSelect(state, actor) !== null;
  },

  // currentActor already resolves choice owners (incl. opposition/combat
  // defender), so in-turn validation covers the out-of-turn cases — except
  // dismissing a notice. Notices are addressed to one side and often reach it
  // while the OTHER side is to move (False Orders bounces the Empire's leader,
  // then Command opens on the Rebel's turn). Refusing the dismissal left the
  // Empire behind a full-screen "Got it" that did nothing until the Rebel moved
  // (lobby report, 2026-11-25). It is safe out of turn: acknowledgeNotices(G,
  // actor) clears only the actor's own and untagged notices, and touches nothing
  // the player to move can act on.
  //
  // An objective report is the same (#912): it is acknowledged per seat, so
  // dismissing your own copy touches nothing the player to move can act on.
  allowsOutOfTurn(action) {
    return action.kind === 'acknowledgeNotices'
      || (action.kind === 'acknowledgeReport' && action.reportType === 'objective');
  },

  // Per-seat redaction (Phase 2). Strips the base location, opponent hands, all
  // decks, hidden mission ids, the RNG state, and the log before the state is
  // sent to a client. See redact.ts. viewer === null => spectator (sees no
  // private info for either side).
  viewFor(state, viewer) {
    return redactStateForViewer(state, viewer);
  },

  result(state): GameResult<Side> | null {
    if (!state.isGameOver) return null;
    return { winners: state.winner ? [state.winner] : [], reason: state.winReason };
  },

  // Minimal for now (see header note). Human clients construct actions via the
  // existing PlayTab UI; the server validates each one with tryApplyAction.
  // Full enumeration (needed for online AI) is deferred to Phase 4+.
  legalActions(state, actor) {
    if (currentActor(state) !== actor) return [];
    if (!state.pendingChoice && state.phase === 'Command') return [{ kind: 'pass' }];
    return [];
  },

  schemaVersion: 1,
};
