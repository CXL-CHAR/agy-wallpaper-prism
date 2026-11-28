#!/usr/bin/env node
// Unified Authoritative Backend for agy-wallpaper-prism (Sidecar HTTP Server + Passive CDP Bridge).
// Serves Sidecar Studio UI (0 Agent Tokens) + all /api/* routes + Passive CDP Host Controller.

import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, closeSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Agent as HttpAgent, createServer, request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as schemaModule from '../../src/shared/schema.mjs';
import {
  DEFAULT_DEBUG_PORT,
  PER_WALLPAPER_OVERRIDE_KEYS,
  PLUGIN_ID,
  PLUGIN_VERSION,
  PRISM_DOM,
  REGION_IDS,
  SCENE_PRESETS,
  SCENE_PRESET_IDS,
  SIDECAR_URI,
} from '../../src/shared/schema.mjs';
import {
  createWallpaperPrismEngine,
  hasRawTraversalAttempt,
  resolveDefaultPrismDataDir,
} from '../../src/engine/index.mjs';
import { tokenForWallpaperId } from '../../src/engine/media-server.mjs';
import { createPrismUpdater, isManagedSidecar } from '../../src/engine/updater.mjs';
import * as hostModule from '../../src/host/index.mjs';
import {
  cleanHostEnv,
  createCanaryController,
  createDebugShortcut,
  createPassiveCdpBridge,
  disableNormalShortcutAutoLoad,
  enableNormalShortcutAutoLoad,
  evaluateTargetEphemeral,
  inspectNormalShortcuts,
  listCdpTargets,
  probeCdpPort,
  readDevToolsActivePort,
} from './cdp-bridge.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..', '..');
const INDEX_HTML_PATH = join(__dirname, 'index.html');
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
const MAX_SCENE_FRAME_BYTES = 12 * 1024 * 1024;
const POPOUT_MODES = new Set(['visual-editor']);
const FALLBACK_REGION_IDS = Object.freeze([
  'topbar',
  'wco',
  'sidebar',
  'workspace',
  'card',
  'userBubble',
  'assistantBubble',
  'codeBlock',
  'controls',
  'composer',
  'rightPane',
  'popover',
  'usageMonitor',
]);

function getValidRegionIdSet() {
  if (typeof schemaModule.getValidRegionIdSet === 'function') {
    return schemaModule.getValidRegionIdSet();
  }
  const list =
    Array.isArray(REGION_IDS) && REGION_IDS.length > 0
      ? REGION_IDS
      : Array.isArray(schemaModule.SKIN_REGION_KEYS) && schemaModule.SKIN_REGION_KEYS.length > 0
        ? schemaModule.SKIN_REGION_KEYS
        : FALLBACK_REGION_IDS;
  return new Set(list);
}

function safeJsonLiteral(value) {
  return JSON.stringify(value).replace(/[\u2028\u2029<]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function launchSystemBrowserNoShell(targetUrl, { platform = process.platform, openExternalUrl = null } = {}) {
  if (typeof openExternalUrl === 'function') {
    return Promise.resolve(openExternalUrl(targetUrl)).then(() => ({ ok: true, launched: true }));
  }
  let bin;
  let args;
  if (platform === 'win32') {
    bin = process.env.SystemRoot
      ? `${process.env.SystemRoot}\\System32\\rundll32.exe`
      : 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', targetUrl];
  } else if (platform === 'darwin') {
    bin = 'open';
    args = [targetUrl];
  } else {
    bin = 'xdg-open';
    args = [targetUrl];
  }
  return new Promise((resolveLaunch, rejectLaunch) => {
    execFile(
      bin,
      args,
      { timeout: 8000, windowsHide: true, env: cleanHostEnv() },
      (err) => {
        if (err) rejectLaunch(err);
        else resolveLaunch({ ok: true, launched: true });
      },
    );
  });
}

const PRELOAD_SHIM_JS = `window.__agyDomTranslatorInitialized = true;
(function() {
  var params = new URLSearchParams(window.location.search);
  var boot = window.__SIDECAR_BOOT__ || {};
  var token = params.get('token') || boot.token || '';
  var conversationId = params.get('conversationId') || boot.conversationId || '';
  var workspaceUris = [];
  var wsListeners = new Set();

  window.addEventListener('message', function(event) {
    if (!event.data || typeof event.data !== 'object') return;
    if (event.data.type === 'theme-change') {
      var vars = (event.data.payload && event.data.payload.cssVariables) || {};
      Object.keys(vars).forEach(function(k) {
        document.documentElement.style.setProperty(k, vars[k]);
      });
      window.dispatchEvent(new CustomEvent('prism-host-theme', { detail: vars }));
    } else if (event.data.type === 'prism-theme-sync') {
      window.dispatchEvent(new CustomEvent('prism-theme-sync', { detail: event.data.payload || {} }));
    } else if (event.data.type === 'workspace-change') {
      var list = (event.data.payload && event.data.payload.workspaceUris) || [];
      workspaceUris = Array.isArray(list) ? list.slice() : [];
      wsListeners.forEach(function(fn) { try { fn(workspaceUris.slice()); } catch (_) {} });
    }
  });

  function secureFetch(url, options) {
    var init = Object.assign({}, options || {});
    var headers = new Headers(init.headers || {});
    var effToken = token || (window.__SIDECAR_BOOT__ && window.__SIDECAR_BOOT__.token) || '';
    if (effToken) headers.set('X-Sidecar-Token', effToken);
    if (init.body && typeof init.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    init.headers = headers;
    return window.fetch(url, init);
  }

  if (!window.sidecar) {
    window.sidecar = {
      conversationId: conversationId,
      fetch: secureFetch,
      getWorkspaceUris: function() { return Promise.resolve(workspaceUris.slice()); },
      onWorkspaceChange: function(fn) {
        if (typeof fn !== 'function') return function() {};
        wsListeners.add(fn);
        return function() { wsListeners.delete(fn); };
      },
      ui: {
        toggleAuxPane: function(req) {
          if (window.parent && window.parent !== window) {
            window.parent.postMessage({ type: 'toggle-aux-pane', payload: req || {} }, '*');
          }
        }
      }
    };
  }
})();`;

const PRELOAD_SHIM_BUF = Buffer.from(PRELOAD_SHIM_JS, 'utf8');
const PRELOAD_SHIM_ETAG = `"${createHash('sha1').update(PRELOAD_SHIM_BUF).digest('hex').slice(0, 16)}"`;

function resolveDefaultDataDir(explicitDir = '') {
  return resolveDefaultPrismDataDir(explicitDir);
}

function buildFallbackStaticCss(skinPayload = {}) {
  const cfg = skinPayload?.config || {};
  const tok = skinPayload?.tokensPreview?.dark || {};
  const item = skinPayload?.activeItem || null;
  const imgUrl = item && (item.kind === 'image' || item.thumbUrl) ? String(item.mediaUrl || item.thumbUrl || '') : '';
  const safeImg = imgUrl ? `url(${JSON.stringify(imgUrl)})` : 'none';
  const baseRgb = tok.baseRgb || '14, 14, 17';
  const sidebarAlpha = Number(cfg.glassOpacity ?? 0.78).toFixed(2);
  return [
    'html:not([data-has-browser-hole="true"]) { background-color: #09090b; }',
    'html[data-has-browser-hole="true"], html[data-has-browser-hole="true"] body { background: transparent !important; }',
    'body { isolation: isolate; background: transparent !important; }',
    `body::before { content: ""; position: fixed; inset: 0; z-index: -1; pointer-events: none; background-image: ${safeImg}; background-size: cover; background-position: center; opacity: ${Number(cfg.mediaOpacity ?? 1)}; clip-path: var(--prism-hole-clip, none); }`,
    `body:not([data-has-browser-hole="true"]) { --background: rgba(${baseRgb}, ${sidebarAlpha}); --sidebar: rgba(${baseRgb}, ${sidebarAlpha}); --primary: ${tok.accent || '#669DF6'}; }`,
  ].join('\n');
}

function splitPreloadSrcSegments(str) {
  const re = /src=(["'])\/preload\.js\1/g;
  const staticBufs = [];
  const quotes = [];
  let lastIdx = 0;
  let m;
  while ((m = re.exec(str)) !== null) {
    staticBufs.push(Buffer.from(str.slice(lastIdx, m.index), 'utf8'));
    quotes.push(m[1]);
    lastIdx = m.index + m[0].length;
  }
  staticBufs.push(Buffer.from(str.slice(lastIdx), 'utf8'));
  return { staticBufs, quotes, rawBuf: Buffer.from(str, 'utf8') };
}

function compileHtmlBootTemplate(rawHtml) {
  const preloadRe = /<script\b[^>]*\bsrc=(["'])\/preload\.js(?:\?[^"']*)?\1[^>]*>/i;
  const headRe = /<head(?:\s[^>]*)?>/i;
  let preBoot = '';
  let bootPrefix = '';
  let bootSuffix = '';
  let postBoot = '';
  const preloadMatch = preloadRe.exec(rawHtml);
  if (preloadMatch) {
    preBoot = rawHtml.slice(0, preloadMatch.index);
    bootSuffix = '\n  ';
    postBoot = rawHtml.slice(preloadMatch.index);
  } else {
    const headMatch = headRe.exec(rawHtml);
    if (headMatch) {
      preBoot = rawHtml.slice(0, headMatch.index + headMatch[0].length);
      bootPrefix = '\n  ';
      postBoot = rawHtml.slice(headMatch.index + headMatch[0].length);
    } else if (rawHtml.includes('</head>')) {
      const idx = rawHtml.indexOf('</head>');
      preBoot = rawHtml.slice(0, idx);
      bootSuffix = '\n';
      postBoot = rawHtml.slice(idx);
    } else {
      bootSuffix = '\n';
      postBoot = rawHtml;
    }
  }
  return {
    preSeg: splitPreloadSrcSegments(preBoot),
    postSeg: splitPreloadSrcSegments(postBoot),
    bootPrefixBuf: bootPrefix ? Buffer.from(bootPrefix, 'utf8') : null,
    bootSuffixBuf: bootSuffix ? Buffer.from(bootSuffix, 'utf8') : null,
  };
}

function renderCompiledHtmlBoot(tpl, token = '', conversationId = '', { omitPreloadQueryToken = false } = {}) {
  const bootBuf = Buffer.from(
    `<script>window.__SIDECAR_BOOT__=${JSON.stringify({ token, conversationId })};</script>`,
    'utf8',
  );
  if (!token || omitPreloadQueryToken) {
    const parts = [tpl.preSeg.rawBuf];
    if (tpl.bootPrefixBuf) parts.push(tpl.bootPrefixBuf);
    parts.push(bootBuf);
    if (tpl.bootSuffixBuf) parts.push(tpl.bootSuffixBuf);
    parts.push(tpl.postSeg.rawBuf);
    return Buffer.concat(parts);
  }
  const encodedTok = encodeURIComponent(token);
  const parts = [];
  const pushSeg = (seg) => {
    for (let i = 0; i < seg.staticBufs.length; i += 1) {
      if (seg.staticBufs[i].length > 0) parts.push(seg.staticBufs[i]);
      if (i < seg.quotes.length) {
        const q = seg.quotes[i];
        parts.push(Buffer.from(`src=${q}/preload.js?token=${encodedTok}${q}`, 'utf8'));
      }
    }
  };
  pushSeg(tpl.preSeg);
  if (tpl.bootPrefixBuf) parts.push(tpl.bootPrefixBuf);
  parts.push(bootBuf);
  if (tpl.bootSuffixBuf) parts.push(tpl.bootSuffixBuf);
  pushSeg(tpl.postSeg);
  return Buffer.concat(parts);
}

export function injectBootIntoHtml(rawHtml, token = '', conversationId = '', { omitPreloadQueryToken = false } = {}) {
  const bootTag = `<script>window.__SIDECAR_BOOT__=${JSON.stringify({ token, conversationId })};</script>`;
  const preloadRe = /<script\b[^>]*\bsrc=(["'])\/preload\.js(?:\?[^"']*)?\1[^>]*>/i;
  let html;
  if (preloadRe.test(rawHtml)) {
    html = rawHtml.replace(preloadRe, (m) => `${bootTag}\n  ${m}`);
  } else if (/<head(?:\s[^>]*)?>/i.test(rawHtml)) {
    html = rawHtml.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}\n  ${bootTag}`);
  } else if (rawHtml.includes('</head>')) {
    html = rawHtml.replace('</head>', `${bootTag}\n</head>`);
  } else {
    html = `${bootTag}\n${rawHtml}`;
  }
  if (token && !omitPreloadQueryToken) {
    html = html.replace(/src=(["'])\/preload\.js\1/g, `src=$1/preload.js?token=${encodeURIComponent(token)}$1`);
  }
  return html;
}

function safeCompareTokens(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb) return false;
  const ba = Buffer.from(sa, 'utf8');
  const bb = Buffer.from(sb, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function isAllowedLoopbackHost(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return false;
  const m = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i.exec(raw);
  if (!m) return false;
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function isAllowedStrictOrigin(originHeader) {
  const raw = String(originHeader || '').trim();
  if (!raw || raw === 'null') return true;
  if (/^plugin:\/\/[a-z0-9._-]+$/i.test(raw)) return true;
  if (/^vscode-webview:\/\/[a-z0-9._-]+$/i.test(raw)) return true;
  const m = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/i.exec(raw);
  if (!m) return false;
  if (m[1] !== undefined) {
    const port = Number(m[1]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function decorateUpdateStatus(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hasUpdate = Boolean(raw.hasUpdate || raw.updateAvailable);
  return {
    ...raw,
    hasUpdate,
    updateAvailable: hasUpdate,
  };
}

function buildUpdateSummary(status) {
  if (!status || typeof status !== 'object') return null;
  const hasUpdate = Boolean(status.hasUpdate || status.updateAvailable);
  return {
    hasUpdate,
    updateAvailable: hasUpdate,
    currentVersion: status.currentVersion || PLUGIN_VERSION,
    latestVersion: status.latestVersion || null,
    latestTag: status.latestTag || null,
    releaseUrl: status.releaseUrl || '',
    canAutoUpdate: Boolean(status.canAutoUpdate),
    canSelfUpdate: Boolean(status.canSelfUpdate ?? status.canAutoUpdate),
    blockReason: status.blockReason || '',
  };
}

function sendJson(res, status, payload, extraHeaders = {}, opts = {}) {
  const { omitCors = false, onFlushed = null } = opts || {};
  const body = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  if (!omitCors) {
    headers['Access-Control-Allow-Origin'] = '*';
  }
  Object.assign(headers, extraHeaders);
  res.writeHead(status, headers);
  if (typeof onFlushed === 'function') {
    res.end(body, () => {
      setImmediate(() => {
        try {
          onFlushed();
        } catch {
          /* ignore post-flush callback errors */
        }
      });
    });
  } else {
    res.end(body);
  }
}

function sendStrictJson(res, status, payload, extraHeaders = {}, onFlushed = null) {
  sendJson(res, status, payload, extraHeaders, { omitCors: true, onFlushed });
}

function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('JSON request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (total === 0) {
        resolvePromise({});
        return;
      }
      try {
        resolvePromise(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function readRawBuffer(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error(`Upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function readJsonFileSafe(filePath) {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForPidExit(pid, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

function readTailText(filePath, maxBytes = 256 * 1024) {
  try {
    if (!filePath || !existsSync(filePath)) return '';
    const st = statSync(filePath);
    if (!st.isFile() || st.size <= 0) return '';
    const start = Math.max(0, st.size - maxBytes);
    const len = st.size - start;
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(len);
      const bytesRead = readSync(fd, buf, 0, len, start);
      return buf.subarray(0, bytesRead).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

function readSidecarRegistryEntries(registryPath) {
  const raw = readJsonFileSafe(registryPath);
  if (!raw) return [];
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(raw.entries)
      ? raw.entries
      : Array.isArray(raw.instances)
        ? raw.instances
        : typeof raw === 'object'
          ? Object.values(raw)
          : [];
  return list
    .filter((e) => e && typeof e === 'object' && Number.isInteger(Number(e.pid)) && Number(e.pid) > 0)
    .map((e) => ({
      plugin: typeof e.plugin === 'string' ? e.plugin : '',
      studioUri: typeof e.studioUri === 'string' ? e.studioUri : '',
      pid: Number(e.pid),
      port: Number(e.port) || 0,
      token: typeof e.token === 'string' ? e.token : '',
      startedAt: typeof e.startedAt === 'string' ? e.startedAt : '',
    }));
}

function writeSidecarRegistryEntries(registryPath, entries) {
  try {
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(
      registryPath,
      `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), entries }, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 },
    );
  } catch {
    /* non-fatal */
  }
}

function upsertSidecarRegistry(dataDir, entry) {
  const registryPath = join(dataDir, 'sidecar-registry.json');
  const existing = readSidecarRegistryEntries(registryPath);
  const kept = existing.filter((e) => e.pid !== entry.pid && isPidAlive(e.pid));
  kept.push(entry);
  writeSidecarRegistryEntries(registryPath, kept.slice(-16));
}

function removeSidecarRegistryPid(dataDir, pid, port = 0) {
  const registryPath = join(dataDir, 'sidecar-registry.json');
  if (!existsSync(registryPath)) return;
  const existing = readSidecarRegistryEntries(registryPath);
  const kept = existing.filter(
    (e) => isPidAlive(e.pid) && !(e.pid === pid && (!port || !e.port || e.port === port)),
  );
  writeSidecarRegistryEntries(registryPath, kept);
}

function collectDataDirCandidates(dataDir) {
  const byPid = new Map();
  const merge = (pid, port, token, source) => {
    const p = Number(pid);
    if (!Number.isInteger(p) || p <= 0 || p === process.pid) return;
    const prev = byPid.get(p) || { pid: p, port: 0, token: '', sources: [] };
    const pt = Number(port);
    if (Number.isInteger(pt) && pt > 0 && pt <= 65535) prev.port = pt;
    if (typeof token === 'string' && token.trim()) prev.token = token.trim();
    if (source && !prev.sources.includes(source)) prev.sources.push(source);
    byPid.set(p, prev);
  };

  const info = readJsonFileSafe(join(dataDir, 'server_info.json'));
  if (info && (!info.plugin || info.plugin === PLUGIN_ID)) {
    merge(info.pid, info.port, info.token, 'server_info.json');
  }

  const canaryData = readJsonFileSafe(join(dataDir, 'canary.json'));
  if (canaryData && canaryData.sidecarPid) {
    merge(canaryData.sidecarPid, 0, '', 'canary.json');
  }

  for (const e of readSidecarRegistryEntries(join(dataDir, 'sidecar-registry.json'))) {
    if ((!e.plugin || e.plugin === PLUGIN_ID) && (!e.studioUri || e.studioUri === SIDECAR_URI)) {
      merge(e.pid, e.port, e.token, 'sidecar-registry.json');
    }
  }

  const logText = readTailText(resolve(dataDir, '..', 'logs', 'sidecar.log'));
  if (logText) {
    const re = /\[prism_studio\]\s+listening\s+on\s+https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)\b[^)\r\n]*?\bpid=(\d+)/gi;
    let m;
    while ((m = re.exec(logText)) !== null) {
      merge(Number(m[2]), Number(m[1]), '', 'sidecar.log');
    }
  }

  return [...byPid.values()];
}

function loopbackHttpJson({ method = 'GET', port, path = '/', headers = {}, body = null, timeoutMs = 1200 }) {
  return new Promise((resolveReq) => {
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolveReq(val);
    };
    const reqHeaders = { Host: `127.0.0.1:${port}`, ...headers };
    const payload =
      body === null || body === undefined
        ? null
        : typeof body === 'string'
          ? body
          : JSON.stringify(body);
    if (payload !== null && !reqHeaders['Content-Type'] && !reqHeaders['content-type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== null) {
      reqHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = httpRequest(
      { hostname: '127.0.0.1', port, path, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }
          done({
            ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
            statusCode: res.statusCode || 0,
            json,
            text,
          });
        });
        res.on('error', () => done({ ok: false, statusCode: 0, json: null, text: '' }));
      },
    );
    req.setTimeout(timeoutMs, () => {
      try { req.destroy(); } catch { /* ignore */ }
      done({ ok: false, statusCode: 0, json: null, text: '' });
    });
    req.on('error', () => done({ ok: false, statusCode: 0, json: null, text: '' }));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function verifyPrismCandidate({ pid, port, token = '', timeoutMs = 1200 }) {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535) {
    return { verified: false, reason: 'invalid_target' };
  }
  if (!isPidAlive(pid)) {
    return { verified: false, reason: 'pid_dead' };
  }
  const headers = token ? { 'X-Sidecar-Token': token } : {};
  const stRes = await loopbackHttpJson({ method: 'GET', port, path: '/api/status', headers, timeoutMs });
  if (!stRes.ok || !stRes.json || stRes.json.ok !== true) {
    return { verified: false, reason: 'status_unreachable' };
  }
  const data = stRes.json;
  if (Number(data.pid) !== pid) {
    return { verified: false, reason: 'pid_mismatch' };
  }
  if (data.plugin && data.plugin !== PLUGIN_ID) {
    return { verified: false, reason: 'foreign_plugin' };
  }
  if (data.studioUri && data.studioUri !== SIDECAR_URI) {
    return { verified: false, reason: 'foreign_studio_uri' };
  }
  if (data.studioUri === SIDECAR_URI || data.plugin === PLUGIN_ID) {
    return { verified: true, version: String(data.version || ''), status: data };
  }
  const hzRes = await loopbackHttpJson({ method: 'GET', port, path: '/api/healthz', headers, timeoutMs });
  if (hzRes.ok && hzRes.json && hzRes.json.plugin === PLUGIN_ID && Number(hzRes.json.pid) === pid) {
    return { verified: true, version: String(hzRes.json.version || data.version || ''), status: data };
  }
  const hasLegacyPrismShape =
    typeof data.skinEnabled === 'boolean' &&
    Boolean(data.hostStatus && typeof data.hostStatus === 'object' && 'canary' in data.hostStatus) &&
    'normalShortcutEnabled' in data;
  if (hasLegacyPrismShape) {
    return { verified: true, version: String(data.version || ''), legacy: true, status: data };
  }
  return { verified: false, reason: 'unverified_identity' };
}

function getProcessTableSnapshot({ platform = process.platform } = {}) {
  return new Promise((resolveSnap) => {
    if (platform === 'win32') {
      const psExe = process.env.SystemRoot
        ? `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
        : 'powershell.exe';
      const cmd =
        'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate | ' +
        "Select-Object ProcessId,ParentProcessId,Name,@{N='Ct';E={if($_.CreationDate){$_.CreationDate.ToUniversalTime().Ticks}else{0}}} | " +
        'ConvertTo-Json -Compress';
      execFile(
        psExe,
        ['-NoProfile', '-NonInteractive', '-Command', cmd],
        { timeout: 3000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: cleanHostEnv() },
        (err, stdout) => {
          if (err || !stdout) {
            resolveSnap(null);
            return;
          }
          try {
            const parsed = JSON.parse(String(stdout).trim());
            const list = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
            const map = new Map();
            for (const row of list) {
              const p = Number(row?.ProcessId);
              if (!Number.isInteger(p) || p <= 0) continue;
              map.set(p, {
                pid: p,
                ppid: Number(row?.ParentProcessId) || 0,
                name: String(row?.Name || ''),
                ct: Number(row?.Ct) || 0,
              });
            }
            resolveSnap(map);
          } catch {
            resolveSnap(null);
          }
        },
      );
      return;
    }
    execFile(
      'ps',
      ['-eo', 'pid=,ppid=,comm='],
      { timeout: 2500, maxBuffer: 2 * 1024 * 1024, env: cleanHostEnv() },
      (err, stdout) => {
        if (err || !stdout) {
          resolveSnap(null);
          return;
        }
        const map = new Map();
        for (const line of String(stdout).split(/\r?\n/)) {
          const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          if (!m) continue;
          const p = Number(m[1]);
          map.set(p, { pid: p, ppid: Number(m[2]) || 0, name: m[3], ct: 0 });
        }
        resolveSnap(map);
      },
    );
  });
}

function isHostAncestorName(name) {
  return /(?:antigravity|language_server)/i.test(String(name || ''));
}

function isShellWrapperName(name) {
  return /^(?:cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?|sh|bash|zsh|conhost(?:\.exe)?)$/i.test(String(name || ''));
}

function isPidOrphanFromSnapshot(targetPid, snapshot) {
  if (!snapshot || !(snapshot instanceof Map)) return false;
  let cur = snapshot.get(Number(targetPid));
  if (!cur) return false;
  for (let depth = 0; depth < 8; depth += 1) {
    const ppid = cur.ppid;
    if (!ppid || ppid <= 1) return true;
    const parent = snapshot.get(ppid);
    if (!parent) return true;
    if (cur.ct > 0 && parent.ct > 0 && parent.ct > cur.ct) return true;
    if (isHostAncestorName(parent.name)) return false;
    if (depth >= 1 && !isShellWrapperName(cur.name)) return false;
    cur = parent;
  }
  return false;
}

function captureBootAncestorsFromSnapshot(selfPid, snapshot) {
  const list = [];
  if (Number.isInteger(process.ppid) && process.ppid > 1 && isPidAlive(process.ppid)) {
    const pRow = snapshot?.get(process.ppid);
    list.push({ pid: process.ppid, name: pRow?.name || 'parent', ct: pRow?.ct || 0 });
  }
  if (!snapshot || !(snapshot instanceof Map)) return list;
  let cur = snapshot.get(Number(selfPid));
  const seen = new Set(list.map((x) => x.pid));
  for (let depth = 0; depth < 8 && cur; depth += 1) {
    const ppid = cur.ppid;
    if (!ppid || ppid <= 1) break;
    const parent = snapshot.get(ppid);
    if (!parent) break;
    if (cur.ct > 0 && parent.ct > 0 && parent.ct > cur.ct) break;
    if (isHostAncestorName(parent.name) && !seen.has(parent.pid)) {
      seen.add(parent.pid);
      list.push({ pid: parent.pid, name: parent.name, ct: parent.ct });
    }
    cur = parent;
  }
  return list;
}

async function takeoverExistingInstances(dataDir, { isProcessOrphan = null, log = () => {} } = {}) {
  const candidates = collectDataDirCandidates(dataDir);
  if (candidates.length === 0) return { checked: 0, shutDown: [] };
  const liveCandidates = candidates.filter((c) => isPidAlive(c.pid) && c.port > 0);
  if (liveCandidates.length === 0) return { checked: 0, shutDown: [] };

  let procSnapshot = null;
  const shutDown = [];
  for (const cand of liveCandidates) {
    const verification = await verifyPrismCandidate(cand);
    if (!verification.verified) continue;

    const reqHeaders = cand.token ? { 'X-Sidecar-Token': cand.token } : {};
    const sdRes = await loopbackHttpJson({
      method: 'POST',
      port: cand.port,
      path: '/api/shutdown',
      headers: reqHeaders,
      body: '{}',
      timeoutMs: 1500,
    });
    if (sdRes.ok) {
      await waitForPidExit(cand.pid, 1500);
      shutDown.push({ pid: cand.pid, port: cand.port, mode: 'graceful' });
      log(`Gracefully took over existing Prism sidecar pid=${cand.pid} port=${cand.port}`);
      continue;
    }

    if (sdRes.statusCode === 404 || (sdRes.statusCode === 401 && (!cand.token || verification.legacy))) {
      let orphan = false;
      if (typeof isProcessOrphan === 'function') {
        orphan = Boolean(await Promise.resolve(isProcessOrphan(cand)).catch(() => false));
      } else {
        if (!procSnapshot) procSnapshot = await getProcessTableSnapshot();
        orphan = isPidOrphanFromSnapshot(cand.pid, procSnapshot);
      }
      if (orphan) {
        try {
          process.kill(cand.pid, 'SIGTERM');
          await waitForPidExit(cand.pid, 1200);
          shutDown.push({ pid: cand.pid, port: cand.port, mode: 'orphan-sigterm' });
          log(`Cleaned up orphan legacy Prism sidecar pid=${cand.pid} port=${cand.port}`);
        } catch {
          /* ignore kill errors */
        }
      }
    }
  }
  return { checked: liveCandidates.length, shutDown };
}

/**
 * Create and start the unified Prism Studio HTTP server + Engine + optional Passive CDP Bridge.
 */
export async function createPrismStudioServer(options = {}) {
  const hasExplicitDataDir = Boolean(
    (options.dataDir && String(options.dataDir).trim())
    || (process.env.AGY_PRISM_DATA_DIR && process.env.AGY_PRISM_DATA_DIR.trim()),
  );
  const dataDir = resolveDefaultDataDir(options.dataDir || '');
  const sidecarExecDataDir = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR
    ? resolve(process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR)
    : dataDir;
  mkdirSync(dataDir, { recursive: true });

  const hostCapToken = options.hostCapToken
    ? String(options.hostCapToken)
    : randomBytes(32).toString('hex');
  let localSessionAwake = false;
  let boundOrigin = '';
  let server = null;
  const getPluginOrigin = () => {
    const addr = server?.address?.();
    const p = typeof addr === 'object' && addr ? addr.port : 0;
    return p > 0 ? `plugin://agy-wallpaper-prism--prism_studio-${p}` : '';
  };


  const envPort = parseInt(
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT ||
      process.env.ANTIGRAVITY_SIDECAR_PORT ||
      process.env.PORT ||
      '',
    10,
  );
  const listenPort = options.port !== undefined ? Number(options.port) : Number.isFinite(envPort) ? envPort : 0;
  const envAuthToken = String(
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
      process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
      process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
      '',
  ).trim();
  const explicitOptionToken = options.token !== undefined ? String(options.token || '').trim() : '';
  const effectiveAuthToken = explicitOptionToken || envAuthToken || randomBytes(32).toString('hex');
  const startedAt = new Date().toISOString();
  const stateEpoch = options.stateEpoch
    ? String(options.stateEpoch)
    : `${process.pid}-${randomBytes(6).toString('hex')}`;
  const updaterEnv = options.env || process.env;
  const exitOnShutdown = options.exitOnShutdown !== undefined ? Boolean(options.exitOnShutdown) : isMainEntry();
  const orphanMonitorEnabled =
    options.monitorParentOrphan !== undefined
      ? Boolean(options.monitorParentOrphan)
      : (isMainEntry() && isManagedSidecar(updaterEnv, options.managedSidecar));
  let checkOwnershipAndYield = async () => false;
  const resolvedPluginRoot = options.pluginRoot ? resolve(options.pluginRoot) : PLUGIN_ROOT;
  const instanceId = String(options.instanceId || randomBytes(12).toString('hex'));
  const serverInfoPath = join(dataDir, 'server_info.json');
  let actualPort = listenPort;
  let closed = false;
  let stateRev = 1;
  let introPreviewNonce = 0;
  let deferredPushDepth = 0;
  let lastStudioBroadcastRev = 0;
  const bumpStateRev = () => {
    stateRev += 1;
    return stateRev;
  };
  const withDeferredPush = async (fn, { ensureRevBump = false } = {}) => {
    const startRev = stateRev;
    deferredPushDepth += 1;
    try {
      const res = await fn();
      if (ensureRevBump && stateRev === startRev) {
        bumpStateRev();
      }
      return res;
    } finally {
      deferredPushDepth = Math.max(0, deferredPushDepth - 1);
    }
  };
  const resolveHttpErrStatus = (err, fallback = 400) =>
    Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
      ? err.statusCode
      : fallback;

  const FALLBACK_INDEX_HTML =
    '<!doctype html><html><body><div id="app">Run node scripts/build.mjs first.</div></body></html>';
  const FALLBACK_INDEX_TEMPLATE = compileHtmlBootTemplate(FALLBACK_INDEX_HTML);
  let cachedIndexHtml = null;
  let cachedIndexTemplate = null;
  let cachedIndexEtagPrefix = '';
  let cachedIndexMtimeMs = -1;
  let cachedIndexSize = -1;
  const getCachedIndexEntry = () => {
    try {
      const st = statSync(INDEX_HTML_PATH);
      if (
        cachedIndexHtml !== null &&
        cachedIndexTemplate !== null &&
        st.mtimeMs === cachedIndexMtimeMs &&
        st.size === cachedIndexSize
      ) {
        return {
          html: cachedIndexHtml,
          template: cachedIndexTemplate,
          etagPrefix: cachedIndexEtagPrefix,
        };
      }
      const nextHtml = readFileSync(INDEX_HTML_PATH, 'utf8');
      cachedIndexHtml = nextHtml;
      cachedIndexTemplate = compileHtmlBootTemplate(nextHtml);
      cachedIndexMtimeMs = st.mtimeMs;
      cachedIndexSize = st.size;
      cachedIndexEtagPrefix = `${Math.trunc(st.mtimeMs)}-${st.size}`;
      return {
        html: cachedIndexHtml,
        template: cachedIndexTemplate,
        etagPrefix: cachedIndexEtagPrefix,
      };
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        cachedIndexHtml = null;
        cachedIndexTemplate = null;
        cachedIndexEtagPrefix = '';
        cachedIndexMtimeMs = -1;
        cachedIndexSize = -1;
        return { html: FALLBACK_INDEX_HTML, template: FALLBACK_INDEX_TEMPLATE, etagPrefix: 'fallback' };
      }
      return cachedIndexHtml !== null && cachedIndexTemplate !== null
        ? { html: cachedIndexHtml, template: cachedIndexTemplate, etagPrefix: cachedIndexEtagPrefix }
        : { html: FALLBACK_INDEX_HTML, template: FALLBACK_INDEX_TEMPLATE, etagPrefix: 'fallback' };
    }
  };

  const writeServerInfoAtomic = (payload) => {
    const body = `${JSON.stringify(payload, null, 2)}\n`;
    const tmpPath = `${serverInfoPath}.tmp.${process.pid}.${instanceId}`;
    try {
      writeFileSync(tmpPath, body, { encoding: 'utf8', mode: 0o600 });
      renameSync(tmpPath, serverInfoPath);
    } catch {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
      try {
        writeFileSync(serverInfoPath, body, { encoding: 'utf8', mode: 0o600 });
      } catch {
        /* non-fatal */
      }
    }
  };

  const isServerInfoOwnedBySelf = (info) => {
    if (!info || typeof info !== 'object') return true;
    if (info.plugin && info.plugin !== PLUGIN_ID) return true;
    if (typeof info.instanceId === 'string' && info.instanceId) {
      return info.instanceId === instanceId;
    }
    return info.pid === process.pid && (!Number.isInteger(info.port) || info.port === actualPort);
  };

  const isAuthoritativeOwner = () => {
    if (closed) return false;
    try {
      if (!existsSync(serverInfoPath)) return true;
      const raw = readFileSync(serverInfoPath, 'utf8');
      if (!raw || !raw.trim()) return true;
      const info = JSON.parse(raw);
      return isServerInfoOwnedBySelf(info);
    } catch {
      return true;
    }
  };

  const engine =
    options.engine ||
    (await createWallpaperPrismEngine({
      dataDir,
      allowLegacyMigration: !hasExplicitDataDir,
      pluginRoot: resolvedPluginRoot,
      sidecarDataDir: sidecarExecDataDir,
    }));
  if (typeof engine.init === 'function') {
    await engine.init();
  }

  const updater =
    options.updater ||
    createPrismUpdater({
      pluginRoot: resolvedPluginRoot,
      dataDir,
      currentVersion: options.currentVersion || PLUGIN_VERSION,
      ...(options.updaterOptions || {}),
      onBeforeSync: async (ctx) => {
        if (typeof options.onBeforeSync === 'function') await options.onBeforeSync(ctx);
      },
      onRollback: async (err) => {
        if (typeof options.onRollback === 'function') await options.onRollback(err);
      },
      managedSidecar: options.managedSidecar,
      env: updaterEnv,
      fetchImpl: options.fetchImpl || options.updaterOptions?.fetchImpl || fetch,
    });

  try {
    updater.recoverPendingJournal?.();
  } catch {
    /* non-fatal startup journal recovery */
  }
  const justUpdatedMarker = (() => {
    try {
      return updater.consumeJustUpdatedMarker?.() || null;
    } catch {
      return null;
    }
  })();

  let cachedUpdateStatus = decorateUpdateStatus(
    (() => {
      try {
        return updater.getCachedStatus?.() || null;
      } catch {
        return null;
      }
    })(),
  );
  let updateApplyInFlight = false;
  let bootUpdateTimer = null;
  let retiredSweepTimer = null;
  let reloadStudioTimer = null;

  const canaryController = createCanaryController({
    dataDir,
    pluginRoot: resolvedPluginRoot,
    onTripSafeMode: async () => {
      localSessionAwake = false;
      bumpStateRev();
      await engine.updateConfig({ skinEnabled: false });
      await engine.store?.flush?.();
    },
  });
  await canaryController.evaluateBoot('');

  let cdpBridge = null;
  const defaultSearchDirs = Array.isArray(options.shortcutSearchDirs) ? options.shortcutSearchDirs : null;
  let cachedAutostart = null;
  let cachedAutostartAt = 0;
  let autostartRefreshPromise = null;

  const getAutostartStatus = async ({ force = false, searchDirs = defaultSearchDirs, port = DEFAULT_DEBUG_PORT } = {}) => {
    const useCustomDirs = Array.isArray(searchDirs) && searchDirs !== defaultSearchDirs;
    if (!force && !useCustomDirs && cachedAutostart && Date.now() - cachedAutostartAt < 15_000) {
      return cachedAutostart;
    }
    if (!force && !useCustomDirs && cachedAutostart) {
      if (!autostartRefreshPromise) {
        autostartRefreshPromise = inspectNormalShortcuts({ searchDirs: defaultSearchDirs, dataDir, port })
          .then((res) => {
            cachedAutostart = res;
            cachedAutostartAt = Date.now();
            return res;
          })
          .catch(() => cachedAutostart)
          .finally(() => {
            autostartRefreshPromise = null;
          });
      }
      return cachedAutostart;
    }
    const fresh = await inspectNormalShortcuts({ searchDirs, dataDir, port });
    if (!useCustomDirs) {
      cachedAutostart = fresh;
      cachedAutostartAt = Date.now();
    }
    return fresh;
  };

  const normalizeLibrary = async (refresh = false) => {
    const raw = await engine.listLibrary({ refresh: Boolean(refresh) });
    if (Array.isArray(raw)) {
      return {
        items: raw,
        stats: { total: raw.length },
      };
    }
    return {
      items: Array.isArray(raw?.items) ? raw.items : [],
      stats: raw?.stats && typeof raw.stats === 'object' ? raw.stats : { total: Array.isArray(raw?.items) ? raw.items.length : 0 },
    };
  };

  const resolveActiveItem = async (cfg) => {
    if (typeof engine.getActivePayload === 'function') {
      const p = await engine.getActivePayload();
      if (p && typeof p === 'object') {
        if ('activeItem' in p) return p.activeItem;
        if ('item' in p) return p.item;
        if (p.id && p.kind) return p;
      }
    }
    const activeId = cfg?.activeWallpaperId || cfg?.wallpaperId || '';
    if (!activeId) return null;
    const lib = await normalizeLibrary(false);
    return lib.items.find((i) => i.id === activeId) || null;
  };

  const findWallpaperItemById = async (wallpaperId) => {
    const targetId = String(wallpaperId || '').trim();
    if (!targetId) return null;
    if (typeof engine.getById === 'function') {
      const direct = await Promise.resolve(engine.getById(targetId)).catch(() => null);
      if (direct && direct.id === targetId) return direct;
    }
    if (typeof engine.getItem === 'function') {
      const direct = await Promise.resolve(engine.getItem(targetId)).catch(() => null);
      if (direct && direct.id === targetId) return direct;
    }
    if (typeof engine.getActivePayload === 'function') {
      const p = await Promise.resolve(engine.getActivePayload()).catch(() => null);
      if (p?.activeItem?.id === targetId) return p.activeItem;
      if (p?.item?.id === targetId) return p.item;
    } else if (typeof engine.getActiveItem === 'function') {
      const act = await Promise.resolve(engine.getActiveItem()).catch(() => null);
      if (act?.id === targetId) return act;
    }
    const lib = await normalizeLibrary(false);
    return lib.items.find((i) => i && i.id === targetId) || null;
  };

  const resolveWarmMediaUrls = ({ item = null, rawUrl = '', mediaOrigin = '', pluginOrigin = '' } = {}) => {
    const mOrigin = String(mediaOrigin || '').trim().replace(/\/+$/, '');
    const pOrigin = String(pluginOrigin || '').trim().replace(/\/+$/, '');
    const normalizeHttpMedia = (u) => {
      const raw = String(u || '').trim();
      if (!raw || /[\r\n<>]/.test(raw)) return '';
      if (/^(https?:|plugin:|data:|blob:)/i.test(raw)) return raw;
      if (!mOrigin) return raw.startsWith('/') ? raw : '';
      return raw.startsWith('/') ? `${mOrigin}${raw}` : `${mOrigin}/${raw}`;
    };
    const toProxyUrl = (httpUrl) => {
      if (!httpUrl || !mOrigin || !pOrigin) return '';
      const prefix = `${mOrigin}/`;
      if (!httpUrl.startsWith(prefix)) return '';
      const sub = httpUrl.slice(prefix.length);
      return sub ? `${pOrigin}/media-proxy/${sub}` : '';
    };

    if (item) {
      let mediaUrl = normalizeHttpMedia(item.mediaUrl);
      if (!mediaUrl && item.token) {
        mediaUrl = normalizeHttpMedia(`/media/${encodeURIComponent(String(item.token))}`);
      }
      if (!mediaUrl && rawUrl) {
        mediaUrl = normalizeHttpMedia(rawUrl);
      }
      const explicitPlugin = String(item.pluginMediaUrl || '').trim();
      const pluginMediaUrl = toProxyUrl(mediaUrl) || (/^plugin:\/\//i.test(explicitPlugin) ? explicitPlugin : '');
      const url = pluginMediaUrl || mediaUrl;
      return { url, mediaUrl, pluginMediaUrl };
    }

    const candidate = String(rawUrl || '').trim();
    if (!candidate || /[\r\n<>]/.test(candidate) || hasRawTraversalAttempt(candidate)) {
      return { url: '', mediaUrl: '', pluginMediaUrl: '' };
    }
    if (candidate.startsWith('/media-proxy/')) {
      const pluginMediaUrl = pOrigin ? `${pOrigin}${candidate}` : candidate;
      const sub = candidate.slice('/media-proxy/'.length);
      const mediaUrl = mOrigin && sub ? `${mOrigin}/${sub}` : '';
      return { url: pluginMediaUrl, mediaUrl, pluginMediaUrl };
    }
    if (pOrigin && candidate.startsWith(`${pOrigin}/media-proxy/`)) {
      const sub = candidate.slice(`${pOrigin}/media-proxy/`.length);
      const mediaUrl = mOrigin && sub ? `${mOrigin}/${sub}` : '';
      return { url: candidate, mediaUrl, pluginMediaUrl: candidate };
    }
    if (/^plugin:\/\//i.test(candidate)) {
      return { url: candidate, mediaUrl: '', pluginMediaUrl: candidate };
    }
    if (candidate.startsWith('/')) {
      const mediaUrl = mOrigin ? `${mOrigin}${candidate}` : candidate;
      const pluginMediaUrl = pOrigin ? `${pOrigin}/media-proxy${candidate}` : '';
      return { url: pluginMediaUrl || mediaUrl, mediaUrl, pluginMediaUrl };
    }
    if (/^https?:\/\//i.test(candidate)) {
      const mediaUrl = candidate;
      const pluginMediaUrl = toProxyUrl(mediaUrl);
      return { url: pluginMediaUrl || mediaUrl, mediaUrl, pluginMediaUrl };
    }
    return { url: '', mediaUrl: '', pluginMediaUrl: '' };
  };

  let inspectorState = {
    active: false,
    sessionId: '',
    startedAt: 0,
    timeoutMs: 45000,
    targetCount: 0,
    lastPickedRegion: '',
    lastCancelledReason: '',
    timer: null,
  };

  const getInspectorStatus = () => ({
    active: Boolean(inspectorState.active),
    sessionId: inspectorState.sessionId,
    startedAt: inspectorState.startedAt,
    targetCount: inspectorState.targetCount,
    lastPickedRegion: inspectorState.lastPickedRegion,
    lastCancelledReason: inspectorState.lastCancelledReason,
  });

  const clearInspectorTimer = () => {
    if (inspectorState.timer) {
      clearTimeout(inspectorState.timer);
      inspectorState.timer = null;
    }
  };

  const clearInspectorSession = ({ lastPickedRegion, lastCancelledReason } = {}) => {
    clearInspectorTimer();
    const prevSessionId = inspectorState.sessionId;
    inspectorState.active = false;
    inspectorState.sessionId = '';
    inspectorState.startedAt = 0;
    inspectorState.targetCount = 0;
    if (lastPickedRegion !== undefined) inspectorState.lastPickedRegion = lastPickedRegion;
    if (lastCancelledReason !== undefined) inspectorState.lastCancelledReason = lastCancelledReason;
    return prevSessionId;
  };

  const buildCanonicalState = async ({ includeAutostart = true } = {}) => {
    let config;
    let activeItem = null;
    let introItem = null;
    let presets = [];
    let stats = {};
    let mediaOrigin = '';

    // Fast O(1) state read (<0.3ms): engine.getActivePayload() returns in-memory config, activeItem, presets, and stats directly without re-scanning or re-mapping the library!
    if (typeof engine.getActivePayload === 'function') {
      const p = await engine.getActivePayload();
      if (p && typeof p === 'object' && p.config) {
        config = p.config;
        activeItem = p.activeItem ?? null;
        introItem = p.introItem ?? null;
        presets = Array.isArray(p.presets) ? p.presets : [];
        stats = p.stats && typeof p.stats === 'object' ? p.stats : {};
        mediaOrigin = String(p.mediaOrigin || '');
      }
    }
    if (!config) {
      config = await engine.getConfig();
      activeItem = await resolveActiveItem(config);
      introItem = typeof engine.getIntroItem === 'function' ? await engine.getIntroItem() : null;
      const lib = await normalizeLibrary(false);
      stats = lib.stats;
      const presetsRaw = typeof engine.listPresets === 'function' ? await engine.listPresets() : [];
      presets = Array.isArray(presetsRaw) ? presetsRaw : presetsRaw?.presets || [];
      mediaOrigin = typeof engine.getMediaOrigin === 'function' ? engine.getMediaOrigin() : '';
    }

    const autostart =
      options.inspectShortcuts === false || !includeAutostart
        ? cachedAutostart || {
            supported: process.platform === 'win32',
            normalShortcutEnabled: false,
            anyShortcutEnabled: false,
            port: config.debugPort || DEFAULT_DEBUG_PORT,
            sidecarAutoStartsOnBoot: true,
            autoRestoreLastSettings: true,
            shortcuts: [],
            patchedShortcuts: [],
          }
        : await getAutostartStatus({ force: false, port: config.debugPort || DEFAULT_DEBUG_PORT });

    const canary = cdpBridge ? cdpBridge.getCanary() : canaryController.getStatus();
    const startupMode = config.startupMode || 'gentle-auto';
    const sessionAwake =
      canary.state === 'tripped'
        ? false
        : cdpBridge
          ? cdpBridge.isSessionAwake(startupMode)
          : startupMode !== 'manual' || localSessionAwake;

    const baseHostStatus = cdpBridge
      ? cdpBridge.getStatus()
      : {
          phase: canary.state === 'tripped' ? 'tripped' : startupMode === 'manual' && !sessionAwake ? 'manual-standby' : 'standby',
          cdpReachable: false,
          port: config.debugPort || DEFAULT_DEBUG_PORT,
          pluginEnabled: true,
          canary,
          sessionAwake,
          attachedTargets: [],
          attachedCount: 0,
          version: PLUGIN_VERSION,
        };
    const hostStatus = {
      ...baseHostStatus,
      canary,
      sessionAwake,
      startupMode,
      liveBootDelay: config.liveBootDelay ?? 1.5,
      normalShortcutEnabled: Boolean(autostart.normalShortcutEnabled),
      anyShortcutEnabled: Boolean(autostart.anyShortcutEnabled),
      patchedShortcuts: autostart.patchedShortcuts || [],
      shortcuts: autostart.shortcuts || [],
      sidecarAutoStartsOnBoot: startupMode !== 'manual',
      autoRestoreLastSettings: startupMode !== 'manual',
    };
    return {
      stateRev,
      config,
      activeItem,
      introItem,
      introPreviewNonce,
      skinEnabled: config.skinEnabled !== false && canary.state !== 'tripped',
      canary,
      sessionAwake,
      presets,
      hostStatus,
      autostart,
      normalShortcutEnabled: hostStatus.normalShortcutEnabled,
      patchedShortcuts: hostStatus.patchedShortcuts,
      sidecarAutoStartsOnBoot: hostStatus.sidecarAutoStartsOnBoot,
      autoRestoreLastSettings: hostStatus.autoRestoreLastSettings,
      stats,
      mediaOrigin,
      pluginOrigin: getPluginOrigin(),
      studioHttpOrigin: boundOrigin,
      plugin: PLUGIN_ID,
      pid: process.pid,
      version: PLUGIN_VERSION,
      studioUri: SIDECAR_URI,
      stateEpoch,
      inspectorStatus: getInspectorStatus(),
      updateStatus: cachedUpdateStatus,
      updateSummary: buildUpdateSummary(cachedUpdateStatus),
    };
  };

  const studioSseClients = new Map(); // ServerResponse -> 'aux' | 'popout'
  const studioSseKeepalives = new Set();
  const fallbackHostSseClients = new Set();
  const fallbackHostSseKeepalives = new Set();
  let studioBroadcastScheduled = false;
  let studioBroadcastPending = false;
  let studioBroadcastForce = false;

  const MEDIA_PROXY_STREAM_ROUTES = new Set(['media', 'scene-video', 'audio', 'scene-audio', 'mse-fmp4']);
  const MEDIA_PROXY_STAGE_ROUTES = new Set([
    'media',
    'scene-video',
    'audio',
    'scene-audio',
    'mse-fmp4',
    'scene-live',
    'scene-bg',
    'scene-mask',
    'scene-mesh',
    'scene-image',
    'video-stage',
    'web',
    'slide',
    'slides',
    'scene-files',
    'scene-frame',
    'scene-frame-cache',
    'scene-payload-progress',
  ]);
  const MAX_CONCURRENT_STREAM_PROXIES = Math.max(1, Number(options.maxConcurrentStreamProxies || 4));
  const STREAM_BACKPRESSURE_STALL_MS = Math.max(50, Number(options.streamBackpressureStallMs || 10000));
  const MEDIA_PROXY_RANGE_MAX_MS = 20_000;
  const mediaProxyAgent = new HttpAgent({
    keepAlive: true,
    keepAliveMsecs: 15_000,
    maxSockets: 24,
    maxFreeSockets: 24,
  });
  const activeMediaProxies = new Set();
  const activeStageProxies = new Set();
  let mediaProxySweepTimer = null;

  const stopMediaProxySweepIfIdle = () => {
    if (activeMediaProxies.size === 0 && mediaProxySweepTimer) {
      clearInterval(mediaProxySweepTimer);
      mediaProxySweepTimer = null;
    }
  };

  const ensureMediaProxySweep = () => {
    if (mediaProxySweepTimer) return;
    mediaProxySweepTimer = setInterval(() => {
      if (activeMediaProxies.size === 0) {
        stopMediaProxySweepIfIdle();
        return;
      }
      const now = Date.now();
      let expired = null;
      for (const handle of activeMediaProxies) {
        const idleMs = now - handle.lastActivityAt;
        const ageMs = now - handle.startedAt;
        const maxAgeExceeded = handle.subRoute !== 'mse-fmp4' && ageMs > MEDIA_PROXY_RANGE_MAX_MS;
        if (idleMs > STREAM_BACKPRESSURE_STALL_MS || maxAgeExceeded) {
          if (!expired) expired = [];
          expired.push([handle, maxAgeExceeded ? 'max-age-timeout' : 'stall-timeout']);
        }
      }
      if (expired) {
        for (const [handle, reason] of expired) {
          handle.abort(reason);
        }
      }
      stopMediaProxySweepIfIdle();
    }, Math.min(2000, Math.max(50, Math.floor(STREAM_BACKPRESSURE_STALL_MS / 3))));
    mediaProxySweepTimer.unref?.();
  };

  const evictStaleMediaProxies = (keepWallpaperId = '') => {
    const raw = String(keepWallpaperId || '').trim();
    if (typeof engine.mediaServer?.setActiveWallpaper === 'function') {
      engine.mediaServer.setActiveWallpaper(raw);
    }
    engine.mediaServer?.prunePinnedSessions?.(raw);
    const keepTokens = new Set();
    if (raw) {
      keepTokens.add(raw);
      keepTokens.add(tokenForWallpaperId(raw));
    }
    for (const handle of [...activeMediaProxies]) {
      if (keepTokens.size === 0 || (handle.token && !keepTokens.has(handle.token))) {
        handle.abort('wallpaper-switched');
      }
    }
    for (const handle of [...activeStageProxies]) {
      if (keepTokens.size === 0 || (handle.token && !keepTokens.has(handle.token))) {
        handle.abort('wallpaper-switched');
      }
    }
    stopMediaProxySweepIfIdle();
  };

  let cachedStudioSseFrame = null;
  const getStudioStateSseEntry = (st) => {
    const hs = st.hostStatus || {};
    const ins = st.inspectorStatus || {};
    const rev = Number(st.stateRev) || 0;
    const introItemKey = st.introItem
      ? `${st.introItem.id || ''}|${st.introItem.mediaUrl || ''}|${st.introItem.title || ''}`
      : '';
    const introNonceVal = Number(st.introPreviewNonce || 0);
    if (
      rev > 0 &&
      cachedStudioSseFrame &&
      cachedStudioSseFrame.stateRev === rev &&
      cachedStudioSseFrame.skinEnabled === st.skinEnabled &&
      cachedStudioSseFrame.hostPhase === hs.phase &&
      cachedStudioSseFrame.hostAttached === hs.attachedCount &&
      cachedStudioSseFrame.hostReachable === hs.cdpReachable &&
      cachedStudioSseFrame.hostAwake === hs.sessionAwake &&
      cachedStudioSseFrame.inspectorActive === ins.active &&
      cachedStudioSseFrame.inspectorSessionId === ins.sessionId &&
      cachedStudioSseFrame.inspectorPicked === ins.lastPickedRegion &&
      cachedStudioSseFrame.inspectorCancelled === ins.lastCancelledReason &&
      cachedStudioSseFrame.autostartAt === cachedAutostartAt &&
      cachedStudioSseFrame.updateCheckedAt === (st.updateStatus?.checkedAt || '') &&
      cachedStudioSseFrame.configRef === st.config &&
      cachedStudioSseFrame.itemRef === st.activeItem &&
      cachedStudioSseFrame.introItemKey === introItemKey &&
      cachedStudioSseFrame.introPreviewNonce === introNonceVal &&
      cachedStudioSseFrame.presetsRef === st.presets &&
      cachedStudioSseFrame.statsRef === st.stats &&
      cachedStudioSseFrame.mediaOrigin === st.mediaOrigin
    ) {
      return cachedStudioSseFrame;
    }
    const json = JSON.stringify(st);
    const entry = {
      stateRev: rev,
      skinEnabled: st.skinEnabled,
      hostPhase: hs.phase,
      hostAttached: hs.attachedCount,
      hostReachable: hs.cdpReachable,
      hostAwake: hs.sessionAwake,
      inspectorActive: ins.active,
      inspectorSessionId: ins.sessionId,
      inspectorPicked: ins.lastPickedRegion,
      inspectorCancelled: ins.lastCancelledReason,
      autostartAt: cachedAutostartAt,
      updateCheckedAt: st.updateStatus?.checkedAt || '',
      configRef: st.config,
      itemRef: st.activeItem,
      introItemKey,
      introPreviewNonce: introNonceVal,
      presetsRef: st.presets,
      statsRef: st.stats,
      mediaOrigin: st.mediaOrigin,
      frameBuf: Buffer.from(`event: state\ndata: ${json}\n\n`, 'utf8'),
      initialFrameBuf: Buffer.from(`retry: 2500\nevent: state\ndata: ${json}\n\n`, 'utf8'),
    };
    if (rev > 0) {
      cachedStudioSseFrame = entry;
    }
    return entry;
  };

  const broadcastStudioEvent = (eventName, payload = {}) => {
    if (studioSseClients.size === 0) return 0;
    const frameBuf = Buffer.from(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`, 'utf8');
    let sent = 0;
    for (const clientRes of studioSseClients.keys()) {
      if (clientRes.writableEnded || clientRes.destroyed) {
        studioSseClients.delete(clientRes);
        continue;
      }
      try {
        clientRes.write(frameBuf);
        sent += 1;
      } catch {
        studioSseClients.delete(clientRes);
      }
    }
    return sent;
  };

  const startInspectorSession = ({ sessionId, targetCount, timeoutMs = 45000 }) => {
    clearInspectorTimer();
    inspectorState.active = true;
    inspectorState.sessionId = sessionId;
    inspectorState.startedAt = Date.now();
    inspectorState.timeoutMs = timeoutMs;
    inspectorState.targetCount = targetCount;
    inspectorState.lastCancelledReason = '';
    const t = setTimeout(() => {
      if (!inspectorState.active || inspectorState.sessionId !== sessionId) return;
      clearInspectorSession({ lastCancelledReason: 'timeout' });
      const activeBridge = options.inspectorController || cdpBridge;
      if (activeBridge?.cancelInspectorPick) {
        void activeBridge.cancelInspectorPick({ reason: 'timeout' }).catch(() => {});
      }
      broadcastStudioEvent('inspector-cancelled', { reason: 'timeout', sessionId, ts: Date.now() });
      broadcastStudioEvent('inspector-status', getInspectorStatus());
    }, timeoutMs + 2000);
    t.unref?.();
    inspectorState.timer = t;
  };

  const broadcastStudioState = async ({ force = false } = {}) => {
    if (studioSseClients.size === 0) return;
    if (force) studioBroadcastForce = true;
    if (studioBroadcastScheduled) {
      studioBroadcastPending = true;
      return;
    }
    studioBroadcastScheduled = true;
    try {
      do {
        studioBroadcastPending = false;
        const doForce = studioBroadcastForce;
        studioBroadcastForce = false;
        if (studioSseClients.size === 0) break;
        const st = await buildCanonicalState();
        if (!doForce && st.stateRev === lastStudioBroadcastRev) continue;
        const { frameBuf } = getStudioStateSseEntry(st);
        let wroteAny = false;
        for (const clientRes of studioSseClients.keys()) {
          if (clientRes.writableEnded || clientRes.destroyed) {
            studioSseClients.delete(clientRes);
            continue;
          }
          try {
            clientRes.write(frameBuf);
            wroteAny = true;
          } catch {
            studioSseClients.delete(clientRes);
          }
        }
        if (wroteAny) lastStudioBroadcastRev = st.stateRev;
      } while (studioBroadcastPending);
    } catch {
      /* best-effort studio sync */
    } finally {
      studioBroadcastScheduled = false;
    }
  };

  const buildFallbackHostStateEnvelope = async () => {
    const st = await buildCanonicalState();
    const rev = Number(st.stateRev) || 0;
    const skinPayload = hostModule.buildClientSkinPayload(st.config, st.activeItem, st.mediaOrigin, {
      skinEnabled: st.skinEnabled,
      slides: st.activeItem?.slides,
      introItem: st.introItem || null,
      introPreviewNonce: st.introPreviewNonce || 0,
      pluginOrigin: getPluginOrigin(),
      stateRev: rev,
      stateEpoch,
    });
    if (rev > 0 && skinPayload && typeof skinPayload === 'object' && !Number.isInteger(skinPayload.stateRev)) {
      skinPayload.stateRev = rev;
    }
    return {
      event: 'state',
      stateRev: rev,
      stateEpoch,
      skinVersion: PRISM_DOM.skinVersion,
      startupMode: st.config.startupMode,
      skinEnabled: st.skinEnabled,
      skinPayload,
      data: st,
    };
  };

  const broadcastHostSseEvent = (eventName, payload = {}) => {
    if (cdpBridge && typeof cdpBridge.broadcastHostEvent === 'function') {
      return cdpBridge.broadcastHostEvent(eventName, payload);
    }
    const safeName = String(eventName || '').replace(/[\r\n]+/g, '').trim();
    if (!safeName || fallbackHostSseClients.size === 0) {
      return { ok: Boolean(safeName), event: safeName, deliveredCount: 0 };
    }
    const frameBuf = Buffer.from(`event: ${safeName}\ndata: ${JSON.stringify(payload === undefined ? {} : payload)}\n\n`, 'utf8');
    let deliveredCount = 0;
    for (const clientRes of [...fallbackHostSseClients]) {
      if (clientRes.writableEnded || clientRes.destroyed) {
        fallbackHostSseClients.delete(clientRes);
        continue;
      }
      try {
        clientRes.write(frameBuf);
        deliveredCount += 1;
      } catch {
        fallbackHostSseClients.delete(clientRes);
      }
    }
    return { ok: true, event: safeName, deliveredCount };
  };

  let pushScheduled = false;
  let pushPending = false;
  const pushToHost = async () => {
    void broadcastStudioState();
    if (!cdpBridge) {
      if (fallbackHostSseClients.size > 0) {
        try {
          const env = await buildFallbackHostStateEnvelope();
          const frameBuf = Buffer.from(`data: ${JSON.stringify(env)}\n\n`, 'utf8');
          for (const clientRes of [...fallbackHostSseClients]) {
            if (clientRes.writableEnded || clientRes.destroyed) {
              fallbackHostSseClients.delete(clientRes);
              continue;
            }
            try {
              clientRes.write(frameBuf);
            } catch {
              fallbackHostSseClients.delete(clientRes);
            }
          }
        } catch {
          /* ignore fallback host sse broadcast error */
        }
      }
      return;
    }
    if (pushScheduled) {
      pushPending = true;
      return;
    }
    pushScheduled = true;
    try {
      do {
        pushPending = false;
        await cdpBridge.broadcastState().catch(() => {});
      } while (pushPending);
    } finally {
      pushScheduled = false;
    }
  };

  let wakeScheduled = false;
  let wakePending = false;
  let wakeForceProbe = false;
  const wakeAndPushToHost = ({ forceProbe = false } = {}) => {
    void broadcastStudioState();
    if (!cdpBridge) return pushToHost();
    if (forceProbe) wakeForceProbe = true;
    if (wakeScheduled) {
      wakePending = true;
      return Promise.resolve();
    }
    wakeScheduled = true;
    return (async () => {
      try {
        do {
          wakePending = false;
          const fp = wakeForceProbe;
          wakeForceProbe = false;
          await cdpBridge.wake({ forceProbe: fp }).catch(() => {});
          void broadcastStudioState();
        } while (wakePending);
      } finally {
        wakeScheduled = false;
      }
    })();
  };

  const REGION_OPTICAL_KEYS = Object.freeze([
    'style',
    'glassEnabled',
    'blur',
    'saturation',
    'opacity',
    'tone',
    'tint',
    'borderOpacity',
    'elevation',
  ]);
  const REGION_OPTICAL_RESET_VALUES = Object.freeze({
    style: null,
    glassEnabled: null,
    blur: null,
    saturation: null,
    opacity: null,
    tone: 0,
    tint: '',
    borderOpacity: null,
    elevation: null,
  });
  const isPlainObj = (x) => Boolean(x && typeof x === 'object' && !Array.isArray(x));
  const hasOwn = (o, k) => Boolean(o && Object.prototype.hasOwnProperty.call(o, k));
  const PER_WALLPAPER_OVERRIDE_KEY_SET = new Set([
    ...PER_WALLPAPER_OVERRIDE_KEYS,
    'regions',
    'globalFontSize',
    'globalFontFamily',
    'globalFontColor',
  ]);

  const routeRpcConfigPatch = async (rawPatch) => {
    const patch = isPlainObj(rawPatch) ? { ...rawPatch } : {};
    if ('perWallpaperOverrides' in patch) return patch;
    const cfg = await engine.getConfig();
    const activeId = String(cfg?.activeWallpaperId || '');
    const existingOv =
      activeId && isPlainObj(cfg?.perWallpaperOverrides) && isPlainObj(cfg.perWallpaperOverrides[activeId])
        ? cfg.perWallpaperOverrides[activeId]
        : null;
    if (!existingOv) return patch;

    const nextOv = { ...existingOv };
    const hasPatchRegions = hasOwn(patch, 'regions');
    const hasPatchRegionsSidebar =
      hasPatchRegions &&
      (patch.regions === null || (isPlainObj(patch.regions) && hasOwn(patch.regions, 'sidebar')));
    const hasPatchSurfaceTints = hasOwn(patch, 'surfaceTints');
    const hasPatchSidebarOp = hasOwn(patch, 'sidebarOpacity');
    const hasPatchSidebarBlur = hasOwn(patch, 'sidebarBlur');
    let touchedOv = false;
    const topPatch = {};

    // Process `surfaceTints` before `regions` when both exist in the same patch so `regions` wins.
    const entries = Object.entries(patch).sort(([a], [b]) => {
      const rank = (k) => (k === 'surfaceTints' ? 1 : k === 'regions' ? 2 : 0);
      return rank(a) - rank(b);
    });

    for (const [k, v] of entries) {
      if (PER_WALLPAPER_OVERRIDE_KEY_SET.has(k)) {
        if (k === 'regions') {
          if (v === null) {
            nextOv.regions = null;
            nextOv.surfaceTints = null;
            if (!hasPatchSidebarOp && 'sidebarOpacity' in nextOv) nextOv.sidebarOpacity = null;
            if (!hasPatchSidebarBlur && 'sidebarBlur' in nextOv) nextOv.sidebarBlur = null;
          } else if (isPlainObj(v)) {
            const prevRegions = isPlainObj(nextOv.regions) ? { ...nextOv.regions } : {};
            if (isPlainObj(nextOv.surfaceTints)) {
              for (const [tRid, tVal] of Object.entries(nextOv.surfaceTints)) {
                if (!hasOwn(prevRegions, tRid) && isPlainObj(tVal)) {
                  prevRegions[tRid] = { ...tVal };
                }
              }
            }
            const mergedRegions = { ...prevRegions };
            let tintsBase = isPlainObj(nextOv.surfaceTints) ? { ...nextOv.surfaceTints } : null;
            let touchedTints = false;
            for (const [rid, rVal] of Object.entries(v)) {
              if (rVal === null) {
                mergedRegions[rid] = null;
                if (tintsBase) {
                  tintsBase[rid] = null;
                  touchedTints = true;
                }
              } else if (isPlainObj(rVal)) {
                const prevEntry = isPlainObj(prevRegions[rid]) ? prevRegions[rid] : {};
                mergedRegions[rid] = { ...prevEntry, ...rVal };
                const optPatch = {};
                let hasOpt = false;
                for (const ok of REGION_OPTICAL_KEYS) {
                  if (hasOwn(rVal, ok)) {
                    optPatch[ok] = rVal[ok];
                    hasOpt = true;
                  }
                }
                if (hasOpt) {
                  if (!tintsBase) tintsBase = {};
                  const prevT = isPlainObj(tintsBase[rid]) ? tintsBase[rid] : {};
                  tintsBase[rid] = { ...prevT, ...optPatch };
                  touchedTints = true;
                }
              }
            }
            nextOv.regions = mergedRegions;
            if (touchedTints && tintsBase) nextOv.surfaceTints = tintsBase;
            if (hasOwn(v, 'sidebar')) {
              const sbEntry = mergedRegions.sidebar;
              if (
                !hasPatchSidebarOp &&
                'sidebarOpacity' in nextOv &&
                (v.sidebar === null || (isPlainObj(v.sidebar) && hasOwn(v.sidebar, 'opacity')))
              ) {
                nextOv.sidebarOpacity = isPlainObj(sbEntry) ? (sbEntry.opacity ?? null) : null;
              }
              if (
                !hasPatchSidebarBlur &&
                'sidebarBlur' in nextOv &&
                (v.sidebar === null || (isPlainObj(v.sidebar) && hasOwn(v.sidebar, 'blur')))
              ) {
                nextOv.sidebarBlur = isPlainObj(sbEntry) ? (sbEntry.blur ?? null) : null;
              }
            }
          }
        } else if (k === 'surfaceTints') {
          if (v === null) {
            nextOv.surfaceTints = null;
            // Hard invariant: SCENE_PRESETS (`surfaceTints: null`) resets only optical 9 keys, preserving non-optical keys in `nextOv.regions`.
            if (!hasPatchRegions && isPlainObj(nextOv.regions)) {
              const clearedRegions = { ...nextOv.regions };
              for (const [rid, rEntry] of Object.entries(clearedRegions)) {
                if (isPlainObj(rEntry)) {
                  clearedRegions[rid] = { ...rEntry, ...REGION_OPTICAL_RESET_VALUES };
                }
              }
              nextOv.regions = clearedRegions;
            }
            if (!hasPatchSidebarOp && 'sidebarOpacity' in nextOv) nextOv.sidebarOpacity = null;
            if (!hasPatchSidebarBlur && 'sidebarBlur' in nextOv) nextOv.sidebarBlur = null;
          } else if (isPlainObj(v)) {
            const prevTints = isPlainObj(nextOv.surfaceTints) ? nextOv.surfaceTints : {};
            const mergedTints = { ...prevTints };
            let mergedRegions = isPlainObj(nextOv.regions) ? { ...nextOv.regions } : null;
            for (const [comp, compVal] of Object.entries(v)) {
              if (compVal === null) {
                mergedTints[comp] = null;
                if (mergedRegions && isPlainObj(mergedRegions[comp])) {
                  mergedRegions[comp] = { ...mergedRegions[comp], ...REGION_OPTICAL_RESET_VALUES };
                }
              } else if (isPlainObj(compVal)) {
                const prevComp = isPlainObj(prevTints[comp]) ? prevTints[comp] : {};
                mergedTints[comp] = { ...prevComp, ...compVal };
                if (!mergedRegions) mergedRegions = {};
                const prevR = isPlainObj(mergedRegions[comp]) ? mergedRegions[comp] : {};
                mergedRegions[comp] = { ...prevR, ...compVal };
              }
            }
            nextOv.surfaceTints = mergedTints;
            if (mergedRegions && !hasPatchRegions) {
              nextOv.regions = mergedRegions;
            }
            if (hasOwn(v, 'sidebar')) {
              const sbEntry = mergedTints.sidebar;
              if (
                !hasPatchSidebarOp &&
                'sidebarOpacity' in nextOv &&
                (v.sidebar === null || (isPlainObj(v.sidebar) && hasOwn(v.sidebar, 'opacity')))
              ) {
                nextOv.sidebarOpacity = isPlainObj(sbEntry) ? (sbEntry.opacity ?? null) : null;
              }
              if (
                !hasPatchSidebarBlur &&
                'sidebarBlur' in nextOv &&
                (v.sidebar === null || (isPlainObj(v.sidebar) && hasOwn(v.sidebar, 'blur')))
              ) {
                nextOv.sidebarBlur = isPlainObj(sbEntry) ? (sbEntry.blur ?? null) : null;
              }
            }
          }
        } else {
          // Preserve explicit `null` (e.g. sidebarBlur: null / sidebarOpacity: null) — NEVER delete the key!
          nextOv[k] = v;
          if ((k === 'sidebarOpacity' || k === 'sidebarBlur') && !hasPatchSurfaceTints && !hasPatchRegionsSidebar) {
            const propKey = k === 'sidebarOpacity' ? 'opacity' : 'blur';
            if (isPlainObj(nextOv.surfaceTints) && hasOwn(nextOv.surfaceTints, 'sidebar')) {
              const prevSb = isPlainObj(nextOv.surfaceTints.sidebar) ? nextOv.surfaceTints.sidebar : {};
              nextOv.surfaceTints = {
                ...nextOv.surfaceTints,
                sidebar: { ...prevSb, [propKey]: v },
              };
            }
            if (isPlainObj(nextOv.regions) && hasOwn(nextOv.regions, 'sidebar')) {
              const prevRsb = isPlainObj(nextOv.regions.sidebar) ? nextOv.regions.sidebar : {};
              nextOv.regions = {
                ...nextOv.regions,
                sidebar: { ...prevRsb, [propKey]: v },
              };
            }
          }
        }
        touchedOv = true;
      } else {
        topPatch[k] = v;
      }
    }
    if (!touchedOv) return patch;
    topPatch.perWallpaperOverrides = {
      ...(cfg.perWallpaperOverrides || {}),
      [activeId]: nextOv,
    };
    return topPatch;
  };

  const applyAnyPreset = async (presetId, opts = {}) => {
    const id = String(presetId || '').trim();
    if (!id) throw Object.assign(new Error('Missing presetId'), { statusCode: 400 });
    const overrideStrategy = opts?.overrideStrategy === 'clear' ? 'clear' : 'sync';
    let applied = null;
    await withDeferredPush(
      async () => {
        if (typeof engine.applyPreset === 'function') {
          applied = await engine.applyPreset(id, { overrideStrategy });
          if (applied?.config?.skinEnabled === false) {
            await engine.updateConfig({ skinEnabled: true });
          }
        } else if (SCENE_PRESET_IDS.includes(id)) {
          await engine.updateConfig({ ...SCENE_PRESETS[id].patch, skinEnabled: true });
        } else {
          throw Object.assign(new Error(`Unknown preset: ${id}`), { statusCode: 404 });
        }
      },
      { ensureRevBump: true },
    );
    const state = await buildCanonicalState();
    evictStaleMediaProxies(state.activeItem?.id || state.config?.activeWallpaperId || '');
    void wakeAndPushToHost({ forceProbe: false });
    return {
      state,
      preset: applied?.preset || null,
      overrideSynced: Boolean(applied?.overrideSynced),
      wallpaperFallback: applied?.wallpaperFallback || null,
      missingWallpaperId: applied?.wallpaperFallback?.missingId || '',
    };
  };

  const rpcHandlers = {
    'intro.preview': async () => {
      const cur = await buildCanonicalState({ includeAutostart: false });
      if (!cur.introItem) {
        return { ok: false, error: 'No intro media configured' };
      }
      introPreviewNonce += 1;
      bumpStateRev();
      await pushToHost();
      return { ok: true, introPreviewNonce };
    },
    'state.get': () => buildCanonicalState(),
    'bootstrap.get': () => buildCanonicalState(),
    'library.list': async (params = {}) => normalizeLibrary(Boolean(params.refresh)),
    'config.set': async (params = {}) => {
      const rawPatch = params.patch && typeof params.patch === 'object' && !Array.isArray(params.patch) ? params.patch : params;
      const shouldDebounce = params?.flush !== true;
      const patch = await routeRpcConfigPatch(rawPatch);
      await withDeferredPush(() => engine.updateConfig(patch, { debounce: shouldDebounce }), { ensureRevBump: true });
      const state = await buildCanonicalState();
      void pushToHost();
      return state;
    },
    'prefs.set': async (params = {}) => {
      const rawPatch = params.patch && typeof params.patch === 'object' && !Array.isArray(params.patch) ? params.patch : params;
      const shouldDebounce = params?.flush !== true;
      const patch = await routeRpcConfigPatch(rawPatch);
      await withDeferredPush(() => engine.updateConfig(patch, { debounce: shouldDebounce }), { ensureRevBump: true });
      const state = await buildCanonicalState();
      void pushToHost();
      return state;
    },
    'config.reset': async (params = {}) => {
      await withDeferredPush(() => engine.resetConfig(params.scope || 'all'), { ensureRevBump: true });
      void pushToHost();
      return buildCanonicalState();
    },
    'prefs.reset': async (params = {}) => {
      await withDeferredPush(() => engine.resetConfig(params.scope || 'all'), { ensureRevBump: true });
      void pushToHost();
      return buildCanonicalState();
    },
    'wallpaper.apply': async (params = {}) => {
      const wid = String(params.wallpaperId || params.id || '');
      localSessionAwake = true;
      evictStaleMediaProxies(wid);
      await withDeferredPush(
        () => engine.applyWallpaper(wid, { ...(params.patch || {}), skinEnabled: true }),
        { ensureRevBump: true },
      );
      const state = await buildCanonicalState();
      void wakeAndPushToHost({ forceProbe: false });
      return state;
    },
    'playlist.step': async (params = {}) => {
      const dir = Number(params.direction) === -1 ? -1 : 1;
      await withDeferredPush(() => engine.stepPlaylist(dir, String(params.reason || 'rpc')), { ensureRevBump: true });
      const state = await buildCanonicalState();
      evictStaleMediaProxies(state.activeItem?.id || state.config?.activeWallpaperId || '');
      await pushToHost();
      return state;
    },
    'preset.apply': async (params = {}) => {
      localSessionAwake = true;
      const res = await applyAnyPreset(params.presetId || params.id || params.name, {
        overrideStrategy: params.overrideStrategy,
      });
      return {
        ...res.state,
        preset: res.preset,
        overrideSynced: res.overrideSynced,
        wallpaperFallback: res.wallpaperFallback,
        missingWallpaperId: res.missingWallpaperId,
      };
    },
    'accent.save': async (params = {}) => {
      const cfg = await engine.getConfig();
      const wid = String(params.wallpaperId || cfg.activeWallpaperId || '');
      const entry = {
        wallpaperId: wid,
        darkHex: String(params.darkHex || '#669DF6'),
        lightHex: String(params.lightHex || '#2563EB'),
        tintRgb: String(params.tintRgb || '102, 157, 246'),
      };
      const prev = cfg.extractedAccent;
      const prevCached = wid && cfg.accentCache ? cfg.accentCache[wid] : null;
      if (
        prev &&
        prev.wallpaperId === entry.wallpaperId &&
        prev.darkHex === entry.darkHex &&
        prev.lightHex === entry.lightHex &&
        prev.tintRgb === entry.tintRgb &&
        (!wid || prevCached)
      ) {
        return { ok: true, extractedAccent: entry, unchanged: true };
      }
      const updatePayload = wid
        ? { extractedAccent: entry, accentCache: { [wid]: entry } }
        : { extractedAccent: entry };
      await withDeferredPush(() => engine.updateConfig(updatePayload), { ensureRevBump: true });
      void pushToHost();
      return { ok: true, extractedAccent: entry };
    },
    'skin.restore': async () => {
      evictStaleMediaProxies('');
      await withDeferredPush(() => engine.updateConfig({ skinEnabled: false }), { ensureRevBump: true });
      void pushToHost();
      return buildCanonicalState();
    },
    'skin.panicRestore': async () => {
      localSessionAwake = false;
      evictStaleMediaProxies('');
      await withDeferredPush(async () => {
        await engine.updateConfig({ skinEnabled: false });
        await engine.store?.flush?.();
      }, { ensureRevBump: true });
      bumpStateRev();
      await pushToHost();
      const state = await buildCanonicalState();
      return { ok: true, skinEnabled: false, stateRev: state.stateRev, state };
    },
    'skin.wake': async (params = {}) => {
      localSessionAwake = true;
      await withDeferredPush(() => engine.updateConfig({ skinEnabled: true }), { ensureRevBump: true });
      bumpStateRev();
      if (cdpBridge) {
        await cdpBridge.wake({ forceProbe: params?.forceProbe !== false });
        void broadcastStudioState();
      } else {
        await pushToHost();
      }
      const state = await buildCanonicalState();
      return { ok: true, sessionAwake: true, stateRev: state.stateRev, state };
    },
    'skin.toggle': async (params = {}) => {
      const curSt = await buildCanonicalState();
      const nextEnabled = typeof params?.enabled === 'boolean' ? params.enabled : !curSt.skinEnabled;
      if (nextEnabled) {
        localSessionAwake = true;
        await withDeferredPush(
          async () => {
            if (canaryController.getStatus().state === 'tripped') {
              if (cdpBridge) await cdpBridge.resetCanary();
              else canaryController.reset();
            }
            await engine.updateConfig({ skinEnabled: true });
          },
          { ensureRevBump: true },
        );
        if (cdpBridge) {
          await cdpBridge.wake({ forceProbe: false });
          void broadcastStudioState();
        } else {
          await pushToHost();
        }
      } else {
        evictStaleMediaProxies('');
        await withDeferredPush(() => engine.updateConfig({ skinEnabled: false }), { ensureRevBump: true });
        await pushToHost();
      }
      const state = await buildCanonicalState();
      return { ok: true, skinEnabled: nextEnabled, stateRev: state.stateRev, state };
    },
    'canary.get': async () => ({ ok: true, canary: cdpBridge ? cdpBridge.getCanary() : canaryController.getStatus() }),
    'canary.healthy': async (params = {}) => {
      const next = cdpBridge
        ? cdpBridge.markCanaryHealthy(String(params.targetId || ''))
        : canaryController.markHealthy(String(params.targetId || ''));
      return { ok: true, canary: next };
    },
    'canary.rollback': async (params = {}) => {
      localSessionAwake = false;
      const reason = String(params.reason || 'root_watchdog_rollback');
      const targetId = String(params.targetId || '');
      const next = cdpBridge
        ? await cdpBridge.rollbackCanary(reason, targetId)
        : await canaryController.rollback(reason, targetId);
      bumpStateRev();
      const state = await buildCanonicalState();
      return { ok: true, canary: next, stateRev: state.stateRev, state };
    },
    'canary.reset': async () => {
      localSessionAwake = true;
      await withDeferredPush(() => engine.updateConfig({ skinEnabled: true }), { ensureRevBump: true });
      bumpStateRev();
      const next = cdpBridge ? await cdpBridge.resetCanary() : canaryController.reset();
      await pushToHost();
      const state = await buildCanonicalState();
      return { ok: true, canary: next, stateRev: state.stateRev, state };
    },
    'autostart.get': async (params = {}) => {
      const cfg = await engine.getConfig();
      return getAutostartStatus({ force: Boolean(params.refresh), port: cfg.debugPort || DEFAULT_DEBUG_PORT });
    },
    'autostart.set': async (params = {}) => {
      const enabled = params.enabled !== false;
      const cfg = await engine.getConfig();
      const port = Number(params.port || cfg.debugPort || DEFAULT_DEBUG_PORT);
      const res = enabled
        ? await enableNormalShortcutAutoLoad({ port, searchDirs: defaultSearchDirs, dataDir })
        : await disableNormalShortcutAutoLoad({ searchDirs: defaultSearchDirs, dataDir });
      cachedAutostart = res;
      cachedAutostartAt = Date.now();
      bumpStateRev();
      const state = await buildCanonicalState();
      return { ok: res.ok, autostart: res, stateRev: state.stateRev, state };
    },
    'inspector.picked': async (params = {}) => {
      const regionId = typeof params?.regionId === 'string' ? params.regionId.trim() : '';
      if (!regionId || !getValidRegionIdSet().has(regionId)) {
        throw Object.assign(new Error(`Invalid regionId: ${regionId || '(empty)'}`), {
          statusCode: 400,
          code: 'ERR_INVALID_REGION',
        });
      }
      const prevSessionId = clearInspectorSession({ lastPickedRegion: regionId, lastCancelledReason: '' });
      const activeBridge = options.inspectorController || cdpBridge;
      if (activeBridge?.cancelInspectorPick) {
        void activeBridge.cancelInspectorPick({ reason: 'picked' }).catch(() => {});
      }
      const eventPayload = {
        regionId,
        source: 'host-picker',
        sessionId: prevSessionId || (typeof params?.sessionId === 'string' ? params.sessionId.slice(0, 64) : ''),
        selector: typeof params?.selector === 'string' ? params.selector.slice(0, 160) : '',
        matchedBy: typeof params?.matchedBy === 'string' ? params.matchedBy.slice(0, 160) : '',
        ts: Date.now(),
      };
      broadcastStudioEvent('inspector-picked', eventPayload);
      broadcastStudioEvent('inspector-status', getInspectorStatus());
      return { ok: true, regionId, inspectorStatus: getInspectorStatus() };
    },
    'inspector.cancelled': async (params = {}) => {
      const allowedReasons = new Set([
        'escape',
        'contextmenu',
        'timeout',
        'studio-cancel',
        'teardown',
        'restarted',
        'no_match',
        'removed',
        'error',
        'unknown',
      ]);
      const rawReason = typeof params?.reason === 'string' ? params.reason.trim() : 'unknown';
      const reason = allowedReasons.has(rawReason) ? rawReason : 'unknown';
      const prevSessionId = clearInspectorSession({ lastCancelledReason: reason });
      const payload = {
        reason,
        sessionId: prevSessionId || (typeof params?.sessionId === 'string' ? params.sessionId.slice(0, 64) : ''),
        ts: Date.now(),
      };
      broadcastStudioEvent('inspector-cancelled', payload);
      broadcastStudioEvent('inspector-status', getInspectorStatus());
      return { ok: true, cancelled: true, reason, inspectorStatus: getInspectorStatus() };
    },
    'usageMonitor.sidecarDetected': async () => {
      if (typeof cdpBridge?.syncUsageMonitorSidecar === 'function') {
        void Promise.resolve()
          .then(() => cdpBridge.syncUsageMonitorSidecar({ discover: true }))
          .catch(() => {});
      }
      return { ok: true };
    },
    'studio.open': async () => ({ ok: true, uri: SIDECAR_URI }),
  };

  if (options.startCdp !== false && process.env.AGY_PRISM_DISABLE_CDP !== '1') {
    cdpBridge = createPassiveCdpBridge({
      getEngineState: () => buildCanonicalState({ includeAutostart: false }),
      getStateRev: () => stateRev,
      hostScripts: hostModule,
      rpcHandlers,
      getHostOrigin: () => boundOrigin,
      getPluginOrigin,
      capToken: hostCapToken,
      dataDir,
      pluginRoot: resolvedPluginRoot,
      canaryController,
      stateEpoch,
      cdpPort: options.cdpPort || 0,
      pollMs: options.cdpPollMs ?? 3000,
      configPath: options.hostConfigPath || '',
      profileDir: options.profileDir || '',
      isAuthoritativeOwner,
      onOwnershipLost: (reasonOrInfo) => {
        if (typeof reasonOrInfo === 'string') {
          if (closed || shutdownInFlight) return false;
          shutdownInFlight = true;
          const safetyExit = exitOnShutdown ? setTimeout(() => process.exit(0), 1500) : null;
          safetyExit?.unref?.();
          void close({ preserveHostDom: true })
            .catch(() => {})
            .finally(() => {
              if (safetyExit) clearTimeout(safetyExit);
              try {
                options.onSuperseded?.(reasonOrInfo);
              } catch {
                /* ignore */
              }
              if (exitOnShutdown) process.exit(0);
            });
          return true;
        }
        return checkOwnershipAndYield();
      },
      log: options.log || (() => {}),
    });
  }

  if (engine.events && typeof engine.events.on === 'function') {
    engine.events.on('change', () => {
      bumpStateRev();
    });
    engine.events.on('presets', () => {
      if (deferredPushDepth === 0) {
        void broadcastStudioState();
        if (cdpBridge) void cdpBridge.broadcastState({ sseOnly: true }).catch(() => {});
      }
    });
    for (const evName of ['skin', 'state', 'wallpaper', 'rotation']) {
      engine.events.on(evName, () => {
        if (evName === 'state') bumpStateRev();
        if (deferredPushDepth === 0) void pushToHost();
      });
    }
  }

  const validateToken = (req, urlObj, { headerOnly = false } = {}) => {
    const headerTok = typeof req.headers['x-sidecar-token'] === 'string' ? req.headers['x-sidecar-token'].trim() : '';
    if (safeCompareTokens(headerTok, effectiveAuthToken)) return true;
    if (headerOnly) return false;
    const queryTok = (urlObj.searchParams.get('token') || '').trim();
    return safeCompareTokens(queryTok, effectiveAuthToken);
  };

  const verifyHostCapToken = (candidate) => {
    const a = Buffer.from(String(candidate || ''), 'utf8');
    const b = Buffer.from(hostCapToken, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };

  let close = async () => {};
  const hostScriptBufCache = new Map(); // kind -> { rawStr, rawBuf, buf, etag }
  const getCachedHostScriptEntry = (kind, rawStr) => {
    const str = String(rawStr || '');
    const prev = hostScriptBufCache.get(kind);
    if (prev && prev.rawStr === str) return prev;
    const rawBuf = Buffer.from(str, 'utf8');
    const buf = Buffer.from(`${str}\n`, 'utf8');
    const etag = `"${createHash('sha1').update(rawBuf).digest('hex').slice(0, 16)}"`;
    const next = { rawStr: str, rawBuf, buf, etag };
    hostScriptBufCache.set(kind, next);
    return next;
  };
  let cachedStageAsset = null;
  let cachedStaticCssAsset = null;
  const invalidateStaticStudioCaches = () => {
    cachedIndexHtml = null;
    cachedIndexTemplate = null;
    cachedIndexEtagPrefix = '';
    cachedIndexMtimeMs = -1;
    cachedIndexSize = -1;
    cachedStageAsset = null;
    cachedStaticCssAsset = null;
    cachedStudioSseFrame = null;
    hostScriptBufCache.clear();
  };
  const triggerManagedSelfRestart = (applyResult) => {
    if (typeof options.onSelfRestart === 'function') {
      try {
        options.onSelfRestart(applyResult);
      } catch {
        /* ignore test hook error */
      }
      return;
    }
    if (!isManagedSidecar(updaterEnv, options.managedSidecar)) return;
    close({ preserveHostDom: true })
      .catch(() => {})
      .finally(() => {
        setTimeout(() => process.exit(1), 250);
      });
  };

  const handleRequest = async (req, res) => {
    // Global loopback Host DNS-rebinding guard (before OPTIONS, GET /, /preload.js, /host/*, /api/*)
    const rawHostHeader = Array.isArray(req.headers.host)
      ? req.headers.host.join(',').trim()
      : typeof req.headers.host === 'string'
        ? req.headers.host.trim()
        : '';
    const isInMemoryReq = !req.socket || typeof req.socket.setNoDelay !== 'function';
    const remoteAddr = String(req.socket?.remoteAddress || '');
    const isLoopbackRemote = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
    if (rawHostHeader) {
      if (!isAllowedLoopbackHost(rawHostHeader)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_DNS_REBINDING', error: 'Forbidden: non-loopback Host header' });
        return;
      }
    } else if (!isInMemoryReq && !isLoopbackRemote) {
      sendStrictJson(res, 403, { ok: false, code: 'ERR_DNS_REBINDING', error: 'Forbidden: missing Host header' });
      return;
    }

    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const reqOrigin = typeof req.headers.origin === 'string' && req.headers.origin ? req.headers.origin : '*';

    // Strict preflight interception for /api/update/*, /api/healthz, /api/studio/popout, /api/inspector/* & /api/shutdown BEFORE global wildcard/PNA OPTIONS
    const isStrictRoute =
      pathname === '/api/healthz' ||
      pathname === '/api/update' ||
      pathname.startsWith('/api/update/') ||
      pathname === '/api/studio/popout' ||
      pathname === '/api/inspector/pick' ||
      pathname === '/api/inspector/cancel' ||
      pathname === '/api/shutdown';
    if (req.method === 'OPTIONS' && isStrictRoute) {
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (!isAllowedStrictOrigin(rawOrigin)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_CSRF_ORIGIN', error: 'Forbidden: disallowed Origin' });
        return;
      }
      const preflightHeaders = {
        'Access-Control-Allow-Methods':
          pathname === '/api/update/apply' ||
          pathname === '/api/studio/popout' ||
          pathname === '/api/inspector/pick' ||
          pathname === '/api/inspector/cancel' ||
          pathname === '/api/shutdown'
            ? 'POST, OPTIONS'
            : 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        Vary: 'Origin',
      };
      if (rawOrigin) {
        preflightHeaders['Access-Control-Allow-Origin'] = rawOrigin;
      }
      res.writeHead(204, preflightHeaders);
      res.end();
      return;
    }

    if (req.method === 'OPTIONS' && pathname.startsWith('/media-proxy/')) {
      const isFrameCacheOpt = /^\/media-proxy\/scene-frame-cache(?:\/|$)/.test(pathname);
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': isFrameCacheOpt ? 'PUT, DELETE, OPTIONS' : 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range, If-Range, If-None-Match, If-Modified-Since, Content-Type, X-Prism-Token',
        'Access-Control-Expose-Headers':
          'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, Cache-Control, X-Prism-Mse-Mime, X-Prism-Animated-Preview, X-WE-GPU, X-WE-GPU-W, X-WE-GPU-H, X-WE-GPU-AR',
        'Access-Control-Allow-Private-Network': 'true',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': reqOrigin,
        Vary: 'Origin',
        'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, X-Sidecar-Token, X-Prism-Token, Cache-Control, Range, If-Range, If-None-Match, If-Modified-Since',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, X-Prism-Mse-Mime, X-Prism-Animated-Preview',
        'Access-Control-Allow-Private-Network': 'true',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      res.end();
      return;
    }

    // ---- Capability-Fenced Direct Host Bridge Routes (`/host/<256bitCapToken>/*`) ----
    const hostMatch = /^\/host\/([a-zA-Z0-9_-]{16,128})\/(stage\.js|panel\.js|inspector\.js|static\.css|rpc|events)$/.exec(pathname);
    if (hostMatch) {
      const [, reqCap, asset] = hostMatch;
      const hostHeaders = {
        'Access-Control-Allow-Origin': reqOrigin,
        Vary: 'Origin',
        'Access-Control-Allow-Private-Network': 'true',
        'Cross-Origin-Resource-Policy': 'cross-origin',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      };
      if (!verifyHostCapToken(reqCap)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: invalid host capability token' }, hostHeaders);
        return;
      }

      if (req.method === 'GET' && asset === 'stage.js') {
        const st = await buildCanonicalState();
        const pluginOrigin = getPluginOrigin();
        const scriptEntry = getCachedHostScriptEntry('skin', hostModule.getHostSkinScript());
        const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
        const introItemKey = st.introItem
          ? `${st.introItem.id || ''}|${st.introItem.mediaUrl || ''}|${st.introItem.title || ''}`
          : '';
        const introNonceVal = Number(st.introPreviewNonce || 0);
        if (
          st.stateRev > 0 &&
          cachedStageAsset &&
          cachedStageAsset.stateRev === st.stateRev &&
          cachedStageAsset.skinEnabled === st.skinEnabled &&
          cachedStageAsset.pluginOrigin === pluginOrigin &&
          cachedStageAsset.mediaOrigin === st.mediaOrigin &&
          cachedStageAsset.configRef === st.config &&
          cachedStageAsset.itemRef === st.activeItem &&
          cachedStageAsset.introItemKey === introItemKey &&
          cachedStageAsset.introPreviewNonce === introNonceVal &&
          cachedStageAsset.scriptEtag === scriptEntry.etag
        ) {
          if (ifNoneMatch === cachedStageAsset.etag) {
            res.writeHead(304, { ...hostHeaders, ETag: cachedStageAsset.etag });
            res.end();
            return;
          }
          res.writeHead(200, {
            ...hostHeaders,
            'Content-Type': 'text/javascript; charset=utf-8',
            'Content-Length': String(cachedStageAsset.contentLength),
            ETag: cachedStageAsset.etag,
          });
          res.write(cachedStageAsset.headBuf);
          res.end(scriptEntry.buf);
          return;
        }
        const skinPayload = hostModule.buildClientSkinPayload(st.config, st.activeItem, st.mediaOrigin, {
          skinEnabled: st.skinEnabled,
          slides: st.activeItem?.slides,
          introItem: st.introItem || null,
          introPreviewNonce: introNonceVal,
          pluginOrigin,
          stateRev: st.stateRev,
          stateEpoch,
        });
        if (st.stateRev > 0 && skinPayload && typeof skinPayload === 'object' && !Number.isInteger(skinPayload.stateRev)) {
          skinPayload.stateRev = st.stateRev;
        }
        const headBuf = Buffer.from(`window.__AGY_PRISM_BOOT_PAYLOAD__ = ${JSON.stringify(skinPayload)};\n`, 'utf8');
        const headHash = createHash('sha1').update(headBuf).digest('hex').slice(0, 12);
        const etag = `"stage-${headHash}-${scriptEntry.etag.slice(1, -1)}"`;
        const contentLength = headBuf.length + scriptEntry.buf.length;
        if (st.stateRev > 0) {
          cachedStageAsset = {
            stateRev: st.stateRev,
            skinEnabled: st.skinEnabled,
            pluginOrigin,
            mediaOrigin: st.mediaOrigin,
            configRef: st.config,
            itemRef: st.activeItem,
            introItemKey,
            introPreviewNonce: introNonceVal,
            scriptEtag: scriptEntry.etag,
            headBuf,
            etag,
            contentLength,
          };
        }
        if (ifNoneMatch === etag) {
          res.writeHead(304, { ...hostHeaders, ETag: etag });
          res.end();
          return;
        }
        res.writeHead(200, {
          ...hostHeaders,
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Length': String(contentLength),
          ETag: etag,
        });
        res.write(headBuf);
        res.end(scriptEntry.buf);
        return;
      }

      if (req.method === 'GET' && asset === 'panel.js') {
        const st = await buildCanonicalState();
        const lib = await normalizeLibrary(false);
        const bootObj = { ...st, items: lib.items, connected: true };
        const openNow = urlObj.searchParams.get('open') === '1';
        const suffix = openNow
          ? '\nif (window.__agyPrismPanel && typeof window.__agyPrismPanel.open === "function") { window.__agyPrismPanel.open(); }\n'
          : '\n';
        const headBuf = Buffer.from(`window.__AGY_PRISM_PANEL_BOOT__ = ${JSON.stringify(bootObj)};\n`, 'utf8');
        const panelEntry = getCachedHostScriptEntry('panel', hostModule.getHostPanelScript());
        const suffixBuf = Buffer.from(suffix, 'utf8');
        res.writeHead(200, {
          ...hostHeaders,
          'Content-Type': 'text/javascript; charset=utf-8',
          'Content-Length': String(headBuf.length + panelEntry.rawBuf.length + suffixBuf.length),
        });
        res.write(headBuf);
        res.write(panelEntry.rawBuf);
        res.end(suffixBuf);
        return;
      }

      if (req.method === 'GET' && asset === 'inspector.js') {
        const getInspectorScript = hostModule.getHostInspectorScript;
        if (typeof getInspectorScript !== 'function') {
          sendJson(
            res,
            503,
            { ok: false, code: 'ERR_INSPECTOR_UNAVAILABLE', error: 'Host inspector script is unavailable' },
            hostHeaders,
          );
          return;
        }
        const st = await buildCanonicalState({ includeAutostart: false });
        const rawLang = (urlObj.searchParams.get('lang') || st.config?.language || 'auto').trim().slice(0, 32) || 'auto';
        const rawSessionId = (urlObj.searchParams.get('sessionId') || inspectorState.sessionId || '').trim().slice(0, 64);
        const boot = {
          hostOrigin: boundOrigin || '',
          capToken: hostCapToken,
          rpcUrl: `${boundOrigin || ''}/host/${hostCapToken}/rpc`,
          lang: rawLang,
          locale: rawLang,
          sessionId: rawSessionId,
          startupMode: st.config?.startupMode || 'gentle-auto',
          skinEnabled: st.skinEnabled !== false,
          timeoutMs: inspectorState.timeoutMs || 45000,
        };
        const inspectorEntry = getCachedHostScriptEntry('inspector', getInspectorScript());
        const headBuf = Buffer.from(`window.__AGY_PRISM_INSPECTOR_BOOT__ = ${safeJsonLiteral(boot)};\n`, 'utf8');
        const headHash = createHash('sha1').update(headBuf).digest('hex').slice(0, 12);
        const etag = `"ins-${headHash}-${inspectorEntry.etag.slice(1, -1)}"`;
        if (String(req.headers['if-none-match'] || '').trim() === etag) {
          res.writeHead(304, { ...hostHeaders, ETag: etag });
          res.end();
          return;
        }
        res.writeHead(200, {
          ...hostHeaders,
          'Content-Type': 'application/javascript; charset=utf-8',
          'Content-Length': String(headBuf.length + inspectorEntry.buf.length),
          ETag: etag,
        });
        res.write(headBuf);
        res.end(inspectorEntry.buf);
        return;
      }

      if (req.method === 'GET' && asset === 'static.css') {
        const st = await buildCanonicalState();
        const pluginOrigin = getPluginOrigin();
        const ifNoneMatch = String(req.headers['if-none-match'] || '').trim();
        if (
          st.stateRev > 0 &&
          cachedStaticCssAsset &&
          cachedStaticCssAsset.stateRev === st.stateRev &&
          cachedStaticCssAsset.skinEnabled === st.skinEnabled &&
          cachedStaticCssAsset.pluginOrigin === pluginOrigin &&
          cachedStaticCssAsset.mediaOrigin === st.mediaOrigin &&
          cachedStaticCssAsset.configRef === st.config &&
          cachedStaticCssAsset.itemRef === st.activeItem
        ) {
          if (ifNoneMatch === cachedStaticCssAsset.etag) {
            res.writeHead(304, { ...hostHeaders, ETag: cachedStaticCssAsset.etag });
            res.end();
            return;
          }
          res.writeHead(200, {
            ...hostHeaders,
            'Content-Type': 'text/css; charset=utf-8',
            'Content-Length': String(cachedStaticCssAsset.cssBuf.length),
            ETag: cachedStaticCssAsset.etag,
          });
          res.end(cachedStaticCssAsset.cssBuf);
          return;
        }
        const skinPayload = hostModule.buildClientSkinPayload(st.config, st.activeItem, st.mediaOrigin, {
          skinEnabled: st.skinEnabled,
          slides: st.activeItem?.slides,
          introItem: st.introItem || null,
          introPreviewNonce: st.introPreviewNonce || 0,
          pluginOrigin,
          stateRev: st.stateRev,
          stateEpoch,
        });
        const css =
          typeof hostModule.buildStaticCssSheet === 'function'
            ? hostModule.buildStaticCssSheet(skinPayload)
            : buildFallbackStaticCss(skinPayload);
        const cssBuf = Buffer.from(css, 'utf8');
        const etag = `"css-${createHash('sha1').update(cssBuf).digest('hex').slice(0, 16)}"`;
        if (st.stateRev > 0) {
          cachedStaticCssAsset = {
            stateRev: st.stateRev,
            skinEnabled: st.skinEnabled,
            pluginOrigin,
            mediaOrigin: st.mediaOrigin,
            configRef: st.config,
            itemRef: st.activeItem,
            cssBuf,
            etag,
          };
        }
        if (ifNoneMatch === etag) {
          res.writeHead(304, { ...hostHeaders, ETag: etag });
          res.end();
          return;
        }
        res.writeHead(200, {
          ...hostHeaders,
          'Content-Type': 'text/css; charset=utf-8',
          'Content-Length': String(cssBuf.length),
          ETag: etag,
        });
        res.end(cssBuf);
        return;
      }

      if (req.method === 'POST' && asset === 'rpc') {
        const parsed = await readJsonBody(req);
        const id = parsed?.id ?? null;
        const method = String(parsed?.method || '');
        const params = parsed?.params && typeof parsed.params === 'object' ? parsed.params : {};
        const handler = rpcHandlers[method];
        if (typeof handler !== 'function') {
          sendJson(res, 200, { id, ok: false, error: `Unknown RPC method: ${method}` }, hostHeaders);
          return;
        }
        try {
          const result = await handler(params);
          sendJson(res, 200, { id, ok: true, result: result === undefined ? null : result }, hostHeaders);
        } catch (err) {
          const errStatus = err?.statusCode === 400 ? 400 : 200;
          sendJson(
            res,
            errStatus,
            { id, ok: false, ...(err?.code ? { code: err.code } : {}), error: err?.message || String(err) },
            hostHeaders,
          );
        }
        return;
      }

      if (req.method === 'GET' && asset === 'events') {
        const isInMemory = typeof req.socket?.setNoDelay !== 'function';
        if (!isInMemory) {
          req.socket?.setTimeout?.(0);
        }
        res.writeHead(200, {
          ...hostHeaders,
          'Content-Type': 'text/event-stream; charset=utf-8',
          Connection: isInMemory ? 'close' : 'keep-alive',
        });
        if (cdpBridge) {
          await cdpBridge.registerSseClient(req, res, isInMemory);
        } else {
          const env = await buildFallbackHostStateEnvelope();
          const initialFrame = `retry: 2500\ndata: ${JSON.stringify(env)}\n\n`;
          if (isInMemory) {
            res.write(initialFrame);
            res.end();
          } else {
            while (fallbackHostSseClients.size >= 8) {
              const oldest = fallbackHostSseClients.values().next().value;
              if (!oldest) break;
              fallbackHostSseClients.delete(oldest);
              try { oldest.end(); } catch { /* ignore */ }
            }
            fallbackHostSseClients.add(res);
            res.write(initialFrame);
            let ka = null;
            let cleaned = false;
            const cleanup = () => {
              if (cleaned) return;
              cleaned = true;
              if (ka) {
                clearInterval(ka);
                fallbackHostSseKeepalives.delete(ka);
                ka = null;
              }
              fallbackHostSseClients.delete(res);
            };
            ka = setInterval(() => {
              if (res.writableEnded || res.destroyed) {
                cleanup();
                return;
              }
              try {
                res.write(': keepalive\n\n');
              } catch {
                cleanup();
              }
            }, 15_000);
            ka.unref?.();
            fallbackHostSseKeepalives.add(ka);
            req.on('close', cleanup);
            res.on('close', cleanup);
            res.on('error', cleanup);
          }
        }
        return;
      }
    }

    // ---- Shared Proxy Cors + Media-Server Forwarder (`/media-proxy/*` and `/api/local-assets*`) ----
    const proxyCors = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'Range, If-Range, If-None-Match, If-Modified-Since, Content-Type',
      'Access-Control-Expose-Headers':
        'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, Cache-Control, X-Prism-Mse-Mime, X-Prism-Animated-Preview, X-WE-GPU, X-WE-GPU-W, X-WE-GPU-H, X-WE-GPU-AR',
      'Access-Control-Allow-Private-Network': 'true',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    };
    const proxyCorsCache = {
      ...proxyCors,
      'Access-Control-Allow-Methods': 'PUT, DELETE, OPTIONS',
    };

    const readCappedProxyBody = (request, maxBytes) =>
      new Promise((resolveBody, rejectBody) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const onData = (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            settled = true;
            request.off?.('data', onData);
            request.off?.('end', onEnd);
            request.off?.('error', onErr);
            request.off?.('aborted', onAborted);
            request.resume?.();
            const err = new Error(`Payload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`);
            err.statusCode = 413;
            rejectBody(err);
            return;
          }
          chunks.push(buf);
        };
        const onEnd = () => {
          if (settled) return;
          settled = true;
          resolveBody(Buffer.concat(chunks));
        };
        const onErr = (err) => {
          if (settled) return;
          settled = true;
          rejectBody(err);
        };
        const onAborted = () => {
          if (settled) return;
          settled = true;
          const err = new Error('Request aborted');
          err.statusCode = 499;
          rejectBody(err);
        };
        request.on('data', onData);
        request.on('end', onEnd);
        request.on('error', onErr);
        request.on('aborted', onAborted);
      });

    const forwardToMediaServer = async ({
      upstreamPath,
      fwdHeaders = {},
      isStreamingProxy = false,
      isStageProxy = false,
      subRoute = '',
      proxyToken = '',
      reqBody = null,
      responseCors = proxyCors,
    }) => {
      const passthroughKeys = [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'cache-control',
        'etag',
        'last-modified',
        'x-prism-mse-mime',
        'x-prism-animated-preview',
        'x-we-gpu',
        'x-we-gpu-w',
        'x-we-gpu-h',
        'x-we-gpu-ar',
      ];
      const isStreamingRoute = MEDIA_PROXY_STREAM_ROUTES.has(subRoute);

      const isInMemory = typeof req.socket?.setNoDelay !== 'function';
      if (isInMemory && typeof engine.mediaServer?.inject === 'function') {
        const up = await engine.mediaServer.inject({
          method: req.method,
          url: upstreamPath,
          headers: fwdHeaders,
          ...(reqBody && reqBody.length > 0 ? { body: reqBody } : {}),
        });
        const outHeaders = { ...responseCors };
        for (const hk of passthroughKeys) {
          if (up.headers && up.headers[hk] !== undefined) {
            outHeaders[hk] = up.headers[hk];
          }
        }
        if (isStreamingRoute || subRoute === 'scene-payload-progress') {
          outHeaders['cache-control'] = 'no-store';
        }
        const upStatus = up.status || up.statusCode || 200;
        res.writeHead(upStatus, outHeaders);
        if (req.method === 'HEAD' || upStatus === 204 || upStatus === 304) res.end();
        else res.end(up.body);
        return;
      }

      const mediaOrigin = typeof engine.getMediaOrigin === 'function'
        ? String(engine.getMediaOrigin() || '').replace(/\/+$/, '')
        : '';
      if (!mediaOrigin) {
        sendJson(res, 503, { ok: false, error: 'Media server unavailable' }, responseCors);
        return;
      }
      if (isStreamingProxy) {
        while (activeMediaProxies.size >= MAX_CONCURRENT_STREAM_PROXIES) {
          const oldest = activeMediaProxies.values().next().value;
          if (!oldest) break;
          oldest.abort('concurrency-cap');
        }
      }
      const hasPreReadBody = reqBody !== null;
      const isClientGone = () =>
        Boolean(
          (hasPreReadBody ? (req.destroyed && !req.complete) : req.destroyed)
          || res.writableEnded
          || res.destroyed
          || res.socket?.destroyed,
        );
      if (isClientGone()) return;
      const targetUrl = new URL(`${mediaOrigin}${upstreamPath}`);
      await new Promise((resolveProxy) => {
        let settled = false;
        let activeUpRes = null;
        let upReq = null;
        let proxyHandle = null;
        let backpressuredSince = 0;
        let stallTimer = null;
        let onResDrain = null;
        let onPipeDrain = null;
        const clearStallTimer = () => {
          if (stallTimer) {
            clearInterval(stallTimer);
            stallTimer = null;
          }
        };
        const cleanupHandle = () => {
          clearStallTimer();
          if (onResDrain && typeof res.off === 'function') {
            try { res.off('drain', onResDrain); } catch { /* ignore */ }
            onResDrain = null;
          }
          if (onPipeDrain && typeof res.off === 'function') {
            try { res.off('drain', onPipeDrain); } catch { /* ignore */ }
            onPipeDrain = null;
          }
          if (proxyHandle) {
            activeMediaProxies.delete(proxyHandle);
            activeStageProxies.delete(proxyHandle);
            proxyHandle = null;
            stopMediaProxySweepIfIdle();
          }
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          cleanupHandle();
          resolveProxy();
        };
        const abortUpstream = (forceDestroyRes = false) => {
          cleanupHandle();
          try { if (activeUpRes && typeof activeUpRes.unpipe === 'function') activeUpRes.unpipe(res); } catch { /* ignore */ }
          if (activeUpRes) {
            try { activeUpRes.destroy(); } catch { /* ignore */ }
          }
          try { upReq?.destroy(); } catch { /* ignore */ }
          if (forceDestroyRes && !res.writableEnded && !res.destroyed) {
            const sock = res.socket || req.socket;
            if (sock && typeof sock.resetAndDestroy === 'function') {
              try { sock.resetAndDestroy(); } catch { /* ignore */ }
            } else {
              try { res.destroy(); } catch { /* ignore */ }
            }
          }
          finish();
        };
        if (isStreamingProxy || isStageProxy) {
          proxyHandle = {
            subRoute,
            token: proxyToken,
            startedAt: Date.now(),
            lastActivityAt: Date.now(),
            abort: () => abortUpstream(true),
          };
          if (isStageProxy) activeStageProxies.add(proxyHandle);
          if (isStreamingProxy) {
            activeMediaProxies.add(proxyHandle);
            ensureMediaProxySweep();
          }
        }
        upReq = httpRequest(
          {
            protocol: targetUrl.protocol,
            hostname: targetUrl.hostname,
            port: targetUrl.port,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: req.method,
            headers: fwdHeaders,
            agent: mediaProxyAgent,
          },
          (upRes) => {
            activeUpRes = upRes;
            if (settled || isClientGone()) {
              try { upRes.destroy(); } catch { /* ignore */ }
              finish();
              return;
            }
            const outHeaders = { ...responseCors };
            for (const hk of passthroughKeys) {
              if (upRes.headers[hk] !== undefined) {
                outHeaders[hk] = upRes.headers[hk];
              }
            }
            if (isStreamingRoute) {
              outHeaders['cache-control'] = 'no-store';
              if (req.method !== 'HEAD') {
                outHeaders.Connection = 'close';
              }
            } else if (subRoute === 'scene-payload-progress') {
              outHeaders['cache-control'] = 'no-store';
            }
            const upStatus = upRes.statusCode || 200;
            if ((upStatus === 204 || upStatus === 304) && req.method !== 'HEAD') {
              delete outHeaders['content-length'];
            }
            res.writeHead(upStatus, outHeaders);
            if (req.method === 'HEAD' || upStatus === 204 || upStatus === 304) {
              upRes.resume();
              res.end();
              finish();
              return;
            }
            upRes.once('aborted', () => abortUpstream(true));
            upRes.once('error', () => {
              if (!res.writableEnded && !res.destroyed) {
                try { res.end(); } catch { /* ignore */ }
              }
              finish();
            });
            res.once('finish', finish);
            if (isStreamingRoute) {
              const pollMs = Math.min(3000, Math.max(50, Math.floor(STREAM_BACKPRESSURE_STALL_MS / 3)));
              const ensureStallTimer = () => {
                if (stallTimer || settled) return;
                stallTimer = setInterval(() => {
                  if (settled || backpressuredSince === 0) {
                    clearStallTimer();
                    return;
                  }
                  if (Date.now() - backpressuredSince >= STREAM_BACKPRESSURE_STALL_MS) {
                    abortUpstream(true);
                  }
                }, pollMs);
                stallTimer.unref?.();
              };
              onResDrain = () => {
                backpressuredSince = 0;
                clearStallTimer();
                if (proxyHandle) proxyHandle.lastActivityAt = Date.now();
                if (!settled && activeUpRes && !activeUpRes.destroyed) {
                  activeUpRes.resume();
                }
              };
              res.on('drain', onResDrain);
              upRes.on('data', (chunk) => {
                if (settled || res.writableEnded) return;
                if (proxyHandle) proxyHandle.lastActivityAt = Date.now();
                if (!res.write(chunk)) {
                  if (!backpressuredSince) backpressuredSince = Date.now();
                  upRes.pause();
                  ensureStallTimer();
                }
              });
              upRes.once('end', () => {
                backpressuredSince = 0;
                clearStallTimer();
                if (!res.writableEnded && !res.destroyed) {
                  try { res.end(); } catch { /* ignore */ }
                }
                finish();
              });
              upRes.once('close', () => {
                if (!settled && upRes.complete === false) {
                  abortUpstream(true);
                }
              });
            } else {
              if (proxyHandle) {
                upRes.on('data', () => {
                  proxyHandle.lastActivityAt = Date.now();
                });
                onPipeDrain = () => {
                  proxyHandle.lastActivityAt = Date.now();
                };
                res.on('drain', onPipeDrain);
              }
              upRes.once('close', () => {
                if (!settled && upRes.complete === false) {
                  abortUpstream(true);
                }
              });
              upRes.pipe(res);
            }
          },
        );
        req.once('aborted', () => abortUpstream(false));
        res.once('error', () => abortUpstream(false));
        req.once('close', () => {
          if (!res.writableEnded && (!hasPreReadBody || !req.complete)) abortUpstream(false);
        });
        res.once('close', () => {
          if (!res.writableEnded) abortUpstream(false);
          else finish();
        });
        upReq.once('error', (err) => {
          if (settled) {
            finish();
            return;
          }
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            sendJson(res, 502, { ok: false, error: `Media proxy upstream error: ${err?.message || String(err)}` }, responseCors);
          } else if (!res.writableEnded && !res.destroyed) {
            try { res.end(); } catch { /* ignore */ }
          }
          finish();
        });
        if (reqBody && reqBody.length > 0) {
          upReq.end(reqBody);
        } else {
          upReq.end();
        }
      });
    };

    // ---- Read-Only WE Official Local Assets (`/api/local-assets*`) ----
    if (pathname === '/api/local-assets' || pathname.startsWith('/api/local-assets/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, proxyCors);
        return;
      }
      if (hasRawTraversalAttempt(req.url || '')) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: path traversal blocked' }, proxyCors);
        return;
      }
      const fwdHeaders = {};
      if (req.headers.range) fwdHeaders.range = String(req.headers.range);
      if (req.headers['if-range']) fwdHeaders['if-range'] = String(req.headers['if-range']);
      if (req.headers['if-none-match']) fwdHeaders['if-none-match'] = String(req.headers['if-none-match']);
      if (req.headers['if-modified-since']) fwdHeaders['if-modified-since'] = String(req.headers['if-modified-since']);
      await forwardToMediaServer({
        upstreamPath: `${pathname}${urlObj.search}`,
        fwdHeaders,
      });
      return;
    }

    // ---- Secure `plugin://` Same-Origin Streaming Media Proxy (`/media-proxy/<subRoute>/*`) ----
    if (pathname.startsWith('/media-proxy/')) {
      if (hasRawTraversalAttempt(req.url || '')) {
        sendJson(res, 403, { ok: false, error: 'Forbidden: path traversal blocked' }, proxyCors);
        return;
      }
      const proxyMatch = /^\/media-proxy\/(media|preview|slide|slides|audio|scene-video|scene-audio|scene-bg|scene-mesh|scene-mask|scene-image|video-stage|scene-live|web|scene-files|mse-fmp4|scene-payload-progress|scene-frame|scene-frame-cache)(\/.*)?$/.exec(pathname);
      if (!proxyMatch) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, proxyCors);
          return;
        }
        sendJson(res, 404, { ok: false, error: 'Unsupported media-proxy sub-route' }, proxyCors);
        return;
      }
      const [, subRoute, rest = ''] = proxyMatch;
      const isFrameCacheRoute = subRoute === 'scene-frame-cache';
      const responseCors = isFrameCacheRoute ? proxyCorsCache : proxyCors;
      if (isFrameCacheRoute) {
        if (req.method !== 'PUT' && req.method !== 'DELETE') {
          sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, responseCors);
          return;
        }
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'Method Not Allowed' }, responseCors);
        return;
      }
      const upstreamPath = `/${subRoute}${rest}${urlObj.search}`;
      const rawSeg = rest.split('/').filter(Boolean)[0] || '';
      let proxyToken = rawSeg || String(urlObj.searchParams.get('token') || '');
      if (rawSeg) {
        try {
          proxyToken = decodeURIComponent(rawSeg);
        } catch {
          /* keep raw token */
        }
      }
      const isStreamingProxy = req.method === 'GET' && MEDIA_PROXY_STREAM_ROUTES.has(subRoute);
      const isSharedSceneAsset = subRoute === 'scene-live' && (proxyToken === 'engine' || proxyToken === 'renderer.js');
      const isStageProxy = MEDIA_PROXY_STAGE_ROUTES.has(subRoute) && !isSharedSceneAsset;
      const fwdHeaders = {};
      if (req.headers.range) {
        fwdHeaders.range = String(req.headers.range);
      }
      if (req.headers['if-range']) fwdHeaders['if-range'] = String(req.headers['if-range']);
      if (req.headers['if-none-match']) fwdHeaders['if-none-match'] = String(req.headers['if-none-match']);
      if (req.headers['if-modified-since']) fwdHeaders['if-modified-since'] = String(req.headers['if-modified-since']);
      if (req.headers['content-type']) fwdHeaders['content-type'] = String(req.headers['content-type']);
      const proxyOriginHeader = getPluginOrigin();
      if (proxyOriginHeader && (subRoute === 'slides' || subRoute === 'web')) {
        fwdHeaders['x-prism-proxy-base'] = `${proxyOriginHeader}/media-proxy`;
      }

      let reqBody = null;
      if (req.method === 'PUT' && isFrameCacheRoute) {
        const declaredLen = Number(req.headers['content-length']);
        if (Number.isFinite(declaredLen) && declaredLen > MAX_SCENE_FRAME_BYTES) {
          req.resume?.();
          sendJson(
            res,
            413,
            { ok: false, error: 'frame-too-large', maxBytes: MAX_SCENE_FRAME_BYTES },
            responseCors,
          );
          return;
        }
        try {
          reqBody = await readCappedProxyBody(req, MAX_SCENE_FRAME_BYTES);
        } catch (err) {
          if (err?.statusCode === 413) {
            sendJson(
              res,
              413,
              { ok: false, error: 'frame-too-large', maxBytes: MAX_SCENE_FRAME_BYTES },
              responseCors,
            );
            return;
          }
          if (err?.statusCode === 499) return;
          sendJson(res, 400, { ok: false, error: err?.message || 'Invalid request body' }, responseCors);
          return;
        }
        fwdHeaders['content-length'] = String(reqBody.length);
      }

      await forwardToMediaServer({
        upstreamPath,
        fwdHeaders,
        isStreamingProxy,
        isStageProxy,
        subRoute,
        proxyToken,
        reqBody,
        responseCors,
      });
      return;
    }

    // Static UI & Preload
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const idxEntry = getCachedIndexEntry();
      const modeParam = (urlObj.searchParams.get('mode') || '').trim().toLowerCase();
      const isVisualEditorMode = modeParam === 'visual-editor';
      const tok = urlObj.searchParams.get('token') || effectiveAuthToken;
      const convId = urlObj.searchParams.get('conversationId') || '';
      const bodyBuf = renderCompiledHtmlBoot(idxEntry.template, tok, convId, {
        omitPreloadQueryToken: isVisualEditorMode,
      });
      const htmlHeaders = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': String(bodyBuf.length),
      };
      if (isVisualEditorMode) {
        htmlHeaders['Content-Security-Policy'] = "frame-ancestors 'none'";
        htmlHeaders['X-Content-Type-Options'] = 'nosniff';
        htmlHeaders['Referrer-Policy'] = 'no-referrer';
      }
      res.writeHead(200, htmlHeaders);
      res.end(bodyBuf);
      return;
    }

    if (req.method === 'GET' && pathname === '/preload.js') {
      if (String(req.headers['if-none-match'] || '').trim() === PRELOAD_SHIM_ETAG) {
        res.writeHead(304, {
          'Cache-Control': 'no-store',
          ETag: PRELOAD_SHIM_ETAG,
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': String(PRELOAD_SHIM_BUF.length),
        ETag: PRELOAD_SHIM_ETAG,
      });
      res.end(PRELOAD_SHIM_BUF);
      return;
    }

    // ---- Strict Non-Wildcard Healthz & Auto-Updater Routes ----
    if (req.method === 'GET' && pathname === '/api/healthz') {
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (rawOrigin && !isAllowedStrictOrigin(rawOrigin)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_CSRF_ORIGIN', error: 'Forbidden: disallowed Origin' });
        return;
      }
      const extra = rawOrigin ? { 'Access-Control-Allow-Origin': rawOrigin, Vary: 'Origin' } : {};
      sendStrictJson(
        res,
        200,
        {
          ok: true,
          plugin: PLUGIN_ID,
          version: PLUGIN_VERSION,
          pid: process.pid,
          startedAt,
        },
        extra,
      );
      return;
    }

    if (req.method === 'GET' && pathname === '/api/update/status') {
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (rawOrigin && !isAllowedStrictOrigin(rawOrigin)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_CSRF_ORIGIN', error: 'Forbidden: disallowed Origin' });
        return;
      }
      const force = urlObj.searchParams.get('force') === '1' || urlObj.searchParams.get('force') === 'true';
      const status = decorateUpdateStatus(await updater.checkForUpdate({ force }));
      cachedUpdateStatus = status;
      bumpStateRev();
      void broadcastStudioState();
      const extra = rawOrigin ? { 'Access-Control-Allow-Origin': rawOrigin, Vary: 'Origin' } : {};
      sendStrictJson(res, 200, status, extra);
      return;
    }

    if (req.method === 'POST' && pathname === '/api/update/apply') {
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (!isAllowedStrictOrigin(rawOrigin)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_CSRF_ORIGIN', error: 'Forbidden: disallowed Origin' });
        return;
      }
      if (!validateToken(req, urlObj, { headerOnly: true })) {
        sendStrictJson(res, 401, {
          ok: false,
          code: 'ERR_AUTH_TOKEN_REQUIRED',
          error: 'Unauthorized: missing or invalid X-Sidecar-Token header',
        });
        return;
      }
      const rawCt = String(req.headers['content-type'] || '').trim();
      const hasJsonCt = rawCt.toLowerCase().includes('application/json');
      if (rawCt && !hasJsonCt) {
        sendStrictJson(res, 415, {
          ok: false,
          code: 'ERR_INVALID_CONTENT_TYPE',
          error: 'Unsupported Media Type: Content-Type must be application/json',
        });
        return;
      }
      const rawBodyBuf = await readRawBuffer(req, 64 * 1024);
      let body = {};
      if (rawBodyBuf.length > 0) {
        if (!hasJsonCt) {
          sendStrictJson(res, 415, {
            ok: false,
            code: 'ERR_INVALID_CONTENT_TYPE',
            error: 'Unsupported Media Type: Content-Type must be application/json',
          });
          return;
        }
        try {
          const parsed = JSON.parse(rawBodyBuf.toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendStrictJson(res, 400, { ok: false, code: 'ERR_INVALID_JSON', error: 'Request body must be a JSON object' });
            return;
          }
          body = parsed;
        } catch (err) {
          sendStrictJson(res, 400, { ok: false, code: 'ERR_INVALID_JSON', error: `Invalid JSON body: ${err?.message || String(err)}` });
          return;
        }
      }
      if (updateApplyInFlight || updater.isUpdateInProgress?.()) {
        sendStrictJson(res, 409, { ok: false, code: 'ERR_UPDATE_IN_PROGRESS', error: 'An update is already in progress' });
        return;
      }
      updateApplyInFlight = true;
      const extra = rawOrigin ? { 'Access-Control-Allow-Origin': rawOrigin, Vary: 'Origin' } : {};
      try {
        const result = await updater.applyUpdate({
          expectedVersion: typeof body.expectedVersion === 'string' ? body.expectedVersion : '',
          targetTag: typeof body.targetTag === 'string' ? body.targetTag : '',
        });
        if (!result.willRestart && result.updated) {
          invalidateStaticStudioCaches();
          hostModule.getHostSkinScript?.({ reload: true });
          hostModule.getHostPanelScript?.({ reload: true });
          hostModule.getHostInspectorScript?.({ reload: true });
        }
        cachedUpdateStatus = decorateUpdateStatus(updater.getCachedStatus?.() || cachedUpdateStatus);
        const onFlushed = result.willRestart ? () => triggerManagedSelfRestart(result) : null;
        sendStrictJson(res, 200, result, extra, onFlushed);
      } catch (err) {
        const errStatus = resolveHttpErrStatus(err, 400);
        sendStrictJson(
          res,
          errStatus,
          {
            ok: false,
            code: err?.code || 'ERR_UPDATE_FAILED',
            error: err?.message || String(err),
          },
          extra,
        );
      } finally {
        updateApplyInFlight = false;
      }
      return;
    }

    // ---- Strict Popout Browser Launch Route (`D3`: zero URL token, strict origin/header/CT, no-shell execFile) ----
    if (req.method === 'POST' && pathname === '/api/studio/popout') {
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (!isAllowedStrictOrigin(rawOrigin)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_CSRF_ORIGIN', error: 'Forbidden: disallowed Origin' });
        return;
      }
      if (!validateToken(req, urlObj, { headerOnly: true })) {
        sendStrictJson(res, 401, {
          ok: false,
          code: 'ERR_AUTH_TOKEN_REQUIRED',
          error: 'Unauthorized: missing or invalid X-Sidecar-Token header',
        });
        return;
      }
      const rawCt = String(req.headers['content-type'] || '').trim();
      if (!rawCt.toLowerCase().includes('application/json')) {
        sendStrictJson(res, 415, {
          ok: false,
          code: 'ERR_INVALID_CONTENT_TYPE',
          error: 'Unsupported Media Type: Content-Type must be application/json',
        });
        return;
      }
      let rawBodyBuf;
      try {
        rawBodyBuf = await readRawBuffer(req, 16 * 1024);
      } catch (err) {
        sendStrictJson(res, 413, {
          ok: false,
          code: 'ERR_BODY_TOO_LARGE',
          error: err?.message || 'Request body too large',
        });
        return;
      }
      let body = {};
      if (rawBodyBuf.length > 0) {
        try {
          const parsed = JSON.parse(rawBodyBuf.toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendStrictJson(res, 400, { ok: false, code: 'ERR_INVALID_JSON', error: 'Request body must be a JSON object' });
            return;
          }
          body = parsed;
        } catch (err) {
          sendStrictJson(res, 400, { ok: false, code: 'ERR_INVALID_JSON', error: `Invalid JSON body: ${err?.message || String(err)}` });
          return;
        }
      }
      const requestedMode =
        typeof body.mode === 'string' && body.mode.trim()
          ? body.mode.trim().toLowerCase()
          : 'visual-editor';
      if (!POPOUT_MODES.has(requestedMode)) {
        sendStrictJson(res, 400, {
          ok: false,
          code: 'ERR_INVALID_POPOUT_MODE',
          error: `Unsupported popout mode: ${requestedMode}`,
        });
        return;
      }
      let validRegion = '';
      if (body.region !== undefined && body.region !== null && body.region !== '') {
        if (typeof body.region !== 'string') {
          sendStrictJson(res, 400, {
            ok: false,
            code: 'ERR_INVALID_REGION',
            error: 'Region must be a valid region identifier',
          });
          return;
        }
        const trimmedRegion = body.region.trim();
        if (!getValidRegionIdSet().has(trimmedRegion)) {
          sendStrictJson(res, 400, {
            ok: false,
            code: 'ERR_INVALID_REGION',
            error: `Unsupported region: ${trimmedRegion}`,
          });
          return;
        }
        validRegion = trimmedRegion;
      }
      if (!/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(boundOrigin)) {
        sendStrictJson(res, 503, {
          ok: false,
          code: 'ERR_POPOUT_ORIGIN_UNAVAILABLE',
          error: 'Studio HTTP origin is not ready',
        });
        return;
      }
      const popoutUrl = `${boundOrigin}/?mode=${requestedMode}${validRegion ? `&region=${validRegion}` : ''}`;
      const extra = rawOrigin ? { 'Access-Control-Allow-Origin': rawOrigin, Vary: 'Origin' } : {};
      try {
        await launchSystemBrowserNoShell(popoutUrl, { openExternalUrl: options.openExternalUrl || null });
        sendStrictJson(
          res,
          200,
          {
            ok: true,
            url: popoutUrl,
            mode: requestedMode,
            ...(validRegion ? { region: validRegion } : {}),
            launched: true,
          },
          extra,
        );
      } catch (err) {
        sendStrictJson(
          res,
          500,
          {
            ok: false,
            code: 'ERR_POPOUT_LAUNCH_FAILED',
            error: err?.message || String(err),
          },
          extra,
        );
      }
      return;
    }

    // ---- Strict Live Host Region Picker Routes (`/api/inspector/pick` & `/api/inspector/cancel`) ----
    if (req.method === 'POST' && (pathname === '/api/inspector/pick' || pathname === '/api/inspector/cancel')) {
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (!isAllowedStrictOrigin(rawOrigin)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_CSRF_ORIGIN', error: 'Forbidden: disallowed Origin' });
        return;
      }
      if (!validateToken(req, urlObj, { headerOnly: true })) {
        sendStrictJson(res, 401, {
          ok: false,
          code: 'ERR_AUTH_TOKEN_REQUIRED',
          error: 'Unauthorized: missing or invalid X-Sidecar-Token header',
        });
        return;
      }
      const rawCt = String(req.headers['content-type'] || '').trim();
      if (!rawCt.toLowerCase().includes('application/json')) {
        sendStrictJson(res, 415, {
          ok: false,
          code: 'ERR_INVALID_CONTENT_TYPE',
          error: 'Unsupported Media Type: Content-Type must be application/json',
        });
        return;
      }
      let rawBodyBuf;
      try {
        rawBodyBuf = await readRawBuffer(req, 16 * 1024);
      } catch (err) {
        sendStrictJson(res, 413, {
          ok: false,
          code: 'ERR_BODY_TOO_LARGE',
          error: err?.message || 'Request body too large',
        });
        return;
      }
      let body = {};
      if (rawBodyBuf.length > 0) {
        try {
          const parsed = JSON.parse(rawBodyBuf.toString('utf8'));
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            sendStrictJson(res, 400, { ok: false, code: 'ERR_INVALID_JSON', error: 'Request body must be a JSON object' });
            return;
          }
          body = parsed;
        } catch (err) {
          sendStrictJson(res, 400, { ok: false, code: 'ERR_INVALID_JSON', error: `Invalid JSON body: ${err?.message || String(err)}` });
          return;
        }
      }

      const extra = rawOrigin ? { 'Access-Control-Allow-Origin': rawOrigin, Vary: 'Origin' } : {};
      const activeBridge = options.inspectorController || cdpBridge;

      if (pathname === '/api/inspector/cancel') {
        const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 64) : 'studio-cancel';
        const prevSessionId = clearInspectorSession({ lastCancelledReason: reason });
        if (activeBridge && typeof activeBridge.cancelInspectorPick === 'function') {
          await activeBridge.cancelInspectorPick({ reason }).catch(() => ({ cancelled: false }));
        }
        broadcastStudioEvent('inspector-cancelled', { reason, sessionId: prevSessionId, ts: Date.now() });
        broadcastStudioEvent('inspector-status', getInspectorStatus());
        sendStrictJson(
          res,
          200,
          { ok: true, active: false, cancelled: true, reason, inspectorStatus: getInspectorStatus() },
          extra,
        );
        return;
      }

      if (!activeBridge || typeof activeBridge.startInspectorPick !== 'function') {
        sendStrictJson(
          res,
          503,
          {
            ok: false,
            code: 'ERR_CDP_UNAVAILABLE',
            error: 'Antigravity CDP bridge is unavailable — enable Normal Shortcut Auto-Load or launch with --remote-debugging-port=9339',
          },
          extra,
        );
        return;
      }

      const timeoutMs = Math.max(5000, Math.min(120000, Number(body.timeoutMs) || 45000));
      const sessionId = `ins_${Date.now()}_${randomBytes(4).toString('hex')}`;
      const lang =
        typeof body.lang === 'string' && body.lang.trim()
          ? body.lang.trim().slice(0, 32)
          : (await Promise.resolve().then(() => engine.getConfig()).catch(() => null))?.language || 'auto';

      const pickRes = await activeBridge.startInspectorPick({
        hostOrigin: boundOrigin,
        capToken: hostCapToken,
        sessionId,
        lang,
        timeoutMs,
      });
      if (!pickRes || !pickRes.ok) {
        const statusCode = Number.isInteger(pickRes?.statusCode) ? pickRes.statusCode : 503;
        sendStrictJson(
          res,
          statusCode,
          {
            ok: false,
            code: pickRes?.code || 'ERR_CDP_UNAVAILABLE',
            error: pickRes?.error || 'Antigravity CDP bridge is unavailable',
          },
          extra,
        );
        return;
      }

      const targetCount = Number(pickRes.targetCount) || 1;
      startInspectorSession({ sessionId, targetCount, timeoutMs });
      broadcastStudioEvent('inspector-status', getInspectorStatus());
      sendStrictJson(
        res,
        200,
        {
          ok: true,
          active: true,
          sessionId,
          targetCount,
          inspectorStatus: getInspectorStatus(),
        },
        extra,
      );
      return;
    }

    if (req.method === 'POST' && pathname === '/api/shutdown') {
      const rawOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (!isAllowedStrictOrigin(rawOrigin)) {
        sendStrictJson(res, 403, { ok: false, code: 'ERR_CSRF_ORIGIN', error: 'Forbidden: disallowed Origin' });
        return;
      }
      if (!validateToken(req, urlObj, { headerOnly: true })) {
        sendStrictJson(res, 401, {
          ok: false,
          code: 'ERR_AUTH_TOKEN_REQUIRED',
          error: 'Unauthorized: missing or invalid X-Sidecar-Token header',
        });
        return;
      }
      const rawCt = String(req.headers['content-type'] || '').trim();
      if (rawCt && !rawCt.toLowerCase().includes('application/json')) {
        sendStrictJson(res, 415, {
          ok: false,
          code: 'ERR_INVALID_CONTENT_TYPE',
          error: 'Unsupported Media Type: Content-Type must be application/json',
        });
        return;
      }
      try {
        await readRawBuffer(req, 16 * 1024);
      } catch (err) {
        sendStrictJson(res, 413, {
          ok: false,
          code: 'ERR_BODY_TOO_LARGE',
          error: err?.message || 'Request body too large',
        });
        return;
      }
      const extra = rawOrigin ? { 'Access-Control-Allow-Origin': rawOrigin, Vary: 'Origin' } : {};
      const onFlushed = () => {
        if (shutdownInFlight || closed) return;
        shutdownInFlight = true;
        const safetyExit = exitOnShutdown ? setTimeout(() => process.exit(0), 1500) : null;
        safetyExit?.unref?.();
        close({ preserveHostDom: true })
          .catch(() => {})
          .finally(() => {
            if (safetyExit) clearTimeout(safetyExit);
            if (exitOnShutdown) process.exit(0);
          });
      };
      sendStrictJson(
        res,
        200,
        {
          ok: true,
          shuttingDown: true,
          plugin: PLUGIN_ID,
          pid: process.pid,
          preserveHostDom: true,
        },
        extra,
        onFlushed,
      );
      return;
    }

    if (req.method !== 'GET' && !validateToken(req, urlObj)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: missing or invalid X-Sidecar-Token' });
      return;
    }

    // ---- GET APIs ----
    if (req.method === 'GET' && pathname === '/api/events') {
      const isInMemory = typeof req.socket?.setNoDelay !== 'function';
      if (!isInMemory) {
        req.socket?.setTimeout?.(0);
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        Connection: isInMemory ? 'close' : 'keep-alive',
      });
      const initial = await buildCanonicalState();
      const { initialFrameBuf } = getStudioStateSseEntry(initial);
      if (isInMemory) {
        res.write(initialFrameBuf);
        res.end();
        return;
      }
      engine.triggerDeferredScanIfNeeded?.({ delayMs: 250 });
      // Cap concurrent Studio SSE sockets (Chromium HTTP/1.1 allows only 6 sockets/origin;
      // partition 2 aux + 2 popout = 4 total so Aux Pane & Popout never evict each other).
      const MAX_STUDIO_SSE = 4;
      const MAX_STUDIO_SSE_PER_CHANNEL = 2;
      const rawCh = (urlObj.searchParams.get('channel') || urlObj.searchParams.get('mode') || '').trim().toLowerCase();
      const sseChannel = rawCh === 'popout' || rawCh === 'visual-editor' ? 'popout' : 'aux';

      const evictOldest = (filterChannel) => {
        for (const [clientRes, ch] of studioSseClients.entries()) {
          if (filterChannel === null || ch === filterChannel) {
            studioSseClients.delete(clientRes);
            try { clientRes.end(); } catch {}
            return true;
          }
        }
        return false;
      };

      let chCount = 0;
      for (const ch of studioSseClients.values()) {
        if (ch === sseChannel) chCount += 1;
      }
      while (chCount >= MAX_STUDIO_SSE_PER_CHANNEL) {
        if (!evictOldest(sseChannel)) break;
        chCount -= 1;
      }
      while (studioSseClients.size >= MAX_STUDIO_SSE) {
        if (!evictOldest(null)) break;
      }
      studioSseClients.set(res, sseChannel);
      res.write(initialFrameBuf);
      const ka = setInterval(() => {
        try {
          res.write(': keepalive\n\n');
        } catch {
          clearInterval(ka);
          studioSseKeepalives.delete(ka);
          studioSseClients.delete(res);
        }
      }, 15_000);
      ka.unref?.();
      studioSseKeepalives.add(ka);
      const cleanup = () => {
        clearInterval(ka);
        studioSseKeepalives.delete(ka);
        studioSseClients.delete(res);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    if (req.method === 'GET' && (pathname === '/api/bootstrap' || pathname === '/api/state')) {
      if (pathname === '/api/bootstrap') {
        engine.triggerDeferredScanIfNeeded?.({ delayMs: 250 });
      }
      sendJson(res, 200, await buildCanonicalState());
      return;
    }

    if (req.method === 'GET' && pathname === '/api/canary') {
      sendJson(res, 200, { ok: true, canary: cdpBridge ? cdpBridge.getCanary() : canaryController.getStatus() });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/library') {
      const refresh = urlObj.searchParams.get('refresh') === '1' || urlObj.searchParams.get('refresh') === 'true';
      sendJson(res, 200, await normalizeLibrary(refresh));
      return;
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const st = await buildCanonicalState();
      sendJson(res, 200, {
        ok: true,
        plugin: PLUGIN_ID,
        studioUri: SIDECAR_URI,
        stateEpoch,
        instanceId,
        stateRev: st.stateRev,
        config: st.config,
        hostStatus: st.hostStatus,
        autostart: st.autostart,
        normalShortcutEnabled: st.normalShortcutEnabled,
        patchedShortcuts: st.patchedShortcuts,
        sidecarAutoStartsOnBoot: true,
        autoRestoreLastSettings: true,
        stats: st.stats,
        skinEnabled: st.skinEnabled,
        activeItem: st.activeItem,
        mediaOrigin: st.mediaOrigin,
        pluginOrigin: st.pluginOrigin,
        studioHttpOrigin: st.studioHttpOrigin,
        inspectorStatus: st.inspectorStatus,
        pid: process.pid,
        version: PLUGIN_VERSION,
        updateStatus: st.updateStatus,
        updateSummary: st.updateSummary,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/host/autostart') {
      const refresh = urlObj.searchParams.get('refresh') !== '0';
      const cfg = await engine.getConfig();
      const autostart = await getAutostartStatus({
        force: refresh,
        port: cfg.debugPort || DEFAULT_DEBUG_PORT,
      });
      sendJson(res, 200, {
        ok: true,
        ...autostart,
        skinEnabled: cfg.skinEnabled !== false,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/fs/browse') {
      const targetPath = urlObj.searchParams.get('path') || '';
      const result = await engine.browseDirs(targetPath);
      sendJson(res, 200, result);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/presets/export') {
      const id = urlObj.searchParams.get('id') || '';
      const exported = await engine.exportPreset(id);
      if (!exported) {
        sendJson(res, 404, { ok: false, error: `Preset not found: ${id}` });
        return;
      }
      sendJson(res, 200, exported, {
        'Content-Disposition': `attachment; filename="prism-preset-${String(id).replace(/[^a-z0-9_-]/gi, '_')}.json"`,
      });
      return;
    }

    // ---- POST APIs ----
    if (req.method === 'POST' && pathname === '/api/intro/upload') {
      const queryFilename = urlObj.searchParams.get('filename') || '';
      const queryTitle = urlObj.searchParams.get('title') || '';
      const ct = String(req.headers['content-type'] || '').toLowerCase();

      let uploadRes;
      if (ct.includes('application/json')) {
        const body = await readJsonBody(req, 80 * 1024 * 1024);
        const filename = String(body.filename || queryFilename || 'intro.mp4');
        const title = String(body.title || queryTitle || '');
        let buf;
        if (typeof body.dataUrl === 'string' && body.dataUrl.includes(',')) {
          buf = Buffer.from(body.dataUrl.split(',')[1], 'base64');
        } else if (typeof body.base64 === 'string') {
          buf = Buffer.from(body.base64, 'base64');
        } else {
          throw new Error('Missing binary body or dataUrl');
        }
        uploadRes = await engine.uploadIntroVideo({ filename, contentType: ct, streamOrBuffer: buf, title });
      } else {
        uploadRes = await engine.uploadIntroVideo({
          filename: queryFilename || 'intro.mp4',
          contentType: ct || 'application/octet-stream',
          streamOrBuffer: req,
          title: queryTitle,
        });
      }
      bumpStateRev();
      await pushToHost();
      const state = await buildCanonicalState();
      sendJson(res, 200, {
        ok: true,
        introItem: uploadRes?.introItem || state.introItem || null,
        state,
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/upload') {
      const queryFilename = urlObj.searchParams.get('filename') || '';
      const queryTitle = urlObj.searchParams.get('title') || '';
      const ct = String(req.headers['content-type'] || '').toLowerCase();

      let uploadRes;
      if (ct.includes('application/json')) {
        const body = await readJsonBody(req, 80 * 1024 * 1024);
        const filename = String(body.filename || queryFilename || 'wallpaper.png');
        const title = String(body.title || queryTitle || '');
        let buf;
        if (typeof body.dataUrl === 'string' && body.dataUrl.includes(',')) {
          buf = Buffer.from(body.dataUrl.split(',')[1], 'base64');
        } else if (typeof body.base64 === 'string') {
          buf = Buffer.from(body.base64, 'base64');
        } else {
          throw new Error('Missing binary body or dataUrl');
        }
        uploadRes = await engine.uploadMedia({ filename, contentType: ct, streamOrBuffer: buf, title });
      } else {
        uploadRes = await engine.uploadMedia({
          filename: queryFilename || 'wallpaper.bin',
          contentType: ct || 'application/octet-stream',
          streamOrBuffer: req,
          title: queryTitle,
        });
      }
      await pushToHost();
      const state = await buildCanonicalState();
      sendJson(res, 200, {
        ok: true,
        item: uploadRes?.item || uploadRes,
        duplicate: Boolean(uploadRes?.duplicate),
        state,
      });
      return;
    }

    if (req.method === 'POST') {
      const body = await readJsonBody(req);

      if (pathname === '/api/config') {
        const patch = body && typeof body.patch === 'object' && !Array.isArray(body.patch) ? body.patch : body;
        const shouldDebounce = body?.flush !== true;
        await withDeferredPush(
          () => engine.updateConfig(patch || {}, { debounce: shouldDebounce }),
          { ensureRevBump: true },
        );
        const state = await buildCanonicalState();
        void pushToHost();
        sendJson(res, 200, { ok: true, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/intro/clear') {
        await withDeferredPush(() => engine.clearIntroVideo(), { ensureRevBump: true });
        await pushToHost();
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, introItem: null, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/intro/preview') {
        const cur = await buildCanonicalState({ includeAutostart: false });
        if (!cur.introItem) {
          sendJson(res, 400, { ok: false, code: 'ERR_INTRO_NO_MEDIA', error: 'No intro media configured' });
          return;
        }
        introPreviewNonce += 1;
        bumpStateRev();
        await pushToHost();
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, introPreviewNonce, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/config/reset') {
        await withDeferredPush(() => engine.resetConfig(body?.scope || 'all'), { ensureRevBump: true });
        void pushToHost();
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/wallpaper/apply') {
        const wallpaperId = String(body?.wallpaperId ?? body?.id ?? '');
        const extraPatch = body?.patch && typeof body.patch === 'object' ? body.patch : {};
        localSessionAwake = true;
        evictStaleMediaProxies(wallpaperId);
        await withDeferredPush(
          () => engine.applyWallpaper(wallpaperId, { ...extraPatch, skinEnabled: true }),
          { ensureRevBump: true },
        );
        const state = await buildCanonicalState();
        void wakeAndPushToHost({ forceProbe: false });
        sendJson(res, 200, { ok: true, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/media/warm') {
        const reqId = typeof body?.id === 'string' ? body.id.trim() : '';
        const reqUrl = typeof body?.url === 'string' ? body.url.trim() : '';
        const mediaOrigin =
          typeof engine.getMediaOrigin === 'function'
            ? String(engine.getMediaOrigin() || '').trim().replace(/\/+$/, '')
            : '';
        const pluginOrigin = getPluginOrigin();

        let item = null;
        if (reqId) {
          item = await findWallpaperItemById(reqId);
          const itemKind = String(item?.kind || item?.type || '').trim().toLowerCase();
          if (!item || itemKind !== 'video') {
            sendJson(res, 200, { ok: true, warmed: false, reason: 'not-video' });
            return;
          }
        }

        const resolved = resolveWarmMediaUrls({
          item,
          rawUrl: reqUrl,
          mediaOrigin,
          pluginOrigin,
        });
        if (!resolved.url) {
          sendJson(res, 200, { ok: true, warmed: false, reason: 'not-video' });
          return;
        }

        const warmPayload = {
          ...(reqId ? { id: reqId } : item?.id ? { id: String(item.id) } : {}),
          url: resolved.url,
          mediaUrl: resolved.mediaUrl,
          pluginMediaUrl: resolved.pluginMediaUrl,
          ts: Date.now(),
        };
        const bc = broadcastHostSseEvent('warm', warmPayload);
        const deliveredCount = Number(bc?.deliveredCount || 0);
        sendJson(res, 200, {
          ok: true,
          warmed: true,
          deliveredCount,
          url: resolved.url,
        });
        return;
      }

      if (pathname === '/api/playlist/step') {
        const direction = Number(body?.direction) === -1 ? -1 : 1;
        await withDeferredPush(
          () => engine.stepPlaylist(direction, String(body?.reason || 'manual')),
          { ensureRevBump: true },
        );
        const state = await buildCanonicalState();
        evictStaleMediaProxies(state.activeItem?.id || state.config?.activeWallpaperId || '');
        void pushToHost();
        sendJson(res, 200, { ok: true, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/preset/apply') {
        localSessionAwake = true;
        const appliedRes = await applyAnyPreset(body?.presetId || body?.id || body?.name, {
          overrideStrategy: body?.overrideStrategy,
        });
        sendJson(res, 200, {
          ok: true,
          preset: appliedRes.preset,
          overrideSynced: appliedRes.overrideSynced,
          wallpaperFallback: appliedRes.wallpaperFallback,
          missingWallpaperId: appliedRes.missingWallpaperId,
          stateRev: appliedRes.state.stateRev,
          state: appliedRes.state,
        });
        return;
      }

      if (pathname === '/api/presets/save') {
        const rawPatch =
          body?.patch && typeof body.patch === 'object' && !Array.isArray(body.patch)
            ? body.patch
            : null;
        const saved = await withDeferredPush(
          () =>
            engine.savePreset({
              id: typeof body?.id === 'string' ? body.id.trim() : '',
              name: typeof body?.name === 'string' ? body.name : '',
              description: typeof body?.description === 'string' ? body.description : '',
              patch: rawPatch,
              includeWallpaper: Boolean(body?.includeWallpaper),
              mode: body?.mode === 'overwrite' ? 'overwrite' : 'create',
              commitPatch: body?.commitPatch !== false,
            }),
          { ensureRevBump: true },
        );
        const preset = saved?.preset || saved;
        const state = await buildCanonicalState();
        if (saved?.patchCommitted) {
          void pushToHost();
        } else {
          void broadcastStudioState();
          if (cdpBridge) void cdpBridge.broadcastState({ sseOnly: true }).catch(() => {});
        }
        sendJson(res, 200, {
          ok: true,
          preset,
          presets: state.presets,
          patchCommitted: Boolean(saved?.patchCommitted),
          stateRev: state.stateRev,
          state,
        });
        return;
      }

      if (pathname === '/api/presets/rename') {
        const id = String(body?.id || '').trim();
        const name = String(body?.name || '').trim();
        if (!id || !name) {
          sendJson(res, 400, { ok: false, error: 'Preset id and name are required' });
          return;
        }
        const renamed = await withDeferredPush(
          () =>
            engine.renamePreset({
              id,
              name,
              description: typeof body?.description === 'string' ? body.description : undefined,
            }),
          { ensureRevBump: true },
        );
        const state = await buildCanonicalState();
        void broadcastStudioState();
        if (cdpBridge) void cdpBridge.broadcastState({ sseOnly: true }).catch(() => {});
        sendJson(res, 200, {
          ok: true,
          preset: renamed?.preset || renamed,
          presets: state.presets,
          stateRev: state.stateRev,
          state,
        });
        return;
      }

      if (pathname === '/api/presets/duplicate') {
        const id = String(body?.id || '').trim();
        if (!id) {
          sendJson(res, 400, { ok: false, error: 'Preset id is required' });
          return;
        }
        const duplicated = await withDeferredPush(
          () =>
            engine.duplicatePreset({
              id,
              name: typeof body?.name === 'string' ? body.name : '',
              activate: Boolean(body?.activate),
            }),
          { ensureRevBump: true },
        );
        const state = await buildCanonicalState();
        void broadcastStudioState();
        if (cdpBridge) void cdpBridge.broadcastState({ sseOnly: true }).catch(() => {});
        sendJson(res, 200, {
          ok: true,
          preset: duplicated?.preset || duplicated,
          presets: state.presets,
          stateRev: state.stateRev,
          state,
        });
        return;
      }

      if (pathname === '/api/presets/delete') {
        await withDeferredPush(() => engine.deletePreset(String(body?.id || '')), { ensureRevBump: true });
        const state = await buildCanonicalState();
        void broadcastStudioState();
        if (cdpBridge) void cdpBridge.broadcastState({ sseOnly: true }).catch(() => {});
        sendJson(res, 200, { ok: true, presets: state.presets, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/presets/import') {
        const rawPreset = body?.preset && typeof body.preset === 'object' ? body.preset : body;
        const imported = await withDeferredPush(() => engine.importPreset(rawPreset), { ensureRevBump: true });
        const preset = imported?.preset || imported;
        const state = await buildCanonicalState();
        void broadcastStudioState();
        if (cdpBridge) void cdpBridge.broadcastState({ sseOnly: true }).catch(() => {});
        sendJson(res, 200, { ok: true, preset, presets: state.presets, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/wallpaper/props') {
        await withDeferredPush(
          () => engine.updateUserProps(String(body?.wallpaperId || ''), body?.props || {}),
          { ensureRevBump: true },
        );
        void pushToHost();
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/upload/remove') {
        const wid = String(body?.wallpaperId || body?.id || '');
        await withDeferredPush(() => engine.removeUpload(wid), { ensureRevBump: true });
        await pushToHost();
        const lib = await normalizeLibrary(true);
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, items: lib.items, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/storage/dir') {
        const kind = String(body?.kind || '');
        const dirPath = String(body?.path || '');
        await withDeferredPush(() => engine.setStorageDir(kind, dirPath), { ensureRevBump: true });
        await pushToHost();
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, config: state.config, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/skin/restore') {
        evictStaleMediaProxies('');
        await withDeferredPush(() => engine.updateConfig({ skinEnabled: false }), { ensureRevBump: true });
        void pushToHost();
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, stateRev: state.stateRev, state });
        return;
      }

      if (pathname === '/api/skin/wake') {
        const out = await rpcHandlers['skin.wake'](body || {});
        sendJson(res, 200, out);
        return;
      }

      if (pathname === '/api/skin/toggle') {
        const out = await rpcHandlers['skin.toggle'](body || {});
        sendJson(res, 200, out);
        return;
      }

      if (pathname === '/api/canary/reset') {
        const out = await rpcHandlers['canary.reset']();
        sendJson(res, 200, out);
        return;
      }

      if (pathname === '/api/host/reload') {
        invalidateStaticStudioCaches();
        hostModule.getHostSkinScript?.({ reload: true });
        hostModule.getHostPanelScript?.({ reload: true });
        hostModule.getHostInspectorScript?.({ reload: true });
        if (cdpBridge?.reloadHostScripts) {
          await cdpBridge.reloadHostScripts().catch(() => {});
        } else {
          await pushToHost();
        }
        sendJson(res, 200, { ok: true, reloaded: true, state: await buildCanonicalState() });
        return;
      }

      if (pathname === '/api/host/autostart') {
        const enabled = body?.enabled !== false;
        const cfg = await engine.getConfig();
        const port = Number(body?.port || cfg.debugPort || DEFAULT_DEBUG_PORT);
        const searchDirs = Array.isArray(body?.searchDirs) ? body.searchDirs : defaultSearchDirs;
        const autostart = enabled
          ? await enableNormalShortcutAutoLoad({ port, searchDirs, dataDir })
          : await disableNormalShortcutAutoLoad({ searchDirs, dataDir });
        if (searchDirs === defaultSearchDirs) {
          cachedAutostart = autostart;
          cachedAutostartAt = Date.now();
        }
        if (enabled && port !== cfg.debugPort) {
          await engine.updateConfig({ debugPort: port });
        }
        bumpStateRev();
        const state = await buildCanonicalState();
        sendJson(res, 200, {
          ok: Boolean(autostart.ok),
          autostart,
          hostStatus: state.hostStatus,
          normalShortcutEnabled: state.normalShortcutEnabled,
          patchedShortcuts: state.patchedShortcuts,
          sidecarAutoStartsOnBoot: true,
          autoRestoreLastSettings: true,
          stateRev: state.stateRev,
          state,
        });
        return;
      }

      if (pathname === '/api/host/shortcut') {
        const port = Number(body?.port || DEFAULT_DEBUG_PORT);
        const destDir = typeof body?.destDir === 'string' ? body.destDir : '';
        const sc = await createDebugShortcut({ port, destDir });
        cachedAutostartAt = 0;
        const hostStatus = cdpBridge ? await cdpBridge.tick() : null;
        const state = await buildCanonicalState();
        sendJson(res, 200, { ok: true, shortcutPath: sc.shortcutPath, port: sc.port, hostStatus: state.hostStatus || hostStatus, state });
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: `Route not found: ${req.method} ${pathname}` });
  };

  server = createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, resolveHttpErrStatus(err, 400), {
          ok: false,
          ...(err?.code ? { code: err.code } : {}),
          error: err?.message || String(err),
        });
      }
    });
  });
  server.keepAliveTimeout = 4000;
  server.headersTimeout = 10_000;

  let shutdownInFlight = false;
  let wroteServerInfo = false;
  let ownershipTimer = null;
  let ownershipCheckInFlight = null;
  let bootAncestors = [];

  if (orphanMonitorEnabled) {
    const bootSnap = await getProcessTableSnapshot().catch(() => null);
    bootAncestors = captureBootAncestorsFromSnapshot(process.pid, bootSnap);
  }

  if (options.adoptExisting !== false) {
    await takeoverExistingInstances(dataDir, {
      isProcessOrphan: options.isProcessOrphan || null,
      log: options.log || (() => {}),
    }).catch(() => {});
  }

  await new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => resolvePromise());
  });

  const addr = server.address();
  actualPort = addr && typeof addr === 'object' ? addr.port : listenPort;
  const origin = `http://127.0.0.1:${actualPort}`;
  boundOrigin = origin;

  writeServerInfoAtomic({
    plugin: PLUGIN_ID,
    pid: process.pid,
    port: actualPort,
    token: effectiveAuthToken,
    instanceId,
    startedAt,
  });
  wroteServerInfo = true;
  try {
    upsertSidecarRegistry(dataDir, {
      plugin: PLUGIN_ID,
      studioUri: SIDECAR_URI,
      pid: process.pid,
      port: actualPort,
      token: effectiveAuthToken,
      startedAt,
    });
  } catch {
    /* non-fatal */
  }

  if (cdpBridge) {
    await cdpBridge.start().catch(() => {});
  }

  // Post-update Studio iframe reload if `.just-updated.json` marker was consumed on boot
  if (justUpdatedMarker && options.startCdp !== false && process.env.AGY_PRISM_DISABLE_CDP !== '1') {
    reloadStudioTimer = setTimeout(async () => {
      reloadStudioTimer = null;
      if (closed) return;
      try {
        const pf = readDevToolsActivePort(options.profileDir || '');
        const cdpPorts = [...new Set([options.cdpPort, pf?.port, DEFAULT_DEBUG_PORT].filter((n) => Number.isInteger(n) && n > 0))];
        for (const cp of cdpPorts) {
          const pr = await probeCdpPort(cp).catch(() => ({ ok: false }));
          if (!pr.ok) continue;
          const targets = await listCdpTargets(pr.port, pr.host || '127.0.0.1').catch(() => []);
          for (const t of targets) {
            if (typeof t?.url === 'string' && /^plugin:\/\/agy-wallpaper-prism--prism_studio/i.test(t.url) && t.webSocketDebuggerUrl) {
              await evaluateTargetEphemeral(t.webSocketDebuggerUrl, 'window.location.reload()').catch(() => {});
            }
          }
          break;
        }
      } catch {
        /* best-effort post-update iframe reload */
      }
    }, 800);
    reloadStudioTimer.unref?.();
  }

  // Non-blocking boot-time retired file GC (8s after startup)
  retiredSweepTimer = setTimeout(() => {
    retiredSweepTimer = null;
    if (closed) return;
    try {
      updater.sweepRetiredFiles?.();
    } catch {
      /* non-fatal GC */
    }
  }, 8000);
  retiredSweepTimer.unref?.();

  // Non-blocking background update check after boot (never blocks server startup)
  if (options.autoCheckUpdates !== false) {
    const delayMs = Number.isFinite(Number(options.bootUpdateCheckDelayMs))
      ? Math.max(0, Number(options.bootUpdateCheckDelayMs))
      : 1500;
    bootUpdateTimer = setTimeout(() => {
      bootUpdateTimer = null;
      if (closed) return;
      updater
        .checkForUpdate({ force: false })
        .then((st) => {
          if (closed) return;
          cachedUpdateStatus = decorateUpdateStatus(st);
          bumpStateRev();
          void broadcastStudioState();
        })
        .catch(() => {});
    }, delayMs);
    bootUpdateTimer.unref?.();
  }

  checkOwnershipAndYield = async () => {
    if (closed || shutdownInFlight || !wroteServerInfo) return false;
    if (ownershipCheckInFlight) return ownershipCheckInFlight;
    ownershipCheckInFlight = (async () => {
      try {
        if (closed || shutdownInFlight) return false;
        const info = readJsonFileSafe(serverInfoPath);
        if (!info || typeof info !== 'object' || isServerInfoOwnedBySelf(info)) {
          return false;
        }
        const ownerPid = Number(info.pid);
        const ownerPort = Number(info.port);
        if (!Number.isInteger(ownerPid) || ownerPid <= 0) return false;
        if (ownerPid === process.pid) {
          if (!Number.isInteger(ownerPort) || ownerPort <= 0 || ownerPort === actualPort) {
            return false;
          }
        } else if (!isPidAlive(ownerPid)) {
          return false;
        }
        const verified = await verifyPrismCandidate({
          pid: ownerPid,
          port: ownerPort,
          token: typeof info?.token === 'string' ? info.token : '',
          timeoutMs: 1000,
        });
        if (!verified.verified) return false;
        shutdownInFlight = true;
        const safetyExit = exitOnShutdown ? setTimeout(() => process.exit(0), 1500) : null;
        safetyExit?.unref?.();
        await close({ preserveHostDom: true }).catch(() => {});
        if (safetyExit) clearTimeout(safetyExit);
        try {
          options.onSuperseded?.('owner_changed_on_poll');
        } catch {
          /* ignore */
        }
        if (exitOnShutdown) process.exit(0);
        return true;
      } finally {
        ownershipCheckInFlight = null;
      }
    })();
    return ownershipCheckInFlight;
  };

  const ownershipIntervalMs =
    options.ownershipCheckIntervalMs !== undefined ? Number(options.ownershipCheckIntervalMs) : 10_000;
  if (wroteServerInfo && Number.isFinite(ownershipIntervalMs) && ownershipIntervalMs > 0) {
    ownershipTimer = setInterval(() => {
      if (closed || shutdownInFlight) return;
      void (async () => {
        const yielded = await checkOwnershipAndYield();
        if (yielded || closed || shutdownInFlight) return;
        if (orphanMonitorEnabled && bootAncestors.length > 0) {
          const deadAncestor = bootAncestors.some((anc) => !isPidAlive(anc.pid));
          if (deadAncestor) {
            shutdownInFlight = true;
            const safetyExit = exitOnShutdown ? setTimeout(() => process.exit(0), 1500) : null;
            safetyExit?.unref?.();
            await close({ preserveHostDom: true }).catch(() => {});
            if (safetyExit) clearTimeout(safetyExit);
            if (exitOnShutdown) process.exit(0);
          }
        }
      })().catch(() => {});
    }, ownershipIntervalMs);
    ownershipTimer.unref?.();
  }

  let closePromise = null;
  close = async ({ preserveHostDom = false } = {}) => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      closed = true;
      clearInspectorSession();
      if (ownershipTimer) {
        clearInterval(ownershipTimer);
        ownershipTimer = null;
      }
      if (bootUpdateTimer) {
        clearTimeout(bootUpdateTimer);
        bootUpdateTimer = null;
      }
      if (retiredSweepTimer) {
        clearTimeout(retiredSweepTimer);
        retiredSweepTimer = null;
      }
      if (reloadStudioTimer) {
        clearTimeout(reloadStudioTimer);
        reloadStudioTimer = null;
      }
      if (mediaProxySweepTimer) {
        clearInterval(mediaProxySweepTimer);
        mediaProxySweepTimer = null;
      }
      for (const handle of [...activeMediaProxies]) {
        handle.abort('server-close');
      }
      activeMediaProxies.clear();
      for (const handle of [...activeStageProxies]) {
        handle.abort('server-close');
      }
      activeStageProxies.clear();
      try { mediaProxyAgent.destroy(); } catch { /* ignore */ }
      invalidateStaticStudioCaches();
      for (const ka of studioSseKeepalives) clearInterval(ka);
      studioSseKeepalives.clear();
      for (const clientRes of studioSseClients.keys()) {
        try { clientRes.end(); } catch { /* ignore */ }
      }
      studioSseClients.clear();
      for (const ka of fallbackHostSseKeepalives) clearInterval(ka);
      fallbackHostSseKeepalives.clear();
      for (const clientRes of fallbackHostSseClients) {
        try { clientRes.end(); } catch { /* ignore */ }
      }
      fallbackHostSseClients.clear();
      if (cdpBridge) {
        await cdpBridge
          .stop({
            removeSkin: !preserveHostDom,
            removePanel: !preserveHostDom,
            preserveHostDom: Boolean(preserveHostDom),
          })
          .catch(() => {});
        cdpBridge = null;
      }
      if (typeof engine.close === 'function') {
        await engine.close().catch(() => {});
      }
      let currentInfo = null;
      try {
        if (existsSync(serverInfoPath)) {
          currentInfo = JSON.parse(readFileSync(serverInfoPath, 'utf8'));
        }
      } catch {
        currentInfo = null;
      }
      const ownsServerInfo =
        Boolean(currentInfo) &&
        (!currentInfo.plugin || currentInfo.plugin === PLUGIN_ID) &&
        isServerInfoOwnedBySelf(currentInfo);
      try {
        if (!preserveHostDom || !currentInfo || ownsServerInfo) {
          removeSidecarRegistryPid(dataDir, process.pid, actualPort);
        }
      } catch {
        /* ignore */
      }
      try {
        if (ownsServerInfo) {
          rmSync(serverInfoPath, { force: true });
        }
      } catch {
        /* ignore */
      }
      server.closeAllConnections?.();
      await new Promise((r) => server.close(() => r()));
    })();
    return closePromise;
  };

  /** In-process HTTP request injector for sandboxed tests where outbound TCP loopback is blocked. */
  const inject = async ({ method = 'GET', url = '/', headers = {}, body = null } = {}) => {
    const lowerHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      lowerHeaders[k.toLowerCase()] = String(v);
    }
    let bodyBuf = Buffer.alloc(0);
    if (Buffer.isBuffer(body)) bodyBuf = body;
    else if (typeof body === 'string') bodyBuf = Buffer.from(body, 'utf8');
    else if (body && typeof body === 'object') {
      bodyBuf = Buffer.from(JSON.stringify(body), 'utf8');
      if (!lowerHeaders['content-type']) lowerHeaders['content-type'] = 'application/json';
    }

    const req = Readable.from(bodyBuf.length > 0 ? [bodyBuf] : []);
    req.method = String(method).toUpperCase();
    req.url = String(url);
    req.headers = lowerHeaders;
    req.destroy = () => {};

    let statusCode = 200;
    const resHeaders = {};
    const outChunks = [];
    let ended = false;
    let resolveDone;
    const donePromise = new Promise((r) => {
      resolveDone = r;
    });

    const res = {
      headersSent: false,
      writeHead(code, hdrs = {}) {
        statusCode = code;
        this.headersSent = true;
        for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = v;
        return this;
      },
      write(chunk) {
        if (chunk) outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return true;
      },
      end(chunk, encodingOrCb, cb) {
        if (ended) return;
        ended = true;
        if (chunk && typeof chunk !== 'function') {
          outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        }
        const rawBody = Buffer.concat(outChunks);
        const text = rawBody.toString('utf8');
        resolveDone({
          statusCode,
          headers: resHeaders,
          body: rawBody,
          text,
          json() {
            return JSON.parse(text);
          },
        });
        const doneCb = typeof chunk === 'function' ? chunk : typeof encodingOrCb === 'function' ? encodingOrCb : cb;
        if (typeof doneCb === 'function') {
          queueMicrotask(() => {
            try { doneCb(); } catch { /* ignore */ }
          });
        }
      },
    };

    try {
      await handleRequest(req, res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, resolveHttpErrStatus(err, 400), {
          ok: false,
          ...(err?.code ? { code: err.code } : {}),
          error: err?.message || String(err),
        });
      }
    }
    return donePromise;
  };

  return {
    server,
    port: actualPort,
    origin,
    pluginOrigin: getPluginOrigin(),
    token: effectiveAuthToken,
    hostCapToken,
    hostBaseUrl: `${origin}/host/${hostCapToken}`,
    instanceId,
    startedAt,
    canary: canaryController,
    engine,
    updater,
    isManagedSidecar: () => isManagedSidecar(updaterEnv, options.managedSidecar),
    cdpBridge,
    rpcHandlers,
    getState: buildCanonicalState,
    inject,
    close,
  };
}

function isMainEntry() {
  try {
    return Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const DEV_WATCH_ENABLED = process.env.AGY_PRISM_DEV_WATCH === '1';
  // Clean in-process host script hot-reload (only enabled in dev mode via AGY_PRISM_DEV_WATCH=1;
  // never exits 0 under `restart_policy: "on-failure"`!)
  const watchedFiles = [
    join(PLUGIN_ROOT, 'src', 'host', 'wallpaper-inject.js'),
    join(PLUGIN_ROOT, 'src', 'host', 'panel-inject.js'),
    join(PLUGIN_ROOT, 'src', 'host', 'inspector-inject.js'),
  ];
  const mtimes = new Map();
  const refreshWatchedMtimes = () => {
    for (const wf of watchedFiles) {
      try {
        if (existsSync(wf)) mtimes.set(wf, statSync(wf).mtimeMs);
      } catch {
        /* ignore */
      }
    }
  };
  if (DEV_WATCH_ENABLED) refreshWatchedMtimes();

  let watchTimer = null;
  let parentWatchTimer = null;
  let instance = null;
  let shuttingDown = false;

  const pauseWatchTimer = () => {
    if (watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  };

  const stopParentWatchTimer = () => {
    if (parentWatchTimer) {
      clearInterval(parentWatchTimer);
      parentWatchTimer = null;
    }
  };

  const shutdown = ({ preserveHostDom = false } = {}) => {
    if (shuttingDown) return;
    shuttingDown = true;
    pauseWatchTimer();
    stopParentWatchTimer();
    Promise.resolve(instance?.close?.({ preserveHostDom }))
      .catch(() => {})
      .finally(() => process.exit(0));
  };

  const startWatchTimer = () => {
    if (!DEV_WATCH_ENABLED || watchTimer) return;
    refreshWatchedMtimes();
    watchTimer = setInterval(() => {
      let changed = false;
      for (const wf of watchedFiles) {
        try {
          if (!existsSync(wf)) continue;
          const cur = statSync(wf).mtimeMs;
          const prev = mtimes.get(wf) || 0;
          if (prev > 0 && cur > prev + 50) changed = true;
          mtimes.set(wf, cur);
        } catch {
          /* ignore */
        }
      }
      if (changed) {
        hostModule.getHostSkinScript?.({ reload: true });
        hostModule.getHostPanelScript?.({ reload: true });
        hostModule.getHostInspectorScript?.({ reload: true });
        void instance?.cdpBridge?.broadcastState?.({ force: true }).catch(() => {});
      }
    }, 4000);
    watchTimer.unref?.();
  };

  instance = await createPrismStudioServer({
    onBeforeSync: pauseWatchTimer,
    onRollback: startWatchTimer,
    onSuperseded: (reason) => {
      console.log(`[prism_studio] superseded (${reason || 'owner_changed'}); exiting cleanly`);
      if (shuttingDown) return;
      shuttingDown = true;
      pauseWatchTimer();
      stopParentWatchTimer();
      process.exit(0);
    },
  });
  console.log(
    `[prism_studio] listening on ${instance.origin} (media=${instance.engine.getMediaOrigin?.() || 'n/a'}, pid=${process.pid})`,
  );

  if (DEV_WATCH_ENABLED) startWatchTimer();

  const initialPpid = Number(process.ppid);
  if (instance.isManagedSidecar?.() && Number.isInteger(initialPpid) && initialPpid > 1 && isPidAlive(initialPpid)) {
    parentWatchTimer = setInterval(() => {
      if (shuttingDown) return;
      if (process.ppid !== initialPpid || !isPidAlive(initialPpid)) {
        console.log(`[prism_studio] parent pid ${initialPpid} exited; shutting down orphaned sidecar`);
        shutdown({ preserveHostDom: true });
      }
    }, 5000);
    parentWatchTimer.unref?.();
  }

  process.once('SIGINT', () => shutdown());
  process.once('SIGTERM', () => shutdown());
}
