// Cloudflare Pages Function: Lightweight WebRTC Room Signaling (~1 KB SDP + ICE bundles)
// Uses SIGNAL_KV if bound for global multi-region signaling, or falls back cleanly to PoP caches.default.

const memRooms = new Map();
const MAX_BODY_BYTES = 24 * 1024;
const TTL_SECONDS = 180;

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
    return jsonRes({ ok: true, mode: env?.SIGNAL_KV ? 'p2p-kv' : 'p2p-edge' });
  }

  const room = cleanId(url.searchParams.get('room'));
  const role = url.searchParams.get('role');
  const allowedRoles = new Set(['offer', 'answer', 'cand-s', 'cand-r']);
  if (!room || !allowedRoles.has(role)) {
    return jsonRes({ error: 'Valid room and signaling role required.' }, 400);
  }

  const key = `sig:${room}:${role}`;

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

    if (env?.SIGNAL_KV) {
      await env.SIGNAL_KV.put(key, raw, { expirationTtl: TTL_SECONDS });
    } else {
      memRooms.set(key, { raw, expiresAt: Date.now() + TTL_SECONDS * 1000 });
      try {
        await caches.default.put(
          cacheKeyRequest(room, role),
          new Response(raw, {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': `public, max-age=${TTL_SECONDS}`,
            },
          }),
        );
      } catch {}
    }
    return jsonRes({ ok: true });
  }

  if (request.method === 'GET') {
    let raw = null;
    if (env?.SIGNAL_KV) {
      raw = await env.SIGNAL_KV.get(key);
    } else {
      try {
        const hit = await caches.default.match(cacheKeyRequest(room, role));
        if (hit) raw = await hit.text();
      } catch {}
      if (!raw) {
        const local = memRooms.get(key);
        if (local && local.expiresAt > Date.now()) raw = local.raw;
        else memRooms.delete(key);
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
