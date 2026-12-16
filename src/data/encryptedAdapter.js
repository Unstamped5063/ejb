/**
 * Encrypted StoryDataSource adapter.
 *
 * Always decrypts story.enc strictly in browser memory (PBKDF2-SHA256 >= 600k +
 * AES-256-GCM) so zero story text, captions, titles, or media URLs appear in
 * plaintext before the family passphrase is entered.
 *
 * Supports both:
 *  - Native opaque media URLs (/m/m-<24hex>.(webp|avif|mp4)) for instant native
 *    browser <img> & <video preload="auto"> streaming + HTTP caching.
 *  - Full zero-knowledge encrypted media .enc blobs decrypted into ephemeral Blob URLs.
 */

import { MediaVault } from '../crypto/mediaVault.js';
import { DecryptionError } from '../crypto/envelope.js';

const SAFE_NATIVE_MEDIA_URL_RE = /^\/m\/m-[0-9a-f]{24}\.(webp|avif|mp4)$/;

function nativeMediaUrl(url, compact) {
  if (typeof url !== 'string' || !SAFE_NATIVE_MEDIA_URL_RE.test(url)) {
    throw new DecryptionError('Decrypted manifest contains an invalid media path.', 'INVALID_MANIFEST');
  }
  return compact ? url.replace('/m/', '/m/compact/') : url;
}

const DEFAULT_PUBLIC_GATE_METADATA = Object.freeze({
  eyebrow: 'Family Holiday Keepsake',
  title: 'Winter Wonderland',
  subtitle: 'Enter the family passphrase to open our card',
});

export function createEncryptedDataSource({
  basePath = '/encrypted',
  gateMetadata = DEFAULT_PUBLIC_GATE_METADATA,
  fetchImpl,
  urlApi,
  registerUnloadHooks = true,
} = {}) {
  const vault = new MediaVault({
    basePath,
    fetchImpl,
    urlApi,
    registerUnloadHooks,
  });

  return {
    isMockup: false,
    vault,

    prefetchManifest() {
      vault.prefetchManifest();
    },

    getGateMetadata() {
      return {
        eyebrow: gateMetadata.eyebrow || DEFAULT_PUBLIC_GATE_METADATA.eyebrow,
        title: gateMetadata.title || DEFAULT_PUBLIC_GATE_METADATA.title,
        subtitle: gateMetadata.subtitle || DEFAULT_PUBLIC_GATE_METADATA.subtitle,
      };
    },

    // Never persist passphrases or decrypted state in web storage.
    hasCachedSession() {
      return false;
    },

    async loadFromSession() {
      throw new Error('Encrypted card requires passphrase entry to unlock.');
    },

    async unlock(passphrase, { compactMedia = false } = {}) {
      const rawManifest = await vault.unlock(passphrase);

      return {
        version: rawManifest.version || 1,
        year: rawManifest.year || null,
        title: rawManifest.title || DEFAULT_PUBLIC_GATE_METADATA.title,
        eyebrow: rawManifest.eyebrow || DEFAULT_PUBLIC_GATE_METADATA.eyebrow,
        subtitle: rawManifest.subtitle || '',
        mediaMode: rawManifest.mediaMode || (rawManifest.scenes?.[0]?.mediaUrl ? 'native' : 'encrypted'),
        isMockup: false,
        scenes: rawManifest.scenes.map((scene) => {
          // Native opaque media mode: URLs were encrypted in story.enc and load natively via <img>/<video>
          if (scene.mediaUrl) {
            const mediaUrl = nativeMediaUrl(scene.mediaUrl, compactMedia);
            const posterUrl = scene.posterUrl ? nativeMediaUrl(scene.posterUrl, compactMedia) : null;

            return {
              id: scene.id,
              mediaType: scene.mediaType,
              chapterId: scene.chapterId,
              chapterLabel: scene.chapterLabel || '',
              text: scene.text || '',
              hasAudio: Boolean(scene.hasAudio),
              isFinale: Boolean(scene.isFinale),
              objectPosition: scene.objectPosition || null,
              width: scene.width || null,
              height: scene.height || null,
              aspect: scene.aspect || (scene.width && scene.height ? scene.width / scene.height : null),
              duration: scene.duration || null,
              hasPoster: Boolean(posterUrl),
              isNativeMedia: true,
              mediaUrl,
              posterUrl,
              stream: null,

              async loadMediaUrl() {
                return mediaUrl;
              },

              async loadPosterUrl() {
                return posterUrl;
              },
            };
          }

          // Full zero-knowledge .enc blob mode via MediaVault
          const mediaAssetId = scene.assetId;
          const mediaMimeType = scene.mimeType;
          const posterAssetId = scene.posterAssetId || null;
          const posterMimeType = scene.posterMimeType || 'image/webp';
          const streamInfo = scene.stream && Array.isArray(scene.stream.chunks) && scene.stream.chunks.length > 0
            ? { mimeCodec: scene.stream.mimeCodec, chunks: scene.stream.chunks }
            : null;

          return {
            id: scene.id,
            mediaType: scene.mediaType,
            chapterId: scene.chapterId,
            chapterLabel: scene.chapterLabel || '',
            text: scene.text || '',
            hasAudio: Boolean(scene.hasAudio),
            isFinale: Boolean(scene.isFinale),
            objectPosition: scene.objectPosition || null,
            width: scene.width || null,
            height: scene.height || null,
            aspect: scene.aspect || (scene.width && scene.height ? scene.width / scene.height : null),
            duration: scene.duration || null,
            hasPoster: Boolean(posterAssetId),
            isNativeMedia: false,
            stream: streamInfo,

            async loadMediaUrl(opts) {
              if (streamInfo) {
                return vault.getChunkedAssetBlobUrl(mediaAssetId, mediaMimeType, streamInfo.chunks, opts);
              }
              return vault.getAssetBlobUrl(mediaAssetId, mediaMimeType, opts);
            },

            hasCachedStreamChunk(chunkIndex) {
              return Boolean(streamInfo && vault.hasCachedStreamChunk(mediaAssetId, chunkIndex));
            },

            async loadStreamChunk(chunkIndex, opts) {
              if (!streamInfo || !streamInfo.chunks[chunkIndex]) return null;
              return vault.getStreamChunkBytes(mediaAssetId, chunkIndex, streamInfo.chunks[chunkIndex], opts);
            },

            abortInFlightStream() {
              vault.abortInFlightStream(mediaAssetId);
            },

            async loadPosterUrl(opts) {
              if (!posterAssetId) return null;
              return vault.getAssetBlobUrl(posterAssetId, posterMimeType, opts);
            },

            abortInFlightVideo() {
              vault.abortInFlightAsset(mediaAssetId);
            },

            waitForHighPriorityIdle() {
              return vault.waitForHighPriorityIdle();
            },

            releaseVideoUrl() {
              vault.releaseAsset(mediaAssetId);
            },

            releasePosterUrl() {
              if (posterAssetId) {
                vault.releaseAsset(posterAssetId);
              }
            },

            releaseMediaUrl() {
              vault.releaseAsset(mediaAssetId);
              if (posterAssetId) {
                vault.releaseAsset(posterAssetId);
              }
            },
          };
        }),
      };
    },

    dispose() {
      vault.dispose();
    },
  };
}
