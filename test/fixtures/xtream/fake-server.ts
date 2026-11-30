/**
 * Fake Xtream panel for tests: `player_api.php` from the JSON fixtures in this directory
 * plus `/movie/<u>/<p>/<id>.<ext>` and `/series/<u>/<p>/<id>.<ext>` stream endpoints
 * with configurable Range support, HTML error pages, throttling and connection drops.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));

export function fixture(name: string): unknown {
  return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
}

export const USER = 'aniuser';
export const PASS = 'Sup3rS3cret';

export interface FakeFile {
  data: Buffer;
  /** Honour Range requests (206). Default true. */
  range?: boolean;
  /** Content-Type header. Default video/x-matroska. */
  contentType?: string;
  /** Send Content-Length. Default true. */
  contentLength?: boolean;
  /** Bytes per chunk and delay between chunks (ms) to make transfers slow. */
  chunkSize?: number;
  chunkDelayMs?: number;
  /** Drop the connection after this many body bytes for the next N full/partial requests. */
  dropAfterBytes?: number;
  dropTimes?: number;
  /** Redirect stream requests through /cdn/<id> first. */
  redirect?: boolean;
}

export interface StreamRequestLog {
  path: string;
  range: string | null;
  userAgent: string | null;
}

export interface FakeXtream {
  url: string;
  /** action (or 'auth') → JSON body or a function returning [status, body]. */
  api: Map<string, unknown>;
  /** `movie:<id>` / `series:<id>` → file. */
  files: Map<string, FakeFile>;
  apiCalls: string[];
  streamRequests: StreamRequestLog[];
  /** Currently open (non-probe) stream responses, for concurrency assertions. Clear between tests. */
  open: Set<http.ServerResponse>;
  maxOpen: number;
  close(): Promise<void>;
}

export async function startFakeXtream(): Promise<FakeXtream> {
  const api = new Map<string, unknown>([
    ['auth', fixture('auth.json')],
    ['get_vod_categories', fixture('get_vod_categories.json')],
    ['get_series_categories', fixture('get_series_categories.json')],
    ['get_vod_streams', fixture('get_vod_streams.json')],
    ['get_series', fixture('get_series.json')],
    ['get_vod_info:107', fixture('get_vod_info-107.json')],
    ['get_vod_info:104', fixture('get_vod_info-104.json')],
    ['get_series_info:201', fixture('get_series_info-201.json')],
    ['get_series_info:202', fixture('get_series_info-202.json')],
    ['get_series_info:203', fixture('get_series_info-203.json')],
    ['get_series_info:204', fixture('get_series_info-204.json')],
  ]);
  const files = new Map<string, FakeFile>();
  const state: FakeXtream = {
    url: '',
    api,
    files,
    apiCalls: [],
    streamRequests: [],
    open: new Set(),
    maxOpen: 0,
    close: async () => {},
  };

  const serveFile = (req: http.IncomingMessage, res: http.ServerResponse, key: string) => {
    const f = files.get(key);
    if (!f) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      return;
    }
    const total = f.data.length;
    let start = 0;
    let end = total - 1;
    let status = 200;
    const headers: Record<string, string | number> = { 'content-type': f.contentType ?? 'video/x-matroska' };
    const range = req.headers.range;
    if (range && f.range !== false) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      if (m) {
        start = Number(m[1]);
        end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        if (start >= total) {
          res.writeHead(416, { 'content-range': `bytes */${total}` }).end();
          return;
        }
        status = 206;
        headers['content-range'] = `bytes ${start}-${end}/${total}`;
        headers['accept-ranges'] = 'bytes';
      }
    }
    const body = f.data.subarray(start, end + 1);
    if (f.contentLength !== false) headers['content-length'] = body.length;
    res.writeHead(status, headers);
    const isProbe = status === 206 && end - start < 2;
    let limit = body.length;
    if (!isProbe && f.dropAfterBytes !== undefined && (f.dropTimes ?? 0) > 0) {
      f.dropTimes = (f.dropTimes ?? 0) - 1;
      limit = Math.min(limit, f.dropAfterBytes);
    }
    if (!isProbe) {
      state.open.add(res);
      state.maxOpen = Math.max(state.maxOpen, state.open.size);
    }
    const finish = () => {
      state.open.delete(res);
    };
    res.on('close', finish);
    const chunk = f.chunkSize ?? 64 * 1024;
    let pos = 0;
    const pump = () => {
      if (res.destroyed) return finish();
      const next = Math.min(limit, pos + chunk);
      const piece = body.subarray(pos, next);
      pos = next;
      if (pos >= limit) {
        // Finish in the same tick as the last bytes so the client never sees "complete" before we do.
        finish();
        if (limit < body.length) {
          res.write(piece);
          res.destroy();
        } else {
          res.end(piece);
        }
        return;
      }
      res.write(piece);
      if (f.chunkDelayMs) setTimeout(pump, f.chunkDelayMs);
      else setImmediate(pump);
    };
    pump();
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/player_api.php') {
      if (u.searchParams.get('username') !== USER || u.searchParams.get('password') !== PASS) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(fixture('auth-rejected.json')));
        return;
      }
      const action = u.searchParams.get('action') ?? 'auth';
      const id = u.searchParams.get('vod_id') ?? u.searchParams.get('series_id');
      const key = id ? `${action}:${id}` : action;
      state.apiCalls.push(key);
      const value = api.has(key) ? api.get(key) : api.get(action);
      if (value === undefined) {
        res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
        return;
      }
      if (typeof value === 'function') {
        const [status, body] = (value as () => [number, string])();
        res.writeHead(status, { 'content-type': body.startsWith('<') ? 'text/html' : 'application/json' }).end(body);
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
      return;
    }
    const cdn = /^\/cdn\/(movie|series)\/([^/]+)$/.exec(u.pathname);
    if (cdn) {
      state.streamRequests.push({ path: u.pathname, range: req.headers.range ?? null, userAgent: req.headers['user-agent'] ?? null });
      serveFile(req, res, `${cdn[1]}:${cdn[2]}`);
      return;
    }
    const m = /^\/(movie|series)\/([^/]+)\/([^/]+)\/([^/.]+)\.(\w+)$/.exec(u.pathname);
    if (m) {
      const [, kind, user, pass, id] = m;
      state.streamRequests.push({ path: u.pathname, range: req.headers.range ?? null, userAgent: req.headers['user-agent'] ?? null });
      if (decodeURIComponent(user!) !== USER || decodeURIComponent(pass!) !== PASS) {
        res.writeHead(401).end();
        return;
      }
      const key = `${kind}:${id}`;
      if (files.get(key)?.redirect) {
        res.writeHead(302, { location: `/cdn/${kind}/${id}` }).end();
        return;
      }
      serveFile(req, res, key);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}`;
  state.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}
