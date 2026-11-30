/**
 * (a) Seerr's "Test" buttons for Sonarr/Radarr and (i) authentication variants.
 * Seerr: server/routes/settings/sonarr.ts:L39-L74, server/routes/settings/radarr.ts:L39-L75.
 * Real auth: Sonarr@bc54afb src/Sonarr.Http/Authentication/ApiKeyAuthenticationHandler.cs:L38-L77
 * (query `apikey` first, then `X-Api-Key`, then `Authorization: Bearer`; challenge → 401 with empty body).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ARR_KEY, rawFetch, startHarness, type Harness } from './harness.ts';
import { radarrSettingsTest, sonarrSettingsTest } from './seerr-port.ts';

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.close();
});

describe('(a) settings test (Seerr POST /api/v1/settings/{sonarr,radarr}/test)', () => {
  it('Sonarr: version is a v4 string, languageprofile is skipped, profiles/rootfolders/tags/urlBase usable', async () => {
    const res = await sonarrSettingsTest(h.sonarr);
    // Exact call order Seerr makes (sonarr.ts route L46-L56); /languageprofile only for major <= 3.
    expect(h.sonarr.log.map((r) => new URL(r.url).pathname)).toEqual([
      '/sonarr/api/v3/system/status',
      '/sonarr/api/v3/qualityProfile',
      '/sonarr/api/v3/rootfolder',
      '/sonarr/api/v3/tag',
    ]);
    expect(res.languageProfiles).toBeNull();
    expect(res.urlBase).toBe('/sonarr');
    expect(res.profiles.length).toBeGreaterThan(0);
    for (const p of res.profiles) {
      expect(typeof p.id).toBe('number');
      expect(typeof p.name).toBe('string');
    }
    // Sonarr root folders: series + anime folders (radarr gets movie + anime).
    expect(res.rootFolders.map((r) => r.path).sort()).toEqual([h.roots.anime, h.roots.tv].sort());
    for (const r of res.rootFolders) expect(r.id).toBeGreaterThan(0);
    expect(Array.isArray(res.tags)).toBe(true);
  });

  it('Sonarr: system/status.version parses to major 4 (Seerr hides the language profile select)', async () => {
    const { data } = await h.sonarr.get<{ version: string }>('/system/status');
    expect(typeof data.version).toBe('string');
    expect(Number(data.version.split('.')[0])).toBe(4);
  });

  it('Radarr: urlBase from system/status, profiles, movie + anime root folders, tags', async () => {
    const res = await radarrSettingsTest(h.radarr, '');
    expect(res.urlBase).toBe('/radarr');
    expect(res.profiles.map((p) => p.id)).toContain(1);
    expect(res.rootFolders.map((r) => r.path).sort()).toEqual([h.roots.anime, h.roots.movies].sort());
  });

  it('service details (routes/service.ts:L58-L79) read freeSpace/totalSpace from /rootfolder', async () => {
    const { data } = await h.radarr.get<{ id: number; path: string; freeSpace?: number; totalSpace?: number }[]>('/rootfolder');
    for (const f of data) {
      expect(typeof f.freeSpace).toBe('number');
      // Real Sonarr/Radarr RootFolderResource has no totalSpace either
      // (Sonarr@bc54afb src/Sonarr.Api.V3/RootFolders/RootFolderResource.cs:L9-L16) → undefined in Seerr too.
      expect(f.totalSpace).toBeUndefined();
    }
  });

  it('paths are matched case-insensitively (Seerr calls /qualityProfile, the route is QualityProfile)', async () => {
    for (const p of ['/qualityProfile', '/qualityprofile', '/QualityProfile', '/rootFolder', '/System/Status']) {
      expect((await h.sonarr.raw('GET', p)).status, p).toBe(200);
      expect((await h.radarr.raw('GET', p)).status, p).toBe(200);
    }
  });

  it('Seerr baseUrl must be exactly "/sonarr" / "/radarr": empty or with trailing slash → 404 → "Failed to connect"', async () => {
    // buildUrl does not normalise baseUrl (base.ts:L82-L86): "/sonarr/" produces "/sonarr//api/v3",
    // an empty baseUrl produces "/api/v3". Neither is served (setup documentation item, see review §4).
    expect((await rawFetch(`${h.origin}/sonarr//api/v3/system/status?apikey=${ARR_KEY}`)).status).toBe(404);
    expect((await rawFetch(`${h.origin}/api/v3/system/status?apikey=${ARR_KEY}`)).status).toBe(404);
    // A trailing slash after the resource is fine (ignoreTrailingSlash).
    expect((await rawFetch(`${h.origin}/sonarr/api/v3/system/status/?apikey=${ARR_KEY}`)).status).toBe(200);
  });
});

describe('(i) authentication', () => {
  const url = (app: 'sonarr' | 'radarr', p: string, qs = '') => `${h.origin}/${app}/api/v3${p}${qs}`;

  it('query apikey (what Seerr sends) → 200', async () => {
    for (const app of ['sonarr', 'radarr'] as const) {
      const r = await rawFetch(url(app, '/system/status', `?apikey=${ARR_KEY}`), { headers: { 'Content-Type': 'application/json' } });
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toMatch(/^application\/json/);
    }
  });

  it('X-Api-Key header → 200', async () => {
    const r = await rawFetch(url('sonarr', '/tag'), { headers: { 'X-Api-Key': ARR_KEY } });
    expect(r.status).toBe(200);
  });

  it('Authorization: Bearer → 200', async () => {
    const r = await rawFetch(url('radarr', '/tag'), { headers: { Authorization: `Bearer ${ARR_KEY}` } });
    expect(r.status).toBe(200);
  });

  it('query parameter name is case-insensitive (ASP.NET Request.Query) → 200', async () => {
    const r = await rawFetch(url('sonarr', '/tag', `?ApiKey=${ARR_KEY}`));
    expect(r.status).toBe(200);
  });

  it('wrong key → 401 with empty body (Sonarr HandleChallengeAsync)', async () => {
    for (const app of ['sonarr', 'radarr'] as const) {
      const r = await rawFetch(url(app, '/system/status', '?apikey=wrong'));
      expect(r.status).toBe(401);
      expect(r.body).toBe('');
    }
    const viaSeerr = await h.sonarr.with({ apikey: 'wrong' }).raw('GET', '/qualityProfile');
    expect(viaSeerr.status).toBe(401);
  });

  it('missing key → 401; empty query key wins over a valid header (Sonarr reads the query first)', async () => {
    expect((await rawFetch(url('sonarr', '/series'))).status).toBe(401);
    expect((await rawFetch(url('sonarr', '/series', '?apikey='), { headers: { 'X-Api-Key': ARR_KEY } })).status).toBe(401);
    expect((await rawFetch(url('radarr', '/movie', '?apikey=wrong'), { headers: { 'X-Api-Key': ARR_KEY } })).status).toBe(401);
  });

  it('every Seerr endpoint requires the key (POST /series without key → 401, nothing created)', async () => {
    const r = await rawFetch(url('sonarr', '/series'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tvdbId: 900001, qualityProfileId: 1, rootFolderPath: h.roots.anime }),
    });
    expect(r.status).toBe(401);
    expect(h.app.library.series.getByTvdb(900001)).toBeNull();
  });
});
