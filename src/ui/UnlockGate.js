const FRIENDLY_ERROR_MESSAGES = {
  AUTH_FAILED: 'That passphrase did not unlock the card. Please check spelling and try again.',
  INVALID_PASSPHRASE: 'Please enter the family passphrase.',
  CRYPTO_UNAVAILABLE: 'Secure decryption requires HTTPS. Please open this link over a secure connection.',
  NOT_FOUND: 'The encrypted holiday card is not published yet.',
  FETCH_FAILED: 'Could not reach the encrypted card. Please check your connection and try again.',
  CORRUPTED_MANIFEST: 'The encrypted card data appears incomplete. Please refresh and try again.',
  INVALID_ENVELOPE: 'The encrypted card data could not be verified. Please refresh and try again.',
};

export function mapUnlockError(err) {
  const code = err?.code;
  if (code && FRIENDLY_ERROR_MESSAGES[code]) {
    return FRIENDLY_ERROR_MESSAGES[code];
  }
  return 'Unable to unlock the card right now. Please try again.';
}

const EYE_SHOW_SVG = `
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/>
    <circle cx="12" cy="12" r="3"/>
  </svg>
`;

const EYE_HIDE_SVG = `
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
    <path d="M9.88 9.88a3 3 0 1 0 4.24 4.24"/>
    <path d="M10.73 5.08A10.43 10.43 0 0 1 12 5c6.4 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68"/>
    <path d="M6.61 6.61A13.53 13.53 0 0 0 2 12s3.6 7 10 7a9.74 9.74 0 0 0 5.39-1.61"/>
    <line x1="2" y1="2" x2="22" y2="22"/>
  </svg>
`;

export function createUnlockGate({ container, metadata, onSubmit }) {
  const el = document.createElement('section');
  el.className = 'unlock-gate';
  el.setAttribute('aria-label', 'Unlock Family Holiday Card');

  el.innerHTML = `
    <div class="unlock-card">
      <div class="unlock-emblem" aria-hidden="true">
        <span class="unlock-emblem-line"></span>
        <svg class="unlock-emblem-mark" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2">
          <path d="M12 2v20M2 12h20M4.93 4.93l14.14 14.14M19.07 4.93L4.93 19.07"/>
          <circle cx="12" cy="12" r="2.2"/>
        </svg>
        <span class="unlock-emblem-line"></span>
      </div>
      <p class="unlock-eyebrow"></p>
      <h1 class="unlock-title"></h1>
      <p class="unlock-subtitle"></p>
      <form class="unlock-form" novalidate>
        <div class="unlock-input-wrap">
          <div class="unlock-field">
            <input
              type="password"
              class="unlock-input"
              placeholder="Passphrase"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="none"
              spellcheck="false"
              data-lpignore="true"
              aria-label="Family passphrase"
              aria-describedby="unlock-error-msg"
              required
            />
            <button
              type="button"
              class="unlock-visibility-btn"
              aria-label="Show passphrase"
              aria-pressed="false"
            >${EYE_SHOW_SVG}</button>
          </div>
          <button type="submit" class="unlock-button">
            <span class="unlock-button-label">Open Card</span>
          </button>
        </div>
        <div class="unlock-progress-track" aria-hidden="true">
          <div class="unlock-progress-bar"></div>
        </div>
        <p class="unlock-status" role="status" aria-live="polite"></p>
        <p id="unlock-error-msg" class="unlock-error" role="alert" aria-live="assertive"></p>
      </form>
      <p class="unlock-privacy-note">Decrypted privately in your browser · Never stored</p>
    </div>
  `;

  const eyebrowEl = el.querySelector('.unlock-eyebrow');
  const titleEl = el.querySelector('.unlock-title');
  const subtitleEl = el.querySelector('.unlock-subtitle');
  const form = el.querySelector('.unlock-form');
  const input = el.querySelector('.unlock-input');
  const visibilityBtn = el.querySelector('.unlock-visibility-btn');
  const button = el.querySelector('.unlock-button');
  const buttonLabel = el.querySelector('.unlock-button-label');
  const statusEl = el.querySelector('.unlock-status');
  const errorEl = el.querySelector('.unlock-error');

  eyebrowEl.textContent = metadata.eyebrow || 'Family Holiday Keepsake';
  titleEl.textContent = metadata.title || 'Winter Wonderland';
  subtitleEl.textContent = metadata.subtitle || 'Enter the family passphrase to open our card';

  let busy = false;
  let passphraseVisible = false;

  function setPassphraseVisible(visible) {
    passphraseVisible = Boolean(visible);
    input.type = passphraseVisible ? 'text' : 'password';
    visibilityBtn.innerHTML = passphraseVisible ? EYE_HIDE_SVG : EYE_SHOW_SVG;
    visibilityBtn.setAttribute('aria-label', passphraseVisible ? 'Hide passphrase' : 'Show passphrase');
    visibilityBtn.setAttribute('aria-pressed', String(passphraseVisible));
  }

  function setStatus(message) {
    statusEl.textContent = message || '';
    statusEl.classList.toggle('is-visible', Boolean(message));
  }

  function clearError() {
    errorEl.textContent = '';
    errorEl.classList.remove('is-visible');
    input.removeAttribute('aria-invalid');
  }

  function showError(msg) {
    setStatus('');
    errorEl.textContent = msg;
    errorEl.classList.add('is-visible');
    input.setAttribute('aria-invalid', 'true');
    form.classList.remove('is-shaking');
    void form.offsetWidth;
    form.classList.add('is-shaking');
  }

  function setBusy(isBusy, label = 'Open Card') {
    busy = isBusy;
    form.classList.toggle('is-busy', isBusy);
    input.disabled = isBusy;
    visibilityBtn.disabled = isBusy;
    button.disabled = isBusy;
    buttonLabel.textContent = label;
  }

  visibilityBtn.addEventListener('click', () => {
    if (busy) return;
    setPassphraseVisible(!passphraseVisible);
    input.focus();
  });

  input.addEventListener('input', () => {
    if (errorEl.classList.contains('is-visible')) {
      clearError();
    }
  });

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;

    const passphrase = input.value;
    if (!passphrase.trim()) {
      showError(FRIENDLY_ERROR_MESSAGES.INVALID_PASSPHRASE);
      input.focus();
      return;
    }

    clearError();
    setPassphraseVisible(false);
    setBusy(true, 'Unlocking…');
    setStatus('Verifying passphrase…');

    // Yield one animation frame so the browser paints the progress state before Web Crypto runs
    await new Promise((resolve) => requestAnimationFrame(() => resolve()));

    try {
      await onSubmit(passphrase, { setStatus });
      input.value = '';
      input.blur();
      setStatus('Opening card…');
      el.classList.add('is-unlocked');
      el.setAttribute('aria-hidden', 'true');
      el.inert = true;
    } catch (err) {
      input.value = '';
      setBusy(false, 'Open Card');
      showError(mapUnlockError(err));
      input.focus();
    }
  });

  container.appendChild(el);

  return {
    element: el,
    hideImmediately() {
      input.value = '';
      input.blur();
      el.classList.add('is-unlocked', 'is-instant');
      el.setAttribute('aria-hidden', 'true');
      el.inert = true;
    },
    destroy() {
      input.value = '';
      el.remove();
    },
  };
}
