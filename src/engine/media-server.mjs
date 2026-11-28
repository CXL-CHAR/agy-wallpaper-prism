/**
 * Loopback Media Server (`127.0.0.1:0`) with HTTP `206` Range, Virtual MP4 Faststart,
 * `scene.pkg` Video/Audio Extraction, Directory-Fenced Web Serving & Shim Injection (`media-server.mjs`)
 */

import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  closeSync,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import {
  lstat as lstatAsync,
  open as openAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, dirname, extname, join, posix, relative, resolve, sep } from 'node:path';
import { Writable } from 'node:stream';
import { createMp4VfsKit, createVirtualSegmentStream, probeMp4Metadata } from './mp4-vfs.mjs';
import {
  extractSceneAudioPayloadAsync,
  extractSceneBackgroundImageAsync,
  extractSceneImagePayload,
  extractSceneImagePayloadAsync,
  extractSceneLayerMaskAsync,
  extractScenePuppetMeshAsync,
  extractSceneVideoPayloadAsync,
  inspectSceneAudioSlice,
  inspectSceneVideoSlice,
  inspectSceneVisualPlan,
} from './pkg-scene.mjs';
import {
  buildBuiltinAuroraSvg,
  buildLiveSceneHtml,
  injectWebWallpaperHtml,
} from './runtime/web-shim.mjs';
import { cleanHostEnv } from './scanner.mjs';
import { handleLocalAssetsRequest, validateWeAssetsDir } from './we-assets.mjs';

const require = createRequire(import.meta.url);
const WEBWALLGL_ENGINE_ALLOWED_EXTS = new Set(['.js', '.mjs', '.wasm', '.map']);
let cachedWebWallGLPkgDir = '';
let cachedWebWallGLEngineVer = '';

/**
 * Resolves the installed `webwallgl` npm package directory lazily so runtime
 * installs without process restart can be picked up cleanly.
 */
export function resolveWebWallGLPkgDir() {
  if (cachedWebWallGLPkgDir && existsSync(join(cachedWebWallGLPkgDir, 'webwallgl.global.min.js'))) {
    return cachedWebWallGLPkgDir;
  }
  try {
    const pkgJsonPath = require.resolve('webwallgl/package.json');
    const pkgDir = dirname(pkgJsonPath);
    if (existsSync(join(pkgDir, 'webwallgl.global.min.js'))) {
      cachedWebWallGLPkgDir = pkgDir;
      cachedWebWallGLEngineVer = '';
      return pkgDir;
    }
  } catch { /* webwallgl not installed */ }
  return '';
}

function getWebWallGLEngineVersion(pkgDir = resolveWebWallGLPkgDir()) {
  if (!pkgDir) return '0';
  if (cachedWebWallGLEngineVer) return cachedWebWallGLEngineVer;
  try {
    const buf = readFileSync(join(pkgDir, 'webwallgl.global.min.js'));
    cachedWebWallGLEngineVer = createHash('sha256').update(buf).digest('hex').slice(0, 12);
  } catch {
    cachedWebWallGLEngineVer = '0';
  }
  return cachedWebWallGLEngineVer;
}

const MIME_BY_EXT = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.pkg': 'application/octet-stream',
  '.tex': 'application/octet-stream',
  '.mdl': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
  '.frag': 'text/plain; charset=utf-8',
  '.vert': 'text/plain; charset=utf-8',
  '.glsl': 'text/plain; charset=utf-8',
  '.hlsl': 'text/plain; charset=utf-8',
  '.h': 'text/plain; charset=utf-8',
});

const SAFE_TOKEN_RE = /^[a-zA-Z0-9_-]{1,120}$/;
const SCENE_BUFFER_CACHE_MAX_BYTES = 192 * 1024 * 1024;
const SCENE_BUFFER_CACHE_MAX_ENTRIES = 6;
const SMALL_FILE_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const SMALL_FILE_CACHE_MAX_ENTRIES = 128;
const SMALL_FILE_CACHE_MAX_SINGLE_BYTES = 512 * 1024;
const MIME_SNIFF_CACHE_MAX_ENTRIES = 512;
const REALROOT_CACHE_MAX_ENTRIES = 128;
const REALROOT_CACHE_TTL_MS = 5_000;
const REALCAND_CACHE_MAX_ENTRIES = 512;
const CONTAINER_STAT_CACHE_MAX_ENTRIES = 128;
const CONTAINER_STAT_CACHE_TTL_MS = 1_000;
const MANIFEST_CACHE_MAX_ENTRIES = 128;
const MANIFEST_CACHE_TTL_MS = 3_000;
const MSE_HEAD_PROBE_BYTES = 65536;
const MSE_TAIL_PROBE_BYTES = 262144;
const MSE_MAX_CONCURRENCY = 2;
const ANIMATABLE_PREVIEW_EXTS = new Set(['.gif', '.webp']);
const DEFAULT_OPEN_ENDED_RANGE_CAP_BYTES = 1024 * 1024; // 1 MiB bounded 206 chunks
const MAX_HEADER_RANGE_CAP_BYTES = 4 * 1024 * 1024;
export const PAYLOAD_LEDGER_MAX = 64;
export const GPU_FRAME_MAX_BYTES = 12 * 1024 * 1024;
export const GPU_FRAME_AREA_TOL = 0.05;
export const GPU_FRAME_MAX_DIM = 16384;
const GPU_FRAME_BODY_IDLE_TIMEOUT_MS = 15_000;

/**
 * Validate PNG signature (`89 50 4E 47 0D 0A 1A 0A`) and IHDR chunk dimensions (`[1..16384]`).
 * Pure 24-byte header check — returns `{ width, height, area, ar }` or `null`.
 */
export function parsePngIhdr(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (
    buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47
    || buf[4] !== 0x0d || buf[5] !== 0x0a || buf[6] !== 0x1a || buf[7] !== 0x0a
  ) {
    return null;
  }
  const ihdrLen = buf.readUInt32BE(8);
  if (ihdrLen !== 13) return null;
  if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
    return null;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width < 1 || width > GPU_FRAME_MAX_DIM || height < 1 || height > GPU_FRAME_MAX_DIM) {
    return null;
  }
  return {
    width,
    height,
    area: width * height,
    ar: (width / height).toFixed(4),
  };
}

async function readPngIhdrFromFileAsync(absPath) {
  let fh = null;
  try {
    fh = await openAsync(absPath, 'r');
    const head = Buffer.allocUnsafe(24);
    const { bytesRead } = await fh.read(head, 0, 24, 0);
    if (bytesRead < 24) return null;
    return parsePngIhdr(head);
  } catch {
    return null;
  } finally {
    if (fh) {
      try { await fh.close(); } catch { /* ignore */ }
    }
  }
}

function readRequestBodyBounded(req, maxBytes = GPU_FRAME_MAX_BYTES, timeoutMs = GPU_FRAME_BODY_IDLE_TIMEOUT_MS) {
  return new Promise((resolveBody) => {
    const rawCl = req.headers?.['content-length'];
    if (rawCl !== undefined) {
      const cl = Number(rawCl);
      if (Number.isFinite(cl) && cl > maxBytes) {
        try { req.resume?.(); } catch { /* ignore */ }
        resolveBody({ ok: false, status: 413, error: 'frame-too-large' });
        return;
      }
    }
    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onErr);
      req.removeListener('aborted', onAbort);
      resolveBody(result);
    };

    const bumpTimer = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        finish({ ok: false, status: 408, error: 'request-timeout' });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    };

    const onData = (chunk) => {
      if (settled) return;
      bumpTimer();
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        try { req.resume?.(); } catch { /* ignore */ }
        finish({ ok: false, status: 413, error: 'frame-too-large' });
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      finish({ ok: true, body: Buffer.concat(chunks, total) });
    };

    const onErr = () => {
      finish({ ok: false, status: 400, error: 'body-read-error' });
    };

    const onAbort = () => {
      finish({ ok: false, status: 499, error: 'client-aborted' });
    };

    bumpTimer();
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onErr);
    req.on('aborted', onAbort);
  });
}

let cachedBuiltinAuroraSvgBuf = null;
function getBuiltinAuroraSvgBuffer() {
  if (!cachedBuiltinAuroraSvgBuf) {
    cachedBuiltinAuroraSvgBuf = Buffer.from(buildBuiltinAuroraSvg(), 'utf8');
  }
  return cachedBuiltinAuroraSvgBuf;
}

function etagMatchesHeader(inmHeader, etag) {
  if (typeof inmHeader !== 'string' || !inmHeader || !etag) return false;
  const trimmed = inmHeader.trim();
  if (trimmed === '*' || trimmed === etag) return true;
  const normTarget = etag.replace(/^W\//i, '');
  if (!trimmed.includes(',')) {
    return trimmed.replace(/^W\//i, '') === normTarget;
  }
  const parts = trimmed.split(',');
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i].trim();
    if (part === '*' || part === etag || part.replace(/^W\//i, '') === normTarget) {
      return true;
    }
  }
  return false;
}

let cachedFfmpegResolution = null;

function resolveFfmpegCapability() {
  const envOverride = String(process.env.FFMPEG_PATH || process.env.PRISM_FFMPEG_PATH || '').trim();
  if (envOverride) {
    if (envOverride === '__none__' || envOverride === '0' || envOverride === 'false') {
      return { available: false, bin: '' };
    }
    try {
      if (existsSync(envOverride) && statSync(envOverride).isFile()) {
        return { available: true, bin: envOverride };
      }
    } catch { /* fall through */ }
    return { available: false, bin: '' };
  }
  if (cachedFfmpegResolution) return cachedFfmpegResolution;

  const exeNames = process.platform === 'win32' ? ['ffmpeg.exe', 'ffmpeg.cmd', 'ffmpeg.bat'] : ['ffmpeg'];
  const pathDirs = String(process.env.PATH || process.env.Path || '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const exe of exeNames) {
      try {
        const cand = join(dir.trim().replace(/^"+|"+$/g, ''), exe);
        if (existsSync(cand) && statSync(cand).isFile()) {
          cachedFfmpegResolution = { available: true, bin: cand };
          return cachedFfmpegResolution;
        }
      } catch { /* ignore inaccessible PATH entry */ }
    }
  }
  cachedFfmpegResolution = { available: false, bin: '' };
  return cachedFfmpegResolution;
}

let cachedHwH264Encoder = null;
let hwH264ProbeInflight = null;

/** Lazily probe hardware H.264 encoders (`h264_nvenc` -> `h264_qsv` -> `h264_amf`) once, falling back to `libx264`. */
export async function resolveHwH264EncoderAsync(ffmpegBin = '') {
  if (cachedHwH264Encoder) return cachedHwH264Encoder;
  const bin = ffmpegBin || resolveFfmpegCapability().bin;
  if (!bin) {
    cachedHwH264Encoder = 'libx264';
    return cachedHwH264Encoder;
  }
  if (hwH264ProbeInflight) return hwH264ProbeInflight;

  hwH264ProbeInflight = (async () => {
    for (const enc of ['h264_nvenc', 'h264_qsv', 'h264_amf']) {
      const ok = await new Promise((resolveProbe) => {
        execFile(
          bin,
          ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.04', '-frames:v', '1', '-c:v', enc, '-f', 'null', '-'],
          { timeout: 2500, windowsHide: true, env: cleanHostEnv() },
          (err) => resolveProbe(!err),
        );
      });
      if (ok) {
        cachedHwH264Encoder = enc;
        return enc;
      }
    }
    cachedHwH264Encoder = 'libx264';
    return cachedHwH264Encoder;
  })().finally(() => {
    hwH264ProbeInflight = null;
  });
  return hwH264ProbeInflight;
}

function detectMseCodecInBuffer(slice) {
  if (!slice || slice.length === 0) return '';
  if (slice.includes('hvc1')) return 'video/mp4; codecs="hvc1.1.6.L120.90"';
  if (slice.includes('hev1') || slice.includes('hvcC')) return 'video/mp4; codecs="hev1.1.6.L120.90"';
  if (slice.includes('av01')) return 'video/mp4; codecs="av01.0.08M.08"';
  if (slice.includes('vp09')) return 'video/mp4; codecs="vp09.00.41.08"';
  // Strictly match `avcC` (present only inside moov/stsd), never `avc1`, so non-faststart
  // HEVC/multi-track MP4 headers whose `ftyp` lists `avc1` do not short-circuit tail scanning.
  if (slice.includes('avcC')) return 'video/mp4; codecs="avc1.640028"';
  return '';
}

function mapCodecFourCcToMseMime(codec) {
  const c = String(codec || '').trim();
  if (c === 'hvc1') return 'video/mp4; codecs="hvc1.1.6.L120.90"';
  if (c === 'hev1') return 'video/mp4; codecs="hev1.1.6.L120.90"';
  if (c === 'av01') return 'video/mp4; codecs="av01.0.08M.08"';
  if (c === 'vp09') return 'video/mp4; codecs="vp09.00.41.08"';
  if (c === 'avc1' || c === 'avc3') return 'video/mp4; codecs="avc1.640028"';
  return '';
}

export function probeMseVideoMime(absPath) {
  let fd = -1;
  try {
    fd = openSync(absPath, 'r');
    const st = fstatSync(fd);
    const fileSize = st.size || 0;
    if (fileSize <= 0) return 'video/mp4; codecs="avc1.640028"';

    // Tier 1: first 64 KiB (zero extra disk reads for faststart MP4s)
    const headLen = Math.min(fileSize, MSE_HEAD_PROBE_BYTES);
    const headBuf = Buffer.allocUnsafe(headLen);
    const headRead = readSync(fd, headBuf, 0, headLen, 0);
    const headHit = detectMseCodecInBuffer(headBuf.subarray(0, headRead));
    if (headHit) return headHit;

    // Tier 2: trailing 256 KiB (covers non-faststart MP4s with moov at EOF)
    if (fileSize > MSE_HEAD_PROBE_BYTES) {
      const tailLen = Math.min(MSE_TAIL_PROBE_BYTES, Math.max(0, fileSize - MSE_HEAD_PROBE_BYTES + 8));
      const tailOffset = fileSize - tailLen;
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = readSync(fd, tailBuf, 0, tailLen, tailOffset);
      const tailHit = detectMseCodecInBuffer(tailBuf.subarray(0, tailRead));
      if (tailHit) return tailHit;
    }
  } catch {
    /* fall through to Tier 3 / H.264 default */
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }

  // Tier 3: oversized moov (> 256 KiB) fallback via top-level box metadata probe
  try {
    const meta = probeMp4Metadata(absPath);
    const metaHit = mapCodecFourCcToMseMime(meta?.codec);
    if (metaHit) return metaHit;
  } catch {
    /* fall back to H.264 High profile */
  }

  return 'video/mp4; codecs="avc1.640028"';
}

export function mimeForPath(filePath, fallback = 'application/octet-stream') {
  const ext = extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || fallback;
}

function detectSniffedImageMime(hdr, n, fallbackMime) {
  if (n >= 12 && hdr[0] === 0x52 && hdr[1] === 0x49 && hdr[2] === 0x46 && hdr[3] === 0x46
    && hdr[8] === 0x57 && hdr[9] === 0x45 && hdr[10] === 0x42 && hdr[11] === 0x50) {
    return 'image/webp';
  }
  if (n >= 4 && hdr[0] === 0x89 && hdr[1] === 0x50 && hdr[2] === 0x4e && hdr[3] === 0x47) return 'image/png';
  if (n >= 3 && hdr[0] === 0xff && hdr[1] === 0xd8 && hdr[2] === 0xff) return 'image/jpeg';
  if (n >= 4 && hdr[0] === 0x47 && hdr[1] === 0x49 && hdr[2] === 0x46 && hdr[3] === 0x38) return 'image/gif';
  if (n >= 2 && hdr[0] === 0x42 && hdr[1] === 0x4d) return 'image/bmp';
  return fallbackMime;
}

const mimeSniffCache = new Map(); // `${absPath}|${size}|${mtimeMs}` -> mime

async function sniffImageMimeAsync(absPath, fallbackMime, st = null) {
  const cacheKey = st ? `${absPath}|${st.size}|${Math.trunc(st.mtimeMs)}` : '';
  if (cacheKey && mimeSniffCache.has(cacheKey)) {
    const hit = mimeSniffCache.get(cacheKey);
    mimeSniffCache.delete(cacheKey);
    mimeSniffCache.set(cacheKey, hit);
    return hit;
  }
  let fh = null;
  let detected = fallbackMime;
  try {
    fh = await openAsync(absPath, 'r');
    const hdr = Buffer.allocUnsafe(12);
    const { bytesRead } = await fh.read(hdr, 0, 12, 0);
    detected = detectSniffedImageMime(hdr, bytesRead, fallbackMime);
  } catch { /* ignore */ } finally {
    if (fh) {
      try { await fh.close(); } catch { /* ignore */ }
    }
  }
  if (cacheKey) {
    mimeSniffCache.set(cacheKey, detected);
    while (mimeSniffCache.size > MIME_SNIFF_CACHE_MAX_ENTRIES) {
      const oldest = mimeSniffCache.keys().next().value;
      mimeSniffCache.delete(oldest);
    }
  }
  return detected;
}

const realRootCache = new Map(); // absRoot -> { realRoot, expiresAt }
const realCandCache = new Map(); // `${candidate}|${dev}:${ino}:${mtimeMs}` -> realCand

async function getCachedRealRootAsync(absRoot) {
  const key = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
  const now = Date.now();
  const cached = realRootCache.get(key);
  if (cached && cached.expiresAt > now) {
    realRootCache.delete(key);
    realRootCache.set(key, cached);
    return cached.realRoot;
  }
  const realRoot = typeof realpathAsync.native === 'function'
    ? await realpathAsync.native(absRoot)
    : await realpathAsync(absRoot);
  realRootCache.set(key, { realRoot, expiresAt: now + REALROOT_CACHE_TTL_MS });
  while (realRootCache.size > REALROOT_CACHE_MAX_ENTRIES) {
    const oldest = realRootCache.keys().next().value;
    realRootCache.delete(oldest);
  }
  return realRoot;
}

/**
 * Strictly resolve a relative request path inside `rootDir` asynchronously, failing closed
 * on any traversal, null byte, or symlink escaping outside `realpath(rootDir)`.
 */
async function resolveWebAssetPathAsync(rootDir, subSegments) {
  if (!rootDir || !Array.isArray(subSegments) || subSegments.length === 0) {
    return { status: 404, absPath: null };
  }
  const decodedSegs = [];
  for (const rawSeg of subSegments) {
    let seg = '';
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return { status: 403, absPath: null };
    }
    if (!seg || seg === '.') continue;
    if (seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return { status: 403, absPath: null };
    }
    decodedSegs.push(seg);
  }
  if (decodedSegs.length === 0) return { status: 404, absPath: null };

  const absRoot = resolve(rootDir);
  let realRoot;
  try {
    realRoot = await getCachedRealRootAsync(absRoot);
  } catch {
    return { status: 404, absPath: null };
  }

  const candidate = resolve(realRoot, ...decodedSegs);
  const relCheck = relative(
    process.platform === 'win32' ? realRoot.toLowerCase() : realRoot,
    process.platform === 'win32' ? candidate.toLowerCase() : candidate,
  );
  if (!relCheck || relCheck.startsWith('..') || relCheck.includes(`..${sep}`)) {
    return { status: 403, absPath: null };
  }

  let lst;
  try {
    lst = await lstatAsync(candidate);
  } catch {
    return { status: 404, absPath: null };
  }

  if (lst.isSymbolicLink()) {
    return { status: 403, absPath: null };
  }
  if (!lst.isFile()) {
    return { status: 404, absPath: null };
  }

  try {
    const rpKey = `${candidate}|${lst.dev}:${lst.ino}:${Math.trunc(lst.mtimeMs)}`;
    let realCand = realCandCache.get(rpKey);
    if (realCand) {
      realCandCache.delete(rpKey);
      realCandCache.set(rpKey, realCand);
    } else {
      realCand = typeof realpathAsync.native === 'function'
        ? await realpathAsync.native(candidate)
        : await realpathAsync(candidate);
      realCandCache.set(rpKey, realCand);
      while (realCandCache.size > REALCAND_CACHE_MAX_ENTRIES) {
        const oldest = realCandCache.keys().next().value;
        realCandCache.delete(oldest);
      }
    }
    const rLow = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const cLow = process.platform === 'win32' ? realCand.toLowerCase() : realCand;
    if (cLow !== rLow && !cLow.startsWith(rLow + sep)) {
      return { status: 403, absPath: null };
    }
    return { status: 200, absPath: realCand, stat: lst, relPosix: decodedSegs.join('/') };
  } catch {
    return { status: 403, absPath: null };
  }
}

function resolveProxyOriginBase(req) {
  const raw = String(req.headers['x-prism-proxy-base'] || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  return /^plugin:\/\/[a-z0-9._-]+(?::\d+)?\/media-proxy$/i.test(raw) ? raw : '';
}

export function tokenForWallpaperId(id) {
  const s = String(id || '').trim();
  if (SAFE_TOKEN_RE.test(s)) return s;
  return `tok-${createHash('sha1').update(s).digest('hex').slice(0, 20)}`;
}

function encodeUrlSubpath(relPosix) {
  return String(relPosix || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * Detect any path traversal attempt in raw URL BEFORE `new URL(...)` collapses `..` segments!
 */
export function hasRawTraversalAttempt(rawUrl) {
  if (typeof rawUrl !== 'string') return true;
  const qIdx = rawUrl.indexOf('?');
  const pathPart = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  if (pathPart.includes('\0') || pathPart.includes('\\')) return true;

  let decoded = pathPart;
  try {
    decoded = decodeURIComponent(pathPart);
  } catch {
    return true;
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return true;

  // Check both raw and decoded segments for `.` traversal (`..`)
  for (const candidate of [pathPart, decoded]) {
    const segs = candidate.split('/');
    for (const seg of segs) {
      if (seg === '..' || seg.toLowerCase() === '%2e%2e' || seg.toLowerCase() === '.%2e' || seg.toLowerCase() === '%2e.') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strictly resolve a relative request path inside `rootDir`, failing closed (`null`) on
 * any traversal, null byte, or symlink escaping outside `realpathSync(rootDir)`.
 */
function resolveWebAssetPath(rootDir, subSegments) {
  if (!rootDir || !Array.isArray(subSegments) || subSegments.length === 0) {
    return { status: 404, absPath: null };
  }
  const decodedSegs = [];
  for (const rawSeg of subSegments) {
    let seg = '';
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return { status: 403, absPath: null };
    }
    if (!seg || seg === '.') continue;
    if (seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return { status: 403, absPath: null };
    }
    decodedSegs.push(seg);
  }
  if (decodedSegs.length === 0) return { status: 404, absPath: null };

  const absRoot = resolve(rootDir);
  let realRoot;
  try {
    realRoot = typeof realpathSync.native === 'function' ? realpathSync.native(absRoot) : realpathSync(absRoot);
  } catch {
    return { status: 404, absPath: null };
  }

  const candidate = resolve(realRoot, ...decodedSegs);
  const relCheck = relative(
    process.platform === 'win32' ? realRoot.toLowerCase() : realRoot,
    process.platform === 'win32' ? candidate.toLowerCase() : candidate,
  );
  if (!relCheck || relCheck.startsWith('..') || relCheck.includes(`..${sep}`)) {
    return { status: 403, absPath: null };
  }

  if (!existsSync(candidate)) {
    return { status: 404, absPath: null };
  }

  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink()) {
      return { status: 403, absPath: null };
    }
    const realCand = typeof realpathSync.native === 'function' ? realpathSync.native(candidate) : realpathSync(candidate);
    const rLow = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const cLow = process.platform === 'win32' ? realCand.toLowerCase() : realCand;
    if (cLow !== rLow && !cLow.startsWith(rLow + sep)) {
      return { status: 403, absPath: null };
    }
    if (!lst.isFile()) {
      return { status: 404, absPath: null };
    }
    return { status: 200, absPath: realCand, relPosix: decodedSegs.join('/') };
  } catch {
    return { status: 403, absPath: null };
  }
}

/**
 * Parse HTTP `Range: bytes=start-end` header against `totalSize`.
 * Returns `null` if no Range header, `{ valid: false }` for 416, or `{ valid: true, start, end }`.
 */
export function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader || typeof rangeHeader !== 'string') return null;
  if (totalSize <= 0) return { valid: false };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return { valid: false };

  const startStr = m[1];
  const endStr = m[2];
  if (startStr === '' && endStr === '') return { valid: false };

  let start;
  let end;
  let openEnded = false;
  if (startStr === '') {
    // Suffix byte-range-spec: bytes=-500
    const suffixLen = Number(endStr);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) return { valid: false };
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startStr);
    openEnded = endStr === '';
    end = openEnded ? totalSize - 1 : Number(endStr);
    if (!Number.isInteger(start) || !Number.isInteger(end)) return { valid: false };
    if (start < 0 || start >= totalSize || start > end) return { valid: false };
    end = Math.min(end, totalSize - 1);
  }
  return { valid: true, start, end, openEnded };
}

export function buildVideoStageHtml({ mediaSrc, audioSrc = '', posterSrc = '', sid = '', cfg = {} } = {}) {
  const fitCss = cfg.fit === 'center' ? 'none' : String(cfg.fit || 'cover');
  const posX = Number.isFinite(Number(cfg.layerPosX)) ? Number(cfg.layerPosX) : 50;
  const posY = Number.isFinite(Number(cfg.layerPosY)) ? Number(cfg.layerPosY) : 50;
  const rate = Number.isFinite(Number(cfg.playbackRate)) ? Math.max(0.25, Math.min(2, Number(cfg.playbackRate))) : 1;
  const wantLoop = !(cfg.rotationEnabled && cfg.rotationTrigger === 'videoEnd');
  const initState = {
    sid: String(sid || ''),
    mediaSrc: String(mediaSrc || ''),
    audioSrc: String(audioSrc || ''),
    posterSrc: String(posterSrc || ''),
    paused: Boolean(cfg.paused),
    muted: cfg.audioEnabled != null ? !cfg.audioEnabled : Boolean(cfg.muted ?? true),
    volume: Number.isFinite(Number(cfg.volume)) ? Math.max(0, Math.min(1, Number(cfg.volume))) : 0.5,
    playbackRate: rate,
    loop: wantLoop,
    fit: fitCss,
    pos: `${posX}% ${posY}%`,
  };
  const safeInit = JSON.stringify(initState).replace(/</g, '\\u003c');
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<style>
  html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent;}
  video{position:fixed;inset:0;width:100%;height:100%;display:block;object-fit:${fitCss};object-position:${posX}% ${posY}%;filter: none; will-change: auto; background: transparent;}
</style>
</head>
<body translate="no" data-no-translate="true" data-ag-no-i18n="1">
<video id="v" class="agy-prism-video-el" translate="no" data-no-translate="true" data-ag-no-i18n="1" autoplay muted playsinline preload="auto" disablepictureinpicture></video>
<script>
try { window.__agyDomTranslatorInitialized = true; } catch (_) {}
(function(){
  var S=${safeInit};
  var v=document.getElementById('v');
  var a=null;
  var priming=true;
  var readySent=false;
  var effectiveEnd=0;
  var lastT=-1;
  var lastFrames=-1;
  var lastCheckAt=0;
  var stallTicks=0;
  var audioClockFallback=false;
  var audioCtx=null;
  var mediaAudioSrc=null;
  var audioGain=null;
  var rvfcActive=false;
  var rvfcCount=0;
  var ensureWebAudioRoute=function(){
    if(mediaAudioSrc&&audioCtx&&audioGain){
      try{if(audioCtx.state==='suspended')audioCtx.resume().catch(function(){});}catch(_){}
      return true;
    }
    var AC=window.AudioContext||window.webkitAudioContext;
    if(typeof AC!=='function')return false;
    try{
      if(!audioCtx)audioCtx=new AC();
      if(!mediaAudioSrc)mediaAudioSrc=audioCtx.createMediaElementSource(v);
      if(!audioGain){
        audioGain=audioCtx.createGain();
        mediaAudioSrc.connect(audioGain);
        audioGain.connect(audioCtx.destination);
      }
      if(audioCtx.state==='suspended')audioCtx.resume().catch(function(){});
      return true;
    }catch(_){
      return false;
    }
  };
  var syncWebAudioGain=function(){
    if(!audioGain||!audioCtx)return;
    try{
      var wantSound=!S.paused&&!S.muted&&!audioClockFallback&&S.volume>0.005;
      var targetVol=wantSound?Math.max(0,Math.min(1,Number(S.volume)||0)):0;
      audioGain.gain.value=targetVol;
      if(S.paused&&audioCtx.state==='running')audioCtx.suspend().catch(function(){});
      else if(wantSound&&audioCtx.state==='suspended')audioCtx.resume().catch(function(){});
    }catch(_){}
  };
  var post=function(ev,extra){
    try{
      if(window.parent&&window.parent!==window){
        window.parent.postMessage(Object.assign({type:'prism-video-stage',event:ev,sid:S.sid},extra||{}),'*');
      }
    }catch(_){}
  };
  v.crossOrigin='anonymous';
  v.defaultMuted=true;
  v.muted=true;
  v.playsInline=true;
  v.autoplay=true;
  v.preload='auto';
  v.loop=Boolean(S.loop);
  v.playbackRate=S.playbackRate||1;
  if(S.posterSrc)v.poster=S.posterSrc;
  var audioLoaded=false;
  if(S.audioSrc){
    a=document.createElement('audio');
    a.loop=true;
    a.preload='none';
    document.body.appendChild(a);
  }
  var armRvfc=function(){
    if(typeof v.requestVideoFrameCallback!=='function'||rvfcActive)return;
    rvfcActive=true;
    var onF=function(){
      rvfcCount+=1;
      if(!document.hidden&&!S.paused){
        try{v.requestVideoFrameCallback(onF);return;}catch(_){}
      }
      rvfcActive=false;
    };
    try{v.requestVideoFrameCallback(onF);}catch(_){rvfcActive=false;}
  };
  var syncAudio=function(){
    if(!a)return;
    try{
      var wantSound=!S.paused&&!S.muted&&S.volume>0.005;
      a.volume=S.muted?0:Math.max(0,Math.min(1,Number(S.volume)||0));
      a.muted=Boolean(S.muted);
      if(!wantSound){
        if(audioLoaded)a.pause();
        return;
      }
      if(!audioLoaded&&S.audioSrc){
        audioLoaded=true;
        a.preload='auto';
        a.src=S.audioSrc;
      }
      a.play().catch(function(){});
    }catch(_){}
  };
  var tryUnmute=function(force){
    if(S.muted||S.volume<=0.005)return;
    if(audioClockFallback&&!force)return;
    if(force)audioClockFallback=false;
    try{
      var routed=ensureWebAudioRoute();
      v.volume=routed?1:Math.max(0,Math.min(1,Number(S.volume)||0));
      v.muted=false;
      syncWebAudioGain();
      var p=v.play();
      if(p&&typeof p.then==='function'){
        p.catch(function(){v.muted=true;syncWebAudioGain();v.play().catch(function(){});});
      }
    }catch(_){v.muted=true;syncWebAudioGain();}
  };
  var syncPlayback=function(forceUnmute){
    try{
      if(S.fit)v.style.objectFit=S.fit;
      if(S.pos)v.style.objectPosition=S.pos;
      if(Number.isFinite(S.playbackRate)&&Math.abs(v.playbackRate-S.playbackRate)>0.01)v.playbackRate=S.playbackRate;
      v.loop=Boolean(S.loop);
      v.volume=mediaAudioSrc?1:Math.max(0,Math.min(1,Number(S.volume)||0));
      if(S.paused){
        if(priming&&v.readyState<2){
          v.muted=true;
          if(v.paused)v.play().catch(function(){});
        }else if(!v.paused){
          v.pause();
        }
      }else{
        if(S.muted||S.volume<=0.005||audioClockFallback){
          v.muted=true;
        }
        if(v.paused){
          var wantUnmute=!S.muted&&S.volume>0.005&&!audioClockFallback;
          if(wantUnmute)v.muted=true;
          var p=v.play();
          if(p&&typeof p.then==='function'){
            p.then(function(){if(wantUnmute)tryUnmute(false);},function(){v.muted=true;syncWebAudioGain();v.play().catch(function(){});});
          }
        }else if((forceUnmute||v.muted)&&!S.muted&&S.volume>0.005&&(!audioClockFallback||forceUnmute)){
          tryUnmute(Boolean(forceUnmute));
        }
      }
      syncWebAudioGain();
      syncAudio();
    }catch(_){}
  };
  var onDecoded=function(){
    if(readySent)return;
    if(v.readyState<2||!(v.videoWidth>0))return;
    readySent=true;
    priming=false;
    syncPlayback(false);
    armRvfc();
    post('ready',{videoWidth:v.videoWidth,videoHeight:v.videoHeight,duration:Number.isFinite(v.duration)?v.duration:0});
  };
  var onEndOrWrap=function(){
    if(!S.loop){
      post('ended',{});
    }else{
      try{
        v.currentTime=0;
        if(!S.paused)v.play().catch(function(){});
      }catch(_){}
    }
  };
  v.addEventListener('loadedmetadata',function(){if(v.paused)syncPlayback(false);});
  v.addEventListener('loadeddata',onDecoded);
  v.addEventListener('canplay',function(){if(v.paused)syncPlayback(false);onDecoded();});
  v.addEventListener('playing',function(){onDecoded();armRvfc();});
  v.addEventListener('timeupdate',function(){
    onDecoded();
    if(effectiveEnd>0&&!v.seeking&&v.currentTime>=effectiveEnd)onEndOrWrap();
  });
  v.addEventListener('ended',onEndOrWrap);
  v.addEventListener('error',function(){post('error',{code:v.error?v.error.code:0});});
  if(typeof v.requestVideoFrameCallback==='function'){
    try{v.requestVideoFrameCallback(onDecoded);}catch(_){}
  }
  window.addEventListener('message',function(ev){
    var m=ev&&ev.data;
    if(!m||typeof m!=='object')return;
    if(m.type!=='prism-video-ctl'&&m.type!=='we-lifecycle')return;
    if(m.sid&&S.sid&&m.sid!==S.sid)return;
    if(typeof m.paused==='boolean')S.paused=m.paused;
    if(typeof m.muted==='boolean')S.muted=m.muted;
    if(typeof m.volume==='number'&&Number.isFinite(m.volume))S.volume=Math.max(0,Math.min(1,m.volume));
    if(typeof m.playbackRate==='number'&&Number.isFinite(m.playbackRate))S.playbackRate=Math.max(0.25,Math.min(2,m.playbackRate));
    if(typeof m.loop==='boolean')S.loop=m.loop;
    if(typeof m.fit==='string'&&m.fit)S.fit=m.fit;
    if(typeof m.pos==='string'&&m.pos)S.pos=m.pos;
    syncPlayback(Boolean(m.unmute));
  });
  setInterval(function(){
    if(document.hidden||S.paused){stallTicks=0;lastT=-1;lastFrames=-1;lastCheckAt=0;return;}
    if(priming||v.readyState<1||v.seeking)return;
    if(v.ended&&!S.loop){stallTicks=0;return;}
    if(v.paused&&!v.ended){syncPlayback(false);lastT=Number(v.currentTime||0);lastCheckAt=Date.now();return;}
    var now=Date.now();
    var curT=Number(v.currentTime||0);
    var dur=Number(v.duration);
    var q=typeof v.getVideoPlaybackQuality==='function'?v.getVideoPlaybackQuality():null;
    var curF=q&&typeof q.totalVideoFrames==='number'?q.totalVideoFrames:rvfcCount;
    var moved=lastT<0||Math.abs(curT-lastT)>0.002||(lastFrames>=0&&curF>lastFrames);
    if(moved){
      stallTicks=0;
      lastT=curT;
      lastFrames=curF;
      lastCheckAt=now;
      return;
    }
    if(lastCheckAt>0&&(now-lastCheckAt)<900)return;
    lastCheckAt=now;
    stallTicks+=1;
    if(stallTicks>=2&&Number.isFinite(dur)&&dur>1.2&&curT>=dur-0.75){
      if(curT>0.8&&(!effectiveEnd||curT<effectiveEnd))effectiveEnd=Math.max(0.5,curT-0.06);
      stallTicks=0;
      lastT=0;
      lastFrames=curF;
      onEndOrWrap();
      return;
    }
    if(!v.muted&&stallTicks>=2&&v.readyState>=2){
      audioClockFallback=true;
      stallTicks=0;
      try{v.muted=true;syncWebAudioGain();v.play().catch(function(){});}catch(_){}
      post('audio-clock-fallback',{currentTime:curT});
      lastT=curT;
      lastFrames=curF;
      return;
    }
    if(stallTicks>=5){
      stallTicks=0;
      try{
        var resumeT=Number.isFinite(dur)&&dur>2&&curT<dur-0.75?curT:0;
        v.load();
        v.muted=Boolean(S.muted||S.volume<=0.005||audioClockFallback);
        syncWebAudioGain();
        if(resumeT>0.05)v.currentTime=resumeT;
        v.play().catch(function(){v.muted=true;syncWebAudioGain();v.play().catch(function(){});});
      }catch(_){}
      lastT=-1;
      lastFrames=-1;
      return;
    }else if(stallTicks>=3){
      try{
        var kickT=Number.isFinite(dur)&&dur>1.5&&curT<dur-0.75?Math.min(dur-0.1,curT+0.04):0;
        v.currentTime=kickT;
        v.play().catch(function(){});
        lastT=Number(v.currentTime||kickT);
        lastFrames=curF;
        return;
      }catch(_){}
    }
    lastT=curT;
    lastFrames=curF;
  },1200);
  window.addEventListener('pagehide',function(){
    try{if(audioCtx&&audioCtx.state!=='closed')audioCtx.close().catch(function(){});}catch(_){}
  });
  v.src=S.mediaSrc;
  syncPlayback(false);
})();
</script>
</body>
</html>`;
}

export async function createMediaServer(opts = {}) {
  const host = '127.0.0.1';
  const requestedPort = Number.isInteger(opts.port) && opts.port >= 0 ? opts.port : 0;
  const keepAlive = Boolean(opts.keepAlive);
  let runtimeContextGetter = typeof opts.getRuntimeContext === 'function'
    ? opts.getRuntimeContext
    : () => ({ config: {}, userProps: {} });
  const cacheDirGetter = typeof opts.getCacheDir === 'function'
    ? opts.getCacheDir
    : () => (typeof opts.cacheDir === 'string' ? opts.cacheDir : '');
  let weAssetsDirGetter = typeof opts.getWeAssetsDir === 'function'
    ? opts.getWeAssetsDir
    : () => (typeof opts.weAssetsDir === 'string' ? opts.weAssetsDir : '');
  const isWeAssetsAvailable = () => Boolean(validateWeAssetsDir(weAssetsDirGetter()));

  const vfsKit = createMp4VfsKit();
  const registry = new Map(); // token -> entry
  const sockets = new Set();
  const activeStreams = new Set();
  const activeStreamTokens = new Map(); // stream -> { token, isPreview }
  const activeProcs = new Set();
  const activeMseHandles = new Set(); // { ff, killFf, res, token } in FIFO insertion order
  let activeWallpaperToken = '';
  const sceneTokenAborts = new Map(); // token -> AbortController
  const SCENE_EXTRACT_MAX_CONCURRENCY = 2;
  let sceneExtractActive = 0;
  const sceneExtractQueue = []; // { token, signal, run, resolve }

  // Bounded LRU for extracted `scene.pkg` MP4 / audio buffers
  const scenePayloadCache = new Map();
  let sceneCacheBytes = 0;

  // Bounded LRU payload transfer progress ledger for `/scene-files/<token>/*` (max 64 tokens)
  const payloadLedger = new Map();
  const payloadOpen = new Map();
  let payloadTransferSeq = 0;

  function payloadEntry(tok) {
    const key = String(tok || '');
    let entry = payloadLedger.get(key);
    if (!entry) {
      entry = {
        served: 0,
        size: 0,
        active: 0,
        transfers: 0,
        completed: 0,
        startedAt: 0,
        lastByteAt: 0,
        lastEndAt: 0,
      };
      payloadLedger.set(key, entry);
      while (payloadLedger.size > PAYLOAD_LEDGER_MAX) {
        const oldest = payloadLedger.keys().next();
        if (oldest.done) break;
        payloadLedger.delete(oldest.value);
      }
    } else {
      payloadLedger.delete(key);
      payloadLedger.set(key, entry);
    }
    return entry;
  }

  function payloadBegin(tok, size) {
    const entry = payloadEntry(tok);
    const id = ++payloadTransferSeq;
    entry.active += 1;
    entry.transfers += 1;
    entry.size = Math.max(entry.size, Number(size) || 0);
    if (!entry.startedAt) entry.startedAt = Date.now();
    payloadOpen.set(id, { entry, settled: false });
    return id;
  }

  function payloadBytes(id, n) {
    const open = payloadOpen.get(id);
    if (!open || !n) return;
    open.entry.served += n;
    open.entry.lastByteAt = Date.now();
  }

  function payloadSettle(id, completed) {
    const open = payloadOpen.get(id);
    if (!open || open.settled) return;
    open.settled = true;
    payloadOpen.delete(id);
    open.entry.active = Math.max(0, open.entry.active - 1);
    open.entry.lastEndAt = Date.now();
    if (completed) open.entry.completed += 1;
  }

  function getPayloadProgress(tok) {
    const key = String(tok || '');
    const entry = key ? payloadLedger.get(key) : null;
    if (!entry) {
      return {
        ok: false,
        token: key,
        served: 0,
        size: 0,
        active: 0,
        transfers: 0,
        completed: 0,
        startedAt: 0,
        lastByteAt: 0,
        lastEndAt: 0,
      };
    }
    return {
      ok: true,
      token: key,
      served: entry.served,
      size: entry.size,
      active: entry.active,
      transfers: entry.transfers,
      completed: entry.completed,
      startedAt: entry.startedAt,
      lastByteAt: entry.lastByteAt,
      lastEndAt: entry.lastEndAt,
    };
  }

  // Serialized per-slot write/delete lock for `<cacheDir>/scene-frames/<hash>_gpu.png`
  const gpuFrameLocks = new Map();

  function resolveGpuFrameSlot(tok, entry) {
    const baseCache = cacheDirGetter() || join(tmpdir(), 'agy-wallpaper-prism-cache');
    const frameDir = join(baseCache, 'scene-frames');
    const anchor = String(entry?._fs?.sceneContainerAbs || entry?._fs?.projectDir || entry?.id || tok);
    const hash = createHash('sha256').update(`lf2|${tok}|${anchor}`).digest('hex').slice(0, 24);
    return {
      frameDir,
      hash,
      gpuPath: join(frameDir, `${hash}_gpu.png`),
    };
  }

  function runSerializedGpuSlot(gpuPath, taskFn) {
    const prev = gpuFrameLocks.get(gpuPath) || Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => taskFn());
    gpuFrameLocks.set(gpuPath, next);
    return next.finally(() => {
      if (gpuFrameLocks.get(gpuPath) === next) {
        gpuFrameLocks.delete(gpuPath);
      }
    });
  }

  // On-demand disk-cached video frame thumbnails via ffmpeg (concurrency-capped & deduplicated)
  const THUMB_MAX_CONCURRENCY = 3;
  const THUMB_FAIL_TTL_MS = 5 * 60 * 1000;
  const thumbInflight = new Map();
  const thumbFailedAt = new Map();
  const thumbQueue = [];
  let thumbActive = 0;
  let serverClosed = false;

  function computeVideoThumbPath(videoAbs) {
    try {
      const lst = lstatSync(videoAbs);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      const st = statSync(videoAbs);
      const baseCache = cacheDirGetter() || join(tmpdir(), 'agy-wallpaper-prism-cache');
      const thumbDir = join(baseCache, 'thumbs');
      const hash = createHash('sha1')
        .update(`${videoAbs}|${st.size}|${Math.floor(st.mtimeMs)}`)
        .digest('hex')
        .slice(0, 24);
      return { thumbDir, hash, outPath: join(thumbDir, `${hash}.jpg`) };
    } catch {
      return null;
    }
  }

  function hasVideoThumbReadyOrCapable(videoAbs) {
    const cap = resolveFfmpegCapability();
    if (cap.available) return true;
    const loc = computeVideoThumbPath(videoAbs);
    if (!loc) return false;
    try {
      return existsSync(loc.outPath) && statSync(loc.outPath).size > 0;
    } catch {
      return false;
    }
  }

  function runThumbSlot(taskFn) {
    if (serverClosed) return Promise.resolve(null);
    return new Promise((resolveSlot) => {
      const launch = () => {
        if (serverClosed) {
          resolveSlot(null);
          return;
        }
        thumbActive += 1;
        Promise.resolve()
          .then(taskFn)
          .then(resolveSlot, () => resolveSlot(null))
          .finally(() => {
            thumbActive = Math.max(0, thumbActive - 1);
            if (!serverClosed && thumbQueue.length > 0 && thumbActive < THUMB_MAX_CONCURRENCY) {
              const next = thumbQueue.shift();
              if (next) next();
            }
          });
      };
      if (thumbActive < THUMB_MAX_CONCURRENCY) launch();
      else thumbQueue.push(launch);
    });
  }

  function execFfmpegFrame(bin, videoAbs, seekSec, outPath) {
    return new Promise((resolveExec) => {
      const args = [
        '-nostdin',
        '-hide_banner',
        '-loglevel', 'error',
        '-y',
        ...(seekSec > 0 ? ['-ss', String(seekSec)] : []),
        '-i', videoAbs,
        '-frames:v', '1',
        '-vf', 'scale=480:-2:flags=fast_bilinear',
        '-q:v', '4',
        outPath,
      ];
      execFile(
        bin,
        args,
        {
          timeout: 12000,
          windowsHide: true,
          env: cleanHostEnv(),
          stdio: ['ignore', 'ignore', 'pipe'],
        },
        (err) => {
          if (err) {
            if (err.code === 'ENOENT') {
              cachedFfmpegResolution = { available: false, bin: '' };
              resolveExec({ ok: false, enoent: true });
              return;
            }
            resolveExec({ ok: false, enoent: false });
            return;
          }
          try {
            const st = statSync(outPath);
            resolveExec({ ok: st.isFile() && st.size > 0, enoent: false });
          } catch {
            resolveExec({ ok: false, enoent: false });
          }
        },
      );
    });
  }

  function ensureVideoThumb(videoAbs, durationSec = 0) {
    const loc = computeVideoThumbPath(videoAbs);
    if (!loc) return Promise.resolve(null);
    const { thumbDir, hash, outPath } = loc;

    try {
      if (existsSync(outPath) && statSync(outPath).size > 0) {
        return Promise.resolve(outPath);
      }
    } catch { /* regenerate */ }

    const cap = resolveFfmpegCapability();
    if (!cap.available || !cap.bin || serverClosed) {
      return Promise.resolve(null);
    }

    const failedTs = thumbFailedAt.get(hash);
    if (failedTs && Date.now() - failedTs < THUMB_FAIL_TTL_MS) {
      return Promise.resolve(null);
    }

    if (thumbInflight.has(hash)) {
      return thumbInflight.get(hash);
    }

    const job = runThumbSlot(async () => {
      if (serverClosed) return null;
      try {
        mkdirSync(thumbDir, { recursive: true });
      } catch {
        return null;
      }
      const dur = Number(durationSec) || 0;
      const primarySeek = dur >= 12 ? 5 : dur >= 3 ? 2 : 0;
      const tmpPath = join(thumbDir, `${hash}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp.jpg`);

      let res1 = await execFfmpegFrame(cap.bin, videoAbs, primarySeek, tmpPath);
      if (!res1.ok && !res1.enoent && primarySeek > 0 && !serverClosed) {
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
        res1 = await execFfmpegFrame(cap.bin, videoAbs, 0, tmpPath);
      }

      if (!res1.ok) {
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
        thumbFailedAt.set(hash, Date.now());
        return null;
      }

      try {
        renameSync(tmpPath, outPath);
        thumbFailedAt.delete(hash);
        return outPath;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
          try {
            if (existsSync(outPath)) unlinkSync(outPath);
            renameSync(tmpPath, outPath);
            thumbFailedAt.delete(hash);
            return outPath;
          } catch { /* fall through */ }
        }
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
        return existsSync(outPath) ? outPath : null;
      }
    }).finally(() => {
      thumbInflight.delete(hash);
    });

    thumbInflight.set(hash, job);
    return job;
  }

  function computeStaticPreviewPath(previewAbs) {
    try {
      const lst = lstatSync(previewAbs);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      const st = statSync(previewAbs);
      const baseCache = cacheDirGetter() || join(tmpdir(), 'agy-wallpaper-prism-cache');
      const thumbDir = join(baseCache, 'thumbs');
      const hash = createHash('sha1')
        .update(`${previewAbs}|${st.size}|${Math.floor(st.mtimeMs)}`)
        .digest('hex')
        .slice(0, 24);
      return { thumbDir, hash, outPath: join(thumbDir, `${hash}.static.jpg`) };
    } catch {
      return null;
    }
  }

  function ensureStaticPreviewThumb(previewAbs) {
    const loc = computeStaticPreviewPath(previewAbs);
    if (!loc) return Promise.resolve(null);
    const { thumbDir, hash, outPath } = loc;
    const slotKey = `static:${hash}`;

    try {
      if (existsSync(outPath) && statSync(outPath).size > 0) {
        return Promise.resolve(outPath);
      }
    } catch { /* regenerate */ }

    const cap = resolveFfmpegCapability();
    if (!cap.available || !cap.bin || serverClosed) {
      return Promise.resolve(null);
    }

    const failedTs = thumbFailedAt.get(slotKey);
    if (failedTs && Date.now() - failedTs < THUMB_FAIL_TTL_MS) {
      return Promise.resolve(null);
    }

    if (thumbInflight.has(slotKey)) {
      return thumbInflight.get(slotKey);
    }

    const job = runThumbSlot(async () => {
      if (serverClosed) return null;
      try {
        mkdirSync(thumbDir, { recursive: true });
      } catch {
        return null;
      }
      const tmpPath = join(thumbDir, `${hash}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp.static.jpg`);
      const res1 = await execFfmpegFrame(cap.bin, previewAbs, 0, tmpPath);
      if (!res1.ok) {
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
        thumbFailedAt.set(slotKey, Date.now());
        return null;
      }
      try {
        renameSync(tmpPath, outPath);
        thumbFailedAt.delete(slotKey);
        return outPath;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
          try {
            if (existsSync(outPath)) unlinkSync(outPath);
            renameSync(tmpPath, outPath);
            thumbFailedAt.delete(slotKey);
            return outPath;
          } catch { /* fall through */ }
        }
        try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
        return existsSync(outPath) ? outPath : null;
      }
    }).finally(() => {
      thumbInflight.delete(slotKey);
    });

    thumbInflight.set(slotKey, job);
    return job;
  }

  const sceneFilePathCache = new Map();
  const sceneExtractInflight = new Map();
  const sceneVisualPlanCache = new Map();
  const sceneSliceCache = new Map();
  const smallFileCache = new Map(); // `${absPath}|${size}|${mtimeMs}` -> Buffer
  const smallFileInflight = new Map(); // key -> Promise<Buffer | null>
  let smallFileCacheBytes = 0;
  const containerStatCache = new Map(); // absPath -> { mtimeTag, expiresAt }
  const manifestCheckCache = new Map(); // projectDir -> { ok, expiresAt }
  const SCENE_FILE_CACHE_MAX_ENTRIES = 96;
  const SCENE_PLAN_CACHE_MAX_ENTRIES = 64;

  async function getMtimeTagAsync(absPath) {
    if (!absPath) return '0';
    const now = Date.now();
    const cached = containerStatCache.get(absPath);
    if (cached && cached.expiresAt > now) {
      return cached.mtimeTag;
    }
    let mtimeTag = '0';
    try {
      const st = await statAsync(absPath);
      mtimeTag = String(Math.trunc(st.mtimeMs));
    } catch { /* ignore */ }
    containerStatCache.delete(absPath);
    containerStatCache.set(absPath, { mtimeTag, expiresAt: now + CONTAINER_STAT_CACHE_TTL_MS });
    while (containerStatCache.size > CONTAINER_STAT_CACHE_MAX_ENTRIES) {
      const oldest = containerStatCache.keys().next().value;
      containerStatCache.delete(oldest);
    }
    return mtimeTag;
  }

  async function hasWebWallGLManifestAsync(projectDir) {
    if (!projectDir) return false;
    const now = Date.now();
    const cached = manifestCheckCache.get(projectDir);
    if (cached && cached.expiresAt > now) {
      return cached.ok;
    }
    let ok = false;
    for (const name of ['project.json', 'scene.pkg', 'scene.json']) {
      try {
        await statAsync(join(projectDir, name));
        ok = true;
        break;
      } catch { /* try next */ }
    }
    manifestCheckCache.delete(projectDir);
    manifestCheckCache.set(projectDir, { ok, expiresAt: now + MANIFEST_CACHE_TTL_MS });
    while (manifestCheckCache.size > MANIFEST_CACHE_MAX_ENTRIES) {
      const oldest = manifestCheckCache.keys().next().value;
      manifestCheckCache.delete(oldest);
    }
    return ok;
  }

  async function readSmallFileCachedAsync(absPath, st) {
    const cacheKey = `${absPath}|${st.size}|${Math.trunc(st.mtimeMs)}`;
    const cached = smallFileCache.get(cacheKey);
    if (cached) {
      smallFileCache.delete(cacheKey);
      smallFileCache.set(cacheKey, cached);
      return cached;
    }
    const flying = smallFileInflight.get(cacheKey);
    if (flying) return flying;

    const job = readFileAsync(absPath)
      .then((buf) => {
        if (!buf || serverClosed) return buf || null;
        if (buf.byteLength <= SMALL_FILE_CACHE_MAX_SINGLE_BYTES) {
          while (
            smallFileCache.size > 0
            && (
              smallFileCache.size >= SMALL_FILE_CACHE_MAX_ENTRIES
              || smallFileCacheBytes + buf.byteLength > SMALL_FILE_CACHE_MAX_BYTES
            )
          ) {
            const [oldestKey, oldestBuf] = smallFileCache.entries().next().value;
            smallFileCache.delete(oldestKey);
            smallFileCacheBytes = Math.max(0, smallFileCacheBytes - (oldestBuf?.byteLength || 0));
          }
          smallFileCache.set(cacheKey, buf);
          smallFileCacheBytes += buf.byteLength;
        }
        return buf;
      })
      .catch(() => null)
      .finally(() => {
        smallFileInflight.delete(cacheKey);
      });
    smallFileInflight.set(cacheKey, job);
    return job;
  }

  function getCachedSceneVisualPlan(containerAbs, mtimeTag) {
    const key = `${containerAbs}|${mtimeTag}`;
    if (sceneVisualPlanCache.has(key)) {
      const hit = sceneVisualPlanCache.get(key);
      sceneVisualPlanCache.delete(key);
      sceneVisualPlanCache.set(key, hit);
      return hit;
    }
    const plan = inspectSceneVisualPlan(containerAbs);
    sceneVisualPlanCache.set(key, plan || null);
    while (sceneVisualPlanCache.size > SCENE_PLAN_CACHE_MAX_ENTRIES) {
      const oldest = sceneVisualPlanCache.keys().next().value;
      sceneVisualPlanCache.delete(oldest);
    }
    return plan;
  }

  function getCachedSceneSlice(containerAbs, mtimeTag, kind) {
    const key = `${containerAbs}|${mtimeTag}|${kind}`;
    if (sceneSliceCache.has(key)) {
      const hit = sceneSliceCache.get(key);
      sceneSliceCache.delete(key);
      sceneSliceCache.set(key, hit);
      return hit;
    }
    const slice = kind === 'vid'
      ? inspectSceneVideoSlice(containerAbs)
      : inspectSceneAudioSlice(containerAbs);
    sceneSliceCache.set(key, slice || null);
    while (sceneSliceCache.size > SCENE_PLAN_CACHE_MAX_ENTRIES) {
      const oldest = sceneSliceCache.keys().next().value;
      sceneSliceCache.delete(oldest);
    }
    return slice || null;
  }

  function getCachedSceneBuffer(cacheKey, loaderFn) {
    const fileHit = sceneFilePathCache.get(cacheKey);
    if (fileHit && fileHit.absPath && existsSync(fileHit.absPath)) {
      sceneFilePathCache.delete(cacheKey);
      sceneFilePathCache.set(cacheKey, fileHit);
      return fileHit;
    }
    const hit = scenePayloadCache.get(cacheKey);
    if (hit) {
      scenePayloadCache.delete(cacheKey);
      scenePayloadCache.set(cacheKey, hit);
      return hit;
    }
    const loaded = loaderFn();
    if (!loaded) return null;
    if (loaded.kind === 'file' && loaded.absPath) {
      sceneFilePathCache.set(cacheKey, loaded);
      while (sceneFilePathCache.size > SCENE_FILE_CACHE_MAX_ENTRIES) {
        const oldest = sceneFilePathCache.keys().next().value;
        sceneFilePathCache.delete(oldest);
      }
      return loaded;
    }
    if (loaded.kind === 'buffer' && loaded.bytes && loaded.bytes.byteLength <= SCENE_BUFFER_CACHE_MAX_BYTES) {
      while (
        scenePayloadCache.size > 0
        && (
          scenePayloadCache.size >= SCENE_BUFFER_CACHE_MAX_ENTRIES
          || sceneCacheBytes + loaded.bytes.byteLength > SCENE_BUFFER_CACHE_MAX_BYTES
        )
      ) {
        const [oldestKey, oldestVal] = scenePayloadCache.entries().next().value;
        scenePayloadCache.delete(oldestKey);
        sceneCacheBytes = Math.max(0, sceneCacheBytes - (oldestVal.bytes?.byteLength || 0));
      }
      scenePayloadCache.set(cacheKey, loaded);
      sceneCacheBytes += loaded.bytes.byteLength;
    }
    return loaded;
  }

  function getTokenAbortController(token) {
    const tok = String(token || '').trim();
    if (!tok) return new AbortController();
    let ac = sceneTokenAborts.get(tok);
    if (!ac || ac.signal.aborted) {
      ac = new AbortController();
      sceneTokenAborts.set(tok, ac);
    }
    return ac;
  }

  function drainSceneExtractQueue() {
    while (sceneExtractActive < SCENE_EXTRACT_MAX_CONCURRENCY && sceneExtractQueue.length > 0 && !serverClosed) {
      const task = sceneExtractQueue.shift();
      if (!task) continue;
      if (task.signal?.aborted || (task.token && activeWallpaperToken && task.token !== activeWallpaperToken)) {
        try { task.resolve(null); } catch { /* ignore */ }
        continue;
      }
      sceneExtractActive += 1;
      Promise.resolve()
        .then(() => task.run())
        .then(task.resolve, () => task.resolve(null))
        .finally(() => {
          sceneExtractActive = Math.max(0, sceneExtractActive - 1);
          drainSceneExtractQueue();
        });
    }
  }

  function enqueueSceneExtract(token, signal, fn) {
    if (serverClosed || signal?.aborted) return Promise.resolve(null);
    if (token && activeWallpaperToken && token !== activeWallpaperToken) return Promise.resolve(null);
    return new Promise((resolveTask) => {
      const item = { token: String(token || ''), signal, run: fn, resolve: resolveTask };
      if (activeWallpaperToken && item.token === activeWallpaperToken) {
        let insertAt = sceneExtractQueue.findIndex((q) => q.token !== activeWallpaperToken);
        if (insertAt < 0) insertAt = sceneExtractQueue.length;
        sceneExtractQueue.splice(insertAt, 0, item);
      } else {
        sceneExtractQueue.push(item);
      }
      drainSceneExtractQueue();
    });
  }

  async function getOrExtractScenePayloadAsync(cacheKey, asyncLoaderFn, { token = '' } = {}) {
    const fileHit = sceneFilePathCache.get(cacheKey);
    if (fileHit && fileHit.absPath) {
      try {
        await statAsync(fileHit.absPath);
        sceneFilePathCache.delete(cacheKey);
        sceneFilePathCache.set(cacheKey, fileHit);
        return fileHit;
      } catch {
        sceneFilePathCache.delete(cacheKey);
      }
    }
    const hit = scenePayloadCache.get(cacheKey);
    if (hit) {
      scenePayloadCache.delete(cacheKey);
      scenePayloadCache.set(cacheKey, hit);
      return hit;
    }
    if (token && activeWallpaperToken && token !== activeWallpaperToken) {
      return null;
    }
    if (sceneExtractInflight.has(cacheKey)) {
      return sceneExtractInflight.get(cacheKey);
    }
    const ac = token ? getTokenAbortController(token) : null;
    const signal = ac ? ac.signal : null;
    const job = enqueueSceneExtract(token, signal, () => asyncLoaderFn(signal))
      .then((loaded) => {
        if (!loaded || signal?.aborted) return null;
        if (token && activeWallpaperToken && token !== activeWallpaperToken) return null;
        if (loaded.kind === 'file' && loaded.absPath) {
          sceneFilePathCache.set(cacheKey, loaded);
          while (sceneFilePathCache.size > SCENE_FILE_CACHE_MAX_ENTRIES) {
            const oldest = sceneFilePathCache.keys().next().value;
            sceneFilePathCache.delete(oldest);
          }
          return loaded;
        }
        if (loaded.kind === 'buffer' && loaded.bytes && loaded.bytes.byteLength <= SCENE_BUFFER_CACHE_MAX_BYTES) {
          while (
            scenePayloadCache.size > 0
            && (
              scenePayloadCache.size >= SCENE_BUFFER_CACHE_MAX_ENTRIES
              || sceneCacheBytes + loaded.bytes.byteLength > SCENE_BUFFER_CACHE_MAX_BYTES
            )
          ) {
            const [oldestKey, oldestVal] = scenePayloadCache.entries().next().value;
            scenePayloadCache.delete(oldestKey);
            sceneCacheBytes = Math.max(0, sceneCacheBytes - (oldestVal.bytes?.byteLength || 0));
          }
          scenePayloadCache.set(cacheKey, loaded);
          sceneCacheBytes += loaded.bytes.byteLength;
        }
        return loaded;
      })
      .finally(() => {
        sceneExtractInflight.delete(cacheKey);
      });
    sceneExtractInflight.set(cacheKey, job);
    return job;
  }

  function setCorsHeaders(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, If-None-Match, If-Modified-Since');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified, X-Prism-Mse-Mime, X-Prism-Animated-Preview, X-WE-GPU, X-WE-GPU-W, X-WE-GPU-H, X-WE-GPU-AR');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    res.setHeader('Timing-Allow-Origin', '*');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  function sendJson(req, res, status, obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(body);
  }

  function pipeTrackedStream(stream, req, res, { token = '', isPreview = false, payloadId = 0 } = {}) {
    activeStreams.add(stream);
    if (token) activeStreamTokens.set(stream, { token, isPreview: Boolean(isPreview) });
    let cleaned = false;
    const dropStream = () => {
      activeStreams.delete(stream);
      activeStreamTokens.delete(stream);
    };
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      dropStream();
      try { stream.destroy(); } catch { /* ignore */ }
    };
    req.on('aborted', cleanup);
    res.on('close', () => {
      if (!res.writableEnded) cleanup();
      else dropStream();
    });
    stream.on('error', () => {
      dropStream();
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      try { res.end(); } catch { /* ignore */ }
    });
    stream.on('end', dropStream);
    stream.pipe(res);
    if (payloadId) {
      stream.on('data', (chunk) => {
        try {
          if (chunk && chunk.length) payloadBytes(payloadId, chunk.length);
        } catch { /* ledger errors never break streaming */ }
      });
    }
  }

  function resolveOpenEndedRangeCap(req, defaultCap = 0) {
    const rawHdr = Number(req.headers['x-prism-range-cap']);
    if (Number.isInteger(rawHdr) && rawHdr >= 65536) {
      return Math.min(rawHdr, MAX_HEADER_RANGE_CAP_BYTES);
    }
    return Number.isInteger(defaultCap) && defaultCap > 0 ? defaultCap : 0;
  }

  function serveBufferWithRange(req, res, bytes, mime, etag = '', { cacheControl = 'public, max-age=300', maxOpenEndedRangeBytes = 0 } = {}) {
    const buf = Buffer.isBuffer(bytes)
      ? bytes
      : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const totalSize = buf.length;
    const headers = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
    };
    if (etag) {
      headers.ETag = etag;
      if (!req.headers.range && etagMatchesHeader(req.headers['if-none-match'], etag)) {
        res.writeHead(304, headers);
        res.end();
        return;
      }
    }

    const range = parseByteRange(req.headers.range, totalSize);
    if (range && !range.valid) {
      res.writeHead(416, {
        ...headers,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }

    if (range && range.valid) {
      const cap = resolveOpenEndedRangeCap(req, maxOpenEndedRangeBytes);
      const end = range.openEnded && cap > 0 ? Math.min(range.end, range.start + cap - 1) : range.end;
      const slice = buf.subarray(range.start, end + 1);
      res.writeHead(206, {
        ...headers,
        'Content-Range': `bytes ${range.start}-${end}/${totalSize}`,
        'Content-Length': slice.length,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(slice);
      return;
    }

    res.writeHead(200, {
      ...headers,
      'Content-Length': totalSize,
    });
    if (req.method === 'HEAD') res.end();
    else res.end(buf);
  }

  async function serveFileWithRange(
    req,
    res,
    absPath,
    {
      useMp4Vfs = false,
      sessionKey = '',
      cacheControl = 'public, max-age=300',
      extraHeaders = null,
      maxOpenEndedRangeBytes = 0,
      sliceOffset = 0,
      sliceLength = 0,
      mimeOverride = '',
      token = '',
      isPreview = false,
      knownStat = null,
      trackPayload = false,
    } = {},
  ) {
    let st = knownStat;
    if (!st) {
      try {
        const lst = await lstatAsync(absPath);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          if (!res.headersSent && !res.writableEnded && !res.destroyed) {
            sendJson(req, res, 403, { error: 'Symbolic links and non-files are forbidden' });
          }
          return;
        }
        st = lst;
      } catch {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          sendJson(req, res, 404, { error: 'Media file not found' });
        }
        return;
      }
    }
    if (res.headersSent || res.writableEnded || res.destroyed) return;

    const isSlice = Number.isInteger(sliceLength) && sliceLength > 0;
    if (isSlice && (!Number.isInteger(sliceOffset) || sliceOffset < 0 || sliceOffset + sliceLength > st.size)) {
      sendJson(req, res, 416, { error: 'Requested slice out of bounds' });
      return;
    }

    const baseMime = mimeOverride || mimeForPath(absPath);
    const mime = !isSlice && baseMime.startsWith('image/')
      ? await sniffImageMimeAsync(absPath, baseMime, st)
      : baseMime;
    if (res.headersSent || res.writableEnded || res.destroyed) return;

    const ext = extname(absPath).toLowerCase();
    const isMp4Media = mime === 'video/mp4' || ext === '.mp4' || ext === '.m4v' || ext === '.mov';
    const vfsVariant = useMp4Vfs && isMp4Media
      ? (isSlice
          ? vfsKit.pinnedFaststartSliceVariant(absPath, sliceOffset, sliceLength, sessionKey || `${absPath}:${sliceOffset}`)
          : vfsKit.pinnedFaststartVariant(absPath, sessionKey || absPath))
      : null;
    const rawSize = isSlice ? sliceLength : st.size;
    const layout = vfsVariant || { kind: 'plain', absPath, size: rawSize, sliceOffset: isSlice ? sliceOffset : 0 };

    const totalSize = layout.kind === 'virtual' ? layout.size : rawSize;
    const etag = isSlice
      ? `"${totalSize.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}-${sliceOffset.toString(16)}-${layout.kind === 'virtual' ? 'svfs' : 'sraw'}"`
      : `"${totalSize.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}-${layout.kind === 'virtual' ? 'vfs' : 'raw'}"`;

    const baseHeaders = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': cacheControl,
      ETag: etag,
      'Last-Modified': st.mtime.toUTCString(),
      ...(extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {}),
    };

    const inm = req.headers['if-none-match'];
    const ims = req.headers['if-modified-since'];
    const imsMs = typeof ims === 'string' && ims.trim() ? Date.parse(ims) : NaN;
    const notModifiedByEtag = etagMatchesHeader(inm, etag);
    const notModifiedByDate = Number.isFinite(imsMs) && Math.floor(st.mtimeMs / 1000) <= Math.floor(imsMs / 1000);
    if (!req.headers.range && (notModifiedByEtag || (!inm && notModifiedByDate))) {
      res.writeHead(304, baseHeaders);
      res.end();
      return;
    }

    const range = parseByteRange(req.headers.range, totalSize);
    if (range && !range.valid) {
      res.writeHead(416, {
        ...baseHeaders,
        'Content-Range': `bytes */${totalSize}`,
        'Content-Length': 0,
      });
      res.end();
      return;
    }

    const cap = resolveOpenEndedRangeCap(req, maxOpenEndedRangeBytes);
    const start = range ? range.start : 0;
    const rawEnd = range ? range.end : Math.max(0, totalSize - 1);
    const end = range && range.openEnded && cap > 0 ? Math.min(rawEnd, start + cap - 1) : rawEnd;
    const contentLength = totalSize === 0 ? 0 : (end - start + 1);
    const status = range ? 206 : 200;
    const headers = {
      ...baseHeaders,
      'Content-Length': contentLength,
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${totalSize}` } : {}),
    };

    if (req.method === 'HEAD' || totalSize === 0) {
      res.writeHead(status, headers);
      res.end();
      return;
    }

    let payloadId = 0;
    if (trackPayload && token && contentLength > 0) {
      payloadId = payloadBegin(token, contentLength);
      res.once('finish', () => payloadSettle(payloadId, true));
      res.once('close', () => payloadSettle(payloadId, Boolean(res.writableFinished)));
    }

    if (layout.kind === 'plain' && !isSlice && totalSize <= SMALL_FILE_CACHE_MAX_SINGLE_BYTES) {
      const buf = await readSmallFileCachedAsync(absPath, st);
      if (res.headersSent || res.writableEnded || res.destroyed) {
        if (payloadId) payloadSettle(payloadId, false);
        return;
      }
      if (buf && buf.byteLength === totalSize) {
        const outBuf = range ? buf.subarray(start, end + 1) : buf;
        if (payloadId) payloadBytes(payloadId, outBuf.length);
        res.writeHead(status, headers);
        res.end(outBuf);
        return;
      }
    }

    res.writeHead(status, headers);
    const baseOff = isSlice ? sliceOffset : 0;
    const stream = layout.kind === 'virtual'
      ? createVirtualSegmentStream(absPath, layout, start, end)
      : createReadStream(absPath, { start: baseOff + start, end: baseOff + end, highWaterMark: 512 * 1024 });
    pipeTrackedStream(stream, req, res, { token, isPreview, payloadId });
  }

  async function resolveMseVideoSourceAsync(entry, token) {
    const fsMeta = entry?._fs || {};
    const isSceneSource = entry?.kind === 'scene' || (!fsMeta.primaryAbs && Boolean(fsMeta.hasSceneVideo));
    if (isSceneSource) {
      if (!fsMeta.sceneContainerAbs) {
        return { status: 404, error: 'No scene container for MSE fMP4 stream' };
      }
      const mtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
      const cacheDir = cacheDirGetter() || join(tmpdir(), 'agy-wallpaper-prism-cache');
      const payload = await getOrExtractScenePayloadAsync(
        `vid:${token}:${mtimeTag}:disk`,
        () => extractSceneVideoPayloadAsync(fsMeta.sceneContainerAbs, { cacheDir }).catch(() => null),
        { token },
      );
      if (!payload || payload.kind !== 'file' || !payload.absPath) {
        return { status: 404, error: 'Scene embedded video could not be materialized to disk for MSE fMP4' };
      }
      try {
        const lst = await lstatAsync(payload.absPath);
        if (lst.isSymbolicLink() || !lst.isFile()) {
          return { status: 403, error: 'Symbolic links and non-files are forbidden' };
        }
      } catch {
        return { status: 404, error: 'Extracted scene video file not found' };
      }
      return { status: 200, absPath: payload.absPath };
    }

    if (!fsMeta.primaryAbs) {
      return { status: 404, error: 'No primary video file for MSE fMP4 stream' };
    }
    try {
      const lst = await lstatAsync(fsMeta.primaryAbs);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { status: 403, error: 'Symbolic links and non-files are forbidden' };
      }
    } catch {
      return { status: 404, error: 'Media file not found' };
    }
    return { status: 200, absPath: fsMeta.primaryAbs };
  }

  let origin = '';

  const handleRequest = async (req, res) => {
    setCorsHeaders(res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'PUT' && method !== 'DELETE') {
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return;
    }

    const rawUrl = req.url || '/';
    if (hasRawTraversalAttempt(rawUrl)) {
      sendJson(req, res, 403, { error: 'Forbidden: path traversal blocked' });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, 'http://127.0.0.1');
    } catch {
      sendJson(req, res, 400, { error: 'Malformed URL' });
      return;
    }

    const parts = parsedUrl.pathname.split('/').filter(Boolean);
    if (parts.length === 0 || (parts.length === 1 && parts[0] === 'health')) {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return;
      }
      sendJson(req, res, 200, {
        ok: true,
        entries: registry.size,
        origin,
        activeMseStreams: activeMseHandles.size,
      });
      return;
    }

    if (parts[0] === 'scene-payload-progress') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return;
      }
      let targetToken = parsedUrl.searchParams.get('token') || '';
      if (!targetToken && parts[1]) {
        try {
          targetToken = decodeURIComponent(parts[1]);
        } catch {
          sendJson(req, res, 400, { ok: false, error: 'Malformed media token' });
          return;
        }
      }
      sendJson(req, res, 200, getPayloadProgress(targetToken));
      return;
    }

    if (parts[0] === 'api' && parts[1] === 'local-assets') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return;
      }
      await handleLocalAssetsRequest(req, res, {
        getAssetsDir: weAssetsDirGetter,
        sendJson,
        serveFileWithRange,
      }).catch(() => {
        if (!res.headersSent && !res.writableEnded && !res.destroyed) {
          sendJson(req, res, 500, { error: 'WE local assets handler failed' });
        }
      });
      return;
    }

    if (parts[0] === 'scene-live' && parts[1] === 'engine') {
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(req, res, 405, { error: 'Method Not Allowed' });
        return;
      }
      const pkgDir = resolveWebWallGLPkgDir();
      if (!pkgDir) {
        sendJson(req, res, 404, { error: 'webwallgl engine package not installed' });
        return;
      }
      const subParts = parts.slice(2);
      const resolved = await resolveWebAssetPathAsync(pkgDir, subParts);
      if (resolved.status === 403) {
        sendJson(req, res, 403, { error: 'Forbidden: path outside webwallgl package' });
        return;
      }
      if (resolved.status !== 200 || !resolved.absPath) {
        sendJson(req, res, 404, { error: 'WebWallGL engine asset not found' });
        return;
      }
      if (!WEBWALLGL_ENGINE_ALLOWED_EXTS.has(extname(resolved.absPath).toLowerCase())) {
        sendJson(req, res, 403, { error: 'Forbidden: disallowed webwallgl engine file type' });
        return;
      }
      await serveFileWithRange(req, res, resolved.absPath, {
        useMp4Vfs: false,
        cacheControl: 'private, max-age=0, must-revalidate',
        knownStat: resolved.stat,
      });
      return;
    }

    const route = parts[0];
    if (route !== 'scene-frame-cache' && method !== 'GET' && method !== 'HEAD') {
      sendJson(req, res, 405, { error: 'Method Not Allowed' });
      return;
    }

    let token = '';
    if (parts[1]) {
      try {
        token = decodeURIComponent(parts[1]);
      } catch {
        sendJson(req, res, 400, { error: 'Malformed media token' });
        return;
      }
    }
    const entry = token ? registry.get(token) : null;

    // Security: even for unknown tokens on `/web/` or `/scene-files/`, traversal was caught above;
    // missing token returns 404.
    if (!entry) {
      sendJson(req, res, 404, { error: 'Unknown media token' });
      return;
    }

    const fsMeta = entry._fs || {};

    if (route === 'scene-frame') {
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene-frame request' });
        return;
      }
      const slot = resolveGpuFrameSlot(token, entry);
      let st = null;
      try {
        const lst = await lstatAsync(slot.gpuPath);
        if (!lst.isSymbolicLink() && lst.isFile()) st = lst;
      } catch { /* missing */ }
      if (!st) {
        sendJson(req, res, 404, { ok: false, error: 'no-frame' });
        return;
      }
      const dim = await readPngIhdrFromFileAsync(slot.gpuPath);
      if (!dim) {
        sendJson(req, res, 404, { ok: false, error: 'no-frame' });
        return;
      }
      const etag = `"gpu-${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}-${dim.width}x${dim.height}"`;
      const gpuHeaders = {
        'X-WE-GPU': '1',
        'X-WE-GPU-W': String(dim.width),
        'X-WE-GPU-H': String(dim.height),
        'X-WE-GPU-AR': dim.ar,
        ETag: etag,
        'Cache-Control': 'no-cache',
      };
      if (method === 'HEAD') {
        res.writeHead(204, gpuHeaders);
        res.end();
        return;
      }
      if (etagMatchesHeader(req.headers['if-none-match'], etag)) {
        res.writeHead(304, {
          ...gpuHeaders,
          'Content-Type': 'image/png',
          'Last-Modified': st.mtime.toUTCString(),
        });
        res.end();
        return;
      }
      res.writeHead(200, {
        ...gpuHeaders,
        'Content-Type': 'image/png',
        'Content-Length': st.size,
        'Last-Modified': st.mtime.toUTCString(),
      });
      pipeTrackedStream(createReadStream(slot.gpuPath), req, res, { token, isPreview: false });
      return;
    }

    if (route === 'scene-frame-cache') {
      const slot = resolveGpuFrameSlot(token, entry);
      if (method === 'DELETE') {
        const delRes = await runSerializedGpuSlot(slot.gpuPath, async () => {
          try {
            await unlinkAsync(slot.gpuPath);
            return { status: 200, payload: { ok: true, deleted: true } };
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              return { status: 200, payload: { ok: true, deleted: false } };
            }
            return {
              status: 500,
              payload: { ok: false, deleted: false, error: String(err?.message || err) },
            };
          }
        });
        sendJson(req, res, delRes.status, delRes.payload);
        return;
      }
      if (method !== 'PUT') {
        sendJson(req, res, 405, { ok: false, error: 'Method Not Allowed' });
        return;
      }
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { ok: false, error: 'Wallpaper switch superseded stale scene-frame-cache write' });
        return;
      }
      const bodyRes = await readRequestBodyBounded(req, GPU_FRAME_MAX_BYTES);
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { ok: false, error: 'Wallpaper switch superseded stale scene-frame-cache write' });
        return;
      }
      if (!bodyRes.ok) {
        sendJson(req, res, bodyRes.status, {
          ok: false,
          error: bodyRes.error,
          ...(bodyRes.status === 413 ? { maxBytes: GPU_FRAME_MAX_BYTES } : {}),
        });
        return;
      }
      const dim = parsePngIhdr(bodyRes.body);
      if (!dim) {
        sendJson(req, res, 415, { ok: false, error: 'invalid-png' });
        return;
      }
      const writeRes = await runSerializedGpuSlot(slot.gpuPath, async () => {
        const existingDim = await readPngIhdrFromFileAsync(slot.gpuPath);
        if (existingDim && existingDim.area >= dim.area * (1 - GPU_FRAME_AREA_TOL)) {
          return {
            status: 409,
            payload: {
              ok: false,
              error: 'frame-smaller',
              existing: { width: existingDim.width, height: existingDim.height, area: existingDim.area },
              incoming: { width: dim.width, height: dim.height, area: dim.area },
            },
          };
        }
        mkdirSync(slot.frameDir, { recursive: true });
        const tmpPath = `${slot.gpuPath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
        try {
          await writeFileAsync(tmpPath, bodyRes.body);
          await renameAsync(tmpPath, slot.gpuPath);
        } catch (err) {
          try { await unlinkAsync(tmpPath); } catch { /* ignore */ }
          return {
            status: 500,
            payload: { ok: false, error: String(err?.message || err) },
          };
        }
        return {
          status: 200,
          payload: {
            ok: true,
            width: dim.width,
            height: dim.height,
            area: dim.area,
            bytes: bodyRes.body.length,
          },
        };
      });
      sendJson(req, res, writeRes.status, writeRes.payload);
      return;
    }

    if (route === 'media') {
      if (!fsMeta.primaryAbs) {
        sendJson(req, res, 404, { error: 'No primary media file for item' });
        return;
      }
      await serveFileWithRange(req, res, fsMeta.primaryAbs, {
        useMp4Vfs: true,
        sessionKey: `${token}:${parsedUrl.searchParams.get('s') || 'main'}`,
        cacheControl: 'no-store',
        token,
      });
      return;
    }

    if (route === 'mse-fmp4') {
      if (req.method !== 'HEAD' && activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale MSE stream' });
        return;
      }
      const transcodeH264 = (parsedUrl.searchParams.get('transcode') || '').trim().toLowerCase() === 'h264';
      resolveMseVideoSourceAsync(entry, token)
        .then(async (src) => {
          if (res.writableEnded || res.destroyed) return;
          if (req.method !== 'HEAD' && activeWallpaperToken && token !== activeWallpaperToken) {
            sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale MSE stream' });
            return;
          }
          if (src.status !== 200 || !src.absPath) {
            sendJson(req, res, src.status || 404, { error: src.error || 'No video file for MSE fMP4 stream' });
            return;
          }
          const cap = resolveFfmpegCapability();
          if (!cap.available || !cap.bin) {
            sendJson(req, res, 501, { error: 'ffmpeg is not available for MSE fMP4 remuxing' });
            return;
          }
          const mseMime = transcodeH264 ? 'video/mp4; codecs="avc1.640028"' : probeMseVideoMime(src.absPath);
          const mseHeaders = {
            'Content-Type': 'video/mp4',
            'X-Prism-Mse-Mime': mseMime,
            'Cache-Control': 'no-store',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Expose-Headers': 'X-Prism-Mse-Mime',
          };
          if (req.method === 'HEAD') {
            res.writeHead(200, mseHeaders);
            res.end();
            return;
          }
          while (activeMseHandles.size >= MSE_MAX_CONCURRENCY) {
            const oldest = activeMseHandles.values().next().value;
            if (!oldest) break;
            oldest.killFf();
            try { if (!oldest.res.writableEnded) oldest.res.end(); } catch { /* ignore */ }
          }

          const buildTranscodeArgs = (encoderName) => {
            let vCodecArgs;
            if (encoderName === 'h264_nvenc') {
              vCodecArgs = ['-c:v', 'h264_nvenc', '-preset', 'p1', '-cq', '22', '-b:v', '0'];
            } else if (encoderName === 'h264_qsv') {
              vCodecArgs = ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '22'];
            } else if (encoderName === 'h264_amf') {
              vCodecArgs = ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '22', '-qp_p', '22'];
            } else {
              vCodecArgs = ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '22'];
            }
            return [
              '-nostdin',
              '-hide_banner',
              '-loglevel', 'error',
              '-i', src.absPath,
              '-map', '0:v:0',
              ...vCodecArgs,
              '-pix_fmt', 'yuv420p',
              '-vf', "scale='min(2560,iw)':-2",
              '-an',
              '-f', 'mp4',
              '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
              'pipe:1',
            ];
          };

          const remuxArgs = [
            '-nostdin',
            '-hide_banner',
            '-loglevel', 'error',
            '-i', src.absPath,
            '-map', '0:v:0',
            '-c:v', 'copy',
            '-an',
            '-f', 'mp4',
            '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
            'pipe:1',
          ];

          const chosenEnc = transcodeH264 ? await resolveHwH264EncoderAsync(cap.bin) : '';
          if (res.writableEnded || res.destroyed) return;

          const runFfmpegAttempt = (encoderName) => {
            const ffArgs = transcodeH264 ? buildTranscodeArgs(encoderName) : remuxArgs;
            const ff = spawn(
              cap.bin,
              ffArgs,
              {
                windowsHide: true,
                env: cleanHostEnv(),
                stdio: ['ignore', 'pipe', 'ignore'],
              },
            );
            let killed = false;
            let emittedBytes = false;
            let fellBackToCpu = false;
            let mseHandle = null;
            const cleanupMseTracking = () => {
              activeProcs.delete(ff);
              if (mseHandle) activeMseHandles.delete(mseHandle);
            };
            const killFf = () => {
              if (killed) return;
              killed = true;
              cleanupMseTracking();
              try {
                if (!ff.killed && ff.exitCode === null) {
                  ff.kill('SIGKILL');
                }
              } catch { /* ignore */ }
              try { ff.stdout?.destroy(); } catch { /* ignore */ }
            };
            mseHandle = { ff, killFf, res, token };
            activeProcs.add(ff);
            activeMseHandles.add(mseHandle);
            req.on('aborted', killFf);
            res.on('close', () => {
              if (!res.writableEnded) killFf();
              else cleanupMseTracking();
            });
            ff.stdout.once('data', () => {
              emittedBytes = true;
              if (!res.headersSent && !res.writableEnded && !res.destroyed) {
                res.writeHead(200, mseHeaders);
              }
            });
            ff.on('exit', (code) => {
              cleanupMseTracking();
              if (!killed && !emittedBytes && !res.headersSent && transcodeH264 && encoderName !== 'libx264' && code !== 0 && !res.writableEnded && !res.destroyed) {
                fellBackToCpu = true;
                cachedHwH264Encoder = 'libx264';
                runFfmpegAttempt('libx264');
              } else if (!fellBackToCpu && !res.headersSent && !res.writableEnded && !res.destroyed) {
                sendJson(req, res, 500, { error: 'ffmpeg produced empty MSE fMP4 stream' });
              }
            });
            ff.on('error', () => {
              cleanupMseTracking();
              if (!fellBackToCpu && !res.headersSent && transcodeH264 && encoderName !== 'libx264' && !res.writableEnded && !res.destroyed) {
                fellBackToCpu = true;
                cachedHwH264Encoder = 'libx264';
                runFfmpegAttempt('libx264');
              } else if (!res.headersSent) {
                sendJson(req, res, 501, { error: 'Failed to spawn ffmpeg for MSE fMP4 remuxing' });
              } else {
                try { res.end(); } catch { /* ignore */ }
              }
            });
            ff.stdout.on('data', (chunk) => {
              if (res.writableEnded || res.destroyed) return;
              if (!res.write(chunk)) {
                ff.stdout.pause();
                res.once('drain', () => {
                  if (!killed && !res.writableEnded && !res.destroyed) {
                    ff.stdout.resume();
                  }
                });
              }
            });
            ff.stdout.on('end', () => {
              if (!fellBackToCpu && res.headersSent && !res.writableEnded && !res.destroyed) {
                try { res.end(); } catch { /* ignore */ }
              }
            });
          };

          runFfmpegAttempt(chosenEnc);
        })
        .catch(() => {
          if (!res.writableEnded && !res.destroyed) {
            sendJson(req, res, 500, { error: 'Failed to prepare MSE fMP4 stream' });
          }
        });
      return;
    }

    if (route === 'preview') {
      if (fsMeta.isBuiltinAurora) {
        serveBufferWithRange(req, res, getBuiltinAuroraSvgBuffer(), 'image/svg+xml', '"builtin-prism-aurora-v1"');
        return;
      }
      if (fsMeta.previewAbs) {
        const staticParam = (parsedUrl.searchParams.get('static') || '').trim().toLowerCase();
        const wantStatic = staticParam === '1' || staticParam === 'true';
        const previewExt = extname(fsMeta.previewAbs).toLowerCase();
        if (wantStatic && ANIMATABLE_PREVIEW_EXTS.has(previewExt)) {
          const cachedLoc = computeStaticPreviewPath(fsMeta.previewAbs);
          let cachedStaticStat = null;
          if (cachedLoc) {
            try {
              const st = await statAsync(cachedLoc.outPath);
              if (st.isFile() && st.size > 0) cachedStaticStat = st;
            } catch { /* ignore */ }
          }
          if (cachedStaticStat && cachedLoc) {
            await serveFileWithRange(req, res, cachedLoc.outPath, {
              cacheControl: 'public, max-age=86400',
              token,
              isPreview: true,
              knownStat: cachedStaticStat,
            });
            return;
          }
          const cap = resolveFfmpegCapability();
          if (!cap.available || !cap.bin) {
            await serveFileWithRange(req, res, fsMeta.previewAbs, {
              cacheControl: 'public, max-age=3600',
              extraHeaders: { 'X-Prism-Animated-Preview': '1' },
              token,
              isPreview: true,
            });
            return;
          }
          const staticAbs = await ensureStaticPreviewThumb(fsMeta.previewAbs).catch(() => null);
          if (res.writableEnded || res.destroyed) return;
          if (staticAbs) {
            await serveFileWithRange(req, res, staticAbs, { cacheControl: 'public, max-age=86400', token, isPreview: true });
          } else {
            await serveFileWithRange(req, res, fsMeta.previewAbs, {
              cacheControl: 'public, max-age=3600',
              extraHeaders: { 'X-Prism-Animated-Preview': '1' },
              token,
              isPreview: true,
            });
          }
          return;
        }
        await serveFileWithRange(req, res, fsMeta.previewAbs, { cacheControl: 'public, max-age=3600', token, isPreview: true });
        return;
      }
      if (entry.kind === 'video' && fsMeta.primaryAbs) {
        try {
          const thumbAbs = await ensureVideoThumb(fsMeta.primaryAbs, entry.durationSec);
          if (res.writableEnded || res.destroyed) return;
          if (!thumbAbs) {
            sendJson(req, res, 404, { error: 'No preview image available' });
            return;
          }
          await serveFileWithRange(req, res, thumbAbs, { cacheControl: 'public, max-age=86400', token, isPreview: true });
        } catch {
          if (!res.writableEnded && !res.destroyed) {
            sendJson(req, res, 500, { error: 'Video thumbnail generation failed' });
          }
        }
        return;
      }
      sendJson(req, res, 404, { error: 'No preview image available' });
      return;
    }

    if (route === 'slides') {
      const slides = Array.isArray(fsMeta.slidesAbs) ? fsMeta.slidesAbs : [];
      const slideOrigin = resolveProxyOriginBase(req) || origin;
      const urls = slides.map((_, idx) => `${slideOrigin}/slide/${encodeURIComponent(token)}/${idx}`);
      sendJson(req, res, 200, {
        id: entry.id,
        count: urls.length,
        intervalMs: entry.slideIntervalMs || 30_000,
        slides: urls,
      });
      return;
    }

    if (route === 'slide') {
      const idx = Number(parts[2]);
      const slides = Array.isArray(fsMeta.slidesAbs) ? fsMeta.slidesAbs : [];
      if (!Number.isInteger(idx) || idx < 0 || idx >= slides.length) {
        sendJson(req, res, 404, { error: 'Slide index out of bounds' });
        return;
      }
      await serveFileWithRange(req, res, slides[idx], { cacheControl: 'public, max-age=600', token });
      return;
    }

    if (route === 'audio') {
      if (!fsMeta.looseAudioAbs) {
        sendJson(req, res, 404, { error: 'No loose audio file' });
        return;
      }
      await serveFileWithRange(req, res, fsMeta.looseAudioAbs, {
        cacheControl: 'no-store',
        token,
      });
      return;
    }

    if (route === 'scene-video') {
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene video request' });
        return;
      }
      if (!fsMeta.sceneContainerAbs) {
        sendJson(req, res, 404, { error: 'No scene container' });
        return;
      }
      const mtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
      const fastSlice = getCachedSceneSlice(fsMeta.sceneContainerAbs, mtimeTag, 'vid');
      if (fastSlice && (fastSlice.kind === 'file' || fastSlice.kind === 'slice')) {
        await serveFileWithRange(req, res, fastSlice.absPath, {
          useMp4Vfs: true,
          sessionKey: `scene-vid:${token}`,
          cacheControl: 'no-store',
          maxOpenEndedRangeBytes: DEFAULT_OPEN_ENDED_RANGE_CAP_BYTES,
          sliceOffset: fastSlice.kind === 'slice' ? fastSlice.offset : 0,
          sliceLength: fastSlice.kind === 'slice' ? fastSlice.length : 0,
          mimeOverride: fastSlice.mime || 'video/mp4',
          token,
        });
        return;
      }
      const cacheDir = cacheDirGetter();
      try {
        const payload = await getOrExtractScenePayloadAsync(
          `vid:${token}:${mtimeTag}:${cacheDir ? 'disk' : 'mem'}`,
          () => extractSceneVideoPayloadAsync(fsMeta.sceneContainerAbs, { cacheDir }),
          { token },
        );
        if (res.writableEnded || res.destroyed) return;
        if (activeWallpaperToken && token !== activeWallpaperToken) {
          sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene video request' });
          return;
        }
        if (!payload) {
          sendJson(req, res, 404, { error: 'No embedded video inside scene container' });
          return;
        }
        if (payload.kind === 'file' && payload.absPath) {
          await serveFileWithRange(req, res, payload.absPath, {
            useMp4Vfs: true,
            sessionKey: `scene-vid:${token}`,
            cacheControl: 'no-store',
            maxOpenEndedRangeBytes: DEFAULT_OPEN_ENDED_RANGE_CAP_BYTES,
            token,
          });
        } else if (payload.kind === 'buffer' && payload.bytes) {
          serveBufferWithRange(req, res, payload.bytes, payload.mime || 'video/mp4', `"sv-${token}-${mtimeTag}"`, {
            cacheControl: 'no-store',
            maxOpenEndedRangeBytes: DEFAULT_OPEN_ENDED_RANGE_CAP_BYTES,
          });
        } else {
          sendJson(req, res, 404, { error: 'Empty scene video payload' });
        }
      } catch {
        if (!res.writableEnded && !res.destroyed) {
          sendJson(req, res, 500, { error: 'Scene video extraction failed' });
        }
      }
      return;
    }

    if (route === 'scene-image') {
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene image request' });
        return;
      }
      if (!fsMeta.sceneContainerAbs) {
        sendJson(req, res, 404, { error: 'No scene container' });
        return;
      }
      const mtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
      const cacheDir = cacheDirGetter();
      try {
        const payload = await getOrExtractScenePayloadAsync(
          `img:${token}:${mtimeTag}:${cacheDir ? 'disk' : 'mem'}`,
          (signal) => extractSceneImagePayloadAsync(fsMeta.sceneContainerAbs, { cacheDir, signal }),
          { token },
        );
        if (res.writableEnded || res.destroyed) return;
        if (activeWallpaperToken && token !== activeWallpaperToken) {
          sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene image extraction' });
          return;
        }
        if (!payload) {
          sendJson(req, res, 404, { error: 'No static image texture inside scene container' });
          return;
        }
        if (payload.kind === 'file' && payload.absPath) {
          await serveFileWithRange(req, res, payload.absPath, { cacheControl: 'public, max-age=86400', token });
        } else if (payload.kind === 'buffer' && payload.bytes) {
          serveBufferWithRange(req, res, payload.bytes, payload.mime || 'image/png', `"si-${token}-${mtimeTag}"`);
        } else {
          sendJson(req, res, 404, { error: 'Empty scene image payload' });
        }
      } catch {
        if (!res.writableEnded && !res.destroyed) {
          if (activeWallpaperToken && token !== activeWallpaperToken) {
            sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene image extraction' });
          } else {
            sendJson(req, res, 500, { error: 'Scene image extraction failed' });
          }
        }
      }
      return;
    }

    if (route === 'scene-audio') {
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene audio request' });
        return;
      }
      if (!fsMeta.sceneContainerAbs) {
        sendJson(req, res, 404, { error: 'No scene container' });
        return;
      }
      const mtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
      const fastSlice = getCachedSceneSlice(fsMeta.sceneContainerAbs, mtimeTag, 'aud');
      if (fastSlice && (fastSlice.kind === 'file' || fastSlice.kind === 'slice')) {
        await serveFileWithRange(req, res, fastSlice.absPath, {
          cacheControl: 'no-store',
          maxOpenEndedRangeBytes: DEFAULT_OPEN_ENDED_RANGE_CAP_BYTES,
          sliceOffset: fastSlice.kind === 'slice' ? fastSlice.offset : 0,
          sliceLength: fastSlice.kind === 'slice' ? fastSlice.length : 0,
          mimeOverride: fastSlice.mime || 'audio/mpeg',
          token,
        });
        return;
      }
      const cacheDir = cacheDirGetter();
      try {
        const payload = await getOrExtractScenePayloadAsync(
          `aud:${token}:${mtimeTag}:${cacheDir ? 'disk' : 'mem'}`,
          () => extractSceneAudioPayloadAsync(fsMeta.sceneContainerAbs, { cacheDir }),
          { token },
        );
        if (res.writableEnded || res.destroyed) return;
        if (activeWallpaperToken && token !== activeWallpaperToken) {
          sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene audio request' });
          return;
        }
        if (!payload) {
          sendJson(req, res, 404, { error: 'No embedded audio inside scene container' });
          return;
        }
        if (payload.kind === 'file' && payload.absPath) {
          await serveFileWithRange(req, res, payload.absPath, {
            cacheControl: 'no-store',
            maxOpenEndedRangeBytes: DEFAULT_OPEN_ENDED_RANGE_CAP_BYTES,
            token,
          });
        } else if (payload.kind === 'buffer' && payload.bytes) {
          serveBufferWithRange(req, res, payload.bytes, payload.mime || 'audio/mpeg', `"sa-${token}-${mtimeTag}"`, {
            cacheControl: 'no-store',
            maxOpenEndedRangeBytes: DEFAULT_OPEN_ENDED_RANGE_CAP_BYTES,
          });
        } else {
          sendJson(req, res, 404, { error: 'Empty scene audio payload' });
        }
      } catch {
        if (!res.writableEnded && !res.destroyed) {
          sendJson(req, res, 500, { error: 'Scene audio extraction failed' });
        }
      }
      return;
    }

    if (route === 'scene-bg') {
      const layerIdx = parts[2] !== undefined ? Number(parts[2]) : 0;
      if (!Number.isInteger(layerIdx) || layerIdx < 0 || layerIdx > 40) {
        sendJson(req, res, 400, { error: 'Invalid scene background layer index' });
        return;
      }
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene request' });
        return;
      }
      if (!fsMeta.sceneContainerAbs) {
        if (layerIdx === 0 && fsMeta.previewAbs) {
          await serveFileWithRange(req, res, fsMeta.previewAbs, { cacheControl: 'public, max-age=3600', token, isPreview: true });
          return;
        }
        sendJson(req, res, 404, { error: 'No scene container' });
        return;
      }
      const mtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
      const cacheDir = cacheDirGetter();
      const plan = getCachedSceneVisualPlan(fsMeta.sceneContainerAbs, mtimeTag);
      try {
        const payload = await getOrExtractScenePayloadAsync(
          `bg:${token}:${mtimeTag}:${layerIdx}:${cacheDir ? 'disk' : 'mem'}`,
          (signal) => extractSceneBackgroundImageAsync(fsMeta.sceneContainerAbs, {
            cacheDir,
            layerIndex: layerIdx,
            plan,
            signal,
          }),
          { token },
        );
        if (res.writableEnded || res.destroyed) return;
        if (activeWallpaperToken && token !== activeWallpaperToken) {
          sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene extraction' });
          return;
        }
        if (payload && payload.kind === 'file' && payload.absPath) {
          await serveFileWithRange(req, res, payload.absPath, { cacheControl: 'public, max-age=86400', token });
          return;
        }
        if (payload && payload.kind === 'buffer' && payload.bytes) {
          serveBufferWithRange(
            req,
            res,
            payload.bytes,
            payload.mime || 'image/png',
            `"sbg-${token}-${mtimeTag}-${layerIdx}"`,
          );
          return;
        }
        if (layerIdx === 0 && fsMeta.previewAbs) {
          await serveFileWithRange(req, res, fsMeta.previewAbs, { cacheControl: 'public, max-age=3600', token, isPreview: true });
          return;
        }
        sendJson(req, res, 404, { error: 'No scene background artwork available' });
      } catch {
        if (res.writableEnded || res.destroyed) return;
        if (activeWallpaperToken && token !== activeWallpaperToken) {
          sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene extraction' });
        } else if (layerIdx === 0 && fsMeta.previewAbs) {
          await serveFileWithRange(req, res, fsMeta.previewAbs, { cacheControl: 'public, max-age=3600', token, isPreview: true });
        } else {
          sendJson(req, res, 500, { error: 'Scene background extraction failed' });
        }
      }
      return;
    }

    if (route === 'scene-mesh') {
      const layerIdx = parts[2] !== undefined ? Number(parts[2]) : 0;
      if (!Number.isInteger(layerIdx) || layerIdx < 0 || layerIdx > 40) {
        sendJson(req, res, 400, { error: 'Invalid scene mesh layer index' });
        return;
      }
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene request' });
        return;
      }
      if (!fsMeta.sceneContainerAbs) {
        sendJson(req, res, 404, { error: 'No scene container' });
        return;
      }
      const mtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
      const plan = getCachedSceneVisualPlan(fsMeta.sceneContainerAbs, mtimeTag);
      try {
        const payload = await getOrExtractScenePayloadAsync(
          `mesh:${token}:${mtimeTag}:${layerIdx}`,
          (signal) => extractScenePuppetMeshAsync(fsMeta.sceneContainerAbs, { layerIndex: layerIdx, plan, signal }),
          { token },
        );
        if (res.writableEnded || res.destroyed) return;
        if (activeWallpaperToken && token !== activeWallpaperToken) {
          sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene extraction' });
          return;
        }
        if (payload && payload.bytes) {
          serveBufferWithRange(
            req,
            res,
            payload.bytes,
            'application/octet-stream',
            `"smesh-${token}-${mtimeTag}-${layerIdx}"`,
          );
          return;
        }
        sendJson(req, res, 404, { error: 'No puppet mesh available for layer' });
      } catch {
        if (!res.writableEnded && !res.destroyed) {
          if (activeWallpaperToken && token !== activeWallpaperToken) {
            sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene extraction' });
          } else {
            sendJson(req, res, 500, { error: 'Scene mesh extraction failed' });
          }
        }
      }
      return;
    }

    if (route === 'scene-mask') {
      const layerIdx = parts[2] !== undefined ? Number(parts[2]) : 0;
      if (!Number.isInteger(layerIdx) || layerIdx < 0 || layerIdx > 40) {
        sendJson(req, res, 400, { error: 'Invalid scene mask layer index' });
        return;
      }
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene request' });
        return;
      }
      if (!fsMeta.sceneContainerAbs) {
        sendJson(req, res, 404, { error: 'No scene container' });
        return;
      }
      const mtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
      const cacheDir = cacheDirGetter();
      const plan = getCachedSceneVisualPlan(fsMeta.sceneContainerAbs, mtimeTag);
      try {
        const payload = await getOrExtractScenePayloadAsync(
          `mask:${token}:${mtimeTag}:${layerIdx}:${cacheDir ? 'disk' : 'mem'}`,
          (signal) => extractSceneLayerMaskAsync(fsMeta.sceneContainerAbs, { cacheDir, layerIndex: layerIdx, plan, signal }),
          { token },
        );
        if (res.writableEnded || res.destroyed) return;
        if (activeWallpaperToken && token !== activeWallpaperToken) {
          sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene extraction' });
          return;
        }
        if (payload && payload.kind === 'file' && payload.absPath) {
          await serveFileWithRange(req, res, payload.absPath, { cacheControl: 'public, max-age=86400', token });
          return;
        }
        if (payload && payload.kind === 'buffer' && payload.bytes) {
          serveBufferWithRange(
            req,
            res,
            payload.bytes,
            payload.mime || 'image/png',
            `"smask-${token}-${mtimeTag}-${layerIdx}"`,
          );
          return;
        }
        sendJson(req, res, 404, { error: 'No opacity mask available for layer' });
      } catch {
        if (!res.writableEnded && !res.destroyed) {
          if (activeWallpaperToken && token !== activeWallpaperToken) {
            sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene extraction' });
          } else {
            sendJson(req, res, 500, { error: 'Scene mask extraction failed' });
          }
        }
      }
      return;
    }

    if (route === 'video-stage') {
      const srcParam = (parsedUrl.searchParams.get('src') || '').trim();
      const useSceneVideo = srcParam === 'scene-video' || (!fsMeta.primaryAbs && Boolean(fsMeta.hasSceneVideo));
      const hasPlayable = useSceneVideo ? Boolean(fsMeta.sceneContainerAbs) : Boolean(fsMeta.primaryAbs);
      if (!hasPlayable) {
        sendJson(req, res, 404, { error: 'No video file mapped for video-stage' });
        return;
      }
      const ctx = runtimeContextGetter(entry) || {};
      const cfg = ctx.config || {};
      const encToken = encodeURIComponent(token);
      const mediaSrc = useSceneVideo ? `../scene-video/${encToken}` : `../media/${encToken}`;
      const audioSrc = fsMeta.hasSceneAudio
        ? `../scene-audio/${encToken}`
        : fsMeta.looseAudioAbs
          ? `../audio/${encToken}`
          : '';
      const posterSrc = entry.thumbUrl ? `../preview/${encToken}` : '';
      const sid = parsedUrl.searchParams.get('sid') || '';
      const html = buildVideoStageHtml({ mediaSrc, audioSrc, posterSrc, sid, cfg });
      const body = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
      return;
    }

    if (route === 'scene-live') {
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene-live request' });
        return;
      }
      const ctx = runtimeContextGetter(entry) || {};
      const cfg = ctx.config || {};
      const encToken = encodeURIComponent(token);
      const pkgDir = resolveWebWallGLPkgDir();
      const hasWebWallGLManifest = Boolean(
        !fsMeta.isBuiltinAurora && pkgDir && await hasWebWallGLManifestAsync(fsMeta.projectDir),
      );
      const canUseWebWallGL = Boolean(!fsMeta.isBuiltinAurora && hasWebWallGLManifest && pkgDir);
      const relThumbUrl = entry.thumbUrl ? `../preview/${encToken}` : '';
      const relSceneVideoUrl = entry.sceneVideoUrl ? `../scene-video/${encToken}` : '';
      const relSceneImageUrl = entry.sceneImageUrl ? `../scene-image/${encToken}` : '';
      const relAudioUrl = fsMeta.hasSceneAudio
        ? `../scene-audio/${encToken}`
        : fsMeta.looseAudioAbs
          ? `../audio/${encToken}`
          : '';

      if (canUseWebWallGL) {
        const html = buildLiveSceneHtml(entry, cfg, {
          useWebWallGL: true,
          token,
          workshopId: entry.workshopId || '',
          sceneFilesBase: `../scene-files/${encToken}`,
          engineScriptUrl: `./engine/webwallgl.global.min.js?v=${getWebWallGLEngineVersion(pkgDir)}`,
          weAssetsAvailable: isWeAssetsAvailable(),
          wireProps: ctx.wireProps || entry.wireProps || {},
          sceneVideoUrl: relSceneVideoUrl,
          sceneImageUrl: relSceneImageUrl,
          sceneBgUrl: fsMeta.sceneContainerAbs ? `../scene-bg/${encToken}` : '',
          thumbUrl: relThumbUrl,
          audioUrl: relAudioUrl,
        });
        const body = Buffer.from(html, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(body);
        return;
      }

      let visualPlan = null;
      let sceneMtimeTag = '0';
      if (fsMeta.sceneContainerAbs && !fsMeta.isBuiltinAurora && !fsMeta.hasSceneVideo) {
        sceneMtimeTag = await getMtimeTagAsync(fsMeta.sceneContainerAbs);
        visualPlan = getCachedSceneVisualPlan(fsMeta.sceneContainerAbs, sceneMtimeTag);
      }
      const needsLayeredStage = Boolean(
        visualPlan
        && Array.isArray(visualPlan.layers)
        && (
          visualPlan.layers.length > 1
          || (
            visualPlan.layers.length === 1
            && (
              visualPlan.layers[0].hasMesh
              || visualPlan.layers[0].hasMask
              || Math.abs(visualPlan.layers[0].angleZ || 0) > 0.005
            )
          )
        ),
      );
      const sceneLayers = needsLayeredStage
        ? visualPlan.layers.map((l) => ({
            url: `../scene-bg/${encToken}/${l.index}`,
            leftPct: l.leftPct,
            topPct: l.topPct,
            widthPct: l.widthPct,
            heightPct: l.heightPct,
            flipX: l.flipX,
            flipY: l.flipY,
            angleZ: l.angleZ || 0,
            alpha: l.alpha,
            blend: l.blend,
            parallaxX: l.parallaxX || 0,
            parallaxY: l.parallaxY || 0,
            meshUrl: l.hasMesh ? `../scene-mesh/${encToken}/${l.index}` : '',
            maskUrl: l.hasMask ? `../scene-mask/${encToken}/${l.index}` : '',
            worldOriginX: l.worldOriginX,
            worldOriginY: l.worldOriginY,
            worldScaleX: l.worldScaleX,
            worldScaleY: l.worldScaleY,
          }))
        : null;
      if (
        visualPlan
        && Array.isArray(visualPlan.layers)
        && visualPlan.layers.length > 0
        && req.method !== 'HEAD'
        && (!activeWallpaperToken || token === activeWallpaperToken)
      ) {
        const warmCacheDir = cacheDirGetter();
        const warmKeyMode = warmCacheDir ? 'disk' : 'mem';
        const wl = visualPlan.layers[0];
        void getOrExtractScenePayloadAsync(
          `bg:${token}:${sceneMtimeTag}:${wl.index}:${warmKeyMode}`,
          (signal) => extractSceneBackgroundImageAsync(fsMeta.sceneContainerAbs, {
            cacheDir: warmCacheDir,
            layerIndex: wl.index,
            plan: visualPlan,
            signal,
          }),
          { token },
        ).catch(() => {});
        if (wl.hasMask) {
          void getOrExtractScenePayloadAsync(
            `mask:${token}:${sceneMtimeTag}:${wl.index}:${warmKeyMode}`,
            (signal) => extractSceneLayerMaskAsync(fsMeta.sceneContainerAbs, {
              cacheDir: warmCacheDir,
              layerIndex: wl.index,
              plan: visualPlan,
              signal,
            }),
            { token },
          ).catch(() => {});
        }
        if (wl.hasMesh) {
          void getOrExtractScenePayloadAsync(
            `mesh:${token}:${sceneMtimeTag}:${wl.index}`,
            (signal) => extractScenePuppetMeshAsync(fsMeta.sceneContainerAbs, {
              layerIndex: wl.index,
              plan: visualPlan,
              signal,
            }),
            { token },
          ).catch(() => {});
        }
      }
      const sceneBgUrl = visualPlan && visualPlan.layers?.length > 0
        ? `../scene-bg/${encToken}`
        : '';
      const html = buildLiveSceneHtml(entry, cfg, {
        useWebWallGL: false,
        sceneVideoUrl: relSceneVideoUrl,
        sceneImageUrl: relSceneImageUrl,
        sceneBgUrl,
        sceneLayers,
        orthoWidth: visualPlan?.orthoWidth || entry.width || 0,
        orthoHeight: visualPlan?.orthoHeight || entry.height || 0,
        thumbUrl: relThumbUrl,
        audioUrl: relAudioUrl,
      });
      const body = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(body);
      return;
    }

    if (route === 'scene-files') {
      if (activeWallpaperToken && token !== activeWallpaperToken) {
        sendJson(req, res, 503, { error: 'Wallpaper switch superseded stale scene-files request' });
        return;
      }
      if (!fsMeta.projectDir) {
        sendJson(req, res, 404, { error: 'No project directory mapped' });
        return;
      }
      const subParts = parts.slice(2);
      if (subParts.length === 0) {
        sendJson(req, res, 404, { error: 'Missing scene asset path' });
        return;
      }
      const resolved = await resolveWebAssetPathAsync(fsMeta.projectDir, subParts);
      if (resolved.status === 403) {
        sendJson(req, res, 403, { error: 'Forbidden: path outside wallpaper directory' });
        return;
      }
      if (resolved.status !== 200 || !resolved.absPath) {
        sendJson(req, res, 404, { error: 'Scene asset not found' });
        return;
      }
      await serveFileWithRange(req, res, resolved.absPath, {
        useMp4Vfs: false,
        cacheControl: 'private, max-age=0, must-revalidate',
        token,
        knownStat: resolved.stat,
        trackPayload: true,
      });
      return;
    }

    if (route === 'web') {
      if (!fsMeta.projectDir) {
        sendJson(req, res, 404, { error: 'No project directory mapped' });
        return;
      }
      const subParts = parts.slice(2);
      const effectiveSub = subParts.length > 0
        ? subParts
        : (fsMeta.webEntryRel ? fsMeta.webEntryRel.split('/') : ['index.html']);

      const resolved = await resolveWebAssetPathAsync(fsMeta.projectDir, effectiveSub);
      if (resolved.status === 403) {
        sendJson(req, res, 403, { error: 'Forbidden: path outside wallpaper directory' });
        return;
      }
      if (resolved.status !== 200 || !resolved.absPath) {
        sendJson(req, res, 404, { error: 'Asset not found' });
        return;
      }

      const webCorsHeaders = {
        'Access-Control-Allow-Origin': '*',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      };
      const ext = extname(resolved.absPath).toLowerCase();
      if (route === 'web' && (ext === '.html' || ext === '.htm')) {
        let rawHtml = '';
        try {
          rawHtml = await readFileAsync(resolved.absPath, 'utf8');
        } catch {
          sendJson(req, res, 500, { error: 'Failed to read HTML entry' });
          return;
        }
        if (res.writableEnded || res.destroyed) return;
        let projectJson = null;
        try {
          const pjText = await readFileAsync(join(fsMeta.projectDir, 'project.json'), 'utf8');
          projectJson = JSON.parse(pjText);
        } catch { /* optional project.json */ }
        if (res.writableEnded || res.destroyed) return;
        const ctx = runtimeContextGetter(entry) || {};
        const cfg = ctx.config || {};
        const seedProps = ctx.wireProps || entry.wireProps || {};
        const userOverrides = ctx.userOverrides || cfg.userProps?.[entry?.id] || {};
        const sceneLiveFps = Number(cfg.sceneLiveFps) > 0 ? Number(cfg.sceneLiveFps) : 0;
        const fps = Number(cfg.fpsCap) > 0 ? Number(cfg.fpsCap) : (sceneLiveFps || 30);
        const dirRel = posix.dirname(resolved.relPosix);
        const baseSuffix = dirRel && dirRel !== '.' ? `${encodeUrlSubpath(dirRel)}/` : '';
        const webOrigin = resolveProxyOriginBase(req) || origin;
        const baseHref = `${webOrigin}/web/${encodeURIComponent(token)}/${baseSuffix}`;
        const injected = injectWebWallpaperHtml(rawHtml, {
          baseHref,
          seedProps,
          projectJson,
          userOverrides,
          fps,
          sceneLiveFps,
          paused: Boolean(cfg.paused),
        });
        const body = Buffer.from(injected, 'utf8');
        res.writeHead(200, {
          ...webCorsHeaders,
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': body.length,
          'Cache-Control': 'no-store',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(body);
        return;
      }

      await serveFileWithRange(req, res, resolved.absPath, {
        useMp4Vfs: true,
        sessionKey: `web:${token}:${resolved.relPosix}`,
        token,
        knownStat: resolved.stat,
        extraHeaders: webCorsHeaders,
      });
      return;
    }

    if (route === 'media-info') {
      sendJson(req, res, 200, {
        id: entry.id,
        kind: entry.kind,
        resolution: entry.resolution || '',
        width: entry.width || null,
        height: entry.height || null,
        durationSec: entry.durationSec || null,
        fps: entry.fps || null,
        fileSize: entry.fileSize || 0,
      });
      return;
    }

    sendJson(req, res, 404, { error: 'Route not found' });
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch(() => {
      if (!res.headersSent && !res.writableEnded && !res.destroyed) {
        sendJson(req, res, 500, { error: 'Internal media server error' });
      }
    });
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    if (!keepAlive) sock.unref();
    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(requestedPort, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  if (!keepAlive) server.unref();

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort;
  origin = `http://${host}:${port}`;

  /** Attach loopback HTTP URLs to scanned items and populate the token registry. */
  function syncLibrary(rawItems = []) {
    const nextRegistry = new Map();
    const publicItems = [];
    const ffmpegAvailable = resolveFfmpegCapability().available;

    for (const raw of rawItems) {
      if (!raw || !raw.id) continue;
      const token = tokenForWallpaperId(raw.id);
      const encToken = encodeURIComponent(token);
      const fsMeta = raw._fs || {};

      const thumbUrl = (
        fsMeta.previewAbs
        || fsMeta.isBuiltinAurora
        || (raw.kind === 'video' && fsMeta.primaryAbs && hasVideoThumbReadyOrCapable(fsMeta.primaryAbs))
      )
        ? `${origin}/preview/${encToken}`
        : '';
      const sceneVideoUrl = fsMeta.hasSceneVideo ? `${origin}/scene-video/${encToken}` : '';
      const sceneImageUrl = fsMeta.hasSceneImage ? `${origin}/scene-image/${encToken}` : '';
      const sceneLiveUrl = raw.kind === 'scene' ? `${origin}/scene-live/${encToken}` : '';
      const sceneFrameUrl = raw.kind === 'scene' ? `${origin}/scene-frame/${encToken}` : '';
      const sceneFrameCacheUrl = raw.kind === 'scene' ? `${origin}/scene-frame-cache/${encToken}` : '';
      const sceneProgressUrl = raw.kind === 'scene' ? `${origin}/scene-payload-progress?token=${encToken}` : '';
      const sceneBgUrl = raw.kind === 'scene' && !fsMeta.isBuiltinAurora && fsMeta.sceneContainerAbs
        ? `${origin}/scene-bg/${encToken}`
        : '';
      const videoStageUrl = (raw.kind === 'video' && fsMeta.primaryAbs)
        ? `${origin}/video-stage/${encToken}`
        : fsMeta.hasSceneVideo
          ? `${origin}/video-stage/${encToken}?src=scene-video`
          : '';
      const mseFmp4Url = ffmpegAvailable && (
        (raw.kind === 'video' && fsMeta.primaryAbs)
        || (raw.kind === 'scene' && fsMeta.hasSceneVideo && fsMeta.sceneContainerAbs)
      )
        ? `${origin}/mse-fmp4/${encToken}`
        : '';
      const slidesUrl = raw.kind === 'slideshow' ? `${origin}/slides/${encToken}` : '';
      const webUrl = raw.kind === 'web'
        ? `${origin}/web/${encToken}/${encodeUrlSubpath(fsMeta.webEntryRel || 'index.html')}`
        : '';
      const audioUrl = fsMeta.hasSceneAudio
        ? `${origin}/scene-audio/${encToken}`
        : fsMeta.looseAudioAbs
          ? `${origin}/audio/${encToken}`
          : '';

      let mediaUrl = '';
      if (raw.kind === 'image' || raw.kind === 'video') {
        mediaUrl = fsMeta.primaryAbs ? `${origin}/media/${encToken}` : thumbUrl;
      } else if (raw.kind === 'slideshow') {
        mediaUrl = fsMeta.slidesAbs?.length ? `${origin}/slide/${encToken}/0` : thumbUrl;
      } else if (raw.kind === 'web') {
        mediaUrl = webUrl;
      } else if (raw.kind === 'scene') {
        if (raw.sceneMode === 'video' && sceneVideoUrl) mediaUrl = sceneVideoUrl;
        else if (raw.sceneMode === 'live') mediaUrl = sceneLiveUrl;
        else mediaUrl = thumbUrl || sceneLiveUrl;
      }

      const slides = raw.kind === 'slideshow' && Array.isArray(fsMeta.slidesAbs)
        ? fsMeta.slidesAbs.slice(0, 500).map((_, idx) => `${origin}/slide/${encToken}/${idx}`)
        : undefined;

      const enrichedInternal = {
        ...raw,
        token,
        thumbUrl,
        mediaUrl,
        audioUrl,
        slidesUrl,
        ...(slides ? { slides } : {}),
        sceneVideoUrl,
        sceneImageUrl,
        sceneLiveUrl,
        sceneFrameUrl,
        sceneFrameCacheUrl,
        sceneProgressUrl,
        sceneBgUrl,
        videoStageUrl,
        mseFmp4Url,
        webUrl,
      };
      nextRegistry.set(token, enrichedInternal);

      const { _fs: _hiddenFs, ...publicItem } = enrichedInternal;
      publicItems.push(publicItem);
    }

    registry.clear();
    for (const [k, v] of nextRegistry.entries()) {
      registry.set(k, v);
    }
    if (customIntroEntry && customIntroEntry.id) {
      const introTok = tokenForWallpaperId(customIntroEntry.id);
      registry.set(introTok, customIntroEntry);
    }
    return publicItems;
  }

  /** Register an individual file or directory entry directly (useful for unit tests & uploads). */
  function registerEntry(item) {
    if (!item || !item.id) return null;
    const existing = [];
    for (const val of registry.values()) {
      if (val.id !== item.id) existing.push(val);
    }
    existing.push(item);
    const pub = syncLibrary(existing);
    return pub.find((x) => x.id === item.id) || null;
  }

  let customIntroEntry = null;
  let customIntroPublic = null;

  /** Register a standalone Opening Animation video file that survives background syncLibrary() calls. */
  function registerIntroFile(absPath, title = '') {
    const rawPath = String(absPath || '').trim();
    if (!rawPath || !existsSync(rawPath)) {
      if (customIntroEntry) {
        const oldTok = tokenForWallpaperId(customIntroEntry.id);
        registry.delete(oldTok);
      }
      customIntroEntry = null;
      customIntroPublic = null;
      return null;
    }
    const cleanAbs = resolve(rawPath);
    const introId = '__prism_intro_custom__';
    const introToken = tokenForWallpaperId(introId);
    const encToken = encodeURIComponent(introToken);
    const st = statSync(cleanAbs);
    const displayTitle = String(title || '').trim() || basename(cleanAbs);
    const entry = {
      id: introId,
      title: displayTitle,
      kind: 'video',
      source: 'local',
      workshopId: '',
      contentRating: 'everyone',
      tags: ['intro'],
      schemeColor: '#669DF6',
      sceneMode: null,
      properties: [],
      wireProps: {},
      fileSize: st.size || 0,
      resolution: '',
      _fs: {
        projectDir: dirname(cleanAbs),
        primaryAbs: cleanAbs,
        previewAbs: null,
        slidesAbs: [],
        sceneContainerAbs: null,
        hasSceneVideo: false,
        hasSceneAudio: false,
        looseAudioAbs: null,
        webEntryRel: '',
      },
      token: introToken,
      mediaUrl: `${origin}/media/${encToken}`,
      thumbUrl: `${origin}/thumb/${encToken}`,
      videoStageUrl: `${origin}/video-stage/${encToken}`,
      mseFmp4Url: `${origin}/mse-fmp4/${encToken}`,
      audioUrl: '',
      slidesUrl: '',
      sceneVideoUrl: '',
      sceneImageUrl: '',
      sceneLiveUrl: '',
      webUrl: '',
    };
    customIntroEntry = entry;
    registry.set(introToken, entry);
    customIntroPublic = {
      id: introId,
      title: displayTitle,
      kind: 'video',
      source: 'custom-intro',
      fileSize: st.size || 0,
      mediaUrl: entry.mediaUrl,
      thumbUrl: entry.thumbUrl,
      videoStageUrl: entry.videoStageUrl,
      mseFmp4Url: entry.mseFmp4Url,
      audioUrl: '',
      slidesUrl: '',
      sceneVideoUrl: '',
      sceneImageUrl: '',
      sceneLiveUrl: '',
      webUrl: '',
    };
    return customIntroPublic;
  }

  function registerFile(id, absPath, kind = 'video') {
    const cleanAbs = resolve(absPath);
    return registerEntry({
      id,
      title: id,
      kind,
      source: 'local',
      workshopId: '',
      contentRating: 'everyone',
      tags: [],
      schemeColor: '#669DF6',
      sceneMode: null,
      properties: [],
      wireProps: {},
      fileSize: existsSync(cleanAbs) ? statSync(cleanAbs).size : 0,
      resolution: '',
      _fs: {
        projectDir: dirname(cleanAbs),
        primaryAbs: cleanAbs,
        previewAbs: kind === 'image' ? cleanAbs : null,
        slidesAbs: [],
        sceneContainerAbs: null,
        hasSceneVideo: false,
        hasSceneAudio: false,
        looseAudioAbs: null,
        webEntryRel: kind === 'web' ? posix.basename(cleanAbs.replace(/\\/g, '/')) : '',
      },
    });
  }

  function setRuntimeContextGetter(fn) {
    if (typeof fn === 'function') runtimeContextGetter = fn;
  }

  /**
   * In-process HTTP request injector (`{ method, url, headers } -> { status, headers, body }`).
   * Exercises the exact `server` request listener (including `Range`, `403`, `mp4-vfs` streams)
   * even inside network-isolated AppContainer sandboxes where loopback TCP `connect` is restricted.
   */
  function inject({ method = 'GET', url = '/', headers = {}, body = null } = {}) {
    return new Promise((resolveInject, rejectInject) => {
      const normHeaders = {};
      for (const [k, v] of Object.entries(headers || {})) {
        normHeaders[String(k).toLowerCase()] = v;
      }

      const bodyBuf = body == null
        ? null
        : (Buffer.isBuffer(body)
            ? body
            : (body instanceof Uint8Array
                ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
                : Buffer.from(String(body), 'utf8')));
      if (bodyBuf && normHeaders['content-length'] === undefined) {
        normHeaders['content-length'] = String(bodyBuf.length);
      }

      const req = new EventEmitter();
      req.method = String(method || 'GET').toUpperCase();
      req.url = String(url || '/');
      req.headers = normHeaders;
      req.resume = () => req;
      req.destroy = () => {};

      const resHeaders = {};
      const chunks = [];
      let statusCode = 200;
      let headersSent = false;

      const res = new Writable({
        write(chunk, _enc, cb) {
          headersSent = true;
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          cb();
        },
      });

      Object.defineProperty(res, 'headersSent', {
        get: () => headersSent,
      });

      res.setHeader = (name, val) => {
        resHeaders[String(name).toLowerCase()] = val;
      };
      res.getHeader = (name) => resHeaders[String(name).toLowerCase()];
      res.writeHead = (code, hdrs = {}) => {
        statusCode = code;
        headersSent = true;
        for (const [k, v] of Object.entries(hdrs || {})) {
          resHeaders[String(k).toLowerCase()] = v;
        }
        return res;
      };

      res.on('finish', () => {
        queueMicrotask(() => {
          res.emit('close');
          resolveInject({
            status: statusCode,
            statusCode,
            headers: resHeaders,
            body: Buffer.concat(chunks),
          });
        });
      });
      res.on('error', rejectInject);

      try {
        server.emit('request', req, res);
        if (req.method === 'PUT' || req.method === 'POST' || bodyBuf !== null) {
          queueMicrotask(() => {
            if (bodyBuf && bodyBuf.length > 0) req.emit('data', bodyBuf);
            req.emit('end');
          });
        }
      } catch (err) {
        rejectInject(err);
      }
    });
  }

  function prunePinnedSessions(keepTokenOrId = '') {
    const raw = String(keepTokenOrId || '').trim();
    if (!raw) return vfsKit.unpinExcept('');
    const resolvedToken = tokenForWallpaperId(raw);
    const keepList = resolvedToken === raw ? raw : [raw, resolvedToken];
    return vfsKit.unpinExcept(keepList);
  }

  function setActiveWallpaper(wallpaperIdOrToken = '') {
    const raw = String(wallpaperIdOrToken || '').trim();
    const nextTok = raw ? tokenForWallpaperId(raw) : '';
    activeWallpaperToken = nextTok;

    for (const [tok, ac] of [...sceneTokenAborts.entries()]) {
      if (!nextTok || tok !== nextTok) {
        try { ac.abort(); } catch { /* ignore */ }
        sceneTokenAborts.delete(tok);
      }
    }

    if (sceneExtractQueue.length > 0) {
      const kept = [];
      for (const q of sceneExtractQueue) {
        if (q.signal?.aborted || (q.token && (!nextTok || q.token !== nextTok))) {
          try { q.resolve(null); } catch { /* ignore */ }
        } else {
          kept.push(q);
        }
      }
      sceneExtractQueue.length = 0;
      sceneExtractQueue.push(...kept);
    }

    for (const handle of [...activeMseHandles]) {
      if (!nextTok || (handle.token && handle.token !== nextTok)) {
        handle.killFf();
        try { if (!handle.res.writableEnded) handle.res.end(); } catch { /* ignore */ }
      }
    }

    for (const [stream, meta] of [...activeStreamTokens.entries()]) {
      if (!meta?.isPreview && (!nextTok || (meta?.token && meta.token !== nextTok))) {
        activeStreamTokens.delete(stream);
        activeStreams.delete(stream);
        try { stream.destroy(); } catch { /* ignore */ }
      }
    }

    return prunePinnedSessions(nextTok);
  }

  async function close() {
    serverClosed = true;
    activeWallpaperToken = '';
    thumbQueue.length = 0;
    thumbInflight.clear();
    for (const ac of sceneTokenAborts.values()) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    sceneTokenAborts.clear();
    while (sceneExtractQueue.length > 0) {
      const q = sceneExtractQueue.shift();
      try { q?.resolve(null); } catch { /* ignore */ }
    }
    for (const proc of activeProcs) {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
    activeProcs.clear();
    activeMseHandles.clear();
    for (const stream of activeStreams) {
      try { stream.destroy(); } catch { /* ignore */ }
    }
    activeStreams.clear();
    activeStreamTokens.clear();
    for (const sock of sockets) {
      try { sock.destroy(); } catch { /* ignore */ }
    }
    sockets.clear();
    scenePayloadCache.clear();
    sceneFilePathCache.clear();
    sceneExtractInflight.clear();
    sceneVisualPlanCache.clear();
    sceneSliceCache.clear();
    smallFileCache.clear();
    smallFileInflight.clear();
    containerStatCache.clear();
    manifestCheckCache.clear();
    payloadLedger.clear();
    payloadOpen.clear();
    gpuFrameLocks.clear();
    sceneCacheBytes = 0;
    smallFileCacheBytes = 0;
    vfsKit.clear();
    await new Promise((resolveClose) => {
      try {
        server.close(() => resolveClose());
      } catch {
        resolveClose();
      }
    });
  }

  return {
    origin,
    port,
    server,
    vfsKit,
    getOrigin: () => origin,
    syncLibrary,
    registerEntry,
    registerFile,
    registerIntroFile,
    setRuntimeContextGetter,
    setWeAssetsDirGetter: (fn) => {
      if (typeof fn === 'function') weAssetsDirGetter = fn;
    },
    isWeAssetsAvailable,
    setActiveWallpaper,
    prunePinnedSessions,
    releaseOldVideoPins: prunePinnedSessions,
    getPayloadProgress,
    inject,
    close,
  };
}
