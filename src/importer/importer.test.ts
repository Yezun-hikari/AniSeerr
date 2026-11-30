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

  it('replaces an older file of the item (different extension) inside the root folder', async () => {
    const movieId = await h.addMovie();
    const first = await importer.importFile(job({ movieId }), h.file('dl/a.mp4', 'old'));
    expect(first.ok).toBe(true);
    const oldPath = h.library.files.movieFileByMovie(movieId)!.path;
    const second = await importer.importFile(job({ movieId, source: 'aniworld', language: 'German Sub' }), h.file('dl/b.mkv', 'newer!'));
    expect(second.ok).toBe(true);
    const row = h.library.files.movieFileByMovie(movieId)!;
    expect(row.path.endsWith('Spirited Away (2001).mkv')).toBe(true);
    expect(row).toMatchObject({ size: 6, source: 'aniworld', language: 'German Sub' });
    expect(fs.existsSync(oldPath)).toBe(false);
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
