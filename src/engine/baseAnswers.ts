// What the Rebel player has had to say about where the base is (#938): the
// answers forced by Local Rumors, Break Their Will, Long Range Probe, Homing
// Beacon and Interrogation Droid. Read from the game log, so games that began
// before this existed have them too, and nothing extra is stored.
//
// Both players hear every one of these answers, so they are no secret between
// the seats. They stop counting when the base moves.
//
// Display only. The computer players do not read this (the Empire AI reads
// G.empireSearchedRuledOut). Teaching the Empire AI to use them was tried and won
// no more games (SWR_EMPIRE_ANSWERS, rejected 2026-12-30, docs/ab-levers.md).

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
      return systemId ? { card: 'Long-Range Probe', turn, systemId, yes: p.isBase === true } : null;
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
  const out = new Set<SystemId>();
  const answers = baseAnswers(G);
  if (answers.length === 0) return out;
  for (const s of Object.values(G.catalog.systems)) {
    for (const a of answers) {
      const match = a.oneOf ? a.oneOf.includes(s.id) : a.region !== undefined ? s.region === a.region : s.id === a.systemId;
      if (match !== a.yes) { out.add(s.id); break; }
    }
  }
  return out;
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
