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
  const video = layer.querySelector('.projected-video');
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
    if (!currentSceneRef) return;
    if (currentMode === 'video') {
      applyObjectPosition(video, currentSceneRef.objectPosition);
    } else if (currentMode === 'image') {
      applyObjectPosition(fallbackImg, currentSceneRef.objectPosition);
    }
  };
  window.addEventListener('resize', onViewportResize, { passive: true });
  window.addEventListener('orientationchange', onViewportResize, { passive: true });

  function syncSoundUi() {
    const isUnmuted = !video.muted;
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
    userPrefersSound = video.muted;
    if (userPrefersSound) {
      userUnlockedAudio = true;
    }
    video.muted = !userPrefersSound;
    if (!video.muted) {
      video.volume = 1;
    }
    syncSoundUi();
    // Always invoke play() synchronously inside the tap gesture so iOS Safari
    // reliably attaches the audio session even if unmuting paused playback.
    if (video.dataset.srcUrl) {
      userPaused = false;
      showPlayPrompt(false);
      video.play().then(() => syncSoundUi()).catch(() => {});
    }
  });

  video.addEventListener('click', () => {
    if (!video.dataset.srcUrl) return;
    if (video.paused) {
      userPaused = false;
      showPlayPrompt(false);
      // Tapping a play-prompted video on mobile also unlocks sound gracefully
      if (currentSceneRef?.hasAudio && userPrefersSound) {
        userUnlockedAudio = true;
        video.muted = false;
        video.volume = 1;
        syncSoundUi();
      }
      video.play().then(() => syncSoundUi()).catch(() => {
        video.muted = true;
        syncSoundUi();
        video.play().catch(() => {});
      });
      flashTapIndicator('▶');
    } else {
      userPaused = true;
      video.pause();
      flashTapIndicator('❚❚');
    }
  });

  video.addEventListener('loadedmetadata', () => {
    diagLog(`VID #${currentSceneId} meta ${video.videoWidth}x${video.videoHeight} rs=${video.readyState}`);
    if (video.videoWidth > 0 && video.videoHeight > 0) {
      codecNotice.classList.remove('is-visible');
      if (activePortalRef) {
        activePortalRef.mediaAspect = video.videoWidth / video.videoHeight;
        if (onAspectUpdated) onAspectUpdated(activePortalRef);
      }
    } else {
      decryptingPill.classList.remove('is-visible');
      codecNotice.classList.add('is-visible');
    }
  });

  const markVideoFrameReady = () => {
    if (video.readyState >= 2 && video.videoWidth > 0) {
      clearTimeout(pillDelayTimer);
      mediaHasFrame = true;
      frame.classList.remove('is-loading-blob');
      decryptingPill.classList.remove('is-visible');
      if (currentSceneRef?.hasAudio) {
        controlsBar.style.display = 'flex';
      }
    }
  };
  video.addEventListener('loadeddata', markVideoFrameReady);
  video.addEventListener('canplay', markVideoFrameReady);
  video.addEventListener('playing', () => {
    diagLog(`VID #${currentSceneId} playing muted=${video.muted}`);
    clearTimeout(pillDelayTimer);
    mediaHasFrame = true;
    showPlayPrompt(false);
    frame.classList.remove('is-loading-blob');
    decryptingPill.classList.remove('is-visible');
  });

  video.addEventListener('waiting', () => {
    if (currentMode === 'video' && isOverlayVisible) {
      const bufEnd = video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1).toFixed(1) : '0';
      diagLog(`VID #${currentSceneId} waiting t=${video.currentTime.toFixed(1)} buf=${bufEnd}`);
    }
  });

  video.addEventListener('error', () => {
    diagLog(`VID #${currentSceneId} ERR code=${video.error?.code || '?'} ${video.error?.message || ''}`);
    clearTimeout(pillDelayTimer);
    frame.classList.remove('is-loading-blob');
    decryptingPill.classList.remove('is-visible');
    showPlayPrompt(false);
    mediaHasFrame = false;
    if (currentMode === 'video' && video.dataset.srcUrl) {
      codecNotice.classList.add('is-visible');
    }
  });

  fallbackImg.addEventListener('load', () => {
    mediaHasFrame = fallbackImg.naturalWidth > 0;
    frame.classList.remove('is-loading-blob');
    if (fallbackImg.naturalWidth > 0 && fallbackImg.naturalHeight > 0 && activePortalRef) {
      activePortalRef.mediaAspect = fallbackImg.naturalWidth / fallbackImg.naturalHeight;
      if (onAspectUpdated) onAspectUpdated(activePortalRef);
    }
  });

  video.addEventListener('timeupdate', () => {
    if (video.duration > 0) {
      const pct = (video.currentTime / video.duration) * 100;
      progressFill.style.width = `${pct.toFixed(2)}%`;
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
    video.pause();
    video.removeAttribute('src');
    delete video.dataset.srcUrl;
    video.poster = '';
    video.load();
  }

  function hide(resetScene = false) {
    clearTimeout(pillDelayTimer);
    isOverlayVisible = false;
    isOverlayOpaque = false;
    if (currentMode === 'video' && !video.paused) {
      video.pause();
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

    if (portal.resolvedMediaUrl && video.poster !== portal.resolvedMediaUrl) {
      video.poster = portal.resolvedMediaUrl;
    }

    const shouldTryUnmuted = scene.hasAudio && userPrefersSound && (!isTouchDevice() || userUnlockedAudio);
    video.muted = !shouldTryUnmuted;
    syncSoundUi();

    if (video.dataset.srcUrl !== url) {
      video.dataset.srcUrl = url;
      video.src = url;
      video.load();
    } else if (video.readyState >= 2) {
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
    mediaHasFrame = false;
    showPlayPrompt(false);
    progressFill.style.width = '0%';

    fallbackImg.style.display = 'none';
    codecNotice.classList.remove('is-visible');
    video.style.display = 'block';
    applyObjectPosition(video, scene.objectPosition);
    progressTrack.style.display = 'block';

    // Show WebP poster seamlessly on <video>
    const posterSrc = scene.posterUrl || portal.resolvedMediaUrl;
    if (posterSrc) {
      video.poster = posterSrc;
    }

    // Native progressive +faststart MP4 mode: let the browser's C++ media engine handle
    // HTTP 206 byte-range streaming, hardware buffering, and persistent HTTP caching natively.
    if (scene.isNativeMedia && scene.mediaUrl) {
      if (scene.abortInFlightVideo) {
        scene.abortInFlightVideo();
      }
      const warmed = Boolean(scene.isNativeWarmed?.());
      diagLog(`BIND-NAT #${scene.id} warmed=${warmed}`);

      frame.classList.remove('is-loading-blob');
      controlsBar.style.display = scene.hasAudio ? 'flex' : 'none';
      const shouldTryUnmuted = scene.hasAudio && userPrefersSound && (!isTouchDevice() || userUnlockedAudio);
      video.muted = !shouldTryUnmuted;
      syncSoundUi();

      if (video.dataset.srcUrl !== scene.mediaUrl) {
        decryptingPill.classList.remove('is-visible');
        if (!warmed) {
          pillDelayTimer = setTimeout(() => {
            if (gen === bindGen && currentSceneId === scene.id && !mediaHasFrame) {
              decryptingLabel.textContent = 'Loading video…';
              decryptingPill.classList.add('is-visible');
            }
          }, 350);
        }
        video.dataset.srcUrl = scene.mediaUrl;
        video.src = scene.mediaUrl;
        video.load();
      } else if (video.readyState >= 2) {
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
      video.muted = !shouldTryUnmuted;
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
        activeStream = attachStreamingVideo(video, scene, {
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
    if (!video.paused) video.pause();

    video.style.display = 'none';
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
      // Keep bound if still on same scene, reset if scrolled away to another scene
      hide(currentSceneId !== activeScene.id);
      return;
    }

    const videoNeedsRebind =
      isVideo &&
      (currentSceneId !== activeScene.id ||
        (activeScene.isNativeMedia
          ? video.dataset.srcUrl !== activeScene.mediaUrl
          : (!activeStream && activePortal.resolvedVideoUrl && video.dataset.srcUrl !== activePortal.resolvedVideoUrl) ||
            (!activeStream && !activePortal.resolvedVideoUrl && video.dataset.srcUrl)));

    if (videoNeedsRebind) {
      bindVideoScene(activeScene, activePortal);
    } else if (isFallbackImg && currentSceneId !== activeScene.id) {
      bindFallbackImage(activeScene, activePortal);
    } else if (isVideo && activePortal.resolvedMediaUrl && video.poster !== activePortal.resolvedMediaUrl) {
      video.poster = activePortal.resolvedMediaUrl;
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

    const canAttemptPlay = activeStream ? streamReady : Boolean(video.dataset.srcUrl);
    if (isVideo && alpha > 0.65 && !userPaused && !playPending && video.paused && canAttemptPlay) {
      playPending = true;
      const playGen = bindGen;
      video.play().then(() => {
        playPending = false;
        if (playGen !== bindGen || !isOverlayVisible || currentMode !== 'video') {
          video.pause();
          return;
        }
        showPlayPrompt(false);
        syncSoundUi();
      }).catch((err) => {
        playPending = false;
        // Ignore AbortError or stale play attempts after scrolling away (prevents ghost background playback)
        if (err?.name === 'AbortError' || playGen !== bindGen || !isOverlayVisible || currentMode !== 'video' || userPaused) {
          return;
        }
        if (!video.muted) {
          video.muted = true;
          syncSoundUi();
          video.play().then(() => showPlayPrompt(false)).catch(() => {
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
    update,
    isOpaqueOnScene(sceneId) {
      return currentSceneId === sceneId && isOverlayOpaque && mediaHasFrame;
    },
    pause() {
      if (!video.paused) video.pause();
    },
    destroy() {
      bindGen++;
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('orientationchange', onViewportResize);
      clearTimeout(indicatorTimer);
      clearTimeout(pillDelayTimer);
      clearVideoSource();
      fallbackImg.removeAttribute('src');
      layer.remove();
    },
  };
}
