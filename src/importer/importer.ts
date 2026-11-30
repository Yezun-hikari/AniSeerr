/**
 * Moves a finished download into the library (docs/PLAN.md §6.5) and records the file row.
 * Pure file + library work: the job engine owns the state transitions.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../core/logger.ts';
import type { SourceAdapter } from '../domain/contracts.ts';
import type { JobRow } from '../domain/types.ts';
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

export interface ImporterDeps {
  library: Library;
  sources: readonly SourceAdapter[];
  log: Logger;
}

export class Importer {
  constructor(private readonly deps: ImporterDeps) {}

  /** Imports `filePath` for `job`. Never throws. */
  async importFile(job: JobRow, filePath: string): Promise<ImportResult> {
    try {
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
    let expectedImdb: string | null;
    let oldFile: { path: string } | null;
    if (job.kind === 'movie') {
      const movie = job.movieId !== null ? library.movies.get(job.movieId) : null;
      if (!movie) return { ok: false, error: 'Film existiert nicht mehr in der Bibliothek', retryable: false };
      target = movieTargetPath({ moviePath: movie.path, title: movie.title, year: movie.year, ext });
      base = movie.path;
      expectedImdb = movie.imdbId;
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
      expectedImdb = series.imdbId;
      oldFile = library.files.episodeFileByEpisode(ep.id);
    }

    // AniWorld: the downloader names the folder `[imdbid-tt…]` – a different id means a wrong match (PLAN §6.3).
    if (job.source === 'aniworld') {
      const adapter = this.deps.sources.find((s) => s.name === 'aniworld');
      const fileImdb = hasImdb(adapter) ? normImdb(adapter.imdbIdForFile(filePath)) : null;
      const want = normImdb(expectedImdb);
      if (fileImdb && want && fileImdb !== want) {
        this.deps.log.warn(`IMDb mismatch for job ${job.id}: ${fileImdb} != ${want} (${filePath})`);
        return { ok: false, error: `IMDb-ID passt nicht (${fileImdb} ≠ ${want}) – falsche Zuordnung?`, retryable: false };
      }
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

    // An older file of the same item under another name (e.g. other extension) is replaced –
    // only deleted when it lies inside a configured root folder.
    if (oldFile && path.resolve(oldFile.path) !== path.resolve(target)) {
      const insideRoot = library.rootFolders.list().some((r) => isInside(r.path, oldFile.path));
      if (insideRoot) {
        await fs.rm(oldFile.path, { force: true }).catch((err: unknown) => this.deps.log.warn(`Could not remove old file ${oldFile.path}`, err));
      }
    }
    this.deps.log.info(`Imported job ${job.id} → ${target} (${size} bytes)`);
    return { ok: true, path: target, size };
  }
}
