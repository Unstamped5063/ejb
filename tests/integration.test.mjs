import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { mapUnlockError } from '../src/ui/UnlockGate.js';
import { createFallbackView } from '../src/ui/FallbackView.js';
import { createNativeVideoPreload } from '../src/ui/nativeVideoPreload.js';
import { DecryptionError } from '../src/crypto/envelope.js';
import { createEncryptedDataSource } from '../src/data/encryptedAdapter.js';
import {
  createEncryptionSession,
  encryptAsset,
  encryptManifest,
  generateOpaqueAssetId,
} from '../scripts/pipeline/cryptoNode.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = process.cwd();

async function walkDir(dir) {
  const out = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await walkDir(full)));
    } else {
      out.push(full);
    }
  }
  return out;
}

test('UnlockGate mapUnlockError returns friendly zero-leakage messages for all error codes', () => {
  const authMsg = mapUnlockError(new DecryptionError('internal secret detail', 'AUTH_FAILED'));
  assert.match(authMsg, /passphrase did not unlock/i);
  assert.equal(authMsg.includes('internal secret detail'), false);

  assert.match(mapUnlockError(new DecryptionError('', 'INVALID_PASSPHRASE')), /enter the family passphrase/i);
  assert.match(mapUnlockError(new DecryptionError('', 'CRYPTO_UNAVAILABLE')), /HTTPS/i);
  assert.match(mapUnlockError(new DecryptionError('', 'NOT_FOUND')), /not published yet/i);
  assert.match(mapUnlockError(new DecryptionError('', 'FETCH_FAILED')), /connection/i);

  const unknownMsg = mapUnlockError(new Error('raw stack secret'));
  assert.equal(unknownMsg.includes('raw stack secret'), false);
  assert.match(unknownMsg, /try again/i);
});

test('Progressive decryption: posters load independently of heavy videos, granular video revocation & pagehide cleanup', async () => {
  const passphrase = 'quiet-winter-slate-gallery-2027';
  const session = await createEncryptionSession(passphrase);

  const files = new Map();
  const manifestScenes = [];

  for (let i = 1; i <= 8; i++) {
    const isVideo = i === 3;
    const assetId = generateOpaqueAssetId();
    const posterAssetId = isVideo ? generateOpaqueAssetId() : null;

    files.set(
      `/encrypted/${assetId}.enc`,
      await encryptAsset(new Uint8Array([i, 1, 2, 3, 4]), session, assetId)
    );
    if (posterAssetId) {
      files.set(
        `/encrypted/${posterAssetId}.enc`,
        await encryptAsset(new Uint8Array([0x52, 0x49, 0x46, 0x46, i]), session, posterAssetId)
      );
    }

    manifestScenes.push({
      id: i,
      mediaType: isVideo ? 'video' : 'image',
      chapterId: 'winter',
      chapterLabel: `Scene ${i}`,
      text: `Caption ${i}`,
      hasAudio: isVideo,
      isFinale: i === 8,
      assetId,
      mimeType: isVideo ? 'video/mp4' : 'image/webp',
      posterAssetId,
      posterMimeType: posterAssetId ? 'image/webp' : null,
      width: 1080,
      height: 1440,
      aspect: 0.75,
    });
  }

  files.set(
    '/encrypted/story.enc',
    await encryptManifest({ version: 1, year: 2027, title: 'Progressive Test', scenes: manifestScenes }, session)
  );

  const fetchedUrls = [];
  const mockFetch = async (url) => {
    fetchedUrls.push(url);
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

  let seq = 0;
  const activeBlobs = new Set();
  const urlApi = {
    createObjectURL() {
      const id = `blob:https://emijie.buzz/p-${++seq}`;
      activeBlobs.add(id);
      return id;
    },
    revokeObjectURL(id) {
      activeBlobs.delete(id);
    },
  };

  // Capture pagehide listener registration cleanly
  const listeners = new Map();
  const origAdd = globalThis.addEventListener;
  const origRemove = globalThis.removeEventListener;
  globalThis.addEventListener = (type, fn) => {
    listeners.set(type, fn);
  };
  globalThis.removeEventListener = (type, fn) => {
    if (listeners.get(type) === fn) listeners.delete(type);
  };

  try {
    const ds = createEncryptedDataSource({
      basePath: '/encrypted',
      fetchImpl: mockFetch,
      urlApi,
      registerUnloadHooks: true,
    });

    const manifest = await ds.unlock(passphrase);
    // Unlocking fetches ONLY story.enc — zero eager media fetches!
    assert.deepEqual(fetchedUrls, ['/encrypted/story.enc']);

    // Load Scene 1 photo -> only 1 media blob fetched
    await manifest.scenes[0].loadMediaUrl();
    assert.equal(fetchedUrls.length, 2);
    assert.equal(activeBlobs.size, 1);

    // Load Scene 3 video poster ONLY -> heavy video .enc is NOT fetched yet
    const videoScene = manifest.scenes[2];
    const posterUrl = await videoScene.loadPosterUrl();
    assert.ok(posterUrl.startsWith('blob:'));
    assert.equal(fetchedUrls.length, 3);
    assert.equal(activeBlobs.size, 2);

    // Now decrypt the full video as user approaches Scene 3
    const videoUrl = await videoScene.loadMediaUrl();
    assert.ok(videoUrl.startsWith('blob:'));
    assert.equal(fetchedUrls.length, 4);
    assert.equal(activeBlobs.size, 3);

    // Granular releaseVideoUrl() revokes ONLY the heavy video, keeping tiny poster & Scene 1 alive
    videoScene.releaseVideoUrl();
    assert.equal(activeBlobs.has(videoUrl), false);
    assert.equal(activeBlobs.has(posterUrl), true);
    assert.equal(activeBlobs.size, 2);

    // Scenes 4..8 were never fetched
    assert.equal(fetchedUrls.length, 4);

    // Simulated pagehide event revokes ALL remaining Blob URLs and locks vault
    assert.ok(listeners.has('pagehide'), 'MediaVault must register pagehide cleanup');
    listeners.get('pagehide')();
    assert.equal(activeBlobs.size, 0);
    assert.equal(ds.vault.activeBlobCount, 0);
    assert.equal(ds.vault.isUnlocked, false);
    assert.equal(listeners.has('pagehide'), false, 'Unload listeners removed cleanly on dispose');
  } finally {
    globalThis.addEventListener = origAdd;
    globalThis.removeEventListener = origRemove;
  }
});

test('Native preloading waits for continuous video data, skips distant clips and follows jumps', () => {
  const entries = [2, 3, 14].map((index) => {
    const scene = { id: index + 1, mediaUrl: `/clip-${index}.mp4` };
    const video = Object.assign(new EventTarget(), {
      dataset: {},
      hasAttribute(name) { return Boolean(this[name]); },
      readyState: 4,
      networkState: 2,
      NETWORK_IDLE: 1,
      duration: 14,
      buffered: { length: 2, start: (n) => n ? 12 : 0, end: (n) => n ? 14 : 2 },
    });
    return { index, scene, video };
  });
  const [first, next, distant] = entries;
  const preload = createNativeVideoPreload(entries);
  assert.ok(entries.every(({ video }) => !video.src));
  preload.focus(0);
  assert.equal(first.video.src, first.scene.mediaUrl);
  first.video.dispatchEvent(new Event('canplaythrough'));
  assert.equal(preload.canAutoplay(first.video), false);
  first.video.buffered = { length: 1, start: () => 0, end: () => 4 };
  first.video.dispatchEvent(new Event('progress'));
  assert.equal(preload.canAutoplay(first.video), true);
  assert.ok(!next.video.src, 'A predicted or discontinuous buffer must not start another clip');
  first.video.buffered = { length: 1, start: () => 0, end: () => 14 };
  first.video.dispatchEvent(new Event('progress'));
  assert.equal(next.video.src, next.scene.mediaUrl);
  assert.ok(!distant.video.src);
  preload.focus(distant.index);
  assert.equal(distant.video.src, distant.scene.mediaUrl, 'A jumped-to clip must not wait behind an offscreen one');
  distant.video.dispatchEvent(new Event('suspend'));
  assert.equal(preload.canAutoplay(distant.video), true, 'A mobile preload cap must not deadlock playback');
  preload.destroy();
});

test('Calm keeps a buffered clip playing when focus arrives before the preload observer', async (t) => {
  const observers = {};
  const articles = [];
  let video;
  function createElement(tag) {
    const classes = new Set();
    const el = Object.assign(new EventTarget(), {
      dataset: {}, style: { setProperty() {} },
      classList: {
        add(name) { classes.add(name); },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
        toggle(name, on) { if (on) classes.add(name); else classes.delete(name); },
      },
      appendChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
      hasAttribute(name) { return Boolean(this[name]); },
      querySelector() { return new EventTarget(); },
    });
    if (tag === 'article') articles.push(el);
    if (tag === 'video') {
      video = Object.assign(el, {
        paused: true, networkState: 1, NETWORK_IDLE: 1,
        async play() { this.paused = false; },
        pause() { this.paused = true; },
        load() {},
      });
    }
    return el;
  }

  globalThis.document = { createElement, body: createElement('body') };
  globalThis.window = Object.assign(new EventTarget(), { matchMedia: () => ({ matches: true }), scrollTo() {} });
  globalThis.IntersectionObserver = class {
    constructor(callback, { rootMargin }) {
      observers[rootMargin ? 'preload' : 'focus'] = callback;
    }
    observe() {}
    disconnect() {}
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.window;
    delete globalThis.IntersectionObserver;
  });

  const photo = { mediaType: 'image', isNativeMedia: true, async loadMediaUrl() { return '/photo.webp'; } };
  const clip = { mediaType: 'video', isNativeMedia: true, mediaUrl: '/clip.mp4', posterUrl: '/poster.webp' };
  const view = createFallbackView({ container: createElement('div'), scenes: [photo, photo, clip] });
  try {
    assert.equal(video.src, clip.mediaUrl);
    const target = articles[2];
    const visible = [{ target, isIntersecting: true, intersectionRatio: 1 }];
    observers.focus(visible);
    observers.preload(visible);
    await Promise.resolve();
    assert.equal(video.paused, false);
    observers.focus([{ target, isIntersecting: false, intersectionRatio: 0 }]);
    assert.equal(video.paused, true);
  } finally {
    view.destroy();
  }
});

test('Production build keeps story and media paths out of the bundle and preserves CSP, pi-backup/ & CNAME', async () => {
  await execFileAsync('npm', ['run', 'build'], { cwd: REPO_ROOT });

  const distDir = path.join(REPO_ROOT, 'dist');
  const distFiles = await walkDir(distDir);

  // Critical static assets preserved
  const relFiles = new Set(distFiles.map((f) => path.relative(distDir, f).split(path.sep).join('/')));
  assert.ok(relFiles.has('CNAME'));
  assert.ok(relFiles.has('robots.txt'));
  assert.ok(relFiles.has('index.html'));
  assert.ok(relFiles.has('pi-backup/index.html'));
  assert.ok(relFiles.has('pi-backup/privacy.html'));

  const robotsTxt = await fs.readFile(path.join(distDir, 'robots.txt'), 'utf8');
  assert.match(robotsTxt, /Allow:\s*\/pi-backup\//i);
  assert.match(robotsTxt, /Disallow:\s*\/m\//i);

  const allowedOpaqueNativeMedia = /^m\/(compact\/)?(m-[0-9a-f]{24}\.(?:webp|avif|mp4))$/;
  for (const rel of relFiles) {
    if (rel.startsWith('pi-backup/')) continue;
    assert.equal(rel.endsWith('.map'), false, `Source map leaked in dist/: ${rel}`);
    if (/\.(mp4|mov|jpe?g|png|webp|avif|heic)$/i.test(rel)) {
      const match = rel.match(allowedOpaqueNativeMedia);
      assert.ok(match, `Non-opaque or unallowed plaintext media in dist/: ${rel}`);
      const original = `m/${match[2]}`;
      const compact = `m/compact/${match[2]}`;
      assert.ok(relFiles.has(original) && relFiles.has(compact), 'Every native asset needs both renditions');
      if (rel === compact) {
        const small = await fs.stat(path.join(distDir, compact));
        const full = await fs.stat(path.join(distDir, original));
        assert.ok(small.size > 0 && small.size <= full.size);
      }
    }
  }

  // Zero third-party URLs, legacy references, private-assets paths, or web storage persistence in dist/
  const forbiddenStrings = [
    'lh3.googleusercontent.com',
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'story-data.js',
    'archive-2024',
    'private-assets',
    'localStorage',
    'sessionStorage',
    'winter_lantern_mockup',
    'diag-panel',
  ];

  // Dynamically check phrases from gitignored private-assets/story.json when present locally
  // without committing any real family text to the public test file.
  try {
    const privateStory = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'private-assets', 'story.json'), 'utf8')
    );
    if (privateStory.title) forbiddenStrings.push(privateStory.title);
    for (const scene of privateStory.scenes || []) {
      const sample = (scene.text || '').trim().slice(0, 32);
      if (sample.length >= 12) forbiddenStrings.push(sample);
    }
  } catch {
    // private-assets/ is absent in CI; static checks above still apply
  }

  for (const fullPath of distFiles) {
    const rel = path.relative(distDir, fullPath);
    if (rel.startsWith(`pi-backup${path.sep}`)) continue;
    if (!/\.(js|html|css)$/i.test(rel)) continue;

    const text = await fs.readFile(fullPath, 'utf8');
    assert.equal(
      /\/m\/(?:compact\/)?m-[0-9a-f]{24}\.(webp|avif|mp4)/i.test(text),
      false,
      `Opaque media URL leaked into plaintext bundle dist/${rel}`
    );
    for (const needle of forbiddenStrings) {
      assert.equal(
        text.includes(needle),
        false,
        `Forbidden plaintext/storage token "${needle}" found in dist/${rel}`
      );
    }
  }

  // Verify strict CSP & privacy meta tags in dist/index.html
  const html = await fs.readFile(path.join(distDir, 'index.html'), 'utf8');
  assert.doesNotMatch(
    html,
    /(?:src|href)="[^"]*\/(?:three|JourneyEngine)-[^"]+\.js"/,
    'The default Calm page must not load or preload the optional 3D renderer'
  );
  assert.match(html, /meta name="robots" content="noindex, nofollow/i);
  assert.match(html, /meta name="referrer" content="no-referrer"/i);
  assert.match(html, /meta http-equiv="Content-Security-Policy"/i);
  assert.match(html, /script-src 'self'/);
  assert.match(html, /img-src 'self' blob: data:/);
  assert.match(html, /media-src 'self' blob:/);
  assert.equal(html.includes('unsafe-inline'), false, 'Production CSP must not allow unsafe-inline');
  assert.equal(html.includes('unsafe-eval'), false, 'Production CSP must not allow unsafe-eval');
});

test('Vite dev server binds localhost, blocks private-assets/ (including /@fs/ and encoded paths), and confines /pi-backup', async () => {
  const http = await import('node:http');
  const { createServer } = await import('vite');

  const rawGet = (port, rawPath) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });

  const server = await createServer({
    root: REPO_ROOT,
    configFile: path.join(REPO_ROOT, 'vite.config.js'),
    logLevel: 'silent',
    server: { port: 0 },
  });

  try {
    assert.equal(server.config.server.host, '127.0.0.1');
    await server.listen();
    const { port } = server.httpServer.address();

    // private-assets must never be served via direct, URL-encoded, or /@fs/ routes
    const blockedPaths = [
      '/private-assets/story.json',
      '/%70rivate-assets/story.json',
      `/@fs${path.join(REPO_ROOT, 'private-assets', 'story.json')}`,
    ];
    for (const p of blockedPaths) {
      const status = await rawGet(port, p);
      assert.equal(status, 404, `Expected 404 for ${p}, got ${status}`);
    }

    // pi-backup allowlisted pages serve cleanly, while non-allowlisted or traversal paths return 404
    assert.equal(await rawGet(port, '/pi-backup/'), 200);
    assert.equal(await rawGet(port, '/pi-backup/privacy.html'), 200);
    assert.equal(await rawGet(port, '/pi-backup/%2e%2e/package.json'), 404);
    assert.equal(await rawGet(port, '/pi-backup/../pi-backup-sibling/secret.txt'), 404);
  } finally {
    await server.close();
  }
});
