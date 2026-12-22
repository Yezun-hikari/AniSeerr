import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLog } from '../../test/fixtures/arr/fakes.ts';
import { QUALITY_PROFILES, type Language } from '../domain/types.ts';
import { FAILED_BACKOFF_MS, JobEngine, SYNTHETIC_ITEM_BYTES } from './engine.ts';
import { episodeRef, expectValidHistory, harness, movieRef, type Harness } from './harness.test.ts';

const HOUR = 3_600_000;
let h: Harness;

beforeEach(async () => {
  h = await harness();
});
afterEach(() => {
  expectValidHistory(h);
  h.cleanup();
});

const found = (source: 'xtream' | 'aniworld', ref = movieRef(source)) => () => ({ status: 'found' as const, ref, language: 'German Dub' as const });

describe('movie flow', () => {
  it('requested → found → queued → downloading → imported with file moved and movie_files row', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    h.engine.requestMovie(movieId, { seerrUserId: null }); // no duplicate
    expect(h.engine.jobs.all()).toHaveLength(1);

    await h.engine.tick();
    let job = h.engine.jobs.all()[0]!;
    expect(job.state).toBe('queued');
    expect(job.source).toBe('xtream');
    const req = h.xtream.enqueued[0]!;
    expect(req.title).toBe('Spirited Away (2001)');
    expect(req.tempDir).toBe(path.join(h.animeRoot, '.aniseerr-tmp'));
    expect(h.aniworld.movieWanted).toHaveLength(0);
    expect(h.xtream.movieWanted[0]!.category).toBe('anime');
    expect(h.xtream.movieWanted[0]!.langs).toEqual(h.settings.get().langAnime);

    h.xtream.statuses.set(job.downloadId!, { state: 'downloading', bytesTotal: 1000, bytesDone: 250, etaSeconds: 60 });
    await h.engine.tick();
    job = h.engine.jobs.get(job.id)!;
    expect(job.state).toBe('downloading');
    const [q] = h.engine.queue('radarr');
    expect(q).toMatchObject({ title: 'Spirited Away (2001)', sizeBytes: 1000, sizeLeftBytes: 750, timeleftSeconds: 60, downloadId: job.downloadId, movieId });
    expect(q!.etaAt).toBe(new Date(h.clock.t.getTime() + 60_000).toISOString());
    expect(h.engine.queue('sonarr')).toEqual([]);

    const tmp = path.join(req.tempDir, 'xtream-movie-101.mkv');
    fs.mkdirSync(req.tempDir, { recursive: true });
    fs.writeFileSync(tmp, 'x'.repeat(1000));
    h.xtream.statuses.set(job.downloadId!, { state: 'completed', bytesTotal: 1000, bytesDone: 1000, filePath: tmp });
    await h.engine.tick();
    job = h.engine.jobs.get(job.id)!;
    expect(job.state).toBe('imported');
    const movie = h.library.movies.get(movieId)!;
    const file = h.library.files.movieFileByMovie(movieId)!;
    expect(file.path).toBe(path.join(movie.path, 'Spirited Away (2001).mkv'));
    expect(file.relativePath).toBe('Spirited Away (2001).mkv');
    expect(file).toMatchObject({ size: 1000, source: 'xtream', language: 'German Dub' });
    expect(fs.existsSync(file.path)).toBe(true);
    expect(fs.existsSync(tmp)).toBe(false);
    expect(h.engine.queue('radarr')).toEqual([]);
    expect(h.engine.jobs.events(job.id).map((e) => e.toState)).toEqual([
      'requested',
      'searching',
      'found',
      'queued',
      'downloading',
      'importing',
      'imported',
    ]);

    // Imported with file → requests are no-ops; file row gone → requested again.
    h.engine.requestMovie(movieId, { seerrUserId: null, force: true });
    expect(h.engine.jobs.get(job.id)!.state).toBe('imported');
    h.library.files.deleteMovieFile(file.id);
    h.engine.requestMovie(movieId, { seerrUserId: null });
    expect(h.engine.jobs.get(job.id)!.state).toBe('requested');
    expect(h.engine.jobs.all()).toHaveLength(1);
  });

  it('IMDb mismatch from an AniWorld folder → failed without auto retry, file left in place', async () => {
    const movieId = await h.addMovie();
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    expect(job.state).toBe('queued');
    const src = h.file('downloads/Other (2001) [imdbid-tt0000001]/Season 00/Other S00E001.mkv');
    h.aniworld.statuses.set(job.downloadId!, { state: 'completed', progress: 1, filePath: src });
    await h.engine.tick();
    const after = h.engine.jobs.get(job.id)!;
    expect(after.state).toBe('failed');
    expect(after.lastError).toBe('IMDb-ID passt nicht (tt0000001 ≠ tt0245429) – falsche Zuordnung?');
    expect(after.nextAttemptAt).toBeNull();
    expect(fs.existsSync(src)).toBe(true);
    expect(h.library.files.movieFileByMovie(movieId)).toBeNull();
    expect(h.engine.queue('radarr')).toEqual([]); // no pending retry → not in queue
  });

  it('matching IMDb id imports the AniWorld file', async () => {
    const movieId = await h.addMovie();
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    const src = h.file('downloads/Spirited Away (2001) [imdbid-tt0245429]/Season 00/Spirited Away S00E001.mp4');
    h.aniworld.statuses.set(job.downloadId!, { state: 'completed', progress: 1, filePath: src });
    await h.engine.tick();
    expect(h.engine.jobs.get(job.id)!.state).toBe('imported');
    // Registered in place: the downloader's file is neither moved nor renamed.
    expect(h.library.files.movieFileByMovie(movieId)).toMatchObject({ path: src, source: 'aniworld', size: 10 });
    expect(fs.readFileSync(src, 'utf8')).toBe('video-data');
    expect(fs.existsSync(h.library.movies.get(movieId)!.path)).toBe(false);
  });

  it('AniWorld unverified completion (downloader folder not mounted) → imported with placeholder', async () => {
    const movieId = await h.addMovie();
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    const placeholder = 'aniworld://3/https://aniworld.to/anime/stream/x/filme/film-1';
    h.aniworld.statuses.set(job.downloadId!, { state: 'completed', progress: 1, filePath: placeholder, fileVerified: false });
    await h.engine.tick();
    expect(h.engine.jobs.get(job.id)!.state).toBe('imported');
    expect(h.library.files.movieFileByMovie(movieId)).toMatchObject({ path: placeholder, size: 0, source: 'aniworld' });
  });
});

describe('language quality profile', () => {
  const profile = (language: Language) => QUALITY_PROFILES.find((p) => p.language === language)!.id;

  it('pins exactly the chosen language for movies and series, over user preferences; "Any" keeps them', async () => {
    const movieId = await h.addMovie();
    const seriesId = await h.addSeries();
    h.library.seerrUsers.upsert(5, 'alice');
    h.library.seerrUsers.setLanguages(5, { animeLangs: ['German Sub'] });
    h.library.movies.update(movieId, { qualityProfileId: profile('English Dub') });
    h.library.series.update(seriesId, { qualityProfileId: profile('English Sub') });
    h.engine.requestMovie(movieId, { seerrUserId: 5 });
    h.engine.requestEpisodes([h.episodeId(1, 1)], { seerrUserId: 5 });
    await h.engine.tick();
    for (const source of [h.xtream, h.aniworld]) {
      expect(source.movieWanted[0]!.langs).toEqual(['English Dub']);
      expect(source.seriesWanted[0]!.langs).toEqual(['English Sub']);
    }

    h.library.series.update(seriesId, { qualityProfileId: 1 });
    h.engine.requestEpisodes([h.episodeId(1, 2)], { seerrUserId: 5 });
    await h.engine.tick();
    expect(h.xtream.seriesWanted.at(-1)!.langs).toEqual(['German Sub']);
  });

  it('rejects a result in another language (manual override) and uses the next source', async () => {
    const movieId = await h.addMovie();
    h.library.movies.update(movieId, { qualityProfileId: profile('English Dub') });
    h.xtream.movieFn = found('xtream'); // German Dub
    h.aniworld.movieFn = () => ({ status: 'found', ref: movieRef('aniworld'), language: 'English Dub' });
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    expect(h.xtream.enqueued).toEqual([]);
    expect(h.engine.jobs.all()[0]).toMatchObject({ state: 'queued', source: 'aniworld', language: 'English Dub' });
  });

  it('cancels a queued download when the profile changes to another language', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const old = h.engine.jobs.all()[0]!;
    h.library.movies.update(movieId, { qualityProfileId: profile('English Sub') });
    await h.engine.tick();
    expect(h.xtream.cancelled).toEqual([old.downloadId]);
    expect(h.xtream.movieWanted.at(-1)!.langs).toEqual(['English Sub']);
    expect(h.engine.jobs.get(old.id)).toMatchObject({ state: 'not_found', downloadId: null });
  });
});

describe('series flow', () => {
  it('xtream finds ep1, aniworld ep2, the rest not_found with reasons of both sources', async () => {
    await h.addSeries();
    const [e1, e2, e3] = [h.episodeId(1, 1), h.episodeId(1, 2), h.episodeId(1, 3)];
    h.xtream.episodesFn = (w) =>
      new Map(w.episodes.map((e) => [e.episodeId, e.episodeId === e1 ? { status: 'found', ref: episodeRef('xtream', 1, 1), language: 'German Dub' } : { status: 'not_found', reason: 'fehlt', candidates: [] }]));
    h.aniworld.episodesFn = (w) =>
      new Map(w.episodes.map((e) => [e.episodeId, e.episodeId === e2 ? { status: 'found', ref: episodeRef('aniworld', 1, 2), language: 'German Sub' } : { status: 'not_found', reason: 'nicht gefunden', candidates: [] }]));
    h.engine.requestEpisodes([e1, e2, e3, h.episodeId(1, 4)], { seerrUserId: null });
    await h.engine.tick();

    expect(h.xtream.seriesWanted).toHaveLength(1);
    expect(h.xtream.seriesWanted[0]!.episodes).toHaveLength(4);
    expect(h.aniworld.seriesWanted[0]!.episodes.map((e) => e.episodeId)).not.toContain(e1);
    const j1 = h.engine.jobs.latestForEpisode(e1)!;
    const j2 = h.engine.jobs.latestForEpisode(e2)!;
    const j3 = h.engine.jobs.latestForEpisode(e3)!;
    expect([j1.state, j1.source]).toEqual(['queued', 'xtream']);
    expect([j2.state, j2.source, j2.language]).toEqual(['queued', 'aniworld', 'German Sub']);
    expect(j3.state).toBe('not_found');
    expect(j3.lastError).toBe('xtream: fehlt; aniworld: nicht gefunden');
    expect(h.xtream.enqueued.map((r) => r.title)).toEqual(["Frieren: Beyond Journey's End S01E01"]);

    // AniWorld reports only a fraction → synthetic 1 GiB scale.
    h.aniworld.statuses.set(j2.downloadId!, { state: 'downloading', progress: 0.5 });
    await h.engine.tick();
    const queue = h.engine.queue('sonarr');
    expect(queue).toHaveLength(2);
    const q2 = queue.find((q) => q.episodeId === e2)!;
    expect(q2).toMatchObject({
      title: "Frieren: Beyond Journey's End - S01E02",
      state: 'downloading',
      sizeBytes: SYNTHETIC_ITEM_BYTES,
      sizeLeftBytes: SYNTHETIC_ITEM_BYTES / 2,
      timeleftSeconds: null,
      source: 'aniworld',
    });
    expect(q2.seriesId).toBe(h.library.series.list()[0]!.id);
    const q1 = queue.find((q) => q.episodeId === e1)!;
    expect(q1).toMatchObject({ state: 'queued', sizeBytes: SYNTHETIC_ITEM_BYTES, sizeLeftBytes: SYNTHETIC_ITEM_BYTES });

    // Import of the AniWorld episode (no IMDb folder → no check).
    const src = h.file('downloads/Frieren/Season 01/Frieren S01E002.mkv');
    h.aniworld.statuses.set(j2.downloadId!, { state: 'completed', progress: 1, filePath: src, relativePath: 'Frieren/Season 01/Frieren S01E002.mkv' });
    await h.engine.tick();
    const series = h.library.series.list()[0]!;
    const f = h.library.files.episodeFileByEpisode(e2)!;
    expect(f.path).toBe(src);
    expect(f.relativePath).toBe('Frieren/Season 01/Frieren S01E002.mkv');
    expect(f).toMatchObject({ source: 'aniworld', language: 'German Sub' });
    expect(fs.existsSync(src)).toBe(true);
    expect(fs.existsSync(series.path)).toBe(false);
  });

  it('uses per-user language overrides, else the global list', async () => {
    await h.addSeries();
    h.library.seerrUsers.upsert(5, 'alice');
    h.library.seerrUsers.setLanguages(5, { animeLangs: ['German Sub'] });
    h.library.seerrUsers.upsert(6, 'bob');
    h.engine.requestEpisodes([h.episodeId(1, 1)], { seerrUserId: 5 });
    h.engine.requestEpisodes([h.episodeId(1, 2)], { seerrUserId: 6 });
    await h.engine.tick();
    const langs = h.xtream.seriesWanted.map((w) => [w.episodes[0]!.episodeNumber, w.langs]);
    expect(langs).toContainEqual([1, ['German Sub']]);
    expect(langs).toContainEqual([2, h.settings.get().langAnime]);
    expect(h.engine.jobs.latestForEpisode(h.episodeId(1, 1))!.seerrUserId).toBe(5);
  });

  it('metadata failure → failed with reason', async () => {
    await h.addSeries();
    h.metadata.seriesByTmdb = async () => {
      throw new Error('TMDB down');
    };
    h.engine.requestEpisodes([h.episodeId(1, 1)], { seerrUserId: null });
    await h.engine.tick();
    const j = h.engine.jobs.latestForEpisode(h.episodeId(1, 1))!;
    expect(j.state).toBe('failed');
    expect(j.lastError).toBe('Metadaten nicht abrufbar: TMDB down');
    expect(j.nextAttemptAt).not.toBeNull();
  });
});

describe('retries', () => {
  it('not_found is searched again every notFoundRetryHours and stops after notFoundRetryDays', async () => {
    const movieId = await h.addMovie();
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const id = h.engine.jobs.all()[0]!.id;
    expect(h.engine.jobs.get(id)!.state).toBe('not_found');
    expect(h.xtream.movieWanted).toHaveLength(1);

    h.advance(11 * HOUR);
    await h.engine.tick();
    expect(h.xtream.movieWanted).toHaveLength(1);
    h.advance(1 * HOUR);
    await h.engine.tick();
    expect(h.xtream.movieWanted).toHaveLength(2);
    expect(h.engine.jobs.get(id)!.state).toBe('not_found');

    for (let i = 0; i < 40; i++) {
      h.advance(12 * HOUR);
      await h.engine.tick();
    }
    const calls = h.xtream.movieWanted.length;
    expect(calls).toBeGreaterThan(20);
    expect(calls).toBeLessThanOrEqual(1 + (14 * 24) / 12);
    const job = h.engine.jobs.get(id)!;
    expect(job.state).toBe('not_found');
    expect(job.nextAttemptAt).toBeNull();
    h.advance(48 * HOUR);
    await h.engine.tick();
    expect(h.xtream.movieWanted.length).toBe(calls);

    // A forced search (Seerr search command) restarts it.
    h.engine.requestMovie(movieId, { seerrUserId: null, force: true });
    expect(h.engine.jobs.get(id)!.state).toBe('searching');
  });

  it('failed jobs retry with 5 min × attempts backoff up to failedMaxAttempts', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.xtream.enqueueFn = () => ({ ok: false, error: 'kaputt' });
    h.engine.requestMovie(movieId, { seerrUserId: null });
    // Each attempt takes two ticks: refused at xtream → fallback search (aniworld: not found) → failed.
    await h.engine.tick();
    await h.engine.tick();
    const id = h.engine.jobs.all()[0]!.id;
    let job = h.engine.jobs.get(id)!;
    expect(job).toMatchObject({ state: 'failed', attempts: 1, lastError: 'xtream: kaputt' });
    expect(job.nextAttemptAt).toBe(new Date(h.clock.t.getTime() + FAILED_BACKOFF_MS).toISOString());
    // Pending retry → visible in the queue as failed.
    expect(h.engine.queue('radarr')[0]).toMatchObject({ state: 'failed', errorMessage: 'xtream: kaputt', downloadId: `aniseerr-${id}` });

    h.advance(FAILED_BACKOFF_MS - 1000);
    await h.engine.tick();
    expect(h.engine.jobs.get(id)!.attempts).toBe(1);
    h.advance(1000);
    await h.engine.tick();
    await h.engine.tick();
    job = h.engine.jobs.get(id)!;
    expect(job).toMatchObject({ state: 'failed', attempts: 2 });
    expect(job.nextAttemptAt).toBe(new Date(h.clock.t.getTime() + 2 * FAILED_BACKOFF_MS).toISOString());
    h.advance(2 * FAILED_BACKOFF_MS);
    await h.engine.tick();
    await h.engine.tick();
    job = h.engine.jobs.get(id)!;
    expect(job).toMatchObject({ state: 'failed', attempts: 3, nextAttemptAt: null });
    h.advance(HOUR);
    await h.engine.tick();
    expect(h.engine.jobs.get(id)!.attempts).toBe(3);
    expect(h.engine.queue('radarr')).toEqual([]);
    expect(h.xtream.enqueued).toHaveLength(3);
  });

  it('a download failure counts as an attempt', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    h.xtream.statuses.set(job.downloadId!, { state: 'failed', error: 'HTTP 404' });
    await h.engine.tick();
    // First the fallback search (aniworld finds nothing), then the attempt fails with the download error.
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'searching', attempts: 0, failedSources: ['xtream'] });
    await h.engine.tick();
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'failed', attempts: 1, lastError: 'HTTP 404', failedSources: [] });
  });

  it('a download cancelled at the source fails the attempt without fallback', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    h.xtream.statuses.set(job.downloadId!, { state: 'failed', error: 'Im AniWorld-Downloader abgebrochen', cancelled: true });
    await h.engine.tick();
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'failed', attempts: 1, source: 'xtream', failedSources: [] });
    expect(h.aniworld.enqueued).toHaveLength(0);
  });
});

describe('notifications (issue #14)', () => {
  it('final failure notifies once, retryable failures do not', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.xtream.enqueueFn = () => ({ ok: false, error: 'kaputt' });
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    await h.engine.tick();
    expect(h.engine.jobs.all()[0]).toMatchObject({ state: 'failed', attempts: 1 });
    expect(h.notified).toEqual([]);
    h.advance(FAILED_BACKOFF_MS);
    await h.engine.tick();
    await h.engine.tick();
    expect(h.notified).toEqual([]);
    h.advance(2 * FAILED_BACKOFF_MS);
    await h.engine.tick();
    await h.engine.tick();
    expect(h.engine.jobs.all()[0]).toMatchObject({ state: 'failed', attempts: 3, nextAttemptAt: null });
    expect(h.notified).toEqual(['Fehlgeschlagen: Spirited Away (2001) – xtream: kaputt']);
    h.advance(HOUR);
    await h.engine.tick();
    expect(h.notified).toHaveLength(1);
  });

  it('lowering failedMaxAttempts ends pending retries with a notification', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.xtream.enqueueFn = () => ({ ok: false, error: 'kaputt' });
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    await h.engine.tick();
    expect(h.engine.jobs.all()[0]).toMatchObject({ state: 'failed', attempts: 1 });
    expect(h.notified).toEqual([]);
    h.settings.update({ failedMaxAttempts: 1 });
    await h.engine.tick();
    expect(h.engine.jobs.all()[0]).toMatchObject({ state: 'failed', nextAttemptAt: null });
    expect(h.notified).toEqual(['Fehlgeschlagen: Spirited Away (2001) – xtream: kaputt']);
    await h.engine.tick();
    expect(h.notified).toHaveLength(1);
  });

  it('not_found notifies once, not again after the automatic re-search', async () => {
    const movieId = await h.addMovie();
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    expect(h.engine.jobs.all()[0]!.state).toBe('not_found');
    expect(h.notified).toHaveLength(1);
    expect(h.notified[0]).toMatch(/^Nicht gefunden: Spirited Away \(2001\) – /);
    h.advance(12 * HOUR);
    await h.engine.tick();
    expect(h.xtream.movieWanted).toHaveLength(2);
    expect(h.engine.jobs.all()[0]!.state).toBe('not_found');
    expect(h.notified).toHaveLength(1);
  });

  it('a download failure with fallback to the next source does not notify', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    h.xtream.statuses.set(job.downloadId!, { state: 'failed', error: 'HTTP 404' });
    await h.engine.tick();
    await h.engine.tick();
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'queued', source: 'aniworld' });
    expect(h.notified).toEqual([]);
  });
});

describe('download fallback (issue #15)', () => {
  it('xtream download fails → aniworld is tried in the same attempt, xtream is not searched again', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    expect(job.source).toBe('xtream');
    h.xtream.statuses.set(job.downloadId!, { state: 'failed', error: 'HTTP 404' });
    await h.engine.tick();
    const mid = h.engine.jobs.get(job.id)!;
    expect(mid).toMatchObject({ state: 'searching', attempts: 0, failedSources: ['xtream'], lastError: 'HTTP 404', downloadId: null });
    expect(h.engine.jobs.events(job.id).at(-1)!.message).toBe('Download bei xtream fehlgeschlagen (HTTP 404) – nächste Quelle wird versucht');
    await h.engine.tick();
    const after = h.engine.jobs.get(job.id)!;
    expect(after).toMatchObject({ state: 'queued', source: 'aniworld', attempts: 0, failedSources: ['xtream'], lastError: null });
    expect(h.xtream.movieWanted).toHaveLength(1);
    expect(h.aniworld.movieWanted).toHaveLength(1);
    expect(h.aniworld.movieWanted[0]!.excludeSites).toEqual([]);
  });

  it('all sources fail → failed with the last download error; the retry starts at xtream again', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    // Like the real adapter: an excluded site is skipped.
    h.aniworld.movieFn = (w) => (w.excludeSites?.includes('aniworld') ? { status: 'not_found', reason: 'nichts', candidates: [] } : found('aniworld')());
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const id = h.engine.jobs.all()[0]!.id;
    h.xtream.statuses.set(h.engine.jobs.get(id)!.downloadId!, { state: 'failed', error: 'HTTP 404' });
    await h.engine.tick();
    await h.engine.tick();
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'queued', source: 'aniworld' });
    h.aniworld.statuses.set(h.engine.jobs.get(id)!.downloadId!, { state: 'failed', error: 'Hoster offline' });
    await h.engine.tick();
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'searching', failedSources: ['xtream', 'aniworld:aniworld'] });
    await h.engine.tick();
    expect(h.aniworld.movieWanted.at(-1)!.excludeSites).toEqual(['aniworld']);
    expect(h.xtream.movieWanted).toHaveLength(1);
    let job = h.engine.jobs.get(id)!;
    expect(job).toMatchObject({ state: 'failed', attempts: 1, lastError: 'Hoster offline', failedSources: [] });

    h.advance(FAILED_BACKOFF_MS);
    await h.engine.tick();
    expect(h.xtream.movieWanted).toHaveLength(2);
    expect(h.xtream.movieWanted[1]!.excludeSites).toEqual([]);
    job = h.engine.jobs.get(id)!;
    expect(job).toMatchObject({ state: 'queued', source: 'xtream', attempts: 1, failedSources: [] });
  });

  it('episode: failed AniWorld site → next search excludes it and the job is queued at the next site', async () => {
    await h.addSeries();
    const e1 = h.episodeId(1, 1);
    h.aniworld.episodesFn = (w) =>
      new Map(
        w.episodes.map((e) => [
          e.episodeId,
          { status: 'found', ref: { ...episodeRef('aniworld', 1, 1), site: w.excludeSites?.includes('aniworld') ? 'sto' : 'aniworld' }, language: 'German Dub' },
        ]),
      );
    h.engine.requestEpisodes([e1], { seerrUserId: null });
    await h.engine.tick();
    let job = h.engine.jobs.latestForEpisode(e1)!;
    expect(job).toMatchObject({ state: 'queued', source: 'aniworld', sourceRef: { site: 'aniworld' } });
    h.aniworld.statuses.set(job.downloadId!, { state: 'failed', error: 'Kein Hoster' });
    await h.engine.tick();
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'searching', failedSources: ['aniworld:aniworld'] });
    await h.engine.tick();
    expect(h.aniworld.seriesWanted).toHaveLength(2);
    expect(h.aniworld.seriesWanted[1]!.excludeSites).toEqual(['aniworld']);
    expect(h.xtream.seriesWanted[1]!.excludeSites).toEqual(['aniworld']); // xtream itself is not excluded
    job = h.engine.jobs.get(job.id)!;
    expect(job).toMatchObject({ state: 'queued', source: 'aniworld', sourceRef: { site: 'sto' }, attempts: 0, failedSources: ['aniworld:aniworld'] });
  });

  it('enqueue refused at xtream → falls back to aniworld', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.xtream.enqueueFn = () => ({ ok: false, error: 'kaputt' });
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const id = h.engine.jobs.all()[0]!.id;
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'searching', failedSources: ['xtream'], lastError: 'xtream: kaputt', attempts: 0 });
    await h.engine.tick();
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'queued', source: 'aniworld', attempts: 0, lastError: null });
    expect(h.xtream.movieWanted).toHaveLength(1);
  });

  it('manual retry and a forced re-request clear failedSources', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.xtream.enqueueFn = () => ({ ok: false, error: 'kaputt' });
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const id = h.engine.jobs.all()[0]!.id;
    expect(h.engine.jobs.get(id)!.failedSources).toEqual(['xtream']);
    await h.engine.cancelJob(id, 'abgebrochen');
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'cancelled', failedSources: ['xtream'] });
    expect(h.engine.retryJob(id)).toBe('ok');
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'searching', failedSources: [] });

    await h.engine.tick(); // refused again → searching with ['xtream']
    await h.engine.cancelJob(id, 'abgebrochen');
    h.engine.jobs.transition(id, 'searching', 'test');
    h.engine.jobs.transition(id, 'not_found', 'test');
    expect(h.engine.jobs.get(id)!.failedSources).toEqual(['xtream']);
    h.engine.requestMovie(movieId, { seerrUserId: null, force: true });
    expect(h.engine.jobs.get(id)).toMatchObject({ state: 'searching', failedSources: [] });
  });
});

describe('robustness', () => {
  it('unknown download (source restarted) is re-enqueued without counting an attempt', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    h.xtream.forget(); // → 'unknown'
    await h.engine.tick();
    const after = h.engine.jobs.get(job.id)!;
    expect(after).toMatchObject({ state: 'queued', attempts: 0 });
    expect(h.xtream.enqueued).toHaveLength(2);
    expect(h.xtream.enqueued[1]!.jobId).toBe(job.id);
    expect(after.downloadId).not.toBe(job.downloadId);
    expect(h.engine.jobs.events(job.id).at(-1)!.message).toContain('neu eingereiht');
  });

  it('restart recovery: importing → queued, then re-polled and imported', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    h.engine.jobs.transition(job.id, 'importing', 'simulated crash during import');

    const engine2 = new JobEngine({ db: h.db, settings: h.settings, library: h.library, metadata: h.metadata, sources: [h.xtream, h.aniworld], log: silentLog, now: () => h.clock.t });
    engine2.recover();
    expect(engine2.jobs.get(job.id)!.state).toBe('queued');
    const src = h.file('tmp/xtream-movie-101.mkv');
    h.xtream.statuses.set(job.downloadId!, { state: 'completed', bytesTotal: 10, bytesDone: 10, filePath: src });
    await engine2.tick();
    expect(engine2.jobs.get(job.id)!.state).toBe('imported');
  });

  it('a throwing poll keeps all states', async () => {
    const movieId = await h.addMovie();
    h.aniworld.movieFn = found('aniworld');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    h.aniworld.pollError = new Error('ECONNREFUSED');
    await h.engine.tick();
    await h.engine.tick();
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'queued', attempts: 0, downloadId: job.downloadId });
    expect(h.aniworld.polled.length).toBeGreaterThanOrEqual(2);
  });

  it('cancel calls adapter.cancel and a later request re-monitors', async () => {
    const movieId = await h.addMovie();
    h.xtream.movieFn = found('xtream');
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    const job = h.engine.jobs.all()[0]!;
    await h.engine.cancelMovie(movieId, 'movie unmonitored');
    expect(h.xtream.cancelled).toEqual([job.downloadId]);
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'cancelled' });
    expect(h.engine.jobs.events(job.id).at(-1)!.message).toBe('movie unmonitored');
    expect(h.engine.queue('radarr')).toEqual([]);
    h.engine.requestMovie(movieId, { seerrUserId: 3 });
    expect(h.engine.jobs.get(job.id)).toMatchObject({ state: 'requested', seerrUserId: 3 });
  });

  it('cancelEpisodes cancels not_found jobs without calling the source', async () => {
    await h.addSeries();
    const e1 = h.episodeId(1, 1);
    h.engine.requestEpisodes([e1], { seerrUserId: null });
    await h.engine.tick();
    expect(h.engine.jobs.latestForEpisode(e1)!.state).toBe('not_found');
    await h.engine.cancelEpisodes([e1], 'episodes unmonitored');
    expect(h.engine.jobs.latestForEpisode(e1)!.state).toBe('cancelled');
    expect(h.xtream.cancelled).toEqual([]);
  });

  it('disabled sources are skipped; none enabled → not_found', async () => {
    const movieId = await h.addMovie();
    h.xtream.enabled = false;
    h.aniworld.enabled = false;
    h.engine.requestMovie(movieId, { seerrUserId: null });
    await h.engine.tick();
    expect(h.engine.jobs.all()[0]).toMatchObject({ state: 'not_found', lastError: 'Keine Quelle aktiviert' });
    expect(h.xtream.movieWanted).toHaveLength(0);
  });
});

describe('refreshLibrary', () => {
  it('requests aired monitored episodes and released movies without a job, once', async () => {
    await h.addSeries([
      { seasonNumber: 1, monitored: true },
      { seasonNumber: 2, monitored: true },
    ]);
    const movieId = await h.addMovie();
    const res = await h.engine.refreshLibrary();
    // Season 1: 4 aired; season 2: ep1 aired 2026-01-10, ep2 airs 2099 → skipped.
    expect(res).toEqual({ episodes: 5, movies: 1 });
    expect(h.engine.jobs.latestForEpisode(h.episodeId(2, 2))).toBeNull();
    expect(h.engine.jobs.latestForMovie(movieId)!.state).toBe('requested');
    expect(await h.engine.refreshLibrary()).toEqual({ episodes: 0, movies: 0 });
    expect(h.engine.jobs.all()).toHaveLength(6);
  });
});
