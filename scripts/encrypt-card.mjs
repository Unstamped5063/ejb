#!/usr/bin/env node
/**
 * Local zero-knowledge media optimization & AES-256-GCM encryption CLI.
 *
 * Reads raw photos, videos, and story.json from gitignored private-assets/,
 * strips all EXIF/GPS/device metadata, optimizes photos to compact sRGB WebP
 * and videos (including 10-bit HLG/PQ HDR HEVC) to universal 8-bit SDR H.264 MP4
 * with +faststart + encrypted WebP posters, and writes opaque .enc blobs into
 * public/encrypted/.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  DEFAULT_PBKDF2_ITERATIONS,
  MIN_PBKDF2_ITERATIONS,
} from '../src/crypto/envelope.js';
import {
  createEncryptionSession,
  encryptAsset,
  encryptChunkedAsset,
  encryptManifest,
  generateOpaqueAssetId,
} from './pipeline/cryptoNode.mjs';
import { optimizeImageFile } from './pipeline/optimizeImage.mjs';
import { optimizeVideoFile } from './pipeline/optimizeVideo.mjs';
import { loadAndValidateStory } from './pipeline/storySchema.mjs';
import { evaluateStorageBudget, formatBytes } from './pipeline/budget.mjs';

const execFileAsync = promisify(execFile);

const MIN_PASSPHRASE_LENGTH = 8;
const RECOMMENDED_PASSPHRASE_LENGTH = 14;

/**
 * Ensures raw plaintext assets inside the git repository are strictly ignored
 * by git and have zero tracked files before processing.
 */
export async function assertInputDirGitSafe(inputDir) {
  const resolvedInput = path.resolve(inputDir);

  let repoRoot = null;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: process.cwd(),
    });
    repoRoot = path.resolve(stdout.trim());
  } catch {
    // Not inside a git repository
    return;
  }

  const isInsideRepo =
    resolvedInput === repoRoot || resolvedInput.startsWith(repoRoot + path.sep);
  if (!isInsideRepo) {
    return;
  }

  const relPath = path.relative(repoRoot, resolvedInput) || '.';

  // 1. Verify zero files inside inputDir are already tracked by git
  const { stdout: tracked } = await execFileAsync('git', ['ls-files', '--', relPath], {
    cwd: repoRoot,
  });
  if (tracked.trim().length > 0) {
    throw new Error(
      `Refusing to run: "${relPath}" contains git-tracked files. Untrack them and keep raw assets inside gitignored private-assets/.`
    );
  }

  // 2. Verify files inside inputDir are ignored by .gitignore (testing a child path works
  //    for directory-only rules like "private-assets/" even before the folder exists on disk)
  const relPosix = relPath.split(path.sep).join('/');
  const probePath = relPosix === '.' ? 'story.json' : `${relPosix}/story.json`;
  try {
    await execFileAsync('git', ['check-ignore', '-q', '--', probePath], {
      cwd: repoRoot,
    });
  } catch {
    throw new Error(
      `Refusing to run: input directory "${relPath}" is inside the git repo and NOT in .gitignore. Place raw assets inside private-assets/.`
    );
  }
}

/**
 * Scaffolds private-assets/story.json and private-assets/media/ safely without
 * overwriting any existing private content.
 */
export async function initPrivateAssetsDir(inputDir = 'private-assets') {
  const resolvedInput = path.resolve(inputDir);
  await assertInputDirGitSafe(resolvedInput);

  const mediaDir = path.join(resolvedInput, 'media');
  const storyPath = path.join(resolvedInput, 'story.json');
  const examplePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    'story.example.json'
  );

  await fs.mkdir(mediaDir, { recursive: true });

  let createdStory = false;
  try {
    await fs.access(storyPath);
  } catch {
    const template = await fs.readFile(examplePath, 'utf8');
    await fs.writeFile(storyPath, template, 'utf8');
    createdStory = true;
  }

  return { inputDir: resolvedInput, mediaDir, storyPath, createdStory };
}

/**
 * Runs the full local optimize + encrypt pipeline from private inputDir into outputDir.
 */
export async function runEncryptPipeline({
  inputDir = 'private-assets',
  outputDir = 'public/encrypted',
  passphrase,
  iterations = DEFAULT_PBKDF2_ITERATIONS,
  maxImageKb = 185,
  maxImageDim = 1600,
  imageFormat = 'webp',
  maxVideoMb = 1.5,
  maxVideoDim = 720,
  generateVideoPosters = true,
  allowUnignored = false,
  logger = console,
} = {}) {
  const resolvedInput = path.resolve(inputDir);
  const resolvedOutput = path.resolve(outputDir);

  if (!allowUnignored) {
    await assertInputDirGitSafe(resolvedInput);
  }

  if (typeof passphrase !== 'string' || passphrase.trim().length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(
      `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`
    );
  }
  if (passphrase.trim().length < RECOMMENDED_PASSPHRASE_LENGTH && logger?.warn) {
    logger.warn(
      `[warn] Passphrase is ${passphrase.trim().length} chars. Consider a multi-word passphrase (>= ${RECOMMENDED_PASSPHRASE_LENGTH} chars) for strong offline resistance.`
    );
  }

  if (!Number.isInteger(iterations) || iterations < MIN_PBKDF2_ITERATIONS) {
    throw new Error(`PBKDF2 iterations must be at least ${MIN_PBKDF2_ITERATIONS}.`);
  }

  const story = await loadAndValidateStory(resolvedInput);
  logger?.log?.(
    `Loaded story "${story.title}" (${story.scenes.length} scene${story.scenes.length === 1 ? '' : 's'}) from ${resolvedInput}`
  );

  const session = await createEncryptionSession(passphrase, { iterations });
  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ejb-enc-stage-'));

  try {
    const usedIds = new Set();
    const nextAssetId = () => {
      let id;
      do {
        id = generateOpaqueAssetId();
      } while (usedIds.has(id));
      usedIds.add(id);
      return id;
    };

    const encryptedScenes = [];
    const records = [];

    for (let i = 0; i < story.scenes.length; i++) {
      const scene = story.scenes[i];
      const assetId = nextAssetId();
      const outputName = `${assetId}.enc`;

      if (scene.mediaType === 'image') {
        logger?.log?.(
          `[${i + 1}/${story.scenes.length}] Optimizing photo (${scene.mediaRelPath})…`
        );
        const opt = await optimizeImageFile(scene.mediaPath, {
          maxDimension: maxImageDim,
          targetMaxBytes: maxImageKb * 1024,
          format: imageFormat,
        });
        const encrypted = await encryptAsset(opt.buffer, session, assetId);
        await fs.writeFile(path.join(stageDir, outputName), encrypted);

        records.push({
          sceneId: scene.id,
          kind: 'image',
          outputName,
          rawBytes: opt.rawBytes,
          optimizedBytes: opt.optimizedBytes,
          encryptedBytes: encrypted.byteLength,
          detail: `${opt.width}x${opt.height} ${opt.mimeType} q${opt.quality}`,
        });

        encryptedScenes.push({
          id: scene.id,
          mediaType: 'image',
          chapterId: scene.chapterId,
          chapterLabel: scene.chapterLabel,
          text: scene.text,
          hasAudio: false,
          isFinale: scene.isFinale,
          objectPosition: scene.objectPosition,
          assetId,
          mimeType: opt.mimeType,
          width: opt.width,
          height: opt.height,
          aspect: opt.aspect,
        });
      } else {
        logger?.log?.(
          `[${i + 1}/${story.scenes.length}] Transcoding video (${scene.mediaRelPath}) to universal 8-bit SDR H.264…`
        );
        const opt = await optimizeVideoFile(scene.mediaPath, {
          maxDimension: maxVideoDim,
          targetMaxBytes: maxVideoMb * 1024 * 1024,
          keepAudio: !scene.stripAudio,
          generatePoster: generateVideoPosters,
        });

        const { buffer: encryptedVideo, chunks: encryptedChunkRanges } =
          await encryptChunkedAsset(opt.streamChunks, session, assetId);
        await fs.writeFile(path.join(stageDir, outputName), encryptedVideo);

        records.push({
          sceneId: scene.id,
          kind: 'video',
          outputName,
          rawBytes: opt.rawBytes,
          optimizedBytes: opt.optimizedBytes,
          encryptedBytes: encryptedVideo.byteLength,
          detail: `${opt.width}x${opt.height} h264/yuv420p ${opt.wasHdr ? 'HDR->SDR ' : ''}crf${opt.crf} ${opt.duration}s (${encryptedChunkRanges.length} stream chunks)`,
        });

        let posterAssetId = null;
        let posterMimeType = null;
        if (opt.poster) {
          posterAssetId = nextAssetId();
          posterMimeType = opt.poster.mimeType;
          const posterFile = `${posterAssetId}.enc`;
          const encryptedPoster = await encryptAsset(opt.poster.buffer, session, posterAssetId);
          await fs.writeFile(path.join(stageDir, posterFile), encryptedPoster);

          records.push({
            sceneId: scene.id,
            kind: 'poster',
            outputName: posterFile,
            rawBytes: 0,
            optimizedBytes: opt.poster.bytes,
            encryptedBytes: encryptedPoster.byteLength,
            detail: `${opt.poster.width}x${opt.poster.height} webp poster`,
          });
        }

        encryptedScenes.push({
          id: scene.id,
          mediaType: 'video',
          chapterId: scene.chapterId,
          chapterLabel: scene.chapterLabel,
          text: scene.text,
          hasAudio: Boolean(scene.hasAudio && opt.hasAudioStream),
          isFinale: scene.isFinale,
          objectPosition: scene.objectPosition,
          assetId,
          mimeType: opt.mimeType,
          stream: {
            mimeCodec: opt.mimeCodec,
            chunks: encryptedChunkRanges,
          },
          width: opt.width,
          height: opt.height,
          aspect: opt.aspect,
          duration: opt.duration,
          posterAssetId,
          posterMimeType,
        });
      }
    }

    const manifestObject = {
      version: 1,
      year: story.year,
      title: story.title,
      eyebrow: story.eyebrow,
      subtitle: story.subtitle,
      scenes: encryptedScenes,
    };

    const manifestEncrypted = await encryptManifest(manifestObject, session);
    await fs.writeFile(path.join(stageDir, 'story.enc'), manifestEncrypted);

    records.unshift({
      sceneId: 'manifest',
      kind: 'manifest',
      outputName: 'story.enc',
      rawBytes: Buffer.byteLength(JSON.stringify(manifestObject), 'utf8'),
      optimizedBytes: Buffer.byteLength(JSON.stringify(manifestObject), 'utf8'),
      encryptedBytes: manifestEncrypted.byteLength,
      detail: `PBKDF2-SHA256 (${iterations.toLocaleString()} iter) + AES-256-GCM`,
    });

    const budget = evaluateStorageBudget(records);
    if (!budget.ok) {
      throw new Error(`Storage budget exceeded:\n - ${budget.errors.join('\n - ')}`);
    }

    // Publish cleanly: replace stale .enc files in outputDir only after full pipeline succeeds
    await fs.mkdir(resolvedOutput, { recursive: true });
    const existingEntries = await fs.readdir(resolvedOutput);
    for (const entry of existingEntries) {
      if (entry.endsWith('.enc')) {
        await fs.rm(path.join(resolvedOutput, entry), { force: true });
      }
    }

    const stagedEntries = await fs.readdir(stageDir);
    for (const entry of stagedEntries) {
      await fs.copyFile(path.join(stageDir, entry), path.join(resolvedOutput, entry));
    }

    return {
      outputDir: resolvedOutput,
      manifestFile: path.join(resolvedOutput, 'story.enc'),
      sceneCount: encryptedScenes.length,
      fileCount: stagedEntries.length,
      iterations,
      records,
      budget,
    };
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true });
  }
}

function readHiddenPrompt(promptText) {
  return new Promise((resolve, reject) => {
    if (!process.stdin.isTTY) {
      reject(
        new Error(
          'No interactive TTY for passphrase prompt. Set CARD_PASSPHRASE env var or pass --passphrase-file <path>.'
        )
      );
      return;
    }

    process.stdout.write(promptText);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let value = '';
    const cleanup = () => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };

    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('Aborted by user.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        value += ch;
      }
    };

    stdin.on('data', onData);
  });
}

async function resolvePassphrase(args) {
  if (args.passphraseFile) {
    const raw = await fs.readFile(path.resolve(args.passphraseFile), 'utf8');
    return raw.trim();
  }
  if (process.env.CARD_PASSPHRASE) {
    return process.env.CARD_PASSPHRASE.trim();
  }

  const first = (await readHiddenPrompt('Enter card passphrase (hidden): ')).trim();
  const second = (await readHiddenPrompt('Confirm card passphrase (hidden): ')).trim();
  if (first !== second) {
    throw new Error('Passphrases do not match.');
  }
  return first;
}

function parseCliArgs(argv) {
  const opts = {
    init: false,
    help: false,
    inputDir: 'private-assets',
    outputDir: 'public/encrypted',
    iterations: DEFAULT_PBKDF2_ITERATIONS,
    maxImageKb: 185,
    maxImageDim: 1600,
    imageFormat: 'webp',
    maxVideoMb: 1.5,
    maxVideoDim: 720,
    passphraseFile: null,
    allowUnignored: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--init') {
      opts.init = true;
    } else if (arg === '--allow-unignored') {
      opts.allowUnignored = true;
    } else if (arg === '--passphrase') {
      throw new Error(
        'Passing --passphrase on the command line is disabled to avoid shell history leaks. Use interactive prompt, CARD_PASSPHRASE env var, or --passphrase-file.'
      );
    } else if (arg === '--input' || arg === '-i') {
      opts.inputDir = argv[++i];
    } else if (arg === '--output' || arg === '-o') {
      opts.outputDir = argv[++i];
    } else if (arg === '--iterations') {
      opts.iterations = Number(argv[++i]);
    } else if (arg === '--max-image-kb') {
      opts.maxImageKb = Number(argv[++i]);
    } else if (arg === '--max-image-dim') {
      opts.maxImageDim = Number(argv[++i]);
    } else if (arg === '--image-format') {
      opts.imageFormat = argv[++i];
    } else if (arg === '--max-video-mb') {
      opts.maxVideoMb = Number(argv[++i]);
    } else if (arg === '--max-video-dim') {
      opts.maxVideoDim = Number(argv[++i]);
    } else if (arg === '--passphrase-file') {
      opts.passphraseFile = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function printHelp() {
  console.log(`
Zero-Knowledge Christmas Card Optimize & Encrypt CLI

Usage:
  npm run card:init                        Scaffold gitignored private-assets/story.json + media/
  npm run card:encrypt                     Optimize and encrypt private-assets/ -> public/encrypted/

Options:
  --init                                   Create private-assets/ template if absent
  -i, --input <dir>                        Raw private input directory (default: private-assets)
  -o, --output <dir>                       Encrypted output directory (default: public/encrypted)
  --iterations <n>                         PBKDF2-SHA256 iterations (default: 600000, min: 600000)
  --max-image-kb <n>                       Target max optimized photo KB (default: 185)
  --max-image-dim <px>                     Max photo long edge in px (default: 1600)
  --image-format <webp|avif>               Output photo format (default: webp)
  --max-video-mb <n>                       Target max optimized video MB (default: 1.5)
  --max-video-dim <px>                     Max video long edge in px (default: 720)
  --passphrase-file <path>                 Read passphrase from a local file (else CARD_PASSPHRASE or hidden prompt)
  -h, --help                               Show this help
`.trim());
}

function printSummary(result) {
  console.log('\n--- Zero-Knowledge Encryption Summary ---');
  for (const rec of result.records) {
    const rawPart = rec.rawBytes > 0 ? `${formatBytes(rec.rawBytes)} -> ` : '';
    console.log(
      `  ${rec.outputName.padEnd(32)} ${rawPart}${formatBytes(rec.encryptedBytes).padEnd(10)} [${rec.detail}]`
    );
  }
  console.log('-----------------------------------------');
  console.log(
    `Output:  ${result.outputDir} (${result.fileCount} encrypted file${result.fileCount === 1 ? '' : 's'})`
  );
  console.log(
    `Payload: ${formatBytes(result.budget.totalRawBytes)} raw -> ${formatBytes(result.budget.totalEncryptedBytes)} encrypted (${result.budget.savingsPct}% saved)`
  );
  console.log(
    `Budget:  ${result.budget.pctOfGithubSiteLimit}% of GitHub Pages 1 GiB limit (largest file: ${formatBytes(result.budget.largestFile.encryptedBytes)} / 100 MB limit)`
  );
  for (const warning of result.budget.warnings) {
    console.warn(`[warn] ${warning}`);
  }
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  if (args.init) {
    const initResult = await initPrivateAssetsDir(args.inputDir);
    console.log(`Private workspace ready: ${initResult.inputDir}`);
    console.log(`  Media folder: ${initResult.mediaDir}`);
    console.log(
      `  Story file:   ${initResult.storyPath} (${initResult.createdStory ? 'created template' : 'already exists, kept intact'})`
    );
    return;
  }

  const passphrase = await resolvePassphrase(args);
  const result = await runEncryptPipeline({
    inputDir: args.inputDir,
    outputDir: args.outputDir,
    passphrase,
    iterations: args.iterations,
    maxImageKb: args.maxImageKb,
    maxImageDim: args.maxImageDim,
    imageFormat: args.imageFormat,
    maxVideoMb: args.maxVideoMb,
    maxVideoDim: args.maxVideoDim,
    allowUnignored: args.allowUnignored,
  });

  printSummary(result);
}

const isDirectExecution =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((err) => {
    console.error(`\n[error] ${err.message}`);
    process.exitCode = 1;
  });
}
