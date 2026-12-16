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

  // Apple ManagedMediaSource requires disableRemotePlayback = true
  if (typeof window !== 'undefined' && MS === window.ManagedMediaSource) {
    videoEl.disableRemotePlayback = true;
  }

  const ms = new MS();
  const msUrl = URL.createObjectURL(ms);

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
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
        // Pipeline up to 2 chunks ahead with high priority while the user is actively watching
        // so there is never an RTT gap between 2-second fragments and active playback never stalls.
        const PIPELINE_DEPTH = 2;
        const initialReadyIndex = Math.min(totalChunks - 1, scene.hasCachedStreamChunk?.(0) && scene.hasCachedStreamChunk?.(1) ? 0 : 1);
        const inflight = new Map();

        const kickChunk = (idx) => {
          if (idx >= totalChunks || inflight.has(idx) || cancelled) return;
          const p = scene.loadStreamChunk(idx, { priority: 'high' });
          // Prevent unhandled rejection if cancelled before this pipelined chunk is awaited
          p.catch(() => {});
          inflight.set(idx, p);
        };

        for (let k = 0; k < Math.min(totalChunks, PIPELINE_DEPTH + 1); k++) {
          kickChunk(k);
        }

        let firedReady = false;
        for (let i = 0; i < totalChunks; i++) {
          if (cancelled || ms.readyState !== 'open') return;

          kickChunk(i);
          kickChunk(i + 1);
          kickChunk(i + 2);

          const chunkBytes = await inflight.get(i);
          inflight.delete(i);
          if (cancelled || ms.readyState !== 'open' || !chunkBytes) return;

          await appendToSourceBuffer(sb, chunkBytes, () => cancelled || ms.readyState !== 'open');
          if (cancelled || ms.readyState !== 'open') return;

          if (!firedReady && i >= initialReadyIndex) {
            firedReady = true;
            diagLog(`MSE #${scene.id} ready (${i + 1} chunks buffered)`);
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
