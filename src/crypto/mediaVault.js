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

const FETCH_STALL_TIMEOUT_MS = 14_000;
const MAX_FETCH_ATTEMPTS = 2;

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
  #blobUrls = new Map();
  #inFlight = new Map();
  #controllers = new Map();
  #progressListeners = new Map();
  #lastProgress = new Map();
  #activeHighPriorityCount = 0;
  #highPriorityIdleWaiters = [];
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

  async unlock(passphrase) {
    if (this.#disposed) {
      throw new DecryptionError('Vault has been disposed.', 'DISPOSED');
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

  async #fetchEncryptedBytesWithRetry(url, externalSignal, assetId, shortId, mimeType) {
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
      if (externalSignal.aborted) {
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
          diagLog(`STALL ${shortId} (${mimeType}) try=${attempt}`);
          attemptController.abort();
        }, FETCH_STALL_TIMEOUT_MS);
      };

      try {
        const tStart = performance.now();
        this.#notifyProgress(assetId, { phase: 'fetch', loaded: 0, total: 0, ratio: 0 });
        armStallTimer();
        const response = await this.#fetch(url, {
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          cache: attempt === 1 ? 'default' : 'no-store',
          signal: attemptController.signal,
        });
        if (!response.ok) {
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
              const ratio = contentLen > 0 ? Math.min(1, received / contentLen) : 0;
              this.#notifyProgress(assetId, {
                phase: 'fetch',
                loaded: received,
                total: contentLen,
                ratio,
              });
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

        diagLog(`GET ${shortId} ${Math.round(bytes.byteLength / 1024)}KB ${Math.round(performance.now() - tStart)}ms`);
        return bytes;
      } catch (err) {
        if (externalSignal.aborted) {
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }
        lastErr = timedOut
          ? new DecryptionError('Media download timed out.', 'FETCH_TIMEOUT')
          : err instanceof DecryptionError
            ? err
            : new DecryptionError('Encrypted media asset could not be loaded.', 'FETCH_FAILED');
        diagLog(`ERR-GET ${shortId} ${lastErr.code} try=${attempt}`);
        if (attempt < MAX_FETCH_ATTEMPTS) {
          await new Promise((r) => setTimeout(r, 350));
        }
      } finally {
        clearTimeout(stallTimer);
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
    throw lastErr || new DecryptionError('Encrypted media asset could not be loaded.', 'FETCH_FAILED');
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

    const pending = this.#inFlight.get(assetId);
    if (pending) {
      return pending.finally(cleanupListener);
    }

    const masterKey = this.#masterKey;
    const controller = new AbortController();
    this.#controllers.set(assetId, controller);
    const shortId = assetId.slice(0, 8);
    const isHigh = priority === 'high';

    if (isHigh) {
      this.#activeHighPriorityCount++;
    }

    const promise = (async () => {
      try {
        const encryptedBytes = await this.#fetchEncryptedBytesWithRetry(
          `${this.#basePath}/${assetId}.enc`,
          controller.signal,
          assetId,
          shortId,
          mimeType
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
        if (isHigh) {
          this.#activeHighPriorityCount = Math.max(0, this.#activeHighPriorityCount - 1);
          if (this.#activeHighPriorityCount === 0 && this.#highPriorityIdleWaiters.length > 0) {
            const waiters = this.#highPriorityIdleWaiters.splice(0);
            for (const w of waiters) w();
          }
        }
      }
    })();

    this.#inFlight.set(assetId, promise);
    return promise.finally(cleanupListener);
  }

  /**
   * Aborts an in-flight download (e.g. a heavy video the user scrolled past) without
   * revoking any already-completed Blob URLs.
   */
  abortInFlightAsset(assetId) {
    const controller = this.#controllers.get(assetId);
    if (controller) {
      controller.abort();
      this.#controllers.delete(assetId);
    }
    this.#inFlight.delete(assetId);
    this.#lastProgress.delete(assetId);
  }

  releaseAsset(assetId) {
    this.abortInFlightAsset(assetId);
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
