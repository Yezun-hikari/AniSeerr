/**
 * Anime ID index from Fribb/anime-lists `anime-list-mini.json` (research §B.2/§B.3,
 * docs/PLAN.md §6.2). Persisted in table `anime_ids`, mirrored into in-memory Sets.
 *
 * Schema (current, since ~2026-05): array of objects with `tvdb_id` (int),
 * `themoviedb_id: {tv: int} | {movie: [int, …]}`, `imdb_id: string[]`, `type`.
 * Older flat schema (`themoviedb_id: number`, `thetvdb_id`, `imdb_id: string`) is still
 * accepted; there `type: "MOVIE"` decides movie vs. tv (unproven: the old meaning of a flat
 * `themoviedb_id` for non-movie entries is not documented).
 */
import type { AnimeIndex } from '../domain/contracts.ts';
import { type Db, nowIso, tx } from '../core/db.ts';
import { request } from '../core/http.ts';
import { createLogger, type Logger } from '../core/logger.ts';
import type { SettingsSource } from './tmdb-client.ts';

const UPDATED_KEY = '_animeListUpdatedAt';
const ETAG_KEY = '_animeListEtag';

export interface AnimeIdRow {
  tvdbId: number | null;
  tmdbTvId: number | null;
  tmdbMovieId: number | null;
  imdbId: string | null;
}

const toId = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
};

const toIds = (v: unknown): number[] =>
  (Array.isArray(v) ? v : [v]).map(toId).filter((n): n is number => n !== null);

const toImdb = (v: unknown): string[] => {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return list.filter((s): s is string => typeof s === 'string').map((s) => s.trim()).filter((s) => /^tt\d+$/.test(s));
};

/** Parses one Fribb entry (new nested or old flat schema) into table rows. */
export function parseFribbEntry(entry: unknown): AnimeIdRow[] {
  if (!entry || typeof entry !== 'object') return [];
  const e = entry as Record<string, unknown>;
  const tvdbId = toId(e.tvdb_id) ?? toId(e.thetvdb_id);
  let tmdbTv: number | null = null;
  let tmdbMovies: number[] = [];
  const tmdb = e.themoviedb_id;
  if (tmdb && typeof tmdb === 'object' && !Array.isArray(tmdb)) {
    const o = tmdb as Record<string, unknown>;
    tmdbTv = toIds(o.tv)[0] ?? null;
    tmdbMovies = toIds(o.movie);
  } else if (tmdb !== undefined && tmdb !== null) {
    const ids = toIds(tmdb);
    if (String(e.type ?? '').toUpperCase() === 'MOVIE') tmdbMovies = ids;
    else tmdbTv = ids[0] ?? null;
  }
  const imdb = toImdb(e.imdb_id);
  if (tvdbId === null && tmdbTv === null && tmdbMovies.length === 0 && imdb.length === 0) return [];
  const n = Math.max(1, tmdbMovies.length, imdb.length);
  const rows: AnimeIdRow[] = [];
  for (let i = 0; i < n; i++) {
    rows.push({
      tvdbId: i === 0 ? tvdbId : null,
      tmdbTvId: i === 0 ? tmdbTv : null,
      tmdbMovieId: tmdbMovies[i] ?? null,
      imdbId: imdb[i] ?? null,
    });
  }
  return rows;
}

export function parseFribbList(json: unknown): AnimeIdRow[] {
  const list = Array.isArray(json) ? json : json && typeof json === 'object' ? Object.values(json) : [];
  return list.flatMap(parseFribbEntry);
}

export interface FribbAnimeIndexOptions {
  logger?: Logger;
  timeoutMs?: number;
  /** How often startAutoRefresh() checks whether the list is due. */
  checkIntervalMs?: number;
  now?: () => number;
}

export class FribbAnimeIndex implements AnimeIndex {
  private tvdb = new Set<number>();
  private tmdbTv = new Set<number>();
  private tmdbMovie = new Set<number>();
  private count = 0;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<boolean> | null = null;
  private readonly log: Logger;
  private readonly timeoutMs: number;
  private readonly checkIntervalMs: number;
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsSource,
    opts: FribbAnimeIndexOptions = {},
  ) {
    this.log = opts.logger ?? createLogger('anime-index');
    this.timeoutMs = opts.timeoutMs ?? 120_000;
    this.checkIntervalMs = opts.checkIntervalMs ?? 3600_000;
    this.now = opts.now ?? Date.now;
    this.loadFromDb();
  }

  isAnimeTvdb(tvdbId: number): boolean {
    return this.tvdb.has(tvdbId);
  }
  isAnimeTmdbTv(tmdbId: number): boolean {
    return this.tmdbTv.has(tmdbId);
  }
  isAnimeTmdbMovie(tmdbId: number): boolean {
    return this.tmdbMovie.has(tmdbId);
  }
  size(): number {
    return this.count;
  }

  /** ISO time of the last successful refresh, or null. */
  lastUpdated(): string | null {
    return this.readMeta(UPDATED_KEY);
  }

  isStale(): boolean {
    const last = this.lastUpdated();
    if (!last || this.count === 0) return true;
    const days = this.settings.get().animeListRefreshDays;
    return this.now() - Date.parse(last) >= days * 86400_000;
  }

  /** Reloads the in-memory sets from `anime_ids`. */
  loadFromDb(): void {
    const rows = this.db.prepare('SELECT tvdb_id, tmdb_tv_id, tmdb_movie_id FROM anime_ids').all() as {
      tvdb_id: number | null;
      tmdb_tv_id: number | null;
      tmdb_movie_id: number | null;
    }[];
    const tvdb = new Set<number>();
    const tmdbTv = new Set<number>();
    const tmdbMovie = new Set<number>();
    for (const r of rows) {
      if (r.tvdb_id) tvdb.add(r.tvdb_id);
      if (r.tmdb_tv_id) tmdbTv.add(r.tmdb_tv_id);
      if (r.tmdb_movie_id) tmdbMovie.add(r.tmdb_movie_id);
    }
    this.tvdb = tvdb;
    this.tmdbTv = tmdbTv;
    this.tmdbMovie = tmdbMovie;
    this.count = rows.length;
  }

  /** Refreshes only when the list is older than animeListRefreshDays (or empty). */
  async refreshIfStale(): Promise<boolean> {
    return this.isStale() ? this.refresh() : false;
  }

  /**
   * Downloads the list and replaces `anime_ids` in one transaction. Never throws: on any
   * failure the previous data stays and false is returned. Concurrent calls share one run.
   */
  refresh(): Promise<boolean> {
    this.running ??= this.doRefresh().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRefresh(): Promise<boolean> {
    const url = this.settings.get().animeListUrl.trim();
    if (!url) {
      this.log.warn('Anime list URL is empty, skipping refresh');
      return false;
    }
    try {
      const headers: Record<string, string> = {};
      // Stored as "<url> <etag>" so a changed URL never sends a foreign ETag.
      const stored = this.readMeta(ETAG_KEY);
      if (stored && this.count > 0 && stored.startsWith(`${url} `)) headers['If-None-Match'] = stored.slice(url.length + 1);
      const res = await request(url, { headers, timeoutMs: this.timeoutMs });
      if (res.status === 304) {
        await res.body?.cancel().catch(() => undefined);
        this.writeMeta(UPDATED_KEY, nowIso());
        this.log.info(`Anime list unchanged (${this.count} entries)`);
        return true;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`HTTP ${res.status}`);
      }
      const rows = parseFribbList(JSON.parse(await res.text()));
      if (rows.length === 0) throw new Error('list contains no usable entries');
      tx(this.db, () => {
        this.db.exec('DELETE FROM anime_ids');
        const stmt = this.db.prepare('INSERT INTO anime_ids (tvdb_id, tmdb_tv_id, tmdb_movie_id, imdb_id) VALUES (?, ?, ?, ?)');
        for (const r of rows) stmt.run(r.tvdbId, r.tmdbTvId, r.tmdbMovieId, r.imdbId);
        this.writeMeta(UPDATED_KEY, nowIso());
        const etag = res.headers.get('etag');
        this.writeMeta(ETAG_KEY, etag ? `${url} ${etag}` : null);
      });
      this.loadFromDb();
      this.log.info(
        `Anime list loaded: ${this.count} rows (${this.tvdb.size} TVDB, ${this.tmdbTv.size} TMDB TV, ${this.tmdbMovie.size} TMDB movie ids)`,
      );
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`Anime list refresh failed (${msg}); keeping ${this.count} existing entries`);
      return false;
    }
  }

  /** Refreshes now if stale, then re-checks every checkIntervalMs. Timer does not keep the process alive. */
  startAutoRefresh(): void {
    if (this.timer) return;
    void this.refreshIfStale();
    this.timer = setInterval(() => void this.refreshIfStale(), this.checkIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // Stored directly in `settings` (JSON values like SettingsStore), outside the settings schema.
  private readMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return null;
    try {
      const v = JSON.parse(row.value) as unknown;
      return typeof v === 'string' ? v : null;
    } catch {
      return null;
    }
  }

  private writeMeta(key: string, value: string | null): void {
    if (value === null) {
      this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
      return;
    }
    this.db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }
}
