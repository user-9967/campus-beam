'use strict';

/**
 * Lazy-loaded WebRTC DataChannel P2P transfer engine for CampusBeam.
 * Enables 1 GB direct PC <-> Phone transfers on free Cloudflare Pages ($0 bandwidth relay).
 */
(() => {
  const RTC_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.cloudflare.com:3478' },
      { urls: 'stun:stun.l.google.com:19302' },
    ],
  };
  const P2P_CHUNK_BYTES = 64 * 1024;
  const MAX_BUFFERED_BYTES = 1024 * 1024;

  function makeRoomId() {
    if (crypto.randomUUID) return crypto.randomUUID().replace(/-/g, '').slice(0, 10);
    return Math.random().toString(36).slice(2, 12);
  }

  function waitForIceComplete(pc, timeoutMs = 1800) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onState);
        resolve();
      };
      const onState = () => {
        if (pc.iceGatheringState === 'complete') done();
      };
      const timer = setTimeout(done, timeoutMs);
      pc.addEventListener('icegatheringstatechange', onState);
    });
  }

  async function postSignal(room, role, desc) {
    const res = await fetch(`/api/signal?room=${encodeURIComponent(room)}&role=${role}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: desc.type, sdp: desc.sdp }),
    });
    if (!res.ok) throw new Error('Could not publish P2P room signal.');
  }

  async function getSignal(room, role) {
    const res = await fetch(`/api/signal?room=${encodeURIComponent(room)}&role=${role}`, {
      cache: 'no-store',
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('Signaling lookup failed.');
    return res.json();
  }

  async function createP2pSenderSession(file, callbacks = {}) {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('WebRTC P2P is unavailable in this browser.');
    }
    const roomId = makeRoomId();
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('campusbeam', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 256 * 1024;

    let closed = false;
    let pollTimer = null;

    const cleanup = () => {
      closed = true;
      clearInterval(pollTimer);
      try { dc.close(); } catch {}
      try { pc.close(); } catch {}
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitForIceComplete(pc);
    await postSignal(roomId, 'offer', pc.localDescription);

    const shareUrl = `${window.location.origin}/?beam=${encodeURIComponent(roomId)}`;
    callbacks.onReady?.({ roomId, shareUrl });

    dc.onopen = async () => {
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

        if (!closed && dc.readyState === 'open') {
          dc.send(JSON.stringify({ t: 'eof' }));
          callbacks.onDone?.();
        }
      } catch (err) {
        callbacks.onError?.(err);
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        if (!closed) callbacks.onState?.('Peer disconnected');
      }
    };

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
        }
      } catch {}
    }, 900);

    return { roomId, shareUrl, close: cleanup };
  }

  async function joinP2pReceiverSession(roomId, callbacks = {}) {
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('WebRTC P2P is unavailable in this browser.');
    }
    const offer = await getSignal(roomId, 'offer');
    if (!offer || !offer.sdp) {
      throw new Error('Beam link expired or sender left.');
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const chunks = [];
    let meta = { name: 'campusbeam-file', size: 0, mimeType: 'application/octet-stream' };
    let receivedBytes = 0;
    let startedAt = 0;

    pc.ondatachannel = (ev) => {
      const dc = ev.channel;
      dc.binaryType = 'arraybuffer';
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

    await pc.setRemoteDescription(new RTCSessionDescription(offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await waitForIceComplete(pc);
    await postSignal(roomId, 'answer', pc.localDescription);

    return { close: () => pc.close() };
  }

  window.CampusBeamP2P = {
    createP2pSenderSession,
    joinP2pReceiverSession,
  };
})();
