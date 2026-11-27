/**
 * Read-only Wallpaper Engine official local assets provider (`we-assets.mjs`).
 *
 * Implements WebWallGL's `/api/local-assets` HTTP contract (`renderer/src/local-assets.ts`):
 * - `GET /api/local-assets` -> `{ ok, roots: [{ id: 'local', dir }] }`
 * - `GET /api/local-assets/local/materials/index.json` -> `{ names }`
 * - `GET /api/local-assets/local/materials/<name>.tex` -> raw `.tex` bytes
 * - `GET /api/local-assets/local/<rel>` -> raw fallback asset bytes (e.g. `fonts/*`)
 *
 * Strictly read-only from the user's local Wallpaper Engine installation (`assets/`);
 * copyrighted WE assets are never copied into the plugin repository.
 */

import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import {
  lstat as lstatAsync,
  readdir,
  realpath as realpathAsync,
  stat as statAsync,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WE_ASSETS_SOURCE_ID = 'local';
const INDEX_CACHE_TTL_MS = 60_000;
const ROOT_VALIDATE_TTL_MS = 3_000;
const ROOT_VALIDATE_MAX_ENTRIES = 32;
const REALPATH_CACHE_MAX_ENTRIES = 256;

const indexCache = new Map(); // normRoot -> { names, etag, body, expiresAt }
const indexInflight = new Map(); // normRoot -> Promise<{ names, etag, body }>
const validatedRootCache = new Map(); // rawKey -> { realRoot, expiresAt }
const assetRealpathCache = new Map(); // candKey -> realCand

function safeRealpath(targetPath) {
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return '';
  }
}

async function safeRealpathAsync(targetPath) {
  try {
    return typeof realpathAsync.native === 'function'
      ? await realpathAsync.native(targetPath)
      : await realpathAsync(targetPath);
  } catch {
    return '';
  }
}

function isWithinRoot(rootReal, candReal) {
  if (!rootReal || !candReal) return false;
  const r = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
  const c = process.platform === 'win32' ? candReal.toLowerCase() : candReal;
  if (c === r) return false;
  const rel = relative(r, c);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(`..${sep}`);
}

function hasRawTraversal(rawUrl) {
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
  for (const candidate of [pathPart, decoded]) {
    const segs = candidate.split('/');
    for (const seg of segs) {
      const low = seg.toLowerCase();
      if (seg === '..' || low === '%2e%2e' || low === '.%2e' || low === '%2e.') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates that `dirPath` exists and contains a non-symlink `materials/` directory.
 * Returns the canonical resolved path on success, or `''` otherwise.
 */
export function validateWeAssetsDir(dirPath) {
  const raw = typeof dirPath === 'string' ? dirPath.trim() : '';
  if (!raw) return '';
  try {
    const abs = resolve(raw);
    if (!existsSync(abs) || !statSync(abs).isDirectory()) return '';
    const realRoot = safeRealpath(abs) || abs;
    const matDir = join(realRoot, 'materials');
    if (!existsSync(matDir)) return '';
    const matLst = lstatSync(matDir);
    if (matLst.isSymbolicLink() || !statSync(matDir).isDirectory()) return '';
    const matReal = safeRealpath(matDir);
    if (!isWithinRoot(realRoot, matReal)) return '';
    return realRoot;
  } catch {
    return '';
  }
}

/**
 * Resolves the active WE `assets/` directory from explicit override, `WE_LOCAL_ASSETS`,
 * or discovered Steam Wallpaper Engine installation directories (`<weInstallDir>/assets`).
 */
export function resolveWeAssetsDir({ explicitDir = '', weInstallDir = '', weInstallDirs = [] } = {}) {
  const candidates = [
    explicitDir,
    process.env.WE_LOCAL_ASSETS,
    weInstallDir ? join(String(weInstallDir), 'assets') : '',
    ...(Array.isArray(weInstallDirs)
      ? weInstallDirs.map((d) => (d ? join(String(d), 'assets') : ''))
      : []),
  ];
  for (const cand of candidates) {
    const valid = validateWeAssetsDir(cand);
    if (valid) return valid;
  }
  return '';
}

async function validateWeAssetsDirAsync(dirPath) {
  const raw = typeof dirPath === 'string' ? dirPath.trim() : '';
  if (!raw) return '';
  const key = process.platform === 'win32' ? raw.toLowerCase() : raw;
  const now = Date.now();
  const cached = validatedRootCache.get(key);
  if (cached && cached.expiresAt > now) {
    return cached.realRoot;
  }
  try {
    const abs = resolve(raw);
    const rootSt = await statAsync(abs);
    if (!rootSt.isDirectory()) return '';
    const realRoot = (await safeRealpathAsync(abs)) || abs;
    const matDir = join(realRoot, 'materials');
    const matLst = await lstatAsync(matDir);
    if (matLst.isSymbolicLink() || !matLst.isDirectory()) return '';
    const matReal = await safeRealpathAsync(matDir);
    if (!isWithinRoot(realRoot, matReal)) return '';
    validatedRootCache.delete(key);
    validatedRootCache.set(key, { realRoot, expiresAt: now + ROOT_VALIDATE_TTL_MS });
    while (validatedRootCache.size > ROOT_VALIDATE_MAX_ENTRIES) {
      const oldest = validatedRootCache.keys().next().value;
      validatedRootCache.delete(oldest);
    }
    return realRoot;
  } catch {
    return '';
  }
}

async function listWeAssetNamesEntryAsync(validRoot) {
  const cacheKey = process.platform === 'win32' ? validRoot.toLowerCase() : validRoot;
  const now = Date.now();
  const cached = indexCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached;
  }
  const flying = indexInflight.get(cacheKey);
  if (flying) return flying;

  const job = (async () => {
    const matRoot = (await safeRealpathAsync(join(validRoot, 'materials'))) || join(validRoot, 'materials');
    const names = [];

    const walk = async (dirAbs, prefixPosix, depth) => {
      if (depth > 8) return;
      let entries;
      try {
        entries = await readdir(dirAbs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        if (ent.isSymbolicLink()) continue;
        const full = join(dirAbs, ent.name);
        const real = await safeRealpathAsync(full);
        if (!isWithinRoot(matRoot, real)) continue;
        if (ent.isDirectory()) {
          const nextPrefix = prefixPosix ? `${prefixPosix}/${ent.name}` : ent.name;
          await walk(real, nextPrefix, depth + 1);
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.tex')) {
          const stem = ent.name.slice(0, -4);
          if (stem) {
            names.push(prefixPosix ? `${prefixPosix}/${stem}` : stem);
          }
        }
      }
    };

    await walk(matRoot, '', 0);
    names.sort();
    const body = Buffer.from(JSON.stringify({ names }), 'utf8');
    const etag = `"weidx-${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
    const entry = { names, body, etag, expiresAt: Date.now() + INDEX_CACHE_TTL_MS };
    indexCache.set(cacheKey, entry);
    return entry;
  })();

  indexInflight.set(cacheKey, job);
  try {
    return await job;
  } finally {
    indexInflight.delete(cacheKey);
  }
}

/**
 * Recursively collects relative POSIX paths of `*.tex` files under `<rootDir>/materials`
 * (with `.tex` stripped), cached for 60 seconds per validated `rootDir`.
 */
export async function listWeAssetNames(rootDir) {
  const validRoot = await validateWeAssetsDirAsync(rootDir);
  if (!validRoot) return [];
  const entry = await listWeAssetNamesEntryAsync(validRoot);
  return entry.names;
}

/**
 * Strictly resolves a relative asset path under `rootDir` (rejecting traversal, `.`,
 * symlinks escaping `rootDir`, NUL bytes, backslashes, or invalid URI encodings).
 */
export function resolveWeAssetFile(rootDir, relSegments) {
  const realRoot = validateWeAssetsDir(rootDir);
  if (!realRoot) return { status: 404, absPath: null };
  if (!Array.isArray(relSegments) || relSegments.length === 0) {
    return { status: 404, absPath: null };
  }

  const decodedSegs = [];
  for (const rawSeg of relSegments) {
    if (typeof rawSeg !== 'string') return { status: 403, absPath: null };
    let seg = '';
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return { status: 403, absPath: null };
    }
    if (!seg) continue;
    if (seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return { status: 403, absPath: null };
    }
    decodedSegs.push(seg);
  }
  if (decodedSegs.length === 0) {
    return { status: 404, absPath: null };
  }

  const candidate = resolve(realRoot, ...decodedSegs);
  const relCheck = relative(
    process.platform === 'win32' ? realRoot.toLowerCase() : realRoot,
    process.platform === 'win32' ? candidate.toLowerCase() : candidate,
  );
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck) || relCheck.includes(`..${sep}`)) {
    return { status: 403, absPath: null };
  }

  let lst;
  try {
    lst = lstatSync(candidate);
  } catch {
    return { status: 404, absPath: null };
  }
  if (lst.isSymbolicLink()) {
    return { status: 403, absPath: null };
  }
  const realCand = safeRealpath(candidate);
  if (!isWithinRoot(realRoot, realCand)) {
    return { status: 403, absPath: null };
  }
  if (!lst.isFile()) {
    return { status: 404, absPath: null };
  }

  return {
    status: 200,
    absPath: realCand,
    relPosix: decodedSegs.join('/'),
  };
}

async function resolveWeAssetFileAsync(realRoot, relSegments) {
  if (!realRoot || !Array.isArray(relSegments) || relSegments.length === 0) {
    return { status: 404, absPath: null };
  }

  const decodedSegs = [];
  for (const rawSeg of relSegments) {
    if (typeof rawSeg !== 'string') return { status: 403, absPath: null };
    let seg = '';
    try {
      seg = decodeURIComponent(rawSeg);
    } catch {
      return { status: 403, absPath: null };
    }
    if (!seg) continue;
    if (seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return { status: 403, absPath: null };
    }
    decodedSegs.push(seg);
  }
  if (decodedSegs.length === 0) {
    return { status: 404, absPath: null };
  }

  const candidate = resolve(realRoot, ...decodedSegs);
  const relCheck = relative(
    process.platform === 'win32' ? realRoot.toLowerCase() : realRoot,
    process.platform === 'win32' ? candidate.toLowerCase() : candidate,
  );
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck) || relCheck.includes(`..${sep}`)) {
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

  const rpKey = `${candidate}|${lst.dev}:${lst.ino}:${Math.trunc(lst.mtimeMs)}`;
  let realCand = assetRealpathCache.get(rpKey);
  if (realCand) {
    assetRealpathCache.delete(rpKey);
    assetRealpathCache.set(rpKey, realCand);
  } else {
    realCand = await safeRealpathAsync(candidate);
    if (realCand) {
      assetRealpathCache.set(rpKey, realCand);
      while (assetRealpathCache.size > REALPATH_CACHE_MAX_ENTRIES) {
        const oldest = assetRealpathCache.keys().next().value;
        assetRealpathCache.delete(oldest);
      }
    }
  }
  if (!isWithinRoot(realRoot, realCand)) {
    return { status: 403, absPath: null };
  }

  return {
    status: 200,
    absPath: realCand,
    stat: lst,
    relPosix: decodedSegs.join('/'),
  };
}

/**
 * Handles `GET`/`HEAD` requests for `/api/local-assets` and `/api/local-assets/*`.
 */
export async function handleLocalAssetsRequest(
  req,
  res,
  { getAssetsDir, sendJson, serveFileWithRange, corsHeaders = null } = {},
) {
  if (corsHeaders && typeof corsHeaders === 'object') {
    for (const [k, v] of Object.entries(corsHeaders)) {
      res.setHeader(k, v);
    }
  }

  const method = String(req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    sendJson(req, res, 405, { error: 'Method Not Allowed' });
    return;
  }

  const rawUrl = req.url || '/';
  if (hasRawTraversal(rawUrl)) {
    sendJson(req, res, 403, { error: 'Forbidden: path traversal blocked' });
    return;
  }

  let pathname = '';
  try {
    pathname = new URL(rawUrl, 'http://127.0.0.1').pathname;
  } catch {
    sendJson(req, res, 400, { error: 'Malformed URL' });
    return;
  }

  const prefix = '/api/local-assets';
  if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
    sendJson(req, res, 404, { error: 'Route not found' });
    return;
  }

  const rest = pathname.slice(prefix.length);
  const rootDir = await validateWeAssetsDirAsync(typeof getAssetsDir === 'function' ? getAssetsDir() : '');

  if (rest === '' || rest === '/') {
    sendJson(req, res, 200, {
      ok: Boolean(rootDir),
      roots: rootDir ? [{ id: WE_ASSETS_SOURCE_ID, dir: rootDir }] : [],
    });
    return;
  }

  if (!rootDir) {
    sendJson(req, res, 404, { ok: false, error: 'WE local assets directory unavailable' });
    return;
  }

  const rawSegs = rest.replace(/^\/+/, '').split('/').filter(Boolean);
  if (rawSegs.length === 0) {
    sendJson(req, res, 400, { error: 'Invalid local-assets path' });
    return;
  }

  let sourceId = '';
  try {
    sourceId = decodeURIComponent(rawSegs[0]);
  } catch {
    sendJson(req, res, 400, { error: 'Malformed local-assets source id' });
    return;
  }
  if (sourceId !== WE_ASSETS_SOURCE_ID) {
    sendJson(req, res, 404, { error: `Unknown local asset source: ${sourceId}` });
    return;
  }

  const assetSegs = rawSegs.slice(1);
  if (assetSegs.length === 0) {
    sendJson(req, res, 400, { error: 'Missing local asset path' });
    return;
  }

  const decodedForIndex = [];
  for (const seg of assetSegs) {
    try {
      decodedForIndex.push(decodeURIComponent(seg));
    } catch {
      sendJson(req, res, 400, { error: 'Malformed local asset path' });
      return;
    }
  }
  if (decodedForIndex.join('/') === 'materials/index.json') {
    const idxEntry = await listWeAssetNamesEntryAsync(rootDir);
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'private, max-age=60',
      ETag: idxEntry.etag,
    };
    if (req.headers?.['if-none-match'] === idxEntry.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, {
      ...headers,
      'Content-Length': idxEntry.body.length,
    });
    if (method === 'HEAD') res.end();
    else res.end(idxEntry.body);
    return;
  }

  const resolved = await resolveWeAssetFileAsync(rootDir, assetSegs);
  if (resolved.status === 403) {
    sendJson(req, res, 403, { error: 'Forbidden: path outside WE local assets directory' });
    return;
  }
  if (resolved.status !== 200 || !resolved.absPath) {
    sendJson(req, res, 404, { error: 'Local asset not found' });
    return;
  }

  await serveFileWithRange(req, res, resolved.absPath, {
    useMp4Vfs: false,
    cacheControl: 'public, max-age=3600',
    extraHeaders: corsHeaders,
    knownStat: resolved.stat,
  });
}
