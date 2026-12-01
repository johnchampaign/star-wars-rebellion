// The framework Codec<GameState> for online play. The framework's
// Codec.decode(raw) takes no extra args, but the engine's decode needs the
// static catalog to rehydrate a snapshot — so we close over a catalog built
// once on the server from the asset DataBundle.
//
// encode uses encodeFull (NOT the single-player encode): online snapshots are
// taken at every action, including mid-choice and mid-combat, so the transient
// pendingChoice/pendingCombat/pendingMission state MUST survive a round-trip.
//
// It does drop the full-board copies the engine writes into the log once a
// round (turnLog kind:'state', ~20 KB each). They exist for the single-player
// end-of-game upload, which online games never do, and no online view shows
// them (redact.ts doesn't list 'state' as public). In a long online game they
// were ~40% of the stored state, and every request parses and re-encodes all
// of it: two 1,500-entry games pushed Rebellion past Cloudflare's per-request
// CPU limit 3,660 times on 2026-11-30. The ENTRY stays (payload {at} only) so
// turnLog.length and every stored log index (logStart, seq) mean the same
// thing after a round-trip; logFormat's parseSnapshot skips a codec-less one.

import type { Codec } from 'digital-boardgame-framework';
import type { GameState, GameCatalog } from '../engine/types';
import { encodeFull, decode } from '../engine/codec';

/** `state` with each log board copy reduced to its label. Returns `state`
 *  itself when there is nothing to strip (the common case after the first
 *  online save), so an ordinary encode costs one scan of the log. */
export function withoutLogBoards(state: GameState): GameState {
  const log = state.turnLog;
  if (!Array.isArray(log) || !log.some((e) => e.kind === 'state' && hasCodec(e))) return state;
  return {
    ...state,
    turnLog: log.map((e) => (e.kind === 'state' && hasCodec(e)
      ? { ...e, payload: { at: (e.payload as { at?: string } | undefined)?.at } }
      : e)),
  };
}

function hasCodec(e: GameState['turnLog'][number]): boolean {
  return typeof (e.payload as { codec?: unknown } | undefined)?.codec === 'string';
}

export function makeRebellionCodec(catalog: GameCatalog): Codec<GameState> {
  return {
    encode: (state) => encodeFull(withoutLogBoards(state)),
    decode: (raw) => decode(raw, catalog),
  };
}
