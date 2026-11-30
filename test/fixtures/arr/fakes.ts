/** Fakes for library/arr tests: MetadataProvider, AnimeIndex, JobControl, an app factory. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { openDatabase, type Db } from '../../../src/core/db.ts';
import type { Logger } from '../../../src/core/logger.ts';
import { SettingsStore } from '../../../src/core/settings.ts';
import type {
  AnimeIndex,
  ConnectionTest,
  EpisodeMeta,
  JobControl,
  MetadataProvider,
  MovieMeta,
  QueueEntry,
  RequestOptions,
  SeriesMeta,
} from '../../../src/domain/contracts.ts';
import { ARR_FASTIFY_OPTIONS, registerArr } from '../../../src/arr/index.ts';
import { createLibrary, type Library } from '../../../src/library/index.ts';

export const API_KEY = 'test-api-key-0123456789';

export const silentLog: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLog,
};

// ------------------------------------------------------------------ metadata

/** Frieren: season 0 (2 specials), season 1 (4 aired), season 2 (1 aired + 1 future). */
export const FRIEREN: SeriesMeta = {
  tmdbId: 209867,
  tvdbId: 424536,
  imdbId: 'tt22248376',
  title: "Frieren: Beyond Journey's End",
  originalTitle: 'Sousou no Frieren',
  alternativeTitles: ['Sousou no Frieren'],
  year: 2023,
  firstAired: '2023-09-29',
  status: 'continuing',
  overview: 'An elf mage…',
  network: 'Nippon TV',
  runtime: 25,
  posterUrl: 'https://image.tmdb.org/t/p/original/frieren.jpg',
  genres: ['Animation'],
  hasAnimeKeyword: true,
  seasons: [
    { seasonNumber: 0, episodeCount: 2, airDate: null, name: 'Specials' },
    { seasonNumber: 1, episodeCount: 4, airDate: '2023-09-29', name: 'Season 1' },
    { seasonNumber: 2, episodeCount: 2, airDate: '2026-01-10', name: 'Season 2' },
  ],
};

export const BREAKING: SeriesMeta = {
  ...FRIEREN,
  tmdbId: 1396,
  tvdbId: 81189,
  imdbId: 'tt0903747',
  title: 'Breaking Bad',
  originalTitle: 'Breaking Bad',
  alternativeTitles: [],
  year: 2008,
  firstAired: '2008-01-20',
  status: 'ended',
  network: 'AMC',
  hasAnimeKeyword: false,
  seasons: [{ seasonNumber: 1, episodeCount: 2, airDate: '2008-01-20', name: 'Season 1' }],
};

function ep(seasonNumber: number, episodeNumber: number, airDate: string | null): EpisodeMeta {
  return {
    seasonNumber,
    episodeNumber,
    title: `S${seasonNumber}E${episodeNumber}`,
    airDate,
    overview: null,
    runtime: 25,
    tmdbEpisodeId: seasonNumber * 1000 + episodeNumber,
  };
}

export const EPISODES: Record<string, EpisodeMeta[]> = {
  '209867:0': [ep(0, 1, '2024-01-01'), ep(0, 2, null)],
  '209867:1': [ep(1, 1, '2023-09-29'), ep(1, 2, '2023-09-29'), ep(1, 3, '2023-10-06'), ep(1, 4, '2023-10-13')],
  '209867:2': [ep(2, 1, '2026-01-10'), ep(2, 2, '2099-01-01')],
  '1396:1': [ep(1, 1, '2008-01-20'), ep(1, 2, '2008-01-27')],
};

export const SPIRITED: MovieMeta = {
  tmdbId: 129,
  imdbId: 'tt0245429',
  title: 'Spirited Away',
  originalTitle: '千と千尋の神隠し',
  alternativeTitles: [],
  year: 2001,
  releaseDate: '2001-07-20',
  digitalRelease: '2003-01-01',
  physicalRelease: '2002-07-19',
  status: 'released',
  runtime: 125,
  overview: '…',
  posterUrl: 'https://image.tmdb.org/t/p/original/x.jpg',
  genres: ['Animation'],
  hasAnimeKeyword: true,
};

export const INCEPTION: MovieMeta = {
  ...SPIRITED,
  tmdbId: 27205,
  imdbId: 'tt1375666',
  title: 'Inception',
  originalTitle: 'Inception',
  year: 2010,
  releaseDate: '2010-07-16',
  digitalRelease: null,
  physicalRelease: null,
  hasAnimeKeyword: false,
};

export class FakeMetadata implements MetadataProvider {
  series = new Map<number, SeriesMeta>([
    [FRIEREN.tvdbId!, FRIEREN],
    [BREAKING.tvdbId!, BREAKING],
  ]);
  movies = new Map<number, MovieMeta>([
    [SPIRITED.tmdbId, SPIRITED],
    [INCEPTION.tmdbId, INCEPTION],
  ]);
  async seriesByTvdb(tvdbId: number) {
    return this.series.get(tvdbId) ?? null;
  }
  async seriesByTmdb(tmdbId: number) {
    return [...this.series.values()].find((s) => s.tmdbId === tmdbId) ?? null;
  }
  async seasonEpisodes(tmdbId: number, seasonNumber: number) {
    return EPISODES[`${tmdbId}:${seasonNumber}`] ?? [];
  }
  async movieByTmdb(tmdbId: number) {
    return this.movies.get(tmdbId) ?? null;
  }
  async searchSeries(term: string) {
    return [...this.series.values()].filter((s) => s.title.toLowerCase().includes(term.toLowerCase()));
  }
  async searchMovies(term: string) {
    return [...this.movies.values()].filter((m) => m.title.toLowerCase().includes(term.toLowerCase()));
  }
  async testConnection(): Promise<ConnectionTest> {
    return { ok: true, message: 'ok' };
  }
}

export class FakeAnime implements AnimeIndex {
  tvdb = new Set<number>();
  tmdbTv = new Set<number>();
  tmdbMovie = new Set<number>();
  isAnimeTvdb(id: number) {
    return this.tvdb.has(id);
  }
  isAnimeTmdbTv(id: number) {
    return this.tmdbTv.has(id);
  }
  isAnimeTmdbMovie(id: number) {
    return this.tmdbMovie.has(id);
  }
  size() {
    return this.tvdb.size + this.tmdbMovie.size;
  }
}

export class FakeJobs implements JobControl {
  calls: { fn: string; args: unknown[] }[] = [];
  entries: QueueEntry[] = [];
  requestMovie(movieId: number, opts: RequestOptions) {
    this.calls.push({ fn: 'requestMovie', args: [movieId, opts] });
  }
  requestEpisodes(episodeIds: number[], opts: RequestOptions) {
    this.calls.push({ fn: 'requestEpisodes', args: [episodeIds, opts] });
  }
  async cancelMovie(movieId: number, reason: string) {
    this.calls.push({ fn: 'cancelMovie', args: [movieId, reason] });
  }
  async cancelEpisodes(episodeIds: number[], reason: string) {
    this.calls.push({ fn: 'cancelEpisodes', args: [episodeIds, reason] });
  }
  refresh() {
    this.calls.push({ fn: 'refresh', args: [] });
  }
  queue(app: 'sonarr' | 'radarr') {
    return this.entries.filter((e) => (app === 'sonarr' ? e.kind === 'episode' : e.kind === 'movie'));
  }
  of(fn: string) {
    return this.calls.filter((c) => c.fn === fn);
  }
  reset() {
    this.calls = [];
  }
}

// ------------------------------------------------------------------ app factory

export interface TestEnv {
  app: FastifyInstance;
  db: Db;
  library: Library;
  jobs: FakeJobs;
  metadata: FakeMetadata;
  anime: FakeAnime;
  roots: { anime: string; tv: string; movies: string; base: string };
  /** inject with apikey query appended */
  call(method: string, url: string, body?: unknown): Promise<LightMyRequestResponse>;
  close(): Promise<void>;
}

export const NOW = new Date('2026-11-30T12:00:00Z');

export async function makeEnv(): Promise<TestEnv> {
  const db = openDatabase(':memory:');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aniseerr-arr-'));
  const roots = { anime: path.join(base, 'anime'), tv: path.join(base, 'tv'), movies: path.join(base, 'movies'), base };
  for (const d of [roots.anime, roots.tv, roots.movies]) fs.mkdirSync(d, { recursive: true });
  const settings = new SettingsStore(db, { ARR_API_KEY: API_KEY } as NodeJS.ProcessEnv);
  const metadata = new FakeMetadata();
  const anime = new FakeAnime();
  const jobs = new FakeJobs();
  const library = createLibrary(db, { metadata, log: silentLog });
  library.rootFolders.seedDefaults([
    { path: roots.movies, kind: 'movie' },
    { path: roots.tv, kind: 'series' },
    { path: roots.anime, kind: 'anime' },
  ]);
  const app = Fastify({ ...ARR_FASTIFY_OPTIONS });
  registerArr(app, { db, settings, library, metadata, anime, jobs, log: silentLog, now: () => NOW, startTime: NOW });
  await app.ready();
  return {
    app,
    db,
    library,
    jobs,
    metadata,
    anime,
    roots,
    call(method, url, body) {
      const sep = url.includes('?') ? '&' : '?';
      return app.inject({
        method: method as 'GET',
        url: `${url}${sep}apikey=${API_KEY}`,
        // Seerr sends this header on every request (seerr.md §0.2)
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        payload: body === undefined ? undefined : JSON.stringify(body),
      });
    },
    async close() {
      await app.close();
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

/** Seerr's POST /series body (seerr.md §3.1) built from a lookup result. */
export function seerrSeriesBody(lookup: Record<string, unknown>, opts: { rootFolderPath: string; seasons: number[]; tags?: number[]; seriesType?: string; search?: boolean }) {
  return {
    tvdbId: lookup.tvdbId,
    title: lookup.title,
    qualityProfileId: 1,
    seasons: (lookup.seasons as { seasonNumber: number }[]).map((s) => ({
      seasonNumber: s.seasonNumber,
      monitored: opts.seasons.includes(s.seasonNumber),
    })),
    tags: opts.tags ?? [],
    seasonFolder: true,
    monitored: true,
    monitorNewItems: 'all',
    rootFolderPath: opts.rootFolderPath,
    seriesType: opts.seriesType ?? 'standard',
    addOptions: { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: opts.search ?? true },
  };
}
