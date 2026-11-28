/**
 * Wallpaper Engine `scene.pkg` / `.tex` Binary Reader + WE `project.json` Properties Parser (`pkg-scene.mjs`)
 *
 * Ports `dsh-plugin-wallpaper-engine`:
 *   - `lib/pkg-read.js`: Bounds-checked `PKGV` container parser + official pure-JS `LZ4` block-chain
 *     decompressor (`MAX_DECOMPRESSED_BYTES = 256 MiB`, `MAX_PKG_ENTRY_BYTES = 512 MiB`).
 *   - `lib/scene-manifest.js` + `lib/media/scene-probe.js`: `TEXV0005` / `TEXI0001` / `TEXB0001..0004`
 *     texture container parser that locates and extracts author-embedded `MP4` video streams
 *     (`TEXB0004` with MP4 magic `ftyp` or video flag) and packaged BGM audio (`.mp3/.ogg/.wav/.flac/.m4a`),
 *     while filtering out mask/lut/flow/ripple helper textures and fencing symlinks/paths.
 *   - `lib/we-props.js` + `src/we-cond.js`: Parses `project.json` `general.properties` (float `order`
 *     sorting, mixed-type `combo` options, HTML stripping, `zh-chs -> zh-cht -> en-us` per-key
 *     localization) and evaluates Wallpaper Engine visibility `condition` expressions.
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import {
  mkdir as mkdirAsync,
  open as openAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { deflate, deflateSync } from 'node:zlib';

const deflateAsync = promisify(deflate);
import {
  probeMp4MetadataFromBuffer,
  probeMp4MetadataFromFd,
  probeVideoMetadata,
} from './mp4-vfs.mjs';

export const MAX_DECOMPRESSED_BYTES = 256 * 1024 * 1024;
export const MAX_PKG_ENTRY_BYTES = 512 * 1024 * 1024;
export const PKG_ENTRY_FLAG_LZ4 = 1;

const PKG_TOC_CACHE_MAX_ENTRIES = 64;
const PKG_TOC_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SCENE_CONTAINER_CACHE_MAX_ENTRIES = 48;
const SCENE_CONTAINER_CACHE_MAX_BYTES = 4 * 1024 * 1024;
const SCENE_VISUAL_PLAN_CACHE_MAX_ENTRIES = 32;
const SCENE_VISUAL_PLAN_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const DECODED_TEX_CACHE_MAX_ENTRIES = 24;
const DECODED_TEX_CACHE_MAX_BYTES = 48 * 1024 * 1024;
const DECODED_TEX_MAX_SINGLE_BYTES = 16 * 1024 * 1024;

function createBoundedLru({ maxEntries, maxBytes }) {
  const map = new Map(); // key -> { value, bytes }
  let totalBytes = 0;

  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      map.delete(key);
      map.set(key, hit);
      return hit.value;
    },
    set(key, value, bytes = 1024) {
      const size = Math.max(64, Number(bytes) || 64);
      if (size > maxBytes) return;
      const prev = map.get(key);
      if (prev) {
        totalBytes = Math.max(0, totalBytes - prev.bytes);
        map.delete(key);
      }
      while (map.size > 0 && (map.size >= maxEntries || totalBytes + size > maxBytes)) {
        const [oldestKey, oldestVal] = map.entries().next().value;
        map.delete(oldestKey);
        totalBytes = Math.max(0, totalBytes - (oldestVal?.bytes || 0));
      }
      map.set(key, { value, bytes: size });
      totalBytes += size;
    },
    clear() {
      map.clear();
      totalBytes = 0;
    },
    stats() {
      return { entries: map.size, bytes: totalBytes, maxEntries, maxBytes };
    },
  };
}

const pkgTocCache = createBoundedLru({
  maxEntries: PKG_TOC_CACHE_MAX_ENTRIES,
  maxBytes: PKG_TOC_CACHE_MAX_BYTES,
});
const sceneContainerCache = createBoundedLru({
  maxEntries: SCENE_CONTAINER_CACHE_MAX_ENTRIES,
  maxBytes: SCENE_CONTAINER_CACHE_MAX_BYTES,
});
const sceneVisualPlanCache = createBoundedLru({
  maxEntries: SCENE_VISUAL_PLAN_CACHE_MAX_ENTRIES,
  maxBytes: SCENE_VISUAL_PLAN_CACHE_MAX_BYTES,
});
const decodedTexCache = createBoundedLru({
  maxEntries: DECODED_TEX_CACHE_MAX_ENTRIES,
  maxBytes: DECODED_TEX_CACHE_MAX_BYTES,
});
const inflightPkgTasks = new Map(); // key -> { promise, ac, activeWaiters }

export function clearPkgSceneCaches() {
  pkgTocCache.clear();
  sceneContainerCache.clear();
  sceneVisualPlanCache.clear();
  decodedTexCache.clear();
}

function coalesceInflightAsync(key, runnerFn, signal = null) {
  if (signal?.aborted) return Promise.resolve(null);
  let entry = inflightPkgTasks.get(key);
  if (!entry) {
    const ac = new AbortController();
    const promise = Promise.resolve()
      .then(() => runnerFn(ac.signal))
      .finally(() => {
        if (inflightPkgTasks.get(key)?.promise === promise) {
          inflightPkgTasks.delete(key);
        }
      });
    entry = { promise, ac, activeWaiters: 0 };
    inflightPkgTasks.set(key, entry);
  }
  entry.activeWaiters += 1;

  if (!signal) {
    return entry.promise.finally(() => {
      entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
    });
  }

  return new Promise((resolveWaiter, rejectWaiter) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
      if (entry.activeWaiters === 0 && !entry.ac.signal.aborted) {
        try { entry.ac.abort(); } catch { /* ignore */ }
      }
      resolveWaiter(null);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        resolveWaiter(signal.aborted ? null : val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        rejectWaiter(err);
      },
    );
  });
}

function estimatePkgEntriesBytes(entries) {
  let bytes = 256;
  for (let i = 0; i < entries.length; i += 1) {
    bytes += 96 + ((entries[i]?.path?.length || 0) * 2);
  }
  return bytes;
}

function computeCacheStampForPath(absPath, st) {
  if (st.isDirectory()) {
    let extra = '';
    try {
      extra = readdirSync(absPath).slice(0, 48).join(',');
    } catch { /* ignore */ }
    let sceneJsonStamp = '';
    try {
      const sjSt = statSync(join(absPath, 'scene.json'));
      sceneJsonStamp = `${Math.trunc(sjSt.mtimeMs)}:${sjSt.size}`;
    } catch { /* ignore */ }
    return `${absPath}|d|${Math.trunc(st.mtimeMs)}|${sceneJsonStamp}|${extra}`;
  }
  return `${absPath}|f|${st.size}|${Math.trunc(st.mtimeMs)}`;
}

const utf8Decoder = new TextDecoder('utf-8');

class BinaryReader {
  constructor(bytes, label = 'pkg') {
    this.data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.label = label;
    this.view = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    this.pos = 0;
  }

  get remaining() {
    return this.view.byteLength - this.pos;
  }

  need(n) {
    if (n < 0 || this.pos + n > this.view.byteLength) {
      throw new Error(`${this.label}: unexpected end of data`);
    }
  }

  u8() {
    this.need(1);
    return this.view.getUint8(this.pos++);
  }

  i32() {
    this.need(4);
    const v = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u32() {
    this.need(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  u64() {
    const lo = this.u32();
    const hi = this.u32();
    return hi * 0x100000000 + lo;
  }

  bytes(n) {
    this.need(n);
    const sub = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return sub;
  }

  sizedString(maxLen = 4096) {
    const len = this.i32();
    if (len < 0 || len > maxLen) {
      throw new Error(`${this.label}: invalid string length ${len}`);
    }
    return utf8Decoder.decode(this.bytes(len));
  }

  nstring(maxLen = 65536) {
    const start = this.pos;
    const limit = Math.min(this.view.byteLength, start + maxLen);
    let end = start;
    while (end < limit && this.view.getUint8(end) !== 0) end += 1;
    if (end >= limit) throw new Error(`${this.label}: unterminated string`);
    const out = utf8Decoder.decode(this.data.subarray(start, end));
    this.pos = end + 1;
    return out;
  }
}

/**
 * Decompress a single raw LZ4 block (used in PKGV LZ4 block chains and TEXB mipmaps).
 */
export function lz4DecompressBlock(srcInput, dstSize) {
  const src = srcInput instanceof Uint8Array ? srcInput : new Uint8Array(srcInput);
  if (!Number.isInteger(dstSize) || dstSize < 0 || dstSize > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`lz4: decompressed size out of bounds (${dstSize})`);
  }
  if (dstSize === 0) return new Uint8Array(0);

  const dst = new Uint8Array(dstSize);
  let ip = 0;
  let op = 0;

  while (ip < src.length) {
    const token = src[ip++];
    let literalLen = token >>> 4;
    if (literalLen === 15) {
      let s;
      do {
        if (ip >= src.length) throw new Error('lz4: truncated literal length');
        s = src[ip++];
        literalLen += s;
      } while (s === 255);
    }
    if (ip + literalLen > src.length || op + literalLen > dstSize) {
      throw new Error('lz4: literal run out of bounds');
    }
    dst.set(src.subarray(ip, ip + literalLen), op);
    ip += literalLen;
    op += literalLen;

    if (ip >= src.length) break;

    if (ip + 2 > src.length) throw new Error('lz4: truncated match offset');
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) {
      throw new Error(`lz4: invalid match offset ${offset}`);
    }

    let matchLen = token & 0x0f;
    if (matchLen === 15) {
      let s;
      do {
        if (ip >= src.length) throw new Error('lz4: truncated match length');
        s = src[ip++];
        matchLen += s;
      } while (s === 255);
    }
    matchLen += 4;
    if (op + matchLen > dstSize) {
      throw new Error('lz4: match run out of bounds');
    }
    for (let i = 0; i < matchLen; i += 1) {
      dst[op] = dst[op - offset];
      op += 1;
    }
  }

  if (op !== dstSize) {
    throw new Error(`lz4: decoded ${op} bytes, expected ${dstSize}`);
  }
  return dst;
}

const LZ4_ASYNC_YIELD_BYTES = 4 * 1024 * 1024;

async function lz4DecompressBlockAsync(srcInput, dstSize, { signal = null } = {}) {
  if (signal?.aborted) return null;
  const src = srcInput instanceof Uint8Array ? srcInput : new Uint8Array(srcInput);
  if (!Number.isInteger(dstSize) || dstSize < 0 || dstSize > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`lz4: decompressed size out of bounds (${dstSize})`);
  }
  if (dstSize === 0) return new Uint8Array(0);

  const dst = new Uint8Array(dstSize);
  let ip = 0;
  let op = 0;
  let nextYieldOp = LZ4_ASYNC_YIELD_BYTES;

  while (ip < src.length) {
    const token = src[ip++];
    let literalLen = token >>> 4;
    if (literalLen === 15) {
      let s;
      do {
        if (ip >= src.length) throw new Error('lz4: truncated literal length');
        s = src[ip++];
        literalLen += s;
      } while (s === 255);
    }
    if (ip + literalLen > src.length || op + literalLen > dstSize) {
      throw new Error('lz4: literal run out of bounds');
    }
    dst.set(src.subarray(ip, ip + literalLen), op);
    ip += literalLen;
    op += literalLen;

    if (ip >= src.length) break;

    if (ip + 2 > src.length) throw new Error('lz4: truncated match offset');
    const offset = src[ip] | (src[ip + 1] << 8);
    ip += 2;
    if (offset === 0 || offset > op) {
      throw new Error(`lz4: invalid match offset ${offset}`);
    }

    let matchLen = token & 0x0f;
    if (matchLen === 15) {
      let s;
      do {
        if (ip >= src.length) throw new Error('lz4: truncated match length');
        s = src[ip++];
        matchLen += s;
      } while (s === 255);
    }
    matchLen += 4;
    if (op + matchLen > dstSize) {
      throw new Error('lz4: match run out of bounds');
    }
    for (let i = 0; i < matchLen; i += 1) {
      dst[op] = dst[op - offset];
      op += 1;
    }

    if (op >= nextYieldOp) {
      if (signal?.aborted) return null;
      await sleepMs(0);
      if (signal?.aborted) return null;
      nextYieldOp = op + LZ4_ASYNC_YIELD_BYTES;
    }
  }

  if (signal?.aborted) return null;
  if (op !== dstSize) {
    throw new Error(`lz4: decoded ${op} bytes, expected ${dstSize}`);
  }
  return dst;
}

/**
 * Probe whether a PKG entry payload is an LZ4 block-chain (`[u64 origSize]` followed by
 * `[i32 decompSize][i32 compSize][compBytes]...` summing exactly to `origSize` and `entryLen`).
 */
export function probeLz4Chain(entryBytes) {
  if (entryBytes.byteLength < 16) return null;
  const r = new BinaryReader(entryBytes, 'pkg-lz4');
  const totalOrig = r.u64();
  if (totalOrig <= 0 || totalOrig > MAX_DECOMPRESSED_BYTES) return null;

  let sumOrig = 0;
  let blocks = 0;
  while (r.remaining > 0) {
    if (r.remaining < 8) return null;
    const decLen = r.i32();
    const cmpLen = r.i32();
    if (decLen <= 0 || decLen > MAX_DECOMPRESSED_BYTES || cmpLen <= 0 || cmpLen > r.remaining) {
      return null;
    }
    r.pos += cmpLen;
    sumOrig += decLen;
    blocks += 1;
    if (sumOrig > totalOrig) return null;
  }
  if (blocks === 0 || sumOrig !== totalOrig) return null;
  return { originalSize: totalOrig, blocks };
}

function decompressLz4Chain(entryBytes) {
  const r = new BinaryReader(entryBytes, 'pkg-lz4');
  const totalOrig = r.u64();
  if (totalOrig < 0 || totalOrig > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`pkg: lz4 total size out of bounds (${totalOrig})`);
  }
  const out = new Uint8Array(totalOrig);
  let outPos = 0;
  while (r.remaining > 0) {
    const decLen = r.i32();
    const cmpLen = r.i32();
    if (decLen <= 0 || outPos + decLen > totalOrig || cmpLen <= 0 || cmpLen > r.remaining) {
      throw new Error('pkg: corrupted lz4 block chain');
    }
    const rawSlice = r.bytes(cmpLen);
    if (cmpLen === decLen) {
      out.set(rawSlice, outPos);
    } else {
      const block = lz4DecompressBlock(rawSlice, decLen);
      out.set(block, outPos);
    }
    outPos += decLen;
  }
  if (outPos !== totalOrig) throw new Error('pkg: incomplete lz4 chain');
  return out;
}

async function decompressLz4ChainAsync(entryBytes, { signal = null } = {}) {
  if (signal?.aborted) return null;
  const r = new BinaryReader(entryBytes, 'pkg-lz4');
  const totalOrig = r.u64();
  if (totalOrig < 0 || totalOrig > MAX_DECOMPRESSED_BYTES) {
    throw new Error(`pkg: lz4 total size out of bounds (${totalOrig})`);
  }
  const out = new Uint8Array(totalOrig);
  let outPos = 0;
  let blocks = 0;
  while (r.remaining > 0) {
    if (signal?.aborted) return null;
    const decLen = r.i32();
    const cmpLen = r.i32();
    if (decLen <= 0 || outPos + decLen > totalOrig || cmpLen <= 0 || cmpLen > r.remaining) {
      throw new Error('pkg: corrupted lz4 block chain');
    }
    const rawSlice = r.bytes(cmpLen);
    if (cmpLen === decLen) {
      out.set(rawSlice, outPos);
    } else {
      const block = await lz4DecompressBlockAsync(rawSlice, decLen, { signal });
      if (!block) return null;
      out.set(block, outPos);
    }
    outPos += decLen;
    blocks += 1;
    if ((blocks & 3) === 3) {
      await sleepMs(0);
      if (signal?.aborted) return null;
    }
  }
  if (signal?.aborted) return null;
  if (outPos !== totalOrig) throw new Error('pkg: incomplete lz4 chain');
  return out;
}

/**
 * Parse a `PKGVxxxx` package buffer and return normalized directory entries.
 */
export function parsePkg(pkgInput) {
  const pkgData = pkgInput instanceof Uint8Array ? pkgInput : new Uint8Array(pkgInput);
  const r = new BinaryReader(pkgData, 'pkg');
  const magic = r.sizedString(32);
  if (!magic.startsWith('PKGV')) {
    throw new Error(`pkg: unsupported magic "${magic}"`);
  }
  const count = r.i32();
  if (count < 0 || count > 200000) {
    throw new Error(`pkg: unreasonable entry count ${count}`);
  }
  const rawEntries = [];
  for (let i = 0; i < count; i += 1) {
    const path = r.sizedString(2048).replace(/\\/g, '/').replace(/^\/+/, '');
    const offset = r.u32();
    const length = r.u32();
    if (length > MAX_PKG_ENTRY_BYTES) {
      throw new Error(`pkg: entry "${path}" exceeds max bytes (${length})`);
    }
    rawEntries.push({ path, relOffset: offset, length });
  }
  const dataBase = r.pos;
  return rawEntries.map((e) => {
    const absOffset = dataBase + e.relOffset;
    if (absOffset < dataBase || absOffset + e.length > pkgData.byteLength) {
      throw new Error(`pkg: entry "${e.path}" out of package bounds`);
    }
    const slice = pkgData.subarray(absOffset, absOffset + e.length);
    const lz4 = probeLz4Chain(slice);
    return {
      path: e.path,
      offset: absOffset,
      length: e.length,
      flags: lz4 ? PKG_ENTRY_FLAG_LZ4 : 0,
      originalSize: lz4 ? lz4.originalSize : e.length,
    };
  });
}

/**
 * Parse only the header directory of a `.pkg` file on disk using progressive head reads (64KB -> 1MB -> 8MB -> full).
 * Results are cached in a strictly bounded, mtime+size-validated LRU (`pkgTocCache`).
 */
export function parsePkgFile(absPkgPath) {
  const abs = resolve(absPkgPath);
  const st = statSync(abs);
  if (!st.isFile() || st.size < 12) throw new Error('pkg: invalid file');
  const tocKey = `${abs}|${st.size}|${Math.trunc(st.mtimeMs)}`;
  const cached = pkgTocCache.get(tocKey);
  if (cached) return cached.slice();

  const fd = openSync(abs, 'r');
  try {
    const steps = [64 * 1024, 1024 * 1024, 8 * 1024 * 1024, Math.min(st.size, 64 * 1024 * 1024)];
    for (const cap of steps) {
      const readLen = Math.min(st.size, cap);
      const buf = Buffer.allocUnsafe(readLen);
      const n = readSync(fd, buf, 0, readLen, 0);
      try {
        const r = new BinaryReader(buf.subarray(0, n), 'pkg-head');
        const magic = r.sizedString(32);
        if (!magic.startsWith('PKGV')) throw new Error(`bad magic ${magic}`);
        const count = r.i32();
        if (count < 0 || count > 200000) throw new Error('bad count');
        const raw = [];
        for (let i = 0; i < count; i += 1) {
          const path = r.sizedString(2048).replace(/\\/g, '/').replace(/^\/+/, '');
          const relOffset = r.u32();
          const length = r.u32();
          if (length > MAX_PKG_ENTRY_BYTES) throw new Error('entry too large');
          raw.push({ path, relOffset, length });
        }
        const dataBase = r.pos;
        const parsed = raw.map((e) => {
          const offset = dataBase + e.relOffset;
          if (offset + e.length > st.size) throw new Error('entry past EOF');
          return { path: e.path, offset, length: e.length };
        });
        pkgTocCache.set(tocKey, parsed, estimatePkgEntriesBytes(parsed));
        return parsed.slice();
      } catch (err) {
        if (readLen >= st.size || !String(err.message).includes('unexpected end')) {
          if (readLen >= st.size) throw err;
        }
      }
    }
    throw new Error('pkg: header index exceeds 64 MiB');
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Read and automatically decompress (if LZ4-chained) a PKG entry from memory. */
export function readPkgEntry(pkgInput, entry) {
  const pkgData = pkgInput instanceof Uint8Array ? pkgInput : new Uint8Array(pkgInput);
  if (entry.offset < 0 || entry.offset + entry.length > pkgData.byteLength) {
    throw new Error(`pkg: entry "${entry.path}" slice out of bounds`);
  }
  const raw = pkgData.subarray(entry.offset, entry.offset + entry.length);
  if ((entry.flags & PKG_ENTRY_FLAG_LZ4) || probeLz4Chain(raw)) {
    return decompressLz4Chain(raw);
  }
  return raw;
}

/** Read and automatically decompress a PKG entry from an open file path. */
export function readPkgFileEntry(absPkgPath, entry, sharedFd = -1) {
  if (entry.length > MAX_PKG_ENTRY_BYTES) throw new Error('pkg: entry too large');
  const ownFd = sharedFd < 0;
  const fd = ownFd ? openSync(absPkgPath, 'r') : sharedFd;
  try {
    const buf = Buffer.allocUnsafe(entry.length);
    const n = readSync(fd, buf, 0, entry.length, entry.offset);
    if (n !== entry.length) throw new Error('pkg: short entry read');
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    if (probeLz4Chain(u8)) return Buffer.from(decompressLz4Chain(u8));
    return buf;
  } finally {
    if (ownFd) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function isStrictSceneMaskPath(texPath) {
  const lower = String(texPath || '').toLowerCase();
  return lower.includes('/masks/') || lower.includes('\\masks\\') || /(?:^|[/\\_\-\s.])mask(?:$|[/\\_\-\s.0-9])/i.test(lower);
}

function isLikelyMaskOrHelper(texPath) {
  const lower = String(texPath || '').toLowerCase();
  if (isStrictSceneMaskPath(lower)) return true;
  const skipTokens = [
    '_batch', 'waterripple', 'waterflow', 'foliagesway', 'cursorripple', 'overlay', 'particle',
    'distort', 'warp', 'vortex', 'combined', 'isometric', 'diffract',
  ];
  if (skipTokens.some((tok) => lower.includes(tok))) return true;
  // Boundary-checked tokens so real artwork names like "Hornet in the Flowers.tex" or "waifu2x(noise_scale)" are not misclassified
  return /(?:^|[/\\_\-\s.])(flow|wave|noise|lut|glow|neon|strip|bulb|led|lens|flare|prism|black|phase|normal)(?:$|[/\\_\-\s.0-9])/i.test(lower);
}

function findMp4MagicOffset(bytes) {
  // Look for ISO BMFF `[size(4)]['ftyp']` within the first 64 bytes of payload or anywhere after TEX headers
  const limit = Math.min(bytes.length - 8, 4096);
  for (let i = 0; i <= limit; i += 1) {
    if (
      bytes[i + 4] === 0x66 && // 'f'
      bytes[i + 5] === 0x74 && // 't'
      bytes[i + 6] === 0x79 && // 'y'
      bytes[i + 7] === 0x70    // 'p'
    ) {
      const boxLen = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
      if (boxLen >= 8 && boxLen <= 128) return i;
    }
  }
  return -1;
}

/**
 * Parse a Wallpaper Engine `.tex` binary (`TEXV0005` + `TEXI0001` + `TEXB0001..0004`)
 * and extract an embedded MP4 payload if present.
 */
export function extractMp4FromTexBytes(texInput) {
  const bytes = texInput instanceof Uint8Array ? texInput : new Uint8Array(texInput);
  if (bytes.byteLength < 32) return null;

  try {
    const r = new BinaryReader(bytes, 'tex');
    const texv = r.nstring(16);
    if (!texv.startsWith('TEXV')) return null;
    const texi = r.nstring(16);
    if (!texi.startsWith('TEXI')) return null;

    /* const format = */ r.i32();
    const flags = r.i32();
    const texWidth = r.i32();
    const texHeight = r.i32();
    const imgWidth = r.i32();
    const imgHeight = r.i32();
    /* const unk = */ r.u32();

    const texb = r.nstring(16);
    if (!texb.startsWith('TEXB')) return null;
    const containerVer = Number(texb.slice(4)) || 1;

    /* const imageCount = */ r.i32();
    let freeImageFormat = -1;
    let isVideoMp4 = false;
    if (containerVer >= 3) {
      freeImageFormat = r.i32();
    }
    if (containerVer >= 4) {
      isVideoMp4 = r.i32() === 1;
      if (freeImageFormat === -1 && isVideoMp4) {
        // Video MP4 container inside TEXB0004
      }
    }

    const mipCount = r.i32();
    if (mipCount <= 0 || mipCount > 64) return null;

    // Read mipmap 0 header
    const mipW = r.i32();
    const mipH = r.i32();
    let lz4Flag = 0;
    let decompressedSize = 0;
    if (containerVer >= 2) {
      lz4Flag = r.i32();
      decompressedSize = r.i32();
    }
    const byteCount = r.i32();
    if (byteCount <= 0 || byteCount > r.remaining || byteCount > MAX_PKG_ENTRY_BYTES) {
      return null;
    }
    let payload = r.bytes(byteCount);
    if (lz4Flag === 1 && decompressedSize > 0) {
      payload = lz4DecompressBlock(payload, decompressedSize);
    }

    const mp4Start = findMp4MagicOffset(payload);
    if (mp4Start >= 0 && (isVideoMp4 || (flags & 0x20) !== 0 || mp4Start === 0)) {
      const bestW = (imgWidth > 0 && imgWidth <= 65536 ? imgWidth : 0) || mipW || texWidth || 0;
      const bestH = (imgHeight > 0 && imgHeight <= 65536 ? imgHeight : 0) || mipH || texHeight || 0;
      return {
        bytes: Buffer.from(payload.subarray(mp4Start)),
        width: bestW,
        height: bestH,
      };
    }
  } catch {
    // Fallback scan if custom TEX header variant still holds a raw non-compressed ftyp/moov/mdat MP4
  }

  // Fallback check on raw uncompressed TEXB0003 / TEXB0004 header area
  const headStr = Buffer.from(bytes.subarray(0, Math.min(128, bytes.length))).toString('latin1');
  if (headStr.includes('TEXV') && (headStr.includes('TEXB0004') || headStr.includes('TEXB0003'))) {
    const off = findMp4MagicOffset(bytes);
    if (off >= 0 && bytes.length - off >= 64) {
      return { bytes: Buffer.from(bytes.subarray(off)), width: 0, height: 0 };
    }
  }
  return null;
}

const AUDIO_EXT_RE = /\.(mp3|ogg|oga|wav|m4a|flac|aac)$/i;
const MAX_SCENE_JSON_BYTES = 32 * 1024 * 1024;

function parseSceneJsonInfo(rawInput) {
  try {
    const rawText = typeof rawInput === 'string'
      ? rawInput
      : Buffer.from(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength).toString('utf8');
    const stripped = rawText.replace(/^\uFEFF/, '').trim();
    if (!stripped) return null;
    let obj;
    try {
      obj = JSON.parse(stripped);
    } catch {
      obj = JSON.parse(stripped.replace(/,\s*([}\]])/g, '$1'));
    }
    if (!obj || typeof obj !== 'object') return null;
    const ortho = obj?.general?.orthogonalprojection;
    const w = Math.round(Number(ortho?.width));
    const h = Math.round(Number(ortho?.height));
    const validOrtho = Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 && w <= 65536 && h <= 65536;
    return {
      hasSceneJson: true,
      width: validOrtho ? w : 0,
      height: validOrtho ? h : 0,
      is3dCamera: Boolean(!validOrtho && obj?.camera),
    };
  } catch {
    return null;
  }
}

const MAX_TEX_IMAGE_PIXELS = 64_000_000;
const TEX_FREEIMAGE_EXTS = new Set([2, 13, 35]); // 2=JPEG, 13=PNG, 35=WEBP
const TEX_PIXEL_FORMATS = new Set([0, 4, 6, 7]); // 0=RGBA8888, 4=DXT5, 6=DXT3, 7=DXT1

/**
 * Fast header-only probe of `.tex` prefix bytes (`<= 256` bytes) for both video and static image detection.
 */
function probeTexHeader(headInput) {
  const bytes = headInput instanceof Uint8Array ? headInput : new Uint8Array(headInput);
  if (bytes.byteLength < 48) return { status: 'unsupported', width: 0, height: 0 };
  try {
    const r = new BinaryReader(bytes, 'tex-head');
    const texv = r.nstring(16);
    if (!texv.startsWith('TEXV')) return { status: 'unsupported', width: 0, height: 0 };
    const texi = r.nstring(16);
    if (!texi.startsWith('TEXI')) return { status: 'unsupported', width: 0, height: 0 };
    const format = r.i32();
    const flags = r.i32();
    const texWidth = r.i32();
    const texHeight = r.i32();
    const imgWidth = r.i32();
    const imgHeight = r.i32();
    r.u32(); // unk
    const texb = r.nstring(16);
    if (!texb.startsWith('TEXB')) return { status: 'unsupported', width: 0, height: 0 };
    const containerVer = Number(texb.slice(4)) || 1;
    const isVideoFlag = (flags & 0x20) !== 0;

    let imageCount = 1;
    if (r.remaining >= 4) imageCount = r.i32();
    let freeImageFormat = -1;
    let isVideoMp4 = false;
    if (containerVer >= 3 && r.remaining >= 4) {
      freeImageFormat = r.i32();
    }
    if (containerVer >= 4 && r.remaining >= 4) {
      isVideoMp4 = r.i32() === 1;
    }
    let mipW = 0;
    let mipH = 0;
    let lz4Flag = 0;
    let decompressedSize = 0;
    let byteCount = 0;
    let payloadOffset = -1;
    let payloadChecked = false;
    let mp4MagicRel = -1;
    let hasMp4Magic = false;
    if (r.remaining >= 4) {
      const mipCount = r.i32();
      if (mipCount > 0 && r.remaining >= 8) {
        mipW = r.i32();
        mipH = r.i32();
        if (containerVer >= 2 && r.remaining >= 8) {
          lz4Flag = r.i32();
          decompressedSize = r.i32();
        }
        if (r.remaining >= 4) {
          byteCount = r.i32();
          payloadOffset = r.pos;
          if (r.remaining >= 12) {
            payloadChecked = true;
            mp4MagicRel = findMp4MagicOffset(bytes.subarray(r.pos));
            hasMp4Magic = mp4MagicRel >= 0;
          }
        }
      }
    }
    const validImgW = imgWidth > 0 && imgWidth <= 65536 ? imgWidth : 0;
    const validImgH = imgHeight > 0 && imgHeight <= 65536 ? imgHeight : 0;
    const validMipW = mipW > 0 && mipW <= 65536 ? mipW : 0;
    const validMipH = mipH > 0 && mipH <= 65536 ? mipH : 0;
    const validTexW = texWidth > 0 && texWidth <= 65536 ? texWidth : 0;
    const validTexH = texHeight > 0 && texHeight <= 65536 ? texHeight : 0;
    const width = validImgW || validMipW || validTexW;
    const height = validImgH || validMipH || validTexH;
    const isSpritesheet = imageCount > 1 || (flags & 0x100) !== 0;

    const extra = {
      format,
      flags,
      imageCount,
      freeImageFormat,
      isSpritesheet,
      lz4Flag,
      decompressedSize,
      byteCount,
      payloadOffset,
      mp4MagicRel,
      width,
      height,
      texWidth,
      texHeight,
      mipW,
      mipH,
      containerVer,
    };

    if (isVideoMp4 || (hasMp4Magic && (isVideoFlag || containerVer >= 3))) {
      return { status: 'video', ...extra };
    }
    if (isVideoFlag && containerVer >= 3 && freeImageFormat === -1 && (lz4Flag === 1 || !payloadChecked)) {
      return { status: 'maybe-video', ...extra };
    }
    if (isVideoFlag) {
      return { status: 'video', ...extra };
    }
    const outW = imgWidth > 0 ? imgWidth : (mipW || texWidth || 0);
    const outH = imgHeight > 0 ? imgHeight : (mipH || texHeight || 0);
    const isSupportedStatic =
      outW >= 64 && outH >= 64 && outW <= 16384 && outH <= 16384 &&
      (TEX_FREEIMAGE_EXTS.has(freeImageFormat) || TEX_PIXEL_FORMATS.has(format));
    if (isSupportedStatic) {
      return { status: 'image', ...extra, width: outW, height: outH };
    }
    return { status: containerVer >= 4 ? 'maybe-video' : 'unsupported', ...extra };
  } catch {
    return { status: 'maybe-video', width: 0, height: 0 };
  }
}

function probePkgMp4EntryMetadata(absPkgPath, entry, sharedFd = -1) {
  const ownFd = sharedFd < 0;
  let fd = sharedFd;
  try {
    if (ownFd) fd = openSync(absPkgPath, 'r');
    const headLen = Math.min(entry.length, 32);
    if (headLen < 16) return null;
    const headBuf = Buffer.allocUnsafe(headLen);
    const n = readSync(fd, headBuf, 0, headLen, entry.offset);
    if (n < 16) return null;
    if (!probeLz4Chain(headBuf.subarray(0, n))) {
      return probeMp4MetadataFromFd(fd, entry.offset, entry.length);
    }
  } catch {
    return null;
  } finally {
    if (ownFd && fd >= 0) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  if (entry.length <= 64 * 1024 * 1024) {
    try {
      const raw = readPkgFileEntry(absPkgPath, entry, sharedFd);
      return probeMp4MetadataFromBuffer(raw);
    } catch {
      return null;
    }
  }
  return null;
}

function probeTexHeaderFast(headInput) {
  const res = probeTexHeader(headInput);
  if (res.status === 'video') return res;
  if (res.status === 'maybe-video') return { ...res, status: 'maybe-video' };
  return { ...res, status: 'not-video' };
}

function readPkgEntryHeaderPrefix(absPkgPath, entry, maxBytes = 256, sharedFd = -1) {
  const ownFd = sharedFd < 0;
  const fd = ownFd ? openSync(absPkgPath, 'r') : sharedFd;
  try {
    const probeLen = Math.min(entry.length, Math.max(maxBytes, 512));
    const buf = Buffer.allocUnsafe(probeLen);
    const n = readSync(fd, buf, 0, probeLen, entry.offset);
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, n);
    if (!probeLz4Chain(u8)) return u8.subarray(0, Math.min(n, maxBytes));
    // If PKGV entry itself is LZ4-chained, read first block if small enough
    if (n >= 16) {
      const decLen = buf.readInt32LE(8);
      const cmpLen = buf.readInt32LE(12);
      if (decLen > 0 && decLen <= 1024 * 1024 && cmpLen > 0 && 16 + cmpLen <= entry.length) {
        const blockBuf = Buffer.allocUnsafe(cmpLen);
        const bn = readSync(fd, blockBuf, 0, cmpLen, entry.offset + 16);
        if (bn === cmpLen) {
          return cmpLen === decLen ? blockBuf : lz4DecompressBlock(blockBuf, decLen);
        }
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (ownFd) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function computeSceneContainerHash(fileOrDirAbs) {
  try {
    const abs = resolve(fileOrDirAbs);
    const st = statSync(abs);
    let extra = '';
    if (st.isDirectory()) {
      const names = readdirSync(abs).slice(0, 32).join(',');
      extra = names;
    }
    return createHash('sha1')
      .update(`${abs}|${st.size}|${Math.trunc(st.mtimeMs)}|${extra}`)
      .digest('hex')
      .slice(0, 20);
  } catch {
    return '';
  }
}

function persistBufferAtomically(targetPath, bytes) {
  const dir = resolve(targetPath, '..');
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp${process.pid}.${Date.now()}`;
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    writeFileSync(tmpPath, buf);
    renameSync(tmpPath, targetPath);
    return true;
  } catch {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    return existsSync(targetPath);
  }
}

function scoreTexImageCandidate(width, height) {
  if (!(width > 0 && height > 0)) return 0;
  const area = width * height;
  const bonus = (width >= 512 || height >= 512) ? 2 : 1;
  const aspect = Math.max(width, height) / Math.max(1, Math.min(width, height));
  const aspectPenalty = aspect > 4 ? 0.25 : 1;
  return area * bonus * aspectPenalty;
}

/**
 * Inspect a packed `scene.pkg` file OR a loose scene project directory:
 * - Locates the highest-scoring embedded MP4 animation (`TEXB0004` or packaged `.mp4`)
 * - Locates the highest-scoring static background `.tex` texture (`TEXB0001..0004`)
 * - Locates packaged BGM audio (`.mp3/.ogg/.wav/...`)
 */
export function inspectSceneContainer(fileOrDirAbs, opts = {}) {
  const abs = resolve(String(fileOrDirAbs || ''));
  let st;
  try {
    st = lstatSync(abs);
    if (st.isSymbolicLink()) return { hasVideo: false, hasImage: false, hasAudio: false, entriesCount: 0 };
  } catch {
    return { hasVideo: false, hasImage: false, hasAudio: false, entriesCount: 0 };
  }

  const wantedSceneJson = typeof opts?.sceneFileName === 'string'
    && opts.sceneFileName.trim().toLowerCase().endsWith('.json')
    ? opts.sceneFileName.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
    : '';

  const cacheKey = `${computeCacheStampForPath(abs, st)}|${wantedSceneJson}`;
  const cachedContainer = sceneContainerCache.get(cacheKey);
  if (cachedContainer) return cachedContainer;

  if (st.isFile() && abs.toLowerCase().endsWith('.pkg')) {
    let pkgFd = -1;
    try {
      const entries = parsePkgFile(abs);
      pkgFd = openSync(abs, 'r');

      let sceneWidth = 0;
      let sceneHeight = 0;
      let hasSceneJson = false;
      let is3dCamera = false;
      const sceneJsonEntry = (wantedSceneJson
        ? entries.find((e) => e.path.toLowerCase() === wantedSceneJson)
        : null)
        || entries.find((e) => e.path.toLowerCase() === 'scene.json')
        || null;
      if (sceneJsonEntry && sceneJsonEntry.length > 0 && sceneJsonEntry.length <= MAX_SCENE_JSON_BYTES) {
        try {
          const sjInfo = parseSceneJsonInfo(readPkgFileEntry(abs, sceneJsonEntry, pkgFd));
          if (sjInfo) {
            hasSceneJson = sjInfo.hasSceneJson;
            sceneWidth = sjInfo.width;
            sceneHeight = sjInfo.height;
            is3dCamera = sjInfo.is3dCamera;
          }
        } catch { /* ignore unreadable scene.json */ }
      }

      // Prioritize non-helper `.tex` entries first, but DO NOT hard-exclude helper-named `.tex`
      // entries (e.g. `*_batch.tex` holding a real embedded 60fps MP4!).
      const texCandidates = entries
        .filter((e) => e.path.toLowerCase().endsWith('.tex') && e.length >= 256)
        .sort((a, b) => {
          const ha = isLikelyMaskOrHelper(a.path) ? 1 : 0;
          const hb = isLikelyMaskOrHelper(b.path) ? 1 : 0;
          if (ha !== hb) return ha - hb;
          return b.length - a.length;
        });
      const directMp4 = entries
        .filter((e) => e.path.toLowerCase().endsWith('.mp4'))
        .sort((a, b) => {
          const ha = isLikelyMaskOrHelper(a.path) ? 1 : 0;
          const hb = isLikelyMaskOrHelper(b.path) ? 1 : 0;
          if (ha !== hb) return ha - hb;
          return b.length - a.length;
        })[0] || null;
      const audioEntry = entries
        .filter((e) => AUDIO_EXT_RE.test(e.path))
        .sort((a, b) => b.length - a.length)[0] || null;

      let videoSource = null;
      if (directMp4) {
        const meta = probePkgMp4EntryMetadata(abs, directMp4, pkgFd);
        videoSource = {
          kind: 'pkg-mp4',
          entry: directMp4,
          width: meta?.width || 0,
          height: meta?.height || 0,
          durationSec: meta?.durationSec ?? null,
          fps: meta?.fps ?? null,
          fileSize: directMp4.length,
        };
      }

      let fallbackTexWidth = 0;
      let fallbackTexHeight = 0;
      let imageSource = null;
      let bestImageScore = 0;

      const toProbe = [];
      for (const cand of texCandidates) {
        const helper = isLikelyMaskOrHelper(cand.path);
        if (!helper && toProbe.length < 16) {
          toProbe.push(cand);
        } else if (helper && cand.length >= 256 * 1024 && toProbe.length < 28) {
          toProbe.push(cand);
        }
      }
      for (const cand of toProbe) {
        try {
          const isHelper = isLikelyMaskOrHelper(cand.path);
          const headPrefix = readPkgEntryHeaderPrefix(abs, cand, 256, pkgFd);
          if (headPrefix) {
            const probed = probeTexHeader(headPrefix);
            if (
              !isHelper
              && !probed.isSpritesheet
              && probed.width > 0
              && probed.height > 0
              && (probed.width * probed.height) > (fallbackTexWidth * fallbackTexHeight)
            ) {
              fallbackTexWidth = probed.width;
              fallbackTexHeight = probed.height;
            }
            if (!videoSource && probed.status === 'video') {
              videoSource = {
                kind: 'pkg-tex-mp4',
                entry: cand,
                width: probed.width,
                height: probed.height,
                fileSize: cand.length,
              };
              break;
            }
            if (!isHelper && probed.status === 'image') {
              const score = scoreTexImageCandidate(probed.width, probed.height);
              if (score > bestImageScore) {
                bestImageScore = score;
                imageSource = { kind: 'pkg-tex-img', entry: cand, width: probed.width, height: probed.height };
              }
              continue;
            }
            if (probed.status === 'unsupported') continue;
          }
          if (!videoSource) {
            const raw = readPkgFileEntry(abs, cand, pkgFd);
            const hit = extractMp4FromTexBytes(raw);
            if (hit && hit.bytes.length >= 64) {
              videoSource = {
                kind: 'pkg-tex-mp4',
                entry: cand,
                width: hit.width,
                height: hit.height,
                fileSize: cand.length,
              };
              break;
            }
          }
        } catch { /* skip unreadable tex */ }
      }

      const pkgResult = {
        containerKind: 'pkg',
        entriesCount: entries.length,
        hasVideo: Boolean(videoSource),
        videoSource,
        hasImage: Boolean(imageSource),
        imageSource,
        hasAudio: Boolean(audioEntry),
        audioEntry,
        sceneWidth,
        sceneHeight,
        hasSceneJson,
        is3dCamera,
        fallbackTexWidth,
        fallbackTexHeight,
      };
      sceneContainerCache.set(cacheKey, pkgResult, 2048);
      return pkgResult;
    } catch {
      return { containerKind: 'pkg', entriesCount: 0, hasVideo: false, hasImage: false, hasAudio: false };
    } finally {
      if (pkgFd >= 0) {
        try { closeSync(pkgFd); } catch { /* ignore */ }
      }
    }
  }

  // Loose scene directory (e.g. `scene.json` + `materials/*.tex` + `sounds/*.mp3`)
  const rootDir = st.isDirectory() ? resolve(fileOrDirAbs) : resolve(fileOrDirAbs, '..');
  let realRoot = rootDir;
  try { realRoot = realpathSync(rootDir); } catch { /* ignore */ }

  let sceneWidth = 0;
  let sceneHeight = 0;
  let hasSceneJson = false;
  let is3dCamera = false;
  const looseSceneCandidates = [];
  if (wantedSceneJson && !wantedSceneJson.includes('..')) {
    looseSceneCandidates.push(wantedSceneJson);
  }
  if (!looseSceneCandidates.includes('scene.json')) {
    looseSceneCandidates.push('scene.json');
  }
  for (const relName of looseSceneCandidates) {
    try {
      const candidate = resolve(rootDir, relName);
      const lst = lstatSync(candidate);
      if (!lst.isFile() || lst.isSymbolicLink() || lst.size <= 0 || lst.size > MAX_SCENE_JSON_BYTES) continue;
      const real = realpathSync(candidate);
      if (real !== realRoot && !real.startsWith(realRoot + sep)) continue;
      const sjInfo = parseSceneJsonInfo(readFileSync(real, 'utf8'));
      if (sjInfo) {
        hasSceneJson = sjInfo.hasSceneJson;
        sceneWidth = sjInfo.width;
        sceneHeight = sjInfo.height;
        is3dCamera = sjInfo.is3dCamera;
        break;
      }
    } catch { /* try next candidate */ }
  }

  const texFiles = [];
  const mp4Files = [];
  const audioFiles = [];

  function walkLoose(dir, depth) {
    if (depth > 4) return;
    let names;
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
        if (lst.isSymbolicLink()) continue;
        const real = realpathSync(full);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) continue;
      } catch {
        continue;
      }
      if (lst.isDirectory()) {
        walkLoose(full, depth + 1);
      } else if (lst.isFile()) {
        const lower = name.toLowerCase();
        const relPosix = relative(rootDir, full).split(sep).join('/');
        const helper = isLikelyMaskOrHelper(relPosix);
        if (lower.endsWith('.tex') && lst.size >= 256) {
          texFiles.push({ full, size: lst.size, helper });
        } else if (lower.endsWith('.mp4')) {
          mp4Files.push({ full, size: lst.size, helper });
        } else if (AUDIO_EXT_RE.test(lower)) {
          audioFiles.push({ full, size: lst.size });
        }
      }
    }
  }
  walkLoose(rootDir, 0);

  mp4Files.sort((a, b) => (Number(a.helper) - Number(b.helper)) || (b.size - a.size));
  texFiles.sort((a, b) => (Number(a.helper) - Number(b.helper)) || (b.size - a.size));
  audioFiles.sort((a, b) => b.size - a.size);

  const primaryMp4 = mp4Files.find((m) => !m.helper) || null;
  let videoSource = null;
  if (primaryMp4) {
    const meta = probeVideoMetadata(primaryMp4.full);
    videoSource = {
      kind: 'loose-mp4',
      absPath: primaryMp4.full,
      width: meta?.width || 0,
      height: meta?.height || 0,
      durationSec: meta?.durationSec ?? null,
      fps: meta?.fps ?? null,
      fileSize: primaryMp4.size,
    };
  }

  let fallbackTexWidth = 0;
  let fallbackTexHeight = 0;
  let imageSource = null;
  let bestImageScore = 0;
  const looseProbeList = [];
  for (const cand of texFiles) {
    if (!cand.helper && looseProbeList.length < 16) looseProbeList.push(cand);
    else if (cand.helper && cand.size >= 256 * 1024 && looseProbeList.length < 24) looseProbeList.push(cand);
  }
  for (const cand of looseProbeList) {
    try {
      const fd = openSync(cand.full, 'r');
      let headBuf;
      try {
        const cap = Math.min(cand.size, 256);
        headBuf = Buffer.allocUnsafe(cap);
        readSync(fd, headBuf, 0, cap, 0);
      } finally {
        closeSync(fd);
      }
      const probed = probeTexHeader(headBuf);
      if (
        !cand.helper
        && !probed.isSpritesheet
        && probed.width > 0
        && probed.height > 0
        && (probed.width * probed.height) > (fallbackTexWidth * fallbackTexHeight)
      ) {
        fallbackTexWidth = probed.width;
        fallbackTexHeight = probed.height;
      }
      if (!videoSource && probed.status === 'video') {
        videoSource = {
          kind: 'loose-tex-mp4',
          absPath: cand.full,
          width: probed.width,
          height: probed.height,
          fileSize: cand.size,
        };
        break;
      }
      if (!cand.helper && probed.status === 'image') {
        const score = scoreTexImageCandidate(probed.width, probed.height);
        if (score > bestImageScore) {
          bestImageScore = score;
          imageSource = { kind: 'loose-tex-img', absPath: cand.full, width: probed.width, height: probed.height };
        }
        continue;
      }
      if (probed.status === 'unsupported') continue;
      if (!videoSource) {
        const hit = extractMp4FromTexBytes(readFileSync(cand.full));
        if (hit && hit.bytes.length >= 64) {
          videoSource = {
            kind: 'loose-tex-mp4',
            absPath: cand.full,
            width: hit.width,
            height: hit.height,
            fileSize: cand.size,
          };
          break;
        }
      }
    } catch { /* ignore */ }
  }

  const looseResult = {
    containerKind: 'loose',
    entriesCount: texFiles.length + mp4Files.length + audioFiles.length,
    hasVideo: Boolean(videoSource),
    videoSource,
    hasImage: Boolean(imageSource),
    imageSource,
    hasAudio: Boolean(audioFiles[0]),
    audioAbsPath: audioFiles[0] ? audioFiles[0].full : null,
    sceneWidth,
    sceneHeight,
    hasSceneJson,
    is3dCamera,
    fallbackTexWidth,
    fallbackTexHeight,
  };
  sceneContainerCache.set(cacheKey, looseResult, 2048);
  return looseResult;
}

const AUDIO_EXTS_ORDER = Object.freeze(['.mp3', '.flac', '.ogg', '.wav', '.m4a', '.aac', '.oga']);
const AUDIO_MIME_BY_EXT = Object.freeze({
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
});
const IMAGE_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
});
const IMAGE_EXTS_CACHE_ORDER = Object.freeze(['.png', '.jpg', '.webp', '.gif', '.bmp']);
const ASYNC_COPY_CHUNK_BYTES = 4 * 1024 * 1024;
const MAX_DECODE_IMAGE_DIM = 8192;

let pkgTmpSeq = 0;

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function renameWithWindowsRetryAsync(srcPath, dstPath) {
  const delays = [15, 45, 110];
  let lastErr = null;
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      await renameAsync(srcPath, dstPath);
      return true;
    } catch (err) {
      lastErr = err;
      if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
        if (attempt < delays.length) {
          await sleepMs(delays[attempt]);
          continue;
        }
        try {
          if (existsSync(dstPath)) await unlinkAsync(dstPath);
          await renameAsync(srcPath, dstPath);
          return true;
        } catch (err2) {
          lastErr = err2;
        }
      }
      break;
    }
  }
  throw lastErr;
}

async function persistBufferAtomicallyAsync(targetPath, bytes) {
  const dir = resolve(targetPath, '..');
  await mkdirAsync(dir, { recursive: true });
  pkgTmpSeq += 1;
  const tmpPath = `${targetPath}.tmp${process.pid}.${Date.now()}.${pkgTmpSeq}`;
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    await writeFileAsync(tmpPath, buf);
    await renameWithWindowsRetryAsync(tmpPath, targetPath);
    return true;
  } catch {
    try { if (existsSync(tmpPath)) await unlinkAsync(tmpPath); } catch { /* ignore */ }
    return existsSync(targetPath);
  }
}

async function streamSliceToFileAtomicallyAsync(srcAbsPath, startOffset, byteLength, targetPath) {
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || !Number.isSafeInteger(byteLength) || byteLength <= 0) {
    return false;
  }
  const dir = resolve(targetPath, '..');
  await mkdirAsync(dir, { recursive: true });
  pkgTmpSeq += 1;
  const tmpPath = `${targetPath}.tmp${process.pid}.${Date.now()}.${pkgTmpSeq}`;
  let srcFh = null;
  let dstFh = null;
  try {
    srcFh = await openAsync(srcAbsPath, 'r');
    dstFh = await openAsync(tmpPath, 'w');
    const chunkBuf = Buffer.allocUnsafe(Math.min(ASYNC_COPY_CHUNK_BYTES, byteLength));
    let remaining = byteLength;
    let pos = startOffset;
    while (remaining > 0) {
      const toRead = Math.min(chunkBuf.length, remaining);
      const { bytesRead } = await srcFh.read(chunkBuf, 0, toRead, pos);
      if (bytesRead <= 0) throw new Error('pkg: unexpected EOF while streaming entry');
      let written = 0;
      while (written < bytesRead) {
        const res = await dstFh.write(chunkBuf, written, bytesRead - written);
        written += res.bytesWritten;
      }
      pos += bytesRead;
      remaining -= bytesRead;
    }
    await dstFh.close();
    dstFh = null;
    await srcFh.close();
    srcFh = null;
    await renameWithWindowsRetryAsync(tmpPath, targetPath);
    return true;
  } catch {
    if (dstFh) { try { await dstFh.close(); } catch { /* ignore */ } }
    if (srcFh) { try { await srcFh.close(); } catch { /* ignore */ } }
    try { if (existsSync(tmpPath)) await unlinkAsync(tmpPath); } catch { /* ignore */ }
    return existsSync(targetPath);
  }
}

async function readPkgFileEntryAsync(absPkgPath, entry, { signal = null } = {}) {
  if (signal?.aborted) return null;
  if (entry.length > MAX_PKG_ENTRY_BYTES) throw new Error('pkg: entry too large');
  const fh = await openAsync(absPkgPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(entry.length);
    let offset = 0;
    while (offset < entry.length) {
      if (signal?.aborted) return null;
      const toRead = Math.min(ASYNC_COPY_CHUNK_BYTES, entry.length - offset);
      const { bytesRead } = await fh.read(buf, offset, toRead, entry.offset + offset);
      if (bytesRead <= 0) throw new Error('pkg: short async entry read');
      offset += bytesRead;
    }
    if (signal?.aborted) return null;
    const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    if (probeLz4Chain(u8)) {
      const dec = await decompressLz4ChainAsync(u8, { signal });
      return dec ? Buffer.from(dec.buffer, dec.byteOffset, dec.byteLength) : null;
    }
    return buf;
  } finally {
    try { await fh.close(); } catch { /* ignore */ }
  }
}

async function readFileRangeAsync(absPath, startOffset, length, { signal = null } = {}) {
  if (signal?.aborted) return null;
  const fh = await openAsync(absPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      if (signal?.aborted) return null;
      const toRead = Math.min(ASYNC_COPY_CHUNK_BYTES, length - offset);
      const { bytesRead } = await fh.read(buf, offset, toRead, startOffset + offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    if (signal?.aborted) return null;
    return offset === length ? buf : buf.subarray(0, offset);
  } finally {
    try { await fh.close(); } catch { /* ignore */ }
  }
}

// ── Minimal Pure-JS PNG Encoder + DXT1/DXT3/DXT5/RGBA8888 `.tex` Image Decoder ──────────────

const PNG_CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

function pngCrc32(buf, start = 0, len = buf.length - start) {
  let c = 0xffffffff;
  const end = start + len;
  for (let i = start; i < end; i += 1) {
    c = PNG_CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type4, dataBuf) {
  const chunk = Buffer.allocUnsafe(12 + dataBuf.length);
  chunk.writeUInt32BE(dataBuf.length, 0);
  chunk.write(type4, 4, 4, 'latin1');
  dataBuf.copy(chunk, 8);
  const crc = pngCrc32(chunk, 4, 4 + dataBuf.length);
  chunk.writeUInt32BE(crc, 8 + dataBuf.length);
  return chunk;
}

function buildPngBufferFromIdat(idatData, width, height, colorType = 6) {
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType; // 6=RGBA, 2=RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idatData),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeRgbaToPngBuffer(rgba, width, height) {
  if (!rgba || width <= 0 || height <= 0 || width > MAX_DECODE_IMAGE_DIM || height > MAX_DECODE_IMAGE_DIM) {
    return null;
  }
  const stride = width * 4;
  if (rgba.byteLength < stride * height) return null;
  const raw = Buffer.allocUnsafe((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const dstOff = y * (stride + 1);
    raw[dstOff] = 0; // filter type None (fast & low-CPU)
    const srcOff = y * stride;
    raw.set(rgba.subarray(srcOff, srcOff + stride), dstOff + 1);
  }
  const idatData = deflateSync(raw, { level: 1 });
  return buildPngBufferFromIdat(idatData, width, height, 6);
}

function checkRgbaAllOpaque(rgba, pixelCount) {
  const limit = pixelCount * 4;
  for (let i = 3; i < limit; i += 4) {
    if (rgba[i] !== 255) return false;
  }
  return true;
}

async function checkRgbaAllOpaqueAsync(rgba, pixelCount, signal = null) {
  const limit = pixelCount * 4;
  const chunkBytes = 4 * 1024 * 1024;
  let nextYield = chunkBytes;
  for (let i = 3; i < limit; i += 4) {
    if (rgba[i] !== 255) return false;
    if (i >= nextYield) {
      if (signal?.aborted) return null;
      await sleepMs(0);
      if (signal?.aborted) return null;
      nextYield += chunkBytes;
    }
  }
  return true;
}

/**
 * Non-blocking async PNG encoder:
 * - Drops unused alpha channel when all pixels are opaque (RGB24 `colorType=2`, -25% raw bytes).
 * - Applies PNG Sub scanline filter (`filter=1`) to boost deflate ratio by ~35-55% on wallpaper art.
 * - Compresses via async `zlib.deflate` on libuv worker threads so Node's event loop never stalls.
 */
async function encodeRgbaToPngBufferAsync(rgba, width, height, { assumeOpaque = false, signal = null } = {}) {
  if (signal?.aborted) return null;
  if (!rgba || width <= 0 || height <= 0 || width > MAX_DECODE_IMAGE_DIM || height > MAX_DECODE_IMAGE_DIM) {
    return null;
  }
  const pixelCount = width * height;
  if (rgba.byteLength < pixelCount * 4) return null;

  const isOpaque = assumeOpaque ? true : await checkRgbaAllOpaqueAsync(rgba, pixelCount, signal);
  if (isOpaque === null || signal?.aborted) return null;
  const bpp = isOpaque ? 3 : 4;
  const dstStride = width * bpp;
  const raw = Buffer.allocUnsafe((dstStride + 1) * height);

  if (isOpaque) {
    for (let y = 0; y < height; y += 1) {
      let s = y * width * 4;
      let d = y * (dstStride + 1);
      raw[d++] = 1; // PNG filter type 1 (Sub)
      let prevR = 0;
      let prevG = 0;
      let prevB = 0;
      for (let x = 0; x < width; x += 1) {
        const r = rgba[s];
        const g = rgba[s + 1];
        const b = rgba[s + 2];
        raw[d] = (r - prevR) & 0xff;
        raw[d + 1] = (g - prevG) & 0xff;
        raw[d + 2] = (b - prevB) & 0xff;
        prevR = r;
        prevG = g;
        prevB = b;
        s += 4;
        d += 3;
      }
      if ((y & 127) === 127) {
        if (signal?.aborted) return null;
        await sleepMs(0);
        if (signal?.aborted) return null;
      }
    }
  } else {
    for (let y = 0; y < height; y += 1) {
      let s = y * width * 4;
      let d = y * (dstStride + 1);
      raw[d++] = 1; // PNG filter type 1 (Sub)
      let prevR = 0;
      let prevG = 0;
      let prevB = 0;
      let prevA = 0;
      for (let x = 0; x < width; x += 1) {
        const r = rgba[s];
        const g = rgba[s + 1];
        const b = rgba[s + 2];
        const a = rgba[s + 3];
        raw[d] = (r - prevR) & 0xff;
        raw[d + 1] = (g - prevG) & 0xff;
        raw[d + 2] = (b - prevB) & 0xff;
        raw[d + 3] = (a - prevA) & 0xff;
        prevR = r;
        prevG = g;
        prevB = b;
        prevA = a;
        s += 4;
        d += 4;
      }
      if ((y & 127) === 127) {
        if (signal?.aborted) return null;
        await sleepMs(0);
        if (signal?.aborted) return null;
      }
    }
  }

  if (signal?.aborted) return null;
  const idatData = await deflateAsync(raw, { level: 1 });
  if (signal?.aborted) return null;
  return buildPngBufferFromIdat(idatData, width, height, isOpaque ? 2 : 6);
}

function decodeRgb565(c, out, off) {
  const r = (c >>> 11) & 0x1f;
  const g = (c >>> 5) & 0x3f;
  const b = c & 0x1f;
  out[off] = (r << 3) | (r >>> 2);
  out[off + 1] = (g << 2) | (g >>> 4);
  out[off + 2] = (b << 3) | (b >>> 2);
}

async function decodeDxtToRgbaAsync(payload, mipW, mipH, outW, outH, dxtMode, { signal = null } = {}) {
  if (signal?.aborted) return null;
  const blockSize = dxtMode === 'dxt1' ? 8 : 16;
  const blocksX = Math.max(1, Math.ceil(mipW / 4));
  const blocksY = Math.max(1, Math.ceil(mipH / 4));
  if (payload.byteLength < blocksX * blocksY * blockSize) return null;

  const rgba = new Uint8Array(outW * outH * 4);
  const colors = new Uint8Array(16);
  const alphas = new Uint8Array(8);
  let allOpaque = true;

  let ptr = 0;
  for (let by = 0; by < blocksY; by += 1) {
    const pyBase = by * 4;
    if (pyBase >= outH) break;
    for (let bx = 0; bx < blocksX; bx += 1) {
      const pxBase = bx * 4;
      const bOff = ptr;
      ptr += blockSize;
      if (pxBase >= outW) continue;

      let cOff = bOff;
      let aLo24 = 0;
      let aHi24 = 0;
      if (dxtMode === 'dxt5') {
        const a0 = payload[bOff];
        const a1 = payload[bOff + 1];
        alphas[0] = a0;
        alphas[1] = a1;
        if (a0 > a1) {
          alphas[2] = Math.round((6 * a0 + a1) / 7);
          alphas[3] = Math.round((5 * a0 + 2 * a1) / 7);
          alphas[4] = Math.round((4 * a0 + 3 * a1) / 7);
          alphas[5] = Math.round((3 * a0 + 4 * a1) / 7);
          alphas[6] = Math.round((2 * a0 + 5 * a1) / 7);
          alphas[7] = Math.round((a0 + 6 * a1) / 7);
        } else {
          alphas[2] = Math.round((4 * a0 + a1) / 5);
          alphas[3] = Math.round((3 * a0 + 2 * a1) / 5);
          alphas[4] = Math.round((2 * a0 + 3 * a1) / 5);
          alphas[5] = Math.round((a0 + 4 * a1) / 5);
          alphas[6] = 0;
          alphas[7] = 255;
        }
        aLo24 = payload[bOff + 2] | (payload[bOff + 3] << 8) | (payload[bOff + 4] << 16);
        aHi24 = payload[bOff + 5] | (payload[bOff + 6] << 8) | (payload[bOff + 7] << 16);
        cOff = bOff + 8;
      } else if (dxtMode === 'dxt3') {
        cOff = bOff + 8;
      }

      const c0 = payload[cOff] | (payload[cOff + 1] << 8);
      const c1 = payload[cOff + 2] | (payload[cOff + 3] << 8);
      decodeRgb565(c0, colors, 0);
      colors[3] = 255;
      decodeRgb565(c1, colors, 4);
      colors[7] = 255;
      if (dxtMode !== 'dxt1' || c0 > c1) {
        colors[8] = Math.round((2 * colors[0] + colors[4]) / 3);
        colors[9] = Math.round((2 * colors[1] + colors[5]) / 3);
        colors[10] = Math.round((2 * colors[2] + colors[6]) / 3);
        colors[11] = 255;
        colors[12] = Math.round((colors[0] + 2 * colors[4]) / 3);
        colors[13] = Math.round((colors[1] + 2 * colors[5]) / 3);
        colors[14] = Math.round((colors[2] + 2 * colors[6]) / 3);
        colors[15] = 255;
      } else {
        colors[8] = (colors[0] + colors[4]) >>> 1;
        colors[9] = (colors[1] + colors[5]) >>> 1;
        colors[10] = (colors[2] + colors[6]) >>> 1;
        colors[11] = 255;
        colors[12] = 0;
        colors[13] = 0;
        colors[14] = 0;
        colors[15] = 0;
      }

      const cBits = (
        payload[cOff + 4]
        | (payload[cOff + 5] << 8)
        | (payload[cOff + 6] << 16)
        | (payload[cOff + 7] << 24)
      ) >>> 0;

      for (let py = 0; py < 4; py += 1) {
        const y = pyBase + py;
        if (y >= outH) break;
        for (let px = 0; px < 4; px += 1) {
          const x = pxBase + px;
          if (x >= outW) continue;
          const pIdx = py * 4 + px;
          const ci = ((cBits >>> (pIdx * 2)) & 3) * 4;
          let alpha = colors[ci + 3];
          if (dxtMode === 'dxt5') {
            const ai = pIdx < 8
              ? ((aLo24 >>> (pIdx * 3)) & 7)
              : ((aHi24 >>> ((pIdx - 8) * 3)) & 7);
            alpha = alphas[ai];
          } else if (dxtMode === 'dxt3') {
            const nibByte = payload[bOff + (pIdx >>> 1)];
            const nib = (pIdx & 1) ? ((nibByte >>> 4) & 0x0f) : (nibByte & 0x0f);
            alpha = nib * 17;
          }
          if (alpha !== 255) allOpaque = false;
          const dst = (y * outW + x) * 4;
          rgba[dst] = colors[ci];
          rgba[dst + 1] = colors[ci + 1];
          rgba[dst + 2] = colors[ci + 2];
          rgba[dst + 3] = alpha;
        }
      }
    }
    if ((by & 15) === 15) {
      if (signal?.aborted) return null;
      await sleepMs(0);
      if (signal?.aborted) return null;
    }
  }
  return { rgba, allOpaque };
}

function decodeDxtToRgba(payload, mipW, mipH, outW, outH, dxtMode) {
  const blockSize = dxtMode === 'dxt1' ? 8 : 16;
  const blocksX = Math.max(1, Math.ceil(mipW / 4));
  const blocksY = Math.max(1, Math.ceil(mipH / 4));
  if (payload.byteLength < blocksX * blocksY * blockSize) return null;

  const rgba = new Uint8Array(outW * outH * 4);
  const colors = new Uint8Array(16); // 4 RGBA entries
  const alphas = new Uint8Array(8);

  let ptr = 0;
  for (let by = 0; by < blocksY; by += 1) {
    const pyBase = by * 4;
    if (pyBase >= outH) break;
    for (let bx = 0; bx < blocksX; bx += 1) {
      const pxBase = bx * 4;
      const bOff = ptr;
      ptr += blockSize;
      if (pxBase >= outW) continue;

      let cOff = bOff;
      let aLo24 = 0;
      let aHi24 = 0;
      if (dxtMode === 'dxt5') {
        const a0 = payload[bOff];
        const a1 = payload[bOff + 1];
        alphas[0] = a0;
        alphas[1] = a1;
        if (a0 > a1) {
          alphas[2] = Math.round((6 * a0 + a1) / 7);
          alphas[3] = Math.round((5 * a0 + 2 * a1) / 7);
          alphas[4] = Math.round((4 * a0 + 3 * a1) / 7);
          alphas[5] = Math.round((3 * a0 + 4 * a1) / 7);
          alphas[6] = Math.round((2 * a0 + 5 * a1) / 7);
          alphas[7] = Math.round((a0 + 6 * a1) / 7);
        } else {
          alphas[2] = Math.round((4 * a0 + a1) / 5);
          alphas[3] = Math.round((3 * a0 + 2 * a1) / 5);
          alphas[4] = Math.round((2 * a0 + 3 * a1) / 5);
          alphas[5] = Math.round((a0 + 4 * a1) / 5);
          alphas[6] = 0;
          alphas[7] = 255;
        }
        aLo24 = payload[bOff + 2] | (payload[bOff + 3] << 8) | (payload[bOff + 4] << 16);
        aHi24 = payload[bOff + 5] | (payload[bOff + 6] << 8) | (payload[bOff + 7] << 16);
        cOff = bOff + 8;
      } else if (dxtMode === 'dxt3') {
        cOff = bOff + 8;
      }

      const c0 = payload[cOff] | (payload[cOff + 1] << 8);
      const c1 = payload[cOff + 2] | (payload[cOff + 3] << 8);
      decodeRgb565(c0, colors, 0);
      colors[3] = 255;
      decodeRgb565(c1, colors, 4);
      colors[7] = 255;
      if (dxtMode !== 'dxt1' || c0 > c1) {
        colors[8] = Math.round((2 * colors[0] + colors[4]) / 3);
        colors[9] = Math.round((2 * colors[1] + colors[5]) / 3);
        colors[10] = Math.round((2 * colors[2] + colors[6]) / 3);
        colors[11] = 255;
        colors[12] = Math.round((colors[0] + 2 * colors[4]) / 3);
        colors[13] = Math.round((colors[1] + 2 * colors[5]) / 3);
        colors[14] = Math.round((colors[2] + 2 * colors[6]) / 3);
        colors[15] = 255;
      } else {
        colors[8] = (colors[0] + colors[4]) >>> 1;
        colors[9] = (colors[1] + colors[5]) >>> 1;
        colors[10] = (colors[2] + colors[6]) >>> 1;
        colors[11] = 255;
        colors[12] = 0;
        colors[13] = 0;
        colors[14] = 0;
        colors[15] = 0;
      }

      const cBits = (
        payload[cOff + 4]
        | (payload[cOff + 5] << 8)
        | (payload[cOff + 6] << 16)
        | (payload[cOff + 7] << 24)
      ) >>> 0;

      for (let py = 0; py < 4; py += 1) {
        const y = pyBase + py;
        if (y >= outH) break;
        for (let px = 0; px < 4; px += 1) {
          const x = pxBase + px;
          if (x >= outW) continue;
          const pIdx = py * 4 + px;
          const ci = ((cBits >>> (pIdx * 2)) & 3) * 4;
          let alpha = colors[ci + 3];
          if (dxtMode === 'dxt5') {
            const ai = pIdx < 8
              ? ((aLo24 >>> (pIdx * 3)) & 7)
              : ((aHi24 >>> ((pIdx - 8) * 3)) & 7);
            alpha = alphas[ai];
          } else if (dxtMode === 'dxt3') {
            const nibByte = payload[bOff + (pIdx >>> 1)];
            const nib = (pIdx & 1) ? ((nibByte >>> 4) & 0x0f) : (nibByte & 0x0f);
            alpha = nib * 17;
          }
          const dst = (y * outW + x) * 4;
          rgba[dst] = colors[ci];
          rgba[dst + 1] = colors[ci + 1];
          rgba[dst + 2] = colors[ci + 2];
          rgba[dst + 3] = alpha;
        }
      }
    }
  }
  return rgba;
}

function detectRawImageFormat(payload) {
  if (!payload || payload.byteLength < 12) return null;
  // PNG: 89 50 4E 47
  if (payload[0] === 0x89 && payload[1] === 0x50 && payload[2] === 0x4e && payload[3] === 0x47) {
    return { ext: '.png', mime: 'image/png' };
  }
  // JPEG: FF D8 FF
  if (payload[0] === 0xff && payload[1] === 0xd8 && payload[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  // WebP: RIFF....WEBP
  if (
    payload[0] === 0x52 && payload[1] === 0x49 && payload[2] === 0x46 && payload[3] === 0x46
    && payload[8] === 0x57 && payload[9] === 0x45 && payload[10] === 0x42 && payload[11] === 0x50
  ) {
    return { ext: '.webp', mime: 'image/webp' };
  }
  // GIF: GIF8
  if (payload[0] === 0x47 && payload[1] === 0x49 && payload[2] === 0x46 && payload[3] === 0x38) {
    return { ext: '.gif', mime: 'image/gif' };
  }
  // BMP: BM
  if (payload[0] === 0x42 && payload[1] === 0x4d) {
    return { ext: '.bmp', mime: 'image/bmp' };
  }
  return null;
}

/**
 * Extract a static full-resolution image (`PNG`/`JPEG`/`WebP`/`GIF` verbatim, or decoded
 * `RGBA8888`/`DXT1`/`DXT3`/`DXT5`/`RG88`/`R8` encoded to `PNG`) from a Wallpaper Engine `.tex` binary.
 */
export function extractImageFromTexBytes(texInput) {
  const bytes = texInput instanceof Uint8Array ? texInput : new Uint8Array(texInput);
  if (bytes.byteLength < 48) return null;

  try {
    const r = new BinaryReader(bytes, 'tex-img');
    const texv = r.nstring(16);
    if (!texv.startsWith('TEXV')) return null;
    const texi = r.nstring(16);
    if (!texi.startsWith('TEXI')) return null;

    const format = r.i32();
    const flags = r.i32();
    const texWidth = r.i32();
    const texHeight = r.i32();
    const imgWidth = r.i32();
    const imgHeight = r.i32();
    r.u32(); // unk

    const texb = r.nstring(16);
    if (!texb.startsWith('TEXB')) return null;
    const containerVer = Number(texb.slice(4)) || 1;

    const imageCount = r.i32();
    let freeImageFormat = -1;
    let isVideoMp4 = false;
    if (containerVer >= 3) {
      freeImageFormat = r.i32();
    }
    if (containerVer >= 4) {
      isVideoMp4 = r.i32() === 1;
    }
    if (isVideoMp4 || (flags & 0x20) !== 0) return null;
    if (imageCount <= 0) return null;

    const mipCount = r.i32();
    if (mipCount <= 0 || mipCount > 64) return null;

    const mipW = r.i32();
    const mipH = r.i32();
    let lz4Flag = 0;
    let decompressedSize = 0;
    if (containerVer >= 2) {
      lz4Flag = r.i32();
      decompressedSize = r.i32();
    }
    const byteCount = r.i32();
    if (byteCount <= 0 || byteCount > r.remaining || byteCount > MAX_PKG_ENTRY_BYTES) {
      return null;
    }

    let payload = r.bytes(byteCount);
    if (lz4Flag === 1 && decompressedSize > 0) {
      payload = lz4DecompressBlock(payload, decompressedSize);
    }

    // Reject MP4 video payloads masquerading as static textures
    if (((flags & 0x20) !== 0 || containerVer >= 3) && findMp4MagicOffset(payload) === 0) {
      return null;
    }

    const outW = (imgWidth > 0 && imgWidth <= MAX_DECODE_IMAGE_DIM ? imgWidth : 0)
      || (mipW > 0 && mipW <= MAX_DECODE_IMAGE_DIM ? mipW : 0)
      || (texWidth > 0 && texWidth <= MAX_DECODE_IMAGE_DIM ? texWidth : 0);
    const outH = (imgHeight > 0 && imgHeight <= MAX_DECODE_IMAGE_DIM ? imgHeight : 0)
      || (mipH > 0 && mipH <= MAX_DECODE_IMAGE_DIM ? mipH : 0)
      || (texHeight > 0 && texHeight <= MAX_DECODE_IMAGE_DIM ? texHeight : 0);

    // Case A (86% of Steam Workshop scenes): raw embedded PNG/JPEG/WebP/GIF/BMP
    const rawFmt = detectRawImageFormat(payload);
    if (rawFmt) {
      return {
        bytes: Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
        ext: rawFmt.ext,
        mime: rawFmt.mime,
        width: outW,
        height: outH,
      };
    }

    // Case B (14% of scenes): RAW GPU texture (RGBA8888 / DXT5 / DXT1 / DXT3 / RG88 / R8)
    if (freeImageFormat !== -1 && freeImageFormat !== 0) return null;
    const srcW = mipW > 0 && mipW <= MAX_DECODE_IMAGE_DIM ? mipW : outW;
    const srcH = mipH > 0 && mipH <= MAX_DECODE_IMAGE_DIM ? mipH : outH;
    const cropW = Math.min(outW || srcW, srcW);
    const cropH = Math.min(outH || srcH, srcH);
    if (cropW <= 0 || cropH <= 0 || cropW > MAX_DECODE_IMAGE_DIM || cropH > MAX_DECODE_IMAGE_DIM) {
      return null;
    }

    let rgba = null;
    if (format === 0) {
      // RGBA8888
      const srcStride = srcW * 4;
      if (payload.byteLength >= srcStride * cropH) {
        if (srcW === cropW) {
          rgba = payload.subarray(0, cropW * cropH * 4);
        } else {
          rgba = new Uint8Array(cropW * cropH * 4);
          const dstStride = cropW * 4;
          for (let y = 0; y < cropH; y += 1) {
            const sOff = y * srcStride;
            rgba.set(payload.subarray(sOff, sOff + dstStride), y * dstStride);
          }
        }
      }
    } else if (format === 4) {
      rgba = decodeDxtToRgba(payload, srcW, srcH, cropW, cropH, 'dxt5');
    } else if (format === 6) {
      // WE TexFormat: 6 = DXT3 (16B/block), 7 = DXT1 (8B/block)
      const blocks = Math.max(1, Math.ceil(srcW / 4)) * Math.max(1, Math.ceil(srcH / 4));
      const mode = payload.byteLength < blocks * 16 && payload.byteLength >= blocks * 8 ? 'dxt1' : 'dxt3';
      rgba = decodeDxtToRgba(payload, srcW, srcH, cropW, cropH, mode);
    } else if (format === 7) {
      const blocks = Math.max(1, Math.ceil(srcW / 4)) * Math.max(1, Math.ceil(srcH / 4));
      const mode = payload.byteLength >= blocks * 16 ? 'dxt3' : 'dxt1';
      rgba = decodeDxtToRgba(payload, srcW, srcH, cropW, cropH, mode);
    } else if (format === 8) {
      // RG88
      if (payload.byteLength >= srcW * cropH * 2) {
        rgba = new Uint8Array(cropW * cropH * 4);
        for (let y = 0; y < cropH; y += 1) {
          for (let x = 0; x < cropW; x += 1) {
            const s = (y * srcW + x) * 2;
            const d = (y * cropW + x) * 4;
            const lum = payload[s];
            rgba[d] = lum;
            rgba[d + 1] = lum;
            rgba[d + 2] = lum;
            rgba[d + 3] = payload[s + 1];
          }
        }
      }
    } else if (format === 9) {
      // R8
      if (payload.byteLength >= srcW * cropH) {
        rgba = new Uint8Array(cropW * cropH * 4);
        for (let y = 0; y < cropH; y += 1) {
          for (let x = 0; x < cropW; x += 1) {
            const lum = payload[y * srcW + x];
            const d = (y * cropW + x) * 4;
            rgba[d] = lum;
            rgba[d + 1] = lum;
            rgba[d + 2] = lum;
            rgba[d + 3] = 255;
          }
        }
      }
    }

    if (!rgba) return null;
    const pngBuf = encodeRgbaToPngBuffer(rgba, cropW, cropH);
    if (!pngBuf) return null;
    return {
      bytes: pngBuf,
      ext: '.png',
      mime: 'image/png',
      width: cropW,
      height: cropH,
    };
  } catch {
    return null;
  }
}

/**
 * Non-blocking async version of `extractImageFromTexBytes`: yields periodically during 4K/6K DXT decoding
 * and encodes via off-thread `zlib.deflate` + RGB24 Sub-filter optimization when opaque.
 */
export async function extractImageFromTexBytesAsync(texInput, { signal = null } = {}) {
  if (signal?.aborted) return null;
  const bytes = texInput instanceof Uint8Array ? texInput : new Uint8Array(texInput);
  if (bytes.byteLength < 48) return null;

  const texCacheKey = `tex:${bytes.byteLength}:${createHash('sha1').update(bytes).digest('hex')}`;
  const cachedDecoded = decodedTexCache.get(texCacheKey);
  if (cachedDecoded) return cachedDecoded;

  return coalesceInflightAsync(texCacheKey, async (sharedSignal) => {
    const out = await extractImageFromTexBytesCoreAsync(bytes, sharedSignal);
    if (out && out.bytes && out.bytes.byteLength <= DECODED_TEX_MAX_SINGLE_BYTES) {
      decodedTexCache.set(texCacheKey, out, out.bytes.byteLength + 256);
    }
    return out;
  }, signal);
}

async function extractImageFromTexBytesCoreAsync(bytes, signal = null) {
  if (signal?.aborted) return null;

  try {
    const r = new BinaryReader(bytes, 'tex-img');
    const texv = r.nstring(16);
    if (!texv.startsWith('TEXV')) return null;
    const texi = r.nstring(16);
    if (!texi.startsWith('TEXI')) return null;

    const format = r.i32();
    const flags = r.i32();
    const texWidth = r.i32();
    const texHeight = r.i32();
    const imgWidth = r.i32();
    const imgHeight = r.i32();
    r.u32();

    const texb = r.nstring(16);
    if (!texb.startsWith('TEXB')) return null;
    const containerVer = Number(texb.slice(4)) || 1;

    const imageCount = r.i32();
    let freeImageFormat = -1;
    let isVideoMp4 = false;
    if (containerVer >= 3) freeImageFormat = r.i32();
    if (containerVer >= 4) isVideoMp4 = r.i32() === 1;
    if (isVideoMp4 || imageCount <= 0) return null;

    const mipCount = r.i32();
    if (mipCount <= 0 || mipCount > 64) return null;
    const mipW = r.i32();
    const mipH = r.i32();
    let lz4Flag = 0;
    let decompressedSize = 0;
    if (containerVer >= 2) {
      lz4Flag = r.i32();
      decompressedSize = r.i32();
    }
    const byteCount = r.i32();
    if (byteCount <= 0 || byteCount > r.remaining || byteCount > MAX_PKG_ENTRY_BYTES) {
      return null;
    }

    if (signal?.aborted) return null;
    let payload = r.bytes(byteCount);
    if (lz4Flag === 1 && decompressedSize > 0) {
      payload = await lz4DecompressBlockAsync(payload, decompressedSize, { signal });
      if (!payload) return null;
    }
    if (signal?.aborted) return null;

    if (((flags & 0x20) !== 0 || containerVer >= 3) && findMp4MagicOffset(payload) === 0) {
      return null;
    }

    const outW = (imgWidth > 0 && imgWidth <= MAX_DECODE_IMAGE_DIM ? imgWidth : 0)
      || (mipW > 0 && mipW <= MAX_DECODE_IMAGE_DIM ? mipW : 0)
      || (texWidth > 0 && texWidth <= MAX_DECODE_IMAGE_DIM ? texWidth : 0);
    const outH = (imgHeight > 0 && imgHeight <= MAX_DECODE_IMAGE_DIM ? imgHeight : 0)
      || (mipH > 0 && mipH <= MAX_DECODE_IMAGE_DIM ? mipH : 0)
      || (texHeight > 0 && texHeight <= MAX_DECODE_IMAGE_DIM ? texHeight : 0);

    const rawFmt = detectRawImageFormat(payload);
    if (rawFmt) {
      return {
        bytes: Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength),
        ext: rawFmt.ext,
        mime: rawFmt.mime,
        width: outW,
        height: outH,
      };
    }

    if (freeImageFormat !== -1 && freeImageFormat !== 0) return null;
    const srcW = mipW > 0 && mipW <= MAX_DECODE_IMAGE_DIM ? mipW : outW;
    const srcH = mipH > 0 && mipH <= MAX_DECODE_IMAGE_DIM ? mipH : outH;
    const cropW = Math.min(outW || srcW, srcW);
    const cropH = Math.min(outH || srcH, srcH);
    if (cropW <= 0 || cropH <= 0 || cropW > MAX_DECODE_IMAGE_DIM || cropH > MAX_DECODE_IMAGE_DIM) {
      return null;
    }

    let rgba = null;
    let assumeOpaque = false;
    if (format === 0) {
      const srcStride = srcW * 4;
      if (payload.byteLength >= srcStride * cropH) {
        if (srcW === cropW) {
          rgba = payload.subarray(0, cropW * cropH * 4);
        } else {
          rgba = new Uint8Array(cropW * cropH * 4);
          const dstStride = cropW * 4;
          for (let y = 0; y < cropH; y += 1) {
            const sOff = y * srcStride;
            rgba.set(payload.subarray(sOff, sOff + dstStride), y * dstStride);
            if ((y & 255) === 255) {
              if (signal?.aborted) return null;
              await sleepMs(0);
              if (signal?.aborted) return null;
            }
          }
        }
      }
    } else if (format === 4) {
      const dec = await decodeDxtToRgbaAsync(payload, srcW, srcH, cropW, cropH, 'dxt5', { signal });
      if (dec) { rgba = dec.rgba; assumeOpaque = dec.allOpaque; }
    } else if (format === 6) {
      const blocks = Math.max(1, Math.ceil(srcW / 4)) * Math.max(1, Math.ceil(srcH / 4));
      const mode = payload.byteLength < blocks * 16 && payload.byteLength >= blocks * 8 ? 'dxt1' : 'dxt3';
      const dec = await decodeDxtToRgbaAsync(payload, srcW, srcH, cropW, cropH, mode, { signal });
      if (dec) { rgba = dec.rgba; assumeOpaque = dec.allOpaque; }
    } else if (format === 7) {
      const blocks = Math.max(1, Math.ceil(srcW / 4)) * Math.max(1, Math.ceil(srcH / 4));
      const mode = payload.byteLength >= blocks * 16 ? 'dxt3' : 'dxt1';
      const dec = await decodeDxtToRgbaAsync(payload, srcW, srcH, cropW, cropH, mode, { signal });
      if (dec) { rgba = dec.rgba; assumeOpaque = dec.allOpaque; }
    } else if (format === 8) {
      if (payload.byteLength >= srcW * cropH * 2) {
        rgba = new Uint8Array(cropW * cropH * 4);
        for (let y = 0; y < cropH; y += 1) {
          for (let x = 0; x < cropW; x += 1) {
            const s = (y * srcW + x) * 2;
            const d = (y * cropW + x) * 4;
            const lum = payload[s];
            rgba[d] = lum;
            rgba[d + 1] = lum;
            rgba[d + 2] = lum;
            rgba[d + 3] = payload[s + 1];
          }
          if ((y & 255) === 255) {
            if (signal?.aborted) return null;
            await sleepMs(0);
            if (signal?.aborted) return null;
          }
        }
      }
    } else if (format === 9) {
      if (payload.byteLength >= srcW * cropH) {
        rgba = new Uint8Array(cropW * cropH * 4);
        assumeOpaque = true;
        for (let y = 0; y < cropH; y += 1) {
          for (let x = 0; x < cropW; x += 1) {
            const lum = payload[y * srcW + x];
            const d = (y * cropW + x) * 4;
            rgba[d] = lum;
            rgba[d + 1] = lum;
            rgba[d + 2] = lum;
            rgba[d + 3] = 255;
          }
          if ((y & 255) === 255) {
            if (signal?.aborted) return null;
            await sleepMs(0);
            if (signal?.aborted) return null;
          }
        }
      }
    }

    if (!rgba || signal?.aborted) return null;
    const pngBuf = await encodeRgbaToPngBufferAsync(rgba, cropW, cropH, { assumeOpaque, signal });
    if (!pngBuf || signal?.aborted) return null;
    return {
      bytes: pngBuf,
      ext: '.png',
      mime: 'image/png',
      width: cropW,
      height: cropH,
    };
  } catch {
    return null;
  }
}

function parseLenientSceneJson(rawInput) {
  try {
    const text = typeof rawInput === 'string'
      ? rawInput
      : Buffer.from(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength).toString('utf8');
    const stripped = text.replace(/^\uFEFF/, '').trim();
    if (!stripped) return null;
    try {
      return JSON.parse(stripped);
    } catch {
      return JSON.parse(stripped.replace(/,\s*([}\]])/g, '$1'));
    }
  } catch {
    return null;
  }
}

function parseSceneVec2(raw, defX = 0, defY = 0) {
  const val = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
  if (typeof val === 'string') {
    const parts = val.trim().split(/\s+/);
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    return [Number.isFinite(x) ? x : defX, Number.isFinite(y) ? y : defY];
  }
  return [defX, defY];
}

function parseSceneBoolDefault(raw, fallback = true) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'object' && 'value' in raw) return Boolean(raw.value);
  return Boolean(raw);
}

function parseSceneAlpha(raw) {
  const val = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
  if (val === undefined || val === null) return 1;
  const n = Number(val);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
}

function isWorkshopSubAssetPath(p) {
  return /(?:^|[/\\])workshop[/\\]/i.test(String(p || ''));
}

function parseSceneVec3(raw, defX = 0, defY = 0, defZ = 0) {
  const val = raw && typeof raw === 'object' && 'value' in raw ? raw.value : raw;
  if (typeof val === 'string') {
    const parts = val.trim().split(/\s+/);
    const x = Number(parts[0]);
    const y = Number(parts[1]);
    const z = Number(parts[2]);
    return [
      Number.isFinite(x) ? x : defX,
      Number.isFinite(y) ? y : defY,
      Number.isFinite(z) ? z : defZ,
    ];
  }
  return [defX, defY, defZ];
}

function evalSceneObjectVisible(rawVis, defaultPropValues = null) {
  if (rawVis === undefined || rawVis === null) return true;
  if (typeof rawVis === 'boolean') return rawVis;
  if (typeof rawVis === 'object') {
    const u = rawVis.user;
    if (u && defaultPropValues && typeof defaultPropValues === 'object') {
      if (typeof u === 'string' && Object.prototype.hasOwnProperty.call(defaultPropValues, u)) {
        return Boolean(defaultPropValues[u]);
      }
      if (typeof u === 'object' && typeof u.name === 'string' && Object.prototype.hasOwnProperty.call(defaultPropValues, u.name)) {
        const defVal = defaultPropValues[u.name];
        if (u.condition !== undefined) {
          return String(defVal) === String(u.condition);
        }
        return Boolean(defVal);
      }
    }
    if ('value' in rawVis) return Boolean(rawVis.value);
    return true;
  }
  return Boolean(rawVis);
}

function isUtilityLayerObject(o) {
  if (!o || typeof o !== 'object') return false;
  if (o.solidlayer === true) return true;
  const imgRef = typeof o.image === 'string' ? o.image : '';
  return /(?:^|[/\\])(solidlayer|composelayer|projectlayer|fullscreenlayer|solid_instance_model_[^/\\]*)\.json$/i.test(imgRef);
}

function isCursorScriptedObject(o) {
  if (!o || typeof o !== 'object') return false;
  const origScript = o.origin && typeof o.origin === 'object' ? o.origin.script : '';
  return typeof origScript === 'string' && /cursorWorldPosition|cursorScreenPosition/i.test(origScript);
}

function mulMat4Col(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c += 1) {
    const cOff = c * 4;
    for (let r = 0; r < 4; r += 1) {
      out[cOff + r] =
        a[r] * b[cOff]
        + a[4 + r] * b[cOff + 1]
        + a[8 + r] * b[cOff + 2]
        + a[12 + r] * b[cOff + 3];
    }
  }
  return out;
}

export function parsePuppetMdlAttachments(mdlInput, searchFrom = 0) {
  const bytes = mdlInput instanceof Uint8Array ? mdlInput : new Uint8Array(mdlInput);
  if (bytes.byteLength < 36) return null;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const startPos = Math.max(0, Number(searchFrom) || 0);
  const mdatPos = buf.indexOf('MDAT00', startPos);
  if (mdatPos < 0) return null;

  const bones = [];
  const mdlsPos = buf.indexOf('MDLS00', startPos);
  if (mdlsPos >= 0) {
    const mdlsVer = Number(buf.subarray(mdlsPos + 4, mdlsPos + 8).toString('ascii')) || 0;
    let boff = mdlsPos + 9;
    if (boff + 8 <= buf.length) {
      const secEnd = Math.min(buf.length, buf.readUInt32LE(boff));
      boff += 4;
      const boneCount = buf.readUInt32LE(boff);
      boff += 4;
      const boneLimit = Math.min(2048, boneCount);
      for (let b = 0; b < boneLimit && boff < secEnd; b += 1) {
        const nul = buf.indexOf(0, boff);
        if (nul < 0 || nul >= secEnd) break;
        boff = nul + 1;
        if (boff + 12 > secEnd) break;
        boff += 4; // unk
        const parent = buf.readInt32LE(boff);
        boff += 4;
        const matLen = buf.readUInt32LE(boff);
        boff += 4;
        if (boff + matLen > secEnd) break;
        const m = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        const floatCount = Math.min(16, matLen >>> 2);
        for (let j = 0; j < floatCount; j += 1) {
          m[j] = buf.readFloatLE(boff + j * 4);
        }
        boff += matLen;
        if (mdlsVer >= 2) {
          const jnul = buf.indexOf(0, boff);
          if (jnul < 0 || jnul >= secEnd) break;
          boff = jnul + 1;
        }
        bones.push({ parent, m });
      }
    }
  }

  let aoff = mdatPos + 9;
  if (aoff + 6 > buf.length) return null;
  aoff += 4; // secEnd
  const attCount = buf.readUInt16LE(aoff);
  aoff += 2;
  const byName = new Map();
  const attLimit = Math.min(512, attCount);
  for (let i = 0; i < attLimit && aoff + 4 <= buf.length; i += 1) {
    const boneIdx = buf.readUInt16LE(aoff);
    aoff += 2;
    const nul = buf.indexOf(0, aoff);
    if (nul < 0) break;
    const attName = buf.subarray(aoff, nul).toString('utf8');
    aoff = nul + 1;
    if (aoff + 64 > buf.length) break;
    const localMat = new Float32Array(16);
    for (let j = 0; j < 16; j += 1) {
      localMat[j] = buf.readFloatLE(aoff + j * 4);
    }
    aoff += 64;

    let boneMat = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    if (boneIdx < bones.length) {
      const chain = [];
      const visited = new Set();
      let cur = boneIdx;
      while (cur >= 0 && cur < bones.length && !visited.has(cur) && chain.length < 128) {
        visited.add(cur);
        chain.push(bones[cur]);
        cur = bones[cur].parent;
      }
      chain.reverse();
      for (const bone of chain) {
        boneMat = mulMat4Col(boneMat, bone.m);
      }
    }
    const worldMat = mulMat4Col(boneMat, localMat);
    const sx = Math.hypot(worldMat[0], worldMat[1]) || 1;
    const sy = Math.hypot(worldMat[4], worldMat[5]) || 1;
    const angleZ = Math.atan2(worldMat[1], worldMat[0]);
    const tx = worldMat[12];
    const ty = worldMat[13];
    if (Number.isFinite(tx) && Number.isFinite(ty) && attName) {
      const rec = {
        boneIdx,
        tx,
        ty,
        sx: Number.isFinite(sx) ? sx : 1,
        sy: Number.isFinite(sy) ? sy : 1,
        angleZ: Number.isFinite(angleZ) ? angleZ : 0,
      };
      byName.set(attName, rec);
      const lower = attName.toLowerCase();
      if (!byName.has(lower)) byName.set(lower, rec);
    }
  }
  return byName.size > 0 ? byName : null;
}

const KNOWN_MDL_VFLAG_STRIDES = Object.freeze({
  0x0180000f: 80, // pos(12) + normal(12) + tangent(16) + boneIdx(16) + boneWt(16) + uv(8)
  0x0181000e: 84,
  0x0000000f: 48, // pos(12) + normal(12) + tangent(16) + uv(8)
  0x01800009: 52, // pos(12) + boneIdx(16) + boneWt(16) + uv(8)
  0x00000009: 20, // pos(12) + uv(8)
});
const CANDIDATE_MDL_STRIDES = [80, 84, 68, 64, 52, 48, 36, 32, 20];

/**
 * Parse Wallpaper Engine binary puppet mesh (`.mdl` `MDLV0013`..`MDLV0023`) into indexed triangles `[x, y, u, v]`.
 */
export function parsePuppetMdlMesh(mdlInput) {
  const bytes = mdlInput instanceof Uint8Array ? mdlInput : new Uint8Array(mdlInput);
  if (bytes.byteLength < 36) return null;
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = buf.toString('ascii', 0, 8);
  if (!magic.startsWith('MDLV')) return null;
  const ver = Number(magic.slice(4)) || 0;
  if (ver <= 0) return null;

  let off = 9;
  if (off + 12 >= buf.length) return null;
  off += 12; // 3 x uint32 header flags
  const nul = buf.indexOf(0, off);
  if (nul < 0) return null;
  off = nul + 1;

  let vFlag = 0;
  let vBytes = 0;
  if (ver <= 13) {
    off += 4;
    if (off + 4 > buf.length) return null;
    vFlag = 0x01800009;
    vBytes = buf.readUInt32LE(off);
    off += 4;
  } else if (ver <= 16) {
    off += 4;
    if (off + 8 > buf.length) return null;
    vFlag = buf.readUInt32LE(off);
    off += 4;
    vBytes = buf.readUInt32LE(off);
    off += 4;
  } else {
    off += 28; // int32 + 6 floats bbox
    if (off + 8 > buf.length) return null;
    vFlag = buf.readUInt32LE(off);
    off += 4;
    vBytes = buf.readUInt32LE(off);
    off += 4;
  }

  const vStart = off;
  const iLenOff = vStart + vBytes;
  if (vBytes <= 0 || iLenOff + 4 > buf.length) return null;
  const iBytes = buf.readUInt32LE(iLenOff);
  const iStart = iLenOff + 4;
  if (iBytes < 6 || iBytes % 6 !== 0 || iStart + iBytes > buf.length) return null;

  const iCount = iBytes / 2;
  const indices = new Uint16Array(iCount);
  let maxIdx = 0;
  for (let i = 0; i < iCount; i += 1) {
    const idx = buf.readUInt16LE(iStart + i * 2);
    indices[i] = idx;
    if (idx > maxIdx) maxIdx = idx;
  }

  let stride = KNOWN_MDL_VFLAG_STRIDES[vFlag >>> 0] || 0;
  if (!stride || vBytes % stride !== 0 || maxIdx >= vBytes / stride) {
    stride = 0;
    const minVc = maxIdx + 1;
    const implied = vBytes / minVc;
    let bestDiff = Infinity;
    for (const cand of CANDIDATE_MDL_STRIDES) {
      if (vBytes % cand === 0 && maxIdx < vBytes / cand) {
        const diff = Math.abs(cand - implied);
        if (diff < bestDiff) {
          bestDiff = diff;
          stride = cand;
        }
      }
    }
    if (!stride) return null;
  }

  const vCount = vBytes / stride;
  if (vCount <= 0 || maxIdx >= vCount) return null;
  const vertices = new Float32Array(vCount * 4);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < vCount; i += 1) {
    const p = vStart + i * stride;
    const x = buf.readFloatLE(p);
    const y = buf.readFloatLE(p + 4);
    const u = buf.readFloatLE(p + stride - 8);
    const v = buf.readFloatLE(p + stride - 4);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(u) || !Number.isFinite(v)) {
      return null;
    }
    const base = i * 4;
    vertices[base] = x;
    vertices[base + 1] = y;
    vertices[base + 2] = u;
    vertices[base + 3] = v;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }

  return {
    version: ver,
    vFlag,
    stride,
    vCount,
    iCount,
    vertices,
    indices,
    bounds: { minX, maxX, minY, maxY },
  };
}

/** Serialize parsed puppet mesh (`[u32 vCount, u32 iCount, f32[] xyuv, u16[] indices]`) for `/scene-mesh/`. */
export function encodePuppetMeshBinary(mesh) {
  if (!mesh || !mesh.vertices || !mesh.indices || mesh.vCount <= 0 || mesh.iCount <= 0) return null;
  const vByteLen = mesh.vCount * 16;
  const iByteLen = mesh.iCount * 2;
  const out = Buffer.allocUnsafe(8 + vByteLen + iByteLen);
  out.writeUInt32LE(mesh.vCount >>> 0, 0);
  out.writeUInt32LE(mesh.iCount >>> 0, 4);
  let ptr = 8;
  for (let i = 0; i < mesh.vertices.length; i += 1) {
    out.writeFloatLE(mesh.vertices[i], ptr);
    ptr += 4;
  }
  for (let i = 0; i < mesh.indices.length; i += 1) {
    out.writeUInt16LE(mesh.indices[i], ptr);
    ptr += 2;
  }
  return out;
}

/**
 * Fast metadata planner for non-video `scene` containers (`.pkg` or loose directory):
 * Parses `scene.json` + referenced models/materials + 256-byte `.tex` headers (zero full image decode)
 * and selects the primary full-resolution scene artwork plus any clean foreground layers.
 */
export function inspectSceneVisualPlan(fileOrDirAbs, opts = {}) {
  const abs = resolve(String(fileOrDirAbs || ''));
  let st;
  try {
    st = lstatSync(abs);
    if (st.isSymbolicLink()) return null;
  } catch {
    return null;
  }

  const wantedSceneJson = typeof opts?.sceneFileName === 'string'
    && opts.sceneFileName.trim().toLowerCase().endsWith('.json')
    ? opts.sceneFileName.trim().replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
    : '';

  const isPkg = st.isFile() && abs.toLowerCase().endsWith('.pkg');
  const projectRootForProps = st.isDirectory() ? abs : dirname(abs);
  let pjStamp = '';
  const pjPath = join(projectRootForProps, 'project.json');
  try {
    const pjSt = statSync(pjPath);
    if (pjSt.isFile()) pjStamp = `${Math.trunc(pjSt.mtimeMs)}:${pjSt.size}`;
  } catch { /* ignore */ }

  const planCacheKey = `${computeCacheStampForPath(abs, st)}|${wantedSceneJson}|${pjStamp}`;
  const cachedPlan = sceneVisualPlanCache.get(planCacheKey);
  if (cachedPlan !== undefined) return cachedPlan;

  let pkgFd = -1;
  if (isPkg) {
    try { pkgFd = openSync(abs, 'r'); } catch { pkgFd = -1; }
  }
  try {
    const plan = buildSceneVisualPlanUncached(abs, st, wantedSceneJson, isPkg, pjPath, Boolean(pjStamp), pkgFd);
    const estBytes = plan ? (4096 + (plan.layers?.length || 0) * 1024) : 128;
    sceneVisualPlanCache.set(planCacheKey, plan, estBytes);
    return plan;
  } finally {
    if (pkgFd >= 0) {
      try { closeSync(pkgFd); } catch { /* ignore */ }
    }
  }
}

function buildSceneVisualPlanUncached(fileOrDirAbs, st, wantedSceneJson, isPkg, pjPath, hasPj, pkgFd) {
  const containerHash = computeSceneContainerHash(fileOrDirAbs);

  let readSmallJson = () => null;
  let resolveTexRef = () => null;
  let resolveRawAssetRef = () => null;
  let listFallbackCandidates = () => [];
  let sceneObj = null;

  let defaultPropValues = null;
  if (hasPj) {
    try {
      const pj = parseLenientSceneJson(readFileSync(pjPath, 'utf8'));
      const rawProps = pj?.general?.properties;
      if (rawProps && typeof rawProps === 'object') {
        defaultPropValues = {};
        for (const [k, def] of Object.entries(rawProps)) {
          if (def && typeof def === 'object' && 'value' in def) {
            defaultPropValues[k] = def.value;
          }
        }
      }
    } catch { /* ignore */ }
  }

  if (isPkg) {
    let entries;
    try {
      entries = parsePkgFile(fileOrDirAbs);
    } catch {
      return null;
    }
    const byPath = new Map(entries.map((e) => [e.path.toLowerCase(), e]));
    const smallJsonCache = new Map();

    readSmallJson = (relPath) => {
      const key = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      if (!key) return null;
      if (smallJsonCache.has(key)) return smallJsonCache.get(key);
      const ent = byPath.get(key);
      if (!ent || ent.length <= 0 || ent.length > MAX_SCENE_JSON_BYTES) {
        smallJsonCache.set(key, null);
        return null;
      }
      try {
        const parsed = parseLenientSceneJson(readPkgFileEntry(fileOrDirAbs, ent, pkgFd));
        smallJsonCache.set(key, parsed);
        return parsed;
      } catch {
        smallJsonCache.set(key, null);
        return null;
      }
    };

    const texHeaderCache = new Map();
    const probePkgTex = (ent) => {
      if (texHeaderCache.has(ent.path)) return texHeaderCache.get(ent.path);
      const prefix = readPkgEntryHeaderPrefix(fileOrDirAbs, ent, 256, pkgFd);
      const fast = prefix ? probeTexHeaderFast(prefix) : null;
      texHeaderCache.set(ent.path, fast);
      return fast;
    };

    resolveRawAssetRef = (relPath, prefixDir = '') => {
      const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!clean) return null;
      const cand1 = prefixDir ? `${prefixDir}/${clean}`.toLowerCase() : clean.toLowerCase();
      const ent = byPath.get(cand1) || byPath.get(clean.toLowerCase());
      if (!ent || ent.length <= 0) return null;
      return {
        sourceKind: 'pkg-asset',
        key: ent.path.toLowerCase(),
        assetPath: ent.path,
        entry: ent,
        absPath: null,
      };
    };

    resolveTexRef = (texRef) => {
      const clean = String(texRef || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.tex$/i, '');
      if (!clean) return null;
      const ent = byPath.get(`materials/${clean}.tex`.toLowerCase())
        || byPath.get(`${clean}.tex`.toLowerCase());
      if (!ent || ent.length < 256) return null;
      const fast = probePkgTex(ent);
      if (!fast || fast.status === 'video') return null;
      return {
        sourceKind: 'pkg-tex',
        key: ent.path.toLowerCase(),
        texPath: ent.path,
        entry: ent,
        byteLength: ent.length,
        width: fast.width || 0,
        height: fast.height || 0,
        isSpritesheet: Boolean(fast.isSpritesheet),
        isJpeg: fast.freeImageFormat === 2,
      };
    };

    listFallbackCandidates = () => {
      const out = [];
      const texEntries = entries
        .filter((e) => e.path.toLowerCase().endsWith('.tex') && e.length >= 48_000)
        .sort((a, b) => b.length - a.length)
        .slice(0, 24);
      for (const ent of texEntries) {
        if (isLikelyMaskOrHelper(ent.path) || isWorkshopSubAssetPath(ent.path)) continue;
        const fast = probePkgTex(ent);
        if (!fast || fast.status === 'video' || fast.isSpritesheet) continue;
        if (fast.width >= 640 && fast.height >= 360) {
          out.push({
            sourceKind: 'pkg-tex',
            key: ent.path.toLowerCase(),
            texPath: ent.path,
            entry: ent,
            byteLength: ent.length,
            width: fast.width,
            height: fast.height,
            isSpritesheet: false,
            isJpeg: fast.freeImageFormat === 2,
          });
        }
      }
      return out;
    };

    sceneObj = (wantedSceneJson ? readSmallJson(wantedSceneJson) : null) || readSmallJson('scene.json');
  } else {
    const rootDir = st.isDirectory() ? resolve(fileOrDirAbs) : resolve(fileOrDirAbs, '..');
    let realRoot = rootDir;
    try { realRoot = realpathSync(rootDir); } catch { /* ignore */ }

    const resolveFencedLoose = (relPath) => {
      const cleaned = String(relPath || '').trim().replace(/^[/\\]+/, '');
      if (!cleaned || cleaned.includes('\0') || cleaned.includes('..')) return null;
      const cand = resolve(rootDir, cleaned);
      try {
        const lst = lstatSync(cand);
        if (!lst.isFile() || lst.isSymbolicLink()) return null;
        const real = realpathSync(cand);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) return null;
        return { absPath: real, size: lst.size };
      } catch {
        return null;
      }
    };

    const smallJsonCache = new Map();
    readSmallJson = (relPath) => {
      const key = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
      if (!key) return null;
      if (smallJsonCache.has(key)) return smallJsonCache.get(key);
      const hit = resolveFencedLoose(relPath);
      if (!hit || hit.size <= 0 || hit.size > MAX_SCENE_JSON_BYTES) {
        smallJsonCache.set(key, null);
        return null;
      }
      try {
        const parsed = parseLenientSceneJson(readFileSync(hit.absPath, 'utf8'));
        smallJsonCache.set(key, parsed);
        return parsed;
      } catch {
        smallJsonCache.set(key, null);
        return null;
      }
    };

    const probeLooseTex = (absPath, size) => {
      let fd;
      try {
        fd = openSync(absPath, 'r');
        const cap = Math.min(size, 256);
        const buf = Buffer.allocUnsafe(cap);
        readSync(fd, buf, 0, cap, 0);
        return probeTexHeaderFast(buf);
      } catch {
        return null;
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd); } catch { /* ignore */ }
        }
      }
    };

    resolveRawAssetRef = (relPath, prefixDir = '') => {
      const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
      if (!clean) return null;
      for (const cand of (prefixDir ? [`${prefixDir}/${clean}`, clean] : [clean])) {
        const hit = resolveFencedLoose(cand);
        if (hit && hit.size > 0) {
          return {
            sourceKind: 'loose-asset',
            key: cand.toLowerCase(),
            assetPath: cand,
            entry: null,
            absPath: hit.absPath,
          };
        }
      }
      return null;
    };

    resolveTexRef = (texRef) => {
      const clean = String(texRef || '').replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.tex$/i, '');
      if (!clean) return null;
      // Prefer raw uncompressed image sibling (.png/.jpg/.webp) if present next to .tex in loose dirs
      for (const base of [`materials/${clean}`, clean]) {
        for (const imgExt of ['.png', '.jpg', '.jpeg', '.webp']) {
          const rawHit = resolveFencedLoose(`${base}${imgExt}`);
          if (rawHit && rawHit.size >= 4096) {
            return {
              sourceKind: 'loose-image',
              key: `${base}${imgExt}`.toLowerCase(),
              texPath: `${base}${imgExt}`,
              absPath: rawHit.absPath,
              byteLength: rawHit.size,
              width: 0,
              height: 0,
              isSpritesheet: false,
              isJpeg: imgExt === '.jpg' || imgExt === '.jpeg',
            };
          }
        }
        const texHit = resolveFencedLoose(`${base}.tex`);
        if (texHit && texHit.size >= 256) {
          const fast = probeLooseTex(texHit.absPath, texHit.size);
          if (!fast || fast.status === 'video') return null;
          return {
            sourceKind: 'loose-tex',
            key: `${base}.tex`.toLowerCase(),
            texPath: `${base}.tex`,
            absPath: texHit.absPath,
            byteLength: texHit.size,
            width: fast.width || 0,
            height: fast.height || 0,
            isSpritesheet: Boolean(fast.isSpritesheet),
            isJpeg: fast.freeImageFormat === 2,
          };
        }
      }
      return null;
    };

    listFallbackCandidates = () => {
      const matDir = join(rootDir, 'materials');
      if (!existsSync(matDir)) return [];
      const found = [];
      const walkMat = (dir, depth) => {
        if (depth > 2 || found.length >= 24) return;
        let names;
        try { names = readdirSync(dir); } catch { return; }
        for (const name of names) {
          const full = join(dir, name);
          let lst;
          try {
            lst = lstatSync(full);
            if (lst.isSymbolicLink()) continue;
            const real = realpathSync(full);
            if (real !== realRoot && !real.startsWith(realRoot + sep)) continue;
            if (lst.isDirectory()) {
              walkMat(real, depth + 1);
            } else if (lst.isFile() && lst.size >= 48_000) {
              const lower = name.toLowerCase();
              if (isLikelyMaskOrHelper(full) || isWorkshopSubAssetPath(full)) continue;
              const ext = extname(lower);
              if (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
                found.push({
                  sourceKind: 'loose-image',
                  key: real.toLowerCase(),
                  texPath: name,
                  absPath: real,
                  byteLength: lst.size,
                  width: 1920,
                  height: 1080,
                  isSpritesheet: false,
                  isJpeg: ext === '.jpg' || ext === '.jpeg',
                });
              } else if (ext === '.tex') {
                const fast = probeLooseTex(real, lst.size);
                if (fast && fast.status !== 'video' && !fast.isSpritesheet && fast.width >= 640 && fast.height >= 360) {
                  found.push({
                    sourceKind: 'loose-tex',
                    key: real.toLowerCase(),
                    texPath: name,
                    absPath: real,
                    byteLength: lst.size,
                    width: fast.width,
                    height: fast.height,
                    isSpritesheet: false,
                    isJpeg: fast.freeImageFormat === 2,
                  });
                }
              }
            }
          } catch { /* ignore */ }
        }
      };
      walkMat(matDir, 0);
      found.sort((a, b) => b.byteLength - a.byteLength);
      return found;
    };

    sceneObj = (wantedSceneJson ? readSmallJson(wantedSceneJson) : null) || readSmallJson('scene.json');
  }

  const ortho = sceneObj?.general?.orthogonalprojection;
  const orthoWidth = Number(ortho?.width) > 0 && Number(ortho?.width) <= 65536 ? Number(ortho.width) : 0;
  const orthoHeight = Number(ortho?.height) > 0 && Number(ortho?.height) <= 65536 ? Number(ortho.height) : 0;
  const fallbackW = orthoWidth || 1920;
  const fallbackH = orthoHeight || 1080;

  const objects = Array.isArray(sceneObj?.objects) ? sceneObj.objects : [];
  const objById = new Map();
  for (const o of objects) {
    if (o && o.id !== undefined && o.id !== null) objById.set(o.id, o);
  }

  const worldStateCache = new Map();
  const puppetAttachCache = new Map();
  const resolveParentAttachment = (parentNode, attName) => {
    if (!parentNode || !attName || typeof parentNode.image !== 'string' || !parentNode.image.trim()) {
      return null;
    }
    const pModel = readSmallJson(parentNode.image);
    const pPup = typeof pModel?.puppet === 'string' ? pModel.puppet.trim() : '';
    if (!pPup) return null;
    const cacheKey = pPup.toLowerCase();
    let attMap = puppetAttachCache.get(cacheKey);
    if (attMap === undefined) {
      attMap = null;
      const pRef = resolveRawAssetRef(pPup);
      if (pRef) {
        try {
          const mdlBytes = pRef.sourceKind === 'pkg-asset' && pRef.entry
            ? readPkgFileEntry(fileOrDirAbs, pRef.entry)
            : (pRef.absPath ? readFileSync(pRef.absPath) : null);
          if (mdlBytes) attMap = parsePuppetMdlAttachments(mdlBytes);
        } catch {
          attMap = null;
        }
      }
      puppetAttachCache.set(cacheKey, attMap);
    }
    if (!attMap) return null;
    return attMap.get(attName) || attMap.get(attName.toLowerCase()) || null;
  };

  const resolveWorldState = (obj) => {
    if (!obj) return null;
    if (obj.id !== undefined && worldStateCache.has(obj.id)) {
      return worldStateCache.get(obj.id);
    }
    const chain = [];
    const seen = new Set();
    let cur = obj;
    while (cur && chain.length < 16) {
      if (cur.id !== undefined) {
        if (seen.has(cur.id)) break;
        seen.add(cur.id);
      }
      chain.push(cur);
      cur = cur.parent !== undefined && cur.parent !== null ? objById.get(cur.parent) : null;
    }
    chain.reverse(); // root -> leaf

    let vis = true;
    let wx = 0;
    let wy = 0;
    let wsx = 1;
    let wsy = 1;
    let wang = 0;
    let px = 0;
    let py = 0;

    for (let ci = 0; ci < chain.length; ci += 1) {
      const node = chain[ci];
      if (!evalSceneObjectVisible(node.visible, defaultPropValues) || isCursorScriptedObject(node)) {
        vis = false;
      }
      if (node.parallaxDepth !== undefined && node.parallaxDepth !== null) {
        const [npx, npy] = parseSceneVec2(node.parallaxDepth, px, py);
        px = Math.min(1.5, Math.max(0, npx));
        py = Math.min(1.5, Math.max(0, npy));
      }
      const isRoot = ci === 0;
      const [lx, ly] = parseSceneVec2(node.origin, isRoot ? fallbackW / 2 : 0, isRoot ? fallbackH / 2 : 0);
      const [lsx, lsy] = parseSceneVec2(node.scale, 1, 1);
      const [, , laz] = parseSceneVec3(node.angles, 0, 0, 0);

      if (isRoot) {
        wx = lx;
        wy = ly;
        wsx = lsx;
        wsy = lsy;
        wang = laz;
      } else {
        const attName = typeof node.attachment === 'string' ? node.attachment.trim() : '';
        if (attName) {
          const att = resolveParentAttachment(chain[ci - 1], attName);
          if (att) {
            const arx = att.tx * wsx;
            const ary = att.ty * wsy;
            const ac = Math.cos(wang);
            const as = Math.sin(wang);
            wx += arx * ac - ary * as;
            wy += arx * as + ary * ac;
            wsx *= att.sx;
            wsy *= att.sy;
            wang += att.angleZ;
          }
        }
        const rx = lx * wsx;
        const ry = ly * wsy;
        const c = Math.cos(wang);
        const s = Math.sin(wang);
        wx += rx * c - ry * s;
        wy += rx * s + ry * c;
        wsx *= lsx;
        wsy *= lsy;
        wang += laz;
      }
    }

    // Read opacity strictly from the leaf visual object so empty placeholder parent containers (`alpha: 0`) do not hide attached face/character parts.
    const alpha = parseSceneAlpha(obj.alpha);
    const res = {
      visible: vis,
      alpha,
      wx,
      wy,
      wsx,
      wsy,
      wang,
      parallaxX: px,
      parallaxY: py,
      isParented: chain.length > 1,
    };
    if (obj.id !== undefined) worldStateCache.set(obj.id, res);
    return res;
  };

  const candidates = [];
  for (let idx = 0; idx < objects.length; idx += 1) {
    const o = objects[idx];
    if (!o || typeof o.image !== 'string' || !o.image.trim()) continue;
    if (isUtilityLayerObject(o) || isCursorScriptedObject(o)) continue;

    const world = resolveWorldState(o);
    if (!world) continue;

    const model = readSmallJson(o.image);
    const matRef = typeof model?.material === 'string' ? model.material : '';
    const mat = matRef ? readSmallJson(matRef) : null;
    const pass = Array.isArray(mat?.passes) ? mat.passes[0] : null;
    const texRef = Array.isArray(pass?.textures) ? pass.textures[0] : '';
    if (!texRef) continue;

    const resolved = resolveTexRef(texRef);
    if (!resolved || resolved.isSpritesheet) continue;

    const blending = String(pass?.blending || 'translucent').toLowerCase();
    const visible = world.visible;
    const alpha = world.alpha;
    const [objW, objH] = parseSceneVec2(o.size, resolved.width || fallbackW, resolved.height || fallbackH);
    const effOrthoW = orthoWidth || (objW * Math.abs(world.wsx || 1)) || 1920;
    const effOrthoH = orthoHeight || (objH * Math.abs(world.wsy || 1)) || 1080;
    const origX = world.wx;
    const origY = world.wy;
    const sx = world.wsx;
    const sy = world.wsy;
    const angleZ = world.wang;

    // Optional Puppet `.mdl` rigged sprite-sheet mesh
    let puppetRef = null;
    let puppetMeshBounds = null;
    if (typeof model?.puppet === 'string' && model.puppet.trim()) {
      puppetRef = resolveRawAssetRef(model.puppet.trim());
      if (puppetRef) {
        try {
          const mdlBytes = puppetRef.sourceKind === 'pkg-asset' && puppetRef.entry
            ? readPkgFileEntry(fileOrDirAbs, puppetRef.entry)
            : (puppetRef.absPath ? readFileSync(puppetRef.absPath) : null);
          const parsedMdl = mdlBytes ? parsePuppetMdlMesh(mdlBytes) : null;
          if (parsedMdl) {
            puppetMeshBounds = parsedMdl.bounds;
          } else {
            puppetRef = null;
          }
        } catch {
          puppetRef = null;
        }
      }
    }

    // Optional Opacity Mask texture from active `effects/opacity/effect.json`
    let maskRef = null;
    if (Array.isArray(o.effects)) {
      for (const eff of o.effects) {
        if (!eff || eff.visible === false) continue;
        if (!/effects[/\\]opacity[/\\]effect\.json$/i.test(String(eff.file || ''))) continue;
        const mTex = eff.passes?.[0]?.textures?.[1];
        if (typeof mTex === 'string' && mTex.trim()) {
          const mCleaned = mTex.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.tex$/i, '');
          const hit = resolveRawAssetRef(`${mCleaned}.tex`, 'materials');
          if (hit) {
            maskRef = hit;
            break;
          }
        }
      }
    }

    const drawW = objW * Math.abs(sx || 1);
    const drawH = objH * Math.abs(sy || 1);
    let leftPct;
    let topPct;
    let widthPct;
    let heightPct;
    let coverage;

    if (puppetMeshBounds) {
      const corners = [
        [puppetMeshBounds.minX * sx, puppetMeshBounds.minY * sy],
        [puppetMeshBounds.maxX * sx, puppetMeshBounds.minY * sy],
        [puppetMeshBounds.minX * sx, puppetMeshBounds.maxY * sy],
        [puppetMeshBounds.maxX * sx, puppetMeshBounds.maxY * sy],
      ];
      const cosA = Math.cos(angleZ);
      const sinA = Math.sin(angleZ);
      let wMinX = Infinity;
      let wMaxX = -Infinity;
      let wMinY = Infinity;
      let wMaxY = -Infinity;
      for (const [cx, cy] of corners) {
        const px = origX + cx * cosA - cy * sinA;
        const py = origY + cx * sinA + cy * cosA;
        if (px < wMinX) wMinX = px;
        if (px > wMaxX) wMaxX = px;
        if (py < wMinY) wMinY = py;
        if (py > wMaxY) wMaxY = py;
      }
      const visMinX = Math.max(0, wMinX);
      const visMaxX = Math.min(effOrthoW, wMaxX);
      const visMinY = Math.max(0, wMinY);
      const visMaxY = Math.min(effOrthoH, wMaxY);
      const visArea = visMaxX > visMinX && visMaxY > visMinY ? (visMaxX - visMinX) * (visMaxY - visMinY) : 0;
      coverage = visArea / Math.max(1, effOrthoW * effOrthoH);
      leftPct = (wMinX / effOrthoW) * 100;
      topPct = ((effOrthoH - wMaxY) / effOrthoH) * 100;
      widthPct = ((wMaxX - wMinX) / effOrthoW) * 100;
      heightPct = ((wMaxY - wMinY) / effOrthoH) * 100;
    } else {
      const alignment = String(o.alignment || 'center').toLowerCase();
      let anchorLeft = origX - drawW / 2;
      let anchorTop = (effOrthoH - origY) - drawH / 2;
      if (alignment.includes('left')) anchorLeft = origX;
      else if (alignment.includes('right')) anchorLeft = origX - drawW;
      if (alignment.includes('top')) anchorTop = effOrthoH - origY;
      else if (alignment.includes('bottom')) anchorTop = (effOrthoH - origY) - drawH;
      leftPct = (anchorLeft / effOrthoW) * 100;
      topPct = (anchorTop / effOrthoH) * 100;
      widthPct = (drawW / effOrthoW) * 100;
      heightPct = (drawH / effOrthoH) * 100;
      const x1 = Math.max(0, anchorLeft);
      const x2 = Math.min(effOrthoW, anchorLeft + drawW);
      const y1 = Math.max(0, anchorTop);
      const y2 = Math.min(effOrthoH, anchorTop + drawH);
      const visArea = x2 > x1 && y2 > y1 ? (x2 - x1) * (y2 - y1) : 0;
      coverage = visArea / Math.max(1, effOrthoW * effOrthoH);
    }

    const effW = resolved.width || Math.round(objW) || 0;
    const effH = resolved.height || Math.round(objH) || 0;
    const isStrictMask = isStrictSceneMaskPath(resolved.texPath) || isWorkshopSubAssetPath(resolved.texPath);
    // Do not classify large full-frame scene artwork as a helper merely due to filename keywords (e.g. "noise_scale" upscaler tags)
    const isHelper = isStrictMask || (isLikelyMaskOrHelper(resolved.texPath) && !(coverage >= 0.75 && resolved.byteLength >= 256_000));

    candidates.push({
      ...resolved,
      objIndex: idx,
      visible,
      alpha,
      blending,
      isHelper,
      effW,
      effH,
      drawW,
      drawH,
      coverage,
      leftPct,
      topPct,
      widthPct,
      heightPct,
      flipX: sx < 0,
      flipY: sy < 0,
      angleZ,
      parallaxX: world.parallaxX,
      parallaxY: world.parallaxY,
      hasMesh: Boolean(puppetRef),
      puppetPath: puppetRef?.assetPath || '',
      puppetEntry: puppetRef?.entry || null,
      puppetAbsPath: puppetRef?.absPath || null,
      worldOriginX: origX,
      worldOriginY: origY,
      worldScaleX: sx,
      worldScaleY: sy,
      hasMask: Boolean(maskRef),
      maskKey: maskRef?.key || '',
      maskPath: maskRef?.assetPath || '',
      maskEntry: maskRef?.entry || null,
      maskAbsPath: maskRef?.absPath || null,
    });
  }

  const minResOk = (c) => (
    orthoWidth > 0 && orthoWidth < 640
      ? (c.effW >= 256 && c.effH >= 144)
      : (c.effW >= 640 && c.effH >= 360)
  );

  // Tier 1: visible, non-helper, non-additive full-scene artwork (>= 48 KiB avoids blank backdrops)
  const tier1 = candidates.filter((c) =>
    c.visible
    && c.alpha >= 0.25
    && !c.isHelper
    && c.blending !== 'additive'
    && c.coverage >= 0.45
    && minResOk(c)
    && c.byteLength >= 48_000,
  );
  // Tier 1b: visible full-scene gradients/solid backdrops >= 4 KiB (e.g. `ws-3195212886` 20 KB room backdrop)
  const tier1Small = candidates.filter((c) =>
    c.visible
    && c.alpha >= 0.25
    && !c.isHelper
    && c.blending !== 'additive'
    && c.coverage >= 0.45
    && minResOk(c)
    && c.byteLength >= 4_096,
  );
  const primaryTier = tier1.length > 0 ? tier1 : tier1Small;
  // Tier 2: full-scene artwork even if conditional/hidden by script or puppet rig
  const tier2 = candidates.filter((c) =>
    !c.isHelper
    && c.blending !== 'additive'
    && c.coverage >= 0.45
    && minResOk(c)
    && c.byteLength >= 48_000,
  );
  // Tier 3: relax size floor for crisp smaller/minimalist scenes (e.g. clean vector/gradient backgrounds >= 8 KiB)
  const tier3 = candidates.filter((c) =>
    c.visible
    && !c.isHelper
    && c.blending !== 'additive'
    && c.coverage >= 0.45
    && (orthoWidth > 0 && orthoWidth < 640 ? (c.effW >= 256 && c.effH >= 144) : (c.effW >= 640 && c.effH >= 360))
    && c.byteLength >= 8_192,
  );

  let selectedLayers = [];
  if (primaryTier.length > 0) {
    // Pick base backdrop respecting scene.json back-to-front painter's order:
    // prefer full-coverage (>= 0.85) layers first, then earliest `objIndex` (true backdrop beneath foreground characters!),
    // falling back to largest coverage / payload when no full-frame layer exists.
    const sorted = [...primaryTier].sort((a, b) => {
      const fullA = a.coverage >= 0.85 ? 1 : 0;
      const fullB = b.coverage >= 0.85 ? 1 : 0;
      if (fullA !== fullB) return fullB - fullA;
      if (fullA && fullB) return a.objIndex - b.objIndex;
      const ca = Math.min(1.05, a.coverage);
      const cb = Math.min(1.05, b.coverage);
      if (Math.abs(cb - ca) > 0.15) return cb - ca;
      return b.byteLength - a.byteLength;
    });
    const base = sorted[0];
    selectedLayers.push(base);

    // Collect up to 35 clean visible foreground layers painted AFTER base (e.g. character parts, face parts, rigged meshes, additive glows)
    const MAX_SCENE_LAYERS = 36;
    const layerSig = (l) => `${l.key}|${l.maskKey || ''}|${Math.round(l.leftPct)}|${Math.round(l.topPct)}|${Math.round(l.worldOriginX)}|${Math.round(l.worldOriginY)}`;
    const seenKeys = new Set([layerSig(base)]);
    const fgPool = candidates.filter((c) =>
      c.objIndex > base.objIndex
      && c.visible
      && c.alpha >= 0.25
      && !c.isHelper
      && (c.coverage >= 0.0002 || c.hasMesh)
      && c.effW >= 48
      && c.effH >= 48
      && c.drawW >= 16
      && c.drawH >= 16
      && c.byteLength >= 2_048
      && !(c.isJpeg && !c.hasMask && !c.hasMesh && c.blending !== 'additive' && c.coverage >= 0.92),
    );
    for (const fg of fgPool) {
      if (selectedLayers.length >= MAX_SCENE_LAYERS) break;
      const dupKey = layerSig(fg);
      if (seenKeys.has(dupKey)) continue;
      if (fg.key === base.key && !fg.hasMask && !fg.hasMesh) continue;
      if (
        fg.key === base.key
        && !fg.hasMesh
        && fg.blending === base.blending
        && Math.abs(fg.leftPct - base.leftPct) < 1
        && Math.abs(fg.topPct - base.topPct) < 1
        && Math.abs(fg.widthPct - base.widthPct) < 1
        && Math.abs(fg.heightPct - base.heightPct) < 1
        && Math.abs(fg.angleZ - base.angleZ) < 0.01
      ) continue;
      seenKeys.add(dupKey);
      selectedLayers.push(fg);
    }
  } else if (tier2.length > 0) {
    const sorted = [...tier2].sort((a, b) => b.byteLength - a.byteLength);
    selectedLayers.push(sorted[0]);
  } else if (tier3.length > 0) {
    const sorted = [...tier3].sort((a, b) => b.byteLength - a.byteLength);
    selectedLayers.push(sorted[0]);
  } else {
    const fb = listFallbackCandidates();
    if (fb.length > 0) {
      const top = fb[0];
      selectedLayers.push({
        ...top,
        objIndex: 0,
        visible: true,
        alpha: 1,
        blending: 'translucent',
        leftPct: 0,
        topPct: 0,
        widthPct: 100,
        heightPct: 100,
        flipX: false,
        flipY: false,
        angleZ: 0,
        parallaxX: 0,
        parallaxY: 0,
        hasMesh: false,
        hasMask: false,
        worldOriginX: (orthoWidth || top.width || 1920) / 2,
        worldOriginY: (orthoHeight || top.height || 1080) / 2,
        worldScaleX: 1,
        worldScaleY: 1,
      });
    }
  }

  if (selectedLayers.length === 0) return null;

  const finalOrthoW = orthoWidth || selectedLayers[0].width || selectedLayers[0].effW || 1920;
  const finalOrthoH = orthoHeight || selectedLayers[0].height || selectedLayers[0].effH || 1080;

  return {
    containerHash,
    orthoWidth: finalOrthoW,
    orthoHeight: finalOrthoH,
    layers: selectedLayers.map((l, i) => ({
      index: i,
      sourceKind: l.sourceKind,
      key: l.key,
      texPath: l.texPath,
      entry: l.entry || null,
      absPath: l.absPath || null,
      leftPct: Number(l.leftPct.toFixed(3)),
      topPct: Number(l.topPct.toFixed(3)),
      widthPct: Number(l.widthPct.toFixed(3)),
      heightPct: Number(l.heightPct.toFixed(3)),
      flipX: Boolean(l.flipX),
      flipY: Boolean(l.flipY),
      angleZ: Number((l.angleZ || 0).toFixed(5)),
      alpha: Number((l.alpha ?? 1).toFixed(3)),
      blend: l.blending || 'translucent',
      parallaxX: Number((l.parallaxX ?? 0).toFixed(4)),
      parallaxY: Number((l.parallaxY ?? 0).toFixed(4)),
      isPrimary: i === 0,
      hasMesh: Boolean(l.hasMesh),
      puppetPath: l.puppetPath || '',
      puppetEntry: l.puppetEntry || null,
      puppetAbsPath: l.puppetAbsPath || null,
      worldOriginX: Number((l.worldOriginX ?? finalOrthoW / 2).toFixed(3)),
      worldOriginY: Number((l.worldOriginY ?? finalOrthoH / 2).toFixed(3)),
      worldScaleX: Number((l.worldScaleX ?? 1).toFixed(5)),
      worldScaleY: Number((l.worldScaleY ?? 1).toFixed(5)),
      hasMask: Boolean(l.hasMask),
      maskKey: l.maskKey || '',
      maskPath: l.maskPath || '',
      maskEntry: l.maskEntry || null,
      maskAbsPath: l.maskAbsPath || null,
    })),
  };
}

/**
 * Asynchronously extract a full-resolution scene artwork image (layer `0` by default, or specific layer index)
 * and cache it to `<cacheDir>/scene-media/<hash>-bg-<layerHash>.<ext>` without blocking the event loop.
 */
export async function extractSceneBackgroundImageAsync(fileOrDirAbs, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return null;
  const abs = resolve(String(fileOrDirAbs || ''));
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const layerIndex = Number.isInteger(Number(opts?.layerIndex)) && Number(opts.layerIndex) >= 0
    ? Number(opts.layerIndex)
    : 0;
  const inflightKey = `scene-bg:${abs}|${layerIndex}|${cacheDir}|${opts?.sceneFileName || ''}`;
  return coalesceInflightAsync(inflightKey, async (sharedSignal) => {
    if (sharedSignal?.aborted) return null;
    const plan = opts?.plan || inspectSceneVisualPlan(abs, { sceneFileName: opts?.sceneFileName });
    if (!plan || !Array.isArray(plan.layers) || plan.layers.length === 0) return null;

    const layer = plan.layers[layerIndex] || plan.layers[0];
    if (!layer) return null;

    if (layer.sourceKind === 'loose-image' && layer.absPath) {
      try {
        const st = await statAsync(layer.absPath);
        if (st.isFile()) {
          const ext = extname(layer.absPath).toLowerCase();
          return {
            kind: 'file',
            absPath: layer.absPath,
            mime: IMAGE_MIME_BY_EXT[ext] || 'image/png',
            cached: true,
          };
        }
      } catch { /* fall through */ }
    }

    const containerHash = plan.containerHash || computeSceneContainerHash(abs);
    const layerKeyHash = createHash('sha1').update(`${layer.key}:${layer.index}`).digest('hex').slice(0, 10);
    const cacheBase = cacheDir && containerHash
      ? join(cacheDir, 'scene-media', `${containerHash}-bg-${layerKeyHash}`)
      : '';

    if (cacheBase) {
      for (const ext of IMAGE_EXTS_CACHE_ORDER) {
        const cand = `${cacheBase}${ext}`;
        try {
          const st = await statAsync(cand);
          if (sharedSignal?.aborted) return null;
          if (st.isFile() && st.size >= 64) {
            return {
              kind: 'file',
              absPath: cand,
              mime: IMAGE_MIME_BY_EXT[ext] || 'image/png',
              cached: true,
            };
          }
        } catch { /* cache miss */ }
      }
    }

    if (sharedSignal?.aborted) return null;
    let texBytes = null;
    try {
      if (layer.sourceKind === 'pkg-tex' && layer.entry) {
        texBytes = await readPkgFileEntryAsync(abs, layer.entry, { signal: sharedSignal });
      } else if (layer.sourceKind === 'loose-tex' && layer.absPath) {
        const st = await statAsync(layer.absPath);
        if (st.isFile() && st.size <= MAX_PKG_ENTRY_BYTES) {
          texBytes = await readFileRangeAsync(layer.absPath, 0, st.size, { signal: sharedSignal });
        }
      }
    } catch {
      return null;
    }

    if (sharedSignal?.aborted || !texBytes || texBytes.byteLength < 48) return null;
    const decoded = await extractImageFromTexBytesAsync(texBytes, { signal: sharedSignal });
    if (sharedSignal?.aborted || !decoded || !decoded.bytes || decoded.bytes.byteLength < 64) return null;

    if (cacheBase) {
      const outPath = `${cacheBase}${decoded.ext || '.png'}`;
      if (await persistBufferAtomicallyAsync(outPath, decoded.bytes)) {
        return {
          kind: 'file',
          absPath: outPath,
          mime: decoded.mime || 'image/png',
          width: decoded.width || 0,
          height: decoded.height || 0,
          cached: false,
        };
      }
    }
    return {
      kind: 'buffer',
      bytes: decoded.bytes,
      mime: decoded.mime || 'image/png',
      width: decoded.width || 0,
      height: decoded.height || 0,
    };
  }, signal);
}

/**
 * Extract & parse a scene layer's rigged puppet `.mdl` mesh into compact binary `[vCount, iCount, xyuv, indices]`.
 */
export async function extractScenePuppetMeshAsync(fileOrDirAbs, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return null;
  const abs = resolve(String(fileOrDirAbs || ''));
  const layerIndex = Number.isInteger(Number(opts?.layerIndex)) && Number(opts.layerIndex) >= 0
    ? Number(opts.layerIndex)
    : 0;
  const inflightKey = `scene-mesh:${abs}|${layerIndex}|${opts?.sceneFileName || ''}`;
  return coalesceInflightAsync(inflightKey, async (sharedSignal) => {
    if (sharedSignal?.aborted) return null;
    const plan = opts?.plan || inspectSceneVisualPlan(abs, { sceneFileName: opts?.sceneFileName });
    const layer = plan?.layers?.[layerIndex];
    if (!layer || !layer.hasMesh) return null;

    const meshCacheKey = `mesh-bin:${plan.containerHash || abs}:${layerIndex}:${layer.puppetPath || ''}`;
    const cachedMesh = decodedTexCache.get(meshCacheKey);
    if (cachedMesh) return cachedMesh;

    let mdlBytes = null;
    try {
      if (layer.puppetEntry) {
        mdlBytes = await readPkgFileEntryAsync(abs, layer.puppetEntry, { signal: sharedSignal });
      } else if (layer.puppetAbsPath) {
        const st = await statAsync(layer.puppetAbsPath);
        if (st.isFile() && st.size <= MAX_PKG_ENTRY_BYTES) {
          mdlBytes = await readFileRangeAsync(layer.puppetAbsPath, 0, st.size, { signal: sharedSignal });
        }
      }
    } catch {
      return null;
    }
    if (sharedSignal?.aborted || !mdlBytes) return null;
    const parsed = parsePuppetMdlMesh(mdlBytes);
    const packed = parsed ? encodePuppetMeshBinary(parsed) : null;
    if (!packed || sharedSignal?.aborted) return null;
    const out = {
      kind: 'buffer',
      bytes: packed,
      mime: 'application/octet-stream',
      vCount: parsed.vCount,
      iCount: parsed.iCount,
    };
    if (packed.byteLength <= DECODED_TEX_MAX_SINGLE_BYTES) {
      decodedTexCache.set(meshCacheKey, out, packed.byteLength + 256);
    }
    return out;
  }, signal);
}

/**
 * Extract & cache a scene layer's `opacity_mask_*.tex` grayscale mask PNG asynchronously.
 */
export async function extractSceneLayerMaskAsync(fileOrDirAbs, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return null;
  const abs = resolve(String(fileOrDirAbs || ''));
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const layerIndex = Number.isInteger(Number(opts?.layerIndex)) && Number(opts.layerIndex) >= 0
    ? Number(opts.layerIndex)
    : 0;
  const inflightKey = `scene-mask:${abs}|${layerIndex}|${cacheDir}|${opts?.sceneFileName || ''}`;
  return coalesceInflightAsync(inflightKey, async (sharedSignal) => {
    if (sharedSignal?.aborted) return null;
    const plan = opts?.plan || inspectSceneVisualPlan(abs, { sceneFileName: opts?.sceneFileName });
    const layer = plan?.layers?.[layerIndex];
    if (!layer || !layer.hasMask) return null;

    const containerHash = plan.containerHash || computeSceneContainerHash(abs);
    const maskHash = createHash('sha1').update(`${layer.maskKey || layer.maskPath}:${layer.index}`).digest('hex').slice(0, 10);
    const cacheBase = cacheDir && containerHash
      ? join(cacheDir, 'scene-media', `${containerHash}-mask-${maskHash}`)
      : '';

    if (cacheBase) {
      for (const ext of IMAGE_EXTS_CACHE_ORDER) {
        const cand = `${cacheBase}${ext}`;
        try {
          const st = await statAsync(cand);
          if (sharedSignal?.aborted) return null;
          if (st.isFile() && st.size >= 32) {
            return { kind: 'file', absPath: cand, mime: IMAGE_MIME_BY_EXT[ext] || 'image/png', cached: true };
          }
        } catch { /* cache miss */ }
      }
    }

    if (sharedSignal?.aborted) return null;
    let texBytes = null;
    try {
      if (layer.maskEntry) {
        texBytes = await readPkgFileEntryAsync(abs, layer.maskEntry, { signal: sharedSignal });
      } else if (layer.maskAbsPath) {
        const st = await statAsync(layer.maskAbsPath);
        if (st.isFile() && st.size <= MAX_PKG_ENTRY_BYTES) {
          texBytes = await readFileRangeAsync(layer.maskAbsPath, 0, st.size, { signal: sharedSignal });
        }
      }
    } catch {
      return null;
    }
    if (sharedSignal?.aborted || !texBytes || texBytes.byteLength < 48) return null;
    const decoded = await extractImageFromTexBytesAsync(texBytes, { signal: sharedSignal });
    if (sharedSignal?.aborted || !decoded || !decoded.bytes || decoded.bytes.byteLength < 32) return null;

    if (cacheBase) {
      const outPath = `${cacheBase}${decoded.ext || '.png'}`;
      if (await persistBufferAtomicallyAsync(outPath, decoded.bytes)) {
        return {
          kind: 'file',
          absPath: outPath,
          mime: decoded.mime || 'image/png',
          width: decoded.width || 0,
          height: decoded.height || 0,
          cached: false,
        };
      }
    }
    return {
      kind: 'buffer',
      bytes: decoded.bytes,
      mime: decoded.mime || 'image/png',
      width: decoded.width || 0,
      height: decoded.height || 0,
    };
  }, signal);
}

/**
 * Inspect whether an embedded Scene video can be zero-copy streamed directly from the container file
 * (`loose-mp4` or uncompressed `pkg-mp4` / `pkg-tex-mp4` / `loose-tex-mp4`) with 0 bytes copied to cache.
 */
export function inspectSceneVideoSlice(fileOrDirAbs) {
  const info = inspectSceneContainer(fileOrDirAbs);
  if (!info.hasVideo || !info.videoSource) return null;
  const vs = info.videoSource;

  try {
    if (vs.kind === 'loose-mp4' && vs.absPath) {
      const st = statSync(vs.absPath);
      if (st.isFile() && st.size >= 64) {
        return { kind: 'file', absPath: vs.absPath, offset: 0, length: st.size, mime: 'video/mp4' };
      }
    } else if (vs.kind === 'pkg-mp4' && vs.entry && vs.entry.length >= 64) {
      const fd = openSync(fileOrDirAbs, 'r');
      try {
        const head = Buffer.allocUnsafe(Math.min(32, vs.entry.length));
        const n = readSync(fd, head, 0, head.length, vs.entry.offset);
        if (n >= 16 && !probeLz4Chain(head.subarray(0, n))) {
          return { kind: 'slice', absPath: fileOrDirAbs, offset: vs.entry.offset, length: vs.entry.length, mime: 'video/mp4' };
        }
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    } else if (vs.kind === 'pkg-tex-mp4' && vs.entry && vs.entry.length >= 128) {
      const fd = openSync(fileOrDirAbs, 'r');
      try {
        const head = Buffer.allocUnsafe(Math.min(256, vs.entry.length));
        const n = readSync(fd, head, 0, head.length, vs.entry.offset);
        if (n >= 48 && !probeLz4Chain(head.subarray(0, n))) {
          const fast = probeTexHeaderFast(head.subarray(0, n));
          if (
            fast
            && fast.lz4Flag === 0
            && fast.payloadOffset > 0
            && fast.byteCount >= 64
            && fast.mp4MagicRel >= 0
            && fast.payloadOffset + fast.byteCount <= vs.entry.length
          ) {
            return {
              kind: 'slice',
              absPath: fileOrDirAbs,
              offset: vs.entry.offset + fast.payloadOffset + fast.mp4MagicRel,
              length: fast.byteCount - fast.mp4MagicRel,
              mime: 'video/mp4',
            };
          }
        }
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    } else if (vs.kind === 'loose-tex-mp4' && vs.absPath) {
      const st = statSync(vs.absPath);
      const fd = openSync(vs.absPath, 'r');
      try {
        const head = Buffer.allocUnsafe(Math.min(256, st.size));
        const n = readSync(fd, head, 0, head.length, 0);
        if (n >= 48) {
          const fast = probeTexHeaderFast(head.subarray(0, n));
          if (
            fast
            && fast.lz4Flag === 0
            && fast.payloadOffset > 0
            && fast.byteCount >= 64
            && fast.mp4MagicRel >= 0
            && fast.payloadOffset + fast.byteCount <= st.size
          ) {
            return {
              kind: 'slice',
              absPath: vs.absPath,
              offset: fast.payloadOffset + fast.mp4MagicRel,
              length: fast.byteCount - fast.mp4MagicRel,
              mime: 'video/mp4',
            };
          }
        }
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  } catch { /* fall through to buffered/cached extraction */ }
  return null;
}

/**
 * Inspect whether packaged Scene BGM audio can be zero-copy streamed directly from the `.pkg` or file.
 */
export function inspectSceneAudioSlice(fileOrDirAbs) {
  const info = inspectSceneContainer(fileOrDirAbs);
  if (!info.hasAudio) return null;

  try {
    if (info.audioAbsPath && existsSync(info.audioAbsPath)) {
      const st = statSync(info.audioAbsPath);
      const ext = extname(info.audioAbsPath).toLowerCase();
      if (st.isFile() && st.size > 0) {
        return { kind: 'file', absPath: info.audioAbsPath, offset: 0, length: st.size, mime: AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg' };
      }
    } else if (info.audioEntry && info.audioEntry.length > 0) {
      const ext = extname(info.audioEntry.path).toLowerCase() || '.mp3';
      const mime = AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg';
      const fd = openSync(fileOrDirAbs, 'r');
      try {
        const head = Buffer.allocUnsafe(Math.min(32, info.audioEntry.length));
        const n = readSync(fd, head, 0, head.length, info.audioEntry.offset);
        if (n > 0 && !probeLz4Chain(head.subarray(0, n))) {
          return { kind: 'slice', absPath: fileOrDirAbs, offset: info.audioEntry.offset, length: info.audioEntry.length, mime };
        }
      } finally {
        try { closeSync(fd); } catch { /* ignore */ }
      }
    }
  } catch { /* fall through */ }
  return null;
}

/**
 * Non-blocking async Scene video extractor: checks disk cache FIRST, then streams uncompressed
 * PKG/TEXB0004 MP4 entries in 4 MiB chunks directly to disk without stalling the Node event loop.
 */
export async function extractSceneVideoPayloadAsync(fileOrDirAbs, opts = {}) {
  const abs = resolve(String(fileOrDirAbs || ''));
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const inflightKey = `scene-vid:${abs}|${cacheDir}`;
  return coalesceInflightAsync(inflightKey, async () => {
    const containerHash = cacheDir ? computeSceneContainerHash(abs) : '';
    const cachedMp4Path = cacheDir && containerHash
      ? join(cacheDir, 'scene-media', `${containerHash}.mp4`)
      : '';

    if (cachedMp4Path) {
      try {
        const st = await statAsync(cachedMp4Path);
        if (st.isFile() && st.size >= 64) {
          return { kind: 'file', absPath: cachedMp4Path, mime: 'video/mp4', cached: true };
        }
      } catch { /* cache miss */ }
    }

    const info = inspectSceneContainer(abs);
    if (!info.hasVideo || !info.videoSource) return null;
    const vs = info.videoSource;
    if (vs.kind === 'loose-mp4') {
      return { kind: 'file', absPath: vs.absPath, mime: 'video/mp4' };
    }

    // Fast streaming path when writing to disk cache for uncompressed PKG/TEX MP4 payloads
    if (cachedMp4Path) {
      try {
        if (vs.kind === 'pkg-mp4' && vs.entry) {
          const head = await readFileRangeAsync(abs, vs.entry.offset, Math.min(32, vs.entry.length));
          if (!probeLz4Chain(head)) {
            const ok = await streamSliceToFileAtomicallyAsync(abs, vs.entry.offset, vs.entry.length, cachedMp4Path);
            if (ok) return { kind: 'file', absPath: cachedMp4Path, mime: 'video/mp4', cached: false };
          }
        } else if (vs.kind === 'pkg-tex-mp4' && vs.entry) {
          const head = await readFileRangeAsync(abs, vs.entry.offset, Math.min(256, vs.entry.length));
          if (!probeLz4Chain(head)) {
            const fast = probeTexHeaderFast(head);
            if (
              fast
              && fast.lz4Flag === 0
              && fast.payloadOffset > 0
              && fast.byteCount >= 64
              && fast.mp4MagicRel >= 0
              && fast.payloadOffset + fast.byteCount <= vs.entry.length
            ) {
              const mp4AbsOffset = vs.entry.offset + fast.payloadOffset + fast.mp4MagicRel;
              const mp4Len = fast.byteCount - fast.mp4MagicRel;
              const ok = await streamSliceToFileAtomicallyAsync(abs, mp4AbsOffset, mp4Len, cachedMp4Path);
              if (ok) return { kind: 'file', absPath: cachedMp4Path, mime: 'video/mp4', cached: false };
            }
          }
        } else if (vs.kind === 'loose-tex-mp4' && vs.absPath) {
          const st = await statAsync(vs.absPath);
          const head = await readFileRangeAsync(vs.absPath, 0, Math.min(256, st.size));
          const fast = probeTexHeaderFast(head);
          if (
            fast
            && fast.lz4Flag === 0
            && fast.payloadOffset > 0
            && fast.byteCount >= 64
            && fast.mp4MagicRel >= 0
            && fast.payloadOffset + fast.byteCount <= st.size
          ) {
            const mp4AbsOffset = fast.payloadOffset + fast.mp4MagicRel;
            const mp4Len = fast.byteCount - fast.mp4MagicRel;
            const ok = await streamSliceToFileAtomicallyAsync(vs.absPath, mp4AbsOffset, mp4Len, cachedMp4Path);
            if (ok) return { kind: 'file', absPath: cachedMp4Path, mime: 'video/mp4', cached: false };
          }
        }
      } catch { /* fall through to buffered async extraction */ }
    }

    let extractedBytes = null;
    if (vs.kind === 'loose-tex-mp4') {
      const st = await statAsync(vs.absPath);
      const raw = await readFileRangeAsync(vs.absPath, 0, st.size);
      const hit = extractMp4FromTexBytes(raw);
      extractedBytes = hit ? hit.bytes : null;
    } else if (vs.kind === 'pkg-mp4') {
      extractedBytes = await readPkgFileEntryAsync(abs, vs.entry);
    } else if (vs.kind === 'pkg-tex-mp4') {
      const raw = await readPkgFileEntryAsync(abs, vs.entry);
      const hit = extractMp4FromTexBytes(raw);
      extractedBytes = hit ? hit.bytes : null;
    }

    if (!extractedBytes || extractedBytes.byteLength < 16) return null;

    if (cachedMp4Path && await persistBufferAtomicallyAsync(cachedMp4Path, extractedBytes)) {
      return { kind: 'file', absPath: cachedMp4Path, mime: 'video/mp4', cached: false };
    }
    return { kind: 'buffer', bytes: extractedBytes, mime: 'video/mp4' };
  }, opts?.signal || null);
}

/**
 * Non-blocking async Scene audio extractor: checks disk cache across audio extensions FIRST
 * (before `inspectSceneContainer`!), then streams uncompressed PKG audio in 4 MiB chunks.
 */
export async function extractSceneAudioPayloadAsync(fileOrDirAbs, opts = {}) {
  const abs = resolve(String(fileOrDirAbs || ''));
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const inflightKey = `scene-aud:${abs}|${cacheDir}`;
  return coalesceInflightAsync(inflightKey, async () => {
    const containerHash = cacheDir ? computeSceneContainerHash(abs) : '';
    if (cacheDir && containerHash) {
      const baseDir = join(cacheDir, 'scene-media');
      for (const ext of AUDIO_EXTS_ORDER) {
        const cand = join(baseDir, `${containerHash}-audio${ext}`);
        try {
          const st = await statAsync(cand);
          if (st.isFile() && st.size > 0) {
            return { kind: 'file', absPath: cand, mime: AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg', cached: true };
          }
        } catch { /* miss */ }
      }
    }

    const info = inspectSceneContainer(abs);
    if (!info.hasAudio) return null;

    if (info.audioAbsPath) {
      try {
        const st = await statAsync(info.audioAbsPath);
        if (st.isFile()) {
          const ext = extname(info.audioAbsPath).toLowerCase();
          return { kind: 'file', absPath: info.audioAbsPath, mime: AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg' };
        }
      } catch { /* fall through */ }
    }
    if (info.audioEntry) {
      const ext = extname(info.audioEntry.path).toLowerCase() || '.mp3';
      const mime = AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg';
      const cachedAudioPath = cacheDir && containerHash
        ? join(cacheDir, 'scene-media', `${containerHash}-audio${ext}`)
        : '';

      if (cachedAudioPath) {
        try {
          const head = await readFileRangeAsync(abs, info.audioEntry.offset, Math.min(32, info.audioEntry.length));
          if (!probeLz4Chain(head)) {
            const ok = await streamSliceToFileAtomicallyAsync(
              abs,
              info.audioEntry.offset,
              info.audioEntry.length,
              cachedAudioPath,
            );
            if (ok) return { kind: 'file', absPath: cachedAudioPath, mime, cached: false };
          }
        } catch { /* fall through */ }
      }

      const bytes = await readPkgFileEntryAsync(abs, info.audioEntry);
      if (cachedAudioPath && await persistBufferAtomicallyAsync(cachedAudioPath, bytes)) {
        return { kind: 'file', absPath: cachedAudioPath, mime, cached: false };
      }
      return { kind: 'buffer', bytes, mime };
    }
    return null;
  }, opts?.signal || null);
}

/**
 * Extract the embedded MP4 from a Scene container.
 * When `opts.cacheDir` is provided, persists extracted `TEXB0004` / packaged MP4 bytes to
 * `<cacheDir>/scene-media/<hash>.mp4` on first extraction so all subsequent plays stream
 * directly from disk via `fs.createReadStream` (`<1.5ms` HTTP `206` Range + `mp4-vfs`).
 */
export function extractSceneVideoPayload(fileOrDirAbs, opts = {}) {
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const containerHash = cacheDir ? computeSceneContainerHash(fileOrDirAbs) : '';
  const cachedMp4Path = cacheDir && containerHash
    ? join(cacheDir, 'scene-media', `${containerHash}.mp4`)
    : '';

  if (cachedMp4Path && existsSync(cachedMp4Path)) {
    try {
      const st = statSync(cachedMp4Path);
      if (st.isFile() && st.size >= 64) {
        return { kind: 'file', absPath: cachedMp4Path, mime: 'video/mp4', cached: true };
      }
    } catch { /* ignore */ }
  }

  const info = inspectSceneContainer(fileOrDirAbs);
  if (!info.hasVideo || !info.videoSource) return null;
  const vs = info.videoSource;
  if (vs.kind === 'loose-mp4') {
    return { kind: 'file', absPath: vs.absPath, mime: 'video/mp4' };
  }

  let extractedBytes = null;
  if (vs.kind === 'loose-tex-mp4') {
    const hit = extractMp4FromTexBytes(readFileSync(vs.absPath));
    extractedBytes = hit ? hit.bytes : null;
  } else if (vs.kind === 'pkg-mp4') {
    extractedBytes = readPkgFileEntry(fileOrDirAbs, vs.entry);
  } else if (vs.kind === 'pkg-tex-mp4') {
    const raw = readPkgFileEntry(fileOrDirAbs, vs.entry);
    const hit = extractMp4FromTexBytes(raw);
    extractedBytes = hit ? hit.bytes : null;
  }

  if (!extractedBytes || extractedBytes.byteLength < 16) return null;

  if (cachedMp4Path && persistBufferAtomically(cachedMp4Path, extractedBytes)) {
    return { kind: 'file', absPath: cachedMp4Path, mime: 'video/mp4', cached: false };
  }
  return { kind: 'buffer', bytes: extractedBytes, mime: 'video/mp4' };
}

/**
 * Extract the highest-resolution static background `.tex` image from a Scene container.
 * When `opts.cacheDir` is provided, persists to `<cacheDir>/scene-media/<hash>.img.<ext>`
 * so subsequent plays stream directly from disk.
 */
export function extractSceneImagePayload(fileOrDirAbs, opts = {}) {
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const containerHash = cacheDir ? computeSceneContainerHash(fileOrDirAbs) : '';
  const cachedExts = [
    { ext: '.png', mime: 'image/png' },
    { ext: '.jpg', mime: 'image/jpeg' },
    { ext: '.webp', mime: 'image/webp' },
  ];

  if (cacheDir && containerHash) {
    for (const item of cachedExts) {
      const p = join(cacheDir, 'scene-media', `${containerHash}.img${item.ext}`);
      if (existsSync(p)) {
        try {
          const st = statSync(p);
          if (st.isFile() && st.size >= 64) {
            return { kind: 'file', absPath: p, mime: item.mime, cached: true };
          }
        } catch { /* ignore */ }
      }
    }
  }

  const info = inspectSceneContainer(fileOrDirAbs);
  if (!info.hasImage || !info.imageSource) return null;
  const is = info.imageSource;

  let extracted = null;
  if (is.kind === 'loose-tex-img') {
    extracted = extractImageFromTexBytes(readFileSync(is.absPath));
  } else if (is.kind === 'pkg-tex-img') {
    const raw = readPkgFileEntry(fileOrDirAbs, is.entry);
    extracted = extractImageFromTexBytes(raw);
  }
  if (!extracted || !extracted.bytes || extracted.bytes.byteLength < 64) return null;

  if (cacheDir && containerHash) {
    const outPath = join(cacheDir, 'scene-media', `${containerHash}.img${extracted.ext}`);
    if (persistBufferAtomically(outPath, extracted.bytes)) {
      return {
        kind: 'file',
        absPath: outPath,
        mime: extracted.mime,
        width: extracted.width,
        height: extracted.height,
        cached: false,
      };
    }
  }
  return {
    kind: 'buffer',
    bytes: extracted.bytes,
    mime: extracted.mime,
    width: extracted.width,
    height: extracted.height,
  };
}

/**
 * Asynchronously extract the scene preview/background static image with AbortSignal cancellation
 * and in-flight coalescing so rapid wallpaper switching never blocks the event loop or writes stale cache.
 */
export async function extractSceneImagePayloadAsync(fileOrDirAbs, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return null;
  const abs = resolve(String(fileOrDirAbs || ''));
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const inflightKey = `scene-img:${abs}|${cacheDir}`;
  return coalesceInflightAsync(inflightKey, async (sharedSignal) => {
    if (sharedSignal?.aborted) return null;
    const containerHash = cacheDir ? computeSceneContainerHash(abs) : '';
    const cachedExts = [
      { ext: '.png', mime: 'image/png' },
      { ext: '.jpg', mime: 'image/jpeg' },
      { ext: '.webp', mime: 'image/webp' },
    ];

    if (cacheDir && containerHash) {
      for (const item of cachedExts) {
        const p = join(cacheDir, 'scene-media', `${containerHash}.img${item.ext}`);
        try {
          const st = await statAsync(p);
          if (sharedSignal?.aborted) return null;
          if (st.isFile() && st.size >= 64) {
            return { kind: 'file', absPath: p, mime: item.mime, cached: true };
          }
        } catch { /* cache miss */ }
      }
    }

    if (sharedSignal?.aborted) return null;
    const info = inspectSceneContainer(abs);
    if (sharedSignal?.aborted || !info.hasImage || !info.imageSource) return null;
    const is = info.imageSource;

    let raw = null;
    try {
      if (is.kind === 'loose-tex-img' && is.absPath) {
        const st = await statAsync(is.absPath);
        if (sharedSignal?.aborted) return null;
        if (st.isFile() && st.size <= MAX_PKG_ENTRY_BYTES) {
          raw = await readFileRangeAsync(is.absPath, 0, st.size, { signal: sharedSignal });
        }
      } else if (is.kind === 'pkg-tex-img' && is.entry) {
        raw = await readPkgFileEntryAsync(abs, is.entry, { signal: sharedSignal });
      }
    } catch {
      return null;
    }

    if (sharedSignal?.aborted || !raw || raw.byteLength < 48) return null;
    const extracted = await extractImageFromTexBytesAsync(raw, { signal: sharedSignal });
    if (sharedSignal?.aborted || !extracted || !extracted.bytes || extracted.bytes.byteLength < 64) return null;

    if (cacheDir && containerHash) {
      const outPath = join(cacheDir, 'scene-media', `${containerHash}.img${extracted.ext}`);
      if (await persistBufferAtomicallyAsync(outPath, extracted.bytes)) {
        return {
          kind: 'file',
          absPath: outPath,
          mime: extracted.mime,
          width: extracted.width,
          height: extracted.height,
          cached: false,
        };
      }
    }
    return {
      kind: 'buffer',
      bytes: extracted.bytes,
      mime: extracted.mime,
      width: extracted.width,
      height: extracted.height,
    };
  }, signal);
}

/** Extract packaged audio bytes (persisted to `<cacheDir>/scene-media/<hash>-audio<ext>` when `cacheDir` is set). */
export function extractSceneAudioPayload(fileOrDirAbs, opts = {}) {
  const cacheDir = typeof opts?.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const containerHash = cacheDir ? computeSceneContainerHash(fileOrDirAbs) : '';
  if (cacheDir && containerHash) {
    const baseDir = join(cacheDir, 'scene-media');
    for (const ext of AUDIO_EXTS_ORDER) {
      const cand = join(baseDir, `${containerHash}-audio${ext}`);
      if (existsSync(cand)) {
        try {
          const st = statSync(cand);
          if (st.isFile() && st.size > 0) {
            return { kind: 'file', absPath: cand, mime: AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg', cached: true };
          }
        } catch { /* ignore */ }
      }
    }
  }

  const info = inspectSceneContainer(fileOrDirAbs);
  if (!info.hasAudio) return null;

  if (info.audioAbsPath && existsSync(info.audioAbsPath)) {
    const ext = extname(info.audioAbsPath).toLowerCase();
    return { kind: 'file', absPath: info.audioAbsPath, mime: AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg' };
  }
  if (info.audioEntry) {
    const ext = extname(info.audioEntry.path).toLowerCase() || '.mp3';
    const mime = AUDIO_MIME_BY_EXT[ext] || 'audio/mpeg';
    const cachedAudioPath = cacheDir && containerHash
      ? join(cacheDir, 'scene-media', `${containerHash}-audio${ext}`)
      : '';

    const bytes = readPkgFileEntry(fileOrDirAbs, info.audioEntry);
    if (cachedAudioPath && persistBufferAtomically(cachedAudioPath, bytes)) {
      return { kind: 'file', absPath: cachedAudioPath, mime, cached: false };
    }
    return { kind: 'buffer', bytes, mime };
  }
  return null;
}

// ── Wallpaper Engine `project.json` User Properties & Condition Evaluator ─────────────────

const KNOWN_PROP_TYPES = new Set([
  'color', 'bool', 'slider', 'combo', 'text', 'textinput', 'file', 'directory', 'group', 'other',
]);

function stripHtmlTags(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}

function lookupWeLocalization(projectObj, key, preferredLang = 'zh') {
  if (!key) return undefined;
  const table = projectObj?.general?.localization;
  if (!table || typeof table !== 'object') return undefined;
  const byLang = {};
  for (const k of Object.keys(table)) byLang[k.toLowerCase()] = table[k];
  const order = String(preferredLang || '').toLowerCase().startsWith('en')
    ? ['en-us', 'en', 'zh-chs', 'zh', 'zh-cn', 'zh-cht']
    : ['zh-chs', 'zh', 'zh-cn', 'zh-cht', 'en-us', 'en'];
  for (const lang of order) {
    const entry = byLang[lang];
    if (entry && typeof entry === 'object' && typeof entry[key] === 'string' && entry[key].trim()) {
      return entry[key];
    }
  }
  return undefined;
}

function resolvePropText(projectObj, rawText, locKey, fallback, preferredLang) {
  const trimmedRaw = typeof rawText === 'string' ? rawText.trim() : '';
  const byTextKey = trimmedRaw ? lookupWeLocalization(projectObj, trimmedRaw, preferredLang) : undefined;
  const loc = (typeof byTextKey === 'string' && byTextKey.trim())
    ? byTextKey
    : lookupWeLocalization(projectObj, locKey, preferredLang);
  const src = typeof loc === 'string' && loc.trim() ? loc : rawText;
  const clean = stripHtmlTags(src);
  return clean || fallback;
}

/** Convert WE space-separated normalized float color (`"0.2 0.6 1.0"`) to CSS `#rrggbb` or `rgb(...)`. */
export function weColorToHex(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) return trimmed.toLowerCase();
  const parts = trimmed.split(/[\s,]+/).map(Number);
  if (parts.length < 3 || parts.slice(0, 3).some((n) => !Number.isFinite(n))) return null;
  const scale = parts.slice(0, 3).some((n) => n > 1.001) ? 1 : 255;
  const toByte = (n) => Math.max(0, Math.min(255, Math.round(n * scale)));
  const [r, g, b] = parts.slice(0, 3).map(toByte);
  return `#${[r, g, b].map((x) => x.toString(16).padStart(2, '0')).join('')}`;
}

/** Convert CSS `#rrggbb` back to Wallpaper Engine's `"r g b"` float wire string (`0..1`). */
export function hexToWeColor(hex) {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
  if (!m) return '1 1 1';
  return [m[1], m[2], m[3]]
    .map((h) => Math.round((parseInt(h, 16) / 255) * 1000) / 1000)
    .join(' ');
}

function normalizePropWireValue(ptype, def) {
  if (!def || !('value' in def)) return undefined;
  const raw = def.value;
  if (raw === null || raw === undefined) return undefined;
  switch (ptype) {
    case 'color':
      return typeof raw === 'string' ? raw : undefined;
    case 'bool':
      return typeof raw === 'boolean' ? raw : Boolean(raw);
    case 'slider': {
      const n = typeof raw === 'number' ? raw : Number(raw);
      return Number.isFinite(n) ? n : undefined;
    }
    case 'combo':
      // Preserve declared JSON primitive type (numbers/strings/booleans are mixed in WE!)
      return raw;
    default:
      return typeof raw === 'string' ? raw : JSON.stringify(raw);
  }
}

/**
 * Safe recursive-descent evaluator for Wallpaper Engine `condition` expressions:
 * e.g. `mycombo.value == 2 && showglow.value != false` or `!hide_clock`.
 */
export function evaluateWeCondition(expr, propValues = {}) {
  if (typeof expr !== 'string' || !expr.trim()) return true;
  const tokens = [];
  const src = expr.trim();
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    const two = src.slice(i, i + 2);
    if (['&&', '||', '==', '!=', '>=', '<='].includes(two)) {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    if (src.slice(i, i + 3) === '===') { tokens.push({ type: 'op', value: '==' }); i += 3; continue; }
    if (src.slice(i, i + 3) === '!==') { tokens.push({ type: 'op', value: '!=' }); i += 3; continue; }
    if (['!', '(', ')', '<', '>'].includes(ch)) {
      tokens.push({ type: ch === '(' || ch === ')' ? 'paren' : 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let s = '';
      while (i < src.length && src[i] !== quote) {
        if (src[i] === '\\' && i + 1 < src.length) { s += src[i + 1]; i += 2; }
        else { s += src[i]; i += 1; }
      }
      i += 1;
      tokens.push({ type: 'str', value: s });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '-' && /[0-9]/.test(src[i + 1] || ''))) {
      let numStr = ch;
      i += 1;
      while (i < src.length && /[0-9.]/.test(src[i])) { numStr += src[i]; i += 1; }
      tokens.push({ type: 'num', value: Number(numStr) });
      continue;
    }
    if (/[A-Za-z0-9_$.]/.test(ch)) {
      let id = '';
      while (i < src.length && /[A-Za-z0-9_$.]/.test(src[i])) { id += src[i]; i += 1; }
      if (id === 'true') tokens.push({ type: 'bool', value: true });
      else if (id === 'false') tokens.push({ type: 'bool', value: false });
      else if (id === 'null') tokens.push({ type: 'null', value: null });
      else tokens.push({ type: 'ident', value: id });
      continue;
    }
    // Unknown token -> fail-open visible
    return true;
  }

  let pos = 0;
  const peek = () => tokens[pos] || null;
  const next = () => tokens[pos++] || null;

  function resolveIdent(rawName) {
    const clean = rawName.endsWith('.value') ? rawName.slice(0, -6) : rawName;
    if (Object.prototype.hasOwnProperty.call(propValues, clean)) {
      const v = propValues[clean];
      return v && typeof v === 'object' && 'value' in v ? v.value : v;
    }
    if (Object.prototype.hasOwnProperty.call(propValues, rawName)) {
      return propValues[rawName];
    }
    return undefined;
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) return true;
    if (tok.type === 'op' && tok.value === '!') {
      next();
      return !Boolean(parsePrimary());
    }
    if (tok.type === 'paren' && tok.value === '(') {
      next();
      const val = parseOr();
      if (peek()?.type === 'paren' && peek()?.value === ')') next();
      return val;
    }
    next();
    if (tok.type === 'ident') return resolveIdent(tok.value);
    return tok.value;
  }

  function parseComparison() {
    const left = parsePrimary();
    const tok = peek();
    if (tok && tok.type === 'op' && ['==', '!=', '<', '>', '<=', '>='].includes(tok.value)) {
      next();
      const right = parsePrimary();
      // Loose numeric/string comparison matching WE JS semantics
      const lNum = Number(left);
      const rNum = Number(right);
      const bothNumeric = typeof left !== 'boolean' && typeof right !== 'boolean'
        && left !== '' && right !== '' && Number.isFinite(lNum) && Number.isFinite(rNum);
      switch (tok.value) {
        case '==': return bothNumeric ? lNum === rNum : String(left) === String(right) || left === right;
        case '!=': return bothNumeric ? lNum !== rNum : (String(left) !== String(right) && left !== right);
        case '<': return (bothNumeric ? lNum : left) < (bothNumeric ? rNum : right);
        case '>': return (bothNumeric ? lNum : left) > (bothNumeric ? rNum : right);
        case '<=': return (bothNumeric ? lNum : left) <= (bothNumeric ? rNum : right);
        case '>=': return (bothNumeric ? lNum : left) >= (bothNumeric ? rNum : right);
        default: return true;
      }
    }
    return Boolean(left);
  }

  function parseAnd() {
    let val = Boolean(parseComparison());
    while (peek()?.type === 'op' && peek()?.value === '&&') {
      next();
      const rhs = Boolean(parseComparison());
      val = val && rhs;
    }
    return val;
  }

  function parseOr() {
    let val = parseAnd();
    while (peek()?.type === 'op' && peek()?.value === '||') {
      next();
      const rhs = parseAnd();
      val = val || rhs;
    }
    return val;
  }

  try {
    return Boolean(parseOr());
  } catch {
    return true;
  }
}

/**
 * Parse Wallpaper Engine `project.json` `general.properties` into UI-ready descriptors + wire map.
 */
export function parseWeProjectProperties(projectObj, userOverrides = {}, preferredLang = 'zh') {
  const rawProps = projectObj?.general?.properties;
  if (!rawProps || typeof rawProps !== 'object') {
    return { list: [], wire: {} };
  }
  const ov = userOverrides && typeof userOverrides === 'object' ? userOverrides : {};

  const entries = Object.entries(rawProps)
    .filter(([, def]) => def && typeof def === 'object' && typeof def.type === 'string')
    .sort((a, b) => {
      const oa = Number.isFinite(Number(a[1].order)) ? Number(a[1].order) : 0;
      const ob = Number.isFinite(Number(b[1].order)) ? Number(b[1].order) : 0;
      if (oa !== ob) return oa - ob;
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
    });

  const wire = {};
  const list = [];

  for (const [name, def] of entries) {
    const rawType = String(def.type || 'other').toLowerCase();
    const ptype = KNOWN_PROP_TYPES.has(rawType) ? rawType : 'other';
    const dflt = normalizePropWireValue(ptype, def);
    const hasOverride = Object.prototype.hasOwnProperty.call(ov, name);
    const value = hasOverride ? ov[name] : dflt;

    if (value !== undefined && value !== null) {
      wire[name] = { value };
    }
    if (def.editable === false) continue;

    const item = {
      name,
      type: ptype,
      label: resolvePropText(projectObj, typeof def.text === 'string' ? def.text : '', name, name, preferredLang),
      order: Number.isFinite(Number(def.order)) ? Number(def.order) : 0,
      value: value === undefined ? null : value,
      defaultValue: dflt === undefined ? null : dflt,
      hexValue: ptype === 'color' ? weColorToHex(String(value ?? dflt ?? '1 1 1')) : undefined,
      overridden: hasOverride,
    };

    if (typeof def.condition === 'string' && def.condition.trim()) {
      item.condition = def.condition.trim();
    }
    if (ptype === 'slider') {
      item.min = Number.isFinite(Number(def.min)) ? Number(def.min) : 0;
      item.max = Number.isFinite(Number(def.max)) ? Number(def.max) : 100;
      item.step = def.editable === true && def.fraction === false ? 1
        : (Number.isFinite(Number(def.step)) && Number(def.step) > 0 ? Number(def.step) : (item.max - item.min <= 2 ? 0.01 : 1));
    }
    if (Array.isArray(def.options)) {
      item.options = def.options
        .filter((o) => o && typeof o.label === 'string' && 'value' in o)
        .map((o) => ({
          label: resolvePropText(projectObj, o.label, o.label, String(o.value), preferredLang),
          value: o.value,
          ...(typeof o.condition === 'string' && o.condition.trim() ? { condition: o.condition.trim() } : {}),
        }));
    }
    list.push(item);
  }

  const flatValues = {};
  for (const [k, v] of Object.entries(wire)) flatValues[k] = v.value;
  for (const item of list) {
    item.visible = item.condition ? evaluateWeCondition(item.condition, flatValues) : true;
  }

  return { list, wire };
}
