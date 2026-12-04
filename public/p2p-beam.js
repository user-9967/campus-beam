'use strict';

/**
 * Lazy-loaded WebRTC DataChannel P2P transfer engine for CampusBeam.
 * Supports trickle ICE + KV propagation retries for reliable 1 GB direct transfers.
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

  function waitForInitialIce(pc, timeoutMs = 3500) {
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
          siblingTimer = setTimeout(done, 450);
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
      await new Promise((r) => setTimeout(r, 600));
    }
    return null;
  }

  /**
   * Buffers and exchanges late trickle ICE candidates after initial SDP exchange.
   */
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
      flushTimer = setTimeout(flushLocal, 220);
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

    remotePoll = setInterval(pollRemote, 900);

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
    let delivered = false;
    const trickle = attachTrickleIce(pc, roomId, 'cand-s', 'cand-r', () => closed);

    const cleanup = () => {
      closed = true;
      clearInterval(pollTimer);
      trickle.stop();
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForInitialIce(pc, 3500);
    await postSignal(roomId, 'offer', {
      type: pc.localDescription.type,
      sdp: pc.localDescription.sdp,
    });
    trickle.flushNow();

    const shareUrl = `${window.location.origin}/?beam=${encodeURIComponent(roomId)}`;
    callbacks.onReady?.({ roomId, shareUrl });

    dc.onopen = async () => {
      try {
        trickle.stop();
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
          callbacks.onDone?.();
        }
      } catch (err) {
        callbacks.onError?.(err);
      }
    };

    const handleIceFailure = () => {
      if (closed || delivered) return;
      if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') {
        callbacks.onError?.(new Error('Direct P2P blocked by Wi-Fi/NAT firewall. Use same Wi-Fi/Hotspot or run CampusBeam locally.'));
      } else if (pc.connectionState === 'disconnected' && !delivered) {
        callbacks.onState?.('Peer reconnecting…');
      }
    };
    pc.oniceconnectionstatechange = handleIceFailure;
    pc.onconnectionstatechange = handleIceFailure;

    pollTimer = setInterval(async () => {
      if (closed || pc.remoteDescription) {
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
        }
      } catch {}
    }, 800);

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
    let completed = false;
    const chunks = [];
    let meta = { name: 'campusbeam-file', size: 0, mimeType: 'application/octet-stream' };
    let receivedBytes = 0;
    let startedAt = 0;

    const trickle = attachTrickleIce(pc, roomId, 'cand-r', 'cand-s', () => closed);

    const cleanup = () => {
      closed = true;
      trickle.stop();
      try { pc.close(); } catch {}
    };

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      dc.binaryType = 'arraybuffer';
      dc.onopen = () => {
        trickle.stop();
        callbacks.onMeta?.(meta);
      };
      dc.onmessage = (msgEv) => {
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
      if (closed || completed) return;
      if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') {
        callbacks.onError?.(new Error('Direct P2P blocked by Wi-Fi/NAT firewall. Use same hotspot or local Wi-Fi server.'));
      }
    };
    pc.oniceconnectionstatechange = handleReceiverIceState;
    pc.onconnectionstatechange = handleReceiverIceState;

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForInitialIce(pc, 3500);
    await postSignal(roomId, 'answer', {
      type: pc.localDescription.type,
      sdp: pc.localDescription.sdp,
    });
    trickle.flushNow();
    trickle.pollNow();

    return { close: cleanup };
  }

  window.CampusBeamP2P = {
    createP2pSenderSession,
    joinP2pReceiverSession,
  };
})();
