// Per-seat state redaction for online play (Phase 2). SECURITY-CRITICAL: the
// view returned here is sent over the internet to a player's browser, so it
// must contain NOTHING the viewer isn't entitled to see. A leak here hands the
// opponent the Rebel base location, the contents of hands, or the RNG state.
//
// Strategy: clone, then explicitly strip every secret. We keep counts (masked
// piles preserve length) so the UI can still show "N cards" without identities.
//
// What's secret:
//   - Rebel base system id (until revealed) and the Setup base candidates.
//   - Every deck's order (face-down to EVERYONE, incl. its owner). The owner
//     alone also gets ownDeckLists: their own remaining cards, sorted (#922).
//   - The opponent's hands (action / mission / objective / probe).
//   - The mission id on the opponent's assigned (face-down) missions — the
//     committed leaders are public, the chosen mission is not.
//   - A choice the opponent owes (OpponentChoice below): the request lists the
//     very cards, drawn probes and targets they are choosing between.
//   - The opponent's tactic hand and unrevealed tactic picks, the cards in their
//     Refresh report, notices addressed to them, and the probe card under an
//     armed action card or held by Under the Radar.
//   - The RNG state + controller seeds (a client that has these could predict
//     future dice rolls).
//   - The turn log: filtered per-entry (redactLog below). DEFAULT-DENY — only
//     a curated allowlist of PUBLIC events (combat, loyalty/reputation, builds,
//     mission reveals, captures, …) plus the VIEWER'S OWN side-tagged entries
//     survive; the codec snapshot, base pick, hand draws, face-down missions,
//     and peeks are dropped. While the base is hidden, anything that says
//     where it is goes too (locatesHiddenBase) — but NOT public events that
//     merely happen at its system: dropping those was itself the leak.
//
// What's public (kept): leader pools, leaders/units on the board, the Rebel
// Base space contents, eliminated/captured leaders, attachment rings, the build
// queue, all discard piles, reputation/time, loyalty, and empireSearchedRuledOut
// (systems ruled OUT, explicitly not secret).

import type { ArmedActionCard, CombatState, FactionState, GameState, RefreshReport } from '../engine/types';
import type { Side, SystemId } from '../types';
import { ownDeckLists } from '../engine/ownDecks';
import { pendingChoiceOwner } from '../engine/choiceOwner';
import { waitingFor } from './waitingFor';
import { earlyCinematicSelect } from '../engine/combat';
import { undoOffer } from './undo';
import { baseAnswers } from '../engine/baseAnswers';

/** Sentinel that replaces a hidden card/system id. Distinct enough that the UI
 *  and tests can detect "this was redacted". */
export const HIDDEN = '__hidden__';

// Log event kinds that are PUBLIC knowledge — both seats witness them by the
// rules of the game (combat, loyalty/subjugation/reputation changes,
// builds/deploys, mission REVEALS and their results, captures/rescues,
// system destruction). DEFAULT-DENY: any kind NOT in this set is dropped from
// the redacted log, so an unclassified or future event can never leak hidden
// info (a hand draw, a face-down mission assignment, the base pick, the codec
// snapshot, a peek effect, …). A base-location check runs on top.
export const PUBLIC_LOG_KINDS: ReadonlySet<string> = new Set([
  'phase', 'advance-time', 'pass', 'done', 'game-over',
  // Missions are public once revealed/resolved. Face-down assignment uses the
  // separate 'mission' / 'assign-leader' / 'choice-request' kinds (NOT listed).
  'reveal-mission', 'mission-roll', 'mission-unopposed', 'mission-discard',
  // Every other way a mission card reaches a discard pile. RR "Discarding":
  // discards sit FACEUP and "players can look at cards in the discard piles at
  // any time", and the discard viewer is rebuilt from these log entries. They
  // were dropped by default-deny, so online the Rebel was never told which of
  // their own missions Stolen Intel took (it is logged under the Empire's
  // side), and neither seat saw the other's hand-limit discards or a fired
  // Subversion (#891).
  'stolen-intel-discard', 'stolen-intel-no-target', 'mission-hand-trim',
  'subversion-trigger',
  // A played action card is faceup — RR "Action Cards": "When a player uses an
  // action card, he flips the card faceup, resolves its ability, and then
  // returns it to the game box." Default-deny had been dropping this from the
  // opponent's view entirely, so an online opponent never learned a card had
  // been played at all (#732). Only the PLAY is public: whatever the card then
  // SEARCHES for stays hidden, because those results carry their own
  // '*-applied' kinds which are (correctly) not listed here — RR: a card that
  // fetches a mission "does not reveal the mission card to his opponent".
  'action-card-play',
  // Combat is fully public.
  'combat-begin', 'combat-attack', 'combat-tactic', 'combat-tactic-effect',
  'combat-action-card', 'combat-action-card-applied', 'combat-action-card-effect',
  'combat-add-leader', 'combat-add-leader-declined', 'combat-retreat',
  'combat-retreat-decline', 'combat-end', 'combat-stalemate-end',
  'combat-structure-destroy', 'combat-structure-survive', 'leader-retreat',
  // Cinematic tactic cards are chosen face down but REVEALED together before
  // anything resolves (RoE p.9), and these kinds are only logged at or after
  // that reveal. Default-deny was dropping them, so an online player's "Tactics
  // played" strip never showed the opponent's card (#794).
  'cinematic-tactic-play', 'cinematic-tactic-cancelled', 'cinematic-tactic-no-ability',
  'cinematic-reroll', 'cinematic-prevent-applied', 'cinematic-remove-damage',
  'cinematic-shield-absorb', 'cinematic-escape-plan',
  // Cards taken back come from a faceup pile; a base-game draw logs only a count (#940).
  'shield-generator-draw',
  'destroy-unit', 'assault-destroy', 'destroy-up-to-health',
  // Loyalty / subjugation / reputation.
  'gain-loyalty', 'lose-loyalty', 'remove-loyalty', 'subjugated',
  'subjugation-cleared', 'liberated', 'gain-reputation', 'lose-reputation',
  // Builds & deploys (build queues are already public in the redacted view).
  'build-queue', 'build-queue-advance', 'build-queue-destroy', 'build-from-icons',
  'brilliant-administrator-built', 'establish-trade-relations-built',
  'temporary-alliance-built', 'deploy', 'deploy-returned-to-queue',
  'deploy-declined-to-queue', 'deploy-undone', 'destroy-system', 'destroyed-system-overflow',
  // Leaders going public: revealed base, captures, rescues, eliminations.
  'reveal-base', 'capture-leader', 'rescue-leader', 'auto-rescue',
  'eliminate-leader', 'leader-flipped', 'return-leader', 'leader-replaced',
  'refresh-retrieve', 'sabotage-removed', 'death-star-completed',
  // Unit movement (#894). Board positions are public, so a system activation
  // and every unit it (or a mission) moves are things both players watch
  // happen; the opponent's board cue draws its routes from these.
  'activate-system', 'move-unit',
  // The Rebel's answers about where the base is: the Rebel gave them, so they
  // may read them back too (#938). The Empire's own copy comes through
  // OWN_INTEL_KINDS; nobody else (a spectator) sees them while the base is hidden.
  'probe-result', 'local-rumors-reveal', 'break-their-will-probe', 'homing-beacon-place',
  'interrogation-droid-named-systems',
  // Both players agreed to it (#934).
  'move-undone',
]);

/** Log kinds whose CONTENT is derived from where the Rebel base is: the base
 *  pick, the setup record, and the answers to base-hunting cards. While the base
 *  is hidden these are never shown to anyone but the Rebel and the side that
 *  earned them (OWN_INTEL_KINDS), even though some are in PUBLIC_LOG_KINDS. */
const BASE_INTEL_KINDS: ReadonlySet<string> = new Set([
  'pick-rebel-base', 'setup', 'probe-result', 'local-rumors-reveal',
  'break-their-will-probe', 'homing-beacon-place', 'interrogation-droid-named-systems',
  'show-no-fear-revealed',
]);

/** Base-hunting answers the Empire PAID for and must be able to read back even
 *  though they name or narrow the hidden base: Long Range Probe's yes/no (#756 —
 *  "the Rebel player must tell you if the Rebel base is in this system"), Local
 *  Rumors and Break Their Will (is it in this region?), Homing Beacon (the
 *  base's region). Exempt ONLY when tagged with the VIEWER'S OWN side: the
 *  viewer played the card, so this can never tell them more than it grants. */
const OWN_INTEL_KINDS: ReadonlySet<string> = new Set([
  'probe-result', 'local-rumors-reveal', 'break-their-will-probe', 'homing-beacon-place',
]);

/** Does this entry say WHERE the hidden base is? Only entries whose content
 *  depends on the base's location do: the base-intel kinds, a reveal-base that
 *  names the current base, or any payload field ABOUT the base (a key mentioning
 *  "base") holding the base's system or a yes. An entry that merely happens to
 *  name the base's system — a unit moving in or out of it, a mission or battle
 *  there, the Empire's own fleet arriving — is ordinary public board activity.
 *
 *  This replaced a substring scrub (drop anything mentioning the base system or
 *  the Rebel Base space) that leaked the very thing it guarded: the public
 *  events that went missing were exactly the ones at the base's system — the
 *  Empire's OWN mission, move or Death Star there vanished from its own log
 *  and its activation report never appeared — so a player could read the base
 *  off the gaps. It also hid public moves into and out of the Rebel Base space,
 *  whose contents are public. The invariant now tested
 *  (test-base-scrub-symmetry): a seat's view is the same whichever system the
 *  base is really in, apart from intel that seat earned. */
function locatesHiddenBase(e: { kind: string; payload?: Record<string, unknown> }, baseSystemId: string | undefined): boolean {
  if (BASE_INTEL_KINDS.has(e.kind)) return true;
  if (e.kind === 'reveal-base') return !!baseSystemId && e.payload?.systemId === baseSystemId;
  return hasBaseField(e.payload, baseSystemId);
}

function hasBaseField(v: unknown, baseSystemId: string | undefined, key = ''): boolean {
  if (Array.isArray(v)) return v.some((x) => hasBaseField(x, baseSystemId, key));
  if (v && typeof v === 'object') {
    return Object.entries(v as Record<string, unknown>).some(([k, x]) => hasBaseField(x, baseSystemId, k));
  }
  if (!/base/i.test(key)) return false;
  return v === true || (!!baseSystemId && v === baseSystemId);
}

/** Per-entry log redaction (replaces the old wipe-the-whole-log stopgap). An
 *  entry is kept if it's a PUBLIC_LOG_KINDS event OR it's tagged with the
 *  viewer's OWN side (their own private actions — e.g. their own draws — which
 *  they already know). Everything else is dropped (default-deny). Then, while
 *  the Rebel base is hidden from this viewer, drop any surviving entry that
 *  says where the base is (locatesHiddenBase) — except the viewer's own
 *  paid-for intel (OWN_INTEL_KINDS). */
export function logEntryVisibleTo(
  e: GameState['turnLog'][number], viewer: Side | null, baseHidden: boolean, baseSystemId: string | undefined,
): boolean {
  const own = viewer != null && (e as { side?: Side }).side === viewer;
  if (!own && !PUBLIC_LOG_KINDS.has(e.kind)) return false;
  // Interrogation Droid is logged under the Rebel, who names the three systems,
  // but naming them TO the Empire is the whole mission (#938).
  const told = own ? OWN_INTEL_KINDS.has(e.kind) : viewer === 'Empire' && e.kind === 'interrogation-droid-named-systems';
  if (baseHidden && !told && locatesHiddenBase(e, baseSystemId)) return false;
  return true;
}

function redactLog(
  log: GameState['turnLog'], viewer: Side | null, baseHidden: boolean, baseSystemId: string | undefined,
): GameState['turnLog'] {
  return log.filter((e) => logEntryVisibleTo(e, viewer, baseHidden, baseSystemId)).map((e) => {
    // Brilliant Strategy and the "draw 3 tactic cards" action cards are public
    // plays, but WHICH cards were drawn is the drawer's hand: others get a count.
    const drew = (e.payload as { drew?: unknown } | undefined)?.drew;
    if (!Array.isArray(drew) || (viewer != null && (e as { side?: Side }).side === viewer)) return e;
    return { ...e, payload: { ...(e.payload as object), drew: hide(drew as string[]) } } as typeof e;
  });
}

/** System-activation reports are public: board positions, including the Rebel
 *  Base space's contents, are visible to both players. While the base is hidden,
 *  one would be dropped only if it said where the base is (none does today; the
 *  check is kept so a future field about the base can't slip through). */
function redactActivationReports(
  reports: GameState['activationReports'], baseHidden: boolean, baseSystemId: string | undefined,
): GameState['activationReports'] {
  if (!reports || !baseHidden) return reports;
  return reports.filter((r) => !hasBaseField(r, baseSystemId));
}

/** Replace every entry with the HIDDEN sentinel, preserving the count. */
function hide(pile: string[]): string[] {
  return pile.map(() => HIDDEN);
}
function hideOpt(pile: string[] | undefined): string[] | undefined {
  return pile ? pile.map(() => HIDDEN) : pile;
}

function redactFaction(f: FactionState, own: boolean): FactionState {
  return {
    ...f,
    // Decks are face-down to everyone — even the owner cannot see deck order.
    actionDeck: hide(f.actionDeck),
    missionDeck: hide(f.missionDeck),
    objectiveDeck: hideOpt(f.objectiveDeck),
    projectDeck: hideOpt(f.projectDeck),
    // Hands are visible only to their owner.
    actionHand: own ? f.actionHand : hide(f.actionHand),
    missionHand: own ? f.missionHand : hide(f.missionHand),
    objectiveHand: own ? f.objectiveHand : hideOpt(f.objectiveHand),
    // The undealt starting cards give away the dealt ones by elimination.
    startingActionDeck: hideOpt(f.startingActionDeck),
    // The action card is faceup; the probe card under it is not.
    armedActionCards: own ? f.armedActionCards : f.armedActionCards?.map(hideArmedProbe),
    heldProbe: own || !f.heldProbe ? f.heldProbe : HIDDEN,
    probeHand: own ? f.probeHand : hideOpt(f.probeHand),
    // Assigned missions: committed leaders are public; the mission is hidden
    // from the opponent until it is revealed/resolved.
    leadersOnMissions: own
      ? f.leadersOnMissions
      : f.leadersOnMissions.map((m) => ({ missionId: HIDDEN, leaderIds: m.leaderIds })),
  };
}

const hideArmedProbe = (a: ArmedActionCard): ArmedActionCard => ({ ...a, probeSystemId: HIDDEN });

/** The open choice, as `viewer` may see it: their own in full, the opponent's
 *  only as "they are deciding X". */
function redactChoice(state: GameState, viewer: Side | null): GameState['pendingChoice'] {
  if (!state.pendingChoice) return undefined;
  const owner: Side = pendingChoiceOwner(state, 'Rebel') ? 'Rebel'
    : pendingChoiceOwner(state, 'Empire') ? 'Empire' : state.currentPlayer;
  if (owner === viewer) return state.pendingChoice;
  // Both sides pick a cinematic tactic card at the same time (#929). The viewer
  // gets their OWN options; nothing about the opponent's pick is in here.
  const early = viewer && earlyCinematicSelect(state, viewer);
  if (early) return early;
  return { kind: 'OpponentChoice', side: owner, waitingFor: waitingFor(state, owner) };
}

/** Tactic cards are held facedown, and cinematic ones are picked facedown and
 *  revealed together: the counts are public, the cards are not. Good Intel is the
 *  one exception — "Rebel player must keep tactic cards faceup". */
function redactCombat(c: CombatState | undefined, viewer: Side | null): CombatState | undefined {
  if (!c) return c;
  const defender: Side = c.attackerSide === 'Rebel' ? 'Empire' : 'Rebel';
  const seen = (side: Side) => side === viewer || (side === 'Rebel' && !!c.flags?.goodIntelActive);
  const picks = c.cinematicSelections;
  const batch = c.startOfCombatBatch;
  return {
    ...c,
    attackerHand: seen(c.attackerSide) ? c.attackerHand : hide(c.attackerHand),
    defenderHand: seen(defender) ? c.defenderHand : hide(c.defenderHand),
    cinematicSelections: picks && Object.fromEntries(
      Object.entries(picks).filter(([key]) => viewer !== null && key.startsWith(`${viewer}:`))),
    startOfCombatBatch: batch && batch.side !== viewer ? { ...batch, remaining: hide(batch.remaining) } : batch,
  };
}

/** Both players see that cards were drawn, not which. */
function redactRefreshReport(r: RefreshReport, viewer: Side | null): RefreshReport {
  if (r.side === viewer) return r;
  return {
    ...r,
    missionsDrawn: { ...r.missionsDrawn, missionIds: hide(r.missionsDrawn.missionIds) },
    probesDrawn: { ...r.probesDrawn, probeIds: hide(r.probesDrawn.probeIds) },
    objectivesDrawn: { ...r.objectivesDrawn, objectiveIds: hide(r.objectivesDrawn.objectiveIds) },
    recruits: r.recruits.map((x) => ({ ...x, cardId: HIDDEN })),
  };
}

/** Produce the redacted GameState a given seat (or a null spectator) is allowed
 *  to see. Pure — never mutates the input. */
/** Probe-derived ruled-out systems for the Empire, computed from the FULL deck
 *  (the deck is hidden in the view, so the UI can't derive this itself). A system
 *  is ruled out once its probe is no longer in the deck (the Empire drew it),
 *  EXCLUDING the actual base — so this never leaks the base. Mirrors the UI's
 *  empireRuledOutSystems(); keep them in sync. */
function computeEmpireProbeRuledOut(state: GameState): SystemId[] {
  const cat = state.catalog;
  if (!cat?.probes || !cat.systems) return [];
  const inDeck = new Set(
    (state.probeDeck ?? []).map((pid) => cat.probes[pid]?.systemId).filter(Boolean) as string[],
  );
  const out = new Set<string>();
  for (const p of Object.values(cat.probes)) {
    if (!p.systemId || inDeck.has(p.systemId) || p.systemId === state.rebelBaseSystemId) continue;
    out.add(p.systemId);
  }
  for (const s of Object.values(cat.systems)) {
    if (s.isCoruscant && s.id !== state.rebelBaseSystemId) out.add(s.id);
  }
  return [...out] as SystemId[];
}

export function redactStateForViewer(state: GameState, viewer: Side | null): GameState {
  // Deep-copy only the mutable board. The static catalog and the turn log /
  // activation reports (filtered by reference below) are shared with `state`:
  // late in a game the log is most of a ~1 MB state, and cloning it was most
  // of the server's per-request CPU (Cloudflare's per-request limit). Treat the
  // returned view as read-only — the server only serialises it.
  const { catalog, turnLog, activationReports, ...board } = state;
  const G = { ...structuredClone(board), catalog, turnLog, activationReports } as GameState;
  const baseHiddenToViewer = viewer !== 'Rebel' && !G.rebelBaseRevealed;
  // The Empire's probe rule-outs must be computed from the real (pre-hide) deck.
  const empireProbeRuledOut = viewer === 'Empire' ? computeEmpireProbeRuledOut(state) : undefined;
  return {
    ...G,
    // RNG / seeds: zero them so a client cannot predict rolls.
    rng: { state: 0 },
    controllerSeeds: { rebel: 0, empire: 0 },
    // Probe deck is face-down. The Empire's deck-derived rule-outs are computed
    // from the real deck above (the hidden deck can't yield them client-side).
    probeDeck: hide(G.probeDeck),
    empireProbeRuledOut,
    baseAnswers: viewer ? baseAnswers(state) : undefined,
    spaceTacticDeck: hide(G.spaceTacticDeck),
    groundTacticDeck: hide(G.groundTacticDeck),
    pendingChoice: redactChoice(state, viewer),
    pendingCombat: redactCombat(G.pendingCombat, viewer),
    pendingNotices: G.pendingNotices?.filter((n) => !n.side || n.side === viewer),
    refreshReports: G.refreshReports?.map((r) => redactRefreshReport(r, viewer)),
    refreshPaused: G.refreshPaused && {
      ...G.refreshPaused,
      pendingRecruitPicks: G.refreshPaused.pendingRecruitPicks?.map((p) =>
        p.side === viewer ? p : { ...p, drawnIds: hide(p.drawnIds) }),
    },
    pendingHandLimitDiscards: G.pendingHandLimitDiscards && {
      ...G.pendingHandLimitDiscards,
      queue: G.pendingHandLimitDiscards.queue.map((q) =>
        q.side === viewer ? q : { ...q, discardable: hide(q.discardable) }),
    },
    pendingArmedReveals: G.pendingArmedReveals && viewer !== 'Empire'
      ? { ...G.pendingArmedReveals, remaining: G.pendingArmedReveals.remaining.map(hideArmedProbe) }
      : G.pendingArmedReveals,
    // Undo (#934): the trail names face-down missions and held cards, so each
    // seat gets only what it may ask for itself. The request is worded for both.
    undoTrail: undefined, undoSeq: undefined, undoHead: undefined, undoRefusedAt: undefined,
    undoOffer: viewer ? undoOffer(state, viewer) : undefined,
    // The viewer's own remaining cards, never in draw order (#922).
    ownDeckLists: viewer ? ownDeckLists(state, viewer) : undefined,
    // The base location, until it is revealed to all.
    rebelBaseSystemId: baseHiddenToViewer ? (HIDDEN as SystemId) : G.rebelBaseSystemId,
    // The 5 Setup base candidates are shown to the Rebel only.
    pendingRebelBasePick: viewer === 'Rebel' ? G.pendingRebelBasePick : undefined,
    // Per-entry log redaction: keep public events for the event banner, drop
    // anything that could leak hidden info (and scrub the base location).
    turnLog: redactLog(G.turnLog, viewer, baseHiddenToViewer, state.rebelBaseSystemId),
    activationReports: redactActivationReports(G.activationReports, baseHiddenToViewer, state.rebelBaseSystemId),
    rebel: redactFaction(G.rebel, viewer === 'Rebel'),
    empire: redactFaction(G.empire, viewer === 'Empire'),
  };
}
