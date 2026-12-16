import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DecryptionError,
  MIN_PBKDF2_ITERATIONS,
  parseAssetEnvelope,
  parseManifestEnvelope,
} from '../src/crypto/envelope.js';
import {
  decryptAssetBytes,
  decryptManifestBytes,
} from '../src/crypto/decrypt.js';
import { MediaVault } from '../src/crypto/mediaVault.js';
import { createEncryptedDataSource } from '../src/data/encryptedAdapter.js';
import {
  createEncryptionSession,
  encryptAsset,
  encryptChunkedAsset,
  encryptManifest,
  generateOpaqueAssetId,
} from '../scripts/pipeline/cryptoNode.mjs';

const PASSPHRASE = 'snowy-pine-lantern-2027';

function createTrackedUrlApi() {
  let seq = 0;
  const live = new Map();
  const revoked = [];
  return {
    live,
    revoked,
    createObjectURL(blob) {
      const url = `blob:https://emijie.buzz/test-${++seq}`;
      live.set(url, blob);
      return url;
    },
    revokeObjectURL(url) {
      live.delete(url);
      revoked.push(url);
    },
  };
}

test('AES-256-GCM + PBKDF2-SHA256 (>=600k) + HKDF round-trip with unique salts/IVs and wrong-passphrase rejection', async () => {
  const session = await createEncryptionSession(PASSPHRASE, {
    iterations: MIN_PBKDF2_ITERATIONS,
  });

  const manifestObj = {
    version: 1,
    year: 2027,
    title: 'Private Family Year',
    scenes: [
      { id: 1, mediaType: 'image', chapterId: 'winter', text: 'Secret family note' },
    ],
  };

  const manifestEnc = await encryptManifest(manifestObj, session);
  const parsedManifest = parseManifestEnvelope(manifestEnc);
  assert.equal(parsedManifest.iterations, MIN_PBKDF2_ITERATIONS);

  // Zero plaintext leakage in ciphertext
  const manifestAscii = Buffer.from(manifestEnc).toString('utf8');
  assert.equal(manifestAscii.includes('Secret family note'), false);
  assert.equal(manifestAscii.includes(PASSPHRASE), false);

  // Correct passphrase (with accidental whitespace) decrypts cleanly
  const { manifest, masterKey } = await decryptManifestBytes(manifestEnc, `  ${PASSPHRASE}  `);
  assert.deepEqual(manifest, manifestObj);
  assert.equal(masterKey.extractable, false, 'Master HKDF key must be non-extractable');

  // Wrong passphrase fails GCM auth tag cleanly with zero leakage
  await assert.rejects(
    () => decryptManifestBytes(manifestEnc, 'wrong-passphrase-2027'),
    (err) => {
      assert.ok(err instanceof DecryptionError);
      assert.equal(err.code, 'AUTH_FAILED');
      assert.equal(err.message.includes(PASSPHRASE), false);
      assert.equal(err.message.includes('Secret family note'), false);
      return true;
    }
  );

  // Identical plaintext encrypted twice produces distinct salts, IVs, and ciphertexts
  const assetIdA = generateOpaqueAssetId();
  const assetIdB = generateOpaqueAssetId();
  const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const encA = await encryptAsset(payload, session, assetIdA);
  const encB = await encryptAsset(payload, session, assetIdB);
  const parsedA = parseAssetEnvelope(encA);
  const parsedB = parseAssetEnvelope(encB);

  assert.notDeepEqual(parsedA.assetSalt, parsedB.assetSalt);
  assert.notDeepEqual(parsedA.iv, parsedB.iv);
  assert.notDeepEqual(parsedA.ciphertext, parsedB.ciphertext);

  // Valid asset decrypts byte-for-byte
  const plainA = new Uint8Array(await decryptAssetBytes(encA, masterKey, assetIdA));
  assert.deepEqual(plainA, payload);

  // Asset-swapping attack (encA decrypted under assetIdB) fails GCM authentication
  await assert.rejects(
    () => decryptAssetBytes(encA, masterKey, assetIdB),
    (err) => err instanceof DecryptionError && err.code === 'AUTH_FAILED'
  );

  // Tampering header (AAD) or ciphertext fails GCM authentication
  const tamperedHeader = new Uint8Array(encA);
  tamperedHeader[10] ^= 0xff; // flip a bit inside assetSalt in header
  await assert.rejects(
    () => decryptAssetBytes(tamperedHeader, masterKey, assetIdA),
    (err) => err instanceof DecryptionError && err.code === 'AUTH_FAILED'
  );

  const tamperedCipher = new Uint8Array(encA);
  tamperedCipher[tamperedCipher.length - 1] ^= 0x01; // flip last bit of GCM auth tag
  await assert.rejects(
    () => decryptAssetBytes(tamperedCipher, masterKey, assetIdA),
    (err) => err instanceof DecryptionError && err.code === 'AUTH_FAILED'
  );
});

test('Rejects weak KDF iteration counts below 600,000', async () => {
  await assert.rejects(
    () => createEncryptionSession(PASSPHRASE, { iterations: 100_000 }),
    /600000/
  );

  const session = await createEncryptionSession(PASSPHRASE);
  const enc = await encryptManifest({ version: 1, scenes: [] }, session);
  const forged = new Uint8Array(enc);
  // Rewrite iterations uint32 BE at offset 12 to 1000
  new DataView(forged.buffer).setUint32(12, 1000, false);

  await assert.rejects(
    () => decryptManifestBytes(forged, PASSPHRASE),
    (err) => err instanceof DecryptionError && err.code === 'WEAK_KDF'
  );
});

test('MediaVault & EncryptedStoryDataSource manage ephemeral Blob URLs, deduplication, and full revocation', async () => {
  const session = await createEncryptionSession(PASSPHRASE);
  const photoId = generateOpaqueAssetId();
  const posterId = generateOpaqueAssetId();
  const photoPlain = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0xaa, 0xbb, 0xcc]);
  const posterPlain = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x11, 0x22, 0x33]);

  const files = new Map();
  files.set('/encrypted/story.enc', await encryptManifest({
    version: 1,
    year: 2027,
    title: 'Vault Test',
    scenes: [
      {
        id: 1,
        mediaType: 'video',
        chapterId: 'winter',
        chapterLabel: 'Chapter I',
        text: 'Clip',
        hasAudio: true,
        isFinale: false,
        assetId: photoId,
        mimeType: 'video/mp4',
        posterAssetId: posterId,
        posterMimeType: 'image/webp',
        width: 720,
        height: 1280,
        aspect: 0.5625,
      },
    ],
  }, session));
  files.set(`/encrypted/${photoId}.enc`, await encryptAsset(photoPlain, session, photoId));
  files.set(`/encrypted/${posterId}.enc`, await encryptAsset(posterPlain, session, posterId));

  let fetchCount = 0;
  const mockFetch = async (url, init) => {
    fetchCount++;
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.referrerPolicy, 'no-referrer');
    const bytes = files.get(url);
    if (!bytes) {
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    }
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
    };
  };

  const urlApi = createTrackedUrlApi();
  const ds = createEncryptedDataSource({
    basePath: '/encrypted',
    fetchImpl: mockFetch,
    urlApi,
    registerUnloadHooks: false,
  });

  // Never caches session in localStorage/sessionStorage
  assert.equal(ds.hasCachedSession(), false);

  // Wrong passphrase keeps vault locked
  await assert.rejects(() => ds.unlock('not-the-right-passphrase'), DecryptionError);
  assert.equal(ds.vault.isUnlocked, false);

  // Unlock with correct passphrase
  const manifest = await ds.unlock(PASSPHRASE);
  assert.equal(ds.vault.isUnlocked, true);
  assert.equal(manifest.scenes.length, 1);

  const scene = manifest.scenes[0];
  const fetchesBeforeMedia = fetchCount;

  // Concurrent loadMediaUrl calls deduplicate to a single fetch + single Blob URL
  const [url1, url2] = await Promise.all([scene.loadMediaUrl(), scene.loadMediaUrl()]);
  assert.equal(url1, url2);
  assert.equal(fetchCount, fetchesBeforeMedia + 1);
  assert.equal(ds.vault.activeBlobCount, 1);

  // Verify decrypted Blob bytes
  const decryptedBlobBytes = new Uint8Array(await urlApi.live.get(url1).arrayBuffer());
  assert.deepEqual(decryptedBlobBytes, photoPlain);

  // Load poster as well
  const posterUrl = await scene.loadPosterUrl();
  assert.ok(posterUrl.startsWith('blob:'));
  assert.equal(ds.vault.activeBlobCount, 2);

  // Release scene revokes both video and poster Blob URLs
  scene.releaseMediaUrl();
  assert.equal(ds.vault.activeBlobCount, 0);
  assert.equal(urlApi.live.size, 0);
  assert.equal(urlApi.revoked.length, 2);

  // Re-load and verify dispose() revokes everything and locks vault
  const url3 = await scene.loadMediaUrl();
  assert.equal(urlApi.live.has(url3), true);
  ds.dispose();
  assert.equal(ds.vault.isUnlocked, false);
  assert.equal(ds.vault.activeBlobCount, 0);
  assert.equal(urlApi.live.size, 0);

  await assert.rejects(
    () => scene.loadMediaUrl(),
    (err) => err instanceof DecryptionError && err.code === 'LOCKED'
  );
});

test('MediaVault aborts in-flight fetch on release without leaking Blob URLs', async () => {
  const session = await createEncryptionSession(PASSPHRASE);
  const assetId = generateOpaqueAssetId();
  const storyEnc = await encryptManifest({ version: 1, scenes: [] }, session);
  const assetEnc = await encryptAsset(new Uint8Array([9, 8, 7, 6]), session, assetId);

  let releaseFetch;
  const mockFetch = async (url, init) => {
    if (url.endsWith('story.enc')) {
      return { ok: true, async arrayBuffer() { return storyEnc.slice().buffer; } };
    }
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      releaseFetch = () => resolve({ ok: true, async arrayBuffer() { return assetEnc.slice().buffer; } });
    });
  };

  const urlApi = createTrackedUrlApi();
  const vault = new MediaVault({
    basePath: '/encrypted',
    fetchImpl: mockFetch,
    urlApi,
    registerUnloadHooks: false,
  });

  await vault.unlock(PASSPHRASE);
  const loadPromise = vault.getAssetBlobUrl(assetId, 'image/webp');
  vault.releaseAsset(assetId);
  if (releaseFetch) releaseFetch();

  await assert.rejects(() => loadPromise);
  assert.equal(vault.activeBlobCount, 0);
  assert.equal(urlApi.live.size, 0);
  vault.dispose();
});

test('MediaVault caches story.enc on wrong-passphrase retry and clears cache on corrupted envelope', async () => {
  const session = await createEncryptionSession(PASSPHRASE);
  const validStory = await encryptManifest({ version: 1, scenes: [] }, session);
  const corruptedStory = new Uint8Array([0x00, 0x01, 0x02, 0x03]);

  let storyFetches = 0;
  let serveCorrupted = true;
  const mockFetch = async () => {
    storyFetches++;
    const payload = serveCorrupted ? corruptedStory : validStory;
    return {
      ok: true,
      status: 200,
      async arrayBuffer() {
        return payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
      },
    };
  };

  const vault = new MediaVault({
    basePath: '/encrypted',
    fetchImpl: mockFetch,
    urlApi: createTrackedUrlApi(),
    registerUnloadHooks: false,
  });

  // Corrupted response rejects and does NOT stay stuck in cache
  await assert.rejects(
    () => vault.unlock(PASSPHRASE),
    (err) => err instanceof DecryptionError && err.code === 'INVALID_ENVELOPE'
  );
  assert.equal(storyFetches, 1);

  // Next attempt fetches fresh story.enc; wrong passphrase keeps it cached in memory
  serveCorrupted = false;
  await assert.rejects(
    () => vault.unlock('wrong-passphrase'),
    (err) => err instanceof DecryptionError && err.code === 'AUTH_FAILED'
  );
  assert.equal(storyFetches, 2);

  // Retry with correct passphrase reuses cached story.enc (zero extra network round-trip)
  await vault.unlock(PASSPHRASE);
  assert.equal(storyFetches, 2);
  assert.equal(vault.isUnlocked, true);
  vault.dispose();
});

test('MediaVault reports streaming progress, gates low-priority idle waiters, and aborts only in-flight downloads', async () => {
  const session = await createEncryptionSession(PASSPHRASE);
  const doneId = generateOpaqueAssetId();
  const slowId = generateOpaqueAssetId();
  const storyEnc = await encryptManifest({ version: 1, scenes: [] }, session);
  const doneEnc = await encryptAsset(new Uint8Array([1, 2, 3, 4]), session, doneId);
  const slowEnc = await encryptAsset(new Uint8Array([5, 6, 7, 8, 9, 10]), session, slowId);

  const mockFetch = async (url, init) => {
    if (url.endsWith('story.enc')) {
      return { ok: true, status: 200, async arrayBuffer() { return storyEnc.slice().buffer; } };
    }
    if (url.includes(doneId)) {
      const chunks = [doneEnc.subarray(0, 30), doneEnc.subarray(30)];
      let idx = 0;
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(doneEnc.byteLength) : null) },
        body: {
          getReader() {
            return {
              async read() {
                if (idx >= chunks.length) return { done: true, value: undefined };
                return { done: false, value: chunks[idx++] };
              },
            };
          },
        },
      };
    }
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  };

  const urlApi = createTrackedUrlApi();
  const vault = new MediaVault({
    basePath: '/encrypted',
    fetchImpl: mockFetch,
    urlApi,
    registerUnloadHooks: false,
  });

  await vault.unlock(PASSPHRASE);

  const progressEvents = [];
  const doneUrl = await vault.getAssetBlobUrl(doneId, 'video/mp4', {
    priority: 'high',
    onProgress: (p) => progressEvents.push(p.phase),
  });
  assert.ok(progressEvents.includes('fetch'));
  assert.ok(progressEvents.includes('decrypt'));
  assert.equal(vault.hasActiveHighPriorityLoads, false);

  // abortInFlightAsset on an already-completed asset must NOT revoke its Blob URL
  vault.abortInFlightAsset(doneId);
  assert.equal(urlApi.live.has(doneUrl), true);

  // abortInFlightAsset on an in-flight download aborts it cleanly
  const slowPromise = vault.getAssetBlobUrl(slowId, 'video/mp4', { priority: 'low' });
  vault.abortInFlightAsset(slowId);
  await assert.rejects(() => slowPromise, (err) => err instanceof DecryptionError && err.code === 'ABORTED');
  assert.equal(urlApi.live.has(doneUrl), true);
  vault.dispose();
});

test('MediaVault downloads large videos in resumable 256KB HTTP 206 Range chunks and preserves partial chunks on abort', async () => {
  const session = await createEncryptionSession(PASSPHRASE);
  const videoId = generateOpaqueAssetId();
  // Create >600 KB synthetic video payload so it spans 3 x 256 KB Range chunks
  const plainVideo = new Uint8Array(620 * 1024);
  for (let i = 0; i < plainVideo.length; i++) plainVideo[i] = (i * 31) & 0xff;

  const storyEnc = await encryptManifest({ version: 1, scenes: [] }, session);
  const videoEnc = await encryptAsset(plainVideo, session, videoId);

  const requestedRanges = [];
  let abortAfterChunk0 = true;

  const mockFetch = async (url, init) => {
    if (url.endsWith('story.enc')) {
      return { ok: true, status: 200, async arrayBuffer() { return storyEnc.slice().buffer; } };
    }
    const rangeHeader = init?.headers?.Range || '';
    const m = rangeHeader.match(/^bytes=(\d+)-(\d+)$/);
    assert.ok(m, `Expected Range header, got "${rangeHeader}"`);
    const start = Number(m[1]);
    const end = Math.min(videoEnc.byteLength - 1, Number(m[2]));
    requestedRanges.push(`${start}-${end}`);

    if (abortAfterChunk0 && start > 0) {
      return new Promise((_res, rej) => {
        init.signal.addEventListener('abort', () => rej(new Error('aborted')));
      });
    }

    const slice = videoEnc.subarray(start, end + 1);
    return {
      ok: true,
      status: 206,
      headers: {
        get(k) {
          const kl = k.toLowerCase();
          if (kl === 'content-range') return `bytes ${start}-${end}/${videoEnc.byteLength}`;
          if (kl === 'content-length') return String(slice.byteLength);
          if (kl === 'etag') return '"v-etag-1"';
          return null;
        },
      },
      async arrayBuffer() {
        return slice.slice().buffer;
      },
    };
  };

  const urlApi = createTrackedUrlApi();
  const vault = new MediaVault({
    basePath: '/encrypted',
    fetchImpl: mockFetch,
    urlApi,
    registerUnloadHooks: false,
  });

  await vault.unlock(PASSPHRASE);

  // Start video download -> let chunk 0 finish -> abort mid-download on chunk 1
  const firstAttempt = vault.getAssetBlobUrl(videoId, 'video/mp4', { priority: 'low' });
  await new Promise((r) => setTimeout(r, 25));
  vault.abortInFlightAsset(videoId);
  await assert.rejects(() => firstAttempt, (err) => err instanceof DecryptionError && err.code === 'ABORTED');

  const countBeforeResume = requestedRanges.length;
  // Resume: chunk 0 (bytes 0-262143) must NOT be re-fetched!
  abortAfterChunk0 = false;
  const blobUrl = await vault.getAssetBlobUrl(videoId, 'video/mp4', { priority: 'low' });
  const resumedRanges = requestedRanges.slice(countBeforeResume);
  assert.equal(resumedRanges.some((r) => r.startsWith('0-')), false, `Chunk 0 should have been reused, got ${resumedRanges}`);

  const decrypted = new Uint8Array(await urlApi.live.get(blobUrl).arrayBuffer());
  assert.deepEqual(decrypted, plainVideo);
  vault.dispose();
});

test('encryptChunkedAsset + MediaVault.getStreamChunkBytes decrypts individual chunks and rejects chunk swapping', async () => {
  const session = await createEncryptionSession(PASSPHRASE);
  const videoId = generateOpaqueAssetId();
  const c0 = new Uint8Array([0, 0, 0, 1, 10, 20, 30]);
  const c1 = new Uint8Array([0, 0, 0, 2, 40, 50, 60, 70]);
  const c2 = new Uint8Array([0, 0, 0, 3, 80, 90]);

  const { buffer: encFile, chunks } = await encryptChunkedAsset([c0, c1, c2], session, videoId);
  assert.equal(chunks.length, 3);

  const storyEnc = await encryptManifest({ version: 1, scenes: [] }, session);
  const rangesRequested = [];
  const mockFetch = async (url, init) => {
    if (url.endsWith('story.enc')) {
      return { ok: true, status: 200, async arrayBuffer() { return storyEnc.slice().buffer; } };
    }
    const m = (init?.headers?.Range || '').match(/^bytes=(\d+)-(\d+)$/);
    assert.ok(m);
    const start = Number(m[1]);
    const end = Number(m[2]);
    rangesRequested.push([start, end]);
    const slice = encFile.subarray(start, end + 1);
    return {
      ok: true,
      status: 206,
      headers: { get: (k) => (k.toLowerCase() === 'content-range' ? `bytes ${start}-${end}/${encFile.byteLength}` : null) },
      async arrayBuffer() { return slice.slice().buffer; },
    };
  };

  const urlApi = createTrackedUrlApi();
  const vault = new MediaVault({
    basePath: '/encrypted',
    fetchImpl: mockFetch,
    urlApi,
    registerUnloadHooks: false,
  });
  await vault.unlock(PASSPHRASE);

  // Decrypt ONLY chunk 0 (single small Range request, never downloads chunks 1 & 2!)
  const dec0 = await vault.getStreamChunkBytes(videoId, 0, chunks[0]);
  assert.deepEqual(dec0, c0);
  assert.equal(vault.hasCachedStreamChunk(videoId, 0), true);
  assert.equal(vault.hasCachedStreamChunk(videoId, 1), false);
  assert.equal(rangesRequested.length, 1);

  // Chunk-swapping attack (passing chunk 1 bytes under chunkIndex 2) MUST fail GCM AAD authentication!
  await assert.rejects(
    () => vault.getStreamChunkBytes(videoId, 2, chunks[1]),
    (err) => err instanceof DecryptionError && err.code === 'AUTH_FAILED'
  );

  // Whole-Blob fallback assembles all 3 chunks cleanly (reusing cached chunk 0!)
  const blobUrl = await vault.getChunkedAssetBlobUrl(videoId, 'video/mp4', chunks);
  assert.equal(rangesRequested.length, 4); // 1 (c0) + 1 (failed swap) + 2 (c1, c2) -> c0 reused!
  const full = new Uint8Array(await urlApi.live.get(blobUrl).arrayBuffer());
  assert.deepEqual(full, new Uint8Array([...c0, ...c1, ...c2]));

  // Dispose zeroes & clears cached plaintext chunks
  vault.dispose();
  assert.equal(vault.hasCachedStreamChunk(videoId, 0), false);
  assert.equal(dec0.every((b) => b === 0), true, 'Plaintext stream chunk must be zeroed on dispose');
});

test('MediaVault global scheduler caps photo concurrency at 2, prioritizes stream chunks with no-store, and handles queued aborts', async () => {
  const session = await createEncryptionSession(PASSPHRASE);
  const storyEnc = await encryptManifest({ version: 1, scenes: [] }, session);
  const photoIds = Array.from({ length: 5 }, () => generateOpaqueAssetId());
  const videoId = generateOpaqueAssetId();

  const files = new Map();
  files.set('/encrypted/story.enc', storyEnc);
  for (let i = 0; i < photoIds.length; i++) {
    files.set(`/encrypted/${photoIds[i]}.enc`, await encryptAsset(new Uint8Array([i, 1, 2, 3]), session, photoIds[i]));
  }
  const { buffer: vidFile, chunks: vidChunks } = await encryptChunkedAsset(
    [new Uint8Array([10, 11, 12]), new Uint8Array([20, 21, 22])],
    session,
    videoId
  );
  files.set(`/encrypted/${videoId}.enc`, vidFile);

  let inFlightNow = 0;
  let maxConcurrentPhotos = 0;
  const startedOrder = [];
  const pendingResolvers = [];

  const mockFetch = async (url, init) => {
    if (url.endsWith('story.enc')) {
      return { ok: true, status: 200, async arrayBuffer() { return storyEnc.slice().buffer; } };
    }
    inFlightNow++;
    if (!url.includes(videoId)) {
      maxConcurrentPhotos = Math.max(maxConcurrentPhotos, inFlightNow);
    } else {
      assert.equal(init.cache, 'no-store', 'Stream Range fetches must bypass Chromium disk cache lock');
    }
    startedOrder.push(url);

    return new Promise((resolve, reject) => {
      const finish = () => {
        inFlightNow--;
        const bytes = files.get(url);
        if (init?.headers?.Range) {
          const m = init.headers.Range.match(/^bytes=(\d+)-(\d+)$/);
          const slice = bytes.subarray(Number(m[1]), Number(m[2]) + 1);
          resolve({
            ok: true,
            status: 206,
            headers: { get: (k) => (k.toLowerCase() === 'content-range' ? `bytes ${m[1]}-${m[2]}/${bytes.byteLength}` : null) },
            async arrayBuffer() { return slice.slice().buffer; },
          });
        } else {
          resolve({
            ok: true,
            status: 200,
            async arrayBuffer() { return bytes.slice().buffer; },
          });
        }
      };
      init.signal.addEventListener('abort', () => {
        inFlightNow--;
        reject(new Error('aborted'));
      }, { once: true });
      pendingResolvers.push(finish);
    });
  };

  const vault = new MediaVault({
    basePath: '/encrypted',
    fetchImpl: mockFetch,
    urlApi: createTrackedUrlApi(),
    registerUnloadHooks: false,
  });
  await vault.unlock(PASSPHRASE);

  // Fire 5 high-priority photo loads simultaneously (simulating a 2D Calm mount)
  const pLoads = photoIds.map((id) => vault.getAssetBlobUrl(id, 'image/webp', { priority: 'high' }));
  await new Promise((r) => setTimeout(r, 10));

  // Strictly capped at 2 concurrent fetches on the wire (never a 5- or 11-request storm!)
  assert.equal(pendingResolvers.length, 2);
  assert.equal(maxConcurrentPhotos, 2);

  // Queue an active video stream chunk AND abort photo #4 while it is queued
  const streamPromise = vault.getStreamChunkBytes(videoId, 0, vidChunks[0], { priority: 'stream' });
  vault.abortInFlightAsset(photoIds[4]);
  await assert.rejects(() => pLoads[4], (err) => err instanceof DecryptionError && err.code === 'ABORTED');

  // Complete the first in-flight photo -> the queued 'stream' chunk MUST preempt photos #2 & #3!
  pendingResolvers.shift()();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(startedOrder[2], `/encrypted/${videoId}.enc`, 'Stream chunk must preempt queued photos');

  // Drain all remaining resolvers
  while (pendingResolvers.length > 0) {
    pendingResolvers.shift()();
    await new Promise((r) => setTimeout(r, 10));
  }

  const decChunk = await streamPromise;
  assert.deepEqual(decChunk, new Uint8Array([10, 11, 12]));
  await Promise.all(pLoads.slice(0, 4));
  vault.dispose();
});

