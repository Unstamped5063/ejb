/**
 * Streaming zero-knowledge video playback controller using MediaSource (MSE)
 * on Android/Desktop Chrome/Brave/Firefox/Edge/Safari and ManagedMediaSource
 * on iOS 17.1+ Safari/WebKit.
 *
 * Fetches & decrypts only Chunk 0 (init + first 2s ~= 200 KB) to start playback
 * immediately, then streams subsequent 2-second encrypted fMP4 chunks smoothly
 * while yielding to high-priority visible photos whenever needed.
 */

import { diagLog } from '../utils/diag.js';

function getMediaSourceCtor() {
  if (typeof window === 'undefined') return null;
  return window.MediaSource || window.ManagedMediaSource || null;
}

export function canUseStreamingMse(mimeCodec) {
  if (!mimeCodec) return false;
  const MS = getMediaSourceCtor();
  if (!MS || typeof MS.isTypeSupported !== 'function') return false;
  try {
    return MS.isTypeSupported(mimeCodec);
  } catch {
    return false;
  }
}

function appendToSourceBuffer(sb, data, isCancelled) {
  return new Promise((resolve, reject) => {
    if (isCancelled()) {
      resolve();
      return;
    }
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error('SourceBuffer append error'));
    };
    const cleanup = () => {
      sb.removeEventListener('updateend', onEnd);
      sb.removeEventListener('error', onErr);
    };
    sb.addEventListener('updateend', onEnd, { once: true });
    sb.addEventListener('error', onErr, { once: true });
    try {
      sb.appendBuffer(data);
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

function getBufferedAheadSeconds(videoEl) {
  try {
    const t = videoEl.currentTime || 0;
    const b = videoEl.buffered;
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) - 0.25 && t <= b.end(i) + 0.25) {
        return Math.max(0, b.end(i) - t);
      }
    }
    if (b.length > 0) {
      return Math.max(0, b.end(b.length - 1) - t);
    }
  } catch {
    // Ignore buffered read errors during teardown
  }
  return 0;
}

/**
 * Attaches an encrypted chunked fMP4 video scene to a <video> element via MSE.
 * Returns { url, cancel() }.
 */
export function attachStreamingVideo(
  videoEl,
  scene,
  { onChunk0Ready, onError } = {}
) {
  const MS = getMediaSourceCtor();
  const mimeCodec = scene.stream?.mimeCodec;
  const totalChunks = scene.stream?.chunks?.length || 0;

  if (!MS || !mimeCodec || totalChunks === 0) {
    throw new Error('Streaming MSE is unavailable for this scene.');
  }

  let cancelled = false;
  let wakeTimer = null;

  // Apple ManagedMediaSource requires disableRemotePlayback = true
  if (typeof window !== 'undefined' && MS === window.ManagedMediaSource) {
    videoEl.disableRemotePlayback = true;
  }

  const ms = new MS();
  const msUrl = URL.createObjectURL(ms);

  const sleep = (msWait) =>
    new Promise((resolve) => {
      wakeTimer = setTimeout(resolve, msWait);
    });

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    clearTimeout(wakeTimer);
    if (scene.abortInFlightStream) {
      scene.abortInFlightStream();
    }
    try {
      if (ms.readyState === 'open') {
        ms.endOfStream();
      }
    } catch {
      // Ignore teardown errors
    }
    URL.revokeObjectURL(msUrl);
  };

  ms.addEventListener(
    'sourceopen',
    async () => {
      if (cancelled || ms.readyState !== 'open') return;
      let sb;
      try {
        sb = ms.addSourceBuffer(mimeCodec);
      } catch (err) {
        diagLog(`MSE-SB-ERR #${scene.id} ${err?.message || ''}`);
        if (!cancelled && onError) onError(err);
        return;
      }

      try {
        for (let i = 0; i < totalChunks; i++) {
          if (cancelled || ms.readyState !== 'open') return;

          // Keep a comfortable ~6s playback buffer ahead without starving visible photos
          if (i >= 2) {
            while (!cancelled && ms.readyState === 'open') {
              const ahead = getBufferedAheadSeconds(videoEl);
              if (ahead < 6.0) break;
              await sleep(250);
            }
            if (cancelled || ms.readyState !== 'open') return;
            // If we already have >= 3s buffered, yield politely to any high-priority visible photo
            if (getBufferedAheadSeconds(videoEl) >= 3.0 && scene.waitForHighPriorityIdle) {
              await scene.waitForHighPriorityIdle();
              if (cancelled || ms.readyState !== 'open') return;
            }
          }

          const chunkBytes = await scene.loadStreamChunk(i, {
            priority: i === 0 ? 'high' : 'low',
          });
          if (cancelled || ms.readyState !== 'open' || !chunkBytes) return;

          await appendToSourceBuffer(sb, chunkBytes, () => cancelled || ms.readyState !== 'open');
          if (cancelled || ms.readyState !== 'open') return;

          if (i === 0) {
            diagLog(`MSE #${scene.id} c0 ready (${Math.round(chunkBytes.byteLength / 1024)}KB)`);
            if (onChunk0Ready) onChunk0Ready();
          }
        }

        if (!cancelled && ms.readyState === 'open' && !sb.updating) {
          ms.endOfStream();
          diagLog(`MSE #${scene.id} complete (${totalChunks} chunks)`);
        }
      } catch (err) {
        if (cancelled || err?.code === 'ABORTED') return;
        diagLog(`MSE-ERR #${scene.id} ${err?.code || err?.message || ''}`);
        if (onError) onError(err);
      }
    },
    { once: true }
  );

  videoEl.dataset.srcUrl = msUrl;
  videoEl.src = msUrl;
  videoEl.load();

  return { url: msUrl, cancel };
}
