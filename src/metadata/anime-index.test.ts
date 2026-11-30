import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../core/db.ts';
import { setLogSink } from '../core/logger.ts';
import { SettingsStore } from '../core/settings.ts';
import { FribbAnimeIndex, parseFribbEntry, parseFribbList } from './anime-index.ts';

const FIX = path.resolve(import.meta.dirname, '../../test/fixtures/tmdb');
const fixture = (name: string) => fs.readFileSync(path.join(FIX, name), 'utf8');

const fake = {
  body: '' as string,
  status: 200,
  etag: null as string | null,
  hits: 0,
  ifNoneMatch: [] as (string | undefined)[],
};

const server = http.createServer((req, res) => {
  fake.hits += 1;
  const inm = req.headers['if-none-match'];
  fake.ifNoneMatch.push(typeof inm === 'string' ? inm : undefined);
  if (fake.etag && inm === fake.etag) {
    res.writeHead(304);
    return res.end();
  }
  res.writeHead(fake.status, { 'Content-Type': 'application/json', ...(fake.etag ? { ETag: fake.etag } : {}) });
  res.end(fake.body);
});

let url = '';
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/anime-list-mini.json`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

let db: Db;
let settings: SettingsStore;
let prevSink: ReturnType<typeof setLogSink>;
let logs: string[];

beforeEach(() => {
  db = openDatabase(':memory:');
  settings = new SettingsStore(db, {});
  settings.update({ animeListUrl: url, animeListRefreshDays: 7 });
  Object.assign(fake, { body: fixture('fribb-mini-new.json'), status: 200, etag: null, hits: 0, ifNoneMatch: [] });
  logs = [];
  prevSink = setLogSink((line) => logs.push(line));
});
afterEach(() => setLogSink(prevSink));

describe('Fribb parsing', () => {
  it('parses the nested (current) schema', () => {
    const rows = parseFribbList(JSON.parse(fixture('fribb-mini-new.json')));
    expect(rows).toContainEqual({ tvdbId: null, tmdbTvId: null, tmdbMovieId: 128, imdbId: 'tt0119698' });
    expect(rows).toContainEqual({ tvdbId: 81797, tmdbTvId: 37854, tmdbMovieId: null, imdbId: 'tt0388629' });
    expect(rows).toContainEqual({ tvdbId: 279827, tmdbTvId: 61259, tmdbMovieId: null, imdbId: null });
    // one entry with three movie ids → three rows
    expect(rows.filter((r) => [73529, 73530, 122662].includes(r.tmdbMovieId ?? 0))).toHaveLength(3);
    // entry without any usable id is skipped
    expect(rows).toHaveLength(6);
  });

  it('parses the old flat schema', () => {
    const rows = parseFribbList(JSON.parse(fixture('fribb-mini-old.json')));
    expect(rows).toEqual([
      { tvdbId: null, tmdbTvId: null, tmdbMovieId: 128, imdbId: 'tt0119698' },
      { tvdbId: 81797, tmdbTvId: 37854, tmdbMovieId: null, imdbId: 'tt0388629' },
      { tvdbId: 76885, tmdbTvId: null, tmdbMovieId: null, imdbId: null },
    ]);
  });

  it('tolerates junk', () => {
    expect(parseFribbEntry(null)).toEqual([]);
    expect(parseFribbEntry({ tvdb_id: 'abc', themoviedb_id: { tv: -1 } })).toEqual([]);
    expect(parseFribbEntry({ imdb_id: 'tt1, tt2,bogus' })).toEqual([
      { tvdbId: null, tmdbTvId: null, tmdbMovieId: null, imdbId: 'tt1' },
      { tvdbId: null, tmdbTvId: null, tmdbMovieId: null, imdbId: 'tt2' },
    ]);
    expect(parseFribbList('nope')).toEqual([]);
  });
});

describe('FribbAnimeIndex', () => {
  it('downloads, fills the table and answers lookups', async () => {
    const idx = new FribbAnimeIndex(db, settings);
    expect(idx.size()).toBe(0);
    expect(idx.isStale()).toBe(true);
    expect(await idx.refresh()).toBe(true);
    expect(idx.size()).toBe(6);
    expect(idx.isAnimeTvdb(81797)).toBe(true);
    expect(idx.isAnimeTvdb(1)).toBe(false);
    expect(idx.isAnimeTmdbTv(61259)).toBe(true);
    expect(idx.isAnimeTmdbMovie(128)).toBe(true);
    expect(idx.isAnimeTmdbMovie(122662)).toBe(true);
    expect(idx.isAnimeTmdbMovie(37854)).toBe(false);
    expect(idx.lastUpdated()).toMatch(/^\d{4}-/);
    expect(idx.isStale()).toBe(false);

    // a new instance loads from the DB without downloading
    const again = new FribbAnimeIndex(db, settings);
    expect(again.size()).toBe(6);
    expect(again.isAnimeTvdb(279827)).toBe(true);
    expect(await again.refreshIfStale()).toBe(false);
    expect(fake.hits).toBe(1);
  });

  it('keeps old data when the download fails or is empty/invalid', async () => {
    const idx = new FribbAnimeIndex(db, settings);
    await idx.refresh();
    const before = idx.lastUpdated();

    fake.status = 500;
    expect(await idx.refresh()).toBe(false);
    fake.status = 200;
    fake.body = '[]';
    expect(await idx.refresh()).toBe(false);
    fake.body = '{not json';
    expect(await idx.refresh()).toBe(false);

    expect(idx.size()).toBe(6);
    expect(idx.isAnimeTvdb(81797)).toBe(true);
    expect(new FribbAnimeIndex(db, settings).size()).toBe(6);
    expect(idx.lastUpdated()).toBe(before);
    expect(logs.filter((l) => l.includes('keeping 6 existing entries'))).toHaveLength(3);
  });

  it('replaces data on refresh (old schema list)', async () => {
    const idx = new FribbAnimeIndex(db, settings);
    await idx.refresh();
    fake.body = fixture('fribb-mini-old.json');
    expect(await idx.refresh()).toBe(true);
    expect(idx.size()).toBe(3);
    expect(idx.isAnimeTvdb(279827)).toBe(false);
    expect(idx.isAnimeTvdb(76885)).toBe(true);
  });

  it('uses ETag / 304 and refreshes only when older than animeListRefreshDays', async () => {
    let now = Date.now();
    const idx = new FribbAnimeIndex(db, settings, { now: () => now });
    fake.etag = '"v1"';
    await idx.refresh();
    expect(fake.ifNoneMatch[0]).toBeUndefined();

    now += 3 * 86400_000;
    expect(await idx.refreshIfStale()).toBe(false);
    expect(fake.hits).toBe(1);

    now += 5 * 86400_000;
    expect(await idx.refreshIfStale()).toBe(true);
    expect(fake.ifNoneMatch[1]).toBe('"v1"');
    expect(idx.size()).toBe(6);
  });

  it('shares concurrent refreshes and auto refresh can be stopped', async () => {
    const idx = new FribbAnimeIndex(db, settings, { checkIntervalMs: 10 });
    const [a, b] = await Promise.all([idx.refresh(), idx.refresh()]);
    expect(a && b).toBe(true);
    expect(fake.hits).toBe(1);
    idx.startAutoRefresh();
    idx.stop();
    expect(fake.hits).toBe(1);
  });
});
