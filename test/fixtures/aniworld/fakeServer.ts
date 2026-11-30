/**
 * Fake AniWorld-Downloader for tests. Response shapes follow docs/research/aniworld-downloader.md
 * (§1.4 auth errors, §3.1–3.10 endpoints). Unknown routes answer with an HTML 404 like Flask.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeSeries {
  title: string;
  release_year: string;
  description?: string;
  genres?: string[];
}
export interface FakeSeason {
  url: string;
  season_number: number;
  episode_count: number | null;
  are_movies: boolean;
}
export interface FakeEpisode {
  url: string;
  episode_number: number;
  title_de?: string;
  title_en?: string;
  available_languages?: string[];
}
export interface FakeQueueRow {
  id: number;
  title: string;
  series_url: string;
  /** JSON-encoded string, as the downloader sends it. */
  episodes: string;
  total_episodes: number;
  language: string;
  provider: string;
  username: null;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  position: number;
  current_episode: number;
  current_url: string | null;
  /** JSON-encoded string of [{url, error, captcha_url?}]. */
  errors: string;
  custom_path_id: number | null;
  source: string;
  captcha_url: null;
  cancel_requested: number;
  force_cancelled: number;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  duration_seconds: number | null;
}

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

export class FakeAniworld {
  /** If set, requests must carry it in X-API-Key (or Bearer). */
  apiKey: string | null = null;
  scope: 'read' | 'write' | 'admin' = 'write';
  version = '5.7.0';
  /** key `${site}|${keyword lowercased}` */
  search = new Map<string, { title: string; url: string }[]>();
  series = new Map<string, FakeSeries>();
  seasons = new Map<string, FakeSeason[]>();
  episodes = new Map<string, FakeEpisode[]>();
  queue: FakeQueueRow[] = [];
  customPaths: { id: number; name: string; path: string; default_sites: string; created_at: string }[] = [];
  ffmpeg = { percent: 0, time: '', speed: '', bandwidth: '', active: false };
  requests: RecordedRequest[] = [];
  /** Optional per-path forced error: path → [status, message]. */
  failures = new Map<string, [number, string]>();
  private nextId = 1;
  private server: http.Server | null = null;
  url = '';

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => this.handle(req, raw, res));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  addQueueRow(partial: Omit<Partial<FakeQueueRow>, 'episodes'> & { episodes: string[] | string }): FakeQueueRow {
    const eps = typeof partial.episodes === 'string' ? partial.episodes : JSON.stringify(partial.episodes);
    const row: FakeQueueRow = {
      title: 'Unknown',
      series_url: '',
      total_episodes: (JSON.parse(eps) as unknown[]).length,
      language: 'German Dub',
      provider: 'VOE',
      username: null,
      status: 'queued',
      position: this.queue.length + 1,
      current_episode: 0,
      current_url: null,
      errors: '[]',
      custom_path_id: null,
      source: 'manual',
      captcha_url: null,
      cancel_requested: 0,
      force_cancelled: 0,
      created_at: '2026-11-30 10:00:00',
      started_at: null,
      completed_at: null,
      duration_seconds: null,
      ...partial,
      id: partial.id ?? this.nextId++,
      episodes: eps,
    };
    if (row.id >= this.nextId) this.nextId = row.id + 1;
    this.queue.push(row);
    return row;
  }

  private handle(req: http.IncomingMessage, raw: string, res: http.ServerResponse): void {
    const u = new URL(req.url ?? '/', 'http://x');
    const query = Object.fromEntries(u.searchParams.entries());
    let body: unknown = undefined;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }
    this.requests.push({ method: req.method ?? 'GET', path: u.pathname, query, headers: req.headers, body });
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, no-cache, must-revalidate' });
      res.end(JSON.stringify(data));
    };
    // API key gate (research §1.2, §1.4)
    const sent = (req.headers['x-api-key'] as string | undefined) ?? (req.headers.authorization?.replace(/^Bearer\s+/i, '') || undefined);
    if (this.apiKey !== null) {
      if (!sent) return json(401, { error: 'authentication required' });
      if (sent !== this.apiKey) return json(401, { error: 'Invalid or expired API key' });
      if (this.scope === 'read' && req.method !== 'GET' && u.pathname !== '/api/search') return json(403, { error: 'This key is read only' });
    }
    if (req.method !== 'GET' && raw && !String(req.headers['content-type'] ?? '').startsWith('application/json')) {
      return json(415, { error: 'Content-Type must be application/json' });
    }
    const forced = this.failures.get(u.pathname);
    if (forced) return json(forced[0], { error: forced[1] });

    const m = `${req.method} ${u.pathname}`;
    if (m === 'GET /api/ping') {
      return json(200, {
        ok: true,
        version: this.version,
        auth_enabled: this.apiKey !== null,
        method: this.apiKey !== null ? 'api_key' : 'open',
        name: this.apiKey !== null ? 'aniseerr' : null,
        scope: this.apiKey !== null ? this.scope : 'admin',
      });
    }
    if (m === 'POST /api/search') {
      const b = (body ?? {}) as { keyword?: string; site?: string };
      if (!b.keyword) return json(400, { error: 'keyword is required' });
      const site = b.site ?? 'aniworld';
      return json(200, { results: (this.search.get(`${site}|${b.keyword.toLowerCase()}`) ?? []).map((r) => ({ ...r, poster_url: '/api/proxy-image?url=x' })) });
    }
    if (m === 'GET /api/series') {
      if (!query.url) return json(400, { error: 'url is required' });
      const s = this.series.get(query.url);
      if (!s) return json(500, { error: `Unsupported URL: ${query.url}` });
      return json(200, { poster_url: '/api/proxy-image?url=x', description: '', genres: [], ...s });
    }
    if (m === 'GET /api/seasons') {
      if (!query.url) return json(400, { error: 'url is required' });
      const s = this.seasons.get(query.url);
      if (!s) return json(500, { error: `Unsupported URL: ${query.url}` });
      return json(200, { seasons: s.map((x) => ({ chapter_type: '', is_volume: false, ...x })) });
    }
    if (m === 'GET /api/episodes') {
      if (!query.url) return json(400, { error: 'url is required' });
      const e = this.episodes.get(query.url);
      if (!e) return json(500, { error: `Unsupported URL: ${query.url}` });
      return json(200, { episodes: e.map((x) => ({ title_de: '', title_en: '', downloaded: false, page_count: 0, ...x })) });
    }
    if (m === 'GET /api/providers') {
      return json(200, { providers: { 'German Dub': ['VOE', 'Vidoza'], 'German Sub': ['VOE'] } });
    }
    if (m === 'POST /api/download') {
      const b = (body ?? {}) as Record<string, unknown>;
      if (!Array.isArray(b.episodes) || !b.episodes.length) return json(400, { error: 'episodes list is required' });
      const row = this.addQueueRow({
        title: (b.title as string) ?? 'Unknown',
        series_url: (b.series_url as string) ?? '',
        episodes: b.episodes as string[],
        language: (b.language as string) ?? 'German Dub',
        provider: (b.provider as string) ?? 'VOE',
        custom_path_id: (b.custom_path_id as number | null) ?? null,
      });
      return json(200, { queue_id: row.id });
    }
    if (m === 'GET /api/queue') {
      const paged = ['limit', 'offset', 'status', 'q', 'sort'].some((k) => k in query);
      if (!paged) return json(200, { items: this.queue, ffmpeg_progress: this.ffmpeg });
      const limit = Math.min(Number(query.limit ?? 25), 200);
      const offset = Number(query.offset ?? 0);
      let rows = this.queue;
      if (query.status) rows = rows.filter((r) => r.status === query.status);
      const slim = rows.slice(offset, offset + limit).map(({ episodes: _e, ...rest }) => rest);
      const count = (st: string) => this.queue.filter((r) => r.status === st).length;
      return json(200, {
        items: slim,
        total: rows.length,
        limit,
        offset,
        counts: { queued: count('queued'), running: count('running'), completed: count('completed'), failed: count('failed'), cancelled: count('cancelled'), all: this.queue.length },
        ffmpeg_progress: this.ffmpeg,
      });
    }
    let mm = /^\/api\/queue\/(\d+)\/(cancel|retry)$/.exec(u.pathname);
    if (req.method === 'POST' && mm) {
      const row = this.queue.find((r) => r.id === Number(mm![1]));
      if (mm[2] === 'cancel') {
        if (!row) return json(400, { error: 'Item not found' });
        if (row.status === 'queued') row.status = 'cancelled';
        else if (row.status === 'running') row.cancel_requested = 1;
        else return json(400, { error: 'Only queued or running items can be cancelled' });
        return json(200, { ok: true });
      }
      if (!row || (row.status !== 'failed' && row.status !== 'cancelled')) return json(400, { error: 'Item not found or not retryable' });
      Object.assign(row, { status: 'queued', errors: '[]', current_episode: 0 });
      return json(200, { ok: true });
    }
    mm = /^\/api\/queue\/(\d+)$/.exec(u.pathname);
    if (req.method === 'DELETE' && mm) {
      const idx = this.queue.findIndex((r) => r.id === Number(mm![1]));
      if (idx < 0) return json(400, { error: 'Item not found' });
      if (this.queue[idx]!.status === 'running') return json(400, { error: 'Cancel the item before removing it' });
      this.queue.splice(idx, 1);
      return json(200, { ok: true });
    }
    if (m === 'GET /api/custom-paths') return json(200, { paths: this.customPaths });
    res.writeHead(404, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>404 Not Found</title><h1>Not Found</h1>');
  }
}
