/**
 * Wallpaper Engine Web API Shim, Focus Guard & Live Scene HTML Builder (`runtime/web-shim.mjs`)
 *
 * Ports `dsh-plugin-wallpaper-engine`:
 * - Focus Guard (`window.__weFocusGuard`): Blocks `window.focus()` unconditionally and gates
 *   `HTMLElement.prototype.focus` / `SVGElement.prototype.focus` to a 1000ms trusted-gesture window
 *   so background `<iframe>` wallpapers never steal keyboard focus from code editors or chat inputs.
 * - Wallpaper Engine Web API Shim: `window.wallpaperRegisterAudioListener` (128-bin stereo spectrum),
 *   `window.wallpaperPropertyListener` (`applyUserProperties`, `applyGeneralProperties`, `setPaused`),
 *   `window.__weSeedProps`, `window.__weUpdateProps`, `window.__wePushPointer`, plus `postMessage`
 *   bridge (`source: 'agy-prism-stage'`) so cross-origin `127.0.0.1:<port>` iframes update live.
 * - Live Scene & Built-in Prism Aurora HTML generator for `/scene-live/<token>`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWeProjectProperties } from '../pkg-scene.mjs';

const require = createRequire(import.meta.url);
const THIS_DIR = dirname(fileURLToPath(import.meta.url));
let cachedWebWallGLShim = '';

function cookTemplateLiteral(raw) {
  const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0' };
  return raw.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, e) => {
    if (e[0] === 'u' && e.length > 1) {
      return String.fromCodePoint(parseInt(e[1] === '{' ? e.slice(2, -1) : e.slice(1), 16));
    }
    if (e[0] === 'x' && e.length === 3) {
      return String.fromCharCode(parseInt(e.slice(1), 16));
    }
    if (e === '\n' || e === '\r\n' || e === '\r') return '';
    return e in simple ? simple[e] : e;
  });
}

function resolveWebWallGLBundlePath() {
  try {
    const pkgJson = require.resolve('webwallgl/package.json');
    const candidate = join(dirname(pkgJson), 'webwallgl.mjs');
    if (existsSync(candidate)) return candidate;
  } catch { /* fall through to relative lookup */ }
  const fallback = resolve(THIS_DIR, '../../../node_modules/webwallgl/webwallgl.mjs');
  return existsSync(fallback) ? fallback : '';
}

/**
 * Extract the real Wallpaper Engine Web API shim (`const shimSource = \`...\`;`)
 * from `node_modules/webwallgl/webwallgl.mjs` (or a caller-supplied bundle string).
 * Rejects templates containing uninterpolated `${...}` expressions.
 */
export function extractWebShim(bundleSource) {
  let src = '';
  if (bundleSource !== undefined) {
    src = typeof bundleSource === 'string' ? bundleSource : '';
  } else {
    const bundlePath = resolveWebWallGLBundlePath();
    if (!bundlePath) return '';
    try {
      src = readFileSync(bundlePath, 'utf8');
    } catch {
      return '';
    }
  }
  if (!src) return '';
  const m = /const shimSource = `((?:\\[\s\S]|[^`\\])*)`;/.exec(src);
  if (!m) return '';
  if (/(^|[^\\])\$\{/.test(m[1])) return '';
  return cookTemplateLiteral(m[1]);
}

/**
 * Returns the cached `webwallgl` Web API shim source.
 * Caches ONLY non-empty results so runtime dependency installs recover automatically.
 */
export function getWebWallGLWebShim() {
  if (cachedWebWallGLShim) return cachedWebWallGLShim;
  const extracted = extractWebShim();
  if (extracted) cachedWebWallGLShim = extracted;
  return extracted;
}

function unwrapOverrideMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined || v === null) continue;
    out[k] = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
  }
  return out;
}

/**
 * Emit `window.__weSeedProps(...)` seeded from `project.json` `general.properties`
 * plus user overrides. Returns empty string when no properties exist.
 */
export function buildSeedPropsScript(projectJson, userOverrides = {}) {
  let projectObj = projectJson;
  if (typeof projectObj === 'string') {
    try {
      projectObj = JSON.parse(projectObj);
    } catch {
      projectObj = null;
    }
  }
  const flatOverrides = unwrapOverrideMap(userOverrides);
  const wire = {};

  if (projectObj && typeof projectObj === 'object' && projectObj.general?.properties) {
    const parsed = parseWeProjectProperties(projectObj, flatOverrides);
    for (const [k, v] of Object.entries(parsed.wire || {})) {
      if (v && v.value !== undefined && v.value !== null) {
        wire[k] = { value: v.value };
      }
    }
  } else if (projectObj && typeof projectObj === 'object' && !Array.isArray(projectObj)) {
    for (const [k, v] of Object.entries(projectObj)) {
      if (v === undefined || v === null) continue;
      const val = (v && typeof v === 'object' && 'value' in v) ? v.value : v;
      if (val !== undefined && val !== null) wire[k] = { value: val };
    }
  }

  for (const [k, v] of Object.entries(flatOverrides)) {
    if (v !== undefined && v !== null) wire[k] = { value: v };
  }

  if (Object.keys(wire).length === 0) return '';
  return `window.__weSeedProps(${safeInlineJson(wire)});`;
}

/**
 * Pure 64x64 luma & variance black-frame gate for GPU scene frame backfill.
 * Passes iff `litRatio >= 0.02`, `variance >= 4`, and
 * `blobSize >= Math.max(4096, Math.floor(canvasW * canvasH * 0.02))`.
 */
export function evaluateFrameLumaGate(rgbaPixels, width, height, blobSize, canvasW, canvasH) {
  const w = Math.floor(Number(width) || 0);
  const h = Math.floor(Number(height) || 0);
  const n = w * h;
  const effCanvasW = Number.isFinite(Number(canvasW)) && Number(canvasW) > 0 ? Number(canvasW) : w;
  const effCanvasH = Number.isFinite(Number(canvasH)) && Number(canvasH) > 0 ? Number(canvasH) : h;
  const minBlobBytes = Math.max(4096, Math.floor(effCanvasW * effCanvasH * 0.02));
  const bytes = Number(blobSize) || 0;

  if (!rgbaPixels || w <= 0 || h <= 0 || rgbaPixels.length < n * 4) {
    return {
      ok: false,
      passed: false,
      reason: 'invalid-pixels',
      litRatio: 0,
      meanLuma: 0,
      variance: 0,
      blobSize: bytes,
      minBlobBytes,
    };
  }

  let litCount = 0;
  let mean = 0;
  let m2 = 0;
  for (let i = 0; i < n; i += 1) {
    const idx = i * 4;
    const y = 0.2126 * (Number(rgbaPixels[idx]) || 0)
      + 0.7152 * (Number(rgbaPixels[idx + 1]) || 0)
      + 0.0722 * (Number(rgbaPixels[idx + 2]) || 0);
    if (y >= 12) litCount += 1;
    const delta = y - mean;
    mean += delta / (i + 1);
    m2 += delta * (y - mean);
  }

  const litRatio = litCount / n;
  const variance = m2 / n;
  const sizeOk = bytes >= minBlobBytes;
  const litOk = litRatio >= 0.02;
  const varOk = variance >= 4;
  const ok = Boolean(sizeOk && litOk && varOk);
  const reason = ok
    ? 'ok'
    : !sizeOk
      ? 'blob-too-small'
      : !litOk
        ? 'frame-too-dark'
        : 'low-variance';

  return {
    ok,
    passed: ok,
    reason,
    litRatio,
    meanLuma: mean,
    variance,
    blobSize: bytes,
    minBlobBytes,
  };
}

function escapeInlineScript(code) {
  return String(code || '').replace(/<\/script/gi, '<\\/script');
}

function siteRootPathFromBaseHref(baseHref) {
  if (!baseHref) return '';
  try {
    const parsed = new URL(baseHref, 'http://127.0.0.1');
    return parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
  } catch {
    return baseHref.startsWith('/') ? (baseHref.endsWith('/') ? baseHref : `${baseHref}/`) : '';
  }
}

/** Escape JSON safely for inline `<script>` embedding (`</script>` -> `<\/script>`). */
export function safeInlineJson(value) {
  return JSON.stringify(value ?? {})
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtmlAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Returns the inline script body (without `<script>` tags) for `window.__weFocusGuard`.
 */
export function buildFocusGuardScript() {
  return `(function () {
  try { window.__agyDomTranslatorInitialized = true; } catch (_) {}
  try {
    if (!window.__agyNativeRaf && typeof window.requestAnimationFrame === 'function') {
      window.__agyNativeRaf = window.requestAnimationFrame.bind(window);
      window.__agyNativeCaf = window.cancelAnimationFrame.bind(window);
    }
  } catch (_) {}
  if (window.__weFocusGuard) return;
  var stats = { blocked: 0, elBlocked: 0, gestureIgnored: 0, lastGestureAt: -1e9 };
  Object.defineProperty(window, '__weFocusGuard', {
    value: stats,
    configurable: false,
    enumerable: false,
    writable: false
  });
  var nowFn = function () {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  };
  var recordTrustedGesture = function (ev) {
    if (ev && ev.isTrusted === true) {
      stats.lastGestureAt = nowFn();
    } else {
      stats.gestureIgnored += 1;
    }
  };
  ['pointerdown', 'mousedown', 'keydown', 'touchstart'].forEach(function (evtName) {
    window.addEventListener(evtName, recordTrustedGesture, true);
  });
  try {
    window.focus = function weFocusGuardNoop() {
      stats.blocked += 1;
    };
  } catch (_) {}
  var patchProtoFocus = function (Proto) {
    if (!Proto || typeof Proto.focus !== 'function' || Proto.focus.__weGuarded) return;
    var origFocus = Proto.focus;
    var guarded = function weGuardedElementFocus(options) {
      if ((nowFn() - stats.lastGestureAt) <= 1000) {
        return origFocus.call(this, options);
      }
      stats.elBlocked += 1;
    };
    guarded.__weGuarded = true;
    try { Proto.focus = guarded; } catch (_) {}
  };
  if (typeof HTMLElement !== 'undefined') patchProtoFocus(HTMLElement.prototype);
  if (typeof SVGElement !== 'undefined') patchProtoFocus(SVGElement.prototype);
})();`;
}

/**
 * Returns the inline script body (without `<script>` tags) for the Wallpaper Engine Web API shim.
 */
export function buildWebShimScript(seedProps = {}, options = {}) {
  const initialFps = Number.isFinite(Number(options.fps)) && Number(options.fps) > 0
    ? Math.min(120, Math.max(5, Math.round(Number(options.fps))))
    : 30;
  const initialPaused = Boolean(options.paused);
  const serializedSeed = safeInlineJson(seedProps);

  return `(function () {
  if (window.__weShimInstalled) return;
  window.__weShimInstalled = true;

  var state = {
    props: ${serializedSeed},
    fps: ${initialFps},
    paused: ${initialPaused},
    occluded: false,
    audioCallbacks: [],
    audioTimer: null,
    externalAudio: null,
    externalAudioUntil: 0,
    listener: window.wallpaperPropertyListener || null
  };

  function cloneProps(src) {
    var out = {};
    if (!src || typeof src !== 'object') return out;
    var keys = Object.keys(src);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = src[k];
      out[k] = (v && typeof v === 'object' && 'value' in v) ? { value: v.value } : { value: v };
    }
    return out;
  }

  state.props = cloneProps(state.props);

  function notifyListenerAll(listener) {
    if (!listener || typeof listener !== 'object') return;
    try {
      if (typeof listener.applyGeneralProperties === 'function') {
        listener.applyGeneralProperties({ fps: state.fps });
      }
    } catch (_) {}
    try {
      if (typeof listener.applyUserProperties === 'function' && Object.keys(state.props).length > 0) {
        listener.applyUserProperties(cloneProps(state.props));
      }
    } catch (_) {}
    try {
      if (typeof listener.setPaused === 'function') {
        listener.setPaused(Boolean(state.paused || state.occluded));
      }
    } catch (_) {}
  }

  try {
    Object.defineProperty(window, 'wallpaperPropertyListener', {
      configurable: true,
      enumerable: true,
      get: function () { return state.listener; },
      set: function (val) {
        state.listener = val;
        if (val) {
          if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () { notifyListenerAll(val); }, { once: true });
          } else {
            setTimeout(function () { notifyListenerAll(val); }, 0);
          }
        }
      }
    });
  } catch (_) {}

  if (state.listener) {
    setTimeout(function () { notifyListenerAll(state.listener); }, 0);
  }

  function stopAudioLoop() {
    if (state.audioTimer) {
      clearInterval(state.audioTimer);
      state.audioTimer = null;
    }
  }

  function ensureAudioLoop() {
    if (state.audioTimer || state.audioCallbacks.length === 0) return;
    if (state.paused || state.occluded || document.hidden) return;
    var bins = new Array(128);
    for (var i = 0; i < 128; i++) bins[i] = 0;
    var tickMs = Math.max(16, Math.round(1000 / Math.min(60, Math.max(10, state.fps || 30))));
    state.audioTimer = setInterval(function () {
      if (state.paused || state.occluded || document.hidden) {
        stopAudioLoop();
        return;
      }
      var now = Date.now();
      if (state.externalAudio && now < state.externalAudioUntil) {
        for (var j = 0; j < 128; j++) bins[j] = state.externalAudio[j] || 0;
      } else {
        var t = now * 0.0022;
        for (var b = 0; b < 64; b++) {
          var freqDecay = Math.exp(-b * 0.042);
          var wave = 0.5 + 0.35 * Math.sin(t + b * 0.24) + 0.15 * Math.cos(t * 1.7 - b * 0.11);
          var amp = Math.max(0, Math.min(1, wave * freqDecay * 0.28));
          bins[b] = amp;
          bins[b + 64] = amp * (0.94 + 0.06 * Math.sin(t * 0.8 + b));
        }
      }
      for (var c = 0; c < state.audioCallbacks.length; c++) {
        try { state.audioCallbacks[c](bins); } catch (_) {}
      }
    }, tickMs);
  }

  function syncAudioLoop() {
    if (state.paused || state.occluded || document.hidden || state.audioCallbacks.length === 0) {
      stopAudioLoop();
    } else {
      ensureAudioLoop();
    }
  }

  window.wallpaperRegisterAudioListener = function (cb) {
    if (typeof cb !== 'function') return;
    if (state.audioCallbacks.indexOf(cb) === -1) state.audioCallbacks.push(cb);
    syncAudioLoop();
  };

  if (!window.wallpaperMediaIntegration) {
    window.wallpaperMediaIntegration = {
      PLAYBACK_STOPPED: 0,
      PLAYBACK_PLAYING: 1,
      PLAYBACK_PAUSED: 2
    };
  }
  if (typeof window.wallpaperRequestRandomFileForProperty !== 'function') {
    window.wallpaperRequestRandomFileForProperty = function (propName, cb) {
      if (typeof cb === 'function') {
        try { cb(propName, ''); } catch (_) {}
      }
    };
  }
  ['wallpaperRegisterMediaStatusListener', 'wallpaperRegisterMediaPropertiesListener', 'wallpaperRegisterMediaThumbnailListener', 'wallpaperRegisterMediaPlaybackListener', 'wallpaperRegisterMediaTimelineListener'].forEach(function (fnName) {
    if (typeof window[fnName] !== 'function') {
      window[fnName] = function () {};
    }
  });

  window.__weSeedProps = function (nextProps) {
    state.props = cloneProps(nextProps);
    if (state.listener && typeof state.listener.applyUserProperties === 'function') {
      try { state.listener.applyUserProperties(cloneProps(state.props)); } catch (_) {}
    }
  };

  window.__weUpdateProps = function (patch) {
    var norm = cloneProps(patch);
    var keys = Object.keys(norm);
    if (!keys.length) return;
    for (var i = 0; i < keys.length; i++) state.props[keys[i]] = norm[keys[i]];
    if (state.listener && typeof state.listener.applyUserProperties === 'function') {
      try { state.listener.applyUserProperties(norm); } catch (_) {}
    }
  };
  window.__weApplyProps = window.__weUpdateProps;

  window.__weSetPaused = function (paused) {
    state.paused = Boolean(paused);
    syncAudioLoop();
    if (state.listener && typeof state.listener.setPaused === 'function') {
      try { state.listener.setPaused(Boolean(state.paused || state.occluded)); } catch (_) {}
    }
  };

  window.__weSetOcclusion = function (occluded) {
    state.occluded = Boolean(occluded);
    syncAudioLoop();
    if (state.listener && typeof state.listener.setPaused === 'function') {
      try { state.listener.setPaused(Boolean(state.paused || state.occluded)); } catch (_) {}
    }
  };

  window.__weSetFps = function (fps) {
    var n = Number(fps);
    if (!isFinite(n) || n <= 0) n = 30;
    state.fps = Math.min(120, Math.max(5, Math.round(n)));
    if (state.audioTimer) {
      stopAudioLoop();
      syncAudioLoop();
    }
    if (state.listener && typeof state.listener.applyGeneralProperties === 'function') {
      try { state.listener.applyGeneralProperties({ fps: state.fps }); } catch (_) {}
    }
  };

  function syncVisibilityPause() {
    syncAudioLoop();
    if (state.listener && typeof state.listener.setPaused === 'function') {
      try { state.listener.setPaused(Boolean(state.paused || state.occluded || document.hidden)); } catch (_) {}
    }
  }

  document.addEventListener('visibilitychange', syncVisibilityPause);
  window.addEventListener('pagehide', stopAudioLoop);

  window.__wePushAudio = function (arr) {
    if (!arr || typeof arr.length !== 'number') return;
    state.externalAudio = arr;
    state.externalAudioUntil = Date.now() + 500;
  };

  window.__wePushPointer = function (ev) {
    if (!ev || typeof ev !== 'object') return;
    var x = Number.isFinite(ev.x) ? ev.x : (Number.isFinite(ev.rx) ? ev.rx * window.innerWidth : 0);
    var y = Number.isFinite(ev.y) ? ev.y : (Number.isFinite(ev.ry) ? ev.ry * window.innerHeight : 0);
    var type = ev.type || 'mousemove';
    if ((type === 'mousedown' || type === 'pointerdown' || type === 'click') && window.__weFocusGuard) {
      window.__weFocusGuard.lastGestureAt = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    }
    var target = document.elementFromPoint(x, y) || document.body || document.documentElement;
    if (!target) return;
    try {
      var init = { bubbles: true, cancelable: true, clientX: x, clientY: y, screenX: x, screenY: y, button: ev.button || 0 };
      if (typeof PointerEvent === 'function' && type.indexOf('pointer') === 0) {
        target.dispatchEvent(new PointerEvent(type, init));
      } else {
        target.dispatchEvent(new MouseEvent(type, init));
      }
    } catch (_) {}
  };

  window.addEventListener('message', function (event) {
    var msg = event && event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.source !== 'agy-prism-stage' && msg.type !== 'we-pointer') return;
    if ((msg.type === 'props' || msg.type === 'we-props') && (msg.props || msg.properties || msg.wire)) {
      window.__weUpdateProps(msg.props || msg.properties || msg.wire);
    } else if (msg.type === 'seedProps' && (msg.props || msg.properties || msg.wire)) {
      window.__weSeedProps(msg.props || msg.properties || msg.wire);
    } else if (msg.type === 'pause' || msg.type === 'we-pause') {
      window.__weSetPaused(Boolean(msg.paused));
    } else if (msg.type === 'occlusion') {
      window.__weSetOcclusion(Boolean(msg.occluded));
    } else if (msg.type === 'fps' || msg.type === 'we-fps-cap') {
      window.__weSetFps(msg.fps);
    } else if (msg.type === 'pointer' && msg.pointer) {
      window.__wePushPointer(msg.pointer);
    } else if (msg.type === 'we-pointer') {
      window.__wePushPointer(msg);
    } else if (msg.type === 'audio' && msg.bins) {
      window.__wePushAudio(msg.bins);
    }
  });
})();`;
}

/**
 * Prism postMessage bridge + vsync `requestAnimationFrame` timestamp-accumulator frame-skipper
 * layered atop the extracted `webwallgl` Web Shim (or built-in fallback shim).
 */
export function buildVsyncRafAndBridgeScript({ fps = 30, paused = false } = {}) {
  const initialFps = Number.isFinite(Number(fps)) && Number(fps) > 0
    ? Math.min(120, Math.max(5, Math.round(Number(fps))))
    : 30;
  const initialPaused = Boolean(paused);

  return `(function () {
  if (window.__agyPrismWebBridgeInstalled) return;
  window.__agyPrismWebBridgeInstalled = true;

  var clampFps = function (v) {
    var n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return ${initialFps};
    return Math.min(120, Math.max(5, Math.round(n)));
  };

  var state = {
    fpsCap: clampFps(${initialFps}),
    paused: ${initialPaused},
    occluded: false
  };

  if (!window.wallpaperMediaIntegration) {
    window.wallpaperMediaIntegration = {
      PLAYBACK_STOPPED: 0,
      PLAYBACK_PLAYING: 1,
      PLAYBACK_PAUSED: 2
    };
  }
  if (typeof window.wallpaperRequestRandomFileForProperty !== 'function') {
    window.wallpaperRequestRandomFileForProperty = function (propName, cb) {
      if (typeof cb === 'function') { try { cb(propName, ''); } catch (_) {} }
    };
  }
  if (typeof window.wallpaperRegisterAudioListener !== 'function') {
    window.wallpaperRegisterAudioListener = function () {};
  }

  var origSetFps = typeof window.__weSetFps === 'function' ? window.__weSetFps : null;
  var origSetPaused = typeof window.__weSetPaused === 'function' ? window.__weSetPaused : null;
  var origPushPointer = typeof window.__wePushPointer === 'function' ? window.__wePushPointer : null;
  var origPointerLeave = typeof window.__wePointerLeave === 'function' ? window.__wePointerLeave : null;
  var origPushWheel = typeof window.__wePushWheel === 'function' ? window.__wePushWheel : null;

  var normalizeWireProps = function (raw) {
    var out = {};
    if (!raw || typeof raw !== 'object') return out;
    var keys = Object.keys(raw);
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var v = raw[k];
      out[k] = (v && typeof v === 'object' && 'value' in v) ? { value: v.value } : { value: v };
    }
    return out;
  };

  if (typeof window.__weUpdateProps !== 'function') {
    window.__weUpdateProps = function (patch) {
      var norm = normalizeWireProps(patch);
      if (typeof window.__weApplyProps === 'function') {
        try { window.__weApplyProps(norm); } catch (_) {}
      } else if (typeof window.__weSeedProps === 'function') {
        try { window.__weSeedProps(norm); } catch (_) {}
      }
    };
  }

  // Vsync requestAnimationFrame frame-skipper with timestamp accumulator
  var nativeRaf = typeof window.__agyNativeRaf === 'function'
    ? window.__agyNativeRaf
    : (typeof window.requestAnimationFrame === 'function' ? window.requestAnimationFrame.bind(window) : null);
  var nativeCaf = typeof window.__agyNativeCaf === 'function'
    ? window.__agyNativeCaf
    : (typeof window.cancelAnimationFrame === 'function' ? window.cancelAnimationFrame.bind(window) : null);

  var rafQueue = [];
  var rafById = Object.create(null);
  var rafNextId = 1;
  var pumpId = 0;
  var accLastTs = -1;
  var accCarry = 0;

  var isHalted = function () {
    return Boolean(state.paused || state.occluded || document.hidden);
  };

  var pump = function (ts) {
    pumpId = 0;
    if (isHalted() || rafQueue.length === 0) return;
    var interval = 1000 / Math.max(5, Math.min(120, state.fpsCap));
    if (accLastTs >= 0) {
      var dt = ts - accLastTs;
      if (dt < 0) dt = 0;
      if (dt > interval * 4) dt = interval;
      accCarry += dt;
      accLastTs = ts;
      if (accCarry + 0.5 < interval) {
        pumpId = nativeRaf(pump);
        return;
      }
      accCarry = accCarry % interval;
    } else {
      accLastTs = ts;
      accCarry = 0;
    }
    var batch = rafQueue;
    rafQueue = [];
    for (var i = 0; i < batch.length; i += 1) {
      var item = batch[i];
      if (!item || item.canceled) continue;
      delete rafById[item.id];
      try { item.cb(ts); } catch (_) {}
    }
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ op: 'we-frame', t: ts }, '*');
      }
    } catch (_) {}
    if (rafQueue.length > 0 && !isHalted() && !pumpId) {
      pumpId = nativeRaf(pump);
    }
  };

  var ensurePump = function () {
    if (!nativeRaf || isHalted() || rafQueue.length === 0 || pumpId) return;
    accLastTs = -1;
    accCarry = 0;
    pumpId = nativeRaf(pump);
  };

  if (nativeRaf) {
    var wrappedRaf = function (cb) {
      if (typeof cb !== 'function') return 0;
      var id = rafNextId++;
      var entry = { id: id, cb: cb, canceled: false };
      rafById[id] = entry;
      rafQueue.push(entry);
      if (!isHalted() && !pumpId) {
        pumpId = nativeRaf(pump);
      }
      return id;
    };
    wrappedRaf.__agyVsyncSkipper = true;
    wrappedRaf.__weThrottled = true;
    window.requestAnimationFrame = wrappedRaf;
    window.cancelAnimationFrame = function (id) {
      var entry = rafById[id];
      if (entry) {
        entry.canceled = true;
        delete rafById[id];
        return;
      }
      if (nativeCaf) {
        try { nativeCaf(id); } catch (_) {}
      }
    };
  }

  var applyFpsCap = function (nextFps) {
    var clamped = clampFps(nextFps);
    state.fpsCap = clamped;
    accCarry = 0;
    if (origSetFps) {
      try { origSetFps(clamped); } catch (_) {}
    }
  };

  var syncPauseState = function () {
    var halted = isHalted();
    if (origSetPaused) {
      try { origSetPaused(halted); } catch (_) {}
    }
    if (!halted) ensurePump();
  };

  window.__weSetFps = applyFpsCap;
  window.__weGetFpsCap = function () { return state.fpsCap; };
  window.__weSetPaused = function (p) {
    state.paused = Boolean(p);
    syncPauseState();
  };
  window.__weSetOcclusion = function (occ) {
    state.occluded = Boolean(occ);
    syncPauseState();
  };
  document.addEventListener('visibilitychange', syncPauseState);

  applyFpsCap(state.fpsCap);
  if (state.paused) syncPauseState();

  var forwardPointerMessage = function (msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.event === 'leave') {
      if (origPointerLeave) { try { origPointerLeave(); } catch (_) {} }
      return;
    }
    var src = (msg.pointer && typeof msg.pointer === 'object') ? msg.pointer : msg;
    var vw = Math.max(1, window.innerWidth || 1);
    var vh = Math.max(1, window.innerHeight || 1);
    var px = Number.isFinite(Number(src.clientX))
      ? Number(src.clientX)
      : Number.isFinite(Number(src.rx))
        ? Number(src.rx) * vw
        : Number.isFinite(Number(src.x))
          ? ((Number(src.x) >= 0 && Number(src.x) <= 1 && !src.inPixels) ? Number(src.x) * vw : Number(src.x))
          : 0;
    var py = Number.isFinite(Number(src.clientY))
      ? Number(src.clientY)
      : Number.isFinite(Number(src.ry))
        ? Number(src.ry) * vh
        : Number.isFinite(Number(src.y))
          ? ((Number(src.y) >= 0 && Number(src.y) <= 1 && !src.inPixels) ? Number(src.y) * vh : Number(src.y))
          : 0;
    var mods = (src.ctrl ? 1 : 0) | (src.shift ? 2 : 0) | (src.alt ? 4 : 0) | (src.meta ? 8 : 0);
    if (msg.event === 'wheel') {
      if (origPushWheel) {
        try { origPushWheel(px, py, Number(src.dx) || 0, Number(src.dy) || 0, Number(src.mode) || 0, mods); } catch (_) {}
      }
      return;
    }
    var btns = Number.isFinite(Number(src.buttons))
      ? Number(src.buttons)
      : (msg.event === 'down' || src.type === 'mousedown' || src.type === 'pointerdown' ? 1 : 0);
    if (origPushPointer) {
      try {
        if (origPushPointer.length <= 1) origPushPointer(src);
        else origPushPointer(px, py, btns, mods);
      } catch (_) {}
    }
  };

  window.addEventListener('message', function (ev) {
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.source !== 'agy-prism-stage' && msg.type !== 'we-pointer') return;
    if (msg.type === 'we-fps-cap' || msg.type === 'fps') {
      if (Number.isFinite(Number(msg.fps)) && Number(msg.fps) > 0) applyFpsCap(msg.fps);
    } else if (msg.type === 'we-props' || msg.type === 'props') {
      var patch = msg.props || msg.properties || msg.wire;
      if (patch && typeof patch === 'object') window.__weUpdateProps(patch);
    } else if (msg.type === 'seedProps') {
      var seed = msg.props || msg.properties || msg.wire;
      if (seed && typeof seed === 'object' && typeof window.__weSeedProps === 'function') {
        try { window.__weSeedProps(normalizeWireProps(seed)); } catch (_) {}
      }
    } else if (msg.type === 'we-pause' || msg.type === 'pause') {
      window.__weSetPaused(Boolean(msg.paused));
    } else if (msg.type === 'occlusion') {
      window.__weSetOcclusion(Boolean(msg.occluded));
    } else if (msg.type === 'we-pointer' || msg.type === 'pointer') {
      forwardPointerMessage(msg);
    } else if (msg.type === 'audio' && msg.bins && typeof window.__wePushAudio === 'function') {
      try { window.__wePushAudio(msg.bins); } catch (_) {}
    }
  });
})();`;
}

/**
 * Injects `<base href>`, `window.__weFocusGuard`, full extracted `webwallgl` Web API shim
 * (with graceful built-in fallback), vsync rAF frame-skipper + Prism bridge, and
 * `window.__weSeedProps(...)` into an HTML wallpaper document before any author script runs.
 */
export function injectWebWallpaperHtml(
  rawHtml,
  {
    baseHref = '',
    seedProps = {},
    projectJson = null,
    userOverrides = null,
    fps = 30,
    sceneLiveFps = 0,
    paused = false,
  } = {},
) {
  const html = typeof rawHtml === 'string' ? rawHtml : String(rawHtml ?? '');
  const hasBase = /<base\s/i.test(html);
  const hasViewport = /<meta\s[^>]*name\s*=\s*["']?viewport/i.test(html);
  const baseTag = baseHref && !hasBase ? `<base href="${escapeHtmlAttr(baseHref)}">` : '';
  const viewportTag = !hasViewport ? '<meta name="viewport" content="width=device-width,initial-scale=1">' : '';
  const effFps = Number(sceneLiveFps) > 0 ? Number(sceneLiveFps) : (Number(fps) > 0 ? Number(fps) : 30);
  const siteRootPath = siteRootPathFromBaseHref(baseHref);
  const extractedShim = getWebWallGLWebShim();
  const mergedOverrides = {
    ...unwrapOverrideMap(seedProps),
    ...unwrapOverrideMap(userOverrides),
  };
  const seedScript = projectJson
    ? buildSeedPropsScript(projectJson, mergedOverrides)
    : buildSeedPropsScript(seedProps, userOverrides || {});

  const injectedBlock = [
    baseTag,
    viewportTag,
    `<script data-agy-prism="focus-guard">${escapeInlineScript(buildFocusGuardScript())}</script>`,
    siteRootPath ? `<script data-agy-prism="we-site-root">window.__weSiteRoot=${safeInlineJson(siteRootPath)};</script>` : '',
    extractedShim
      ? `<script data-agy-prism="we-shim">${escapeInlineScript(extractedShim)}</script>`
      : `<script data-agy-prism="we-shim">${escapeInlineScript(buildWebShimScript(seedProps, { fps: effFps, paused }))}</script>`,
    `<script data-agy-prism="we-bridge">${escapeInlineScript(buildVsyncRafAndBridgeScript({ fps: effFps, paused }))}</script>`,
    seedScript ? `<script data-agy-prism="we-seed">${escapeInlineScript(seedScript)}</script>` : '',
  ].filter(Boolean).join('\n');

  const headMatch = /<head(?:\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const idx = headMatch.index + headMatch[0].length;
    return `${html.slice(0, idx)}\n${injectedBlock}\n${html.slice(idx)}`;
  }

  const htmlMatch = /<html(?:\s[^>]*)?>/i.exec(html);
  if (htmlMatch) {
    const idx = htmlMatch.index + htmlMatch[0].length;
    return `${html.slice(0, idx)}\n<head>${injectedBlock}</head>\n${html.slice(idx)}`;
  }

  return `<!DOCTYPE html>\n<html><head><meta charset="utf-8">${injectedBlock}</head><body>\n${html}\n</body></html>`;
}

/** Map Prism `fit` (`cover|contain|center|fill`) to WebWallGL fit (`cover|contain|stretch`). */
function mapPrismFitToWebWallGL(fit) {
  const f = String(fit || 'cover').trim().toLowerCase();
  if (f === 'contain' || f === 'center') return 'contain';
  if (f === 'fill' || f === 'stretch') return 'stretch';
  return 'cover';
}

/** Map Prism `fit` (`cover|contain|center|fill`) to CSS `object-fit`. */
function mapPrismFitToCss(fit) {
  const f = String(fit || 'cover').trim().toLowerCase();
  if (f === 'center') return 'none';
  if (f === 'contain' || f === 'fill' || f === 'cover') return f;
  return 'cover';
}

/** Flatten WE wire properties `{ name: { value } }` into scalar map `{ name: value }`. */
function flattenWirePropsMap(wireProps) {
  const out = {};
  if (!wireProps || typeof wireProps !== 'object') return out;
  for (const [k, raw] of Object.entries(wireProps)) {
    if (raw && typeof raw === 'object' && 'value' in raw) {
      out[k] = raw.value;
    } else if (raw !== undefined) {
      out[k] = raw;
    }
  }
  return out;
}

/**
 * Generates the WebWallGL WebGL2 live scene HTML document for `/scene-live/<token>`.
 */
function buildWebWallGLSceneHtml(
  item = {},
  config = {},
  {
    token = '',
    workshopId = '',
    sceneFilesBase = '',
    engineScriptUrl = './engine/webwallgl.global.min.js',
    weAssetsAvailable = false,
    wireProps = null,
    sceneVideoUrl = '',
    sceneImageUrl = '',
    sceneBgUrl = '',
    thumbUrl = '',
    audioUrl = '',
  } = {},
) {
  const onBattery = Boolean(config.onBattery);
  const baseFps = Math.max(5, Math.min(120, Number(config.sceneLiveFps) || Number(config.fpsCap) || 30));
  const paused = Boolean(config.paused);
  const muted = config.muted !== false;
  const volume = Number.isFinite(Number(config.volume)) ? Math.min(1, Math.max(0, Number(config.volume))) : 0.5;
  const rawFit = String(config.fit || 'cover').trim().toLowerCase();
  const effToken = String(token || item.token || item.id || '').trim();
  const resolvedBase = sceneFilesBase || (effToken ? `../scene-files/${encodeURIComponent(effToken)}` : '');
  const payloadJson = safeInlineJson({
    id: item.id || 'scene',
    title: item.title || 'Prism Scene',
    token: effToken,
    workshopId: String(workshopId || item.workshopId || '').trim(),
    sceneFilesBase: resolvedBase,
    weAssetsAvailable: Boolean(weAssetsAvailable),
    sceneVideoUrl: String(sceneVideoUrl || ''),
    sceneImageUrl: String(sceneImageUrl || ''),
    sceneBgUrl: String(sceneBgUrl || ''),
    thumbUrl: String(thumbUrl || ''),
    audioUrl: String(audioUrl || ''),
    rawFit,
    fit: mapPrismFitToWebWallGL(rawFit),
    fitCss: mapPrismFitToCss(rawFit),
    baseFps,
    onBattery,
    paused,
    muted,
    volume,
    autoQuality: config.sceneAutoQuality !== false,
    initialProps: flattenWirePropsMap(wireProps || item.wireProps || {}),
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtmlAttr(item.title || 'Prism Live Scene')}</title>
<script data-agy-prism="focus-guard">${buildFocusGuardScript()}</script>
<script src="${escapeHtmlAttr(engineScriptUrl || './engine/webwallgl.global.min.js')}"></script>
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    overflow: hidden; background: #090a0f; user-select: none;
  }
  #stage-root, #wp, #underlay, #fallback-bg, #fallback-video {
    position: fixed; inset: 0; width: 100%; height: 100%;
    overflow: hidden; pointer-events: none;
  }
  #underlay {
    display: block; object-fit: var(--prism-fit-css, cover);
    opacity: 1; transition: opacity 220ms ease;
  }
  #underlay.hidden { opacity: 0; }
  #wp {
    opacity: 0; transition: opacity 220ms ease;
  }
  #wp.ready { opacity: 1; }
  #wp canvas {
    display: block; width: 100%; height: 100%;
  }
  #fallback-bg {
    display: block; object-fit: var(--prism-fit-css, cover);
    opacity: 0; transition: opacity 220ms ease;
  }
  #fallback-bg.ready { opacity: 1; }
  #fallback-video {
    display: block; object-fit: var(--prism-fit-css, cover);
    opacity: 0; transition: opacity 220ms ease;
  }
  #fallback-video.ready { opacity: 1; }
</style>
</head>
<body translate="no" data-no-translate="true" data-ag-no-i18n="1">
<div id="stage-root" translate="no" data-no-translate="true" data-ag-no-i18n="1">
  <img id="underlay" alt="" decoding="async" />
  <div id="wp"></div>
  <img id="fallback-bg" alt="" decoding="async" />
  <video id="fallback-video" playsinline loop preload="auto" muted></video>
  <audio id="fallback-audio" loop preload="none"></audio>
</div>
<script>
(function () {
  var cfg = ${payloadJson};
  var host = document.getElementById('wp');
  var underlay = document.getElementById('underlay');
  var fallbackBg = document.getElementById('fallback-bg');
  var fallbackVid = document.getElementById('fallback-video');
  var fallbackAud = document.getElementById('fallback-audio');

  var LOAD_HANG_MS = 30000;
  var diagTail = [];
  var disposed = false;
  var fallbackActive = false;
  var fallbackReason = '';
  var fallbackAudioAttached = false;
  var loadSettled = false;
  var loadGen = 0;
  var loadWatchdog = 0;
  var sceneInfo = null;
  var inst = null;

  var clampNum = function (v, lo, hi) {
    var n = Number(v);
    if (!Number.isFinite(n)) return lo;
    return Math.min(hi, Math.max(lo, n));
  };

  var mapFit = function (v) {
    var s = String(v || 'cover').trim().toLowerCase();
    if (s === 'contain' || s === 'center') return 'contain';
    if (s === 'fill' || s === 'stretch') return 'stretch';
    return 'cover';
  };

  var mapFitCss = function (v) {
    var s = String(v || 'cover').trim().toLowerCase();
    if (s === 'center') return 'none';
    if (s === 'contain' || s === 'fill' || s === 'cover') return s;
    return 'cover';
  };

  var flattenProps = function (raw) {
    var out = {};
    if (!raw || typeof raw !== 'object') return out;
    var keys = Object.keys(raw);
    for (var i = 0; i < keys.length; i += 1) {
      var k = keys[i];
      var v = raw[k];
      if (v && typeof v === 'object' && 'value' in v) out[k] = v.value;
      else if (v !== undefined) out[k] = v;
    }
    return out;
  };

  var runtime = {
    paused: Boolean(cfg.paused),
    occluded: false,
    onBattery: Boolean(cfg.onBattery),
    baseFps: clampNum(Math.round(Number(cfg.baseFps) || 30), 5, 120),
    muted: Boolean(cfg.muted),
    volume: clampNum(cfg.volume, 0, 1),
    fit: mapFit(cfg.fit || cfg.rawFit),
    fitCss: mapFitCss(cfg.rawFit || cfg.fit),
    props: flattenProps(cfg.initialProps)
  };

  var applyFitCssVar = function (cssVal) {
    try {
      document.documentElement.style.setProperty('--prism-fit-css', cssVal || 'cover');
      if (underlay) underlay.style.objectFit = cssVal || 'cover';
      if (fallbackBg) fallbackBg.style.objectFit = cssVal || 'cover';
      if (fallbackVid) fallbackVid.style.objectFit = cssVal || 'cover';
    } catch (_) {}
  };
  applyFitCssVar(runtime.fitCss);

  if (cfg.thumbUrl && underlay) {
    underlay.onerror = function () {
      try { underlay.classList.add('hidden'); } catch (_) {}
    };
    underlay.src = cfg.thumbUrl;
  } else if (underlay) {
    underlay.classList.add('hidden');
  }

  var guardFps = null;
  var effFps = function () {
    if (guardFps !== null) return clampNum(Math.round(guardFps), 5, 120);
    return runtime.onBattery ? Math.min(15, runtime.baseFps) : runtime.baseFps;
  };
  var currentFps = clampNum(Math.round(effFps()), 5, 120);

  var applySceneFps = function (targetFps) {
    var nextFps = clampNum(Math.round(Number(targetFps)), 5, 120);
    if (nextFps === currentFps) return false;
    currentFps = nextFps;
    applied.fps = nextFps;
    if (inst && !disposed && !fallbackActive && typeof inst.setFps === 'function') {
      try { inst.setFps(nextFps); } catch (_) {}
    }
    return true;
  };

  var hbFrames = 0;
  var hbRafId = 0;
  var hbTimer = 0;
  var captureInflight = false;

  var stopHeartbeatLoop = function () {
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = 0;
    }
    if (hbRafId) {
      try { cancelAnimationFrame(hbRafId); } catch (_) {}
      hbRafId = 0;
    }
  };

  var tickHeartbeatFrames = function () {
    hbRafId = 0;
    if (disposed || fallbackActive || !loadSettled || shouldPause()) return;
    hbFrames += 1;
    hbRafId = requestAnimationFrame(tickHeartbeatFrames);
  };

  var syncHeartbeatLoop = function () {
    if (disposed || fallbackActive || !loadSettled || shouldPause()) {
      stopHeartbeatLoop();
      return;
    }
    if (!hbRafId && typeof requestAnimationFrame === 'function') {
      hbRafId = requestAnimationFrame(tickHeartbeatFrames);
    }
    if (!hbTimer) {
      hbTimer = setInterval(function () {
        if (disposed || fallbackActive || !loadSettled || shouldPause()) {
          stopHeartbeatLoop();
          return;
        }
        var reportedFrames = (inst && inst.stats && Number.isFinite(Number(inst.stats.frames)))
          ? Number(inst.stats.frames)
          : hbFrames;
        try {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({
              source: 'agy-prism-scene',
              type: 'heartbeat',
              frames: reportedFrames,
              fps: currentFps,
              ts: Date.now()
            }, '*');
          }
        } catch (_) {}
      }, 1000);
    }
  };

  var evaluateCanvasLuma64 = function (srcCanvas, blobSize) {
    var off = document.createElement('canvas');
    off.width = 64;
    off.height = 64;
    var octx = off.getContext('2d', { willReadFrequently: true });
    if (!octx) return { ok: false, reason: 'no-2d-ctx' };
    octx.drawImage(srcCanvas, 0, 0, 64, 64);
    var data = octx.getImageData(0, 0, 64, 64).data;
    var n = 64 * 64;
    var lit = 0;
    var mean = 0;
    var m2 = 0;
    for (var i = 0; i < n; i += 1) {
      var idx = i * 4;
      var y = 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
      if (y >= 12) lit += 1;
      var d = y - mean;
      mean += d / (i + 1);
      m2 += d * (y - mean);
    }
    var litRatio = lit / n;
    var variance = m2 / n;
    var minBytes = Math.max(4096, Math.floor(srcCanvas.width * srcCanvas.height * 0.02));
    var ok = litRatio >= 0.02 && variance >= 4 && blobSize >= minBytes;
    return {
      ok: ok,
      reason: ok ? 'ok' : (blobSize < minBytes ? 'blob-too-small' : (litRatio < 0.02 ? 'frame-too-dark' : 'low-variance')),
      litRatio: litRatio,
      variance: variance,
      minBytes: minBytes
    };
  };

  var handleCaptureFrameRequest = function (frameUrl, cacheUrl) {
    if (disposed || fallbackActive || captureInflight || !loadSettled) return;
    var encTok = cfg.token ? encodeURIComponent(cfg.token) : '';
    var targetFrameUrl = String(frameUrl || (encTok ? ('../scene-frame/' + encTok) : ''));
    var targetCacheUrl = String(cacheUrl || (encTok ? ('../scene-frame-cache/' + encTok) : ''));
    if (!targetFrameUrl || !targetCacheUrl) return;
    var srcCanvas = (inst && inst.canvas instanceof HTMLCanvasElement)
      ? inst.canvas
      : (host ? host.querySelector('canvas') : null);
    if (!srcCanvas || !srcCanvas.width || !srcCanvas.height) return;
    captureInflight = true;
    var finish = function () { captureInflight = false; };
    fetch(targetFrameUrl, { method: 'HEAD', cache: 'no-store' })
      .then(function (headRes) {
        if (disposed || fallbackActive) { finish(); return; }
        if (headRes && headRes.status === 204) {
          var ew = Number(headRes.headers.get('X-WE-GPU-W')) || 0;
          var eh = Number(headRes.headers.get('X-WE-GPU-H')) || 0;
          if (ew > 0 && eh > 0 && (ew * eh) >= (srcCanvas.width * srcCanvas.height * 0.95)) {
            notifyParent('frame-capture', { ok: true, skipped: true, reason: 'existing-sufficient', width: ew, height: eh });
            finish();
            return;
          }
        }
        requestAnimationFrame(function () {
          if (disposed || fallbackActive || !srcCanvas.width || !srcCanvas.height) { finish(); return; }
          try {
            srcCanvas.toBlob(function (blob) {
              if (!blob || disposed || fallbackActive) { finish(); return; }
              var gate;
              try {
                gate = evaluateCanvasLuma64(srcCanvas, blob.size);
              } catch (_) {
                finish();
                return;
              }
              if (!gate.ok) {
                notifyParent('frame-capture', { ok: false, rejected: true, reason: gate.reason, litRatio: gate.litRatio, variance: gate.variance, bytes: blob.size });
                finish();
                return;
              }
              fetch(targetCacheUrl, {
                method: 'PUT',
                headers: { 'Content-Type': 'image/png' },
                body: blob
              }).then(function (putRes) {
                notifyParent('frame-capture', { ok: Boolean(putRes && putRes.ok), status: putRes ? putRes.status : 0, width: srcCanvas.width, height: srcCanvas.height, bytes: blob.size });
              }).catch(function () {}).finally(finish);
            }, 'image/png');
          } catch (_) {
            finish();
          }
        });
      })
      .catch(finish);
  };

  var effRenderDpr = function () {
    var rawDpr = Number(window.devicePixelRatio) || 1;
    var cap = runtime.onBattery ? 1.0 : 1.5;
    return Math.max(0.75, Math.min(rawDpr, cap));
  };

  var effVol = function () {
    return runtime.muted ? 0 : runtime.volume;
  };

  var shouldPause = function () {
    return Boolean(runtime.paused || runtime.occluded || document.hidden);
  };

  var notifyParent = function (type, extra) {
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage(Object.assign({ source: 'agy-prism-scene', type: type, id: cfg.id }, extra || {}), '*');
      }
    } catch (_) {}
  };

  var pushDiag = function (msg, level) {
    if (diagTail.length >= 64) diagTail.shift();
    diagTail.push({
      level: level === 'error' || level === 'warn' ? level : 'info',
      msg: String(msg ?? '').slice(0, 400),
      ts: Date.now()
    });
  };

  var disarmWatchdog = function () {
    if (loadWatchdog) {
      clearTimeout(loadWatchdog);
      loadWatchdog = 0;
    }
  };

  var revealLiveHost = function () {
    if (disposed || fallbackActive) return;
    if (host) host.classList.add('ready');
    if (underlay) underlay.classList.add('hidden');
  };

  var applied = {
    paused: false,
    volume: effVol(),
    fit: runtime.fit,
    fps: effFps(),
    renderDpr: effRenderDpr(),
    propsSig: JSON.stringify(runtime.props || {})
  };

  var syncFallbackMedia = function () {
    if (!fallbackActive || disposed) return;
    var halt = shouldPause();
    var vol = effVol();
    if (fallbackVid && fallbackVid.getAttribute('src')) {
      try {
        fallbackVid.muted = Boolean(runtime.muted || vol <= 0.005);
        fallbackVid.volume = clampNum(runtime.volume, 0, 1);
        fallbackVid.style.objectFit = runtime.fitCss;
        if (halt) fallbackVid.pause();
        else fallbackVid.play().catch(function () { fallbackVid.muted = true; fallbackVid.play().catch(function () {}); });
      } catch (_) {}
    }
    if (fallbackAud && cfg.audioUrl) {
      try {
        var wantAud = !halt && !runtime.muted && vol > 0.005;
        fallbackAud.muted = Boolean(runtime.muted || vol <= 0.005);
        fallbackAud.volume = vol;
        if (!wantAud) {
          if (fallbackAudioAttached) fallbackAud.pause();
        } else {
          if (!fallbackAudioAttached) {
            fallbackAudioAttached = true;
            fallbackAud.preload = 'auto';
            fallbackAud.src = cfg.audioUrl;
          }
          fallbackAud.play().catch(function () {});
        }
      } catch (_) {}
    }
  };

  var loadFallbackImage = function () {
    if (disposed || !fallbackBg) return;
    var primary = cfg.sceneImageUrl || cfg.sceneBgUrl || cfg.thumbUrl;
    if (!primary) return;
    var triedThumb = false;
    fallbackBg.onload = function () {
      if (disposed) return;
      fallbackBg.classList.add('ready');
      if (underlay) underlay.classList.add('hidden');
    };
    fallbackBg.onerror = function () {
      if (!triedThumb && cfg.thumbUrl && primary !== cfg.thumbUrl) {
        triedThumb = true;
        fallbackBg.src = cfg.thumbUrl;
      }
    };
    fallbackBg.src = primary;
  };

  var isSuperseded503Error = function (errOrReason) {
    if (!errOrReason) return false;
    if (typeof errOrReason === 'object') {
      var st = Number(errOrReason.status || errOrReason.statusCode || 0);
      if (st === 503) return true;
    }
    var txt = typeof errOrReason === 'string'
      ? errOrReason
      : String((errOrReason && (errOrReason.message || errOrReason.error)) || errOrReason || '');
    return /\\b503\\b|superseded|service unavailable/i.test(txt);
  };

  var activateFallback = function (reason) {
    if (disposed || fallbackActive) return;
    if (isSuperseded503Error(reason)) {
      disposeAll();
      return;
    }
    fallbackActive = true;
    fallbackReason = String(reason || 'load-failed');
    loadSettled = false;
    loadGen += 1;
    disarmWatchdog();
    stopHeartbeatLoop();
    pushDiag('WebWallGL fallback (' + fallbackReason + ')', 'warn');
    if (host) host.classList.remove('ready');
    if (inst) {
      try { inst.destroy({ releasePkgCache: true }); } catch (_) {}
      inst = null;
    }
    if (cfg.sceneVideoUrl && fallbackVid) {
      var fellBackToBg = false;
      fallbackVid.muted = Boolean(runtime.muted || effVol() <= 0.005);
      fallbackVid.volume = clampNum(runtime.volume, 0, 1);
      fallbackVid.oncanplay = function () {
        if (disposed) return;
        fallbackVid.classList.add('ready');
        if (underlay) underlay.classList.add('hidden');
        syncFallbackMedia();
      };
      fallbackVid.onerror = function () {
        if (disposed || fellBackToBg) return;
        fellBackToBg = true;
        try {
          fallbackVid.classList.remove('ready');
          fallbackVid.removeAttribute('src');
          fallbackVid.load();
        } catch (_) {}
        loadFallbackImage();
      };
      fallbackVid.src = cfg.sceneVideoUrl;
      syncFallbackMedia();
    } else {
      loadFallbackImage();
    }
    notifyParent('fallback', { reason: fallbackReason });
  };

  var syncControls = function () {
    if (disposed) return;
    if (fallbackActive) {
      syncFallbackMedia();
      return;
    }
    if (!inst) return;
    var wantPause = shouldPause();
    if (wantPause) {
      if (!applied.paused) {
        applied.paused = true;
        try { inst.pause(); } catch (_) {}
      }
    } else if (loadSettled && applied.paused) {
      applied.paused = false;
      try { inst.resume(); } catch (_) {}
    }
    var wantVol = effVol();
    if (applied.volume !== wantVol) {
      applied.volume = wantVol;
      try { inst.setVolume(wantVol); } catch (_) {}
    }
    if (applied.fit !== runtime.fit) {
      applied.fit = runtime.fit;
      try { inst.setFit(runtime.fit); } catch (_) {}
    }
    var wantFps = effFps();
    applySceneFps(wantFps);
    var wantDpr = effRenderDpr();
    if (applied.renderDpr !== wantDpr) {
      applied.renderDpr = wantDpr;
      try { if (typeof inst.setRenderDpr === 'function') inst.setRenderDpr(wantDpr); } catch (_) {}
    }
    if (loadSettled && runtime.props) {
      var nextSig = JSON.stringify(runtime.props);
      if (nextSig !== applied.propsSig) {
        applied.propsSig = nextSig;
        try { inst.setProperties(runtime.props); } catch (_) {}
      }
    }
    syncHeartbeatLoop();
  };

  var disposeAll = function () {
    if (disposed) return;
    disposed = true;
    loadSettled = false;
    loadGen += 1;
    disarmWatchdog();
    stopHeartbeatLoop();
    if (inst) {
      try { inst.destroy({ releasePkgCache: true }); } catch (_) {}
      inst = null;
    }
    try {
      if (underlay) {
        underlay.onload = null;
        underlay.onerror = null;
        underlay.removeAttribute('src');
      }
    } catch (_) {}
    try {
      if (fallbackBg) {
        fallbackBg.onload = null;
        fallbackBg.onerror = null;
        fallbackBg.removeAttribute('src');
      }
    } catch (_) {}
    try {
      if (fallbackVid) {
        fallbackVid.pause();
        fallbackVid.oncanplay = null;
        fallbackVid.onerror = null;
        fallbackVid.removeAttribute('src');
        fallbackVid.load();
      }
    } catch (_) {}
    try {
      if (fallbackAud) {
        fallbackAud.pause();
        fallbackAud.removeAttribute('src');
        fallbackAud.load();
      }
    } catch (_) {}
  };

  window.__wpStats = {
    frame: function () { return inst ? inst.stats : null; },
    fps: function () { return currentFps; },
    frames: function () { return hbFrames; },
    ready: function () { return Boolean(loadSettled && !fallbackActive && !disposed); },
    info: function () { return (inst && inst.info) || sceneInfo || null; },
    diag: function () { return diagTail.slice(); },
    fallback: function () { return fallbackReason; }
  };

  window.__wp = {
    pause: function () {
      runtime.paused = true;
      syncControls();
    },
    resume: function () {
      runtime.paused = false;
      syncControls();
    },
    setFit: function (fitVal) {
      runtime.fit = mapFit(fitVal);
      runtime.fitCss = mapFitCss(fitVal);
      applyFitCssVar(runtime.fitCss);
      syncControls();
    },
    setVolume: function (vol) {
      var v = clampNum(vol, 0, 1);
      runtime.volume = v;
      runtime.muted = v <= 0.005;
      syncControls();
    },
    setSceneFps: function (fpsVal) {
      runtime.baseFps = clampNum(Math.round(Number(fpsVal) || 30), 5, 120);
      if (guardFps === null) applySceneFps(effFps());
    },
    updateWebProps: function (wire) {
      runtime.props = Object.assign({}, runtime.props, flattenProps(wire));
      syncControls();
    },
    pushPointer: function (u, v, buttons, mods) {
      if (inst && loadSettled && !disposed && !fallbackActive) {
        try { inst.pushPointer(clampNum(u, 0, 1), clampNum(v, 0, 1), Number(buttons) || 0, Number(mods) || 0); } catch (_) {}
      }
    },
    pointerLeave: function () {
      if (inst && loadSettled && !disposed && !fallbackActive) {
        try { inst.pointerLeave(); } catch (_) {}
      }
    },
    pushWheel: function (dx, dy, mode, mods) {
      if (inst && loadSettled && !disposed && !fallbackActive) {
        try { inst.pushWheel(Number(dx) || 0, Number(dy) || 0, Number(mode) || 0, Number(mods) || 0); } catch (_) {}
      }
    },
    setOcclusion: function (payload) {
      if (typeof payload === 'boolean') {
        runtime.occluded = payload;
        syncControls();
        return;
      }
      if (inst && !disposed && !fallbackActive) {
        try { inst.setOcclusion(payload ?? null); } catch (_) {}
      }
    },
    release: function () {
      loadGen += 1;
      loadSettled = false;
      disarmWatchdog();
      if (inst) { try { inst.release(); } catch (_) {} }
    },
    destroy: function () {
      disposeAll();
    },
    getState: function () {
      return {
        id: cfg.id,
        ready: Boolean(loadSettled),
        paused: shouldPause(),
        fit: runtime.fit,
        volume: effVol(),
        muted: runtime.muted,
        fallback: fallbackReason || null,
        fps: inst && inst.stats ? inst.stats.fps : currentFps,
        currentFps: currentFps,
        running: inst && inst.stats ? inst.stats.running : false
      };
    }
  };

  window.addEventListener('message', function (ev) {
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'we-pointer') {
      if (!inst || !loadSettled || disposed || fallbackActive) return;
      if (msg.event === 'leave') {
        try { inst.pointerLeave(); } catch (_) {}
        return;
      }
      if (msg.event === 'wheel') {
        try { inst.pushWheel(Number(msg.dx) || 0, Number(msg.dy) || 0, Number(msg.mode) || 0, Number(msg.mods) || 0); } catch (_) {}
        return;
      }
      var u = Number.isFinite(Number(msg.x)) ? clampNum(msg.x, 0, 1) : clampNum((Number(msg.clientX) || 0) / Math.max(1, window.innerWidth), 0, 1);
      var v = Number.isFinite(Number(msg.y)) ? clampNum(msg.y, 0, 1) : clampNum((Number(msg.clientY) || 0) / Math.max(1, window.innerHeight), 0, 1);
      var btns = Number.isFinite(Number(msg.buttons))
        ? Number(msg.buttons)
        : (msg.event === 'down' ? 1 : 0);
      var mods = (msg.ctrl ? 1 : 0) | (msg.shift ? 2 : 0) | (msg.alt ? 4 : 0) | (msg.meta ? 8 : 0);
      try { inst.pushPointer(u, v, btns, mods); } catch (_) {}
      return;
    }
    if (msg.source !== 'agy-prism-stage') return;
    if (msg.type === 'pause') {
      runtime.paused = Boolean(msg.paused);
      syncControls();
    } else if (msg.type === 'we-lifecycle') {
      if (typeof msg.paused === 'boolean') runtime.paused = msg.paused;
      if (typeof msg.muted === 'boolean') runtime.muted = msg.muted;
      if (typeof msg.volume === 'number' && Number.isFinite(msg.volume)) runtime.volume = clampNum(msg.volume, 0, 1);
      syncControls();
    } else if (msg.type === 'occlusion') {
      if (typeof msg.occluded === 'boolean') {
        runtime.occluded = msg.occluded;
        syncControls();
      } else if (msg.payload !== undefined && inst && !disposed && !fallbackActive) {
        try { inst.setOcclusion(msg.payload ?? null); } catch (_) {}
      }
    } else if (msg.type === 'prism-live-guard') {
      if (Number.isFinite(Number(msg.fps)) && Number(msg.fps) > 0) {
        var nextGuardFps = clampNum(Math.round(Number(msg.fps)), 5, 120);
        if (msg.active === false) {
          guardFps = null;
          runtime.baseFps = nextGuardFps;
        } else {
          guardFps = nextGuardFps;
        }
        applySceneFps(nextGuardFps);
      } else if (msg.active === false) {
        guardFps = null;
        applySceneFps(effFps());
      }
    } else if (msg.type === 'prism-scene-resume') {
      if (!disposed && !fallbackActive && inst) {
        runtime.paused = false;
        applied.paused = false;
        try {
          if (typeof inst.resume === 'function') inst.resume();
          else if (typeof inst.play === 'function') inst.play();
        } catch (_) {}
        syncHeartbeatLoop();
      } else if (!disposed && fallbackActive) {
        runtime.paused = false;
        syncFallbackMedia();
      }
    } else if (msg.type === 'prism-capture-frame') {
      handleCaptureFrameRequest(msg.frameUrl, msg.cacheUrl);
    } else if (msg.type === 'fps' || msg.type === 'we-fps-cap') {
      if (Number.isFinite(Number(msg.fps)) && Number(msg.fps) > 0) {
        runtime.baseFps = clampNum(Math.round(Number(msg.fps)), 5, 120);
        if (guardFps === null) applySceneFps(effFps());
      }
    } else if (msg.type === 'audioConfig') {
      if (typeof msg.muted === 'boolean') runtime.muted = msg.muted;
      if (typeof msg.volume === 'number' && Number.isFinite(msg.volume)) runtime.volume = clampNum(msg.volume, 0, 1);
      syncControls();
    } else if (msg.type === 'fit') {
      runtime.fit = mapFit(msg.fit);
      runtime.fitCss = mapFitCss(msg.fit);
      applyFitCssVar(runtime.fitCss);
      syncControls();
    } else if ((msg.type === 'props' || msg.type === 'seedProps') && msg.props && typeof msg.props === 'object') {
      var flat = flattenProps(msg.props);
      runtime.props = msg.type === 'seedProps' ? flat : Object.assign({}, runtime.props, flat);
      syncControls();
    } else if (msg.type === 'battery') {
      runtime.onBattery = Boolean(msg.onBattery);
      syncControls();
    } else if (msg.type === 'pointer' && msg.pointer) {
      if (!inst || !loadSettled || disposed || fallbackActive) return;
      var pt = msg.pointer;
      var pu = Number.isFinite(Number(pt.rx)) ? clampNum(pt.rx, 0, 1) : clampNum((Number(pt.x) || 0) / Math.max(1, window.innerWidth), 0, 1);
      var pv = Number.isFinite(Number(pt.ry)) ? clampNum(pt.ry, 0, 1) : clampNum((Number(pt.y) || 0) / Math.max(1, window.innerHeight), 0, 1);
      var pBtns = pt.type === 'mousedown' || pt.type === 'pointerdown' ? 1 : 0;
      try { inst.pushPointer(pu, pv, pBtns, 0); } catch (_) {}
    } else if (msg.type === 'dispose') {
      disposeAll();
    }
  });

  document.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  document.addEventListener('visibilitychange', syncControls);
  document.addEventListener('freeze', function () {
    runtime.occluded = true;
    syncControls();
  });
  document.addEventListener('resume', function () {
    runtime.occluded = false;
    syncControls();
  });
  window.addEventListener('pagehide', disposeAll);
  window.addEventListener('beforeunload', disposeAll);

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function') {
      navigator.getBattery().then(function (bm) {
        if (!bm || disposed) return;
        var syncBat = function () {
          runtime.onBattery = Boolean(bm.charging === false);
          syncControls();
        };
        syncBat();
        if (typeof bm.addEventListener === 'function') {
          bm.addEventListener('chargingchange', syncBat);
        }
      }).catch(function () {});
    }
  } catch (_) {}

  if (host) {
    host.addEventListener('webglcontextlost', function () {
      if (!disposed && !fallbackActive) activateFallback('webglcontextlost');
    }, true);
  }

  var WWGL = globalThis.WebWallGL;
  if (!WWGL || typeof WWGL.createScene !== 'function' || typeof WWGL.httpSource !== 'function') {
    activateFallback('webwallgl-unavailable');
    return;
  }
  if (!cfg.sceneFilesBase) {
    activateFallback('missing-scene-files-base');
    return;
  }

  try {
    var safeMemStore = function () {
      var m = new Map();
      return {
        get: function (k) { return m.has(k) ? m.get(k) : null; },
        set: function (k, v) { m.set(String(k), String(v)); },
        remove: function (k) { m.delete(String(k)); },
        clear: function () { m.clear(); },
        keys: function () { return Array.from(m.keys()); }
      };
    };
    var makeNsStore = function (prefix) {
      var mem = safeMemStore();
      var domOk = true;
      var readDom = function (k) {
        if (!domOk) return null;
        try { return window.localStorage ? window.localStorage.getItem(prefix + k) : null; } catch (_) { domOk = false; return null; }
      };
      return {
        get: function (k) {
          var dv = readDom(k);
          return dv !== null ? dv : mem.get(k);
        },
        set: function (k, v) {
          mem.set(k, v);
          if (domOk) { try { if (window.localStorage) window.localStorage.setItem(prefix + k, String(v)); } catch (_) { domOk = false; } }
        },
        remove: function (k) {
          mem.remove(k);
          if (domOk) { try { if (window.localStorage) window.localStorage.removeItem(prefix + k); } catch (_) { domOk = false; } }
        },
        clear: function () {
          mem.clear();
        },
        keys: function () {
          return mem.keys();
        }
      };
    };

    var widKey = String(cfg.workshopId || '').trim();
    var rawSrc = WWGL.httpSource(cfg.sceneFilesBase);
    var srcObj = Object.assign({}, rawSrc, {
      key: /^\\d+$/.test(widKey) ? ('workshop/' + widKey) : ('token/' + String(cfg.token || cfg.id || 'scene'))
    });

    inst = WWGL.createScene(host, {
      fit: runtime.fit,
      fps: applied.fps,
      renderDpr: applied.renderDpr,
      volume: applied.volume,
      autoQuality: cfg.autoQuality !== false,
      localAssets: cfg.weAssetsAvailable ? 'lazy' : 'off',
      properties: runtime.props && Object.keys(runtime.props).length ? runtime.props : undefined,
      mountTimeoutMs: LOAD_HANG_MS,
      storageProvider: {
        screen: makeNsStore('we-ss:' + String(cfg.id || 'scene') + ':'),
        global: makeNsStore('we-ss:global:')
      },
      onDiagnostic: pushDiag
    });

    var curGen = ++loadGen;
    inst.on('ready', function (info) {
      if (disposed || curGen !== loadGen || fallbackActive) return;
      sceneInfo = info || sceneInfo;
      revealLiveHost();
      if (shouldPause()) syncControls();
    });
    inst.on('error', function (err) {
      if (disposed || curGen !== loadGen || fallbackActive) return;
      if (isSuperseded503Error(err)) {
        disarmWatchdog();
        disposeAll();
        return;
      }
      if (loadSettled) activateFallback(err && err.message ? err.message : 'runtime-error');
    });

    loadWatchdog = setTimeout(function () {
      loadWatchdog = 0;
      if (disposed || curGen !== loadGen || loadSettled || fallbackActive) return;
      activateFallback('load-timeout-' + LOAD_HANG_MS + 'ms');
    }, LOAD_HANG_MS);

    inst.load(srcObj).then(function () {
      if (disposed || curGen !== loadGen || fallbackActive) return;
      disarmWatchdog();
      loadSettled = true;
      revealLiveHost();
      syncControls();
      notifyParent('ready', { info: (inst && inst.info) || sceneInfo || null });
    }).catch(function (err) {
      if (disposed || curGen !== loadGen || fallbackActive) return;
      disarmWatchdog();
      if (isSuperseded503Error(err)) {
        disposeAll();
        return;
      }
      activateFallback(err && err.message ? err.message : 'load-rejected');
    });
  } catch (bootErr) {
    activateFallback(bootErr && bootErr.message ? bootErr.message : 'boot-error');
  }
})();
</script>
</body>
</html>`;
}

/**
 * Generates an interactive live scene HTML document for `/scene-live/<token>`
 * (handles WebWallGL real-time WE scenes as well as the built-in Prism Aurora & static fallback).
 */
export function buildLiveSceneHtml(
  item = {},
  config = {},
  {
    useWebWallGL = false,
    token = '',
    workshopId = '',
    sceneFilesBase = '',
    engineScriptUrl = '',
    weAssetsAvailable = false,
    wireProps = null,
    sceneVideoUrl = '',
    sceneImageUrl = '',
    sceneBgUrl = '',
    sceneLayers = null,
    orthoWidth = 0,
    orthoHeight = 0,
    thumbUrl = '',
    audioUrl = '',
  } = {},
) {
  if (useWebWallGL && item?.id !== 'builtin-prism-aurora') {
    return buildWebWallGLSceneHtml(item, config, {
      token,
      workshopId,
      sceneFilesBase,
      engineScriptUrl: engineScriptUrl || './engine/webwallgl.global.min.js',
      weAssetsAvailable,
      wireProps,
      sceneVideoUrl,
      sceneImageUrl,
      sceneBgUrl,
      thumbUrl,
      audioUrl,
    });
  }
  const onBattery = Boolean(config.onBattery);
  const baseFps = Math.max(10, Math.min(60, Number(config.sceneLiveFps) || 30));
  const fps = onBattery ? Math.min(15, baseFps) : baseFps;
  const paused = Boolean(config.paused);
  const muted = config.muted !== false;
  const volume = Number.isFinite(Number(config.volume)) ? Math.min(1, Math.max(0, Number(config.volume))) : 0.5;
  const schemeColor = typeof item.schemeColor === 'string' && item.schemeColor ? item.schemeColor : '#669DF6';
  const safeLayers = Array.isArray(sceneLayers) && sceneLayers.length >= 1 ? sceneLayers.slice(0, 36) : null;
  const payloadJson = safeInlineJson({
    id: item.id || 'scene',
    title: item.title || 'Prism Scene',
    isBuiltinAurora: item.id === 'builtin-prism-aurora',
    sceneVideoUrl,
    sceneImageUrl,
    sceneBgUrl,
    sceneLayers: safeLayers,
    orthoWidth: Number(orthoWidth) || 0,
    orthoHeight: Number(orthoHeight) || 0,
    thumbUrl,
    audioUrl,
    schemeColor,
    baseFps,
    fps,
    onBattery,
    paused,
    muted,
    volume,
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtmlAttr(item.title || 'Prism Live Scene')}</title>
<script data-agy-prism="focus-guard">${buildFocusGuardScript()}</script>
<script data-agy-prism="we-shim">${buildWebShimScript(item.wireProps || {}, { fps: baseFps, paused })}</script>
<style>
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%;
    overflow: hidden; background: #090a0f; user-select: none;
  }
  .agy-prism-scene-stage {
    position: fixed; inset: 0; width: 100%; height: 100%; overflow: hidden;
  }
  #stage-bg, #stage-layers-wrap, #stage-video, #stage-canvas {
    position: fixed; inset: 0; width: 100%; height: 100%;
    pointer-events: none;
  }
  #stage-bg {
    object-fit: cover; opacity: 0; transition: opacity 420ms ease;
    transform-origin: center center;
  }
  #stage-bg.ready { opacity: 1; }
  #stage-layers-wrap {
    display: flex; align-items: center; justify-content: center;
    opacity: 0; transition: opacity 420ms ease;
    transform-origin: center center;
  }
  #stage-layers-wrap.ready { opacity: 1; }
  #stage-layers-box {
    position: relative; flex: none;
  }
  .stage-layer-img {
    position: absolute; display: block; object-fit: fill;
    transform-origin: center center; pointer-events: none;
  }
  .stage-layer-canvas {
    position: absolute; left: 0; top: 0; width: 100%; height: 100%;
    display: block; transform-origin: center center; pointer-events: none;
  }
  #stage-video {
    object-fit: cover; opacity: 0; transition: opacity 420ms ease;
  }
  #stage-video.ready { opacity: 1; }
</style>
</head>
<body translate="no" data-no-translate="true" data-ag-no-i18n="1">
<div class="agy-prism-scene-stage" translate="no" data-no-translate="true" data-ag-no-i18n="1">
<img id="stage-bg" alt="" decoding="async" />
<div id="stage-layers-wrap"><div id="stage-layers-box"></div></div>
<video id="stage-video" playsinline loop preload="auto"></video>
<canvas id="stage-canvas"></canvas>
<audio id="stage-audio" loop preload="none"></audio>
</div>
<script>
(function () {
  var cfg = ${payloadJson};
  var canvas = document.getElementById('stage-canvas');
  var ctx = canvas.getContext('2d', { alpha: true });
  var bgImg = document.getElementById('stage-bg');
  var layersWrap = document.getElementById('stage-layers-wrap');
  var layersBox = document.getElementById('stage-layers-box');
  var vid = document.getElementById('stage-video');
  var aud = document.getElementById('stage-audio');
  var hasArtwork = Boolean(cfg.sceneImageUrl || cfg.sceneBgUrl || (cfg.sceneLayers && cfg.sceneLayers.length) || cfg.thumbUrl);
  var layerEls = [];
  var useLayeredMode = false;
  var audioSrcAttached = false;

  var initBaseFps = Math.max(5, Math.min(120, Number(cfg.baseFps || cfg.fps) || 30));
  var initOnBattery = Boolean(cfg.onBattery);
  var currentFps = initOnBattery ? Math.min(15, initBaseFps) : initBaseFps;
  var guardFps = null;
  var hbTimer = 0;
  var captureInflight = false;
  var runtime = {
    paused: Boolean(cfg.paused),
    occluded: false,
    baseFps: initBaseFps,
    onBattery: initOnBattery,
    fps: currentFps,
    frames: 0,
    lastFrameAt: 0,
    pointerX: 0.5,
    pointerY: 0.5,
    targetX: 0.5,
    targetY: 0.5
  };
  var rafId = 0;
  var frameTimer = 0;
  var cachedBgGrad = null;
  var cachedBgGradW = 0;
  var cachedBgGradH = 0;

  window.__wp = runtime;
  window.__wpStats = function () {
    return {
      frames: runtime.frames,
      fps: runtime.fps,
      onBattery: runtime.onBattery,
      paused: runtime.paused,
      occluded: runtime.occluded
    };
  };

  function shouldRender() {
    return !runtime.paused && !runtime.occluded && !document.hidden;
  }

  function releaseBgWillChange() {
    if (bgImg && bgImg.style.willChange && bgImg.style.willChange !== 'auto') {
      bgImg.style.willChange = 'auto';
    }
    if (layersWrap && layersWrap.style.willChange && layersWrap.style.willChange !== 'auto') {
      layersWrap.style.willChange = 'auto';
    }
  }

  function stopRenderLoop() {
    if (frameTimer) {
      clearTimeout(frameTimer);
      frameTimer = 0;
    }
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    releaseBgWillChange();
  }

  function startRenderLoop() {
    if (!rafId && !frameTimer && shouldRender()) {
      rafId = requestAnimationFrame(render);
    }
  }

  function playVideoSafe() {
    if (!cfg.sceneVideoUrl || !shouldRender()) return;
    try {
      var p = vid.play();
      if (p && typeof p.catch === 'function') {
        p.catch(function () {
          if (!vid.muted) {
            vid.muted = true;
            var p2 = vid.play();
            if (p2 && typeof p2.catch === 'function') p2.catch(function () {});
          }
        });
      }
    } catch (_) {}
  }

  function layoutLayersBox() {
    if (!useLayeredMode || !layersBox) return;
    var vw = Math.max(1, window.innerWidth);
    var vh = Math.max(1, window.innerHeight);
    var ow = Number(cfg.orthoWidth) > 0 ? Number(cfg.orthoWidth) : 1920;
    var oh = Number(cfg.orthoHeight) > 0 ? Number(cfg.orthoHeight) : 1080;
    var scale = Math.max(vw / ow, vh / oh);
    layersBox.style.width = Math.ceil(ow * scale) + 'px';
    layersBox.style.height = Math.ceil(oh * scale) + 'px';
  }

  function loadSingleBgFallback() {
    if (typeof disposed !== 'undefined' && disposed) return;
    useLayeredMode = false;
    layerEls = [];
    if (layersWrap) layersWrap.classList.remove('ready');
    var primarySrc = cfg.sceneImageUrl || cfg.sceneBgUrl || cfg.thumbUrl;
    if (!primarySrc || cfg.isBuiltinAurora) return;
    var triedThumbFallback = false;
    bgImg.onload = function () { bgImg.classList.add('ready'); };
    bgImg.onerror = function () {
      if (!triedThumbFallback && cfg.thumbUrl && bgImg.getAttribute('src') !== cfg.thumbUrl) {
        triedThumbFallback = true;
        bgImg.src = cfg.thumbUrl;
      }
    };
    bgImg.src = primarySrc;
  }

  var glScratch = null;
  var glState = null;
  var glQueue = Promise.resolve();
  var glPendingCount = 0;

  function ensureGlRasterizer() {
    if (glState) return glState;
    if (glState === false) return null;
    try {
      glScratch = document.createElement('canvas');
      var gl = glScratch.getContext('webgl', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: true,
        preserveDrawingBuffer: true
      }) || glScratch.getContext('experimental-webgl', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: true,
        preserveDrawingBuffer: true
      });
      if (!gl) {
        glState = false;
        return null;
      }
      var vsSrc = [
        'attribute vec2 a_pos;',
        'attribute vec2 a_uv;',
        'uniform vec2 u_ortho;',
        'uniform vec2 u_origin;',
        'uniform vec2 u_scale;',
        'uniform float u_angle;',
        'varying vec2 v_uv;',
        'void main() {',
        '  vec2 p = a_pos * u_scale;',
        '  float c = cos(u_angle);',
        '  float s = sin(u_angle);',
        '  vec2 r = vec2(p.x * c - p.y * s, p.x * s + p.y * c) + u_origin;',
        '  vec2 ndc = (r / u_ortho) * 2.0 - 1.0;',
        '  gl_Position = vec4(ndc, 0.0, 1.0);',
        '  v_uv = a_uv;',
        '}'
      ].join('\\n');
      var fsSrc = [
        'precision mediump float;',
        'uniform sampler2D u_tex;',
        'uniform sampler2D u_mask;',
        'uniform float u_hasMask;',
        'varying vec2 v_uv;',
        'void main() {',
        '  vec4 c = texture2D(u_tex, v_uv);',
        '  if (u_hasMask > 0.5) {',
        '    c.a *= texture2D(u_mask, v_uv).r;',
        '  }',
        '  gl_FragColor = vec4(c.rgb * c.a, c.a);',
        '}'
      ].join('\\n');
      var compile = function (type, src) {
        var sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) return null;
        return sh;
      };
      var vs = compile(gl.VERTEX_SHADER, vsSrc);
      var fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) { glState = false; return null; }
      var prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { glState = false; return null; }
      glState = {
        gl: gl,
        prog: prog,
        aPos: gl.getAttribLocation(prog, 'a_pos'),
        aUv: gl.getAttribLocation(prog, 'a_uv'),
        uOrtho: gl.getUniformLocation(prog, 'u_ortho'),
        uOrigin: gl.getUniformLocation(prog, 'u_origin'),
        uScale: gl.getUniformLocation(prog, 'u_scale'),
        uAngle: gl.getUniformLocation(prog, 'u_angle'),
        uTex: gl.getUniformLocation(prog, 'u_tex'),
        uMask: gl.getUniformLocation(prog, 'u_mask'),
        uHasMask: gl.getUniformLocation(prog, 'u_hasMask'),
        maxTexSize: Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 4096
      };
      return glState;
    } catch (_) {
      glState = false;
      return null;
    }
  }

  function uploadGlTexture(gl, imgEl, maxTexSize) {
    var srcEl = imgEl;
    var w = imgEl.naturalWidth || imgEl.width || 1;
    var h = imgEl.naturalHeight || imgEl.height || 1;
    if (w > maxTexSize || h > maxTexSize) {
      var scale = Math.min(maxTexSize / w, maxTexSize / h);
      var tc = document.createElement('canvas');
      tc.width = Math.max(1, Math.floor(w * scale));
      tc.height = Math.max(1, Math.floor(h * scale));
      var tctx = tc.getContext('2d');
      if (tctx) {
        tctx.drawImage(imgEl, 0, 0, tc.width, tc.height);
        srcEl = tc;
      }
    }
    var tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, srcEl);
    return tex;
  }

  function rasterizeComplexLayer(targetCanvas, layer, imgEl, maskImgEl, meshBuf) {
    var st = ensureGlRasterizer();
    var ow = Number(cfg.orthoWidth) > 0 ? Number(cfg.orthoWidth) : 1920;
    var oh = Number(cfg.orthoHeight) > 0 ? Number(cfg.orthoHeight) : 1080;
    var dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    var desiredMaxW = Math.min(ow, Math.max(1920, Math.ceil(window.innerWidth * dpr)), 2560);
    var outW = Math.max(256, Math.round(desiredMaxW));
    var outH = Math.max(144, Math.round(outW * (oh / Math.max(1, ow))));

    if (!st) {
      targetCanvas.width = outW;
      targetCanvas.height = outH;
      var ctx2 = targetCanvas.getContext('2d');
      if (!ctx2) return false;
      ctx2.clearRect(0, 0, outW, outH);
      var dx = (layer.leftPct / 100) * outW;
      var dy = (layer.topPct / 100) * outH;
      var dw = (layer.widthPct / 100) * outW;
      var dh = (layer.heightPct / 100) * outH;
      ctx2.drawImage(imgEl, dx, dy, dw, dh);
      return true;
    }

    var gl = st.gl;
    glScratch.width = outW;
    glScratch.height = outH;
    gl.viewport(0, 0, outW, outH);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(st.prog);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    var verts;
    var indices;
    var originX = Number(layer.worldOriginX);
    var originY = Number(layer.worldOriginY);
    var scaleX = Number(layer.worldScaleX) || 1;
    var scaleY = Number(layer.worldScaleY) || 1;
    var angleZ = Number(layer.angleZ) || 0;

    if (meshBuf && meshBuf.byteLength >= 32) {
      var dv = new DataView(meshBuf);
      var vCount = dv.getUint32(0, true);
      var iCount = dv.getUint32(4, true);
      var vByteLen = vCount * 16;
      if (vCount > 0 && iCount > 0 && 8 + vByteLen + iCount * 2 <= meshBuf.byteLength) {
        verts = new Float32Array(meshBuf.slice(8, 8 + vByteLen));
        indices = new Uint16Array(meshBuf.slice(8 + vByteLen, 8 + vByteLen + iCount * 2));
      }
    }
    if (!verts || !indices) {
      var qx0 = (layer.leftPct / 100) * ow;
      var qx1 = ((layer.leftPct + layer.widthPct) / 100) * ow;
      var qTop = oh - (layer.topPct / 100) * oh;
      var qBot = oh - ((layer.topPct + layer.heightPct) / 100) * oh;
      var cx = (qx0 + qx1) * 0.5;
      var cy = (qBot + qTop) * 0.5;
      var hw = (qx1 - qx0) * 0.5;
      var hh = (qTop - qBot) * 0.5;
      var u0 = layer.flipX ? 1 : 0;
      var u1 = layer.flipX ? 0 : 1;
      var v0 = layer.flipY ? 1 : 0;
      var v1 = layer.flipY ? 0 : 1;
      verts = new Float32Array([
        -hw, -hh, u0, v1,
         hw, -hh, u1, v1,
         hw,  hh, u1, v0,
        -hw,  hh, u0, v0
      ]);
      indices = new Uint16Array([0, 1, 2, 0, 2, 3]);
      originX = cx;
      originY = cy;
      scaleX = 1;
      scaleY = 1;
    }

    gl.uniform2f(st.uOrtho, ow, oh);
    gl.uniform2f(st.uOrigin, Number.isFinite(originX) ? originX : ow * 0.5, Number.isFinite(originY) ? originY : oh * 0.5);
    gl.uniform2f(st.uScale, scaleX, scaleY);
    gl.uniform1f(st.uAngle, angleZ);

    var mainTex = uploadGlTexture(gl, imgEl, st.maxTexSize);
    var maskTex = (maskImgEl && maskImgEl.naturalWidth > 0)
      ? uploadGlTexture(gl, maskImgEl, st.maxTexSize)
      : null;

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, mainTex);
    gl.uniform1i(st.uTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, maskTex || mainTex);
    gl.uniform1i(st.uMask, 1);
    gl.uniform1f(st.uHasMask, maskTex ? 1.0 : 0.0);

    var vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(st.aPos);
    gl.vertexAttribPointer(st.aPos, 2, gl.FLOAT, false, 16, 0);
    gl.enableVertexAttribArray(st.aUv);
    gl.vertexAttribPointer(st.aUv, 2, gl.FLOAT, false, 16, 8);

    var ibo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0);

    targetCanvas.width = outW;
    targetCanvas.height = outH;
    var outCtx = targetCanvas.getContext('2d');
    if (outCtx) {
      outCtx.clearRect(0, 0, outW, outH);
      outCtx.drawImage(glScratch, 0, 0, outW, outH);
    }

    gl.deleteBuffer(vbo);
    gl.deleteBuffer(ibo);
    gl.deleteTexture(mainTex);
    if (maskTex) gl.deleteTexture(maskTex);
    return true;
  }

  var disposed = false;
  var loadAc = typeof AbortController === 'function' ? new AbortController() : null;
  var trackedImgs = [];

  function loadImagePromise(url) {
    if (disposed) return Promise.reject(new Error('disposed'));
    return new Promise(function (resolveImg, rejectImg) {
      var im = new Image();
      trackedImgs.push(im);
      im.decoding = 'async';
      im.onload = function () {
        if (disposed) { rejectImg(new Error('disposed')); return; }
        if (im.naturalWidth > 0) resolveImg(im);
        else rejectImg(new Error('empty image'));
      };
      im.onerror = function () { rejectImg(new Error('image load failed')); };
      im.src = url;
    });
  }

  function disposeSceneRuntime() {
    if (disposed) return;
    disposed = true;
    if (hbTimer) {
      clearInterval(hbTimer);
      hbTimer = 0;
    }
    stopRenderLoop();
    try { if (loadAc) loadAc.abort(); } catch (_) {}
    for (var ti = 0; ti < trackedImgs.length; ti++) {
      try {
        trackedImgs[ti].onload = null;
        trackedImgs[ti].onerror = null;
        trackedImgs[ti].src = '';
      } catch (_) {}
    }
    trackedImgs.length = 0;
    try {
      if (bgImg) {
        bgImg.onload = null;
        bgImg.onerror = null;
        bgImg.removeAttribute('src');
      }
    } catch (_) {}
    try {
      if (vid) {
        vid.pause();
        vid.oncanplay = null;
        vid.removeAttribute('src');
        vid.load();
      }
    } catch (_) {}
    try {
      if (aud) {
        aud.pause();
        aud.removeAttribute('src');
        aud.load();
      }
    } catch (_) {}
    for (var ci = 0; ci < layerEls.length; ci++) {
      var lel = layerEls[ci];
      if (lel && lel.tagName === 'CANVAS') {
        lel.width = 1;
        lel.height = 1;
      }
    }
    if (glScratch) {
      glScratch.width = 1;
      glScratch.height = 1;
    }
    if (glState && glState.gl) {
      try {
        var loseExt = glState.gl.getExtension('WEBGL_lose_context');
        if (loseExt) loseExt.loseContext();
      } catch (_) {}
      glState = false;
    }
  }

  if (!disposed && !cfg.isBuiltinAurora && !cfg.sceneVideoUrl) {
    if (Array.isArray(cfg.sceneLayers) && cfg.sceneLayers.length >= 1 && layersBox && layersWrap) {
      useLayeredMode = true;
      layoutLayersBox();
      var baseLoaded = false;
      var basePx = Number(cfg.sceneLayers[0] && cfg.sceneLayers[0].parallaxX) || 0;
      var basePy = Number(cfg.sceneLayers[0] && cfg.sceneLayers[0].parallaxY) || 0;
      for (var li = 0; li < cfg.sceneLayers.length; li++) {
        (function (layer, idx) {
          var lpx = (Number(layer.parallaxX) || 0) - basePx;
          var lpy = (Number(layer.parallaxY) || 0) - basePy;
          var isComplex = Boolean(layer.meshUrl || layer.maskUrl);
          if (isComplex) {
            var cEl = document.createElement('canvas');
            cEl.className = 'stage-layer-canvas';
            cEl.dataset.sx = '1';
            cEl.dataset.sy = '1';
            cEl.dataset.rot = '0';
            cEl.dataset.depth = String(idx);
            cEl.dataset.px = lpx.toFixed(4);
            cEl.dataset.py = lpy.toFixed(4);
            if (typeof layer.alpha === 'number' && layer.alpha < 0.999) {
              cEl.style.opacity = String(layer.alpha);
            }
            if (layer.blend === 'additive') {
              cEl.style.mixBlendMode = 'screen';
            }
            layersBox.appendChild(cEl);
            layerEls.push(cEl);
            glPendingCount += 1;

            var imgP = loadImagePromise(layer.url);
            var maskP = layer.maskUrl ? loadImagePromise(layer.maskUrl).catch(function () { return null; }) : Promise.resolve(null);
            var meshP = layer.meshUrl
              ? fetch(layer.meshUrl, loadAc ? { signal: loadAc.signal } : undefined)
                  .then(function (r) { return r.ok ? r.arrayBuffer() : null; })
                  .catch(function () { return null; })
              : Promise.resolve(null);

            Promise.all([imgP, maskP, meshP]).then(function (res) {
              if (disposed) return;
              glQueue = glQueue.then(function () {
                if (disposed) return;
                try {
                  rasterizeComplexLayer(cEl, layer, res[0], res[1], res[2]);
                  if (idx === 0) {
                    baseLoaded = true;
                    layersWrap.classList.add('ready');
                  }
                } catch (_) {
                  if (idx === 0 && !baseLoaded && !disposed) loadSingleBgFallback();
                } finally {
                  glPendingCount = Math.max(0, glPendingCount - 1);
                  if (glPendingCount === 0 && glScratch) {
                    glScratch.width = 1;
                    glScratch.height = 1;
                  }
                }
              });
            }).catch(function () {
              glPendingCount = Math.max(0, glPendingCount - 1);
              if (glPendingCount === 0 && glScratch) {
                glScratch.width = 1;
                glScratch.height = 1;
              }
              if (disposed) return;
              if (idx === 0) {
                if (!baseLoaded) loadSingleBgFallback();
              } else {
                try { cEl.remove(); } catch (_) {}
              }
            });
            return;
          }

          var el = document.createElement('img');
          trackedImgs.push(el);
          el.className = 'stage-layer-img';
          el.alt = '';
          el.decoding = 'async';
          el.style.left = layer.leftPct + '%';
          el.style.top = layer.topPct + '%';
          el.style.width = layer.widthPct + '%';
          el.style.height = layer.heightPct + '%';
          if (typeof layer.alpha === 'number' && layer.alpha < 0.999) {
            el.style.opacity = String(layer.alpha);
          }
          if (layer.blend === 'additive') {
            el.style.mixBlendMode = 'screen';
          }
          var sx = layer.flipX ? -1 : 1;
          var sy = layer.flipY ? -1 : 1;
          var rotDeg = Number(layer.angleZ) ? -((Number(layer.angleZ) * 180) / Math.PI) : 0;
          el.dataset.sx = String(sx);
          el.dataset.sy = String(sy);
          el.dataset.rot = rotDeg.toFixed(3);
          el.dataset.depth = String(idx);
          el.dataset.px = lpx.toFixed(4);
          el.dataset.py = lpy.toFixed(4);
          if (sx !== 1 || sy !== 1 || Math.abs(rotDeg) > 0.01) {
            el.style.transform = (Math.abs(rotDeg) > 0.01 ? 'rotate(' + rotDeg.toFixed(3) + 'deg) ' : '') + 'scale(' + sx + ',' + sy + ')';
          }
          if (idx === 0) {
            el.onload = function () {
              if (disposed) return;
              baseLoaded = true;
              layersWrap.classList.add('ready');
            };
            el.onerror = function () {
              if (!disposed && !baseLoaded) loadSingleBgFallback();
            };
          } else {
            el.onerror = function () {
              try { el.remove(); } catch (_) {}
            };
          }
          el.src = layer.url;
          layersBox.appendChild(el);
          layerEls.push(el);
        })(cfg.sceneLayers[li], li);
      }
    } else if (cfg.sceneImageUrl || cfg.sceneBgUrl || cfg.thumbUrl) {
      loadSingleBgFallback();
    }
  } else if (!cfg.isBuiltinAurora) {
    var primaryBgUrl = cfg.sceneImageUrl || cfg.sceneBgUrl || cfg.thumbUrl || '';
    if (primaryBgUrl) {
      bgImg.onload = function () { bgImg.classList.add('ready'); };
      bgImg.onerror = function () {
        if (cfg.thumbUrl && bgImg.getAttribute('src') !== cfg.thumbUrl) {
          bgImg.src = cfg.thumbUrl;
        }
      };
      bgImg.src = primaryBgUrl;
    }
  }

  if (cfg.sceneVideoUrl) {
    vid.muted = cfg.muted;
    vid.volume = cfg.volume;
    vid.oncanplay = function () {
      vid.classList.add('ready');
      playVideoSafe();
    };
    vid.src = cfg.sceneVideoUrl;
  }

  function syncAudioPlayback() {
    if (!cfg.audioUrl) return;
    var halt = !shouldRender();
    var wantSound = !halt && !aud.muted && aud.volume > 0.005;
    if (!wantSound) {
      if (audioSrcAttached) {
        try { aud.pause(); } catch (_) {}
      }
      return;
    }
    if (!audioSrcAttached) {
      audioSrcAttached = true;
      aud.preload = 'auto';
      aud.src = cfg.audioUrl;
    }
    aud.play().catch(function () {});
  }

  if (cfg.audioUrl) {
    aud.muted = cfg.muted;
    aud.volume = cfg.volume;
    // Lazy-load packaged BGM audio ONLY when unmuted so muted scene switches never download 50-165 MB FLAC files.
    syncAudioPlayback();
  }

  function resize() {
    var dprCap = runtime.onBattery ? 1.0 : 2.0;
    var dpr = Math.min(window.devicePixelRatio || 1, dprCap);
    canvas.width = Math.max(1, Math.floor(window.innerWidth * dpr));
    canvas.height = Math.max(1, Math.floor(window.innerHeight * dpr));
    layoutLayersBox();
  }

  function applyBatteryState(isOnBattery) {
    var next = Boolean(isOnBattery);
    runtime.onBattery = next;
    var nextFps = guardFps !== null ? guardFps : (next ? Math.min(15, runtime.baseFps) : runtime.baseFps);
    currentFps = nextFps;
    runtime.fps = nextFps;
    resize();
  }

  window.addEventListener('resize', resize);
  resize();

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.getBattery === 'function') {
      navigator.getBattery().then(function (bat) {
        if (!bat) return;
        var syncBat = function () { applyBatteryState(bat.charging === false); };
        syncBat();
        if (typeof bat.addEventListener === 'function') {
          bat.addEventListener('chargingchange', syncBat);
        }
      }).catch(function () {});
    }
  } catch (_) {}

  window.addEventListener('pointermove', function (e) {
    runtime.targetX = e.clientX / Math.max(1, window.innerWidth);
    runtime.targetY = e.clientY / Math.max(1, window.innerHeight);
  }, { passive: true });

  var motes = [];
  for (var i = 0; i < 42; i++) {
    motes.push({
      x: Math.random(),
      y: Math.random(),
      r: 0.8 + Math.random() * 2.4,
      vx: (Math.random() - 0.5) * 0.00025,
      vy: -0.00015 - Math.random() * 0.00035,
      phase: Math.random() * Math.PI * 2
    });
  }

  function syncMediaPlayback() {
    var halt = !shouldRender();
    if (halt) stopRenderLoop();
    else startRenderLoop();
    if (cfg.sceneVideoUrl) {
      if (halt) vid.pause();
      else playVideoSafe();
    }
    syncAudioPlayback();
  }

  function applySceneFpsLocal(targetFps) {
    var nextFps = Math.max(5, Math.min(120, Math.round(Number(targetFps) || 30)));
    if (nextFps === currentFps) return false;
    currentFps = nextFps;
    runtime.fps = nextFps;
    return true;
  }

  function startHeartbeatTimer() {
    if (hbTimer || disposed) return;
    hbTimer = setInterval(function () {
      if (disposed) {
        clearInterval(hbTimer);
        hbTimer = 0;
        return;
      }
      if (!shouldRender()) return;
      try {
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({
            source: 'agy-prism-scene',
            type: 'heartbeat',
            frames: runtime.frames,
            fps: currentFps,
            ts: Date.now()
          }, '*');
        }
      } catch (_) {}
    }, 1000);
  }
  startHeartbeatTimer();

  function captureFallbackCanvasFrame(frameUrl, cacheUrl) {
    if (disposed || captureInflight || !canvas || !canvas.width || !canvas.height) return;
    if (!frameUrl || !cacheUrl) return;
    captureInflight = true;
    var done = function () { captureInflight = false; };
    fetch(frameUrl, { method: 'HEAD', cache: 'no-store' })
      .then(function (headRes) {
        if (disposed) { done(); return; }
        if (headRes && headRes.status === 204) {
          var ew = Number(headRes.headers.get('X-WE-GPU-W')) || 0;
          var eh = Number(headRes.headers.get('X-WE-GPU-H')) || 0;
          if (ew > 0 && eh > 0 && (ew * eh) >= (canvas.width * canvas.height * 0.95)) {
            done();
            return;
          }
        }
        requestAnimationFrame(function () {
          if (disposed || !canvas.width || !canvas.height) { done(); return; }
          try {
            canvas.toBlob(function (blob) {
              if (!blob || disposed) { done(); return; }
              var off = document.createElement('canvas');
              off.width = 64;
              off.height = 64;
              var octx = off.getContext('2d', { willReadFrequently: true });
              if (!octx) { done(); return; }
              octx.drawImage(canvas, 0, 0, 64, 64);
              var data = octx.getImageData(0, 0, 64, 64).data;
              var n = 64 * 64;
              var lit = 0;
              var mean = 0;
              var m2 = 0;
              for (var i = 0; i < n; i += 1) {
                var idx = i * 4;
                var y = 0.2126 * data[idx] + 0.7152 * data[idx + 1] + 0.0722 * data[idx + 2];
                if (y >= 12) lit += 1;
                var d = y - mean;
                mean += d / (i + 1);
                m2 += d * (y - mean);
              }
              var litRatio = lit / n;
              var variance = m2 / n;
              var minBytes = Math.max(4096, Math.floor(canvas.width * canvas.height * 0.02));
              if (litRatio < 0.02 || variance < 4 || blob.size < minBytes) {
                done();
                return;
              }
              fetch(cacheUrl, {
                method: 'PUT',
                headers: { 'Content-Type': 'image/png' },
                body: blob
              }).catch(function () {}).finally(done);
            }, 'image/png');
          } catch (_) {
            done();
          }
        });
      })
      .catch(done);
  }

  window.wallpaperPropertyListener = {
    applyGeneralProperties: function (p) {
      if (p && p.fps) {
        runtime.baseFps = Math.max(5, Math.min(120, Math.round(Number(p.fps) || 30)));
        if (guardFps === null) {
          applySceneFpsLocal(runtime.onBattery ? Math.min(15, runtime.baseFps) : runtime.baseFps);
        }
      }
    },
    setPaused: function (p) {
      runtime.paused = Boolean(p);
      syncMediaPlayback();
    }
  };

  window.addEventListener('message', function (ev) {
    var msg = ev && ev.data;
    if (!msg || msg.source !== 'agy-prism-stage') return;
    if (msg.type === 'prism-live-guard') {
      if (Number.isFinite(Number(msg.fps)) && Number(msg.fps) > 0) {
        var nextGuard = Math.max(5, Math.min(120, Math.round(Number(msg.fps))));
        if (msg.active === false) {
          guardFps = null;
          runtime.baseFps = nextGuard;
        } else {
          guardFps = nextGuard;
        }
        applySceneFpsLocal(nextGuard);
      } else if (msg.active === false) {
        guardFps = null;
        applySceneFpsLocal(runtime.onBattery ? Math.min(15, runtime.baseFps) : runtime.baseFps);
      }
    } else if (msg.type === 'prism-scene-resume') {
      if (!disposed) {
        runtime.paused = false;
        runtime.occluded = false;
        syncMediaPlayback();
      }
    } else if (msg.type === 'prism-capture-frame') {
      captureFallbackCanvasFrame(msg.frameUrl, msg.cacheUrl);
    } else if (msg.type === 'fps' || msg.type === 'we-fps-cap') {
      if (Number.isFinite(Number(msg.fps)) && Number(msg.fps) > 0) {
        runtime.baseFps = Math.max(5, Math.min(120, Math.round(Number(msg.fps))));
        if (guardFps === null) {
          applySceneFpsLocal(runtime.onBattery ? Math.min(15, runtime.baseFps) : runtime.baseFps);
        }
      }
    } else if (msg.type === 'audioConfig') {
      var m = msg.muted !== false;
      var v = Math.min(1, Math.max(0, Number(msg.volume ?? 0.5)));
      vid.muted = m; vid.volume = v;
      aud.muted = m; aud.volume = v;
      syncMediaPlayback();
    } else if (msg.type === 'battery') {
      applyBatteryState(Boolean(msg.onBattery));
    } else if (msg.type === 'dispose') {
      disposeSceneRuntime();
    }
  });

  document.addEventListener('visibilitychange', syncMediaPlayback);
  window.addEventListener('pagehide', disposeSceneRuntime);
  window.addEventListener('beforeunload', disposeSceneRuntime);

  function scheduleNextFrame(effFps) {
    if (disposed || !shouldRender() || rafId || frameTimer) return;
    if (effFps >= 55) {
      rafId = requestAnimationFrame(render);
      return;
    }
    var minDelta = 1000 / Math.max(10, effFps);
    var delay = Math.max(0, Math.floor(minDelta - 4));
    if (delay >= 8) {
      frameTimer = setTimeout(function () {
        frameTimer = 0;
        if (!disposed && shouldRender() && !rafId) {
          rafId = requestAnimationFrame(render);
        }
      }, delay);
    } else {
      rafId = requestAnimationFrame(render);
    }
  }

  function render(now) {
    rafId = 0;
    if (disposed || !shouldRender()) {
      releaseBgWillChange();
      return;
    }
    var pointerSettled = Math.abs(runtime.targetX - runtime.pointerX) < 0.002
      && Math.abs(runtime.targetY - runtime.pointerY) < 0.002;
    var effFps = (hasArtwork && !cfg.sceneVideoUrl && !cfg.isBuiltinAurora && pointerSettled)
      ? Math.min(runtime.fps, 30)
      : runtime.fps;
    var minDelta = 1000 / Math.max(10, effFps);
    if (now - runtime.lastFrameAt < minDelta * 0.92) {
      scheduleNextFrame(effFps);
      return;
    }
    runtime.lastFrameAt = now;
    runtime.frames += 1;

    runtime.pointerX += (runtime.targetX - runtime.pointerX) * 0.05;
    runtime.pointerY += (runtime.targetY - runtime.pointerY) * 0.05;

    var w = canvas.width;
    var h = canvas.height;
    var t = now * 0.00035;
    ctx.clearRect(0, 0, w, h);

    if (cfg.isBuiltinAurora || (!cfg.sceneVideoUrl && !hasArtwork)) {
      if (!cachedBgGrad || cachedBgGradW !== w || cachedBgGradH !== h) {
        cachedBgGrad = ctx.createLinearGradient(0, 0, w, h);
        cachedBgGrad.addColorStop(0, '#090b12');
        cachedBgGrad.addColorStop(0.52, '#101729');
        cachedBgGrad.addColorStop(1, '#0b0e18');
        cachedBgGradW = w;
        cachedBgGradH = h;
      }
      ctx.fillStyle = cachedBgGrad;
      ctx.fillRect(0, 0, w, h);

      var ribbons = [
        { cx: 0.28 + Math.sin(t * 1.1) * 0.14, cy: 0.34 + Math.cos(t * 0.8) * 0.12, r: 0.56, c: 'rgba(102, 157, 246, 0.32)' },
        { cx: 0.72 + Math.cos(t * 0.9) * 0.14, cy: 0.42 + Math.sin(t * 1.2) * 0.12, r: 0.52, c: 'rgba(165, 138, 248, 0.26)' },
        { cx: 0.48 + Math.sin(t * 0.7 + 1.8) * 0.16, cy: 0.74 + Math.cos(t * 1.0) * 0.1, r: 0.50, c: 'rgba(80, 163, 123, 0.20)' }
      ];
      for (var rIdx = 0; rIdx < ribbons.length; rIdx++) {
        var rb = ribbons[rIdx];
        var gx = (rb.cx + (runtime.pointerX - 0.5) * 0.06) * w;
        var gy = (rb.cy + (runtime.pointerY - 0.5) * 0.06) * h;
        var rad = Math.max(w, h) * rb.r;
        var g = ctx.createRadialGradient(gx, gy, 0, gx, gy, rad);
        g.addColorStop(0, rb.c);
        g.addColorStop(1, 'rgba(9, 11, 18, 0)');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      }
    } else if ((hasArtwork || cfg.sceneImageUrl) && !cfg.sceneVideoUrl) {
      if (bgImg && bgImg.style.willChange !== 'transform') bgImg.style.willChange = 'transform';
      var kbScale = 1.045 + Math.sin(t * 0.65) * 0.015;
      var tx = (0.5 - runtime.pointerX) * 14 + Math.cos(t * 0.5) * 6;
      var ty = (0.5 - runtime.pointerY) * 10 + Math.sin(t * 0.4) * 4;
      if (useLayeredMode && layersWrap) {
        if (layersWrap.style.willChange !== 'transform') layersWrap.style.willChange = 'transform';
        layersWrap.style.transform = 'translate3d(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px,0) scale(' + kbScale.toFixed(4) + ')';
        for (var k = 1; k < layerEls.length; k++) {
          var lEl = layerEls[k];
          if (lEl._px === undefined) {
            lEl._px = Number(lEl.dataset.px) || 0;
            lEl._py = Number(lEl.dataset.py) || 0;
            lEl._sx = Number(lEl.dataset.sx) || 1;
            lEl._sy = Number(lEl.dataset.sy) || 1;
            lEl._rot = Number(lEl.dataset.rot) || 0;
          }
          var pxDiff = lEl._px;
          var pyDiff = lEl._py;
          if (Math.abs(pxDiff) <= 0.001 && Math.abs(pyDiff) <= 0.001) continue;
          var ldx = (0.5 - runtime.pointerX) * (pxDiff * 18);
          var ldy = (0.5 - runtime.pointerY) * (pyDiff * 12);
          lEl.style.transform = 'translate3d(' + ldx.toFixed(1) + 'px,' + ldy.toFixed(1) + 'px,0)'
            + (Math.abs(lEl._rot) > 0.01 ? ' rotate(' + lEl._rot.toFixed(3) + 'deg)' : '')
            + ' scale(' + lEl._sx + ',' + lEl._sy + ')';
        }
      } else if (bgImg) {
        if (bgImg.style.willChange !== 'transform') bgImg.style.willChange = 'transform';
        bgImg.style.transform = 'translate3d(' + tx.toFixed(1) + 'px,' + ty.toFixed(1) + 'px,0) scale(' + kbScale.toFixed(4) + ')';
      }
    }

    ctx.save();
    for (var m = 0; m < motes.length; m++) {
      var p = motes[m];
      p.x += p.vx;
      p.y += p.vy;
      if (p.y < -0.04) { p.y = 1.04; p.x = Math.random(); }
      if (p.x < -0.04) p.x = 1.04;
      if (p.x > 1.04) p.x = -0.04;
      var alpha = 0.14 + 0.24 * (0.5 + 0.5 * Math.sin(now * 0.0016 + p.phase));
      ctx.fillStyle = 'rgba(215, 230, 255,' + alpha.toFixed(3) + ')';
      ctx.beginPath();
      ctx.arc(p.x * w, p.y * h, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    scheduleNextFrame(effFps);
  }
  startRenderLoop();
})();
</script>
</body>
</html>`;
}

/** Crisp SVG preview for the built-in Prism Aurora fallback wallpaper. */
export function buildBuiltinAuroraSvg() {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360" width="640" height="360">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090B12"/>
      <stop offset="52%" stop-color="#11192E"/>
      <stop offset="100%" stop-color="#0B0E18"/>
    </linearGradient>
    <radialGradient id="orbA" cx="30%" cy="32%" r="55%">
      <stop offset="0%" stop-color="#669DF6" stop-opacity="0.52"/>
      <stop offset="100%" stop-color="#669DF6" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="orbB" cx="74%" cy="40%" r="50%">
      <stop offset="0%" stop-color="#A58AF8" stop-opacity="0.44"/>
      <stop offset="100%" stop-color="#A58AF8" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="orbC" cx="50%" cy="78%" r="48%">
      <stop offset="0%" stop-color="#50A37B" stop-opacity="0.34"/>
      <stop offset="100%" stop-color="#50A37B" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="640" height="360" fill="url(#bg)"/>
  <rect width="640" height="360" fill="url(#orbA)"/>
  <rect width="640" height="360" fill="url(#orbB)"/>
  <rect width="640" height="360" fill="url(#orbC)"/>
  <g fill="#E2ECFF" fill-opacity="0.35">
    <circle cx="118" cy="84" r="2"/><circle cx="264" cy="62" r="1.6"/>
    <circle cx="448" cy="96" r="2.2"/><circle cx="536" cy="182" r="1.8"/>
    <circle cx="192" cy="244" r="1.5"/><circle cx="382" cy="268" r="2"/>
  </g>
</svg>`;
}
