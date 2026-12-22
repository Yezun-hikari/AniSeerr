import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { API_KEY, makeEnv, NOW, type TestEnv } from '../../test/fixtures/arr/fakes.ts';
import type { QueueEntry } from '../domain/contracts.ts';
import { QUALITY_PROFILES } from '../domain/types.ts';
import { clean, fmtDate, splitCamelCase, timeSpan } from './json.ts';

let env: TestEnv;
beforeEach(async () => {
  env = await makeEnv();
});
afterEach(async () => {
  await env.close();
});

describe('json helpers', () => {
  it('formats dates, timespans and drops nulls', () => {
    expect(fmtDate('2026-11-30T10:00:00.123Z')).toBe('2026-11-30T10:00:00Z');
    expect(fmtDate('2023-09-29')).toBe('2023-09-29T00:00:00Z');
    expect(fmtDate(null)).toBeUndefined();
    expect(timeSpan(300)).toBe('00:05:00');
    expect(timeSpan(93784)).toBe('1.02:03:04');
    expect(timeSpan(null)).toBeUndefined();
    expect(clean({ a: null, b: { c: undefined, d: 0 }, e: [{ f: null }] })).toEqual({ b: { d: 0 }, e: [{}] });
    expect(splitCamelCase('MissingEpisodeSearch')).toBe('Missing Episode Search');
  });
});

describe('auth (sonarr-radarr-api.md §1)', () => {
  const url = '/sonarr/api/v3/system/status';
  it('accepts apikey query, X-Api-Key and Bearer', async () => {
    expect((await env.app.inject({ url: `${url}?apikey=${API_KEY}` })).statusCode).toBe(200);
    expect((await env.app.inject({ url: `${url}?APIKEY=${API_KEY}` })).statusCode).toBe(200);
    expect((await env.app.inject({ url, headers: { 'x-api-key': API_KEY } })).statusCode).toBe(200);
    expect((await env.app.inject({ url, headers: { authorization: `Bearer ${API_KEY}` } })).statusCode).toBe(200);
  });
  it('rejects wrong/missing keys with 401 and empty body', async () => {
    for (const res of [
      await env.app.inject({ url }),
      await env.app.inject({ url: `${url}?apikey=wrong` }),
      await env.app.inject({ url, headers: { apikey: API_KEY } }), // header named apikey is not accepted
      // query wins even when empty
      await env.app.inject({ url: `${url}?apikey=`, headers: { 'x-api-key': API_KEY } }),
      await env.app.inject({ url: '/radarr/api/v3/movie', headers: { 'x-api-key': 'nope' } }),
      await env.app.inject({ url: '/sonarr/api/v3/does-not-exist' }),
    ]) {
      expect(res.statusCode).toBe(401);
      expect(res.body).toBe('');
    }
  });
});

describe('routing', () => {
  it('matches paths case-insensitively and ignores trailing slashes', async () => {
    for (const p of ['/qualityProfile', '/qualityprofile', '/QualityProfile/', '/rootFolder', '/ROOTFOLDER']) {
      const res = await env.call('GET', `/sonarr/api/v3${p}`);
      expect(res.statusCode, p).toBe(200);
    }
    expect((await env.call('GET', '/Radarr/API/v3/Movie')).statusCode).toBe(200);
  });
  it('unknown routes under the prefixes → 404 empty', async () => {
    for (const u of ['/sonarr/api/v3/nope', '/radarr/api/v3/series', '/sonarr/api/v3/movie', '/sonarr/api/v3/series/abc']) {
      const res = await env.call('GET', u);
      expect(res.statusCode, u).toBe(404);
      expect(res.body).toBe('');
    }
  });
});

describe('system/status (§4.1, Seerr test §4)', () => {
  it('Sonarr: 4-part v4 version, urlBase /sonarr', async () => {
    const s = (await env.call('GET', '/sonarr/api/v3/system/status')).json();
    expect(s).toMatchObject({ appName: 'Sonarr', instanceName: 'Sonarr', version: '4.0.20.0', urlBase: '/sonarr', isNetCore: true, branch: 'main', databaseType: 'sqLite' });
    expect(Number(String(s.version).split('.')[0])).toBeGreaterThanOrEqual(4); // Seerr's major check → no /languageprofile
    expect(s.startTime).toBe('2026-11-30T12:00:00Z');
    expect(s).not.toHaveProperty('sqliteVersion');
    expect(s).not.toHaveProperty('isContainerized');
  });
  it('Radarr: 7.1.1.0, urlBase /radarr, isContainerized', async () => {
    const s = (await env.call('GET', '/radarr/api/v3/system/status')).json();
    expect(s).toMatchObject({ appName: 'Radarr', version: '7.1.1.0', urlBase: '/radarr', isContainerized: true });
  });
});

describe('profiles / root folders / tags', () => {
  it('qualityProfile: "Any" plus one profile per language', async () => {
    const s = (await env.call('GET', '/sonarr/api/v3/qualityProfile')).json();
    expect(s.map((x: { id: number; name: string }) => [x.id, x.name])).toEqual(QUALITY_PROFILES.map((x) => [x.id, x.name]));
    expect((await env.call('GET', '/sonarr/api/v3/qualityProfile/2')).json()).toMatchObject({ id: 2, name: QUALITY_PROFILES[1]!.name, cutoff: 3 });
    expect(s[0]).toMatchObject({ id: 1, name: 'Any', upgradeAllowed: false, cutoff: 3, minFormatScore: 0, formatItems: [] });
    expect(s[0].items[0]).toMatchObject({ quality: { id: 3, source: 'web' }, items: [], allowed: true });
    expect(s[0]).not.toHaveProperty('language');
    const r = (await env.call('GET', '/radarr/api/v3/qualityprofile')).json();
    expect(r[0]).toMatchObject({ id: 1, name: 'Any', language: { id: -1, name: 'Any' } });
    expect(r[0].items[0].quality).toMatchObject({ source: 'webdl', modifier: 'none' });
  });

  it('languageprofile: v4 stub with Deprecation header', async () => {
    const res = await env.call('GET', '/sonarr/api/v3/languageprofile');
    expect(res.headers.deprecation).toBe('true');
    expect(res.json()).toEqual([
      { id: 1, name: 'Deprecated', upgradeAllowed: true, cutoff: { id: 1, name: 'English' }, languages: [{ language: { id: 1, name: 'English' }, allowed: true }] },
    ]);
    expect((await env.call('GET', '/radarr/api/v3/languageprofile')).statusCode).toBe(404);
  });

  it('rootfolder: per app kinds, freeSpace, accessible, unmappedFolders', async () => {
    const s = (await env.call('GET', '/sonarr/api/v3/rootfolder')).json();
    expect(s.map((r: { path: string }) => r.path)).toEqual([env.roots.tv, env.roots.anime]);
    expect(s[0]).toMatchObject({ id: expect.any(Number), accessible: true, unmappedFolders: [] });
    expect(s[0].freeSpace).toBeGreaterThan(0);
    const r = (await env.call('GET', '/radarr/api/v3/rootfolder')).json();
    expect(r.map((x: { path: string }) => x.path)).toEqual([env.roots.movies, env.roots.anime]);
    const created = await env.call('POST', '/radarr/api/v3/rootfolder', { path: env.roots.base + '/extra' });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ path: env.roots.base + '/extra', accessible: false, unmappedFolders: [] });
    expect(created.json()).not.toHaveProperty('freeSpace');
    expect((await env.call('DELETE', `/radarr/api/v3/rootfolder/${created.json().id}`)).statusCode).toBe(200);
  });

  it('tag: GET/POST (existing label returns existing, lowercase)/PUT/DELETE', async () => {
    expect((await env.call('GET', '/sonarr/api/v3/tag')).json()).toEqual([]);
    // Seerr tagRequests: POST /tag {label:"<userId>-<name>"}
    const created = await env.call('POST', '/sonarr/api/v3/tag', { label: '1-Admin' });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toEqual({ id: 1, label: '1-admin' });
    const again = await env.call('POST', '/radarr/api/v3/tag', { label: '1-ADMIN' });
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual({ id: 1, label: '1-admin' });
    // Seerr migration 0007: PUT /tag/{id} {id,label}
    const put = await env.call('PUT', '/sonarr/api/v3/tag/1', { id: 1, label: '1 - Admin Renamed' });
    expect(put.statusCode).toBe(202);
    expect(put.json()).toEqual({ id: 1, label: '1 - admin renamed' });
    expect((await env.call('PUT', '/sonarr/api/v3/tag/99', { id: 99, label: 'x' })).statusCode).toBe(404);
    const bad = await env.call('POST', '/radarr/api/v3/tag', { label: 'no spaces allowed' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()[0]).toMatchObject({ propertyName: 'Label' });
    const del = await env.call('DELETE', '/sonarr/api/v3/tag/1');
    expect(del.statusCode).toBe(200);
    expect(del.body).toBe('');
    expect((await env.call('GET', '/sonarr/api/v3/tag/1')).statusCode).toBe(404);
  });

  it('health/diskspace/calendar are minimal and valid', async () => {
    expect((await env.call('GET', '/sonarr/api/v3/health')).json()).toEqual([]);
    expect((await env.call('GET', '/radarr/api/v3/calendar')).json()).toEqual([]);
    const d = (await env.call('GET', '/sonarr/api/v3/diskspace')).json();
    expect(d[0]).toMatchObject({ path: env.roots.tv, label: 'series', freeSpace: expect.any(Number), totalSpace: expect.any(Number) });
  });
});

describe('POST /command (§4.11, Seerr §7)', () => {
  it('RefreshMonitoredDownloads → jobs.refresh, 201 CommandResource, later completed', async () => {
    const res = await env.call('POST', '/sonarr/api/v3/command', { name: 'RefreshMonitoredDownloads' });
    expect(res.statusCode).toBe(201);
    const c = res.json();
    expect(c).toMatchObject({
      id: expect.any(Number),
      name: 'RefreshMonitoredDownloads',
      commandName: 'Refresh Monitored Downloads',
      priority: 'normal',
      status: 'queued',
      result: 'unknown',
      trigger: 'manual',
      sendUpdatesToClient: true,
      updateScheduledTask: true,
    });
    expect(c.queued).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(c.body).toMatchObject({ name: 'RefreshMonitoredDownloads', trigger: 'manual', isExclusive: false, suppressMessages: false });
    expect(c).not.toHaveProperty('ended');
    expect(env.jobs.of('refresh')).toHaveLength(1);

    await new Promise((r) => setImmediate(r));
    const got = (await env.call('GET', `/sonarr/api/v3/command/${c.id}`)).json();
    expect(got).toMatchObject({ status: 'completed', result: 'successful' });
    expect(got.ended).toMatch(/Z$/);
    expect((await env.call('GET', '/sonarr/api/v3/command')).json()).toHaveLength(1);
    expect((await env.call('GET', '/radarr/api/v3/command')).json()).toHaveLength(0);
    expect((await env.call('GET', `/radarr/api/v3/command/${c.id}`)).statusCode).toBe(404);
  });

  it('unknown names are accepted and complete; empty name → 400', async () => {
    const res = await env.call('POST', '/radarr/api/v3/command', { name: 'RssSync' });
    expect(res.statusCode).toBe(201);
    expect(env.jobs.calls).toEqual([]);
    const bad = await env.call('POST', '/radarr/api/v3/command', { name: '' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()[0]).toMatchObject({ propertyName: 'Name' });
  });
});

describe('GET /queue (§4.10, Seerr §7)', () => {
  const entry = (over: Partial<QueueEntry>): QueueEntry => ({
    jobId: 1,
    kind: 'movie',
    state: 'downloading',
    movieId: null,
    seriesId: null,
    episodeId: null,
    title: 'x',
    source: 'xtream',
    downloadId: 'xtream-1',
    sizeBytes: 1000,
    sizeLeftBytes: 400,
    timeleftSeconds: 300,
    etaAt: null,
    errorMessage: null,
    addedAt: '2026-11-30T11:00:00.000Z',
    ...over,
  });

  it('returns all records on page 1 without paging params and paginates when given', async () => {
    env.jobs.entries = Array.from({ length: 13 }, (_, i) => entry({ jobId: i + 1, movieId: 1, timeleftSeconds: 100 * (13 - i) }));
    env.jobs.entries.push(entry({ jobId: 99, state: 'not_found' })); // not queue-visible
    const all = (await env.call('GET', '/radarr/api/v3/queue?includeEpisode=true')).json();
    expect(all).toMatchObject({ page: 1, pageSize: 13, sortKey: 'timeleft', sortDirection: 'ascending', totalRecords: 13 });
    expect(all.records).toHaveLength(13);
    expect(all.records[0].id).toBe(13); // shortest timeleft first
    const p2 = (await env.call('GET', '/radarr/api/v3/queue?page=2&pageSize=5')).json();
    expect(p2).toMatchObject({ page: 2, pageSize: 5, totalRecords: 13 });
    expect(p2.records.map((r: { id: number }) => r.id)).toEqual([8, 7, 6, 5, 4]);
  });

  it('maps a Radarr record (status fields, timeleft TimeSpan, protocol unknown, downloadClient)', async () => {
    env.jobs.entries = [
      entry({ jobId: 7, movieId: 5, state: 'queued', source: 'aniworld', timeleftSeconds: 93784, etaAt: '2026-12-01T14:03:04.000Z' }),
      entry({ jobId: 8, movieId: 6, state: 'failed', errorMessage: 'boom', timeleftSeconds: null }),
      entry({ jobId: 9, movieId: 7, state: 'importing', timeleftSeconds: 0 }),
    ];
    const q = (await env.call('GET', '/radarr/api/v3/queue')).json();
    const [imp, queued, failed] = q.records; // sorted by timeleft (null last)
    expect(queued).toMatchObject({
      id: 7,
      movieId: 5,
      size: 1000,
      sizeleft: 400,
      timeleft: '1.02:03:04',
      estimatedCompletionTime: '2026-12-01T14:03:04Z',
      added: '2026-11-30T11:00:00Z',
      status: 'queued',
      trackedDownloadStatus: 'ok',
      trackedDownloadState: 'downloading',
      downloadId: 'xtream-1',
      protocol: 'unknown',
      downloadClient: 'AniSeerr (AniWorld)',
      statusMessages: [],
      customFormats: [],
      customFormatScore: 0,
    });
    expect(queued.quality.quality).toMatchObject({ source: 'webdl', modifier: 'none' });
    expect(queued).not.toHaveProperty('seriesId');
    expect(queued).not.toHaveProperty('episodeHasFile');
    expect(queued).not.toHaveProperty('movie');
    expect(imp).toMatchObject({ status: 'completed', trackedDownloadState: 'importing', timeleft: '00:00:00' });
    expect(failed).toMatchObject({ status: 'failed', trackedDownloadStatus: 'error', errorMessage: 'boom', statusMessages: [{ title: 'x', messages: ['boom'] }] });
    expect(failed).not.toHaveProperty('timeleft');
    expect(failed).not.toHaveProperty('estimatedCompletionTime');
    void NOW;
  });
});
