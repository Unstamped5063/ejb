import './styles/main.css';
import { createEncryptedDataSource } from './data/encryptedAdapter.js';
import { JourneyEngine, canCreateWebGL } from './scene/JourneyEngine.js';
import { createUnlockGate } from './ui/UnlockGate.js';
import { createStoryHud } from './ui/StoryHud.js';
import { createMediaOverlay } from './ui/VideoOverlay.js';
import { createFallbackView } from './ui/FallbackView.js';
import { initDiagnostics, diagLog } from './utils/diag.js';

function preferCompactMedia() {
  const net = navigator.connection;
  if (net?.saveData || /[23]g$/.test(net?.effectiveType) || (net?.downlink > 0 && net.downlink < 2)) {
    return true;
  }
  if (!window.matchMedia('(max-width: 768px), (pointer: coarse)').matches) return false;

  // On phones require headroom for a ~77 KiB/s clip plus photos. Cached
  // resources don't measure throughput, and a slow manifest suggests high latency.
  const resources = performance.getEntriesByType('resource');
  const fastScript = resources.some((r) => r.initiatorType === 'script' &&
    r.transferSize > 32 * 1024 && r.encodedBodySize >= 240 * r.duration);
  const fastManifest = resources.some((r) => r.name === `${location.origin}/encrypted/story.enc` &&
    r.transferSize > 300 && r.duration <= 160);
  return !(fastScript && fastManifest);
}

function init() {
  const app = document.getElementById('app');
  if (!app) return;

  initDiagnostics();
  const dataSource = createEncryptedDataSource({ basePath: '/encrypted' });
  dataSource.prefetchManifest();
  const webglAvailable = canCreateWebGL();
  const prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  diagLog(`mode=${webglAvailable && !prefersReducedMotion ? '3d' : '2d'} webgl=${webglAvailable}`);

  let activeMode = webglAvailable && !prefersReducedMotion ? '3d' : '2d';
  let currentManifest = null;
  let currentSceneIndex = 0;

  // Root layout containers
  const canvasStage = document.createElement('div');
  canvasStage.className = 'canvas-stage';
  const scrollSpacer = document.createElement('div');
  scrollSpacer.className = 'scroll-spacer';
  app.appendChild(canvasStage);
  app.appendChild(scrollSpacer);

  let engine = null;
  let hud = null;
  let mediaOverlay = null;
  let fallbackView = null;

  function teardownExperience() {
    if (mediaOverlay) {
      mediaOverlay.destroy();
      mediaOverlay = null;
    }
    if (hud) {
      hud.destroy();
      hud = null;
    }
    if (engine) {
      engine.dispose();
      engine = null;
    }
    if (fallbackView) {
      fallbackView.destroy();
      fallbackView = null;
    }
    scrollSpacer.style.height = '0px';
  }

  function start3DPreUnlockWorld() {
    if (engine || !webglAvailable) return;

    mediaOverlay = createMediaOverlay({
      container: app,
      onAspectUpdated(portal) {
        if (engine && portal) {
          engine.fitPortal(portal);
        }
      },
    });

    hud = createStoryHud({
      container: app,
      modeLabel: '2D Calm',
      onJumpToScene(index) {
        if (engine) engine.scrollToScene(index);
      },
      onToggleMode() {
        if (!currentManifest) return;
        activeMode = '2d';
        mountUnlockedExperience(currentManifest, { instant: true });
      },
    });

    engine = new JourneyEngine({
      canvasContainer: canvasStage,
      scrollSpacer,
      isOverlayOpaqueForScene(sceneId) {
        return Boolean(mediaOverlay && mediaOverlay.isOpaqueOnScene(sceneId));
      },
      onContextLostPermanent() {
        if (!currentManifest || activeMode !== '3d') return;
        activeMode = '2d';
        mountUnlockedExperience(currentManifest, { instant: true });
      },
      onFrameState(state) {
        currentSceneIndex = state.activeIndex;
        if (hud) hud.update(state);
        if (mediaOverlay) mediaOverlay.update(state);
      },
    });
  }

  async function mountUnlockedExperience(manifest, { instant = false, preloadFirst = false } = {}) {
    currentManifest = manifest;
    if (manifest.title) {
      document.title = manifest.title;
    }

    if (activeMode === '3d' && webglAvailable) {
      const resumeIndex = instant ? currentSceneIndex : 0;
      if (fallbackView) {
        fallbackView.destroy();
        fallbackView = null;
      }
      if (!engine) {
        start3DPreUnlockWorld();
      }
      hud.setScenes(manifest.scenes);
      // Defer background preloading while Scene 0 loads so opening photo gets 100% of mobile 3G/4G pipe
      engine.loadScenes(manifest.scenes, { preloadWindow: !preloadFirst });
      if (preloadFirst && manifest.scenes.length > 0) {
        try {
          await engine.preloadScene(0);
        } catch {
          // Proceed cleanly even if Scene 1 takes longer to decode
        }
      }
      if (mediaOverlay && mediaOverlay.setScenes) {
        mediaOverlay.setScenes(manifest.scenes);
      }
      engine.beginUnlockSwoop({ instant, initialSceneIndex: resumeIndex });
    } else {
      const resumeIndex = instant ? currentSceneIndex : 0;
      teardownExperience();
      if (preloadFirst && manifest.scenes.length > 0) {
        try {
          const first = manifest.scenes[0];
          const url = await (first.hasPoster && first.loadPosterUrl ? first.loadPosterUrl() : first.loadMediaUrl());
          if (first.isNativeMedia && (first.mediaType === 'image' || first.hasPoster)) {
            const opening = new Image();
            opening.src = url;
            await opening.decode();
          }
        } catch {
          // Proceed cleanly
        }
      }
      fallbackView = createFallbackView({
        container: app,
        scenes: manifest.scenes,
        headerLabel: manifest.scenes[0]?.chapterLabel || `Happy Holidays · ${manifest.year || ''}`.trim(),
        canUse3D: webglAvailable,
        initialSceneIndex: resumeIndex,
        onActiveSceneChange(idx) {
          currentSceneIndex = idx;
        },
        onSwitchTo3D() {
          activeMode = '3d';
          mountUnlockedExperience(currentManifest, { instant: true });
        },
      });
    }
  }

  // Keyboard navigation in 3D mode (Up/Down/Space/PageUp/PageDown)
  window.addEventListener('keydown', (e) => {
    if (!engine || !engine.unlocked || activeMode !== '3d') return;
    if (e.target && ['INPUT', 'TEXTAREA', 'BUTTON'].includes(e.target.tagName)) return;

    if (e.key === 'ArrowDown' || e.key === 'PageDown' || e.key === ' ') {
      e.preventDefault();
      engine.scrollToScene(currentSceneIndex + 1);
    } else if (e.key === 'ArrowUp' || e.key === 'PageUp') {
      e.preventDefault();
      engine.scrollToScene(currentSceneIndex - 1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      engine.scrollToScene(0);
    } else if (e.key === 'End' && currentManifest) {
      e.preventDefault();
      engine.scrollToScene(currentManifest.scenes.length - 1);
    }
  });

  // Pause video when tab goes hidden (both 3D and 2D Calm modes)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (mediaOverlay) mediaOverlay.pause();
      if (fallbackView) fallbackView.pauseAll();
    }
  });

  // Revoke all ephemeral Blob URLs and wipe in-memory key material on leave
  const handleLeave = () => {
    teardownExperience();
    dataSource.dispose();
    document.title = 'Winter Wonderland';
  };
  window.addEventListener('pagehide', handleLeave);
  window.addEventListener('beforeunload', handleLeave);

  // Render live quiet 3D winter backdrop right behind the unlock gate
  if (activeMode === '3d') {
    start3DPreUnlockWorld();
  }

  document.body.classList.add('locked');

  createUnlockGate({
    container: app,
    metadata: dataSource.getGateMetadata(),
    async onSubmit(passphrase, { setStatus }) {
      const compactMedia = import.meta.env.PROD && preferCompactMedia();
      const manifest = await dataSource.unlock(passphrase, { compactMedia });
      diagLog(`unlock ${manifest.mediaMode}${manifest.mediaMode === 'native' && compactMedia ? ' compact' : ''}`);
      setStatus('Loading opening memory…');
      await mountUnlockedExperience(manifest, { instant: false, preloadFirst: true });
    },
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
