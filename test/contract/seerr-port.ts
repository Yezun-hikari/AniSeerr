/**
 * Line-by-line ports of the Seerr code that talks to Sonarr/Radarr, so the contract tests replay
 * Seerr's exact call sequences and decision logic against AniSeerr.
 * Source: seerr@f9be068 (github.com/seerr-team/seerr, commit f9be06872644eb780888add2119a27a490bd365c).
 * Only control flow and the fields Seerr reads are kept; logging is dropped.
 */
import type { SeerrAxios } from './harness.ts';

// ------------------------------------------------------------------ response types Seerr declares

/** server/api/servarr/sonarr.ts:L5-L16 */
export interface SonarrSeason {
  seasonNumber: number;
  monitored: boolean;
  statistics?: { previousAiring?: string; episodeFileCount: number; episodeCount: number; totalEpisodeCount: number; sizeOnDisk: number; percentOfEpisodes: number };
}

/** server/api/servarr/sonarr.ts:L17-L31 */
export interface EpisodeResult {
  seriesId: number;
  episodeFileId: number;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string;
  airDateUtc: string;
  overview: string;
  hasFile: boolean;
  monitored: boolean;
  absoluteEpisodeNumber: number;
  unverifiedSceneNumbering: boolean;
  id: number;
}

/** server/api/servarr/sonarr.ts:L33-L90 (subset that matters + index signature for the PUT echo) */
export interface SonarrSeries {
  [k: string]: unknown;
  title: string;
  seasons: SonarrSeason[];
  tvdbId: number;
  titleSlug: string;
  tags: number[];
  monitored: boolean;
  id?: number;
  statistics: { seasonCount: number; episodeFileCount: number; episodeCount: number; totalEpisodeCount: number; sizeOnDisk: number; releaseGroups: string[]; percentOfEpisodes: number };
}

/** server/api/servarr/radarr.ts:L18-L65 */
export interface RadarrMovie {
  [k: string]: unknown;
  id: number;
  title: string;
  isAvailable: boolean;
  monitored: boolean;
  tmdbId: number;
  titleSlug: string;
  hasFile: boolean;
  tags: number[];
  movieFile?: { id: number; movieId: number; size: number; mediaInfo?: { resolution?: string } };
}

/** server/api/servarr/base.ts:L51-L65 + Sonarr/Radarr appendix (sonarr.ts:L112-L116, radarr.ts:L67) */
export interface QueueItem {
  size: number;
  title: string;
  sizeleft: number;
  timeleft: string;
  estimatedCompletionTime: string;
  status: string;
  trackedDownloadStatus: string;
  trackedDownloadState: string;
  downloadId: string;
  protocol: string;
  downloadClient: string;
  indexer: string;
  id: number;
  seriesId?: number;
  episodeId?: number;
  episode?: EpisodeResult;
  movieId?: number;
}

// ------------------------------------------------------------------ ServarrBase (server/api/servarr/base.ts)

export const servarr = {
  /** base.ts:L117-L128 */
  getSystemStatus: async (api: SeerrAxios) => (await api.get<{ version: string; urlBase: string }>('/system/status')).data,
  /** base.ts:L130-L145 (getRolling → plain GET on a cold cache) */
  getProfiles: async (api: SeerrAxios) => (await api.get<{ id: number; name: string }[]>('/qualityProfile')).data,
  /** base.ts:L147-L162 */
  getRootFolders: async (api: SeerrAxios) =>
    (await api.get<{ id: number; path: string; freeSpace: number; totalSpace: number }[]>('/rootfolder')).data,
  /** base.ts:L164-L182 – no paging params, only `records` is read */
  getQueue: async (api: SeerrAxios) =>
    (await api.get<{ records: QueueItem[] }>('/queue', { params: { includeEpisode: true } })).data.records,
  /** base.ts:L184-L195 */
  getTags: async (api: SeerrAxios) => (await api.get<{ id: number; label: string }[]>('/tag')).data,
  /** base.ts:L197-L209 */
  createTag: async (api: SeerrAxios, label: string) => (await api.post<{ id: number; label: string }>('/tag', { label })).data,
  /** base.ts:L211-L230 */
  renameTag: async (api: SeerrAxios, id: number, label: string) => (await api.put<{ id: number; label: string }>(`/tag/${id}`, { id, label })).data,
  /** base.ts:L232-L250 */
  runCommand: async (api: SeerrAxios, name: string, options: Record<string, unknown>) => {
    await api.post('/command', { name, ...options });
  },
  refreshMonitoredDownloads: async (api: SeerrAxios) => servarr.runCommand(api, 'RefreshMonitoredDownloads', {}),
};

// ------------------------------------------------------------------ settings "Test" buttons

/** server/routes/settings/sonarr.ts:L39-L74 */
export async function sonarrSettingsTest(api: SeerrAxios) {
  const systemStatus = await servarr.getSystemStatus(api);
  const sonarrMajorVersion = Number(systemStatus.version.split('.')[0]);
  const urlBase = systemStatus.urlBase;
  const profiles = await servarr.getProfiles(api);
  const folders = await servarr.getRootFolders(api);
  const languageProfiles = sonarrMajorVersion <= 3 ? (await api.get<{ id: number; name: string }[]>('/languageprofile')).data : null;
  const tags = await servarr.getTags(api);
  return { profiles, rootFolders: folders.map((f) => ({ id: f.id, path: f.path })), languageProfiles, tags, urlBase };
}

/** server/routes/settings/radarr.ts:L39-L75 */
export async function radarrSettingsTest(api: SeerrAxios, reqBaseUrl = '') {
  const urlBase = await servarr
    .getSystemStatus(api)
    .then((v) => v.urlBase)
    .catch(() => reqBaseUrl);
  const profiles = await servarr.getProfiles(api);
  const folders = await servarr.getRootFolders(api);
  const tags = await servarr.getTags(api);
  return { profiles, rootFolders: folders.map((f) => ({ id: f.id, path: f.path })), tags, urlBase };
}

// ------------------------------------------------------------------ tag requests

/** server/subscriber/MediaRequestSubscriber.ts:L34-L42 */
export const sanitizeDisplayName = (displayName: string): string =>
  displayName
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/gi, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

/** MediaRequestSubscriber.ts:L406-L449 (Radarr) and L757-L800 (Sonarr): identical logic. */
export async function applyTagRequests(api: SeerrAxios, userId: number, displayName: string, tags: number[]): Promise<number[]> {
  const arrTags = await servarr.getTags(api);
  let userTag = arrTags.find((v) => v.label.startsWith(userId + ' - '));
  if (!userTag) userTag = arrTags.find((v) => v.label.startsWith(userId + '-'));
  if (!userTag) userTag = await servarr.createTag(api, userId + '-' + sanitizeDisplayName(displayName));
  if (userTag.id) {
    if (!tags.find((v) => v === userTag?.id)) tags.push(userTag.id);
  } else {
    throw new Error('Requester has no tag and failed to add one');
  }
  return tags;
}

// ------------------------------------------------------------------ SonarrAPI (server/api/servarr/sonarr.ts)

export interface AddSeriesOptions {
  tvdbid: number;
  title: string;
  profileId: number;
  languageProfileId?: number;
  seasons: number[];
  seasonFolder: boolean;
  rootFolderPath: string;
  tags?: number[];
  seriesType: 'standard' | 'daily' | 'anime';
  monitored?: boolean;
  monitorNewItems?: 'all' | 'none';
  searchNow?: boolean;
}

/** sonarr.ts:L408-L431 */
function buildSeasonList(seasons: number[], existingSeasons?: SonarrSeason[]): SonarrSeason[] {
  if (existingSeasons) {
    return existingSeasons.map((season) => {
      if (seasons.includes(season.seasonNumber)) season.monitored = true;
      return season;
    });
  }
  return seasons.map((seasonNumber) => ({ seasonNumber, monitored: true }));
}

export const sonarrApi = {
  /** sonarr.ts:L121-L131 */
  getSeries: async (api: SeerrAxios) => (await api.get<SonarrSeries[]>('/series')).data,
  /** sonarr.ts:L133-L148 */
  getLibrarySeriesByTvdbId: async (api: SeerrAxios, tvdbId: number) => (await api.get<SonarrSeries[]>('/series', { params: { tvdbId } })).data,
  /** sonarr.ts:L150-L161 */
  getSeriesById: async (api: SeerrAxios, id: number) => (await api.get<SonarrSeries>(`/series/${id}`)).data,
  /** sonarr.ts:L163-L184 */
  getSeriesByTitle: async (api: SeerrAxios, title: string) => {
    const response = await api.get<SonarrSeries[]>('/series/lookup', { params: { term: title } });
    if (!response.data[0]) throw new Error('No series found');
    return response.data;
  },
  /** sonarr.ts:L186-L208 */
  getSeriesByTvdbId: async (api: SeerrAxios, id: number) => {
    const response = await api.get<SonarrSeries[]>('/series/lookup', { params: { term: `tvdb:${id}` } });
    if (!response.data[0]) throw new Error('Series not found');
    return response.data[0];
  },
  /** sonarr.ts:L376-L390 */
  getEpisodes: async (api: SeerrAxios, seriesId: number) => (await api.get<EpisodeResult[]>('/episode', { params: { seriesId } })).data,
  /** sonarr.ts:L392-L406 */
  monitorEpisodes: async (api: SeerrAxios, episodeIds: number[]) => {
    await api.put('/episode/monitor', { episodeIds, monitored: true });
  },
  /** sonarr.ts:L356-L374 (Seerr does not await it; the port returns the promise so tests can) */
  searchSeries: (api: SeerrAxios, seriesId: number) => servarr.runCommand(api, 'MissingEpisodeSearch', { seriesId }),

  /**
   * sonarr.ts:L210-L332. Returns the response object Seerr would store
   * (externalServiceId = id, externalServiceSlug = titleSlug, MediaRequestSubscriber.ts:L832-L839)
   * plus a trace of what happened.
   */
  async addSeries(api: SeerrAxios, options: AddSeriesOptions) {
    const trace: string[] = [];
    let search: Promise<void> | null = null;
    const series = await sonarrApi.getSeriesByTvdbId(api, options.tvdbid);
    trace.push('lookup');
    if (series.id) {
      series.monitored = options.monitored ?? series.monitored;
      series.tags = options.tags ? Array.from(new Set([...series.tags, ...options.tags])) : series.tags;
      series.seasons = buildSeasonList(options.seasons, series.seasons);
      const newSeriesResponse = await api.put<SonarrSeries>('/series', series);
      trace.push('PUT /series');
      if (!newSeriesResponse.data.id) throw new Error('Failed to update series in Sonarr');
      try {
        const episodes = await sonarrApi.getEpisodes(api, newSeriesResponse.data.id);
        trace.push('GET /episode');
        const episodeIdsToMonitor = episodes.filter((ep) => options.seasons.includes(ep.seasonNumber) && !ep.monitored).map((ep) => ep.id);
        if (episodeIdsToMonitor.length > 0) {
          await sonarrApi.monitorEpisodes(api, episodeIdsToMonitor);
          trace.push(`PUT /episode/monitor ${episodeIdsToMonitor.length}`);
        }
      } catch (e) {
        trace.push(`warn: ${(e as Error).message}`);
      }
      if (options.searchNow) {
        search = sonarrApi.searchSeries(api, newSeriesResponse.data.id);
        trace.push('POST /command MissingEpisodeSearch');
      }
      return { series: newSeriesResponse.data, trace, search, created: false };
    }
    const body = {
      tvdbId: options.tvdbid,
      title: options.title,
      qualityProfileId: options.profileId,
      languageProfileId: options.languageProfileId,
      seasons: buildSeasonList(
        options.seasons,
        series.seasons.map((season) => ({ seasonNumber: season.seasonNumber, monitored: false })),
      ),
      tags: options.tags,
      seasonFolder: options.seasonFolder,
      monitored: options.monitored,
      monitorNewItems: options.monitorNewItems,
      rootFolderPath: options.rootFolderPath,
      seriesType: options.seriesType,
      addOptions: { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: options.searchNow },
    };
    const created = await api.post<SonarrSeries>('/series', body);
    trace.push('POST /series');
    if (!created.data.id) throw new Error('Failed to add series to Sonarr');
    return { series: created.data, trace, search, created: true, body };
  },

  /** sonarr.ts:L432-L459 */
  async removeSeries(api: SeerrAxios, tvdbId: number): Promise<'removed' | 'not-in-library' | 'already-removed'> {
    const { id } = await sonarrApi.getSeriesByTvdbId(api, tvdbId);
    if (!id) return 'not-in-library';
    try {
      await api.delete(`/series/${id}`, { params: { deleteFiles: true, addImportExclusion: false } });
      return 'removed';
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) return 'already-removed';
      throw e;
    }
  },
};

// ------------------------------------------------------------------ RadarrAPI (server/api/servarr/radarr.ts)

export interface RadarrMovieOptions {
  title: string;
  qualityProfileId: number;
  minimumAvailability: string;
  tags: number[];
  profileId: number;
  year: number;
  rootFolderPath: string;
  tmdbId: number;
  monitored?: boolean;
  searchNow?: boolean;
}

export const radarrApi = {
  /** radarr.ts:L72-L82 */
  getMovies: async (api: SeerrAxios) => (await api.get<RadarrMovie[]>('/movie')).data,
  /** radarr.ts:L84-L99 */
  getLibraryMoviesByTmdbId: async (api: SeerrAxios, tmdbId: number) => (await api.get<RadarrMovie[]>('/movie', { params: { tmdbId } })).data,
  /** radarr.ts:L101-L111 */
  getMovie: async (api: SeerrAxios, id: number) => (await api.get<RadarrMovie>(`/movie/${id}`)).data,
  /** radarr.ts:L113-L135 */
  getMovieByTmdbId: async (api: SeerrAxios, id: number) => {
    const response = await api.get<RadarrMovie[]>('/movie/lookup', { params: { term: `tmdb:${id}` } });
    if (!response.data[0]) throw new Error('Movie not found');
    return response.data[0];
  },
  /** radarr.ts:L275-L293 */
  searchMovie: (api: SeerrAxios, movieId: number) => servarr.runCommand(api, 'MoviesSearch', { movieIds: [movieId] }),

  /** radarr.ts:L137-L273 */
  async addMovie(api: SeerrAxios, options: RadarrMovieOptions) {
    const trace: string[] = [];
    let search: Promise<void> | null = null;
    const movie = await radarrApi.getMovieByTmdbId(api, options.tmdbId);
    trace.push('lookup');
    if (movie.hasFile) {
      trace.push('hasFile → skip');
      return { movie, trace, search };
    }
    if (movie.id && !movie.monitored) {
      const response = await api.put<RadarrMovie>('/movie', {
        ...movie,
        title: options.title,
        qualityProfileId: options.qualityProfileId,
        profileId: options.profileId,
        titleSlug: options.tmdbId.toString(),
        minimumAvailability: options.minimumAvailability,
        tmdbId: options.tmdbId,
        year: options.year,
        tags: Array.from(new Set([...movie.tags, ...options.tags])),
        rootFolderPath: options.rootFolderPath,
        monitored: options.monitored,
        addOptions: { searchForMovie: options.searchNow },
      });
      trace.push('PUT /movie');
      if (!response.data.monitored) throw new Error('Failed to update existing movie in Radarr');
      if (options.searchNow && response.data.isAvailable) {
        search = radarrApi.searchMovie(api, response.data.id);
        trace.push('POST /command MoviesSearch');
      }
      return { movie: response.data, trace, search };
    }
    if (movie.id) {
      if (options.searchNow && !movie.hasFile && movie.isAvailable) {
        search = radarrApi.searchMovie(api, movie.id);
        trace.push('POST /command MoviesSearch');
      }
      trace.push('already monitored');
      return { movie, trace, search };
    }
    const body = {
      title: options.title,
      qualityProfileId: options.qualityProfileId,
      profileId: options.profileId,
      titleSlug: options.tmdbId.toString(),
      minimumAvailability: options.minimumAvailability,
      tmdbId: options.tmdbId,
      year: options.year,
      rootFolderPath: options.rootFolderPath,
      monitored: options.monitored,
      tags: options.tags,
      addOptions: { searchForMovie: options.searchNow },
    };
    const response = await api.post<RadarrMovie>('/movie', body);
    trace.push('POST /movie');
    if (!response.data.id) throw new Error('Failed to add movie to Radarr');
    return { movie: response.data, trace, search, body };
  },

  /** radarr.ts:L294-L321 */
  async removeMovie(api: SeerrAxios, tmdbId: number): Promise<'removed' | 'not-in-library' | 'already-removed'> {
    const { id } = await radarrApi.getMovieByTmdbId(api, tmdbId);
    if (!id) return 'not-in-library';
    try {
      await api.delete(`/movie/${id}`, { params: { deleteFiles: true, addImportExclusion: false } });
      return 'removed';
    } catch (e) {
      if ((e as { response?: { status?: number } }).response?.status === 404) return 'already-removed';
      throw e;
    }
  },
};

// ------------------------------------------------------------------ download tracker (server/lib/downloadtracker.ts)

export interface DownloadingItem {
  externalId: number | undefined;
  estimatedCompletionTime: Date;
  mediaType: 'movie' | 'tv';
  size: number;
  sizeLeft: number;
  status: string;
  timeLeft: string;
  title: string;
  episode?: EpisodeResult;
  downloadId: string;
}

/** downloadtracker.ts:L87-L102 (Radarr) */
export async function trackRadarr(api: SeerrAxios): Promise<DownloadingItem[]> {
  await servarr.refreshMonitoredDownloads(api);
  const queueItems = await servarr.getQueue(api);
  return queueItems.map((item) => ({
    externalId: item.movieId,
    estimatedCompletionTime: new Date(item.estimatedCompletionTime),
    mediaType: 'movie',
    size: item.size,
    sizeLeft: item.sizeleft,
    status: item.status,
    timeLeft: item.timeleft,
    title: item.title,
    downloadId: item.downloadId,
  }));
}

/** downloadtracker.ts:L165-L181 (Sonarr) */
export async function trackSonarr(api: SeerrAxios): Promise<DownloadingItem[]> {
  await servarr.refreshMonitoredDownloads(api);
  const queueItems = await servarr.getQueue(api);
  return queueItems.map((item) => ({
    externalId: item.seriesId,
    estimatedCompletionTime: new Date(item.estimatedCompletionTime),
    mediaType: 'tv',
    size: item.size,
    sizeLeft: item.sizeleft,
    status: item.status,
    timeLeft: item.timeleft,
    title: item.title,
    episode: item.episode,
    downloadId: item.downloadId,
  }));
}

/** UI progress: src/components/DownloadBlock/index.tsx:L41-L50 */
export const progressPercent = (d: DownloadingItem) => (d.size ? Math.round(((d.size - d.sizeLeft) / d.size) * 100) : 0);

// ------------------------------------------------------------------ scanners

/** server/constants/media.ts:L14-L22 */
export enum MediaStatus {
  UNKNOWN = 1,
  PENDING,
  PROCESSING,
  PARTIALLY_AVAILABLE,
  AVAILABLE,
  BLOCKLISTED,
  DELETED,
}

/**
 * Radarr scan for media Seerr does not know yet (non-4K):
 * server/lib/scanners/radarr/index.ts:L164 (`processing = !hasFile && monitored`) and
 * server/lib/scanners/baseScanner.ts:L248-L262 (new media: skip when !processing && !hasFile,
 * otherwise AVAILABLE when !processing, PROCESSING when processing).
 */
export function radarrScanNewMedia(movie: RadarrMovie): { status: MediaStatus; externalServiceId: number; externalServiceSlug: string } | null {
  const processing = !movie.hasFile && movie.monitored;
  const hasFile = movie.hasFile;
  if (!processing && !hasFile) return null;
  return { status: !processing ? MediaStatus.AVAILABLE : MediaStatus.PROCESSING, externalServiceId: movie.id, externalServiceSlug: movie.titleSlug };
}

export interface TmdbSeasonForScan {
  season_number: number;
  episode_count: number;
}

interface ProcessableSeason {
  seasonNumber: number;
  episodes: number;
  totalEpisodes: number;
  processing: boolean;
}

/**
 * Sonarr scan for a show Seerr does not know yet (non-4K, enableSpecialEpisodes=false):
 * season list from TMDB matched to Sonarr seasons (server/lib/scanners/sonarr/index.ts:L220-L254),
 * zeroing of empty seasons (baseScanner.ts:L345-L349), new-season status (baseScanner.ts:L454-L463),
 * show rollup (baseScanner.ts:L672-L719, new media without DB seasons).
 */
export function sonarrScanNewMedia(series: SonarrSeries, tmdbSeasons: TmdbSeasonForScan[]) {
  const filteredSeasons = tmdbSeasons
    .filter((sn) => sn.season_number !== 0)
    .map((season) => {
      const sonarrSeason = series.seasons.find((s) => s.seasonNumber === season.season_number);
      if (!sonarrSeason) {
        return {
          seasonNumber: season.season_number,
          monitored: false,
          statistics: { episodeFileCount: 0, totalEpisodeCount: season.episode_count },
        } as SonarrSeason;
      }
      return sonarrSeason;
    });
  const processable: ProcessableSeason[] = filteredSeasons.map((season) => {
    const totalAvailableEpisodes = season.statistics?.episodeFileCount ?? 0;
    return {
      seasonNumber: season.seasonNumber,
      episodes: totalAvailableEpisodes,
      totalEpisodes: season.statistics?.totalEpisodeCount ?? 0,
      processing: season.monitored && totalAvailableEpisodes === 0,
    };
  });
  const seasons = new Map<number, MediaStatus>();
  for (const raw of processable) {
    const season = raw.totalEpisodes > 0 ? raw : { ...raw, episodes: 0 };
    seasons.set(
      season.seasonNumber,
      season.totalEpisodes === season.episodes && season.episodes > 0
        ? MediaStatus.AVAILABLE
        : season.episodes > 0
          ? MediaStatus.PARTIALLY_AVAILABLE
          : season.processing
            ? MediaStatus.PROCESSING
            : MediaStatus.UNKNOWN,
    );
  }
  const nonSpecial = [...seasons.entries()].filter(([n]) => n !== 0);
  const forRollup = nonSpecial.filter(([n]) => (processable.find((p) => p.seasonNumber === n)?.totalEpisodes ?? 0) > 0);
  const all = forRollup.length > 0 && forRollup.every(([, s]) => s === MediaStatus.AVAILABLE);
  const status = all
    ? MediaStatus.AVAILABLE
    : [...seasons.values()].some((s) => s === MediaStatus.PARTIALLY_AVAILABLE || s === MediaStatus.AVAILABLE)
      ? MediaStatus.PARTIALLY_AVAILABLE
      : processable.length === 0 || [...seasons.values()].some((s) => s === MediaStatus.PROCESSING)
        ? MediaStatus.PROCESSING
        : MediaStatus.UNKNOWN;
  return { status, seasons, externalServiceId: series.id, externalServiceSlug: series.titleSlug };
}

// ------------------------------------------------------------------ availability sync (server/lib/availabilitySync.ts)

/** availabilitySync.ts:L693-L768 (single non-4K server, no media-server check). */
export async function existsInRadarr(api: SeerrAxios, media: { tmdbId: number; externalServiceId: number }): Promise<boolean> {
  let exists = false;
  try {
    const radarr = await radarrApi.getMovie(api, media.externalServiceId);
    if (radarr && radarr.tmdbId !== media.tmdbId) return false;
    if (radarr && radarr.hasFile) exists = true;
  } catch (ex) {
    if (!(ex as Error).message.includes('404')) exists = true;
  }
  return exists;
}

/** availabilitySync.ts:L770-L857 (single non-4K server). Returns series existence and per-season existence. */
export async function existsInSonarr(
  api: SeerrAxios,
  media: { tvdbId: number; externalServiceId: number; availableSeasons: number[] },
): Promise<{ exists: boolean; seasons: Map<number, boolean> }> {
  let exists = false;
  let preventSeasonSearch = false;
  let cache: SonarrSeason[] | undefined;
  try {
    const sonarr = await sonarrApi.getSeriesById(api, media.externalServiceId);
    if (sonarr && sonarr.tvdbId !== media.tvdbId) return { exists: false, seasons: new Map() };
    if (sonarr) {
      cache = sonarr.seasons;
      if (sonarr.statistics.episodeFileCount > 0) exists = true;
    }
  } catch (ex) {
    if (!(ex as Error).message.includes('404')) {
      exists = true;
      preventSeasonSearch = true;
    }
  }
  const seasons = new Map<number, boolean>();
  if (!preventSeasonSearch) {
    for (const n of media.availableSeasons) {
      // seasonExistsInSonarr, availabilitySync.ts:L859-L897
      const ok = cache?.find(({ seasonNumber, statistics }) => n === seasonNumber && statistics?.episodeFileCount && statistics.episodeFileCount > 0);
      if (ok) seasons.set(n, true);
    }
  }
  return { exists, seasons };
}
