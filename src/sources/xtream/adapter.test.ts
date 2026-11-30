import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../core/db.ts';
import { settingsSchema, type Settings } from '../../core/settings.ts';
import type { MatchOverride, MovieWanted, SeriesWanted } from '../../domain/contracts.ts';
import type { Language, MovieRow, SeriesRow } from '../../domain/types.ts';
import { PASS, USER, startFakeXtream, type FakeXtream } from '../../../test/fixtures/xtream/fake-server.ts';
import { XtreamAdapter } from './adapter.ts';

let server: FakeXtream;
let db: Db;
let settings: Settings;
let adapter: XtreamAdapter;

beforeAll(async () => {
  server = await startFakeXtream();
});
afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  db = openDatabase(':memory:');
  settings = settingsSchema.parse({
    xtreamUrl: `${server.url}/player_api.php`,
    xtreamUsername: USER,
    xtreamPassword: PASS,
    xtreamCategoryLanguages: { 'vod:11': 'English Sub', 'vod:99': 'ignore', 'series:21': 'English Sub' },
  });
  adapter = new XtreamAdapter(db, { get: () => settings }, { client: { retries: 0 } });
  server.apiCalls.length = 0;
});
afterEach(async () => {
  await adapter.stop();
  db.close();
});

function movieWanted(o: {
  tmdbId: number;
  title: string;
  year: number;
  originalTitle?: string | null;
  alternativeTitles?: string[];
  langs?: Language[];
  override?: MatchOverride | null;
}): MovieWanted {
  return {
    movie: { id: 1, tmdbId: o.tmdbId, title: o.title, year: o.year } as MovieRow,
    meta: {
      tmdbId: o.tmdbId,
      imdbId: null,
      title: o.title,
      originalTitle: o.originalTitle ?? null,
      alternativeTitles: o.alternativeTitles ?? [],
      year: o.year,
      releaseDate: null,
      digitalRelease: null,
      physicalRelease: null,
      status: 'released',
      runtime: 0,
      overview: null,
      posterUrl: null,
      genres: [],
      hasAnimeKeyword: true,
    },
    category: 'anime',
    langs: o.langs ?? ['German Dub', 'German Sub', 'English Sub'],
    override: o.override ?? null,
  };
}

function seriesWanted(o: {
  tmdbId: number;
  title: string;
  year: number;
  episodes: [number, number][];
  langs?: Language[];
  override?: MatchOverride | null;
}): SeriesWanted {
  return {
    series: { id: 1, tvdbId: 1, tmdbId: o.tmdbId, title: o.title, year: o.year } as SeriesRow,
    meta: {
      tmdbId: o.tmdbId,
      tvdbId: 1,
      imdbId: null,
      title: o.title,
      originalTitle: null,
      alternativeTitles: [],
      year: o.year,
      firstAired: null,
      status: 'continuing',
      overview: null,
      network: null,
      runtime: 24,
      posterUrl: null,
      genres: [],
      hasAnimeKeyword: true,
      seasons: [],
    },
    category: 'anime',
    langs: o.langs ?? ['German Dub', 'German Sub', 'English Sub'],
    episodes: o.episodes.map(([s, e], i) => ({ episodeId: 100 + i, seasonNumber: s, episodeNumber: e, absoluteEpisodeNumber: null })),
    override: o.override ?? null,
  };
}

describe('isEnabled / testConnection', () => {
  it('needs enabled flag and url/user/pass', () => {
    expect(adapter.isEnabled()).toBe(true);
    settings = { ...settings, xtreamEnabled: false };
    expect(adapter.isEnabled()).toBe(false);
    settings = { ...settings, xtreamEnabled: true, xtreamPassword: '' };
    expect(adapter.isEnabled()).toBe(false);
  });

  it('reports status, expiry and connections without credentials', async () => {
    const r = await adapter.testConnection();
    expect(r.ok).toBe(true);
    expect(r.message).toContain('Active');
    expect(r.message).toContain('2030-01-01');
    expect(r.message).toContain('0/2');
    expect(r.message).not.toContain(USER);
    expect(r.message).not.toContain(PASS);
  });

  it('fails on wrong credentials', async () => {
    settings = { ...settings, xtreamPassword: 'wrongpass' };
    const r = await adapter.testConnection();
    expect(r).toMatchObject({ ok: false });
    expect(r.message).toMatch(/rejected/);
    expect(r.message).not.toContain('wrongpass');
  });

  it('fails clearly on HTML answers', async () => {
    server.api.set('auth', () => [200, '<html><body>blocked</body></html>']);
    try {
      const r = await adapter.testConnection();
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/HTML/);
    } finally {
      server.api.set('auth', (await import('../../../test/fixtures/xtream/fake-server.ts')).fixture('auth.json'));
    }
  });
});

describe('catalog refresh', () => {
  it('stores streams, series and categories with norm_name and tmdb_id', async () => {
    const r = await adapter.catalog.refresh();
    expect(r).toEqual({ vod: 9, series: 5, categories: 6 });
    const rows = db.prepare("SELECT xtream_id, norm_name, tmdb_id, year FROM xtream_catalog WHERE kind='vod' ORDER BY xtream_id").all();
    expect(rows[0]).toMatchObject({ xtream_id: 101, norm_name: 'frieren film', tmdb_id: 5001, year: 2023 });
    expect(rows.find((x) => x.xtream_id === 103)).toMatchObject({ norm_name: 'boot', tmdb_id: null, year: 1981 });
    expect(adapter.catalog.categoryName('vod', '11')).toBe('EN | Anime Movies');
    expect(adapter.catalog.lastRefreshAt()).not.toBeNull();
  });

  it('start() refreshes a stale catalog in the background, stop() ends the timer', async () => {
    const a = new XtreamAdapter(db, { get: () => settings }, { client: { retries: 0 }, catalog: { initialDelayMs: 0 } });
    a.start();
    for (let i = 0; i < 100 && !a.catalog.lastRefreshAt(); i++) await new Promise((r) => setTimeout(r, 10));
    await a.stop();
    expect(a.catalog.count('vod')).toBe(9);
  });

  it('keeps the old catalog when a refresh fails', async () => {
    await adapter.catalog.refresh();
    server.api.set('get_series', () => [500, '{}']);
    try {
      await expect(adapter.catalog.refresh()).rejects.toThrow(/HTTP 500/);
      expect(adapter.catalog.count('series')).toBe(5);
    } finally {
      server.api.set('get_series', (await import('../../../test/fixtures/xtream/fake-server.ts')).fixture('get_series.json'));
    }
  });
});

describe('resolveMovie', () => {
  beforeEach(async () => {
    await adapter.catalog.refresh();
  });

  it('matches by TMDB id and prefers the category with the earliest wanted language', async () => {
    const r = await adapter.resolveMovie(movieWanted({ tmdbId: 5001, title: 'Frieren', year: 2023 }));
    expect(r).toMatchObject({ status: 'found', language: 'German Dub', ref: { streamId: 101, containerExtension: 'mkv' } });
    const en = await adapter.resolveMovie(movieWanted({ tmdbId: 5001, title: 'Frieren', year: 2023, langs: ['English Sub', 'German Dub'] }));
    expect(en).toMatchObject({ status: 'found', language: 'English Sub', ref: { streamId: 102, containerExtension: 'mp4' } });
  });

  it('not_found with reason language when only unwanted languages exist', async () => {
    const r = await adapter.resolveMovie(movieWanted({ tmdbId: 8888, title: 'English Only', year: 2019, langs: ['German Dub'] }));
    expect(r.status).toBe('not_found');
    if (r.status === 'not_found') {
      expect(r.reason).toMatch(/^language/);
      expect(r.candidates[0]?.ref).toMatchObject({ streamId: 108 });
    }
  });

  it('skips ignore categories', async () => {
    const r = await adapter.resolveMovie(movieWanted({ tmdbId: 7777, title: 'Ignored Movie', year: 2020 }));
    expect(r).toMatchObject({ status: 'found', ref: { streamId: 109 } });
    settings = { ...settings, xtreamCategoryLanguages: { ...settings.xtreamCategoryLanguages, 'vod:10': 'ignore' } };
    const none = await adapter.resolveMovie(movieWanted({ tmdbId: 7777, title: 'Ignored Movie', year: 2020 }));
    expect(none.status).toBe('not_found');
    if (none.status === 'not_found') expect(none.candidates.every((c) => (c.ref as { streamId?: number }).streamId !== 105)).toBe(true);
  });

  it('falls back to exact normalized title + year (any wanted title)', async () => {
    const r = await adapter.resolveMovie(
      movieWanted({ tmdbId: 387, title: 'Das Boot', year: 1981, originalTitle: 'Das Boot' }),
    );
    expect(r).toMatchObject({ status: 'found', language: 'German Dub', ref: { streamId: 103 } });
    const alt = await adapter.resolveMovie(
      movieWanted({ tmdbId: 372058, title: 'Kimi no Na wa', year: 2016, alternativeTitles: ['Your Name.'] }),
    );
    expect(alt).toMatchObject({ status: 'found', ref: { streamId: 104, containerExtension: 'mp4' } });
  });

  it('refuses the title match when the year differs or is unknown', async () => {
    const wrongYear = await adapter.resolveMovie(movieWanted({ tmdbId: 387, title: 'Das Boot', year: 1985 }));
    expect(wrongYear.status).toBe('not_found');
    // "Spirited Away" has no year on the provider side → no auto-match, but a candidate.
    const noYear = await adapter.resolveMovie(movieWanted({ tmdbId: 129, title: 'Spirited Away', year: 2001 }));
    expect(noYear.status).toBe('not_found');
    if (noYear.status === 'not_found') {
      expect(noYear.candidates[0]).toMatchObject({ source: 'xtream', ref: { kind: 'movie', streamId: 106 } });
      expect(noYear.candidates.length).toBeLessThanOrEqual(5);
    }
  });

  it('never title-matches an entry that carries a different TMDB id', async () => {
    const r = await adapter.resolveMovie(movieWanted({ tmdbId: 1, title: 'Frieren Film', year: 2023 }));
    expect(r.status).toBe('not_found');
  });

  it('reads info.tmdb_id via get_vod_info for top candidates without TMDB id (bounded)', async () => {
    const r = await adapter.resolveMovie(movieWanted({ tmdbId: 149, title: 'Akira', year: 1989 }));
    expect(r).toMatchObject({ status: 'found', ref: { streamId: 107 } });
    expect(server.apiCalls.filter((c) => c.startsWith('get_vod_info'))).toEqual(['get_vod_info:107']);
    // learned id is stored in the catalog
    expect(adapter.catalog.byTmdb('vod', 149)).toHaveLength(1);
  });

  it('override wins', async () => {
    const r = await adapter.resolveMovie(
      movieWanted({
        tmdbId: 5001,
        title: 'Frieren',
        year: 2023,
        override: {
          source: 'xtream',
          ref: { source: 'xtream', kind: 'movie', streamId: 102, containerExtension: 'mp4' },
          seasonMap: null,
          episodeOffset: 0,
        },
      }),
    );
    expect(r).toMatchObject({ status: 'found', language: 'English Sub', ref: { streamId: 102, categoryId: '11' } });
  });

  it('override for another source → not_found here', async () => {
    const r = await adapter.resolveMovie(
      movieWanted({
        tmdbId: 5001,
        title: 'Frieren',
        year: 2023,
        override: {
          source: 'aniworld',
          ref: { source: 'aniworld', kind: 'movie', site: 'filmpalast', seriesUrl: 'x', episodeUrl: 'y' },
          seasonMap: null,
          episodeOffset: 0,
        },
      }),
    );
    expect(r.status).toBe('not_found');
  });

  it('refreshes an empty catalog on first use', async () => {
    const fresh = new XtreamAdapter(openDatabase(':memory:'), { get: () => settings }, { client: { retries: 0 } });
    const r = await fresh.resolveMovie(movieWanted({ tmdbId: 5001, title: 'Frieren', year: 2023 }));
    expect(r.status).toBe('found');
  });
});

describe('resolveEpisodes', () => {
  beforeEach(async () => {
    await adapter.catalog.refresh();
  });

  it('maps TMDB season/episode to provider episodes (dict-shaped)', async () => {
    const res = await adapter.resolveEpisodes(
      seriesWanted({ tmdbId: 209867, title: 'Frieren', year: 2023, episodes: [[1, 1], [1, 2], [2, 1], [1, 9]] }),
    );
    expect(res.get(100)).toMatchObject({
      status: 'found',
      language: 'German Dub',
      ref: { source: 'xtream', kind: 'episode', seriesId: 201, episodeId: '9001', containerExtension: 'mkv', categoryId: '20' },
    });
    expect(res.get(101)).toMatchObject({ status: 'found', ref: { episodeId: '9002', containerExtension: 'mp4' } });
    expect(res.get(102)).toMatchObject({ status: 'found', ref: { episodeId: '9010' } });
    expect(res.get(103)).toMatchObject({ status: 'not_found' });
    // get_series_info cached
    await adapter.resolveEpisodes(seriesWanted({ tmdbId: 209867, title: 'Frieren', year: 2023, episodes: [[1, 1]] }));
    expect(server.apiCalls.filter((c) => c === 'get_series_info:201')).toHaveLength(1);
  });

  it('picks the series category by language preference', async () => {
    const res = await adapter.resolveEpisodes(
      seriesWanted({ tmdbId: 209867, title: 'Frieren', year: 2023, episodes: [[1, 1]], langs: ['English Sub'] }),
    );
    // series 205 has no info fixture → its episodes are empty → not_found, but it was chosen (English category)
    expect(res.get(100)).toMatchObject({ status: 'not_found' });
    expect(server.apiCalls).toContain('get_series_info:205');
  });

  it('array-shaped episodes (season 0) and seasonMap/offset override', async () => {
    const plain = await adapter.resolveEpisodes(
      seriesWanted({ tmdbId: 3333, title: 'Specials Show', year: 2015, episodes: [[0, 1], [1, 2]] }),
    );
    expect(plain.get(100)).toMatchObject({ status: 'found', ref: { episodeId: '8000' } });
    expect(plain.get(101)).toMatchObject({ status: 'found', ref: { episodeId: '8002' } });

    const mapped = await adapter.resolveEpisodes(
      seriesWanted({
        tmdbId: 3333,
        title: 'Specials Show',
        year: 2015,
        episodes: [[2, 1], [2, 2]],
        override: {
          source: 'xtream',
          ref: { source: 'xtream', kind: 'series', seriesId: 204 },
          seasonMap: { '2': 1 },
          episodeOffset: 1,
        },
      }),
    );
    expect(mapped.get(100)).toMatchObject({ status: 'found', ref: { seriesId: 204, episodeId: '8002' } });
    expect(mapped.get(101)).toMatchObject({ status: 'not_found' });
  });

  it('title + year fallback for series without TMDB id; refusal without year', async () => {
    const res = await adapter.resolveEpisodes(seriesWanted({ tmdbId: 86031, title: 'Dr. STONE', year: 2019, episodes: [[1, 2]] }));
    expect(res.get(100)).toMatchObject({ status: 'found', ref: { seriesId: 203, episodeId: '7002' } });
    const noYear = await adapter.resolveEpisodes(seriesWanted({ tmdbId: 86031, title: 'Dr. STONE', year: 0, episodes: [[1, 2]] }));
    expect(noYear.get(100)).toMatchObject({ status: 'not_found' });
  });

  it('series list with tmdb_id and flat episode array', async () => {
    const res = await adapter.resolveEpisodes(seriesWanted({ tmdbId: 1429, title: 'Attack on Titan', year: 2013, episodes: [[1, 2]] }));
    expect(res.get(100)).toMatchObject({ status: 'found', ref: { seriesId: 202, episodeId: '6002' } });
  });

  it('series not found → every episode not_found with candidates', async () => {
    const res = await adapter.resolveEpisodes(seriesWanted({ tmdbId: 999, title: 'Frieren Beyond', year: 2030, episodes: [[1, 1], [1, 2]] }));
    expect(res.size).toBe(2);
    const r = res.get(101);
    expect(r?.status).toBe('not_found');
    if (r?.status === 'not_found') expect(r.candidates[0]?.ref).toMatchObject({ kind: 'series' });
  });
});

describe('searchCandidates', () => {
  it('ranks catalog entries for the UI', async () => {
    await adapter.catalog.refresh();
    const c = await adapter.searchCandidates('movie', 'frieren', 'anime');
    expect(c.map((x) => (x.ref as { streamId: number }).streamId).sort()).toEqual([101, 102]);
    expect(c[0]?.label).toMatch(/Frieren Film \(2023\) – (DE|EN)/);
    const s = await adapter.searchCandidates('series', 'Dr Stone', 'anime');
    expect(s[0]?.ref).toMatchObject({ kind: 'series', seriesId: 203 });
    // ignore categories never show up
    const ign = await adapter.searchCandidates('movie', 'Ignored Movie', 'movie');
    expect(ign.map((x) => (x.ref as { streamId: number }).streamId)).toEqual([109]);
  });
});
