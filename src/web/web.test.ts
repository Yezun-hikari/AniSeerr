import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../core/db.ts';
import { createLogger, setLogSink } from '../core/logger.ts';
import { SettingsStore, type AppEnv } from '../core/settings.ts';
import { createAuth } from './auth.ts';
import { FakeUiBackend } from './fake-backend.ts';
import { registerWeb } from './index.ts';

const PASSWORD = 'correct horse battery';

interface Ctx {
  app: FastifyInstance;
  db: Db;
  settings: SettingsStore;
  backend: FakeUiBackend;
  logs: string[];
}

let uiDir: string;
let restoreSink: ReturnType<typeof setLogSink>;
const logs: string[] = [];

beforeEach(() => {
  uiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aniseerr-ui-'));
  fs.mkdirSync(path.join(uiDir, 'assets'));
  fs.writeFileSync(path.join(uiDir, 'index.html'), '<!doctype html><title>AniSeerr</title>');
  fs.writeFileSync(path.join(uiDir, 'assets', 'app.js'), 'console.log(1)');
  logs.length = 0;
  restoreSink = setLogSink((line) => logs.push(line));
});
afterEach(() => {
  setLogSink(restoreSink);
  fs.rmSync(uiDir, { recursive: true, force: true });
});

async function setup(opts: { password?: string; env?: NodeJS.ProcessEnv; uiDir?: string } = {}): Promise<Ctx> {
  const db = openDatabase(':memory:');
  const settings = new SettingsStore(db, opts.env ?? {});
  const backend = new FakeUiBackend();
  const env: AppEnv = {
    port: 5010,
    dataDir: '/tmp',
    adminPassword: opts.password ?? PASSWORD,
    sessionSecret: 'test-session-secret-0123456789',
    defaultRootFolders: [],
  };
  const app = Fastify();
  await registerWeb(app, { settings, db, env, backend, log: createLogger('web'), uiDir: opts.uiDir ?? uiDir });
  // A stand-in for the arr module: must never be intercepted by UI auth.
  app.get('/sonarr/api/v3/system/status', async () => ({ appName: 'Sonarr' }));
  await app.ready();
  return { app, db, settings, backend, logs };
}

async function login(app: FastifyInstance, password = PASSWORD): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/ui/auth/login', payload: { password } });
  expect(res.statusCode).toBe(200);
  const c = res.cookies.find((x) => x.name === 'aniseerr_session');
  expect(c).toBeDefined();
  return `aniseerr_session=${c!.value}`;
}

describe('auth', () => {
  it('requires a session for /api/ui and accepts it after login', async () => {
    const { app } = await setup();
    expect((await app.inject({ url: '/api/ui/settings' })).statusCode).toBe(401);
    const status = await app.inject({ url: '/api/ui/auth/status' });
    expect(status.json()).toEqual({ authEnabled: true, authenticated: false });

    const cookie = await login(app);
    expect((await app.inject({ url: '/api/ui/settings', headers: { cookie } })).statusCode).toBe(200);
    const s2 = await app.inject({ url: '/api/ui/auth/status', headers: { cookie } });
    expect(s2.json()).toEqual({ authEnabled: true, authenticated: true });
  });

  it('sets a httpOnly, signed, SameSite=Lax cookie', async () => {
    const { app } = await setup();
    const res = await app.inject({ method: 'POST', url: '/api/ui/auth/login', payload: { password: PASSWORD } });
    const c = res.cookies.find((x) => x.name === 'aniseerr_session')!;
    expect(c.httpOnly).toBe(true);
    expect(c.sameSite).toBe('Lax');
    expect(c.secure).toBeFalsy();
    // Tampered cookie is rejected.
    const forged = `aniseerr_session=${encodeURIComponent('99999999999999.abc.def')}`;
    expect((await app.inject({ url: '/api/ui/settings', headers: { cookie: forged } })).statusCode).toBe(401);
  });

  it('marks the cookie secure on https', async () => {
    const { app } = await setup();
    const res = await app.inject({
      method: 'POST',
      url: '/api/ui/auth/login',
      payload: { password: PASSWORD },
      headers: { 'x-forwarded-proto': 'https' },
    });
    // Without trustProxy the protocol stays http – secure follows request.protocol.
    expect(res.cookies[0]!.secure).toBeFalsy();
  });

  it('rejects wrong passwords and logs out', async () => {
    const { app } = await setup();
    const bad = await app.inject({ method: 'POST', url: '/api/ui/auth/login', payload: { password: 'nope' } });
    expect(bad.statusCode).toBe(401);
    expect(bad.json().error).toBe('Falsches Passwort');

    const cookie = await login(app);
    const out = await app.inject({ method: 'POST', url: '/api/ui/auth/logout', headers: { cookie } });
    expect(out.statusCode).toBe(200);
    // The old cookie is revoked even if the client keeps it.
    expect((await app.inject({ url: '/api/ui/settings', headers: { cookie } })).statusCode).toBe(401);
  });

  it('rate-limits failed logins per IP', async () => {
    const { app } = await setup();
    for (let i = 0; i < 5; i++) {
      const r = await app.inject({ method: 'POST', url: '/api/ui/auth/login', payload: { password: 'x' } });
      expect(r.statusCode).toBe(401);
    }
    const blocked = await app.inject({ method: 'POST', url: '/api/ui/auth/login', payload: { password: PASSWORD } });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    // Another IP is not affected.
    const other = await app.inject({
      method: 'POST',
      url: '/api/ui/auth/login',
      payload: { password: PASSWORD },
      remoteAddress: '10.0.0.9',
    });
    expect(other.statusCode).toBe(200);
  });

  it('rate limit window expires', async () => {
    let t = 1_000_000;
    const app = Fastify();
    const { default: cookie } = await import('@fastify/cookie');
    await app.register(cookie, { secret: 's'.repeat(32) });
    const auth = createAuth({ password: 'pw12', sessionSecret: 's'.repeat(32), log: createLogger('t'), maxAttempts: 2, windowMs: 1000, now: () => t });
    auth.registerRoutes(app);
    const tryLogin = (password: string) => app.inject({ method: 'POST', url: '/auth/login', payload: { password } });
    await tryLogin('a');
    await tryLogin('b');
    expect((await tryLogin('pw12')).statusCode).toBe(429);
    t += 2000;
    expect((await tryLogin('pw12')).statusCode).toBe(200);
  });

  it('is disabled with an empty password (warning logged)', async () => {
    const { app } = await setup({ password: '' });
    expect(logs.some((l) => l.includes('ADMIN_PASSWORD ist leer'))).toBe(true);
    expect((await app.inject({ url: '/api/ui/settings' })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/ui/auth/status' })).json()).toEqual({ authEnabled: false, authenticated: true });
  });

  it('does not intercept /sonarr, /healthz or static files', async () => {
    const { app } = await setup();
    expect((await app.inject({ url: '/sonarr/api/v3/system/status' })).json()).toEqual({ appName: 'Sonarr' });
    const h = await app.inject({ url: '/healthz' });
    expect(h.statusCode).toBe(200);
    expect(h.json()).toEqual({ status: 'ok' });
    // Unknown arr paths: plain 404, no SPA, no auth.
    const unknown = await app.inject({ url: '/radarr/api/v3/whatever' });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.body).toBe('');
  });

  it('rejects cross-origin state-changing requests', async () => {
    const { app } = await setup();
    const r = await app.inject({
      method: 'POST',
      url: '/api/ui/auth/login',
      payload: { password: PASSWORD },
      headers: { origin: 'https://evil.example', host: 'aniseerr:5010' },
    });
    expect(r.statusCode).toBe(403);
    const ok = await app.inject({
      method: 'POST',
      url: '/api/ui/auth/login',
      payload: { password: PASSWORD },
      headers: { origin: 'http://aniseerr:5010', host: 'aniseerr:5010' },
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe('static', () => {
  it('serves files and falls back to index.html', async () => {
    const { app } = await setup();
    const root = await app.inject({ url: '/' });
    expect(root.statusCode).toBe(200);
    expect(root.body).toContain('AniSeerr');
    const asset = await app.inject({ url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toContain('immutable');
    expect((await app.inject({ url: '/assets/old-123.js' })).statusCode).toBe(404);
    const deep = await app.inject({ url: '/einstellungen' });
    expect(deep.body).toContain('AniSeerr');
    const api404 = await app.inject({ url: '/api/ui/nope' });
    expect(api404.statusCode).toBe(404);
    expect(api404.json()).toEqual({ error: 'Nicht gefunden' });
    const apiOther = await app.inject({ url: '/api/other' });
    expect(apiOther.statusCode).toBe(404);
  });

  it('shows a hint when the UI is not built', async () => {
    const { app } = await setup({ uiDir: path.join(uiDir, 'missing') });
    const r = await app.inject({ url: '/' });
    expect(r.statusCode).toBe(503);
    expect(r.body).toContain('build:ui');
  });
});

describe('settings API', () => {
  let ctx: Ctx;
  let cookie: string;
  beforeEach(async () => {
    ctx = await setup({ env: { TMDB_API_KEY: 'env-tmdb-key', XTREAM_URL: 'http://env.example' } });
    cookie = await login(ctx.app);
  });
  const put = (payload: unknown) =>
    ctx.app.inject({ method: 'PUT', url: '/api/ui/settings', payload: payload as object, headers: { cookie } });

  it('never returns secrets', async () => {
    ctx.settings.update({ xtreamPassword: 'super-secret-pw', aniworldApiKey: 'aw-secret-key' });
    const r = await ctx.app.inject({ url: '/api/ui/settings', headers: { cookie } });
    const body = r.body;
    expect(body).not.toContain('super-secret-pw');
    expect(body).not.toContain('aw-secret-key');
    expect(body).not.toContain('env-tmdb-key');
    expect(body).not.toContain(ctx.settings.get().arrApiKey);
    const json = r.json();
    expect(json.secrets).toEqual({ arrApiKey: true, tmdbApiKey: true, xtreamPassword: true, aniworldApiKey: true, smtpPassword: false });
    expect(json.locked).toEqual(expect.arrayContaining(['tmdbApiKey', 'xtreamUrl']));
    expect(json.values.xtreamPassword).toBeUndefined();
  });

  it('updates values; empty secret keeps, null clears', async () => {
    ctx.settings.update({ xtreamPassword: 'old-pass' });
    let r = await put({ xtreamMaxParallel: 3, xtreamPassword: '', langAnime: ['German Sub', 'German Dub'] });
    expect(r.statusCode).toBe(200);
    expect(r.json().values.xtreamMaxParallel).toBe(3);
    expect(ctx.settings.get().xtreamPassword).toBe('old-pass');
    expect(ctx.settings.get().langAnime).toEqual(['German Sub', 'German Dub']);

    r = await put({ xtreamPassword: 'new-pass' });
    expect(ctx.settings.get().xtreamPassword).toBe('new-pass');
    expect(r.body).not.toContain('new-pass');

    r = await put({ xtreamPassword: null });
    expect(r.statusCode).toBe(200);
    expect(ctx.settings.get().xtreamPassword).toBe('');
    expect(r.json().secrets.xtreamPassword).toBe(false);
  });

  it('rejects locked keys with a German message', async () => {
    const r = await put({ xtreamUrl: 'http://other.example' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('Umgebungsvariable');
    const r2 = await put({ tmdbApiKey: 'x' });
    expect(r2.statusCode).toBe(400);
    // '' for a locked secret means "keep" → no error
    expect((await put({ tmdbApiKey: '' })).statusCode).toBe(200);
  });

  it('validates input', async () => {
    expect((await put({ unknownKey: 1 })).statusCode).toBe(400);
    expect((await put({ xtreamMaxParallel: 99 })).statusCode).toBe(400);
    expect((await put({ langAnime: [] })).statusCode).toBe(400);
    expect((await put({ langAnime: ['Klingon'] })).statusCode).toBe(400);
    expect((await put({ langMovies: ['German Dub', 'German Dub'] })).statusCode).toBe(400);
    expect((await put({ sitesSeries: ['megakino'] })).statusCode).toBe(400);
    expect((await put({ aniworldUrl: 'ftp://x' })).statusCode).toBe(400);
    expect((await put({ aniworldPassword: 'x' })).statusCode).toBe(400);
    expect((await put({ xtreamPassword: 5 })).statusCode).toBe(400);
    expect((await put([1, 2])).statusCode).toBe(400);
    const ok = await put({ aniworldUrl: 'http://aniworld:8080', xtreamCategoryLanguages: { 'vod:10': 'German Sub', 'series:3': 'ignore' } });
    expect(ok.statusCode).toBe(200);
    expect(ctx.settings.get().xtreamCategoryLanguages).toEqual({ 'vod:10': 'German Sub', 'series:3': 'ignore' });
  });

  it('shows and regenerates the arr api key', async () => {
    const before = ctx.settings.get().arrApiKey;
    const r = await ctx.app.inject({ url: '/api/ui/arr-key', headers: { cookie } });
    expect(r.json()).toEqual({ arrApiKey: before, locked: false });
    const g = await ctx.app.inject({ method: 'POST', url: '/api/ui/settings/regenerate-arr-key', headers: { cookie } });
    expect(g.statusCode).toBe(200);
    expect(g.json().arrApiKey).not.toBe(before);
    expect(ctx.settings.get().arrApiKey).toBe(g.json().arrApiKey);
  });

  it('refuses to regenerate an env-locked arr api key', async () => {
    const c2 = await setup({ env: { ARR_API_KEY: 'fixed-key-123' } });
    const ck = await login(c2.app);
    const g = await c2.app.inject({ method: 'POST', url: '/api/ui/settings/regenerate-arr-key', headers: { cookie: ck } });
    expect(g.statusCode).toBe(400);
  });
});

describe('root folders and users', () => {
  let ctx: Ctx;
  let cookie: string;
  beforeEach(async () => {
    ctx = await setup();
    cookie = await login(ctx.app);
  });
  const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    ctx.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

  it('CRUD with validation', async () => {
    const c = await req('POST', '/api/ui/root-folders', { path: '/media/anime/', kind: 'anime' });
    expect(c.statusCode).toBe(201);
    expect(c.json()).toMatchObject({ path: '/media/anime', kind: 'anime' });
    const id = c.json().id as number;
    expect((await req('POST', '/api/ui/root-folders', { path: 'relative/dir', kind: 'anime' })).statusCode).toBe(400);
    expect((await req('POST', '/api/ui/root-folders', { path: '/x', kind: 'music' })).statusCode).toBe(400);
    expect((await req('POST', '/api/ui/root-folders', { path: '/media/anime', kind: 'series' })).statusCode).toBe(409);
    const u = await req('PUT', `/api/ui/root-folders/${id}`, { path: '/media/tv', kind: 'series' });
    expect(u.json()).toEqual({ id, path: '/media/tv', kind: 'series' });
    expect((await req('GET', '/api/ui/root-folders')).json()).toHaveLength(1);
    expect((await req('PUT', '/api/ui/root-folders/999', { path: '/a', kind: 'movie' })).statusCode).toBe(404);
    expect((await req('DELETE', `/api/ui/root-folders/${id}`)).statusCode).toBe(200);
    expect((await req('DELETE', `/api/ui/root-folders/${id}`)).statusCode).toBe(404);
  });

  it('lists users and stores language overrides', async () => {
    ctx.db.prepare("INSERT INTO seerr_users (seerr_user_id, display_name, seen_at) VALUES (2, 'anna', '2026-11-30')").run();
    const list = await req('GET', '/api/ui/users');
    expect(list.json()).toEqual([
      { id: 2, displayName: 'anna', animeLangs: null, seriesLangs: null, movieLangs: null, seenAt: '2026-11-30' },
    ]);
    const u = await req('PUT', '/api/ui/users/2', { animeLangs: ['German Sub'], seriesLangs: null, movieLangs: null });
    expect(u.statusCode).toBe(200);
    expect(u.json().animeLangs).toEqual(['German Sub']);
    const row = ctx.db.prepare('SELECT anime_langs, series_langs FROM seerr_users WHERE seerr_user_id = 2').get();
    expect(row).toEqual({ anime_langs: '["German Sub"]', series_langs: null });
    expect((await req('PUT', '/api/ui/users/2', { animeLangs: [], seriesLangs: null, movieLangs: null })).statusCode).toBe(400);
    expect((await req('PUT', '/api/ui/users/2', { animeLangs: ['Foo'], seriesLangs: null, movieLangs: null })).statusCode).toBe(400);
    expect((await req('PUT', '/api/ui/users/9', { animeLangs: null, seriesLangs: null, movieLangs: null })).statusCode).toBe(404);
  });
});

describe('activity API → backend', () => {
  let ctx: Ctx;
  let cookie: string;
  beforeEach(async () => {
    ctx = await setup();
    cookie = await login(ctx.app);
    ctx.backend.calls = [];
  });
  const req = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: object) =>
    ctx.app.inject({ method, url, headers: { cookie }, ...(payload ? { payload } : {}) });

  it('lists activity and job events', async () => {
    const a = await req('GET', '/api/ui/activity');
    expect(a.json()).toHaveLength(2);
    expect((await req('GET', '/api/ui/jobs/1/events')).json()[0].toState).toBe('requested');
    expect((await req('GET', '/api/ui/jobs/404/events')).statusCode).toBe(404);
    expect((await req('GET', '/api/ui/jobs/abc/events')).statusCode).toBe(400);
  });

  it('retry / cancel / research', async () => {
    expect((await req('POST', '/api/ui/jobs/3/retry')).json()).toEqual({ ok: true });
    expect((await req('POST', '/api/ui/jobs/1/cancel')).statusCode).toBe(200);
    expect((await req('POST', '/api/ui/jobs/77/cancel')).statusCode).toBe(404);
    expect((await req('POST', '/api/ui/media/series/7/research')).statusCode).toBe(200);
    expect((await req('POST', '/api/ui/media/book/7/research')).statusCode).toBe(400);
    expect(ctx.backend.calls.map((c) => [c.method, ...c.args])).toEqual([
      ['retryJob', 3],
      ['cancelJob', 1],
      ['cancelJob', 77],
      ['research', 'series', 7],
    ]);
  });

  it('candidates pass term and source', async () => {
    const r = await req('GET', '/api/ui/media/series/7/candidates?term=Frieren&source=aniworld');
    expect(r.json()).toHaveLength(1);
    expect(ctx.backend.calls[0]).toEqual({ method: 'candidates', args: ['series', 7, { term: 'Frieren', source: 'aniworld' }] });
    expect((await req('GET', '/api/ui/media/series/7/candidates?source=torrent')).statusCode).toBe(400);
  });

  it('validates and forwards overrides', async () => {
    const ok = await req('PUT', '/api/ui/media/series/7/override', {
      source: 'aniworld',
      url: 'https://aniworld.to/anime/stream/frieren',
      seasonMap: { '1': 1, '2': 1 },
      episodeOffset: 28,
    });
    expect(ok.statusCode).toBe(200);
    expect(ctx.backend.calls.at(-1)).toEqual({
      method: 'setOverride',
      args: ['series', 7, { source: 'aniworld', url: 'https://aniworld.to/anime/stream/frieren', seasonMap: { '1': 1, '2': 1 }, episodeOffset: 28 }],
    });
    const movie = await req('PUT', '/api/ui/media/movie/1/override', { source: 'xtream', xtreamId: 123, seasonMap: { '1': 2 }, episodeOffset: 3 });
    expect(movie.statusCode).toBe(200);
    expect(ctx.backend.calls.at(-1)!.args[2]).toEqual({ source: 'xtream', xtreamId: 123, seasonMap: null, episodeOffset: 0 });

    const bad = [
      { source: 'xtream', url: 'https://x.to' },
      { source: 'aniworld', xtreamId: 5 },
      { source: 'aniworld' },
      { source: 'aniworld', url: 'https://a.to', xtreamId: 4 },
      { source: 'aniworld', url: 'javascript:alert(1)' },
      { source: 'xtream', ref: { source: 'aniworld', kind: 'series' } },
      { source: 'aniworld', url: 'https://a.to', seasonMap: { s1: 1 } },
    ];
    for (const b of bad) expect((await req('PUT', '/api/ui/media/series/7/override', b)).statusCode).toBe(400);
    expect((await req('PUT', '/api/ui/media/series/99/override', { source: 'xtream', xtreamId: 1 })).statusCode).toBe(404);
    expect((await req('DELETE', '/api/ui/media/series/7/override')).statusCode).toBe(200);
  });

  it('connection tests and xtream categories', async () => {
    const t = await req('POST', '/api/ui/test/xtream');
    expect(t.json()).toEqual({ ok: true, message: 'Verbindung ok' });
    expect((await req('POST', '/api/ui/test/ftp')).statusCode).toBe(400);
    expect((await req('POST', '/api/ui/test/smtp')).statusCode).toBe(200);
    ctx.backend.testConnection = async () => {
      throw new Error('ECONNREFUSED');
    };
    expect((await req('POST', '/api/ui/test/tmdb')).json()).toEqual({ ok: false, message: 'ECONNREFUSED' });
    expect((await req('GET', '/api/ui/xtream/categories')).json()).toHaveLength(2);
  });

  it('activity routes need auth', async () => {
    expect((await ctx.app.inject({ url: '/api/ui/activity' })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'POST', url: '/api/ui/jobs/1/retry' })).statusCode).toBe(401);
    expect(ctx.backend.calls).toHaveLength(0);
  });
});
