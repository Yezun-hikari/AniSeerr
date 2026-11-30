/**
 * Creating, refreshing and deleting library items.
 * Used by the fake Sonarr/Radarr (src/arr) and the web UI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type Db, nowIso, tx } from '../core/db.ts';
import type { Logger } from '../core/logger.ts';
import type { EpisodeMeta, MetadataProvider, MovieMeta, SeriesMeta } from '../domain/contracts.ts';
import type { MinimumAvailability, MovieRow, SeriesRow, SeriesType } from '../domain/types.ts';
import type { FileRepo } from './fileRepo.ts';
import type { MovieRepo } from './movieRepo.ts';
import { buildMoviePath, buildSeriesPath, isStrictlyInside, slugify, sortTitle } from './paths.ts';
import { cleanRootPath, type RootFolderRepo } from './rootFolderRepo.ts';
import type { NewEpisode, SeriesRepo } from './seriesRepo.ts';

export interface AddSeriesInput {
  tvdbId: number;
  meta: SeriesMeta;
  rootFolderPath: string;
  /** Explicit path (Sonarr allows `path` instead of `rootFolderPath`). Built from root + title when absent. */
  path?: string | null;
  seriesType: SeriesType;
  isAnime: boolean;
  monitored: boolean;
  seasonFolder: boolean;
  monitorNewItems: 'all' | 'none';
  qualityProfileId: number;
  tags: number[];
  /** Season monitoring as sent by the client. Seasons not listed are unmonitored. Absent → all seasons > 0 monitored. */
  seasons?: { seasonNumber: number; monitored: boolean }[] | null;
}

export interface AddMovieInput {
  meta: MovieMeta;
  rootFolderPath: string;
  path?: string | null;
  isAnime: boolean;
  monitored: boolean;
  minimumAvailability: MinimumAvailability;
  qualityProfileId: number;
  tags: number[];
}

export interface MonitoringChange {
  /** Episode ids that went from unmonitored to monitored. */
  monitored: number[];
  /** Episode ids that went from monitored to unmonitored. */
  unmonitored: number[];
}

export interface DeleteResult {
  deletedFiles: string[];
  removedFolder: boolean;
}

/** yyyy-MM-dd → ISO (midnight UTC; TMDB has no air time). */
export function airDateToUtc(airDate: string | null): string | null {
  if (!airDate || !/^\d{4}-\d{2}-\d{2}$/.test(airDate)) return null;
  const d = new Date(`${airDate}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export class LibraryService {
  constructor(
    private readonly db: Db,
    private readonly repos: { series: SeriesRepo; movies: MovieRepo; files: FileRepo; rootFolders: RootFolderRepo },
    private readonly metadata: MetadataProvider,
    private readonly log: Logger,
  ) {}

  // ------------------------------------------------------------ series

  private uniqueSlug(title: string, tvdbId: number): string {
    const base = slugify(title);
    return this.repos.series.slugExists(base) ? `${base}-${tvdbId}` : base;
  }

  private async fetchEpisodes(meta: SeriesMeta): Promise<EpisodeMeta[]> {
    const out: EpisodeMeta[] = [];
    for (const season of meta.seasons) {
      try {
        out.push(...(await this.metadata.seasonEpisodes(meta.tmdbId, season.seasonNumber)));
      } catch (err) {
        this.log.warn(`Episodes of TMDB ${meta.tmdbId} season ${season.seasonNumber} could not be loaded`, err);
      }
    }
    return out;
  }

  /** Absolute numbers (anime): running count over seasons > 0 in order. */
  private static absoluteNumbers(eps: EpisodeMeta[]): Map<string, number> {
    const sorted = eps.filter((e) => e.seasonNumber > 0).sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber);
    return new Map(sorted.map((e, i) => [`${e.seasonNumber}:${e.episodeNumber}`, i + 1]));
  }

  async addSeries(input: AddSeriesInput): Promise<SeriesRow> {
    const { meta } = input;
    const episodes = await this.fetchEpisodes(meta);
    const abs = input.isAnime ? LibraryService.absoluteNumbers(episodes) : new Map<string, number>();

    const seasonMonitored = new Map<number, boolean>();
    for (const s of meta.seasons) seasonMonitored.set(s.seasonNumber, input.seasons ? false : s.seasonNumber > 0);
    for (const s of input.seasons ?? []) seasonMonitored.set(s.seasonNumber, !!s.monitored);
    for (const e of episodes) if (!seasonMonitored.has(e.seasonNumber)) seasonMonitored.set(e.seasonNumber, false);

    const rootFolderPath = input.rootFolderPath;
    const seriesPath = input.path?.trim() || buildSeriesPath(rootFolderPath, meta.title, meta.year, input.tvdbId);

    const id = tx(this.db, () => {
      const seriesId = this.repos.series.insert({
        tvdbId: input.tvdbId,
        tmdbId: meta.tmdbId,
        imdbId: meta.imdbId,
        title: meta.title,
        sortTitle: sortTitle(meta.title),
        titleSlug: this.uniqueSlug(meta.title, input.tvdbId),
        year: meta.year,
        status: meta.status,
        overview: meta.overview,
        network: meta.network,
        runtime: meta.runtime,
        firstAired: meta.firstAired,
        seriesType: input.seriesType,
        isAnime: input.isAnime,
        monitored: input.monitored,
        monitorNewItems: input.monitorNewItems,
        qualityProfileId: input.qualityProfileId,
        languageProfileId: 1,
        rootFolderPath,
        path: seriesPath,
        seasonFolder: input.seasonFolder,
        tags: [...new Set(input.tags)],
        posterUrl: meta.posterUrl,
        addedAt: nowIso(),
      });
      for (const [n, m] of [...seasonMonitored].sort((a, b) => a[0] - b[0])) this.repos.series.upsertSeason(seriesId, n, m);
      const seen = new Set<string>();
      for (const e of episodes) {
        const key = `${e.seasonNumber}:${e.episodeNumber}`;
        if (seen.has(key)) continue;
        seen.add(key);
        this.repos.series.insertEpisode(seriesId, this.toEpisode(e, seasonMonitored.get(e.seasonNumber) ?? false, abs.get(key) ?? null));
      }
      return seriesId;
    });
    this.log.info(`Series added: ${meta.title} (tvdb ${input.tvdbId}, ${episodes.length} episodes)`);
    return this.repos.series.get(id)!;
  }

  private toEpisode(e: EpisodeMeta, monitored: boolean, absolute: number | null): NewEpisode {
    return {
      seasonNumber: e.seasonNumber,
      episodeNumber: e.episodeNumber,
      absoluteEpisodeNumber: absolute,
      title: e.title ?? '',
      airDate: e.airDate,
      airDateUtc: airDateToUtc(e.airDate),
      overview: e.overview,
      monitored,
      tmdbEpisodeId: e.tmdbEpisodeId,
    };
  }

  /**
   * Re-reads metadata and adds missing seasons/episodes (new episodes of running shows).
   * New episodes are monitored when their season is monitored; new seasons follow `monitorNewItems`.
   * Returns the ids of newly created episodes that are monitored.
   */
  async refreshSeries(seriesId: number): Promise<number[]> {
    const series = this.repos.series.get(seriesId);
    if (!series?.tmdbId) return [];
    const meta = (await this.metadata.seriesByTmdb(series.tmdbId)) ?? null;
    if (!meta) return [];
    const episodes = await this.fetchEpisodes(meta);
    const abs = series.isAnime ? LibraryService.absoluteNumbers(episodes) : new Map<string, number>();
    const seasons = new Map(this.repos.series.seasons(seriesId).map((s) => [s.seasonNumber, s.monitored]));
    const existing = new Map(this.repos.series.episodes(seriesId).map((e) => [`${e.seasonNumber}:${e.episodeNumber}`, e]));
    const added: number[] = [];
    tx(this.db, () => {
      this.repos.series.update(seriesId, {
        status: meta.status,
        overview: meta.overview,
        network: meta.network,
        runtime: meta.runtime,
        firstAired: meta.firstAired,
        posterUrl: meta.posterUrl,
        imdbId: meta.imdbId,
      });
      const newSeasonMonitored = series.monitorNewItems === 'all' && series.monitored;
      for (const s of meta.seasons) {
        if (!seasons.has(s.seasonNumber)) {
          const m = s.seasonNumber > 0 && newSeasonMonitored;
          this.repos.series.ensureSeason(seriesId, s.seasonNumber, m);
          seasons.set(s.seasonNumber, m);
        }
      }
      for (const e of episodes) {
        const key = `${e.seasonNumber}:${e.episodeNumber}`;
        const cur = existing.get(key);
        const ep = this.toEpisode(e, seasons.get(e.seasonNumber) ?? false, abs.get(key) ?? cur?.absoluteEpisodeNumber ?? null);
        if (cur) {
          this.repos.series.updateEpisodeMeta(cur.id, ep);
        } else {
          if (!seasons.has(e.seasonNumber)) {
            this.repos.series.ensureSeason(seriesId, e.seasonNumber, false);
            seasons.set(e.seasonNumber, false);
            ep.monitored = false;
          }
          const id = this.repos.series.insertEpisode(seriesId, ep);
          existing.set(key, { ...ep, id, seriesId });
          if (ep.monitored) added.push(id);
        }
      }
    });
    return added;
  }

  /**
   * Applies season monitoring like Sonarr's `UpdateSeries(series, updateEpisodesToMatchSeason: true)`:
   * a season whose flag changed gets all its episodes set to the same flag.
   */
  applySeasonMonitoring(seriesId: number, seasons: { seasonNumber: number; monitored: boolean }[]): MonitoringChange {
    const change: MonitoringChange = { monitored: [], unmonitored: [] };
    const current = new Map(this.repos.series.seasons(seriesId).map((s) => [s.seasonNumber, s.monitored]));
    tx(this.db, () => {
      for (const s of seasons) {
        const before = current.get(s.seasonNumber);
        if (before === s.monitored) continue;
        this.repos.series.upsertSeason(seriesId, s.seasonNumber, s.monitored);
        for (const e of this.repos.series.episodes(seriesId, s.seasonNumber)) {
          if (e.monitored === s.monitored) continue;
          (s.monitored ? change.monitored : change.unmonitored).push(e.id);
        }
        this.repos.series.setSeasonEpisodesMonitored(seriesId, s.seasonNumber, s.monitored);
      }
    });
    return change;
  }

  /** Sets episode monitoring; returns the ids whose flag actually changed. */
  setEpisodesMonitored(episodeIds: number[], monitored: boolean): MonitoringChange {
    const eps = this.repos.series.episodesByIds(episodeIds);
    const changed = eps.filter((e) => e.monitored !== monitored).map((e) => e.id);
    this.repos.series.setEpisodesMonitored(eps.map((e) => e.id), monitored);
    return monitored ? { monitored: changed, unmonitored: [] } : { monitored: [], unmonitored: changed };
  }

  async deleteSeries(seriesId: number, opts: { deleteFiles: boolean }): Promise<DeleteResult> {
    const series = this.repos.series.get(seriesId);
    if (!series) return { deletedFiles: [], removedFolder: false };
    let result: DeleteResult = { deletedFiles: [], removedFolder: false };
    if (opts.deleteFiles) {
      const files = this.repos.files.episodeFilesBySeries(seriesId);
      result = await this.deleteOwned(series.path, files, `tvdbid-${series.tvdbId}`);
    }
    this.repos.series.delete(seriesId);
    this.log.info(`Series deleted: ${series.title} (deleteFiles=${opts.deleteFiles}, ${result.deletedFiles.length} files)`);
    return result;
  }

  // ------------------------------------------------------------ movies

  async addMovie(input: AddMovieInput): Promise<MovieRow> {
    const { meta } = input;
    const moviePath = input.path?.trim() || buildMoviePath(input.rootFolderPath, meta.title, meta.year, meta.tmdbId);
    const id = this.repos.movies.insert({
      tmdbId: meta.tmdbId,
      imdbId: meta.imdbId,
      title: meta.title,
      originalTitle: meta.originalTitle,
      sortTitle: sortTitle(meta.title),
      titleSlug: String(meta.tmdbId),
      year: meta.year,
      status: meta.status,
      overview: meta.overview,
      runtime: meta.runtime,
      inCinemas: airDateToUtc(meta.releaseDate),
      digitalRelease: airDateToUtc(meta.digitalRelease),
      physicalRelease: airDateToUtc(meta.physicalRelease),
      isAnime: input.isAnime,
      monitored: input.monitored,
      minimumAvailability: input.minimumAvailability,
      qualityProfileId: input.qualityProfileId,
      rootFolderPath: input.rootFolderPath,
      path: moviePath,
      tags: [...new Set(input.tags)],
      posterUrl: meta.posterUrl,
      addedAt: nowIso(),
    });
    this.log.info(`Movie added: ${meta.title} (tmdb ${meta.tmdbId})`);
    return this.repos.movies.get(id)!;
  }

  async deleteMovie(movieId: number, opts: { deleteFiles: boolean }): Promise<DeleteResult> {
    const movie = this.repos.movies.get(movieId);
    if (!movie) return { deletedFiles: [], removedFolder: false };
    let result: DeleteResult = { deletedFiles: [], removedFolder: false };
    if (opts.deleteFiles) {
      const file = this.repos.files.movieFileByMovie(movieId);
      result = await this.deleteOwned(movie.path, file ? [file] : [], `tmdbid-${movie.tmdbId}`);
    }
    this.repos.movies.delete(movieId);
    this.log.info(`Movie deleted: ${movie.title} (deleteFiles=${opts.deleteFiles})`);
    return result;
  }

  // ------------------------------------------------------------ file deletion (safety first)

  private insideAnyRoot(p: string): boolean {
    return this.repos.rootFolders.list().some((r) => isStrictlyInside(r.path, p));
  }

  /**
   * Deletes only:
   *  1. the tracked files AniSeerr owns (not source 'aniworld'), and only when they lie strictly
   *     inside a configured root folder;
   *  2. the item folder recursively, but only when it is a DIRECT child of a root folder and its name
   *     carries our id marker (`[tvdbid-…]` / `[tmdbid-…]`), i.e. a folder AniSeerr created;
   *  otherwise, empty directories left behind (season folders, item folder) inside the root folder.
   * Nothing outside root folders is ever touched. Files of the AniWorld-Downloader are never deleted
   * (PLAN §15): only their rows go away, and a folder that contains such a file is left alone.
   */
  private async deleteOwned(itemPath: string, files: { path: string; source: string }[], marker: string): Promise<DeleteResult> {
    const deletedFiles: string[] = [];
    for (const { path: f, source } of files) {
      if (source === 'aniworld') {
        this.log.info(`Keeping AniWorld-Downloader file: ${f}`);
        continue;
      }
      if (!this.insideAnyRoot(f)) {
        this.log.warn(`Not deleting file outside root folders: ${f}`);
        continue;
      }
      try {
        await fs.promises.rm(f, { force: true });
        deletedFiles.push(f);
      } catch (err) {
        this.log.warn(`Could not delete ${f}`, err);
      }
    }
    let removedFolder = false;
    const foreign = this.repos.files.foreignPaths().filter((p) => p === itemPath || isStrictlyInside(itemPath, p));
    if (foreign.length) {
      this.log.info(`Keeping folder ${itemPath}: it contains ${foreign.length} AniWorld-Downloader file(s)`);
      return { deletedFiles, removedFolder };
    }
    const root = this.repos.rootFolders.containing(itemPath);
    const isDirectChild = !!root && path.dirname(path.resolve(itemPath)) === path.resolve(cleanRootPath(root.path));
    const ownFolder = isDirectChild && path.basename(itemPath).includes(`[${marker}]`) && this.insideAnyRoot(itemPath);
    if (ownFolder) {
      try {
        await fs.promises.rm(itemPath, { recursive: true, force: true });
        removedFolder = true;
      } catch (err) {
        this.log.warn(`Could not delete folder ${itemPath}`, err);
      }
    } else if (this.insideAnyRoot(itemPath)) {
      removedFolder = await this.removeEmptyDirs(itemPath);
    }
    return { deletedFiles, removedFolder };
  }

  /** Removes empty directories bottom-up below and including dir. Returns true if dir itself was removed. */
  private async removeEmptyDirs(dir: string): Promise<boolean> {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    let remaining = entries.length;
    for (const e of entries) {
      if (e.isDirectory() && (await this.removeEmptyDirs(path.join(dir, e.name)))) remaining -= 1;
    }
    if (remaining > 0) return false;
    try {
      await fs.promises.rmdir(dir);
      return true;
    } catch {
      return false;
    }
  }
}
