import type { GameState, LogEntry, MissionResolutionReport, Side, SystemActivationReport } from './types';

type Effect =
  | { kind: 'placed' | 'destroyed'; system: string; unit: string; count: number }
  | { kind: 'moved'; from: string; system: string; unit: string; count: number }
  | { kind: 'loyalty'; system: string; value: string }
  | { kind: 'captured'; system: string; leader: string }
  | { kind: 'reputation'; value: number };

type Move = { kind: 'move'; leader: string; system: string; moves: SystemActivationReport['moves'] };
type Placement = { kind: 'placement'; system: string; units: { typeId: string; count: number }[] };
type Mission = { kind: 'mission'; system: string; mission: string; leaders: string[];
  result: MissionResolutionReport['result']; effects: Effect[] };
export type BoardAction = (Move | Placement | Mission) & { id: number; side: Side; turn: number };

function publicSystem(G: GameState, system: string): boolean {
  return system !== 'rebel-base-space' && system !== 'rebel-base'
    && (G.rebelBaseRevealed || system !== G.rebelBaseSystemId);
}

// The history contains only facts public when they happened. It is safe to
// serialize to either seat, including after the base is moved or revealed.
function append(G: GameState, side: Side, data: Move | Placement | Mission): number {
  const history = G.boardActions ?? [];
  const id = (history[history.length - 1]?.id ?? 0) + 1;
  G.boardActions = [...history.slice(-63), { ...data, id, side, turn: G.timeMarker }];
  return id;
}

export function recordActivation(G: GameState, report: SystemActivationReport): void {
  if (G.ephemeralSearchClone || !publicSystem(G, report.targetSystemId)
      || report.moves.some(m => !publicSystem(G, m.fromSystemId))) return;
  append(G, report.side, { kind: 'move', leader: report.leaderId, system: report.targetSystemId, moves: report.moves });
}

// Setup placements can be undone and autofill can bypass individual deploy
// events. Summarize the actual public forces once both sides commit.
export function recordCompletedSetup(G: GameState): void {
  if (G.ephemeralSearchClone) return;
  for (const [system, state] of Object.entries(G.map.systems)) {
    if (!publicSystem(G, system)) continue;
    for (const side of ['Rebel', 'Empire'] as const) {
      const counts = new Map<string, number>();
      for (const u of state.units) {
        if (u.side === side) counts.set(u.typeId, (counts.get(u.typeId) ?? 0) + 1);
      }
      if (counts.size) append(G, side, { kind: 'placement', system,
        units: [...counts].map(([typeId, count]) => ({ typeId, count })) });
    }
  }
}

export function queueMissionReport(G: GameState, report: MissionResolutionReport): void {
  (G.missionReports ??= []).push(report);
  const pending = G.pendingMission;
  if (!pending || G.ephemeralSearchClone || !publicSystem(G, report.targetSystemId)) return;
  pending.boardActionId = append(G, report.resolverSide, {
    kind: 'mission', mission: report.missionId, system: report.targetSystemId,
    leaders: report.assignedLeaders ?? pending.leaderIds, result: report.result, effects: [],
  });
}

type Event = Pick<LogEntry, 'kind' | 'side' | 'payload'>;

function missionEffect(event: Event): Effect | undefined {
  const p = event.payload;
  if (!p) return;
  if ((event.kind === 'gain-reputation' || event.kind === 'lose-reputation') && typeof p.newValue === 'number') {
    return { kind: 'reputation', value: p.newValue };
  }
  if (event.kind === 'move-unit' && typeof p.from === 'string' && typeof p.to === 'string' && typeof p.typeId === 'string') {
    return { kind: 'moved', from: p.from, system: p.to, unit: p.typeId, count: 1 };
  }
  if (typeof p.systemId !== 'string') return;
  const system = p.systemId;
  if ((event.kind === 'deploy' || event.kind === 'destroy-unit') && typeof p.typeId === 'string') {
    return { kind: event.kind === 'deploy' ? 'placed' : 'destroyed', system, unit: p.typeId, count: 1 };
  }
  if (event.kind === 'capture-leader' && typeof p.leaderId === 'string') {
    return { kind: 'captured', system, leader: p.leaderId };
  }
  if (p.hiddenUnderSubjugation) return;
  if (event.kind === 'gain-loyalty' && typeof p.newLoyalty === 'string') {
    return { kind: 'loyalty', system, value: p.newLoyalty };
  }
  if (event.kind === 'lose-loyalty' || event.kind === 'remove-loyalty') {
    return { kind: 'loyalty', system, value: 'neutral' };
  }
}

export function recordBoardEffect(G: GameState, event: Event): void {
  if (G.ephemeralSearchClone || G.phase === 'Setup') return;
  const pending = G.pendingMission;
  if (!pending && event.kind !== 'deploy') return;
  const effect = missionEffect(event);
  if (!effect || ('system' in effect && !publicSystem(G, effect.system))
      || (effect.kind === 'moved' && !publicSystem(G, effect.from))) return;
  if (!pending) {
    if (effect.kind === 'placed' && event.side) {
      append(G, event.side, { kind: 'placement', system: effect.system, units: [{ typeId: effect.unit, count: 1 }] });
    }
    return;
  }
  // A prompt can outlive its report. Link to this mission instance only.
  if (!pending.boardActionId) return;
  const history = G.boardActions ?? [];
  const index = history.findIndex(action => action.id === pending.boardActionId);
  const action = history[index];
  if (action?.kind !== 'mission') return;
  const effects = [...action.effects];
  const last = effects[effects.length - 1];
  if ((effect.kind === 'placed' || effect.kind === 'destroyed') && last?.kind === effect.kind
      && last.system === effect.system && last.unit === effect.unit) {
    effects[effects.length - 1] = { ...last, count: last.count + 1 };
  } else if (effect.kind === 'moved' && last?.kind === 'moved' && last.from === effect.from
      && last.system === effect.system && last.unit === effect.unit) {
    effects[effects.length - 1] = { ...last, count: last.count + 1 };
  } else {
    effects.push(effect);
  }
  G.boardActions = [...history.slice(0, index), { ...action, effects }, ...history.slice(index + 1)];
}
