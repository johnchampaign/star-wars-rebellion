// Setup-phase undo helpers: what the Setup panel's Undo / Reset take back
// when there is no local snapshot to restore. Online there never is one
// (the server owns the board, #913); offline the snapshot stack can be lost
// to a page reload (#785).
import type { GameState, Side } from '../engine/types';

/** Every unit `side` currently has on the board during Setup — at this point
 *  the only units on the board are setup placements. */
export function setupPlacedUnits(G: GameState, side: Side): { typeId: string; systemId: string }[] {
  if (G.phase !== 'Setup') return [];
  const out: { typeId: string; systemId: string }[] = [];
  for (const u of G.map.rebelBaseSpace.units) {
    if (u.side === side) out.push({ typeId: u.typeId, systemId: 'rebel-base-space' });
  }
  for (const [sid, ss] of Object.entries(G.map.systems)) {
    for (const u of ss.units) if (u.side === side) out.push({ typeId: u.typeId, systemId: sid });
  }
  return out;
}

/** The side's most recent setup placement that is still on the board, read
 *  from the log (used when the in-memory undo stack was lost to a reload). */
export function lastSetupPlacement(G: GameState, side: Side): { side: Side; typeId: string; systemId: string } | null {
  if (G.phase !== 'Setup') return null;
  const log = G.turnLog ?? [];
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    if (e.kind !== 'setup-deploy' || e.side !== side) continue;
    const p = e.payload as { typeId?: string; systemId?: string; unit?: string; escort?: boolean } | undefined;
    if (!p?.typeId || !p.systemId) continue;
    if (p.escort) continue; // came with the DSUC, and goes back with it
    const dest = p.systemId === 'rebel-base-space' ? G.map.rebelBaseSpace : G.map.systems[p.systemId];
    const still = dest?.units.some((u) => u.side === side
      && (p.unit ? u.instanceId === p.unit : u.typeId === p.typeId));
    if (still) return { side, typeId: p.typeId, systemId: p.systemId };
  }
  return null;
}

/** What Undo takes back when there is no snapshot (always, online): the last
 *  logged placement still on the board, else (auto-fill logs no per-unit
 *  entries) the DSUC, whose escort leaves with it, else the last unit found. */
export function setupUndoTarget(G: GameState, side: Side): { side: Side; typeId: string; systemId: string } | null {
  const last = lastSetupPlacement(G, side);
  if (last) return last;
  const placed = setupPlacedUnits(G, side);
  if (placed.length === 0) return null;
  const pick = placed.find((u) => u.typeId === 'death-star-under-construction') ?? placed[placed.length - 1];
  return { side, ...pick };
}
