// Send each poll only the part of the view the browser doesn't have yet.
//
// The page polls every 8 s, and every poll (and every move) used to return the
// whole view, including two things that barely change:
//   - the static catalog (cards, leaders, systems): ~110 KB, identical on every
//     response of a deploy — ~90% of a view early in a game;
//   - the viewer's redacted turnLog: ~150 KB by ~900 entries in a long game,
//     re-sent in full although only the last few entries are new.
// Serialising them was most of the server's CPU per request against
// Cloudflare's 10 ms limit (2026-12-01 "CPU limit exceeded" email).
//
// The client now tells the server what it already holds:
//   cat=<key>              the catalog version it has cached;
//   logFrom=N&logLast=<k>  how many log entries it has, and its last one.
// The server leaves the catalog out when the key matches, and sends only the
// entries after N when its own redacted log still has entry <k> at position N.
// Anything else gets the full field, exactly as before; a request without the
// params (an older cached page, other routes) gets the whole view unchanged.
//
// The log check is position-plus-identity because the redacted log is NOT
// simply append-only: an undo (#934) cuts entries off its end, and once the Rebel base is revealed, entries that were hidden
// from a viewer appear earlier in their log and shift every later position.

import type { GameState, GameCatalog } from '../engine/types';

type LogEntry = GameState['turnLog'][number];

/** Identifies one stored log entry. `seq` is its index in the full log when it
 *  was written; kind and the server's timestamp tell it from the entry that takes
 *  the same place after an undo (#934). */
export function logEntryKey(e: LogEntry | undefined): string {
  if (!e) return '';
  return `${e.seq}:${e.kind}:${(e as { at?: number }).at ?? ''}`;
}

const catalogKeys = new WeakMap<object, string>();
/** A short version key for a catalog (FNV-1a over its JSON, plus its length).
 *  The server keeps one catalog per isolate, so this hashes once per isolate. */
export function catalogKey(catalog: GameCatalog): string {
  const hit = catalogKeys.get(catalog);
  if (hit) return hit;
  const s = JSON.stringify(catalog);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  const key = `${(h >>> 0).toString(36)}.${s.length.toString(36)}`;
  catalogKeys.set(catalog, key);
  return key;
}

/** What the browser holds from earlier responses. */
export interface ViewCache {
  log: readonly LogEntry[];
  catalog?: { key: string; value: GameCatalog };
}

/** Query-string suffix describing a cache ('' when it holds nothing). */
export function viewCursorQuery(c: ViewCache): string {
  let q = '';
  if (c.catalog) q += `&cat=${encodeURIComponent(c.catalog.key)}`;
  if (c.log.length > 0) {
    q += `&logFrom=${c.log.length}&logLast=${encodeURIComponent(logEntryKey(c.log[c.log.length - 1]))}`;
  }
  return q;
}

type Trimmed<R> = R & { logFrom?: number; catalogKey?: string };

/** Server side: leave out what the client says it has, when that is provably
 *  the same as what it would get. Always reports the catalog's key. */
export function trimView<R extends { view: GameState }>(r: R, url: URL): Trimmed<R> {
  const view = r.view;
  if (!view || typeof view !== 'object') return r;
  const out: Record<string, unknown> = { ...view };
  const extra: { logFrom?: number; catalogKey?: string } = {};

  if (view.catalog) {
    const key = catalogKey(view.catalog);
    extra.catalogKey = key;
    if (url.searchParams.get('cat') === key) delete out.catalog;
  }

  const from = Number(url.searchParams.get('logFrom'));
  const last = url.searchParams.get('logLast');
  const log = view.turnLog;
  if (Array.isArray(log) && Number.isInteger(from) && from > 0 && from <= log.length
    && last !== null && logEntryKey(log[from - 1]) === last) {
    out.turnLog = log.slice(from);
    extra.logFrom = from;
  }
  return { ...r, view: out as unknown as GameState, ...extra };
}

/** Client side: rebuild the full view from `sent` (the cache the request's
 *  cursor described) and the response, and return the cache to keep. */
export function mergeView<R extends { view?: GameState; logFrom?: number; catalogKey?: string }>(
  r: R, sent: ViewCache,
): { result: R; cache: ViewCache | null } {
  if (!r || !r.view) return { result: r, cache: null };
  const { logFrom, catalogKey: key, ...rest } = r;
  const view = { ...r.view };

  let catalog = sent.catalog;
  if (view.catalog) {
    if (key) catalog = { key, value: view.catalog };
  } else if (key && sent.catalog?.key === key) {
    view.catalog = sent.catalog.value;
  }

  if (typeof logFrom === 'number') {
    view.turnLog = sent.log.slice(0, logFrom).concat(view.turnLog ?? []);
  }
  const cache: ViewCache = { log: Array.isArray(view.turnLog) ? view.turnLog.slice() : [], catalog };
  return { result: { ...rest, view } as R, cache };
}
