import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import sharp from 'sharp';

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_DIMENSION = 720;
const DEFAULT_TARGET_MAX_BYTES = 1.6 * 1024 * 1024; // ~1.6 MB ceiling for crisp, instant mobile streaming
const DEFAULT_VIDEO_MAXRATE_K = 520;
const DEFAULT_VIDEO_BUFSIZE_K = 1040;
const DEFAULT_POSTER_MAX_DIM = 960;

const HDR_TRANSFERS = new Set(['arib-std-b67', 'smpte2084', 'smpte428']);

function getBinaries() {
  if (!ffmpegPath) {
    throw new Error('ffmpeg-static binary not found for this platform.');
  }
  const ffprobePath = ffprobeStatic?.path;
  if (!ffprobePath) {
    throw new Error('ffprobe-static binary not found for this platform.');
  }
  return { ffmpegPath, ffprobePath };
}

function parseFrameRate(rateStr) {
  if (!rateStr || rateStr === '0/0') return 0;
  const parts = String(rateStr).split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? num / den : 0;
  }
  return Number(rateStr) || 0;
}

export async function probeVideo(filePath) {
  const { ffprobePath } = getBinaries();
  const { stdout } = await execFileAsync(
    ffprobePath,
    [
      '-v', 'error',
      '-show_format',
      '-show_streams',
      '-print_format', 'json',
      filePath,
    ],
    { maxBuffer: 8 * 1024 * 1024 }
  );

  const info = JSON.parse(stdout);
  const streams = info.streams || [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  if (!videoStream) {
    throw new Error(`No video stream found in ${filePath}`);
  }

  const colorTransfer = (videoStream.color_transfer || '').toLowerCase();
  const colorPrimaries = (videoStream.color_primaries || '').toLowerCase();
  const colorSpace = (videoStream.color_space || '').toLowerCase();
  const pixFmt = (videoStream.pix_fmt || '').toLowerCase();
  const isHdr =
    HDR_TRANSFERS.has(colorTransfer) ||
    colorPrimaries === 'bt2020' ||
    colorSpace.startsWith('bt2020');

  const duration = Number(info.format?.duration || videoStream.duration || 0);
  const avgFps = parseFrameRate(videoStream.avg_frame_rate);
  const rFps = parseFrameRate(videoStream.r_frame_rate);
  const fps = avgFps || rFps;

  return {
    codec: videoStream.codec_name,
    pixFmt,
    width: Number(videoStream.width),
    height: Number(videoStream.height),
    colorTransfer,
    colorPrimaries,
    colorSpace,
    isHdr,
    fps,
    avgFps,
    rFps,
    duration,
    hasAudio: Boolean(audioStream),
    streamCount: streams.length,
    formatTags: info.format?.tags || {},
    videoTags: videoStream.tags || {},
    audioTags: audioStream?.tags || {},
    sideData: videoStream.side_data_list || [],
  };
}

function buildVideoFilter(probe, maxDimension) {
  // Always produce even dimensions (required by yuv420p H.264) while capping the longer edge.
  const scaleFilter = `scale=w='if(gte(iw,ih),min(iw,${maxDimension}),-2)':h='if(gte(iw,ih),-2,min(ih,${maxDimension}))':flags=lanczos`;

  if (probe.isHdr) {
    // Explicit HDR-to-SDR Hable tone-mapping into standard 8-bit Rec.709 TV range.
    const zscaleInParts = [];
    if (probe.colorTransfer && HDR_TRANSFERS.has(probe.colorTransfer)) {
      zscaleInParts.push(`tin=${probe.colorTransfer}`);
    }
    if (probe.colorPrimaries === 'bt2020') {
      zscaleInParts.push('pin=bt2020');
    }
    if (probe.colorSpace && probe.colorSpace.startsWith('bt2020')) {
      zscaleInParts.push(`min=${probe.colorSpace}`);
    }
    const linearPrefix = zscaleInParts.length > 0 ? `${zscaleInParts.join(':')}:` : '';

    return [
      scaleFilter,
      `zscale=${linearPrefix}t=linear:npl=100`,
      'format=gbrpf32le',
      'zscale=p=bt709',
      'tonemap=tonemap=hable:desat=0',
      'zscale=t=bt709:m=bt709:r=tv',
      'format=yuv420p',
    ].join(',');
  }

  return `${scaleFilter},format=yuv420p`;
}

async function transcodeOnce(
  inputPath,
  outputPath,
  probe,
  {
    crf,
    preset = 'slow',
    maxDimension,
    keepAudio,
    fragmented = false,
    compact = false,
    maxrateK = DEFAULT_VIDEO_MAXRATE_K,
    bufsizeK = DEFAULT_VIDEO_BUFSIZE_K,
  }
) {
  const { ffmpegPath } = getBinaries();
  const vf = buildVideoFilter(probe, maxDimension);

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-y',
    '-i', inputPath,
    '-map', '0:v:0',
  ];

  if (keepAudio && probe.hasAudio) {
    args.push('-map', '0:a:0');
  } else {
    args.push('-an');
  }

  // Normalize all phone VFR clips (including Pixel/iPhone 120Hz r_frame_rate VFR)
  // to strict <=30 fps CFR so mobile hardware H.264 decoders never choke or bloat size.
  const targetFps = (probe.avgFps > 30.5 || probe.rFps > 30.5 || probe.avgFps <= 0)
    ? 30
    : Math.min(30, Math.max(24, Math.round(probe.avgFps)));

  // Strip ALL container/stream metadata, chapters, timed metadata (e.g. Apple/Pixel GPS, mett streams),
  // and ffmpeg encoder tags.
  // - Native mode (fragmented=false): standard progressive +faststart MP4 (moov before mdat)
  //   for optimal native browser <video> byte-range streaming, seeking, looping, and HTTP caching.
  // - Encrypted MSE mode (fragmented=true): 2-second keyframe-aligned fMP4 chunks.
  const gopFrames = targetFps * 2;
  const h264Level = maxDimension <= 1280 ? '3.1' : '4.0';
  const movflags = fragmented
    ? '+frag_keyframe+empty_moov+default_base_moof'
    : '+faststart';

  args.push(
    '-map_metadata', '-1',
    '-map_chapters', '-1',
    '-fflags', '+bitexact',
    '-flags:v', '+bitexact',
    '-flags:a', '+bitexact',
    '-vf', vf,
    '-fps_mode', 'cfr',
    '-r', String(targetFps),
    '-g', String(gopFrames),
    '-keyint_min', String(gopFrames),
    '-sc_threshold', '0',
    '-c:v', 'libx264',
    '-preset', preset,
    '-crf', String(crf),
    '-maxrate', `${maxrateK}k`,
    '-bufsize', `${bufsizeK}k`,
    '-profile:v', 'main',
    '-level:v', h264Level,
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-max_muxing_queue_size', '1024',
    '-movflags', movflags
  );

  if (keepAudio && probe.hasAudio) {
    args.push(
      '-c:a', 'aac', '-b:a', compact ? '32k' : '80k',
      '-ac', compact ? '1' : '2', '-ar', compact ? '32000' : '48000'
    );
  }

  args.push(outputPath);

  await execFileAsync(ffmpegPath, args, { maxBuffer: 16 * 1024 * 1024 });
}

/**
 * Splits a fragmented MP4 (fMP4) buffer into streamable chunks where:
 *  - chunk[0] = ftyp + moov (init) + first moof/mdat fragment (~200 KB: 1 HTTP Range -> instant playback!)
 *  - chunk[1..N] = subsequent 2-second moof/mdat fragments (~200 KB each)
 * Concatenating all chunks reproduces the exact original fMP4 buffer byte-for-byte.
 */
export function splitFmp4StreamChunks(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const boxes = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('ascii');
    if (size === 1 && off + 16 <= buf.length) {
      size = Number(buf.readBigUInt64BE(off + 8));
    }
    if (size < 8 || off + size > buf.length) break;
    boxes.push({ type, start: off, end: off + size });
    off += size;
  }

  const moofOffsets = boxes.filter((b) => b.type === 'moof').map((b) => b.start);
  if (moofOffsets.length === 0) {
    return [new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)];
  }

  // Merge init (0..moof[0]) with first fragment (moof[0]..moof[1]) so a single chunk starts playback
  const chunks = [];
  const firstEnd = moofOffsets.length > 1 ? moofOffsets[1] : buf.length;
  chunks.push(new Uint8Array(buf.buffer, buf.byteOffset, firstEnd));

  for (let i = 1; i < moofOffsets.length; i++) {
    const start = moofOffsets[i];
    const end = i + 1 < moofOffsets.length ? moofOffsets[i + 1] : buf.length;
    chunks.push(new Uint8Array(buf.buffer, buf.byteOffset + start, end - start));
  }

  return chunks;
}

async function extractPosterWebp(transcodedVideoPath, duration) {
  const { ffmpegPath } = getBinaries();
  const seekSec = duration > 0 ? Math.min(0.25, duration * 0.1) : 0;

  const { stdout } = await execFileAsync(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel', 'error',
      '-ss', seekSec.toFixed(3),
      '-i', transcodedVideoPath,
      '-frames:v', '1',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      'pipe:1',
    ],
    { encoding: 'buffer', maxBuffer: 20 * 1024 * 1024 }
  );

  const { data, info } = await sharp(stdout)
    .toColorspace('srgb')
    .resize({
      width: DEFAULT_POSTER_MAX_DIM,
      height: DEFAULT_POSTER_MAX_DIM,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .webp({ quality: 76, effort: 5 })
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: data,
    mimeType: 'image/webp',
    width: info.width,
    height: info.height,
    bytes: data.byteLength,
  };
}

const SENSITIVE_TAG_PATTERNS = [
  'location',
  'gps',
  'creation_time',
  'model',
  'manufacturer',
  'make',
  'author',
  'artist',
  'comment',
  'android',
  'apple',
  'quicktime',
];

function verifyStrippedVideoMetadata(outProbe) {
  const allTagKeys = [
    ...Object.keys(outProbe.formatTags || {}),
    ...Object.keys(outProbe.videoTags || {}),
    ...Object.keys(outProbe.audioTags || {}),
  ].map((k) => k.toLowerCase());

  for (const key of allTagKeys) {
    if (SENSITIVE_TAG_PATTERNS.some((pattern) => key.includes(pattern))) {
      throw new Error(`Video metadata stripping verification failed: tag "${key}" survived transcode.`);
    }
  }
}

/**
 * Transcodes any raw phone video (including 10-bit HLG/PQ HDR HEVC hvc1 and
 * rotated QuickTime clips) into a universal, metadata-free 8-bit SDR H.264 MP4
 * with +faststart and a compact WebP poster frame.
 */
export async function optimizeVideoFile(filePath, {
  maxDimension = DEFAULT_MAX_DIMENSION,
  targetMaxBytes = DEFAULT_TARGET_MAX_BYTES,
  keepAudio = true,
  generatePoster = true,
  fragmented = false,
  compact = false,
} = {}) {
  const rawStat = await fs.stat(filePath);
  const rawBytes = rawStat.size;
  const inputProbe = await probeVideo(filePath);

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ejb-video-'));
  try {
    const outPath = path.join(tempDir, 'out.mp4');
    // Leave room for the photos sharing a ~32 KiB/s connection with a playing clip.
    const attempts = compact ? [
      { crf: 26, preset: 'slow', maxDimension: Math.min(432, maxDimension), maxrateK: 128, bufsizeK: 192 },
    ] : [
      { crf: 27, preset: 'slow', maxDimension, maxrateK: DEFAULT_VIDEO_MAXRATE_K, bufsizeK: DEFAULT_VIDEO_BUFSIZE_K },
      { crf: 29, preset: 'slow', maxDimension, maxrateK: 420, bufsizeK: 840 },
      { crf: 31, preset: 'medium', maxDimension: Math.min(maxDimension, 640), maxrateK: 340, bufsizeK: 680 },
    ];

    let chosenAttempt = attempts[0];
    let outStat = null;

    for (const attempt of attempts) {
      chosenAttempt = attempt;
      await transcodeOnce(filePath, outPath, inputProbe, {
        ...attempt,
        keepAudio,
        fragmented,
        compact,
      });
      outStat = await fs.stat(outPath);
      if (outStat.size <= targetMaxBytes) {
        break;
      }
    }

    const outProbe = await probeVideo(outPath);
    if (outProbe.codec !== 'h264' || outProbe.pixFmt !== 'yuv420p') {
      throw new Error(
        `Transcode verification failed: expected h264/yuv420p, got ${outProbe.codec}/${outProbe.pixFmt}.`
      );
    }
    if (outProbe.fps > 30.5 || outProbe.rFps > 30.5) {
      throw new Error(
        `Transcode verification failed: expected <=30 fps CFR for mobile H.264 compatibility, got avg=${outProbe.fps}/r=${outProbe.rFps}.`
      );
    }
    verifyStrippedVideoMetadata(outProbe);

    const videoBuffer = await fs.readFile(outPath);
    const streamChunks = fragmented ? splitFmp4StreamChunks(videoBuffer) : null;
    const avcCodec = chosenAttempt.maxDimension <= 1280 ? 'avc1.4d401f' : 'avc1.4d4028';
    const mimeCodec = outProbe.hasAudio
      ? `video/mp4; codecs="${avcCodec}, mp4a.40.2"`
      : `video/mp4; codecs="${avcCodec}"`;
    const poster = generatePoster
      ? await extractPosterWebp(outPath, outProbe.duration)
      : null;

    return {
      buffer: videoBuffer,
      mimeType: 'video/mp4',
      mimeCodec,
      streamChunks,
      width: outProbe.width,
      height: outProbe.height,
      aspect: Number((outProbe.width / outProbe.height).toFixed(4)),
      duration: Number(outProbe.duration.toFixed(2)),
      hasAudioStream: outProbe.hasAudio,
      wasHdr: inputProbe.isHdr,
      sourceCodec: inputProbe.codec,
      crf: chosenAttempt.crf,
      rawBytes,
      optimizedBytes: videoBuffer.byteLength,
      poster,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}
