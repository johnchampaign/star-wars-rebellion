// Cloudflare Pages Function — GET /api/admin/db-export?path=<rest path>
// Admin-token gated (SWR_ADMIN_TOKEN), READ-ONLY. Relays one GET to this
// project's Supabase REST API (`${SUPABASE_URL}/rest/v1/<path>`) with the
// service key, so the database can be copied off Supabase (2026-12) without
// the key ever leaving Cloudflare. Only GET is relayed; the body streams
// through untouched, so it costs almost no Worker CPU.
import { requireAdmin, json, fail, type Env } from '../../_lib/gameServer';

const handler: PagesFunction<Env> = async ({ request, env }) => {
  try {
    const denied = requireAdmin(request, env);
    if (denied) return denied;
    const path = new URL(request.url).searchParams.get('path') ?? '';
    if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: 'no database configured' }, 503);
    if (/^(https?:|\/\/)/i.test(path) || path.includes('..')) return json({ error: 'bad path' }, 400);
    const key = env.SUPABASE_SERVICE_ROLE_KEY;
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
      headers: { apikey: key, authorization: `Bearer ${key}`, accept: 'application/json' },
    });
    return new Response(res.body, {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' },
    });
  } catch (e) {
    return fail(e);
  }
};

export const onRequestGet = handler;
