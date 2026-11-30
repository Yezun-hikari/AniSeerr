/**
 * Contract-test harness: the real app (`createApp` from src/app.ts) with a fake TMDB and a
 * Seerr-like HTTP client that sends exactly what Seerr's axios instances send.
 *
 * Seerr transport (seerr@f9be068):
 *  - base URL `${proto}://${host}:${port}${baseUrl}/api/v3` (server/api/servarr/base.ts:L82-L86)
 *  - axios default params `{ apikey }` → every request carries `?apikey=` (base.ts:L103-L112,
 *    server/api/externalapi.ts:L30-L44)
 *  - default headers `Content-Type: application/json`, `Accept: application/json`
 *    (externalapi.ts:L39-L43), `User-Agent: Seerr/<version>` (server/utils/userAgent.ts)
 *  - axios rejects every non-2xx with `Request failed with status code <n>` (axios behaviour; Seerr relies
 *    on the '404' substring in server/lib/availabilitySync.ts:L750, L814)
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createApp, type App } from '../../src/app.ts';
import { setLogSink } from '../../src/core/logger.ts';

export const ARR_KEY = '0123456789abcdef0123456789abcdef';
export const TMDB_KEY = 'contract-tmdb-key';

const FIXTURES = path.resolve(import.meta.dirname, 'fixtures/tmdb');

/** Parsed TMDB fixture (to derive overrides). */
export function tmdbFixture<T = Record<string, unknown>>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8')) as T;
}

/** Fake TMDB: pathname (without /3) → fixture file. Everything else → TMDB-style 404. */
const TMDB_ROUTES: Record<string, string> = {
  '/find/900001': 'find-tvdb-900001.json',
  '/tv/800001': 'tv-800001.json',
  '/tv/800001/season/0': 'season-800001-0.json',
  '/tv/800001/season/1': 'season-800001-1.json',
  '/tv/800001/season/2': 'season-800001-2.json',
  '/movie/700001': 'movie-700001.json',
  '/search/tv': 'search-tv.json',
  '/search/movie': 'search-movie.json',
};

export interface FakeTmdb {
  baseUrl: string;
  requests: string[];
  /** Serve `body` for a pathname (without /3) instead of the fixture; `null` removes the override. */
  override(pathname: string, body: unknown): void;
  close(): Promise<void>;
}

export async function startFakeTmdb(): Promise<FakeTmdb> {
  const requests: string[] = [];
  const overrides = new Map<string, string>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://tmdb.local');
    const p = url.pathname.replace(/^\/3/, '');
    requests.push(p);
    res.setHeader('Content-Type', 'application/json');
    if (url.searchParams.get('api_key') !== TMDB_KEY) {
      res.writeHead(401);
      res.end('{"status_code":7,"status_message":"Invalid API key"}');
      return;
    }
    if (p === '/find/900001' && url.searchParams.get('external_source') !== 'tvdb_id') {
      res.writeHead(400);
      res.end('{}');
      return;
    }
    const override = overrides.get(p);
    if (override !== undefined) {
      res.writeHead(200);
      res.end(override);
      return;
    }
    const file = TMDB_ROUTES[p];
    if (!file) {
      res.writeHead(404);
      res.end('{"status_code":34,"status_message":"The resource you requested could not be found."}');
      return;
    }
    res.writeHead(200);
    res.end(fs.readFileSync(path.join(FIXTURES, file)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/3`,
    requests,
    override(pathname, body) {
      if (body === null) overrides.delete(pathname);
      else overrides.set(pathname, JSON.stringify(body));
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export interface Harness {
  app: App;
  /** `http://127.0.0.1:<port>` of the AniSeerr server. */
  origin: string;
  dir: string;
  roots: { movies: string; tv: string; anime: string };
  tmdb: FakeTmdb;
  sonarr: SeerrAxios;
  radarr: SeerrAxios;
  close(): Promise<void>;
}

/** Starts fake TMDB + AniSeerr (createApp, no background timers, temp data dir) on a real TCP port. */
export async function startHarness(opts: { tmdbOverrides?: Record<string, unknown> } = {}): Promise<Harness> {
  setLogSink(() => undefined);
  const tmdb = await startFakeTmdb();
  for (const [p, body] of Object.entries(opts.tmdbOverrides ?? {})) tmdb.override(p, body);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aniseerr-contract-'));
  const roots = { movies: path.join(dir, 'media/movies'), tv: path.join(dir, 'media/tv'), anime: path.join(dir, 'media/anime') };
  for (const r of Object.values(roots)) fs.mkdirSync(r, { recursive: true });
  const app = await createApp({
    env: {
      port: 0,
      dataDir: dir,
      adminPassword: '',
      sessionSecret: 'contract-session-secret-0123456789abcdef',
      defaultRootFolders: [
        { path: roots.movies, kind: 'movie' },
        { path: roots.tv, kind: 'series' },
        { path: roots.anime, kind: 'anime' },
      ],
    },
    dbFile: path.join(dir, 'aniseerr.db'),
    processEnv: { ARR_API_KEY: ARR_KEY, TMDB_API_KEY: TMDB_KEY },
    tmdbBaseUrl: tmdb.baseUrl,
    startBackground: false,
  });
  await app.server.listen({ port: 0, host: '127.0.0.1' });
  const origin = `http://127.0.0.1:${(app.server.server.address() as AddressInfo).port}`;
  return {
    app,
    origin,
    dir,
    roots,
    tmdb,
    // Seerr settings: hostname=127.0.0.1, port=<port>, baseUrl='/sonarr' | '/radarr' → buildUrl(..., '/api/v3')
    sonarr: new SeerrAxios(`${origin}/sonarr/api/v3`, ARR_KEY),
    radarr: new SeerrAxios(`${origin}/radarr/api/v3`, ARR_KEY),
    async close() {
      await app.close();
      await tmdb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ------------------------------------------------------------------ Seerr-like axios

export interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface AxiosLikeResponse<T> {
  status: number;
  data: T;
  headers: Headers;
  rawBody: string;
}

/** Mirrors the axios error Seerr sees for non-2xx responses. */
export class AxiosLikeError extends Error {
  constructor(public readonly response: AxiosLikeResponse<unknown>) {
    super(`Request failed with status code ${response.status}`);
  }
}

/** Serializes params like axios' default buildURL (it keeps `:` unescaped, e.g. `term=tvdb:123`). */
function axiosEncode(v: string): string {
  return encodeURIComponent(v).replace(/%3A/gi, ':').replace(/%24/g, '$').replace(/%2C/gi, ',').replace(/%20/g, '+').replace(/%5B/gi, '[').replace(/%5D/gi, ']');
}

export class SeerrAxios {
  readonly log: RecordedRequest[] = [];

  constructor(
    readonly baseURL: string,
    private apikey: string,
    private readonly extraHeaders: Record<string, string> = {},
  ) {}

  /** A copy with another key / extra headers (auth tests). */
  with(opts: { apikey?: string; headers?: Record<string, string> }): SeerrAxios {
    return new SeerrAxios(this.baseURL, opts.apikey ?? this.apikey, { ...this.extraHeaders, ...(opts.headers ?? {}) });
  }

  url(p: string, params: Record<string, unknown> = {}): string {
    // axios merges instance params (apikey) with request params; instance params come first.
    const all: Record<string, unknown> = { apikey: this.apikey, ...params };
    const qs = Object.entries(all)
      .filter(([, v]) => v !== undefined && v !== null)
      .map(([k, v]) => `${axiosEncode(k)}=${axiosEncode(String(v))}`)
      .join('&');
    return `${this.baseURL}${p}${qs ? `?${qs}` : ''}`;
  }

  async request<T>(method: string, p: string, opts: { params?: Record<string, unknown>; data?: unknown; contentLength0?: boolean } = {}): Promise<AxiosLikeResponse<T>> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'Seerr/contract-test',
      ...this.extraHeaders,
    };
    const body = opts.data === undefined ? undefined : JSON.stringify(opts.data);
    if (body === undefined && opts.contentLength0) headers['Content-Length'] = '0';
    const url = this.url(p, opts.params);
    this.log.push({ method, url, headers, ...(body !== undefined ? { body } : {}) });
    const res = await fetch(url, { method, headers, ...(body !== undefined ? { body } : {}) });
    const rawBody = await res.text();
    let data: unknown = rawBody;
    if (rawBody) {
      try {
        data = JSON.parse(rawBody);
      } catch {
        data = rawBody;
      }
    }
    const response = { status: res.status, data: data as T, headers: res.headers, rawBody };
    if (res.status < 200 || res.status >= 300) throw new AxiosLikeError(response);
    return response;
  }

  get<T>(p: string, config: { params?: Record<string, unknown> } = {}) {
    return this.request<T>('GET', p, config);
  }
  post<T>(p: string, data: unknown) {
    return this.request<T>('POST', p, { data });
  }
  put<T>(p: string, data: unknown) {
    return this.request<T>('PUT', p, { data });
  }
  delete<T>(p: string, config: { params?: Record<string, unknown>; contentLength0?: boolean } = {}) {
    return this.request<T>('DELETE', p, config);
  }

  /** Like `request` but never throws (status assertions). */
  async raw(method: string, p: string, opts: { params?: Record<string, unknown>; data?: unknown; contentLength0?: boolean } = {}) {
    try {
      return await this.request<unknown>(method, p, opts);
    } catch (e) {
      if (e instanceof AxiosLikeError) return e.response;
      throw e;
    }
  }
}

/** Plain fetch without Seerr's defaults (auth variants). */
export async function rawFetch(url: string, init: RequestInit = {}): Promise<{ status: number; body: string; headers: Headers }> {
  const res = await fetch(url, init);
  return { status: res.status, body: await res.text(), headers: res.headers };
}
