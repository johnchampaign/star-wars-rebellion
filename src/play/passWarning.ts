import type { GameState, LeaderId, Side } from '../engine/types';

/** Pool leaders who could still activate a system. RR: "A leader that does not
 *  have tactic values cannot activate a system", so the others don't count. */
export function activatableLeaders(G: GameState, side: Side): LeaderId[] {
  const f = side === 'Rebel' ? G.rebel : G.empire;
  return f.leaderPool.filter((lid) => {
    const l = G.catalog.leaders[lid];
    return !!l && l.tacticValues.space + l.tacticValues.ground > 0;
  });
}

/** What `side` gives up by passing now, as the text of a confirm dialog, or
 *  null when passing costs nothing. Passing ends the side's Command phase:
 *  unrevealed missions don't happen, and leaders left in the pool can no longer
 *  activate systems (#950). They can still oppose missions and join combats, so
 *  holding some back is a normal play: this warns, it never blocks. */
export function passWarning(G: GameState, side: Side, question: string): string | null {
  const f = side === 'Rebel' ? G.rebel : G.empire;
  const missions = f.leadersOnMissions.length;
  const leaders = activatableLeaders(G, side);
  if (missions === 0 && leaders.length === 0) return null;
  const parts: string[] = [];
  if (missions > 0) {
    parts.push(
      `You still have ${missions} assigned mission${missions === 1 ? '' : 's'} you haven't revealed. ` +
      `If you pass, ${missions === 1 ? 'it' : 'they'} will NOT be carried out this round.`);
  }
  if (leaders.length > 0) {
    const names = leaders.map((lid) => G.catalog.leaders[lid].name).join(', ');
    parts.push(
      `You still have ${leaders.length} leader${leaders.length === 1 ? '' : 's'} who could activate a system: ${names}. ` +
      `After passing they can still oppose missions and join combats, but can't activate systems this round.`);
  }
  return `${parts.join('\n\n')}\n\nPassing ends your Command phase for this round. ${question}`;
}
