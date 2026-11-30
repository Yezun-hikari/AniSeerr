/**
 * Library module: repositories over the SQLite schema + LibraryService.
 *
 *   const library = createLibrary(db, { metadata, log });
 *   library.rootFolders.seedDefaults(appEnv.defaultRootFolders);
 */
import type { Db } from '../core/db.ts';
import type { Logger } from '../core/logger.ts';
import type { MetadataProvider } from '../domain/contracts.ts';
import { FileRepo } from './fileRepo.ts';
import { LibraryService } from './libraryService.ts';
import { MatchOverrideRepo } from './matchOverrideRepo.ts';
import { MovieRepo } from './movieRepo.ts';
import { RootFolderRepo } from './rootFolderRepo.ts';
import { SeerrUserRepo } from './seerrUserRepo.ts';
import { SeriesRepo } from './seriesRepo.ts';
import { TagRepo } from './tagRepo.ts';

export interface Library {
  series: SeriesRepo;
  movies: MovieRepo;
  files: FileRepo;
  tags: TagRepo;
  rootFolders: RootFolderRepo;
  seerrUsers: SeerrUserRepo;
  overrides: MatchOverrideRepo;
  service: LibraryService;
}

export function createLibrary(db: Db, deps: { metadata: MetadataProvider; log: Logger }): Library {
  const series = new SeriesRepo(db);
  const movies = new MovieRepo(db);
  const files = new FileRepo(db);
  const tags = new TagRepo(db);
  const rootFolders = new RootFolderRepo(db);
  const seerrUsers = new SeerrUserRepo(db, tags);
  const overrides = new MatchOverrideRepo(db);
  const service = new LibraryService(db, { series, movies, files, rootFolders }, deps.metadata, deps.log);
  return { series, movies, files, tags, rootFolders, seerrUsers, overrides, service };
}

export { FileRepo, LibraryService, MatchOverrideRepo, MovieRepo, RootFolderRepo, SeerrUserRepo, SeriesRepo, TagRepo };
export type { EpisodeFileWithEpisode, NewMediaFile } from './fileRepo.ts';
export type { AddMovieInput, AddSeriesInput, DeleteResult, MonitoringChange } from './libraryService.ts';
export { airDateToUtc } from './libraryService.ts';
export type { MatchOverrideRow, MediaKind } from './matchOverrideRepo.ts';
export type { MovieStats } from './movieRepo.ts';
export * from './paths.ts';
export type { DiskInfo } from './rootFolderRepo.ts';
export { cleanRootPath } from './rootFolderRepo.ts';
export type { SeerrUserRow } from './seerrUserRepo.ts';
export * from './stats.ts';
