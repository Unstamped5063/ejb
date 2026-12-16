import * as THREE from 'three';
import Lenis from 'lenis';
import { createAtmosphereState, sampleAtmosphere } from './palettes.js';
import { createSkyDome } from './SkyDome.js';
import { createSnowParticles } from './SnowParticles.js';
import { MemoryPortal } from './MemoryPortal.js';
import { diagLog } from '../utils/diag.js';

const SCENE_STEP_Z = 18.0;
const FOCUS_DIST = 7.4;

function applySceneDwell(rawFloat, maxIndex) {
  const clamped = Math.max(0, Math.min(maxIndex, rawFloat));
  const i = Math.floor(clamped);
  if (i >= maxIndex) return maxIndex;
  const f = clamped - i;
  const smoother = f * f * f * (f * (f * 6 - 15) + 10);
  return i + f * 0.18 + smoother * 0.82;
}

function easeInOutCubic(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

export function canCreateWebGL() {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2') || canvas.getContext('webgl');
    return Boolean(gl);
  } catch {
    return false;
  }
}

export class JourneyEngine {
  constructor({
    canvasContainer,
    scrollSpacer,
    onFrameState,
    isOverlayOpaqueForScene,
    onContextLostPermanent,
  }) {
    this.canvasContainer = canvasContainer;
    this.scrollSpacer = scrollSpacer;
    this.onFrameState = onFrameState;
    this.isOverlayOpaqueForScene = isOverlayOpaqueForScene || (() => false);
    this.onContextLostPermanent = onContextLostPermanent || null;

    this.isMobile = window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
    this.pixelRatio = Math.min(window.devicePixelRatio || 1, 2.0);
    this.viewportW = canvasContainer.clientWidth || window.innerWidth;
    this.viewportH = canvasContainer.clientHeight || window.innerHeight;
    this.maxScroll = 1;

    this.scenes = [];
    this.portals = [];
    this.cameraCurve = null;
    this.lookCurve = null;

    this.unlocked = false;
    this.unlockAnimating = false;
    this.unlockStartTime = 0;
    this.unlockProgress = 0;

    this.rawSceneFloat = 0;
    this.smoothSceneFloat = 0;
    this.prevSceneFloat = 0;
    this.scrollVelocity = 0;
    this.lastLoadedCenter = -999;

    this.prefetchRunning = false;
    this.prefetchGen = 0;
    this.contextLost = false;
    this.contextLostTimer = null;

    this.pointer = { x: 0, y: 0, smoothX: 0, smoothY: 0 };
    this.atmosphere = createAtmosphereState();

    this.lenis = null;
    this.rafId = null;
    this.lastFrameNow = 0;
    this.clock = new THREE.Clock();
    this.disposed = false;

    this._initRenderer();
    this._initBaseWorld();
    this._bindEvents();
    this._startLoop();
  }

  _initRenderer() {
    this.renderer = new THREE.WebGLRenderer({
      antialias: !this.isMobile,
      alpha: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(this.pixelRatio);
    this.renderer.setSize(this.viewportW, this.viewportH);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.canvasContainer.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2(this.atmosphere.fog.getHex(), 0.0145);

    this.camera = new THREE.PerspectiveCamera(
      this.isMobile ? 54 : 48,
      this.viewportW / Math.max(1, this.viewportH),
      0.1,
      260
    );
    this.camera.position.set(0, 0.55, 13.5);
    this.camera.lookAt(0, 0.55, 0);
  }

  _initBaseWorld() {
    this.skyDome = createSkyDome();
    this.scene.add(this.skyDome.mesh);

    this.snow = createSnowParticles({ isMobile: this.isMobile });
    this.scene.add(this.snow.points);
  }

  loadScenes(scenes, { preloadWindow = true } = {}) {
    this._clearPortals();
    this.scenes = scenes;

    const camPoints = [];
    const lookPoints = [];

    for (let i = 0; i < scenes.length; i++) {
      const z = -i * SCENE_STEP_Z;
      const x = Math.sin(i * 0.65) * (this.isMobile ? 0.32 : 0.62);
      const y = Math.sin(i * 0.45) * 0.16;

      const portalPos = new THREE.Vector3(x, y, z);
      const camPos = new THREE.Vector3(x, y, z + FOCUS_DIST);
      camPoints.push(camPos);
      lookPoints.push(portalPos);

      const portal = new MemoryPortal(scenes[i], i, portalPos, camPos);
      portal.fitToCamera(this.camera, FOCUS_DIST, this.viewportH);
      this.scene.add(portal.group);
      this.portals.push(portal);
    }

    this.cameraCurve = new THREE.CatmullRomCurve3(camPoints, false, 'catmullrom', 0.42);
    this.lookCurve = new THREE.CatmullRomCurve3(lookPoints, false, 'catmullrom', 0.42);

    this._updateScrollSpacerHeight();
    if (preloadWindow) {
      this._ensureWindowLoaded(0);
    }
  }

  beginUnlockSwoop({ instant = false, initialSceneIndex = 0 } = {}) {
    this.unlocked = true;
    const clampedIndex = Math.max(0, Math.min(Math.max(0, this.scenes.length - 1), initialSceneIndex));
    if (instant) {
      this.unlockAnimating = false;
      this.unlockProgress = 1;
      this._initSmoothScroll();
      if (clampedIndex > 0) {
        this.scrollToScene(clampedIndex, { instant: true });
      }
      this._ensureWindowLoaded(clampedIndex);
      this._startBackgroundPrefetch();
      return;
    }
    this.unlockAnimating = true;
    this.unlockStartTime = performance.now();
    this.unlockProgress = 0;
    this._ensureWindowLoaded(0);
    this._startBackgroundPrefetch();
  }

  scrollToScene(index, { instant = false } = {}) {
    if (!this.scenes.length) return;
    const maxIndex = Math.max(1, this.scenes.length - 1);
    const clamped = Math.max(0, Math.min(this.scenes.length - 1, index));
    this._refreshMaxScroll();
    const targetY = (clamped / maxIndex) * this.maxScroll;

    if (instant) {
      this.rawSceneFloat = clamped;
      this.smoothSceneFloat = clamped;
      this.prevSceneFloat = clamped;
      if (this.lenis) {
        this.lenis.scrollTo(targetY, { immediate: true });
      } else {
        window.scrollTo(0, targetY);
      }
      return;
    }

    if (this.lenis) {
      this.lenis.scrollTo(targetY, { duration: 1.05 });
    } else {
      window.scrollTo({ top: targetY, behavior: 'smooth' });
    }
  }

  _initSmoothScroll() {
    if (this.lenis) return;
    document.body.classList.remove('locked');
    window.scrollTo(0, 0);
    this._refreshMaxScroll();

    this.lenis = new Lenis({
      duration: 1.15,
      easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)),
      smoothWheel: true,
      syncTouch: false, // Preserve silky native iOS/Android touch momentum
      wheelMultiplier: 0.9,
    });
  }

  _refreshMaxScroll() {
    const docHeight = document.documentElement.scrollHeight;
    const winH = window.innerHeight || this.viewportH;
    this.maxScroll = Math.max(1, docHeight - winH);
  }

  _updateScrollSpacerHeight() {
    if (!this.scrollSpacer) return;
    const perSceneVh = this.isMobile ? 112 : 120;
    const totalVh = Math.max(1, this.scenes.length - 1) * perSceneVh + 100;
    this.scrollSpacer.style.height = `${totalVh}vh`;
    this._refreshMaxScroll();
    if (this.lenis) {
      this.lenis.resize();
    }
  }

  async preloadScene(index = 0) {
    const portal = this.portals[index];
    if (!portal) return;
    const maxAnisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    await portal.ensureLoaded(this.camera, FOCUS_DIST, maxAnisotropy, this.viewportH, {
      isMobile: this.isMobile,
    });
  }

  fitPortal(portal) {
    if (!portal) return;
    portal.fitToCamera(this.camera, FOCUS_DIST, this.viewportH);
  }

  _ensureWindowLoaded(centerIndex) {
    if (!this.portals.length || centerIndex === this.lastLoadedCenter) return;
    this.lastLoadedCenter = centerIndex;

    const maxAnisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    // Tight GPU texture residency on mobile (max 5 textures ~= 35-45 MB VRAM) so iOS/Android
    // never exhaust WebGL memory, while decrypted Blob URLs stay warm in MediaVault RAM.
    const loadOffsets = this.isMobile ? [0, 1, -1, 2, -2] : [0, 1, 2, -1, 3, -2];
    const maxGpuDist = this.isMobile ? 2 : 4;

    // 1. Abort unfinished in-flight video downloads the user scrolled past (or far away when
    //    the newly active scene still needs to download its photo from the network).
    const activeNeedsPhoto = !this.portals[centerIndex]?.resolvedMediaUrl;
    for (let i = 0; i < this.portals.length; i++) {
      const dist = Math.abs(i - centerIndex);
      if (this.portals[i].sceneData.mediaType === 'video') {
        const scrolledPast = centerIndex > i + 1;
        const farWhileLoadingActive = dist > 1 && activeNeedsPhoto;
        if (scrolledPast || farWhileLoadingActive) {
          this.portals[i].abortInFlightVideo();
        }
      }
      if (dist > maxGpuDist && this.portals[i].loadState !== 'idle') {
        this.portals[i].releaseGpuTexture();
      }
    }

    // 2. Load visible/neighbor photos & video posters with disciplined priority:
    //    when actively on a video scene, demote off-screen neighbor photos to 'low'
    //    so active video chunks get 100% exclusive bandwidth.
    const activeIsVideo = this.portals[centerIndex]?.sceneData?.mediaType === 'video';
    for (const offset of loadOffsets) {
      const idx = centerIndex + offset;
      if (idx >= 0 && idx < this.portals.length) {
        const priority = activeIsVideo
          ? (offset === 0 ? 'high' : 'low')
          : (Math.abs(offset) <= 1 ? 'high' : 'low');
        this.portals[idx].ensureLoaded(this.camera, FOCUS_DIST, maxAnisotropy, this.viewportH, {
          isMobile: this.isMobile,
          priority,
        });
      }
    }

    // 3. If the next scene is a streamable encrypted video, warm ONLY its Chunk 0 once visible photos finish
    const nextPortal = this.portals[centerIndex + 1];
    if (
      nextPortal &&
      nextPortal.sceneData.mediaType === 'video' &&
      !nextPortal.sceneData.isNativeMedia &&
      !nextPortal.resolvedVideoUrl
    ) {
      const expectedCenter = centerIndex;
      const waitIdle = nextPortal.sceneData.waitForHighPriorityIdle
        ? nextPortal.sceneData.waitForHighPriorityIdle()
        : Promise.resolve();
      waitIdle.then(() => {
        if (!this.disposed && Math.abs(this.lastLoadedCenter - (expectedCenter + 1)) <= 1) {
          nextPortal.ensureVideoLeadChunkLoaded().catch(() => {});
        }
      });
    }
  }

  /**
   * Quietly pre-warms upcoming photos and videos in strict reading order
   * (1 at a time, yielding to visible loads so scrolling stays snappy).
   */
  _startBackgroundPrefetch() {
    if (this.prefetchRunning || this.disposed || !this.portals.length) return;
    this.prefetchRunning = true;
    const gen = ++this.prefetchGen;
    const attemptedMedia = new Set();
    const attemptedChunks = new Set();

    const pauseBetween = () => new Promise((resolve) => setTimeout(resolve, 60));

    const runQueue = async () => {
      try {
        // Native media mode: warm immediate photos (+0..+4), then videos in reading order
        // into the browser's native HTTP disk cache, then remaining photos.
        if (this.portals[0]?.sceneData?.isNativeMedia) {
          const activeStart = Math.max(0, Math.min(this.portals.length - 1, Math.round(this.smoothSceneFloat)));
          const order = [];
          for (let i = activeStart; i < this.portals.length; i++) order.push(i);
          for (let i = activeStart - 1; i >= 0; i--) order.push(i);

          // Step 1: immediate upcoming photos/posters (+0..+4)
          for (let offset = 0; offset <= 4; offset++) {
            const idx = activeStart + offset;
            if (idx >= this.portals.length || this.disposed || gen !== this.prefetchGen) break;
            attemptedMedia.add(idx);
            await this.portals[idx].prefetchBlobOnly().catch(() => {});
            await pauseBetween();
          }

          // Step 2: reading-order photos + native MP4 video warming (abortable on arrival)
          for (const idx of order) {
            if (this.disposed || gen !== this.prefetchGen) break;
            const p = this.portals[idx];
            if (!attemptedMedia.has(idx)) {
              attemptedMedia.add(idx);
              await p.prefetchBlobOnly().catch(() => {});
              await pauseBetween();
            }
            if (
              p.sceneData.mediaType === 'video' &&
              p.sceneData.prewarmNativeVideo &&
              !p.sceneData.isNativeWarmed?.() &&
              Math.round(this.smoothSceneFloat) !== idx
            ) {
              await p.sceneData.prewarmNativeVideo().catch(() => {});
              await pauseBetween();
            }
          }
          if (!this.disposed && gen === this.prefetchGen) {
            diagLog('PF-DONE native photos + videos warmed');
          }
          return;
        }

        while (!this.disposed && gen === this.prefetchGen) {
          // Always yield to high-priority visible/neighbor photos or active video playback first
          const waitIdle = this.portals[0]?.sceneData?.waitForHighPriorityIdle;
          if (waitIdle) {
            await waitIdle();
          }
          if (this.disposed || gen !== this.prefetchGen) break;

          const active = Math.max(0, Math.min(this.portals.length - 1, Math.round(this.smoothSceneFloat)));

          // Build strict forward-first reading order starting from current scene
          const order = [];
          for (let i = active; i < this.portals.length; i++) order.push(i);
          for (let i = active - 1; i >= 0; i--) order.push(i);

          // Phase 1: Immediate upcoming photos & posters (+0..+5) first so scrolling is always instant
          let didWork = false;
          for (let offset = 0; offset <= 5; offset++) {
            const idx = active + offset;
            if (idx >= this.portals.length) break;
            const p = this.portals[idx];
            if (!p.resolvedMediaUrl && !attemptedMedia.has(idx) && (p.sceneData.mediaType !== 'video' || p.sceneData.hasPoster)) {
              attemptedMedia.add(idx);
              try {
                await p.prefetchBlobOnly();
              } catch (err) {
                diagLog(`PF-IMG-ERR #${p.sceneData.id} ${err?.code || err?.message || ''}`);
              }
              didWork = true;
              break;
            }
          }
          if (didWork) {
            await pauseBetween();
            continue;
          }

          // Phase 2: Strict forward reading order — warms upcoming photos AND all 2-second
          // chunks (0..N) of the next upcoming video one ~200 KB chunk at a time, yielding
          // between chunks to any high-priority visible photo so scrolling stays snappy
          // AND videos arrive fully buffered in RAM with zero stutter!
          for (const idx of order) {
            const p = this.portals[idx];
            if (!p.resolvedMediaUrl && !attemptedMedia.has(idx) && (p.sceneData.mediaType !== 'video' || p.sceneData.hasPoster)) {
              attemptedMedia.add(idx);
              try {
                await p.prefetchBlobOnly();
              } catch (err) {
                diagLog(`PF-IMG-ERR #${p.sceneData.id} ${err?.code || err?.message || ''}`);
              }
              didWork = true;
              break;
            }
            if (p.sceneData.mediaType === 'video') {
              if (p.sceneData.stream && p.sceneData.loadStreamChunk) {
                const total = p.sceneData.stream.chunks.length;
                for (let c = 0; c < total; c++) {
                  const cKey = `${idx}:${c}`;
                  if (p.sceneData.hasCachedStreamChunk?.(c) || attemptedChunks.has(cKey)) continue;
                  attemptedChunks.add(cKey);
                  try {
                    await p.sceneData.loadStreamChunk(c, { priority: 'low' });
                  } catch (err) {
                    if (err?.code === 'ABORTED') {
                      attemptedChunks.delete(cKey);
                    } else {
                      diagLog(`PF-VID-ERR #${p.sceneData.id}#${c} ${err?.code || err?.message || ''}`);
                    }
                  }
                  didWork = true;
                  break;
                }
                if (didWork) break;
              } else if (!p.resolvedVideoUrl && !attemptedChunks.has(`${idx}:full`)) {
                attemptedChunks.add(`${idx}:full`);
                try {
                  await p.ensureVideoLoaded({ priority: 'low' });
                } catch (err) {
                  if (err?.code === 'ABORTED') {
                    attemptedChunks.delete(`${idx}:full`);
                  }
                }
                didWork = true;
                break;
              }
            }
          }

          if (!didWork) {
            diagLog('PF-DONE all photos + video chunks warmed');
            break;
          }
          await pauseBetween();
        }
      } finally {
        if (gen === this.prefetchGen) {
          this.prefetchRunning = false;
        }
      }
    };

    // Start promptly after unlock swoop begins so Video 1 is ready well before user reaches it
    setTimeout(() => {
      if (!this.disposed && gen === this.prefetchGen) {
        runQueue();
      }
    }, 300);
  }

  _bindEvents() {
    this._onResize = () => {
      const prevW = this.viewportW;
      const nextW = this.canvasContainer.clientWidth || window.innerWidth;
      const nextH = this.canvasContainer.clientHeight || window.innerHeight;
      const widthChanged = Math.abs(nextW - prevW) > 1;
      const maxIndex = Math.max(0, this.scenes.length - 1);
      const savedProgress = this.unlocked && maxIndex > 0
        ? Math.max(0, Math.min(1, this.rawSceneFloat / maxIndex))
        : null;

      this.viewportW = nextW;
      this.viewportH = nextH;
      this.isMobile = window.matchMedia('(max-width: 768px), (pointer: coarse)').matches;
      this.pixelRatio = Math.min(window.devicePixelRatio || 1, 2.0);
      this.camera.fov = this.isMobile ? 54 : 48;
      this.camera.aspect = nextW / Math.max(1, nextH);
      this.camera.updateProjectionMatrix();
      this.renderer.setPixelRatio(this.pixelRatio);
      this.renderer.setSize(nextW, nextH);

      for (const portal of this.portals) {
        portal.fitToCamera(this.camera, FOCUS_DIST, nextH);
      }
      this._updateScrollSpacerHeight();

      // Preserve exact scene progress across orientation changes / real resizes
      // without touching native touch momentum during minor iOS address-bar height shifts
      if (widthChanged && savedProgress !== null) {
        const targetY = savedProgress * this.maxScroll;
        if (this.lenis) {
          this.lenis.scrollTo(targetY, { immediate: true });
        } else {
          window.scrollTo(0, targetY);
        }
        this.rawSceneFloat = savedProgress * maxIndex;
        const snapped = applySceneDwell(this.rawSceneFloat, maxIndex);
        this.smoothSceneFloat = snapped;
        this.prevSceneFloat = snapped;
      }
    };

    this._onOrientationChange = () => {
      // iOS Safari updates final viewport dimensions one tick after orientationchange
      setTimeout(() => {
        if (!this.disposed) this._onResize();
      }, 120);
    };

    this._onPointerMove = (e) => {
      if (this.isMobile) return;
      this.pointer.x = (e.clientX / Math.max(1, this.viewportW)) * 2 - 1;
      this.pointer.y = -(e.clientY / Math.max(1, this.viewportH)) * 2 + 1;
    };

    this._onContextLost = (e) => {
      e.preventDefault();
      this.contextLost = true;
      diagLog('WEBGL context lost');
      clearTimeout(this.contextLostTimer);
      // If mobile OS revokes WebGL permanently, gracefully switch to 2D Calm at current scene
      this.contextLostTimer = setTimeout(() => {
        if (this.contextLost && !this.disposed && this.onContextLostPermanent) {
          diagLog('WEBGL context lost permanent -> 2D Calm');
          this.onContextLostPermanent();
        }
      }, 1500);
    };

    this._onContextRestored = () => {
      this.contextLost = false;
      diagLog('WEBGL context restored');
      clearTimeout(this.contextLostTimer);
      for (const portal of this.portals) {
        portal.releaseGpuTexture();
      }
      this.lastLoadedCenter = -999;
      if (this.unlocked && this.portals.length) {
        const active = Math.max(0, Math.min(this.portals.length - 1, Math.round(this.smoothSceneFloat)));
        this._ensureWindowLoaded(active);
      }
    };

    window.addEventListener('resize', this._onResize, { passive: true });
    window.addEventListener('orientationchange', this._onOrientationChange, { passive: true });
    window.addEventListener('pointermove', this._onPointerMove, { passive: true });
    this.renderer.domElement.addEventListener('webglcontextlost', this._onContextLost, false);
    this.renderer.domElement.addEventListener('webglcontextrestored', this._onContextRestored, false);
  }

  _startLoop() {
    const startCam = new THREE.Vector3(0, 0.55, 13.5);
    const startLook = new THREE.Vector3(0, 0.55, 0);
    const camPos = new THREE.Vector3();
    const lookPos = new THREE.Vector3();

    const tick = (now) => {
      if (this.disposed) return;
      this.rafId = requestAnimationFrame(tick);

      const dt = this.lastFrameNow ? Math.min(0.05, Math.max(0.001, (now - this.lastFrameNow) / 1000)) : 1 / 60;
      this.lastFrameNow = now;

      if (this.lenis) {
        this.lenis.raf(now);
      }

      const elapsed = this.clock.getElapsedTime();

      // Frame-rate-independent damping so 30Hz, 60Hz, and 120Hz ProMotion feel identical
      const pointerAlpha = 1 - Math.exp(-3.2 * dt);
      this.pointer.smoothX += (this.pointer.x - this.pointer.smoothX) * pointerAlpha;
      this.pointer.smoothY += (this.pointer.y - this.pointer.smoothY) * pointerAlpha;

      // Update unlock swoop progress
      if (this.unlockAnimating) {
        const rawT = Math.min(1, (now - this.unlockStartTime) / 1650);
        this.unlockProgress = easeInOutCubic(rawT);
        if (rawT >= 0.45 && !this.lenis) {
          this._initSmoothScroll();
        }
        if (rawT >= 1) {
          this.unlockAnimating = false;
          this.unlockProgress = 1;
        }
      }

      // Compute normalized scroll progress -> magnetized scene float using cached maxScroll
      const maxIndex = Math.max(0, this.scenes.length - 1);
      if (this.unlocked && maxIndex > 0) {
        const scrollY = this.lenis ? this.lenis.scroll : window.scrollY;
        const progress = Math.max(0, Math.min(1, scrollY / this.maxScroll));
        this.rawSceneFloat = progress * maxIndex;
        const targetScene = applySceneDwell(this.rawSceneFloat, maxIndex);
        const scrollAlpha = 1 - Math.exp(-11.5 * dt);
        this.smoothSceneFloat += (targetScene - this.smoothSceneFloat) * scrollAlpha;
      } else {
        this.smoothSceneFloat = 0;
      }

      this.scrollVelocity = (this.smoothSceneFloat - this.prevSceneFloat) / dt;
      this.prevSceneFloat = this.smoothSceneFloat;

      // Interpolate seasonal twilight atmosphere
      sampleAtmosphere(this.smoothSceneFloat, this.scenes, this.atmosphere);
      this.scene.fog.color.copy(this.atmosphere.fog);

      // Position camera along the spline (or swoop from gate lantern into Scene 1)
      if (this.cameraCurve && this.lookCurve && maxIndex > 0) {
        const u = Math.max(0, Math.min(1, this.smoothSceneFloat / maxIndex));
        this.cameraCurve.getPointAt(u, camPos);
        this.lookCurve.getPointAt(u, lookPos);

        if (this.unlockProgress < 1) {
          camPos.lerpVectors(startCam, camPos, this.unlockProgress);
          lookPos.lerpVectors(startLook, lookPos, this.unlockProgress);
        }

        // Whisper-soft ambient stillness + delicate cursor parallax (stays rock-steady while reading)
        const breathX = Math.sin(elapsed * 0.35) * 0.018;
        const breathY = Math.cos(elapsed * 0.48) * 0.014;
        const parallaxScale = this.unlocked ? 0.09 : 0.16;

        this.camera.position.set(
          camPos.x + breathX + this.pointer.smoothX * parallaxScale,
          camPos.y + breathY + this.pointer.smoothY * (parallaxScale * 0.6),
          camPos.z
        );
        this.camera.lookAt(lookPos);
      } else {
        // Pre-unlock quiet winter stillness
        this.camera.position.set(
          startCam.x + Math.sin(elapsed * 0.3) * 0.06 + this.pointer.smoothX * 0.16,
          startCam.y + Math.cos(elapsed * 0.4) * 0.04 + this.pointer.smoothY * 0.1,
          startCam.z
        );
        this.camera.lookAt(startLook);
      }

      // Update muted backdrop and whisper-subtle distant snow
      this.skyDome.update(elapsed, this.camera.position, this.atmosphere);
      this.snow.update(elapsed, this.camera.position, this.scrollVelocity, this.atmosphere, this.pixelRatio);

      // Update portals & find active focused portal
      let activeIndex = Math.round(this.smoothSceneFloat);
      activeIndex = Math.max(0, Math.min(maxIndex, activeIndex));
      let activeFocus = 0;
      let activePortal = null;
      let activeBounds = null;

      if (this.unlocked && this.portals.length) {
        this._ensureWindowLoaded(activeIndex);
      }

      for (let i = 0; i < this.portals.length; i++) {
        const portal = this.portals[i];
        const delta = this.smoothSceneFloat - i; // <0 ahead, 0 focused, >0 passed

        let opacity = 0;
        if (delta > -1.75 && delta < 0.72) {
          if (delta <= 0) {
            // Only the single next photo hints softly in the quiet 3D depth ahead
            opacity = THREE.MathUtils.smoothstep(delta, -1.75, -0.42) * 0.35 +
              THREE.MathUtils.smoothstep(delta, -0.75, 0) * 0.65;
          } else {
            // Smooth dissolve as the photo glides past you
            opacity = 1 - THREE.MathUtils.smoothstep(delta, 0.14, 0.7);
          }
        }
        // Keep portals hidden before unlock swoop begins
        opacity *= this.unlockProgress;

        const focus = Math.exp(-(delta * delta) / 0.15) * this.unlockProgress;
        // Keep WebGL poster solid until the DOM video/image overlay is fully opaque & decoded
        const hideInterior =
          focus > 0.85 &&
          (portal.sceneData.mediaType === 'video' || portal.needsDomFallback) &&
          this.isOverlayOpaqueForScene(portal.sceneData.id);

        portal.update(elapsed, focus, opacity, this.atmosphere, hideInterior);

        if (i === activeIndex) {
          activeFocus = focus;
          activePortal = portal;
        }
      }

      if (this.contextLost) return;

      this.renderer.render(this.scene, this.camera);

      if (activePortal && activeFocus > 0.25) {
        activeBounds = activePortal.projectScreenBounds(
          this.camera,
          this.viewportW,
          this.viewportH
        );
      }

      if (this.onFrameState) {
        this.onFrameState({
          unlocked: this.unlocked,
          unlockProgress: this.unlockProgress,
          sceneFloat: this.smoothSceneFloat,
          activeIndex,
          activeFocus,
          activeScene: this.scenes[activeIndex] || null,
          activePortal,
          activeBounds,
          totalScenes: this.scenes.length,
        });
      }
    };

    this.rafId = requestAnimationFrame(tick);
  }

  _clearPortals() {
    for (const portal of this.portals) {
      this.scene.remove(portal.group);
      portal.dispose();
    }
    this.portals = [];
    this.lastLoadedCenter = -999;
  }

  dispose() {
    this.disposed = true;
    this.prefetchGen++;
    this.prefetchRunning = false;
    clearTimeout(this.contextLostTimer);
    if (this.rafId) cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this._onResize);
    window.removeEventListener('orientationchange', this._onOrientationChange);
    window.removeEventListener('pointermove', this._onPointerMove);
    this.renderer.domElement.removeEventListener('webglcontextlost', this._onContextLost);
    this.renderer.domElement.removeEventListener('webglcontextrestored', this._onContextRestored);
    if (this.lenis) {
      this.lenis.destroy();
      this.lenis = null;
    }
    this._clearPortals();
    if (this.skyDome) this.skyDome.dispose();
    if (this.snow) this.snow.dispose();
    this.renderer.dispose();
    if (this.renderer.domElement.parentNode) {
      this.renderer.domElement.parentNode.removeChild(this.renderer.domElement);
    }
  }
}
