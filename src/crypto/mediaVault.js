/**
 * Ephemeral in-memory vault for zero-knowledge encrypted card assets.
 *
 * - Keeps the non-extractable HKDF master CryptoKey strictly in private memory.
 * - Decrypts .enc media blobs on demand into ephemeral Blob URLs (URL.createObjectURL).
 * - Deduplicates concurrent loads and aborts/cleans up cleanly if released mid-flight.
 * - Revokes all Blob URLs on dispose() and automatically on pagehide/beforeunload.
 */

import { decryptAssetBytes, decryptManifestBytes } from './decrypt.js';
import { DecryptionError, assertValidAssetId } from './envelope.js';
import { diagLog } from '../utils/diag.js';

const FETCH_STALL_TIMEOUT_MS = 12_000;
const MAX_FETCH_ATTEMPTS = 2;
const VIDEO_RANGE_CHUNK_BYTES = 256 * 1024; // 256 KB chunks avoid HTTP/2 HoL blocking & carrier throttling
const VIDEO_RANGE_CONCURRENCY = 2;

function priorityRank(priority) {
  if (priority === 'stream') return 0;
  if (priority === 'high') return 1;
  return 2;
}

function parseContentRange(header) {
  if (typeof header !== 'string') return null;
  const m = header.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
  if (!m) return null;
  return {
    start: Number(m[1]),
    end: Number(m[2]),
    total: Number(m[3]),
  };
}

const ALLOWED_MEDIA_MIMES = new Set([
  'image/webp',
  'image/avif',
  'image/jpeg',
  'image/png',
  'video/mp4',
  'video/webm',
]);

function normalizeBasePath(basePath) {
  return String(basePath || '/encrypted').replace(/\/+$/, '');
}

function assertSafeMimeType(mimeType) {
  if (typeof mimeType !== 'string' || !ALLOWED_MEDIA_MIMES.has(mimeType)) {
    throw new DecryptionError('Unsupported decrypted media MIME type.', 'INVALID_MIME');
  }
}

export class MediaVault {
  #masterKey = null;
  #manifestEnvelopeBytes = null;
  #manifestPrefetchPromise = null;
  #blobUrls = new Map();
  #inFlight = new Map();
  #controllers = new Map();
  #partialAssets = new Map();
  #streamChunks = new Map(); // assetId -> Map<chunkIndex, Uint8Array>
  #streamInFlight = new Map(); // `${assetId}:${chunkIndex}` -> Promise<Uint8Array>
  #streamControllers = new Map(); // `${assetId}:${chunkIndex}` -> AbortController
  #progressListeners = new Map();
  #lastProgress = new Map();
  #activeHighPriorityCount = 0;
  #highPriorityIdleWaiters = [];
  #activeNetFetches = 0;
  #activeNetByRank = [0, 0, 0];
  #netQueue = [];
  #queuedByKey = new Map();
  #basePath;
  #fetch;
  #urlApi;
  #disposed = false;
  #onUnload = null;

  constructor({
    basePath = '/encrypted',
    fetchImpl = (...args) => globalThis.fetch(...args),
    urlApi = globalThis.URL,
    registerUnloadHooks = true,
  } = {}) {
    this.#basePath = normalizeBasePath(basePath);
    this.#fetch = fetchImpl;
    this.#urlApi = urlApi;

    if (registerUnloadHooks && typeof globalThis.addEventListener === 'function') {
      this.#onUnload = () => {
        this.dispose();
      };
      globalThis.addEventListener('pagehide', this.#onUnload);
      globalThis.addEventListener('beforeunload', this.#onUnload);
    }
  }

  get isUnlocked() {
    return !this.#disposed && this.#masterKey !== null;
  }

  get activeBlobCount() {
    return this.#blobUrls.size;
  }

  /**
   * Silently pre-fetches the public encrypted story.enc ciphertext on page load
   * while the visitor types their passphrase (zero plaintext/privacy impact).
   */
  prefetchManifest() {
    if (this.#disposed || this.#manifestEnvelopeBytes || this.#manifestPrefetchPromise) {
      return;
    }
    const url = `${this.#basePath}/story.enc`;
    this.#manifestPrefetchPromise = this.#fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-cache',
    })
      .then((res) => (res && res.ok ? res.arrayBuffer() : null))
      .then((buf) => {
        if (buf && !this.#disposed && !this.#manifestEnvelopeBytes) {
          this.#manifestEnvelopeBytes = buf;
        }
      })
      .catch(() => {})
      .finally(() => {
        this.#manifestPrefetchPromise = null;
      });
  }

  async unlock(passphrase) {
    if (this.#disposed) {
      throw new DecryptionError('Vault has been disposed.', 'DISPOSED');
    }

    if (!this.#manifestEnvelopeBytes && this.#manifestPrefetchPromise) {
      await this.#manifestPrefetchPromise;
    }

    let envelopeBytes = this.#manifestEnvelopeBytes;
    if (!envelopeBytes) {
      const url = `${this.#basePath}/story.enc`;
      let response;
      try {
        response = await this.#fetch(url, {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: 'no-cache',
        });
      } catch {
        throw new DecryptionError(
          'Could not reach the encrypted card. Please check your connection and try again.',
          'FETCH_FAILED'
        );
      }
      if (response.status === 404) {
        throw new DecryptionError('Encrypted card data has not been published yet.', 'NOT_FOUND');
      }
      if (!response.ok) {
        throw new DecryptionError('Encrypted card data could not be loaded.', 'FETCH_FAILED');
      }

      envelopeBytes = await response.arrayBuffer();
      this.#manifestEnvelopeBytes = envelopeBytes;
    }

    let manifest;
    let masterKey;
    try {
      ({ manifest, masterKey } = await decryptManifestBytes(envelopeBytes, passphrase));
    } catch (err) {
      // Clear cached bytes if the envelope itself was malformed so a retry refetches cleanly.
      // Keep cached bytes on AUTH_FAILED/INVALID_PASSPHRASE so wrong-password retries avoid slow 3G refetches.
      if (err?.code !== 'AUTH_FAILED' && err?.code !== 'INVALID_PASSPHRASE') {
        this.#manifestEnvelopeBytes = null;
      }
      throw err;
    }

    // Replace any prior session cleanly
    this.revokeAll();
    this.#masterKey = masterKey;
    return manifest;
  }

  get hasActiveHighPriorityLoads() {
    return this.#activeHighPriorityCount > 0;
  }

  waitForHighPriorityIdle() {
    if (this.#activeHighPriorityCount === 0) return Promise.resolve();
    return new Promise((resolve) => {
      this.#highPriorityIdleWaiters.push(resolve);
    });
  }

  #trackPriority(priority) {
    if (priority !== 'high' && priority !== 'stream') {
      return () => {};
    }
    this.#activeHighPriorityCount++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeHighPriorityCount = Math.max(0, this.#activeHighPriorityCount - 1);
      if (this.#activeHighPriorityCount === 0 && this.#highPriorityIdleWaiters.length > 0) {
        const waiters = this.#highPriorityIdleWaiters.splice(0);
        for (const w of waiters) w();
      }
    };
  }

  #canStartRank(rank) {
    let hasQueuedStream = false;
    let hasQueuedHigh = false;
    for (const q of this.#netQueue) {
      if (q.rank === 0) hasQueuedStream = true;
      else if (q.rank === 1) hasQueuedHigh = true;
    }
    if (rank === 0) {
      // Active video streaming chunk: max 1 on the wire at a time so the needed next
      // chunk gets 100% of the pipe without Chromium same-URL Range contention.
      return this.#activeNetByRank[0] === 0 && this.#activeNetFetches < 2;
    }
    if (rank === 1) {
      // Visible photos / active video poster: max 2 concurrent, never competes with active/queued video stream.
      return this.#activeNetByRank[0] === 0 && !hasQueuedStream && this.#activeNetFetches < 2;
    }
    // Background reading-order prefetch: strictly 1 at a time when wire is completely idle.
    return this.#activeNetFetches === 0 && !hasQueuedStream && !hasQueuedHigh;
  }

  #makeSlotReleaser(grantedRank) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activeNetFetches = Math.max(0, this.#activeNetFetches - 1);
      this.#activeNetByRank[grantedRank] = Math.max(0, this.#activeNetByRank[grantedRank] - 1);
      this.#pumpNetQueue();
    };
  }

  #pumpNetQueue() {
    while (this.#netQueue.length > 0) {
      // Pick the highest-priority (lowest rank) queued request, preserving FIFO within each rank
      let bestIdx = -1;
      for (let i = 0; i < this.#netQueue.length; i++) {
        const candidate = this.#netQueue[i];
        if (bestIdx === -1 || candidate.rank < this.#netQueue[bestIdx].rank) {
          bestIdx = i;
        }
      }
      if (bestIdx === -1) break;
      const next = this.#netQueue[bestIdx];
      if (!this.#canStartRank(next.rank)) break;

      this.#netQueue.splice(bestIdx, 1);
      if (next.queueKey && this.#queuedByKey.get(next.queueKey) === next) {
        this.#queuedByKey.delete(next.queueKey);
      }
      next.signal.removeEventListener('abort', next.onAbort);
      if (next.signal.aborted) {
        next.reject(new DecryptionError('Media load cancelled.', 'ABORTED'));
        continue;
      }

      const grantedRank = next.rank;
      this.#activeNetFetches++;
      this.#activeNetByRank[grantedRank]++;
      next.resolve(this.#makeSlotReleaser(grantedRank));
    }
  }

  #promoteQueued(queueKey, priority) {
    const entry = this.#queuedByKey.get(queueKey);
    if (!entry) return;
    const nextRank = priorityRank(priority);
    if (nextRank < entry.rank) {
      entry.rank = nextRank;
      this.#pumpNetQueue();
    }
  }

  #acquireNetSlot(priority, signal, queueKey) {
    if (signal.aborted) {
      return Promise.reject(new DecryptionError('Media load cancelled.', 'ABORTED'));
    }
    const rank = priorityRank(priority);
    if (this.#netQueue.length === 0 && this.#canStartRank(rank)) {
      this.#activeNetFetches++;
      this.#activeNetByRank[rank]++;
      return Promise.resolve(this.#makeSlotReleaser(rank));
    }

    return new Promise((resolve, reject) => {
      const entry = {
        rank,
        signal,
        queueKey,
        resolve,
        reject,
        onAbort: null,
      };
      entry.onAbort = () => {
        const idx = this.#netQueue.indexOf(entry);
        if (idx !== -1) {
          this.#netQueue.splice(idx, 1);
        }
        if (queueKey && this.#queuedByKey.get(queueKey) === entry) {
          this.#queuedByKey.delete(queueKey);
        }
        reject(new DecryptionError('Media load cancelled.', 'ABORTED'));
        this.#pumpNetQueue();
      };
      signal.addEventListener('abort', entry.onAbort, { once: true });
      this.#netQueue.push(entry);
      if (queueKey) {
        this.#queuedByKey.set(queueKey, entry);
      }
      this.#pumpNetQueue();
    });
  }

  #notifyProgress(assetId, progress) {
    this.#lastProgress.set(assetId, progress);
    const set = this.#progressListeners.get(assetId);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(progress);
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  async #fetchOneRequest(url, externalSignal, { headers, cache, shortId, label, priority = 'high', queueKey = null }) {
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
      if (externalSignal.aborted) {
        throw new DecryptionError('Media load cancelled.', 'ABORTED');
      }

      // Wait politely in global priority scheduler BEFORE arming the stall timer
      // so queued requests never starve the pipe or falsely hit FETCH_TIMEOUT.
      const releaseSlot = await this.#acquireNetSlot(priority, externalSignal, queueKey);
      if (externalSignal.aborted) {
        releaseSlot();
        throw new DecryptionError('Media load cancelled.', 'ABORTED');
      }

      const attemptController = new AbortController();
      let timedOut = false;
      const onExternalAbort = () => attemptController.abort();
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });

      let stallTimer = null;
      const armStallTimer = () => {
        clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          timedOut = true;
          diagLog(`STALL ${shortId} (${label}) try=${attempt}`);
          attemptController.abort();
        }, FETCH_STALL_TIMEOUT_MS);
      };

      try {
        armStallTimer();
        const fetchOpts = {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: attempt === 1 ? cache : 'no-store',
          signal: attemptController.signal,
        };
        if (headers) {
          fetchOpts.headers = headers;
        }
        const response = await this.#fetch(url, fetchOpts);
        if (!response.ok && response.status !== 206) {
          diagLog(`HTTP ${response.status} ${shortId} try=${attempt}`);
          throw new DecryptionError('Encrypted media asset could not be loaded.', 'FETCH_FAILED');
        }

        let bytes;
        if (response.body && typeof response.body.getReader === 'function') {
          const contentLen = Number(response.headers?.get?.('content-length') || 0);
          const reader = response.body.getReader();
          const chunks = [];
          let received = 0;

          while (true) {
            armStallTimer();
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              chunks.push(value);
              received += value.byteLength;
            }
          }

          if (chunks.length === 1) {
            bytes = chunks[0];
          } else {
            bytes = new Uint8Array(contentLen > received ? contentLen : received);
            let offset = 0;
            for (const c of chunks) {
              bytes.set(c, offset);
              offset += c.byteLength;
            }
            if (offset !== bytes.byteLength) {
              bytes = bytes.subarray(0, offset);
            }
          }
        } else {
          armStallTimer();
          bytes = new Uint8Array(await response.arrayBuffer());
        }

        return { response, bytes };
      } catch (err) {
        if (externalSignal.aborted) {
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }
        lastErr = timedOut
          ? new DecryptionError('Media download timed out.', 'FETCH_TIMEOUT')
          : err instanceof DecryptionError
            ? err
            : new DecryptionError('Encrypted media asset could not be loaded.', 'FETCH_FAILED');
        diagLog(`ERR-GET ${shortId} ${lastErr.code} (${label}) try=${attempt}`);
        if (attempt < MAX_FETCH_ATTEMPTS) {
          releaseSlot();
          await new Promise((r) => setTimeout(r, 300));
          continue;
        }
      } finally {
        clearTimeout(stallTimer);
        externalSignal.removeEventListener('abort', onExternalAbort);
        releaseSlot();
      }
    }
    throw lastErr || new DecryptionError('Encrypted media asset could not be loaded.', 'FETCH_FAILED');
  }

  /**
   * Downloads encrypted video blobs in 256 KB resumable HTTP Range chunks so:
   *  - Visible photos can immediately cut in between chunks (zero HTTP/2 head-of-line blocking)
   *  - Mobile carriers / TCP cwnd keep fast small-request speed
   *  - Aborted or retried downloads preserve already-fetched chunks
   * Gracefully falls back to full 200 OK response when server does not serve 206 Partial Content.
   */
  async #fetchVideoChunked(url, externalSignal, assetId, shortId, mimeType, priority) {
    const tStart = performance.now();
    let partial = this.#partialAssets.get(assetId);

    if (!partial) {
      this.#notifyProgress(assetId, { phase: 'fetch', loaded: 0, total: 0, ratio: 0 });
      const { response, bytes } = await this.#fetchOneRequest(url, externalSignal, {
        headers: { Range: `bytes=0-${VIDEO_RANGE_CHUNK_BYTES - 1}` },
        cache: 'no-store',
        shortId,
        label: 'c0',
        priority,
        queueKey: `asset:${assetId}`,
      });

      const contentRange = response.status === 206
        ? parseContentRange(response.headers?.get?.('content-range'))
        : null;

      // Server returned full 200 OK (or entire asset fit inside first 256 KB chunk)
      if (!contentRange || bytes.byteLength >= contentRange.total) {
        this.#notifyProgress(assetId, {
          phase: 'fetch',
          loaded: bytes.byteLength,
          total: bytes.byteLength,
          ratio: 1,
        });
        diagLog(`GET ${shortId} ${Math.round(bytes.byteLength / 1024)}KB ${Math.round(performance.now() - tStart)}ms`);
        return bytes;
      }

      const buffer = new Uint8Array(contentRange.total);
      buffer.set(bytes, contentRange.start);
      const completedStarts = new Set([0]);
      partial = {
        totalSize: contentRange.total,
        etag: response.headers?.get?.('etag') || null,
        buffer,
        completedStarts,
        loadedBytes: bytes.byteLength,
      };
      this.#partialAssets.set(assetId, partial);
      this.#notifyProgress(assetId, {
        phase: 'fetch',
        loaded: partial.loadedBytes,
        total: partial.totalSize,
        ratio: Math.min(1, partial.loadedBytes / partial.totalSize),
      });
    } else {
      this.#notifyProgress(assetId, {
        phase: 'fetch',
        loaded: partial.loadedBytes,
        total: partial.totalSize,
        ratio: Math.min(1, partial.loadedBytes / partial.totalSize),
      });
    }

    const remainingStarts = [];
    for (let start = 0; start < partial.totalSize; start += VIDEO_RANGE_CHUNK_BYTES) {
      if (!partial.completedStarts.has(start)) {
        remainingStarts.push(start);
      }
    }

    let cursor = 0;
    let etagMismatch = false;

    const worker = async () => {
      while (cursor < remainingStarts.length && !externalSignal.aborted && !etagMismatch) {
        // Yield between every 256 KB chunk if any visible/neighbor photo needs bandwidth!
        if (this.#activeHighPriorityCount > 0) {
          await this.waitForHighPriorityIdle();
          if (externalSignal.aborted || etagMismatch) break;
        }
        const start = remainingStarts[cursor++];
        if (start === undefined) break;
        const end = Math.min(partial.totalSize - 1, start + VIDEO_RANGE_CHUNK_BYTES - 1);
        const { response, bytes } = await this.#fetchOneRequest(url, externalSignal, {
          headers: { Range: `bytes=${start}-${end}` },
          cache: 'no-store',
          shortId,
          label: `c${Math.floor(start / VIDEO_RANGE_CHUNK_BYTES)}`,
          priority,
        });

        const nextEtag = response.headers?.get?.('etag') || null;
        if (partial.etag && nextEtag && partial.etag !== nextEtag) {
          etagMismatch = true;
          break;
        }

        if (response.status === 206) {
          partial.buffer.set(bytes, start);
          partial.completedStarts.add(start);
          partial.loadedBytes += bytes.byteLength;
          this.#notifyProgress(assetId, {
            phase: 'fetch',
            loaded: partial.loadedBytes,
            total: partial.totalSize,
            ratio: Math.min(1, partial.loadedBytes / partial.totalSize),
          });
        } else {
          // Server fell back to full 200 OK
          partial.buffer = bytes;
          partial.totalSize = bytes.byteLength;
          partial.loadedBytes = bytes.byteLength;
          cursor = remainingStarts.length;
          break;
        }
      }
    };

    const concurrency = Math.min(VIDEO_RANGE_CONCURRENCY, Math.max(1, remainingStarts.length));
    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    if (externalSignal.aborted) {
      throw new DecryptionError('Media load cancelled.', 'ABORTED');
    }
    if (etagMismatch) {
      this.#partialAssets.delete(assetId);
      return this.#fetchEncryptedBytesWithRetry(url, externalSignal, assetId, shortId, mimeType, priority);
    }

    const result = partial.buffer;
    this.#partialAssets.delete(assetId);
    diagLog(`GET-RNG ${shortId} ${Math.round(result.byteLength / 1024)}KB ${Math.round(performance.now() - tStart)}ms`);
    return result;
  }

  async #fetchEncryptedBytesWithRetry(url, externalSignal, assetId, shortId, mimeType, priority) {
    if (mimeType.startsWith('video/')) {
      return this.#fetchVideoChunked(url, externalSignal, assetId, shortId, mimeType, priority);
    }
    const tStart = performance.now();
    this.#notifyProgress(assetId, { phase: 'fetch', loaded: 0, total: 0, ratio: 0 });
    const { bytes } = await this.#fetchOneRequest(url, externalSignal, {
      cache: 'default',
      shortId,
      label: mimeType.split('/')[0],
      priority,
      queueKey: `asset:${assetId}`,
    });
    this.#notifyProgress(assetId, {
      phase: 'fetch',
      loaded: bytes.byteLength,
      total: bytes.byteLength,
      ratio: 1,
    });
    diagLog(`GET ${shortId} ${Math.round(bytes.byteLength / 1024)}KB ${Math.round(performance.now() - tStart)}ms`);
    return bytes;
  }

  async getAssetBlobUrl(assetId, mimeType, { onProgress, priority = 'high' } = {}) {
    assertValidAssetId(assetId);
    assertSafeMimeType(mimeType);

    if (this.#disposed || !this.#masterKey) {
      throw new DecryptionError('Card must be unlocked before loading media.', 'LOCKED');
    }

    const existing = this.#blobUrls.get(assetId);
    if (existing) {
      return existing;
    }

    let listenerSet = null;
    if (typeof onProgress === 'function') {
      listenerSet = this.#progressListeners.get(assetId);
      if (!listenerSet) {
        listenerSet = new Set();
        this.#progressListeners.set(assetId, listenerSet);
      }
      listenerSet.add(onProgress);
      const cachedProgress = this.#lastProgress.get(assetId);
      if (cachedProgress) {
        try {
          onProgress(cachedProgress);
        } catch {
          // Ignore subscriber errors
        }
      }
    }

    const cleanupListener = () => {
      if (listenerSet && onProgress) {
        listenerSet.delete(onProgress);
        if (listenerSet.size === 0) {
          this.#progressListeners.delete(assetId);
        }
      }
    };

    const queueKey = `asset:${assetId}`;
    const pending = this.#inFlight.get(assetId);
    if (pending) {
      this.#promoteQueued(queueKey, priority);
      const releasePriority = this.#trackPriority(priority);
      return pending.finally(() => {
        releasePriority();
        cleanupListener();
      });
    }

    const masterKey = this.#masterKey;
    const controller = new AbortController();
    this.#controllers.set(assetId, controller);
    const shortId = assetId.slice(0, 8);
    const releasePriority = this.#trackPriority(priority);

    const promise = (async () => {
      try {
        const encryptedBytes = await this.#fetchEncryptedBytesWithRetry(
          `${this.#basePath}/${assetId}.enc`,
          controller.signal,
          assetId,
          shortId,
          mimeType,
          priority
        );
        if (controller.signal.aborted || this.#disposed || this.#masterKey !== masterKey) {
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }

        this.#notifyProgress(assetId, {
          phase: 'decrypt',
          loaded: encryptedBytes.byteLength,
          total: encryptedBytes.byteLength,
          ratio: 1,
        });
        const tDec = performance.now();
        const plainBuffer = await decryptAssetBytes(encryptedBytes, masterKey, assetId);
        diagLog(`DEC ${shortId} (${mimeType.split('/')[0]}) ${Math.round(performance.now() - tDec)}ms`);

        if (controller.signal.aborted || this.#disposed || this.#masterKey !== masterKey) {
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }

        const blob = new Blob([plainBuffer], { type: mimeType });
        const blobUrl = this.#urlApi.createObjectURL(blob);

        if (controller.signal.aborted || this.#disposed || this.#masterKey !== masterKey) {
          this.#urlApi.revokeObjectURL(blobUrl);
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }

        this.#blobUrls.set(assetId, blobUrl);
        return blobUrl;
      } finally {
        this.#lastProgress.delete(assetId);
        if (this.#controllers.get(assetId) === controller) {
          this.#controllers.delete(assetId);
        }
        if (this.#inFlight.get(assetId) === promise) {
          this.#inFlight.delete(assetId);
        }
        releasePriority();
      }
    })();

    this.#inFlight.set(assetId, promise);
    return promise.finally(cleanupListener);
  }

  hasCachedStreamChunk(assetId, chunkIndex) {
    return Boolean(this.#streamChunks.get(assetId)?.has(chunkIndex));
  }

  /**
   * Fetches & AES-256-GCM decrypts a single independently authenticated fMP4 video chunk
   * (~100-130 KB) via HTTP 206 Range and caches the decrypted Uint8Array in private RAM.
   */
  async getStreamChunkBytes(assetId, chunkIndex, rangePair, { priority = 'stream' } = {}) {
    assertValidAssetId(assetId);
    if (!Array.isArray(rangePair) || rangePair.length !== 2) {
      throw new DecryptionError('Invalid encrypted stream chunk range.', 'INVALID_ENVELOPE');
    }
    const [offset, byteLength] = rangePair;
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(byteLength) || byteLength <= 0) {
      throw new DecryptionError('Invalid encrypted stream chunk bounds.', 'INVALID_ENVELOPE');
    }
    if (this.#disposed || !this.#masterKey) {
      throw new DecryptionError('Card must be unlocked before loading media.', 'LOCKED');
    }

    const cached = this.#streamChunks.get(assetId)?.get(chunkIndex);
    if (cached) {
      return cached;
    }

    const key = `${assetId}:${chunkIndex}`;
    const queueKey = `seg:${key}`;
    const pending = this.#streamInFlight.get(key);
    if (pending) {
      this.#promoteQueued(queueKey, priority);
      const releasePriority = this.#trackPriority(priority);
      return pending.finally(releasePriority);
    }

    const masterKey = this.#masterKey;
    const controller = new AbortController();
    this.#streamControllers.set(key, controller);
    const shortId = assetId.slice(0, 8);
    const releasePriority = this.#trackPriority(priority);

    const promise = (async () => {
      try {
        const tStart = performance.now();
        const end = offset + byteLength - 1;
        // Bypass Chromium's sparse-range disk cache (cache: 'no-store') to eliminate same-URL
        // Range entry locking & stalls; MediaVault caches decrypted chunks in private RAM.
        const { response, bytes } = await this.#fetchOneRequest(
          `${this.#basePath}/${assetId}.enc`,
          controller.signal,
          {
            headers: { Range: `bytes=${offset}-${end}` },
            cache: 'no-store',
            shortId,
            label: `s${chunkIndex}`,
            priority,
            queueKey,
          }
        );

        if (controller.signal.aborted || this.#disposed || this.#masterKey !== masterKey) {
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }

        // If server/mock ignored Range and returned full 200 OK file, slice the requested chunk cleanly
        let chunkEnc = bytes;
        if (response.status !== 206 && bytes.byteLength > byteLength) {
          chunkEnc = bytes.subarray(offset, offset + byteLength);
        }

        const tDec = performance.now();
        const plainBuffer = await decryptAssetBytes(chunkEnc, masterKey, assetId, chunkIndex);
        const plainBytes = new Uint8Array(plainBuffer);
        diagLog(
          `SEG ${shortId}#${chunkIndex} ${Math.round(chunkEnc.byteLength / 1024)}KB ` +
          `${Math.round(performance.now() - tStart)}ms (dec ${Math.round(performance.now() - tDec)}ms)`
        );

        if (controller.signal.aborted || this.#disposed || this.#masterKey !== masterKey) {
          plainBytes.fill(0);
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }

        let map = this.#streamChunks.get(assetId);
        if (!map) {
          map = new Map();
          this.#streamChunks.set(assetId, map);
        }
        map.set(chunkIndex, plainBytes);
        return plainBytes;
      } finally {
        if (this.#streamControllers.get(key) === controller) {
          this.#streamControllers.delete(key);
        }
        if (this.#streamInFlight.get(key) === promise) {
          this.#streamInFlight.delete(key);
        }
        releasePriority();
      }
    })();

    this.#streamInFlight.set(key, promise);
    return promise;
  }

  /**
   * Whole-Blob fallback for chunked encrypted videos on browsers without MSE/ManagedMediaSource
   * (or Node E2E tests): decrypts every chunk (reusing any cached chunks) into one MP4 Blob URL.
   */
  async getChunkedAssetBlobUrl(assetId, mimeType, chunkRanges, { onProgress, priority = 'low' } = {}) {
    assertValidAssetId(assetId);
    assertSafeMimeType(mimeType);
    if (this.#disposed || !this.#masterKey) {
      throw new DecryptionError('Card must be unlocked before loading media.', 'LOCKED');
    }

    const existing = this.#blobUrls.get(assetId);
    if (existing) {
      return existing;
    }

    const pending = this.#inFlight.get(assetId);
    if (pending) {
      return pending;
    }

    const masterKey = this.#masterKey;
    const totalBytes = chunkRanges.reduce((acc, [, len]) => acc + len, 0);

    const promise = (async () => {
      try {
        const plainParts = [];
        let loaded = 0;
        for (let i = 0; i < chunkRanges.length; i++) {
          if (this.#disposed || this.#masterKey !== masterKey) {
            throw new DecryptionError('Media load cancelled.', 'ABORTED');
          }
          const part = await this.getStreamChunkBytes(assetId, i, chunkRanges[i], { priority });
          plainParts.push(part);
          loaded += chunkRanges[i][1];
          if (typeof onProgress === 'function') {
            onProgress({
              phase: i === chunkRanges.length - 1 ? 'decrypt' : 'fetch',
              loaded,
              total: totalBytes,
              ratio: totalBytes > 0 ? Math.min(1, loaded / totalBytes) : 1,
            });
          }
        }

        if (this.#disposed || this.#masterKey !== masterKey) {
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }

        const blob = new Blob(plainParts, { type: mimeType });
        const blobUrl = this.#urlApi.createObjectURL(blob);
        this.#blobUrls.set(assetId, blobUrl);
        return blobUrl;
      } finally {
        if (this.#inFlight.get(assetId) === promise) {
          this.#inFlight.delete(assetId);
        }
      }
    })();

    this.#inFlight.set(assetId, promise);
    return promise;
  }

  abortInFlightStream(assetId) {
    const prefix = `${assetId}:`;
    for (const [key, controller] of this.#streamControllers.entries()) {
      if (key.startsWith(prefix)) {
        controller.abort();
        this.#streamControllers.delete(key);
        this.#streamInFlight.delete(key);
      }
    }
  }

  /**
   * Aborts an in-flight download (e.g. a heavy video the user scrolled past) without
   * revoking any already-completed Blob URLs.
   */
  abortInFlightAsset(assetId) {
    this.abortInFlightStream(assetId);
    const controller = this.#controllers.get(assetId);
    if (controller) {
      controller.abort();
      this.#controllers.delete(assetId);
    }
    this.#inFlight.delete(assetId);
    this.#lastProgress.delete(assetId);
  }

  #zeroAndClearStreamChunks(assetId) {
    const map = this.#streamChunks.get(assetId);
    if (!map) return;
    for (const buf of map.values()) {
      buf.fill(0);
    }
    map.clear();
    this.#streamChunks.delete(assetId);
  }

  releaseAsset(assetId) {
    this.abortInFlightAsset(assetId);
    this.#partialAssets.delete(assetId);
    this.#zeroAndClearStreamChunks(assetId);
    this.#progressListeners.delete(assetId);

    const blobUrl = this.#blobUrls.get(assetId);
    if (blobUrl) {
      this.#urlApi.revokeObjectURL(blobUrl);
      this.#blobUrls.delete(assetId);
    }
  }

  revokeAll() {
    for (const controller of this.#controllers.values()) {
      controller.abort();
    }
    this.#controllers.clear();
    this.#inFlight.clear();

    for (const controller of this.#streamControllers.values()) {
      controller.abort();
    }
    this.#streamControllers.clear();
    this.#streamInFlight.clear();

    for (const assetId of [...this.#streamChunks.keys()]) {
      this.#zeroAndClearStreamChunks(assetId);
    }

    this.#partialAssets.clear();
    this.#progressListeners.clear();
    this.#lastProgress.clear();

    for (const blobUrl of this.#blobUrls.values()) {
      this.#urlApi.revokeObjectURL(blobUrl);
    }
    this.#blobUrls.clear();
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.revokeAll();
    this.#masterKey = null;
    this.#manifestEnvelopeBytes = null;

    if (this.#onUnload && typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('pagehide', this.#onUnload);
      globalThis.removeEventListener('beforeunload', this.#onUnload);
      this.#onUnload = null;
    }
  }
}
