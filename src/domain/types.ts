/**
 * Shared domain types. All modules import from here; nobody redefines these.
 * See docs/PLAN.md §5 (state machine) and §7 (data model).
 */

// ---------------------------------------------------------------- languages

/** Languages as the AniWorld-Downloader names them (docs/research/aniworld-downloader.md §6.3). */
export const LANGUAGES = ['German Dub', 'German Sub', 'English Sub', 'English Dub'] as const;
export type Language = (typeof LANGUAGES)[number];

/** Ordered preference list, first = most wanted. */
export type LanguagePrefs = Language[];

/**
 * Seerr has no language field, so the requester picks the language as quality profile:
 * id 1 = "Any" (configured preference lists), id 2.. = exactly one language.
 * The ids are stored per series/movie: only append to LANGUAGES, never reorder.
 */
export const ANY_PROFILE_ID = 1;
export const QUALITY_PROFILES: readonly { id: number; name: string; language: Language | null }[] = [
  { id: ANY_PROFILE_ID, name: 'Any', language: null },
  ...LANGUAGES.map((language, i) => ({ id: i + 2, name: language, language })),
];

export type MediaCategory = 'anime' | 'series' | 'movie';

// ---------------------------------------------------------------- sources

export const SOURCES = ['xtream', 'aniworld'] as const;
export type SourceName = (typeof SOURCES)[number];

/** AniWorld-Downloader site keys (docs/research/aniworld-downloader.md §6.1). */
export const ANIWORLD_SERIES_SITES = ['aniworld', 'sto', 'burningseries', 'kinox', 'moflix'] as const;
export const ANIWORLD_MOVIE_SITES = ['megakino', 'filmpalast', 'filmo', 'moflix', 'kinox'] as const;
export type AniworldSite = (typeof ANIWORLD_SERIES_SITES)[number] | (typeof ANIWORLD_MOVIE_SITES)[number];

// ---------------------------------------------------------------- jobs

export const JOB_STATES = [
  'requested',
  'searching',
  'found',
  'not_found',
  'queued',
  'downloading',
  'importing',
  'imported',
  'failed',
  'cancelled',
] as const;
export type JobState = (typeof JOB_STATES)[number];

/** States reported in the *arr /queue. */
export const QUEUE_VISIBLE_STATES: readonly JobState[] = ['queued', 'downloading', 'importing', 'failed'];
/** States in which a job is still being worked on. */
export const ACTIVE_STATES: readonly JobState[] = ['requested', 'searching', 'found', 'queued', 'downloading', 'importing'];

export type JobKind = 'movie' | 'episode';

/**
 * Where a job's content comes from. Stored as JSON in jobs.source_ref / match_overrides.ref.
 * Adapters own the shape of their refs.
 */
export type SourceRef = XtreamMovieRef | XtreamEpisodeRef | AniworldEpisodeRef | AniworldMovieRef;

export interface XtreamMovieRef {
  source: 'xtream';
  kind: 'movie';
  streamId: number;
  containerExtension: string;
  categoryId?: string | null;
  name?: string;
}
export interface XtreamEpisodeRef {
  source: 'xtream';
  kind: 'episode';
  seriesId: number;
  episodeId: string;
  containerExtension: string;
  categoryId?: string | null;
  name?: string;
}
export interface AniworldEpisodeRef {
  source: 'aniworld';
  kind: 'episode';
  site: AniworldSite;
  seriesUrl: string;
  episodeUrl: string;
  /** Season/episode on the site (may differ from TMDB numbering). */
  siteSeason: number;
  siteEpisode: number;
}
/** Identifies one source for download fallback: 'xtream' or 'aniworld:<site>'. */
export function sourceKey(ref: { source: 'xtream' } | { source: 'aniworld'; site: AniworldSite }): string {
  return ref.source === 'aniworld' ? `aniworld:${ref.site}` : ref.source;
}

export interface AniworldMovieRef {
  source: 'aniworld';
  kind: 'movie';
  site: AniworldSite;
  seriesUrl: string;
  /** URL passed as "episode" to /api/download (for movie sites this is the movie URL). */
  episodeUrl: string;
}

export interface JobRow {
  id: number;
  kind: JobKind;
  movieId: number | null;
  episodeId: number | null;
  state: JobState;
  source: SourceName | null;
  sourceRef: SourceRef | null;
  language: Language | null;
  seerrUserId: number | null;
  attempts: number;
  lastError: string | null;
  downloadId: string | null;
  bytesTotal: number | null;
  bytesDone: number | null;
  /** Estimated completion (ISO) if known. */
  etaAt: string | null;
  nextAttemptAt: string | null;
  /** First time the job went to not_found (auto re-search stops 14 days later). */
  notFoundSince: string | null;
  /**
   * Source keys (see sourceKey) whose download failed in the current attempt; the next search skips
   * them so the next source/site in priority order is tried. Cleared when an attempt fails for good.
   */
  failedSources: string[];
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------- library

export type SeriesType = 'standard' | 'daily' | 'anime';
export type MinimumAvailability = 'tba' | 'announced' | 'inCinemas' | 'released';

export interface SeriesRow {
  id: number;
  tvdbId: number;
  tmdbId: number | null;
  imdbId: string | null;
  title: string;
  sortTitle: string;
  titleSlug: string;
  year: number;
  status: string; // TMDB-derived: continuing | ended | upcoming
  overview: string | null;
  network: string | null;
  runtime: number;
  firstAired: string | null;
  seriesType: SeriesType;
  isAnime: boolean;
  monitored: boolean;
  monitorNewItems: 'all' | 'none';
  qualityProfileId: number;
  languageProfileId: number;
  rootFolderPath: string;
  path: string;
  seasonFolder: boolean;
  tags: number[];
  posterUrl: string | null;
  addedAt: string;
}

export interface SeasonRow {
  seriesId: number;
  seasonNumber: number;
  monitored: boolean;
}

export interface EpisodeRow {
  id: number;
  seriesId: number;
  seasonNumber: number;
  episodeNumber: number;
  absoluteEpisodeNumber: number | null;
  title: string;
  airDate: string | null; // yyyy-MM-dd
  airDateUtc: string | null; // ISO
  overview: string | null;
  monitored: boolean;
  tmdbEpisodeId: number | null;
}

export interface MediaFileRow {
  id: number;
  /** episode_id for episode files, movie_id for movie files */
  ownerId: number;
  path: string;
  relativePath: string;
  size: number;
  source: SourceName;
  language: Language | null;
  addedAt: string;
}

export interface MovieRow {
  id: number;
  tmdbId: number;
  imdbId: string | null;
  title: string;
  originalTitle: string | null;
  sortTitle: string;
  titleSlug: string;
  year: number;
  status: string; // tba | announced | inCinemas | released | deleted
  overview: string | null;
  runtime: number;
  inCinemas: string | null;
  digitalRelease: string | null;
  physicalRelease: string | null;
  isAnime: boolean;
  monitored: boolean;
  minimumAvailability: MinimumAvailability;
  qualityProfileId: number;
  rootFolderPath: string;
  path: string;
  tags: number[];
  posterUrl: string | null;
  addedAt: string;
}

export interface RootFolderRow {
  id: number;
  path: string;
  kind: MediaCategory;
}

export interface TagRow {
  id: number;
  label: string;
}
