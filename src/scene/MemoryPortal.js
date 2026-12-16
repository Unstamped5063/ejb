import * as THREE from 'three';
import { diagLog } from '../utils/diag.js';

const PORTAL_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const PORTAL_FRAGMENT = /* glsl */ `
  precision highp float;

  uniform sampler2D uTexture;
  uniform float uHasTexture;
  uniform float uFocus;       // 0 = distant, 1 = centered focus
  uniform float uOpacity;
  uniform float uTime;
  uniform float uAspect;      // width / height of portal
  uniform vec3 uRimColor;
  uniform vec3 uFogColor;
  uniform float uIsVideo;
  uniform float uHideInterior; // 1 when crisp DOM video/fallback overlay covers interior

  varying vec2 vUv;

  float sdRoundedBox(vec2 p, vec2 b, float r) {
    vec2 q = abs(p) - b + r;
    return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
  }

  void main() {
    // Aspect-corrected coordinates for crisp, understated gallery rounded corners
    vec2 p = (vUv - 0.5) * vec2(uAspect, 1.0);
    vec2 halfSize = vec2(uAspect * 0.5, 0.5);
    float radius = min(0.022, min(halfSize.x, halfSize.y) * 0.12);

    float d = sdRoundedBox(p, halfSize - vec2(0.003), radius);
    float mask = smoothstep(0.004, -0.001, d);
    if (mask < 0.005) discard;

    // Whisper-subtle hairline museum border (zero neon glow)
    float border = smoothstep(0.0035, 0.0, abs(d));

    vec3 interior;
    if (uHasTexture > 0.5) {
      vec3 texColor = texture2D(uTexture, vUv).rgb;
      // Distant upcoming photo is softly dimmed into the quiet background;
      // focused photo is 100% true-to-life, untouched natural color.
      interior = mix(mix(texColor * 0.45, uFogColor, 0.52), texColor, smoothstep(0.15, 0.82, uFocus));
    } else {
      interior = mix(uFogColor, uFogColor * 1.35, 0.4);
    }

    vec3 hairline = vec3(1.0, 0.99, 0.97);
    vec3 finalColor = mix(interior, hairline, border * mix(0.06, 0.14, uFocus));

    // When DOM video overlay is aligned seamlessly on top, hide WebGL interior cleanly
    float interiorAlpha = mix(1.0, 0.0, uHideInterior);
    float alpha = mask * max(border * 0.16, interiorAlpha) * uOpacity;

    gl_FragColor = vec4(finalColor, alpha);
    #include <colorspace_fragment>
  }
`;

const AURA_VERTEX = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const AURA_FRAGMENT = /* glsl */ `
  precision mediump float;
  uniform vec3 uColor;
  uniform float uOpacity;
  varying vec2 vUv;
  void main() {
    vec2 centered = (vUv - 0.5) * 2.0;
    float d = length(centered);
    float glow = pow(clamp(1.0 - d, 0.0, 1.0), 2.4);
    gl_FragColor = vec4(uColor, glow * uOpacity);
  }
`;

const _corners = [
  new THREE.Vector3(),
  new THREE.Vector3(),
  new THREE.Vector3(),
  new THREE.Vector3(),
];

export class MemoryPortal {
  constructor(sceneData, index, position, lookTarget) {
    this.sceneData = sceneData;
    this.index = index;
    this.basePosition = position.clone();
    this.lookTarget = lookTarget.clone();

    this.mediaAspect = sceneData.aspect || (sceneData.mediaType === 'video' ? 9 / 16 : 4 / 3);
    this.width = 3.2;
    this.height = 2.4;
    this.yOffset = 0;

    this.loadState = 'idle'; // idle | loading | loaded | fallback
    this.loadGen = 0;
    this.cancelImageLoad = null;
    this.loadPromise = null;
    this.videoGen = 0;
    this.resolvedMediaUrl = null;
    this.resolvedVideoUrl = null;
    this.videoLoadPromise = null;
    this.texture = null;
    this.needsDomFallback = false;

    this.group = new THREE.Group();
    this.group.position.copy(this.basePosition);

    // Soft dark gallery shadow behind the photo for clean depth separation (no glowing halo)
    this.auraGeo = new THREE.PlaneGeometry(1, 1);
    this.auraMat = new THREE.ShaderMaterial({
      vertexShader: AURA_VERTEX,
      fragmentShader: AURA_FRAGMENT,
      uniforms: {
        uColor: { value: new THREE.Color('#020408') },
        uOpacity: { value: 0.45 },
      },
      transparent: true,
      depthWrite: false,
    });
    this.auraMesh = new THREE.Mesh(this.auraGeo, this.auraMat);
    this.auraMesh.position.z = -0.06;
    this.auraMesh.renderOrder = 1;
    this.group.add(this.auraMesh);

    // Main rounded-corner portal plane
    this.planeGeo = new THREE.PlaneGeometry(1, 1);
    this.planeMat = new THREE.ShaderMaterial({
      vertexShader: PORTAL_VERTEX,
      fragmentShader: PORTAL_FRAGMENT,
      uniforms: {
        uTexture: { value: null },
        uHasTexture: { value: 0 },
        uFocus: { value: 0 },
        uOpacity: { value: 1 },
        uTime: { value: 0 },
        uAspect: { value: this.mediaAspect },
        uRimColor: { value: new THREE.Color('#fde68a') },
        uFogColor: { value: new THREE.Color('#0a152e') },
        uIsVideo: { value: sceneData.mediaType === 'video' ? 1 : 0 },
        uHideInterior: { value: 0 },
      },
      transparent: true,
      depthWrite: true,
    });
    this.planeMesh = new THREE.Mesh(this.planeGeo, this.planeMat);
    this.planeMesh.renderOrder = 2;
    this.group.add(this.planeMesh);

    // Orient portal to face gently back along the approaching camera path
    this.group.lookAt(this.lookTarget);
    this.baseQuaternion = this.group.quaternion.clone();
  }

  /**
   * Computes optimal world dimensions so the portal fills the viewport gracefully
   * with zero cropping, zero black bars, and clear room for typography below.
   */
  fitToCamera(camera, focusDistance = 7.4, viewportHeight = window.innerHeight) {
    const fovRad = THREE.MathUtils.degToRad(camera.fov);
    const visH = 2 * Math.tan(fovRad / 2) * focusDistance;
    const visW = visH * camera.aspect;
    const isPortrait = camera.aspect < 0.85;
    const isCompactLandscape = !isPortrait && viewportHeight <= 540;
    const trimmedText = this.sceneData.text ? this.sceneData.text.trim() : '';
    const hasText = trimmedText.length > 0;
    const isLongText = trimmedText.length > 260;
    const isIntroWithLongText = isLongText && this.index === 0;
    const isFinaleWithText = hasText && Boolean(this.sceneData.isFinale);

    let maxW;
    let maxH;
    if (isPortrait) {
      maxW = visW * 0.92;
      if (isIntroWithLongText) {
        maxH = visH * 0.45;
        this.yOffset = visH * 0.175;
      } else if (isLongText) {
        maxH = visH * 0.48;
        this.yOffset = visH * 0.155;
      } else if (isFinaleWithText) {
        maxH = visH * 0.50;
        this.yOffset = visH * 0.145;
      } else if (hasText) {
        maxH = visH * 0.56;
        this.yOffset = visH * 0.115;
      } else {
        maxH = visH * 0.72;
        this.yOffset = visH * 0.015;
      }
    } else if (isCompactLandscape) {
      // Short mobile landscape viewports (e.g. 844x390 / 667x375): reserve clear vertical room
      // above the compact caption and below the topbar so photos never overlap text.
      maxW = Math.min(visW * 0.76, 8.6);
      if (isIntroWithLongText) {
        maxH = visH * 0.48;
        this.yOffset = visH * 0.135;
      } else if (isLongText) {
        maxH = visH * 0.52;
        this.yOffset = visH * 0.115;
      } else if (isFinaleWithText) {
        maxH = visH * 0.50;
        this.yOffset = visH * 0.125;
      } else if (hasText) {
        maxH = visH * 0.60;
        this.yOffset = visH * 0.08;
      } else {
        maxH = visH * 0.76;
        this.yOffset = -visH * 0.015;
      }
    } else {
      maxW = Math.min(visW * 0.80, 9.6);
      if (isIntroWithLongText) {
        maxH = visH * 0.54;
        this.yOffset = visH * 0.145;
      } else if (isLongText) {
        maxH = visH * 0.58;
        this.yOffset = visH * 0.125;
      } else if (isFinaleWithText) {
        maxH = visH * 0.60;
        this.yOffset = visH * 0.115;
      } else if (hasText) {
        maxH = visH * 0.66;
        this.yOffset = visH * 0.088;
      } else {
        maxH = visH * 0.80;
        this.yOffset = 0.0;
      }
    }

    let w = maxW;
    let h = w / this.mediaAspect;
    if (h > maxH) {
      h = maxH;
      w = h * this.mediaAspect;
    }

    this.width = w;
    this.height = h;
    this.planeMesh.scale.set(w, h, 1);
    this.auraMesh.scale.set(w * 1.18, h * 1.18, 1);
    this.planeMat.uniforms.uAspect.value = this.mediaAspect;
  }

  ensureLoaded(
    camera,
    focusDistance,
    maxAnisotropy = 4,
    viewportHeight = window.innerHeight,
    { isMobile = false, priority = 'high' } = {}
  ) {
    if (this.loadState === 'loaded' || this.loadState === 'fallback') {
      return Promise.resolve();
    }
    if (this.loadState === 'loading' && this.loadPromise) {
      return this.loadPromise;
    }
    this.loadState = 'loading';
    const gen = ++this.loadGen;

    const promise = (async () => {
      try {
        if (this.sceneData.mediaType === 'video') {
          if (this.sceneData.hasPoster && this.sceneData.loadPosterUrl) {
            const posterUrl = this.resolvedMediaUrl || (await this.sceneData.loadPosterUrl({ priority }));
            if (gen !== this.loadGen) return;
            if (posterUrl) {
              this.resolvedMediaUrl = posterUrl;
              await this.loadImageTexture(posterUrl, camera, focusDistance, maxAnisotropy, gen, viewportHeight, isMobile, priority);
              return;
            }
          }
          const videoUrl = await this.ensureVideoLoaded({ priority });
          if (gen !== this.loadGen) return;
          if (videoUrl) {
            await this.captureVideoPoster(videoUrl, camera, focusDistance, maxAnisotropy, gen, viewportHeight);
          }
        } else {
          const mediaUrl = this.resolvedMediaUrl || (await this.sceneData.loadMediaUrl({ priority }));
          if (gen !== this.loadGen) return;
          this.resolvedMediaUrl = mediaUrl;
          await this.loadImageTexture(mediaUrl, camera, focusDistance, maxAnisotropy, gen, viewportHeight, isMobile, priority);
        }
      } catch (err) {
        if (gen !== this.loadGen) return;
        diagLog(`PORTAL-ERR #${this.sceneData.id} ${err?.code || err?.message || ''}`);
        // Reset to idle on transient fetch/decode errors so approaching the scene retries cleanly
        this.loadState = 'idle';
      } finally {
        if (this.loadPromise === promise) {
          this.loadPromise = null;
        }
      }
    })();

    this.loadPromise = promise;
    return promise;
  }

  /**
   * Quietly warms the photo/poster into RAM or browser HTTP cache without uploading
   * a GPU texture yet (so scrolling ahead is instant at 0 VRAM cost).
   */
  async prefetchBlobOnly() {
    if (this.sceneData.isNativeMedia) {
      const url = this.sceneData.mediaType === 'video'
        ? this.sceneData.posterUrl
        : this.sceneData.mediaUrl;
      if (!url) return null;
      this.resolvedMediaUrl = url;
      if (this.loadState === 'loaded') return url;
      await new Promise((resolve) => {
        const img = new Image();
        img.decoding = 'async';
        img.onload = () => resolve();
        img.onerror = () => resolve();
        img.src = url;
      });
      return url;
    }
    if (this.resolvedMediaUrl) return this.resolvedMediaUrl;
    if (this.sceneData.mediaType === 'video') {
      if (this.sceneData.hasPoster && this.sceneData.loadPosterUrl) {
        const posterUrl = await this.sceneData.loadPosterUrl({ priority: 'low' });
        if (posterUrl) this.resolvedMediaUrl = posterUrl;
        return posterUrl;
      }
      return null;
    }
    const url = await this.sceneData.loadMediaUrl({ priority: 'low' });
    if (url) this.resolvedMediaUrl = url;
    return url;
  }

  /**
   * Progressively downloads & decrypts the full video .enc blob.
   * Deduplicates against any in-flight MediaVault fetch while still attaching onProgress.
   */
  async ensureVideoLoaded({ onProgress, priority = 'low' } = {}) {
    if (this.sceneData.mediaType !== 'video') return null;
    if (this.resolvedVideoUrl) return this.resolvedVideoUrl;

    const gen = this.videoLoadPromise ? this.videoGen : ++this.videoGen;
    const promise = (async () => {
      try {
        const url = await this.sceneData.loadMediaUrl({ onProgress, priority });
        if (gen !== this.videoGen) return null;
        this.resolvedVideoUrl = url;
        return url;
      } finally {
        if (this.videoLoadPromise === promise) {
          this.videoLoadPromise = null;
        }
      }
    })();

    if (!this.videoLoadPromise) {
      this.videoLoadPromise = promise;
    }
    return promise;
  }

  /**
   * Pre-warms ONLY Chunk 0 (init + first 2s ~= 200 KB) for streamable fMP4 videos
   * so videos start playing instantaneously without starving photos on slower mobile links.
   */
  async ensureVideoLeadChunkLoaded() {
    if (this.sceneData.mediaType !== 'video') return null;
    if (this.sceneData.stream && this.sceneData.loadStreamChunk) {
      if (this.sceneData.hasCachedStreamChunk?.(0)) return true;
      return this.sceneData.loadStreamChunk(0, { priority: 'low' });
    }
    return this.ensureVideoLoaded({ priority: 'low' });
  }

  /**
   * Aborts an unfinished in-flight video download (when user scrolls away) without
   * evicting an already-decrypted video Blob URL or cached stream chunks.
   */
  abortInFlightVideo() {
    if (this.sceneData.mediaType !== 'video') return;
    if (this.sceneData.abortInFlightStream) {
      this.sceneData.abortInFlightStream();
    }
    if (this.resolvedVideoUrl || !this.videoLoadPromise) {
      return;
    }
    this.videoGen++;
    this.videoLoadPromise = null;
    if (this.sceneData.abortInFlightVideo) {
      this.sceneData.abortInFlightVideo();
    }
  }

  releaseVideo() {
    if (this.sceneData.mediaType !== 'video') return;
    this.videoGen++;
    this.videoLoadPromise = null;
    if (this.resolvedVideoUrl) {
      this.resolvedVideoUrl = null;
      if (this.sceneData.releaseVideoUrl) {
        this.sceneData.releaseVideoUrl();
      }
    }
  }

  loadImageTexture(url, camera, focusDistance, maxAnisotropy, gen, viewportHeight, isMobile, priority) {
    return new Promise((resolve) => {
      const img = new Image();
      img.decoding = 'async';
      img.fetchPriority = priority;
      this.cancelImageLoad = () => {
        img.onload = img.onerror = null;
        img.removeAttribute('src');
        resolve();
      };

      img.onload = async () => {
        this.cancelImageLoad = null;
        // Decode off the main-thread paint path to keep 60fps scroll smooth on mobile
        if (typeof img.decode === 'function') {
          try {
            await img.decode();
          } catch {
            // Proceed cleanly if decode() rejects on an already-ready image
          }
        }
        if (gen !== this.loadGen) {
          resolve();
          return;
        }
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          this.mediaAspect = img.naturalWidth / img.naturalHeight;
          this.fitToCamera(camera, focusDistance, viewportHeight);
        }
        const tex = new THREE.Texture(img);
        tex.colorSpace = THREE.SRGBColorSpace;
        if (isMobile) {
          // Disable mipmap pyramid on mobile to save ~33% GPU VRAM and avoid upload hitching
          tex.generateMipmaps = false;
          tex.minFilter = THREE.LinearFilter;
          tex.anisotropy = 1;
        } else {
          tex.anisotropy = maxAnisotropy;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
        }
        tex.magFilter = THREE.LinearFilter;
        tex.needsUpdate = true;

        this.texture = tex;
        this.planeMat.uniforms.uTexture.value = tex;
        this.planeMat.uniforms.uHasTexture.value = 1;
        this.needsDomFallback = false;
        this.loadState = 'loaded';
        resolve();
      };

      img.onerror = () => {
        this.cancelImageLoad = null;
        if (gen !== this.loadGen) {
          resolve();
          return;
        }
        diagLog(`IMG-ERR #${this.sceneData.id}`);
        // Only fall back to DOM <img> if we have a valid resolved URL; otherwise reset to idle for retry
        if (this.resolvedMediaUrl && this.sceneData.mediaType !== 'video') {
          this.needsDomFallback = true;
          this.loadState = 'fallback';
        } else {
          this.loadState = 'idle';
        }
        resolve();
      };

      img.src = url;
    });
  }

  captureVideoPoster(url, camera, focusDistance, maxAnisotropy, gen, viewportHeight = window.innerHeight) {
    return new Promise((resolve) => {
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.preload = 'metadata';

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        video.src = '';
        video.load();
        resolve();
      };

      video.addEventListener('loadeddata', () => {
        if (gen !== this.loadGen) {
          finish();
          return;
        }
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          this.mediaAspect = video.videoWidth / video.videoHeight;
          this.fitToCamera(camera, focusDistance, viewportHeight);
          try {
            const canvas = document.createElement('canvas');
            const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
            canvas.width = Math.max(2, Math.round(video.videoWidth * scale));
            canvas.height = Math.max(2, Math.round(video.videoHeight * scale));
            const ctx = canvas.getContext('2d');
            ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
            const tex = new THREE.CanvasTexture(canvas);
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = maxAnisotropy;
            this.texture = tex;
            this.planeMat.uniforms.uTexture.value = tex;
            this.planeMat.uniforms.uHasTexture.value = 1;
          } catch {
            // Poster capture optional; live DOM video handles playback cleanly
          }
        }
        this.loadState = 'loaded';
        finish();
      }, { once: true });

      video.addEventListener('error', () => {
        if (gen === this.loadGen) {
          this.loadState = 'loaded';
        }
        finish();
      }, { once: true });

      // Seek slightly past 0 to avoid black first frames
      video.addEventListener('loadedmetadata', () => {
        if (gen !== this.loadGen) return;
        if (video.videoWidth > 0 && video.videoHeight > 0) {
          this.mediaAspect = video.videoWidth / video.videoHeight;
          this.fitToCamera(camera, focusDistance, viewportHeight);
        }
        try {
          video.currentTime = Math.min(0.25, (video.duration || 1) * 0.05);
        } catch {
          // Ignore seek errors
        }
      }, { once: true });

      video.src = url;
      setTimeout(finish, 4500);
    });
  }

  /**
   * Frees only the heavy uncompressed WebGL GPU texture (~10-15 MB VRAM) while keeping
   * the compact decrypted Blob URL warm in MediaVault RAM for zero-wait scrolling.
   */
  releaseGpuTexture() {
    this.loadGen++;
    this.cancelImageLoad?.();
    this.cancelImageLoad = null;
    this.loadPromise = null;
    if (this.texture) {
      this.texture.dispose();
      this.texture = null;
      this.planeMat.uniforms.uTexture.value = null;
      this.planeMat.uniforms.uHasTexture.value = 0;
    }
    this.needsDomFallback = false;
    this.loadState = 'idle';
  }

  releaseTexture() {
    this.releaseGpuTexture();
    this.videoGen++;
    this.videoLoadPromise = null;
    if (this.sceneData.releaseMediaUrl) {
      this.sceneData.releaseMediaUrl();
    }
    this.resolvedMediaUrl = null;
    this.resolvedVideoUrl = null;
  }

  update(time, focus, opacity, atmosphere, hideInterior = false) {
    // Calm, steady arrival into center focus — no distracting bobbing or tilting
    const scale = 0.94 + 0.06 * focus;

    this.group.position.set(
      this.basePosition.x,
      this.basePosition.y + this.yOffset,
      this.basePosition.z
    );
    this.group.scale.setScalar(scale);
    this.group.quaternion.copy(this.baseQuaternion);

    this.planeMat.uniforms.uTime.value = time;
    this.planeMat.uniforms.uFocus.value = focus;
    this.planeMat.uniforms.uOpacity.value = opacity;
    this.planeMat.uniforms.uFogColor.value.copy(atmosphere.fog);
    this.planeMat.uniforms.uHideInterior.value = hideInterior ? 1.0 : 0.0;
    this.planeMat.depthWrite = opacity > 0.92 && !hideInterior;

    this.auraMat.uniforms.uOpacity.value = 0.42 * focus * opacity;

    this.group.visible = opacity > 0.015;
  }

  /**
   * Projects the portal's 4 world corners into viewport CSS pixels for seamless
   * DOM video (or fallback image) alignment.
   */
  projectScreenBounds(camera, viewportW, viewportH) {
    this.planeMesh.updateWorldMatrix(true, false);
    const matrix = this.planeMesh.matrixWorld;

    _corners[0].set(-0.5, 0.5, 0).applyMatrix4(matrix).project(camera);
    _corners[1].set(0.5, 0.5, 0).applyMatrix4(matrix).project(camera);
    _corners[2].set(-0.5, -0.5, 0).applyMatrix4(matrix).project(camera);
    _corners[3].set(0.5, -0.5, 0).applyMatrix4(matrix).project(camera);

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;

    for (let i = 0; i < 4; i++) {
      const sx = (_corners[i].x * 0.5 + 0.5) * viewportW;
      const sy = (-_corners[i].y * 0.5 + 0.5) * viewportH;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }

    return {
      left: minX,
      top: minY,
      width: Math.max(0, maxX - minX),
      height: Math.max(0, maxY - minY),
    };
  }

  dispose() {
    // Free GPU resources only; keep decrypted Blob URLs & stream chunks warm in MediaVault RAM
    // so toggling 3D <-> 2D Calm is instant with zero re-downloads. Full vault wipe happens on pagehide.
    this.abortInFlightVideo();
    this.releaseGpuTexture();
    this.planeGeo.dispose();
    this.planeMat.dispose();
    this.auraGeo.dispose();
    this.auraMat.dispose();
  }
}
