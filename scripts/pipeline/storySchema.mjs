import fs from 'node:fs/promises';
import path from 'node:path';

export const IMAGE_EXTENSIONS = new Set([
  '.jpg', '.jpeg', '.png', '.webp', '.avif', '.heic', '.heif', '.tif', '.tiff',
]);

export const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mov', '.m4v', '.webm', '.mkv',
]);

const VALID_CHAPTERS = new Set(['winter', 'spring', 'summer', 'autumn', 'finale']);

export function classifyMediaExtension(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) return 'image';
  if (VIDEO_EXTENSIONS.has(ext)) return 'video';
  return null;
}

function assertSafeLocalRelativePath(mediaRef, inputDir, sceneIndex) {
  if (typeof mediaRef !== 'string' || !mediaRef.trim()) {
    throw new Error(`Scene #${sceneIndex + 1} is missing a "media" file path.`);
  }
  if (/^https?:\/\//i.test(mediaRef) || /^data:/i.test(mediaRef)) {
    throw new Error(
      `Scene #${sceneIndex + 1} uses external URL "${mediaRef}". Third-party URLs are forbidden for zero-knowledge privacy; place raw files inside private-assets/.`
    );
  }
  if (path.isAbsolute(mediaRef)) {
    throw new Error(
      `Scene #${sceneIndex + 1} must use a path relative to the private input directory (got "${mediaRef}").`
    );
  }

  const resolvedBase = path.resolve(inputDir);
  const resolvedFile = path.resolve(resolvedBase, mediaRef);
  if (resolvedFile !== resolvedBase && !resolvedFile.startsWith(resolvedBase + path.sep)) {
    throw new Error(
      `Scene #${sceneIndex + 1} media path "${mediaRef}" escapes the input directory.`
    );
  }
  return resolvedFile;
}

/**
 * Loads and validates story.json from the private input directory, ensuring
 * every referenced media file exists locally and uses a supported format.
 */
export async function loadAndValidateStory(inputDir) {
  const storyPath = path.resolve(inputDir, 'story.json');
  let rawJson;
  try {
    rawJson = await fs.readFile(storyPath, 'utf8');
  } catch (err) {
    throw new Error(
      `Could not read ${storyPath}. Run "npm run card:init" to scaffold private-assets/story.json. (${err.code || err.message})`
    );
  }

  let story;
  try {
    story = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid JSON in ${storyPath}: ${err.message}`);
  }

  if (!story || typeof story !== 'object' || Array.isArray(story)) {
    throw new Error(`story.json must contain a top-level JSON object.`);
  }
  if (!Array.isArray(story.scenes) || story.scenes.length === 0) {
    throw new Error(`story.json must define a non-empty "scenes" array.`);
  }

  const seenIds = new Set();
  const validatedScenes = [];

  for (let i = 0; i < story.scenes.length; i++) {
    const raw = story.scenes[i];
    if (!raw || typeof raw !== 'object') {
      throw new Error(`Scene #${i + 1} must be an object.`);
    }

    const id = raw.id ?? i + 1;
    if (seenIds.has(id)) {
      throw new Error(`Duplicate scene id "${id}" in story.json.`);
    }
    seenIds.add(id);

    const chapterId = raw.chapterId || 'winter';
    if (!VALID_CHAPTERS.has(chapterId)) {
      throw new Error(
        `Scene #${i + 1} has invalid chapterId "${chapterId}". Allowed: ${Array.from(VALID_CHAPTERS).join(', ')}.`
      );
    }

    const mediaPath = assertSafeLocalRelativePath(raw.media, inputDir, i);
    const mediaType = classifyMediaExtension(mediaPath);
    if (!mediaType) {
      throw new Error(
        `Scene #${i + 1} has unsupported media extension "${path.extname(mediaPath)}".`
      );
    }

    try {
      const stat = await fs.stat(mediaPath);
      if (!stat.isFile()) {
        throw new Error('not a regular file');
      }
    } catch {
      throw new Error(`Scene #${i + 1} media file not found: ${mediaPath}`);
    }

    let objectPosition = null;
    if (raw.objectPosition && typeof raw.objectPosition === 'object') {
      objectPosition = {
        mobile: typeof raw.objectPosition.mobile === 'string' ? raw.objectPosition.mobile : '50% 50%',
        desktop: typeof raw.objectPosition.desktop === 'string' ? raw.objectPosition.desktop : '50% 50%',
      };
    }

    validatedScenes.push({
      id,
      chapterId,
      chapterLabel: typeof raw.chapterLabel === 'string' ? raw.chapterLabel : '',
      text: typeof raw.text === 'string' ? raw.text : '',
      mediaPath,
      mediaRelPath: raw.media,
      mediaType,
      hasAudio: mediaType === 'video' ? raw.hasAudio !== false : false,
      stripAudio: Boolean(raw.stripAudio),
      isFinale: Boolean(raw.isFinale),
      objectPosition,
    });
  }

  return {
    version: 1,
    year: Number.isInteger(story.year) ? story.year : new Date().getFullYear(),
    title: typeof story.title === 'string' && story.title.trim() ? story.title.trim() : 'Winter Wonderland',
    eyebrow: typeof story.eyebrow === 'string' ? story.eyebrow.trim() : 'Family Holiday Keepsake',
    subtitle: typeof story.subtitle === 'string' ? story.subtitle.trim() : '',
    scenes: validatedScenes,
  };
}
