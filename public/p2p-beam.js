'use strict';

/**
 * Lazy-loaded Hybrid P2P + Ephemeral Edge Relay transfer engine for CampusBeam.
 * Supports single or multi-file batches with no artificial file size limits.
 * 1. Tries direct WebRTC DataChannel ($0 bandwidth) using strongly-consistent signaling.
 * 2. Automatically switches to Ephemeral Edge Relay (/api/relay, deleted chunk-by-chunk on receipt)
 *    if direct UDP is blocked by firewall / symmetric NAT / AP isolation.
 */
(() => {
  const RTC_CONFIG = {
    iceCandidatePoolSize: 2,
    bundlePolicy: 'max-bundle',
    iceServers: [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' },
      { urls: 'stun:stun2.l.google.com:19302' },
    ],
  };
  const P2P_CHUNK_BYTES = 64 * 1024;
  const MAX_BUFFERED_BYTES = 1024 * 1024;
  const RELAY_CHUNK_BYTES = 512 * 1024;
  const WEBRTC_CONNECT_GRACE_MS = 4500;

  function makeRoomId() {
    if (crypto.getRandomValues) {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return String(100000 + (buf[0] % 900000));
    }
    return String(Math.floor(100000 + Math.random() * 900000));
  }

  async function makeUniqueRoomId() {
    for (let i = 0; i < 4; i += 1) {
      const code = makeRoomId();
      try {
        const existing = await getSignal(code, 'offer');
        if (!existing) return code;
      } catch {
        return code;
      }
    }
    return makeRoomId();
  }

  function waitForInitialIce(pc, timeoutMs = 2800) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let siblingTimer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(guard);
        clearTimeout(siblingTimer);
        pc.removeEventListener('icegatheringstatechange', onState);
        pc.removeEventListener('icecandidate', onCand);
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === 'complete') done();
      };
      const onCand = (ev) => {
        const c = ev.candidate?.candidate || '';
        if (c && (c.includes(' typ srflx ') || c.includes(' typ relay ')) && !siblingTimer) {
          siblingTimer = setTimeout(done, 400);
        }
      };
      const guard = setTimeout(done, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onState);
      pc.addEventListener('icecandidate', onCand);
    });
  }

  async function postSignal(room, role, payload) {
    const res = await fetch(`/api/signal?room=${encodeURIComponent(room)}&role=${encodeURIComponent(role)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error('Could not publish room signal.');
  }

  async function getSignal(room, role) {
    const res = await fetch(`/api/signal?room=${encodeURIComponent(room)}&role=${encodeURIComponent(role)}`, {
      cache: 'no-store',
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Signaling lookup failed.');
    const data = await res.json();
    if (data && data.waiting) return null;
    return data;
  }

  async function getSignalWithRetry(room, role, maxWaitMs = 12000) {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      try {
        const hit = await getSignal(room, role);
        if (hit) return hit;
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
    return null;
  }

  function attachTrickleIce(pc, roomId, localRole, remoteRole, isClosed) {
    const localQueue = [];
    const seenRemote = new Set();
    let flushTimer = null;
    let remotePoll = null;

    const flushLocal = async () => {
      if (isClosed() || localQueue.length === 0) return;
      try {
        await postSignal(roomId, localRole, { cands: localQueue.slice(0, 30) });
      } catch {}
    };

    const onLocalCand = (ev) => {
      if (!ev.candidate || isClosed()) return;
      localQueue.push(ev.candidate.toJSON ? ev.candidate.toJSON() : ev.candidate);
      clearTimeout(flushTimer);
      flushTimer = setTimeout(flushLocal, 200);
    };
    pc.addEventListener('icecandidate', onLocalCand);

    const pollRemote = async () => {
      if (isClosed() || !pc.remoteDescription) return;
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        clearInterval(remotePoll);
        return;
      }
      try {
        const data = await getSignal(roomId, remoteRole);
        const list = Array.isArray(data?.cands) ? data.cands : [];
        for (const c of list) {
          const key = `${c.candidate}|${c.sdpMid}|${c.sdpMLineIndex}`;
          if (seenRemote.has(key)) continue;
          seenRemote.add(key);
          try {
            await pc.addIceCandidate(new RTCIceCandidate(c));
          } catch {}
        }
      } catch {}
    };

    remotePoll = setInterval(pollRemote, 700);

    return {
      flushNow: flushLocal,
      pollNow: pollRemote,
      stop: () => {
        clearTimeout(flushTimer);
        clearInterval(remotePoll);
        pc.removeEventListener('icecandidate', onLocalCand);
      },
    };
  }

  async function waitForBufferDrain(dc, isClosed, maxWaitMs = 5000) {
    const deadline = Date.now() + maxWaitMs;
    while (!isClosed() && dc.readyState === 'open' && dc.bufferedAmount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  async function runEdgeRelaySender(roomId, files, callbacks, isClosed) {
    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    let chunkCursor = 0;
    const tasks = [];
    const batchMeta = files.map((file, fileIdx) => {
      const count = Math.ceil(file.size / RELAY_CHUNK_BYTES);
      const offset = chunkCursor;
      for (let localIdx = 0; localIdx < count; localIdx += 1) {
        const start = localIdx * RELAY_CHUNK_BYTES;
        const end = Math.min(start + RELAY_CHUNK_BYTES, file.size);
        tasks.push({ globalIdx: chunkCursor + localIdx, file, start, end, fileIdx });
      }
      chunkCursor += count;
      return {
        name: file.name,
        mime: file.type || 'application/octet-stream',
        size: file.size,
        offset,
        count,
      };
    });

    await postSignal(roomId, 'relay', { mode: 'relay', size: totalSize, total: chunkCursor, count: files.length });
    callbacks.onState?.('Direct UDP blocked — beaming via Edge Relay…');

    const initRes = await fetch(`/api/relay?room=${encodeURIComponent(roomId)}&action=init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: files.length > 1 ? `${files.length} files` : files[0].name,
        mime: files[0].type || 'application/octet-stream',
        files: files.length > 1 ? batchMeta : undefined,
        size: totalSize,
        total: chunkCursor,
      }),
    });
    if (!initRes.ok) {
      const err = await initRes.json().catch(() => ({}));
      throw new Error(err.error || 'Could not start Edge Relay.');
    }

    const startedAt = performance.now();
    let nextTask = 0;
    let doneCount = 0;
    let sentBytes = 0;

    async function worker() {
      while (nextTask < tasks.length && !isClosed()) {
        const t = tasks[nextTask];
        nextTask += 1;
        const buf = await t.file.slice(t.start, t.end).arrayBuffer();
        const res = await fetch(`/api/relay?room=${encodeURIComponent(roomId)}&chunk=${t.globalIdx}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        if (!res.ok) throw new Error(`Edge Relay slice ${t.globalIdx + 1} failed.`);
        doneCount += 1;
        sentBytes += t.end - t.start;
        const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const mbps = (sentBytes / (1024 * 1024) / elapsed).toFixed(1);
        const pct = totalSize > 0 ? Math.min(100, Math.round((sentBytes / totalSize) * 100)) : 100;
        callbacks.onProgress?.({
          sentBytes,
          totalBytes: totalSize,
          pct,
          mbps,
          via: 'relay',
          fileIndex: t.fileIdx,
          fileCount: files.length,
          fileName: t.file.name,
        });
      }
    }

    await Promise.all(Array.from({ length: Math.min(2, tasks.length) }, worker));
    if (!isClosed()) callbacks.onDone?.({ via: 'relay', count: files.length, totalBytes: totalSize });
  }

  async function fetchRelayChunk(roomId, idx, isClosed) {
    const deadline = Date.now() + 25000;
    while (!isClosed() && Date.now() < deadline) {
      const res = await fetch(`/api/relay?room=${encodeURIComponent(roomId)}&chunk=${idx}`, { cache: 'no-store' });
      if (res.ok) return res.arrayBuffer();
      if (res.status !== 404) throw new Error(`Relay slice ${idx + 1} failed.`);
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Relay timed out on slice ${idx + 1}.`);
  }

  async function runEdgeRelayReceiver(roomId, callbacks, isClosed) {
    callbacks.onState?.('Direct UDP blocked — switching to Edge Relay…');
    let meta = null;
    const deadline = Date.now() + 18000;
    while (!isClosed() && Date.now() < deadline) {
      try {
        const res = await fetch(`/api/relay?room=${encodeURIComponent(roomId)}&action=meta`, { cache: 'no-store' });
        if (res.ok) {
          meta = await res.json();
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 350));
    }
    if (!meta || !meta.total) {
      throw new Error('Edge Relay timed out waiting for sender.');
    }

    const fileSpecs = Array.isArray(meta.files) && meta.files.length > 0
      ? meta.files
      : [{ name: meta.name, mime: meta.mime, size: meta.size, offset: 0, count: meta.total }];

    callbacks.onBatch?.({ count: fileSpecs.length, totalSize: meta.size });
    const receivedFiles = [];
    let gotBytes = 0;
    const startedAt = performance.now();

    for (let fIdx = 0; fIdx < fileSpecs.length && !isClosed(); fIdx += 1) {
      const spec = fileSpecs[fIdx];
      callbacks.onMeta?.({
        index: fIdx,
        count: fileSpecs.length,
        name: spec.name,
        size: spec.size,
        mimeType: spec.mime || 'application/octet-stream',
        totalSize: meta.size,
      });

      const parts = new Array(spec.count);
      for (let i = 0; i < spec.count && !isClosed(); i += 1) {
        const buf = await fetchRelayChunk(roomId, spec.offset + i, isClosed);
        parts[i] = buf;
        gotBytes += buf.byteLength;
        const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const mbps = (gotBytes / (1024 * 1024) / elapsed).toFixed(1);
        const pct = meta.size > 0 ? Math.min(100, Math.round((gotBytes / meta.size) * 100)) : 100;
        callbacks.onProgress?.({
          receivedBytes: gotBytes,
          totalBytes: meta.size,
          pct,
          mbps,
          name: spec.name,
          fileIndex: fIdx,
          fileCount: fileSpecs.length,
        });
      }

      if (isClosed()) return;
      const blob = new Blob(parts, { type: spec.mime || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const completed = { index: fIdx, count: fileSpecs.length, name: spec.name, size: spec.size, mimeType: spec.mime, blob, url };
      receivedFiles.push(completed);
      callbacks.onFileComplete?.(completed);
    }

    if (isClosed()) return;
    fetch(`/api/relay?room=${encodeURIComponent(roomId)}`, { method: 'DELETE' }).catch(() => {});
    const primary = receivedFiles[0];
    callbacks.onComplete?.({ ...primary, files: receivedFiles });
  }

  async function createP2pSenderSession(filesOrFile, callbacks = {}) {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('WebRTC P2P is unavailable in this browser.');
    }
    const files = (Array.isArray(filesOrFile) ? filesOrFile : [filesOrFile]).filter((f) => f && f.size > 0);
    if (files.length === 0) throw new Error('Select at least one non-empty file.');

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    const roomId = await makeUniqueRoomId();
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('campusbeam', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 256 * 1024;

    let closed = false;
    let pollTimer = null;
    let relayWatchdog = null;
    let dcOpened = false;
    let relayStarted = false;
    let delivered = false;
    const trickle = attachTrickleIce(pc, roomId, 'cand-s', 'cand-r', () => closed || relayStarted);

    const cleanup = () => {
      closed = true;
      clearInterval(pollTimer);
      clearTimeout(relayWatchdog);
      trickle.stop();
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
      if (relayStarted) {
        fetch(`/api/relay?room=${encodeURIComponent(roomId)}`, { method: 'DELETE' }).catch(() => {});
      }
    };

    const triggerRelayFallback = async () => {
      if (closed || dcOpened || relayStarted || delivered) return;
      relayStarted = true;
      clearTimeout(relayWatchdog);
      trickle.stop();
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
      try {
        await runEdgeRelaySender(roomId, files, callbacks, () => closed);
        delivered = true;
      } catch (err) {
        callbacks.onError?.(err);
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForInitialIce(pc, 2800);
    await postSignal(roomId, 'offer', {
      type: pc.localDescription.type,
      sdp: pc.localDescription.sdp,
    });
    trickle.flushNow();

    const shareUrl = `${window.location.origin}/?beam=${encodeURIComponent(roomId)}`;
    callbacks.onReady?.({ roomId, shareUrl, count: files.length, totalBytes });

    dc.onopen = async () => {
      if (closed || relayStarted) return;
      dcOpened = true;
      clearTimeout(relayWatchdog);
      trickle.stop();
      try {
        callbacks.onState?.(files.length > 1
          ? `Connected — beaming ${files.length} files directly P2P…`
          : 'Connected — beaming directly P2P…');
        dc.send(JSON.stringify({ t: 'batch', count: files.length, totalSize: totalBytes }));

        const startedAt = performance.now();
        let batchSent = 0;

        for (let fi = 0; fi < files.length && !closed; fi += 1) {
          const file = files[fi];
          dc.send(JSON.stringify({
            t: 'meta',
            index: fi,
            count: files.length,
            name: file.name,
            size: file.size,
            mimeType: file.type || 'application/octet-stream',
          }));

          let offset = 0;
          while (offset < file.size && !closed) {
            if (dc.bufferedAmount >= MAX_BUFFERED_BYTES) {
              await new Promise((resolve) => {
                const onLow = () => {
                  clearTimeout(guard);
                  dc.removeEventListener('bufferedamountlow', onLow);
                  resolve();
                };
                const guard = setTimeout(() => {
                  dc.removeEventListener('bufferedamountlow', onLow);
                  resolve();
                }, 80);
                dc.addEventListener('bufferedamountlow', onLow);
              });
            }
            if (closed || dc.readyState !== 'open') break;
            const end = Math.min(offset + P2P_CHUNK_BYTES, file.size);
            const buf = await file.slice(offset, end).arrayBuffer();
            dc.send(buf);
            offset = end;

            const currentTotal = batchSent + offset;
            const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
            const mbps = (currentTotal / (1024 * 1024) / elapsedSec).toFixed(1);
            const pct = totalBytes > 0 ? Math.min(100, Math.round((currentTotal / totalBytes) * 100)) : 100;
            callbacks.onProgress?.({
              sentBytes: currentTotal,
              totalBytes,
              pct,
              mbps,
              fileIndex: fi,
              fileCount: files.length,
              fileName: file.name,
            });
          }

          if (closed || dc.readyState !== 'open') break;
          batchSent += file.size;
          dc.send(JSON.stringify({ t: 'eof', index: fi }));
        }

        if (!closed && dc.readyState === 'open') {
          dc.send(JSON.stringify({ t: 'batch-done' }));
          await waitForBufferDrain(dc, () => closed);
          delivered = true;
          callbacks.onDone?.({ via: 'p2p', count: files.length, totalBytes });
        }
      } catch (err) {
        callbacks.onError?.(err);
      }
    };

    const handleIceFailure = () => {
      if (closed || dcOpened || relayStarted || delivered) return;
      if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') {
        triggerRelayFallback();
      }
    };
    pc.oniceconnectionstatechange = handleIceFailure;
    pc.onconnectionstatechange = handleIceFailure;

    pollTimer = setInterval(async () => {
      if (closed || pc.remoteDescription || relayStarted) {
        clearInterval(pollTimer);
        return;
      }
      try {
        const answer = await getSignal(roomId, 'answer');
        if (answer && answer.sdp && !closed && !pc.remoteDescription) {
          clearInterval(pollTimer);
          await pc.setRemoteDescription(new RTCSessionDescription(answer));
          callbacks.onState?.('Handshaking P2P link…');
          trickle.pollNow();
          clearTimeout(relayWatchdog);
          relayWatchdog = setTimeout(triggerRelayFallback, WEBRTC_CONNECT_GRACE_MS);
        }
      } catch {}
    }, 650);

    return { roomId, shareUrl, close: cleanup };
  }

  async function joinP2pReceiverSession(roomId, callbacks = {}) {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('WebRTC P2P is unavailable in this browser.');
    }
    const offer = await getSignalWithRetry(roomId, 'offer', 12000);
    if (!offer || !offer.sdp) {
      throw new Error('Beam link expired or sender left.');
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    let closed = false;
    let dcOpened = false;
    let relayStarted = false;
    let completed = false;
    let relayPoll = null;
    let batchCount = 1;
    let batchTotalSize = 0;
    let batchReceivedBytes = 0;
    let chunks = [];
    const receivedFiles = [];
    let meta = { index: 0, count: 1, name: 'campusbeam-file', size: 0, mimeType: 'application/octet-stream' };
    let startedAt = 0;

    const trickle = attachTrickleIce(pc, roomId, 'cand-r', 'cand-s', () => closed || relayStarted);

    const cleanup = () => {
      closed = true;
      clearInterval(relayPoll);
      trickle.stop();
      try { pc.close(); } catch {}
    };

    const startRelayFallbackReceiver = async () => {
      if (closed || dcOpened || relayStarted || completed) return;
      relayStarted = true;
      clearInterval(relayPoll);
      trickle.stop();
      try { pc.close(); } catch {}
      try {
        await runEdgeRelayReceiver(roomId, callbacks, () => closed);
        completed = true;
      } catch (err) {
        callbacks.onError?.(err);
      }
    };

    pc.ondatachannel = (ev) => {
      if (relayStarted) return;
      const dc = ev.channel;
      dc.binaryType = 'arraybuffer';
      dc.onopen = () => {
        if (relayStarted) return;
        dcOpened = true;
        clearInterval(relayPoll);
        trickle.stop();
        startedAt = performance.now();
      };
      dc.onmessage = (msgEv) => {
        if (relayStarted) return;
        if (typeof msgEv.data === 'string') {
          try {
            const msg = JSON.parse(msgEv.data);
            if (msg.t === 'batch') {
              batchCount = Number(msg.count || 1);
              batchTotalSize = Number(msg.totalSize || 0);
              callbacks.onBatch?.({ count: batchCount, totalSize: batchTotalSize });
            } else if (msg.t === 'meta') {
              chunks = [];
              meta = {
                index: Number(msg.index || 0),
                count: Number(msg.count || batchCount || 1),
                name: msg.name || 'shared-file',
                size: Number(msg.size || 0),
                mimeType: msg.mimeType || 'application/octet-stream',
                totalSize: batchTotalSize || Number(msg.size || 0),
              };
              if (!startedAt) startedAt = performance.now();
              callbacks.onMeta?.(meta);
            } else if (msg.t === 'eof') {
              const blob = new Blob(chunks, { type: meta.mimeType });
              const url = URL.createObjectURL(blob);
              chunks = [];
              const fileObj = { ...meta, blob, url };
              receivedFiles.push(fileObj);
              callbacks.onFileComplete?.(fileObj);
              if (meta.count === 1 && !completed) {
                completed = true;
                callbacks.onComplete?.({ ...fileObj, files: receivedFiles });
              }
            } else if (msg.t === 'batch-done' && !completed) {
              completed = true;
              const primary = receivedFiles[0];
              callbacks.onComplete?.({ ...primary, files: receivedFiles });
            }
          } catch {}
          return;
        }
        chunks.push(msgEv.data);
        batchReceivedBytes += msgEv.data.byteLength;
        const denom = batchTotalSize || meta.size;
        const elapsedSec = Math.max(0.05, (performance.now() - (startedAt || performance.now())) / 1000);
        const mbps = (batchReceivedBytes / (1024 * 1024) / elapsedSec).toFixed(1);
        const pct = denom > 0 ? Math.min(100, Math.round((batchReceivedBytes / denom) * 100)) : 0;
        callbacks.onProgress?.({
          receivedBytes: batchReceivedBytes,
          totalBytes: denom,
          pct,
          mbps,
          name: meta.name,
          fileIndex: meta.index,
          fileCount: meta.count,
        });
      };
    };

    const handleReceiverIceState = () => {
      if (closed || dcOpened || relayStarted || completed) return;
      if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') {
        startRelayFallbackReceiver();
      }
    };
    pc.oniceconnectionstatechange = handleReceiverIceState;
    pc.onconnectionstatechange = handleReceiverIceState;

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForInitialIce(pc, 2800);
    await postSignal(roomId, 'answer', {
      type: pc.localDescription.type,
      sdp: pc.localDescription.sdp,
    });
    trickle.flushNow();
    trickle.pollNow();

    relayPoll = setInterval(async () => {
      if (closed || dcOpened || relayStarted || completed) {
        clearInterval(relayPoll);
        return;
      }
      try {
        const relaySig = await getSignal(roomId, 'relay');
        if (relaySig?.mode === 'relay') {
          startRelayFallbackReceiver();
        }
      } catch {}
    }, 800);

    return { close: cleanup };
  }

  window.CampusBeamP2P = {
    createP2pSenderSession,
    joinP2pReceiverSession,
  };
})();
