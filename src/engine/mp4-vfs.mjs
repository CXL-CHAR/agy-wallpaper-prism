/**
 * Zero-Disk-Copy Virtual MP4 Faststart & Metadata Probe (`mp4-vfs.mjs`)
 *
 * Ports `dsh-plugin-wallpaper-engine/lib/mp4-vfs.js` + `mp4-probe.js`:
 * - Many Steam Workshop `.mp4` wallpapers place the `moov` box after `mdat` (at EOF).
 *   Chromium's `<video>` loader must otherwise read hundreds of MB sequentially before
 *   decoding frame 1.
 * - `layoutFor(absPath)` inspects top-level ISO BMFF boxes via tiny 16-byte file reads,
 *   loads ONLY `moov` (capped at 8 MiB) into memory, shifts every `stco` / `co64` chunk
 *   offset inside `mdat` by `+moov.length`, and synthesizes a virtual byte layout:
 *     `[prefix boxes (ftyp/free)] + [patched moov buffer] + [mdat & trailing boxes]`
 *   Total virtual byte length equals the original file size byte-for-byte, with 0 disk writes.
 * - Fragmented or encrypted MP4s (`moof`, `mvex`, `senc`, `saio`, etc.) safely bail out to
 *   `{ kind: 'plain' }` so the caller streams the untouched original file.
 */

import { closeSync, createReadStream, openSync, readSync, statSync } from 'node:fs';
import { extname } from 'node:path';
import { Readable } from 'node:stream';

export const MP4_VFS_MAX_MOOV_BYTES = 8 * 1024 * 1024;
const MP4_PROBE_MAX_MOOV_BYTES = 16 * 1024 * 1024;
const WEBM_PROBE_MAX_BYTES = 512 * 1024;
const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_MAX_CACHE_BYTES = 64 * 1024 * 1024;
export const MP4_VFS_DEFAULT_MAX_PINNED = 8;
const TOP_BOX_MAX = 64;
const HEADER_PROBE = 16;

const BAIL_MARKERS = [
  'moof', 'mvex', 'traf', 'tfhd', 'tfdt', 'trun', 'saio', 'senc', 'mfra', 'tfra',
].map((tag) => Buffer.from(tag, 'latin1'));

const VFS_EXTS = new Set(['.mp4', '.m4v', '.mov']);

/** Parse a single ISO BMFF box header inside `buf` bounded by `[off, limit)`. */
export function boxAt(buf, off, limit) {
  if (off + 8 > limit) return null;
  const size32 = buf.readUInt32BE(off);
  const type = buf.toString('latin1', off + 4, off + 8);
  let size = size32;
  let header = 8;
  if (size32 === 1) {
    if (off + 16 > limit) return null;
    const big = buf.readBigUInt64BE(off + 8);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(big);
    header = 16;
  } else if (size32 === 0) {
    size = limit - off;
  }
  if (!Number.isSafeInteger(size) || size < header || off + size > limit) return null;
  return { start: off, size, header, type, end: off + size };
}

/** Enumerate contiguous child boxes in `[start, end)`. Any malformed gap returns `null`. */
export function listBoxes(buf, start, end) {
  const out = [];
  let off = start;
  while (off < end) {
    const b = boxAt(buf, off, end);
    if (!b) return null;
    out.push(b);
    off = b.end;
  }
  return off === end ? out : null;
}

function childBox(buf, parent, type) {
  const kids = listBoxes(buf, parent.start + parent.header, parent.end);
  if (!kids) return null;
  return kids.find((b) => b.type === type) || null;
}

function listTopBoxes(fd, fileSize, { earlyStopOnFrontMoov = false, baseOffset = 0 } = {}) {
  const head = Buffer.alloc(HEADER_PROBE);
  const out = [];
  let off = 0;
  let seenMdat = false;
  while (off < fileSize) {
    const readLen = Math.min(HEADER_PROBE, fileSize - off);
    if (readLen < 8) return null;
    const n = readSync(fd, head, 0, readLen, baseOffset + off);
    if (n < 8) return null;
    const size32 = head.readUInt32BE(0);
    const type = head.toString('latin1', 4, 8);
    let boxSize = size32;
    let header = 8;
    if (size32 === 1) {
      if (n < 16) return null;
      const big = head.readBigUInt64BE(8);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
      boxSize = Number(big);
      header = 16;
    } else if (size32 === 0) {
      boxSize = fileSize - off;
    }
    if (!Number.isSafeInteger(boxSize) || boxSize < header || off + boxSize > fileSize) return null;
    if (type === 'moov' && !seenMdat && earlyStopOnFrontMoov) {
      return { earlyFrontMoov: true, boxes: out };
    }
    if (type === 'mdat') seenMdat = true;
    out.push({ start: off, size: boxSize, header, end: off + boxSize, type });
    off += boxSize;
    if (out.length > TOP_BOX_MAX) return null;
  }
  return off === fileSize ? { earlyFrontMoov: false, boxes: out } : null;
}

function hasBailMarker(moovBuf) {
  for (const marker of BAIL_MARKERS) {
    if (moovBuf.indexOf(marker) !== -1) return true;
  }
  return false;
}

function chunkOffsetTables(moovBuf) {
  const moov = boxAt(moovBuf, 0, moovBuf.length);
  if (!moov || moov.type !== 'moov') return null;
  const top = listBoxes(moovBuf, moov.start + moov.header, moov.end);
  if (!top) return null;
  const tables = [];
  let trakCount = 0;
  for (const trak of top.filter((b) => b.type === 'trak')) {
    trakCount += 1;
    const mdia = childBox(moovBuf, trak, 'mdia');
    const minf = mdia ? childBox(moovBuf, mdia, 'minf') : null;
    const stbl = minf ? childBox(moovBuf, minf, 'stbl') : null;
    if (!stbl) return null;
    const kids = listBoxes(moovBuf, stbl.start + stbl.header, stbl.end);
    if (!kids) return null;
    for (const box of kids) {
      if (box.type !== 'stco' && box.type !== 'co64') continue;
      const wide = box.type === 'co64';
      if (box.size < box.header + 8) return null;
      const count = moovBuf.readUInt32BE(box.start + box.header + 4);
      const entriesStart = box.start + box.header + 8;
      if (entriesStart + count * (wide ? 8 : 4) > box.end) return null;
      tables.push({ box, wide, count, entriesStart });
    }
  }
  if (trakCount === 0 || tables.length === 0) return null;
  return { tables, tracks: trakCount };
}

function patchMoovBuffer(moovBuf, tables, delta, mdat) {
  const out = Buffer.from(moovBuf);
  let patched = 0;
  for (const t of tables) {
    const step = t.wide ? 8 : 4;
    for (let i = 0; i < t.count; i += 1) {
      const pos = t.entriesStart + i * step;
      if (t.wide) {
        const cur = out.readBigUInt64BE(pos);
        const num = Number(cur);
        if (!Number.isSafeInteger(num) || num < mdat.start || num >= mdat.end) return null;
        const next = cur + BigInt(delta);
        if (next > 0xffff_ffff_ffff_ffffn) return null;
        out.writeBigUInt64BE(next, pos);
      } else {
        const cur = out.readUInt32BE(pos);
        if (cur < mdat.start || cur >= mdat.end) return null;
        const next = cur + delta;
        // If shifting overflows 32-bit stco (>4 GiB), safely bail out to original file
        if (next > 0xffff_ffff) return null;
        out.writeUInt32BE(next >>> 0, pos);
      }
      patched += 1;
    }
  }
  return { buf: out, patched };
}

/**
 * Compute virtual faststart layout directly from a Buffer (for unit tests) or file path.
 * Segments are ordered contiguous virtual ranges:
 *   - `{ kind: 'file', fileOffset, length, virtualStart, virtualEnd }`
 *   - `{ kind: 'mem', buffer, length, virtualStart, virtualEnd }`
 */
export function buildVirtualFaststartFromFile(absPath, maxMoovBytes = MP4_VFS_MAX_MOOV_BYTES) {
  const ext = extname(String(absPath || '')).toLowerCase();
  if (!VFS_EXTS.has(ext)) return { kind: 'none', reason: 'unsupported-ext' };

  let st;
  try {
    st = statSync(absPath);
  } catch {
    return { kind: 'none', reason: 'stat-failed' };
  }
  if (!st.isFile() || st.size < 32) return { kind: 'none', reason: 'too-small' };

  let fd;
  try {
    fd = openSync(absPath, 'r');
  } catch {
    return { kind: 'none', reason: 'open-failed' };
  }

  try {
    const topRes = listTopBoxes(fd, st.size, { earlyStopOnFrontMoov: true });
    if (!topRes) return { kind: 'none', reason: 'bad-top-boxes' };
    if (topRes.earlyFrontMoov) {
      // moov precedes mdat: bypass VFS completely (`0ms` CPU, raw createReadStream)
      return { kind: 'plain', size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    }
    const boxes = topRes.boxes;

    const moovs = boxes.filter((b) => b.type === 'moov');
    const mdats = boxes.filter((b) => b.type === 'mdat');
    if (moovs.length !== 1 || mdats.length === 0) {
      return { kind: 'none', reason: 'multi-or-missing-moov-mdat' };
    }
    const moov = moovs[0];
    const firstMdat = mdats[0];
    const lastMdat = mdats[mdats.length - 1];

    // Already faststart (moov precedes mdat): stream plain file directly
    if (moov.start < firstMdat.start) {
      return { kind: 'plain', size: st.size, mtimeMs: Math.round(st.mtimeMs) };
    }
    if (lastMdat.end > moov.start) {
      return { kind: 'none', reason: 'mdat-after-moov' };
    }
    if (moov.size > maxMoovBytes) {
      return { kind: 'none', reason: 'moov-too-large' };
    }

    const moovRaw = Buffer.allocUnsafe(moov.size);
    const n = readSync(fd, moovRaw, 0, moov.size, moov.start);
    if (n !== moov.size) return { kind: 'none', reason: 'short-moov-read' };
    if (hasBailMarker(moovRaw)) return { kind: 'none', reason: 'fragmented-or-encrypted' };

    const parsed = chunkOffsetTables(moovRaw);
    if (!parsed) return { kind: 'none', reason: 'unsupported-stbl' };

    // Insert patched moov right before firstMdat. Everything in [firstMdat.start, moov.start) shifts by +moov.size.
    const insertAt = firstMdat.start;
    const delta = moov.size;
    const mdatSpan = { start: firstMdat.start, end: lastMdat.end };
    const patched = patchMoovBuffer(moovRaw, parsed.tables, delta, mdatSpan);
    if (!patched) return { kind: 'none', reason: 'offset-out-of-bounds' };

    const segments = [];
    let vPos = 0;
    const pushFile = (fileOffset, length) => {
      if (length <= 0) return;
      segments.push({
        kind: 'file',
        fileOffset,
        length,
        virtualStart: vPos,
        virtualEnd: vPos + length,
      });
      vPos += length;
    };
    const pushMem = (buffer) => {
      segments.push({
        kind: 'mem',
        buffer,
        length: buffer.length,
        virtualStart: vPos,
        virtualEnd: vPos + buffer.length,
      });
      vPos += buffer.length;
    };

    pushFile(0, insertAt);
    pushMem(patched.buf);
    pushFile(insertAt, moov.start - insertAt);
    pushFile(moov.end, st.size - moov.end);

    if (vPos !== st.size) {
      return { kind: 'none', reason: 'size-mismatch' };
    }

    return {
      kind: 'virtual',
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
      moov: patched.buf,
      segments,
      delta,
      patched: patched.patched,
      tracks: parsed.tracks,
    };
  } catch {
    return { kind: 'none', reason: 'exception' };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Compute a zero-disk-copy virtual faststart layout over a contiguous byte slice `[sliceOffset, sliceOffset + sliceLength)`
 * inside a larger container file (e.g. an uncompressed `TEXB0004`/`.mp4` entry inside `scene.pkg`).
 */
export function buildVirtualFaststartFromFileSlice(
  absPath,
  sliceOffset,
  sliceLength,
  maxMoovBytes = MP4_VFS_MAX_MOOV_BYTES,
) {
  if (
    !Number.isSafeInteger(sliceOffset) || sliceOffset < 0
    || !Number.isSafeInteger(sliceLength) || sliceLength < 32
  ) {
    return { kind: 'none', reason: 'invalid-slice' };
  }

  let st;
  try {
    st = statSync(absPath);
  } catch {
    return { kind: 'none', reason: 'stat-failed' };
  }
  if (!st.isFile() || sliceOffset + sliceLength > st.size) {
    return { kind: 'none', reason: 'slice-out-of-bounds' };
  }

  let fd;
  try {
    fd = openSync(absPath, 'r');
  } catch {
    return { kind: 'none', reason: 'open-failed' };
  }

  try {
    const topRes = listTopBoxes(fd, sliceLength, { earlyStopOnFrontMoov: true, baseOffset: sliceOffset });
    if (!topRes) return { kind: 'none', reason: 'bad-top-boxes' };
    if (topRes.earlyFrontMoov) {
      return { kind: 'plain', size: sliceLength, mtimeMs: Math.round(st.mtimeMs), sliceOffset };
    }
    const boxes = topRes.boxes;
    const moovs = boxes.filter((b) => b.type === 'moov');
    const mdats = boxes.filter((b) => b.type === 'mdat');
    if (moovs.length !== 1 || mdats.length === 0) {
      return { kind: 'none', reason: 'multi-or-missing-moov-mdat' };
    }
    const moov = moovs[0];
    const firstMdat = mdats[0];
    const lastMdat = mdats[mdats.length - 1];

    if (moov.start < firstMdat.start) {
      return { kind: 'plain', size: sliceLength, mtimeMs: Math.round(st.mtimeMs), sliceOffset };
    }
    if (lastMdat.end > moov.start) {
      return { kind: 'none', reason: 'mdat-after-moov' };
    }
    if (moov.size > maxMoovBytes) {
      return { kind: 'none', reason: 'moov-too-large' };
    }

    const moovRaw = Buffer.allocUnsafe(moov.size);
    const n = readSync(fd, moovRaw, 0, moov.size, sliceOffset + moov.start);
    if (n !== moov.size) return { kind: 'none', reason: 'short-moov-read' };
    if (hasBailMarker(moovRaw)) return { kind: 'none', reason: 'fragmented-or-encrypted' };

    const parsed = chunkOffsetTables(moovRaw);
    if (!parsed) return { kind: 'none', reason: 'unsupported-stbl' };

    const insertAt = firstMdat.start;
    const delta = moov.size;
    const mdatSpan = { start: firstMdat.start, end: lastMdat.end };
    const patched = patchMoovBuffer(moovRaw, parsed.tables, delta, mdatSpan);
    if (!patched) return { kind: 'none', reason: 'offset-out-of-bounds' };

    const segments = [];
    let vPos = 0;
    const pushFile = (relOffset, length) => {
      if (length <= 0) return;
      segments.push({
        kind: 'file',
        fileOffset: sliceOffset + relOffset,
        length,
        virtualStart: vPos,
        virtualEnd: vPos + length,
      });
      vPos += length;
    };
    const pushMem = (buffer) => {
      segments.push({
        kind: 'mem',
        buffer,
        length: buffer.length,
        virtualStart: vPos,
        virtualEnd: vPos + buffer.length,
      });
      vPos += buffer.length;
    };

    pushFile(0, insertAt);
    pushMem(patched.buf);
    pushFile(insertAt, moov.start - insertAt);
    pushFile(moov.end, sliceLength - moov.end);

    if (vPos !== sliceLength) {
      return { kind: 'none', reason: 'size-mismatch' };
    }

    return {
      kind: 'virtual',
      size: sliceLength,
      mtimeMs: Math.round(st.mtimeMs),
      sliceOffset,
      moov: patched.buf,
      segments,
      delta,
      patched: patched.patched,
      tracks: parsed.tracks,
    };
  } catch {
    return { kind: 'none', reason: 'exception' };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Materialize a byte slice `[start, endInclusive]` from a virtual layout into a Buffer (great for tests/small ranges). */
export function readVirtualSliceSync(absPath, layout, start = 0, endInclusive = layout.size - 1) {
  const s = Math.max(0, start);
  const e = Math.min(layout.size - 1, endInclusive);
  if (e < s) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(e - s + 1);
  let writePos = 0;
  const fd = openSync(absPath, 'r');
  try {
    for (const seg of layout.segments) {
      if (seg.virtualEnd <= s || seg.virtualStart > e) continue;
      const segStart = Math.max(s, seg.virtualStart) - seg.virtualStart;
      const segEnd = Math.min(e + 1, seg.virtualEnd) - seg.virtualStart;
      const len = segEnd - segStart;
      if (seg.kind === 'mem') {
        seg.buffer.copy(out, writePos, segStart, segEnd);
      } else {
        const n = readSync(fd, out, writePos, len, seg.fileOffset + segStart);
        if (n !== len) throw new Error('Virtual MP4 short read');
      }
      writePos += len;
    }
    return out;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Create a backpressure-safe Node `Readable` stream over `[start, endInclusive]` of a virtual MP4 layout. */
export function createVirtualSegmentStream(absPath, layout, start = 0, endInclusive = layout.size - 1) {
  const s = Math.max(0, start);
  const e = Math.min(layout.size - 1, endInclusive);
  let activeFsStream = null;
  let aborted = false;

  async function* generateChunks() {
    if (e < s) return;
    for (const seg of layout.segments) {
      if (aborted) return;
      if (seg.virtualEnd <= s || seg.virtualStart > e) continue;
      const segStart = Math.max(s, seg.virtualStart) - seg.virtualStart;
      const segEnd = Math.min(e + 1, seg.virtualEnd) - seg.virtualStart;
      const len = segEnd - segStart;
      if (len <= 0) continue;

      if (seg.kind === 'mem') {
        yield seg.buffer.subarray(segStart, segEnd);
      } else {
        const fsStream = createReadStream(absPath, {
          start: seg.fileOffset + segStart,
          end: seg.fileOffset + segEnd - 1,
          highWaterMark: 256 * 1024,
        });
        activeFsStream = fsStream;
        try {
          for await (const chunk of fsStream) {
            if (aborted) break;
            yield chunk;
          }
        } finally {
          if (activeFsStream === fsStream) activeFsStream = null;
          try { fsStream.destroy(); } catch { /* ignore */ }
        }
      }
    }
  }

  const stream = Readable.from(generateChunks());
  stream.once('close', () => {
    aborted = true;
    if (activeFsStream) {
      try { activeFsStream.destroy(); } catch { /* ignore */ }
      activeFsStream = null;
    }
  });
  return stream;
}

/** Create a bounded LRU cache + session-pinned selector for virtual MP4 faststart layouts. */
export function createMp4VfsKit({
  maxMoovBytes = MP4_VFS_MAX_MOOV_BYTES,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxBytes = DEFAULT_MAX_CACHE_BYTES,
  maxPinned = MP4_VFS_DEFAULT_MAX_PINNED,
} = {}) {
  const pinLimit = Number.isInteger(Number(maxPinned)) && Number(maxPinned) > 0
    ? Math.min(MP4_VFS_DEFAULT_MAX_PINNED, Number(maxPinned))
    : MP4_VFS_DEFAULT_MAX_PINNED;
  const cache = new Map(); // cacheKey -> layout
  const pinnedByToken = new Map(); // token -> { stamp, layout }
  let cachedBytes = 0;

  function stampOf(absPath) {
    try {
      const st = statSync(absPath);
      if (!st.isFile()) return null;
      return `${absPath}:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return null;
    }
  }

  function evictIfNeeded() {
    while (cache.size > maxEntries || cachedBytes > maxBytes) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      const prev = cache.get(oldest.value);
      cache.delete(oldest.value);
      if (prev && prev.kind === 'virtual' && prev.moov) {
        cachedBytes = Math.max(0, cachedBytes - prev.moov.length);
      }
    }
  }

  function layoutFor(absPath) {
    const key = stampOf(absPath);
    if (!key) return { kind: 'none', reason: 'missing' };
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const res = buildVirtualFaststartFromFile(absPath, maxMoovBytes);
    cache.set(key, res);
    if (res.kind === 'virtual' && res.moov) {
      cachedBytes += res.moov.length;
    }
    evictIfNeeded();
    return res;
  }

  /**
   * Pin the layout decision per token+mtime so concurrent Range requests during the
   * same `<video>` playback session ALWAYS observe identical byte offsets.
   */
  function pinnedFaststartVariant(absPath, token) {
    const key = stampOf(absPath);
    if (!key) return null;
    const pinKey = String(token || absPath);
    const prev = pinnedByToken.get(pinKey);
    if (prev && prev.stamp === key) {
      pinnedByToken.delete(pinKey);
      pinnedByToken.set(pinKey, prev);
      return prev.layout.kind === 'virtual' ? prev.layout : null;
    }
    const layout = layoutFor(absPath);
    if (pinnedByToken.has(pinKey)) pinnedByToken.delete(pinKey);
    pinnedByToken.set(pinKey, { stamp: key, layout });
    while (pinnedByToken.size > pinLimit) {
      const first = pinnedByToken.keys().next();
      if (first.done) break;
      pinnedByToken.delete(first.value);
    }
    return layout.kind === 'virtual' ? layout : null;
  }

  function layoutForSlice(absPath, sliceOffset, sliceLength) {
    const fileKey = stampOf(absPath);
    if (!fileKey) return { kind: 'none', reason: 'missing' };
    const key = `${fileKey}:${sliceOffset}:${sliceLength}`;
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const res = buildVirtualFaststartFromFileSlice(absPath, sliceOffset, sliceLength, maxMoovBytes);
    cache.set(key, res);
    if (res.kind === 'virtual' && res.moov) {
      cachedBytes += res.moov.length;
    }
    evictIfNeeded();
    return res;
  }

  function pinnedFaststartSliceVariant(absPath, sliceOffset, sliceLength, token) {
    const fileKey = stampOf(absPath);
    if (!fileKey) return null;
    const sliceStamp = `${fileKey}:${sliceOffset}:${sliceLength}`;
    const pinKey = String(token || `${absPath}:${sliceOffset}`);
    const prev = pinnedByToken.get(pinKey);
    if (prev && prev.stamp === sliceStamp) {
      pinnedByToken.delete(pinKey);
      pinnedByToken.set(pinKey, prev);
      return prev.layout.kind === 'virtual' ? prev.layout : null;
    }
    const layout = layoutForSlice(absPath, sliceOffset, sliceLength);
    if (pinnedByToken.has(pinKey)) pinnedByToken.delete(pinKey);
    pinnedByToken.set(pinKey, { stamp: sliceStamp, layout });
    while (pinnedByToken.size > pinLimit) {
      const first = pinnedByToken.keys().next();
      if (first.done) break;
      pinnedByToken.delete(first.value);
    }
    return layout.kind === 'virtual' ? layout : null;
  }

  function matchesPinToken(pinKey, token) {
    return pinKey === token
      || pinKey.startsWith(`${token}:`)
      || pinKey === `scene-vid:${token}`
      || pinKey.startsWith(`web:${token}:`);
  }

  function unpin(tokenPrefix) {
    const pref = String(tokenPrefix || '').trim();
    if (!pref) return 0;
    let removed = 0;
    for (const k of [...pinnedByToken.keys()]) {
      if (matchesPinToken(k, pref)) {
        pinnedByToken.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  function unpinExcept(activeToken = '') {
    const tokens = Array.isArray(activeToken)
      ? activeToken.map((t) => String(t || '').trim()).filter(Boolean)
      : [String(activeToken || '').trim()].filter(Boolean);
    if (tokens.length === 0) {
      const n = pinnedByToken.size;
      pinnedByToken.clear();
      return n;
    }
    let removed = 0;
    for (const k of [...pinnedByToken.keys()]) {
      if (!tokens.some((t) => matchesPinToken(k, t))) {
        pinnedByToken.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  function clear() {
    cache.clear();
    pinnedByToken.clear();
    cachedBytes = 0;
  }

  return {
    layoutFor,
    pinnedFaststartVariant,
    pinnedFaststartSliceVariant,
    unpin,
    unpinExcept,
    clear,
    stats: () => ({ entries: cache.size, cachedBytes, pinned: pinnedByToken.size, maxPinned: pinLimit }),
  };
}

function parseMoovMetadata(moovBuf, moovAtFront, fileSize) {
  const moov = boxAt(moovBuf, 0, moovBuf.length);
  if (!moov) return null;
  const kids = listBoxes(moovBuf, moov.start + moov.header, moov.end) || [];

  let durationSec = null;
  const mvhd = kids.find((b) => b.type === 'mvhd');
  if (mvhd && mvhd.size >= mvhd.header + 20) {
    const ver = moovBuf.readUInt8(mvhd.start + mvhd.header);
    if (ver === 1 && mvhd.size >= mvhd.header + 32) {
      const scale = moovBuf.readUInt32BE(mvhd.start + mvhd.header + 20);
      const dur = Number(moovBuf.readBigUInt64BE(mvhd.start + mvhd.header + 24));
      if (scale > 0) durationSec = Math.round((dur / scale) * 100) / 100;
    } else if (ver === 0) {
      const scale = moovBuf.readUInt32BE(mvhd.start + mvhd.header + 12);
      const dur = moovBuf.readUInt32BE(mvhd.start + mvhd.header + 16);
      if (scale > 0) durationSec = Math.round((dur / scale) * 100) / 100;
    }
  }

  let bestVideo = null;
  let hasAudio = false;

  for (const trak of kids.filter((b) => b.type === 'trak')) {
    const tkhd = childBox(moovBuf, trak, 'tkhd');
    const mdia = childBox(moovBuf, trak, 'mdia');
    const hdlr = mdia ? childBox(moovBuf, mdia, 'hdlr') : null;
    const mdhd = mdia ? childBox(moovBuf, mdia, 'mdhd') : null;
    const minf = mdia ? childBox(moovBuf, mdia, 'minf') : null;
    const stbl = minf ? childBox(moovBuf, minf, 'stbl') : null;

    let handlerType = '';
    if (hdlr && hdlr.size >= hdlr.header + 12) {
      handlerType = moovBuf.toString('latin1', hdlr.start + hdlr.header + 8, hdlr.start + hdlr.header + 12);
    }
    if (handlerType === 'soun') {
      hasAudio = true;
      continue;
    }
    if (handlerType !== 'vide') continue;

    let trackW = 0;
    let trackH = 0;
    let rotated90 = false;
    if (tkhd && tkhd.size >= tkhd.header + 84) {
      const ver = moovBuf.readUInt8(tkhd.start + tkhd.header);
      const wOff = tkhd.start + tkhd.header + (ver === 1 ? 88 : 76);
      if (wOff + 8 <= tkhd.end) {
        trackW = Math.round(moovBuf.readUInt32BE(wOff) / 65536);
        trackH = Math.round(moovBuf.readUInt32BE(wOff + 4) / 65536);
        const mOff = wOff - 36;
        if (mOff >= tkhd.start + tkhd.header) {
          const a = moovBuf.readInt32BE(mOff);
          const b = moovBuf.readInt32BE(mOff + 4);
          const c = moovBuf.readInt32BE(mOff + 12);
          const d = moovBuf.readInt32BE(mOff + 16);
          if (Math.abs(b) > Math.abs(a) && Math.abs(c) > Math.abs(d)) {
            rotated90 = true;
          }
        }
      }
    }

    let trackScale = 0;
    let trackDuration = 0;
    if (mdhd && mdhd.size >= mdhd.header + 20) {
      const ver = moovBuf.readUInt8(mdhd.start + mdhd.header);
      if (ver === 1 && mdhd.size >= mdhd.header + 32) {
        trackScale = moovBuf.readUInt32BE(mdhd.start + mdhd.header + 20);
        trackDuration = Number(moovBuf.readBigUInt64BE(mdhd.start + mdhd.header + 24));
      } else if (ver === 0) {
        trackScale = moovBuf.readUInt32BE(mdhd.start + mdhd.header + 12);
        trackDuration = moovBuf.readUInt32BE(mdhd.start + mdhd.header + 16);
      }
    }

    let trackFps = null;
    let trackCodec = null;
    let totalSamples = 0;
    if (stbl) {
      const stsd = childBox(moovBuf, stbl, 'stsd');
      if (stsd && stsd.size >= stsd.header + 16) {
        const sampleEntry = boxAt(moovBuf, stsd.start + stsd.header + 8, stsd.end);
        if (sampleEntry) {
          trackCodec = sampleEntry.type.trim();
          if ((!trackW || !trackH) && sampleEntry.size >= 36) {
            trackW = moovBuf.readUInt16BE(sampleEntry.start + 32);
            trackH = moovBuf.readUInt16BE(sampleEntry.start + 34);
          }
        }
      }
      const stts = childBox(moovBuf, stbl, 'stts');
      if (stts && stts.size >= stts.header + 8 && trackScale > 0) {
        const entryCount = moovBuf.readUInt32BE(stts.start + stts.header + 4);
        let totalDelta = 0;
        const maxScan = Math.min(entryCount, 4096);
        let p = stts.start + stts.header + 8;
        for (let i = 0; i < maxScan && p + 8 <= stts.end; i += 1) {
          const sc = moovBuf.readUInt32BE(p);
          const sd = moovBuf.readUInt32BE(p + 4);
          totalSamples += sc;
          totalDelta += sc * sd;
          p += 8;
        }
        if (totalSamples > 0 && totalDelta > 0) {
          trackFps = Math.round((totalSamples / (totalDelta / trackScale)) * 100) / 100;
        } else if (totalSamples > 0 && trackDuration > 0) {
          trackFps = Math.round((totalSamples / (trackDuration / trackScale)) * 100) / 100;
        }
      }
    }

    if (rotated90 && trackW > 0 && trackH > 0) {
      const tmp = trackW;
      trackW = trackH;
      trackH = tmp;
    }

    const cand = {
      width: trackW,
      height: trackH,
      fps: trackFps,
      codec: trackCodec,
      samples: totalSamples,
    };
    const candHasDim = cand.width > 0 && cand.height > 0;
    const bestHasDim = Boolean(bestVideo && bestVideo.width > 0 && bestVideo.height > 0);
    if (
      !bestVideo
      || (!bestHasDim && candHasDim)
      || (bestVideo.samples <= 1 && cand.samples > 1 && candHasDim)
    ) {
      bestVideo = cand;
    }
  }

  return {
    width: bestVideo?.width || null,
    height: bestVideo?.height || null,
    durationSec,
    fps: bestVideo?.fps ?? null,
    codec: bestVideo?.codec ?? null,
    hasAudio,
    moovAtFront,
    fileSize,
  };
}

/** Probe MP4 `moov` metadata directly from an open file descriptor slice (`[baseOffset, baseOffset + byteLength)`). */
export function probeMp4MetadataFromFd(fd, baseOffset = 0, byteLength = 0) {
  if (!Number.isSafeInteger(byteLength) || byteLength < 32) return null;
  try {
    const topRes = listTopBoxes(fd, byteLength, { baseOffset });
    const boxes = topRes?.boxes;
    if (!boxes) return null;
    const moovBox = boxes.find((b) => b.type === 'moov');
    const mdatBox = boxes.find((b) => b.type === 'mdat');
    if (!moovBox || moovBox.size > MP4_PROBE_MAX_MOOV_BYTES) return null;

    const moovBuf = Buffer.allocUnsafe(moovBox.size);
    if (readSync(fd, moovBuf, 0, moovBox.size, baseOffset + moovBox.start) !== moovBox.size) return null;
    const moovAtFront = mdatBox ? moovBox.start < mdatBox.start : true;
    return parseMoovMetadata(moovBuf, moovAtFront, byteLength);
  } catch {
    return null;
  }
}

/** Probe MP4 `moov` metadata from an in-memory Buffer / Uint8Array. */
export function probeMp4MetadataFromBuffer(inputBuf) {
  try {
    const buf = Buffer.isBuffer(inputBuf)
      ? inputBuf
      : Buffer.from(inputBuf.buffer, inputBuf.byteOffset, inputBuf.byteLength);
    if (buf.length < 32) return null;
    const boxes = listBoxes(buf, 0, buf.length);
    if (!boxes) return null;
    const moovBox = boxes.find((b) => b.type === 'moov');
    const mdatBox = boxes.find((b) => b.type === 'mdat');
    if (!moovBox || moovBox.size > MP4_PROBE_MAX_MOOV_BYTES) return null;
    const moovBuf = buf.subarray(moovBox.start, moovBox.end);
    const moovAtFront = mdatBox ? moovBox.start < mdatBox.start : true;
    return parseMoovMetadata(moovBuf, moovAtFront, buf.length);
  } catch {
    return null;
  }
}

/**
 * Lightweight zero-dependency MP4 `moov` metadata probe (`width`, `height`, `durationSec`, `fps`, `codec`, `hasAudio`, `moovAtFront`).
 */
export function probeMp4Metadata(absPath) {
  let st;
  try {
    st = statSync(absPath);
    if (!st.isFile() || st.size < 32) return null;
  } catch {
    return null;
  }

  let fd;
  try {
    fd = openSync(absPath, 'r');
    return probeMp4MetadataFromFd(fd, 0, st.size);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function readEbmlVintId(buf, off, limit) {
  if (off >= limit) return null;
  const first = buf[off];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 4 || off + len > limit) return null;
  let id = 0;
  for (let i = 0; i < len; i += 1) {
    id = (id * 256) + buf[off + i];
  }
  return { id, len };
}

function readEbmlVintSize(buf, off, limit) {
  if (off >= limit) return null;
  const first = buf[off];
  if (first === 0) return null;
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    mask >>= 1;
    len += 1;
  }
  if (len > 8 || off + len > limit) return null;
  let val = first & (mask - 1);
  let allOnes = val === (mask - 1);
  for (let i = 1; i < len; i += 1) {
    const b = buf[off + i];
    if (b !== 0xff) allOnes = false;
    val = (val * 256) + b;
  }
  return { size: allOnes ? -1 : val, len };
}

function readEbmlUint(buf, off, size) {
  if (size <= 0 || size > 8 || off + size > buf.length) return 0;
  let v = 0;
  for (let i = 0; i < size; i += 1) {
    v = (v * 256) + buf[off + i];
  }
  return v;
}

function readEbmlFloat(buf, off, size) {
  if (size === 4 && off + 4 <= buf.length) return buf.readFloatBE(off);
  if (size === 8 && off + 8 <= buf.length) return buf.readDoubleBE(off);
  return 0;
}

/**
 * Lightweight zero-dependency WebM / Matroska (EBML) metadata probe (`width`, `height`, `durationSec`, `fps`, `codec`, `hasAudio`).
 */
export function probeWebmMkvMetadata(absPath) {
  let st;
  try {
    st = statSync(absPath);
    if (!st.isFile() || st.size < 32) return null;
  } catch {
    return null;
  }

  let fd;
  try {
    const cap = Math.min(st.size, WEBM_PROBE_MAX_BYTES);
    const buf = Buffer.allocUnsafe(cap);
    fd = openSync(absPath, 'r');
    const n = readSync(fd, buf, 0, cap, 0);
    if (n < 32) return null;
    if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) return null;

    let pos = 0;
    let timecodeScale = 1_000_000;
    let rawDuration = 0;
    let hasAudio = false;
    let bestVideo = null;

    const parseTrackEntry = (start, end) => {
      let p = start;
      let trackType = 0;
      let defaultDuration = 0;
      let codec = null;
      let pixelW = 0;
      let pixelH = 0;
      let displayW = 0;
      let displayH = 0;
      while (p < end) {
        const idRes = readEbmlVintId(buf, p, end);
        if (!idRes) break;
        const szRes = readEbmlVintSize(buf, p + idRes.len, end);
        if (!szRes || szRes.size < 0) break;
        const dataStart = p + idRes.len + szRes.len;
        const dataEnd = Math.min(end, dataStart + szRes.size);
        if (idRes.id === 0x83) {
          trackType = readEbmlUint(buf, dataStart, dataEnd - dataStart);
        } else if (idRes.id === 0x23e383) {
          defaultDuration = readEbmlUint(buf, dataStart, dataEnd - dataStart);
        } else if (idRes.id === 0x86) {
          codec = buf.toString('utf8', dataStart, dataEnd).replace(/\0+$/, '').trim() || null;
        } else if (idRes.id === 0xe0) {
          let vp = dataStart;
          while (vp < dataEnd) {
            const vid = readEbmlVintId(buf, vp, dataEnd);
            if (!vid) break;
            const vsz = readEbmlVintSize(buf, vp + vid.len, dataEnd);
            if (!vsz || vsz.size < 0) break;
            const vs = vp + vid.len + vsz.len;
            const ve = Math.min(dataEnd, vs + vsz.size);
            if (vid.id === 0xb0) pixelW = readEbmlUint(buf, vs, ve - vs);
            else if (vid.id === 0xba) pixelH = readEbmlUint(buf, vs, ve - vs);
            else if (vid.id === 0x54b0) displayW = readEbmlUint(buf, vs, ve - vs);
            else if (vid.id === 0x54ba) displayH = readEbmlUint(buf, vs, ve - vs);
            vp = ve;
          }
        }
        p = dataEnd;
      }
      if (trackType === 2) {
        hasAudio = true;
      } else if (trackType === 1) {
        const w = pixelW || displayW;
        const h = pixelH || displayH;
        const fps = defaultDuration > 0 ? Math.round((1_000_000_000 / defaultDuration) * 100) / 100 : null;
        if (w > 0 && h > 0 && (!bestVideo || (bestVideo.width === 0 && bestVideo.height === 0))) {
          bestVideo = { width: w, height: h, fps, codec };
        }
      }
    };

    const parseInfo = (start, end) => {
      let p = start;
      while (p < end) {
        const idRes = readEbmlVintId(buf, p, end);
        if (!idRes) break;
        const szRes = readEbmlVintSize(buf, p + idRes.len, end);
        if (!szRes || szRes.size < 0) break;
        const dataStart = p + idRes.len + szRes.len;
        const dataEnd = Math.min(end, dataStart + szRes.size);
        if (idRes.id === 0x2ad7b1) {
          const ts = readEbmlUint(buf, dataStart, dataEnd - dataStart);
          if (ts > 0) timecodeScale = ts;
        } else if (idRes.id === 0x4489) {
          rawDuration = readEbmlFloat(buf, dataStart, dataEnd - dataStart);
        }
        p = dataEnd;
      }
    };

    // Skip top-level EBML header and enter Segment
    while (pos < n) {
      const idRes = readEbmlVintId(buf, pos, n);
      if (!idRes) break;
      const szRes = readEbmlVintSize(buf, pos + idRes.len, n);
      if (!szRes) break;
      const dataStart = pos + idRes.len + szRes.len;
      if (idRes.id === 0x18538067) {
        const segEnd = szRes.size >= 0 ? Math.min(n, dataStart + szRes.size) : n;
        let sp = dataStart;
        while (sp < segEnd) {
          const cid = readEbmlVintId(buf, sp, segEnd);
          if (!cid) break;
          const csz = readEbmlVintSize(buf, sp + cid.len, segEnd);
          if (!csz) break;
          const cs = sp + cid.len + csz.len;
          if (cid.id === 0x1f43b675) break; // Cluster reached
          if (csz.size < 0) break;
          const ce = Math.min(segEnd, cs + csz.size);
          if (cid.id === 0x1549a966) {
            parseInfo(cs, ce);
          } else if (cid.id === 0x1654ae6b) {
            let tp = cs;
            while (tp < ce) {
              const tid = readEbmlVintId(buf, tp, ce);
              if (!tid) break;
              const tsz = readEbmlVintSize(buf, tp + tid.len, ce);
              if (!tsz || tsz.size < 0) break;
              const ts = tp + tid.len + tsz.len;
              const te = Math.min(ce, ts + tsz.size);
              if (tid.id === 0xae) parseTrackEntry(ts, te);
              tp = te;
            }
          }
          if (ce <= sp) break;
          sp = ce;
        }
        break;
      }
      if (szRes.size < 0) break;
      const next = dataStart + szRes.size;
      if (next <= pos) break;
      pos = next;
    }

    if (!bestVideo) return null;
    const durationSec = rawDuration > 0
      ? Math.round(((rawDuration * timecodeScale) / 1_000_000_000) * 100) / 100
      : null;

    return {
      width: bestVideo.width,
      height: bestVideo.height,
      durationSec,
      fps: bestVideo.fps,
      codec: bestVideo.codec,
      hasAudio,
      moovAtFront: true,
      fileSize: st.size,
    };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Unified zero-dependency video metadata probe (`MP4`/`MOV`/`M4V`/`WebM`/`MKV`). */
export function probeVideoMetadata(absPath) {
  const ext = extname(String(absPath || '')).toLowerCase();
  if (ext === '.webm' || ext === '.mkv') {
    return probeWebmMkvMetadata(absPath) || probeMp4Metadata(absPath);
  }
  return probeMp4Metadata(absPath) || probeWebmMkvMetadata(absPath);
}
