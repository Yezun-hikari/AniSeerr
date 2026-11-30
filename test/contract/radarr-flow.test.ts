/**
 * Radarr flows replayed exactly as Seerr runs them:
 *  (b) request a new movie: R10 lookup → R11 POST /movie (seerr radarr.ts:L137-L273, MediaRequestSubscriber.ts:L451-L462)
 *  (h) tagRequests: R4 GET /tag, R5 POST /tag {label:"5-alice"} (MediaRequestSubscriber.ts:L406-L449)
 *  (j) duplicate POST /movie → 400 with a FluentValidation array
 *  re-request an existing unmonitored movie: R12 PUT /movie (no id in path) → R13 MoviesSearch
 *  (g) deletion: R10 lookup → R16 DELETE /movie/{id}?deleteFiles=true&addImportExclusion=false → R9 404
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.ts';
import { applyTagRequests, existsInRadarr, radarrApi, servarr, type RadarrMovieOptions } from './seerr-port.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const TMDB_ID = 700001;

function options(tags: number[]): RadarrMovieOptions {
  // MediaRequestSubscriber.ts:L451-L462 with TMDB movie 700001 (release_date 2010-06-01)
  return {
    profileId: 1,
    qualityProfileId: 1,
    rootFolderPath: h.roots.movies,
    minimumAvailability: 'released',
    title: 'Contract Movie',
    tmdbId: TMDB_ID,
    year: Number('2010-06-01'.slice(0, 4)),
    monitored: true,
    tags,
    searchNow: true,
  };
}

describe('Radarr request flow', () => {
  let movieId = 0;

  it('(h) tagRequests creates "5-alice" via POST /tag and finds it again on the next request', async () => {
    const tags = await applyTagRequests(h.radarr, 5, 'Alice', []);
    expect(tags).toHaveLength(1);
    const all = await servarr.getTags(h.radarr);
    expect(all).toContainEqual({ id: tags[0], label: '5-alice' });
    // Second request: no second POST /tag
    const before = h.radarr.log.filter((r) => r.method === 'POST').length;
    expect(await applyTagRequests(h.radarr, 5, 'Alice', [])).toEqual(tags);
    expect(h.radarr.log.filter((r) => r.method === 'POST').length).toBe(before);
    // Tags are shared between the fake Sonarr and Radarr (one AniSeerr), Seerr does not care.
    expect((await servarr.getTags(h.sonarr)).map((t) => t.label)).toContain('5-alice');
  });

  it('(h) POST /tag answers 201 with {id,label}; Seerr only needs a truthy id', async () => {
    const r = await h.radarr.post<{ id: number; label: string }>('/tag', { label: '7-bob' });
    expect(r.status).toBe(201);
    expect(r.data.id).toBeGreaterThan(0);
    expect(r.data.label).toBe('7-bob');
    // Uppercase display names survive sanitizeDisplayName; Radarr/Sonarr store labels lowercase (TagService.cs:L163).
    const up = await h.radarr.post<{ id: number; label: string }>('/tag', { label: '8-Carol' });
    expect(up.data.label).toBe('8-carol');
  });

  it('(b) lookup of a movie not in the library has no id, hasFile/monitored falsy, tags array', async () => {
    const movie = await radarrApi.getMovieByTmdbId(h.radarr, TMDB_ID);
    expect(movie.id).toBeUndefined();
    expect(movie.hasFile).toBeFalsy();
    expect(movie.monitored).toBe(false);
    expect(Array.isArray(movie.tags)).toBe(true);
    expect(movie.tmdbId).toBe(TMDB_ID);
    expect(movie.title).toBe('Contract Movie');
  });

  it('(b) request a new movie: lookup → POST /movie; response.data.id truthy, titleSlug = tmdbId', async () => {
    const tags = await applyTagRequests(h.radarr, 5, 'Alice', []);
    const res = await radarrApi.addMovie(h.radarr, options(tags));
    expect(res.trace).toEqual(['lookup', 'POST /movie']);
    expect(res.movie.id).toBeTruthy();
    expect(res.movie.titleSlug).toBe(String(TMDB_ID));
    expect(res.movie.monitored).toBe(true);
    expect(res.movie.tags).toEqual(tags);
    movieId = res.movie.id;

    // Exactly what went over the wire for the POST
    const post = h.radarr.log.find((r) => r.method === 'POST' && r.url.includes('/movie?'))!;
    expect(new URL(post.url).pathname).toBe('/radarr/api/v3/movie');
    expect(new URL(post.url).searchParams.get('apikey')).toBeTruthy();
    expect(post.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(post.body!)).toEqual({
      title: 'Contract Movie',
      qualityProfileId: 1,
      profileId: 1,
      titleSlug: '700001',
      minimumAvailability: 'released',
      tmdbId: 700001,
      year: 2010,
      rootFolderPath: h.roots.movies,
      monitored: true,
      tags,
      addOptions: { searchForMovie: true },
    });

    // searchForMovie → a job was requested for the movie and the requester was recorded from the tag
    const job = h.app.db.prepare('SELECT * FROM jobs WHERE movie_id = ?').get(movieId) as { state: string; seerr_user_id: number } | undefined;
    expect(job?.state).toBe('requested');
    expect(job?.seerr_user_id).toBe(5);
  });

  it('(b) the stored movie is in the radarr movie root folder with the [tmdbid-…] marker', async () => {
    const m = await radarrApi.getMovie(h.radarr, movieId);
    expect(m.path as string).toMatch(new RegExp(`^${h.roots.movies.replace(/[/\\^$.*+?()[\]{}|]/g, '\\$&')}/.+\\[tmdbid-700001\\]$`));
    expect(m.rootFolderPath).toBe(h.roots.movies);
    expect(m.hasFile).toBe(false);
  });

  it('(j) duplicate POST /movie → 400 with a validation array (propertyName TmdbId)', async () => {
    const r = await h.radarr.raw('POST', '/movie', { data: { ...options([]), tags: [] } });
    expect(r.status).toBe(400);
    expect(Array.isArray(r.data)).toBe(true);
    const [first] = r.data as { propertyName: string; errorMessage: string; attemptedValue: unknown; severity: string }[];
    expect(first).toMatchObject({ propertyName: 'TmdbId', attemptedValue: TMDB_ID, severity: 'error' });
    expect(typeof first!.errorMessage).toBe('string');
    // Seerr never hits this path: it looks up first and only POSTs when id is falsy.
  });

  it('second request of the same (monitored) movie: lookup has id + monitored → no write, MoviesSearch if available', async () => {
    const res = await radarrApi.addMovie(h.radarr, options([]));
    expect(res.trace).toEqual(['lookup', 'POST /command MoviesSearch', 'already monitored']);
    expect(res.movie.id).toBe(movieId);
    await res.search;
  });

  it('re-request after the movie was unmonitored: PUT /movie without id in path → 202, monitored true', async () => {
    await h.radarr.put('/movie', { ...(await radarrApi.getMovie(h.radarr, movieId)), monitored: false });
    expect((await radarrApi.getMovie(h.radarr, movieId)).monitored).toBe(false);
    const res = await radarrApi.addMovie(h.radarr, options([]));
    expect(res.trace[0]).toBe('lookup');
    expect(res.trace[1]).toBe('PUT /movie');
    expect(res.movie.monitored).toBe(true);
    expect(res.movie.id).toBe(movieId);
    const put = h.radarr.log.filter((r) => r.method === 'PUT').at(-1)!;
    expect(new URL(put.url).pathname).toBe('/radarr/api/v3/movie');
    // isAvailable (released 2010, minimumAvailability released) → Seerr fires MoviesSearch
    expect(res.trace).toContain('POST /command MoviesSearch');
    await res.search;
  });

  it('(f) GET /movie and GET /movie?tmdbId= contain the movie with hasFile false while no file exists', async () => {
    const all = await radarrApi.getMovies(h.radarr);
    expect(all.find((m) => m.id === movieId)?.hasFile).toBe(false);
    const byTmdb = await radarrApi.getLibraryMoviesByTmdbId(h.radarr, TMDB_ID);
    expect(byTmdb.map((m) => m.tmdbId)).toEqual([TMDB_ID]);
    expect(await radarrApi.getLibraryMoviesByTmdbId(h.radarr, 1)).toEqual([]);
  });

  it('(g) availability sync: movie with a file exists in Radarr (GET /movie/{id}: tmdbId + hasFile)', async () => {
    const movie = h.app.library.movies.get(movieId)!;
    fs.mkdirSync(movie.path, { recursive: true });
    const file = path.join(movie.path, 'Contract Movie (2010).mkv');
    fs.writeFileSync(file, 'x'.repeat(1234));
    h.app.library.files.setMovieFile(movieId, { path: file, relativePath: path.basename(file), size: 1234, source: 'xtream', language: 'German Dub' });
    expect(await existsInRadarr(h.radarr, { tmdbId: TMDB_ID, externalServiceId: movieId })).toBe(true);
    // A lookup now still has no hasFile (real Radarr lookup never sets it, MovieController.cs:L311-L316 only)
    const lookup = await radarrApi.getMovieByTmdbId(h.radarr, TMDB_ID);
    expect(lookup.id).toBe(movieId);
  });

  it('(g) Seerr "Remove from Radarr": lookup → DELETE ?deleteFiles=true&addImportExclusion=false → 200; GET /movie/{id} → 404', async () => {
    const movie = h.app.library.movies.get(movieId)!;
    expect(await radarrApi.removeMovie(h.radarr, TMDB_ID)).toBe('removed');
    const del = h.radarr.log.filter((r) => r.method === 'DELETE').at(-1)!;
    const u = new URL(del.url);
    expect(u.pathname).toBe(`/radarr/api/v3/movie/${movieId}`);
    expect(u.searchParams.get('deleteFiles')).toBe('true');
    expect(u.searchParams.get('addImportExclusion')).toBe('false');
    expect(del.headers['Content-Type']).toBe('application/json');

    const after = await h.radarr.raw('GET', `/movie/${movieId}`);
    expect(after.status).toBe(404);
    // availabilitySync: '404' in the axios message → "does not exist"
    expect(await existsInRadarr(h.radarr, { tmdbId: TMDB_ID, externalServiceId: movieId })).toBe(false);
    // deleteFiles=true removed the folder AniSeerr created
    expect(fs.existsSync(movie.path)).toBe(false);
    // lookup is a fresh metadata object again (no id) → a second remove is a no-op
    expect(await radarrApi.removeMovie(h.radarr, TMDB_ID)).toBe('not-in-library');
  });

  it('(g) DELETE of an unknown id → 404 (Seerr tolerates it), also with Content-Length: 0', async () => {
    expect((await h.radarr.raw('DELETE', '/movie/999', { params: { deleteFiles: true, addImportExclusion: false } })).status).toBe(404);
    expect((await h.radarr.raw('DELETE', '/movie/999', { params: { deleteFiles: true }, contentLength0: true })).status).toBe(404);
  });

  it('a movie unknown to TMDB: lookup → [] → Seerr fails with "Movie not found"', async () => {
    await expect(radarrApi.getMovieByTmdbId(h.radarr, 123456789)).rejects.toThrow('Movie not found');
  });
});
