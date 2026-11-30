/**
 * Sonarr flows replayed exactly as Seerr runs them (seerr@f9be068 server/api/servarr/sonarr.ts:L210-L332,
 * server/subscriber/MediaRequestSubscriber.ts:L757-L815):
 *  (c) request season 1 of a new series: S11 lookup term=tvdb:X → S13 POST /series
 *  (d) request season 2 of the existing series: S11 (id present) → S14 PUT /series (no id in path)
 *      → S15 GET /episode?seriesId → S16 PUT /episode/monitor → S17 POST /command MissingEpisodeSearch
 *  (h) tagRequests on Sonarr, (j) duplicate POST /series → 400 array,
 *  (g) S20 DELETE /series/{id}?deleteFiles=true&addImportExclusion=false → S10 404
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.ts';
import { applyTagRequests, existsInSonarr, sonarrApi, type AddSeriesOptions, type EpisodeResult } from './seerr-port.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

const TVDB_ID = 900001;

function options(seasons: number[], tags: number[]): AddSeriesOptions {
  // MediaRequestSubscriber.ts:L802-L815. Anime (TMDB keyword 210024) → seriesType 'anime',
  // activeAnimeDirectory as root folder; Sonarr v4 → languageProfileId undefined.
  return {
    profileId: 1,
    languageProfileId: undefined,
    rootFolderPath: h.roots.anime,
    title: 'Contract Anime',
    tvdbid: TVDB_ID,
    seasons,
    seasonFolder: true,
    seriesType: 'anime',
    tags,
    monitored: true,
    monitorNewItems: 'all',
    searchNow: true,
  };
}

const jobsFor = (seriesId: number) =>
  h.app.db
    .prepare('SELECT j.state, e.season_number AS s, e.episode_number AS e, j.seerr_user_id AS u FROM jobs j JOIN episodes e ON e.id = j.episode_id WHERE e.series_id = ? ORDER BY s, e')
    .all(seriesId) as { state: string; s: number; e: number; u: number | null }[];

describe('Sonarr request flow', () => {
  let seriesId = 0;
  let tagId = 0;

  it('(c) lookup term=tvdb:X of a new series: no id, seasons array (incl. specials), tags []', async () => {
    const s = await sonarrApi.getSeriesByTvdbId(h.sonarr, TVDB_ID);
    expect(s.id).toBeUndefined();
    expect(s.seasons.map((x) => x.seasonNumber)).toEqual([0, 1, 2]);
    expect(s.tags).toEqual([]);
    expect(s.title).toBe('Contract Anime');
    expect(s.tvdbId).toBe(TVDB_ID);
    // On the wire: term=tvdb:900001 (axios leaves ':' unescaped)
    expect(h.sonarr.log.at(-1)!.url).toContain('term=tvdb:900001');
  });

  it('(h) tagRequests: GET /tag → POST /tag {label:"5-alice"}', async () => {
    const tags = await applyTagRequests(h.sonarr, 5, 'alice', []);
    tagId = tags[0]!;
    expect(tagId).toBeGreaterThan(0);
    const post = h.sonarr.log.filter((r) => r.method === 'POST').at(-1)!;
    expect(new URL(post.url).pathname).toBe('/sonarr/api/v3/tag');
    expect(JSON.parse(post.body!)).toEqual({ label: '5-alice' });
  });

  it('(c) request season 1: POST /series with Seerr\'s exact body → id truthy, titleSlug, seasons as sent', async () => {
    const res = await sonarrApi.addSeries(h.sonarr, options([1], [tagId]));
    expect(res.trace).toEqual(['lookup', 'POST /series']);
    expect(res.body).toEqual({
      tvdbId: TVDB_ID,
      title: 'Contract Anime',
      qualityProfileId: 1,
      languageProfileId: undefined,
      seasons: [
        { seasonNumber: 0, monitored: false },
        { seasonNumber: 1, monitored: true },
        { seasonNumber: 2, monitored: false },
      ],
      tags: [tagId],
      seasonFolder: true,
      monitored: true,
      monitorNewItems: 'all',
      rootFolderPath: h.roots.anime,
      seriesType: 'anime',
      addOptions: { ignoreEpisodesWithFiles: true, searchForMissingEpisodes: true },
    });
    // JSON.stringify drops languageProfileId: undefined
    expect(h.sonarr.log.filter((r) => r.method === 'POST').at(-1)!.body).not.toContain('languageProfileId');
    expect(res.series.id).toBeTruthy();
    expect(typeof res.series.titleSlug).toBe('string');
    expect(res.series.titleSlug).toBe('contract-anime');
    expect(res.series.seasons.map((s) => [s.seasonNumber, s.monitored])).toEqual([
      [0, false],
      [1, true],
      [2, false],
    ]);
    expect(res.series.tags).toEqual([tagId]);
    expect(res.series.seriesType).toBe('anime');
    seriesId = res.series.id!;

    // searchForMissingEpisodes → jobs for the 3 aired season-1 episodes, requester 5 from the tag
    expect(jobsFor(seriesId)).toEqual([
      { state: 'requested', s: 1, e: 1, u: 5 },
      { state: 'requested', s: 1, e: 2, u: 5 },
      { state: 'requested', s: 1, e: 3, u: 5 },
    ]);
  });

  it('(c) POST /series response carries series statistics and season statistics (episodeFileCount/totalEpisodeCount)', async () => {
    const s = await sonarrApi.getSeriesById(h.sonarr, seriesId);
    expect(s.statistics).toMatchObject({ episodeFileCount: 0, totalEpisodeCount: 6, seasonCount: 2 });
    const s1 = s.seasons.find((x) => x.seasonNumber === 1)!;
    expect(s1.statistics).toMatchObject({ episodeFileCount: 0, totalEpisodeCount: 3, episodeCount: 3 });
  });

  it('(j) duplicate POST /series → 400 with a validation array (propertyName TvdbId)', async () => {
    const r = await h.sonarr.raw('POST', '/series', {
      data: { tvdbId: TVDB_ID, qualityProfileId: 1, rootFolderPath: h.roots.anime, seasons: [], title: 'x' },
    });
    expect(r.status).toBe(400);
    expect(Array.isArray(r.data)).toBe(true);
    expect((r.data as { propertyName: string }[])[0]).toMatchObject({ propertyName: 'TvdbId', attemptedValue: TVDB_ID, severity: 'error' });
  });

  it('(d) lookup of the existing series returns its id, tags, seasons (with monitored flags)', async () => {
    const s = await sonarrApi.getSeriesByTvdbId(h.sonarr, TVDB_ID);
    expect(s.id).toBe(seriesId);
    expect(s.tags).toEqual([tagId]);
    expect(s.monitored).toBe(true);
    expect(s.seasons.find((x) => x.seasonNumber === 2)?.monitored).toBe(false);
  });

  it('(d) request season 2: PUT /series (no id in path) → GET /episode → POST /command MissingEpisodeSearch', async () => {
    const res = await sonarrApi.addSeries(h.sonarr, options([2], [tagId]));
    // Season 2 flipped from unmonitored to monitored inside PUT /series, so its episodes are already
    // monitored and Seerr's re-monitor step finds nothing to do.
    expect(res.trace).toEqual(['lookup', 'PUT /series', 'GET /episode', 'POST /command MissingEpisodeSearch']);
    expect(res.series.id).toBe(seriesId);
    expect(res.series.seasons.find((x) => x.seasonNumber === 2)?.monitored).toBe(true);
    const put = h.sonarr.log.find((r) => r.method === 'PUT')!;
    expect(new URL(put.url).pathname).toBe('/sonarr/api/v3/series');
    // The PUT body is the whole lookup object echoed back (incl. id)
    expect(JSON.parse(put.body!).id).toBe(seriesId);
    await res.search;
    const cmd = h.sonarr.log.filter((r) => r.method === 'POST').at(-1)!;
    expect(JSON.parse(cmd.body!)).toEqual({ name: 'MissingEpisodeSearch', seriesId });
    expect(jobsFor(seriesId).filter((j) => j.s === 2)).toEqual([
      { state: 'requested', s: 2, e: 1, u: 5 },
      { state: 'requested', s: 2, e: 2, u: 5 },
    ]);
  });

  it('(d) GET /episode?seriesId= returns id/seasonNumber/episodeNumber/monitored for every episode', async () => {
    const eps = await sonarrApi.getEpisodes(h.sonarr, seriesId);
    expect(eps.map((e) => [e.seasonNumber, e.episodeNumber, e.monitored])).toEqual([
      [0, 1, false],
      [1, 1, true],
      [1, 2, true],
      [1, 3, true],
      [2, 1, true],
      [2, 2, true],
    ]);
    for (const e of eps) {
      expect(e.id).toBeGreaterThan(0);
      expect(e.seriesId).toBe(seriesId);
      expect(e.hasFile).toBe(false);
    }
  });

  it('(d) re-request when single episodes were unmonitored: Seerr sends PUT /episode/monitor for them', async () => {
    const eps = await sonarrApi.getEpisodes(h.sonarr, seriesId);
    const s2e2 = eps.find((e) => e.seasonNumber === 2 && e.episodeNumber === 2)!;
    await h.sonarr.put(`/episode/${s2e2.id}`, { ...s2e2, monitored: false });
    const res = await sonarrApi.addSeries(h.sonarr, options([2], [tagId]));
    expect(res.trace).toEqual(['lookup', 'PUT /series', 'GET /episode', 'PUT /episode/monitor 1', 'POST /command MissingEpisodeSearch']);
    await res.search;
    const monitor = h.sonarr.log.filter((r) => r.method === 'PUT').at(-1)!;
    expect(new URL(monitor.url).pathname).toBe('/sonarr/api/v3/episode/monitor');
    expect(JSON.parse(monitor.body!)).toEqual({ episodeIds: [s2e2.id], monitored: true });
    const after = (await sonarrApi.getEpisodes(h.sonarr, seriesId)).find((e) => e.id === s2e2.id) as EpisodeResult;
    expect(after.monitored).toBe(true);
  });

  it('(d) PUT /episode/monitor answers 2xx with the episodes', async () => {
    const eps = await sonarrApi.getEpisodes(h.sonarr, seriesId);
    const r = await h.sonarr.put<EpisodeResult[]>('/episode/monitor', { episodeIds: [eps[1]!.id], monitored: true });
    expect(r.status).toBe(202);
  });

  it('(f) GET /series?tvdbId= (orphan check) and GET /series contain the series', async () => {
    expect((await sonarrApi.getLibrarySeriesByTvdbId(h.sonarr, TVDB_ID)).map((s) => s.id)).toEqual([seriesId]);
    expect(await sonarrApi.getLibrarySeriesByTvdbId(h.sonarr, 1)).toEqual([]);
    expect((await sonarrApi.getSeries(h.sonarr)).map((s) => s.tvdbId)).toEqual([TVDB_ID]);
  });

  it('(g) availability sync without files: series exists? → no (statistics.episodeFileCount 0)', async () => {
    const r = await existsInSonarr(h.sonarr, { tvdbId: TVDB_ID, externalServiceId: seriesId, availableSeasons: [1] });
    expect(r.exists).toBe(false);
    expect(r.seasons.size).toBe(0);
  });

  it('(g) "Remove from Sonarr": lookup → DELETE /series/{id}?deleteFiles=true&addImportExclusion=false → 200; GET /series/{id} → 404', async () => {
    expect(await sonarrApi.removeSeries(h.sonarr, TVDB_ID)).toBe('removed');
    const del = h.sonarr.log.filter((r) => r.method === 'DELETE').at(-1)!;
    const u = new URL(del.url);
    expect(u.pathname).toBe(`/sonarr/api/v3/series/${seriesId}`);
    expect(u.searchParams.get('deleteFiles')).toBe('true');
    expect(u.searchParams.get('addImportExclusion')).toBe('false');
    expect((await h.sonarr.raw('GET', `/series/${seriesId}`)).status).toBe(404);
    const r = await existsInSonarr(h.sonarr, { tvdbId: TVDB_ID, externalServiceId: seriesId, availableSeasons: [1] });
    expect(r.exists).toBe(false);
    // jobs of the deleted series are gone (cancelled, then cascaded with the episodes)
    expect(jobsFor(seriesId)).toEqual([]);
    expect(await sonarrApi.removeSeries(h.sonarr, TVDB_ID)).toBe('not-in-library');
  });

  it('a series unknown to TMDB/TVDB: lookup → [] → Seerr fails with "Series not found"', async () => {
    await expect(sonarrApi.getSeriesByTvdbId(h.sonarr, 123456789)).rejects.toThrow('Series not found');
  });

  // BUG (S12): GET /series/lookup?term=<title> always returns [] because TMDB search results carry no
  // TVDB id (src/metadata/tmdb-provider.ts mapTvResult → tvdbId: null) and src/arr/sonarr.ts skips
  // results without tvdbId. Seerr's "search by name" modal (routes/service.ts:L170-L214,
  // sonarr.ts:L163-L184) then answers 500 "No series found". Fix idea: resolve external_ids
  // (GET /tv/{id}?append_to_response=external_ids) for the search hits before filtering.
  it.fails('S12 lookup by title returns the series with tvdbId/title/year/remotePoster/overview', async () => {
    const list = await sonarrApi.getSeriesByTitle(h.sonarr, 'Contract Anime');
    expect(list[0]).toMatchObject({ tvdbId: TVDB_ID, title: 'Contract Anime', year: 2020 });
    expect(typeof list[0]!.remotePoster).toBe('string');
    expect(typeof list[0]!.overview).toBe('string');
  });
});
