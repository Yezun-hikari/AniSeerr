/**
 * Field-by-field shape checks against the real C# resources and the System.Text.Json settings
 * (Sonarr@bc54afb src/NzbDrone.Common/Serializer/System.Text.Json/STJson.cs:L24-L38, identical in Radarr@d52a7c9):
 *  - camelCase property names, null properties omitted (WhenWritingNull)
 *  - RestResource.Id omitted when 0 (Sonarr.Http/REST/RestResource.cs:L7-L8)
 *  - DateTime as yyyy-MM-ddTHH:mm:ssZ (STJUtcConverter.cs:L14-L17), TimeSpan as "c" format
 *  - enums as camelCase strings (JsonStringEnumConverter(CamelCase))
 * Plus the types Seerr declares for every field it reads (seerr@f9be068 server/api/servarr/*.ts).
 * The full deviation table is in docs/review/contract-review.md.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.ts';
import { radarrApi, sonarrApi } from './seerr-port.ts';

let h: Harness;
let seriesId = 0;
let movieId = 0;

beforeAll(async () => {
  h = await startHarness();
  seriesId = (
    await sonarrApi.addSeries(h.sonarr, {
      profileId: 1,
      rootFolderPath: h.roots.anime,
      title: 'Contract Anime',
      tvdbid: 900001,
      seasons: [1],
      seasonFolder: true,
      seriesType: 'anime',
      tags: [],
      monitored: true,
      monitorNewItems: 'all',
      searchNow: true,
    })
  ).series.id!;
  movieId = (
    await radarrApi.addMovie(h.radarr, {
      profileId: 1,
      qualityProfileId: 1,
      rootFolderPath: h.roots.movies,
      minimumAvailability: 'released',
      title: 'Contract Movie',
      tmdbId: 700001,
      year: 2010,
      monitored: true,
      tags: [],
      searchNow: true,
    })
  ).movie.id;
  // one downloading job per app so the queue has records
  h.app.db
    .prepare("UPDATE jobs SET state='downloading', bytes_total=100, bytes_done=40, eta_at=?, download_id='dl-'||id, source='xtream'")
    .run(new Date(Date.now() + 3_725_000).toISOString());
});
afterAll(async () => {
  await h.close();
});

const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const TIMESPAN = /^(\d+\.)?\d{2}:\d{2}:\d{2}(\.\d{7})?$/;
const DATE_KEYS = new Set([
  'added', 'firstAired', 'lastAired', 'nextAiring', 'previousAiring', 'airDateUtc', 'inCinemas', 'physicalRelease', 'digitalRelease',
  'releaseDate', 'estimatedCompletionTime', 'queued', 'started', 'ended', 'stateChangeTime', 'buildTime', 'startTime', 'dateAdded',
]);

/** Walks a JSON value and reports convention violations. */
function violations(value: unknown, at = '$'): string[] {
  const out: string[] = [];
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...violations(v, `${at}[${i}]`)));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const p = `${at}.${k}`;
      if (v === null) out.push(`${p} is null (STJ WhenWritingNull omits it)`);
      if (!/^[a-z][A-Za-z0-9]*$/.test(k) && !/^\$/.test(at)) out.push(`${p} not camelCase`);
      if (k === 'id' && v === 0) out.push(`${p} is 0 (RestResource omits default id)`);
      if (DATE_KEYS.has(k) && typeof v === 'string' && !DATE.test(v)) out.push(`${p}=${v} not yyyy-MM-ddTHH:mm:ssZ`);
      if ((k === 'timeleft' || k === 'duration') && typeof v === 'string' && !TIMESPAN.test(v)) out.push(`${p}=${v} not TimeSpan "c"`);
      out.push(...violations(v, p));
    }
  }
  return out;
}

describe('JSON conventions on every endpoint Seerr calls', () => {
  const sonarrCalls: [string, Record<string, unknown>?][] = [
    ['/system/status'],
    ['/qualityProfile'],
    ['/rootfolder'],
    ['/languageprofile'],
    ['/tag'],
    ['/series'],
    ['/series', { tvdbId: 900001 }],
    ['/series/lookup', { term: 'tvdb:900001' }],
    ['/episode', { seriesId: 1 }],
    ['/queue', { includeEpisode: true }],
    ['/command'],
  ];
  const radarrCalls: [string, Record<string, unknown>?][] = [
    ['/system/status'],
    ['/qualityProfile'],
    ['/rootfolder'],
    ['/tag'],
    ['/movie'],
    ['/movie', { tmdbId: 700001 }],
    ['/movie/lookup', { term: 'tmdb:700001' }],
    ['/queue', { includeEpisode: true }],
  ];
  it.each(sonarrCalls)('sonarr GET %s', async (p, params) => {
    const r = await h.sonarr.get(p, { params: params ?? {} });
    expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    expect(violations(r.data)).toEqual([]);
  });
  it.each(radarrCalls)('radarr GET %s', async (p, params) => {
    const r = await h.radarr.get(p, { params: params ?? {} });
    expect(violations(r.data)).toEqual([]);
  });
  it('GET /series/{id} and /movie/{id}', async () => {
    expect(violations((await h.sonarr.get(`/series/${seriesId}`)).data)).toEqual([]);
    expect(violations((await h.radarr.get(`/movie/${movieId}`)).data)).toEqual([]);
  });
  it('lookup of a new series/movie omits id entirely (not 0, not null)', async () => {
    await h.sonarr.delete(`/series/${seriesId}`, { params: { deleteFiles: true, addImportExclusion: false } });
    const s = (await h.sonarr.get<Record<string, unknown>[]>('/series/lookup', { params: { term: 'tvdb:900001' } })).data[0]!;
    expect('id' in s).toBe(false);
    expect('path' in s).toBe(false);
    expect(violations(s)).toEqual([]);
    // re-add for the following tests
    seriesId = (
      await sonarrApi.addSeries(h.sonarr, {
        profileId: 1, rootFolderPath: h.roots.anime, title: 'Contract Anime', tvdbid: 900001, seasons: [1], seasonFolder: true,
        seriesType: 'anime', tags: [], monitored: true, monitorNewItems: 'all', searchNow: true,
      })
    ).series.id!;
  });
});

describe('types of every field Seerr reads', () => {
  it('SonarrSeries (sonarr.ts:L33-L90) as read by scanner/availability sync/request flow', async () => {
    for (const s of [
      (await h.sonarr.get<Record<string, unknown>>(`/series/${seriesId}`)).data,
      (await h.sonarr.get<Record<string, unknown>[]>('/series')).data[0]!,
      (await h.sonarr.get<Record<string, unknown>[]>('/series/lookup', { params: { term: 'tvdb:900001' } })).data[0]!,
    ]) {
      expect(typeof s.id).toBe('number');
      expect(typeof s.title).toBe('string');
      expect(typeof s.titleSlug).toBe('string');
      expect(typeof s.tvdbId).toBe('number');
      expect(typeof s.monitored).toBe('boolean');
      expect(Array.isArray(s.tags)).toBe(true);
      const seasons = s.seasons as Record<string, unknown>[];
      expect(Array.isArray(seasons)).toBe(true);
      for (const se of seasons) {
        expect(typeof se.seasonNumber).toBe('number');
        expect(typeof se.monitored).toBe('boolean');
      }
    }
    // availability sync reads series-level statistics.episodeFileCount (availabilitySync.ts:L809)
    const single = (await h.sonarr.get<{ statistics: { episodeFileCount: number } }>(`/series/${seriesId}`)).data;
    expect(typeof single.statistics.episodeFileCount).toBe('number');
  });

  it('RadarrMovie (radarr.ts:L18-L65) as read by scanner/availability sync/request flow', async () => {
    for (const m of [
      (await h.radarr.get<Record<string, unknown>>(`/movie/${movieId}`)).data,
      (await h.radarr.get<Record<string, unknown>[]>('/movie')).data[0]!,
    ]) {
      expect(typeof m.id).toBe('number');
      expect(typeof m.tmdbId).toBe('number');
      expect(typeof m.hasFile).toBe('boolean');
      expect(typeof m.monitored).toBe('boolean');
      expect(typeof m.isAvailable).toBe('boolean');
      expect(m.titleSlug).toBe('700001'); // Radarr: TitleSlug = TmdbId.ToString() (MovieResource.cs:L151)
      expect(Array.isArray(m.tags)).toBe(true);
    }
  });

  it('QueueItem (base.ts:L51-L65): size/sizeleft numbers, timeleft TimeSpan, estimatedCompletionTime date', async () => {
    h.app.db
      .prepare("UPDATE jobs SET state='downloading', bytes_total=100, bytes_done=40, eta_at=?, download_id='dl-'||id, source='xtream'")
      .run(new Date(Date.now() + 3_725_000).toISOString());
    for (const api of [h.sonarr, h.radarr]) {
      const recs = (await api.get<{ records: Record<string, unknown>[] }>('/queue', { params: { includeEpisode: true } })).data.records;
      expect(recs.length).toBeGreaterThan(0);
      for (const r of recs) {
        expect(typeof r.size).toBe('number');
        expect(typeof r.sizeleft).toBe('number');
        expect(r.timeleft).toMatch(/^01:02:0\d$/); // ~3725 s → TimeSpan "c" format
        expect(r.estimatedCompletionTime).toMatch(DATE);
        expect(typeof r.status).toBe('string');
        expect(typeof r.title).toBe('string');
        expect(typeof r.downloadId).toBe('string');
        expect(typeof r.id).toBe('number');
        // Seerr reads lower-case `sizeleft`/`timeleft` (downloadtracker.ts:L98, L176); the v4 `sizeLeft`/`timeLeft`
        // properties are commented out in QueueResource.cs:L30-L32 and must not appear either.
        expect('sizeLeft' in r).toBe(false);
        expect('timeLeft' in r).toBe(false);
      }
    }
  });

  it('status enums are camelCase strings', async () => {
    const s = (await h.sonarr.get<Record<string, unknown>>(`/series/${seriesId}`)).data;
    expect(['continuing', 'ended', 'upcoming', 'deleted']).toContain(s.status);
    expect(['standard', 'daily', 'anime']).toContain(s.seriesType);
    expect(['all', 'none']).toContain(s.monitorNewItems);
    const m = (await h.radarr.get<Record<string, unknown>>(`/movie/${movieId}`)).data;
    expect(['tba', 'announced', 'inCinemas', 'released', 'deleted']).toContain(m.status);
    expect(['tba', 'announced', 'inCinemas', 'released']).toContain(m.minimumAvailability);
  });

  it('error bodies: empty POST body → ErrorModel; invalid JSON → 400; unknown route → 404 empty', async () => {
    const empty = await h.sonarr.raw('POST', '/series');
    expect(empty.status).toBe(400);
    expect(empty.data).toEqual({ message: "BadRequest: Request body can't be empty", content: "Request body can't be empty" });
    const res = await fetch(h.sonarr.url('/series'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
    expect(res.status).toBe(400);
    const nf = await h.sonarr.raw('GET', '/nonexistent');
    expect(nf.status).toBe(404);
    expect(nf.rawBody).toBe('');
  });
});
