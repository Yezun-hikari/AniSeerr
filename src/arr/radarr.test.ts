import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, type TestEnv } from '../../test/fixtures/arr/fakes.ts';
import { isAvailable, releaseDate } from './resources.ts';

const R = '/radarr/api/v3';
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let env: TestEnv;
beforeEach(async () => {
  env = await makeEnv();
});
afterEach(async () => {
  await env.close();
});

/** Seerr's POST /movie body (seerr.md §3.2). */
function seerrMovieBody(tmdbId: number, opts: { tags?: number[]; search?: boolean; root?: string } = {}) {
  return {
    title: 'Spirited Away',
    qualityProfileId: 1,
    profileId: 1,
    titleSlug: String(tmdbId),
    minimumAvailability: 'released',
    tmdbId,
    year: 2001,
    rootFolderPath: opts.root ?? env.roots.movies,
    monitored: true,
    tags: opts.tags ?? [],
    addOptions: { searchForMovie: opts.search ?? true },
  };
}

describe('GET /movie/lookup', () => {
  it('term=tmdb:<id> not in library: no id/hasFile/path, monitored false, tba, isAvailable true', async () => {
    const res = await env.call('GET', `${R}/movie/lookup?term=tmdb:129`);
    expect(res.statusCode).toBe(200);
    const [m] = res.json();
    for (const k of ['id', 'hasFile', 'path', 'statistics', 'sizeOnDisk', 'movieFile']) expect(m).not.toHaveProperty(k);
    expect(m).toMatchObject({
      title: 'Spirited Away',
      originalTitle: '千と千尋の神隠し',
      tmdbId: 129,
      imdbId: 'tt0245429',
      titleSlug: '129',
      monitored: false,
      minimumAvailability: 'tba',
      isAvailable: true,
      qualityProfileId: 0,
      movieFileId: 0,
      year: 2001,
      tags: [],
      added: '0001-01-01T00:00:00Z',
      inCinemas: '2001-07-20T00:00:00Z',
      physicalRelease: '2002-07-19T00:00:00Z',
      digitalRelease: '2003-01-01T00:00:00Z',
      releaseDate: '2002-07-19T00:00:00Z',
      folderName: '',
      website: '',
      remotePoster: expect.any(String),
      folder: 'Spirited Away (2001) [tmdbid-129]',
      ratings: { tmdb: { votes: 0, value: 0, type: 'user' } },
    });
    expect((await env.call('GET', `${R}/movie/lookup?term=tmdb:1`)).json()).toEqual([]);
    expect((await env.call('GET', `${R}/movie/lookup?term=inception`)).json()[0]).toMatchObject({ tmdbId: 27205 });
  });

  it('/movie/lookup/tmdb?tmdbId= always returns a fresh object', async () => {
    await env.call('POST', `${R}/movie`, seerrMovieBody(129, { search: false }));
    const res = await env.call('GET', `${R}/movie/lookup/tmdb?tmdbId=129`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('id');
    expect(res.json().tmdbId).toBe(129);
    expect((await env.call('GET', `${R}/movie/lookup/tmdb?tmdbId=1`)).statusCode).toBe(404);
  });
});

describe('POST /movie (Seerr §3.2)', () => {
  it('creates → 201 with id/titleSlug; requestMovie with user; isAnime via keyword', async () => {
    const tag = (await env.call('POST', `${R}/tag`, { label: '9-carol' })).json();
    const res = await env.call('POST', `${R}/movie`, seerrMovieBody(129, { tags: [tag.id] }));
    expect(res.statusCode).toBe(201);
    const m = res.json();
    expect(m).toMatchObject({
      id: expect.any(Number),
      titleSlug: '129',
      monitored: true,
      hasFile: false,
      movieFileId: 0,
      sizeOnDisk: 0,
      minimumAvailability: 'released',
      isAvailable: true,
      path: `${env.roots.movies}/Spirited Away (2001) [tmdbid-129]`,
      rootFolderPath: env.roots.movies,
      statistics: { movieFileCount: 0, sizeOnDisk: 0, releaseGroups: [], movieFileQualities: [] },
      tags: [tag.id],
    });
    expect(m).not.toHaveProperty('movieFile');
    expect(env.jobs.of('requestMovie')[0]!.args).toEqual([m.id, { seerrUserId: 9 }]);
    expect(env.library.movies.get(m.id)?.isAnime).toBe(true);
  });

  it('isAnime via anime index; no job without searchForMovie', async () => {
    env.anime.tmdbMovie.add(27205);
    const res = await env.call('POST', `${R}/movie`, { ...seerrMovieBody(27205, { search: false }), title: 'Inception' });
    expect(res.statusCode).toBe(201);
    expect(env.library.movies.get(res.json().id)?.isAnime).toBe(true);
    expect(env.jobs.calls).toEqual([]);
  });

  it('duplicate → 400 TmdbId "This movie has already been added"; unknown → 400', async () => {
    await env.call('POST', `${R}/movie`, seerrMovieBody(129));
    const dup = await env.call('POST', `${R}/movie`, seerrMovieBody(129));
    expect(dup.statusCode).toBe(400);
    expect(dup.json()).toEqual([expect.objectContaining({ propertyName: 'TmdbId', errorMessage: 'This movie has already been added' })]);
    const unknown = await env.call('POST', `${R}/movie`, seerrMovieBody(5));
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()[0].propertyName).toBe('TmdbId');
  });
});

describe('language profiles (movie)', () => {
  it('POST stores the chosen profile, PUT changes or keeps it, unknown id rejected', async () => {
    const bad = await env.call('POST', `${R}/movie`, { ...seerrMovieBody(129), qualityProfileId: 99 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()[0].errorMessage).toBe('Quality Profile does not exist');
    const res = await env.call('POST', `${R}/movie`, { ...seerrMovieBody(129, { search: false }), qualityProfileId: 2 });
    expect(res.statusCode).toBe(201);
    const id = res.json().id;
    const stored = async () => (await env.call('GET', `${R}/movie/${id}`)).json().qualityProfileId;
    expect(await stored()).toBe(2);
    expect((await env.call('PUT', `${R}/movie/${id}`, { id, qualityProfileId: 3 })).statusCode).toBe(202);
    await env.call('PUT', `${R}/movie/${id}`, { id });
    expect(await stored()).toBe(3);
    expect((await env.call('PUT', `${R}/movie/${id}`, { id, qualityProfileId: 99 })).statusCode).toBe(400);
    expect(await stored()).toBe(3);
  });
});

describe('GET /movie, /movie?tmdbId=, /movie/{id} (scanner + availability sync)', () => {
  it('hasFile/movieFile/sizeOnDisk once a file exists; Seerr would mark AVAILABLE', async () => {
    const id = (await env.call('POST', `${R}/movie`, seerrMovieBody(129, { search: false }))).json().id;
    expect((await env.call('GET', `${R}/movie`)).json()[0]).toMatchObject({ id, hasFile: false, monitored: true });
    const fileId = env.library.files.setMovieFile(id, {
      path: `${env.roots.movies}/Spirited Away (2001) [tmdbid-129]/Spirited Away (2001).mkv`,
      relativePath: 'Spirited Away (2001).mkv',
      size: 4_000_000_000,
      source: 'xtream',
      language: 'German Dub',
    });
    const [m] = (await env.call('GET', `${R}/movie?tmdbId=129`)).json();
    expect(m).toMatchObject({
      id,
      tmdbId: 129,
      titleSlug: '129',
      hasFile: true,
      movieFileId: fileId,
      sizeOnDisk: 4_000_000_000,
      statistics: { movieFileCount: 1, sizeOnDisk: 4_000_000_000 },
      movieFile: { id: fileId, movieId: id, relativePath: 'Spirited Away (2001).mkv', size: 4_000_000_000, languages: [{ id: 4, name: 'German' }], indexerFlags: 0, qualityCutoffNotMet: false },
    });
    expect(m.movieFile.dateAdded).toMatch(/Z$/);
    // Seerr processRadarrMovie: processing = !hasFile && monitored → AVAILABLE
    expect(!m.hasFile && m.monitored).toBe(false);
    const single = (await env.call('GET', `${R}/movie/${id}`)).json();
    expect(single).toMatchObject({ tmdbId: 129, hasFile: true });
    // lookup of a library movie: id, but no hasFile (Radarr behaviour)
    const [l] = (await env.call('GET', `${R}/movie/lookup?term=tmdb:129`)).json();
    expect(l.id).toBe(id);
    expect(l).not.toHaveProperty('hasFile');
    expect(l.movieFile.id).toBe(fileId);
    expect((await env.call('GET', `${R}/movie?tmdbId=1`)).json()).toEqual([]);
    expect((await env.call('GET', `${R}/movie/999`)).statusCode).toBe(404);
    expect((await env.call('GET', `${R}/moviefile?movieId=${id}`)).json()[0]).toMatchObject({ id: fileId });
    expect((await env.call('GET', `${R}/moviefile/${fileId}`)).json()).toMatchObject({ movieId: id });
    expect((await env.call('GET', `${R}/moviefile`)).statusCode).toBe(400);
  });
});

describe('PUT /movie (Seerr §3.2 step 3)', () => {
  it('re-monitoring an existing movie → 202 with monitored true, requestMovie; unmonitor cancels', async () => {
    const id = (await env.call('POST', `${R}/movie`, { ...seerrMovieBody(129, { search: false }), monitored: false })).json().id;
    const [lookup] = (await env.call('GET', `${R}/movie/lookup?term=tmdb:129`)).json();
    expect(lookup.monitored).toBe(false);
    const tag = (await env.call('POST', `${R}/tag`, { label: '4-dave' })).json();
    const body = {
      ...lookup,
      title: 'Spirited Away',
      qualityProfileId: 1,
      profileId: 1,
      titleSlug: '129',
      minimumAvailability: 'released',
      tmdbId: 129,
      year: 2001,
      tags: [...lookup.tags, tag.id],
      rootFolderPath: env.roots.movies,
      monitored: true,
      addOptions: { searchForMovie: true },
    };
    const res = await env.call('PUT', `${R}/movie`, body);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ id, monitored: true, titleSlug: '129', isAvailable: true, tags: [tag.id] });
    expect(env.jobs.of('requestMovie')[0]!.args).toEqual([id, { seerrUserId: 4 }]);

    // R13 MoviesSearch
    const cmd = await env.call('POST', `${R}/command`, { name: 'MoviesSearch', movieIds: [id] });
    expect(cmd.json()).toMatchObject({ commandName: 'Movies Search', body: { movieIds: [id] } });
    expect(env.jobs.of('requestMovie')[1]!.args).toEqual([id, { seerrUserId: 4, force: true }]);

    const off = await env.call('PUT', `${R}/movie/${id}`, { ...body, id: 0, monitored: false });
    expect(off.statusCode).toBe(202);
    expect(off.json().monitored).toBe(false);
    expect(env.jobs.of('cancelMovie')[0]!.args[0]).toBe(id);
    expect((await env.call('PUT', `${R}/movie`, { ...body, id: 999 })).statusCode).toBe(404);
  });
});

describe('DELETE /movie/{id} (Seerr §9)', () => {
  it('cancels, deletes own folder, 200 empty', async () => {
    const m = (await env.call('POST', `${R}/movie`, seerrMovieBody(129, { search: false }))).json();
    fs.mkdirSync(m.path, { recursive: true });
    const file = path.join(m.path, 'Spirited Away (2001).mkv');
    fs.writeFileSync(file, 'x');
    env.library.files.setMovieFile(m.id, { path: file, relativePath: path.basename(file), size: 1, source: 'xtream', language: null });
    const res = await env.call('DELETE', `${R}/movie/${m.id}?deleteFiles=true&addImportExclusion=false`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(env.jobs.of('cancelMovie')).toHaveLength(1);
    expect(fs.existsSync(m.path)).toBe(false);
    expect((await env.call('DELETE', `${R}/movie/${m.id}`)).statusCode).toBe(404);
  });
});

describe('GET /queue includeMovie', () => {
  it('embeds the movie only when asked', async () => {
    const id = (await env.call('POST', `${R}/movie`, seerrMovieBody(129, { search: false }))).json().id;
    env.jobs.entries = [
      {
        jobId: 5,
        kind: 'movie',
        state: 'downloading',
        movieId: id,
        seriesId: null,
        episodeId: null,
        title: 'Spirited Away',
        source: 'xtream',
        downloadId: 'd5',
        sizeBytes: 10,
        sizeLeftBytes: 5,
        timeleftSeconds: 60,
        etaAt: null,
        errorMessage: null,
        addedAt: '2026-11-30T10:00:00Z',
      },
    ];
    // Seerr sends includeEpisode=true to Radarr too; it is ignored.
    const plain = (await env.call('GET', `${R}/queue?includeEpisode=true`)).json().records[0];
    expect(plain).toMatchObject({ id: 5, movieId: id, timeleft: '00:01:00' });
    expect(plain).not.toHaveProperty('movie');
    expect(plain).not.toHaveProperty('episode');
    const embedded = (await env.call('GET', `${R}/queue?includeMovie=true`)).json().records[0];
    expect(embedded.movie).toMatchObject({ id, tmdbId: 129 });
    expect(embedded.movie).not.toHaveProperty('hasFile');
  });
});

describe('Radarr availability rules (§4.9)', () => {
  const now = new Date('2026-11-30T00:00:00Z');
  it('isAvailable/releaseDate', () => {
    const base = { inCinemas: null, physicalRelease: null, digitalRelease: null } as Obj;
    expect(isAvailable({ ...base, minimumAvailability: 'tba' } as never, now)).toBe(true);
    expect(isAvailable({ ...base, minimumAvailability: 'released' } as never, now)).toBe(false);
    expect(isAvailable({ ...base, minimumAvailability: 'inCinemas', inCinemas: '2026-11-01T00:00:00Z' } as never, now)).toBe(true);
    expect(isAvailable({ ...base, minimumAvailability: 'released', inCinemas: '2026-11-01T00:00:00Z' } as never, now)).toBe(false); // +90 days
    expect(isAvailable({ ...base, minimumAvailability: 'released', digitalRelease: '2026-11-29T00:00:00Z' } as never, now)).toBe(true);
    expect(releaseDate({ inCinemas: '2026-01-01T00:00:00Z', physicalRelease: null, digitalRelease: null })).toBe('2026-04-01T00:00:00.000Z');
  });
});
