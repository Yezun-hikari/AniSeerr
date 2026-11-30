import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../core/db.ts';
import { FakeMetadata, FRIEREN, SPIRITED, silentLog } from '../../test/fixtures/arr/fakes.ts';
import { createLibrary, type Library } from './index.ts';
import { buildMoviePath, buildSeriesPath, isStrictlyInside, sanitizeFileName, slugify, sortTitle } from './paths.ts';
import { aggregateSeries } from './stats.ts';

let db: Db;
let lib: Library;
let base: string;
let anime: string;
let movies: string;

beforeEach(() => {
  db = openDatabase(':memory:');
  lib = createLibrary(db, { metadata: new FakeMetadata(), log: silentLog });
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'aniseerr-lib-'));
  anime = path.join(base, 'anime');
  movies = path.join(base, 'movies');
  fs.mkdirSync(anime);
  fs.mkdirSync(movies);
  lib.rootFolders.seedDefaults([
    { path: movies, kind: 'movie' },
    { path: anime + '/', kind: 'anime' },
  ]);
});
afterEach(() => fs.rmSync(base, { recursive: true, force: true }));

const addFrieren = (seasons = [{ seasonNumber: 1, monitored: true }]) =>
  lib.service.addSeries({
    tvdbId: 424536,
    meta: FRIEREN,
    rootFolderPath: anime,
    seriesType: 'anime',
    isAnime: true,
    monitored: true,
    seasonFolder: true,
    monitorNewItems: 'all',
    qualityProfileId: 1,
    tags: [],
    seasons,
  });

describe('paths', () => {
  it('builds Jellyfin-style folders and sanitizes', () => {
    expect(buildSeriesPath('/media/anime/', "Frieren: Beyond Journey's End", 2023, 424536)).toBe(
      "/media/anime/Frieren - Beyond Journey's End (2023) [tvdbid-424536]",
    );
    expect(buildMoviePath('/media/movies', 'What? <No>*', 0, 5)).toBe('/media/movies/What No [tmdbid-5]');
    expect(sanitizeFileName('..a/b\\c|d.')).toBe('abcd');
    expect(slugify("Frieren: Beyond Journey's End")).toBe('frieren-beyond-journeys-end');
    expect(sortTitle('The Office')).toBe('office');
  });

  it('isStrictlyInside rejects equal paths and escapes', () => {
    expect(isStrictlyInside('/a/b', '/a/b/c')).toBe(true);
    expect(isStrictlyInside('/a/b', '/a/b')).toBe(false);
    expect(isStrictlyInside('/a/b', '/a/b/../c')).toBe(false);
    expect(isStrictlyInside('/a/b', '/a/bc')).toBe(false);
  });
});

describe('root folders', () => {
  it('seeds only once, cleans trailing slashes, reports disk space', async () => {
    lib.rootFolders.seedDefaults([{ path: '/other', kind: 'series' }]);
    expect(lib.rootFolders.list().map((r) => r.path)).toEqual([movies, anime]);
    expect(lib.rootFolders.getByPath(anime + '/')?.kind).toBe('anime');
    const d = await lib.rootFolders.diskInfo(anime);
    expect(d.accessible).toBe(true);
    expect(d.freeSpace).toBeGreaterThan(0);
    expect((await lib.rootFolders.diskInfo(path.join(base, 'missing'))).accessible).toBe(false);
  });
});

describe('tags and seerr users', () => {
  it('returns existing tags case-insensitively and stores lowercase', () => {
    const t = lib.tags.create('5-Alice');
    expect(t.label).toBe('5-alice');
    expect(lib.tags.create('5-ALICE').id).toBe(t.id);
    const other = lib.tags.create('anime');
    expect(lib.seerrUsers.registerFromTags([other.id, t.id])).toBe(5);
    expect(lib.seerrUsers.get(5)?.displayName).toBe('alice');
    lib.seerrUsers.setLanguages(5, { animeLangs: ['German Sub'] });
    lib.seerrUsers.upsert(5, '');
    expect(lib.seerrUsers.get(5)).toMatchObject({ displayName: 'alice', animeLangs: ['German Sub'], seriesLangs: null });
  });
});

describe('series + statistics (Sonarr formulas)', () => {
  it('creates series, seasons and episodes with monitoring per season', async () => {
    const s = await addFrieren();
    expect(s.path).toBe(`${anime}/Frieren - Beyond Journey's End (2023) [tvdbid-424536]`);
    expect(s.rootFolderPath).toBe(anime);
    expect(s.titleSlug).toBe('frieren-beyond-journeys-end');
    expect(lib.series.seasons(s.id).map((x) => [x.seasonNumber, x.monitored])).toEqual([
      [0, false],
      [1, true],
      [2, false],
    ]);
    const eps = lib.series.episodes(s.id);
    expect(eps).toHaveLength(8);
    expect(eps.filter((e) => e.monitored).map((e) => e.seasonNumber)).toEqual([1, 1, 1, 1]);
    // anime: absolute numbering over seasons > 0
    expect(eps.find((e) => e.seasonNumber === 2 && e.episodeNumber === 1)?.absoluteEpisodeNumber).toBe(5);
    expect(eps.find((e) => e.seasonNumber === 0)?.absoluteEpisodeNumber).toBeNull();
  });

  it('computes episodeCount/episodeFileCount/totalEpisodeCount like Sonarr', async () => {
    const s = await addFrieren([
      { seasonNumber: 1, monitored: true },
      { seasonNumber: 2, monitored: true },
    ]);
    const now = new Date('2026-11-30T00:00:00Z');
    const s1 = lib.series.episodes(s.id, 1);
    lib.files.setEpisodeFile(s1[0]!.id, { path: '/x/1.mkv', relativePath: '1.mkv', size: 100, source: 'xtream', language: 'German Dub' });
    // a file on an unmonitored special still counts in episodeCount
    const special = lib.series.episodes(s.id, 0)[0]!;
    lib.files.setEpisodeFile(special.id, { path: '/x/s.mkv', relativePath: 's.mkv', size: 50, source: 'aniworld', language: null });

    const stats = lib.series.seasonStats(s.id, now).get(s.id)!;
    expect(stats.get(1)).toMatchObject({ totalEpisodeCount: 4, episodeCount: 4, episodeFileCount: 1, sizeOnDisk: 100 });
    // season 2: one aired monitored, one future → episodeCount 1, total 2, nextAiring = future ep
    expect(stats.get(2)).toMatchObject({ totalEpisodeCount: 2, episodeCount: 1, episodeFileCount: 0, nextAiring: '2099-01-01T00:00:00.000Z' });
    expect(stats.get(0)).toMatchObject({ totalEpisodeCount: 2, episodeCount: 1, episodeFileCount: 1, sizeOnDisk: 50 });

    const agg = aggregateSeries([...stats.values()], lib.series.seasons(s.id).map((x) => x.seasonNumber));
    expect(agg).toMatchObject({ seasonCount: 2, totalEpisodeCount: 8, episodeCount: 6, episodeFileCount: 2, sizeOnDisk: 150 });
    expect(agg.percentOfEpisodes).toBeCloseTo((2 / 6) * 100);
    expect(agg.lastAired).toBe('2099-01-01'); // max airDate ignoring season 0
    expect(agg.previousAiring).toBe('2026-01-10T00:00:00.000Z');
  });

  it('applies season monitoring to episodes and reports changes', async () => {
    const s = await addFrieren();
    const change = lib.service.applySeasonMonitoring(s.id, [
      { seasonNumber: 1, monitored: false },
      { seasonNumber: 2, monitored: true },
    ]);
    expect(change.monitored).toHaveLength(2);
    expect(change.unmonitored).toHaveLength(4);
    expect(lib.series.wantedEpisodeIds(s.id)).toEqual(change.monitored);
  });

  it('refreshSeries adds new episodes only', async () => {
    const s = await addFrieren([{ seasonNumber: 2, monitored: true }]);
    const meta = new FakeMetadata();
    const lib2 = createLibrary(db, { metadata: meta, log: silentLog });
    const before = lib2.series.episodes(s.id).length;
    expect(await lib2.service.refreshSeries(s.id)).toEqual([]);
    expect(lib2.series.episodes(s.id)).toHaveLength(before);
  });
});

describe('deletion safety', () => {
  it('deletes own files and the own series folder, nothing outside root folders', async () => {
    const s = await addFrieren();
    const seasonDir = path.join(s.path, 'Season 01');
    fs.mkdirSync(seasonDir, { recursive: true });
    const inside = path.join(seasonDir, 'ep1.mkv');
    fs.writeFileSync(inside, 'x');
    fs.writeFileSync(path.join(s.path, 'poster.jpg'), 'jellyfin');
    const outsideDir = path.join(base, 'outside');
    fs.mkdirSync(outsideDir);
    const outside = path.join(outsideDir, 'keep.mkv');
    fs.writeFileSync(outside, 'x');
    const [e1, e2] = lib.series.episodes(s.id, 1);
    lib.files.setEpisodeFile(e1!.id, { path: inside, relativePath: 'Season 01/ep1.mkv', size: 1, source: 'xtream', language: null });
    lib.files.setEpisodeFile(e2!.id, { path: outside, relativePath: 'keep.mkv', size: 1, source: 'xtream', language: null });

    const res = await lib.service.deleteSeries(s.id, { deleteFiles: true });
    expect(res.deletedFiles).toEqual([inside]);
    expect(res.removedFolder).toBe(true);
    expect(fs.existsSync(s.path)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
    expect(fs.existsSync(anime)).toBe(true);
    expect(lib.series.get(s.id)).toBeNull();
    expect(lib.series.episodes(s.id)).toEqual([]);
  });

  it('never removes a foreign folder recursively, only empty dirs', async () => {
    const m = await lib.service.addMovie({
      meta: SPIRITED,
      rootFolderPath: movies,
      path: path.join(movies, 'Shared'),
      isAnime: true,
      monitored: true,
      minimumAvailability: 'released',
      qualityProfileId: 1,
      tags: [],
    });
    fs.mkdirSync(m.path);
    const file = path.join(m.path, 'movie.mkv');
    fs.writeFileSync(file, 'x');
    fs.writeFileSync(path.join(m.path, 'other.txt'), 'foreign');
    lib.files.setMovieFile(m.id, { path: file, relativePath: 'movie.mkv', size: 1, source: 'xtream', language: 'German Dub' });
    const res = await lib.service.deleteMovie(m.id, { deleteFiles: true });
    expect(res).toEqual({ deletedFiles: [file], removedFolder: false });
    expect(fs.existsSync(path.join(m.path, 'other.txt'))).toBe(true);
    expect(lib.movies.get(m.id)).toBeNull();
  });

  it('deleteFiles=true keeps AniWorld-Downloader files (only rows go) but deletes Xtream files', async () => {
    const s = await addFrieren();
    const seasonDir = path.join(s.path, 'Season 01');
    fs.mkdirSync(seasonDir, { recursive: true });
    const own = path.join(seasonDir, 'ep1.mkv');
    fs.writeFileSync(own, 'xtream');
    const awDir = path.join(base, 'aniworld', "Frieren (2023) [imdbid-tt22248376]", 'Season 01');
    fs.mkdirSync(awDir, { recursive: true });
    const aw = path.join(awDir, 'Frieren S01E002.mkv');
    fs.writeFileSync(aw, 'aniworld');
    const [e1, e2] = lib.series.episodes(s.id, 1);
    lib.files.setEpisodeFile(e1!.id, { path: own, relativePath: 'Season 01/ep1.mkv', size: 6, source: 'xtream', language: null });
    lib.files.setEpisodeFile(e2!.id, { path: aw, relativePath: 'Season 01/Frieren S01E002.mkv', size: 8, source: 'aniworld', language: null });

    const res = await lib.service.deleteSeries(s.id, { deleteFiles: true });
    expect(res.deletedFiles).toEqual([own]);
    expect(fs.existsSync(own)).toBe(false);
    expect(fs.readFileSync(aw, 'utf8')).toBe('aniworld');
    expect(lib.series.get(s.id)).toBeNull();
    expect(lib.files.foreignPaths()).toEqual([]);
  });

  it('never removes an own folder that contains an AniWorld-Downloader file, never deletes that file', async () => {
    const s = await addFrieren();
    const seasonDir = path.join(s.path, 'Season 01');
    fs.mkdirSync(seasonDir, { recursive: true });
    const own = path.join(seasonDir, 'ep1.mkv');
    fs.writeFileSync(own, 'xtream');
    const aw = path.join(seasonDir, 'Frieren S01E002.mkv');
    fs.writeFileSync(aw, 'aniworld');
    const [e1, e2] = lib.series.episodes(s.id, 1);
    lib.files.setEpisodeFile(e1!.id, { path: own, relativePath: 'Season 01/ep1.mkv', size: 6, source: 'xtream', language: null });
    lib.files.setEpisodeFile(e2!.id, { path: aw, relativePath: 'Season 01/Frieren S01E002.mkv', size: 8, source: 'aniworld', language: null });

    const res = await lib.service.deleteSeries(s.id, { deleteFiles: true });
    expect(res).toEqual({ deletedFiles: [own], removedFolder: false });
    expect(fs.readFileSync(aw, 'utf8')).toBe('aniworld');
  });

  it('deleteMovie with deleteFiles=true keeps an AniWorld movie file', async () => {
    const m = await lib.service.addMovie({
      meta: SPIRITED,
      rootFolderPath: movies,
      isAnime: true,
      monitored: true,
      minimumAvailability: 'released',
      qualityProfileId: 1,
      tags: [],
    });
    const awDir = path.join(base, 'aniworld', 'Spirited Away (2001)');
    fs.mkdirSync(awDir, { recursive: true });
    const aw = path.join(awDir, 'Spirited Away (2001).mkv');
    fs.writeFileSync(aw, 'aniworld');
    lib.files.setMovieFile(m.id, { path: aw, relativePath: 'Spirited Away (2001)/Spirited Away (2001).mkv', size: 8, source: 'aniworld', language: null });
    const res = await lib.service.deleteMovie(m.id, { deleteFiles: true });
    expect(res.deletedFiles).toEqual([]);
    expect(fs.readFileSync(aw, 'utf8')).toBe('aniworld');
    expect(lib.movies.get(m.id)).toBeNull();
  });

  it('keeps files when deleteFiles=false', async () => {
    const m = await lib.service.addMovie({
      meta: SPIRITED,
      rootFolderPath: movies,
      isAnime: true,
      monitored: true,
      minimumAvailability: 'released',
      qualityProfileId: 1,
      tags: [],
    });
    expect(m.path).toBe(`${movies}/Spirited Away (2001) [tmdbid-129]`);
    expect(m.titleSlug).toBe('129');
    fs.mkdirSync(m.path);
    await lib.service.deleteMovie(m.id, { deleteFiles: false });
    expect(fs.existsSync(m.path)).toBe(true);
  });
});

describe('match overrides', () => {
  it('stores and replaces per source', () => {
    lib.overrides.set('series', 1, {
      source: 'aniworld',
      ref: { source: 'aniworld', kind: 'series', site: 'aniworld', seriesUrl: 'https://x/anime/stream/frieren' },
      seasonMap: { '2': 1 },
      episodeOffset: 28,
    });
    lib.overrides.set('series', 1, {
      source: 'aniworld',
      ref: { source: 'aniworld', kind: 'series', site: 'aniworld', seriesUrl: 'https://x/anime/stream/frieren-2' },
      seasonMap: null,
      episodeOffset: 0,
    });
    const list = lib.overrides.list('series', 1);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ seasonMap: null, episodeOffset: 0, ref: { seriesUrl: 'https://x/anime/stream/frieren-2' } });
    lib.overrides.delete('series', 1);
    expect(lib.overrides.get('series', 1, 'aniworld')).toBeNull();
  });
});
