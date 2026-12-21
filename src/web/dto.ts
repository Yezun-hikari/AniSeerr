/**
 * DTOs of the UI API (`/api/ui/*`). Shared by the server (src/web) and the SPA (ui/),
 * therefore: type-only, no Node imports, no runtime code besides plain constants.
 */
import type { ConnectionTest, SeriesSourceRef } from '../domain/contracts.ts';
import type {
  ANIWORLD_MOVIE_SITES,
  ANIWORLD_SERIES_SITES,
  JobState,
  Language,
  MediaCategory,
  SourceName,
  SourceRef,
} from '../domain/types.ts';

export type { ConnectionTest };

export type SeriesSite = (typeof ANIWORLD_SERIES_SITES)[number];
export type MovieSite = (typeof ANIWORLD_MOVIE_SITES)[number];

export type MediaKind = 'movie' | 'series';
export type ConnectionTarget = 'tmdb' | 'xtream' | 'aniworld' | 'smtp';

// ------------------------------------------------------------------ auth

export interface AuthStatusDto {
  /** false when ADMIN_PASSWORD is empty (UI shows a warning banner). */
  authEnabled: boolean;
  authenticated: boolean;
}

export interface ErrorDto {
  error: string;
}

// ------------------------------------------------------------------ settings

/** Mirror of the non-secret part of `Settings` (src/core/settings.ts); checked for drift in routes.ts. */
export interface SettingsValuesDto {
  tmdbLanguage: string;
  xtreamEnabled: boolean;
  xtreamUrl: string;
  xtreamUsername: string;
  xtreamUserAgent: string;
  xtreamMaxParallel: number;
  xtreamCatalogRefreshHours: number;
  xtreamCategoryLanguages: Record<string, Language | 'ignore'>;
  aniworldEnabled: boolean;
  aniworldUrl: string;
  aniworldProvider: string;
  aniworldCustomPathId: number | null;
  aniworldDownloadPath: string;
  sitesAnime: SeriesSite[];
  sitesSeries: SeriesSite[];
  sitesMovies: MovieSite[];
  langAnime: Language[];
  langSeries: Language[];
  langMovies: Language[];
  notFoundRetryHours: number;
  notFoundRetryDays: number;
  failedMaxAttempts: number;
  pollIntervalSeconds: number;
  animeListUrl: string;
  animeListRefreshDays: number;
  notifyEmailEnabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpFrom: string;
  notifyEmailTo: string;
}

export type SecretKey = 'arrApiKey' | 'tmdbApiKey' | 'xtreamPassword' | 'aniworldApiKey' | 'smtpPassword';
export type SettingKey = keyof SettingsValuesDto | SecretKey;

export interface SettingsDto {
  values: SettingsValuesDto;
  /** Secrets: only whether they are set, never the value. */
  secrets: Record<SecretKey, boolean>;
  /** Keys set via environment (read-only). */
  locked: SettingKey[];
}

/**
 * PUT /api/ui/settings body: any subset of keys.
 * Secrets: '' = keep current value, null = clear, other string = set.
 */
export type SettingsUpdateDto = Partial<SettingsValuesDto> & Partial<Record<SecretKey, string | null>>;

export interface ArrKeyDto {
  arrApiKey: string;
  locked: boolean;
}

// ------------------------------------------------------------------ root folders, users

export interface RootFolderDto {
  id: number;
  path: string;
  kind: MediaCategory;
}
export interface RootFolderInputDto {
  path: string;
  kind: MediaCategory;
}

export interface SeerrUserDto {
  id: number;
  displayName: string;
  /** null = use the global list. */
  animeLangs: Language[] | null;
  seriesLangs: Language[] | null;
  movieLangs: Language[] | null;
  seenAt: string;
}
export interface SeerrUserUpdateDto {
  animeLangs: Language[] | null;
  seriesLangs: Language[] | null;
  movieLangs: Language[] | null;
}

// ------------------------------------------------------------------ xtream

export interface XtreamCategoryDto {
  kind: 'vod' | 'series';
  categoryId: string;
  name: string;
  /** Current mapping (unmapped = 'German Dub'). */
  language?: Language | 'ignore';
}

// ------------------------------------------------------------------ activity

export interface JobDto {
  id: number;
  state: JobState;
  /** Episode jobs only. */
  seasonNumber: number | null;
  episodeNumber: number | null;
  /** e.g. episode title or movie title. */
  title: string;
  source: SourceName | null;
  language: Language | null;
  /** 0..1, null when unknown. */
  progress: number | null;
  bytesTotal: number | null;
  bytesDone: number | null;
  etaAt: string | null;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: string | null;
  updatedAt: string;
}

export interface OverrideDto {
  source: SourceName;
  ref: SourceRef | SeriesSourceRef;
  seasonMap: Record<string, number> | null;
  episodeOffset: number;
}

interface ActivityBase {
  /** movie id resp. series id in the library. */
  id: number;
  title: string;
  year: number;
  category: MediaCategory;
  posterUrl: string | null;
  /** Seerr user who requested (from tags), if known. */
  seerrUserId: number | null;
  addedAt: string;
  override: OverrideDto | null;
}

export interface MovieActivityDto extends ActivityBase {
  kind: 'movie';
  job: JobDto | null;
}

export interface SeasonActivityDto {
  seasonNumber: number;
  jobs: JobDto[];
}

export interface SeriesActivityDto extends ActivityBase {
  kind: 'series';
  seasons: SeasonActivityDto[];
}

export type ActivityItemDto = MovieActivityDto | SeriesActivityDto;

export interface JobEventDto {
  id: number;
  fromState: JobState | null;
  toState: JobState;
  message: string | null;
  at: string;
}

export interface CandidateDto {
  source: SourceName;
  label: string;
  year: number | null;
  ref: SourceRef | SeriesSourceRef;
  score: number;
}

/**
 * PUT /api/ui/media/{movie|series}/:id/override. Exactly one of `ref` (picked candidate),
 * `xtreamId` (manual Xtream stream/series id, source xtream) or `url` (manual AniWorld-site URL,
 * source aniworld) is set; the backend completes the ref (container extension, site, …).
 */
export interface OverrideInputDto {
  source: SourceName;
  ref?: SourceRef | SeriesSourceRef;
  xtreamId?: number;
  url?: string;
  /** TMDB season → source season (series only). */
  seasonMap: Record<string, number> | null;
  episodeOffset: number;
}

export interface OkDto {
  ok: true;
  /** Optional human-readable info (German). */
  message?: string;
}

// ------------------------------------------------------------------ labels (German UI)

export const JOB_STATE_LABELS: Record<JobState, string> = {
  requested: 'angefragt',
  searching: 'sucht',
  found: 'gefunden',
  not_found: 'nicht gefunden',
  queued: 'in Warteschlange',
  downloading: 'lädt',
  importing: 'wird importiert',
  imported: 'importiert',
  failed: 'fehlgeschlagen',
  cancelled: 'abgebrochen',
};
