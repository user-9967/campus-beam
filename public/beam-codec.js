(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.CampusBeamCodec = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const MAX_FILE_BYTES = Number.MAX_SAFE_INTEGER; // No artificial file size cap
  const SINGLE_QR_MAX_UTF8_BYTES = 500;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8');

  function getSubtleCrypto() {
    if (globalThis.crypto && globalThis.crypto.subtle) {
      return globalThis.crypto.subtle;
    }
    if (typeof require === 'function') {
      try {
        return require('node:crypto').webcrypto.subtle;
      } catch {
        return null;
      }
    }
    return null;
  }

  function getRandomBytes(length) {
    const out = new Uint8Array(length);
    if (globalThis.crypto && globalThis.crypto.getRandomValues) {
      globalThis.crypto.getRandomValues(out);
      return out;
    }
    for (let i = 0; i < length; i += 1) {
      out[i] = Math.floor(Math.random() * 256);
    }
    return out;
  }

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

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
  }

  function crc32Number(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) {
      crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function bytesToBase64(bytes) {
    const chunk = 8192;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunk) {
      const slice = bytes.subarray(i, i + chunk);
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  }

  function base64ToBytes(b64) {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  }

  function generateTransferId() {
    const rand = Math.floor(Math.random() * 0xfffff);
    return rand.toString(36).padStart(4, '0').slice(0, 4);
  }

  // Derive AES-GCM key (when subtle crypto is available)
  async function deriveAesKey(passcode, saltText) {
    const subtle = getSubtleCrypto();
    if (!subtle) return null;
    const baseKey = await subtle.importKey(
      'raw',
      encoder.encode(passcode),
      'PBKDF2',
      false,
      ['deriveKey'],
    );
    return subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: encoder.encode(`campusbeam-v2:${saltText}`),
        iterations: 10000,
        hash: 'SHA-256',
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
  }

  // Fallback keystream generator when window.crypto.subtle is unavailable (plain http LAN)
  function xorStreamTransform(bytes, passcode, saltText, index) {
    const seedBytes = encoder.encode(`${passcode}|${saltText}|${index}`);
    let state = crc32Number(seedBytes) || 0x9e3779b9;
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      out[i] = bytes[i] ^ (state & 0xff);
    }
    return out;
  }

  async function createSliceCipher(passcode, transferId, options = {}) {
    if (!passcode) {
      return {
        mode: 'none',
        flag: '0',
        protect: async (plainBytes) => plainBytes,
        unprotect: async (rawBytes) => rawBytes,
      };
    }

    const requestedMode = options.mode || null;
    const subtle = requestedMode === 'pin-xor' ? null : getSubtleCrypto();
    if (requestedMode === 'aes-gcm' && !subtle) {
      throw new Error('AES-256-GCM requires HTTPS or localhost on this device.');
    }
    if (subtle) {
      const key = await deriveAesKey(passcode, transferId);
      return {
        mode: 'aes-gcm',
        flag: 'A',
        protect: async (plainBytes, index) => {
          const iv = getRandomBytes(12);
          const aad = encoder.encode(`${transferId}:${index}`);
          const cipherBuf = await subtle.encrypt(
            { name: 'AES-GCM', iv, additionalData: aad },
            key,
            plainBytes,
          );
          const cipherBytes = new Uint8Array(cipherBuf);
          const packed = new Uint8Array(12 + cipherBytes.length);
          packed.set(iv, 0);
          packed.set(cipherBytes, 12);
          return packed;
        },
        unprotect: async (packedBytes, index) => {
          if (packedBytes.length < 28) {
            throw new Error('Encrypted slice is truncated.');
          }
          const iv = packedBytes.subarray(0, 12);
          const cipherBytes = packedBytes.subarray(12);
          const aad = encoder.encode(`${transferId}:${index}`);
          try {
            const plainBuf = await subtle.decrypt(
              { name: 'AES-GCM', iv, additionalData: aad },
              key,
              cipherBytes,
            );
            return new Uint8Array(plainBuf);
          } catch {
            throw new Error('Wrong PIN or corrupted encrypted slice.');
          }
        },
      };
    }

    // Pure-JS PIN scramble + 4-byte integrity tag fallback for non-HTTPS LAN links
    const pinBytes = encoder.encode(passcode);
    return {
      mode: 'pin-xor',
      flag: 'X',
      protect: async (plainBytes, index) => {
        const tag = crc32Number(concatBytes([pinBytes, plainBytes]));
        const masked = xorStreamTransform(plainBytes, passcode, transferId, index);
        const packed = new Uint8Array(4 + masked.length);
        new DataView(packed.buffer).setUint32(0, tag, false);
        packed.set(masked, 4);
        return packed;
      },
      unprotect: async (packedBytes, index) => {
        if (packedBytes.length < 4) throw new Error('Encrypted slice is truncated.');
        const expectedTag = new DataView(packedBytes.buffer, packedBytes.byteOffset, 4).getUint32(0, false);
        const masked = packedBytes.subarray(4);
        const plainBytes = xorStreamTransform(masked, passcode, transferId, index);
        const actualTag = crc32Number(concatBytes([pinBytes, plainBytes]));
        if (actualTag !== expectedTag) {
          throw new Error('Wrong PIN or corrupted encrypted slice.');
        }
        return plainBytes;
      },
    };
  }

  function concatBytes(arrays) {
    let total = 0;
    for (const arr of arrays) total += arr.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const arr of arrays) {
      out.set(arr, offset);
      offset += arr.length;
    }
    return out;
  }

  async function readSourceSlice(source, start, end) {
    if (source instanceof Uint8Array) {
      return source.subarray(start, end);
    }
    if (source && typeof source.slice === 'function') {
      const buf = await source.slice(start, end).arrayBuffer();
      return new Uint8Array(buf);
    }
    throw new Error('Unsupported data source.');
  }

  /**
   * Lazy, memory-safe chunk slicer supporting up to 1 GB files via Blob.slice().
   */
  class ChunkedBeamSource {
    constructor({ kind, text = '', file = null, name = 'shared-file', mimeType = 'application/octet-stream', chunkSize = 320, passcode = '' }) {
      this.kind = kind;
      this.chunkSize = Math.max(120, Math.min(1400, Number(chunkSize || 320)));
      this.passcode = String(passcode || '');
      this.id = generateTransferId();
      this._cipherPromise = null;

      if (kind === 'text') {
        const bytes = encoder.encode(String(text || ''));
        this.source = bytes;
        this.totalBytes = bytes.length;
        this.name = 'note.txt';
        this.mimeType = 'text/plain; charset=utf-8';
        this.isSingleStatic = !this.passcode && this.totalBytes > 0 && this.totalBytes <= SINGLE_QR_MAX_UTF8_BYTES;
        this.singleText = String(text || '');
      } else {
        if (!file) throw new Error('No file selected.');
        const size = file instanceof Uint8Array ? file.length : Number(file.size || 0);
        if (size <= 0) throw new Error('Selected file is empty.');
        if (size > MAX_FILE_BYTES) {
          throw new Error('File exceeds the 1 GB limit.');
        }
        this.source = file;
        this.totalBytes = size;
        this.name = String(file.name || name || 'shared-file');
        this.mimeType = String(file.type || mimeType || 'application/octet-stream');
        this.isSingleStatic = false;
      }

      this.totalChunks = this.totalBytes === 0
        ? 0
        : (this.isSingleStatic ? 1 : Math.ceil(this.totalBytes / this.chunkSize));

      this.compressed = false;
      this._updateMetaB64();
    }

    _updateMetaB64() {
      const metaObj = this.kind === 'text'
        ? { k: 't', s: this.totalBytes, ...(this.compressed ? { z: 1 } : {}) }
        : { k: 'f', n: this.name.slice(0, 140), m: this.mimeType.slice(0, 90), s: this.totalBytes, ...(this.compressed ? { z: 1 } : {}) };
      this.metaB64 = bytesToBase64(encoder.encode(JSON.stringify(metaObj)));
    }

    async tryCompress() {
      if (this.isSingleStatic || this.totalBytes === 0 || this.totalBytes > 2 * 1024 * 1024) return false;
      if (typeof CompressionStream !== 'function') return false;
      const compressibleExt = /\.(txt|md|json|csv|js|ts|py|html|css|xml|svg|sql|yaml|yml)$/i;
      if (this.kind === 'file' && !compressibleExt.test(this.name) && !this.mimeType.startsWith('text/')) {
        return false;
      }
      const raw = await readSourceSlice(this.source, 0, this.totalBytes);
      const zipped = await compressBytes(raw);
      if (zipped && zipped.length < raw.length * 0.9) {
        this.source = zipped;
        this.totalBytes = zipped.length;
        this.totalChunks = Math.ceil(this.totalBytes / this.chunkSize);
        this.compressed = true;
        this._updateMetaB64();
        return true;
      }
      return false;
    }

    async _getCipher() {
      if (!this._cipherPromise) {
        this._cipherPromise = createSliceCipher(this.passcode, this.id);
      }
      return this._cipherPromise;
    }

    async getEncryptionMode() {
      const cipher = await this._getCipher();
      return cipher.mode;
    }

    async getFrame(index) {
      if (this.totalChunks === 0) return '';
      if (this.isSingleStatic) return this.singleText;

      const safeIdx = Math.max(0, Math.min(this.totalChunks - 1, index));
      const start = safeIdx * this.chunkSize;
      const end = Math.min(start + this.chunkSize, this.totalBytes);
      const plainBytes = await readSourceSlice(this.source, start, end);
      const cipher = await this._getCipher();
      const wireBytes = await cipher.protect(plainBytes, safeIdx);
      const chunkCrc = crc32(wireBytes);
      const dataB64 = bytesToBase64(wireBytes);
      const metaSlot = safeIdx === 0 ? this.metaB64 : '';

      return `CB2|${this.id}|${safeIdx}|${this.totalChunks}|${chunkCrc}|${cipher.flag}|${metaSlot}|${dataB64}`;
    }
  }

  /**
   * Backward-compatible batch encoder helper for small payloads and tests.
   */
  async function encodePayloadFrames(payload, options = {}) {
    if (payload.kind === 'text' && !String(payload.text || '')) {
      return { mode: 'empty', frames: [], totalBytes: 0 };
    }
    const source = new ChunkedBeamSource({
      kind: payload.kind,
      text: payload.text,
      file: payload.kind === 'file' ? payload.bytes : null,
      name: payload.name,
      mimeType: payload.mimeType,
      chunkSize: options.chunkSize || 320,
      passcode: options.passcode || '',
    });
    const frames = [];
    for (let i = 0; i < source.totalChunks; i += 1) {
      frames.push(await source.getFrame(i));
    }
    return {
      mode: source.isSingleStatic ? 'single' : 'stream',
      id: source.id,
      totalBytes: source.totalBytes,
      totalChunks: source.totalChunks,
      encMode: await source.getEncryptionMode(),
      frames,
    };
  }

  function parseFrame(rawText) {
    if (typeof rawText !== 'string') return null;

    if (rawText.startsWith('CB2|')) {
      const parts = rawText.split('|');
      if (parts.length !== 8) return null;
      const [, id, idxStr, totalStr, chunkCrc, encFlag, metaB64, dataB64] = parts;
      const index = Number.parseInt(idxStr, 10);
      const total = Number.parseInt(totalStr, 10);
      if (!id || !Number.isInteger(index) || !Number.isInteger(total) || index < 0 || total < 1 || index >= total) {
        return null;
      }
      if (!/^[0-9a-f]{8}$/i.test(chunkCrc)) return null;
      try {
        const wireBytes = base64ToBytes(dataB64);
        if (crc32(wireBytes) !== chunkCrc.toLowerCase()) {
          return null; // Reject corrupted optical slice immediately
        }
        let meta = null;
        if (metaB64) {
          meta = JSON.parse(decoder.decode(base64ToBytes(metaB64)));
        }
        return {
          version: 2,
          isStream: true,
          id,
          index,
          total,
          encFlag: encFlag || '0',
          meta,
          chunkBytes: wireBytes,
        };
      } catch {
        return null;
      }
    }

    if (rawText.startsWith('CB1|')) {
      const parts = rawText.split('|');
      if (parts.length !== 7) return null;
      const [, id, idxStr, totalStr, crc, metaB64, dataB64] = parts;
      const index = Number.parseInt(idxStr, 10);
      const total = Number.parseInt(totalStr, 10);
      if (!id || !Number.isInteger(index) || !Number.isInteger(total) || index < 0 || total < 1 || index >= total) {
        return null;
      }
      if (!/^[0-9a-f]{8}$/i.test(crc)) return null;
      try {
        const chunkBytes = base64ToBytes(dataB64);
        let meta = null;
        if (metaB64) {
          meta = JSON.parse(decoder.decode(base64ToBytes(metaB64)));
        }
        return {
          version: 1,
          isStream: true,
          id,
          index,
          total,
          crc: crc.toLowerCase(),
          encFlag: '0',
          meta,
          chunkBytes,
        };
      } catch {
        return null;
      }
    }

    return { isStream: false, text: rawText };
  }

  class BeamAssembler {
    constructor() {
      this.reset();
    }

    reset() {
      this.version = 2;
      this.id = null;
      this.total = 0;
      this.crc = '';
      this.encFlag = '0';
      this.meta = null;
      this.chunks = new Map();
    }

    ingest(rawText) {
      const parsed = parseFrame(rawText);
      if (!parsed) return { status: 'ignored' };

      if (!parsed.isStream) {
        return {
          status: 'complete',
          verified: true,
          encrypted: false,
          kind: 'text',
          text: parsed.text,
          receivedCount: 1,
          total: 1,
        };
      }

      if (this.id !== parsed.id || this.total !== parsed.total || this.version !== parsed.version) {
        this.reset();
        this.version = parsed.version;
        this.id = parsed.id;
        this.total = parsed.total;
        this.crc = parsed.crc || '';
        this.encFlag = parsed.encFlag || '0';
      }

      if (parsed.meta) this.meta = parsed.meta;
      if (!this.chunks.has(parsed.index)) {
        this.chunks.set(parsed.index, parsed.chunkBytes);
      }

      const receivedIndices = Array.from(this.chunks.keys());
      const complete = this.chunks.size === this.total && this.meta !== null;
      if (!complete) {
        return {
          status: 'progress',
          id: this.id,
          receivedCount: this.chunks.size,
          total: this.total,
          hasMeta: this.meta !== null,
          encrypted: this.encFlag !== '0',
          receivedIndices,
        };
      }

      if (this.encFlag !== '0') {
        return {
          status: 'needs-pin',
          id: this.id,
          encFlag: this.encFlag,
          kind: this.meta.k === 't' ? 'text' : 'file',
          name: this.meta.n || 'received-file',
          mimeType: this.meta.m || 'application/octet-stream',
          declaredSize: this.meta.s || 0,
          receivedCount: this.total,
          total: this.total,
          receivedIndices,
        };
      }

      return this._finalizePlain();
    }

    _finalizePlain() {
      const ordered = [];
      for (let i = 0; i < this.total; i += 1) {
        ordered.push(this.chunks.get(i));
      }

      let verified = true;
      if (this.version === 1 && this.crc) {
        const combined = concatBytes(ordered);
        verified = crc32(combined) === this.crc;
      }

      if (this.meta.k === 't') {
        const combined = concatBytes(ordered);
        return {
          status: 'complete',
          verified,
          encrypted: false,
          compressed: Boolean(this.meta.z),
          kind: 'text',
          text: this.meta.z ? '' : decoder.decode(combined),
          chunks: ordered,
          totalBytes: combined.length,
          receivedCount: this.total,
          total: this.total,
        };
      }

      let totalBytes = 0;
      for (const c of ordered) totalBytes += c.length;

      return {
        status: 'complete',
        verified,
        encrypted: false,
        compressed: Boolean(this.meta.z),
        kind: 'file',
        name: this.meta.n || 'received-file',
        mimeType: this.meta.m || 'application/octet-stream',
        chunks: ordered,
        totalBytes,
        receivedCount: this.total,
        total: this.total,
      };
    }

    async decryptAndFinalize(passcode) {
      if (this.chunks.size !== this.total || !this.meta) {
        throw new Error('Transfer is incomplete.');
      }
      if (!passcode) {
        throw new Error('Enter the transfer PIN to decrypt.');
      }

      let cipher;
      if (this.encFlag === 'A') {
        const subtle = getSubtleCrypto();
        if (!subtle) {
          throw new Error('AES-GCM decryption requires HTTPS or localhost.');
        }
        const key = await deriveAesKey(passcode, this.id);
        cipher = {
          unprotect: async (packedBytes, index) => {
            const iv = packedBytes.subarray(0, 12);
            const cipherBytes = packedBytes.subarray(12);
            const aad = encoder.encode(`${this.id}:${index}`);
            try {
              const plainBuf = await subtle.decrypt(
                { name: 'AES-GCM', iv, additionalData: aad },
                key,
                cipherBytes,
              );
              return new Uint8Array(plainBuf);
            } catch {
              throw new Error('Incorrect PIN or corrupted encrypted slice.');
            }
          },
        };
      } else {
        const pinBytes = encoder.encode(passcode);
        cipher = {
          unprotect: async (packedBytes, index) => {
            const expectedTag = new DataView(packedBytes.buffer, packedBytes.byteOffset, 4).getUint32(0, false);
            const masked = packedBytes.subarray(4);
            const plainBytes = xorStreamTransform(masked, passcode, this.id, index);
            const actualTag = crc32Number(concatBytes([pinBytes, plainBytes]));
            if (actualTag !== expectedTag) {
              throw new Error('Incorrect PIN or corrupted encrypted slice.');
            }
            return plainBytes;
          },
        };
      }

      const ordered = [];
      let totalBytes = 0;
      for (let i = 0; i < this.total; i += 1) {
        const plain = await cipher.unprotect(this.chunks.get(i), i);
        ordered.push(plain);
        totalBytes += plain.length;
      }

      if (this.meta.k === 't') {
        const combined = concatBytes(ordered);
        return {
          status: 'complete',
          verified: true,
          encrypted: true,
          compressed: Boolean(this.meta.z),
          kind: 'text',
          text: this.meta.z ? '' : decoder.decode(combined),
          chunks: ordered,
          totalBytes,
          receivedCount: this.total,
          total: this.total,
        };
      }

      return {
        status: 'complete',
        verified: true,
        encrypted: true,
        compressed: Boolean(this.meta.z),
        kind: 'file',
        name: this.meta.n || 'received-file',
        mimeType: this.meta.m || 'application/octet-stream',
        chunks: ordered,
        totalBytes,
        receivedCount: this.total,
        total: this.total,
      };
    }
  }

  async function compressBytes(bytes) {
    if (typeof CompressionStream !== 'function') return null;
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const out = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(out);
  }

  async function decompressBytes(bytes) {
    if (typeof DecompressionStream !== 'function') {
      throw new Error('DecompressionStream is not supported in this browser.');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  }

  async function finalizeOutcome(outcome) {
    if (!outcome || outcome.status !== 'complete' || !outcome.compressed) return outcome;
    const combined = concatBytes(outcome.chunks || []);
    const plain = await decompressBytes(combined);
    if (outcome.kind === 'text') {
      return {
        ...outcome,
        compressed: false,
        text: decoder.decode(plain),
        chunks: [plain],
        totalBytes: plain.length,
      };
    }
    return {
      ...outcome,
      compressed: false,
      chunks: [plain],
      totalBytes: plain.length,
    };
  }

  function unescapeWifiField(val) {
    return String(val || '').replace(/\\([\\;,:])/g, '$1');
  }

  function parseStructuredQrPayload(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return { type: 'text', text: '' };

    if (/^https?:\/\/\S+$/i.test(text)) {
      return { type: 'url', url: text };
    }

    if (/^WIFI:/i.test(text)) {
      const fields = {};
      const body = text.slice(5);
      // Match unescaped key:value; pairs
      const parts = body.match(/(?:\\.|[^;])+/g) || [];
      for (const part of parts) {
        const sep = part.indexOf(':');
        if (sep !== -1) {
          const k = part.slice(0, sep).toUpperCase();
          const v = unescapeWifiField(part.slice(sep + 1));
          fields[k] = v;
        }
      }
      return {
        type: 'wifi',
        ssid: fields.S || '',
        auth: fields.T || 'nopass',
        password: fields.P || '',
        hidden: fields.H === 'true',
      };
    }

    if (/^BEGIN:VCARD/i.test(text)) {
      const lines = text.split(/\r?\n/);
      const getVal = (prefix) => {
        const line = lines.find((l) => l.toUpperCase().startsWith(prefix));
        if (!line) return '';
        const colon = line.indexOf(':');
        return colon !== -1 ? line.slice(colon + 1).trim() : '';
      };
      return {
        type: 'vcard',
        name: getVal('FN') || getVal('N').replace(/;/g, ' ').trim(),
        phone: getVal('TEL'),
        email: getVal('EMAIL'),
        org: getVal('ORG'),
        raw: text,
      };
    }

    if (/^mailto:/i.test(text)) {
      return { type: 'email', uri: text, email: text.replace(/^mailto:/i, '').split('?')[0] };
    }

    if (/^tel:/i.test(text)) {
      return { type: 'phone', uri: text, phone: text.replace(/^tel:/i, '') };
    }

    if (/^(?:smsto|sms):/i.test(text)) {
      const body = text.replace(/^(?:smsto|sms):/i, '');
      const [phone, ...rest] = body.split(':');
      return { type: 'sms', phone: phone || '', message: rest.join(':') };
    }

    return { type: 'text', text: rawText };
  }

  return {
    MAX_FILE_BYTES,
    SINGLE_QR_MAX_UTF8_BYTES,
    crc32,
    bytesToBase64,
    base64ToBytes,
    concatBytes,
    compressBytes,
    decompressBytes,
    finalizeOutcome,
    parseStructuredQrPayload,
    createSliceCipher,
    ChunkedBeamSource,
    encodePayloadFrames,
    parseFrame,
    BeamAssembler,
  };
}));
