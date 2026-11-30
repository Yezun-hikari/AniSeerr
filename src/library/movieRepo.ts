/** Movies over the SQLite schema in src/core/db.ts. */
import { type Db, parseJson } from '../core/db.ts';
import type { MinimumAvailability, MovieRow } from '../domain/types.ts';

type Row = Record<string, unknown>;

const bool = (v: unknown) => v === 1 || v === true || v === 1n;
const num = (v: unknown) => Number(v ?? 0);
const strOrNull = (v: unknown) => (v === null || v === undefined ? null : String(v));

export function mapMovie(r: Row): MovieRow {
  return {
    id: num(r.id),
    tmdbId: num(r.tmdb_id),
    imdbId: strOrNull(r.imdb_id),
    title: String(r.title),
    originalTitle: strOrNull(r.original_title),
    sortTitle: String(r.sort_title),
    titleSlug: String(r.title_slug),
    year: num(r.year),
    status: String(r.status),
    overview: strOrNull(r.overview),
    runtime: num(r.runtime),
    inCinemas: strOrNull(r.in_cinemas),
    digitalRelease: strOrNull(r.digital_release),
    physicalRelease: strOrNull(r.physical_release),
    isAnime: bool(r.is_anime),
    monitored: bool(r.monitored),
    minimumAvailability: String(r.minimum_availability) as MinimumAvailability,
    qualityProfileId: num(r.quality_profile_id),
    rootFolderPath: String(r.root_folder_path),
    path: String(r.path),
    tags: parseJson<number[]>(r.tags, []),
    posterUrl: strOrNull(r.poster_url),
    addedAt: String(r.added_at),
  };
}

export type NewMovie = Omit<MovieRow, 'id'>;
export type MovieUpdate = Partial<
  Pick<
    MovieRow,
    | 'title'
    | 'originalTitle'
    | 'sortTitle'
    | 'status'
    | 'overview'
    | 'runtime'
    | 'inCinemas'
    | 'digitalRelease'
    | 'physicalRelease'
    | 'isAnime'
    | 'monitored'
    | 'minimumAvailability'
    | 'qualityProfileId'
    | 'rootFolderPath'
    | 'path'
    | 'tags'
    | 'posterUrl'
    | 'imdbId'
    | 'year'
  >
>;

const COLUMNS: Record<keyof MovieUpdate, string> = {
  title: 'title',
  originalTitle: 'original_title',
  sortTitle: 'sort_title',
  status: 'status',
  overview: 'overview',
  runtime: 'runtime',
  inCinemas: 'in_cinemas',
  digitalRelease: 'digital_release',
  physicalRelease: 'physical_release',
  isAnime: 'is_anime',
  monitored: 'monitored',
  minimumAvailability: 'minimum_availability',
  qualityProfileId: 'quality_profile_id',
  rootFolderPath: 'root_folder_path',
  path: 'path',
  tags: 'tags',
  posterUrl: 'poster_url',
  imdbId: 'imdb_id',
  year: 'year',
};

function sqlValue(v: unknown): string | number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'number' || typeof v === 'string') return v;
  return JSON.stringify(v);
}

export interface MovieStats {
  movieFileCount: number;
  sizeOnDisk: number;
}

export class MovieRepo {
  constructor(private readonly db: Db) {}

  list(): MovieRow[] {
    return (this.db.prepare('SELECT * FROM movies ORDER BY sort_title').all() as Row[]).map(mapMovie);
  }

  get(id: number): MovieRow | null {
    const r = this.db.prepare('SELECT * FROM movies WHERE id = ?').get(id) as Row | undefined;
    return r ? mapMovie(r) : null;
  }

  getByTmdb(tmdbId: number): MovieRow | null {
    const r = this.db.prepare('SELECT * FROM movies WHERE tmdb_id = ?').get(tmdbId) as Row | undefined;
    return r ? mapMovie(r) : null;
  }

  insert(m: NewMovie): number {
    const res = this.db
      .prepare(
        `INSERT INTO movies (tmdb_id, imdb_id, title, original_title, sort_title, title_slug, year, status, overview, runtime,
          in_cinemas, digital_release, physical_release, is_anime, monitored, minimum_availability, quality_profile_id,
          root_folder_path, path, tags, poster_url, added_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        m.tmdbId,
        m.imdbId,
        m.title,
        m.originalTitle,
        m.sortTitle,
        m.titleSlug,
        m.year,
        m.status,
        m.overview,
        m.runtime,
        m.inCinemas,
        m.digitalRelease,
        m.physicalRelease,
        m.isAnime ? 1 : 0,
        m.monitored ? 1 : 0,
        m.minimumAvailability,
        m.qualityProfileId,
        m.rootFolderPath,
        m.path,
        JSON.stringify(m.tags),
        m.posterUrl,
        m.addedAt,
      );
    return Number(res.lastInsertRowid);
  }

  update(id: number, patch: MovieUpdate): void {
    const keys = (Object.keys(patch) as (keyof MovieUpdate)[]).filter((k) => k in COLUMNS && patch[k] !== undefined);
    if (!keys.length) return;
    this.db
      .prepare(`UPDATE movies SET ${keys.map((k) => `${COLUMNS[k]} = ?`).join(', ')} WHERE id = ?`)
      .run(...keys.map((k) => sqlValue(patch[k])), id);
  }

  delete(id: number): void {
    this.db.prepare('DELETE FROM movies WHERE id = ?').run(id);
  }

  /** Radarr MovieStatistics (sonarr-radarr-api.md §4.9): only movies with a stats row are present. */
  stats(movieId?: number): Map<number, MovieStats> {
    const rows = (
      movieId === undefined
        ? this.db.prepare('SELECT m.id AS id, f.id AS fid, f.size AS size FROM movies m LEFT JOIN movie_files f ON f.movie_id = m.id').all()
        : this.db
            .prepare('SELECT m.id AS id, f.id AS fid, f.size AS size FROM movies m LEFT JOIN movie_files f ON f.movie_id = m.id WHERE m.id = ?')
            .all(movieId)
    ) as Row[];
    const out = new Map<number, MovieStats>();
    for (const r of rows) {
      const id = num(r.id);
      const s = out.get(id) ?? { movieFileCount: 0, sizeOnDisk: 0 };
      if (r.fid !== null && r.fid !== undefined) {
        s.movieFileCount += 1;
        s.sizeOnDisk += num(r.size);
      }
      out.set(id, s);
    }
    return out;
  }
}
