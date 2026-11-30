/**
 * Raw TMDB v3 response shapes (only the fields AniSeerr reads). Everything is optional
 * because TMDB omits/nulls fields freely; mapping code must be defensive.
 *
 * Shapes follow Seerr's TMDB client (seerr-team/seerr@f9be068
 * server/api/themoviedb/interfaces.ts: TmdbTvDetails, TmdbMovieDetails, TmdbExternalIds,
 * TmdbTvSeasonResult, TmdbTvEpisodeResult, TmdbMovieReleaseResult, TmdbKeyword,
 * TmdbSearchTvResponse, TmdbSearchMovieResponse, TmdbExternalIdResponse) and
 * docs/research/xtream-anime-mappings-tmdb.md §C.1. Fields not present in Seerr's
 * interfaces (alternative_titles, translations, episode runtime) are marked "unproven".
 */

export interface TmdbGenre {
  id: number;
  name: string;
}

export interface TmdbKeyword {
  id: number;
  name?: string;
}

export interface TmdbExternalIds {
  imdb_id?: string | null;
  tvdb_id?: number | null;
}

/** unproven: TV uses `results`, movie uses `titles` (research §C.1) – read both. */
export interface TmdbAlternativeTitles {
  results?: { iso_3166_1?: string; title?: string; type?: string }[];
  titles?: { iso_3166_1?: string; title?: string; type?: string }[];
}

/** unproven: TV translations carry `data.name`, movies `data.title` (research §C.1) – read both. */
export interface TmdbTranslations {
  translations?: {
    iso_3166_1?: string;
    iso_639_1?: string;
    name?: string;
    english_name?: string;
    data?: { name?: string; title?: string; overview?: string };
  }[];
}

export interface TmdbEpisode {
  id?: number;
  air_date?: string | null;
  episode_number?: number;
  season_number?: number;
  name?: string | null;
  overview?: string | null;
  /** unproven (not in Seerr's interface, present in current TMDB responses) */
  runtime?: number | null;
}

export interface TmdbSeasonSummary {
  id?: number;
  air_date?: string | null;
  episode_count?: number;
  name?: string | null;
  season_number?: number;
}

export interface TmdbTvDetails {
  id: number;
  name?: string;
  original_name?: string;
  overview?: string | null;
  first_air_date?: string | null;
  status?: string;
  episode_run_time?: number[];
  last_episode_to_air?: TmdbEpisode | null;
  networks?: { id?: number; name?: string }[];
  genres?: TmdbGenre[];
  poster_path?: string | null;
  seasons?: TmdbSeasonSummary[];
  external_ids?: TmdbExternalIds;
  keywords?: { results?: TmdbKeyword[]; keywords?: TmdbKeyword[] };
  alternative_titles?: TmdbAlternativeTitles;
  translations?: TmdbTranslations;
}

export interface TmdbSeasonDetails {
  id?: number;
  season_number?: number;
  episodes?: TmdbEpisode[];
}

export interface TmdbReleaseDate {
  certification?: string;
  release_date?: string;
  /** 1 Premiere, 2 Theatrical (limited), 3 Theatrical, 4 Digital, 5 Physical, 6 TV */
  type?: number;
}

export interface TmdbMovieDetails {
  id: number;
  imdb_id?: string | null;
  title?: string;
  original_title?: string;
  overview?: string | null;
  release_date?: string | null;
  runtime?: number | null;
  status?: string;
  genres?: TmdbGenre[];
  poster_path?: string | null;
  release_dates?: { results?: { iso_3166_1?: string; release_dates?: TmdbReleaseDate[] }[] };
  external_ids?: TmdbExternalIds;
  keywords?: { keywords?: TmdbKeyword[]; results?: TmdbKeyword[] };
  alternative_titles?: TmdbAlternativeTitles;
  translations?: TmdbTranslations;
}

export interface TmdbTvResult {
  id: number;
  name?: string;
  original_name?: string;
  first_air_date?: string | null;
  overview?: string | null;
  poster_path?: string | null;
}

export interface TmdbMovieResult {
  id: number;
  title?: string;
  original_title?: string;
  release_date?: string | null;
  overview?: string | null;
  poster_path?: string | null;
}

export interface TmdbSearchResponse<T> {
  page?: number;
  results?: T[];
  total_results?: number;
}

export interface TmdbFindResponse {
  tv_results?: TmdbTvResult[];
  movie_results?: TmdbMovieResult[];
}
