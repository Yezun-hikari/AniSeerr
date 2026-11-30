/** Glue between repositories and resource builders. */
import type { EpisodeRow, MovieRow, SeriesRow } from '../domain/types.ts';
import type { ArrContext } from './index.ts';
import { episodeFileResource, episodeResource, movieResource, seriesResource, type MovieMode, type StatsMode } from './resources.ts';

type Obj = Record<string, unknown>;

export function seriesView(ctx: ArrContext, series: SeriesRow, mode: StatsMode): Obj {
  const lib = ctx.deps.library;
  const stats = mode === 'single' || mode === 'list' ? (lib.series.seasonStats(series.id, ctx.now()).get(series.id) ?? new Map()) : new Map();
  return seriesResource({ series, seasons: lib.series.seasons(series.id), seasonStats: stats, mode });
}

/** All series with one stats query (GET /series). */
export function seriesListView(ctx: ArrContext, list: SeriesRow[]): Obj[] {
  const lib = ctx.deps.library;
  const stats = lib.series.seasonStats(undefined, ctx.now());
  const seasons = lib.series.allSeasons();
  return list.map((s) =>
    seriesResource({ series: s, seasons: seasons.get(s.id) ?? [], seasonStats: stats.get(s.id) ?? new Map(), mode: 'list' }),
  );
}

export interface EpisodeViewOptions {
  includeSeries?: boolean;
  includeEpisodeFile?: boolean;
}

export function episodeViews(ctx: ArrContext, episodes: EpisodeRow[], opts: EpisodeViewOptions = {}): Obj[] {
  const lib = ctx.deps.library;
  const seriesCache = new Map<number, { row: SeriesRow | null; fileIds: Map<number, number>; res?: Obj }>();
  const info = (seriesId: number) => {
    let c = seriesCache.get(seriesId);
    if (!c) {
      c = { row: lib.series.get(seriesId), fileIds: lib.files.episodeFileIdsBySeries(seriesId) };
      seriesCache.set(seriesId, c);
    }
    return c;
  };
  return episodes.map((e) => {
    const c = info(e.seriesId);
    const fileId = c.fileIds.get(e.id) ?? null;
    let series: Obj | undefined;
    if (opts.includeSeries && c.row) {
      c.res ??= seriesView(ctx, c.row, 'none');
      series = c.res;
    }
    let episodeFile: Obj | undefined;
    if (opts.includeEpisodeFile && fileId) {
      const f = lib.files.episodeFile(fileId);
      if (f) episodeFile = episodeFileResource(f, c.row?.isAnime ?? false);
    }
    return episodeResource(e, fileId, c.row?.runtime ?? 0, { series, episodeFile });
  });
}

export function movieView(ctx: ArrContext, movie: MovieRow, mode: MovieMode): Obj {
  return movieResource(movie, ctx.deps.library.files.movieFileByMovie(movie.id), mode, ctx.now());
}

export function movieListView(ctx: ArrContext, list: MovieRow[]): Obj[] {
  const files = ctx.deps.library.files.allMovieFiles();
  const now = ctx.now();
  return list.map((m) => movieResource(m, files.get(m.id) ?? null, 'controller', now));
}

/** Seerr user for jobs: the last Seerr tag on the item (Seerr appends the requester's tag). */
export function userFromTags(ctx: ArrContext, tags: number[]): number | null {
  return ctx.deps.library.seerrUsers.userFromTags(tags);
}

/** Episodes that jobs should fetch: monitored, no file, aired (air date known and not in the future, 1 day slack). */
export function wantedAired(ctx: ArrContext, seriesId: number, seasonNumber?: number): number[] {
  const lib = ctx.deps.library;
  const ids = lib.series.wantedEpisodeIds(seriesId, seasonNumber);
  return filterAired(ctx, ids);
}

export function filterAired(ctx: ArrContext, episodeIds: number[]): number[] {
  if (!episodeIds.length) return [];
  const limit = ctx.now().getTime() + 86_400_000;
  return ctx.deps.library.series
    .episodesByIds(episodeIds)
    .filter((e) => e.airDateUtc !== null && new Date(e.airDateUtc).getTime() <= limit)
    .map((e) => e.id);
}

/** Of the given episodes: those without a file. */
export function withoutFile(ctx: ArrContext, episodeIds: number[]): number[] {
  const lib = ctx.deps.library;
  return episodeIds.filter((id) => !lib.files.episodeFileByEpisode(id));
}
