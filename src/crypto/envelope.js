/**
 * Zero-knowledge binary envelope format (v1 / "EJB1") shared by the local
 * Node encryption CLI and the browser Web Crypto decryptor.
 *
 * Manifest envelope (kind = 1, 92-byte header):
 *   [0..3]   magic        "EJB1"
 *   [4]      version      1
 *   [5]      kind         1 (MANIFEST)
 *   [6..7]   flags        uint16 BE (0)
 *   [8]      kdfId        1 (PBKDF2-HMAC-SHA256)
 *   [9..11]  reserved     3 zero bytes
 *   [12..15] iterations   uint32 BE (>= 600,000)
 *   [16..47] masterSalt   32 random bytes (PBKDF2 salt)
 *   [48..79] assetSalt    32 random bytes (HKDF salt for manifest subkey)
 *   [80..91] iv           12 random bytes (AES-256-GCM nonce)
 *   [92..]   ciphertext + 16-byte GCM authentication tag (AAD = header[0..92])
 *
 * Asset envelope (kind = 2, 52-byte header):
 *   [0..3]   magic        "EJB1"
 *   [4]      version      1
 *   [5]      kind         2 (ASSET)
 *   [6..7]   flags        uint16 BE (0)
 *   [8..39]  assetSalt    32 random bytes (HKDF salt for per-asset subkey)
 *   [40..51] iv           12 random bytes (AES-256-GCM nonce)
 *   [52..]   ciphertext + 16-byte GCM authentication tag (AAD = header[0..52] || utf8(assetId))
 */

export const ENVELOPE_MAGIC = new Uint8Array([0x45, 0x4a, 0x42, 0x31]); // "EJB1"
export const ENVELOPE_VERSION = 1;

export const KIND_MANIFEST = 1;
export const KIND_ASSET = 2;

export const KDF_PBKDF2_SHA256 = 1;
export const MIN_PBKDF2_ITERATIONS = 600_000;
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MAX_PBKDF2_ITERATIONS = 10_000_000;

export const SALT_BYTES = 32;
export const IV_BYTES = 12;
export const GCM_TAG_BYTES = 16;

export const MANIFEST_HEADER_BYTES = 92;
export const ASSET_HEADER_BYTES = 52;

const ASSET_ID_PATTERN = /^m-[0-9a-f]{16,32}$/;

const textEncoder = new TextEncoder();

export class DecryptionError extends Error {
  constructor(message, code = 'DECRYPTION_FAILED') {
    super(message);
    this.name = 'DecryptionError';
    this.code = code;
  }
}

export function normalizePassphrase(passphrase) {
  if (typeof passphrase !== 'string') {
    throw new DecryptionError('Please enter a passphrase.', 'INVALID_PASSPHRASE');
  }
  const normalized = passphrase.normalize('NFC').trim();
  if (!normalized) {
    throw new DecryptionError('Please enter a passphrase.', 'INVALID_PASSPHRASE');
  }
  return normalized;
}

export function assertValidAssetId(assetId) {
  if (typeof assetId !== 'string' || !ASSET_ID_PATTERN.test(assetId)) {
    throw new DecryptionError('Invalid encrypted asset identifier.', 'INVALID_ASSET_ID');
  }
}

export function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new DecryptionError('Expected binary buffer.', 'INVALID_ENVELOPE');
}

export function buildManifestHkdfInfo() {
  return textEncoder.encode('ejb-v1:manifest');
}

function formatAssetDomainId(assetId, chunkIndex) {
  assertValidAssetId(assetId);
  if (chunkIndex === undefined || chunkIndex === null) {
    return assetId;
  }
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 100_000) {
    throw new DecryptionError('Invalid encrypted chunk index.', 'INVALID_CHUNK_INDEX');
  }
  return `${assetId}:c${chunkIndex}`;
}

export function buildAssetHkdfInfo(assetId, chunkIndex = null) {
  return textEncoder.encode(`ejb-v1:asset:${formatAssetDomainId(assetId, chunkIndex)}`);
}

export function buildAssetAad(headerBytes, assetId, chunkIndex = null) {
  const header = toUint8Array(headerBytes);
  const idBytes = textEncoder.encode(formatAssetDomainId(assetId, chunkIndex));
  const aad = new Uint8Array(header.byteLength + idBytes.byteLength);
  aad.set(header, 0);
  aad.set(idBytes, header.byteLength);
  return aad;
}

export function buildManifestHeader({
  kdfId = KDF_PBKDF2_SHA256,
  iterations = DEFAULT_PBKDF2_ITERATIONS,
  masterSalt,
  assetSalt,
  iv,
}) {
  if (kdfId !== KDF_PBKDF2_SHA256) {
    throw new DecryptionError('Unsupported key derivation algorithm.', 'UNSUPPORTED_KDF');
  }
  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new DecryptionError(
      `PBKDF2 iterations must be between ${MIN_PBKDF2_ITERATIONS} and ${MAX_PBKDF2_ITERATIONS}.`,
      'WEAK_KDF'
    );
  }
  const mSalt = toUint8Array(masterSalt);
  const aSalt = toUint8Array(assetSalt);
  const nonce = toUint8Array(iv);
  if (mSalt.byteLength !== SALT_BYTES || aSalt.byteLength !== SALT_BYTES || nonce.byteLength !== IV_BYTES) {
    throw new DecryptionError('Invalid salt or IV length.', 'INVALID_ENVELOPE');
  }

  const header = new Uint8Array(MANIFEST_HEADER_BYTES);
  const view = new DataView(header.buffer);
  header.set(ENVELOPE_MAGIC, 0);
  header[4] = ENVELOPE_VERSION;
  header[5] = KIND_MANIFEST;
  view.setUint16(6, 0, false);
  header[8] = kdfId;
  // bytes 9..11 remain 0
  view.setUint32(12, iterations, false);
  header.set(mSalt, 16);
  header.set(aSalt, 48);
  header.set(nonce, 80);
  return header;
}

export function buildAssetHeader({ assetSalt, iv }) {
  const aSalt = toUint8Array(assetSalt);
  const nonce = toUint8Array(iv);
  if (aSalt.byteLength !== SALT_BYTES || nonce.byteLength !== IV_BYTES) {
    throw new DecryptionError('Invalid salt or IV length.', 'INVALID_ENVELOPE');
  }

  const header = new Uint8Array(ASSET_HEADER_BYTES);
  const view = new DataView(header.buffer);
  header.set(ENVELOPE_MAGIC, 0);
  header[4] = ENVELOPE_VERSION;
  header[5] = KIND_ASSET;
  view.setUint16(6, 0, false);
  header.set(aSalt, 8);
  header.set(nonce, 40);
  return header;
}

function validateCommonHeader(bytes, expectedKind, headerLength) {
  if (bytes.byteLength < headerLength + GCM_TAG_BYTES) {
    throw new DecryptionError('Encrypted file is truncated or corrupted.', 'INVALID_ENVELOPE');
  }
  for (let i = 0; i < ENVELOPE_MAGIC.length; i++) {
    if (bytes[i] !== ENVELOPE_MAGIC[i]) {
      throw new DecryptionError('Unrecognized encrypted file format.', 'INVALID_ENVELOPE');
    }
  }
  const version = bytes[4];
  if (version !== ENVELOPE_VERSION) {
    throw new DecryptionError('Unsupported encrypted file version.', 'UNSUPPORTED_VERSION');
  }
  const kind = bytes[5];
  if (kind !== expectedKind) {
    throw new DecryptionError('Encrypted file type mismatch.', 'INVALID_ENVELOPE');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const flags = view.getUint16(6, false);
  if (flags !== 0) {
    throw new DecryptionError('Unsupported encrypted file flags.', 'INVALID_ENVELOPE');
  }
  return view;
}

export function parseManifestEnvelope(input) {
  const bytes = toUint8Array(input);
  const view = validateCommonHeader(bytes, KIND_MANIFEST, MANIFEST_HEADER_BYTES);

  const kdfId = bytes[8];
  if (kdfId !== KDF_PBKDF2_SHA256) {
    throw new DecryptionError('Unsupported key derivation algorithm.', 'UNSUPPORTED_KDF');
  }
  if (bytes[9] !== 0 || bytes[10] !== 0 || bytes[11] !== 0) {
    throw new DecryptionError('Invalid reserved header bytes.', 'INVALID_ENVELOPE');
  }

  const iterations = view.getUint32(12, false);
  if (iterations < MIN_PBKDF2_ITERATIONS || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new DecryptionError('Encrypted file uses an unsupported KDF work factor.', 'WEAK_KDF');
  }

  return {
    version: bytes[4],
    kind: bytes[5],
    kdfId,
    iterations,
    masterSalt: bytes.subarray(16, 48),
    assetSalt: bytes.subarray(48, 80),
    iv: bytes.subarray(80, 92),
    headerBytes: bytes.subarray(0, MANIFEST_HEADER_BYTES),
    ciphertext: bytes.subarray(MANIFEST_HEADER_BYTES),
  };
}

export function parseAssetEnvelope(input) {
  const bytes = toUint8Array(input);
  validateCommonHeader(bytes, KIND_ASSET, ASSET_HEADER_BYTES);

  return {
    version: bytes[4],
    kind: bytes[5],
    assetSalt: bytes.subarray(8, 40),
    iv: bytes.subarray(40, 52),
    headerBytes: bytes.subarray(0, ASSET_HEADER_BYTES),
    ciphertext: bytes.subarray(ASSET_HEADER_BYTES),
  };
}
