/**
 * Opt-in zero-secret mobile diagnostic overlay (?debug=1).
 * No-op unless ?debug=1 is present in the URL.
 * Logs ONLY opaque build/network/crypto/video telemetry (never passphrases or story text).
 */

export const BUILD_TAG = 'diag-r10-native-pool';

let enabled = false;
let logEl = null;
const lines = [];
const MAX_LINES = 28;
let t0 = 0;

function render() {
  if (!logEl) return;
  logEl.textContent = lines.join('\n');
  logEl.scrollTop = logEl.scrollHeight;
}

export function initDiagnostics() {
  if (typeof window === 'undefined') return false;
  try {
    const params = new URLSearchParams(window.location.search);
    enabled = params.get('debug') === '1';
  } catch {
    enabled = false;
  }
  if (!enabled) return false;

  t0 = performance.now();
  const panel = document.createElement('aside');
  panel.className = 'diag-panel';
  panel.setAttribute('aria-label', 'Diagnostic log');

  const header = document.createElement('div');
  header.className = 'diag-header';
  header.textContent = `EJB ${BUILD_TAG} · ${window.innerWidth}x${window.innerHeight} · dpr=${window.devicePixelRatio || 1}`;

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'diag-copy-btn';
  copyBtn.textContent = 'Copy';
  copyBtn.addEventListener('click', () => {
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(lines.join('\n')).then(() => {
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      }).catch(() => {});
    }
  });
  header.appendChild(copyBtn);

  logEl = document.createElement('pre');
  logEl.className = 'diag-log';

  panel.appendChild(header);
  panel.appendChild(logEl);
  document.body.appendChild(panel);

  window.addEventListener('error', (e) => {
    diagLog(`ERR ${e.message || 'script error'}`);
  });
  window.addEventListener('unhandledrejection', (e) => {
    const reason = e.reason;
    diagLog(`REJ ${reason?.code || reason?.name || ''} ${reason?.message || String(reason)}`.trim());
  });

  diagLog(`init ua=${navigator.userAgent.slice(0, 68)}`);
  return true;
}

export function diagLog(msg) {
  if (!enabled) return;
  const sec = ((performance.now() - t0) / 1000).toFixed(1).padStart(5, ' ');
  lines.push(`${sec}s ${msg}`);
  if (lines.length > MAX_LINES) {
    lines.splice(0, lines.length - MAX_LINES);
  }
  render();
}
