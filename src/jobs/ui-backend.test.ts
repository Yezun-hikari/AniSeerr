import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLog } from '../../test/fixtures/arr/fakes.ts';
import { UiBackendError } from '../web/backend.ts';
import type { MovieActivityDto, SeriesActivityDto } from '../web/dto.ts';
import { episodeRef, expectValidHistory, harness, movieRef, type Harness } from './harness.test.ts';
import { RealUiBackend, seriesRootUrl, siteFromUrl } from './ui-backend.ts';

let h: Harness;
let ui: RealUiBackend;

beforeEach(async () => {
  h = await harness();
  ui = new RealUiBackend({
    db: h.db,
    library: h.library,
    engine: h.engine,
    metadata: h.metadata,
    sources: [h.xtream, h.aniworld],
    settings: h.settings,
    log: silentLog,
  });
});
afterEach(() => {
  expectValidHistory(h);
  h.cleanup();
});

const rejectsWith = async (p: Promise<unknown>, status: number) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(UiBackendError);
  expect((err as UiBackendError).status).toBe(status);
};

describe('activity', () => {
  it('lists movies with their job and series grouped by season, newest first', async () => {
    const seriesId = await h.addSeries([
      { seasonNumber: 1, monitored: true },
      { seasonNumber: 2, monitored: true },
    ]);
    h.engine.requestEpisodes([h.episodeId(1, 2), h.episodeId(1, 1), h.episodeId(2, 1)], { seerrUserId: 4 });
    await h.engine.tick();
    h.advance(60_000);
    const movieId = await h.addMovie();
    h.xtream.movieFn = () => ({ status: 'found', ref: movieRef('xtream'), language: 'German Dub' });
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    h.library.overrides.set('series', seriesId, { source: 'aniworld', ref: { source: 'aniworld', kind: 'series', site: 'aniworld', seriesUrl: 'https://aniworld.to/anime/stream/frieren' }, seasonMap: { '2': 1 }, episodeOffset: 28 });

    const list = await ui.listActivity();
    expect(list.map((a) => a.kind)).toEqual(['movie', 'series']);
    const movie = list[0] as MovieActivityDto;
    expect(movie).toMatchObject({ id: movieId, title: 'Spirited Away', category: 'anime', override: null });
    expect(movie.job).toMatchObject({ state: 'queued', source: 'xtream', seasonNumber: null });
    const series = list[1] as SeriesActivityDto;
    expect(series.seerrUserId).toBe(4);
    expect(series.override).toMatchObject({ source: 'aniworld', episodeOffset: 28, seasonMap: { '2': 1 } });
    expect(series.seasons.map((s) => [s.seasonNumber, s.jobs.map((j) => j.episodeNumber)])).toEqual([
      [1, [1, 2]],
      [2, [1]],
    ]);
    expect(series.seasons[0]!.jobs[0]).toMatchObject({ state: 'not_found', lastError: 'xtream: nichts; aniworld: nichts' });

    const events = await ui.jobEvents(movie.job!.id);
    expect(events!.map((e) => e.toState)).toEqual(['requested', 'searching', 'found', 'queued']);
    expect(await ui.jobEvents(999)).toBeNull();
  });
});

describe('actions', () => {
  it('retry, cancel and research', async () => {
    const movieId = await h.addMovie();
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const id = h.engine.jobs.all()[0]!.id;
    expect(h.engine.jobs.get(id)!.state).toBe('not_found');

    await ui.retryJob(id);
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'searching', attempts: 0, notFoundSince: null });
    await rejectsWith(ui.retryJob(id), 409);
    await rejectsWith(ui.retryJob(12345), 404);

    await ui.cancelJob(id);
    expect(h.engine.jobs.get(id)!.state).toBe('cancelled');
    await rejectsWith(ui.cancelJob(id), 409);

    const r = await ui.research('movie', movieId);
    expect(r.ok).toBe(true);
    expect(h.engine.jobs.get(id)!.state).toBe('searching');
    await rejectsWith(ui.research('series', 999), 404);
  });

  it('research creates jobs for wanted episodes without one', async () => {
    const seriesId = await h.addSeries();
    await ui.research('series', seriesId);
    expect(h.engine.jobs.bySeries(seriesId)).toHaveLength(4);
  });

  it('candidates use the media title or the term and filter by source', async () => {
    const movieId = await h.addMovie();
    h.xtream.candidateList = [{ source: 'xtream', label: 'A', year: 2001, ref: movieRef('xtream'), score: 0.5 }];
    h.aniworld.candidateList = [{ source: 'aniworld', label: 'B', year: 2001, ref: movieRef('aniworld'), score: 0.9 }];
    const all = await ui.candidates('movie', movieId, {});
    expect(all.map((c) => c.label)).toEqual(['B', 'A']);
    expect((await ui.candidates('movie', movieId, { source: 'xtream' })).map((c) => c.label)).toEqual(['A']);
    await rejectsWith(ui.candidates('movie', 999, {}), 404);
  });
});

describe('overrides', () => {
  it('URL → AniWorld series ref, stored and re-searched with the override source first', async () => {
    const seriesId = await h.addSeries();
    h.engine.requestEpisodes([h.episodeId(1, 1)], { seerrUserId: null });
    await h.engine.tick();
    const id = h.engine.jobs.all()[0]!.id;
    expect(h.engine.jobs.get(id)!.state).toBe('not_found');

    await ui.setOverride('series', seriesId, {
      source: 'aniworld',
      url: 'https://aniworld.to/anime/stream/frieren/staffel-1/episode-2',
      seasonMap: { '1': 2 },
      episodeOffset: 0,
    });
    const ov = h.library.overrides.get('series', seriesId, 'aniworld')!;
    expect(ov.ref).toEqual({ source: 'aniworld', kind: 'series', site: 'aniworld', seriesUrl: 'https://aniworld.to/anime/stream/frieren' });
    expect(ov.seasonMap).toEqual({ '1': 2 });
    expect(h.engine.jobs.get(id)!.state).toBe('searching');

    const order: string[] = [];
    h.xtream.episodesFn = (w) => (order.push('xtream'), new Map(w.episodes.map((e) => [e.episodeId, { status: 'not_found', reason: 'x', candidates: [] }])));
    h.aniworld.episodesFn = (w) => {
      order.push('aniworld');
      expect(w.override?.source).toBe('aniworld');
      return new Map(w.episodes.map((e) => [e.episodeId, { status: 'found', ref: episodeRef('aniworld', 2, 1), language: 'German Dub' }]));
    };
    await h.engine.tick();
    expect(order).toEqual(['aniworld']);
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'queued', source: 'aniworld' });

    await rejectsWith(ui.setOverride('series', seriesId, { source: 'aniworld', url: 'https://example.com/x', seasonMap: null, episodeOffset: 0 }), 400);
    await rejectsWith(ui.setOverride('series', seriesId, { source: 'xtream', url: 'https://aniworld.to/anime/stream/x', seasonMap: null, episodeOffset: 0 }), 400);

    await ui.clearOverride('series', seriesId);
    expect(h.library.overrides.list('series', seriesId)).toEqual([]);
  });

  it('URL → AniWorld movie ref; restarts a running download', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = () => ({ status: 'found', ref: movieRef('xtream'), language: 'German Dub' });
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    expect(job.state).toBe('queued');
    await ui.setOverride('movie', movieId, { source: 'aniworld', url: 'https://s.to/serie/stream/x/filme/film-1/', seasonMap: { '1': 1 }, episodeOffset: 3 });
    const ov = h.library.overrides.get('movie', movieId, 'aniworld')!;
    expect(ov).toMatchObject({
      ref: { source: 'aniworld', kind: 'movie', site: 'sto', seriesUrl: 'https://s.to/serie/stream/x', episodeUrl: 'https://s.to/serie/stream/x/filme/film-1' },
      seasonMap: null,
      episodeOffset: 0,
    });
    expect(h.xtream.cancelled).toEqual([job.downloadId]);
    expect(h.engine.jobs.get(job.id)!.state).toBe('searching');
  });

  it('xtreamId → movie ref from the catalog (400 when unknown), series ref', async () => {
    const movieId = await h.addMovie();
    const seriesId = await h.addSeries();
    h.db
      .prepare("INSERT INTO xtream_catalog (kind, xtream_id, name, norm_name, category_id, container_extension, updated_at) VALUES ('vod', 77, 'Chihiro', 'chihiro', '7', 'mkv', 'x')")
      .run();
    await ui.setOverride('movie', movieId, { source: 'xtream', xtreamId: 77, seasonMap: null, episodeOffset: 0 });
    expect(h.library.overrides.get('movie', movieId, 'xtream')!.ref).toEqual({
      source: 'xtream',
      kind: 'movie',
      streamId: 77,
      containerExtension: 'mkv',
      categoryId: '7',
      name: 'Chihiro',
    });
    await rejectsWith(ui.setOverride('movie', movieId, { source: 'xtream', xtreamId: 78, seasonMap: null, episodeOffset: 0 }), 400);
    await ui.setOverride('series', seriesId, { source: 'xtream', xtreamId: 5, seasonMap: null, episodeOffset: 0 });
    expect(h.library.overrides.list('series', seriesId).map((o) => o.ref)).toEqual([{ source: 'xtream', kind: 'series', seriesId: 5 }]);
    await rejectsWith(ui.setOverride('movie', 999, { source: 'xtream', xtreamId: 77, seasonMap: null, episodeOffset: 0 }), 404);
  });

  it('URL helpers', () => {
    expect(siteFromUrl('https://serienstream.to/serie/stream/x')).toBe('sto');
    expect(siteFromUrl('https://bs.to/serie/X/1')).toBe('burningseries');
    expect(siteFromUrl('nonsense')).toBeNull();
    expect(seriesRootUrl('https://bs.to/serie/Lost/1/2-Pilot', 'burningseries')).toBe('https://bs.to/serie/Lost');
  });
});

describe('settings helpers', () => {
  it('connection tests and xtream categories with language mapping', async () => {
    expect(await ui.testConnection('tmdb')).toEqual({ ok: true, message: 'ok' });
    h.aniworld.connection = { ok: false, message: 'down' };
    expect(await ui.testConnection('aniworld')).toEqual({ ok: false, message: 'down' });
    expect(await ui.testConnection('smtp')).toEqual({ ok: false, message: 'E-Mail ist nicht eingerichtet' });
    const withMail = new RealUiBackend({
      db: h.db,
      library: h.library,
      engine: h.engine,
      metadata: h.metadata,
      sources: [],
      settings: h.settings,
      log: silentLog,
      notifier: { sendTest: async () => ({ ok: true, message: 'Testmail an a@b.de gesendet' }) },
    });
    expect(await withMail.testConnection('smtp')).toEqual({ ok: true, message: 'Testmail an a@b.de gesendet' });
    h.db.prepare("INSERT INTO xtream_categories (kind, category_id, name) VALUES ('vod', '1', 'DE | Filme'), ('series', '2', 'EN | Serien')").run();
    h.settings.update({ xtreamCategoryLanguages: { 'series:2': 'English Dub' } });
    const cats = await ui.xtreamCategories();
    expect(cats).toEqual([
      { kind: 'vod', categoryId: '1', name: 'DE | Filme', language: 'German Dub' },
      { kind: 'series', categoryId: '2', name: 'EN | Serien', language: 'English Dub' },
    ]);
  });
});
