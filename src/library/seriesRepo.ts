/** Series, seasons and episodes over the SQLite schema in src/core/db.ts. */
import { type Db, parseJson, tx } from '../core/db.ts';
import type { EpisodeRow, SeasonRow, SeriesRow, SeriesType } from '../domain/types.ts';
import type { SeasonStats } from './stats.ts';

type Row = Record<string, unknown>;

const bool = (v: unknown) => v === 1 || v === true || v === 1n;
const num = (v: unknown) => Number(v ?? 0);
const strOrNull = (v: unknown) => (v === null || v === undefined ? null : String(v));
const numOrNull = (v: unknown) => (v === null || v === undefined ? null : Number(v));

export function mapSeries(r: Row): SeriesRow {
  return {
    id: num(r.id),
    tvdbId: num(r.tvdb_id),
    tmdbId: numOrNull(r.tmdb_id),
    imdbId: strOrNull(r.imdb_id),
    title: String(r.title),
    sortTitle: String(r.sort_title),
    titleSlug: String(r.title_slug),
    year: num(r.year),
    status: String(r.status),
    overview: strOrNull(r.overview),
    network: strOrNull(r.network),
    runtime: num(r.runtime),
    firstAired: strOrNull(r.first_aired),
    seriesType: String(r.series_type) as SeriesType,
    isAnime: bool(r.is_anime),
    monitored: bool(r.monitored),
    monitorNewItems: r.monitor_new_items === 'none' ? 'none' : 'all',
    qualityProfileId: num(r.quality_profile_id),
    languageProfileId: num(r.language_profile_id),
    rootFolderPath: String(r.root_folder_path),
    path: String(r.path),
    seasonFolder: bool(r.season_folder),
    tags: parseJson<number[]>(r.tags, []),
    posterUrl: strOrNull(r.poster_url),
    addedAt: String(r.added_at),
  };
}

export function mapEpisode(r: Row): EpisodeRow {
  return {
    id: num(r.id),
    seriesId: num(r.series_id),
    seasonNumber: num(r.season_number),
    episodeNumber: num(r.episode_number),
    absoluteEpisodeNumber: numOrNull(r.absolute_episode_number),
    title: String(r.title ?? ''),
    airDate: strOrNull(r.air_date),
    airDateUtc: strOrNull(r.air_date_utc),
    overview: strOrNull(r.overview),
    monitored: bool(r.monitored),
    tmdbEpisodeId: numOrNull(r.tmdb_episode_id),
  };
}

export type NewSeries = Omit<SeriesRow, 'id'>;
export type NewEpisode = Omit<EpisodeRow, 'id' | 'seriesId'>;
export type SeriesUpdate = Partial<
  Pick<
    SeriesRow,
    | 'title'
    | 'sortTitle'
    | 'status'
    | 'overview'
    | 'network'
    | 'runtime'
    | 'firstAired'
    | 'seriesType'
    | 'isAnime'
    | 'monitored'
    | 'monitorNewItems'
    | 'qualityProfileId'
    | 'rootFolderPath'
    | 'path'
    | 'seasonFolder'
    | 'tags'
    | 'posterUrl'
    | 'imdbId'
    | 'tmdbId'
  >
>;

const SERIES_COLUMNS: Record<keyof SeriesUpdate, string> = {
  title: 'title',
  sortTitle: 'sort_title',
  status: 'status',
  overview: 'overview',
  network: 'network',
  runtime: 'runtime',
  firstAired: 'first_aired',
  seriesType: 'series_type',
  isAnime: 'is_anime',
  monitored: 'monitored',
  monitorNewItems: 'monitor_new_items',
  qualityProfileId: 'quality_profile_id',
  rootFolderPath: 'root_folder_path',
  path: 'path',
  seasonFolder: 'season_folder',
  tags: 'tags',
  posterUrl: 'poster_url',
  imdbId: 'imdb_id',
  tmdbId: 'tmdb_id',
};

/** Converts a JS value to a SQLite parameter. */
function sqlValue(v: unknown): string | number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (Array.isArray(v)) return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'string') return v;
  return JSON.stringify(v);
}

export class SeriesRepo {
  constructor(private readonly db: Db) {}

  list(): SeriesRow[] {
    return (this.db.prepare('SELECT * FROM series ORDER BY sort_title').all() as Row[]).map(mapSeries);
  }

  get(id: number): SeriesRow | null {
    const r = this.db.prepare('SELECT * FROM series WHERE id = ?').get(id) as Row | undefined;
    return r ? mapSeries(r) : null;
  }

  getByTvdb(tvdbId: number): SeriesRow | null {
    const r = this.db.prepare('SELECT * FROM series WHERE tvdb_id = ?').get(tvdbId) as Row | undefined;
    return r ? mapSeries(r) : null;
  }

  getByTmdb(tmdbId: number): SeriesRow | null {
    const r = this.db.prepare('SELECT * FROM series WHERE tmdb_id = ? ORDER BY id LIMIT 1').get(tmdbId) as Row | undefined;
    return r ? mapSeries(r) : null;
  }

  slugExists(slug: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM series WHERE title_slug = ?').get(slug);
  }

  insert(s: NewSeries): number {
    const res = this.db
      .prepare(
        `INSERT INTO series (tvdb_id, tmdb_id, imdb_id, title, sort_title, title_slug, year, status, overview, network,
          runtime, first_aired, series_type, is_anime, monitored, monitor_new_items, quality_profile_id, language_profile_id,
          root_folder_path, path, season_folder, tags, poster_url, added_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        s.tvdbId,
        s.tmdbId,
        s.imdbId,
        s.title,
        s.sortTitle,
        s.titleSlug,
        s.year,
        s.status,
        s.overview,
        s.network,
        s.runtime,
        s.firstAired,
        s.seriesType,
        s.isAnime ? 1 : 0,
        s.monitored ? 1 : 0,
        s.monitorNewItems,
        s.qualityProfileId,
        s.languageProfileId,
        s.rootFolderPath,
        s.path,
        s.seasonFolder ? 1 : 0,
        JSON.stringify(s.tags),
        s.posterUrl,
        s.addedAt,
      );
    return Number(res.lastInsertRowid);
  }

  update(id: number, patch: SeriesUpdate): void {
    const keys = (Object.keys(patch) as (keyof SeriesUpdate)[]).filter((k) => k in SERIES_COLUMNS && patch[k] !== undefined);
    if (!keys.length) return;
    const sql = `UPDATE series SET ${keys.map((k) => `${SERIES_COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`;
    this.db.prepare(sql).run(...keys.map((k) => sqlValue(patch[k])), id);
  }

  delete(id: number): void {
    this.db.prepare('DELETE FROM series WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------ seasons

  seasons(seriesId: number): SeasonRow[] {
    return (
      this.db.prepare('SELECT * FROM seasons WHERE series_id = ? ORDER BY season_number').all(seriesId) as Row[]
    ).map((r) => ({ seriesId: num(r.series_id), seasonNumber: num(r.season_number), monitored: bool(r.monitored) }));
  }

  /** All seasons grouped by series (for list endpoints). */
  allSeasons(): Map<number, SeasonRow[]> {
    const out = new Map<number, SeasonRow[]>();
    for (const r of this.db.prepare('SELECT * FROM seasons ORDER BY series_id, season_number').all() as Row[]) {
      const row = { seriesId: num(r.series_id), seasonNumber: num(r.season_number), monitored: bool(r.monitored) };
      const list = out.get(row.seriesId) ?? [];
      list.push(row);
      out.set(row.seriesId, list);
    }
    return out;
  }

  upsertSeason(seriesId: number, seasonNumber: number, monitored: boolean): void {
    this.db
      .prepare(
        `INSERT INTO seasons (series_id, season_number, monitored) VALUES (?,?,?)
         ON CONFLICT(series_id, season_number) DO UPDATE SET monitored = excluded.monitored`,
      )
      .run(seriesId, seasonNumber, monitored ? 1 : 0);
  }

  /** Inserts the season only if it does not exist yet. */
  ensureSeason(seriesId: number, seasonNumber: number, monitored: boolean): void {
    this.db
      .prepare('INSERT OR IGNORE INTO seasons (series_id, season_number, monitored) VALUES (?,?,?)')
      .run(seriesId, seasonNumber, monitored ? 1 : 0);
  }

  // ------------------------------------------------------------ episodes

  episodes(seriesId: number, seasonNumber?: number): EpisodeRow[] {
    const rows =
      seasonNumber === undefined
        ? this.db
            .prepare('SELECT * FROM episodes WHERE series_id = ? ORDER BY season_number, episode_number')
            .all(seriesId)
        : this.db
            .prepare('SELECT * FROM episodes WHERE series_id = ? AND season_number = ? ORDER BY episode_number')
            .all(seriesId, seasonNumber);
    return (rows as Row[]).map(mapEpisode);
  }

  episode(id: number): EpisodeRow | null {
    const r = this.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id) as Row | undefined;
    return r ? mapEpisode(r) : null;
  }

  episodesByIds(ids: number[]): EpisodeRow[] {
    if (!ids.length) return [];
    const out: EpisodeRow[] = [];
    // Chunk to stay below SQLite's parameter limit.
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      const rows = this.db
        .prepare(`SELECT * FROM episodes WHERE id IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk) as Row[];
      out.push(...rows.map(mapEpisode));
    }
    return out.sort((a, b) => a.seriesId - b.seriesId || a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
  }

  insertEpisode(seriesId: number, e: NewEpisode): number {
    const res = this.db
      .prepare(
        `INSERT INTO episodes (series_id, season_number, episode_number, absolute_episode_number, title, air_date,
          air_date_utc, overview, monitored, tmdb_episode_id) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        seriesId,
        e.seasonNumber,
        e.episodeNumber,
        e.absoluteEpisodeNumber,
        e.title,
        e.airDate,
        e.airDateUtc,
        e.overview,
        e.monitored ? 1 : 0,
        e.tmdbEpisodeId,
      );
    return Number(res.lastInsertRowid);
  }

  /** Updates metadata of an existing episode (keeps monitored). */
  updateEpisodeMeta(id: number, e: Pick<EpisodeRow, 'title' | 'airDate' | 'airDateUtc' | 'overview' | 'tmdbEpisodeId' | 'absoluteEpisodeNumber'>): void {
    this.db
      .prepare(
        'UPDATE episodes SET title = ?, air_date = ?, air_date_utc = ?, overview = ?, tmdb_episode_id = ?, absolute_episode_number = ? WHERE id = ?',
      )
      .run(e.title, e.airDate, e.airDateUtc, e.overview, e.tmdbEpisodeId, e.absoluteEpisodeNumber, id);
  }

  setEpisodesMonitored(ids: number[], monitored: boolean): void {
    if (!ids.length) return;
    tx(this.db, () => {
      const stmt = this.db.prepare('UPDATE episodes SET monitored = ? WHERE id = ?');
      for (const id of ids) stmt.run(monitored ? 1 : 0, id);
    });
  }

  setSeasonEpisodesMonitored(seriesId: number, seasonNumber: number, monitored: boolean): void {
    this.db
      .prepare('UPDATE episodes SET monitored = ? WHERE series_id = ? AND season_number = ?')
      .run(monitored ? 1 : 0, seriesId, seasonNumber);
  }

  /** Ids of episodes that have a file. */
  episodeIdsWithFile(seriesId: number): Set<number> {
    const rows = this.db
      .prepare('SELECT e.id FROM episodes e JOIN episode_files f ON f.episode_id = e.id WHERE e.series_id = ?')
      .all(seriesId) as Row[];
    return new Set(rows.map((r) => num(r.id)));
  }

  /** Monitored episodes without file (what jobs should fetch). */
  wantedEpisodeIds(seriesId: number, seasonNumber?: number): number[] {
    const where = seasonNumber === undefined ? '' : ' AND e.season_number = ?';
    const args: number[] = seasonNumber === undefined ? [seriesId] : [seriesId, seasonNumber];
    const rows = this.db
      .prepare(
        `SELECT e.id FROM episodes e LEFT JOIN episode_files f ON f.episode_id = e.id
         WHERE e.series_id = ? AND e.monitored = 1 AND f.id IS NULL${where} ORDER BY e.season_number, e.episode_number`,
      )
      .all(...args) as Row[];
    return rows.map((r) => num(r.id));
  }

  // ------------------------------------------------------------ statistics

  /**
   * Season statistics (Sonarr SQL, sonarr-radarr-api.md §4.4) per series → season.
   * Seasons without any episode rows have no entry (Sonarr: no stats row → `statistics` omitted).
   */
  seasonStats(seriesId?: number, now: Date = new Date()): Map<number, Map<number, SeasonStats>> {
    const nowIso = now.toISOString();
    const where = seriesId === undefined ? '' : 'WHERE e.series_id = ?';
    const args: (string | number)[] = [nowIso, nowIso, nowIso];
    if (seriesId !== undefined) args.push(seriesId);
    const rows = this.db
      .prepare(
        `SELECT e.series_id AS series_id, e.season_number AS season_number,
           COUNT(*) AS total,
           SUM(CASE WHEN (e.monitored = 1 AND e.air_date_utc IS NOT NULL AND e.air_date_utc <= ?1) OR f.id IS NOT NULL THEN 1 ELSE 0 END) AS episode_count,
           SUM(CASE WHEN f.id IS NOT NULL THEN 1 ELSE 0 END) AS file_count,
           SUM(COALESCE(f.size, 0)) AS size,
           MIN(CASE WHEN e.monitored = 1 AND e.air_date_utc > ?2 THEN e.air_date_utc END) AS next_airing,
           MAX(CASE WHEN e.monitored = 1 AND e.air_date_utc <= ?3 THEN e.air_date_utc END) AS previous_airing,
           MAX(e.air_date) AS last_aired
         FROM episodes e LEFT JOIN episode_files f ON f.episode_id = e.id
         ${where.replace('?', '?4')}
         GROUP BY e.series_id, e.season_number`,
      )
      .all(...args) as Row[];
    const out = new Map<number, Map<number, SeasonStats>>();
    for (const r of rows) {
      const sid = num(r.series_id);
      const m = out.get(sid) ?? new Map<number, SeasonStats>();
      m.set(num(r.season_number), {
        seasonNumber: num(r.season_number),
        totalEpisodeCount: num(r.total),
        episodeCount: num(r.episode_count),
        episodeFileCount: num(r.file_count),
        sizeOnDisk: num(r.size),
        nextAiring: strOrNull(r.next_airing),
        previousAiring: strOrNull(r.previous_airing),
        lastAired: strOrNull(r.last_aired),
      });
      out.set(sid, m);
    }
    return out;
  }
}
