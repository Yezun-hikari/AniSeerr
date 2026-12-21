import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLog } from '../../test/fixtures/arr/fakes.ts';
import type { JobRow } from '../domain/types.ts';
import { harness, type Harness } from '../jobs/harness.test.ts';
import { Importer } from './importer.ts';

let h: Harness;
let importer: Importer;
beforeEach(async () => {
  h = await harness();
  importer = new Importer({ library: h.library, sources: [h.xtream, h.aniworld], log: silentLog });
});
afterEach(() => h.cleanup());

const job = (extra: Partial<JobRow>): JobRow => ({
  id: 1,
  kind: 'movie',
  movieId: null,
  episodeId: null,
  state: 'importing',
  source: 'xtream',
  sourceRef: null,
  language: 'German Dub',
  seerrUserId: null,
  attempts: 0,
  lastError: null,
  downloadId: 'd',
  bytesTotal: null,
  bytesDone: null,
  etaAt: null,
  nextAttemptAt: null,
  notFoundSince: null,
  failedSources: [],
  createdAt: '',
  updatedAt: '',
  ...extra,
});

describe('Importer', () => {
  it('missing source file → retryable error', async () => {
    const movieId = await h.addMovie();
    const res = await importer.importFile(job({ movieId }), path.join(h.base, 'nope.mkv'));
    expect(res).toMatchObject({ ok: false, retryable: true });
  });

  it('replaces an older Xtream file of the item (different extension) inside the root folder', async () => {
    const movieId = await h.addMovie();
    const first = await importer.importFile(job({ movieId }), h.file('dl/a.mp4', 'old'));
    expect(first.ok).toBe(true);
    const oldPath = h.library.files.movieFileByMovie(movieId)!.path;
    const second = await importer.importFile(job({ movieId, language: 'German Sub' }), h.file('dl/b.mkv', 'newer!'));
    expect(second.ok).toBe(true);
    const row = h.library.files.movieFileByMovie(movieId)!;
    expect(row.path.endsWith('Spirited Away (2001).mkv')).toBe(true);
    expect(row).toMatchObject({ size: 6, source: 'xtream', language: 'German Sub' });
    expect(fs.existsSync(oldPath)).toBe(false);
  });

  it('AniWorld: registers the file in place – no move, no rename, same content', async () => {
    const movieId = await h.addMovie();
    const src = h.file('aw/Spirited Away (2001) [imdbid-tt0245429]/Season 00/Spirited Away S00E001.mkv', 'aniworld!');
    const res = await importer.importFile(job({ movieId, source: 'aniworld', language: 'German Sub' }), src, {
      relativePath: 'Spirited Away (2001) [imdbid-tt0245429]/Season 00/Spirited Away S00E001.mkv',
    });
    expect(res).toEqual({ ok: true, path: src, size: 9 });
    expect(fs.readFileSync(src, 'utf8')).toBe('aniworld!');
    const row = h.library.files.movieFileByMovie(movieId)!;
    expect(row).toMatchObject({
      path: src,
      relativePath: 'Spirited Away (2001) [imdbid-tt0245429]/Season 00/Spirited Away S00E001.mkv',
      size: 9,
      source: 'aniworld',
      language: 'German Sub',
    });
    const movie = h.library.movies.get(movieId)!;
    expect(fs.existsSync(movie.path)).toBe(false); // nothing created in the library folder
  });

  it('AniWorld: relativePath defaults to the file name', async () => {
    const movieId = await h.addMovie();
    const src = h.file('aw/x/Film.mkv', 'a');
    await importer.importFile(job({ movieId, source: 'aniworld' }), src);
    expect(h.library.files.movieFileByMovie(movieId)!.relativePath).toBe('Film.mkv');
  });

  it('AniWorld replacing an Xtream file deletes only the own Xtream file', async () => {
    const movieId = await h.addMovie();
    await importer.importFile(job({ movieId }), h.file('dl/a.mp4', 'old'));
    const xtreamPath = h.library.files.movieFileByMovie(movieId)!.path;
    const src = h.file('aw/Film.mkv', 'aw');
    expect((await importer.importFile(job({ movieId, source: 'aniworld' }), src)).ok).toBe(true);
    expect(fs.existsSync(xtreamPath)).toBe(false);
    expect(fs.existsSync(src)).toBe(true);
  });

  it('a later import never deletes an older AniWorld file (also inside a root folder)', async () => {
    const movieId = await h.addMovie();
    // The downloader writes into a folder that happens to lie inside a root folder.
    const aw = h.file('anime/AniWorld/Spirited Away (2001)/Spirited Away (2001).mkv', 'aw');
    expect((await importer.importFile(job({ movieId, source: 'aniworld' }), aw)).ok).toBe(true);
    const aw2 = h.file('anime/AniWorld/Spirited Away (2001)/Spirited Away (2001).mp4', 'aw2');
    expect((await importer.importFile(job({ movieId, source: 'aniworld' }), aw2)).ok).toBe(true);
    expect(fs.readFileSync(aw, 'utf8')).toBe('aw');
    expect((await importer.importFile(job({ movieId }), h.file('dl/x.mkv', 'xtream'))).ok).toBe(true);
    expect(fs.readFileSync(aw2, 'utf8')).toBe('aw2');
    expect(h.library.files.movieFileByMovie(movieId)!.source).toBe('xtream');
  });

  it('AniWorld unverified (folders not mounted): registers the placeholder with size 0', async () => {
    const movieId = await h.addMovie();
    const placeholder = 'aniworld://17/https://aniworld.to/anime/stream/x/filme/film-1';
    const res = await importer.importFile(job({ movieId, source: 'aniworld' }), placeholder, { verified: false });
    expect(res).toEqual({ ok: true, path: placeholder, size: 0 });
    expect(h.library.files.movieFileByMovie(movieId)).toMatchObject({ path: placeholder, size: 0, source: 'aniworld' });
  });

  it('AniWorld verified but missing file → retryable error', async () => {
    const movieId = await h.addMovie();
    const res = await importer.importFile(job({ movieId, source: 'aniworld' }), path.join(h.base, 'aw/none.mkv'));
    expect(res).toMatchObject({ ok: false, retryable: true });
    expect(h.library.files.movieFileByMovie(movieId)).toBeNull();
  });

  it('IMDb check only for AniWorld and only when both ids are known', async () => {
    const movieId = await h.addMovie();
    const src = h.file('dl/X (2001) [imdbid-tt1]/X.mkv');
    const res = await importer.importFile(job({ movieId, source: 'xtream' }), src);
    expect(res.ok).toBe(true);
    h.library.movies.update(movieId, { imdbId: null });
    const res2 = await importer.importFile(job({ movieId, source: 'aniworld' }), h.file('dl/X (2001) [imdbid-tt1]/Y.mkv'));
    expect(res2.ok).toBe(true);
  });
});
