import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../core/db.ts';
import { setLogSink } from '../core/logger.ts';
import { SettingsStore } from '../core/settings.ts';
import { cacheKey, TmdbClient } from './tmdb-client.ts';
import { mapMovieStatus, mapSeriesStatus, TmdbMetadataProvider } from './tmdb-provider.ts';

const FIX = path.resolve(import.meta.dirname, '../../test/fixtures/tmdb');
const fixture = (name: string) => fs.readFileSync(path.join(FIX, name), 'utf8');

/** Fake TMDB: pathname → fixture file. */
const ROUTES: Record<string, string> = {
  '/3/find/81797': 'find-tvdb-81797.json',
  '/3/tv/37854': 'tv-37854.json',
  '/3/tv/1399': 'tv-1399.json',
  '/3/tv/37854/season/1': 'season-37854-1.json',
  '/3/movie/128': 'movie-128.json',
  '/3/movie/999001': 'movie-999001.json',
  '/3/search/tv': 'search-tv.json',
  '/3/search/movie': 'search-movie.json',
  '/3/configuration': 'configuration.json',
};

interface Recorded {
  path: string;
  query: URLSearchParams;
  auth: string | undefined;
}

const fake = {
  requests: [] as Recorded[],
  /** Respond 429 this many times before serving normally. */
  throttle: 0,
  retryAfter: '0' as string | null,
  /** Respond 503 to everything. */
  down: false,
  validKey: 'abcdef0123456789abcdef0123456789',
  validToken: 'eyJhbGciOiJIUzI1NiJ9.eyJhdWQiOiJ0ZXN0In0.signature-part',
  delayMs: 0,
  inflight: 0,
  peak: 0,
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  fake.requests.push({ path: url.pathname, query: url.searchParams, auth: req.headers.authorization });
  fake.inflight += 1;
  fake.peak = Math.max(fake.peak, fake.inflight);
  const send = (status: number, body: string, headers: Record<string, string> = {}) => {
    setTimeout(() => {
      fake.inflight -= 1;
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(body);
    }, fake.delayMs);
  };
  if (fake.down) return send(503, '{"status_message":"down"}');
  const okKey = url.searchParams.get('api_key') === fake.validKey || req.headers.authorization === `Bearer ${fake.validToken}`;
  if (!okKey) return send(401, '{"status_code":7,"status_message":"Invalid API key: You must be granted a valid key."}');
  if (fake.throttle > 0) {
    fake.throttle -= 1;
    return send(429, '{"status_code":25}', fake.retryAfter === null ? {} : { 'Retry-After': fake.retryAfter });
  }
  const file = ROUTES[url.pathname];
  if (!file) return send(404, '{"status_code":34,"status_message":"The resource you requested could not be found."}');
  send(200, fixture(file));
});

let baseUrl = '';
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/3`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let db: Db;
let settings: SettingsStore;
let clock: number;
let logs: string[];
let prevSink: ReturnType<typeof setLogSink>;

function setup(key = fake.validKey, extra: Partial<ConstructorParameters<typeof TmdbClient>[2]> = {}) {
  settings.update({ tmdbApiKey: key, tmdbLanguage: 'de-DE' });
  const client = new TmdbClient(db, settings, { baseUrl, now: () => clock, defaultRetryAfterMs: 1, ...extra });
  return { client, provider: new TmdbMetadataProvider(client) };
}

beforeEach(() => {
  db = openDatabase(':memory:');
  settings = new SettingsStore(db, {});
  clock = Date.parse('2026-11-30T12:00:00Z');
  fake.requests = [];
  fake.throttle = 0;
  fake.retryAfter = '0';
  fake.down = false;
  fake.delayMs = 0;
  fake.inflight = 0;
  fake.peak = 0;
  logs = [];
  prevSink = setLogSink((line) => logs.push(line));
});
afterEach(() => {
  setLogSink(prevSink);
});

describe('TmdbMetadataProvider – series', () => {
  it('resolves a TVDB id via /find and maps the series', async () => {
    const { provider } = setup();
    const s = await provider.seriesByTvdb(81797);
    expect(s).not.toBeNull();
    expect(fake.requests[0]?.path).toBe('/3/find/81797');
    expect(fake.requests[0]?.query.get('external_source')).toBe('tvdb_id');
    expect(fake.requests[1]?.path).toBe('/3/tv/37854');
    expect(fake.requests[1]?.query.get('append_to_response')).toBe('external_ids,alternative_titles,translations,keywords');
    expect(fake.requests[1]?.query.get('language')).toBe('de-DE');
    expect(s).toMatchObject({
      tmdbId: 37854,
      tvdbId: 81797,
      imdbId: 'tt0388629',
      title: 'One Piece',
      originalTitle: 'ワンピース',
      year: 1999,
      firstAired: '1999-10-20',
      status: 'continuing',
      network: 'Fuji TV',
      runtime: 24,
      posterUrl: 'https://image.tmdb.org/t/p/original/cMD9Ygz11zjJzAovURpO75Qg7rT.jpg',
      genres: ['Action & Adventure', 'Animation'],
      hasAnimeKeyword: true,
    });
    // original + en translation + alt titles from `results`; dedupe drops "One Piece"/"one piece", fr ignored
    expect(s!.alternativeTitles).toEqual(['ワンピース', 'One Piece (EN)', 'Wan Pīsu', 'One Piece – Die Serie']);
    expect(s!.seasons).toEqual([
      { seasonNumber: 0, episodeCount: 3, airDate: null, name: 'Specials' },
      { seasonNumber: 1, episodeCount: 61, airDate: '1999-10-20', name: 'East Blue' },
      { seasonNumber: 2, episodeCount: 16, airDate: '2001-03-07', name: 'Entering into the Grand Line' },
    ]);
  });

  it('maps an ended non-anime series with alternative titles under `titles`', async () => {
    const { provider } = setup();
    const s = await provider.seriesByTmdb(1399);
    expect(s).toMatchObject({
      tvdbId: null,
      status: 'ended',
      runtime: 80, // from last_episode_to_air because episode_run_time is empty
      posterUrl: null,
      hasAnimeKeyword: false,
    });
    expect(s!.alternativeTitles).toEqual(['GoT']);
  });

  it('returns null for unknown ids and unknown TVDB ids', async () => {
    const { provider } = setup();
    expect(await provider.seriesByTmdb(4242)).toBeNull();
    expect(await provider.seriesByTvdb(4242)).toBeNull();
  });

  it('maps season episodes and skips entries without episode number', async () => {
    const { provider } = setup();
    const eps = await provider.seasonEpisodes(37854, 1);
    expect(fake.requests[0]?.path).toBe('/3/tv/37854/season/1');
    expect(eps).toEqual([
      { seasonNumber: 1, episodeNumber: 1, title: 'Ich bin Ruffy!', airDate: '1999-10-20', overview: 'Der Anfang.', runtime: 24, tmdbEpisodeId: 1001 },
      { seasonNumber: 1, episodeNumber: 2, title: 'Episode 2', airDate: null, overview: null, runtime: null, tmdbEpisodeId: 1002 },
    ]);
    expect(await provider.seasonEpisodes(37854, 9)).toEqual([]);
  });

  it('series status mapping', () => {
    expect(mapSeriesStatus('Returning Series', '2020-01-01')).toBe('continuing');
    expect(mapSeriesStatus('Canceled', '2020-01-01')).toBe('ended');
    expect(mapSeriesStatus('In Production', null)).toBe('upcoming');
    expect(mapSeriesStatus('Planned', '2099-01-01')).toBe('upcoming');
    expect(mapSeriesStatus('In Production', '2020-01-01')).toBe('continuing');
  });
});

describe('TmdbMetadataProvider – movies', () => {
  it('maps details incl. release dates, keywords and alternative titles', async () => {
    const { provider } = setup();
    const m = await provider.movieByTmdb(128);
    expect(fake.requests[0]?.query.get('append_to_response')).toBe('alternative_titles,translations,keywords,release_dates,external_ids');
    expect(m).toMatchObject({
      tmdbId: 128,
      imdbId: 'tt0119698',
      title: 'Prinzessin Mononoke',
      originalTitle: 'もののけ姫',
      year: 1997,
      releaseDate: '1997-07-12',
      digitalRelease: '2014-06-20',
      physicalRelease: '2000-12-19', // earliest over all countries
      status: 'released',
      runtime: 134,
      genres: ['Animation', 'Fantasy'],
      hasAnimeKeyword: true,
    });
    expect(m!.alternativeTitles).toEqual(['もののけ姫', 'Princess Mononoke', 'Mononoke Hime']);
  });

  it('maps an upcoming movie (Post Production, future date) to announced', async () => {
    const { provider } = setup();
    const m = await provider.movieByTmdb(999001);
    expect(m).toMatchObject({ status: 'announced', imdbId: null, hasAnimeKeyword: false, year: 2099 });
    expect(m!.alternativeTitles).toEqual(['Future Film', 'Der Zukunftsfilm']);
  });

  it('movie status mapping', () => {
    const none = { releaseDate: null, digitalRelease: null, physicalRelease: null };
    const now = '2026-11-30';
    expect(mapMovieStatus('Rumored', none, now)).toBe('tba');
    expect(mapMovieStatus('Planned', { ...none, releaseDate: '2020-01-01' }, now)).toBe('tba');
    expect(mapMovieStatus('Released', none, now)).toBe('released');
    expect(mapMovieStatus('Released', { ...none, releaseDate: '2026-11-01' }, now)).toBe('inCinemas');
    expect(mapMovieStatus('Released', { ...none, releaseDate: '2026-06-01' }, now)).toBe('released');
    expect(mapMovieStatus('Released', { ...none, releaseDate: '2026-11-01', digitalRelease: '2026-11-20' }, now)).toBe('released');
    expect(mapMovieStatus('Released', { ...none, releaseDate: '2026-06-01', digitalRelease: '2027-01-01' }, now)).toBe('inCinemas');
    expect(mapMovieStatus('In Production', none, now)).toBe('announced');
    expect(mapMovieStatus('Post Production', { ...none, releaseDate: '2026-11-01' }, now)).toBe('inCinemas');
  });
});

describe('TmdbMetadataProvider – search', () => {
  it('searches series and movies (first page, cheap mapping)', async () => {
    const { provider } = setup();
    const series = await provider.searchSeries('Frieren');
    expect(fake.requests[0]?.path).toBe('/3/search/tv');
    expect(fake.requests[0]?.query.get('query')).toBe('Frieren');
    expect(fake.requests[0]?.query.get('page')).toBe('1');
    expect(series.map((s) => s.title)).toEqual(['Frieren – Nach dem Ende der Reise', 'Unknown Show']);
    expect(series[0]).toMatchObject({ tmdbId: 209867, year: 2023, status: 'continuing', alternativeTitles: ['葬送のフリーレン'], seasons: [] });
    expect(series[1]).toMatchObject({ year: 0, status: 'upcoming', alternativeTitles: [] });
    const movies = await provider.searchMovies('Mononoke');
    expect(movies[0]).toMatchObject({ tmdbId: 128, year: 1997, status: 'released', alternativeTitles: ['もののけ姫'] });
    expect(await provider.searchMovies('   ')).toEqual([]);
  });
});

describe('TmdbClient – auth, cache, retry', () => {
  it('sends a v3 key as api_key and never logs it', async () => {
    const { provider } = setup();
    fake.down = true;
    await expect(provider.seriesByTmdb(37854)).rejects.toThrow(/503/);
    expect(fake.requests[0]?.query.get('api_key')).toBe(fake.validKey);
    expect(fake.requests[0]?.auth).toBeUndefined();
    fake.down = false;
    const res = await provider.testConnection();
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res) + logs.join('\n')).not.toContain(fake.validKey);
  });

  it('sends a JWT read-access token as Bearer header', async () => {
    const { provider } = setup(fake.validToken);
    expect((await provider.testConnection()).ok).toBe(true);
    expect(fake.requests[0]?.auth).toBe(`Bearer ${fake.validToken}`);
    expect(fake.requests[0]?.query.has('api_key')).toBe(false);
  });

  it('reports a rejected key without leaking it', async () => {
    const { provider } = setup('wrongwrongwrongwrongwrongwrong12');
    const res = await provider.testConnection();
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/401/);
    expect(res.message).not.toContain('wrongwrong');
  });

  it('reports a missing key', async () => {
    const { provider } = setup('');
    const res = await provider.testConnection();
    expect(res).toEqual({ ok: false, message: 'TMDB API key is not configured' });
    expect(fake.requests).toHaveLength(0);
  });

  it('caches responses without the key in the cache key', async () => {
    const { provider } = setup();
    await provider.seriesByTmdb(37854);
    await provider.seriesByTmdb(37854);
    expect(fake.requests).toHaveLength(1);
    const keys = (db.prepare('SELECT key FROM tmdb_cache').all() as { key: string }[]).map((r) => r.key);
    expect(keys).toEqual([cacheKey('/tv/37854', { language: 'de-DE', append_to_response: 'external_ids,alternative_titles,translations,keywords' })]);
    expect(keys[0]).not.toContain('api_key');
    // expires after 24 h
    clock += 25 * 3600_000;
    await provider.seriesByTmdb(37854);
    expect(fake.requests).toHaveLength(2);
  });

  it('uses stale cache when TMDB is down (5xx and network error)', async () => {
    const { provider } = setup();
    await provider.seriesByTmdb(37854);
    clock += 48 * 3600_000;
    fake.down = true;
    const s = await provider.seriesByTmdb(37854);
    expect(s?.title).toBe('One Piece');
    expect(logs.some((l) => l.includes('WARN') && l.includes('stale cache'))).toBe(true);

    // network error: client pointing at a closed port
    const dead = new TmdbClient(db, settings, { baseUrl: 'http://127.0.0.1:1/3', now: () => clock });
    const s2 = await new TmdbMetadataProvider(dead).seriesByTmdb(37854);
    expect(s2?.tmdbId).toBe(37854);
    // no cache → error propagates
    await expect(new TmdbMetadataProvider(dead).movieByTmdb(128)).rejects.toThrow();
  });

  it('retries on 429 honouring Retry-After', async () => {
    const { provider } = setup();
    fake.throttle = 2;
    const m = await provider.movieByTmdb(128);
    expect(m?.tmdbId).toBe(128);
    expect(fake.requests).toHaveLength(3);
  });

  it('gives up after max 429 retries', async () => {
    const { provider } = setup(fake.validKey, { maxRetries429: 1 });
    fake.throttle = 5;
    fake.retryAfter = null; // falls back to defaultRetryAfterMs
    await expect(provider.movieByTmdb(128)).rejects.toThrow(/429/);
    expect(fake.requests).toHaveLength(2);
  });

  it('limits concurrency', async () => {
    const { client } = setup(fake.validKey, { maxConcurrent: 2 });
    fake.delayMs = 30;
    const results = await Promise.all(Array.from({ length: 6 }, () => client.fetch('/configuration')));
    expect(results).toHaveLength(6);
    expect(fake.peak).toBe(2);
  });
});
