import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { settingsSchema, type Settings } from '../../core/settings.ts';
import { createLogger, setLogSink } from '../../core/logger.ts';
import type { DownloadRequest, MatchOverride, MovieWanted, SeriesWanted } from '../../domain/contracts.ts';
import type { AniworldEpisodeRef, Language, MovieRow, SeriesRow } from '../../domain/types.ts';
import { FakeAniworld } from '../../../test/fixtures/aniworld/fakeServer.ts';
import { AniworldAdapter, REASON_AMBIGUOUS, REASON_LANGUAGE, REASON_NOT_FOUND, reasonSiteFailed } from './adapter.ts';
import { makeDownloadId } from './files.ts';

const AW = 'https://aniworld.to/anime/stream';
const FRIEREN = `${AW}/frieren-beyond-journeys-end`;

let fake: FakeAniworld;
let settings: Settings;
let adapter: AniworldAdapter;
let dlRoot: string;
let logLines: string[];
let prevSink: ReturnType<typeof setLogSink>;

function seriesWanted(over: Partial<SeriesWanted> & { titles?: string[]; year?: number } = {}): SeriesWanted {
  const titles = over.titles ?? ['Frieren: Nach dem Ende der Reise', "Sousou no Frieren", "Frieren: Beyond Journey's End"];
  return {
    series: { id: 1, title: titles[0]!, year: over.year ?? 2023 } as SeriesRow,
    meta: {
      tmdbId: 209867,
      tvdbId: 424536,
      imdbId: 'tt22248376',
      title: titles[0]!,
      originalTitle: titles[1] ?? null,
      alternativeTitles: titles.slice(2),
      year: over.year ?? 2023,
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
    langs: ['German Dub', 'German Sub'],
    episodes: [
      { episodeId: 101, seasonNumber: 1, episodeNumber: 1, absoluteEpisodeNumber: 1 },
      { episodeId: 102, seasonNumber: 1, episodeNumber: 2, absoluteEpisodeNumber: 2 },
    ],
    override: null,
    ...over,
  };
}

function movieWanted(over: Partial<MovieWanted> & { titles: string[]; year: number }): MovieWanted {
  return {
    movie: { id: 7, title: over.titles[0]!, year: over.year } as MovieRow,
    meta: {
      tmdbId: 1,
      imdbId: null,
      title: over.titles[0]!,
      originalTitle: over.titles[1] ?? null,
      alternativeTitles: over.titles.slice(2),
      year: over.year,
      releaseDate: null,
      digitalRelease: null,
      physicalRelease: null,
      status: 'released',
      runtime: 100,
      overview: null,
      posterUrl: null,
      genres: [],
      hasAnimeKeyword: false,
    },
    category: 'movie',
    langs: ['German Dub'],
    override: null,
    ...over,
  };
}

function setupFrieren(langs: string[] | null = ['German Sub', 'English Sub']): void {
  fake.search.set("aniworld|frieren: nach dem ende der reise", []);
  fake.search.set('aniworld|sousou no frieren', [{ title: "Frieren: Beyond Journey's End", url: FRIEREN }]);
  fake.search.set("aniworld|frieren: beyond journey's end", [
    { title: "Frieren: Beyond Journey's End", url: FRIEREN },
    { title: 'Frieren Special', url: `${AW}/frieren-special` },
  ]);
  fake.series.set(FRIEREN, { title: "Frieren: Beyond Journey's End", release_year: '2023' });
  fake.series.set(`${AW}/frieren-special`, { title: 'Frieren Special', release_year: '2024' });
  fake.seasons.set(FRIEREN, [
    { url: `${FRIEREN}/filme`, season_number: 0, episode_count: 1, are_movies: true },
    { url: `${FRIEREN}/staffel-1`, season_number: 1, episode_count: 28, are_movies: false },
    { url: `${FRIEREN}/staffel-2`, season_number: 2, episode_count: 3, are_movies: false },
  ]);
  const ep = (s: number, e: number, l = langs) => ({ url: `${FRIEREN}/staffel-${s}/episode-${e}`, episode_number: e, title_en: `Episode ${e}`, ...(l ? { available_languages: l } : {}) });
  fake.episodes.set(`${FRIEREN}/staffel-1`, [ep(1, 1), ep(1, 2), ep(1, 3)]);
  fake.episodes.set(`${FRIEREN}/staffel-2`, [ep(2, 1), ep(2, 2), ep(2, 3)]);
}

beforeEach(async () => {
  fake = new FakeAniworld();
  fake.apiKey = 'awd_testkey_123456';
  await fake.start();
  dlRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-adapter-'));
  settings = settingsSchema.parse({
    aniworldUrl: fake.url,
    aniworldApiKey: 'awd_testkey_123456',
    aniworldDownloadPath: dlRoot,
    aniworldCustomPathId: null,
  });
  logLines = [];
  prevSink = setLogSink((line) => logLines.push(line));
  adapter = new AniworldAdapter({ settings: () => settings, logger: createLogger('test') });
});
afterEach(async () => {
  setLogSink(prevSink);
  await fake.stop();
  fs.rmSync(dlRoot, { recursive: true, force: true });
});

describe('isEnabled / testConnection', () => {
  it('needs enabled + url', () => {
    expect(adapter.isEnabled()).toBe(true);
    settings = { ...settings, aniworldUrl: '' };
    expect(adapter.isEnabled()).toBe(false);
    settings = { ...settings, aniworldUrl: fake.url, aniworldEnabled: false };
    expect(adapter.isEnabled()).toBe(false);
  });

  it('reports version, method and scope; warns on read scope; propagates auth errors', async () => {
    const ok = await adapter.testConnection();
    expect(ok.ok).toBe(true);
    expect(ok.message).toContain('5.7.0');
    expect(ok.message).toContain('api_key');
    expect(fake.requests[0]!.headers['x-api-key']).toBe('awd_testkey_123456');
    fake.scope = 'read';
    const ro = await adapter.testConnection();
    expect(ro.ok).toBe(false);
    expect(ro.message).toMatch(/write/);
    settings = { ...settings, aniworldApiKey: 'awd_wrong_key_0000' };
    const bad = await adapter.testConnection();
    expect(bad).toMatchObject({ ok: false });
    expect(bad.message).toContain('Invalid or expired API key');
  });
});

describe('resolveEpisodes', () => {
  it('accepts a unique verified series and picks the first wanted language available', async () => {
    setupFrieren();
    const res = await adapter.resolveEpisodes(seriesWanted());
    const r = res.get(101)!;
    expect(r.status).toBe('found');
    if (r.status !== 'found') return;
    expect(r.language).toBe('German Sub'); // German Dub not offered
    expect(r.ref).toEqual({
      source: 'aniworld',
      kind: 'episode',
      site: 'aniworld',
      seriesUrl: FRIEREN,
      episodeUrl: `${FRIEREN}/staffel-1/episode-1`,
      siteSeason: 1,
      siteEpisode: 1,
    });
    expect(res.get(102)!.status).toBe('found');
  });

  it('caches API responses during resolves', async () => {
    setupFrieren();
    await adapter.resolveEpisodes(seriesWanted());
    const n = fake.requests.length;
    await adapter.resolveEpisodes(seriesWanted());
    expect(fake.requests.length).toBe(n);
    expect(fake.requests.filter((r) => r.path === '/api/series' && r.query.url === FRIEREN)).toHaveLength(1);
  });

  it('wrong year → not_found with ranked candidates', async () => {
    setupFrieren();
    const res = await adapter.resolveEpisodes(seriesWanted({ year: 2010 }));
    const r = res.get(101)!;
    expect(r.status).toBe('not_found');
    if (r.status !== 'not_found') return;
    expect(r.reason).toBe(REASON_NOT_FOUND);
    expect(r.candidates[0]!.ref).toMatchObject({ kind: 'series', seriesUrl: FRIEREN });
    expect(r.candidates[0]!.score).toBeGreaterThanOrEqual(r.candidates.at(-1)!.score);
  });

  it('two verified series → ambiguous, no auto match', async () => {
    setupFrieren();
    const other = `${AW}/frieren-beyond-journeys-end-2`;
    fake.search.set('sousou no frieren', []);
    fake.search.set('aniworld|sousou no frieren', [
      { title: "Frieren: Beyond Journey's End", url: FRIEREN },
      { title: "Frieren: Beyond Journey's End", url: other },
    ]);
    fake.series.set(other, { title: "Frieren: Beyond Journey's End", release_year: '2024' });
    const r = (await adapter.resolveEpisodes(seriesWanted())).get(101)!;
    expect(r.status).toBe('not_found');
    if (r.status === 'not_found') {
      expect(r.reason).toBe(REASON_AMBIGUOUS);
      expect(r.candidates.map((c) => (c.ref as { seriesUrl: string }).seriesUrl)).toEqual(expect.arrayContaining([FRIEREN, other]));
    }
  });

  it('language not on the first site → next site; nowhere → "Sprache nicht verfügbar"', async () => {
    setupFrieren(['English Sub']);
    settings = { ...settings, sitesAnime: ['aniworld', 'sto'] };
    const sto = 'https://serienstream.to/serie/frieren';
    fake.search.set('sto|sousou no frieren', [{ title: 'Frieren', url: sto }]);
    fake.series.set(sto, { title: 'Sousou no Frieren', release_year: '2023' });
    fake.seasons.set(sto, [{ url: `${sto}/staffel-1`, season_number: 1, episode_count: 2, are_movies: false }]);
    fake.episodes.set(`${sto}/staffel-1`, [
      { url: `${sto}/staffel-1/episode-1`, episode_number: 1, available_languages: ['German Dub'] },
      { url: `${sto}/staffel-1/episode-2`, episode_number: 2, available_languages: ['English Dub'] },
    ]);
    const res = await adapter.resolveEpisodes(seriesWanted());
    const r1 = res.get(101)!;
    expect(r1.status === 'found' && r1.ref.source === 'aniworld' && r1.ref.site).toBe('sto');
    expect(r1.status === 'found' && r1.language).toBe('German Dub');
    const r2 = res.get(102)!;
    expect(r2.status).toBe('not_found');
    expect(r2.status === 'not_found' && r2.reason).toContain(REASON_LANGUAGE);
  });

  it('missing available_languages → site fallback languages, logged', async () => {
    setupFrieren(null);
    const r = (await adapter.resolveEpisodes(seriesWanted())).get(101)!;
    expect(r.status === 'found' && r.language).toBe('German Dub');
    expect(logLines.some((l) => l.includes('keine available_languages'))).toBe(true);
  });

  it('override with season map and episode offset wins over search', async () => {
    setupFrieren();
    const override: MatchOverride = {
      source: 'aniworld',
      ref: { source: 'aniworld', kind: 'series', site: 'aniworld', seriesUrl: FRIEREN, name: "Frieren: Beyond Journey's End" },
      seasonMap: { '1': 2 },
      episodeOffset: 1,
    };
    const res = await adapter.resolveEpisodes(seriesWanted({ override }));
    const r = res.get(101)!;
    expect(r.status).toBe('found');
    if (r.status === 'found') expect(r.ref).toMatchObject({ siteSeason: 2, siteEpisode: 2, episodeUrl: `${FRIEREN}/staffel-2/episode-2` });
    expect(fake.requests.some((x) => x.path === '/api/search')).toBe(false);
  });

  it('excludeSites: failed site skipped → next site; all excluded → not_found; excluded override → not_found', async () => {
    setupFrieren();
    settings = { ...settings, sitesAnime: ['aniworld', 'sto'] };
    const sto = 'https://serienstream.to/serie/frieren';
    fake.search.set('sto|sousou no frieren', [{ title: 'Frieren', url: sto }]);
    fake.series.set(sto, { title: 'Sousou no Frieren', release_year: '2023' });
    fake.seasons.set(sto, [{ url: `${sto}/staffel-1`, season_number: 1, episode_count: 2, are_movies: false }]);
    fake.episodes.set(`${sto}/staffel-1`, [{ url: `${sto}/staffel-1/episode-1`, episode_number: 1, available_languages: ['German Dub'] }]);
    const r = (await adapter.resolveEpisodes(seriesWanted({ excludeSites: ['aniworld'] }))).get(101)!;
    expect(r).toMatchObject({ status: 'found', ref: { site: 'sto', episodeUrl: `${sto}/staffel-1/episode-1` } });
    expect(fake.requests.some((x) => x.path === '/api/search' && (x.body as { site?: string }).site === 'aniworld')).toBe(false);
    const none = await adapter.resolveEpisodes(seriesWanted({ excludeSites: ['aniworld', 'sto'] }));
    expect(none.get(101)).toMatchObject({ status: 'not_found', reason: REASON_NOT_FOUND });
    const override: MatchOverride = {
      source: 'aniworld',
      ref: { source: 'aniworld', kind: 'series', site: 'aniworld', seriesUrl: FRIEREN },
      seasonMap: null,
      episodeOffset: 0,
    };
    const ov = await adapter.resolveEpisodes(seriesWanted({ override, excludeSites: ['aniworld'] }));
    expect(ov.get(101)).toMatchObject({ status: 'not_found', reason: reasonSiteFailed('aniworld') });
    expect(ov.get(102)).toMatchObject({ status: 'not_found', reason: reasonSiteFailed('aniworld') });
  });

  it('unknown season / episode → not_found', async () => {
    setupFrieren();
    const res = await adapter.resolveEpisodes(seriesWanted({ episodes: [{ episodeId: 9, seasonNumber: 5, episodeNumber: 1, absoluteEpisodeNumber: null }] }));
    expect(res.get(9)).toMatchObject({ status: 'not_found', reason: REASON_NOT_FOUND });
  });
});

describe('resolveMovie', () => {
  it('anime movie: film inside an AniWorld /filme list matched by title', async () => {
    setupFrieren();
    fake.search.set('aniworld|frieren the movie', [{ title: "Frieren: Beyond Journey's End", url: FRIEREN }]);
    fake.episodes.set(`${FRIEREN}/filme`, [
      { url: `${FRIEREN}/filme/film-1`, episode_number: 1, title_de: 'Frieren The Movie', title_en: 'Frieren The Movie', available_languages: ['German Dub'] },
    ]);
    const r = await adapter.resolveMovie(movieWanted({ titles: ['Frieren The Movie'], year: 2025, category: 'anime' }));
    expect(r).toMatchObject({ status: 'found', language: 'German Dub', ref: { kind: 'movie', site: 'aniworld', seriesUrl: FRIEREN, episodeUrl: `${FRIEREN}/filme/film-1` } });
  });

  it('movie site: single-page movie verified by title + year', async () => {
    const page = 'https://megakino.to/films/123-dune';
    settings = { ...settings, sitesMovies: ['megakino', 'filmpalast'] };
    fake.search.set('megakino|dune', [{ title: 'Dune', url: page }]);
    fake.series.set(page, { title: 'Dune', release_year: '2021' });
    fake.seasons.set(page, [{ url: page, season_number: 1, episode_count: 1, are_movies: true }]);
    fake.episodes.set(page, [{ url: page, episode_number: 1, title_en: 'Dune', available_languages: ['German Dub'] }]);
    const r = await adapter.resolveMovie(movieWanted({ titles: ['Dune'], year: 2021 }));
    expect(r).toMatchObject({ status: 'found', ref: { site: 'megakino', episodeUrl: page, seriesUrl: page } });
    const wrong = await adapter.resolveMovie(movieWanted({ titles: ['Dune'], year: 1984 }));
    expect(wrong).toMatchObject({ status: 'not_found', reason: REASON_NOT_FOUND });
  });

  it('excludeSites: failed movie site skipped → next site; excluded override → not_found', async () => {
    const mk = 'https://megakino.to/films/123-dune';
    const fp = 'https://filmpalast.to/stream/dune';
    settings = { ...settings, sitesMovies: ['megakino', 'filmpalast'] };
    for (const [site, page] of [['megakino', mk], ['filmpalast', fp]] as const) {
      fake.search.set(`${site}|dune`, [{ title: 'Dune', url: page }]);
      fake.series.set(page, { title: 'Dune', release_year: '2021' });
      fake.seasons.set(page, [{ url: page, season_number: 1, episode_count: 1, are_movies: true }]);
      fake.episodes.set(page, [{ url: page, episode_number: 1, title_en: 'Dune', available_languages: ['German Dub'] }]);
    }
    const r = await adapter.resolveMovie(movieWanted({ titles: ['Dune'], year: 2021, excludeSites: ['megakino'] }));
    expect(r).toMatchObject({ status: 'found', ref: { site: 'filmpalast', episodeUrl: fp } });
    const none = await adapter.resolveMovie(movieWanted({ titles: ['Dune'], year: 2021, excludeSites: ['megakino', 'filmpalast'] }));
    expect(none).toMatchObject({ status: 'not_found', reason: REASON_NOT_FOUND });
    const override: MatchOverride = { source: 'aniworld', ref: { source: 'aniworld', kind: 'movie', site: 'megakino', seriesUrl: mk, episodeUrl: mk }, seasonMap: null, episodeOffset: 0 };
    const ov = await adapter.resolveMovie(movieWanted({ titles: ['Dune'], year: 2021, override, excludeSites: ['megakino'] }));
    expect(ov).toMatchObject({ status: 'not_found', reason: reasonSiteFailed('megakino') });
  });

  it('movie override uses the given ref and checks the language', async () => {
    const page = 'https://filmpalast.to/stream/dune';
    fake.episodes.set(page, [{ url: page, episode_number: 1, available_languages: ['German Dub'] }]);
    const override: MatchOverride = { source: 'aniworld', ref: { source: 'aniworld', kind: 'movie', site: 'filmpalast', seriesUrl: page, episodeUrl: page }, seasonMap: null, episodeOffset: 0 };
    expect(await adapter.resolveMovie(movieWanted({ titles: ['Dune'], year: 2021, override }))).toMatchObject({ status: 'found', language: 'German Dub' });
    const r = await adapter.resolveMovie(movieWanted({ titles: ['Dune'], year: 2021, override, langs: ['English Sub'] }));
    expect(r.status === 'not_found' && r.reason).toContain(REASON_LANGUAGE);
  });
});

function req(jobId: number, s: number, e: number, language: Language = 'German Sub', series = FRIEREN): DownloadRequest {
  const ref: AniworldEpisodeRef = { source: 'aniworld', kind: 'episode', site: 'aniworld', seriesUrl: series, episodeUrl: `${series}/staffel-${s}/episode-${e}`, siteSeason: s, siteEpisode: e };
  return { jobId, ref, language, title: `Frieren S0${s}E0${e}`, tempDir: '/tmp' };
}

describe('enqueue', () => {
  it('groups by series + language, one POST per group, sorted episodes', async () => {
    setupFrieren();
    settings = { ...settings, aniworldProvider: 'Vidoza', aniworldCustomPathId: 2 };
    const res = await adapter.enqueue([req(1, 1, 2), req(2, 1, 1), req(3, 1, 3, 'German Dub')]);
    const posts = fake.requests.filter((r) => r.path === '/api/download');
    expect(posts).toHaveLength(2);
    expect(posts[0]!.body).toEqual({
      episodes: [`${FRIEREN}/staffel-1/episode-1`, `${FRIEREN}/staffel-1/episode-2`],
      language: 'German Sub',
      provider: 'Vidoza',
      title: "Frieren: Beyond Journey's End",
      series_url: FRIEREN,
      custom_path_id: 2,
    });
    expect(res.get(1)).toEqual({ ok: true, downloadId: makeDownloadId(1, `${FRIEREN}/staffel-1/episode-2`) });
    expect(res.get(3)).toEqual({ ok: true, downloadId: makeDownloadId(2, `${FRIEREN}/staffel-1/episode-3`) });
  });

  it('"Standard": per-site default custom path from default_sites (issue #9), cached', async () => {
    setupFrieren();
    const STO = 'https://serienstream.to/serie/stream/dark';
    fake.customPaths = [
      { id: 4, name: 'Serien', path: '/media/serien', default_sites: 'sto, burningseries', created_at: 'x' },
      { id: 5, name: 'Anime', path: '/media/anime', default_sites: 'megakino,aniworld', created_at: 'x' },
      { id: 6, name: 'Anime 2', path: '/media/anime2', default_sites: 'aniworld', created_at: 'x' },
    ];
    const stoReq: DownloadRequest = {
      jobId: 9,
      ref: { source: 'aniworld', kind: 'episode', site: 'sto', seriesUrl: STO, episodeUrl: `${STO}/staffel-1/episode-1`, siteSeason: 1, siteEpisode: 1 },
      language: 'German Dub',
      title: 'Dark S01E01',
      tempDir: '/tmp',
    };
    await adapter.enqueue([req(1, 1, 1), stoReq]);
    await adapter.enqueue([req(2, 1, 2)]);
    const posts = fake.requests.filter((r) => r.path === '/api/download').map((r) => r.body as { series_url: string; custom_path_id: number | null });
    expect(posts.map((p) => [p.series_url, p.custom_path_id])).toEqual([
      [FRIEREN, 5],
      [STO, 4],
      [FRIEREN, 5],
    ]);
    expect(fake.requests.filter((r) => r.path === '/api/custom-paths')).toHaveLength(1);
  });

  it('"Standard" without a matching default_sites entry → null (downloader default path)', async () => {
    setupFrieren();
    fake.customPaths = [{ id: 4, name: 'Serien', path: '/media/serien', default_sites: 'sto', created_at: 'x' }];
    await adapter.enqueue([req(1, 1, 1)]);
    expect(fake.requests.find((r) => r.path === '/api/download')!.body).toMatchObject({ custom_path_id: null });
  });

  it('an explicitly configured custom path wins for all sites', async () => {
    setupFrieren();
    settings = { ...settings, aniworldCustomPathId: 4 };
    fake.customPaths = [{ id: 5, name: 'Anime', path: '/media/anime', default_sites: 'aniworld', created_at: 'x' }];
    await adapter.enqueue([req(1, 1, 1)]);
    expect(fake.requests.find((r) => r.path === '/api/download')!.body).toMatchObject({ custom_path_id: 4 });
    expect(fake.requests.filter((r) => r.path === '/api/custom-paths')).toHaveLength(0);
  });

  it('unreadable /api/custom-paths → null, download still enqueued', async () => {
    setupFrieren();
    fake.failures.set('/api/custom-paths', [500, 'boom']);
    const res = await adapter.enqueue([req(1, 1, 1)]);
    expect(res.get(1)).toMatchObject({ ok: true });
    expect(fake.requests.find((r) => r.path === '/api/download')!.body).toMatchObject({ custom_path_id: null });
  });

  it('propagates the server error message per group', async () => {
    fake.failures.set('/api/download', [403, 'English Sub downloads are disabled']);
    const res = await adapter.enqueue([req(1, 1, 1, 'English Sub')]);
    expect(res.get(1)).toMatchObject({ ok: false });
    expect((res.get(1) as { error: string }).error).toContain('English Sub downloads are disabled');
  });
});

describe('poll', () => {
  const eps = [1, 2, 3].map((e) => `${FRIEREN}/staffel-1/episode-${e}`);
  const folder = () => path.join(dlRoot, "Frieren Beyond Journey's End (2023) [imdbid-tt22248376]", 'Season 01');
  const ids = (q: number) => eps.map((u) => makeDownloadId(q, u));

  it('queued item → all queued; unknown id → unknown', async () => {
    const row = fake.addQueueRow({ title: "Frieren: Beyond Journey's End", episodes: eps });
    const res = await adapter.poll([...ids(row.id), makeDownloadId(99, eps[0]!), 'garbage']);
    expect(res.get(ids(row.id)[0]!)!.state).toBe('queued');
    expect(res.get(makeDownloadId(99, eps[0]!))!.state).toBe('unknown');
    expect(res.get('garbage')!.state).toBe('unknown');
  });

  it('running item: done episodes complete (file found), current downloading with ffmpeg percent, rest queued', async () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), "Frieren Beyond Journey's End S01E001.mkv"), 'x');
    const row = fake.addQueueRow({ title: "Frieren: Beyond Journey's End", episodes: eps, status: 'running', current_episode: 1, current_url: eps[1]! });
    fake.ffmpeg = { percent: 42.3, time: '00:10:12', speed: '3x', bandwidth: '4 MB/s', active: true };
    const res = await adapter.poll(ids(row.id));
    const [a, b, c] = ids(row.id).map((id) => res.get(id)!);
    expect(a).toMatchObject({ state: 'completed', filePath: path.join(folder(), "Frieren Beyond Journey's End S01E001.mkv") });
    expect(adapter.imdbIdForFile(a!.filePath!)).toBe('tt22248376');
    expect(b!.state).toBe('downloading');
    expect(b!.progress).toBeCloseTo(0.423);
    expect(c).toMatchObject({ state: 'queued' });
  });

  it('completed with partial errors and a missing file', async () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), "Frieren Beyond Journey's End S01E001.mkv"), 'x');
    const row = fake.addQueueRow({
      title: "Frieren: Beyond Journey's End",
      episodes: eps,
      status: 'completed',
      current_episode: 3,
      current_url: '',
      errors: JSON.stringify([{ url: eps[1]!, error: 'No provider found for German Sub' }]),
    });
    const res = await adapter.poll(ids(row.id));
    const [a, b, c] = ids(row.id).map((id) => res.get(id)!);
    expect(a!.state).toBe('completed');
    expect(b).toMatchObject({ state: 'failed', error: 'AniWorld: No provider found for German Sub' });
    // no episode error → trusted as done even though the file is not found (root is mounted)
    expect(c).toEqual({ state: 'completed', progress: 1, filePath: `aniworld://${row.id}/${eps[2]}`, relativePath: null, fileVerified: false });
  });

  it('failed and cancelled items', async () => {
    const failed = fake.addQueueRow({ title: 'X', episodes: [eps[0]!], status: 'failed', errors: JSON.stringify([{ url: eps[0]!, error: 'boom', captcha_url: 'https://kinox.to/x' }]) });
    const cancelled = fake.addQueueRow({ title: 'X', episodes: eps, status: 'cancelled', current_episode: 1 });
    fs.mkdirSync(path.join(dlRoot, 'X (2020)/Season 01'), { recursive: true });
    fs.writeFileSync(path.join(dlRoot, 'X (2020)/Season 01/X S01E001.mkv'), 'x');
    const res = await adapter.poll([makeDownloadId(failed.id, eps[0]!), ...ids(cancelled.id)]);
    expect(res.get(makeDownloadId(failed.id, eps[0]!))!.error).toContain('Captcha');
    expect(res.get(ids(cancelled.id)[0]!)!.state).toBe('completed');
    expect(res.get(ids(cancelled.id)[1]!)).toMatchObject({ state: 'failed', error: 'Im AniWorld-Downloader abgebrochen', cancelled: true });
  });

  it('crashed item ("failed" without errors) → finished episodes count as done', async () => {
    const crashed = fake.addQueueRow({ title: 'Nope', episodes: eps, status: 'failed', current_episode: 1 });
    const res = await adapter.poll(ids(crashed.id));
    const [a, b] = ids(crashed.id).map((id) => res.get(id)!);
    expect(a).toEqual({ state: 'completed', progress: 1, filePath: `aniworld://${crashed.id}/${eps[0]}`, relativePath: null, fileVerified: false });
    expect(b).toMatchObject({ state: 'failed', error: 'AniWorld-Downloader meldet "failed" ohne Episodenfehler' });
  });

  it('looks in the mapped custom path', async () => {
    const custom = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-custom-'));
    try {
      fake.customPaths = [{ id: 2, name: 'Anime', path: custom, default_sites: 'aniworld', created_at: 'x' }];
      fs.mkdirSync(path.join(custom, 'X (2020)/Season 01'), { recursive: true });
      fs.writeFileSync(path.join(custom, 'X (2020)/Season 01/X S01E001.mkv'), 'x');
      const row = fake.addQueueRow({ title: 'X', episodes: [eps[0]!], status: 'completed', current_episode: 1, custom_path_id: 2 });
      const res = await adapter.poll([makeDownloadId(row.id, eps[0]!)]);
      expect(res.get(makeDownloadId(row.id, eps[0]!))!.filePath).toBe(path.join(custom, 'X (2020)/Season 01/X S01E001.mkv'));
    } finally {
      fs.rmSync(custom, { recursive: true, force: true });
    }
  });

  it('reports the path relative to the download root', async () => {
    fs.mkdirSync(folder(), { recursive: true });
    fs.writeFileSync(path.join(folder(), "Frieren Beyond Journey's End S01E001.mkv"), 'x');
    const row = fake.addQueueRow({ title: "Frieren: Beyond Journey's End", episodes: [eps[0]!], status: 'completed', current_episode: 1 });
    const st = (await adapter.poll([makeDownloadId(row.id, eps[0]!)])).get(makeDownloadId(row.id, eps[0]!))!;
    expect(st).toMatchObject({
      state: 'completed',
      relativePath: path.join("Frieren Beyond Journey's End (2023) [imdbid-tt22248376]", 'Season 01', "Frieren Beyond Journey's End S01E001.mkv"),
    });
    expect(st.fileVerified).toBeUndefined();
  });

  it('download root not mounted → trusts the queue status with a placeholder', async () => {
    settings = { ...settings, aniworldDownloadPath: path.join(dlRoot, 'not-mounted') };
    const row = fake.addQueueRow({
      title: 'X',
      episodes: eps,
      status: 'completed',
      current_episode: 3,
      errors: JSON.stringify([{ url: eps[1]!, error: 'No provider found' }]),
    });
    const res = await adapter.poll(ids(row.id));
    const [a, b] = ids(row.id).map((id) => res.get(id)!);
    expect(a).toEqual({ state: 'completed', progress: 1, filePath: `aniworld://${row.id}/${eps[0]}`, relativePath: null, fileVerified: false });
    expect(b).toMatchObject({ state: 'failed' });
  });

  it('custom path not mounted (default root is) → trusted completion; running items wait', async () => {
    fake.customPaths = [{ id: 2, name: 'Anime', path: '/definitely/not/mounted/anime', default_sites: 'aniworld', created_at: 'x' }];
    const done = fake.addQueueRow({ title: 'X', episodes: [eps[0]!], status: 'completed', current_episode: 1, custom_path_id: 2 });
    const running = fake.addQueueRow({ title: 'X', episodes: eps, status: 'running', current_episode: 1, custom_path_id: 2 });
    const failed = fake.addQueueRow({ title: 'X', episodes: [eps[0]!], status: 'failed', current_episode: 0, custom_path_id: 2 });
    const res = await adapter.poll([makeDownloadId(done.id, eps[0]!), makeDownloadId(running.id, eps[0]!), makeDownloadId(failed.id, eps[0]!)]);
    expect(res.get(makeDownloadId(done.id, eps[0]!))).toMatchObject({ state: 'completed', fileVerified: false, filePath: `aniworld://${done.id}/${eps[0]}` });
    expect(res.get(makeDownloadId(running.id, eps[0]!))).toMatchObject({ state: 'downloading', progress: 1 });
    // crashed before episode 0 finished
    expect(res.get(makeDownloadId(failed.id, eps[0]!))).toMatchObject({ state: 'failed' });
  });

  it('maps a custom path below the downloader root onto the local download path', async () => {
    fake.customPaths = [{ id: 3, name: 'Anime', path: '/app/Downloads/Anime', default_sites: 'aniworld', created_at: 'x' }];
    fs.mkdirSync(path.join(dlRoot, 'Anime/X (2020)/Season 01'), { recursive: true });
    fs.writeFileSync(path.join(dlRoot, 'Anime/X (2020)/Season 01/X S01E001.mkv'), 'x');
    const row = fake.addQueueRow({ title: 'X', episodes: [eps[0]!], status: 'completed', current_episode: 1, custom_path_id: 3 });
    const st = (await adapter.poll([makeDownloadId(row.id, eps[0]!)])).get(makeDownloadId(row.id, eps[0]!))!;
    expect(st).toMatchObject({ state: 'completed', filePath: path.join(dlRoot, 'Anime/X (2020)/Season 01/X S01E001.mkv'), relativePath: path.join('X (2020)', 'Season 01', 'X S01E001.mkv') });
  });

  it('throws on connection errors (job keeps its state)', async () => {
    await fake.stop();
    await expect(adapter.poll([makeDownloadId(1, eps[0]!)])).rejects.toThrow();
  });
});

describe('cancel', () => {
  it('cancels the queue item only when all open episodes are cancelled', async () => {
    const eps = [1, 2].map((e) => `${FRIEREN}/staffel-1/episode-${e}`);
    const row = fake.addQueueRow({ title: 'F', episodes: eps });
    await adapter.cancel(makeDownloadId(row.id, eps[0]!));
    expect(fake.requests.some((r) => r.path.endsWith('/cancel'))).toBe(false);
    expect((await adapter.poll([makeDownloadId(row.id, eps[0]!)])).get(makeDownloadId(row.id, eps[0]!))).toMatchObject({ state: 'failed', error: 'Abgebrochen', cancelled: true });
    expect(row.status).toBe('queued');
    await adapter.cancel(makeDownloadId(row.id, eps[1]!));
    expect(fake.requests.filter((r) => r.path === `/api/queue/${row.id}/cancel`)).toHaveLength(1);
    expect(row.status).toBe('cancelled');
  });

  it('running item: already finished episodes do not block the cancel', async () => {
    const eps = [1, 2].map((e) => `${FRIEREN}/staffel-1/episode-${e}`);
    const row = fake.addQueueRow({ title: 'F', episodes: eps, status: 'running', current_episode: 1 });
    await adapter.cancel(makeDownloadId(row.id, eps[1]!));
    expect(row.cancel_requested).toBe(1);
  });
});

describe('searchCandidates', () => {
  it('series and movie candidates', async () => {
    setupFrieren();
    fake.search.set('aniworld|frieren', [{ title: "Frieren: Beyond Journey's End", url: FRIEREN }]);
    fake.episodes.set(`${FRIEREN}/filme`, [{ url: `${FRIEREN}/filme/film-1`, episode_number: 1, title_de: 'Frieren Film' }]);
    const s = await adapter.searchCandidates('series', 'Frieren', 'anime');
    expect(s[0]!.ref).toMatchObject({ kind: 'series', seriesUrl: FRIEREN });
    const m = await adapter.searchCandidates('movie', 'Frieren', 'anime');
    expect(m[0]!.ref).toMatchObject({ kind: 'movie', episodeUrl: `${FRIEREN}/filme/film-1` });
  });
});
