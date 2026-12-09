'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const PUBLIC_DIR = path.join(__dirname, 'public');
const STORAGE_DIR = path.join(__dirname, 'shared-files');
const MAX_NOTE_BYTES = 1024 * 1024; // 1 MB text/note limit
const MAX_FILE_BYTES = Number.MAX_SAFE_INTEGER; // No artificial file size cap
const MAX_SLICE_BYTES = 8 * 1024 * 1024; // 8 MB per HTTP chunk safety cap

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.zip': 'application/zip',
  '.mp4': 'video/mp4',
  '.mp3': 'audio/mpeg',
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Hex(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

/**
 * Score network interfaces so Hotspot and Wi-Fi LAN IPs appear first.
 */
function scoreInterface(name, address) {
  const lower = name.toLowerCase();
  let score = 0;
  if (lower.includes('local area connection*') || lower.includes('hotspot') || lower.includes('wi-fi direct')) {
    score += 100;
  } else if (lower.includes('wi-fi') || lower.includes('wifi') || lower.includes('wlan')) {
    score += 80;
  } else if (lower.includes('ethernet')) {
    score += 60;
  }
  if (lower.includes('vmware') || lower.includes('virtualbox') || lower.includes('vethernet') || lower.includes('wsl') || lower.includes('hyper-v') || lower.includes('docker') || lower.includes('tailscale') || lower.includes('network bridge') || lower.includes('tun') || lower.includes('tap') || lower.includes('loopback')) {
    score -= 200;
  }
  if (address.startsWith('192.168.137.')) score += 50;
  if (address.startsWith('192.168.')) score += 20;
  else if (address.startsWith('10.')) score += 10;
  return score;
}

let cachedAddresses = null;
let cachedAddressesAt = 0;

function getLocalAddresses() {
  const now = Date.now();
  if (cachedAddresses && now - cachedAddressesAt < 1000) {
    return cachedAddresses;
  }
  const interfaces = os.networkInterfaces();
  const results = [];

  for (const [name, entries] of Object.entries(interfaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (
        entry.family === 'IPv4' &&
        !entry.internal &&
        !entry.address.startsWith('169.254.') &&
        !entry.address.startsWith('127.') &&
        entry.address !== '0.0.0.0'
      ) {
        results.push({
          interfaceName: name,
          address: entry.address,
          score: scoreInterface(name, entry.address),
        });
      }
    }
  }

  results.sort((a, b) => b.score - a.score);
  const preferred = results.filter((entry) => entry.score >= 0);
  const finalList = preferred.length > 0 ? preferred : results;
  cachedAddresses = finalList.map(({ interfaceName, address }) => ({ interfaceName, address }));
  cachedAddressesAt = now;
  return cachedAddresses;
}

function sanitizeFileName(rawName) {
  const decoded = (() => {
    try {
      return decodeURIComponent(rawName || 'shared-file');
    } catch {
      return rawName || 'shared-file';
    }
  })();
  const base = path.basename(decoded).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  return base || 'shared-file';
}

function sendJson(res, statusCode, data, req = null) {
  const raw = Buffer.from(JSON.stringify(data), 'utf8');
  const acceptEnc = String(req?.headers?.['accept-encoding'] || '');
  let body = raw;
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  };
  if (raw.length > 256) {
    if (acceptEnc.includes('br')) {
      body = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 } });
      headers['Content-Encoding'] = 'br';
      headers.Vary = 'Accept-Encoding';
    } else if (acceptEnc.includes('gzip')) {
      body = zlib.gzipSync(raw, { level: 6 });
      headers['Content-Encoding'] = 'gzip';
      headers.Vary = 'Accept-Encoding';
    }
  }
  headers['Content-Length'] = body.length;
  res.writeHead(statusCode, headers);
  res.end(body);
}

function readRawBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, limitBytes) {
  const buf = await readRawBody(req, limitBytes);
  try {
    return JSON.parse(buf.toString('utf8') || '{}');
  } catch (err) {
    throw new Error('Invalid JSON body', { cause: err });
  }
}

function detectDeviceFromUA(ua = '') {
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android Phone';
  if (/Macintosh|Mac OS/i.test(ua)) return 'Mac';
  if (/Windows/i.test(ua)) return 'Windows PC';
  if (/Linux/i.test(ua)) return 'Linux PC';
  return 'Mobile / Web Peer';
}

function createAppServer(options = {}) {
  const storageDir = options.storageDir || STORAGE_DIR;
  const forgetDelayMs = Number.isFinite(options.forgetDelayMs) ? options.forgetDelayMs : 30000;
  const maxIdleMs = Number.isFinite(options.maxIdleMs) ? options.maxIdleMs : 10 * 60 * 1000;
  fs.mkdirSync(storageDir, { recursive: true });
  // Never keep stale leftovers from previous sessions on disk
  try {
    for (const entry of fs.readdirSync(storageDir)) {
      fs.rmSync(path.join(storageDir, entry), { recursive: true, force: true });
    }
  } catch {}

  /** @type {Array<object>} */
  const items = [];
  /** @type {Map<string, object>} */
  const activeTransfers = new Map();
  /** @type {Set<http.ServerResponse>} */
  const sseClients = new Set();
  /** @type {Map<http.ServerResponse, object>} */
  const activePeers = new Map();
  /** @type {Map<string, object>} */
  const lensReceivers = new Map();
  /** @type {Map<string, { raw: string, expiresAt: number }>} */
  const signalRooms = new Map();
  /** @type {Map<string, { meta: object|null, chunks: Map<number, Buffer>, expiresAt: number }>} */
  const relayRooms = new Map();
  /** @type {Map<string, NodeJS.Timeout>} */
  const forgetTimers = new Map();
  let totalBeams = 0;
  let totalBytesBeamed = 0;

  function generateUniqueCode() {
    const activeCodes = new Set(items.map((entry) => entry.code).filter(Boolean));
    for (let i = 0; i < 16; i += 1) {
      const code = String(crypto.randomInt(100000, 1000000));
      if (!activeCodes.has(code)) return code;
    }
    return String(crypto.randomInt(100000, 1000000));
  }

  function removeSharedItem(id) {
    const t = forgetTimers.get(id);
    if (t) {
      clearTimeout(t);
      forgetTimers.delete(id);
    }
    const index = items.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    const [removed] = items.splice(index, 1);
    if (removed.diskPath) fs.rm(removed.diskPath, { force: true }, () => {});
    if (removed.chunksDir) fs.rm(removed.chunksDir, { recursive: true, force: true }, () => {});
    broadcast('item-removed', { id });
    return true;
  }

  function scheduleForgetItem(item, delay = forgetDelayMs) {
    if (!item) return;
    const prev = forgetTimers.get(item.id);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      forgetTimers.delete(item.id);
      removeSharedItem(item.id);
    }, delay);
    if (timer.unref) timer.unref();
    forgetTimers.set(item.id, timer);
  }

  const expirySweep = setInterval(() => {
    const cutoff = Date.now() - maxIdleMs;
    for (const entry of [...items]) {
      if (new Date(entry.createdAt).getTime() < cutoff) {
        removeSharedItem(entry.id);
      }
    }
    if (pruneDisconnectedPeers()) {
      broadcast('presence', getPresenceSnapshot());
    }
  }, 30 * 1000);
  if (expirySweep.unref) expirySweep.unref();

  function pruneStaleReceivers() {
    const cutoff = Date.now() - 90 * 1000;
    let changed = false;
    for (const [key, peer] of lensReceivers.entries()) {
      if (new Date(peer.lastActivity).getTime() < cutoff) {
        lensReceivers.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  function pruneDisconnectedPeers() {
    let changed = pruneStaleReceivers();
    for (const [sock, peer] of activePeers.entries()) {
      if (sock.destroyed || sock.writableEnded || !sock.socket || sock.socket.destroyed) {
        activePeers.delete(sock);
        sseClients.delete(sock);
        changed = true;
      }
    }
    return changed;
  }

  function getPresenceSnapshot() {
    pruneDisconnectedPeers();
    const byId = new Map();
    for (const peer of activePeers.values()) {
      const existing = byId.get(peer.id);
      if (!existing || peer.transfersCount > existing.transfersCount) {
        byId.set(peer.id, { ...peer });
      }
    }
    const webUsers = Array.from(byId.values());
    const lensUsers = Array.from(lensReceivers.values());
    const users = [...webUsers, ...lensUsers];
    return {
      activeCount: users.length,
      webPeersCount: webUsers.length,
      lensReceiversCount: lensUsers.length,
      totalBeams,
      totalBytesBeamed,
      users,
    };
  }

  function recordBeamActivity(senderCid, sizeBytes) {
    totalBeams += 1;
    totalBytesBeamed += Number(sizeBytes || 0);
    const now = new Date().toISOString();
    if (senderCid) {
      for (const peer of activePeers.values()) {
        if (peer.id === senderCid) {
          peer.transfersCount = (peer.transfersCount || 0) + 1;
          peer.role = 'Sender';
          peer.lastActivity = now;
        }
      }
    }
  }

  function recordLensDownload(req, item) {
    const ua = String(req.headers['user-agent'] || '');
    const remoteIp = String(req.socket?.remoteAddress || 'lan').replace(/^::ffff:/, '');
    const device = detectDeviceFromUA(ua);
    const key = `lens:${remoteIp}:${device}`;
    const existing = lensReceivers.get(key);
    const now = new Date().toISOString();
    lensReceivers.set(key, {
      id: key,
      device,
      role: 'Google Lens',
      mode: '1-Tap Download',
      transfersCount: (existing?.transfersCount || 0) + 1,
      lastFile: item.name,
      lastActivity: now,
      connectedAt: existing?.connectedAt || now,
    });
    item.downloadCount = (item.downloadCount || 0) + 1;
    totalBytesBeamed += Number(item.size || 0);
    broadcast('presence', getPresenceSnapshot());
    broadcast('item-updated', publicItemSummary(item));
  }

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (!client.writableEnded) {
        client.write(frame);
      }
    }
  }

  function publicItemSummary(item) {
    if (item.kind === 'note') {
      return {
        id: item.id,
        kind: 'note',
        title: item.title,
        text: item.text,
        sender: item.sender,
        encrypted: Boolean(item.encrypted),
        createdAt: item.createdAt,
        size: Buffer.byteLength(item.text, 'utf8'),
      };
    }
    return {
      id: item.id,
      code: item.code || '',
      kind: 'file',
      name: item.name,
      mimeType: item.mimeType,
      size: item.size,
      totalChunks: item.totalChunks || 1,
      chunkSize: item.chunkSize || item.size,
      encrypted: Boolean(item.encrypted),
      encMode: item.encMode || 'none',
      encSalt: item.encSalt || '',
      sender: item.sender,
      createdAt: item.createdAt,
      downloadCount: item.downloadCount || 0,
      downloadUrl: `/api/files/${encodeURIComponent(item.id)}`,
      directUrl: `/d/${encodeURIComponent(item.id)}`,
      manifestUrl: `/api/files/${encodeURIComponent(item.id)}/manifest`,
    };
  }

  function streamFileDownload(req, res, item) {
    if (!item || !item.diskPath || !fs.existsSync(item.diskPath)) {
      return sendJson(res, 404, { error: 'File not found.' });
    }

    const stat = fs.statSync(item.diskPath);
    const encodedName = encodeURIComponent(item.name);
    const fallbackName = item.name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    const baseHeaders = {
      'Content-Type': item.mimeType || 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    };

    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Math.min(Number(match[2]), stat.size - 1) : stat.size - 1;
      if (start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': end - start + 1,
      });
      const rs = fs.createReadStream(item.diskPath, { start, end, highWaterMark: 256 * 1024 });
      if (end >= stat.size - 1) {
        rs.on('end', () => res.once('finish', () => {
          if (!req.aborted && !res.destroyed) scheduleForgetItem(item);
        }));
      }
      rs.pipe(res);
      return;
    }

    res.writeHead(200, { ...baseHeaders, 'Content-Length': stat.size });
    if (req.method === 'HEAD') return res.end();
    const rs = fs.createReadStream(item.diskPath, { highWaterMark: 256 * 1024 });
    rs.on('end', () => res.once('finish', () => {
      if (!req.aborted && !res.destroyed) scheduleForgetItem(item);
    }));
    rs.pipe(res);
  }

  const COMPRESSIBLE_EXTS = new Set(['.html', '.css', '.js', '.mjs', '.json', '.webmanifest', '.svg', '.txt', '.xml']);
  const staticCache = new Map();

  function getCompressedAsset(fullPath, stat, ext) {
    const cached = staticCache.get(fullPath);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
    const raw = fs.readFileSync(fullPath);
    const etag = `"${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}"`;
    const entry = {
      mtimeMs: stat.mtimeMs,
      etag,
      raw,
      gzip: COMPRESSIBLE_EXTS.has(ext) ? zlib.gzipSync(raw, { level: 9 }) : null,
      br: COMPRESSIBLE_EXTS.has(ext) ? zlib.brotliCompressSync(raw, {
        params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
      }) : null,
    };
    staticCache.set(fullPath, entry);
    return entry;
  }

  // Pre-warm critical assets into RAM with max Brotli-11 compression so cold 2G loads take < 1 ms
  for (const rel of ['index.html', 'app.js', 'beam-codec.js', 'p2p-beam.js', 'icon.svg', 'manifest.webmanifest', 'sw.js', path.join('vendor', 'qrcode.js'), path.join('vendor', 'qrcode_UTF8.js')]) {
    const fp = path.join(PUBLIC_DIR, rel);
    try {
      const st = fs.statSync(fp);
      if (st.isFile()) getCompressedAsset(fp, st, path.extname(fp).toLowerCase());
    } catch {}
  }

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const pathname = reqUrl.pathname;

    // 1. Server info, discovered LAN/Hotspot IPs & initial inbox (eliminates 2nd startup round-trip)
    if (req.method === 'GET' && pathname === '/api/info') {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : (options.port || 3000);
      const addresses = getLocalAddresses();
      return sendJson(res, 200, {
        port,
        hostname: os.hostname(),
        maxFileBytes: MAX_FILE_BYTES,
        addresses,
        urls: addresses.map((entry) => ({
          interfaceName: entry.interfaceName,
          address: entry.address,
          url: `http://${entry.address}:${port}`,
        })),
        items: items.map(publicItemSummary),
      }, req);
    }

    // 2. List shared items
    if (req.method === 'GET' && pathname === '/api/items') {
      return sendJson(res, 200, { items: items.map(publicItemSummary) });
    }

    // 2b. Live presence, multi-user profile & fast ping endpoints
    if (req.method === 'GET' && pathname === '/api/presence') {
      return sendJson(res, 200, getPresenceSnapshot());
    }
    if (req.method === 'POST' && pathname === '/api/presence/profile') {
      try {
        const body = await readJsonBody(req, 4096);
        const cid = sanitizeFileName(String(body.cid || '')).slice(0, 16);
        const customName = sanitizeFileName(String(body.device || '')).trim().slice(0, 40);
        if (!cid || !customName) {
          return sendJson(res, 400, { error: 'Both cid and display name are required.' });
        }
        const now = new Date().toISOString();
        for (const peer of activePeers.values()) {
          if (peer.id === cid) {
            peer.device = customName;
            peer.lastActivity = now;
          }
        }
        const snap = getPresenceSnapshot();
        broadcast('presence', snap);
        return sendJson(res, 200, snap);
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }
    if (req.method === 'POST' && pathname === '/api/presence/leave') {
      try {
        let cid = sanitizeFileName(reqUrl.searchParams.get('cid') || '').slice(0, 16);
        if (!cid) {
          const body = await readJsonBody(req, 2048).catch(() => ({}));
          cid = sanitizeFileName(String(body.cid || '')).slice(0, 16);
        }
        if (cid) {
          for (const [sock, peer] of activePeers.entries()) {
            if (peer.id === cid) {
              activePeers.delete(sock);
              sseClients.delete(sock);
              try { sock.end(); } catch {}
            }
          }
          broadcast('presence', getPresenceSnapshot());
        }
      } catch {}
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && pathname === '/api/ping') {
      return sendJson(res, 200, { ok: true, ts: Date.now() });
    }

    // 2c. Lightweight WebRTC Room Signaling (mirrors Cloudflare Pages functions/api/signal.js)
    if (pathname === '/api/signal') {
      if (req.method === 'GET' && reqUrl.searchParams.get('ping') === '1') {
        return sendJson(res, 200, { ok: true, mode: 'p2p-local' });
      }
      const room = String(reqUrl.searchParams.get('room') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
      const role = reqUrl.searchParams.get('role');
      const allowedRoles = new Set(['offer', 'answer', 'cand-s', 'cand-r', 'relay']);
      if (!room || !allowedRoles.has(role)) {
        return sendJson(res, 400, { error: 'Valid room and signaling role required.' });
      }
      const key = `${room}:${role}`;
      if (req.method === 'POST') {
        try {
          const buf = await readRawBody(req, 24 * 1024);
          const raw = buf.toString('utf8');
          JSON.parse(raw);
          const now = Date.now();
          for (const [k, entry] of signalRooms.entries()) {
            if (entry.expiresAt <= now) signalRooms.delete(k);
          }
          signalRooms.set(key, { raw, expiresAt: now + 180 * 1000 });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      if (req.method === 'GET') {
        const entry = signalRooms.get(key);
        if (!entry || entry.expiresAt <= Date.now()) {
          signalRooms.delete(key);
          return sendJson(res, 404, { waiting: true });
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(entry.raw),
          'Cache-Control': 'no-store',
        });
        return res.end(entry.raw);
      }
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }

    // 2d. Ephemeral Relay Fallback (mirrors Cloudflare Pages functions/api/relay.js)
    if (pathname === '/api/relay') {
      const room = String(reqUrl.searchParams.get('room') || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
      if (!room) return sendJson(res, 400, { error: 'Valid room is required.' });
      const action = reqUrl.searchParams.get('action') || '';
      const chunkParam = reqUrl.searchParams.get('chunk');
      const now = Date.now();
      for (const [k, v] of relayRooms.entries()) {
        if (v.expiresAt <= now) relayRooms.delete(k);
      }

      if (req.method === 'DELETE') {
        relayRooms.delete(room);
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'init') {
        try {
          const body = await readJsonBody(req, 16 * 1024);
          const size = Number(body.size || 0);
          const total = Number(body.total || 0);
          if (!Number.isFinite(size) || size <= 0) {
            return sendJson(res, 413, { error: 'Relay payload size must be greater than 0.' });
          }
          if (!Number.isInteger(total) || total < 1) {
            return sendJson(res, 400, { error: 'Invalid relay slice count.' });
          }
          relayRooms.set(room, {
            meta: {
              name: String(body.name || 'shared-file').slice(0, 180),
              mime: String(body.mime || 'application/octet-stream').slice(0, 100),
              files: Array.isArray(body.files) ? body.files.slice(0, 200) : null,
              size,
              total,
            },
            chunks: new Map(),
            expiresAt: now + 180 * 1000,
          });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
      }
      if (req.method === 'POST' && chunkParam !== null) {
        const idx = Number.parseInt(chunkParam, 10);
        const entry = relayRooms.get(room);
        if (!entry || !Number.isInteger(idx) || idx < 0) {
          return sendJson(res, 400, { error: 'Invalid relay chunk request.' });
        }
        try {
          const buf = await readRawBody(req, 700 * 1024);
          entry.chunks.set(idx, buf);
          return sendJson(res, 200, { ok: true, idx });
        } catch (err) {
          return sendJson(res, 413, { error: err.message });
        }
      }
      if (req.method === 'GET' && action === 'meta') {
        const entry = relayRooms.get(room);
        if (!entry || !entry.meta) return sendJson(res, 404, { waiting: true });
        return sendJson(res, 200, entry.meta);
      }
      if (req.method === 'GET' && chunkParam !== null) {
        const idx = Number.parseInt(chunkParam, 10);
        const entry = relayRooms.get(room);
        const buf = entry?.chunks?.get(idx);
        if (!buf) return sendJson(res, 404, { waiting: true });
        entry.chunks.delete(idx);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        return res.end(buf);
      }
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }

    // 3. Server-Sent Events for live updates & active users across PC and Phone
    if (req.method === 'GET' && pathname === '/api/events') {
      const peerDevice = sanitizeFileName(reqUrl.searchParams.get('device') || 'Student Device').slice(0, 40);
      const peerMode = sanitizeFileName(reqUrl.searchParams.get('mode') || 'Online').slice(0, 24);
      const peerId = sanitizeFileName(reqUrl.searchParams.get('cid') || crypto.randomUUID().slice(0, 8)).slice(0, 16);
      const remoteAddr = String(req.socket?.remoteAddress || '');
      const isHostLocal = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      const now = new Date().toISOString();

      // Replace stale socket if the same client ID or tab reconnected
      for (const [oldSock, oldPeer] of activePeers.entries()) {
        if (oldPeer.id === peerId) {
          activePeers.delete(oldSock);
          sseClients.delete(oldSock);
          try { oldSock.end(); } catch {}
        }
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
      });
      sseClients.add(res);
      activePeers.set(res, {
        id: peerId,
        device: peerDevice,
        role: isHostLocal ? 'Host' : 'Peer',
        mode: peerMode,
        transfersCount: 0,
        lastActivity: now,
        connectedAt: now,
      });

      res.write(`event: sync\ndata: ${JSON.stringify({ items: items.map(publicItemSummary) })}\n\n`);
      broadcast('presence', getPresenceSnapshot());

      const disconnectClient = () => {
        clearInterval(keepAlive);
        const had = activePeers.delete(res) | sseClients.delete(res);
        if (had) broadcast('presence', getPresenceSnapshot());
      };

      const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          disconnectClient();
          return;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          disconnectClient();
        }
      }, 15000);

      req.on('close', disconnectClient);
      res.on('error', disconnectClient);
      return;
    }

    // 4. Share a text note / snippet / link
    if (req.method === 'POST' && pathname === '/api/notes') {
      try {
        const body = await readJsonBody(req, MAX_NOTE_BYTES);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text) return sendJson(res, 400, { error: 'Note text cannot be empty.' });

        const title = typeof body.title === 'string' && body.title.trim()
          ? body.title.trim().slice(0, 80)
          : 'Shared note';
        const sender = typeof body.sender === 'string' && body.sender.trim()
          ? body.sender.trim().slice(0, 40)
          : 'Device';

        const item = {
          id: crypto.randomUUID(),
          kind: 'note',
          title,
          text,
          sender,
          encrypted: Boolean(body.encrypted),
          createdAt: new Date().toISOString(),
        };
        items.unshift(item);
        const summary = publicItemSummary(item);
        broadcast('item-added', summary);
        return sendJson(res, 201, { item: summary });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // 5a. Initialize a sliced chunked transfer (supports unlimited file sizes)
    if (req.method === 'POST' && pathname === '/api/transfers/init') {
      try {
        const body = await readJsonBody(req, 64 * 1024);
        const rawSize = Number(body.size || 0);
        const totalChunks = Number(body.totalChunks || 0);
        if (!Number.isFinite(rawSize) || rawSize <= 0) {
          return sendJson(res, 413, { error: 'File must be at least 1 byte.' });
        }
        if (!Number.isInteger(totalChunks) || totalChunks < 1) {
          return sendJson(res, 400, { error: 'Invalid totalChunks count.' });
        }

        const id = crypto.randomUUID();
        const fileName = sanitizeFileName(String(body.name || 'shared-file'));
        const mimeType = typeof body.mimeType === 'string' && body.mimeType
          ? body.mimeType.slice(0, 100)
          : (MIME_TYPES[path.extname(fileName).toLowerCase()] || 'application/octet-stream');
        const sender = typeof body.sender === 'string' && body.sender.trim()
          ? body.sender.trim().slice(0, 40)
          : 'Device';
        const senderCid = typeof body.senderCid === 'string'
          ? sanitizeFileName(body.senderCid).slice(0, 16)
          : '';
        const rawBatchCode = typeof body.batchCode === 'string'
          ? body.batchCode.replace(/\D/g, '').slice(0, 6)
          : '';
        const batchCode = rawBatchCode.length === 6 ? rawBatchCode : '';

        const chunksDir = path.join(storageDir, `tx-${id}`);
        fs.mkdirSync(chunksDir, { recursive: true });

        activeTransfers.set(id, {
          id,
          name: fileName,
          mimeType,
          declaredSize: rawSize,
          totalChunks,
          chunkSize: Number(body.chunkSize || 512 * 1024),
          encrypted: Boolean(body.encrypted),
          encMode: typeof body.encMode === 'string' ? body.encMode.slice(0, 24) : 'none',
          encSalt: typeof body.encSalt === 'string' ? body.encSalt.slice(0, 32) : '',
          sender,
          senderCid,
          batchCode,
          chunksDir,
          receivedChunks: new Map(), // index -> { path, size, crc }
        });

        return sendJson(res, 201, { transferId: id, totalChunks });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // 5b. Upload one verified slice (with CRC-32 check)
    const chunkMatch = /^\/api\/transfers\/([^/]+)\/chunk\/(\d+)$/.exec(pathname);
    if (req.method === 'POST' && chunkMatch) {
      const transferId = decodeURIComponent(chunkMatch[1]);
      const index = Number.parseInt(chunkMatch[2], 10);
      const tx = activeTransfers.get(transferId);
      if (!tx) return sendJson(res, 404, { error: 'Transfer session not found.' });
      if (!Number.isInteger(index) || index < 0 || index >= tx.totalChunks) {
        return sendJson(res, 400, { error: 'Invalid chunk index.' });
      }

      try {
        const buf = await readRawBody(req, MAX_SLICE_BYTES);
        const expectedCrc = String(req.headers['x-chunk-crc32'] || '').toLowerCase();
        const actualCrc = crc32Hex(buf);
        if (expectedCrc && expectedCrc !== actualCrc) {
          return sendJson(res, 422, { error: `Chunk ${index} CRC mismatch.` });
        }

        const slicePath = path.join(tx.chunksDir, `${index}.slice`);
        await fs.promises.writeFile(slicePath, buf);
        tx.receivedChunks.set(index, { path: slicePath, size: buf.length, crc: actualCrc });

        return sendJson(res, 200, {
          index,
          crc: actualCrc,
          receivedCount: tx.receivedChunks.size,
          totalChunks: tx.totalChunks,
        });
      } catch (err) {
        return sendJson(res, 400, { error: err.message });
      }
    }

    // 5c. Complete a sliced transfer (keeps slices indexed or merges unencrypted stream)
    const completeMatch = /^\/api\/transfers\/([^/]+)\/complete$/.exec(pathname);
    if (req.method === 'POST' && completeMatch) {
      const transferId = decodeURIComponent(completeMatch[1]);
      const tx = activeTransfers.get(transferId);
      if (!tx) return sendJson(res, 404, { error: 'Transfer session not found.' });
      if (tx.receivedChunks.size !== tx.totalChunks) {
        return sendJson(res, 409, {
          error: `Missing chunks: received ${tx.receivedChunks.size} of ${tx.totalChunks}.`,
        });
      }

      let storedSize = 0;
      const chunkRecords = [];
      for (let i = 0; i < tx.totalChunks; i += 1) {
        const rec = tx.receivedChunks.get(i);
        storedSize += rec.size;
        chunkRecords.push(rec);
      }

      let diskPath = null;
      if (!tx.encrypted) {
        // Merge unencrypted slices sequentially into one file so native browser <a download> works cleanly
        diskPath = path.join(storageDir, `${tx.id}-${tx.name}`);
        const out = fs.createWriteStream(diskPath);
        try {
          for (const rec of chunkRecords) {
            await new Promise((resolve, reject) => {
              const rs = fs.createReadStream(rec.path);
              rs.on('error', reject);
              rs.on('end', resolve);
              rs.pipe(out, { end: false });
            });
          }
          await new Promise((resolve, reject) => {
            out.on('error', reject);
            out.end(resolve);
          });
          fs.rmSync(tx.chunksDir, { recursive: true, force: true });
        } catch (err) {
          out.destroy();
          return sendJson(res, 500, { error: 'Failed to assemble slices.', detail: err.message });
        }
      }

      const item = {
        id: tx.id,
        code: tx.batchCode || generateUniqueCode(),
        kind: 'file',
        name: tx.name,
        mimeType: tx.mimeType,
        size: tx.declaredSize,
        storedSize,
        totalChunks: tx.totalChunks,
        chunkSize: tx.chunkSize,
        encrypted: tx.encrypted,
        encMode: tx.encMode,
        encSalt: tx.encSalt,
        sender: tx.sender,
        downloadCount: 0,
        diskPath,
        chunksDir: tx.encrypted ? tx.chunksDir : null,
        chunkRecords: tx.encrypted ? chunkRecords : null,
        createdAt: new Date().toISOString(),
      };
      activeTransfers.delete(transferId);
      items.unshift(item);

      recordBeamActivity(tx.senderCid, item.size);
      const summary = publicItemSummary(item);
      broadcast('item-added', summary);
      broadcast('presence', getPresenceSnapshot());
      return sendJson(res, 201, { item: summary });
    }

    // 5d. Legacy single-stream upload (kept for compatibility, unlimited size)
    if (req.method === 'POST' && pathname === '/api/upload') {

      const rawName = req.headers['x-file-name'] || reqUrl.searchParams.get('name') || 'shared-file';
      const fileName = sanitizeFileName(String(rawName));
      const mimeType = typeof req.headers['x-file-type'] === 'string' && req.headers['x-file-type']
        ? req.headers['x-file-type']
        : (MIME_TYPES[path.extname(fileName).toLowerCase()] || 'application/octet-stream');
      const senderHeader = req.headers['x-sender'];
      const sender = typeof senderHeader === 'string' && senderHeader.trim()
        ? sanitizeFileName(decodeURIComponent(senderHeader)).slice(0, 40)
        : 'Device';

      const id = crypto.randomUUID();
      const diskPath = path.join(storageDir, `${id}-${fileName}`);
      const writeStream = fs.createWriteStream(diskPath);
      let writtenBytes = 0;
      let aborted = false;

      req.on('data', (chunk) => {
        writtenBytes += chunk.length;
      });

      req.on('aborted', () => {
        aborted = true;
        writeStream.destroy();
        fs.rm(diskPath, { force: true }, () => {});
      });

      req.pipe(writeStream);

      writeStream.on('finish', () => {
        if (aborted) return;
        const item = {
          id,
          code: generateUniqueCode(),
          kind: 'file',
          name: fileName,
          mimeType,
          size: writtenBytes,
          totalChunks: 1,
          chunkSize: writtenBytes,
          encrypted: false,
          encMode: 'none',
          sender,
          downloadCount: 0,
          diskPath,
          createdAt: new Date().toISOString(),
        };
        items.unshift(item);
        recordBeamActivity('', item.size);
        const summary = publicItemSummary(item);
        broadcast('item-added', summary);
        broadcast('presence', getPresenceSnapshot());
        sendJson(res, 201, { item: summary });
      });

      writeStream.on('error', (err) => {
        fs.rm(diskPath, { force: true }, () => {});
        if (!res.headersSent) {
          sendJson(res, 500, { error: 'Failed to save uploaded file.', detail: err.message });
        }
      });
      return;
    }

    // 6a. Manifest / individual encrypted slice download for secure sliced files
    const manifestMatch = /^\/api\/files\/([^/]+)\/manifest$/.exec(pathname);
    if (req.method === 'GET' && manifestMatch) {
      const id = decodeURIComponent(manifestMatch[1]);
      const item = items.find((entry) => entry.id === id && entry.kind === 'file');
      if (!item) return sendJson(res, 404, { error: 'File not found.' });
      return sendJson(res, 200, publicItemSummary(item));
    }

    const sliceDlMatch = /^\/api\/files\/([^/]+)\/chunk\/(\d+)$/.exec(pathname);
    if (req.method === 'GET' && sliceDlMatch) {
      const id = decodeURIComponent(sliceDlMatch[1]);
      const index = Number.parseInt(sliceDlMatch[2], 10);
      const item = items.find((entry) => entry.id === id && entry.kind === 'file');
      if (!item || !item.chunkRecords || !item.chunkRecords[index]) {
        return sendJson(res, 404, { error: 'Slice not found.' });
      }
      const rec = item.chunkRecords[index];
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': rec.size,
        'X-Chunk-Crc32': rec.crc,
        'Cache-Control': 'no-store',
      });
      const rs = fs.createReadStream(rec.path);
      if (index === item.totalChunks - 1) {
        rs.on('end', () => res.once('finish', () => scheduleForgetItem(item)));
      }
      rs.pipe(res);
      return;
    }

    // 6a-bis. Look up active shared file(s) by 6-digit receive code (supports single or multi-file batch)
    if (req.method === 'GET' && pathname.startsWith('/api/code/')) {
      const code = decodeURIComponent(pathname.slice('/api/code/'.length)).replace(/\D/g, '');
      const matched = code ? items.filter((entry) => entry.kind === 'file' && entry.code === code) : [];
      if (matched.length === 0) return sendJson(res, 404, { error: 'No active file found for that 6-digit code.' });
      const summaries = matched.map(publicItemSummary);
      return sendJson(res, 200, { item: summaries[0], items: summaries });
    }

    // 6b. Direct Google Lens / Phone Camera download route (/d/:id)
    if (req.method === 'GET' && pathname.startsWith('/d/')) {
      const id = decodeURIComponent(pathname.slice('/d/'.length));
      const item = items.find((entry) => entry.id === id && entry.kind === 'file');
      if (!item) return sendJson(res, 404, { error: 'File not found or expired.' });
      if (item.encrypted) {
        res.writeHead(302, { Location: `/?unlock=${encodeURIComponent(item.id)}` });
        return res.end();
      }
      if (!req.headers.range || /^bytes=0-/.test(req.headers.range)) {
        recordLensDownload(req, item);
      }
      return streamFileDownload(req, res, item);
    }

    // 6c. Download unencrypted shared file (supports Range requests for 1 GB streaming)
    if (req.method === 'GET' && pathname.startsWith('/api/files/')) {
      const id = decodeURIComponent(pathname.slice('/api/files/'.length));
      const item = items.find((entry) => entry.id === id && entry.kind === 'file');
      if (item && (!req.headers.range || /^bytes=0-/.test(req.headers.range))) {
        recordLensDownload(req, item);
      }
      return streamFileDownload(req, res, item);
    }

    // 7. Delete an item
    if (req.method === 'DELETE' && pathname.startsWith('/api/items/')) {
      const id = decodeURIComponent(pathname.slice('/api/items/'.length));
      if (!removeSharedItem(id)) return sendJson(res, 404, { error: 'Item not found.' });
      return sendJson(res, 200, { removedId: id });
    }

    // 8. Static web files from ./public
    if (req.method === 'GET' || req.method === 'HEAD') {
      const requested = pathname === '/' ? '/index.html' : pathname;
      const safePath = path.normalize(requested).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(PUBLIC_DIR, safePath);

      if (!fullPath.startsWith(PUBLIC_DIR)) {
        res.writeHead(403);
        return res.end('Forbidden');
      }

      fs.stat(fullPath, (err, stat) => {
        if (err || !stat.isFile()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('Not Found');
        }
        const ext = path.extname(fullPath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';
        const isVendorAsset = fullPath.includes(`${path.sep}vendor${path.sep}`) || ext === '.svg';
        const hasVersionParam = reqUrl.searchParams.has('v');
        const cacheControl = (isVendorAsset || hasVersionParam)
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';

        if (COMPRESSIBLE_EXTS.has(ext) && stat.size <= 1024 * 1024) {
          const asset = getCompressedAsset(fullPath, stat, ext);
          if (req.headers['if-none-match'] === asset.etag) {
            res.writeHead(304, {
              'ETag': asset.etag,
              'Cache-Control': cacheControl,
              'Vary': 'Accept-Encoding',
            });
            return res.end();
          }
          const acceptEnc = String(req.headers['accept-encoding'] || '');
          let encoding = null;
          let body = asset.raw;
          if (acceptEnc.includes('br') && asset.br) {
            encoding = 'br';
            body = asset.br;
          } else if (acceptEnc.includes('gzip') && asset.gzip) {
            encoding = 'gzip';
            body = asset.gzip;
          }
          const headers = {
            'Content-Type': contentType,
            'Content-Length': body.length,
            'ETag': asset.etag,
            'Cache-Control': cacheControl,
            'Vary': 'Accept-Encoding',
          };
          if (encoding) headers['Content-Encoding'] = encoding;
          res.writeHead(200, headers);
          if (req.method === 'HEAD') return res.end();
          return res.end(body);
        }

        res.writeHead(200, {
          'Content-Type': contentType,
          'Content-Length': stat.size,
          'Cache-Control': cacheControl,
        });
        if (req.method === 'HEAD') return res.end();
        fs.createReadStream(fullPath, { highWaterMark: 256 * 1024 }).pipe(res);
      });
      return;
    }

    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
  });

  server.cleanupStorage = () => {
    for (const item of items) {
      if (item.diskPath) fs.rmSync(item.diskPath, { force: true });
      if (item.chunksDir) fs.rmSync(item.chunksDir, { recursive: true, force: true });
    }
    for (const tx of activeTransfers.values()) {
      fs.rmSync(tx.chunksDir, { recursive: true, force: true });
    }
    activeTransfers.clear();
    items.length = 0;
  };

  server.on('connection', (socket) => socket.setNoDelay(true));
  server.keepAliveTimeout = 60000;
  server.headersTimeout = 65000;

  return server;
}

if (require.main === module) {
  const portArgIndex = process.argv.indexOf('--port');
  const cliPort = portArgIndex !== -1 ? Number(process.argv[portArgIndex + 1]) : NaN;
  const port = Number.isFinite(cliPort) ? cliPort : Number(process.env.PORT || 3000);

  const server = createAppServer({ port });

  server.listen(port, '0.0.0.0', () => {
    const actualPort = server.address().port;
    const addresses = getLocalAddresses();
    console.log('\n  CampusBeam — Two-End Offline Student Share (Up to 1 GB)');
    console.log('  =======================================================');
    console.log(`  Computer URL : http://localhost:${actualPort}`);
    if (addresses.length > 0) {
      console.log('  Phone URLs   : (0 MB internet needed on same Wi-Fi / Hotspot)');
      for (const entry of addresses) {
        console.log(`    - http://${entry.address}:${actualPort}  [${entry.interfaceName}]`);
      }
    } else {
      console.log('  Phone URLs   : Connect to Wi-Fi or enable Mobile Hotspot for a LAN IP.');
    }
    console.log('\n  Press Ctrl+C to stop.\n');
  });

  const shutdown = () => {
    server.cleanupStorage();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = {
  createAppServer,
  getLocalAddresses,
  sanitizeFileName,
  crc32Hex,
  MAX_FILE_BYTES,
};
