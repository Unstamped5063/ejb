/**
 * Pure Web Crypto API (AES-256-GCM + PBKDF2-HMAC-SHA256 + HKDF-SHA256)
 * zero-knowledge decryptor. Works identically in modern browsers (over HTTPS
 * or localhost) and Node.js >= 20 without external crypto dependencies or WASM.
 */

import {
  DecryptionError,
  KDF_PBKDF2_SHA256,
  MIN_PBKDF2_ITERATIONS,
  MAX_PBKDF2_ITERATIONS,
  SALT_BYTES,
  assertValidAssetId,
  buildAssetAad,
  buildAssetHkdfInfo,
  buildManifestHkdfInfo,
  normalizePassphrase,
  parseAssetEnvelope,
  parseManifestEnvelope,
  toUint8Array,
} from './envelope.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function getSubtleCrypto() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new DecryptionError(
      'Secure Web Crypto API is unavailable in this browser context. Please open this page over HTTPS.',
      'CRYPTO_UNAVAILABLE'
    );
  }
  return subtle;
}

/**
 * Derives a non-extractable HKDF master CryptoKey from the user's passphrase
 * using PBKDF2-HMAC-SHA256 (>= 600,000 iterations). Temporary raw key material
 * is zeroed immediately before returning.
 */
export async function deriveMasterKey(passphrase, { masterSalt, iterations, kdfId = KDF_PBKDF2_SHA256 }) {
  const subtle = getSubtleCrypto();
  if (kdfId !== KDF_PBKDF2_SHA256) {
    throw new DecryptionError('Unsupported key derivation algorithm.', 'UNSUPPORTED_KDF');
  }
  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new DecryptionError('Unsupported key derivation work factor.', 'WEAK_KDF');
  }
  const salt = toUint8Array(masterSalt);
  if (salt.byteLength !== SALT_BYTES) {
    throw new DecryptionError('Invalid KDF salt.', 'INVALID_ENVELOPE');
  }

  const normalized = normalizePassphrase(passphrase);
  const passphraseBytes = textEncoder.encode(normalized);
  let masterBitsView = null;

  try {
    const baseKey = await subtle.importKey(
      'raw',
      passphraseBytes,
      'PBKDF2',
      false,
      ['deriveBits']
    );
    const masterBits = await subtle.deriveBits(
      {
        name: 'PBKDF2',
        hash: 'SHA-256',
        salt,
        iterations,
      },
      baseKey,
      256
    );
    masterBitsView = new Uint8Array(masterBits);

    return await subtle.importKey(
      'raw',
      masterBitsView,
      'HKDF',
      false,
      ['deriveKey']
    );
  } finally {
    passphraseBytes.fill(0);
    if (masterBitsView) {
      masterBitsView.fill(0);
    }
  }
}

/**
 * Derives a unique, non-extractable 256-bit AES-GCM subkey for one asset
 * using HKDF-SHA256 with that asset's unique random 32-byte salt and domain info.
 */
export async function deriveAssetAesKey(masterKey, { assetSalt, info, usages = ['decrypt'] }) {
  const subtle = getSubtleCrypto();
  const salt = toUint8Array(assetSalt);
  if (salt.byteLength !== SALT_BYTES) {
    throw new DecryptionError('Invalid asset salt.', 'INVALID_ENVELOPE');
  }
  return subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt,
      info: toUint8Array(info),
    },
    masterKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages
  );
}

/**
 * Unlocks and authenticates story.enc using the provided passphrase.
 * Any wrong passphrase or tampered header/ciphertext fails the GCM auth tag
 * and throws a generic DecryptionError('AUTH_FAILED') with zero leakage.
 */
export async function decryptManifestBytes(envelopeBytes, passphrase) {
  const subtle = getSubtleCrypto();
  const envelope = parseManifestEnvelope(envelopeBytes);

  const masterKey = await deriveMasterKey(passphrase, {
    masterSalt: envelope.masterSalt,
    iterations: envelope.iterations,
    kdfId: envelope.kdfId,
  });

  const manifestKey = await deriveAssetAesKey(masterKey, {
    assetSalt: envelope.assetSalt,
    info: buildManifestHkdfInfo(),
    usages: ['decrypt'],
  });

  let plainBuffer;
  try {
    plainBuffer = await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: envelope.iv,
        additionalData: envelope.headerBytes,
        tagLength: 128,
      },
      manifestKey,
      envelope.ciphertext
    );
  } catch {
    throw new DecryptionError(
      'That passphrase did not unlock the card. Please try again.',
      'AUTH_FAILED'
    );
  }

  let manifest;
  try {
    const jsonText = textDecoder.decode(plainBuffer);
    manifest = JSON.parse(jsonText);
  } catch {
    throw new DecryptionError('Card data could not be decoded.', 'CORRUPTED_MANIFEST');
  }

  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.scenes)) {
    throw new DecryptionError('Card manifest has an unexpected structure.', 'CORRUPTED_MANIFEST');
  }

  return { manifest, masterKey };
}

/**
 * Decrypts and authenticates an individual media .enc blob (or one stream chunk)
 * into raw plaintext bytes. Binds assetId (and optional chunkIndex) into both
 * HKDF info and GCM AAD to prevent asset-swapping and chunk-reordering attacks.
 */
export async function decryptAssetBytes(envelopeBytes, masterKey, assetId, chunkIndex = null) {
  const subtle = getSubtleCrypto();
  assertValidAssetId(assetId);
  if (!masterKey) {
    throw new DecryptionError('Card is locked.', 'LOCKED');
  }

  const envelope = parseAssetEnvelope(envelopeBytes);
  const assetKey = await deriveAssetAesKey(masterKey, {
    assetSalt: envelope.assetSalt,
    info: buildAssetHkdfInfo(assetId, chunkIndex),
    usages: ['decrypt'],
  });

  try {
    return await subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: envelope.iv,
        additionalData: buildAssetAad(envelope.headerBytes, assetId, chunkIndex),
        tagLength: 128,
      },
      assetKey,
      envelope.ciphertext
    );
  } catch {
    throw new DecryptionError('Unable to verify encrypted media asset.', 'AUTH_FAILED');
  }
}
