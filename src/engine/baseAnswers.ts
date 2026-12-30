// What the Rebel player has had to say about where the base is (#938): the
// answers forced by Local Rumors, Break Their Will, Long Range Probe, Homing
// Beacon and Interrogation Droid. Read from the game log, so games that began
// before this existed have them too, and nothing extra is stored.
//
// Both players hear every one of these answers, so they are no secret between
// the seats. They stop counting when the base moves.
//
// The players' screens read this. The Empire AI reads G.empireSearchedRuledOut,
// plus these answers when SWR_EMPIRE_ANSWERS is on (see empireAnswersRuledOut).

import type { GameState, LogEntry } from './types';
import type { SystemId } from '../types';

export type BaseAnswer = {
  card: string;
  turn: number;
  /** The base is (yes) or is not (no) in this one system… */
  systemId?: SystemId;
  /** …or in this region. `systemId` is then the system that was asked about. */
  region?: number;
  yes: boolean;
  /** Interrogation Droid: the base is one of these. */
  oneOf?: SystemId[];
  /** Homing Beacon: the leader who was set down in the base's region. */
  leaderId?: string;
};

/** One log entry as an answer, or null when it isn't one. */
export function answerOf(e: LogEntry): BaseAnswer | null {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const turn = e.turn;
  const systemId = p.systemId as SystemId | undefined;
  switch (e.kind) {
    case 'probe-result':
      return systemId ? { card: 'Long Range Probe', turn, systemId, yes: p.isBase === true } : null;
    case 'local-rumors-reveal':
    case 'break-their-will-probe':
      return typeof p.region === 'number'
        ? { card: e.kind === 'local-rumors-reveal' ? 'Local Rumors' : 'Break Their Will', turn, systemId, region: p.region, yes: p.baseInRegion === true }
        : null;
    case 'homing-beacon-place':
      return typeof p.regionRevealed === 'number'
        ? { card: 'Homing Beacon', turn, systemId, region: p.regionRevealed, yes: true, leaderId: p.leaderId as string | undefined }
        : null;
    case 'interrogation-droid-named-systems':
      return Array.isArray(p.named) ? { card: 'Interrogation Droid', turn, yes: true, oneOf: p.named as SystemId[] } : null;
    default:
      return null;
  }
}

/** Every answer that still holds, oldest first. Online the page can't see when
 *  the base moved, so the server works this out and sends it (redact.ts). */
export function baseAnswers(G: GameState): BaseAnswer[] {
  if (G.baseAnswers) return G.baseAnswers;
  if (G.rebelBaseRevealed) return [];
  const out: BaseAnswer[] = [];
  const log = G.turnLog ?? [];
  for (let i = log.length - 1; i >= 0; i--) {
    if (log[i].kind === 'rapid-mobilization-base-established') break;
    const a = answerOf(log[i]);
    if (a) out.unshift(a);
  }
  return out;
}

/** Systems those answers rule out. */
export function ruledOutByAnswers(G: GameState): Set<SystemId> {
  return ruledOutBy(G, baseAnswers(G));
}

function ruledOutBy(G: GameState, answers: BaseAnswer[]): Set<SystemId> {
  const out = new Set<SystemId>();
  if (answers.length === 0) return out;
  for (const s of Object.values(G.catalog.systems)) {
    for (const a of answers) {
      const match = a.oneOf ? a.oneOf.includes(s.id) : a.region !== undefined ? s.region === a.region : s.id === a.systemId;
      if (match !== a.yes) { out.add(s.id); break; }
    }
  }
  return out;
}

/** SWR_EMPIRE_ANSWERS (#938): the AI Empire also uses what the Rebel had to say
 *  about the base. Without it the AI knows only the "no" answers that rule out
 *  one system: a "yes" from Long Range Probe, either answer from Break Their Will
 *  or Local Rumors and Homing Beacon's region all go unused, and it keeps
 *  searching worlds it has been told are empty. OFF until its A/B is in; the
 *  shipping rule is in docs/ab-levers.md. SWR_EMPIRE_ANSWERS=1 turns it on. */
export const EMPIRE_ANSWERS_ENABLED: boolean = (() => {
  try { const v = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.SWR_EMPIRE_ANSWERS; if (v === '1') return true; if (v === '0') return false; } catch { /* browser */ }
  return false;
})();

const NONE: ReadonlySet<SystemId> = new Set<SystemId>();
const answersMemo = new WeakMap<LogEntry[], { len: number; answers: BaseAnswer[]; out: ReadonlySet<SystemId> }>();
/** Worlds the answers rule out, for the AI Empire; empty with the lever off. The
 *  search asks thousands of times a move, so only new log entries are read. */
export function empireAnswersRuledOut(G: GameState): ReadonlySet<SystemId> {
  if (!EMPIRE_ANSWERS_ENABLED || G.rebelBaseRevealed) return NONE;
  const log = G.turnLog ?? [];
  let m = answersMemo.get(log);
  if (!m || m.len > log.length) { m = { len: 0, answers: [], out: NONE }; answersMemo.set(log, m); }
  if (m.len === log.length) return m.out;
  let changed = false;
  for (; m.len < log.length; m.len++) {
    const e = log[m.len];
    if (e.kind === 'rapid-mobilization-base-established') { changed = changed || m.answers.length > 0; m.answers = []; continue; }
    const a = answerOf(e);
    if (a) { m.answers.push(a); changed = true; }
  }
  if (changed) m.out = ruledOutBy(G, m.answers);
  return m.out;
}

/** The answer as a sentence, the same for both players. */
export function answerText(G: GameState, a: BaseAnswer): string {
  const sys = (id: SystemId | undefined) => (id ? G.catalog.systems[id]?.name ?? id : 'that system');
  const is = a.yes ? 'IS' : 'is NOT';
  if (a.oneOf) return `the Rebel base is at one of ${a.oneOf.map(sys).join(', ')}`;
  if (a.leaderId) return `${G.catalog.leaders[a.leaderId]?.name ?? a.leaderId} was placed at ${sys(a.systemId)}, so the Rebel base IS in that region (Region ${a.region})`;
  if (a.region !== undefined) return `the Rebel base ${is} in ${sys(a.systemId)}'s region (Region ${a.region})`;
  return `the Rebel base ${is} at ${sys(a.systemId)}`;
}
