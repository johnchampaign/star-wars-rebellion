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
//   - Every deck's contents/order (face-down to EVERYONE, incl. its owner).
//   - The opponent's hands (action / mission / objective / probe).
//   - The mission id on the opponent's assigned (face-down) missions — the
//     committed leaders are public, the chosen mission is not.
//   - The RNG state + controller seeds (a client that has these could predict
//     future dice rolls).
//   - The turn log: filtered per-entry (redactLog below). DEFAULT-DENY — only
//     a curated allowlist of PUBLIC events (combat, loyalty/reputation, builds,
//     mission reveals, captures, …) plus the VIEWER'S OWN side-tagged entries
//     survive; the codec snapshot, base pick, hand draws, face-down missions,
//     and peeks are dropped, with a base-location scrub on top while hidden.
//
// What's public (kept): leader pools, leaders/units on the board, the Rebel
// Base space contents, eliminated/captured leaders, attachment rings, the build
// queue, all discard piles, reputation/time, loyalty, and empireSearchedRuledOut
// (systems ruled OUT, explicitly not secret).

import type { GameState, FactionState } from '../engine/types';
import type { Side, SystemId } from '../types';

/** Sentinel that replaces a hidden card/system id. Distinct enough that the UI
 *  and tests can detect "this was redacted". */
export const HIDDEN = '__hidden__';

// Log event kinds that are PUBLIC knowledge — both seats witness them by the
// rules of the game (combat, loyalty/subjugation/reputation changes,
// builds/deploys, mission REVEALS and their results, captures/rescues,
// system destruction). DEFAULT-DENY: any kind NOT in this set is dropped from
// the redacted log, so an unclassified or future event can never leak hidden
// info (a hand draw, a face-down mission assignment, the base pick, the codec
// snapshot, a peek effect, …). A second base-location scrub runs on top.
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
  // fetches a mission "does not reveal the mission card to his opponent". A
  // play that names the still-hidden base is dropped by the base scrub below.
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
  'cinematic-shield-absorb',
  'destroy-unit', 'assault-destroy', 'destroy-up-to-health',
  // Loyalty / subjugation / reputation.
  'gain-loyalty', 'lose-loyalty', 'remove-loyalty', 'subjugated',
  'subjugation-cleared', 'liberated', 'gain-reputation', 'lose-reputation',
  // Builds & deploys (build queues are already public in the redacted view).
  'build-queue', 'build-queue-advance', 'build-queue-destroy', 'build-from-icons',
  'brilliant-administrator-built', 'establish-trade-relations-built',
  'temporary-alliance-built', 'deploy', 'deploy-returned-to-queue',
  'deploy-declined-to-queue', 'destroy-system', 'destroyed-system-overflow',
  // Leaders going public: revealed base, captures, rescues, eliminations.
  'reveal-base', 'capture-leader', 'rescue-leader', 'auto-rescue',
  'eliminate-leader', 'leader-flipped', 'return-leader', 'leader-replaced',
  'refresh-retrieve', 'sabotage-removed', 'death-star-completed',
  // Unit movement (#894). Board positions are public, so a system activation
  // and every unit it (or a mission) moves are things both players watch
  // happen; the opponent's board cue draws its routes from these. A move that
  // names the still-hidden base or the Rebel Base space is dropped by the base
  // scrub below, exactly like the activation report.
  'activate-system', 'move-unit',
]);

/** Log kinds whose payload a side PAID for and must be able to read back, even
 *  though it names the still-hidden Rebel base. The base scrub below is a blunt
 *  substring match, so without this exemption a SUCCESSFUL Long Range Probe was
 *  the one outcome the Empire never got told about: "the Rebel player must tell
 *  you if the Rebel base is in this system" (assets/missions.json), and the yes
 *  answer names the base — so the Empire's own log entry was dropped, leaving
 *  only `mission-unopposed` + `mission-discard` and no answer anywhere in the
 *  interface (#756). A miss survived the scrub, so only a correct guess was
 *  silently swallowed. Exempt ONLY entries tagged with the VIEWER'S OWN side:
 *  the Empire chose that system itself, so this can never tell them anything
 *  the card doesn't already grant. */
const OWN_INTEL_KINDS: ReadonlySet<string> = new Set([
  'probe-result', // Long Range Probe's yes/no answer.
]);

/** Per-entry log redaction (replaces the old wipe-the-whole-log stopgap). An
 *  entry is kept if it's a PUBLIC_LOG_KINDS event OR it's tagged with the
 *  viewer's OWN side (their own private actions — e.g. their own draws — which
 *  they already know). Everything else is dropped (default-deny). Then, while
 *  the Rebel base is hidden from this viewer, drop any surviving entry that
 *  names the secret base system or the Rebel-Base staging space — except the
 *  viewer's own paid-for intel (OWN_INTEL_KINDS). */
export function logEntryVisibleTo(
  e: GameState['turnLog'][number], viewer: Side | null, baseHidden: boolean, baseSystemId: string | undefined,
): boolean {
  const own = viewer != null && (e as { side?: Side }).side === viewer;
  if (!own && !PUBLIC_LOG_KINDS.has(e.kind)) return false;
  if (baseHidden && !(own && OWN_INTEL_KINDS.has(e.kind))) {
    const s = JSON.stringify(e);
    if (s.includes('rebel-base') || (baseSystemId && s.includes(baseSystemId))) return false;
  }
  return true;
}

function redactLog(
  log: GameState['turnLog'], viewer: Side | null, baseHidden: boolean, baseSystemId: string | undefined,
): GameState['turnLog'] {
  return log.filter((e) => logEntryVisibleTo(e, viewer, baseHidden, baseSystemId));
}

/** System-activation reports are public (board positions are visible to both),
 *  EXCEPT one that names the still-hidden Rebel base / base-staging space — its
 *  target or a source system would leak the base location. While the base is
 *  hidden from this viewer, drop any such report entirely. */
function redactActivationReports(
  reports: GameState['activationReports'], baseHidden: boolean, baseSystemId: string | undefined,
): GameState['activationReports'] {
  if (!reports || !baseHidden) return reports;
  return reports.filter((r) => {
    const s = JSON.stringify(r);
    return !(s.includes('rebel-base') || (baseSystemId ? s.includes(baseSystemId) : false));
  });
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
    probeHand: own ? f.probeHand : hideOpt(f.probeHand),
    // Assigned missions: committed leaders are public; the mission is hidden
    // from the opponent until it is revealed/resolved.
    leadersOnMissions: own
      ? f.leadersOnMissions
      : f.leadersOnMissions.map((m) => ({ missionId: HIDDEN, leaderIds: m.leaderIds })),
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
