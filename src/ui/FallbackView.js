import { diagLog } from '../utils/diag.js';
import { attachStreamingVideo, canUseStreamingMse } from '../crypto/streamVideo.js';
import { createNativeVideoPreload } from './nativeVideoPreload.js';

/**
 * Default 2D Calm Keepsake view, with an optional switch to the 3D journey.
 *
 * Uses IntersectionObserver to progressively decrypt upcoming encrypted photos
 * and videos ahead of scroll while releasing far-away ephemeral Blob URLs to
 * keep mobile memory and cellular bandwidth light.
 */
export function createFallbackView({
  container,
  scenes,
  headerLabel,
  onSwitchTo3D,
  canUse3D,
  initialSceneIndex = 0,
  onActiveSceneChange,
}) {
  const root = document.createElement('main');
  root.className = 'fallback-journey';

  const brandLabel = headerLabel || scenes[0]?.chapterLabel || 'Happy Holidays';
  const topbar = document.createElement('header');
  topbar.className = 'fallback-topbar';
  const brandSpan = document.createElement('span');
  brandSpan.className = 'fallback-brand';
  brandSpan.textContent = brandLabel;
  topbar.appendChild(brandSpan);
  if (canUse3D) {
    const btn3d = document.createElement('button');
    btn3d.type = 'button';
    btn3d.className = 'hud-mode-btn fallback-3d-btn';
    btn3d.textContent = '3D Journey';
    btn3d.addEventListener('click', async () => {
      btn3d.disabled = true;
      btn3d.textContent = 'Loading 3D…';
      try {
        await onSwitchTo3D();
      } catch {
        diagLog('3D unavailable');
        btn3d.textContent = 'Retry 3D';
        btn3d.disabled = false;
      }
    });
    topbar.appendChild(btn3d);
  }
  root.appendChild(topbar);

  const list = document.createElement('div');
  list.className = 'fallback-scenes';
  root.appendChild(list);

  const entries = [];
  const nativeVideos = [];
  const isTouchDevice = () => window.matchMedia('(pointer: coarse)').matches;
  let preferSound = true;
  let userUnlockedAudio = false;
  let destroyed = false;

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
    for (const item of entries) {
      applyObjectPosition(item.mediaEl, item.scene.objectPosition);
    }
  };
  window.addEventListener('resize', onViewportResize, { passive: true });
  window.addEventListener('orientationchange', onViewportResize, { passive: true });

  function syncItemSoundUi(item) {
    if (!item.soundBtn) return;
    const isUnmuted = !item.mediaEl.muted;
    item.soundBtn.classList.toggle('is-unmuted', isUnmuted);
    item.soundBtn.querySelector('.sound-label').textContent = isUnmuted ? 'Sound on' : 'Tap for sound';
    item.soundBtn.setAttribute('aria-pressed', String(isUnmuted));
  }

  function showItemPlayPrompt(item, show) {
    if (!item.tapIndicator) return;
    if (show) {
      clearTimeout(item.indicatorTimer);
      item.tapIndicator.textContent = '▶';
      item.tapIndicator.classList.remove('is-flashing');
      item.tapIndicator.classList.add('is-paused-prompt');
    } else {
      item.tapIndicator.classList.remove('is-paused-prompt');
    }
  }

  function flashItemTapIndicator(item, symbol) {
    if (!item.tapIndicator) return;
    item.tapIndicator.classList.remove('is-paused-prompt');
    item.tapIndicator.textContent = symbol;
    item.tapIndicator.classList.add('is-flashing');
    clearTimeout(item.indicatorTimer);
    item.indicatorTimer = setTimeout(() => {
      item.tapIndicator.classList.remove('is-flashing');
    }, 650);
  }

  function playItemVideo(item) {
    const vid = item.mediaEl;
    // A jump can focus a buffered clip before its poster mounts. loadEntryMedia
    // retries autoplay after mounting so an earlier play cannot pause the new one.
    if (item.state !== 'loaded' || !vid.src || item.userPaused) return;
    if (item.scene.isNativeMedia && !nativePreload.canAutoplay(vid)) {
      item.decryptingPill.classList.add('is-visible');
      return;
    }
    item.decryptingPill.classList.remove('is-visible');
    const playGen = item.gen;
    const shouldTryUnmuted = vid.dataset.hasAudio === 'true' && preferSound && (!isTouchDevice() || userUnlockedAudio);
    vid.muted = !shouldTryUnmuted;
    syncItemSoundUi(item);
    vid.play().then(() => {
      if (destroyed || playGen !== item.gen || !item.article.classList.contains('is-in-view')) {
        vid.pause();
        return;
      }
      showItemPlayPrompt(item, false);
      syncItemSoundUi(item);
    }).catch((err) => {
      if (err?.name === 'AbortError' || destroyed || playGen !== item.gen || !item.article.classList.contains('is-in-view') || item.userPaused) {
        return;
      }
      if (!vid.muted) {
        vid.muted = true;
        syncItemSoundUi(item);
        vid.play().then(() => showItemPlayPrompt(item, false)).catch(() => {
          item.userPaused = true;
          showItemPlayPrompt(item, true);
        });
      } else {
        item.userPaused = true;
        showItemPlayPrompt(item, true);
      }
    });
  }

  async function loadEntryMedia(item, { priority = 'high' } = {}) {
    if (destroyed || item.state === 'loading' || item.state === 'loaded') return;
    item.state = 'loading';
    const gen = ++item.gen;
    item.mediaWrap.classList.add('is-loading');

    try {
      if (item.scene.mediaType === 'video') {
        if (item.scene.isNativeMedia && item.scene.mediaUrl) {
          if (item.scene.posterUrl) {
            item.mediaEl.poster = item.scene.posterUrl;
          }
        } else {
          if (item.scene.hasPoster && item.scene.loadPosterUrl) {
            const posterUrl = await item.scene.loadPosterUrl({ priority });
            if (destroyed || gen !== item.gen) return;
            if (posterUrl) {
              item.mediaEl.poster = posterUrl;
              item.mediaWrap.classList.add('is-ready');
            }
          }
          let streamed = false;
          if (item.scene.stream && canUseStreamingMse(item.scene.stream.mimeCodec)) {
            const leadCached = Boolean(
              item.scene.hasCachedStreamChunk?.(0) &&
              (item.scene.stream.chunks.length < 2 || item.scene.hasCachedStreamChunk?.(1))
            );
            if (!leadCached && item.decryptingPill) {
              const lbl = item.decryptingPill.querySelector('.video-decrypting-label');
              if (lbl) lbl.textContent = 'Loading video…';
              item.decryptingPill.classList.add('is-visible');
            }
            try {
              await new Promise((resolve, reject) => {
                item.streamHandle = attachStreamingVideo(item.mediaEl, item.scene, {
                  onChunk0Ready() {
                    resolve();
                  },
                  onError(err) {
                    reject(err);
                  },
                });
              });
              streamed = true;
            } catch {
              if (item.streamHandle) {
                item.streamHandle.cancel();
                item.streamHandle = null;
              }
            }
            if (destroyed || gen !== item.gen) return;
          }
          if (!streamed) {
            if (item.decryptingPill) {
              const lbl = item.decryptingPill.querySelector('.video-decrypting-label');
              if (lbl) lbl.textContent = 'Loading video…';
              item.decryptingPill.classList.add('is-visible');
            }
            const videoUrl = await item.scene.loadMediaUrl({
              priority: 'stream',
              onProgress(p) {
                if (destroyed || gen !== item.gen || !item.decryptingPill) return;
                const lbl = item.decryptingPill.querySelector('.video-decrypting-label');
                if (!lbl) return;
                if (p.phase === 'decrypt') {
                  lbl.textContent = 'Decrypting video…';
                } else if (p.total > 0 && p.ratio > 0) {
                  lbl.textContent = `Loading video ${Math.min(99, Math.round(p.ratio * 100))}%…`;
                }
              },
            });
            if (destroyed || gen !== item.gen) return;
            item.mediaEl.src = videoUrl;
            item.mediaEl.load();
          }
        }
      } else {
        const imgUrl = await item.scene.loadMediaUrl({ priority });
        if (destroyed || gen !== item.gen) return;
        item.mediaEl.fetchPriority = priority;
        item.mediaEl.src = imgUrl;
      }
      item.state = 'loaded';
      item.mediaWrap.classList.remove('is-loading');
      item.mediaWrap.classList.add('is-ready');
      if (item.decryptingPill) {
        item.decryptingPill.classList.remove('is-visible');
      }
      if (item.scene.mediaType === 'video' && item.article.classList.contains('is-in-view')) {
        playItemVideo(item);
      }
    } catch (err) {
      diagLog(`2D-ERR #${item.scene.id} ${err?.code || err?.message || ''}`);
      if (gen === item.gen) {
        item.state = 'idle';
        item.mediaWrap.classList.remove('is-loading');
        if (item.decryptingPill) {
          item.decryptingPill.classList.remove('is-visible');
        }
      }
    }
  }

  function releaseEntryMedia(item, { revokeVault = false, forceClear = false } = {}) {
    if (item.state === 'idle' && !revokeVault && !forceClear) return;
    // Never wipe src/buffer of persistent native <video> elements during scrolling — only pause them!
    if (!forceClear && item.scene.isNativeMedia && item.scene.mediaType === 'video') {
      item.mediaEl.pause();
      return;
    }
    item.gen++;
    item.state = 'idle';
    item.userPaused = false;
    clearTimeout(item.indicatorTimer);
    showItemPlayPrompt(item, false);
    item.mediaWrap.classList.remove('is-loading', 'is-ready');
    if (item.decryptingPill) {
      item.decryptingPill.classList.remove('is-visible');
    }
    if (item.streamHandle) {
      item.streamHandle.cancel();
      item.streamHandle = null;
    }

    if (item.scene.mediaType === 'video') {
      item.mediaEl.pause();
      item.mediaEl.removeAttribute('src');
      item.mediaEl.poster = '';
      item.mediaEl.load();
    } else {
      item.mediaEl.removeAttribute('src');
    }

    if (revokeVault && item.scene.releaseMediaUrl) {
      item.scene.releaseMediaUrl();
    }
  }

  function syncProgressiveWindow(centerIndex) {
    for (let i = 0; i < entries.length; i++) {
      const dist = Math.abs(i - centerIndex);
      if (dist <= 1) {
        loadEntryMedia(entries[i], { priority: dist === 0 ? 'high' : 'low' });
      } else if (dist > 6) {
        releaseEntryMedia(entries[i]);
      }
    }
  }

  const preloadObserver = new IntersectionObserver(
    (obsEntries) => {
      if (destroyed) return;
      for (const entry of obsEntries) {
        const idx = Number(entry.target.dataset.sceneIndex);
        const item = entries[idx];
        if (!item) continue;
        if (entry.isIntersecting) {
          loadEntryMedia(item, { priority: 'high' });
          if (!item.scene.isNativeMedia) syncProgressiveWindow(idx);
        } else if (item.scene.isNativeMedia && item.scene.mediaType === 'image' && !item.mediaEl.complete) {
          releaseEntryMedia(item);
        }
      }
    },
    { rootMargin: '280px 0px 380px 0px', threshold: 0.01 }
  );

  const playObserver = new IntersectionObserver(
    (obsEntries) => {
      if (destroyed) return;
      for (const entry of obsEntries) {
        const focused = entry.isIntersecting && entry.intersectionRatio >= 0.45;
        entry.target.classList.toggle('is-in-view', focused);
        const idx = Number(entry.target.dataset.sceneIndex);
        if (focused && entries[idx]) {
          nativePreload.focus(idx);
          onActiveSceneChange?.(idx);
        }
        const item = entries[idx];
        if (!item || item.scene.mediaType !== 'video') continue;

        const vid = item.mediaEl;
        if (focused && vid.src) {
          if (item.scene.isNativeMedia && vid.error) vid.load();
          playItemVideo(item);
        } else {
          vid.pause();
          item.decryptingPill.classList.remove('is-visible');
        }
      }
    },
    { threshold: 0.45 }
  );

  scenes.forEach((scene, idx) => {
    const article = document.createElement('article');
    article.className = `fallback-scene chapter-${scene.chapterId}${scene.isFinale ? ' is-finale' : ''}`;
    article.dataset.sceneIndex = String(idx);

    const meta = document.createElement('div');
    meta.className = 'fallback-meta';
    const chapterSpan = document.createElement('span');
    chapterSpan.className = 'fallback-chapter';
    chapterSpan.textContent = scene.chapterLabel && scene.chapterLabel !== brandLabel ? scene.chapterLabel : '';
    const indexSpan = document.createElement('span');
    indexSpan.className = 'fallback-index';
    indexSpan.textContent = `${String(idx + 1).padStart(2, '0')} / ${String(scenes.length).padStart(2, '0')}`;
    meta.appendChild(chapterSpan);
    meta.appendChild(indexSpan);
    article.appendChild(meta);

    const mediaWrap = document.createElement('div');
    mediaWrap.className = 'fallback-media-frame';
    const initialAspect = scene.aspect || (scene.mediaType === 'video' ? 9 / 16 : 4 / 3);
    mediaWrap.style.setProperty('--media-aspect', String(initialAspect));

    let mediaEl;
    let soundBtn = null;
    let decryptingPill = null;
    let tapIndicator = null;

    const item = {
      scene,
      article,
      mediaWrap,
      mediaEl: null,
      soundBtn: null,
      decryptingPill: null,
      tapIndicator: null,
      streamHandle: null,
      indicatorTimer: null,
      userPaused: false,
      state: 'idle',
      gen: 0,
    };

    if (scene.mediaType === 'video') {
      const video = document.createElement('video');
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.muted = true;
      video.setAttribute('muted', '');
      video.loop = true;
      video.preload = 'auto';
      if (scene.isNativeMedia) nativeVideos.push({ index: idx, scene, video });
      video.dataset.hasAudio = String(Boolean(scene.hasAudio));
      video.className = 'fallback-video';
      applyObjectPosition(video, scene.objectPosition);
      video.addEventListener('playing', () => {
        item.decryptingPill.classList.remove('is-visible');
        diagLog(`2D #${scene.id} playing ${video.videoWidth}x${video.videoHeight}`);
      });
      video.addEventListener('waiting', () => {
        diagLog(`2D #${scene.id} waiting t=${video.currentTime.toFixed(1)}`);
      });
      video.addEventListener('loadedmetadata', () => {
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          mediaWrap.style.setProperty('--media-aspect', String(video.videoWidth / video.videoHeight));
        }
      });
      video.addEventListener('click', () => {
        if (!video.src) return;
        if (video.paused) {
          item.userPaused = false;
          showItemPlayPrompt(item, false);
          if (scene.hasAudio && preferSound) {
            userUnlockedAudio = true;
            video.muted = false;
            video.volume = 1;
            syncItemSoundUi(item);
          }
          video.play().then(() => syncItemSoundUi(item)).catch(() => {
            video.muted = true;
            syncItemSoundUi(item);
            video.play().catch(() => {});
          });
          flashItemTapIndicator(item, '▶');
        } else {
          item.userPaused = true;
          video.pause();
          flashItemTapIndicator(item, '❚❚');
        }
      });
      mediaWrap.appendChild(video);
      mediaEl = video;

      decryptingPill = document.createElement('div');
      decryptingPill.className = 'video-decrypting-pill';
      decryptingPill.setAttribute('aria-live', 'polite');
      decryptingPill.innerHTML = '<span class="video-decrypting-dot" aria-hidden="true"></span><span class="video-decrypting-label">Loading video…</span>';
      mediaWrap.appendChild(decryptingPill);

      tapIndicator = document.createElement('div');
      tapIndicator.className = 'video-tap-indicator';
      tapIndicator.setAttribute('aria-hidden', 'true');
      mediaWrap.appendChild(tapIndicator);

      if (scene.hasAudio) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'video-sound-pill fallback-sound-pill';
        btn.setAttribute('aria-label', 'Toggle video sound');
        btn.setAttribute('aria-pressed', 'false');
        btn.innerHTML = '<span class="sound-wave" aria-hidden="true"><i></i><i></i><i></i></span><span class="sound-label">Tap for sound</span>';
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          preferSound = video.muted;
          if (preferSound) userUnlockedAudio = true;
          video.muted = !preferSound;
          if (!video.muted) video.volume = 1;
          syncItemSoundUi(item);
          if (video.src) {
            item.userPaused = false;
            showItemPlayPrompt(item, false);
            video.play().then(() => syncItemSoundUi(item)).catch(() => {});
          }
        });
        mediaWrap.appendChild(btn);
        soundBtn = btn;
      }
    } else {
      const img = document.createElement('img');
      img.decoding = 'async';
      img.alt = scene.chapterLabel || `Memory ${scene.id}`;
      img.className = 'fallback-img';
      applyObjectPosition(img, scene.objectPosition);
      img.addEventListener('load', () => {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          mediaWrap.style.setProperty('--media-aspect', String(img.naturalWidth / img.naturalHeight));
        }
      });
      mediaWrap.appendChild(img);
      mediaEl = img;
    }

    item.mediaEl = mediaEl;
    item.soundBtn = soundBtn;
    item.decryptingPill = decryptingPill;
    item.tapIndicator = tapIndicator;

    article.appendChild(mediaWrap);

    if (scene.text && scene.text.trim()) {
      const p = document.createElement('p');
      p.className = 'fallback-caption';
      p.textContent = scene.text;
      article.appendChild(p);
    }

    list.appendChild(article);
    entries.push(item);

    preloadObserver.observe(article);
    playObserver.observe(article);
  });

  const startIndex = Math.max(0, Math.min(Math.max(0, entries.length - 1), initialSceneIndex));
  const nativePreload = createNativeVideoPreload(nativeVideos, (index) => {
    const item = entries[index];
    if (!destroyed && item.mediaEl.paused && item.article.classList.contains('is-in-view')) {
      playItemVideo(item);
    }
  });
  if (entries.length > 0) {
    syncProgressiveWindow(startIndex);
    const isNative = Boolean(entries[0].scene.isNativeMedia);
    if (isNative) {
      nativePreload.focus(startIndex);
    } else {
      // Encrypted mode: quietly pre-decrypt upcoming photos and ALL streaming video chunks
      setTimeout(async () => {
        const order = [];
        for (let i = startIndex; i < entries.length; i++) order.push(i);
        for (let i = startIndex - 1; i >= 0; i--) order.push(i);

        for (const idx of order) {
          if (destroyed) break;
          const sc = entries[idx].scene;
          try {
            if (sc.waitForHighPriorityIdle) await sc.waitForHighPriorityIdle();
            if (destroyed) break;
            if (sc.mediaType === 'video' && sc.hasPoster && sc.loadPosterUrl) {
              await sc.loadPosterUrl({ priority: 'low' });
            } else if (sc.mediaType !== 'video') {
              await sc.loadMediaUrl({ priority: 'low' });
            }
            if (sc.mediaType === 'video' && sc.stream && sc.loadStreamChunk) {
              for (let c = 0; c < sc.stream.chunks.length && !destroyed; c++) {
                if (sc.hasCachedStreamChunk?.(c)) continue;
                if (sc.waitForHighPriorityIdle) await sc.waitForHighPriorityIdle();
                if (destroyed) break;
                await sc.loadStreamChunk(c, { priority: 'low' });
                await new Promise((r) => setTimeout(r, 60));
              }
            }
          } catch {
            // Retry lazily when scrolled into view
          }
          await new Promise((r) => setTimeout(r, 60));
        }
      }, 450);
    }
  }

  const footer = document.createElement('footer');
  footer.className = 'fallback-footer';
  footer.innerHTML = '<button type="button" class="hud-replay-btn">Back to Start</button>';
  footer.querySelector('button').addEventListener('click', () => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reduced ? 'auto' : 'smooth' });
  });
  root.appendChild(footer);

  document.body.classList.remove('locked');
  container.appendChild(root);

  // Preserve reading position cleanly when toggling from 3D -> 2D Calm (or reset to top)
  if (startIndex > 0 && entries[startIndex]) {
    requestAnimationFrame(() => {
      if (!destroyed && entries[startIndex]) {
        entries[startIndex].article.scrollIntoView({ behavior: 'auto', block: 'center' });
      }
    });
  } else {
    window.scrollTo(0, 0);
  }

  return {
    element: root,
    pauseAll() {
      for (const item of entries) {
        if (item.scene.mediaType === 'video' && !item.mediaEl.paused) {
          item.mediaEl.pause();
        }
      }
    },
    destroy() {
      destroyed = true;
      nativePreload.destroy();
      window.removeEventListener('resize', onViewportResize);
      window.removeEventListener('orientationchange', onViewportResize);
      preloadObserver.disconnect();
      playObserver.disconnect();
      for (const item of entries) {
        // Keep decrypted blobs & stream chunks warm in MediaVault RAM across 2D <-> 3D toggles;
        // full vault wipe & Blob revocation happens on pagehide/beforeunload.
        releaseEntryMedia(item, { revokeVault: false, forceClear: true });
      }
      root.remove();
    },
  };
}
