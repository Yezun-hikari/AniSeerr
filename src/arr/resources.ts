/**
 * Resource builders producing the real Sonarr v4 / Radarr v7 JSON shapes
 * (docs/research/sonarr-radarr-api.md §4, fixtures §7). Builders return plain objects;
 * `clean()` (json.ts) strips null/undefined before sending.
 */
import type { MovieMeta, QueueEntry, SeriesMeta } from '../domain/contracts.ts';
import { QUALITY_PROFILES, type EpisodeRow, type Language, type MediaFileRow, type MovieRow, type SeasonRow, type SeriesRow } from '../domain/types.ts';
import { cleanTitle, movieFolderName, seriesFolderName, slugify, sortTitle } from '../library/paths.ts';
import { aggregateSeries, emptySeriesStats, percentOf, type SeasonStats } from '../library/stats.ts';
import { fmtDate, timeSpan, withId } from './json.ts';

export type App = 'sonarr' | 'radarr';
type Obj = Record<string, unknown>;

// ------------------------------------------------------------------ shared bits

export const LANG_ENGLISH = { id: 1, name: 'English' };
export const LANG_GERMAN = { id: 4, name: 'German' };
export const LANG_JAPANESE = { id: 8, name: 'Japanese' };
export const LANG_UNKNOWN = { id: 0, name: 'Unknown' };

/** AniSeerr language → *arr Language. "Sub" means original audio (Japanese for anime). */
export function arrLanguages(lang: Language | null, isAnime: boolean): { id: number; name: string }[] {
  switch (lang) {
    case 'German Dub':
      return [LANG_GERMAN];
    case 'English Dub':
      return [LANG_ENGLISH];
    case 'German Sub':
    case 'English Sub':
      return [isAnime ? LANG_JAPANESE : LANG_UNKNOWN];
    default:
      return [];
  }
}

/** One fixed quality for everything AniSeerr imports (sources do not report it). */
export function quality(app: App): Obj {
  return {
    quality:
      app === 'sonarr'
        ? { id: 3, name: 'WEBDL-1080p', source: 'web', resolution: 1080 }
        : { id: 3, name: 'WEBDL-1080p', source: 'webdl', resolution: 1080, modifier: 'none' },
    revision: { version: 1, real: 0, isRepack: false },
  };
}

function images(posterUrl: string | null): Obj[] {
  return posterUrl ? [{ coverType: 'poster', url: posterUrl, remoteUrl: posterUrl }] : [];
}

/** Lookup results that are not in the library carry `added` = default(DateTime). */
const DEFAULT_DATE = '0001-01-01T00:00:00Z';

// ------------------------------------------------------------------ quality / language profiles

export function qualityProfiles(app: App): Obj[] {
  const q = quality(app).quality as Obj;
  return QUALITY_PROFILES.map(({ id, name }) => {
    const profile: Obj = {
      id,
      name,
      upgradeAllowed: false,
      cutoff: 3,
      items: [{ quality: q, items: [], allowed: true }],
      minFormatScore: 0,
      cutoffFormatScore: 0,
      minUpgradeFormatScore: 1,
      formatItems: [],
    };
    if (app === 'radarr') profile.language = { id: -1, name: 'Any' };
    return profile;
  });
}

export function isQualityProfileId(id: number): boolean {
  return QUALITY_PROFILES.some((p) => p.id === id);
}

export function languageProfiles(): Obj[] {
  return [
    {
      id: 1,
      name: 'Deprecated',
      upgradeAllowed: true,
      cutoff: LANG_ENGLISH,
      languages: [{ language: LANG_ENGLISH, allowed: true }],
    },
  ];
}

// ------------------------------------------------------------------ series (Sonarr)

export type StatsMode =
  /** GET /series/{id}: statistics always (zeros if no episode rows), season stats where a row exists */
  | 'single'
  /** GET /series: statistics only if the series has episode rows */
  | 'list'
  /** lookup: zero statistics (no releaseGroups), no season stats */
  | 'lookup'
  /** embedded (queue includeSeries): no statistics at all */
  | 'none';

function seasonStatsResource(s: SeasonStats): Obj {
  return {
    nextAiring: fmtDate(s.nextAiring),
    previousAiring: fmtDate(s.previousAiring),
    episodeFileCount: s.episodeFileCount,
    episodeCount: s.episodeCount,
    totalEpisodeCount: s.totalEpisodeCount,
    sizeOnDisk: s.sizeOnDisk,
    releaseGroups: [],
    percentOfEpisodes: percentOf(s.episodeFileCount, s.episodeCount),
  };
}

function seriesStatsResource(s: ReturnType<typeof aggregateSeries>, withReleaseGroups: boolean): Obj {
  return {
    seasonCount: s.seasonCount,
    episodeFileCount: s.episodeFileCount,
    episodeCount: s.episodeCount,
    totalEpisodeCount: s.totalEpisodeCount,
    sizeOnDisk: s.sizeOnDisk,
    releaseGroups: withReleaseGroups ? [] : undefined,
    percentOfEpisodes: s.percentOfEpisodes,
  };
}

export interface SeriesResourceInput {
  series: SeriesRow;
  seasons: SeasonRow[];
  /** Season stats rows of this series (empty map = no episode rows). */
  seasonStats: Map<number, SeasonStats>;
  mode: StatsMode;
}

export function seriesResource({ series: s, seasons, seasonStats, mode }: SeriesResourceInput): Obj {
  const seasonNumbers = seasons.map((x) => x.seasonNumber);
  const rows = [...seasonStats.values()];
  const agg = rows.length ? aggregateSeries(rows, seasonNumbers) : emptySeriesStats(seasonNumbers);
  const withSeasonStats = mode === 'single' || mode === 'list';
  let statistics: Obj | undefined;
  if (mode === 'single') statistics = seriesStatsResource(agg, true);
  else if (mode === 'list' && rows.length) statistics = seriesStatsResource(agg, true);
  else if (mode === 'lookup') statistics = seriesStatsResource(emptySeriesStats(seasonNumbers), false);
  const lookup = mode === 'lookup';
  const libraryStats = withSeasonStats && rows.length > 0;

  return withId(s.id, {
    title: s.title,
    alternateTitles: lookup ? undefined : [],
    sortTitle: s.sortTitle,
    status: s.status,
    ended: s.status === 'ended',
    overview: s.overview,
    nextAiring: libraryStats ? fmtDate(agg.nextAiring) : undefined,
    previousAiring: libraryStats ? fmtDate(agg.previousAiring) : undefined,
    network: s.network,
    images: images(s.posterUrl),
    originalLanguage: s.isAnime ? LANG_JAPANESE : LANG_ENGLISH,
    remotePoster: lookup ? s.posterUrl : undefined,
    seasons: seasons.map((season) => {
      const st = withSeasonStats ? seasonStats.get(season.seasonNumber) : undefined;
      return { seasonNumber: season.seasonNumber, monitored: season.monitored, statistics: st ? seasonStatsResource(st) : undefined };
    }),
    year: s.year,
    path: s.path,
    qualityProfileId: s.qualityProfileId,
    seasonFolder: s.seasonFolder,
    monitored: s.monitored,
    monitorNewItems: s.monitorNewItems,
    useSceneNumbering: false,
    runtime: s.runtime,
    tvdbId: s.tvdbId,
    tvRageId: 0,
    tvMazeId: 0,
    tmdbId: s.tmdbId ?? 0,
    firstAired: fmtDate(s.firstAired),
    lastAired: libraryStats ? fmtDate(agg.lastAired) : undefined,
    seriesType: s.seriesType,
    cleanTitle: cleanTitle(s.title),
    imdbId: s.imdbId,
    titleSlug: s.titleSlug,
    rootFolderPath: s.rootFolderPath,
    folder: lookup ? s.path.split(/[\\/]/).pop() : undefined,
    genres: [],
    tags: s.tags,
    added: fmtDate(s.addedAt),
    ratings: { votes: 0, value: 0 },
    statistics,
    languageProfileId: 1,
  });
}

/** Lookup result for a series NOT in the library: no id, no path, seasons without statistics, zero statistics. */
export function seriesLookupFromMeta(meta: SeriesMeta, tvdbId: number, isAnime: boolean): Obj {
  const seasons = [...meta.seasons].sort((a, b) => a.seasonNumber - b.seasonNumber);
  return {
    title: meta.title,
    sortTitle: sortTitle(meta.title),
    status: meta.status,
    ended: meta.status === 'ended',
    overview: meta.overview,
    network: meta.network,
    images: images(meta.posterUrl),
    originalLanguage: isAnime ? LANG_JAPANESE : LANG_ENGLISH,
    remotePoster: meta.posterUrl,
    seasons: seasons.map((s) => ({ seasonNumber: s.seasonNumber, monitored: s.seasonNumber > 0 })),
    year: meta.year,
    qualityProfileId: 0,
    seasonFolder: false,
    monitored: false,
    monitorNewItems: 'all',
    useSceneNumbering: false,
    runtime: meta.runtime,
    tvdbId,
    tvRageId: 0,
    tvMazeId: 0,
    tmdbId: meta.tmdbId,
    firstAired: fmtDate(meta.firstAired),
    seriesType: 'standard',
    cleanTitle: cleanTitle(meta.title),
    imdbId: meta.imdbId,
    titleSlug: slugify(meta.title),
    folder: seriesFolderName(meta.title, meta.year, tvdbId),
    genres: meta.genres,
    tags: [],
    added: DEFAULT_DATE,
    ratings: { votes: 0, value: 0 },
    statistics: seriesStatsResource(emptySeriesStats(seasons.map((s) => s.seasonNumber)), false),
    languageProfileId: 1,
  };
}

// ------------------------------------------------------------------ episodes (Sonarr)

export function episodeResource(e: EpisodeRow, fileId: number | null, runtime: number, extra: { series?: Obj; episodeFile?: Obj } = {}): Obj {
  return withId(e.id, {
    seriesId: e.seriesId,
    tvdbId: 0,
    episodeFileId: fileId ?? 0,
    seasonNumber: e.seasonNumber,
    episodeNumber: e.episodeNumber,
    title: e.title,
    airDate: e.airDate,
    airDateUtc: fmtDate(e.airDateUtc),
    runtime,
    overview: e.overview,
    episodeFile: extra.episodeFile,
    hasFile: !!fileId,
    monitored: e.monitored,
    absoluteEpisodeNumber: e.absoluteEpisodeNumber,
    unverifiedSceneNumbering: false,
    series: extra.series,
  });
}

export function episodeFileResource(f: MediaFileRow & { seriesId: number; seasonNumber: number }, isAnime: boolean): Obj {
  return withId(f.id, {
    seriesId: f.seriesId,
    seasonNumber: f.seasonNumber,
    relativePath: f.relativePath,
    path: f.path,
    size: f.size,
    dateAdded: fmtDate(f.addedAt),
    releaseGroup: f.source === 'aniworld' ? 'AniWorld' : 'Xtream',
    languages: arrLanguages(f.language, isAnime),
    quality: quality('sonarr'),
    customFormats: [],
    customFormatScore: 0,
    indexerFlags: 0,
    releaseType: 'singleEpisode',
    qualityCutoffNotMet: false,
  });
}

// ------------------------------------------------------------------ movies (Radarr)

function addDays(iso: string, days: number): string {
  return new Date(new Date(iso).getTime() + days * 86_400_000).toISOString();
}

/** Radarr Movie.GetReleaseDate: min(physical, digital); else inCinemas + 90 days. */
export function releaseDate(m: Pick<MovieRow, 'inCinemas' | 'physicalRelease' | 'digitalRelease'>): string | null {
  const dates = [m.physicalRelease, m.digitalRelease].filter((d): d is string => !!d && !Number.isNaN(new Date(d).getTime()));
  if (dates.length) return dates.reduce((a, b) => (new Date(a) < new Date(b) ? a : b));
  return m.inCinemas ? addDays(m.inCinemas, 90) : null;
}

/** Radarr Movie.IsAvailable (sonarr-radarr-api.md §4.9), availability delay 0. */
export function isAvailable(
  m: Pick<MovieRow, 'minimumAvailability' | 'inCinemas' | 'physicalRelease' | 'digitalRelease'>,
  now: Date = new Date(),
): boolean {
  if (m.minimumAvailability === 'tba' || m.minimumAvailability === 'announced') return true;
  const date = m.minimumAvailability === 'inCinemas' && m.inCinemas ? m.inCinemas : releaseDate(m);
  if (!date) return false;
  return now.getTime() >= new Date(date).getTime();
}

export function movieFileResource(f: MediaFileRow, isAnime: boolean): Obj {
  return withId(f.id, {
    movieId: f.ownerId,
    relativePath: f.relativePath,
    path: f.path,
    size: f.size,
    dateAdded: fmtDate(f.addedAt),
    releaseGroup: f.source === 'aniworld' ? 'AniWorld' : 'Xtream',
    edition: '',
    languages: arrLanguages(f.language, isAnime),
    quality: quality('radarr'),
    customFormats: [],
    customFormatScore: 0,
    indexerFlags: 0,
    qualityCutoffNotMet: false,
  });
}

export type MovieMode = 'controller' | 'lookup' | 'embedded';

/** MovieResource for a library movie. `controller` adds hasFile/sizeOnDisk/statistics (MovieController only). */
export function movieResource(m: MovieRow, file: MediaFileRow | null, mode: MovieMode, now: Date = new Date()): Obj {
  const ctl = mode === 'controller';
  const size = file?.size ?? 0;
  return withId(m.id, {
    title: m.title,
    originalTitle: m.originalTitle ?? m.title,
    originalLanguage: m.isAnime ? LANG_JAPANESE : LANG_ENGLISH,
    alternateTitles: [],
    secondaryYearSourceId: 0,
    sortTitle: m.sortTitle,
    sizeOnDisk: ctl ? size : undefined,
    status: m.status,
    overview: m.overview,
    inCinemas: fmtDate(m.inCinemas),
    physicalRelease: fmtDate(m.physicalRelease),
    digitalRelease: fmtDate(m.digitalRelease),
    releaseDate: fmtDate(releaseDate(m)),
    images: images(m.posterUrl),
    website: mode === 'lookup' ? '' : undefined,
    remotePoster: mode === 'lookup' ? m.posterUrl : undefined,
    year: m.year,
    path: m.path,
    qualityProfileId: m.qualityProfileId,
    hasFile: ctl ? !!file : undefined,
    movieFileId: file?.id ?? 0,
    monitored: m.monitored,
    minimumAvailability: m.minimumAvailability,
    isAvailable: isAvailable(m, now),
    folderName: m.path,
    runtime: m.runtime,
    cleanTitle: cleanTitle(m.title),
    imdbId: m.imdbId,
    tmdbId: m.tmdbId,
    titleSlug: m.titleSlug,
    rootFolderPath: m.rootFolderPath,
    folder: mode === 'lookup' ? m.path.split(/[\\/]/).pop() : undefined,
    genres: [],
    keywords: [],
    tags: m.tags,
    added: fmtDate(m.addedAt),
    ratings: { tmdb: { votes: 0, value: 0, type: 'user' } },
    movieFile: file ? movieFileResource(file, m.isAnime) : undefined,
    popularity: 0,
    statistics: ctl
      ? {
          movieFileCount: file ? 1 : 0,
          sizeOnDisk: size,
          releaseGroups: [],
          movieFileQualities: file ? [quality('radarr').quality] : [],
        }
      : undefined,
  });
}

/** Lookup result for a movie NOT in the library (sonarr-radarr-api.md §7.12): no id/path/hasFile, monitored false, tba. */
export function movieLookupFromMeta(meta: MovieMeta, isAnime: boolean): Obj {
  const dates = {
    inCinemas: meta.releaseDate ? `${meta.releaseDate}T00:00:00Z` : null,
    physicalRelease: meta.physicalRelease ? `${meta.physicalRelease}T00:00:00Z` : null,
    digitalRelease: meta.digitalRelease ? `${meta.digitalRelease}T00:00:00Z` : null,
  };
  return {
    title: meta.title,
    originalTitle: meta.originalTitle ?? meta.title,
    originalLanguage: isAnime ? LANG_JAPANESE : LANG_ENGLISH,
    alternateTitles: [],
    secondaryYearSourceId: 0,
    sortTitle: sortTitle(meta.title),
    status: meta.status,
    overview: meta.overview,
    inCinemas: fmtDate(dates.inCinemas),
    physicalRelease: fmtDate(dates.physicalRelease),
    digitalRelease: fmtDate(dates.digitalRelease),
    releaseDate: fmtDate(releaseDate(dates)),
    images: images(meta.posterUrl),
    website: '',
    remotePoster: meta.posterUrl,
    year: meta.year,
    qualityProfileId: 0,
    movieFileId: 0,
    monitored: false,
    minimumAvailability: 'tba',
    isAvailable: true,
    folderName: '',
    runtime: meta.runtime,
    cleanTitle: cleanTitle(meta.title),
    imdbId: meta.imdbId,
    tmdbId: meta.tmdbId,
    titleSlug: String(meta.tmdbId),
    folder: movieFolderName(meta.title, meta.year, meta.tmdbId),
    genres: meta.genres,
    keywords: [],
    tags: [],
    added: DEFAULT_DATE,
    ratings: { tmdb: { votes: 0, value: 0, type: 'user' } },
    popularity: 0,
  };
}

// ------------------------------------------------------------------ queue

/** Job state → QueueResource status fields (docs/PLAN.md §5 table). */
export function queueStatus(entry: QueueEntry): { status: string; trackedDownloadStatus: string; trackedDownloadState: string } {
  switch (entry.state) {
    case 'downloading':
      return { status: 'downloading', trackedDownloadStatus: 'ok', trackedDownloadState: 'downloading' };
    case 'importing':
      return { status: 'completed', trackedDownloadStatus: 'ok', trackedDownloadState: 'importing' };
    case 'failed':
      return { status: 'failed', trackedDownloadStatus: 'error', trackedDownloadState: 'failed' };
    case 'queued':
    default:
      return { status: 'queued', trackedDownloadStatus: 'ok', trackedDownloadState: 'downloading' };
  }
}

export function downloadClientName(source: QueueEntry['source']): string {
  if (source === 'xtream') return 'AniSeerr (Xtream)';
  if (source === 'aniworld') return 'AniSeerr (AniWorld)';
  return 'AniSeerr';
}

export interface QueueEmbeds {
  episode?: EpisodeRow | null;
  episodeObj?: Obj;
  series?: Obj;
  movie?: Obj;
  episodeHasFile?: boolean;
}

export function queueResource(app: App, e: QueueEntry, embeds: QueueEmbeds, now: Date = new Date()): Obj {
  const st = queueStatus(e);
  const eta = e.etaAt ?? (e.timeleftSeconds !== null ? new Date(now.getTime() + e.timeleftSeconds * 1000).toISOString() : null);
  const common: Obj = {
    languages: [],
    quality: quality(app),
    customFormats: [],
    customFormatScore: 0,
    size: e.sizeBytes,
    title: e.title,
    estimatedCompletionTime: fmtDate(eta),
    added: fmtDate(e.addedAt),
    status: st.status,
    trackedDownloadStatus: st.trackedDownloadStatus,
    trackedDownloadState: st.trackedDownloadState,
    statusMessages: e.errorMessage ? [{ title: e.title, messages: [e.errorMessage] }] : [],
    errorMessage: e.errorMessage,
    downloadId: e.downloadId,
    protocol: 'unknown',
    downloadClient: downloadClientName(e.source),
    downloadClientHasPostImportCategory: false,
    indexer: e.source === 'xtream' ? 'Xtream' : e.source === 'aniworld' ? 'AniWorld' : undefined,
  };
  if (app === 'sonarr') {
    return withId(e.jobId, {
      seriesId: e.seriesId,
      episodeId: e.episodeId,
      seasonNumber: embeds.episode?.seasonNumber,
      series: embeds.series,
      episode: embeds.episodeObj,
      ...common,
      episodeHasFile: embeds.episodeHasFile ?? false,
      sizeleft: e.sizeLeftBytes,
      timeleft: timeSpan(e.timeleftSeconds),
    });
  }
  return withId(e.jobId, {
    movieId: e.movieId,
    movie: embeds.movie,
    ...common,
    sizeleft: e.sizeLeftBytes,
    timeleft: timeSpan(e.timeleftSeconds),
  });
}

// ------------------------------------------------------------------ commands

export interface CommandRow {
  id: number;
  app: App;
  name: string;
  body: Obj;
  status: string;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export function commandResource(c: CommandRow, commandName: string): Obj {
  const result = c.status === 'completed' ? 'successful' : c.status === 'failed' ? 'unsuccessful' : 'unknown';
  const duration =
    c.startedAt && c.endedAt ? timeSpan((new Date(c.endedAt).getTime() - new Date(c.startedAt).getTime()) / 1000) : undefined;
  return withId(c.id, {
    name: c.name,
    commandName,
    message: c.status === 'completed' ? 'Completed' : undefined,
    body: c.body,
    priority: 'normal',
    status: c.status,
    result,
    queued: fmtDate(c.queuedAt),
    started: fmtDate(c.startedAt),
    ended: fmtDate(c.endedAt),
    duration,
    trigger: 'manual',
    stateChangeTime: fmtDate(c.startedAt ?? c.endedAt),
    sendUpdatesToClient: true,
    updateScheduledTask: true,
  });
}
