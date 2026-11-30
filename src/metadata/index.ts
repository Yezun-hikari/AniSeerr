/** Metadata module: TMDB metadata + Fribb anime index (docs/PLAN.md §2.1). */
export { TmdbClient, TMDB_DEFAULT_BASE_URL, cacheKey, isBearerToken } from './tmdb-client.ts';
export type { SettingsSource, TmdbClientOptions } from './tmdb-client.ts';
export { TmdbMetadataProvider, ANIME_KEYWORD_ID, TMDB_IMAGE_BASE, mapMovieStatus, mapSeriesStatus } from './tmdb-provider.ts';
export { FribbAnimeIndex, parseFribbEntry, parseFribbList } from './anime-index.ts';
export type { AnimeIdRow, FribbAnimeIndexOptions } from './anime-index.ts';
