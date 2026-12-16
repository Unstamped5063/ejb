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

  async getAssetBlobUrl(assetId, mimeType) {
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
    const controller = new AbortController();
    this.#controllers.set(assetId, controller);

    const promise = (async () => {
      try {
        let response;
        try {
          response = await this.#fetch(`${this.#basePath}/${assetId}.enc`, {
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'default',
            signal: controller.signal,
          });
        } catch (err) {
          if (controller.signal.aborted) {
            throw new DecryptionError('Media load cancelled.', 'ABORTED');
          }
          throw new DecryptionError('Encrypted media asset could not be loaded.', 'FETCH_FAILED');
        }
        if (!response.ok) {
          throw new DecryptionError('Encrypted media asset could not be loaded.', 'FETCH_FAILED');
        }

        const encryptedBytes = await response.arrayBuffer();
        if (controller.signal.aborted || this.#disposed || this.#masterKey !== masterKey) {
          throw new DecryptionError('Media load cancelled.', 'ABORTED');
        }

        const plainBuffer = await decryptAssetBytes(encryptedBytes, masterKey, assetId);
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
        if (this.#controllers.get(assetId) === controller) {
          this.#controllers.delete(assetId);
        }
        if (this.#inFlight.get(assetId) === promise) {
          this.#inFlight.delete(assetId);
        }
      }
    })();

    this.#inFlight.set(assetId, promise);
    return promise;
  }

  releaseAsset(assetId) {
    const controller = this.#controllers.get(assetId);
    if (controller) {
      controller.abort();
      this.#controllers.delete(assetId);
    }
    this.#inFlight.delete(assetId);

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
