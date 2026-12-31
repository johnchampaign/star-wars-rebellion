// Board cues for the opponent's last actions (#894).
//
// "When the opponent acts, I sometimes see a changed board and have to open the
// log to work out what happened." This module turns the PUBLIC turn log into a
// short list of cues — one per opponent action since the viewer last acted —
// that the board draws as routes, placements and mission outcomes, with a
// caption per cue.
//
// Pure and React-free so a script can test it. It reads only what the viewer
// is entitled to see: every entry passes the same visibility rule the online
// server applies (redact.ts `logEntryVisibleTo`), so a single-player game shows
// exactly what an online opponent would — never the hidden base, a face-down
// mission, a hand, or a private draw. Online the log is already redacted; the
// second pass is a no-op there.
//
// It is built from logged EFFECTS, not from the mission/activation reports:
// reports are queued before a mission's effect or follow-up choice resolves,
// and are shifted off once acknowledged, while the log records what actually
// happened and stays put — so a cue can be replayed after a reload.

import { answerOf, answerText } from '../engine/baseAnswers';
import type { GameState, LogEntry, SystemId } from '../engine/types';
import type { Side } from '../types';
import { logEntryVisibleTo } from '../adapter/redact';

export type CueArrow = {
  from: SystemId | string;
  to: SystemId | string;
  /** "3 TIE Fighters, 1 Star Destroyer" */
  label: string;
  kind: 'move' | 'retreat';
};

export type CueMark = {
  systemId: SystemId | string;
  /** Short on-board text, e.g. "+2 Stormtroopers" or "now Imperial". */
  label: string;
  kind: 'placed' | 'queued' | 'loyalty' | 'subjugated' | 'liberated' | 'destroyed' | 'captured'
    | 'battle' | 'mission' | 'leader' | 'base';
};

export type OpponentCue = {
  /** seq (or log index) of the entry that opened the action — stable key. */
  key: number;
  kind: 'move' | 'mission' | 'card' | 'pass' | 'refresh';
  side: Side;
  /** One-line caption: "Darth Vader activated Corellia". */
  title: string;
  /** Further caption lines: outcome and public effects, in order. */
  details: string[];
  /** The system the action was aimed at, if any (gets the step number). */
  targetSystemId?: SystemId | string;
  /** Action cards the opponent played in this action. A played card is faceup,
   *  so the panel prints what it says (#925). */
  cardIds: string[];
  arrows: CueArrow[];
  marks: CueMark[];
};

export type OpponentCueRun = {
  side: Side;
  cues: OpponentCue[];
  /** Key of the first cue — identifies the run for "already shown" tracking. */
  key: number;
  /** True when the viewer has not acted since (the run is the latest news). */
  fresh: boolean;
};

/** Actions that open a cue group when taken by a side. */
const ACTION_KINDS = new Set(['activate-system', 'reveal-mission', 'action-card-play', 'pass']);
/** The viewer's own entries that mean "the viewer took a turn" — they close a run. */
const VIEWER_TURN_KINDS = new Set(['activate-system', 'reveal-mission', 'action-card-play', 'pass', 'assign-leader']);
/** Action cards played in the middle of something else (a mission being
 *  resolved, a battle) rather than as an action of their own. */
const INLINE_CARD_TIMINGS = new Set(['Special', 'StartOfCombat']);

type Named = {
  sys: (id: string) => string;
  ldr: (id: string) => string;
  unit: (id: string, n: number) => string;
  mis: (id: string) => string;
  act: (id: string) => string;
};

function namer(G: GameState): Named {
  const c = G.catalog;
  return {
    sys: (id) => id === 'rebel-base-space' ? 'the Rebel Base' : (c.systems[id]?.name ?? id),
    ldr: (id) => c.leaders[id]?.name ?? id,
    unit: (id, n) => {
      const name = c.unitTypes?.[id]?.name ?? id;
      return n === 1 ? `1 ${name}` : `${n} ${/s$/.test(name) ? name : `${name}s`}`;
    },
    mis: (id) => c.missions[id]?.name ?? id,
    act: (id) => c.actions[id]?.name ?? id,
  };
}

function countLabel(n: Named, counts: Map<string, number>): string {
  return [...counts.entries()].map(([t, k]) => n.unit(t, k)).join(', ');
}

const keyOf = (e: LogEntry, i: number) => (typeof e.seq === 'number' ? e.seq : i);
const pl = (e: LogEntry) => (e.payload ?? {}) as Record<string, unknown>;

/** `head` is the position in `entries` of the entry that opened the group. An
 *  activation's unit moves (and anything they triggered — a subjugation, the
 *  base being found) are logged BEFORE its activate-system entry, so they are
 *  pulled into the activation's group ahead of its head. */
type Group = { owner: 'opp' | 'viewer' | 'refresh'; start: number; head: number; entries: LogEntry[]; idx: number[] };

/** The entries this viewer may see, in order. */
export function visibleLog(G: GameState, viewer: Side): LogEntry[] {
  const baseHidden = viewer !== 'Rebel' && !G.rebelBaseRevealed;
  return (G.turnLog ?? []).filter((e) => e.kind !== 'state'
    && logEntryVisibleTo(e, viewer, baseHidden, G.rebelBaseSystemId));
}

function groupLog(log: LogEntry[], viewer: Side): Group[] {
  const groups: Group[] = [];
  let cur: Group | null = null;
  // A card the opponent plays IN RESPONSE, while the viewer's own action is
  // resolving (Undercover, Noble Sacrifice during the viewer's mission), is
  // news and gets its own cue — but the viewer's action keeps its result: only
  // entries tagged with the opponent's side follow the card (#894 replay: the
  // Empire's own capture was filed under the Rebel's Undercover).
  let resp: Group | null = null;
  for (let i = 0; i < log.length; i++) {
    const e = log[i];
    const isRefresh = e.kind === 'phase' && pl(e).phase === 'Refresh';
    // A mid-action card (Blindside on the opponent's own mission, One in a
    // Million in a battle) belongs to the action it was played in; it never
    // starts one, and a card the viewer plays that way is not the viewer's turn.
    const inlineCard = e.kind === 'action-card-play' && INLINE_CARD_TIMINGS.has(pl(e).timing as string);
    const opens = !inlineCard && (isRefresh || (e.side && (e.side === viewer ? VIEWER_TURN_KINDS : ACTION_KINDS).has(e.kind)));
    if (inlineCard && e.side !== viewer && cur?.owner === 'viewer') {
      resp = { owner: 'opp', start: i, head: 0, entries: [e], idx: [i] };
      groups.push(resp);
      continue;
    }
    if (resp && !opens && e.kind !== 'phase' && e.side && e.side !== viewer) {
      resp.entries.push(e); resp.idx.push(i);
      continue;
    }
    const prevResp = resp;
    if (opens || e.kind === 'phase') resp = null;
    if (opens) {
      const next: Group = { owner: isRefresh ? 'refresh' : e.side === viewer ? 'viewer' : 'opp', start: i, head: 0, entries: [], idx: [] };
      if (e.kind === 'activate-system') {
        // Walk back to the first unit this activation moved into its target.
        const target = pl(e).targetSystemId;
        let s = i;
        for (let j = i - 1; j >= 0; j--) {
          const b = log[j];
          if (b.kind === 'phase' || (b.side && (ACTION_KINDS.has(b.kind) || VIEWER_TURN_KINDS.has(b.kind)))) break;
          if (b.kind === 'move-unit') { if (pl(b).to === target) s = j; else break; }
        }
        if (s < i) {
          // The pre-entries may sit in the last group, in a response card's
          // group (its side's moves), or in none (after a phase marker).
          const taken = new Set<number>();
          for (const src of [cur, prevResp]) {
            while (src && src.idx.length && src.idx[src.idx.length - 1] >= s && src.idx[src.idx.length - 1] !== src.start) {
              taken.add(src.idx[src.idx.length - 1]);
              src.entries.pop(); src.idx.pop();
            }
          }
          for (let j = s; j < i; j++) {
            if (taken.has(j) || !(cur?.idx.includes(j) || prevResp?.idx.includes(j))) { next.entries.push(log[j]); next.idx.push(j); }
          }
        }
        next.head = next.entries.length;
      }
      cur = next;
      groups.push(cur);
    } else if (e.kind === 'phase') {
      cur = null; // Assignment / Command start: nothing after it belongs to the last action
      continue;
    }
    if (cur) { cur.entries.push(e); cur.idx.push(i); }
  }
  return groups;
}

function buildCue(G: GameState, n: Named, g: Group, opp: Side): OpponentCue | null {
  const head = g.entries[g.head];
  const p = pl(head);
  const cue: OpponentCue = {
    key: keyOf(head, g.idx[g.head]), kind: 'refresh', side: opp, title: '', details: [], cardIds: [], arrows: [], marks: [],
  };
  if (g.owner === 'refresh') {
    cue.title = 'Refresh';
  } else if (head.kind === 'activate-system') {
    cue.kind = 'move';
    const target = p.targetSystemId as string;
    cue.targetSystemId = target;
    cue.title = `${n.ldr(p.leaderId as string)} activated ${n.sys(target)}`;
    let moves = p.moves as { fromSystemId: string; units: { typeId: string; count: number }[] }[] | undefined;
    if (!moves) {
      // Older log entries carry no per-origin groups: rebuild them from the
      // unit moves logged just before the activation.
      const by = new Map<string, Map<string, number>>();
      for (const b of g.entries.slice(0, g.head)) {
        if (b.kind !== 'move-unit') continue;
        const mp = pl(b);
        const m = by.get(mp.from as string) ?? new Map<string, number>();
        m.set(mp.typeId as string, (m.get(mp.typeId as string) ?? 0) + 1);
        by.set(mp.from as string, m);
      }
      moves = [...by.entries()].map(([fromSystemId, m]) => ({
        fromSystemId, units: [...m.entries()].map(([typeId, count]) => ({ typeId, count })),
      }));
    }
    for (const mv of moves) {
      const counts = new Map(mv.units.map((u) => [u.typeId, u.count] as [string, number]));
      const label = countLabel(n, counts);
      cue.arrows.push({ from: mv.fromSystemId, to: target, label, kind: 'move' });
      cue.details.push(`${label} from ${n.sys(mv.fromSystemId)}`);
    }
    if (moves.length === 0) cue.details.push('No units moved');
    cue.marks.push({ systemId: target, label: n.ldr(p.leaderId as string), kind: 'leader' });
  } else if (head.kind === 'reveal-mission') {
    cue.kind = 'mission';
    const target = p.targetSystemId as string;
    cue.targetSystemId = target;
    const leaders = (p.leaderIds as string[] | undefined) ?? [];
    cue.title = `Mission “${n.mis(p.missionId as string)}”`
      + (leaders.length ? ` (${leaders.map(n.ldr).join(' & ')})` : '')
      + ` at ${n.sys(target)}`;
  } else if (head.kind === 'action-card-play') {
    cue.kind = 'card';
    const id = (p.cardId ?? p.card) as string | undefined;
    if (id) cue.cardIds.push(id);
    if (typeof p.systemId === 'string') cue.targetSystemId = p.systemId;
    // The leader the card put on the board, and where: "destroyed 2 units"
    // means little without it (#925, Ambush).
    cue.title = `Played “${id ? n.act(id) : 'an action card'}”`
      + (typeof p.leaderId === 'string' ? ` (${n.ldr(p.leaderId)})` : '')
      + (typeof p.systemId === 'string' ? ` at ${n.sys(p.systemId)}` : '');
  } else if (head.kind === 'pass') {
    cue.kind = 'pass';
    cue.title = 'Passed (done for the round)';
  }

  // Effects, in the order they happened.
  let inCombat = false;
  const missionMoves = new Map<string, Map<string, number>>(); // "from>to" -> type -> n
  const placed = new Map<string, Map<string, number>>();       // system -> type -> n
  const queued = new Map<string, Map<string, number>>();
  const destroyed = new Map<string, Map<string, number>>();
  const bump = (m: Map<string, Map<string, number>>, k: string, t: string) => {
    const inner = m.get(k) ?? new Map<string, number>();
    inner.set(t, (inner.get(t) ?? 0) + 1); m.set(k, inner);
  };
  let outcome: string | null = null;
  for (let j = 0; j < g.entries.length; j++) {
    if (j === g.head) continue;
    const e = g.entries[j];
    const q = pl(e);
    const sys = q.systemId as string | undefined;
    switch (e.kind) {
      case 'mission-roll': {
        const a = q.attacker as { total?: number; successes?: number } | undefined;
        const o = q.opposer as { successes?: number } | undefined;
        outcome = `${q.result === 'success' ? 'Succeeded' : 'Failed'} (${a?.total ?? a?.successes ?? 0} vs ${o?.successes ?? 0})`;
        break;
      }
      case 'mission-unopposed': outcome = 'Succeeded (unopposed)'; break;
      case 'action-card-play': {
        // A card the opponent played inside this action (e.g. Blindside on
        // its own mission). The viewer's own cards are not news to them.
        const id = (q.cardId ?? q.card) as string | undefined;
        if (e.side === opp && id) { cue.details.push(`Played “${n.act(id)}”`); cue.cardIds.push(id); }
        break;
      }
      case 'combat-action-card': {
        const id = (q.cardId ?? q.card) as string | undefined;
        if (e.side === opp && id && !cue.cardIds.includes(id)) { cue.details.push(`Played “${n.act(id)}”`); cue.cardIds.push(id); }
        break;
      }
      case 'combat-begin': inCombat = true; break;
      case 'combat-end': {
        inCombat = false;
        const w = q.winner as string | null;
        cue.details.push(`Battle at ${n.sys(q.systemId as string)}: ${w && w !== 'draw' ? `${w} won` : 'no winner'}`);
        cue.marks.push({ systemId: q.systemId as string, label: w && w !== 'draw' ? `battle: ${w} won` : 'battle', kind: 'battle' });
        break;
      }
      case 'combat-retreat': {
        const units = (q.units as number) ?? 0;
        const who = e.side ?? '';
        cue.arrows.push({ from: q.from as string, to: q.to as string, kind: 'retreat',
          label: `${who} retreat${units ? ` (${units} unit${units === 1 ? '' : 's'})` : ''}` });
        cue.details.push(`${who} retreated from ${n.sys(q.from as string)} to ${n.sys(q.to as string)}`);
        break;
      }
      case 'move-unit':
        // An activation's own moves are drawn from its route groups above.
        if (!inCombat && !(cue.kind === 'move' && j < g.head)) bump(missionMoves, `${q.from}>${q.to}`, q.typeId as string);
        break;
      case 'deploy':
        if (e.side === opp && sys) bump(placed, sys, q.typeId as string);
        break;
      case 'deploy-undone': {
        // The opponent took a placement back: don't show a unit that isn't there.
        const inner = e.side === opp && sys ? placed.get(sys) : undefined;
        const have = inner?.get(q.typeId as string) ?? 0;
        if (inner && have > 0) {
          if (have === 1) inner.delete(q.typeId as string); else inner.set(q.typeId as string, have - 1);
          if (inner.size === 0) placed.delete(sys!);
        }
        break;
      }
      case 'build-queue':
        if (e.side === opp) bump(queued, (q.sourceSystemId as string) ?? '', q.typeId as string);
        break;
      case 'destroy-unit':
        if (!inCombat && sys) bump(destroyed, sys, q.typeId as string);
        break;
      case 'gain-loyalty': {
        const nl = q.newLoyalty as string;
        const word = nl === 'imperial' ? 'Imperial' : 'Rebel';
        cue.details.push(`${n.sys(sys!)} is now ${word}-loyal`);
        cue.marks.push({ systemId: sys!, label: `now ${word}`, kind: 'loyalty' });
        break;
      }
      case 'remove-loyalty':
      case 'lose-loyalty': {
        cue.details.push(`${n.sys(sys!)} lost its loyalty (now neutral)`);
        cue.marks.push({ systemId: sys!, label: 'now neutral', kind: 'loyalty' });
        break;
      }
      // The Rebel had to answer; say what the Empire now knows (#938).
      case 'local-rumors-reveal':
      case 'break-their-will-probe':
      case 'probe-result': {
        const a = answerOf(e);
        if (a) cue.details.push(`You had to answer: ${answerText(G, a)}`);
        break;
      }
      case 'subjugated':
        cue.details.push(`${n.sys(sys!)} is subjugated`);
        cue.marks.push({ systemId: sys!, label: 'subjugated', kind: 'subjugated' });
        break;
      case 'liberated':
        cue.details.push(`${n.sys(sys!)} was liberated`);
        cue.marks.push({ systemId: sys!, label: 'liberated', kind: 'liberated' });
        break;
      case 'capture-leader':
        cue.details.push(`Captured ${n.ldr(q.leaderId as string)}${sys ? ` at ${n.sys(sys)}` : ''}`);
        if (sys) cue.marks.push({ systemId: sys, label: `captured ${n.ldr(q.leaderId as string)}`, kind: 'captured' });
        break;
      case 'rescue-leader':
        cue.details.push(`${n.ldr(q.leaderId as string)} was rescued`);
        break;
      case 'eliminate-leader':
        cue.details.push(`${n.ldr(q.leaderId as string)} was eliminated`);
        break;
      case 'destroy-system':
        cue.details.push(`${n.sys(sys!)} was destroyed`);
        cue.marks.push({ systemId: sys!, label: 'destroyed', kind: 'destroyed' });
        break;
      case 'reveal-base':
        cue.details.push(`The Rebel base is revealed at ${n.sys(sys!)}`);
        cue.marks.push({ systemId: sys!, label: 'Rebel base!', kind: 'base' });
        break;
      case 'gain-reputation':
      case 'lose-reputation':
        cue.details.push(`The Rebels ${e.kind === 'gain-reputation' ? 'gain' : 'lose'} 1 reputation (marker now ${q.newValue})`);
        break;
      default: break;
    }
  }
  if (outcome) cue.details.unshift(outcome);
  if (cue.kind === 'mission' && cue.targetSystemId) {
    cue.marks.push({ systemId: cue.targetSystemId, label: n.mis(p.missionId as string), kind: 'mission' });
  }
  for (const [k, m] of missionMoves) {
    const [from, to] = k.split('>');
    const label = countLabel(n, m);
    cue.arrows.push({ from, to, label, kind: 'move' });
    cue.details.push(`${label} moved ${n.sys(from)} → ${n.sys(to)}`);
  }
  for (const [s, m] of placed) {
    const label = `+${countLabel(n, m)}`;
    cue.marks.push({ systemId: s, label, kind: 'placed' });
    cue.details.push(`${label} placed at ${n.sys(s)}`);
  }
  for (const [s, m] of queued) {
    const label = countLabel(n, m);
    if (s && s !== 'rebel-base') cue.marks.push({ systemId: s, label: `queued: ${label}`, kind: 'queued' });
    cue.details.push(`Build queue: ${label}${s && s !== 'rebel-base' ? ` (from ${n.sys(s)})` : ''}`);
  }
  for (const [s, m] of destroyed) {
    const label = countLabel(n, m);
    cue.marks.push({ systemId: s, label: `−${label}`, kind: 'destroyed' });
    cue.details.push(`Destroyed: ${label} at ${n.sys(s)}`);
  }
  // A Refresh only matters here for what the opponent put on the board or queue.
  if (cue.kind === 'refresh' && cue.marks.length === 0 && cue.details.length === 0) return null;
  return cue;
}

/** The opponent's most recent run of actions as board cues: every opponent
 *  action (and Refresh placement) since the viewer's last turn — or, if the
 *  viewer has acted since, the run before that, flagged not `fresh`. Returns
 *  null when the opponent has done nothing visible yet. */
export function lastOpponentCues(G: GameState, viewer: Side): OpponentCueRun | null {
  const opp: Side = viewer === 'Rebel' ? 'Empire' : 'Rebel';
  const log = visibleLog(G, viewer);
  const groups = groupLog(log, viewer);
  const n = namer(G);
  let end = groups.length;
  let fresh = true;
  while (end > 0) {
    // Skip the viewer's own trailing turns.
    while (end > 0 && groups[end - 1].owner === 'viewer') { end--; fresh = false; }
    let start = end;
    while (start > 0 && groups[start - 1].owner !== 'viewer') start--;
    const cues = groups.slice(start, end)
      .map((g) => buildCue(G, n, g, opp))
      .filter((c): c is OpponentCue => !!c);
    if (cues.length > 0) return { side: opp, cues, key: cues[0].key, fresh };
    end = start;
    fresh = false;
  }
  return null;
}
