/**
 * MetadataProvider backed by TMDB v3 (docs/PLAN.md §2.1, research §C.1/§C.4).
 * Field shapes: seerr server/api/themoviedb/interfaces.ts (see ./tmdb-types.ts).
 */
import type {
  ConnectionTest,
  EpisodeMeta,
  MetadataProvider,
  MovieMeta,
  SeasonMeta,
  SeriesMeta,
} from '../domain/contracts.ts';
import { HttpError } from '../core/http.ts';
import { createLogger, type Logger } from '../core/logger.ts';
import type { TmdbClient } from './tmdb-client.ts';
import type {
  TmdbAlternativeTitles,
  TmdbEpisode,
  TmdbFindResponse,
  TmdbKeyword,
  TmdbMovieDetails,
  TmdbMovieResult,
  TmdbSearchResponse,
  TmdbSeasonDetails,
  TmdbTranslations,
  TmdbTvDetails,
  TmdbTvResult,
} from './tmdb-types.ts';

/** TMDB keyword "anime" (seerr server/api/themoviedb/constants.ts Z. 1, ANIME_KEYWORD_ID). */
export const ANIME_KEYWORD_ID = 210024;
export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/original';

const HOUR = 3600_000;
export const TTL = {
  details: 24 * HOUR,
  find: 24 * HOUR,
  season: 6 * HOUR,
  search: HOUR,
} as const;

// ------------------------------------------------------------------ helpers

const dateOnly = (v: string | null | undefined): string | null => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const yearOf = (v: string | null | undefined): number => {
  const d = dateOnly(v);
  return d ? Number(d.slice(0, 4)) : 0;
};
const poster = (p: string | null | undefined): string | null => (p ? `${TMDB_IMAGE_BASE}${p.startsWith('/') ? '' : '/'}${p}` : null);
const nonEmpty = (v: string | null | undefined): string | null => (v && v.trim() ? v.trim() : null);
const today = (): string => new Date().toISOString().slice(0, 10);

function hasAnimeKeyword(list: TmdbKeyword[] | undefined): boolean {
  return (list ?? []).some((k) => k.id === ANIME_KEYWORD_ID);
}

/** Languages whose translated names are added as alternative titles: de, en and the configured one. */
function titleLanguages(language: string): Set<string> {
  return new Set(['de', 'en', language.slice(0, 2).toLowerCase()]);
}

/**
 * Deduplicated (case-insensitive, trimmed) list of titles, excluding the main title.
 * Order: original, translations (de/en/configured), alternative titles.
 */
export function collectAlternativeTitles(
  mainTitle: string,
  original: string | null | undefined,
  alt: TmdbAlternativeTitles | undefined,
  translations: TmdbTranslations | undefined,
  language: string,
): string[] {
  const seen = new Set<string>([mainTitle.trim().toLowerCase()]);
  const out: string[] = [];
  const add = (t: string | null | undefined) => {
    const v = t?.trim();
    if (!v) return;
    const k = v.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(v);
  };
  add(original);
  const langs = titleLanguages(language);
  for (const tr of translations?.translations ?? []) {
    if (tr.iso_639_1 && langs.has(tr.iso_639_1.toLowerCase())) add(tr.data?.name ?? tr.data?.title);
  }
  // Research §C.1: TV wraps alternative titles in `results`, movies in `titles` – read both.
  for (const t of [...(alt?.results ?? []), ...(alt?.titles ?? [])]) add(t.title);
  return out;
}

/**
 * TMDB TV status → Sonarr-like status.
 * Returning Series → continuing; In Production / Planned / Pilot → upcoming while nothing has
 * aired yet, else continuing; Ended / Canceled → ended; unknown → continuing.
 */
export function mapSeriesStatus(status: string | undefined, firstAired: string | null): SeriesMeta['status'] {
  switch ((status ?? '').toLowerCase()) {
    case 'ended':
    case 'canceled':
    case 'cancelled':
      return 'ended';
    case 'in production':
    case 'planned':
    case 'pilot':
      return !firstAired || firstAired > today() ? 'upcoming' : 'continuing';
    default:
      return firstAired && firstAired > today() ? 'upcoming' : 'continuing';
  }
}

/** Earliest date (yyyy-MM-dd) over all countries for the given release types. */
function earliestRelease(movie: TmdbMovieDetails, types: number[]): string | null {
  let best: string | null = null;
  for (const country of movie.release_dates?.results ?? []) {
    for (const r of country.release_dates ?? []) {
      if (r.type === undefined || !types.includes(r.type)) continue;
      const d = dateOnly(r.release_date);
      if (d && (!best || d < best)) best = d;
    }
  }
  return best;
}

/** Radarr assumes a physical/digital release this long after cinemas when TMDB has none (unproven, mirrors Radarr's heuristic). */
const ASSUMED_HOME_RELEASE_DAYS = 90;

/**
 * TMDB movie status + dates → Radarr status:
 * - Rumored / Planned / Canceled → tba
 * - any digital (type 4) or physical (type 5) date ≤ today → released
 * - Released without such dates: theatrical date older than 90 days, or no date at all → released;
 *   otherwise inCinemas
 * - In Production / Post Production (and unknown): theatrical date ≤ today → inCinemas, else announced
 */
export function mapMovieStatus(
  status: string | undefined,
  dates: { releaseDate: string | null; digitalRelease: string | null; physicalRelease: string | null },
  now: string = today(),
): MovieMeta['status'] {
  const s = (status ?? '').toLowerCase();
  if (s === 'rumored' || s === 'planned' || s === 'canceled' || s === 'cancelled') return 'tba';
  const home = [dates.digitalRelease, dates.physicalRelease].filter((d): d is string => !!d);
  if (home.some((d) => d <= now)) return 'released';
  const cinema = dates.releaseDate;
  if (s === 'released') {
    if (!cinema) return 'released';
    if (home.length === 0) {
      const assumed = new Date(Date.parse(cinema) + ASSUMED_HOME_RELEASE_DAYS * 86400_000).toISOString().slice(0, 10);
      if (assumed <= now) return 'released';
    }
    return cinema <= now ? 'inCinemas' : 'announced';
  }
  if (cinema && cinema <= now) return 'inCinemas';
  return 'announced';
}

const isNotFound = (err: unknown) => err instanceof HttpError && err.status === 404;

// ------------------------------------------------------------------ provider

export interface TmdbMetadataProviderOptions {
  logger?: Logger;
}

export class TmdbMetadataProvider implements MetadataProvider {
  private readonly log: Logger;

  constructor(
    private readonly client: TmdbClient,
    opts: TmdbMetadataProviderOptions = {},
  ) {
    this.log = opts.logger ?? createLogger('tmdb');
  }

  private q(extra: Record<string, string | number> = {}) {
    return { language: this.client.language(), ...extra };
  }

  async seriesByTvdb(tvdbId: number): Promise<SeriesMeta | null> {
    const found = await this.orNull(() =>
      this.client.get<TmdbFindResponse>(`/find/${tvdbId}`, this.q({ external_source: 'tvdb_id' }), TTL.find),
    );
    const id = found?.tv_results?.[0]?.id;
    if (!id) return null;
    const meta = await this.seriesByTmdb(id);
    // /find matched on this TVDB id, so trust it if external_ids lacks it.
    if (meta && meta.tvdbId === null) meta.tvdbId = tvdbId;
    return meta;
  }

  async seriesByTmdb(tmdbId: number): Promise<SeriesMeta | null> {
    const tv = await this.orNull(() =>
      this.client.get<TmdbTvDetails>(
        `/tv/${tmdbId}`,
        this.q({ append_to_response: 'external_ids,alternative_titles,translations,keywords' }),
        TTL.details,
      ),
    );
    return tv ? this.mapTv(tv) : null;
  }

  async seasonEpisodes(tmdbId: number, seasonNumber: number): Promise<EpisodeMeta[]> {
    const season = await this.orNull(() =>
      this.client.get<TmdbSeasonDetails>(`/tv/${tmdbId}/season/${seasonNumber}`, this.q(), TTL.season),
    );
    return (season?.episodes ?? [])
      .filter((e) => typeof e.episode_number === 'number')
      .map((e) => this.mapEpisode(e, seasonNumber));
  }

  async movieByTmdb(tmdbId: number): Promise<MovieMeta | null> {
    const movie = await this.orNull(() =>
      this.client.get<TmdbMovieDetails>(
        `/movie/${tmdbId}`,
        this.q({ append_to_response: 'alternative_titles,translations,keywords,release_dates,external_ids' }),
        TTL.details,
      ),
    );
    return movie ? this.mapMovie(movie) : null;
  }

  async searchSeries(term: string): Promise<SeriesMeta[]> {
    if (!term.trim()) return [];
    const res = await this.client.get<TmdbSearchResponse<TmdbTvResult>>(
      '/search/tv',
      this.q({ query: term.trim(), page: 1, include_adult: 'false' }),
      TTL.search,
    );
    return (res.results ?? []).filter((r) => typeof r.id === 'number').map((r) => this.mapTvResult(r));
  }

  async searchMovies(term: string): Promise<MovieMeta[]> {
    if (!term.trim()) return [];
    const res = await this.client.get<TmdbSearchResponse<TmdbMovieResult>>(
      '/search/movie',
      this.q({ query: term.trim(), page: 1, include_adult: 'false' }),
      TTL.search,
    );
    return (res.results ?? []).filter((r) => typeof r.id === 'number').map((r) => this.mapMovieResult(r));
  }

  async testConnection(): Promise<ConnectionTest> {
    try {
      await this.client.fetch('/configuration');
      return { ok: true, message: 'TMDB reachable, API key accepted' };
    } catch (err) {
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        return { ok: false, message: `TMDB rejected the API key (HTTP ${err.status})` };
      }
      // HttpError messages are masked and never contain the query string.
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(`TMDB connection test failed: ${msg}`);
      return { ok: false, message: msg };
    }
  }

  // ---------------------------------------------------------------- mapping

  private async orNull<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  private mapTv(tv: TmdbTvDetails): SeriesMeta {
    const title = nonEmpty(tv.name) ?? nonEmpty(tv.original_name) ?? `TMDB ${tv.id}`;
    const firstAired = dateOnly(tv.first_air_date);
    const seasons: SeasonMeta[] = (tv.seasons ?? [])
      .filter((s) => typeof s.season_number === 'number')
      .map((s) => ({
        seasonNumber: s.season_number!,
        episodeCount: s.episode_count ?? 0,
        airDate: dateOnly(s.air_date),
        name: nonEmpty(s.name),
      }))
      .sort((a, b) => a.seasonNumber - b.seasonNumber);
    const tvdb = tv.external_ids?.tvdb_id;
    return {
      tmdbId: tv.id,
      tvdbId: typeof tvdb === 'number' && tvdb > 0 ? tvdb : null,
      imdbId: nonEmpty(tv.external_ids?.imdb_id),
      title,
      originalTitle: nonEmpty(tv.original_name),
      alternativeTitles: collectAlternativeTitles(title, tv.original_name, tv.alternative_titles, tv.translations, this.client.language()),
      year: yearOf(firstAired),
      firstAired,
      status: mapSeriesStatus(tv.status, firstAired),
      overview: nonEmpty(tv.overview),
      network: nonEmpty(tv.networks?.[0]?.name),
      runtime: tv.episode_run_time?.[0] ?? tv.last_episode_to_air?.runtime ?? 0,
      posterUrl: poster(tv.poster_path),
      genres: (tv.genres ?? []).map((g) => g.name).filter(Boolean),
      // Seerr types TV keywords as `keywords.results` (interfaces.ts TmdbTvDetails); read `keywords` defensively.
      hasAnimeKeyword: hasAnimeKeyword(tv.keywords?.results) || hasAnimeKeyword(tv.keywords?.keywords),
      seasons,
    };
  }

  private mapEpisode(e: TmdbEpisode, seasonNumber: number): EpisodeMeta {
    return {
      seasonNumber: e.season_number ?? seasonNumber,
      episodeNumber: e.episode_number!,
      title: nonEmpty(e.name) ?? `Episode ${e.episode_number}`,
      airDate: dateOnly(e.air_date),
      overview: nonEmpty(e.overview),
      runtime: typeof e.runtime === 'number' ? e.runtime : null,
      tmdbEpisodeId: typeof e.id === 'number' ? e.id : null,
    };
  }

  private mapMovie(m: TmdbMovieDetails): MovieMeta {
    const title = nonEmpty(m.title) ?? nonEmpty(m.original_title) ?? `TMDB ${m.id}`;
    const releaseDate = dateOnly(m.release_date) ?? earliestRelease(m, [3, 2, 1]);
    const digitalRelease = earliestRelease(m, [4]);
    const physicalRelease = earliestRelease(m, [5]);
    return {
      tmdbId: m.id,
      imdbId: nonEmpty(m.imdb_id) ?? nonEmpty(m.external_ids?.imdb_id),
      title,
      originalTitle: nonEmpty(m.original_title),
      alternativeTitles: collectAlternativeTitles(title, m.original_title, m.alternative_titles, m.translations, this.client.language()),
      year: yearOf(releaseDate),
      releaseDate,
      digitalRelease,
      physicalRelease,
      status: mapMovieStatus(m.status, { releaseDate, digitalRelease, physicalRelease }),
      runtime: m.runtime ?? 0,
      overview: nonEmpty(m.overview),
      posterUrl: poster(m.poster_path),
      genres: (m.genres ?? []).map((g) => g.name).filter(Boolean),
      // Movies: `keywords.keywords` (Seerr TmdbMovieDetails); `results` read defensively.
      hasAnimeKeyword: hasAnimeKeyword(m.keywords?.keywords) || hasAnimeKeyword(m.keywords?.results),
    };
  }

  /** Search results carry no status/keywords/seasons: status is inferred from the date only. */
  private mapTvResult(r: TmdbTvResult): SeriesMeta {
    const title = nonEmpty(r.name) ?? nonEmpty(r.original_name) ?? `TMDB ${r.id}`;
    const firstAired = dateOnly(r.first_air_date);
    return {
      tmdbId: r.id,
      tvdbId: null,
      imdbId: null,
      title,
      originalTitle: nonEmpty(r.original_name),
      alternativeTitles: collectAlternativeTitles(title, r.original_name, undefined, undefined, this.client.language()),
      year: yearOf(firstAired),
      firstAired,
      status: !firstAired || firstAired > today() ? 'upcoming' : 'continuing',
      overview: nonEmpty(r.overview),
      network: null,
      runtime: 0,
      posterUrl: poster(r.poster_path),
      genres: [],
      hasAnimeKeyword: false,
      seasons: [],
    };
  }

  private mapMovieResult(r: TmdbMovieResult): MovieMeta {
    const title = nonEmpty(r.title) ?? nonEmpty(r.original_title) ?? `TMDB ${r.id}`;
    const releaseDate = dateOnly(r.release_date);
    return {
      tmdbId: r.id,
      imdbId: null,
      title,
      originalTitle: nonEmpty(r.original_title),
      alternativeTitles: collectAlternativeTitles(title, r.original_title, undefined, undefined, this.client.language()),
      year: yearOf(releaseDate),
      releaseDate,
      digitalRelease: null,
      physicalRelease: null,
      status: mapMovieStatus(releaseDate ? 'released' : 'planned', { releaseDate, digitalRelease: null, physicalRelease: null }),
      runtime: 0,
      overview: nonEmpty(r.overview),
      posterUrl: poster(r.poster_path),
      genres: [],
      hasAnimeKeyword: false,
    };
  }
}
