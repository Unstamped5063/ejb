export function createStoryHud({ container, onJumpToScene, onToggleMode, modeLabel }) {
  const root = document.createElement('div');
  root.className = 'story-hud';
  root.setAttribute('aria-hidden', 'true');

  root.innerHTML = `
    <header class="hud-topbar">
      <div class="hud-chapter-pill">
        <span class="hud-chapter-dot"></span>
        <span class="hud-chapter-text"></span>
      </div>
      <div class="hud-topbar-right">
        <span class="hud-counter">01 / 20</span>
        <button type="button" class="hud-mode-btn" title="Switch visual mode"></button>
      </div>
    </header>

    <div class="hud-mobile-progress" aria-hidden="true">
      <div class="hud-mobile-progress-bar"></div>
    </div>

    <nav class="hud-rail" aria-label="Journey chapters"></nav>

    <div class="hud-caption-stage">
      <div class="hud-caption-card">
        <p class="hud-caption-text"></p>
      </div>
      <div class="hud-scroll-cue" aria-hidden="true">
        <span class="scroll-cue-text">Scroll to continue</span>
        <span class="scroll-cue-line"></span>
      </div>
    </div>

    <div class="hud-finale-bar">
      <button type="button" class="hud-replay-btn">Back to Start</button>
    </div>
  `;

  const chapterText = root.querySelector('.hud-chapter-text');
  const counterEl = root.querySelector('.hud-counter');
  const modeBtn = root.querySelector('.hud-mode-btn');
  const mobileBar = root.querySelector('.hud-mobile-progress-bar');
  const railEl = root.querySelector('.hud-rail');
  const scrollCue = root.querySelector('.hud-scroll-cue');
  const captionStage = root.querySelector('.hud-caption-stage');
  const captionText = root.querySelector('.hud-caption-text');
  const finaleBar = root.querySelector('.hud-finale-bar');
  const replayBtn = root.querySelector('.hud-replay-btn');

  modeBtn.textContent = modeLabel || '2D Calm';
  modeBtn.addEventListener('click', () => {
    if (onToggleMode) onToggleMode();
  });

  replayBtn.addEventListener('click', () => {
    if (onJumpToScene) onJumpToScene(0);
  });

  let dotButtons = [];
  let renderedSceneId = null;
  let lastActiveIndex = -1;
  let lastVisible = false;
  let lastScrollCueVisible = false;
  let lastFinaleVisible = false;
  let lastProgressRatio = -1;
  let lastCaptionAlpha = -1;
  let totalScenes = 0;

  function setScenes(scenes) {
    totalScenes = scenes.length;
    lastActiveIndex = -1;
    renderedSceneId = null;
    railEl.innerHTML = '';
    dotButtons = scenes.map((scene, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'hud-rail-dot';
      if (scene.mediaType === 'video') btn.classList.add('is-video');
      if (scene.isFinale) btn.classList.add('is-finale');
      btn.setAttribute('aria-label', `Memory ${idx + 1} of ${scenes.length}`);
      btn.title = `${String(idx + 1).padStart(2, '0')} / ${String(scenes.length).padStart(2, '0')}`;
      btn.addEventListener('click', () => onJumpToScene && onJumpToScene(idx));
      railEl.appendChild(btn);
      return btn;
    });
  }

  function update({ unlocked, unlockProgress, sceneFloat, activeIndex, activeFocus, activeScene }) {
    const visible = unlocked && unlockProgress > 0.55;
    if (visible !== lastVisible) {
      lastVisible = visible;
      root.classList.toggle('is-visible', visible);
      root.setAttribute('aria-hidden', String(!visible));
    }
    if (!visible || !activeScene) return;

    if (activeIndex !== lastActiveIndex) {
      lastActiveIndex = activeIndex;
      const pad = (n) => String(n).padStart(2, '0');
      counterEl.textContent = `${pad(activeIndex + 1)} / ${pad(totalScenes)}`;
      chapterText.textContent = activeScene.chapterLabel || '';

      for (let i = 0; i < dotButtons.length; i++) {
        dotButtons[i].classList.toggle('is-active', i === activeIndex);
        dotButtons[i].classList.toggle('is-passed', i < activeIndex);
      }
    }

    const progressRatio = totalScenes > 1
      ? Math.max(0, Math.min(1, sceneFloat / (totalScenes - 1)))
      : 0;
    if (Math.abs(progressRatio - lastProgressRatio) > 0.0005) {
      lastProgressRatio = progressRatio;
      mobileBar.style.transform = `scaleX(${progressRatio.toFixed(4)})`;
    }

    // Show gentle scroll invitation only on Scene 1 before user starts scrolling
    const scrollCueVisible = sceneFloat < 0.25 && unlockProgress > 0.92;
    if (scrollCueVisible !== lastScrollCueVisible) {
      lastScrollCueVisible = scrollCueVisible;
      scrollCue.classList.toggle('is-visible', scrollCueVisible);
    }

    // Show replay cue on final scene
    const finaleVisible = activeIndex === totalScenes - 1 && activeFocus > 0.72;
    if (finaleVisible !== lastFinaleVisible) {
      lastFinaleVisible = finaleVisible;
      finaleBar.classList.toggle('is-visible', finaleVisible);
    }

    // Update caption typography cleanly tied to portal focus
    const trimmedText = activeScene.text ? activeScene.text.trim() : '';
    const hasText = trimmedText.length > 0;
    if (renderedSceneId !== activeScene.id) {
      renderedSceneId = activeScene.id;
      captionText.textContent = activeScene.text || '';
      captionStage.classList.toggle('is-finale', Boolean(activeScene.isFinale));
      captionStage.classList.toggle('is-long-caption', trimmedText.length > 260);
    }

    const captionAlpha = hasText ? Math.max(0, Math.min(1, (activeFocus - 0.32) / 0.48)) : 0;
    if (Math.abs(captionAlpha - lastCaptionAlpha) > 0.002) {
      lastCaptionAlpha = captionAlpha;
      const translateY = (1 - captionAlpha) * 14;
      captionStage.style.opacity = captionAlpha.toFixed(3);
      captionStage.style.transform = `translate3d(0, ${translateY.toFixed(1)}px, 0)`;
      captionStage.style.pointerEvents = captionAlpha > 0.4 ? 'auto' : 'none';
    }
  }

  container.appendChild(root);

  return {
    element: root,
    setScenes,
    update,
    setModeLabel(label) {
      modeBtn.textContent = label;
    },
    destroy() {
      root.remove();
    },
  };
}
