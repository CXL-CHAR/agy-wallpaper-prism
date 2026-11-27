/**
 * Multi-Source Wallpaper Scanner, Steam `431960` Discovery & Inventory Cache (`scanner.mjs`)
 *
 * Ports `dsh-plugin-wallpaper-engine`:
 * - Multi-tier Steam & Wallpaper Engine (`431960`) discovery (`AGY_PRISM_STEAM_ROOT` /
 *   `DSH_WE_STEAM_ROOT` env override -> Windows Registry `HKCU\Software\Valve\Steam` ->
 *   drive roots `C:..Z:` -> WSL `/mnt/*` -> `libraryfolders.vdf` + `visibility.json`).
 * - Chunked async scanning (`CHUNK = 24`) across Workshop `431960`, WE `defaultprojects` &
 *   `myprojects`, `uploadDir` (`.meta.json` + extracted project dirs), and `customFolders`
 *   (standalone media + WE project subfolders), plus built-in `builtin-prism-aurora`.
 * - Full `project.json` parser (`video`, `scene`, `web`, `image`, `slideshow` up to 2,000
 *   natural-sorted frames, `imageswitchtimes` tiers 1..5, `contentrating`, `schemecolor`,
 *   `general.properties` + `condition`), symlink/traversal fencing, MP4/image dimension probe,
 *   and persistent SHA-1 `inventory-index.json` metadata cache.
 */

import { execFile, spawn } from 'node:child_process';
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
  writeFileSync,
} from 'node:fs';
import {
  lstat as lstatAsync,
  mkdir as mkdirAsync,
  readdir as readdirAsync,
  readFile as readFileAsync,
  realpath as realpathAsync,
  rename as renameAsync,
  stat as statAsync,
  unlink as unlinkAsync,
  writeFile as writeFileAsync,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import {
  inspectSceneContainer,
  parseWeProjectProperties,
  weColorToHex,
} from './pkg-scene.mjs';
import { probeVideoMetadata } from './mp4-vfs.mjs';

export const WE_APP_ID = '431960';
const DISCOVERY_TTL_MS = 60_000;
const SCAN_CHUNK_SIZE = 12;
const MAX_SLIDESHOW_FRAMES = 2000;
const INVENTORY_CACHE_VERSION = 8;
const MAX_LOCAL_SCAN_DEPTH = 4;
const MAX_LOCAL_ITEMS = 5000;
const MAX_LOCAL_STAT_OPS = 25_000;

const SKIP_LOCAL_DIRS = new Set([
  'node_modules',
  '$recycle.bin',
  'system volume information',
  '__macosx',
  'thumbs',
  'cache',
  'dist',
  'build',
  '__pycache',
  '__pycache__',
  'appdata',
  'windows',
  'program files',
  'program files (x86)',
]);
const GENERIC_LOCAL_STEM_RE = /^(?:bg|background|video|wallpaper|main|preview|index|loop|clip|0*\d{1,3})$/i;

export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp', '.svg']);
export const VIDEO_EXTS = new Set(['.mp4', '.webm', '.m4v', '.mov', '.ogv', '.mkv']);
export const WEB_EXTS = new Set(['.html', '.htm']);
export const AUDIO_EXTS = new Set(['.mp3', '.ogg', '.oga', '.wav', '.m4a', '.flac', '.aac']);

const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

const IMAGE_SWITCH_TIERS_MS = Object.freeze({
  1: 10_000,
  2: 30_000,
  3: 60_000,
  4: 300_000,
  5: 1_800_000,
});

let cachedDiscovery = null;
let cachedDiscoveryAt = 0;
let cachedDiscoveryKey = '';
let inflightDiscovery = null;

/** Strip Electron/Node injection env vars before spawning external Windows binaries. */
export function cleanHostEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.NODE_OPTIONS;
  return env;
}

function sha1Short(text, len = 12) {
  return createHash('sha1').update(String(text)).digest('hex').slice(0, len);
}

function safeStat(p) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function safeLstat(p) {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
}

function isDirSafe(p) {
  const st = safeStat(p);
  return Boolean(st && st.isDirectory());
}

function isFileSafe(p) {
  const st = safeLstat(p);
  return Boolean(st && st.isFile() && !st.isSymbolicLink());
}

async function safeStatAsync(p) {
  try {
    return await statAsync(p);
  } catch {
    return null;
  }
}

async function safeLstatAsync(p) {
  try {
    return await lstatAsync(p);
  } catch {
    return null;
  }
}

async function safeRealpathAsync(p) {
  try {
    return typeof realpathAsync.native === 'function'
      ? await realpathAsync.native(p)
      : await realpathAsync(p);
  } catch {
    return null;
  }
}

async function resolveFencedPathWithRealRootAsync(realRoot, relFile) {
  if (!realRoot || typeof relFile !== 'string') return null;
  const cleaned = relFile.trim().replace(/^[/\\]+/, '');
  if (!cleaned || cleaned.includes('\0')) return null;

  const candidate = resolve(realRoot, cleaned);
  const rel = relative(realRoot, candidate);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(realRoot, rel) !== candidate) {
    return null;
  }

  const lst = await safeLstatAsync(candidate);
  if (!lst || lst.isSymbolicLink()) return null;
  const realCand = await safeRealpathAsync(candidate);
  if (!realCand) return null;
  const rCmp = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const cCmp = process.platform === 'win32' ? realCand.toLowerCase() : realCand;
  if (cCmp !== rCmp && !cCmp.startsWith(rCmp + sep)) {
    return null;
  }
  return { absPath: realCand, stat: lst };
}

/**
 * Resolve `relFile` inside `rootDir` while enforcing strict directory & symlink containment.
 * Returns `null` on any `..` traversal or symlink escape.
 */
export function resolveFencedPath(rootDir, relFile) {
  if (!rootDir || typeof relFile !== 'string') return null;
  const cleaned = relFile.trim().replace(/^[/\\]+/, '');
  if (!cleaned || cleaned.includes('\0')) return null;

  const absRoot = resolve(rootDir);
  const candidate = resolve(absRoot, cleaned);
  const rel = relative(absRoot, candidate);
  if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`) || resolve(absRoot, rel) !== candidate) {
    return null;
  }

  let realRoot = absRoot;
  try {
    realRoot = realpathSync(absRoot);
  } catch {
    return null;
  }

  if (!existsSync(candidate)) return null;
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink()) return null;
    const realCand = realpathSync(candidate);
    if (realCand !== realRoot && !realCand.startsWith(realRoot + sep)) {
      return null;
    }
    return realCand;
  } catch {
    return null;
  }
}

/** Parse Valve `libraryfolders.vdf` and return all valid library root paths. */
export function parseLibraryFoldersVdf(vdfText) {
  if (typeof vdfText !== 'string' || !vdfText) return [];
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const unescaped = String(raw || '').replace(/\\\\/g, '\\').trim();
    if (!unescaped) return;
    const norm = resolve(unescaped);
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };

  // VDF v2: "path"   "D:\\SteamLibrary"
  const pathRe = /"path"\s+"([^"]+)"/gi;
  let m;
  while ((m = pathRe.exec(vdfText)) !== null) {
    add(m[1]);
  }
  // Legacy VDF v1: "1"  "D:\\SteamLibrary"
  const legacyRe = /^\s*"\d+"\s+"([A-Za-z]:\\[^"]+|\/[^"]+)"\s*$/gm;
  while ((m = legacyRe.exec(vdfText)) !== null) {
    add(m[1]);
  }
  return out;
}

function queryWindowsRegistrySteamPath(timeoutMs = 5000) {
  if (process.platform !== 'win32') return Promise.resolve('');
  return new Promise((resolveDone) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolveDone(val || '');
    };
    try {
      const child = execFile(
        'reg.exe',
        ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'],
        { timeout: timeoutMs, windowsHide: true, env: cleanHostEnv() },
        (err, stdout) => {
          if (err || !stdout) return finish('');
          const match = /SteamPath\s+REG_SZ\s+(.+)/i.exec(String(stdout));
          if (!match) return finish('');
          const raw = match[1].trim().replace(/\//g, '\\');
          finish(isDirSafe(raw) ? resolve(raw) : '');
        },
      );
      child.on('error', () => finish(''));
    } catch {
      finish('');
    }
  });
}

function collectCandidateSteamRootsSync() {
  const candidates = [];
  const pushIfDir = (p) => {
    if (p && isDirSafe(p)) candidates.push(resolve(p));
  };

  if (process.platform === 'win32') {
    pushIfDir('C:\\Program Files (x86)\\Steam');
    pushIfDir('C:\\Program Files\\Steam');
    for (let code = 67; code <= 90; code += 1) {
      const letter = String.fromCharCode(code);
      pushIfDir(`${letter}:\\Steam`);
      pushIfDir(`${letter}:\\SteamLibrary`);
      pushIfDir(`${letter}:\\Games\\Steam`);
      pushIfDir(`${letter}:\\Program Files (x86)\\Steam`);
    }
  } else {
    const home = homedir();
    pushIfDir(join(home, '.steam', 'steam'));
    pushIfDir(join(home, '.local', 'share', 'Steam'));
    pushIfDir(join(home, 'Library', 'Application Support', 'Steam'));
    // WSL /mnt/<drive>
    if (isDirSafe('/mnt')) {
      try {
        for (const d of readdirSync('/mnt')) {
          if (/^[a-z]$/i.test(d)) {
            pushIfDir(`/mnt/${d}/Program Files (x86)/Steam`);
            pushIfDir(`/mnt/${d}/Steam`);
            pushIfDir(`/mnt/${d}/SteamLibrary`);
          }
        }
      } catch { /* ignore */ }
    }
  }
  return candidates;
}

function readHiddenWorkshopSet(dirs) {
  const hidden = new Set();
  for (const dir of dirs) {
    if (!dir) continue;
    const visFile = join(dir, 'visibility.json');
    if (!isFileSafe(visFile)) continue;
    try {
      const obj = JSON.parse(readFileSync(visFile, 'utf8').replace(/^\uFEFF/, ''));
      const mapCandidates = [obj, obj?.items, obj?.visibility, obj?.workshop];
      for (const mapObj of mapCandidates) {
        if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) continue;
        for (const [k, v] of Object.entries(mapObj)) {
          if (v === false || (v && typeof v === 'object' && v.visible === false) || v === 0 || v === 'hidden') {
            hidden.add(String(k).trim());
          }
        }
      }
    } catch { /* ignore malformed visibility.json */ }
  }
  return hidden;
}

function scoreWeInstallDir(dir) {
  if (!dir || !isDirSafe(dir)) return 0;
  let score = 0;
  if (isDirSafe(join(dir, 'assets', 'materials'))) score += 8;
  if (
    isDirSafe(join(dir, 'projects', 'defaultprojects'))
    || isDirSafe(join(dir, 'distribution', 'projects', 'defaultprojects'))
  ) {
    score += 4;
  }
  if (
    isFileSafe(join(dir, 'launcher.exe'))
    || isFileSafe(join(dir, 'version.json'))
    || isDirSafe(join(dir, 'ui'))
  ) {
    score += 2;
  }
  if (isFileSafe(join(dir, 'wallpaper64.exe')) || isFileSafe(join(dir, 'wallpaper32.exe'))) {
    score += 1;
  }
  return score;
}

function loadCachedSteamRootsDisk(steamCachePath) {
  if (!steamCachePath || !isFileSafe(steamCachePath)) return null;
  try {
    const saved = JSON.parse(readFileSync(steamCachePath, 'utf8'));
    if (saved?.version !== 2 || !Array.isArray(saved.steamRoots)) return null;
    if (saved.steamRoots.length === 0 && !saved.weInstallDir) return null;
    for (const r of saved.steamRoots) {
      if (!isDirSafe(r)) return null;
    }
    if (saved.weInstallDir && !isDirSafe(saved.weInstallDir)) return null;
    const weInstallDirs = [];
    const seenWe = new Set();
    const pushWe = (cand) => {
      if (!cand || !isDirSafe(cand)) return;
      const abs = resolve(cand);
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seenWe.has(key)) return;
      seenWe.add(key);
      weInstallDirs.push(abs);
    };
    if (Array.isArray(saved.weInstallDirs)) {
      for (const d of saved.weInstallDirs) pushWe(d);
    }
    if (saved.weInstallDir) pushWe(saved.weInstallDir);
    weInstallDirs.sort((a, b) => scoreWeInstallDir(b) - scoreWeInstallDir(a));
    const bestWeInstallDir = weInstallDirs[0] || '';
    for (const ws of saved.workshopDirs || []) {
      if (!isDirSafe(ws)) return null;
    }
    const visDirs = [...(saved.workshopDirs || []), ...weInstallDirs];
    return {
      steamRoots: saved.steamRoots,
      weInstallDir: bestWeInstallDir,
      weInstallDirs,
      defaultProjectsDirs: (saved.defaultProjectsDirs || []).filter(isDirSafe),
      myProjectsDirs: (saved.myProjectsDirs || []).filter(isDirSafe),
      workshopDirs: (saved.workshopDirs || []).filter(isDirSafe),
      hiddenWorkshopIds: readHiddenWorkshopSet(visDirs),
      discoveredAt: Date.now(),
      fromDiskCache: true,
    };
  } catch {
    return null;
  }
}

function saveCachedSteamRootsDisk(steamCachePath, data) {
  if (!steamCachePath) return;
  try {
    mkdirSync(dirname(steamCachePath), { recursive: true });
    const tmp = `${steamCachePath}.tmp${process.pid}.${Date.now()}`;
    writeFileSync(
      tmp,
      JSON.stringify({
        version: 2,
        updatedAt: Date.now(),
        steamRoots: data.steamRoots || [],
        weInstallDir: data.weInstallDir || '',
        weInstallDirs: Array.isArray(data.weInstallDirs) ? data.weInstallDirs : [],
        defaultProjectsDirs: data.defaultProjectsDirs || [],
        myProjectsDirs: data.myProjectsDirs || [],
        workshopDirs: data.workshopDirs || [],
      }),
      'utf8',
    );
    renameSync(tmp, steamCachePath);
  } catch { /* ignore */ }
}

/**
 * Discover Steam libraries, Wallpaper Engine (`431960`) install path, Workshop `431960` dirs,
 * and hidden Workshop item IDs (`visibility.json`).
 */
export async function discoverSteamWeEnvironment(opts = {}) {
  const explicitOverride = String(
    opts.steamRoot
    ?? process.env.AGY_PRISM_STEAM_ROOT
    ?? process.env.DSH_WE_STEAM_ROOT
    ?? '',
  ).trim();
  const cacheDir = typeof opts.cacheDir === 'string' ? opts.cacheDir.trim() : '';
  const steamCachePath = !explicitOverride && cacheDir ? join(cacheDir, 'steam-roots.json') : '';
  const cacheKey = explicitOverride || '__auto__';
  const now = Date.now();

  if (!opts.refresh && cachedDiscovery && cachedDiscoveryKey === cacheKey && (now - cachedDiscoveryAt) < DISCOVERY_TTL_MS) {
    return cachedDiscovery;
  }
  if (!opts.refresh && steamCachePath) {
    const diskHit = loadCachedSteamRootsDisk(steamCachePath);
    if (diskHit) {
      cachedDiscovery = diskHit;
      cachedDiscoveryKey = cacheKey;
      cachedDiscoveryAt = now;
      return diskHit;
    }
  }
  if (!opts.refresh && inflightDiscovery && cachedDiscoveryKey === cacheKey) {
    return inflightDiscovery;
  }

  const run = async () => {
    const seedRoots = [];
    if (explicitOverride) {
      if (isDirSafe(explicitOverride)) {
        seedRoots.push(resolve(explicitOverride));
      }
    } else {
      for (const c of collectCandidateSteamRootsSync()) {
        seedRoots.push(c);
      }
      // Only spawn `reg.exe` on cold machines where standard drive candidates found nothing!
      const hasCandidateWe = seedRoots.some((r) =>
        isDirSafe(join(r, 'steamapps', 'common', 'wallpaper_engine'))
        || isDirSafe(join(r, 'steamapps', 'workshop', 'content', WE_APP_ID))
        || isFileSafe(join(r, 'steamapps', 'libraryfolders.vdf')));
      if (!hasCandidateWe) {
        const regRoot = await queryWindowsRegistrySteamPath();
        if (regRoot) seedRoots.unshift(regRoot);
      }
    }

    const libraryRoots = [];
    const seenLib = new Set();
    const addLibrary = (libPath) => {
      if (!libPath || !isDirSafe(libPath)) return;
      const abs = resolve(libPath);
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seenLib.has(key)) return;
      seenLib.add(key);
      libraryRoots.push(abs);
    };

    for (const root of seedRoots) {
      addLibrary(root);
      const vdfCandidates = [
        join(root, 'steamapps', 'libraryfolders.vdf'),
        join(root, 'config', 'libraryfolders.vdf'),
        join(root, 'libraryfolders.vdf'),
      ];
      for (const vdfPath of vdfCandidates) {
        if (!isFileSafe(vdfPath)) continue;
        try {
          const parsed = parseLibraryFoldersVdf(readFileSync(vdfPath, 'utf8'));
          for (const lib of parsed) addLibrary(lib);
        } catch { /* ignore */ }
      }
    }

    const weInstallDirs = [];
    const seenWeInstall = new Set();
    const addWeInstallDir = (cand) => {
      if (!cand || !isDirSafe(cand)) return;
      const abs = resolve(cand);
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seenWeInstall.has(key)) return;
      seenWeInstall.add(key);
      weInstallDirs.push(abs);
    };
    const defaultProjectsDirs = [];
    const myProjectsDirs = [];
    const workshopDirs = [];
    const visibilityCheckDirs = [];

    for (const lib of libraryRoots) {
      const steamapps = isDirSafe(join(lib, 'steamapps')) ? join(lib, 'steamapps') : lib;
      const weDir = join(steamapps, 'common', 'wallpaper_engine');
      if (isDirSafe(weDir)) {
        addWeInstallDir(weDir);
        visibilityCheckDirs.push(weDir);
        const defCandidates = [
          join(weDir, 'projects', 'defaultprojects'),
          join(weDir, 'distribution', 'projects', 'defaultprojects'),
        ];
        for (const d of defCandidates) {
          if (isDirSafe(d) && !defaultProjectsDirs.includes(d)) defaultProjectsDirs.push(d);
        }
        const myDir = join(weDir, 'projects', 'myprojects');
        if (isDirSafe(myDir) && !myProjectsDirs.includes(myDir)) myProjectsDirs.push(myDir);
      }

      const wsDir = join(steamapps, 'workshop', 'content', WE_APP_ID);
      if (isDirSafe(wsDir) && !workshopDirs.includes(wsDir)) {
        workshopDirs.push(wsDir);
        visibilityCheckDirs.push(wsDir);
      }
    }

    // Also allow explicit override pointing directly at a `wallpaper_engine` or `431960` folder
    if (explicitOverride && isDirSafe(explicitOverride)) {
      const absOv = resolve(explicitOverride);
      visibilityCheckDirs.push(absOv);
      const ovHasDefault = isDirSafe(join(absOv, 'projects', 'defaultprojects'));
      const ovHasDistDefault = isDirSafe(join(absOv, 'distribution', 'projects', 'defaultprojects'));
      const ovHasAssets = isDirSafe(join(absOv, 'assets', 'materials'));
      if (ovHasDefault || ovHasDistDefault || ovHasAssets) {
        addWeInstallDir(absOv);
      }
      if (ovHasDefault) {
        const d = join(absOv, 'projects', 'defaultprojects');
        if (!defaultProjectsDirs.includes(d)) defaultProjectsDirs.push(d);
      }
      if (ovHasDistDefault) {
        const d = join(absOv, 'distribution', 'projects', 'defaultprojects');
        if (!defaultProjectsDirs.includes(d)) defaultProjectsDirs.push(d);
      }
      if (basename(absOv) === WE_APP_ID && !workshopDirs.includes(absOv)) {
        workshopDirs.push(absOv);
      }
    }

    weInstallDirs.sort((a, b) => scoreWeInstallDir(b) - scoreWeInstallDir(a));
    const weInstallDir = weInstallDirs[0] || '';

    const hiddenWorkshopIds = readHiddenWorkshopSet(visibilityCheckDirs);
    const result = {
      steamRoots: libraryRoots,
      weInstallDir,
      weInstallDirs,
      defaultProjectsDirs,
      myProjectsDirs,
      workshopDirs,
      hiddenWorkshopIds,
      discoveredAt: Date.now(),
    };
    if (steamCachePath) {
      saveCachedSteamRootsDisk(steamCachePath, result);
    }
    cachedDiscovery = result;
    cachedDiscoveryKey = cacheKey;
    cachedDiscoveryAt = Date.now();
    return result;
  };

  inflightDiscovery = run().finally(() => {
    inflightDiscovery = null;
  });
  cachedDiscoveryKey = cacheKey;
  return inflightDiscovery;
}

/** Read playlists defined in Wallpaper Engine's `wallpaper_engine/config.json` for first-run seeding. */
export function readWePlaylists(weInstallDir) {
  if (!weInstallDir) return [];
  const cfgPath = join(weInstallDir, 'config.json');
  if (!isFileSafe(cfgPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    const playlists = [];
    const seenNames = new Set();

    const extractFromNode = (node) => {
      if (!node || typeof node !== 'object') return;
      const list = node?.general?.playlists;
      if (Array.isArray(list)) {
        for (const pl of list) {
          if (!pl || typeof pl !== 'object' || !Array.isArray(pl.items)) continue;
          const name = String(pl.name || 'WE Playlist').trim();
          if (!name || seenNames.has(name)) continue;
          const workshopIds = [];
          for (const rawItem of pl.items) {
            const s = String(rawItem || '').replace(/\\/g, '/');
            const m = /\/431960\/(\d+)(?:\/|$)/.exec(s);
            if (m) workshopIds.push(`ws-${m[1]}`);
          }
          if (workshopIds.length > 0) {
            seenNames.add(name);
            const delayMin = Number(pl?.settings?.delay);
            playlists.push({
              id: `we-${sha1Short(name, 8)}`,
              name,
              wallpaperIds: workshopIds,
              order: pl?.settings?.order === 'sorted' ? 'sequence' : 'random',
              trigger: pl?.settings?.mode === 'timer' || !pl?.settings?.mode ? 'interval' : 'videoEnd',
              interval: Number.isFinite(delayMin) && delayMin >= 1 ? Math.min(1440, Math.round(delayMin)) : 15,
            });
          }
        }
      }
      for (const child of Object.values(node)) {
        if (child && typeof child === 'object' && !Array.isArray(child)) {
          extractFromNode(child);
        }
      }
    };

    extractFromNode(raw);
    return playlists;
  } catch {
    return [];
  }
}

function probeJpegDimensionsFd(fd, fileSize, initialBuf, initialLen) {
  const MAX_SEGMENTS = 512;
  const MAX_SCAN_BYTES = Math.min(fileSize, 16 * 1024 * 1024);
  const scratch = Buffer.allocUnsafe(16);

  const readAt = (pos, len) => {
    if (pos < 0 || pos + len > fileSize) return null;
    if (pos + len <= initialLen) {
      return initialBuf.subarray(pos, pos + len);
    }
    const target = len <= scratch.length ? scratch : Buffer.allocUnsafe(len);
    const got = readSync(fd, target, 0, len, pos);
    return got === len ? target.subarray(0, len) : null;
  };

  let pos = 2;
  for (let seg = 0; seg < MAX_SEGMENTS && pos + 4 <= MAX_SCAN_BYTES; seg += 1) {
    // Advance to marker prefix 0xFF (skip padding bytes)
    let hdr = readAt(pos, 2);
    if (!hdr) break;
    if (hdr[0] !== 0xff) {
      pos += 1;
      continue;
    }
    let marker = hdr[1];
    while (marker === 0xff && pos + 2 < MAX_SCAN_BYTES) {
      pos += 1;
      hdr = readAt(pos, 2);
      if (!hdr) return null;
      marker = hdr[1];
    }
    if (marker === 0x00 || marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      pos += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) {
      // EOI or SOS (entropy-coded scan data started)
      break;
    }
    const lenBuf = readAt(pos + 2, 2);
    if (!lenBuf) break;
    const segLen = lenBuf.readUInt16BE(0);
    if (segLen < 2 || pos + 2 + segLen > fileSize) break;
    if (
      (marker >= 0xc0 && marker <= 0xc3)
      || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb)
      || (marker >= 0xcd && marker <= 0xcf)
    ) {
      const sof = readAt(pos + 4, 5);
      if (!sof) break;
      const height = sof.readUInt16BE(1);
      const width = sof.readUInt16BE(3);
      if (width > 0 && height > 0) return { width, height };
      break;
    }
    pos += 2 + segLen;
  }
  return null;
}

function probeAvifDimensionsBuf(buf, n) {
  // Scan ISO BMFF `meta` -> `iprp` -> `ipco` -> `ispe` boxes within the header buffer
  const findIspe = (start, end, depth = 0) => {
    if (depth > 5) return null;
    let best = null;
    let off = start;
    while (off + 8 <= end) {
      const size32 = buf.readUInt32BE(off);
      const type = buf.toString('latin1', off + 4, off + 8);
      let header = 8;
      let size = size32;
      if (size32 === 1 && off + 16 <= end) {
        const big = buf.readBigUInt64BE(off + 8);
        if (big > BigInt(end - off)) break;
        size = Number(big);
        header = 16;
      } else if (size32 === 0) {
        size = end - off;
      }
      if (size < header || off + size > end) break;
      const boxEnd = off + size;
      if (type === 'ispe' && size >= header + 12) {
        const w = buf.readUInt32BE(off + header + 4);
        const h = buf.readUInt32BE(off + header + 8);
        if (w > 0 && h > 0 && w <= 65536 && h <= 65536) {
          if (!best || (w * h) > (best.width * best.height)) {
            best = { width: w, height: h };
          }
        }
      } else if (type === 'meta' && size > header + 4) {
        const hit = findIspe(off + header + 4, boxEnd, depth + 1);
        if (hit && (!best || (hit.width * hit.height) > (best.width * best.height))) best = hit;
      } else if (type === 'iprp' || type === 'ipco') {
        const hit = findIspe(off + header, boxEnd, depth + 1);
        if (hit && (!best || (hit.width * hit.height) > (best.width * best.height))) best = hit;
      }
      off = boxEnd;
    }
    return best;
  };
  return findIspe(0, n, 0);
}

function probeSvgDimensionsBuf(buf, n) {
  const text = buf.toString('utf8', 0, Math.min(n, 8192));
  const svgMatch = text.match(/<svg\b[^>]*>/i);
  if (!svgMatch) return null;
  const tag = svgMatch[0];
  const parsePx = (attrName) => {
    const m = tag.match(new RegExp(`\\b${attrName}\\s*=\\s*["']\\s*([0-9]+(?:\\.[0-9]+)?)(?:px)?\\s*["']`, 'i'));
    if (!m) return 0;
    const v = Math.round(Number(m[1]));
    return Number.isFinite(v) && v > 0 && v <= 65536 ? v : 0;
  };
  const attrW = parsePx('width');
  const attrH = parsePx('height');
  if (attrW > 0 && attrH > 0) return { width: attrW, height: attrH };
  const vbMatch = tag.match(/\bviewBox\s*=\s*["']\s*[-+0-9.eE]+[,\s]+[-+0-9.eE]+[,\s]+([0-9.]+)[,\s]+([0-9.]+)\s*["']/i);
  if (vbMatch) {
    const w = Math.round(Number(vbMatch[1]));
    const h = Math.round(Number(vbMatch[2]));
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0 && w <= 65536 && h <= 65536) {
      return { width: w, height: h };
    }
  }
  return null;
}

/** Lightweight header-only image dimension reader (`PNG`, `JPEG`, `GIF`, `WebP`, `BMP`, `AVIF`, `SVG`). */
export function probeImageDimensions(absPath) {
  let fd;
  try {
    const st = statSync(absPath);
    if (!st.isFile() || st.size < 16) return null;
    const cap = Math.min(st.size, 65536);
    const buf = Buffer.allocUnsafe(cap);
    fd = openSync(absPath, 'r');
    const n = readSync(fd, buf, 0, cap, 0);
    if (n < 16) return null;

    // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && n >= 24) {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }

    // GIF87a / GIF89a
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && n >= 10) {
      const width = buf.readUInt16LE(6);
      const height = buf.readUInt16LE(8);
      if (width > 0 && height > 0) return { width, height };
    }

    // WebP: RIFF....WEBP
    if (
      buf.toString('latin1', 0, 4) === 'RIFF'
      && buf.toString('latin1', 8, 12) === 'WEBP'
      && n >= 30
    ) {
      const chunk = buf.toString('latin1', 12, 16);
      if (chunk === 'VP8 ' && n >= 30) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === 'VP8L' && n >= 25) {
        const bits = buf.readUInt32LE(21);
        const width = (bits & 0x3fff) + 1;
        const height = ((bits >> 14) & 0x3fff) + 1;
        if (width > 0 && height > 0) return { width, height };
      } else if (chunk === 'VP8X' && n >= 30) {
        const width = 1 + buf.readUIntLE(24, 3);
        const height = 1 + buf.readUIntLE(27, 3);
        if (width > 0 && height > 0) return { width, height };
      }
    }

    // BMP: 'BM' + DIB header
    if (buf[0] === 0x42 && buf[1] === 0x4d && n >= 26) {
      const dibSize = buf.readUInt32LE(14);
      let width = 0;
      let height = 0;
      if (dibSize === 12) {
        width = buf.readUInt16LE(18);
        height = buf.readUInt16LE(20);
      } else if (dibSize >= 40) {
        width = buf.readInt32LE(18);
        height = Math.abs(buf.readInt32LE(22));
      }
      if (width > 0 && height > 0 && width <= 65536 && height <= 65536) return { width, height };
    }

    // AVIF / HEIF: ISO BMFF `ftyp` + `ispe`
    if (n >= 24 && buf.toString('latin1', 4, 8) === 'ftyp') {
      const brand = buf.toString('latin1', 8, 12);
      if (brand === 'avif' || brand === 'avis' || brand === 'mif1' || brand === 'msf1' || brand === 'heic' || brand === 'heix') {
        const dim = probeAvifDimensionsBuf(buf, n);
        if (dim) return dim;
      }
    }

    // JPEG: FF D8 ... SOF0..SOF15 (streams past large EXIF/XMP/ICC segments > 64 KiB)
    if (buf[0] === 0xff && buf[1] === 0xd8) {
      const dim = probeJpegDimensionsFd(fd, st.size, buf, n);
      if (dim) return dim;
    }

    // SVG: `<svg width="..." height="..." viewBox="...">`
    if (extname(absPath).toLowerCase() === '.svg' || buf.toString('utf8', 0, Math.min(n, 256)).includes('<svg')) {
      const dim = probeSvgDimensionsBuf(buf, n);
      if (dim) return dim;
    }

    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function parseLenientJson(text) {
  const stripped = String(text || '').replace(/^\uFEFF/, '').trim();
  try {
    return JSON.parse(stripped);
  } catch {
    // Tolerate trailing commas common in hand-edited Workshop project.json files
    const repaired = stripped.replace(/,\s*([}\]])/g, '$1');
    return JSON.parse(repaired);
  }
}

export function normalizeContentRating(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'everyone' || s === 'general' || s === 'safe') return 'everyone';
  if (s === 'questionable' || s === 'pg13' || s === 'pg-13' || s === 'teen') return 'pg13';
  if (s === 'mature' || s === 'adult' || s === 'nsfw' || s === 'r18') return 'mature';
  return 'unrated';
}

function normalizeTags(raw) {
  if (Array.isArray(raw)) {
    return raw.map((t) => String(t ?? '').trim()).filter(Boolean).slice(0, 24);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return raw.split(/[,;]+/).map((t) => t.trim()).filter(Boolean).slice(0, 24);
  }
  return [];
}

const FALLBACK_PREVIEW_NAMES = Object.freeze([
  'preview.jpg', 'preview.gif', 'preview.png', 'preview.webp', 'preview.jpeg',
  'thumb.jpg', 'thumb.png',
]);

function findFallbackPreview(projectDir) {
  for (const name of FALLBACK_PREVIEW_NAMES) {
    const abs = resolveFencedPath(projectDir, name);
    if (abs) return abs;
  }
  return null;
}

async function findFallbackPreviewFromEntriesAsync(realRoot, dirEntriesMap) {
  if (!dirEntriesMap) return null;
  for (const name of FALLBACK_PREVIEW_NAMES) {
    const ent = dirEntriesMap.get(name);
    if (ent && ent.isFile() && !ent.isSymbolicLink()) {
      const resolved = await resolveFencedPathWithRealRootAsync(realRoot, ent.name);
      if (resolved) return resolved.absPath;
    }
  }
  return null;
}

function findFirstAudioInDir(projectDir) {
  try {
    const entries = readdirSync(projectDir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue;
      if (AUDIO_EXTS.has(extname(ent.name).toLowerCase())) {
        const abs = resolveFencedPath(projectDir, ent.name);
        if (abs) return abs;
      }
    }
  } catch { /* ignore */ }
  return null;
}

async function findFirstAudioFromEntriesAsync(realRoot, dirEntriesMap) {
  if (!dirEntriesMap) return null;
  for (const ent of dirEntriesMap.values()) {
    if (ent.isSymbolicLink() || !ent.isFile()) continue;
    if (AUDIO_EXTS.has(extname(ent.name).toLowerCase())) {
      const resolved = await resolveFencedPathWithRealRootAsync(realRoot, ent.name);
      if (resolved) return resolved.absPath;
    }
  }
  return null;
}

function collectPresetSlides(projectDir, projectObj) {
  const slides = [];
  const presetVideos = [];
  const seen = new Set();
  const seenVideos = new Set();
  const absProjectDir = resolve(projectDir);
  let realProjectRoot = absProjectDir;
  try { realProjectRoot = realpathSync(absProjectDir); } catch { /* ignore */ }

  const pushAbsMedia = (absFile, allowVideo = false) => {
    if (!absFile) return;
    const ext = extname(absFile).toLowerCase();
    if (IMAGE_EXTS.has(ext)) {
      if (slides.length >= MAX_SLIDESHOW_FRAMES || seen.has(absFile)) return;
      seen.add(absFile);
      slides.push(absFile);
    } else if (allowVideo && VIDEO_EXTS.has(ext)) {
      if (seenVideos.has(absFile)) return;
      seenVideos.add(absFile);
      presetVideos.push(absFile);
    }
  };

  const pushSlide = (relPath) => {
    const abs = resolveFencedPath(projectDir, relPath);
    if (!abs) return;
    let st;
    try { st = statSync(abs); } catch { return; }
    if (st.isFile()) {
      pushAbsMedia(abs, true);
    }
  };

  const walkSlidesDir = (dirAbs, depth = 0) => {
    if (depth > 3 || slides.length >= MAX_SLIDESHOW_FRAMES) return;
    let dirents = [];
    try { dirents = readdirSync(dirAbs, { withFileTypes: true }); } catch { return; }
    dirents.sort((a, b) => naturalCollator.compare(a.name, b.name));
    for (const ent of dirents) {
      if (slides.length >= MAX_SLIDESHOW_FRAMES) break;
      const name = ent.name;
      if (name.startsWith('.') || ent.isSymbolicLink()) continue;
      const full = join(dirAbs, name);
      try {
        const real = typeof realpathSync.native === 'function' ? realpathSync.native(full) : realpathSync(full);
        if (real !== realProjectRoot && !real.startsWith(realProjectRoot + sep)) continue;
        if (ent.isDirectory()) {
          walkSlidesDir(real, depth + 1);
        } else if (ent.isFile()) {
          pushAbsMedia(real, false);
        }
      } catch {
        continue;
      }
    }
  };

  const preset = projectObj?.preset;
  if (Array.isArray(preset)) {
    for (const entry of preset) {
      if (typeof entry === 'string') pushSlide(entry);
      else if (entry && typeof entry.file === 'string') pushSlide(entry.file);
    }
  } else if (preset && typeof preset === 'object') {
    const files = Array.isArray(preset.files)
      ? preset.files
      : Object.entries(preset)
          .filter(([k]) => k !== 'customdirectory' && k !== 'wallpapermode' && k !== 'imageswitchtimes')
          .map(([, v]) => v);
    for (const entry of files) {
      if (typeof entry === 'string') pushSlide(entry);
      else if (entry && typeof entry.file === 'string') pushSlide(entry.file);
    }

    const customDirRaw = typeof preset.customdirectory === 'string' ? preset.customdirectory.trim() : '';
    if (customDirRaw && (Number(preset.wallpapermode) === 2 || slides.length === 0)) {
      const customDirAbs = customDirRaw === '.'
        ? realProjectRoot
        : resolveFencedPath(projectDir, customDirRaw);
      if (customDirAbs && isDirSafe(customDirAbs)) {
        walkSlidesDir(customDirAbs, 0);
      }
    }
  }

  const isPreviewSlide = (absPath) => /^preview\./i.test(basename(absPath));
  const hasNonPreviewSlide = slides.some((s) => !isPreviewSlide(s));
  if (slides.length > 1 && slides.length <= 32) {
    const metaBySlide = new Map();
    let hasLandscapeHi = false;
    let hasNonLandscapeOrSmall = false;
    for (const s of slides) {
      const previewFlag = hasNonPreviewSlide && isPreviewSlide(s);
      const dim = probeImageDimensions(s);
      const w = dim?.width || 0;
      const h = dim?.height || 0;
      const area = w * h;
      let tier = 2;
      if (previewFlag) tier = 3;
      else if (w >= 1200 && w > h) { tier = 0; hasLandscapeHi = true; }
      else if (w > h) { tier = 1; }
      else { hasNonLandscapeOrSmall = true; }
      if (previewFlag) hasNonLandscapeOrSmall = true;
      metaBySlide.set(s, { tier, area });
    }
    const useDimPriority = Boolean(projectObj?.dependency || (hasLandscapeHi && hasNonLandscapeOrSmall));
    slides.sort((a, b) => {
      const ma = metaBySlide.get(a);
      const mb = metaBySlide.get(b);
      if (useDimPriority) {
        if (ma.tier !== mb.tier) return ma.tier - mb.tier;
        if (ma.tier === 0 && ma.area !== mb.area) return mb.area - ma.area;
      } else if (hasNonPreviewSlide) {
        const pa = isPreviewSlide(a) ? 1 : 0;
        const pb = isPreviewSlide(b) ? 1 : 0;
        if (pa !== pb) return pa - pb;
      }
      return naturalCollator.compare(
        relative(realProjectRoot, a).split(sep).join('/'),
        relative(realProjectRoot, b).split(sep).join('/'),
      );
    });
  } else {
    slides.sort((a, b) => {
      if (hasNonPreviewSlide) {
        const pa = isPreviewSlide(a) ? 1 : 0;
        const pb = isPreviewSlide(b) ? 1 : 0;
        if (pa !== pb) return pa - pb;
      }
      return naturalCollator.compare(
        relative(realProjectRoot, a).split(sep).join('/'),
        relative(realProjectRoot, b).split(sep).join('/'),
      );
    });
  }
  if (presetVideos.length > 1) {
    presetVideos.sort((a, b) => (safeStat(b)?.size || 0) - (safeStat(a)?.size || 0));
  }

  let slideIntervalMs = 30_000;
  const rawTier = Number(
    projectObj?.preset?.imageswitchtimes
    ?? projectObj?.imageswitchtimes
    ?? projectObj?.general?.properties?.imageswitchtimes?.value
    ?? 0,
  );
  if (IMAGE_SWITCH_TIERS_MS[rawTier]) {
    slideIntervalMs = IMAGE_SWITCH_TIERS_MS[rawTier];
  } else if (Number.isFinite(rawTier) && rawTier > 5) {
    slideIntervalMs = Math.min(86_400_000, Math.max(2000, Math.round(rawTier * 1000)));
  }

  return { slides, presetVideos, slideIntervalMs };
}

function probeBestSlideDimensions(slides) {
  if (!Array.isArray(slides) || slides.length === 0) return null;
  const nonPreview = slides.filter((s) => !/^preview\./i.test(basename(s)));
  const candidates = (nonPreview.length > 0 ? nonPreview : slides).slice(0, 16);
  let best = null;
  for (const s of candidates) {
    const dim = probeImageDimensions(s);
    if (dim && dim.width > 0 && dim.height > 0) {
      if (!best || (dim.width * dim.height) > (best.width * best.height)) {
        best = dim;
      }
    }
  }
  return best;
}

export function computeInventoryScopeKey({ steamRoot = undefined, uploadDir = '', customFolders = [] } = {}) {
  const explicitOverride = String(
    steamRoot
    ?? process.env.AGY_PRISM_STEAM_ROOT
    ?? process.env.DSH_WE_STEAM_ROOT
    ?? '',
  ).trim();
  const normFolders = Array.isArray(customFolders)
    ? customFolders.map((f) => resolve(String(f || '')).toLowerCase()).sort().join(';')
    : '';
  return `${explicitOverride || '__auto__'}|${uploadDir ? resolve(uploadDir).toLowerCase() : ''}|${normFolders}`;
}

const MEM_INVENTORY_CACHE_MAX = 4;
const memInventoryCache = new Map(); // cachePath -> { mtimeMs, size, items }
let scannerTmpSeq = 0;

function rememberInventoryCache(cachePath, mtimeMs, size, items) {
  if (!cachePath) return;
  memInventoryCache.delete(cachePath);
  memInventoryCache.set(cachePath, { mtimeMs, size, items });
  while (memInventoryCache.size > MEM_INVENTORY_CACHE_MAX) {
    const oldest = memInventoryCache.keys().next().value;
    memInventoryCache.delete(oldest);
  }
}

async function loadInventoryCacheAsync(cachePath) {
  if (!cachePath) return {};
  const st = await safeLstatAsync(cachePath);
  if (!st || !st.isFile() || st.isSymbolicLink()) return {};
  const mem = memInventoryCache.get(cachePath);
  if (mem && mem.mtimeMs === st.mtimeMs && mem.size === st.size) {
    return mem.items;
  }
  try {
    const raw = await readFileAsync(cachePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed?.version !== INVENTORY_CACHE_VERSION || typeof parsed.items !== 'object') {
      return {};
    }
    const items = parsed.items || {};
    rememberInventoryCache(cachePath, st.mtimeMs, st.size, items);
    return items;
  } catch {
    return {};
  }
}

async function saveInventoryCacheAsync(cachePath, itemsMap, extraPayload = {}) {
  if (!cachePath) return;
  try {
    await mkdirAsync(dirname(cachePath), { recursive: true });
    const sigSource = Object.keys(itemsMap)
      .sort()
      .map((id) => `${id}:${itemsMap[id]?.fp || ''}`)
      .join('|');
    const sha1 = createHash('sha1').update(sigSource).digest('hex');
    scannerTmpSeq += 1;
    const tmp = `${cachePath}.tmp${process.pid}.${Date.now()}.${scannerTmpSeq}`;
    const serialized = JSON.stringify({
      version: INVENTORY_CACHE_VERSION,
      sha1,
      signature: sha1,
      updatedAt: Date.now(),
      ...extraPayload,
      items: itemsMap,
    });
    await writeFileAsync(tmp, serialized, 'utf8');
    let renamed = false;
    const retryDelays = [15, 45];
    for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
      try {
        await renameAsync(tmp, cachePath);
        renamed = true;
        break;
      } catch (err) {
        if (err && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
          if (attempt < retryDelays.length) {
            await new Promise((r) => setTimeout(r, retryDelays[attempt]));
            continue;
          }
          try {
            if (existsSync(cachePath)) await unlinkAsync(cachePath);
            await renameAsync(tmp, cachePath);
            renamed = true;
          } catch { /* ignore */ }
        }
        break;
      }
    }
    if (!renamed) {
      try { await unlinkAsync(tmp); } catch { /* ignore */ }
      return;
    }
    const st = await safeLstatAsync(cachePath);
    if (st && st.isFile()) {
      rememberInventoryCache(cachePath, st.mtimeMs, st.size, itemsMap);
    }
  } catch { /* ignore cache write error */ }
}

/**
 * Load a warm library snapshot directly from `<cacheDir>/inventory-index.json` in `<5ms`
 * without walking Workshop directories on cold boot.
 */
export function loadWarmInventorySnapshot({
  cacheDir = '',
  config = {},
  uploadDir = '',
  steamRoot = undefined,
} = {}) {
  if (!cacheDir) return null;
  const cachePath = join(cacheDir, 'inventory-index.json');
  if (!isFileSafe(cachePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    const cacheVer = Number(parsed?.version);
    if (!Number.isInteger(cacheVer) || cacheVer < 2 || cacheVer > INVENTORY_CACHE_VERSION) return null;
    const expectedScope = computeInventoryScopeKey({
      steamRoot,
      uploadDir,
      customFolders: config?.customFolders || [],
    });
    if (parsed.scopeKey !== expectedScope) return null;
    const snap = parsed.snapshot;
    if (!snap || !Array.isArray(snap.items) || snap.items.length === 0) return null;

    // Verify active wallpaper's primary path still exists on disk (`<0.1ms`)
    const activeId = String(config?.activeWallpaperId || config?.wallpaperId || '').trim();
    if (activeId && activeId !== 'builtin-prism-aurora') {
      const activeRaw = snap.items.find((it) => it && it.id === activeId);
      if (activeRaw?._fs?.primaryAbs && !existsSync(activeRaw._fs.primaryAbs)) {
        return null;
      }
      if (activeRaw?._fs?.sceneContainerAbs && !existsSync(activeRaw._fs.sceneContainerAbs)) {
        return null;
      }
      if (activeRaw?._fs?.projectDir && !existsSync(activeRaw._fs.projectDir)) {
        return null;
      }
    }

    return {
      items: snap.items,
      stats: snap.stats || {},
      discovery: snap.discovery || {},
      wePlaylists: Array.isArray(snap.wePlaylists) ? snap.wePlaylists : [],
      fromWarmCache: true,
      staleVersion: cacheVer !== INVENTORY_CACHE_VERSION,
    };
  } catch {
    return null;
  }
}

let lastEventLoopYieldAt = Date.now();
async function yieldIfEventLoopBusy() {
  const now = Date.now();
  if (now - lastEventLoopYieldAt >= 4) {
    await new Promise((r) => setImmediate(r));
    lastEventLoopYieldAt = Date.now();
  }
}

/** Parse a Wallpaper Engine project directory containing `project.json` into a raw library record. */
async function inspectWeProjectDirAsync({
  id,
  source,
  workshopId = '',
  projectDir,
  config,
  cacheMap,
  nextCacheMap,
  forceRefresh,
}) {
  const realRoot = await safeRealpathAsync(projectDir);
  if (!realRoot) return null;

  const [dirStat, projResolved] = await Promise.all([
    safeStatAsync(realRoot),
    resolveFencedPathWithRealRootAsync(realRoot, 'project.json'),
  ]);
  if (!projResolved || !projResolved.stat.isFile()) return null;

  const projectJsonPath = projResolved.absPath;
  const projStat = projResolved.stat;
  const dirMtime = Math.trunc(dirStat?.mtimeMs || 0);
  const failedLive = Array.isArray(config?.sceneLiveFailures) && config.sceneLiveFailures.includes(id);
  const userOverrides = config?.userProps?.[id];
  const userPropsSig = userOverrides && typeof userOverrides === 'object' && Object.keys(userOverrides).length > 0
    ? JSON.stringify(userOverrides)
    : '';
  const projStamp = `${projectDir}|${Math.trunc(projStat.mtimeMs)}|${projStat.size}|${dirMtime}|${config?.language || 'zh'}|${config?.sceneLive !== false ? '1' : '0'}|${failedLive ? '1' : '0'}|${userPropsSig}`;

  const cachedEntry = cacheMap[id] || null;
  if (cachedEntry && cachedEntry.projStamp === projStamp && cachedEntry.rawItem) {
    const cachedRaw = cachedEntry.rawItem;
    const pAbs = cachedRaw._fs?.primaryAbs;
    const sAbs = cachedRaw._fs?.sceneContainerAbs;
    const [pStat, sStat] = await Promise.all([
      pAbs ? safeStatAsync(pAbs) : Promise.resolve(null),
      sAbs ? safeStatAsync(sAbs) : Promise.resolve(null),
    ]);
    const primaryOk = !pAbs || Boolean(
      pStat && (!cachedEntry.primaryStamp || cachedEntry.primaryStamp === `${Math.trunc(pStat.mtimeMs)}|${pStat.size}`),
    );
    const sceneOk = !sAbs || Boolean(
      sStat && (!cachedEntry.sceneStamp || cachedEntry.sceneStamp === `${Math.trunc(sStat.mtimeMs)}|${sStat.size}`),
    );
    if (primaryOk && sceneOk) {
      return { item: cachedRaw, cacheEntry: cachedEntry };
    }
  }

  let projectObj;
  try {
    const rawText = await readFileAsync(projectJsonPath, 'utf8');
    projectObj = parseLenientJson(rawText);
  } catch {
    return null;
  }
  if (!projectObj || typeof projectObj !== 'object') return null;

  const rawType = String(projectObj.type || '').trim().toLowerCase();
  if (rawType === 'application' || rawType === 'wallpaper_application') {
    return null;
  }

  const rawFile = typeof projectObj.file === 'string' ? projectObj.file.trim() : '';
  const fencedResolved = rawFile ? await resolveFencedPathWithRealRootAsync(realRoot, rawFile) : null;
  const fencedFile = fencedResolved ? fencedResolved.absPath : null;
  // Security: if `project.file` was specified and attempted path traversal (`../`), fail closed!
  if (rawFile && !fencedFile && (rawFile.includes('..') || /^[a-zA-Z]:/.test(rawFile) || rawFile.startsWith('/'))) {
    return null;
  }

  let dirEntriesMap = null;
  const getDirEntriesMap = async () => {
    if (dirEntriesMap !== null) return dirEntriesMap;
    const map = new Map();
    try {
      const ents = await readdirAsync(realRoot, { withFileTypes: true });
      for (const ent of ents) {
        map.set(ent.name.toLowerCase(), ent);
      }
    } catch { /* ignore */ }
    dirEntriesMap = map;
    return dirEntriesMap;
  };

  let previewAbs = null;
  if (typeof projectObj.preview === 'string' && projectObj.preview.trim()) {
    const prevRes = await resolveFencedPathWithRealRootAsync(realRoot, projectObj.preview.trim());
    previewAbs = prevRes ? prevRes.absPath : null;
  }
  if (!previewAbs) {
    previewAbs = await findFallbackPreviewFromEntriesAsync(realRoot, await getDirEntriesMap());
  }

  const { slides, presetVideos, slideIntervalMs } = projectObj?.preset
    ? collectPresetSlides(projectDir, projectObj)
    : { slides: [], presetVideos: [], slideIntervalMs: 30_000 };
  const ext = fencedFile ? extname(fencedFile).toLowerCase() : '';

  let kind = 'scene';
  if (!fencedFile && presetVideos.length > 0 && (!rawType || rawType === 'preset' || rawType === 'video')) {
    kind = 'video';
  } else if (slides.length > 1) {
    kind = 'slideshow';
  } else if (rawType === 'video' || VIDEO_EXTS.has(ext)) {
    kind = 'video';
  } else if (rawType === 'web' || WEB_EXTS.has(ext)) {
    kind = 'web';
  } else if (IMAGE_EXTS.has(ext) || slides.length === 1 || rawType === 'image' || rawType === 'preset') {
    if (slides.length === 1 || IMAGE_EXTS.has(ext)) {
      kind = 'image';
    }
  } else if (rawType === 'scene' || ext === '.pkg' || ext === '.json' || !rawType) {
    kind = 'scene';
  }

  let primaryAbs = fencedFile;
  let primaryStat = fencedResolved ? fencedResolved.stat : null;
  if (kind === 'video' && !primaryAbs && presetVideos.length > 0) {
    primaryAbs = presetVideos[0];
    primaryStat = null;
  }
  if (kind === 'image' && !primaryAbs && slides.length === 1) {
    primaryAbs = slides[0];
    primaryStat = null;
  }
  if (kind === 'image' && !primaryAbs && previewAbs) {
    primaryAbs = previewAbs;
    primaryStat = null;
  }
  if (kind === 'video' && !primaryAbs) return null;
  if (kind === 'web' && !primaryAbs) {
    const fallbackHtml = await resolveFencedPathWithRealRootAsync(realRoot, 'index.html');
    if (!fallbackHtml) return null;
    primaryAbs = fallbackHtml.absPath;
    primaryStat = fallbackHtml.stat;
  }

  let sceneContainerAbs = null;
  let sceneStat = null;
  if (kind === 'scene') {
    // Never expose scene.pkg / scene.json as primaryAbs (prevents feeding non-video files to ffmpeg)
    primaryAbs = null;
    primaryStat = null;
    const entriesMap = await getDirEntriesMap();
    let pkgCand = null;
    if (entriesMap.has('scene.pkg')) {
      const pkgRes = await resolveFencedPathWithRealRootAsync(realRoot, entriesMap.get('scene.pkg').name);
      if (pkgRes) {
        pkgCand = pkgRes.absPath;
        sceneStat = pkgRes.stat;
      }
    }
    if (!pkgCand && fencedFile && fencedFile.toLowerCase().endsWith('.pkg')) {
      pkgCand = fencedFile;
      sceneStat = fencedResolved ? fencedResolved.stat : null;
    }
    sceneContainerAbs = pkgCand || projectDir;
    if (!sceneStat) {
      sceneStat = sceneContainerAbs === projectDir ? dirStat : await safeStatAsync(sceneContainerAbs);
    }
  }

  if (primaryAbs && !primaryStat) {
    primaryStat = await safeStatAsync(primaryAbs);
  }
  const fencedStat = fencedResolved ? fencedResolved.stat : null;

  const fingerprint = sha1Short(
    [
      projectDir,
      projStat.mtimeMs,
      projStat.size,
      primaryStat?.mtimeMs || fencedStat?.mtimeMs || 0,
      primaryStat?.size || fencedStat?.size || 0,
      sceneStat?.mtimeMs || 0,
      sceneStat?.size || 0,
      slides.length,
      presetVideos.length,
    ].join('|'),
    20,
  );

  let probe = cacheMap[id]?.fp === fingerprint ? cacheMap[id].probe : null;
  if (!probe) {
    await yieldIfEventLoopBusy();
    let width = null;
    let height = null;
    let durationSec = null;
    let fps = null;
    let hasSceneVideo = false;
    let hasSceneImage = false;
    let hasSceneAudio = false;
    let fileSize = primaryStat?.size || sceneStat?.size || fencedStat?.size || 0;

    if (kind === 'video' && primaryAbs) {
      const vid = probeVideoMetadata(primaryAbs);
      if (vid) {
        width = vid.width;
        height = vid.height;
        durationSec = vid.durationSec;
        fps = vid.fps;
        fileSize = vid.fileSize || fileSize;
      }
    } else if (kind === 'image' && primaryAbs) {
      const dim = probeImageDimensions(primaryAbs);
      if (dim) {
        width = dim.width;
        height = dim.height;
      }
    } else if (kind === 'slideshow' && slides.length > 0) {
      const dim = probeBestSlideDimensions(slides);
      if (dim) {
        width = dim.width;
        height = dim.height;
      }
      const slideStats = await Promise.all(slides.map((s) => safeStatAsync(s)));
      fileSize = slideStats.reduce((acc, s) => acc + (s?.size || 0), 0);
    } else if (kind === 'scene' && sceneContainerAbs) {
      const sceneInfo = inspectSceneContainer(sceneContainerAbs, { sceneFileName: rawFile });
      hasSceneVideo = Boolean(sceneInfo.hasVideo);
      hasSceneImage = Boolean(sceneInfo.hasImage && sceneInfo.imageSource);
      hasSceneAudio = Boolean(sceneInfo.hasAudio);
      if (sceneInfo.videoSource?.fileSize && !fileSize) {
        fileSize = sceneInfo.videoSource.fileSize;
      }
      if (sceneInfo.videoSource?.durationSec) {
        durationSec = sceneInfo.videoSource.durationSec;
      }
      if (sceneInfo.videoSource?.fps) {
        fps = sceneInfo.videoSource.fps;
      }
      if (sceneInfo.sceneWidth && sceneInfo.sceneHeight) {
        width = sceneInfo.sceneWidth;
        height = sceneInfo.sceneHeight;
      } else if (sceneInfo.videoSource?.width && sceneInfo.videoSource?.height) {
        width = sceneInfo.videoSource.width;
        height = sceneInfo.videoSource.height;
      } else if (hasSceneImage && sceneInfo.imageSource.width > 0 && sceneInfo.imageSource.height > 0) {
        width = sceneInfo.imageSource.width;
        height = sceneInfo.imageSource.height;
      } else if (!sceneInfo.hasSceneJson && sceneInfo.fallbackTexWidth && sceneInfo.fallbackTexHeight) {
        width = sceneInfo.fallbackTexWidth;
        height = sceneInfo.fallbackTexHeight;
      } else if (previewAbs) {
        const dim = probeImageDimensions(previewAbs);
        if (dim) { width = dim.width; height = dim.height; }
      }
    }

    probe = { width, height, durationSec, fps, hasSceneVideo, hasSceneImage, hasSceneAudio, fileSize };
  }

  const rawScheme = projectObj?.general?.properties?.schemecolor?.value ?? projectObj?.schemecolor ?? '';
  const schemeColor = rawScheme
    ? (/^#[0-9a-f]{3,8}$/i.test(String(rawScheme).trim()) ? String(rawScheme).trim() : weColorToHex(String(rawScheme)))
    : '#669DF6';

  const parsedProps = parseWeProjectProperties(projectObj, userOverrides || {}, config?.language || 'zh');

  let sceneMode = null;
  if (kind === 'scene') {
    if (config?.sceneLive !== false && !failedLive) {
      sceneMode = 'live';
    } else if (probe.hasSceneVideo) {
      sceneMode = 'video';
    } else {
      sceneMode = 'preview';
    }
  }

  const looseAudioAbs = kind !== 'video'
    ? await findFirstAudioFromEntriesAsync(realRoot, await getDirEntriesMap())
    : null;
  const resolution = probe.width && probe.height ? `${probe.width}x${probe.height}` : '';

  const rawItem = {
    id,
    title: String(projectObj.title || basename(projectDir) || id).trim().slice(0, 200),
    description: typeof projectObj.description === 'string' ? projectObj.description.slice(0, 600) : '',
    kind,
    source,
    workshopId: String(workshopId || projectObj.workshopid || '').trim(),
    contentRating: normalizeContentRating(projectObj.contentrating),
    tags: normalizeTags(projectObj.tags),
    schemeColor,
    sceneMode,
    properties: parsedProps.list,
    wireProps: parsedProps.wire,
    fileSize: probe.fileSize || 0,
    width: probe.width || null,
    height: probe.height || null,
    resolution,
    durationSec: probe.durationSec || null,
    fps: probe.fps || null,
    slideCount: slides.length,
    slideIntervalMs: kind === 'slideshow' ? slideIntervalMs : 0,
    updatedAt: Math.round(projStat.mtimeMs || Date.now()),
    // Internal filesystem pointers consumed ONLY by media-server.mjs (stripped or kept safe)
    _fs: {
      projectDir: resolve(projectDir),
      primaryAbs: primaryAbs || null,
      previewAbs: previewAbs || (kind === 'image' ? primaryAbs : (slides[0] || null)),
      slidesAbs: slides,
      sceneContainerAbs,
      hasSceneVideo: Boolean(probe.hasSceneVideo),
      hasSceneImage: Boolean(probe.hasSceneImage),
      hasSceneAudio: Boolean(probe.hasSceneAudio),
      looseAudioAbs,
      webEntryRel: kind === 'web' && primaryAbs
        ? relative(resolve(projectDir), primaryAbs).split(sep).join('/')
        : '',
    },
  };
  const cacheEntry = {
    fp: fingerprint,
    projStamp,
    primaryStamp: primaryStat ? `${Math.trunc(primaryStat.mtimeMs)}|${primaryStat.size}` : '',
    sceneStamp: sceneStat ? `${Math.trunc(sceneStat.mtimeMs)}|${sceneStat.size}` : '',
    probe,
    rawItem,
  };
  return { item: rawItem, cacheEntry };
}

/** Inspect a standalone image or video file (from `uploadDir` or `customFolders`). */
async function inspectStandaloneMediaFileAsync({
  id,
  title,
  source,
  absPath,
  addedAt,
  extraTags = [],
  cacheMap,
  nextCacheMap,
  forceRefresh,
}) {
  const ext = extname(absPath).toLowerCase();
  const isImg = IMAGE_EXTS.has(ext);
  const isVid = VIDEO_EXTS.has(ext);
  if (!isImg && !isVid) return null;

  const st = await safeLstatAsync(absPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) return null;
  const kind = isVid ? 'video' : 'image';
  const fp = sha1Short(`${absPath}|${st.mtimeMs}|${st.size}`, 20);

  let probe = cacheMap[id]?.fp === fp ? cacheMap[id].probe : null;
  if (!probe) {
    await yieldIfEventLoopBusy();
    let width = null;
    let height = null;
    let durationSec = null;
    let fps = null;
    if (kind === 'video') {
      const vid = probeVideoMetadata(absPath);
      if (vid) {
        width = vid.width;
        height = vid.height;
        durationSec = vid.durationSec;
        fps = vid.fps;
      }
    } else {
      const dim = probeImageDimensions(absPath);
      if (dim) {
        width = dim.width;
        height = dim.height;
      }
    }
    probe = { width, height, durationSec, fps, fileSize: st.size };
  }
  const cacheEntry = { fp, probe };

  const cleanTitle = String(title || basename(absPath, ext) || id).trim().slice(0, 200);
  const resolution = probe.width && probe.height ? `${probe.width}x${probe.height}` : '';
  const mergedTags = [kind === 'video' ? 'Video' : 'Image'];
  if (Array.isArray(extraTags)) {
    for (const rawTag of extraTags) {
      const tag = String(rawTag || '').trim().slice(0, 64);
      if (tag && !mergedTags.includes(tag)) mergedTags.push(tag);
    }
  }

  return {
    item: {
      id,
      title: cleanTitle,
      description: '',
      kind,
      source,
      workshopId: '',
      contentRating: 'everyone',
      tags: mergedTags,
      schemeColor: '#669DF6',
      sceneMode: null,
      properties: [],
      wireProps: {},
      fileSize: probe.fileSize || st.size,
      width: probe.width || null,
      height: probe.height || null,
      resolution,
      durationSec: probe.durationSec || null,
      fps: probe.fps || null,
      slideCount: 0,
      slideIntervalMs: 0,
      updatedAt: Math.round(addedAt || st.mtimeMs || Date.now()),
      _fs: {
        projectDir: dirname(resolve(absPath)),
        primaryAbs: resolve(absPath),
        previewAbs: kind === 'image' ? resolve(absPath) : null,
        slidesAbs: [],
        sceneContainerAbs: null,
        hasSceneVideo: false,
        hasSceneAudio: false,
        looseAudioAbs: null,
        webEntryRel: '',
      },
    },
    cacheEntry,
  };
}

/** Built-in procedural Prism Aurora wallpaper item so empty libraries always render cleanly. */
export function createBuiltinAuroraItem() {
  return {
    id: 'builtin-prism-aurora',
    title: 'Prism Aurora · 棱镜极光',
    description: 'Obsidian Prism procedural ambient aurora stage (zero external assets required).',
    kind: 'scene',
    source: 'default',
    workshopId: '',
    contentRating: 'everyone',
    tags: ['Prism', 'Ambient', 'Aurora'],
    schemeColor: '#669DF6',
    sceneMode: 'live',
    properties: [],
    wireProps: {},
    fileSize: 0,
    width: 3840,
    height: 2160,
    resolution: '3840x2160',
    durationSec: null,
    fps: 30,
    slideCount: 0,
    slideIntervalMs: 0,
    updatedAt: 0,
    _fs: {
      isBuiltinAurora: true,
      projectDir: null,
      primaryAbs: null,
      previewAbs: null,
      slidesAbs: [],
      sceneContainerAbs: null,
      hasSceneVideo: false,
      hasSceneAudio: false,
      looseAudioAbs: null,
      webEntryRel: '',
    },
  };
}

async function processTasksInChunks(tasks, concurrency = SCAN_CHUNK_SIZE) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  const orderedResults = new Array(tasks.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), tasks.length);
  const runWorker = async () => {
    while (nextIdx < tasks.length) {
      const idx = nextIdx++;
      const taskFn = tasks[idx];
      try {
        orderedResults[idx] = await taskFn();
      } catch {
        orderedResults[idx] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return orderedResults;
}

/**
 * Scan all configured wallpaper sources (`workshop`, `default`, `upload`, `local`)
 * and return `{ items, stats, discovery, wePlaylists }`.
 */
export async function scanWallpaperLibrary({
  config = {},
  uploadDir = '',
  cacheDir = '',
  uploadMetaItems = [],
  steamRoot = undefined,
  includeDefaultPictures = true,
  refresh = false,
} = {}) {
  const startedAt = Date.now();
  const cachePath = cacheDir ? join(cacheDir, 'inventory-index.json') : '';
  const [discovery, cacheMap] = await Promise.all([
    discoverSteamWeEnvironment({ steamRoot, cacheDir, refresh }),
    loadInventoryCacheAsync(cachePath),
  ]);
  const nextCacheMap = {};

  const tasks = [];
  const seenIds = new Set();

  // 1. Uploads (`uploadMetaItems` + extracted WE project dirs inside `uploadDir`)
  const trackedUploadPaths = new Set();
  if (Array.isArray(uploadMetaItems)) {
    for (const meta of uploadMetaItems) {
      if (!meta || !meta.id || !meta.absPath) continue;
      if (seenIds.has(meta.id)) continue;
      seenIds.add(meta.id);
      trackedUploadPaths.add(resolve(meta.absPath).toLowerCase());
      tasks.push(() => inspectStandaloneMediaFileAsync({
        id: meta.id,
        title: meta.title || meta.originalName || basename(meta.absPath),
        source: 'upload',
        absPath: meta.absPath,
        addedAt: meta.createdAt,
        cacheMap,
        nextCacheMap,
        forceRefresh: refresh,
      }));
    }
  }

  if (uploadDir) {
    try {
      const upEnts = await readdirAsync(uploadDir, { withFileTypes: true });
      for (const ent of upEnts) {
        const name = ent.name;
        if (name.startsWith('.') || name.includes('.tmp') || ent.isSymbolicLink()) continue;
        const full = join(uploadDir, name);
        if (ent.isDirectory()) {
          const pjLst = await safeLstatAsync(join(full, 'project.json'));
          if (pjLst && pjLst.isFile() && !pjLst.isSymbolicLink()) {
            const id = `up-dir-${sha1Short(name, 10)}`;
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            tasks.push(() => inspectWeProjectDirAsync({
              id,
              source: 'upload',
              projectDir: full,
              config,
              cacheMap,
              nextCacheMap,
              forceRefresh: refresh,
            }));
          }
        } else if (ent.isFile() && !trackedUploadPaths.has(resolve(full).toLowerCase())) {
          const ext = extname(name).toLowerCase();
          if (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext)) {
            const id = `up-${sha1Short(name, 12)}`;
            if (seenIds.has(id)) continue;
            seenIds.add(id);
            tasks.push(() => inspectStandaloneMediaFileAsync({
              id,
              title: basename(name, ext),
              source: 'upload',
              absPath: full,
              cacheMap,
              nextCacheMap,
              forceRefresh: refresh,
            }));
          }
        }
      }
    } catch { /* ignore */ }
  }

  // 2. Steam Workshop `431960`
  // Note: Do NOT pre-claim `seenIds` before verifying `project.json` inside the async worker pool,
  // because an empty remnant folder in one Steam library (e.g. `D:\Steam\...\<id>`) must never
  // shadow a valid project folder in another Steam library (e.g. `E:\SteamLibrary\...\<id>`).
  const seenProjectDirs = new Set();
  const trackProjectDir = (dir) => {
    const key = process.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir);
    if (seenProjectDirs.has(key)) return false;
    seenProjectDirs.add(key);
    return true;
  };

  for (const wsRoot of discovery.workshopDirs) {
    let subEnts = [];
    try { subEnts = await readdirAsync(wsRoot, { withFileTypes: true }); } catch { continue; }
    for (const ent of subEnts) {
      const sub = ent.name;
      if (discovery.hiddenWorkshopIds.has(sub)) continue;
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const projDir = join(wsRoot, sub);
      if (!trackProjectDir(projDir)) continue;
      const id = `ws-${sub}`;
      tasks.push(() => inspectWeProjectDirAsync({
        id,
        source: 'workshop',
        workshopId: sub,
        projectDir: projDir,
        config,
        cacheMap,
        nextCacheMap,
        forceRefresh: refresh,
      }));
    }
  }

  // 3. Wallpaper Engine `myprojects` & `defaultprojects`
  for (const myRoot of discovery.myProjectsDirs) {
    let subEnts = [];
    try { subEnts = await readdirAsync(myRoot, { withFileTypes: true }); } catch { continue; }
    for (const ent of subEnts) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const sub = ent.name;
      const projDir = join(myRoot, sub);
      if (!trackProjectDir(projDir)) continue;
      const id = `my-${sub.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}-${sha1Short(projDir, 6)}`;
      tasks.push(() => inspectWeProjectDirAsync({
        id,
        source: 'default',
        projectDir: projDir,
        config,
        cacheMap,
        nextCacheMap,
        forceRefresh: refresh,
      }));
    }
  }

  for (const defRoot of discovery.defaultProjectsDirs) {
    let subEnts = [];
    try { subEnts = await readdirAsync(defRoot, { withFileTypes: true }); } catch { continue; }
    for (const ent of subEnts) {
      if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
      const sub = ent.name;
      const projDir = join(defRoot, sub);
      if (!trackProjectDir(projDir)) continue;
      const id = `def-${sub.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`;
      tasks.push(() => inspectWeProjectDirAsync({
        id,
        source: 'default',
        projectDir: projDir,
        config,
        cacheMap,
        nextCacheMap,
        forceRefresh: refresh,
      }));
    }
  }

  // 4. Local Custom Folders (+ optional `%USERPROFILE%/Pictures/agy-wallpapers`)
  const localFolders = [];
  const seenFolders = new Set();
  const addLocalFolder = async (dir) => {
    if (!dir) return;
    const st = await safeStatAsync(dir);
    if (!st || !st.isDirectory()) return;
    const abs = resolve(dir);
    const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
    if (seenFolders.has(key)) return;
    seenFolders.add(key);
    localFolders.push(abs);
  };

  if (includeDefaultPictures && !steamRoot && !process.env.AGY_PRISM_STEAM_ROOT) {
    await addLocalFolder(join(homedir(), 'Pictures', 'agy-wallpapers'));
  }
  if (Array.isArray(config.customFolders)) {
    for (const f of config.customFolders) await addLocalFolder(f);
  }

  const visitedLocalDirs = new Set();
  const canonicalLocalDirKeyAsync = async (p) => {
    const rp = await safeRealpathAsync(p);
    return (rp || resolve(p)).toLowerCase();
  };
  const seedExcludedLocalDirAsync = async (rawDir) => {
    if (!rawDir) return;
    const resolved = resolve(rawDir);
    visitedLocalDirs.add(resolved.toLowerCase());
    const rp = await safeRealpathAsync(resolved);
    if (rp) {
      visitedLocalDirs.add(rp.toLowerCase());
    } else {
      const parentReal = await safeRealpathAsync(dirname(resolved));
      if (parentReal) {
        visitedLocalDirs.add(join(parentReal, basename(resolved)).toLowerCase());
      }
    }
  };
  if (cacheDir) {
    await seedExcludedLocalDirAsync(cacheDir);
    await seedExcludedLocalDirAsync(join(cacheDir, 'thumbs'));
  }
  if (uploadDir) {
    await seedExcludedLocalDirAsync(uploadDir);
  }

  let localItemsCount = 0;
  let localStatOps = 0;
  const seenLocalTitles = new Set();

  const scanLocalDirAsync = async (dirPath, depth, rootDir) => {
    if (depth > MAX_LOCAL_SCAN_DEPTH) return;
    if (localItemsCount >= MAX_LOCAL_ITEMS || localStatOps >= MAX_LOCAL_STAT_OPS) return;

    const dirKey = await canonicalLocalDirKeyAsync(dirPath);
    if (visitedLocalDirs.has(dirKey)) return;
    visitedLocalDirs.add(dirKey);

    let dirents = [];
    try {
      dirents = await readdirAsync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }

    // Preserve Wallpaper Engine project directories (`project.json`) as atomic items
    localStatOps++;
    const hasProjJson = dirents.some((e) => !e.isSymbolicLink() && e.isFile() && e.name.toLowerCase() === 'project.json');
    if (hasProjJson) {
      const id = `loc-${sha1Short(dirPath, 12)}`;
      if (!seenIds.has(id)) {
        seenIds.add(id);
        localItemsCount++;
        tasks.push(() => inspectWeProjectDirAsync({
          id,
          source: 'local',
          projectDir: dirPath,
          config,
          cacheMap,
          nextCacheMap,
          forceRefresh: refresh,
        }));
      }
      return;
    }

    dirents.sort((a, b) => naturalCollator.compare(a.name, b.name));

    const relFromRoot = depth > 0 ? relative(rootDir, dirPath) : '';
    const subFolderTags = relFromRoot && !relFromRoot.startsWith('..')
      ? relFromRoot.split(/[\\/]+/).filter(Boolean)
      : [];
    const parentFolderName = depth > 0 ? basename(dirPath) : '';
    const childDirs = [];

    for (const ent of dirents) {
      if (localItemsCount >= MAX_LOCAL_ITEMS || localStatOps >= MAX_LOCAL_STAT_OPS) break;
      const name = ent.name;
      if (!name || name.startsWith('.') || ent.isSymbolicLink()) continue;

      const full = join(dirPath, name);
      localStatOps++;

      if (ent.isDirectory()) {
        if (depth < MAX_LOCAL_SCAN_DEPTH && !SKIP_LOCAL_DIRS.has(name.toLowerCase())) {
          childDirs.push(full);
        }
      } else if (ent.isFile()) {
        const ext = extname(name).toLowerCase();
        if (IMAGE_EXTS.has(ext) || VIDEO_EXTS.has(ext)) {
          const id = `loc-${sha1Short(full, 12)}`;
          if (seenIds.has(id)) continue;
          seenIds.add(id);
          localItemsCount++;

          const rawStem = basename(name, ext);
          const stemKey = rawStem.trim().toLowerCase();
          let itemTitle = rawStem;
          if (
            depth > 0 &&
            parentFolderName &&
            (GENERIC_LOCAL_STEM_RE.test(rawStem.trim()) || seenLocalTitles.has(stemKey))
          ) {
            itemTitle = `${parentFolderName} · ${rawStem}`;
          }
          seenLocalTitles.add(itemTitle.trim().toLowerCase());
          seenLocalTitles.add(stemKey);

          tasks.push(() => inspectStandaloneMediaFileAsync({
            id,
            title: itemTitle,
            source: 'local',
            absPath: full,
            extraTags: subFolderTags,
            cacheMap,
            nextCacheMap,
            forceRefresh: refresh,
          }));
        }
      }
    }

    for (const childDir of childDirs) {
      if (localItemsCount >= MAX_LOCAL_ITEMS || localStatOps >= MAX_LOCAL_STAT_OPS) break;
      await scanLocalDirAsync(childDir, depth + 1, rootDir);
    }
  };

  for (const folder of localFolders) {
    await scanLocalDirAsync(folder, 0, folder);
  }

  const rawTaskResults = await processTasksInChunks(tasks);
  const scannedItems = [];
  const resolvedIds = new Set();
  for (let i = 0; i < rawTaskResults.length; i += 1) {
    const res = rawTaskResults[i];
    if (!res || !res.item || !res.item.id) continue;
    if (resolvedIds.has(res.item.id)) continue;
    resolvedIds.add(res.item.id);
    scannedItems.push(res.item);
    if (res.cacheEntry) nextCacheMap[res.item.id] = res.cacheEntry;
  }

  // Sort: Uploads newest first -> Workshop newest first -> Local -> Default -> Builtin Aurora
  const sourceRank = { upload: 0, workshop: 1, local: 2, default: 3 };
  scannedItems.sort((a, b) => {
    const ra = sourceRank[a.source] ?? 9;
    const rb = sourceRank[b.source] ?? 9;
    if (ra !== rb) return ra - rb;
    if ((b.updatedAt || 0) !== (a.updatedAt || 0)) return (b.updatedAt || 0) - (a.updatedAt || 0);
    return naturalCollator.compare(a.title, b.title);
  });

  if (!resolvedIds.has('builtin-prism-aurora')) {
    scannedItems.push(createBuiltinAuroraItem());
  }

  const byKind = { image: 0, video: 0, slideshow: 0, web: 0, scene: 0 };
  const bySource = { workshop: 0, default: 0, upload: 0, local: 0 };
  for (const item of scannedItems) {
    if (item.kind in byKind) byKind[item.kind] += 1;
    if (item.source in bySource) bySource[item.source] += 1;
  }

  const wePlaylists = discovery.weInstallDir ? readWePlaylists(discovery.weInstallDir) : [];
  const discoverySummary = {
    steamFound: discovery.steamRoots.length > 0,
    weInstalled: Boolean(discovery.weInstallDir),
    weInstallDir: discovery.weInstallDir || '',
    weInstallDirs: Array.isArray(discovery.weInstallDirs) ? discovery.weInstallDirs : [],
    steamRootsCount: discovery.steamRoots.length,
    workshopDirsCount: discovery.workshopDirs.length,
    hiddenWorkshopCount: discovery.hiddenWorkshopIds.size,
  };
  const statsSummary = {
    total: scannedItems.length,
    byKind,
    bySource,
    scanDurationMs: Date.now() - startedAt,
    scannedAt: Date.now(),
    steamFound: discovery.steamRoots.length > 0,
    weInstalled: Boolean(discovery.weInstallDir),
    weInstallDir: discovery.weInstallDir || '',
  };

  if (cachePath) {
    await saveInventoryCacheAsync(cachePath, nextCacheMap, {
      scopeKey: computeInventoryScopeKey({
        steamRoot,
        uploadDir,
        customFolders: config.customFolders || [],
      }),
      snapshot: {
        items: scannedItems,
        stats: statsSummary,
        discovery: discoverySummary,
        wePlaylists,
      },
    });
  }

  return {
    items: scannedItems,
    wePlaylists,
    discovery: discoverySummary,
    stats: statsSummary,
  };
}

/**
 * Optional Windows Desktop Wallpaper Engine CLI Synchronizer (`wallpaper64.exe` / `wallpaper32.exe`).
 * Non-blocking detached spawn with `cleanHostEnv` so Electron env vars never leak.
 */
export function syncDesktopWallpaper(weInstallDir, command, projectJsonPath = '') {
  if (process.platform !== 'win32' || !weInstallDir) return false;
  const bin64 = join(weInstallDir, 'wallpaper64.exe');
  const bin32 = join(weInstallDir, 'wallpaper32.exe');
  const exe = isFileSafe(bin64) ? bin64 : isFileSafe(bin32) ? bin32 : '';
  if (!exe) return false;

  const args = ['-control', command];
  if (command === 'openWallpaper' && projectJsonPath && isFileSafe(projectJsonPath)) {
    args.push('-file', resolve(projectJsonPath));
  }
  try {
    const child = spawn(exe, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: cleanHostEnv(),
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
