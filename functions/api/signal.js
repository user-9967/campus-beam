// Cloudflare Pages Function: Strongly Consistent WebRTC Signaling via D1 (zero 60s KV stale cache)
// Falls back cleanly to SIGNAL_KV or local isolate memory if SIGNAL_DB is not bound.

const memRooms = new Map();
const MAX_BODY_BYTES = 24 * 1024;
const TTL_MS = 180 * 1000;
const ALLOWED_ROLES = new Set(['offer', 'answer', 'cand-s', 'cand-r', 'relay']);

function cleanId(raw) {
  return String(raw || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
}

function jsonRes(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function cacheKeyRequest(room, role) {
  return new Request(`https://campusbeam-signal.invalid/${room}/${role}`);
}

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);

  if (request.method === 'GET' && url.searchParams.get('ping') === '1') {
    const mode = env?.SIGNAL_DB ? 'p2p-d1' : (env?.SIGNAL_KV ? 'p2p-kv' : 'p2p-edge');
    return jsonRes({ ok: true, mode });
  }

  const room = cleanId(url.searchParams.get('room'));
  const role = url.searchParams.get('role');
  if (!room || !ALLOWED_ROLES.has(role)) {
    return jsonRes({ error: 'Valid room and signaling role required.' }, 400);
  }

  const now = Date.now();

  if (request.method === 'POST') {
    const raw = await request.text();
    if (!raw || raw.length > MAX_BODY_BYTES) {
      return jsonRes({ error: 'Signaling payload invalid or too large.' }, 413);
    }
    try {
      JSON.parse(raw);
    } catch {
      return jsonRes({ error: 'Malformed signaling JSON.' }, 400);
    }

    const expiresAt = now + TTL_MS;
    if (env?.SIGNAL_DB) {
      if (role === 'offer') {
        await env.SIGNAL_DB.prepare('DELETE FROM signals WHERE expires_at <= ?').bind(now).run();
      }
      await env.SIGNAL_DB.prepare(
        'INSERT OR REPLACE INTO signals (room, role, payload, expires_at) VALUES (?, ?, ?, ?)',
      ).bind(room, role, raw, expiresAt).run();
    } else if (env?.SIGNAL_KV) {
      await env.SIGNAL_KV.put(`sig:${room}:${role}`, raw, { expirationTtl: 180 });
    } else {
      memRooms.set(`${room}:${role}`, { raw, expiresAt });
      try {
        await caches.default.put(
          cacheKeyRequest(room, role),
          new Response(raw, {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=180' },
          }),
        );
      } catch {}
    }
    return jsonRes({ ok: true });
  }

  if (request.method === 'GET') {
    let raw = null;
    if (env?.SIGNAL_DB) {
      const row = await env.SIGNAL_DB.prepare(
        'SELECT payload FROM signals WHERE room = ? AND role = ? AND expires_at > ? LIMIT 1',
      ).bind(room, role, now).first();
      raw = row?.payload || null;
    } else if (env?.SIGNAL_KV) {
      raw = await env.SIGNAL_KV.get(`sig:${room}:${role}`);
    } else {
      try {
        const hit = await caches.default.match(cacheKeyRequest(room, role));
        if (hit) raw = await hit.text();
      } catch {}
      if (!raw) {
        const local = memRooms.get(`${room}:${role}`);
        if (local && local.expiresAt > now) raw = local.raw;
        else memRooms.delete(`${room}:${role}`);
      }
    }

    if (!raw) return jsonRes({ waiting: true }, 404);
    return new Response(raw, {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  }

  return jsonRes({ error: 'Method Not Allowed' }, 405);
}
