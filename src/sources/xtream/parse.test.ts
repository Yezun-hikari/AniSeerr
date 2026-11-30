import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fixtures/xtream/fake-server.ts';
import { normalizeXtreamBase } from './client.ts';
import { parseContentRange } from './downloader.ts';
import {
  parseAuth,
  parseCategories,
  parseSeriesInfo,
  parseSeriesList,
  parseVodInfo,
  parseVodStreams,
  toBool,
  toInt,
  yearOf,
} from './parse.ts';

describe('scalar helpers', () => {
  it('toInt accepts numbers and numeric strings, rejects empty/garbage', () => {
    expect(toInt(5)).toBe(5);
    expect(toInt('42')).toBe(42);
    expect(toInt(' 7 ')).toBe(7);
    expect(toInt('6.3')).toBe(6);
    expect(toInt('')).toBeNull();
    expect(toInt(null)).toBeNull();
    expect(toInt('abc')).toBeNull();
    expect(toInt(Number.NaN)).toBeNull();
  });
  it('toBool handles 1/"1"/true/"true"', () => {
    expect([1, '1', true, 'true', 'TRUE', 'yes'].map(toBool)).toEqual([true, true, true, true, true, true]);
    expect([0, '0', false, 'false', '', null, undefined].map(toBool)).toEqual([false, false, false, false, false, false, false]);
  });
  it('yearOf reads year fields and falls back to the title', () => {
    expect(yearOf({ year: '1981' }, 'x')).toBe(1981);
    expect(yearOf({ year: 2001 }, 'x')).toBe(2001);
    expect(yearOf({ releaseDate: '2005-09-22' }, 'x')).toBe(2005);
    expect(yearOf({ release_date: '' }, 'Film (2021)')).toBe(2021);
    expect(yearOf({}, 'Spirited Away')).toBeNull();
  });
});

describe('auth', () => {
  it('parses string numbers and timestamps', () => {
    expect(parseAuth(fixture('auth.json'))).toEqual({
      auth: true,
      status: 'Active',
      expDate: 1893456000,
      maxConnections: 2,
      activeCons: 0,
      isTrial: false,
    });
  });
  it('parses unquoted values, auth "true" and exp_date null (unlimited)', () => {
    expect(parseAuth(fixture('auth-eternal.json'))).toMatchObject({ auth: true, expDate: null, maxConnections: 3, activeCons: 1 });
  });
  it('rejected / missing user_info', () => {
    expect(parseAuth(fixture('auth-rejected.json'))?.auth).toBe(false);
    expect(parseAuth({ error: 'nope' })).toBeNull();
    expect(parseAuth('blocked')).toBeNull();
  });
});

describe('lists', () => {
  it('categories: numeric ids become strings, entries without id are dropped', () => {
    const cats = parseCategories(fixture('get_vod_categories.json'));
    expect(cats.map((c) => c.categoryId)).toEqual(['10', '11', '12', '99']);
    expect(parseCategories({ not: 'a list' })).toEqual([]);
  });

  it('vod streams: tmdb vs tmdb_id, missing markers, string ids, extension fallback, year', () => {
    const vod = parseVodStreams(fixture('get_vod_streams.json'));
    const by = new Map(vod.map((v) => [v.streamId, v]));
    expect(vod).toHaveLength(9); // entry without stream_id dropped
    expect(by.get(101)).toMatchObject({ tmdbId: 5001, containerExtension: 'mkv', year: 2023, categoryId: '10' });
    expect(by.get(102)).toMatchObject({ tmdbId: 5001, containerExtension: 'mp4' });
    expect(by.get(103)).toMatchObject({ tmdbId: null, year: 1981 });
    expect(by.get(104)).toMatchObject({ tmdbId: null, containerExtension: 'mp4', year: 2016 });
    expect(by.get(106)).toMatchObject({ tmdbId: null, year: null });
    expect(by.get(107)).toMatchObject({ categoryId: '12', containerExtension: 'mkv', tmdbId: null });
    expect(by.get(108)?.tmdbId).toBe(8888);
  });

  it('vod streams as object map (some panels)', () => {
    expect(parseVodStreams({ a: { stream_id: 1, name: 'X' } })).toHaveLength(1);
  });

  it('series list: tmdb before tmdb_id, null category, year from releaseDate', () => {
    const s = parseSeriesList(fixture('get_series.json'));
    const by = new Map(s.map((x) => [x.seriesId, x]));
    expect(by.get(201)).toMatchObject({ tmdbId: 209867, year: 2023, categoryId: '20' });
    expect(by.get(202)).toMatchObject({ tmdbId: 1429, categoryId: null, year: null });
    expect(by.get(203)).toMatchObject({ tmdbId: null, year: 2019 });
    expect(by.get(204)).toMatchObject({ tmdbId: 3333, year: 2015 });
  });
});

describe('info calls', () => {
  it('vod info with info as one-element list', () => {
    expect(parseVodInfo(fixture('get_vod_info-107.json'))).toMatchObject({
      tmdbId: 149,
      name: 'Akira',
      originalName: 'AKIRA',
      year: 1988,
      streamId: 107,
      containerExtension: 'mkv',
    });
    expect(parseVodInfo(fixture('get_vod_info-104.json'))).toMatchObject({ tmdbId: null, containerExtension: 'mp4' });
    expect(parseVodInfo(null)).toMatchObject({ tmdbId: null, containerExtension: 'mp4' });
  });

  it('series info: episodes as dict keyed by season', () => {
    const info = parseSeriesInfo(fixture('get_series_info-201.json'));
    expect(info.tmdbId).toBe(209867);
    expect(info.episodes.map((e) => [e.season, e.episodeNum, e.id, e.containerExtension])).toEqual([
      [1, 1, '9001', 'mkv'],
      [1, 2, '9002', 'mp4'],
      [1, 3, '9003', 'mkv'],
      [2, 1, '9010', 'mkv'],
    ]);
    expect(info.episodes[0]?.tmdbId).toBe(64123);
  });

  it('series info: episodes as JSON array indexed by season (season 0 present), info as list', () => {
    const info = parseSeriesInfo(fixture('get_series_info-204.json'));
    expect(info.tmdbId).toBe(3333);
    expect(info.episodes.map((e) => [e.season, e.episodeNum, e.id])).toEqual([
      [0, 1, '8000'],
      [1, 1, '8001'],
      [1, 2, '8002'],
    ]);
  });

  it('series info: season list encoded as object, flat episode array', () => {
    expect(parseSeriesInfo(fixture('get_series_info-203.json')).episodes.map((e) => [e.season, e.episodeNum])).toEqual([
      [1, 1],
      [1, 2],
    ]);
    expect(parseSeriesInfo(fixture('get_series_info-202.json')).episodes.map((e) => [e.season, e.episodeNum])).toEqual([
      [1, 1],
      [1, 2],
    ]);
  });
});

describe('misc', () => {
  it('normalizes base URLs pasted with player_api.php', () => {
    expect(normalizeXtreamBase('http://h:8080/player_api.php?username=a')).toBe('http://h:8080');
    expect(normalizeXtreamBase('h.tv:80/sub/')).toBe('http://h.tv:80/sub');
    expect(normalizeXtreamBase('')).toBe('');
  });
  it('parses Content-Range', () => {
    expect(parseContentRange('bytes 0-1/12345')).toEqual({ start: 0, total: 12345 });
    expect(parseContentRange('bytes 100-199/*')).toEqual({ start: 100, total: null });
    expect(parseContentRange('bytes */500')).toEqual({ start: null, total: 500 });
    expect(parseContentRange(null)).toEqual({ start: null, total: null });
  });
});
