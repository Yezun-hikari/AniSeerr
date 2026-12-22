/**
 * Helpers around AniWorld-Downloader output on disk and the download ids AniSeerr stores.
 *
 * Naming (docs/research/aniworld-downloader.md §5, aniworld@94c35e2:models/common/naming.py):
 *   default template `{title} ({year}) [imdbid-{imdbid}]/Season {season}/{title} S{season}E{episode}.mkv`
 *   - season zero-padded to 2, episode to 3 (2-digit legacy files are also possible)
 *   - `{year}` is the site's release_year string, e.g. "2023" or "2012-2018"
 *   - empty IMDb id → `[imdbid-]` removed; AniWorld films live in `Season 00`
 *   - movie sites (`template_path`, is_series=false): `{title} ({year})/{title} ({year}).mkv`
 *     (ANIWORLD_MOVIE_FOLDER=0 → file directly in the root)
 *   - ANIWORLD_LANG_SEPARATION=1 adds a `german-dub|…` folder below the root (web/paths.py)
 *   - the episode number in the file name is the site's `episode_number` (title marker),
 *     which can differ from the URL index; ffmpeg writes `comment=aniworld_episode_url=<url>`
 *     into the file (models/common/common.py:L1316), which we use as a tie-breaker.
 */
import fs from 'node:fs';
import path from 'node:path';
import { LANGUAGES, type Language } from '../../domain/types.ts';
import { normalizeTitle } from '../../matching/titles.ts';

// ------------------------------------------------------------------ download ids

export interface ParsedDownloadId {
  queueId: number;
  episodeUrl: string;
}

const PREFIX = 'aniworld:';

/** `aniworld:<queueId>:<episodeUrl>` – self-contained so polling survives restarts. */
export function makeDownloadId(queueId: number, episodeUrl: string): string {
  return `${PREFIX}${queueId}:${episodeUrl}`;
}

export function parseDownloadId(id: string): ParsedDownloadId | null {
  if (!id.startsWith(PREFIX)) return null;
  const rest = id.slice(PREFIX.length);
  const sep = rest.indexOf(':');
  if (sep <= 0) return null;
  const queueId = Number(rest.slice(0, sep));
  const episodeUrl = rest.slice(sep + 1);
  if (!Number.isInteger(queueId) || queueId <= 0 || !episodeUrl) return null;
  return { queueId, episodeUrl };
}

// ------------------------------------------------------------------ urls

/**
 * Comparable form of a site URL: lowercase host (www. dropped), no trailing slash, no default port.
 * The downloader normalizes URLs (e.g. legacy s.to → serienstream) before storing errors, so we also
 * compare by path only (`sameEpisodeUrl`).
 */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url.trim());
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const p = u.pathname.replace(/\/+$/, '');
    return `${host}${p}${u.search}${u.hash}`;
  } catch {
    return url.trim().replace(/\/+$/, '').toLowerCase();
  }
}

function urlPath(url: string): string {
  try {
    const u = new URL(url.trim());
    return `${u.pathname.replace(/\/+$/, '')}${u.search}${u.hash}`.toLowerCase();
  } catch {
    return url.trim().replace(/\/+$/, '').toLowerCase();
  }
}

export function sameEpisodeUrl(a: string, b: string): boolean {
  if (!a || !b) return false;
  return normalizeUrl(a) === normalizeUrl(b) || urlPath(a) === urlPath(b);
}

/** Season/episode index from a site URL (`/staffel-2/episode-5`, `/filme/film-1`, moflix `/season/2/episodes/5`). */
export function siteNumbersFromUrl(url: string): { season: number | null; episode: number | null } {
  const p = urlPath(url);
  let m = /\/staffel-(\d+)\/episode-(\d+)$/.exec(p);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /\/filme\/film-(\d+)$/.exec(p);
  if (m) return { season: 0, episode: Number(m[1]) };
  m = /\/season\/(\d+)\/episodes?\/(\d+)$/.exec(p);
  if (m) return { season: Number(m[1]), episode: Number(m[2]) };
  m = /\/episode-(\d+)$/.exec(p);
  if (m) return { season: null, episode: Number(m[1]) };
  return { season: null, episode: null };
}

// ------------------------------------------------------------------ imdb

/** IMDb id from a `[imdbid-tt…]` folder or file name anywhere in the path (nearest first). */
export function imdbIdForFile(filePath: string): string | null {
  const parts = filePath.split(/[/\\]+/).reverse();
  for (const part of parts) {
    const m = /\[imdbid-(tt\d+)\]/i.exec(part);
    if (m) return m[1]!.toLowerCase();
  }
  return null;
}

// ------------------------------------------------------------------ file discovery

const VIDEO_EXT = new Set(['.mkv', '.mp4', '.avi', '.webm', '.m4v', '.ts', '.mov']);

/** Folder/file name → title part only (drops `[imdbid-…]`, `(2023)`, `(2012-2018)`, extension, SxxEyy). */
export function titleFromName(name: string): string {
  let s = name.replace(/\.[a-z0-9]{2,4}$/i, '');
  s = s.replace(/\[imdbid-[^\]]*\]/gi, ' ');
  s = s.replace(/\bS\d{1,3}E\d{1,4}\b.*$/i, ' ');
  s = s.replace(/\(\s*\d{4}(?:\s*-\s*\d{4})?\s*\)/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

export interface FileEntry {
  path: string;
  /** Directory names between the root and the file. */
  dirs: string[];
  name: string;
  mtimeMs: number;
}

export interface WalkOptions {
  maxDepth?: number;
  maxEntries?: number;
}

/** Bounded walk collecting video files (no symlink following). Missing roots are skipped. */
export function listVideoFiles(roots: readonly string[], opts: WalkOptions = {}): FileEntry[] {
  const maxDepth = opts.maxDepth ?? 5;
  const maxEntries = opts.maxEntries ?? 50_000;
  const out: FileEntry[] = [];
  let seen = 0;
  const seenRoots = new Set<string>();
  const walk = (dir: string, dirs: string[]) => {
    if (seen > maxEntries) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (++seen > maxEntries) return;
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (dirs.length < maxDepth) walk(full, [...dirs, e.name]);
      } else if (e.isFile() && VIDEO_EXT.has(path.extname(e.name).toLowerCase())) {
        try {
          const st = fs.statSync(full);
          out.push({ path: full, dirs, name: e.name, mtimeMs: st.mtimeMs });
        } catch {
          /* vanished */
        }
      }
    }
  };
  for (const root of roots) {
    const r = path.resolve(root);
    if (seenRoots.has(r)) continue;
    seenRoots.add(r);
    walk(r, []);
  }
  return out;
}

const TAG = 'aniworld_episode_url=';

/** Reads the `aniworld_episode_url=` comment tag from the head/tail of a file (best effort, no ffprobe). */
export function embeddedEpisodeUrl(filePath: string, chunk = 2 * 1024 * 1024): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const size = fs.fstatSync(fd).size;
    const ranges: [number, number][] = size <= chunk * 2 ? [[0, size]] : [[0, chunk], [size - chunk, chunk]];
    for (const [pos, len] of ranges) {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, pos);
      const idx = buf.indexOf(TAG, 0, 'latin1');
      if (idx >= 0) {
        const tail = buf.subarray(idx + TAG.length, idx + TAG.length + 1024).toString('latin1');
        const m = /^https?:\/\/[\x21-\x7e]+/.exec(tail);
        if (m) return m[0];
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

export interface FileQuery {
  /** Series title as the downloader names the folder (site title, e.g. the queue item title). */
  title: string;
  /** null = movie-site movie (no SxxEyy). AniWorld films use season 0. */
  season: number | null;
  /** Acceptable episode numbers (URL index, API episode_number …). */
  episodes: number[];
  episodeUrl?: string;
  /** Files in another language's ANIWORLD_LANG_SEPARATION folder are ignored. */
  language?: Language;
}

const languageDir = (l: Language) => l.toLowerCase().replace(' ', '-');

const SE_RE = /S(\d{1,3})E(\d{1,4})/i;

/** The downloader's `clean_title`: drops `<>:"/\\|?*` without replacement (models/common/common.py:L53-L61). */
export function cleanTitle(title: string): string {
  return title.replace(/[<>:"/\\|?*]/g, '').trim();
}

function hasTitle(entry: FileEntry, wanted: readonly string[]): boolean {
  if (!wanted.length) return false;
  const ok = (name: string) => wanted.includes(normalizeTitle(titleFromName(name)));
  return entry.dirs.some(ok) || ok(entry.name);
}

/**
 * Finds the downloaded file for one episode/movie. Rules:
 * - some ancestor folder (or the file name) must match the title after normalization;
 * - episodes: `S{ss}E{e}` in the file name with the wanted season and one of the wanted numbers,
 *   or the embedded source URL tag equals the episode URL;
 * - movies: no SxxEyy in the name;
 * - with `language`: not inside the `german-dub|…` folder of another language;
 * - several hits → embedded-URL match first, then newest mtime.
 */
export function findDownloadedFile(files: readonly FileEntry[], q: FileQuery): string | null {
  const wanted = [...new Set([normalizeTitle(titleFromName(cleanTitle(q.title))), normalizeTitle(titleFromName(q.title))])].filter(Boolean);
  const otherDirs = q.language ? LANGUAGES.filter((l) => l !== q.language).map(languageDir) : [];
  const titled = files.filter((f) => hasTitle(f, wanted) && !f.dirs.some((d) => otherDirs.includes(d.toLowerCase())));
  let hits: FileEntry[];
  if (q.season === null) {
    hits = titled.filter((f) => !SE_RE.test(f.name));
  } else {
    hits = titled.filter((f) => {
      const m = SE_RE.exec(f.name);
      return !!m && Number(m[1]) === q.season && q.episodes.includes(Number(m[2]));
    });
  }
  if (q.episodeUrl) {
    const pool = q.season === null ? hits : titled.filter((f) => SE_RE.test(f.name));
    const exact = pool.filter((f) => {
      const tag = embeddedEpisodeUrl(f.path);
      return tag !== null && sameEpisodeUrl(tag, q.episodeUrl!);
    });
    if (exact.length) return newest(exact).path;
    // A tagged file that belongs to a different episode must not be picked by number alone.
    hits = hits.filter((f) => {
      const tag = embeddedEpisodeUrl(f.path);
      return tag === null || sameEpisodeUrl(tag, q.episodeUrl!);
    });
  }
  return hits.length ? newest(hits).path : null;
}

function newest(list: FileEntry[]): FileEntry {
  return list.reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
}

/**
 * Maps a downloader-side directory (custom path) to the path AniSeerr sees.
 * If it lies below the downloader's own download root (default `/app/Downloads` in the Docker
 * image, research §7), it is re-rooted onto `localRoot` (settings.aniworldDownloadPath);
 * otherwise we assume it is mounted at the same path inside AniSeerr.
 */
export function mapDownloaderPath(remotePath: string, downloaderRoot: string, localRoot: string): string {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');
  const r = norm(remotePath);
  const root = norm(downloaderRoot);
  if (root && (r === root || r.startsWith(root + '/'))) return path.join(localRoot, r.slice(root.length));
  return remotePath;
}
