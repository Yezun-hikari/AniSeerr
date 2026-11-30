/**
 * Tolerant parsers for Xtream `player_api.php` responses.
 *
 * There is no spec; panels differ (docs/research/xtream-anime-mappings-tmdb.md §A):
 * - numbers and booleans come quoted or unquoted, `""` means "missing" (§A.7)
 * - TMDB id as `tmdb` or `tmdb_id`; `''`, `0`, `'0'` = missing (§A.3, §A.5)
 * - `info` may be an object or a one-element list (§A.4)
 * - `episodes` is a dict keyed by season OR a JSON array indexed by season (§A.5)
 * - episode `id` is a string in some panels (§A.5)
 * - `container_extension` may be missing → `mp4` (§A.4)
 *
 * Parsers never throw on odd fields; entries without a usable id are dropped.
 */
import { yearFromTitle } from '../../matching/titles.ts';

type Obj = Record<string, unknown>;

export function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Integer from number or numeric string; '' / null / garbage → null. */
export function toInt(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? Math.trunc(v) : null;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!/^-?\d+(?:\.\d+)?$/.test(s)) return null;
    return Math.trunc(Number(s));
  }
  return null;
}

/** 1 / '1' / true / 'true' / 'yes' → true. */
export function toBool(v: unknown): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
  return false;
}

export function toStr(v: unknown): string | null {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

/** Positive id from the first present key; '', 0, '0' and non-numbers count as missing. */
export function positiveId(obj: Obj, keys: readonly string[]): number | null {
  for (const k of keys) {
    const n = toInt(obj[k]);
    if (n !== null && n > 0) return n;
  }
  return null;
}

const YEAR_KEYS = ['year', 'releaseDate', 'release_date', 'releasedate', 'releaseYear', 'release_year'] as const;

/** Year from explicit fields (`2021`, `"2021"`, `"2021-05-01"`), else from the title ("Film (2021)"). */
export function yearOf(obj: Obj, name: string | null): number | null {
  for (const k of YEAR_KEYS) {
    const v = obj[k];
    const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v : '';
    const m = /(?:^|\D)((?:19|20)\d{2})(?:\D|$)/.exec(s);
    if (m) return Number(m[1]);
  }
  return name ? yearFromTitle(name) : null;
}

function ext(v: unknown): string {
  const s = toStr(v)?.trim().replace(/^\./, '').toLowerCase();
  return s && /^[a-z0-9]{1,8}$/.test(s) ? s : 'mp4';
}

function categoryOf(v: unknown): string | null {
  const s = toStr(v)?.trim();
  return s ? s : null;
}

/** `info` as object or one-element list (DISP `_coerce_provider_info`). */
export function coerceInfo(v: unknown): Obj {
  if (isObj(v)) return v;
  if (Array.isArray(v) && isObj(v[0])) return v[0];
  return {};
}

// ---------------------------------------------------------------- auth

export interface XtreamUserInfo {
  auth: boolean;
  status: string | null;
  /** Unix seconds; null = unlimited/unknown. */
  expDate: number | null;
  maxConnections: number | null;
  activeCons: number | null;
  isTrial: boolean;
}

/** Returns null when the response has no `user_info` (= failed auth, DISP Z. 138–141). */
export function parseAuth(raw: unknown): XtreamUserInfo | null {
  if (!isObj(raw) || !isObj(raw.user_info)) return null;
  const u = raw.user_info;
  const exp = toInt(u.exp_date);
  return {
    auth: toBool(u.auth),
    status: toStr(u.status),
    expDate: exp && exp > 0 ? exp : null,
    maxConnections: toInt(u.max_connections),
    activeCons: toInt(u.active_cons),
    isTrial: toBool(u.is_trial),
  };
}

// ---------------------------------------------------------------- categories

export interface XtreamCategory {
  categoryId: string;
  name: string;
}

export function parseCategories(raw: unknown): XtreamCategory[] {
  if (!Array.isArray(raw)) return [];
  const out: XtreamCategory[] = [];
  for (const c of raw) {
    if (!isObj(c)) continue;
    const id = categoryOf(c.category_id);
    if (!id) continue;
    out.push({ categoryId: id, name: toStr(c.category_name) ?? id });
  }
  return out;
}

// ---------------------------------------------------------------- VOD

export interface XtreamVodStream {
  streamId: number;
  name: string;
  categoryId: string | null;
  containerExtension: string;
  tmdbId: number | null;
  year: number | null;
}

/** Order for movies per DISP `tasks.py` Z. 552–559: tmdb_id, then tmdb. */
const MOVIE_TMDB_KEYS = ['tmdb_id', 'tmdb'] as const;
/** Order for series per DISP `tasks.py` Z. 930–935: tmdb, then tmdb_id. */
const SERIES_TMDB_KEYS = ['tmdb', 'tmdb_id'] as const;

export function parseVodStreams(raw: unknown): XtreamVodStream[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? Object.values(raw) : [];
  const out: XtreamVodStream[] = [];
  for (const s of list) {
    if (!isObj(s)) continue;
    const streamId = positiveId(s, ['stream_id']);
    if (streamId === null) continue;
    const name = (toStr(s.name) ?? '').trim();
    out.push({
      streamId,
      name,
      categoryId: categoryOf(s.category_id),
      containerExtension: ext(s.container_extension),
      tmdbId: positiveId(s, MOVIE_TMDB_KEYS),
      year: yearOf(s, name),
    });
  }
  return out;
}

export interface XtreamVodInfo {
  tmdbId: number | null;
  name: string | null;
  originalName: string | null;
  year: number | null;
  streamId: number | null;
  categoryId: string | null;
  containerExtension: string;
}

export function parseVodInfo(raw: unknown): XtreamVodInfo {
  const r = isObj(raw) ? raw : {};
  const info = coerceInfo(r.info);
  const md = coerceInfo(r.movie_data);
  const name = toStr(info.name) ?? toStr(md.name);
  return {
    tmdbId: positiveId(info, MOVIE_TMDB_KEYS) ?? positiveId(md, MOVIE_TMDB_KEYS),
    name,
    originalName: toStr(info.o_name),
    year: yearOf(info, name),
    streamId: positiveId(md, ['stream_id']),
    categoryId: categoryOf(md.category_id),
    // movie_data.container_extension is authoritative (DISP views.py Z. 1804)
    containerExtension: ext(md.container_extension ?? info.container_extension),
  };
}

// ---------------------------------------------------------------- series

export interface XtreamSeries {
  seriesId: number;
  name: string;
  categoryId: string | null;
  tmdbId: number | null;
  year: number | null;
}

export function parseSeriesList(raw: unknown): XtreamSeries[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? Object.values(raw) : [];
  const out: XtreamSeries[] = [];
  for (const s of list) {
    if (!isObj(s)) continue;
    const seriesId = positiveId(s, ['series_id']);
    if (seriesId === null) continue;
    const name = (toStr(s.name) ?? '').trim();
    out.push({
      seriesId,
      name,
      categoryId: categoryOf(s.category_id),
      tmdbId: positiveId(s, SERIES_TMDB_KEYS),
      year: yearOf(s, name),
    });
  }
  return out;
}

export interface XtreamEpisode {
  /** Episode stream id (string in some panels) – used for the download URL. */
  id: string;
  season: number;
  episodeNum: number;
  title: string;
  containerExtension: string;
  tmdbId: number | null;
}

export interface XtreamSeriesInfo {
  tmdbId: number | null;
  name: string | null;
  year: number | null;
  categoryId: string | null;
  episodes: XtreamEpisode[];
}

function parseEpisode(e: unknown, seasonKey: number | null): XtreamEpisode | null {
  if (!isObj(e)) return null;
  const id = toStr(e.id)?.trim();
  if (!id || id === '0') return null;
  // Dict key / array index is the season (DISP tasks.py Z. 1582–1606); field only as fallback.
  const season = seasonKey ?? toInt(e.season);
  const episodeNum = toInt(e.episode_num);
  if (season === null || episodeNum === null) return null;
  const info = coerceInfo(e.info);
  return {
    id,
    season,
    episodeNum,
    title: toStr(e.title) ?? '',
    containerExtension: ext(e.container_extension),
    tmdbId: positiveId(info, ['tmdb_id', 'tmdb']),
  };
}

export function parseSeriesInfo(raw: unknown): XtreamSeriesInfo {
  const r = isObj(raw) ? raw : {};
  const info = coerceInfo(r.info);
  const name = toStr(info.name);
  const episodes: XtreamEpisode[] = [];
  const eps = r.episodes;
  const entries: [number | null, unknown][] = Array.isArray(eps)
    ? eps.map((v, i) => [i, v] as [number, unknown])
    : isObj(eps)
      ? Object.entries(eps).map(([k, v]) => [toInt(k), v] as [number | null, unknown])
      : [];
  for (const [key, value] of entries) {
    if (Array.isArray(value)) {
      for (const e of value) {
        const ep = parseEpisode(e, key);
        if (ep) episodes.push(ep);
      }
    } else if (isObj(value) && 'id' in value) {
      // Flat list of episodes (no season grouping): season comes from the episode itself.
      const ep = parseEpisode(value, null);
      if (ep) episodes.push(ep);
    } else if (isObj(value)) {
      // Season list encoded as object (non-contiguous PHP array keys).
      for (const e of Object.values(value)) {
        const ep = parseEpisode(e, key);
        if (ep) episodes.push(ep);
      }
    }
  }
  return {
    tmdbId: positiveId(info, SERIES_TMDB_KEYS),
    name,
    year: yearOf(info, name),
    categoryId: categoryOf(info.category_id),
    episodes,
  };
}
