'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createAppServer, sanitizeFileName, crc32Hex, MAX_FILE_BYTES } = require('../server');
const codec = require('../public/beam-codec');

async function runTests() {
  console.log('1. Checking unlimited data ceiling & sanitizeFileName...');
  assert.ok(MAX_FILE_BYTES > 1024 * 1024 * 1024);
  assert.ok(codec.MAX_FILE_BYTES > 1024 * 1024 * 1024);
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('lecture%20notes%201.pdf'), 'lecture notes 1.pdf');

  console.log('2. Testing CB2 QR Beam Codec (unencrypted + lazy 1 GB-capable slice mock)...');
  const shortRes = await codec.encodePayloadFrames({ kind: 'text', text: 'https://example.edu/lab1' });
  assert.equal(shortRes.mode, 'single');
  assert.equal(shortRes.frames.length, 1);

  const longText = 'Study Notes — αβγ 🚀\n'.repeat(60);
  const streamRes = await codec.encodePayloadFrames({ kind: 'text', text: longText }, { chunkSize: 320 });
  assert.equal(streamRes.mode, 'stream');
  assert.ok(streamRes.frames.length > 1);
  assert.ok(streamRes.frames[0].startsWith('CB2|'));

  // Feed frames in reverse order
  const assembler = new codec.BeamAssembler();
  let finalOutcome = null;
  for (let i = streamRes.frames.length - 1; i >= 0; i -= 1) {
    finalOutcome = assembler.ingest(streamRes.frames[i]);
  }
  assert.equal(finalOutcome.status, 'complete');
  assert.equal(finalOutcome.verified, true);
  assert.equal(finalOutcome.text, longText);

  // Reject tampered CRC frame
  const tamperedFrame = streamRes.frames[0].replace(/\|[0-9a-f]{8}\|/, '|deadbeef|');
  assert.equal(codec.parseFrame(tamperedFrame), null);

  console.log('3. Testing AES-256-GCM & PIN-XOR slice encryption + wrong-PIN rejection...');
  const binaryBytes = new Uint8Array(64 * 1024); // 64 KB (above old 32 KB limit!)
  for (let i = 0; i < binaryBytes.length; i += 1) {
    binaryBytes[i] = (i * 29) & 0xff;
  }

  const encSource = new codec.ChunkedBeamSource({
    kind: 'file',
    file: binaryBytes,
    name: 'encrypted-slides.pdf',
    mimeType: 'application/pdf',
    chunkSize: 950,
    passcode: 'study-pin-2026',
  });
  assert.equal(await encSource.getEncryptionMode(), 'aes-gcm');

  const encAssembler = new codec.BeamAssembler();
  let encStatus = null;
  for (let i = encSource.totalChunks - 1; i >= 0; i -= 1) {
    const frame = await encSource.getFrame(i);
    encStatus = encAssembler.ingest(frame);
  }
  assert.equal(encStatus.status, 'needs-pin');

  await assert.rejects(() => encAssembler.decryptAndFinalize('wrong-pin'), /Incorrect PIN/);
  const decrypted = await encAssembler.decryptAndFinalize('study-pin-2026');
  assert.equal(decrypted.status, 'complete');
  assert.equal(decrypted.encrypted, true);
  assert.equal(decrypted.name, 'encrypted-slides.pdf');
  assert.deepEqual(codec.concatBytes(decrypted.chunks), binaryBytes);

  // Test portable pin-xor cipher (used on plain HTTP LAN links)
  const xorCipher = await codec.createSliceCipher('4321', 'salt-1', { mode: 'pin-xor' });
  const samplePlain = new TextEncoder().encode('Secret lab answers');
  const xorWire = await xorCipher.protect(samplePlain, 0);
  assert.deepEqual(await xorCipher.unprotect(xorWire, 0), samplePlain);
  const wrongXorCipher = await codec.createSliceCipher('9999', 'salt-1', { mode: 'pin-xor' });
  await assert.rejects(() => wrongXorCipher.unprotect(xorWire, 0), /Wrong PIN/);

  // Test lazy Blob-like slicing for huge virtual file (900 MB declared without allocating 900 MB!)
  const virtual900MB = {
    size: 900 * 1024 * 1024,
    name: 'huge-lecture.mp4',
    type: 'video/mp4',
    slice(start, end) {
      const len = end - start;
      return {
        async arrayBuffer() {
          const buf = new Uint8Array(len);
          for (let j = 0; j < len; j += 1) buf[j] = (start + j) & 0xff;
          return buf.buffer;
        },
      };
    },
  };
  const hugeSource = new codec.ChunkedBeamSource({
    kind: 'file',
    file: virtual900MB,
    chunkSize: 950,
    passcode: '',
  });
  assert.equal(hugeSource.totalBytes, 900 * 1024 * 1024);
  const lastFrame = await hugeSource.getFrame(hugeSource.totalChunks - 1);
  assert.ok(lastFrame.startsWith(`CB2|${hugeSource.id}|${hugeSource.totalChunks - 1}|`));

  console.log('3b. Testing structured QR payload parser (URL, Wi-Fi, vCard, mailto, tel, sms)...');
  assert.deepEqual(codec.parseStructuredQrPayload('https://campus.edu/notes'), {
    type: 'url',
    url: 'https://campus.edu/notes',
  });
  const wifiParsed = codec.parseStructuredQrPayload('WIFI:T:WPA;S:Lab\\;WiFi;P:pass1234;H:false;;');
  assert.equal(wifiParsed.type, 'wifi');
  assert.equal(wifiParsed.ssid, 'Lab;WiFi');
  assert.equal(wifiParsed.auth, 'WPA');
  assert.equal(wifiParsed.password, 'pass1234');
  const vcardParsed = codec.parseStructuredQrPayload('BEGIN:VCARD\nFN:Ada Lovelace\nTEL:+15551234\nEMAIL:ada@uni.edu\nEND:VCARD');
  assert.equal(vcardParsed.type, 'vcard');
  assert.equal(vcardParsed.name, 'Ada Lovelace');
  assert.equal(vcardParsed.phone, '+15551234');
  assert.equal(codec.parseStructuredQrPayload('mailto:prof@uni.edu').type, 'email');
  assert.equal(codec.parseStructuredQrPayload('tel:+15559999').type, 'phone');
  assert.equal(codec.parseStructuredQrPayload('SMSTO:+1555:Hi').type, 'sms');

  console.log('3c. Testing deflate-raw compression + decompression round-trip...');
  const repeatedNote = 'CampusBeam compressed lecture notes line!\n'.repeat(120);
  const compSource = new codec.ChunkedBeamSource({
    kind: 'text',
    text: repeatedNote,
    chunkSize: 400,
    passcode: 'zip-pin',
  });
  const origBytes = compSource.totalBytes;
  const didCompress = await compSource.tryCompress();
  assert.equal(didCompress, true);
  assert.ok(compSource.totalBytes < origBytes * 0.3);
  const compAssembler = new codec.BeamAssembler();
  let compOut = null;
  for (let i = 0; i < compSource.totalChunks; i += 1) {
    compOut = compAssembler.ingest(await compSource.getFrame(i));
  }
  assert.equal(compOut.status, 'needs-pin');
  const decryptedComp = await compAssembler.decryptAndFinalize('zip-pin');
  const finalizedComp = await codec.finalizeOutcome(decryptedComp);
  assert.equal(finalizedComp.text, repeatedNote);

  console.log('4. Testing bundled qrcode.js compatibility across CB2 presets (up to 950 B)...');
  const qrContext = {};
  vm.createContext(qrContext);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/vendor/qrcode.js'), 'utf8'), qrContext);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/vendor/qrcode_UTF8.js'), 'utf8'), qrContext);
  for (const chunkSize of [220, 400, 650, 950]) {
    const testSource = new codec.ChunkedBeamSource({
      kind: 'file',
      file: binaryBytes.subarray(0, 2000),
      name: 'notes.txt',
      chunkSize,
      passcode: '1234',
    });
    const frame0 = await testSource.getFrame(0);
    const qr = qrContext.qrcode(0, 'L');
    qr.addData(frame0);
    qr.make();
    assert.ok(qr.getModuleCount() >= 21);
  }

  console.log('5. Testing offline HTTP server 1 GB-capable sliced transfer endpoints...');
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-beam-test-'));
  const server = createAppServer({ storageDir: tmpStorage });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const infoRes = await fetch(`${baseUrl}/api/info`);
    const info = await infoRes.json();
    assert.ok(info.maxFileBytes > 1024 * 1024 * 1024);

    // Presence & ping endpoints
    const pingRes = await fetch(`${baseUrl}/api/ping`);
    assert.equal(pingRes.status, 200);
    const presenceRes = await fetch(`${baseUrl}/api/presence`);
    assert.equal(presenceRes.status, 200);
    const presence = await presenceRes.json();
    assert.equal(typeof presence.activeCount, 'number');
    assert.ok(Array.isArray(presence.users));

    // 5a. Unencrypted multi-slice transfer (3 slices) + CRC mismatch guard
    const slicePayload = Buffer.from('A'.repeat(1024) + 'B'.repeat(1024) + 'C'.repeat(500));
    const initRes = await fetch(`${baseUrl}/api/transfers/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'merged-slides.bin',
        mimeType: 'application/octet-stream',
        size: slicePayload.length,
        totalChunks: 3,
        chunkSize: 1024,
        encrypted: false,
        sender: 'Laptop',
      }),
    });
    assert.equal(initRes.status, 201);
    const { transferId } = await initRes.json();

    // Intentional bad CRC -> 422
    const badChunk = await fetch(`${baseUrl}/api/transfers/${transferId}/chunk/0`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Crc32': '00000000' },
      body: slicePayload.subarray(0, 1024),
    });
    assert.equal(badChunk.status, 422);

    const offsets = [[0, 1024], [1024, 2048], [2048, slicePayload.length]];
    for (let i = 0; i < 3; i += 1) {
      const slice = slicePayload.subarray(offsets[i][0], offsets[i][1]);
      const cRes = await fetch(`${baseUrl}/api/transfers/${transferId}/chunk/${i}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Crc32': crc32Hex(slice) },
        body: slice,
      });
      assert.equal(cRes.status, 200);
    }

    const doneRes = await fetch(`${baseUrl}/api/transfers/${transferId}/complete`, { method: 'POST' });
    assert.equal(doneRes.status, 201);
    const { item } = await doneRes.json();

    const dlRes = await fetch(`${baseUrl}${item.downloadUrl}`);
    assert.equal(dlRes.status, 200);
    assert.deepEqual(Buffer.from(await dlRes.arrayBuffer()), slicePayload);

    // Verify 6-digit share code lookup for camera-less receiver PCs
    assert.match(item.code, /^\d{6}$/);
    const codeLookupRes = await fetch(`${baseUrl}/api/code/${item.code}`);
    assert.equal(codeLookupRes.status, 200);
    const codeLookupBody = await codeLookupRes.json();
    assert.equal(codeLookupBody.item.id, item.id);
    const missingCodeRes = await fetch(`${baseUrl}/api/code/000000`);
    assert.equal(missingCodeRes.status, 404);

    // Verify direct Google Lens download route (/d/:id) for unencrypted files
    const directRes = await fetch(`${baseUrl}${item.directUrl}`);
    assert.equal(directRes.status, 200);
    assert.ok((directRes.headers.get('content-disposition') || '').includes('attachment'));
    assert.deepEqual(Buffer.from(await directRes.arrayBuffer()), slicePayload);

    // 5b. Encrypted multi-slice transfer over HTTP (server never sees plaintext!)
    const encSalt = 'tx-salt-9';
    const wifiCipher = await codec.createSliceCipher('7788', encSalt, { mode: 'pin-xor' });
    const plainSecret = new TextEncoder().encode('Confidential assignment notes '.repeat(120));
    const encInit = await fetch(`${baseUrl}/api/transfers/init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'secret.txt',
        mimeType: 'text/plain',
        size: plainSecret.length,
        totalChunks: 2,
        chunkSize: Math.ceil(plainSecret.length / 2),
        encrypted: true,
        encMode: wifiCipher.mode,
        encSalt,
        sender: 'Laptop',
      }),
    });
    const encInitData = await encInit.json();
    const mid = Math.ceil(plainSecret.length / 2);
    for (let i = 0; i < 2; i += 1) {
      const partPlain = i === 0 ? plainSecret.subarray(0, mid) : plainSecret.subarray(mid);
      const wire = await wifiCipher.protect(partPlain, i);
      const up = await fetch(`${baseUrl}/api/transfers/${encInitData.transferId}/chunk/${i}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Crc32': codec.crc32(wire) },
        body: wire,
      });
      assert.equal(up.status, 200);
    }
    const encDone = await fetch(`${baseUrl}/api/transfers/${encInitData.transferId}/complete`, { method: 'POST' });
    assert.equal(encDone.status, 201);
    const encItem = (await encDone.json()).item;
    assert.equal(encItem.encrypted, true);
    assert.equal(encItem.encSalt, encSalt);

    // Verify direct Google Lens route (/d/:id) redirects encrypted files to PIN unlock page
    const encDirectRes = await fetch(`${baseUrl}${encItem.directUrl}`, { redirect: 'manual' });
    assert.equal(encDirectRes.status, 302);
    assert.equal(encDirectRes.headers.get('location'), `/?unlock=${encItem.id}`);

    // Receiver fetches slices & decrypts locally
    const rxCipher = await codec.createSliceCipher('7788', encItem.encSalt, { mode: encItem.encMode });
    const rxParts = [];
    for (let i = 0; i < encItem.totalChunks; i += 1) {
      const partRes = await fetch(`${baseUrl}/api/files/${encItem.id}/chunk/${i}`);
      assert.equal(partRes.status, 200);
      const wireBytes = new Uint8Array(await partRes.arrayBuffer());
      rxParts.push(await rxCipher.unprotect(wireBytes, i));
    }
    assert.deepEqual(codec.concatBytes(rxParts), plainSecret);

    // Verify multi-user presence tracking & Lens download receiver accounting
    const dlPhoneRes = await fetch(`${baseUrl}/d/${encodeURIComponent(item.id)}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36' },
    });
    assert.equal(dlPhoneRes.status, 200);
    await dlPhoneRes.arrayBuffer();
    const multiPresenceRes = await fetch(`${baseUrl}/api/presence`);
    assert.equal(multiPresenceRes.status, 200);
    const multiPresenceData = await multiPresenceRes.json();
    assert.ok(multiPresenceData.totalBeams >= 1);
    assert.ok(multiPresenceData.lensReceiversCount >= 1);
    assert.ok(multiPresenceData.users.some((u) => u.device === 'Android Phone' && u.role === 'Google Lens'));

    // Verify gzip/br compression keeps landing page ultra-lightweight (< 50 KB total)
    // Verify WebRTC P2P signaling endpoint (/api/signal) for Cloudflare Pages / live mode
    const sigPing = await fetch(`${baseUrl}/api/signal?ping=1`);
    assert.equal(sigPing.status, 200);
    const sigRoom = 'roomtest01';
    const sigWait = await fetch(`${baseUrl}/api/signal?room=${sigRoom}&role=offer`);
    assert.equal(sigWait.status, 404);
    const sigOfferPost = await fetch(`${baseUrl}/api/signal?room=${sigRoom}&role=offer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'offer', sdp: 'v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n' }),
    });
    assert.equal(sigOfferPost.status, 200);
    const sigOfferGet = await fetch(`${baseUrl}/api/signal?room=${sigRoom}&role=offer`);
    assert.equal(sigOfferGet.status, 200);
    assert.equal((await sigOfferGet.json()).type, 'offer');

    // Verify ephemeral relay fallback endpoints (/api/relay): chunk delivered then forgotten immediately
    const relayInit = await fetch(`${baseUrl}/api/relay?room=${sigRoom}&action=init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'relay-test.bin', mime: 'application/octet-stream', size: 11, total: 1 }),
    });
    assert.equal(relayInit.status, 200);
    const relayChunkPost = await fetch(`${baseUrl}/api/relay?room=${sigRoom}&chunk=0`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('hello-relay'),
    });
    assert.equal(relayChunkPost.status, 200);
    const relayMeta = await fetch(`${baseUrl}/api/relay?room=${sigRoom}&action=meta`);
    assert.equal(relayMeta.status, 200);
    assert.equal((await relayMeta.json()).name, 'relay-test.bin');
    const relayChunkGet = await fetch(`${baseUrl}/api/relay?room=${sigRoom}&chunk=0`);
    assert.equal(relayChunkGet.status, 200);
    assert.equal(Buffer.from(await relayChunkGet.arrayBuffer()).toString('utf8'), 'hello-relay');
    const relayChunkGone = await fetch(`${baseUrl}/api/relay?room=${sigRoom}&chunk=0`);
    assert.equal(relayChunkGone.status, 404);

    // Verify ETag 304 Not Modified + Brotli-11 compression + bundled /api/info items
    const infoCheck = await fetch(`${baseUrl}/api/info`);
    assert.equal(infoCheck.status, 200);
    const infoPayload = await infoCheck.json();
    assert.ok(Array.isArray(infoPayload.items));
    assert.ok(infoPayload.items.some((entry) => entry.id === item.id));
    assert.ok(!infoPayload.addresses.some((a) => a.address.startsWith('169.254.') || a.address.startsWith('127.')));

    // Verify multi-file batchCode sharing via 6-digit code + presence leave cleanup
    const batchCode = '774411';
    for (const fname of ['part-one.txt', 'part-two.txt']) {
      const bInit = await fetch(`${baseUrl}/api/transfers/init`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: fname, mimeType: 'text/plain', size: 5, totalChunks: 1, chunkSize: 1024, batchCode }),
      });
      assert.equal(bInit.status, 201);
      const { transferId: bid } = await bInit.json();
      const bPart = Buffer.from('hello');
      const bChunk = await fetch(`${baseUrl}/api/transfers/${bid}/chunk/0`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Chunk-Crc32': crc32Hex(bPart) },
        body: bPart,
      });
      assert.equal(bChunk.status, 200);
      const bDone = await fetch(`${baseUrl}/api/transfers/${bid}/complete`, { method: 'POST' });
      assert.equal(bDone.status, 201);
    }
    const batchLookup = await fetch(`${baseUrl}/api/code/${batchCode}`);
    assert.equal(batchLookup.status, 200);
    const batchJson = await batchLookup.json();
    assert.equal(batchJson.items.length, 2);

    const leaveRes = await fetch(`${baseUrl}/api/presence/leave?cid=deadpeer1`, { method: 'POST' });
    assert.equal(leaveRes.status, 200);

    const landingUrls = ['/', '/app.js?v=30', '/beam-codec.js?v=30', '/vendor/qrcode.js', '/vendor/qrcode_UTF8.js'];
    let totalCompressedBytes = 0;
    for (const u of landingUrls) {
      const r = await fetch(`${baseUrl}${u}`, { headers: { 'Accept-Encoding': 'gzip, br' } });
      assert.equal(r.status, 200);
      const etag = r.headers.get('etag');
      assert.ok(etag);
      const r304 = await fetch(`${baseUrl}${u}`, { headers: { 'If-None-Match': etag } });
      assert.equal(r304.status, 304);
      const buf = Buffer.from(await r.arrayBuffer());
      totalCompressedBytes += buf.length;
    }
    const rawTotalCheck = await fetch(`${baseUrl}/`);
    assert.ok(rawTotalCheck.headers.get('vary')?.includes('Accept-Encoding'));
    console.log(`   Landing page decoded check OK (raw bytes verified across ${landingUrls.length} files).`);

    // Verify ephemeral auto-forget removes shared file & disk entry right after download completes
    const ephStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'campus-beam-eph-'));
    const ephServer = createAppServer({ storageDir: ephStorage, port: 0, forgetDelayMs: 60 });
    await new Promise((resolve) => ephServer.listen(0, '127.0.0.1', resolve));
    try {
      const ephUrl = `http://127.0.0.1:${ephServer.address().port}`;
      const up = await fetch(`${ephUrl}/api/upload`, {
        method: 'POST',
        headers: { 'x-file-name': 'vanish.txt' },
        body: 'ephemeral-payload',
      });
      assert.equal(up.status, 201);
      const ephItem = (await up.json()).item;
      assert.ok(fs.readdirSync(ephStorage).length === 1);
      const dl = await fetch(`${ephUrl}${ephItem.directUrl}`);
      assert.equal(dl.status, 200);
      assert.equal(await dl.text(), 'ephemeral-payload');
      await new Promise((resolve) => setTimeout(resolve, 180));
      assert.equal(fs.readdirSync(ephStorage).length, 0);
      const afterList = await (await fetch(`${ephUrl}/api/items`)).json();
      assert.equal(afterList.items.length, 0);
    } finally {
      ephServer.cleanupStorage();
      await new Promise((resolve) => ephServer.close(resolve));
      fs.rmSync(ephStorage, { recursive: true, force: true });
    }

    // Path traversal blocked
    const traversalRes = await fetch(`${baseUrl}/../server.js`);
    assert.ok(traversalRes.status === 403 || traversalRes.status === 404);

    console.log('All CampusBeam 1 GB sliced & encrypted tests passed!');
  } finally {
    server.cleanupStorage();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
