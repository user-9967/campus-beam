'use strict';

/**
 * Lazy-loaded Hybrid P2P + Ephemeral Edge Relay transfer engine for CampusBeam.
 * 1. Tries direct WebRTC DataChannel (up to 1 GB, $0 bandwidth) using strongly-consistent signaling.
 * 2. Automatically switches to Ephemeral Edge Relay (/api/relay, <= 50 MB, deleted chunk-by-chunk on receipt)
 *    if direct UDP is blocked by Tailscale / campus Wi-Fi / symmetric NAT / Windows Firewall.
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
  const MAX_RELAY_BYTES = 50 * 1024 * 1024;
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
    if (!res.ok) throw new Error('Could not publish P2P room signal.');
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

  async function runEdgeRelaySender(roomId, file, callbacks, isClosed) {
    if (file.size > MAX_RELAY_BYTES) {
      throw new Error('Direct P2P was blocked by network firewall/NAT, and Edge Relay supports files up to 50 MB.');
    }
    const total = Math.ceil(file.size / RELAY_CHUNK_BYTES);
    await postSignal(roomId, 'relay', { mode: 'relay', size: file.size, total });
    callbacks.onState?.('Direct UDP blocked — beaming via Edge Relay…');

    const initRes = await fetch(`/api/relay?room=${encodeURIComponent(roomId)}&action=init`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: file.name,
        mime: file.type || 'application/octet-stream',
        size: file.size,
        total,
      }),
    });
    if (!initRes.ok) {
      const err = await initRes.json().catch(() => ({}));
      throw new Error(err.error || 'Could not start Edge Relay.');
    }

    const startedAt = performance.now();
    let nextIdx = 0;
    let doneCount = 0;
    let sentBytes = 0;

    async function worker() {
      while (nextIdx < total && !isClosed()) {
        const i = nextIdx;
        nextIdx += 1;
        const start = i * RELAY_CHUNK_BYTES;
        const end = Math.min(start + RELAY_CHUNK_BYTES, file.size);
        const buf = await file.slice(start, end).arrayBuffer();
        const res = await fetch(`/api/relay?room=${encodeURIComponent(roomId)}&chunk=${i}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        if (!res.ok) throw new Error(`Edge Relay slice ${i + 1} failed.`);
        doneCount += 1;
        sentBytes += end - start;
        const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
        const mbps = (sentBytes / (1024 * 1024) / elapsed).toFixed(1);
        const pct = Math.min(100, Math.round((doneCount / total) * 100));
        callbacks.onProgress?.({ sentBytes, totalBytes: file.size, pct, mbps, via: 'relay' });
      }
    }

    await Promise.all(Array.from({ length: Math.min(2, total) }, worker));
    if (!isClosed()) callbacks.onDone?.({ via: 'relay' });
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

    callbacks.onMeta?.(meta);
    const parts = new Array(meta.total);
    let gotBytes = 0;
    const startedAt = performance.now();

    for (let i = 0; i < meta.total && !isClosed(); i += 1) {
      let chunkBuf = null;
      const chunkDeadline = Date.now() + 25000;
      while (!isClosed() && Date.now() < chunkDeadline) {
        const res = await fetch(`/api/relay?room=${encodeURIComponent(roomId)}&chunk=${i}`, { cache: 'no-store' });
        if (res.ok) {
          chunkBuf = await res.arrayBuffer();
          break;
        }
        if (res.status !== 404) throw new Error(`Relay slice ${i + 1} failed.`);
        await new Promise((r) => setTimeout(r, 250));
      }
      if (!chunkBuf) throw new Error(`Relay timed out on slice ${i + 1}.`);
      parts[i] = chunkBuf;
      gotBytes += chunkBuf.byteLength;
      const elapsed = Math.max(0.05, (performance.now() - startedAt) / 1000);
      const mbps = (gotBytes / (1024 * 1024) / elapsed).toFixed(1);
      const pct = Math.min(100, Math.round(((i + 1) / meta.total) * 100));
      callbacks.onProgress?.({ receivedBytes: gotBytes, totalBytes: meta.size, pct, mbps, name: meta.name });
    }

    if (isClosed()) return;
    fetch(`/api/relay?room=${encodeURIComponent(roomId)}`, { method: 'DELETE' }).catch(() => {});
    const blob = new Blob(parts, { type: meta.mime || 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    callbacks.onComplete?.({ name: meta.name, size: meta.size, mimeType: meta.mime, blob, url });
  }

  async function createP2pSenderSession(file, callbacks = {}) {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('WebRTC P2P is unavailable in this browser.');
    }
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
        await runEdgeRelaySender(roomId, file, callbacks, () => closed);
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
    callbacks.onReady?.({ roomId, shareUrl });

    dc.onopen = async () => {
      if (closed || relayStarted) return;
      dcOpened = true;
      clearTimeout(relayWatchdog);
      trickle.stop();
      try {
        callbacks.onState?.('Connected — beaming directly P2P…');
        dc.send(JSON.stringify({
          t: 'meta',
          name: file.name,
          size: file.size,
          mimeType: file.type || 'application/octet-stream',
        }));

        const startedAt = performance.now();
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

          const elapsedSec = Math.max(0.05, (performance.now() - startedAt) / 1000);
          const mbps = (offset / (1024 * 1024) / elapsedSec).toFixed(1);
          const pct = Math.min(100, Math.round((offset / file.size) * 100));
          callbacks.onProgress?.({ sentBytes: offset, totalBytes: file.size, pct, mbps });
        }

        if (!closed && dc.readyState === 'open' && offset >= file.size) {
          dc.send(JSON.stringify({ t: 'eof' }));
          await waitForBufferDrain(dc, () => closed);
          delivered = true;
          callbacks.onDone?.({ via: 'p2p' });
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
    const chunks = [];
    let meta = { name: 'campusbeam-file', size: 0, mimeType: 'application/octet-stream' };
    let receivedBytes = 0;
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
        callbacks.onMeta?.(meta);
      };
      dc.onmessage = (msgEv) => {
        if (relayStarted) return;
        if (typeof msgEv.data === 'string') {
          try {
            const msg = JSON.parse(msgEv.data);
            if (msg.t === 'meta') {
              meta = {
                name: msg.name || 'shared-file',
                size: Number(msg.size || 0),
                mimeType: msg.mimeType || 'application/octet-stream',
              };
              startedAt = performance.now();
              callbacks.onMeta?.(meta);
            } else if (msg.t === 'eof') {
              completed = true;
              const blob = new Blob(chunks, { type: meta.mimeType });
              const url = URL.createObjectURL(blob);
              callbacks.onComplete?.({ ...meta, blob, url });
            }
          } catch {}
          return;
        }
        chunks.push(msgEv.data);
        receivedBytes += msgEv.data.byteLength;
        const elapsedSec = Math.max(0.05, (performance.now() - (startedAt || performance.now())) / 1000);
        const mbps = (receivedBytes / (1024 * 1024) / elapsedSec).toFixed(1);
        const pct = meta.size > 0 ? Math.min(100, Math.round((receivedBytes / meta.size) * 100)) : 0;
        callbacks.onProgress?.({ receivedBytes, totalBytes: meta.size, pct, mbps, name: meta.name });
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
