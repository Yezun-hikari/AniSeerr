/**
 * Imports a finished download and records the file row. Pure file + library work: the job engine
 * owns the state transitions.
 *
 * - Xtream: AniSeerr downloaded the file itself → it is moved into the library (docs/PLAN.md §6.5).
 * - AniWorld: the file belongs to the AniWorld-Downloader and is NEVER moved, renamed, copied or
 *   deleted (PLAN §15). It is registered in place with the path AniSeerr sees; when the downloader's
 *   folders are not mounted (`verified: false`) the downloader's queue status is trusted.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../core/logger.ts';
import type { SourceAdapter } from '../domain/contracts.ts';
import type { JobRow, MediaFileRow } from '../domain/types.ts';
import type { Library } from '../library/index.ts';
import { episodeTargetPath, extensionOf, isInside, movieTargetPath, moveFile } from './files.ts';

export type ImportResult =
  | { ok: true; path: string; size: number }
  /** retryable=false: automatic retries are pointless (e.g. wrong match) – needs manual action. */
  | { ok: false; error: string; retryable: boolean };

interface ImdbAware {
  imdbIdForFile(filePath: string): string | null;
}

function hasImdb(a: unknown): a is ImdbAware {
  return typeof (a as Partial<ImdbAware> | null)?.imdbIdForFile === 'function';
}

const normImdb = (v: string | null | undefined): string | null => (v && v.trim() ? v.trim().toLowerCase() : null);

export interface ImportOptions {
  /** Path relative to the downloader root the file was found under (AniWorld). Default: basename. */
  relativePath?: string | null;
  /**
   * false = the file could not be seen by AniSeerr (downloader folders not mounted); the path may be a
   * placeholder (`aniworld://…`) and the size is 0 unless the file happens to be readable. AniWorld only.
   */
  verified?: boolean;
}

export interface ImporterDeps {
  library: Library;
  sources: readonly SourceAdapter[];
  log: Logger;
}

export class Importer {
  constructor(private readonly deps: ImporterDeps) {}

  /** Imports `filePath` for `job`. Never throws. */
  async importFile(job: JobRow, filePath: string, opts: ImportOptions = {}): Promise<ImportResult> {
    try {
      if (job.source === 'aniworld') return await this.registerInPlace(job, filePath, opts);
      return await this.run(job, filePath);
    } catch (err) {
      return { ok: false, error: `Import fehlgeschlagen: ${(err as Error).message}`, retryable: true };
    }
  }

  private async run(job: JobRow, filePath: string): Promise<ImportResult> {
    const { library } = this.deps;
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile()) return { ok: false, error: `Keine Datei: ${filePath}`, retryable: true };
    } catch {
      return { ok: false, error: `Heruntergeladene Datei nicht gefunden: ${filePath}`, retryable: true };
    }
    const ext = extensionOf(filePath);

    let target: string;
    let base: string;
    let oldFile: MediaFileRow | null;
    if (job.kind === 'movie') {
      const movie = job.movieId !== null ? library.movies.get(job.movieId) : null;
      if (!movie) return { ok: false, error: 'Film existiert nicht mehr in der Bibliothek', retryable: false };
      target = movieTargetPath({ moviePath: movie.path, title: movie.title, year: movie.year, ext });
      base = movie.path;
      oldFile = library.files.movieFileByMovie(movie.id);
    } else {
      const ep = job.episodeId !== null ? library.series.episode(job.episodeId) : null;
      const series = ep ? library.series.get(ep.seriesId) : null;
      if (!ep || !series) return { ok: false, error: 'Episode existiert nicht mehr in der Bibliothek', retryable: false };
      target = episodeTargetPath({
        seriesPath: series.path,
        seriesTitle: series.title,
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        seasonFolder: series.seasonFolder,
        ext,
      });
      base = series.path;
      oldFile = library.files.episodeFileByEpisode(ep.id);
    }

    if (oldFile?.source === 'aniworld' && path.resolve(oldFile.path) === path.resolve(target)) {
      return { ok: false, error: `Zielpfad gehört dem AniWorld-Downloader und wird nicht überschrieben: ${target}`, retryable: false };
    }
    const size = path.resolve(filePath) === path.resolve(target) ? (await fs.stat(target)).size : await moveFile(filePath, target);
    const file = {
      path: target,
      relativePath: path.relative(base, target),
      size,
      source: job.source ?? 'xtream',
      language: job.language,
    };
    if (job.kind === 'movie') library.files.setMovieFile(job.movieId!, file);
    else library.files.setEpisodeFile(job.episodeId!, file);

    await this.removeReplaced(oldFile, target);
    this.deps.log.info(`Imported job ${job.id} → ${target} (${size} bytes)`);
    return { ok: true, path: target, size };
  }

  /**
   * AniWorld: registers the downloader's file where it is. Nothing on disk is changed – not on
   * success, not on an IMDb mismatch, and an older file of the item is only removed when it is
   * an AniSeerr-owned (Xtream) file inside a root folder.
   */
  private async registerInPlace(job: JobRow, filePath: string, opts: ImportOptions): Promise<ImportResult> {
    const { library } = this.deps;
    const verified = opts.verified !== false;
    let size = 0;
    try {
      const st = await fs.stat(filePath);
      if (!st.isFile()) {
        if (verified) return { ok: false, error: `Keine Datei: ${filePath}`, retryable: true };
      } else size = st.size;
    } catch {
      if (verified) return { ok: false, error: `Heruntergeladene Datei nicht gefunden: ${filePath}`, retryable: true };
    }

    let expectedImdb: string | null;
    let oldFile: MediaFileRow | null;
    if (job.kind === 'movie') {
      const movie = job.movieId !== null ? library.movies.get(job.movieId) : null;
      if (!movie) return { ok: false, error: 'Film existiert nicht mehr in der Bibliothek', retryable: false };
      expectedImdb = movie.imdbId;
      oldFile = library.files.movieFileByMovie(movie.id);
    } else {
      const ep = job.episodeId !== null ? library.series.episode(job.episodeId) : null;
      const series = ep ? library.series.get(ep.seriesId) : null;
      if (!ep || !series) return { ok: false, error: 'Episode existiert nicht mehr in der Bibliothek', retryable: false };
      expectedImdb = series.imdbId;
      oldFile = library.files.episodeFileByEpisode(ep.id);
    }

    // The downloader names the folder `[imdbid-tt…]` – a different id means a wrong match (PLAN §6.3).
    const adapter = this.deps.sources.find((s) => s.name === 'aniworld');
    const fileImdb = hasImdb(adapter) ? normImdb(adapter.imdbIdForFile(filePath)) : null;
    const want = normImdb(expectedImdb);
    if (fileImdb && want && fileImdb !== want) {
      this.deps.log.warn(`IMDb mismatch for job ${job.id}: ${fileImdb} != ${want} (${filePath})`);
      return { ok: false, error: `IMDb-ID passt nicht (${fileImdb} ≠ ${want}) – falsche Zuordnung?`, retryable: false };
    }

    const file = {
      path: filePath,
      relativePath: opts.relativePath?.trim() || path.basename(filePath),
      size,
      source: 'aniworld' as const,
      language: job.language,
    };
    if (job.kind === 'movie') library.files.setMovieFile(job.movieId!, file);
    else library.files.setEpisodeFile(job.episodeId!, file);
    await this.removeReplaced(oldFile, filePath);
    this.deps.log.info(`Registered AniWorld file for job ${job.id} in place: ${filePath} (${verified ? `${size} bytes` : 'nicht geprüft'})`);
    return { ok: true, path: filePath, size };
  }

  /**
   * An older file of the same item under another path (e.g. other extension) is replaced. It is only
   * deleted when AniSeerr owns it (not an AniWorld-Downloader file) and it lies inside a root folder.
   */
  private async removeReplaced(oldFile: MediaFileRow | null, newPath: string): Promise<void> {
    if (!oldFile || oldFile.source === 'aniworld') return;
    if (path.resolve(oldFile.path) === path.resolve(newPath)) return;
    const insideRoot = this.deps.library.rootFolders.list().some((r) => isInside(r.path, oldFile.path));
    if (!insideRoot) return;
    await fs.rm(oldFile.path, { force: true }).catch((err: unknown) => this.deps.log.warn(`Could not remove old file ${oldFile.path}`, err));
  }
}
