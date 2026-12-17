import './styles/main.css';
import { createEncryptedDataSource } from './data/encryptedAdapter.js';
import { createUnlockGate } from './ui/UnlockGate.js';
import { createStoryHud } from './ui/StoryHud.js';
import { createMediaOverlay } from './ui/VideoOverlay.js';
import { createFallbackView } from './ui/FallbackView.js';
import { initDiagnostics, diagLog } from './utils/diag.js';

function canCreateWebGL() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return Boolean(gl);
  } catch {
    return false;
  }
}

function init() {
  const app = document.getElementById('app');
  if (!app) return;

  initDiagnostics();
  const dataSource = createEncryptedDataSource({ basePath: '/encrypted' });
  dataSource.prefetchManifest();

  let webglAvailable = false;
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

  function showCalm() {
    if (!currentManifest) return;
    teardownExperience();
    const { scenes, year } = currentManifest;
    diagLog(`mode=2d webgl=${webglAvailable}`);
    fallbackView = createFallbackView({
      container: app,
      scenes,
      headerLabel: scenes[0]?.chapterLabel || `Happy Holidays · ${year || ''}`.trim(),
      canUse3D: webglAvailable,
      initialSceneIndex: currentSceneIndex,
      onActiveSceneChange(idx) {
        currentSceneIndex = idx;
      },
      onSwitchTo3D: showJourney,
    });
  }

  async function showJourney() {
    const view = fallbackView;
    const { JourneyEngine } = await import('./scene/JourneyEngine.js');
    if (view !== fallbackView) return;

    // Keep Calm usable until the optional download and renderer setup succeed.
    engine = new JourneyEngine({
      canvasContainer: canvasStage,
      scrollSpacer,
      isOverlayOpaqueForScene(sceneId) {
        return Boolean(mediaOverlay && mediaOverlay.isOpaqueOnScene(sceneId));
      },
      onContextLostPermanent: showCalm,
      onFrameState(state) {
        currentSceneIndex = state.activeIndex;
        if (hud) hud.update(state);
        if (mediaOverlay) mediaOverlay.update(state);
      },
    });
    view.destroy();
    fallbackView = null;
    diagLog('mode=3d');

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
      onToggleMode: showCalm,
    });

    const { scenes } = currentManifest;
    hud.setScenes(scenes);
    mediaOverlay.setScenes(scenes);
    engine.loadScenes(scenes, { preloadWindow: false });
    engine.beginUnlockSwoop({ instant: true, initialSceneIndex: currentSceneIndex });
  }

  // Keyboard navigation in 3D mode (Up/Down/Space/PageUp/PageDown)
  window.addEventListener('keydown', (e) => {
    if (!engine?.unlocked) return;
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
    currentManifest = null;
    dataSource.dispose();
    document.title = 'Winter Wonderland';
  };
  window.addEventListener('pagehide', handleLeave);
  window.addEventListener('beforeunload', handleLeave);

  document.body.classList.add('locked');

  createUnlockGate({
    container: app,
    metadata: dataSource.getGateMetadata(),
    async onSubmit(passphrase, { setStatus }) {
      const manifest = await dataSource.unlock(passphrase);
      currentManifest = manifest;
      if (manifest.title) document.title = manifest.title;
      diagLog(`unlock ${manifest.mediaMode}${manifest.mediaMode === 'native' ? ' original' : ''}`);
      setStatus('Loading opening memory…');
      const first = manifest.scenes[0];
      if (first) {
        try {
          const url = await (first.hasPoster && first.loadPosterUrl ? first.loadPosterUrl() : first.loadMediaUrl());
          if (first.isNativeMedia && (first.mediaType === 'image' || first.hasPoster)) {
            const opening = new Image();
            opening.src = url;
            await opening.decode();
          }
        } catch {
          // Calm retries the opening image when it comes into view.
        }
      }
      webglAvailable = canCreateWebGL();
      showCalm();
    },
  });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
