import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeEnv, seerrSeriesBody, type TestEnv } from '../../test/fixtures/arr/fakes.ts';

const S = '/sonarr/api/v3';
const DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
type Obj = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let env: TestEnv;
beforeEach(async () => {
  env = await makeEnv();
});
afterEach(async () => {
  await env.close();
});

/** Seerr addSeries for a NEW series (seerr.md §3.1): lookup → POST /series. */
async function seerrAdd(tvdbId = 424536, opts: { seasons?: number[]; tags?: number[]; seriesType?: string; search?: boolean } = {}) {
  const lookup = (await env.call('GET', `${S}/series/lookup?term=tvdb:${tvdbId}`)).json()[0];
  const body = seerrSeriesBody(lookup, { rootFolderPath: env.roots.anime, seasons: opts.seasons ?? [1], ...opts });
  return env.call('POST', `${S}/series`, body);
}

/** Seerr's Sonarr scanner season decision (seerr.md §6.2, baseScanner L343-L478). */
function seerrSeasonStatus(season: Obj): 'AVAILABLE' | 'PARTIALLY_AVAILABLE' | 'PROCESSING' | 'UNKNOWN' {
  let episodes = season.statistics?.episodeFileCount ?? 0;
  const total = season.statistics?.totalEpisodeCount ?? 0;
  if (total <= 0) episodes = 0;
  const processing = season.monitored && episodes === 0;
  if (episodes === total && episodes > 0) return 'AVAILABLE';
  if (episodes > 0) return 'PARTIALLY_AVAILABLE';
  if (processing) return 'PROCESSING';
  return 'UNKNOWN';
}

describe('GET /series/lookup', () => {
  it('term=tvdb:<id> not in library: no id/path, seasons without statistics, zero statistics', async () => {
    const res = await env.call('GET', `${S}/series/lookup?term=tvdb:424536`);
    expect(res.statusCode).toBe(200);
    const [l] = res.json();
    expect(l).not.toHaveProperty('id');
    expect(l).not.toHaveProperty('path');
    expect(l).not.toHaveProperty('nextAiring');
    expect(l).toMatchObject({
      title: "Frieren: Beyond Journey's End",
      tvdbId: 424536,
      tmdbId: 209867,
      imdbId: 'tt22248376',
      qualityProfileId: 0,
      monitored: false,
      seasonFolder: false,
      monitorNewItems: 'all',
      seriesType: 'standard',
      status: 'continuing',
      ended: false,
      year: 2023,
      tags: [],
      added: '0001-01-01T00:00:00Z',
      firstAired: '2023-09-29T00:00:00Z',
      remotePoster: 'https://image.tmdb.org/t/p/original/frieren.jpg',
      titleSlug: 'frieren-beyond-journeys-end',
      folder: "Frieren - Beyond Journey's End (2023) [tvdbid-424536]",
      languageProfileId: 1,
      originalLanguage: { id: 8, name: 'Japanese' },
      images: [{ coverType: 'poster', url: expect.any(String), remoteUrl: expect.any(String) }],
      statistics: { seasonCount: 2, episodeFileCount: 0, episodeCount: 0, totalEpisodeCount: 0, sizeOnDisk: 0, percentOfEpisodes: 0 },
    });
    expect(l.statistics).not.toHaveProperty('releaseGroups');
    expect(l.seasons).toEqual([
      { seasonNumber: 0, monitored: false },
      { seasonNumber: 1, monitored: true },
      { seasonNumber: 2, monitored: true },
    ]);
  });

  it('unknown / invalid ids → [] ; free text search', async () => {
    expect((await env.call('GET', `${S}/series/lookup?term=tvdb:1`)).json()).toEqual([]);
    expect((await env.call('GET', `${S}/series/lookup?term=tvdb:abc`)).json()).toEqual([]);
    const byName = (await env.call('GET', `${S}/series/lookup?term=${encodeURIComponent('breaking')}`)).json();
    expect(byName).toHaveLength(1);
    expect(byName[0]).toMatchObject({ tvdbId: 81189, title: 'Breaking Bad', year: 2008, overview: expect.any(String), remotePoster: expect.any(String) });
    expect(byName[0]).not.toHaveProperty('id');
  });

  it('library series: returned with id and path, statistics zero, no season statistics', async () => {
    const id = (await seerrAdd()).json().id;
    const [l] = (await env.call('GET', `${S}/series/lookup?term=tvdb:424536`)).json();
    expect(l.id).toBe(id);
    expect(l.path).toContain('[tvdbid-424536]');
    expect(l.statistics.episodeCount).toBe(0);
    for (const s of l.seasons) expect(s).not.toHaveProperty('statistics');
  });
});

describe('POST /series (Seerr §3.1)', () => {
  it('creates the series → 201 full resource; jobs requested for aired monitored episodes; user from tag', async () => {
    const tag = (await env.call('POST', `${S}/tag`, { label: '7-alice' })).json();
    const res = await seerrAdd(424536, { seasons: [1, 2], tags: [tag.id], seriesType: 'anime' });
    expect(res.statusCode).toBe(201);
    const s = res.json();
    expect(s).toMatchObject({
      id: expect.any(Number),
      titleSlug: 'frieren-beyond-journeys-end',
      tvdbId: 424536,
      seriesType: 'anime',
      monitored: true,
      qualityProfileId: 1,
      seasonFolder: true,
      tags: [tag.id],
      rootFolderPath: env.roots.anime,
      path: `${env.roots.anime}/Frieren - Beyond Journey's End (2023) [tvdbid-424536]`,
      languageProfileId: 1,
      useSceneNumbering: false,
      alternateTitles: [],
      ratings: { votes: 0, value: 0 },
    });
    expect(s.added).toMatch(DATE);
    expect(s.statistics).toMatchObject({ seasonCount: 2, episodeFileCount: 0, totalEpisodeCount: 8, releaseGroups: [], percentOfEpisodes: 0 });
    expect(s.seasons.map((x: Obj) => [x.seasonNumber, x.monitored])).toEqual([
      [0, false],
      [1, true],
      [2, true],
    ]);
    expect(s.seasons[1].statistics).toEqual({ episodeFileCount: 0, episodeCount: 4, totalEpisodeCount: 4, sizeOnDisk: 0, releaseGroups: [], percentOfEpisodes: 0, previousAiring: '2023-10-13T00:00:00Z' });
    expect(s.seasons[2].statistics.nextAiring).toBe('2099-01-01T00:00:00Z');
    expect(s.nextAiring).toBe('2099-01-01T00:00:00Z');
    expect(s).not.toHaveProperty('remotePoster');
    expect(s).not.toHaveProperty('folder');

    // 4 (S1) + 1 aired S2 episode; the future one is not requested
    const [call] = env.jobs.of('requestEpisodes');
    expect((call!.args[0] as number[]).length).toBe(5);
    expect(call!.args[1]).toEqual({ seerrUserId: 7 });
    expect(env.library.seerrUsers.get(7)?.displayName).toBe('alice');
    expect(env.library.series.get(s.id)?.isAnime).toBe(true);
  });

  it('isAnime from the anime index even with seriesType standard; no search without addOptions', async () => {
    env.anime.tvdb.add(81189);
    const res = await seerrAdd(81189, { search: false });
    expect(res.statusCode).toBe(201);
    expect(res.json().seriesType).toBe('standard');
    expect(env.library.series.get(res.json().id)?.isAnime).toBe(true);
    expect(env.jobs.calls).toEqual([]);
  });

  it('duplicate → 400 [{propertyName:"TvdbId", errorMessage:"This series has already been added"}]', async () => {
    await seerrAdd();
    const res = await seerrAdd();
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(Array.isArray(body)).toBe(true);
    expect(body[0]).toMatchObject({ propertyName: 'TvdbId', errorMessage: 'This series has already been added', attemptedValue: 424536 });
  });

  it('validation: unknown root folder, unknown tvdb id, bad body', async () => {
    const base = { tvdbId: 424536, title: 'x', qualityProfileId: 1, seasons: [], tags: [], monitored: true, seriesType: 'anime' };
    let res = await env.call('POST', `${S}/series`, { ...base, rootFolderPath: '/nope' });
    expect(res.statusCode).toBe(400);
    expect(res.json()[0].propertyName).toBe('RootFolderPath');
    res = await env.call('POST', `${S}/series`, { ...base, tvdbId: 999, rootFolderPath: env.roots.anime });
    expect(res.json()[0]).toMatchObject({ propertyName: 'TvdbId', errorMessage: expect.stringContaining('not found') });
    res = await env.call('POST', `${S}/series`, { ...base, tvdbId: 'abc', rootFolderPath: env.roots.anime });
    expect(res.statusCode).toBe(400);
    expect(res.json()[0].propertyName).toBe('TvdbId');
    res = await env.call('POST', `${S}/series`, { ...base, qualityProfileId: 99, rootFolderPath: env.roots.anime });
    expect(res.json()[0].propertyName).toBe('QualityProfileId');
    res = await env.call('POST', `${S}/series`);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ message: "BadRequest: Request body can't be empty" });
  });
});

describe('language profiles (series)', () => {
  it('POST stores the chosen profile, PUT changes or keeps it, unknown id rejected', async () => {
    const body = { tvdbId: 424536, title: 'x', qualityProfileId: 2, seasons: [], tags: [], monitored: true, seriesType: 'anime', rootFolderPath: env.roots.anime };
    const res = await env.call('POST', `${S}/series`, body);
    expect(res.statusCode).toBe(201);
    const id = res.json().id;
    const stored = async () => (await env.call('GET', `${S}/series/${id}`)).json().qualityProfileId;
    expect(await stored()).toBe(2);
    expect((await env.call('PUT', `${S}/series/${id}`, { id, qualityProfileId: 3 })).statusCode).toBe(202);
    await env.call('PUT', `${S}/series/${id}`, { id });
    expect(await stored()).toBe(3);
    const bad = await env.call('PUT', `${S}/series/${id}`, { id, qualityProfileId: 99 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()[0].errorMessage).toBe('Quality Profile does not exist');
    expect(await stored()).toBe(3);
  });
});

describe('GET /series, /series?tvdbId=, /series/{id}', () => {
  it('list and single follow Seerr scanner fields; unknown id 404 empty', async () => {
    const id = (await seerrAdd()).json().id;
    const list = (await env.call('GET', `${S}/series`)).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id, tvdbId: 424536, title: expect.any(String), titleSlug: expect.any(String) });
    expect((await env.call('GET', `${S}/series?tvdbId=424536`)).json()).toHaveLength(1);
    expect((await env.call('GET', `${S}/series?tvdbId=1`)).json()).toEqual([]);
    const one = (await env.call('GET', `${S}/series/${id}`)).json();
    expect(one.statistics.episodeFileCount).toBe(0);
    const missing = await env.call('GET', `${S}/series/999`);
    expect(missing.statusCode).toBe(404);
    expect(missing.body).toBe('');
  });

  it('Seerr scanner: season 1 AVAILABLE once all its files exist; S2 processing; series partially', async () => {
    const id = (await seerrAdd(424536, { seasons: [1, 2] })).json().id;
    for (const e of env.library.series.episodes(id, 1)) {
      env.library.files.setEpisodeFile(e.id, { path: `/x/${e.id}.mkv`, relativePath: `${e.id}.mkv`, size: 1000, source: 'xtream', language: 'German Sub' });
    }
    const [series] = (await env.call('GET', `${S}/series`)).json();
    const s1 = series.seasons.find((s: Obj) => s.seasonNumber === 1);
    expect(s1.statistics.episodeFileCount).toBe(s1.statistics.totalEpisodeCount);
    expect(s1.statistics.totalEpisodeCount).toBeGreaterThan(0);
    expect(s1.statistics).toMatchObject({ sizeOnDisk: 4000, percentOfEpisodes: 100 });
    expect(seerrSeasonStatus(s1)).toBe('AVAILABLE');
    expect(seerrSeasonStatus(series.seasons.find((s: Obj) => s.seasonNumber === 2))).toBe('PROCESSING');
    // availability sync reads series-level statistics.episodeFileCount > 0
    const single = (await env.call('GET', `${S}/series/${id}`)).json();
    expect(single.statistics.episodeFileCount).toBe(4);
  });
});

describe('PUT /series (Seerr existing-series flow §3.1 step 2)', () => {
  it('PUT without id in path: seasons monitored → jobs; 202 with resource; then episode/monitor + command', async () => {
    const created = (await seerrAdd(424536, { seasons: [1], search: false })).json();
    env.jobs.reset();
    const tag = (await env.call('POST', `${S}/tag`, { label: '3-bob' })).json();

    // Seerr modifies the lookup object
    const [lookup] = (await env.call('GET', `${S}/series/lookup?term=tvdb:424536`)).json();
    lookup.monitored = true;
    lookup.tags = [...new Set([...lookup.tags, tag.id])];
    lookup.seasons = lookup.seasons.map((s: Obj) => ({ ...s, monitored: s.seasonNumber === 2 ? true : s.monitored }));
    const res = await env.call('PUT', `${S}/series`, lookup);
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ id: created.id, titleSlug: created.titleSlug, tags: [tag.id] });
    expect(res.json().seasons.find((s: Obj) => s.seasonNumber === 2).monitored).toBe(true);
    const [req] = env.jobs.of('requestEpisodes');
    expect(req!.args[0]).toHaveLength(1); // only the aired S2 episode
    expect(req!.args[1]).toEqual({ seerrUserId: 3 });

    // S15 + S16
    const eps = (await env.call('GET', `${S}/episode?seriesId=${created.id}`)).json();
    expect(eps[0]).toMatchObject({ id: expect.any(Number), seriesId: created.id, seasonNumber: 0, monitored: false, hasFile: false, episodeFileId: 0, tvdbId: 0 });
    const unmonitored = eps.filter((e: Obj) => e.seasonNumber === 0 && !e.monitored).map((e: Obj) => e.id);
    env.jobs.reset();
    const mon = await env.call('PUT', `${S}/episode/monitor`, { episodeIds: unmonitored, monitored: true });
    expect(mon.statusCode).toBe(202);
    expect(mon.json().every((e: Obj) => e.monitored)).toBe(true);
    // specials: one aired, one without date → only the aired one requested
    expect(env.jobs.of('requestEpisodes')[0]!.args[0]).toHaveLength(1);

    // S17
    env.jobs.reset();
    const cmd = await env.call('POST', `${S}/command`, { name: 'MissingEpisodeSearch', seriesId: created.id });
    expect(cmd.statusCode).toBe(201);
    expect(cmd.json().body).toMatchObject({ seriesId: created.id, monitored: true, name: 'MissingEpisodeSearch' });
    const call = env.jobs.of('requestEpisodes')[0]!;
    expect(call.args[1]).toEqual({ seerrUserId: 3, force: true });
    expect((call.args[0] as number[]).length).toBe(4 + 1 + 1);
  });

  it('PUT /series/{id}: unmonitored season → cancelEpisodes; unknown id 404', async () => {
    const created = (await seerrAdd(424536, { seasons: [1], search: false })).json();
    const body = { ...created, seasons: created.seasons.map((s: Obj) => ({ seasonNumber: s.seasonNumber, monitored: false })) };
    const res = await env.call('PUT', `${S}/series/${created.id}`, { ...body, id: 0 });
    expect(res.statusCode).toBe(202);
    expect(env.jobs.of('cancelEpisodes')[0]!.args[0]).toHaveLength(4);
    expect((await env.call('PUT', `${S}/series`, { ...body, id: 999 })).statusCode).toBe(404);
  });
});

describe('episodes', () => {
  it('GET /episode?seriesId&seasonNumber, /episode/{id}, episodeFile embed, 400 without selector', async () => {
    const id = (await seerrAdd(424536, { search: false })).json().id;
    const s1 = (await env.call('GET', `${S}/episode?seriesId=${id}&seasonNumber=1`)).json();
    expect(s1).toHaveLength(4);
    expect(s1[0]).toMatchObject({ seasonNumber: 1, episodeNumber: 1, airDate: '2023-09-29', airDateUtc: '2023-09-29T00:00:00Z', runtime: 25, absoluteEpisodeNumber: 1, unverifiedSceneNumbering: false });
    expect(s1[0]).not.toHaveProperty('overview');
    const fileId = env.library.files.setEpisodeFile(s1[0].id, { path: '/a/b.mkv', relativePath: 'b.mkv', size: 5, source: 'aniworld', language: 'German Sub' });
    const one = (await env.call('GET', `${S}/episode/${s1[0].id}?includeEpisodeFile=true`)).json();
    expect(one).toMatchObject({ hasFile: true, episodeFileId: fileId });
    const withFile = (await env.call('GET', `${S}/episode?seriesId=${id}&seasonNumber=1&includeEpisodeFile=true`)).json();
    expect(withFile[0].episodeFile).toMatchObject({ id: fileId, seriesId: id, seasonNumber: 1, size: 5, languages: [{ id: 8, name: 'Japanese' }] });
    expect((await env.call('GET', `${S}/episode/99999`)).statusCode).toBe(404);
    expect((await env.call('GET', `${S}/episode`)).statusCode).toBe(400);
    const files = (await env.call('GET', `${S}/episodefile?seriesId=${id}`)).json();
    expect(files).toHaveLength(1);
    expect(files[0].dateAdded).toMatch(DATE);
  });

  it('PUT /episode/monitor false → cancelEpisodes', async () => {
    const id = (await seerrAdd(424536, { search: false })).json().id;
    const ids = env.library.series.episodes(id, 1).map((e) => e.id);
    const res = await env.call('PUT', `${S}/episode/monitor`, { episodeIds: ids, monitored: false });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toHaveLength(4);
    expect(env.jobs.of('cancelEpisodes')[0]!.args[0]).toEqual(ids);
  });
});

describe('commands → JobControl', () => {
  it('SeriesSearch / SeasonSearch / EpisodeSearch request with force', async () => {
    const id = (await seerrAdd(424536, { seasons: [1, 2], search: false })).json().id;
    const ep = env.library.series.episodes(id, 1)[0]!;
    env.library.files.setEpisodeFile(ep.id, { path: '/x.mkv', relativePath: 'x.mkv', size: 1, source: 'xtream', language: null });
    await env.call('POST', `${S}/command`, { name: 'SeriesSearch', seriesId: id });
    await env.call('POST', `${S}/command`, { name: 'SeasonSearch', seriesId: id, seasonNumber: 1 });
    await env.call('POST', `${S}/command`, { name: 'EpisodeSearch', episodeIds: [ep.id, ep.id + 1] });
    const calls = env.jobs.of('requestEpisodes').map((c) => [(c.args[0] as number[]).length, (c.args[1] as Obj).force]);
    expect(calls).toEqual([
      [4, true],
      [3, true],
      [1, true],
    ]);
  });
});

describe('GET /queue (Sonarr, includeEpisode)', () => {
  it('embeds episode, seriesId must equal /series id', async () => {
    const id = (await seerrAdd(424536, { search: false })).json().id;
    const ep = env.library.series.episodes(id, 1)[1]!;
    env.jobs.entries = [
      {
        jobId: 42,
        kind: 'episode',
        state: 'downloading',
        movieId: null,
        seriesId: id,
        episodeId: ep.id,
        title: 'Frieren S01E02',
        source: 'xtream',
        downloadId: 'xtream-42',
        sizeBytes: 1_400_000_000,
        sizeLeftBytes: 700_000_000,
        timeleftSeconds: 300,
        etaAt: null,
        errorMessage: null,
        addedAt: '2026-11-30T10:00:00.000Z',
      },
    ];
    const q = (await env.call('GET', `${S}/queue?includeEpisode=true`)).json();
    expect(q).toMatchObject({ page: 1, pageSize: 10, totalRecords: 1, sortKey: 'timeleft', sortDirection: 'ascending' });
    const r = q.records[0];
    expect(r).toMatchObject({
      id: 42,
      seriesId: id,
      episodeId: ep.id,
      seasonNumber: 1,
      episode: { id: ep.id, seasonNumber: 1, episodeNumber: 2, hasFile: false },
      size: 1_400_000_000,
      sizeleft: 700_000_000,
      timeleft: '00:05:00',
      estimatedCompletionTime: '2026-11-30T12:05:00Z',
      status: 'downloading',
      trackedDownloadStatus: 'ok',
      trackedDownloadState: 'downloading',
      protocol: 'unknown',
      downloadClient: 'AniSeerr (Xtream)',
      episodeHasFile: false,
    });
    expect(r.quality.quality.source).toBe('web');
    expect(r).not.toHaveProperty('series');
    expect(r.episode).not.toHaveProperty('series');
    const withSeries = (await env.call('GET', `${S}/queue?includeSeries=true`)).json().records[0];
    expect(withSeries.series).toMatchObject({ id, tvdbId: 424536 });
    expect(withSeries.series).not.toHaveProperty('statistics');
    expect(withSeries).not.toHaveProperty('episode');
  });
});

describe('DELETE /series/{id} (Seerr §9)', () => {
  it('cancels jobs, deletes own files, 200 empty; then 404', async () => {
    const created = (await seerrAdd(424536, { search: false })).json();
    const ep = env.library.series.episodes(created.id, 1)[0]!;
    const file = path.join(created.path, 'Season 01', 'e1.mkv');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    env.library.files.setEpisodeFile(ep.id, { path: file, relativePath: 'Season 01/e1.mkv', size: 1, source: 'xtream', language: null });
    const res = await env.call('DELETE', `${S}/series/${created.id}?deleteFiles=true&addImportExclusion=false`);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(env.jobs.of('cancelEpisodes')[0]!.args[0]).toHaveLength(8);
    expect(fs.existsSync(created.path)).toBe(false);
    expect((await env.call('GET', `${S}/series/${created.id}`)).statusCode).toBe(404);
    expect((await env.call('DELETE', `${S}/series/${created.id}?deleteFiles=true`)).statusCode).toBe(404);
    // Seerr's removeSeries: lookup → no id → no-op
    expect((await env.call('GET', `${S}/series/lookup?term=tvdb:424536`)).json()[0]).not.toHaveProperty('id');
  });
});
