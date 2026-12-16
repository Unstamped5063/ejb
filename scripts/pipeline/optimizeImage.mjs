import fs from 'node:fs/promises';
import sharp from 'sharp';

const DEFAULT_MAX_DIMENSION = 1920;
const DEFAULT_TARGET_MAX_BYTES = 300 * 1024; // 300 KB sweet spot for mobile + GH Pages
const QUALITY_LADDER = [82, 76, 70, 64, 58];
const FALLBACK_DIMENSION = 1536;

/**
 * Optimizes a raw photo into a compact, metadata-free sRGB WebP (or AVIF):
 *  - Auto-rotates pixels from EXIF Orientation before stripping metadata
 *  - Converts Display P3 / CMYK / wide-gamut ICC profiles into universal sRGB
 *  - Strips ALL EXIF, GPS, XMP, IPTC, and ICC metadata (no .withMetadata())
 *  - Adaptively steps quality down so images land cleanly within ~100-300 KB
 */
export async function optimizeImageFile(filePath, {
  maxDimension = DEFAULT_MAX_DIMENSION,
  targetMaxBytes = DEFAULT_TARGET_MAX_BYTES,
  format = 'webp',
} = {}) {
  const rawBuffer = await fs.readFile(filePath);
  return optimizeImageBuffer(rawBuffer, { maxDimension, targetMaxBytes, format });
}

export async function optimizeImageBuffer(rawBuffer, {
  maxDimension = DEFAULT_MAX_DIMENSION,
  targetMaxBytes = DEFAULT_TARGET_MAX_BYTES,
  format = 'webp',
} = {}) {
  if (format !== 'webp' && format !== 'avif') {
    throw new Error(`Unsupported image target format: ${format}`);
  }

  const mimeType = format === 'avif' ? 'image/avif' : 'image/webp';
  const rawBytes = rawBuffer.byteLength;

  async function encodePass(dimension, quality) {
    // .rotate() with no arguments bakes EXIF orientation into pixel order.
    // Omitting .withMetadata() instructs sharp/libvips to strip ALL EXIF, GPS, XMP, IPTC, and ICC blocks.
    let pipeline = sharp(rawBuffer, { failOn: 'error' })
      .rotate()
      .toColorspace('srgb')
      .resize({
        width: dimension,
        height: dimension,
        fit: 'inside',
        withoutEnlargement: true,
      });

    if (format === 'avif') {
      pipeline = pipeline.avif({ quality: Math.max(40, quality - 18), effort: 5 });
    } else {
      pipeline = pipeline.webp({ quality, effort: 5, smartSubsample: true });
    }

    const { data, info } = await pipeline.toBuffer({ resolveWithObject: true });
    return { buffer: data, width: info.width, height: info.height, quality };
  }

  let best = null;
  for (const quality of QUALITY_LADDER) {
    const candidate = await encodePass(maxDimension, quality);
    best = candidate;
    if (candidate.buffer.byteLength <= targetMaxBytes) {
      break;
    }
  }

  // For extremely high-detail/noisy scenes still over target, step dimension down once
  if (best.buffer.byteLength > targetMaxBytes && maxDimension > FALLBACK_DIMENSION) {
    const smaller = await encodePass(FALLBACK_DIMENSION, 64);
    if (smaller.buffer.byteLength < best.buffer.byteLength) {
      best = smaller;
    }
  }

  // Belt-and-suspenders verification: ensure output metadata carries zero EXIF/XMP/IPTC/ICC chunks
  const outMeta = await sharp(best.buffer).metadata();
  if (outMeta.exif || outMeta.xmp || outMeta.iptc || outMeta.icc) {
    throw new Error('Metadata stripping verification failed: output image still contains embedded metadata.');
  }

  return {
    buffer: best.buffer,
    mimeType,
    width: best.width,
    height: best.height,
    aspect: Number((best.width / best.height).toFixed(4)),
    rawBytes,
    optimizedBytes: best.buffer.byteLength,
    quality: best.quality,
  };
}
