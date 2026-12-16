/**
 * Zero-knowledge encrypted StoryDataSource adapter.
 *
 * Decrypts story.enc and individual media .enc blobs strictly in browser memory
 * into ephemeral Blob URLs with zero plaintext text, media URLs, or password
 * material shipped in the public bundle.
 */

import { MediaVault } from '../crypto/mediaVault.js';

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

    // Zero-knowledge privacy: never persist passphrases or decrypted state in web storage.
    hasCachedSession() {
      return false;
    },

    async loadFromSession() {
      throw new Error('Zero-knowledge card requires passphrase entry to unlock.');
    },

    async unlock(passphrase) {
      const rawManifest = await vault.unlock(passphrase);

      return {
        version: rawManifest.version || 1,
        year: rawManifest.year || null,
        title: rawManifest.title || DEFAULT_PUBLIC_GATE_METADATA.title,
        eyebrow: rawManifest.eyebrow || DEFAULT_PUBLIC_GATE_METADATA.eyebrow,
        subtitle: rawManifest.subtitle || '',
        isMockup: false,
        scenes: rawManifest.scenes.map((scene) => {
          const mediaAssetId = scene.assetId;
          const mediaMimeType = scene.mimeType;
          const posterAssetId = scene.posterAssetId || null;
          const posterMimeType = scene.posterMimeType || 'image/webp';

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

            async loadMediaUrl(opts) {
              return vault.getAssetBlobUrl(mediaAssetId, mediaMimeType, opts);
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
