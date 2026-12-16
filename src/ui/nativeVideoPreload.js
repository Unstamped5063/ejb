import { diagLog } from '../utils/diag.js';

// Roughly one short clip's worth of reading time.
const LOOKAHEAD = 6;
const START_BUFFER_SECONDS = 3;

function bufferedFromStart(video) {
  const ranges = video.buffered;
  return ranges.length && ranges.start(0) < 0.1 ? ranges.end(0) : 0;
}

export function createNativeVideoPreload(entries, onPlayable) {
  let current = -1;
  const events = new AbortController();
  const playable = new Set();
  const complete = new Set();

  function preload() {
    for (const { index, scene, video } of entries) {
      if (index < current || index > current + LOOKAHEAD) continue;
      if (!video.hasAttribute('src')) {
        video.dataset.srcUrl = scene.mediaUrl;
        video.src = scene.mediaUrl;
        diagLog(`NAT-PRELOAD #${scene.id}`);
        return;
      }
      // canplaythrough is a prediction, not confirmation of a complete download.
      if (!video.error && !complete.has(video)) return;
    }
  }

  for (const { index, scene, video } of entries) {
    const options = { signal: events.signal };
    const allowPlayback = () => {
      if (playable.has(video)) return;
      playable.add(video);
      onPlayable?.(index);
    };
    const check = () => {
      if (complete.has(video)) return;
      const end = bufferedFromStart(video);
      const full = video.duration > 0 && end >= video.duration - 0.1;
      if (full || end >= START_BUFFER_SECONDS) allowPlayback();
      if (!full) return;
      complete.add(video);
      diagLog(`NAT-READY #${scene.id} buf=${video.duration.toFixed(1)}s`);
      preload();
    };
    video.addEventListener('progress', check, options);
    video.addEventListener('loadedmetadata', check, options);
    video.addEventListener('canplaythrough', check, options);
    // Mobile browsers may suspend at metadata until play() is called.
    video.addEventListener('suspend', allowPlayback, options);
    video.addEventListener('stalled', allowPlayback, options);
    video.addEventListener('error', preload, options);
  }

  return {
    focus(index) {
      if (current === index) return;
      current = index;
      preload();
    },
    canAutoplay(video) {
      return playable.has(video) || video.currentTime > 0 || video.networkState === video.NETWORK_IDLE;
    },
    destroy() {
      events.abort();
    },
  };
}
