import { useEffect, useId, useState, type ReactNode } from 'react';
import type { BoardAction } from '../engine/boardActions';
import type { GameCatalog, Side } from '../engine/types';
import type { System } from '../types';

function describe(action: BoardAction, catalog: GameCatalog): string {
  const system = (id: string) => catalog.systems[id]?.name ?? id;
  const unit = (id: string) => catalog.unitTypes[id]?.name ?? id;
  const leader = (id: string) => catalog.leaders[id]?.name ?? id;
  if (action.kind === 'placement') {
    const additions = action.units.map(u => `+${u.count} ${unit(u.typeId)}`).join(', ');
    return `${additions} at ${system(action.system)}.`;
  }
  if (action.kind === 'move') {
    const groups = action.moves.map(move => {
      const units = move.units.map(u => `${u.count}× ${unit(u.typeId)}`).join(', ');
      return `${units} from ${system(move.fromSystemId)}`;
    });
    return `${leader(action.leader)} activated ${system(action.system)}. ${groups.join(' · ')}`;
  }
  const result = { success: 'succeeded', failure: 'failed', 'auto-success': 'succeeded automatically' }[action.result];
  const mission = catalog.missions[action.mission]?.name ?? action.mission;
  const actors = action.leaders.map(leader).join(', ');
  const lines = [`${mission} ${result} at ${system(action.system)}${actors ? ' (' + actors + ')' : ''}.`];
  for (const e of action.effects) {
    switch (e.kind) {
      case 'placed': lines.push(`+${e.count} ${unit(e.unit)} at ${system(e.system)}.`); break;
      case 'destroyed': lines.push(`${e.count}× ${unit(e.unit)} destroyed at ${system(e.system)}.`); break;
      case 'loyalty': lines.push(`${system(e.system)} loyalty is now ${e.value}.`); break;
      case 'moved': lines.push(`${e.count}× ${unit(e.unit)} from ${system(e.from)} to ${system(e.system)}.`); break;
      case 'captured': lines.push(`${leader(e.leader)} captured at ${system(e.system)}.`); break;
      case 'reputation': lines.push(`Reputation is now ${e.value}.`); break;
    }
  }
  return lines.join(' ');
}

export function OpponentActionRecap({ history, viewer, catalog, children }: {
  history?: BoardAction[]; viewer: Side | null; catalog: GameCatalog;
  children: (overlay: BoardAction | undefined) => ReactNode;
}) {
  const actions = (history ?? []).filter(a => viewer !== null && a.side !== viewer);
  const [selected, select] = useState<number | null>(null);
  const [replay, setReplay] = useState(0);
  const [expired, expire] = useState('');
  const index = selected === null ? -1 : actions.findIndex(a => a.id === selected);
  const position = index >= 0 ? index : actions.length - 1;
  const action = actions[position];
  const caption = action ? describe(action, catalog) : '';
  // The same mission can gain a public consequence after a later choice.
  const cue = action ? JSON.stringify([viewer, action.id, caption, replay]) : '';
  useEffect(() => {
    if (!cue) return;
    const timer = setTimeout(() => expire(cue), 8000);
    return () => clearTimeout(timer);
  }, [cue]);
  function show(i: number) {
    select(i === actions.length - 1 ? null : actions[i].id);
    setReplay(n => n + 1);
  }
  return <>
    {action && <section aria-label="Opponent action history" style={{
      padding: '8px 12px', marginBottom: 6, background: '#15171c',
      borderLeft: '3px solid #e7c96f', color: '#f5f0e0',
    }}>
      <strong>{position === actions.length - 1 ? 'Last opponent action' : 'Earlier opponent action'}</strong>
      <span style={{ marginLeft: 10 }}>{action.side} · Turn {action.turn}</span>
      <div aria-live="polite" style={{ margin: '5px 0' }}>{caption}</div>
      {action.kind === 'mission' && catalog.missions[action.mission]?.rulesText &&
        <details key={action.id}><summary>Mission text</summary>{catalog.missions[action.mission].rulesText}</details>}
      <div style={{ display: 'flex', gap: 6 }}>
        <button type="button" disabled={position <= 0} onClick={() => show(position - 1)}>Previous</button>
        <button type="button" disabled={position >= actions.length - 1} onClick={() => show(position + 1)}>Next</button>
        <button type="button" onClick={() => show(position)}>Show on map</button>
        {position < actions.length - 1 && <button type="button" onClick={() => show(actions.length - 1)}>Latest</button>}
      </div>
    </section>}
    {children(cue !== expired ? action : undefined)}
  </>;
}

export function BoardActionOverlay({ action, systems, scale }: {
  action: BoardAction; systems: ReadonlyMap<string, System>; scale: number;
}) {
  const arrow = useId().replace(/:/g, '');
  const point = (id: string) => {
    const pos = systems.get(id)?.boardPos;
    return pos && { x: pos.x * scale, y: pos.y * scale };
  };
  const target = point(action.system);
  if (!target) return null;
  const gold = '#ffe283';
  const additions = new Map<string, number>();
  if (action.kind === 'placement') additions.set(action.system, action.units.reduce((n, u) => n + u.count, 0));
  const marks = new Set([action.system]);
  if (action.kind === 'mission') {
    for (const e of action.effects) {
      if ('system' in e) marks.add(e.system);
      if (e.kind === 'placed') additions.set(e.system, (additions.get(e.system) ?? 0) + e.count);
    }
  }
  const routes = new Map<string, { from: string; to: string; count: number }>();
  function addRoute(from: string, to: string, count: number) {
    const key = JSON.stringify([from, to]);
    routes.set(key, { from, to, count: (routes.get(key)?.count ?? 0) + count });
  }
  if (action.kind === 'move') {
    for (const m of action.moves) addRoute(m.fromSystemId, action.system, m.units.reduce((n, u) => n + u.count, 0));
  } else if (action.kind === 'mission') {
    for (const e of action.effects) if (e.kind === 'moved') addRoute(e.from, e.system, e.count);
  }
  return <g pointerEvents="none" aria-hidden="true">
    <defs><marker id={arrow} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="4" markerHeight="4" orient="auto">
      <path d="M 0 0 L 10 5 L 0 10 z" fill={gold} />
    </marker></defs>
    {[...routes].map(([key, route]) => {
      const from = point(route.from), target = point(route.to);
      if (!from || !target) return null;
      const dx = target.x - from.x, dy = target.y - from.y;
      const distance = Math.hypot(dx, dy);
      if (!distance) return null;
      const inset = Math.min(23, distance / 4) / distance;
      const line = { x1: from.x + dx * inset, y1: from.y + dy * inset,
        x2: target.x - dx * inset, y2: target.y - dy * inset };
      return <g key={key}>
        <line {...line} stroke="#15171c" strokeWidth={7} />
        <line {...line} stroke={gold} strokeWidth={3} markerEnd={`url(#${arrow})`} />
        <circle cx={line.x1} cy={line.y1} r={4} fill={gold} stroke="#15171c" />
        <text x={(from.x + target.x) / 2} y={(from.y + target.y) / 2 - 5} textAnchor="middle"
          fill={gold} stroke="#15171c" strokeWidth={3} paintOrder="stroke" fontSize={13}>{route.count}×</text>
      </g>;
    })}
    {[...marks].map(id => {
      const count = additions.get(id);
      const label = count ? '+' + count : '';
      const p = point(id);
      if (!p) return null;
      return <g key={id}>
        <circle cx={p.x} cy={p.y} r={23} fill="none" stroke="#15171c" strokeWidth={6} />
        <circle cx={p.x} cy={p.y} r={23} fill="none" stroke={gold} strokeWidth={3} />
        {label && <text x={p.x + 20} y={p.y - 17} fill={gold} stroke="#15171c" strokeWidth={3}
          paintOrder="stroke" fontSize={16} fontWeight={700}>{label}</text>}
      </g>;
    })}
  </g>;
}
