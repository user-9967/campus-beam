// Cloudflare Pages Function: Ephemeral Edge Relay Fallback via D1
// Used automatically ONLY when WebRTC P2P UDP is blocked by firewall/symmetric NAT.
// Every slice is deleted immediately upon delivery (never persists files).

const MAX_RELAY_CHUNK_BYTES = 700 * 1024;
const TTL_MS = 180 * 1000;
const BATCH_MIME_PREFIX = '__cb_batch__:';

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

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  if (!env?.SIGNAL_DB) {
    return jsonRes({ error: 'Edge relay database unavailable.' }, 503);
  }

  const room = cleanId(url.searchParams.get('room'));
  if (!room) return jsonRes({ error: 'Valid room is required.' }, 400);

  const action = url.searchParams.get('action') || '';
  const chunkParam = url.searchParams.get('chunk');
  const now = Date.now();

  if (request.method === 'DELETE') {
    await env.SIGNAL_DB.prepare('DELETE FROM relay_chunks WHERE room = ?').bind(room).run();
    await env.SIGNAL_DB.prepare('DELETE FROM relay_meta WHERE room = ?').bind(room).run();
    return jsonRes({ ok: true });
  }

  if (request.method === 'POST' && action === 'init') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonRes({ error: 'Invalid JSON body.' }, 400);
    }
    const size = Number(body.size || 0);
    const total = Number(body.total || 0);
    if (!Number.isFinite(size) || size <= 0) {
      return jsonRes({ error: 'Relay payload size must be greater than 0.' }, 413);
    }
    if (!Number.isInteger(total) || total < 1) {
      return jsonRes({ error: 'Invalid relay slice count.' }, 400);
    }
    const name = String(body.name || 'shared-file').slice(0, 180);
    const mime = Array.isArray(body.files)
      ? `${BATCH_MIME_PREFIX}${JSON.stringify(body.files.slice(0, 200))}`.slice(0, 16000)
      : String(body.mime || 'application/octet-stream').slice(0, 100);
    const expiresAt = now + TTL_MS;

    await env.SIGNAL_DB.prepare('DELETE FROM relay_chunks WHERE expires_at <= ? OR room = ?').bind(now, room).run();
    await env.SIGNAL_DB.prepare('DELETE FROM relay_meta WHERE expires_at <= ? OR room = ?').bind(now, room).run();
    await env.SIGNAL_DB.prepare(
      'INSERT INTO relay_meta (room, name, mime, size, total, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(room, name, mime, size, total, expiresAt).run();
    return jsonRes({ ok: true });
  }

  if (request.method === 'POST' && chunkParam !== null) {
    const idx = Number.parseInt(chunkParam, 10);
    if (!Number.isInteger(idx) || idx < 0) {
      return jsonRes({ error: 'Invalid chunk index.' }, 400);
    }
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (!bytes.byteLength || bytes.byteLength > MAX_RELAY_CHUNK_BYTES) {
      return jsonRes({ error: 'Relay slice size out of bounds.' }, 413);
    }
    const expiresAt = now + TTL_MS;
    await env.SIGNAL_DB.prepare(
      'INSERT OR REPLACE INTO relay_chunks (room, idx, data, expires_at) VALUES (?, ?, ?, ?)',
    ).bind(room, idx, bytes, expiresAt).run();
    return jsonRes({ ok: true, idx });
  }

  if (request.method === 'GET' && action === 'meta') {
    const row = await env.SIGNAL_DB.prepare(
      'SELECT name, mime, size, total FROM relay_meta WHERE room = ? AND expires_at > ? LIMIT 1',
    ).bind(room, now).first();
    if (!row) return jsonRes({ waiting: true }, 404);
    let mime = row.mime;
    let files = null;
    if (typeof mime === 'string' && mime.startsWith(BATCH_MIME_PREFIX)) {
      try {
        files = JSON.parse(mime.slice(BATCH_MIME_PREFIX.length));
      } catch {}
      mime = 'application/octet-stream';
    }
    return jsonRes({ name: row.name, mime, files, size: row.size, total: row.total });
  }

  if (request.method === 'GET' && chunkParam !== null) {
    const idx = Number.parseInt(chunkParam, 10);
    if (!Number.isInteger(idx) || idx < 0) return jsonRes({ error: 'Invalid chunk index.' }, 400);

    const row = await env.SIGNAL_DB.prepare(
      'SELECT data FROM relay_chunks WHERE room = ? AND idx = ? AND expires_at > ? LIMIT 1',
    ).bind(room, idx, now).first();
    if (!row || !row.data) return jsonRes({ waiting: true }, 404);

    // Immediately forget chunk on delivery
    await env.SIGNAL_DB.prepare('DELETE FROM relay_chunks WHERE room = ? AND idx = ?').bind(room, idx).run();

    const body = row.data instanceof Uint8Array ? row.data : new Uint8Array(row.data);
    return new Response(body, {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(body.byteLength),
        'Cache-Control': 'no-store',
      },
    });
  }

  return jsonRes({ error: 'Method Not Allowed' }, 405);
}
