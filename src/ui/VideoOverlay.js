import { diagLog } from '../utils/diag.js';
import { attachStreamingVideo, canUseStreamingMse } from '../crypto/streamVideo.js';

/**
 * Projects crisp hardware-accelerated DOM <video playsinline> (and CORS fallback <img>
 * if needed in preview mode) seamlessly onto the active 3D portal's screen coordinates.
 * Designed mobile-first for iOS Safari & Android Chrome audio/autoplay ergonomics.
 */
export function createMediaOverlay({ container, onAspectUpdated }) {
  const layer = document.createElement('div');
  layer.className = 'media-overlay-layer';

  layer.innerHTML = `
    <div class="projected-media-frame">
      <video
        class="projected-video"
        playsinline
        webkit-playsinline
        muted
        loop
        preload="auto"
      ></video>
      <img class="projected-fallback-img" alt="" decoding="async" />
      <div class="video-decrypting-pill" aria-live="polite">
        <span class="video-decrypting-dot" aria-hidden="true"></span>
        <span class="video-decrypting-label">Loading video…</span>
      </div>
      <div class="video-codec-notice" aria-live="polite">
        <p class="video-codec-title">Unable to play video</p>
        <p class="video-codec-sub">This browser could not decode the decrypted video stream. Try refreshing or opening in Safari/Chrome.</p>
      </div>
      <div class="video-tap-indicator" aria-hidden="true"></div>
      <div class="video-controls-bar">
        <button type="button" class="video-sound-pill" aria-label="Toggle video sound">
          <span class="sound-wave" aria-hidden="true">
            <i></i><i></i><i></i>
          </span>
          <span class="sound-label">Tap for sound</span>
        </button>
      </div>
      <div class="video-progress-track" aria-hidden="true">
        <div class="video-progress-fill"></div>
      </div>
    </div>
  `;

  const frame = layer.querySelector('.projected-media-frame');
  const sharedVideo = layer.querySelector('.projected-video');
  const fallbackImg = layer.querySelector('.projected-fallback-img');
  const decryptingPill = layer.querySelector('.video-decrypting-pill');
  const decryptingLabel = layer.querySelector('.video-decrypting-label');
  const codecNotice = layer.querySelector('.video-codec-notice');
  const tapIndicator = layer.querySelector('.video-tap-indicator');
  const controlsBar = layer.querySelector('.video-controls-bar');
  const soundPill = layer.querySelector('.video-sound-pill');
  const soundLabel = layer.querySelector('.sound-label');
  const progressTrack = layer.querySelector('.video-progress-track');
  const progressFill = layer.querySelector('.video-progress-fill');

  const isTouchDevice = () => window.matchMedia('(pointer: coarse)').matches;

  let activeVideo = sharedVideo;
  const nativePool = new Map(); // sceneId -> { video, scene, srcAttached, preloadDone }
  let nativePreloadQueue = [];
  let nativePreloadTimer = null;
  let nativePreloadAdvanceTimer = null;

  let currentSceneId = null;
  let currentSceneRef = null;
  let currentMode = null; // 'video' | 'image' | null
  let activePortalRef = null;
  let activeStream = null;
  let streamReady = false;
  let userPrefersSound = true;
  let userUnlockedAudio = false;
  let userPaused = false;
  let playPending = false;
  let isOverlayVisible = false;
  let isOverlayOpaque = false;
  let mediaHasFrame = false;
  let indicatorTimer = null;
  let pillDelayTimer = null;
  let bindGen = 0;

  let lastTransform = '';
  let lastWNum = -1;
  let lastHNum = -1;
  let lastOpacity = '';
  let lastPointerEvents = '';
  let lastCompact = false;

  function applyObjectPosition(el, objectPosition) {
    if (!objectPosition) {
      el.style.objectPosition = '';
      return;
    }
    const isMobile = window.matchMedia('(max-width: 768px)').matches;
    el.style.objectPosition = isMobile
      ? (objectPosition.mobile || '50% 50%')
      : (objectPosition.desktop || '50% 50%');
  }

  const onViewportResize = () => {
    for (const entry of nativePool.values()) {
      applyObjectPosition(entry.video, entry.scene.objectPosition);
    }
    if (!currentSceneRef) return;
    if (currentMode === 'video') {
      applyObjectPosition(activeVideo, currentSceneRef.objectPosition);
    } else if (currentMode === 'image') {
      applyObjectPosition(fallbackImg, currentSceneRef.objectPosition);
    }
  };
  window.addEventListener('resize', onViewportResize, { passive: true });
  window.addEventListener('orientationchange', onViewportResize, { passive: true });

  function syncSoundUi() {
    const isUnmuted = !activeVideo.muted;
    soundPill.classList.toggle('is-unmuted', isUnmuted);
    soundLabel.textContent = isUnmuted ? 'Sound on' : 'Tap for sound';
    soundPill.setAttribute('aria-pressed', String(isUnmuted));
  }

  function showPlayPrompt(show) {
    if (show) {
      clearTimeout(indicatorTimer);
      tapIndicator.textContent = '▶';
      tapIndicator.classList.remove('is-flashing');
      tapIndicator.classList.add('is-paused-prompt');
    } else {
      tapIndicator.classList.remove('is-paused-prompt');
    }
  }

  function flashTapIndicator(symbol) {
    tapIndicator.classList.remove('is-paused-prompt');
    tapIndicator.textContent = symbol;
    tapIndicator.classList.add('is-flashing');
    clearTimeout(indicatorTimer);
    indicatorTimer = setTimeout(() => {
      tapIndicator.classList.remove('is-flashing');
    }, 650);
  }

  soundPill.addEventListener('click', (e) => {
    e.stopPropagation();
    const vid = activeVideo;
    userPrefersSound = vid.muted;
    if (userPrefersSound) {
      userUnlockedAudio = true;
    }
    vid.muted = !userPrefersSound;
    if (!vid.muted) {
      vid.volume = 1;
    }
    syncSoundUi();
    // Always invoke play() synchronously inside the tap gesture so iOS Safari
    // reliably attaches the audio session even if unmuting paused playback.
    if (vid.dataset.srcUrl) {
      userPaused = false;
      showPlayPrompt(false);
      vid.play().then(() => syncSoundUi()).catch(() => {});
    }
  });

  function wireVideoEvents(vid, boundScene = null) {
    vid.addEventListener('click', () => {
      if (vid !== activeVideo || !vid.dataset.srcUrl) return;
      if (vid.paused) {
        userPaused = false;
        showPlayPrompt(false);
        // Tapping a play-prompted video on mobile also unlocks sound gracefully
        if (currentSceneRef?.hasAudio && userPrefersSound) {
          userUnlockedAudio = true;
          vid.muted = false;
          vid.volume = 1;
          syncSoundUi();
        }
        vid.play().then(() => syncSoundUi()).catch(() => {
          vid.muted = true;
          syncSoundUi();
          vid.play().catch(() => {});
        });
        flashTapIndicator('▶');
      } else {
        userPaused = true;
        vid.pause();
        flashTapIndicator('❚❚');
      }
    });

    vid.addEventListener('loadedmetadata', () => {
      const sid = boundScene ? boundScene.id : currentSceneId;
      diagLog(`VID #${sid} meta ${vid.videoWidth}x${vid.videoHeight} rs=${vid.readyState}`);
      if (vid !== activeVideo) return;
      if (vid.videoWidth > 0 && vid.videoHeight > 0) {
        codecNotice.classList.remove('is-visible');
        if (activePortalRef) {
          activePortalRef.mediaAspect = vid.videoWidth / vid.videoHeight;
          if (onAspectUpdated) onAspectUpdated(activePortalRef);
        }
      } else {
        decryptingPill.classList.remove('is-visible');
        codecNotice.classList.add('is-visible');
      }
    });

    const markReady = () => {
      if (vid !== activeVideo) return;
      if (vid.readyState >= 2 && vid.videoWidth > 0) {
        clearTimeout(pillDelayTimer);
        mediaHasFrame = true;
        frame.classList.remove('is-loading-blob');
        decryptingPill.classList.remove('is-visible');
        if (currentSceneRef?.hasAudio) {
          controlsBar.style.display = 'flex';
        }
      }
    };
    vid.addEventListener('loadeddata', markReady);
    vid.addEventListener('canplay', markReady);

    vid.addEventListener('playing', () => {
      if (vid !== activeVideo) return;
      diagLog(`VID #${currentSceneId} playing muted=${vid.muted}`);
      clearTimeout(pillDelayTimer);
      mediaHasFrame = true;
      showPlayPrompt(false);
      frame.classList.remove('is-loading-blob');
      decryptingPill.classList.remove('is-visible');
    });

    vid.addEventListener('waiting', () => {
      if (vid !== activeVideo) return;
      if (currentMode === 'video' && isOverlayVisible) {
        const bufEnd = vid.buffered.length > 0 ? vid.buffered.end(vid.buffered.length - 1).toFixed(1) : '0';
        diagLog(`VID #${currentSceneId} waiting t=${vid.currentTime.toFixed(1)} buf=${bufEnd}`);
      }
    });

    vid.addEventListener('error', () => {
      const sid = boundScene ? boundScene.id : currentSceneId;
      diagLog(`VID #${sid} ERR code=${vid.error?.code || '?'} ${vid.error?.message || ''}`);
      if (vid !== activeVideo) return;
      clearTimeout(pillDelayTimer);
      frame.classList.remove('is-loading-blob');
      decryptingPill.classList.remove('is-visible');
      showPlayPrompt(false);
      mediaHasFrame = false;
      if (currentMode === 'video' && vid.dataset.srcUrl) {
        codecNotice.classList.add('is-visible');
      }
    });

    vid.addEventListener('timeupdate', () => {
      if (vid !== activeVideo) return;
      if (vid.duration > 0) {
        const pct = (vid.currentTime / vid.duration) * 100;
        progressFill.style.width = `${pct.toFixed(2)}%`;
      }
    });
  }

  wireVideoEvents(sharedVideo, null);

  function markVideoFrameReady() {
    if (activeVideo.readyState >= 2 && activeVideo.videoWidth > 0) {
      clearTimeout(pillDelayTimer);
      mediaHasFrame = true;
      frame.classList.remove('is-loading-blob');
      decryptingPill.classList.remove('is-visible');
      if (currentSceneRef?.hasAudio) {
        controlsBar.style.display = 'flex';
      }
    }
  }

  function attachNativeEntrySrc(entry) {
    if (!entry || entry.srcAttached) return;
    entry.srcAttached = true;
    entry.video.dataset.srcUrl = entry.scene.mediaUrl;
    entry.video.src = entry.scene.mediaUrl;
    entry.video.load();
    diagLog(`NAT-PRELOAD #${entry.scene.id}`);
  }

  function pumpNextNativePreload() {
    clearTimeout(nativePreloadAdvanceTimer);
    const next = nativePreloadQueue.find((e) => !e.srcAttached);
    if (!next) return;
    attachNativeEntrySrc(next);
    // Safety fallback so a slow video never permanently blocks the next video from preloading
    nativePreloadAdvanceTimer = setTimeout(() => {
      if (!next.preloadDone) {
        next.preloadDone = true;
        pumpNextNativePreload();
      }
    }, 18000);
  }

  function clearNativePool() {
    clearTimeout(nativePreloadTimer);
    clearTimeout(nativePreloadAdvanceTimer);
    nativePreloadQueue = [];
    for (const entry of nativePool.values()) {
      entry.video.pause();
      entry.video.removeAttribute('src');
      entry.video.load();
      entry.video.remove();
    }
    nativePool.clear();
    activeVideo = sharedVideo;
  }

  /**
   * Registers persistent native <video preload="auto"> elements (1 per video scene)
   * and preloads them sequentially (Video 1 -> 2 -> 3) in the browser's C++ media engine
   * without ever clearing src or wiping their buffer on scroll.
   */
  function setScenes(scenes) {
    clearNativePool();
    if (!Array.isArray(scenes) || !scenes.length) return;

    for (const scene of scenes) {
      if (!scene.isNativeMedia || scene.mediaType !== 'video' || !scene.mediaUrl) continue;
      const vid = document.createElement('video');
      vid.className = 'projected-video is-parked-video';
      vid.playsInline = true;
      vid.setAttribute('playsinline', '');
      vid.setAttribute('webkit-playsinline', '');
      vid.muted = true;
      vid.setAttribute('muted', '');
      vid.loop = true;
      vid.preload = 'auto';
      if (scene.posterUrl) {
        vid.poster = scene.posterUrl;
      }
      applyObjectPosition(vid, scene.objectPosition);
      frame.insertBefore(vid, fallbackImg);

      const entry = {
        video: vid,
        scene,
        srcAttached: false,
        preloadDone: false,
      };

      const checkPreloadDone = () => {
        if (entry.preloadDone) return;
        const dur = vid.duration || 0;
        const bufEnd = vid.buffered.length > 0 ? vid.buffered.end(vid.buffered.length - 1) : 0;
        if (vid.readyState >= 4 || (dur > 0 && bufEnd >= dur * 0.9)) {
          entry.preloadDone = true;
          diagLog(`NAT-READY #${scene.id} buf=${bufEnd.toFixed(1)}/${dur.toFixed(1)}s`);
          pumpNextNativePreload();
        }
      };
      vid.addEventListener('canplaythrough', checkPreloadDone);
      vid.addEventListener('progress', checkPreloadDone);
      vid.addEventListener('error', () => {
        if (!entry.preloadDone) {
          entry.preloadDone = true;
          pumpNextNativePreload();
        }
      });

      wireVideoEvents(vid, scene);
      nativePool.set(scene.id, entry);
      nativePreloadQueue.push(entry);
    }

    if (nativePreloadQueue.length > 0) {
      // Keep sharedVideo parked while persistent native video pool is active
      sharedVideo.classList.add('is-parked-video');
      // Give Scene 1 photo 700ms head start, then start buffering Video 1 natively
      nativePreloadTimer = setTimeout(() => {
        pumpNextNativePreload();
      }, 700);
    } else {
      sharedVideo.classList.remove('is-parked-video');
    }
  }

  function parkAllVideosExcept(keepVideo) {
    if (sharedVideo !== keepVideo) {
      if (!sharedVideo.paused) sharedVideo.pause();
      sharedVideo.classList.add('is-parked-video');
    }
    for (const entry of nativePool.values()) {
      if (entry.video !== keepVideo) {
        if (!entry.video.paused) entry.video.pause();
        entry.video.classList.add('is-parked-video');
      }
    }
  }

  fallbackImg.addEventListener('load', () => {
    mediaHasFrame = fallbackImg.naturalWidth > 0;
    frame.classList.remove('is-loading-blob');
    if (fallbackImg.naturalWidth > 0 && fallbackImg.naturalHeight > 0 && activePortalRef) {
      activePortalRef.mediaAspect = fallbackImg.naturalWidth / fallbackImg.naturalHeight;
      if (onAspectUpdated) onAspectUpdated(activePortalRef);
    }
  });

  function cancelActiveStream() {
    if (activeStream) {
      activeStream.cancel();
      activeStream = null;
    }
    streamReady = false;
  }

  function clearVideoSource() {
    clearTimeout(pillDelayTimer);
    cancelActiveStream();
    playPending = false;
    mediaHasFrame = false;
    showPlayPrompt(false);
    // NEVER wipe src/buffer of persistent native pooled videos! Only pause & park them.
    if (activeVideo !== sharedVideo) {
      activeVideo.pause();
      activeVideo.classList.add('is-parked-video');
      return;
    }
    sharedVideo.pause();
    sharedVideo.removeAttribute('src');
    delete sharedVideo.dataset.srcUrl;
    sharedVideo.poster = '';
    sharedVideo.load();
  }

  function hide(resetScene = false) {
    clearTimeout(pillDelayTimer);
    isOverlayVisible = false;
    isOverlayOpaque = false;
    if (currentMode === 'video' && !activeVideo.paused) {
      activeVideo.pause();
    }
    decryptingPill.classList.remove('is-visible');
    frame.classList.remove('is-loading-blob');
    showPlayPrompt(false);
    if (lastOpacity !== '0') {
      lastOpacity = '0';
      frame.style.opacity = '0';
    }
    if (lastPointerEvents !== 'none') {
      lastPointerEvents = 'none';
      frame.style.pointerEvents = 'none';
    }
    if (resetScene && currentSceneId !== null) {
      bindGen++;
      currentSceneId = null;
      currentSceneRef = null;
      currentMode = null;
      clearVideoSource();
    }
  }

  async function bindWholeBlobVideo(scene, portal, gen) {
    let url = null;
    try {
      url = portal.resolvedVideoUrl || (await portal.ensureVideoLoaded({
        priority: 'high',
        onProgress(p) {
          if (gen !== bindGen || currentSceneId !== scene.id) return;
          if (p.phase === 'decrypt') {
            decryptingLabel.textContent = 'Decrypting video…';
          } else if (p.total > 0 && p.ratio > 0) {
            decryptingLabel.textContent = `Loading video ${Math.min(99, Math.round(p.ratio * 100))}%…`;
          } else {
            decryptingLabel.textContent = 'Loading video…';
          }
        },
      }));
    } catch (err) {
      diagLog(`BIND-ERR #${scene.id} ${err?.code || err?.message || ''}`);
      if (gen !== bindGen || currentSceneId !== scene.id) return;
      frame.classList.remove('is-loading-blob');
      decryptingPill.classList.remove('is-visible');
      if (err?.code !== 'ABORTED') {
        codecNotice.classList.add('is-visible');
      }
      return;
    }

    if (gen !== bindGen || currentSceneId !== scene.id || !url) {
      if (currentSceneId === scene.id && !url) {
        frame.classList.remove('is-loading-blob');
        decryptingPill.classList.remove('is-visible');
      }
      return;
    }

    frame.classList.remove('is-loading-blob');
    decryptingPill.classList.remove('is-visible');
    controlsBar.style.display = scene.hasAudio ? 'flex' : 'none';

    if (portal.resolvedMediaUrl && sharedVideo.poster !== portal.resolvedMediaUrl) {
      sharedVideo.poster = portal.resolvedMediaUrl;
    }

    const shouldTryUnmuted = scene.hasAudio && userPrefersSound && (!isTouchDevice() || userUnlockedAudio);
    sharedVideo.muted = !shouldTryUnmuted;
    syncSoundUi();

    if (sharedVideo.dataset.srcUrl !== url) {
      sharedVideo.dataset.srcUrl = url;
      sharedVideo.src = url;
      sharedVideo.load();
    } else if (sharedVideo.readyState >= 2) {
      markVideoFrameReady();
    }
  }

  async function bindVideoScene(scene, portal) {
    const gen = ++bindGen;
    clearTimeout(pillDelayTimer);
    cancelActiveStream();
    currentSceneId = scene.id;
    currentSceneRef = scene;
    currentMode = 'video';
    userPaused = false;
    playPending = false;
    mediaHasFrame = false;
    showPlayPrompt(false);

    fallbackImg.style.display = 'none';
    codecNotice.classList.remove('is-visible');
    progressTrack.style.display = 'block';

    // Native persistent <video preload="auto"> pool: NEVER wipe src or call load() on an
    // already-attached element — just unpark it and call play() with its entire buffer intact!
    const pooled = scene.isNativeMedia ? nativePool.get(scene.id) : null;
    if (pooled) {
      activeVideo = pooled.video;
      parkAllVideosExcept(activeVideo);
      activeVideo.classList.remove('is-parked-video');
      applyObjectPosition(activeVideo, scene.objectPosition);
      if (!pooled.srcAttached) {
        attachNativeEntrySrc(pooled);
      }

      const bufEnd = activeVideo.buffered.length > 0
        ? activeVideo.buffered.end(activeVideo.buffered.length - 1).toFixed(1)
        : '0';
      diagLog(`ACTIVATE-NAT #${scene.id} rs=${activeVideo.readyState} buf=${bufEnd}s`);

      frame.classList.remove('is-loading-blob');
      controlsBar.style.display = scene.hasAudio ? 'flex' : 'none';
      const shouldTryUnmuted = scene.hasAudio && userPrefersSound && (!isTouchDevice() || userUnlockedAudio);
      activeVideo.muted = !shouldTryUnmuted;
      syncSoundUi();

      if (activeVideo.duration > 0) {
        progressFill.style.width = `${((activeVideo.currentTime / activeVideo.duration) * 100).toFixed(2)}%`;
      } else {
        progressFill.style.width = '0%';
      }

      if (activeVideo.readyState >= 2) {
        markVideoFrameReady();
      } else {
        decryptingPill.classList.remove('is-visible');
        pillDelayTimer = setTimeout(() => {
          if (gen === bindGen && currentSceneId === scene.id && !mediaHasFrame) {
            decryptingLabel.textContent = 'Loading video…';
            decryptingPill.classList.add('is-visible');
          }
        }, 350);
      }
      return;
    }

    // Shared <video> path (encrypted MSE / Blob fallback or unpooled native video)
    activeVideo = sharedVideo;
    parkAllVideosExcept(sharedVideo);
    sharedVideo.classList.remove('is-parked-video');
    sharedVideo.style.display = 'block';
    applyObjectPosition(sharedVideo, scene.objectPosition);
    progressFill.style.width = '0%';

    const posterSrc = scene.posterUrl || portal.resolvedMediaUrl;
    if (posterSrc) {
      sharedVideo.poster = posterSrc;
    }

    if (scene.isNativeMedia && scene.mediaUrl) {
      diagLog(`BIND-NAT #${scene.id}`);
      frame.classList.remove('is-loading-blob');
      controlsBar.style.display = scene.hasAudio ? 'flex' : 'none';
      const shouldTryUnmuted = scene.hasAudio && userPrefersSound && (!isTouchDevice() || userUnlockedAudio);
      sharedVideo.muted = !shouldTryUnmuted;
      syncSoundUi();

      if (sharedVideo.dataset.srcUrl !== scene.mediaUrl) {
        sharedVideo.dataset.srcUrl = scene.mediaUrl;
        sharedVideo.src = scene.mediaUrl;
        sharedVideo.load();
      } else if (sharedVideo.readyState >= 2) {
        markVideoFrameReady();
      }
      return;
    }

    const useStreaming = Boolean(
      scene.stream &&
      canUseStreamingMse(scene.stream.mimeCodec) &&
      !portal.resolvedVideoUrl
    );

    if (useStreaming) {
      const leadCached = Boolean(
        scene.hasCachedStreamChunk?.(0) &&
        (scene.stream.chunks.length < 2 || scene.hasCachedStreamChunk?.(1))
      );
      diagLog(`BIND-MSE #${scene.id} c01Cached=${leadCached}`);

      const shouldTryUnmuted = scene.hasAudio && userPrefersSound && (!isTouchDevice() || userUnlockedAudio);
      sharedVideo.muted = !shouldTryUnmuted;
      syncSoundUi();

      if (!leadCached) {
        controlsBar.style.display = 'none';
        frame.classList.add('is-loading-blob');
        decryptingLabel.textContent = 'Loading video…';
        decryptingPill.classList.add('is-visible');
      } else {
        frame.classList.remove('is-loading-blob');
        decryptingPill.classList.remove('is-visible');
        controlsBar.style.display = scene.hasAudio ? 'flex' : 'none';
      }

      try {
        activeStream = attachStreamingVideo(sharedVideo, scene, {
          onChunk0Ready() {
            if (gen !== bindGen || currentSceneId !== scene.id) return;
            streamReady = true;
            frame.classList.remove('is-loading-blob');
            decryptingPill.classList.remove('is-visible');
            controlsBar.style.display = scene.hasAudio ? 'flex' : 'none';
          },
          onError() {
            if (gen !== bindGen || currentSceneId !== scene.id) return;
            cancelActiveStream();
            bindWholeBlobVideo(scene, portal, gen);
          },
        });
        return;
      } catch {
        cancelActiveStream();
        // Fall through cleanly to whole-Blob path
      }
    }

    const alreadyDecrypted = Boolean(portal.resolvedVideoUrl);
    diagLog(`BIND #${scene.id} cached=${alreadyDecrypted}`);
    if (!alreadyDecrypted) {
      controlsBar.style.display = 'none';
      frame.classList.add('is-loading-blob');
      decryptingLabel.textContent = 'Loading video…';
      decryptingPill.classList.add('is-visible');
    } else {
      frame.classList.remove('is-loading-blob');
      decryptingPill.classList.remove('is-visible');
      controlsBar.style.display = scene.hasAudio ? 'flex' : 'none';
    }

    await bindWholeBlobVideo(scene, portal, gen);
  }

  async function bindFallbackImage(scene, portal) {
    const gen = ++bindGen;
    cancelActiveStream();
    currentSceneId = scene.id;
    currentSceneRef = scene;
    currentMode = 'image';
    mediaHasFrame = false;
    parkAllVideosExcept(null);

    frame.classList.remove('is-loading-blob');
    decryptingPill.classList.remove('is-visible');
    showPlayPrompt(false);
    codecNotice.classList.remove('is-visible');
    controlsBar.style.display = 'none';
    progressTrack.style.display = 'none';
    fallbackImg.style.display = 'block';
    applyObjectPosition(fallbackImg, scene.objectPosition);

    try {
      const url = portal.resolvedMediaUrl || (await scene.loadMediaUrl());
      if (gen !== bindGen || currentSceneId !== scene.id || !url) return;
      if (fallbackImg.src !== url) {
        fallbackImg.src = url;
        fallbackImg.alt = scene.chapterLabel || `Memory ${scene.id}`;
      }
      if (fallbackImg.complete && fallbackImg.naturalWidth > 0) {
        mediaHasFrame = true;
      }
    } catch {
      // Ignore cancelled/failed fallback loads
    }
  }

  function update({ unlocked, activeFocus, activeScene, activePortal, activeBounds }) {
    activePortalRef = activePortal || null;
    if (!unlocked || !activeScene || !activePortal || !activeBounds) {
      hide(true);
      return;
    }

    const isVideo = activeScene.mediaType === 'video';
    const isFallbackImg = !isVideo && activePortal.needsDomFallback;

    if (!isVideo && !isFallbackImg) {
      hide(true);
      return;
    }

    const alpha = Math.max(0, Math.min(1, (activeFocus - 0.55) / 0.3));
    if (alpha <= 0.01) {
      // Keep bound if still on same scene, pause & park if scrolled away
      hide(currentSceneId !== activeScene.id);
      return;
    }

    const videoNeedsRebind =
      isVideo &&
      (currentSceneId !== activeScene.id ||
        (activeScene.isNativeMedia
          ? activeVideo.dataset.srcUrl !== activeScene.mediaUrl
          : (!activeStream && activePortal.resolvedVideoUrl && sharedVideo.dataset.srcUrl !== activePortal.resolvedVideoUrl) ||
            (!activeStream && !activePortal.resolvedVideoUrl && sharedVideo.dataset.srcUrl)));

    if (videoNeedsRebind) {
      bindVideoScene(activeScene, activePortal);
    } else if (isFallbackImg && currentSceneId !== activeScene.id) {
      bindFallbackImage(activeScene, activePortal);
    } else if (isVideo && activePortal.resolvedMediaUrl && activeVideo.poster !== activePortal.resolvedMediaUrl) {
      activeVideo.poster = activePortal.resolvedMediaUrl;
    }

    // Lock frame pixel-perfect onto projected 3D portal bounds via GPU-composited transform.
    // Ignore sub-pixel (<0.8px) ambient-breath width/height jitter so Android MediaCodec
    // does not re-layout or resize the hardware video surface during playback.
    const nextTransform = `translate3d(${activeBounds.left.toFixed(1)}px, ${activeBounds.top.toFixed(1)}px, 0)`;
    const nextOpacity = alpha.toFixed(3);
    const nextPe = alpha > 0.5 ? 'auto' : 'none';
    const nextCompact = activeBounds.width < 205;

    if (nextTransform !== lastTransform) {
      lastTransform = nextTransform;
      frame.style.transform = nextTransform;
    }
    if (lastWNum < 0 || Math.abs(activeBounds.width - lastWNum) >= 0.8) {
      lastWNum = activeBounds.width;
      frame.style.width = `${activeBounds.width.toFixed(1)}px`;
    }
    if (lastHNum < 0 || Math.abs(activeBounds.height - lastHNum) >= 0.8) {
      lastHNum = activeBounds.height;
      frame.style.height = `${activeBounds.height.toFixed(1)}px`;
    }
    if (nextOpacity !== lastOpacity) {
      lastOpacity = nextOpacity;
      frame.style.opacity = nextOpacity;
    }
    if (nextPe !== lastPointerEvents) {
      lastPointerEvents = nextPe;
      frame.style.pointerEvents = nextPe;
    }
    if (nextCompact !== lastCompact) {
      lastCompact = nextCompact;
      frame.classList.toggle('is-compact-frame', nextCompact);
    }

    isOverlayVisible = true;
    isOverlayOpaque = alpha >= 0.99;

    const vid = activeVideo;
    const canAttemptPlay = activeStream ? streamReady : Boolean(vid.dataset.srcUrl);
    if (isVideo && alpha > 0.65 && !userPaused && !playPending && vid.paused && canAttemptPlay) {
      playPending = true;
      const playGen = bindGen;
      vid.play().then(() => {
        playPending = false;
        if (playGen !== bindGen || !isOverlayVisible || currentMode !== 'video' || vid !== activeVideo) {
          vid.pause();
          return;
        }
        showPlayPrompt(false);
        syncSoundUi();
      }).catch((err) => {
        playPending = false;
        // Ignore AbortError or stale play attempts after scrolling away (prevents ghost background playback)
        if (err?.name === 'AbortError' || playGen !== bindGen || !isOverlayVisible || currentMode !== 'video' || userPaused || vid !== activeVideo) {
          return;
        }
        if (!vid.muted) {
          vid.muted = true;
          syncSoundUi();
          vid.play().then(() => showPlayPrompt(false)).catch(() => {
            // iOS Low Power Mode can block even muted autoplay: show a clean tap-to-play prompt
            userPaused = true;
            showPlayPrompt(true);
          });
        } else {
          userPaused = true;
          showPlayPrompt(true);
        }
      });
    }
  }

  container.appendChild(layer);

  return {
    element: layer,
    setScenes,
    update,
    isOpaqueOnScene(sceneId) {
      return currentSceneId === sceneId && isOverlayOpaque && mediaHasFrame;
    },
    pause() {
      if (!activeVideo.paused) activeVideo.pause();
    },
    destroy() {
      bindGen++;
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('orientationchange', onViewportResize);
      clearTimeout(indicatorTimer);
      clearTimeout(pillDelayTimer);
      clearNativePool();
      clearVideoSource();
      fallbackImg.removeAttribute('src');
      layer.remove();
    },
  };
}
