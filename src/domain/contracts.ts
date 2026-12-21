/**
 * Contracts between modules. Phase-3 sub-agents implement these in parallel;
 * consumers depend only on these interfaces (use fakes in tests).
 *
 *   metadata  → implements MetadataProvider, AnimeIndex
 *   sources/* → implement SourceAdapter
 *   jobs      → implements JobControl (consumed by arr-api and web)
 *   library   → concrete repositories (src/library), used by arr-api and jobs
 */
import type {
  AniworldSite,
  JobKind,
  JobState,
  Language,
  LanguagePrefs,
  MediaCategory,
  MovieRow,
  SeriesRow,
  SourceName,
  SourceRef,
} from './types.ts';

// ------------------------------------------------------------------ metadata

export interface EpisodeMeta {
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  airDate: string | null; // yyyy-MM-dd
  overview: string | null;
  runtime: number | null;
  tmdbEpisodeId: number | null;
}

export interface SeasonMeta {
  seasonNumber: number;
  episodeCount: number;
  airDate: string | null;
  name: string | null;
}

export interface SeriesMeta {
  tmdbId: number;
  tvdbId: number | null;
  imdbId: string | null;
  title: string; // localized (tmdbLanguage)
  originalTitle: string | null;
  /** All other known titles (original, alternative, translations), deduplicated, for searching. */
  alternativeTitles: string[];
  year: number;
  firstAired: string | null; // yyyy-MM-dd
  status: 'continuing' | 'ended' | 'upcoming';
  overview: string | null;
  network: string | null;
  runtime: number;
  posterUrl: string | null;
  genres: string[];
  /** TMDB keyword 210024 ("anime") present – same signal Seerr uses (seerr.md §3.1). */
  hasAnimeKeyword: boolean;
  seasons: SeasonMeta[];
}

export interface MovieMeta {
  tmdbId: number;
  imdbId: string | null;
  title: string;
  originalTitle: string | null;
  alternativeTitles: string[];
  year: number;
  releaseDate: string | null; // theatrical / primary, yyyy-MM-dd
  digitalRelease: string | null;
  physicalRelease: string | null;
  status: 'tba' | 'announced' | 'inCinemas' | 'released';
  runtime: number;
  overview: string | null;
  posterUrl: string | null;
  genres: string[];
  hasAnimeKeyword: boolean;
}

export interface MetadataProvider {
  seriesByTvdb(tvdbId: number): Promise<SeriesMeta | null>;
  seriesByTmdb(tmdbId: number): Promise<SeriesMeta | null>;
  seasonEpisodes(tmdbId: number, seasonNumber: number): Promise<EpisodeMeta[]>;
  movieByTmdb(tmdbId: number): Promise<MovieMeta | null>;
  searchSeries(term: string): Promise<SeriesMeta[]>;
  searchMovies(term: string): Promise<MovieMeta[]>;
  testConnection(): Promise<ConnectionTest>;
}

export interface AnimeIndex {
  isAnimeTvdb(tvdbId: number): boolean;
  isAnimeTmdbTv(tmdbId: number): boolean;
  isAnimeTmdbMovie(tmdbId: number): boolean;
  /** Number of loaded entries (0 = list not loaded yet). */
  size(): number;
}

export interface ConnectionTest {
  ok: boolean;
  message: string;
}

// ------------------------------------------------------------------ sources

/** Series-level reference, used for manual overrides and candidates. */
export type SeriesSourceRef =
  | { source: 'xtream'; kind: 'series'; seriesId: number; name?: string }
  | { source: 'aniworld'; kind: 'series'; site: AniworldSite; seriesUrl: string; name?: string };

export interface MatchOverride {
  source: SourceName;
  /** Movie: a full SourceRef (kind 'movie'). Series: a SeriesSourceRef. */
  ref: SourceRef | SeriesSourceRef;
  /** TMDB season number → source season number. Missing key = identity. */
  seasonMap: Record<string, number> | null;
  /** Added to the TMDB episode number to get the source episode number. */
  episodeOffset: number;
}

export interface MovieWanted {
  movie: MovieRow;
  meta: MovieMeta;
  category: MediaCategory; // 'movie' or 'anime'
  langs: LanguagePrefs;
  override: MatchOverride | null;
  /** Sites whose download already failed for this request – skip them (download fallback). */
  excludeSites?: readonly AniworldSite[];
}

export interface EpisodeWanted {
  episodeId: number;
  seasonNumber: number;
  episodeNumber: number;
  absoluteEpisodeNumber: number | null;
}

export interface SeriesWanted {
  series: SeriesRow;
  meta: SeriesMeta;
  category: MediaCategory; // 'series' or 'anime'
  langs: LanguagePrefs;
  episodes: EpisodeWanted[];
  override: MatchOverride | null;
  /** Sites whose download already failed for this request – skip them (download fallback). */
  excludeSites?: readonly AniworldSite[];
}

export interface Candidate {
  source: SourceName;
  label: string; // human readable, e.g. "Frieren (2023) – aniworld"
  year: number | null;
  ref: SourceRef | SeriesSourceRef;
  /** 0..1, higher = better. */
  score: number;
}

export type Resolution =
  | { status: 'found'; ref: SourceRef; language: Language }
  | { status: 'not_found'; reason: string; candidates: Candidate[] };

export interface DownloadRequest {
  jobId: number;
  ref: SourceRef;
  language: Language;
  /** Display title, e.g. "Frieren S01E03" (for the source's own naming / logs). */
  title: string;
  /** Directory on the target filesystem for partial files (Xtream). */
  tempDir: string;
}

export type EnqueueResult = { ok: true; downloadId: string } | { ok: false; error: string };

export interface DownloadStatus {
  state: 'queued' | 'downloading' | 'completed' | 'failed' | 'unknown';
  bytesTotal?: number | null;
  bytesDone?: number | null;
  /** 0..1 when bytes are unknown (AniWorld). */
  progress?: number | null;
  etaSeconds?: number | null;
  /**
   * Set when completed: absolute path visible to AniSeerr. AniWorld when the file was not found:
   * a placeholder `aniworld://<queueId>/<episodeUrl>` (see `fileVerified`).
   */
  filePath?: string | null;
  /** Path relative to the source's download root the file was found under (AniWorld; display only). */
  relativePath?: string | null;
  /**
   * false = the source reported completion but AniSeerr could not find the file (AniWorld-Downloader
   * folders not mounted or file not matched) – the importer registers it without checking. Absent/true = file was found.
   */
  fileVerified?: boolean;
  error?: string | null;
  /** With state 'failed': the download was cancelled on purpose (not a source fault) – no fallback to the next source. */
  cancelled?: boolean;
}

export interface SourceAdapter {
  readonly name: SourceName;
  /** false when not configured/enabled – the job engine skips it. */
  isEnabled(): boolean;
  resolveMovie(wanted: MovieWanted): Promise<Resolution>;
  /** Result per episodeId. Episodes missing from the map count as not_found. */
  resolveEpisodes(wanted: SeriesWanted): Promise<Map<number, Resolution>>;
  /** Candidates for the manual correction UI. */
  searchCandidates(kind: 'movie' | 'series', term: string, category: MediaCategory): Promise<Candidate[]>;
  /** Result per jobId. */
  enqueue(requests: DownloadRequest[]): Promise<Map<number, EnqueueResult>>;
  /** Status per downloadId. Unknown ids (e.g. after restart) → state 'unknown'. */
  poll(downloadIds: string[]): Promise<Map<string, DownloadStatus>>;
  cancel(downloadId: string): Promise<void>;
  testConnection(): Promise<ConnectionTest>;
}

// ------------------------------------------------------------------ jobs

export interface QueueEntry {
  jobId: number;
  kind: JobKind;
  state: JobState;
  movieId: number | null;
  seriesId: number | null;
  episodeId: number | null;
  title: string;
  source: SourceName | null;
  downloadId: string;
  sizeBytes: number;
  sizeLeftBytes: number;
  timeleftSeconds: number | null;
  etaAt: string | null;
  errorMessage: string | null;
  addedAt: string;
}

export interface RequestOptions {
  seerrUserId: number | null;
  /** Restart even if the job is failed/not_found/cancelled (search commands). */
  force?: boolean;
}

export interface JobControl {
  /** Create/restart jobs for a monitored movie without file. */
  requestMovie(movieId: number, opts: RequestOptions): void;
  /** Create/restart jobs for monitored episodes without file. */
  requestEpisodes(episodeIds: number[], opts: RequestOptions): void;
  cancelMovie(movieId: number, reason: string): Promise<void>;
  cancelEpisodes(episodeIds: number[], reason: string): Promise<void>;
  /** Poll sources now (RefreshMonitoredDownloads). Must not throw. */
  refresh(): void;
  queue(app: 'sonarr' | 'radarr'): QueueEntry[];
}

// ------------------------------------------------------------------ helpers

/**
 * Seerr's "Tag Requests" label: `<userId>-<sanitizedDisplayName>` (new) or `<userId> - <name>` (old)
 * (docs/research/seerr.md §3.1 step 4).
 */
export function parseSeerrUserTag(label: string): { userId: number; name: string } | null {
  const m = /^(\d+)\s*-\s*(.*)$/.exec(label.trim());
  if (!m) return null;
  return { userId: Number(m[1]), name: m[2] ?? '' };
}
