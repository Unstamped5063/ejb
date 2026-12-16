import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import sharp from 'sharp';

import { optimizeImageBuffer } from '../scripts/pipeline/optimizeImage.mjs';
import { optimizeVideoFile, probeVideo } from '../scripts/pipeline/optimizeVideo.mjs';
import { loadAndValidateStory } from '../scripts/pipeline/storySchema.mjs';
import {
  assertInputDirGitSafe,
  runEncryptPipeline,
} from '../scripts/encrypt-card.mjs';
import { createEncryptedDataSource } from '../src/data/encryptedAdapter.js';
import { DecryptionError } from '../src/crypto/envelope.js';

const execFileAsync = promisify(execFile);

async function createSyntheticHdrHevcVideo(outPath) {
  // Synthesize a 1.5s 10-bit HLG HDR HEVC clip tagged with synthetic GPS/device metadata
  // and 90° Display Matrix rotation so auto-rotation, HDR->SDR tonemapping, and metadata
  // stripping are all exercised without committing any real family video.
  const rawPath = `${outPath}.raw.mp4`;
  try {
    await execFileAsync(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30:duration=1.5',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.5',
      '-c:v', 'libx265',
      '-preset', 'ultrafast',
      '-pix_fmt', 'yuv420p10le',
      '-x265-params', 'log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc',
      '-color_primaries', 'bt2020',
      '-color_trc', 'arib-std-b67',
      '-colorspace', 'bt2020nc',
      '-c:a', 'aac',
      '-b:a', '128k',
      rawPath,
    ], { maxBuffer: 16 * 1024 * 1024 });

    await execFileAsync(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-y',
      '-display_rotation', '90',
      '-i', rawPath,
      '-c', 'copy',
      '-movflags', 'use_metadata_tags',
      '-metadata', 'location=+12.3456-098.7654/',
      '-metadata', 'com.android.model=SyntheticPhone 99',
      '-metadata', 'creation_time=2026-01-01T12:00:00Z',
      outPath,
    ], { maxBuffer: 16 * 1024 * 1024 });
  } finally {
    await fs.rm(rawPath, { force: true });
  }
}

async function createSyntheticSdrVideo(outPath) {
  await execFileAsync(ffmpegPath, [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=1.0',
    '-f', 'lavfi', '-i', 'sine=frequency=520:sample_rate=48000:duration=1.0',
    '-c:v', 'libx264',
    '-preset', 'ultrafast',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '96k',
    '-movflags', 'use_metadata_tags',
    '-metadata', 'location=+11.1111-022.2222/',
    '-metadata', 'comment=SyntheticSecretNote',
    outPath,
  ], { maxBuffer: 16 * 1024 * 1024 });
}

async function createExifLadenPortraitJpeg() {
  // 2400x1600 landscape pixel buffer tagged with EXIF Orientation=6 (90° CW -> 1600x2400 portrait),
  // plus fake GPS, Camera Make/Model, and Artist tags.
  const width = 2400;
  const height = 1600;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      raw[idx] = (x * 255) / width;
      raw[idx + 1] = (y * 255) / height;
      raw[idx + 2] = ((x + y) * 127) / (width + height);
    }
  }

  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 92 })
    .withExif({
      IFD0: {
        Make: 'SecretPhoneCorp',
        Model: 'SecretPhone 99 Pro',
        Artist: 'PrivateFamilyMember',
      },
      IFD3: {
        GPSLatitudeRef: 'N',
        GPSLatitude: '37/1 46/1 29/1',
        GPSLongitudeRef: 'W',
        GPSLongitude: '122/1 25/1 10/1',
      },
    })
    .withMetadata({ orientation: 6 })
    .toBuffer();
}

function findMp4AtomOffset(buffer, fourcc) {
  const target = Buffer.from(fourcc, 'ascii');
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    let size = buffer.readUInt32BE(offset);
    if (size === 1 && offset + 16 <= buffer.length) {
      size = Number(buffer.readBigUInt64BE(offset + 8));
    }
    if (size < 8) break;
    if (buffer.subarray(offset + 4, offset + 8).equals(target)) {
      return offset;
    }
    offset += size;
  }
  return -1;
}

test('Image optimizer auto-rotates, compresses to compact WebP, and strips ALL EXIF/GPS metadata', async () => {
  const exifJpeg = await createExifLadenPortraitJpeg();

  // Confirm raw fixture genuinely contains EXIF & secret strings before optimization
  const rawMeta = await sharp(exifJpeg).metadata();
  assert.ok(rawMeta.exif && rawMeta.exif.byteLength > 0, 'Fixture should contain EXIF');
  assert.equal(rawMeta.orientation, 6);
  assert.equal(exifJpeg.includes(Buffer.from('SecretPhoneCorp')), true);

  const result = await optimizeImageBuffer(exifJpeg, {
    maxDimension: 1920,
    targetMaxBytes: 300 * 1024,
  });

  assert.equal(result.mimeType, 'image/webp');
  assert.ok(result.buffer.subarray(0, 4).toString('ascii') === 'RIFF');
  assert.ok(result.buffer.subarray(8, 12).toString('ascii') === 'WEBP');

  // EXIF Orientation=6 (90° CW) must be baked into portrait pixels (height > width, max 1920)
  assert.equal(result.height, 1920);
  assert.equal(result.width, 1280);
  assert.ok(result.optimizedBytes <= 300 * 1024, `Expected <=300KB, got ${result.optimizedBytes}`);

  // Zero EXIF / GPS / XMP / IPTC / ICC metadata in output
  const outMeta = await sharp(result.buffer).metadata();
  assert.equal(outMeta.exif, undefined);
  assert.equal(outMeta.xmp, undefined);
  assert.equal(outMeta.iptc, undefined);
  assert.equal(outMeta.icc, undefined);
  assert.equal(result.buffer.includes(Buffer.from('SecretPhoneCorp')), false);
  assert.equal(result.buffer.includes(Buffer.from('PrivateFamilyMember')), false);
  assert.equal(result.buffer.includes(Buffer.from('Exif')), false);
});

test('Video optimizer transcodes synthetic 10-bit HLG HDR HEVC to 8-bit SDR H.264 +faststart with GPS stripped', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ejb-verify-vid-'));
  try {
    const inputPath = path.join(tmpDir, 'synthetic-hdr.mp4');
    await createSyntheticHdrHevcVideo(inputPath);

    const rawProbe = await probeVideo(inputPath);
    assert.equal(rawProbe.isHdr, true);
    assert.equal(rawProbe.codec, 'hevc');
    assert.equal(rawProbe.formatTags.location, '+12.3456-098.7654/');

    const result = await optimizeVideoFile(inputPath, {
      maxDimension: 1280,
      targetMaxBytes: 8 * 1024 * 1024,
    });

    assert.equal(result.mimeType, 'video/mp4');
    assert.equal(result.wasHdr, true);
    assert.equal(result.sourceCodec, 'hevc');
    assert.equal(result.hasAudioStream, true);

    // Auto-rotated portrait (720x1280), well below 8 MB target
    assert.ok(result.height > result.width, `Expected upright portrait, got ${result.width}x${result.height}`);
    assert.ok(result.height <= 1280);
    assert.ok(result.optimizedBytes <= 8 * 1024 * 1024, `Expected <=8MB, got ${result.optimizedBytes}`);

    // Verify +faststart: moov atom precedes mdat atom
    const moovOffset = findMp4AtomOffset(result.buffer, 'moov');
    const mdatOffset = findMp4AtomOffset(result.buffer, 'mdat');
    assert.ok(moovOffset > 0 && mdatOffset > 0, 'MP4 must contain moov and mdat atoms');
    assert.ok(moovOffset < mdatOffset, `Expected moov (${moovOffset}) before mdat (${mdatOffset}) for +faststart`);

    // Verify zero synthetic GPS coordinates or device identifiers survive in binary bytes
    assert.equal(result.buffer.includes(Buffer.from('12.3456')), false);
    assert.equal(result.buffer.includes(Buffer.from('098.7654')), false);
    assert.equal(result.buffer.includes(Buffer.from('SyntheticPhone')), false);

    // Verify transcoded stream properties via ffprobe
    const outMp4 = path.join(tmpDir, 'out.mp4');
    await fs.writeFile(outMp4, result.buffer);
    const outProbe = await probeVideo(outMp4);
    assert.equal(outProbe.codec, 'h264');
    assert.equal(outProbe.pixFmt, 'yuv420p');
    assert.equal(outProbe.colorTransfer, 'bt709');
    assert.equal(outProbe.colorPrimaries, 'bt709');
    assert.equal(outProbe.isHdr, false);
    assert.ok(outProbe.fps <= 30.5 && outProbe.rFps <= 30.5, `Expected <=30fps CFR, got avg=${outProbe.fps} r=${outProbe.rFps}`);
    assert.equal(outProbe.streamCount, 2, 'Only video + audio streams should remain');
    assert.equal(outProbe.formatTags.location, undefined);
    assert.equal(outProbe.formatTags['com.android.model'], undefined);

    // Verify clean WebP poster frame
    assert.ok(result.poster);
    assert.equal(result.poster.mimeType, 'image/webp');
    assert.ok(result.poster.bytes > 1000 && result.poster.bytes < 200 * 1024);
    const posterMeta = await sharp(result.poster.buffer).metadata();
    assert.equal(posterMeta.exif, undefined);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Video optimizer normalizes 120fps / high-rate VFR phone clips to strict <=30fps CFR H.264', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ejb-vfr-'));
  try {
    const vfrPath = path.join(tmpDir, 'high-rate.mp4');
    await execFileAsync(ffmpegPath, [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=120:duration=0.6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      vfrPath,
    ], { maxBuffer: 16 * 1024 * 1024 });

    const rawProbe = await probeVideo(vfrPath);
    assert.ok(rawProbe.rFps > 60, `Expected high-fps fixture, got ${rawProbe.rFps}`);

    const result = await optimizeVideoFile(vfrPath, { keepAudio: false, generatePoster: false });
    const outPath = path.join(tmpDir, 'out.mp4');
    await fs.writeFile(outPath, result.buffer);
    const outProbe = await probeVideo(outPath);
    assert.equal(outProbe.codec, 'h264');
    assert.ok(outProbe.fps <= 30.5 && outProbe.rFps <= 30.5, `Expected <=30fps CFR, got avg=${outProbe.fps} r=${outProbe.rFps}`);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('End-to-end CLI optimize+encrypt -> browser zero-knowledge decryptor round-trip on text, photo, and video', async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ejb-e2e-'));
  const inputDir = path.join(workDir, 'private-input');
  const mediaDir = path.join(inputDir, 'media');
  const outputDir = path.join(workDir, 'encrypted-out');

  const passphrase = 'cedar-winter-starlight-2027';
  const secretCaption = 'Synthetic winter cabin memory caption for e2e test!';

  try {
    await fs.mkdir(mediaDir, { recursive: true });

    // Stage synthetic EXIF-laden photo + synthetic metadata-tagged video
    const exifPhoto = await createExifLadenPortraitJpeg();
    await fs.writeFile(path.join(mediaDir, 'secret-photo-cabin.jpg'), exifPhoto);
    await createSyntheticSdrVideo(path.join(mediaDir, 'sample-clip.mp4'));

    await fs.writeFile(
      path.join(inputDir, 'story.json'),
      JSON.stringify({
        year: 2027,
        title: 'Our 2027 Keepsake',
        eyebrow: 'Family Keepsake',
        subtitle: 'Winter memories',
        scenes: [
          {
            id: 1,
            chapterId: 'winter',
            chapterLabel: 'Happy Holidays · 2027',
            media: 'media/secret-photo-cabin.jpg',
            text: secretCaption,
            objectPosition: { mobile: '50% 35%', desktop: '50% 50%' },
          },
          {
            id: 2,
            chapterId: 'finale',
            chapterLabel: 'Happy Holidays · 2027',
            media: 'media/sample-clip.mp4',
            text: '',
            hasAudio: true,
            isFinale: true,
          },
        ],
      }, null, 2),
      'utf8'
    );

    const silentLogger = { log() {}, warn() {} };
    const result = await runEncryptPipeline({
      inputDir,
      outputDir,
      mediaMode: 'encrypted',
      passphrase,
      allowUnignored: true,
      logger: silentLogger,
    });

    assert.equal(result.sceneCount, 2);
    assert.equal(result.fileCount, 4); // story.enc + photo + video + video poster
    assert.equal(result.budget.ok, true);
    assert.ok(result.budget.pctOfGithubSiteLimit < 2, 'Should be tiny vs GitHub Pages 1 GiB limit');

    // Verify ZERO plaintext leakage across ALL output filenames & file contents
    const outFiles = await fs.readdir(outputDir);
    assert.ok(outFiles.includes('story.enc'));
    for (const name of outFiles) {
      assert.equal(name.includes('cabin'), false);
      assert.equal(name.includes('sample-clip'), false);
      assert.ok(name === 'story.enc' || /^m-[0-9a-f]{24}\.enc$/.test(name), `Unexpected filename: ${name}`);

      const bytes = await fs.readFile(path.join(outputDir, name));
      assert.equal(bytes.includes(Buffer.from(secretCaption)), false);
      assert.equal(bytes.includes(Buffer.from('Our 2027 Keepsake')), false);
      assert.equal(bytes.includes(Buffer.from('SecretPhoneCorp')), false);
      assert.equal(bytes.includes(Buffer.from('SyntheticSecretNote')), false);
      assert.equal(bytes.includes(Buffer.from(passphrase)), false);
      assert.equal(bytes.includes(Buffer.from('secret-photo-cabin')), false);
    }

    // Feed encrypted output directly into the browser EncryptedStoryDataSource
    const localFetch = async (url) => {
      const fileName = path.basename(url);
      const filePath = path.join(outputDir, fileName);
      try {
        const data = await fs.readFile(filePath);
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
          },
        };
      } catch {
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      }
    };

    const blobs = new Map();
    let blobSeq = 0;
    const trackedUrlApi = {
      createObjectURL(blob) {
        const id = `blob:https://emijie.buzz/${++blobSeq}`;
        blobs.set(id, blob);
        return id;
      },
      revokeObjectURL(id) {
        blobs.delete(id);
      },
    };

    const dataSource = createEncryptedDataSource({
      basePath: '/encrypted',
      fetchImpl: localFetch,
      urlApi: trackedUrlApi,
      registerUnloadHooks: false,
    });

    // Wrong passphrase fails cleanly
    await assert.rejects(
      () => dataSource.unlock('completely-wrong-password'),
      (err) => err instanceof DecryptionError && err.code === 'AUTH_FAILED'
    );

    // Correct passphrase unlocks full manifest & decrypts photo, video, and poster
    const unlocked = await dataSource.unlock(passphrase);
    assert.equal(unlocked.title, 'Our 2027 Keepsake');
    assert.equal(unlocked.scenes.length, 2);

    const [photoScene, videoScene] = unlocked.scenes;
    assert.equal(photoScene.text, secretCaption);
    assert.deepEqual(photoScene.objectPosition, { mobile: '50% 35%', desktop: '50% 50%' });

    const photoBlobUrl = await photoScene.loadMediaUrl();
    const photoBlob = blobs.get(photoBlobUrl);
    assert.equal(photoBlob.type, 'image/webp');
    const photoBuf = Buffer.from(await photoBlob.arrayBuffer());
    assert.equal(photoBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(photoBuf.subarray(8, 12).toString('ascii'), 'WEBP');

    const videoBlobUrl = await videoScene.loadMediaUrl();
    const videoBlob = blobs.get(videoBlobUrl);
    assert.equal(videoBlob.type, 'video/mp4');
    const videoBuf = Buffer.from(await videoBlob.arrayBuffer());
    assert.equal(videoBuf.subarray(4, 8).toString('ascii'), 'ftyp');

    const posterBlobUrl = await videoScene.loadPosterUrl();
    const posterBlob = blobs.get(posterBlobUrl);
    assert.equal(posterBlob.type, 'image/webp');

    // Clean full revocation on dispose
    assert.equal(blobs.size, 3);
    dataSource.dispose();
    assert.equal(blobs.size, 0);
    assert.equal(dataSource.vault.activeBlobCount, 0);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test('End-to-end native mode: story text & opaque /m/ URLs stay AES-256-GCM encrypted while media is +faststart & EXIF-free', async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ejb-native-e2e-'));
  const inputDir = path.join(workDir, 'private-input');
  const mediaDir = path.join(inputDir, 'media');
  const outputDir = path.join(workDir, 'public', 'encrypted');
  const mediaOutputDir = path.join(workDir, 'public', 'm');

  const passphrase = 'winter-pine-native-2027';
  const secretCaption = 'Private native-mode holiday caption!';

  try {
    await fs.mkdir(mediaDir, { recursive: true });
    await fs.writeFile(path.join(mediaDir, 'secret-family-photo.jpg'), await createExifLadenPortraitJpeg());
    await createSyntheticSdrVideo(path.join(mediaDir, 'secret-holiday-clip.mp4'));

    await fs.writeFile(
      path.join(inputDir, 'story.json'),
      JSON.stringify({
        year: 2027,
        title: 'Private Native Keepsake',
        eyebrow: 'Family Keepsake',
        subtitle: 'Winter memories',
        scenes: [
          {
            id: 1,
            chapterId: 'winter',
            chapterLabel: 'Chapter I',
            media: 'media/secret-family-photo.jpg',
            text: secretCaption,
          },
          {
            id: 2,
            chapterId: 'finale',
            chapterLabel: 'Chapter II',
            media: 'media/secret-holiday-clip.mp4',
            text: '',
            hasAudio: true,
            isFinale: true,
          },
        ],
      }, null, 2),
      'utf8'
    );

    const result = await runEncryptPipeline({
      inputDir,
      outputDir,
      mediaOutputDir,
      mediaMode: 'native',
      passphrase,
      allowUnignored: true,
      logger: { log() {}, warn() {} },
    });

    assert.equal(result.mediaMode, 'native');
    assert.equal(result.sceneCount, 2);

    // encrypted/ contains ONLY story.enc, with zero plaintext captions or /m/ paths
    const encFiles = await fs.readdir(outputDir);
    assert.deepEqual(encFiles, ['story.enc']);
    const storyEncBytes = await fs.readFile(path.join(outputDir, 'story.enc'));
    assert.equal(storyEncBytes.includes(Buffer.from(secretCaption)), false);
    assert.equal(storyEncBytes.includes(Buffer.from('/m/m-')), false);
    assert.equal(storyEncBytes.includes(Buffer.from(passphrase)), false);

    // m/ contains ONLY opaque 128-bit random filenames, EXIF-free WebP & +faststart MP4
    const mFiles = await fs.readdir(mediaOutputDir);
    assert.equal(mFiles.length, 3); // photo.webp + video.mp4 + poster.webp
    for (const name of mFiles) {
      assert.match(name, /^m-[0-9a-f]{24}\.(webp|mp4)$/);
      assert.equal(name.includes('secret'), false);
      const data = await fs.readFile(path.join(mediaOutputDir, name));
      assert.equal(data.includes(Buffer.from('SecretPhoneCorp')), false);
      assert.equal(data.includes(Buffer.from('SyntheticSecretNote')), false);
      if (name.endsWith('.mp4')) {
        const moovOff = findMp4AtomOffset(data, 'moov');
        const mdatOff = findMp4AtomOffset(data, 'mdat');
        assert.ok(moovOff > 0 && mdatOff > 0 && moovOff < mdatOff, 'Native MP4 must have +faststart moov before mdat');
      }
    }

    // Unlock via browser adapter -> resolves native /m/ paths cleanly
    const ds = createEncryptedDataSource({
      basePath: '/encrypted',
      fetchImpl: async (url) => {
        if (url === '/encrypted/story.enc') {
          return { ok: true, status: 200, async arrayBuffer() { return storyEncBytes.slice().buffer; } };
        }
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      },
      registerUnloadHooks: false,
    });

    await assert.rejects(() => ds.unlock('wrong-passphrase'), DecryptionError);
    const unlocked = await ds.unlock(passphrase);
    assert.equal(unlocked.mediaMode, 'native');
    assert.equal(unlocked.scenes[0].isNativeMedia, true);
    assert.equal(unlocked.scenes[0].text, secretCaption);
    assert.match(await unlocked.scenes[0].loadMediaUrl(), /^\/m\/m-[0-9a-f]{24}\.webp$/);
    assert.match(await unlocked.scenes[1].loadMediaUrl(), /^\/m\/m-[0-9a-f]{24}\.mp4$/);
    assert.match(await unlocked.scenes[1].loadPosterUrl(), /^\/m\/m-[0-9a-f]{24}\.webp$/);
    const compact = await ds.unlock(passphrase, { compactMedia: true });
    for (const [i, scene] of compact.scenes.entries()) {
      assert.equal(await scene.loadMediaUrl(), `/m/compact/${path.basename(unlocked.scenes[i].mediaUrl)}`);
      assert.equal(scene.text, unlocked.scenes[i].text);
    }
    assert.equal(await compact.scenes[1].loadPosterUrl(), `/m/compact/${path.basename(unlocked.scenes[1].posterUrl)}`);
    ds.dispose();
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test('Git hygiene guards: private-assets/ is gitignored, tracked dirs & external URLs & --passphrase CLI flag are rejected', async () => {
  // private-assets/ MUST pass gitignore check
  await assert.doesNotReject(() => assertInputDirGitSafe('private-assets'));

  // Tracked repository directory MUST be rejected
  await assert.rejects(() => assertInputDirGitSafe('src'), /git-tracked|NOT in \.gitignore/);

  // External third-party URLs (e.g. Google Photos) MUST be rejected in story.json
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ejb-schema-'));
  try {
    await fs.writeFile(
      path.join(tmpDir, 'story.json'),
      JSON.stringify({
        scenes: [
          {
            id: 1,
            chapterId: 'winter',
            media: 'https://lh3.googleusercontent.com/example.jpg',
          },
        ],
      }),
      'utf8'
    );
    await assert.rejects(() => loadAndValidateStory(tmpDir), /Third-party URLs are forbidden/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // CLI rejects --passphrase flag to prevent shell history leakage
  await assert.rejects(
    () => execFileAsync(process.execPath, ['scripts/encrypt-card.mjs', '--passphrase', 'secret']),
    /shell history/
  );
});
