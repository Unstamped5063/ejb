import crypto from 'node:crypto';
import {
  DEFAULT_PBKDF2_ITERATIONS,
  IV_BYTES,
  KDF_PBKDF2_SHA256,
  MIN_PBKDF2_ITERATIONS,
  MAX_PBKDF2_ITERATIONS,
  SALT_BYTES,
  assertValidAssetId,
  buildAssetAad,
  buildAssetHeader,
  buildAssetHkdfInfo,
  buildManifestHeader,
  buildManifestHkdfInfo,
  toUint8Array,
} from '../../src/crypto/envelope.js';
import { deriveAssetAesKey, deriveMasterKey } from '../../src/crypto/decrypt.js';

const textEncoder = new TextEncoder();

export function randomBytes(length) {
  return new Uint8Array(crypto.randomBytes(length));
}

export function generateOpaqueAssetId() {
  // 128-bit random opaque identifier: zero filename, ordering, or content leakage
  return `m-${crypto.randomBytes(12).toString('hex')}`;
}

export function concatBytes(a, b) {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Derives a non-extractable master HKDF key and fresh random PBKDF2 salt
 * for encrypting a card manifest and all its media assets.
 */
export async function createEncryptionSession(passphrase, {
  iterations = DEFAULT_PBKDF2_ITERATIONS,
} = {}) {
  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new Error(
      `PBKDF2 iterations must be an integer between ${MIN_PBKDF2_ITERATIONS} and ${MAX_PBKDF2_ITERATIONS}.`
    );
  }
  const masterSalt = randomBytes(SALT_BYTES);
  const masterKey = await deriveMasterKey(passphrase, {
    masterSalt,
    iterations,
    kdfId: KDF_PBKDF2_SHA256,
  });

  return {
    masterKey,
    masterSalt,
    iterations,
    kdfId: KDF_PBKDF2_SHA256,
  };
}

/**
 * Encrypts the story manifest JSON into a v1 "EJB1" binary envelope with
 * unique random assetSalt + unique random 96-bit GCM IV and header AAD.
 */
export async function encryptManifest(manifestObject, session) {
  const assetSalt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);

  const header = buildManifestHeader({
    kdfId: session.kdfId,
    iterations: session.iterations,
    masterSalt: session.masterSalt,
    assetSalt,
    iv,
  });

  const manifestKey = await deriveAssetAesKey(session.masterKey, {
    assetSalt,
    info: buildManifestHkdfInfo(),
    usages: ['encrypt'],
  });

  const plainBytes = textEncoder.encode(JSON.stringify(manifestObject));
  const encryptedBuffer = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: header,
      tagLength: 128,
    },
    manifestKey,
    plainBytes
  );

  return concatBytes(header, new Uint8Array(encryptedBuffer));
}

/**
 * Encrypts one binary media asset (or one stream chunk) into a v1 "EJB1" asset envelope with
 * its own unique 32-byte HKDF salt, unique 96-bit GCM IV, and assetId(+chunkIndex)-bound AAD.
 */
export async function encryptAsset(plainBytesInput, session, assetId, chunkIndex = null) {
  assertValidAssetId(assetId);
  const plainBytes = toUint8Array(plainBytesInput);
  const assetSalt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);

  const header = buildAssetHeader({ assetSalt, iv });
  const assetKey = await deriveAssetAesKey(session.masterKey, {
    assetSalt,
    info: buildAssetHkdfInfo(assetId, chunkIndex),
    usages: ['encrypt'],
  });

  const encryptedBuffer = await globalThis.crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv,
      additionalData: buildAssetAad(header, assetId, chunkIndex),
      tagLength: 128,
    },
    assetKey,
    plainBytes
  );

  return concatBytes(header, new Uint8Array(encryptedBuffer));
}

/**
 * Encrypts an ordered list of streaming video segments into a single opaque .enc file
 * made of independently authenticated EJB1 envelopes, returning the concatenated buffer
 * plus the private [offset, byteLength] index table to store inside encrypted story.enc.
 */
export async function encryptChunkedAsset(plainChunks, session, assetId) {
  assertValidAssetId(assetId);
  if (!Array.isArray(plainChunks) || plainChunks.length === 0) {
    throw new Error('encryptChunkedAsset requires at least one plaintext chunk.');
  }

  const encryptedChunks = [];
  const chunks = [];
  let totalBytes = 0;

  for (let i = 0; i < plainChunks.length; i++) {
    const enc = await encryptAsset(plainChunks[i], session, assetId, i);
    chunks.push([totalBytes, enc.byteLength]);
    encryptedChunks.push(enc);
    totalBytes += enc.byteLength;
  }

  const buffer = new Uint8Array(totalBytes);
  let offset = 0;
  for (const enc of encryptedChunks) {
    buffer.set(enc, offset);
    offset += enc.byteLength;
  }

  return { buffer, chunks };
}
