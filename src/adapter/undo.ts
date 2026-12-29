// Take-backs in online games (#934). Off unless the game was created with
// undoRule 'ask': then a player may ask to take back their own latest steps, and
// the opponent allows or refuses. docs/online-multiplayer.md "Undo".
//
// What may be taken back is decided when a step is PLAYED, by comparing the state
// before and after it (whyFinal): a step that rolled or shuffled, drew or looked
// at a card, told a player something about the base, or showed either player
// anything hidden is final, and so is everything before it. The check looks at
// what each seat's view newly contains, not at a list of actions, so a new card
// or action is covered without being added here. When in doubt it says final.
//
// The state keeps only the TRAIL (who did what, and whether it is final). The
// earlier position itself comes from the server's stored snapshots, found by
// `undoHead`, the id of the last step in them.

import type { GameState, LogEntry, UndoFinalReason, UndoStep } from '../engine/types';
import type { Side } from '../types';
import type { RebellionAction } from './rebellionAction';
import { redactStateForViewer } from './redact';
import { log, stampLogFrom } from '../engine/log';

/** Steps remembered. The server keeps 20 snapshots, and a request or an answer
 *  uses one too, so this stays well inside that. */
export const UNDO_TRAIL_MAX = 10;

/** Closing a pop-up is not a move: it neither counts as a step nor ends a
 *  request, and either player can do it at any time. */
const NOT_A_STEP: ReadonlySet<RebellionAction['kind']> = new Set(['acknowledgeReport', 'acknowledgeNotices']);

/** Answers about where the base is (the private results of probes and searches). */
const BASE_ANSWER_KINDS: ReadonlySet<string> = new Set([
  'probe-result', 'local-rumors-reveal', 'break-their-will-probe', 'homing-beacon-place',
  'interrogation-droid-named-systems', 'show-no-fear-revealed', 'reveal-base',
]);

type Decks = Record<string, string[] | undefined>;
function decksOf(G: GameState): Decks {
  const out: Decks = { probe: G.probeDeck, space: G.spaceTacticDeck, ground: G.groundTacticDeck };
  for (const [side, f] of [['r', G.rebel], ['e', G.empire]] as const) {
    out[`${side}.action`] = f.actionDeck;
    out[`${side}.mission`] = f.missionDeck;
    out[`${side}.objective`] = f.objectiveDeck;
    out[`${side}.project`] = f.projectDeck;
    out[`${side}.starting`] = f.startingActionDeck;
  }
  return out;
}

/** Cards only their owner may see: hands, and missions lying face down on the
 *  board (one pile per side, since assigning a mission shows nobody the card). */
function hiddenOf(G: GameState): Decks {
  const c = G.pendingCombat;
  const tactics = (side: Side) => !c ? [] : (c.attackerSide === side ? c.attackerHand : c.defenderHand) ?? [];
  const pile = (side: Side) => {
    const f = side === 'Rebel' ? G.rebel : G.empire;
    return [...f.actionHand, ...f.missionHand, ...f.leadersOnMissions.map((m) => m.missionId),
      ...(f.objectiveHand ?? []), ...(f.probeHand ?? []), ...tactics(side)];
  };
  return { Rebel: pile('Rebel'), Empire: pile('Empire') };
}

/** Did any pile lose a card? (Counts copies: two cards can share an id.) */
function lostCard(before: Decks, a: Decks): boolean {
  return Object.entries(before).some(([name, pile]) => {
    const left = new Map<string, number>();
    for (const c of a[name] ?? []) left.set(c, (left.get(c) ?? 0) + 1);
    return (pile ?? []).some((c) => { const n = left.get(c) ?? 0; left.set(c, n - 1); return n < 1; });
  });
}

const idCache = new WeakMap<object, Set<string>>();
function cardIds(G: GameState): Set<string> {
  const c = G.catalog;
  let ids = idCache.get(c);
  if (!ids) {
    ids = new Set([c.missions, c.actions, c.objectives, c.tactics, c.probes].flatMap((x) => Object.keys(x ?? {})));
    idCache.set(c, ids);
  }
  return ids;
}

/** Every card id in a value, wherever it sits. */
function cardsIn(v: unknown, ids: Set<string>): Set<string> {
  const out = new Set<string>();
  const walk = (x: unknown): void => {
    if (typeof x === 'string') { if (ids.has(x)) out.add(x); }
    else if (Array.isArray(x)) x.forEach(walk);
    else if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) { if (ids.has(k)) out.add(k); walk(y); }
  };
  walk(v);
  return out;
}

/** A seat's view without the parts that would drown the comparison: the static
 *  catalog, the owner's list of undrawn cards, and the log (its NEW entries are
 *  compared separately, so a card named in an old entry still counts as shown). */
function comparable(view: GameState): { board: unknown; log: LogEntry[] } {
  const { catalog: _c, ownDeckLists: _o, turnLog, ...board } = view;
  return { board, log: turnLog };
}

/** Systems the Empire knows are not the base, because its troops or loyalty are
 *  there. A step that adds one has told the Empire something even when nothing
 *  happened: had the base been there, it would have been revealed. */
function searched(G: GameState): Set<string> {
  const out = new Set<string>(G.empireSearchedRuledOut ?? []);
  for (const [id, s] of Object.entries(G.map.systems)) {
    if (s.subjugated || s.loyalty === 'imperial'
      || s.units.some((u) => u.side === 'Empire' && G.catalog.unitTypes[u.typeId]?.theater === 'ground')) out.add(id);
  }
  return out;
}

/** Why a step can't be taken back, or undefined when it can. */
export function whyFinal(before: GameState, after: GameState): UndoFinalReason | undefined {
  if (after.isGameOver) return 'over';
  if (before.rng.state !== after.rng.state) return 'dice';
  if (lostCard(decksOf(before), decksOf(after))) return 'cards';
  const ids = cardIds(after);
  // Looking at cards that stay in the deck (Infiltration): they are in the new
  // choice, and in a deck.
  const inChoice = cardsIn(after.pendingChoice, ids);
  if (inChoice.size) {
    const had = cardsIn(before.pendingChoice, ids);
    const decks = new Set(Object.values(decksOf(after)).flatMap((d) => d ?? []));
    if ([...inChoice].some((c) => !had.has(c) && decks.has(c))) return 'cards';
  }
  const fresh = after.turnLog.slice(before.turnLog.length);
  if (!!before.rebelBaseRevealed !== !!after.rebelBaseRevealed || before.rebelBaseSystemId !== after.rebelBaseSystemId
    || fresh.some((e) => BASE_ANSWER_KINDS.has(e.kind))) return 'base';
  if (!before.rebelBaseRevealed) {
    const known = searched(before);
    const probed = redactStateForViewer(before, 'Empire').empireProbeRuledOut ?? [];
    probed.forEach((s) => known.add(s));
    if ([...searched(after)].some((s) => !known.has(s))) return 'base';
  }
  // A card left a hand or was turned up. The name alone may be nothing new (two
  // copies, or a card that came back), so the comparison below would miss it.
  if (lostCard(hiddenOf(before), hiddenOf(after))) return 'shown';
  const notices = new Set((before.pendingNotices ?? []).map((n) => JSON.stringify(n)));
  if ((after.pendingNotices ?? []).some((n) => !notices.has(JSON.stringify(n)))) return 'shown';
  for (const seat of ['Rebel', 'Empire'] as const) {
    const b = comparable(redactStateForViewer(before, seat));
    const a = comparable(redactStateForViewer(after, seat));
    const had = cardsIn(b.board, ids);
    const seen = new Set((b.log).map((e) => e.seq));
    const now = cardsIn([a.board, a.log.filter((e) => !seen.has(e.seq))], ids);
    if ([...now].some((c) => !had.has(c))) return 'shown';
  }
  return undefined;
}

/** What the step was, in words. `label` is for the player who took it. `pub` is
 *  for the opponent they ask, so it may only say what both players can see. */
export function describeStep(G: GameState, a: RebellionAction): { label: string; pub: string } {
  const leader = (id: string) => G.catalog.leaders[id]?.name ?? id;
  const system = (id: string) => id === 'rebel-base-space' ? 'the Rebel Base' : G.catalog.systems[id]?.name ?? id;
  const mission = (id: string) => G.catalog.missions[id]?.name ?? id;
  const both = (s: string) => ({ label: s, pub: s });
  switch (a.kind) {
    case 'pass': return both('Passed');
    case 'skipAssignment': return both('Finished assigning leaders');
    case 'activateSystem': return both(`Moved into ${system(a.targetSystemId)} with ${leader(a.leaderId)}`);
    case 'assignLeader': {
      const who = a.leaderIds.map(leader).join(' and ');
      return { label: `Assigned ${who} to ${mission(a.missionId)}`, pub: `Assigned ${who} to a mission` };
    }
    case 'unassignLeader': return { label: `Took back the leaders on ${mission(a.missionId)}`, pub: 'Took back an assigned leader' };
    case 'resolveDeployUnitPick': return both(`Deployed a unit at ${system(a.systemId)}`);
    case 'declineDeployUnit': return both('Left a unit on the build queue');
    case 'resolveOpposition': return both(a.opposerLeaderId ? `Sent ${leader(a.opposerLeaderId)} to oppose` : 'Chose not to oppose');
    case 'resolveRetreatDecision': return both(a.destSystemId ? `Retreated to ${system(a.destSystemId)}` : 'Stayed in the battle');
    case 'resolveCombatAssignDamage': return both('Assigned damage');
    default: {
      // "resolveRogueSquadronRaidPick" → "Rogue squadron raid". The name of a
      // prompt can give away a held card, so the opponent only hears "a choice".
      const words = a.kind.replace(/^resolve/, '').replace(/(Pick|Offer)$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().trim();
      return { label: words.charAt(0).toUpperCase() + words.slice(1), pub: 'Made a choice' };
    }
  }
}

/** Record a step just played. Called by the adapter on its own fresh copy `after`. */
export function trackStep(before: GameState, after: GameState, action: RebellionAction, side: Side): void {
  if (after.undoRule !== 'ask' || NOT_A_STEP.has(action.kind)) return;
  // Playing on answers an open request: the position it was about is gone.
  delete after.undoRequest;
  // Setup has its own undo buttons, and mission sets are chosen during it.
  if (before.phase === 'Setup') return;
  const id = (before.undoSeq ?? 0) + 1;
  const stop = whyFinal(before, after);
  const step: UndoStep = { id, prev: before.undoHead ?? 0, side, ...describeStep(before, action), ...(stop ? { stop } : {}) };
  after.undoSeq = id;
  after.undoHead = id;
  after.undoTrail = [...(before.undoTrail ?? []), step].slice(-UNDO_TRAIL_MAX);
}

/** Forget the trail: the AI played a seat, so the steps no longer line up. */
export function forgetSteps(G: GameState): void {
  delete G.undoTrail;
  delete G.undoRequest;
}

export type UndoOffer = NonNullable<GameState['undoOffer']>;

/** What `side` could ask for now: its own latest steps, newest first, back to the
 *  first one that is final or the opponent's. */
export function undoOffer(G: GameState, side: Side): UndoOffer | undefined {
  if (G.undoRule !== 'ask' || G.isGameOver || G.phase === 'Setup' || G.undoRequest) return undefined;
  if (G.aiSides?.length) return { steps: [], blocked: 'ai' };
  const trail = G.undoTrail ?? [];
  if (G.undoRefusedAt !== undefined && G.undoRefusedAt === G.undoHead) return { steps: [], blocked: 'refused' };
  const steps: string[] = [];
  for (let i = trail.length - 1; i >= 0 && trail[i].side === side && !trail[i].stop; i--) steps.push(trail[i].label);
  if (steps.length) return { steps };
  const last = trail[trail.length - 1];
  return { steps, blocked: !last ? 'none' : last.side !== side ? 'opponent' : last.stop ?? 'none' };
}

/** Ask to take back the last `count` steps. Mutates G. */
export function askUndo(G: GameState, side: Side, count: number): { ok: boolean; reason?: string } {
  if (G.undoRequest) return { ok: false, reason: 'There is already an undo request.' };
  const offer = undoOffer(G, side);
  if (!offer || !Number.isInteger(count) || count < 1 || count > offer.steps.length) {
    return { ok: false, reason: 'That can no longer be undone.' };
  }
  const steps = (G.undoTrail ?? []).slice(-count);
  G.undoRequest = { by: side, to: steps[0].prev, steps: steps.map((s) => s.pub) };
  return { ok: true };
}

/** The opponent refused, or the asker changed their mind. Either way that
 *  position can't be asked about again, so nobody can be pestered. Mutates G. */
export function closeUndo(G: GameState, side: Side, how: 'refuse' | 'withdraw'): { ok: boolean; reason?: string } {
  const r = G.undoRequest;
  if (!r || (how === 'refuse') !== (r.by !== side)) return { ok: false, reason: 'There is no undo request to answer.' };
  delete G.undoRequest;
  G.undoRefusedAt = G.undoHead ?? 0;
  return { ok: true };
}

/** Turn the stored position `earlier` into the game's next one, after `now`'s
 *  request was allowed. Mutates and returns `earlier`. */
export function restoreFor(earlier: GameState, now: GameState, at: number): GameState {
  const r = now.undoRequest!;
  // Step ids are never reused, or a later undo could find an abandoned position.
  earlier.undoSeq = now.undoSeq;
  delete earlier.undoRequest;
  delete earlier.undoRefusedAt;
  const from = earlier.turnLog.length;
  log(earlier, { kind: 'move-undone', side: r.by, payload: { steps: r.steps.length } });
  stampLogFrom(earlier, from, at);
  return earlier;
}
