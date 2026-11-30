/** episode_files / movie_files. */
import { type Db, nowIso } from '../core/db.ts';
import type { Language, MediaFileRow, SourceName } from '../domain/types.ts';

type Row = Record<string, unknown>;

function mapFile(r: Row, ownerCol: 'episode_id' | 'movie_id'): MediaFileRow {
  return {
    id: Number(r.id),
    ownerId: Number(r[ownerCol]),
    path: String(r.path),
    relativePath: String(r.relative_path),
    size: Number(r.size ?? 0),
    source: String(r.source) as SourceName,
    language: (r.language ?? null) as Language | null,
    addedAt: String(r.added_at),
  };
}

export interface NewMediaFile {
  path: string;
  relativePath: string;
  size: number;
  source: SourceName;
  language: Language | null;
  addedAt?: string;
}

/** Episode file joined with its episode (for EpisodeFileResource). */
export interface EpisodeFileWithEpisode extends MediaFileRow {
  seriesId: number;
  seasonNumber: number;
}

export class FileRepo {
  constructor(private readonly db: Db) {}

  // ------------------------------------------------------------ episodes

  episodeFile(id: number): EpisodeFileWithEpisode | null {
    const r = this.db
      .prepare(
        'SELECT f.*, e.series_id AS series_id, e.season_number AS season_number FROM episode_files f JOIN episodes e ON e.id = f.episode_id WHERE f.id = ?',
      )
      .get(id) as Row | undefined;
    return r ? { ...mapFile(r, 'episode_id'), seriesId: Number(r.series_id), seasonNumber: Number(r.season_number) } : null;
  }

  episodeFileByEpisode(episodeId: number): MediaFileRow | null {
    const r = this.db.prepare('SELECT * FROM episode_files WHERE episode_id = ?').get(episodeId) as Row | undefined;
    return r ? mapFile(r, 'episode_id') : null;
  }

  episodeFilesBySeries(seriesId: number): EpisodeFileWithEpisode[] {
    const rows = this.db
      .prepare(
        `SELECT f.*, e.series_id AS series_id, e.season_number AS season_number FROM episode_files f
         JOIN episodes e ON e.id = f.episode_id WHERE e.series_id = ? ORDER BY e.season_number, e.episode_number`,
      )
      .all(seriesId) as Row[];
    return rows.map((r) => ({ ...mapFile(r, 'episode_id'), seriesId: Number(r.series_id), seasonNumber: Number(r.season_number) }));
  }

  /** episodeId → file id, for a series (to fill EpisodeResource.episodeFileId/hasFile). */
  episodeFileIdsBySeries(seriesId: number): Map<number, number> {
    const rows = this.db
      .prepare('SELECT f.id AS id, f.episode_id AS episode_id FROM episode_files f JOIN episodes e ON e.id = f.episode_id WHERE e.series_id = ?')
      .all(seriesId) as Row[];
    return new Map(rows.map((r) => [Number(r.episode_id), Number(r.id)]));
  }

  /** Creates or replaces the file of an episode. Returns the file id. */
  setEpisodeFile(episodeId: number, f: NewMediaFile): number {
    this.db
      .prepare(
        `INSERT INTO episode_files (episode_id, path, relative_path, size, source, language, added_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(episode_id) DO UPDATE SET path = excluded.path, relative_path = excluded.relative_path, size = excluded.size,
           source = excluded.source, language = excluded.language, added_at = excluded.added_at`,
      )
      .run(episodeId, f.path, f.relativePath, f.size, f.source, f.language, f.addedAt ?? nowIso());
    const r = this.db.prepare('SELECT id FROM episode_files WHERE episode_id = ?').get(episodeId) as Row;
    return Number(r.id);
  }

  deleteEpisodeFile(id: number): void {
    this.db.prepare('DELETE FROM episode_files WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------ movies

  movieFile(id: number): MediaFileRow | null {
    const r = this.db.prepare('SELECT * FROM movie_files WHERE id = ?').get(id) as Row | undefined;
    return r ? mapFile(r, 'movie_id') : null;
  }

  movieFileByMovie(movieId: number): MediaFileRow | null {
    const r = this.db.prepare('SELECT * FROM movie_files WHERE movie_id = ?').get(movieId) as Row | undefined;
    return r ? mapFile(r, 'movie_id') : null;
  }

  allMovieFiles(): Map<number, MediaFileRow> {
    const rows = this.db.prepare('SELECT * FROM movie_files').all() as Row[];
    return new Map(rows.map((r) => [Number(r.movie_id), mapFile(r, 'movie_id')]));
  }

  setMovieFile(movieId: number, f: NewMediaFile): number {
    this.db
      .prepare(
        `INSERT INTO movie_files (movie_id, path, relative_path, size, source, language, added_at) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(movie_id) DO UPDATE SET path = excluded.path, relative_path = excluded.relative_path, size = excluded.size,
           source = excluded.source, language = excluded.language, added_at = excluded.added_at`,
      )
      .run(movieId, f.path, f.relativePath, f.size, f.source, f.language, f.addedAt ?? nowIso());
    const r = this.db.prepare('SELECT id FROM movie_files WHERE movie_id = ?').get(movieId) as Row;
    return Number(r.id);
  }

  deleteMovieFile(id: number): void {
    this.db.prepare('DELETE FROM movie_files WHERE id = ?').run(id);
  }

  // ------------------------------------------------------------ ownership

  /**
   * Paths of all files that belong to the AniWorld-Downloader (source 'aniworld'). AniSeerr never
   * deletes, moves or renames them (PLAN §15); used to protect folders that contain them.
   */
  foreignPaths(): string[] {
    const rows = this.db
      .prepare(`SELECT path FROM episode_files WHERE source = 'aniworld' UNION SELECT path FROM movie_files WHERE source = 'aniworld'`)
      .all() as Row[];
    return rows.map((r) => String(r.path));
  }
}
