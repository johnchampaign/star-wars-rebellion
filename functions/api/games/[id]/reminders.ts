// GET  /api/games/:id/reminders?t=<token>                   → { side, email: <masked> | null }
// POST /api/games/:id/reminders?t=<token> { email: string | null }  → the same, after the change
//
// The turn-reminder address of the CALLER'S OWN seat (#924): an address typed
// next to the wrong side at creation sent that side's private link to the wrong
// person every turn, and nothing could change it. The seat token already lets
// its holder play the seat, so it is enough to change where the seat's reminders
// go. The saved address is only ever returned masked, and the other seat's not at
// all. Reads one row; no snapshot, so it is cheap.

import { seatReminder, setSeatReminder, json, fail, type Env } from '../../../_lib/gameServer';

const tokenOf = (request: Request): string => new URL(request.url).searchParams.get('t') ?? '';

export const onRequestGet: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const r = await seatReminder(env, String(params.id), tokenOf(request));
    return r ? json(r) : json({ error: 'this link does not match a seat in this game' }, 403);
  } catch (e) { return fail(e); }
};

export const onRequestPost: PagesFunction<Env> = async ({ request, env, params }) => {
  try {
    const body = (await request.json().catch(() => ({}))) as { email?: unknown };
    // Only an explicit null turns reminders off: a malformed body must not.
    if (body.email !== null && typeof body.email !== 'string') return json({ error: 'email must be an address or null' }, 400);
    const email = body.email === null ? null : body.email.trim();
    if (email !== null && (email.length > 254 || !/^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/.test(email))) {
      return json({ error: "that doesn't look like an email address" }, 400);
    }
    const r = await setSeatReminder(env, String(params.id), tokenOf(request), email);
    return r ? json(r) : json({ error: 'this link does not match a seat in this game' }, 403);
  } catch (e) { return fail(e); }
};
