// The "Tactics played" strip on the live combat board (#645).
//
// Derived from the turnLog rather than recorded separately: every tactic play
// already logs, so this stays correct for old saves and for every future card
// without a second bookkeeping path. Pulled out of CombatBoardLive into a pure
// function so it can be TESTED — it silently drifted once already: the strip
// listened for the events a cinematic card fires when it is cancelled or has
// no effect, but not the one it fires when it actually PLAYS
// (`cinematic-tactic-play`, which carries `cardId` rather than `card`). A card
// that got cancelled showed on the board while a card that resolved was
// invisible, and a playtester in a cinematic game had to leave the battle and
// read the log to learn what had just hit them.

import type { GameState, LogEntry } from '../engine/types';
import type { Side } from '../types';

export interface PlayedTactic {
  side: Side;
  card: string;
  /** Short human tag: which ability fired and what it did, or 'cancelled' /
   *  'no effect'. Base-game plays get one from baseTacticNote ('+1 damage',
   *  'blocked 2'…); undefined only when the payload says nothing useful. */
  note?: string;
  /** Combat round and theatre it was played in; missing on older logs. */
  round?: number;
  theater?: string;
  /** The log payload, for the full sentence (tacticLines). */
  outcome: 'played' | 'cancelled' | 'no-ability' | 'may-retreat';
  payload: Record<string, unknown>;
}

/** What a base-game tactic DID, read off its `combat-tactic` payload. The strip
 *  used to show base cards by name only, on the theory that the per-attack
 *  detail was on the board too — it isn't on the live board. An AI's Critical
 *  Hit therefore read as a bare "Empire Critical Hit" while one die dealt two
 *  damage, and a playtester reported the second damage as a bug (#905). */
export function baseTacticNote(payload: unknown): string | undefined {
  const p = (payload ?? {}) as {
    bonusDamage?: number; blocked?: number; rerolls?: number; bombardment?: number;
    drew?: unknown[]; suppressesBlock?: boolean; suppressesRetreat?: boolean;
    retreatTransport?: boolean;
  };
  if (p.bonusDamage) return `+${p.bonusDamage} damage`;
  if (p.bombardment !== undefined) return `+${p.bombardment} damage`;
  if (p.blocked) return `blocked ${p.blocked}`;
  if (p.rerolls) return `rerolled ${p.rerolls} ${p.rerolls === 1 ? 'die' : 'dice'}`;
  if (Array.isArray(p.drew)) return `drew ${p.drew.length}`;
  if (p.suppressesBlock) return 'no blocking';
  if (p.suppressesRetreat) return 'no retreat';
  if (p.retreatTransport === false) return 'retreat without transport';
  return undefined;
}

/** Every tactic played in the CURRENT combat at `systemId`, in play order. */
export function playedTacticsFor(turnLog: readonly LogEntry[], systemId: string): PlayedTactic[] {
  let beginIdx = -1;
  for (let i = turnLog.length - 1; i >= 0; i--) {
    const e = turnLog[i];
    if (e.kind === 'combat-begin' && (e.payload as { systemId?: string })?.systemId === systemId) { beginIdx = i; break; }
  }
  if (beginIdx < 0) return [];
  const out: PlayedTactic[] = [];
  const at = (e: LogEntry): Pick<PlayedTactic, 'round' | 'theater' | 'payload'> => {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    return { round: p.round as number | undefined, theater: p.theater as string | undefined, payload: p };
  };
  for (let i = beginIdx + 1; i < turnLog.length; i++) {
    const e = turnLog[i];
    if (e.kind === 'combat-end') break;
    // combat-tactic fires when a base tactic ACTS (reroll/damage). A cinematic
    // tactic that's revealed and then CANCELLED by the opponent, or that has NO
    // applicable ability, logs a different event and would otherwise never show
    // — so the enemy's defensive/cancel card was invisible unless you dug
    // through the log. All are post-reveal, so surfacing them leaks nothing
    // face-down.
    if ((e.kind === 'combat-tactic' || e.kind === 'cinematic-tactic-cancelled'
      || e.kind === 'cinematic-tactic-no-ability') && e.side) {
      const card = (e.payload as { card?: string })?.card;
      if (card) {
        out.push({ side: e.side as Side, card, ...at(e),
          outcome: e.kind === 'cinematic-tactic-cancelled' ? 'cancelled'
            : e.kind === 'cinematic-tactic-no-ability' ? 'no-ability' : 'played',
          note: e.kind === 'cinematic-tactic-cancelled' ? 'cancelled'
            : e.kind === 'cinematic-tactic-no-ability' ? 'no effect'
            : baseTacticNote(e.payload) });
      }
      continue;
    }
    // Escape Plan's top ability is logged by its own kind (it opens a retreat).
    if (e.kind === 'cinematic-escape-plan' && e.side) {
      const card = (e.payload as { card?: string })?.card;
      if (card) out.push({ side: e.side as Side, card, note: 'top · may retreat', outcome: 'may-retreat', ...at(e) });
      continue;
    }
    if (e.kind === 'cinematic-tactic-play' && e.side) {
      const p = e.payload as {
        cardId?: string; ability?: 'primary' | 'secondary';
        dealt?: number; targetDealt?: number; condDealt?: number; destroyed?: string;
        prevent?: { red?: number; black?: number; directHit?: number }; extra?: boolean; gained?: string;
        resolveFirst?: Side;
      };
      if (!p.cardId) continue; // the 'gained a unit' variant names no card
      const bits: string[] = [];
      if (p.ability) bits.push(p.ability === 'primary' ? 'top' : 'bottom');
      const dmg = (p.dealt ?? 0) + (p.targetDealt ?? 0) + (p.condDealt ?? 0);
      if (dmg > 0) bits.push(`${dmg} dmg`);
      if (p.destroyed) bits.push('destroyed a unit');
      if (p.prevent) {
        const pv = [p.prevent.red ? `${p.prevent.red}R` : '', p.prevent.black ? `${p.prevent.black}B` : '',
          p.prevent.directHit ? `${p.prevent.directHit}✶` : ''].filter(Boolean).join('/');
        if (pv) bits.push(`prevent ${pv}`);
      }
      if (p.extra) bits.push('+card');
      // "The Imperials resolve their attacks first" (Draw Their Fire etc.) — the
      // AI's attack then lands with no pause, so without this a player can't
      // tell the order flipped (#795).
      if (p.resolveFirst) bits.push(`${p.resolveFirst} attacks first`);
      out.push({ side: e.side as Side, card: p.cardId, note: bits.join(' · ') || undefined, outcome: 'played', ...at(e) });
    }
  }
  return out;
}

/** Convenience for the board. */
export function playedTacticsForCombat(G: GameState): PlayedTactic[] {
  const sys = G.pendingCombat?.systemId;
  return sys ? playedTacticsFor(G.turnLog, sys) : [];
}

export interface TacticLine {
  side: Side;
  card: string;
  round?: number;
  theater?: string;
  /** What it did, in words: "2 damage to Star Destroyer". */
  text: string;
  /** Played, but its abilities did nothing. */
  fizzled: boolean;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One sentence per played card (#944). A "deal 2" card logs each point the
 *  player placed separately, so its entries are gathered into one line. */
export function tacticLines(G: GameState, played: readonly PlayedTactic[]): TacticLine[] {
  const unit = (id: unknown) => G.catalog.unitTypes[id as string]?.name;
  const the = (s: Side) => (s === 'Rebel' ? 'the Rebels' : 'the Empire');
  const groups: PlayedTactic[][] = [];
  for (const p of played) {
    const last = groups[groups.length - 1];
    const prev = last?.[last.length - 1];
    const samePlay = !!prev && prev.card === p.card && prev.side === p.side && prev.round === p.round
      && prev.payload.targetDealt === 1 && p.payload.targetDealt === 1 && p.round !== undefined;
    if (samePlay) last.push(p); else groups.push([p]);
  }
  return groups.map((g) => {
    const { side, card, round, theater, outcome, note } = g[0];
    const p = g[0].payload;
    const foe: Side = side === 'Rebel' ? 'Empire' : 'Rebel';
    const line = (text: string, fizzled = false): TacticLine => ({ side, card, round, theater, text, fizzled });
    if (outcome === 'cancelled') return line(`cancelled by ${the(foe)}, so it did nothing`, true);
    if (outcome === 'no-ability') return line('discarded without using either ability', true);
    if (outcome === 'may-retreat') return line(`${the(side)} may retreat at once`);
    // Base-game cards already say what they did in a few words.
    if (p.cardId === undefined) return line(note ?? 'played');

    const bits: string[] = [];
    const sum = (k: string) => g.reduce((n, x) => n + ((x.payload[k] as number | undefined) ?? 0), 0);
    const damage = sum('dealt') + sum('targetDealt') + sum('condDealt');
    if (damage > 0) {
      const byType = new Map<string, number>();
      for (const x of g) for (const h of (x.payload.hitUnits as { typeId: string; damage: number }[] | undefined) ?? []) {
        byType.set(h.typeId, (byType.get(h.typeId) ?? 0) + h.damage);
      }
      bits.push(byType.size === 0 ? `${damage} damage`
        : [...byType].map(([t, n]) => `${n} damage to ${unit(t) ?? t}`).join(', '));
    } else if (p.condMet === false) return line('its condition was not met, so it did nothing', true);
    else if ('dealt' in p || 'targetDealt' in p || 'condDealt' in p) return line('nothing it could damage', true);
    if ('destroyed' in p) {
      if (!p.destroyed) return line('nothing it could destroy', true);
      bits.push(`destroyed ${unit(p.destroyedType) ?? unit(p.destroyed) ?? 'a unit'}`);
    }
    if (p.gained) bits.push(`gained ${unit(p.gained) ?? String(p.gained)}`);
    const pv = p.prevent as { red?: number; black?: number; directHit?: number } | undefined;
    if (pv) {
      const w = [pv.red && plural(pv.red, 'red hit'), pv.black && plural(pv.black, 'black hit'),
        pv.directHit && plural(pv.directHit, 'direct hit')].filter(Boolean);
      if (w.length) bits.push(`prevents up to ${w.join(' and ')}`);
    }
    const cancel = p.cancel as { applied?: boolean; note?: string } | undefined;
    if (cancel) {
      bits.push(cancel.applied ? `cancels ${foe === 'Rebel' ? "the Rebels'" : "the Empire's"} card`
        : cancel.note === 'extra card cannot cancel' ? "an extra card can't cancel"
        : 'too late to cancel the other card');
    }
    if (p.resolveFirst) bits.push(`${the(p.resolveFirst as Side)} attack${p.resolveFirst === 'Empire' ? 's' : ''} first`);
    const lock = p.lockDeck as { side?: Side } | undefined;
    if (lock?.side) bits.push(`${the(lock.side)} can't play a ${theater ?? ''} tactic card next round`.replace('  ', ' '));
    if (p.deferredRemoveDamage) bits.push(`removes up to ${p.deferredRemoveDamage} damage after the attacks`);
    if (p.deferredShieldAbsorb) bits.push(`a structure takes up to ${p.deferredShieldAbsorb} of the damage after the attacks`);
    if (p.specialLock) bits.push(`${the(foe)} can't use specials to remove damage this round`);
    if (p.queued === 'end-of-round-capture') bits.push('may capture a leader at the end of the round');
    if (p.queued === 'rogue-one-post-retreat') bits.push('pays off if a unit retreats this round');
    if (p.queued === 'confrontation-end-of-round') bits.push('pays off at the end of the round');
    if (p.extra) bits.push('gives an extra card');
    return line(bits.join('; ') || note || 'played');
  });
}

/** What the Shield Generator gave the Rebel at the start of this round's ground
 *  battle step (#940), or null. `cards` is empty in the base game, where the
 *  drawn cards are the Rebel's secret. */
export function shieldGeneratorDrawForCombat(G: GameState): { count: number; cards: string[] } | null {
  const c = G.pendingCombat;
  if (!c) return null;
  for (let i = G.turnLog.length - 1; i >= 0; i--) {
    const e = G.turnLog[i];
    if (e.kind === 'combat-begin') return null;
    if (e.kind !== 'shield-generator-draw') continue;
    const p = e.payload as { systemId?: string; round?: number; count?: number; retrieved?: string[] };
    return p.systemId === c.systemId && p.round === c.round ? { count: p.count ?? 0, cards: p.retrieved ?? [] } : null;
  }
  return null;
}

export interface PlayedCombatAction {
  side: Side;
  card: string;
  /** typeIds of the units this card destroyed, in order. */
  destroyed: string[];
}

/** Every Start-of-Combat ACTION card played in the CURRENT combat at
 *  `systemId`, with the units it destroyed (#801). The "Units removed" tally
 *  already listed the lost unit, but nothing on the board said WHY — a player
 *  whose Assault Carrier vanished to Baze's Loyalty before round 1 read it as
 *  a dice/tactic bug ("my carrier should still get to shoot"). A played action
 *  card is public (RR "Action Cards": flipped faceup and resolved), so naming
 *  it leaks nothing; what a card DREW or RETRIEVED stays out of this list. */
export function playedCombatActionsFor(turnLog: readonly LogEntry[], systemId: string): PlayedCombatAction[] {
  let beginIdx = -1;
  for (let i = turnLog.length - 1; i >= 0; i--) {
    const e = turnLog[i];
    if (e.kind === 'combat-begin' && (e.payload as { systemId?: string })?.systemId === systemId) { beginIdx = i; break; }
  }
  if (beginIdx < 0) return [];
  const out: PlayedCombatAction[] = [];
  // destroy-unit is logged before the card's effect line and is the only entry
  // that still knows the unit's type once it has left the map.
  const typeOf = new Map<string, string>();
  for (let i = beginIdx + 1; i < turnLog.length; i++) {
    const e = turnLog[i];
    if (e.kind === 'combat-end') break;
    const p = (e.payload ?? {}) as { card?: string; destroyed?: string; unit?: string; typeId?: string };
    if (e.kind === 'destroy-unit' && p.unit && p.typeId) { typeOf.set(p.unit, p.typeId); continue; }
    if (!e.side || !p.card) continue;
    if (e.kind === 'combat-action-card') {
      out.push({ side: e.side as Side, card: p.card, destroyed: [] });
      continue;
    }
    if (e.kind === 'combat-action-card-effect' && p.destroyed) {
      const typeId = typeOf.get(p.destroyed) ?? p.destroyed;
      let entry: PlayedCombatAction | undefined;
      for (let k = out.length - 1; k >= 0; k--) {
        if (out[k].card === p.card && out[k].side === e.side) { entry = out[k]; break; }
      }
      if (!entry) { entry = { side: e.side as Side, card: p.card, destroyed: [] }; out.push(entry); }
      entry.destroyed.push(typeId);
    }
  }
  return out;
}

export function playedCombatActionsForCombat(G: GameState): PlayedCombatAction[] {
  const sys = G.pendingCombat?.systemId;
  return sys ? playedCombatActionsFor(G.turnLog, sys) : [];
}
