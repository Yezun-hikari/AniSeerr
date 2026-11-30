/**
 * HTTP client for the AniWorld-Downloader JSON API (Flask, `/api/*`).
 * Every request/response shape follows docs/research/aniworld-downloader.md (§2, §3).
 *
 * - Auth: header `X-API-Key` (§1.2). Without a key the call still works when auth is off.
 * - Errors: the server answers `{"error": "..."}` (§1.4, §3.9); the message is kept (masked)
 *   in `AniworldApiError.apiMessage`. Unknown routes return Flask HTML 404 (§10 #5) → generic text.
 * - Responses are parsed tolerantly with zod (missing optional fields get defaults).
 */
import { z } from 'zod';
import { mask } from '../../core/logger.ts';
import { normalizeBaseUrl } from '../../core/http.ts';

export class AniworldApiError extends Error {
  constructor(
    message: string,
    /** HTTP status, 0 for network errors / timeouts. */
    readonly status: number,
    /** The `error` field of the JSON body if present (masked). */
    readonly apiMessage: string | null,
  ) {
    super(mask(message));
    this.name = 'AniworldApiError';
  }
}

// ------------------------------------------------------------------ schemas

const str = z.string().catch('');
const nullableStr = z.string().nullable().catch(null);
const nullableNum = z.number().nullable().catch(null);

export const pingSchema = z.looseObject({
  ok: z.boolean().catch(false),
  version: str,
  auth_enabled: z.boolean().catch(false),
  method: str,
  name: nullableStr.optional(),
  scope: str,
});
export type AniworldPing = z.infer<typeof pingSchema>;

export const searchResultSchema = z.looseObject({
  title: str,
  url: z.string(),
  poster_url: str.optional(),
});
export type AniworldSearchResult = z.infer<typeof searchResultSchema>;
const searchSchema = z.object({ results: z.array(z.unknown()).catch([]) });

export const seriesSchema = z.looseObject({
  title: str,
  poster_url: str.optional(),
  description: str.optional(),
  genres: z.array(z.string()).catch([]).optional(),
  /** String like "2023" or "2012-2018" on AniWorld; may be a number or empty on other sites. */
  release_year: z.union([z.string(), z.number()]).nullable().catch(null).optional(),
});
export type AniworldSeries = z.infer<typeof seriesSchema>;

export const seasonSchema = z.looseObject({
  url: z.string(),
  season_number: z.number().catch(1),
  episode_count: nullableNum.optional(),
  are_movies: z.boolean().catch(false).optional(),
});
export type AniworldSeason = z.infer<typeof seasonSchema>;
const seasonsSchema = z.object({ seasons: z.array(z.unknown()).catch([]) });

export const episodeSchema = z.looseObject({
  url: z.string(),
  episode_number: z.number().catch(0),
  title_de: str.optional(),
  title_en: str.optional(),
  downloaded: z.boolean().catch(false).optional(),
  /** Missing on some sites/versions → caller falls back to site-level languages. */
  available_languages: z.array(z.string()).optional().catch(undefined),
});
export type AniworldEpisode = z.infer<typeof episodeSchema>;
const episodesSchema = z.object({ episodes: z.array(z.unknown()).catch([]) });

export const QUEUE_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const;
export type AniworldQueueStatus = (typeof QUEUE_STATUSES)[number];

export interface AniworldQueueError {
  url: string;
  error: string;
  captcha_url?: string;
}

/** Decodes a JSON-encoded string column (episodes / errors, §3.8); tolerates already-decoded arrays. */
function jsonArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed: unknown = JSON.parse(v);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** `episodes` entries are URL strings or `{url, ...}` objects (§3.7). */
function episodeUrls(v: unknown): string[] {
  return jsonArray(v)
    .map((e) => (typeof e === 'string' ? e : e && typeof e === 'object' && 'url' in e ? String((e as { url: unknown }).url ?? '') : ''))
    .filter((u) => u.length > 0);
}

function queueErrors(v: unknown): AniworldQueueError[] {
  return jsonArray(v)
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map((e) => ({
      url: typeof e.url === 'string' ? e.url : '',
      error: typeof e.error === 'string' ? e.error : String(e.error ?? ''),
      ...(typeof e.captcha_url === 'string' ? { captcha_url: e.captcha_url } : {}),
    }));
}

export const queueItemSchema = z.looseObject({
  id: z.number(),
  title: str,
  series_url: str,
  /** Decoded from the JSON string; `null` in paged responses (episodes omitted, §3.8). */
  episodes: z.unknown().optional().transform((v) => (v === undefined || v === null ? null : episodeUrls(v))),
  total_episodes: z.number().catch(0),
  language: str,
  provider: str,
  status: z.enum(QUEUE_STATUSES).catch('queued'),
  current_episode: z.number().catch(0),
  current_url: nullableStr.optional(),
  errors: z.unknown().optional().transform(queueErrors),
  custom_path_id: nullableNum.optional(),
  cancel_requested: z.number().catch(0).optional(),
  created_at: nullableStr.optional(),
  started_at: nullableStr.optional(),
  completed_at: nullableStr.optional(),
});
export type AniworldQueueItem = z.infer<typeof queueItemSchema>;

export const ffmpegProgressSchema = z
  .looseObject({
    percent: z.number().catch(0),
    time: str.optional(),
    speed: str.optional(),
    bandwidth: str.optional(),
    active: z.boolean().catch(false),
  })
  .nullable()
  .catch(null);
export type AniworldFfmpegProgress = NonNullable<z.infer<typeof ffmpegProgressSchema>>;

export interface AniworldQueue {
  items: AniworldQueueItem[];
  ffmpegProgress: AniworldFfmpegProgress | null;
}
export interface AniworldQueuePage extends AniworldQueue {
  total: number;
  limit: number;
  offset: number;
  counts: Record<string, number>;
}

export const customPathSchema = z.looseObject({
  id: z.number(),
  name: str,
  path: z.string(),
  default_sites: str.optional(),
});
export type AniworldCustomPath = z.infer<typeof customPathSchema>;

export interface DownloadBody {
  episodes: string[];
  language: string;
  provider: string;
  title: string;
  series_url: string;
  custom_path_id: number | null;
}

export interface QueuePageParams {
  limit?: number;
  offset?: number;
  status?: AniworldQueueStatus | 'active' | 'finished';
  q?: string;
  sort?: 'smart' | 'newest' | 'oldest' | 'title';
}

function parseList<T>(raw: unknown[], schema: z.ZodType<T>): T[] {
  const out: T[] = [];
  for (const entry of raw) {
    const r = schema.safeParse(entry);
    if (r.success) out.push(r.data);
  }
  return out;
}

// ------------------------------------------------------------------ client

export interface AniworldClientOptions {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
  /** Longer timeout for scraping endpoints (search/series/seasons/episodes hit the sites). */
  scrapeTimeoutMs?: number;
}

export class AniworldClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly scrapeTimeoutMs: number;

  constructor(opts: AniworldClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.apiKey = opts.apiKey ?? '';
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.scrapeTimeoutMs = opts.scrapeTimeoutMs ?? 60_000;
  }

  ping(): Promise<AniworldPing> {
    return this.call('GET', '/api/ping').then((d) => pingSchema.parse(d ?? {}));
  }

  async search(keyword: string, site: string): Promise<AniworldSearchResult[]> {
    const d = await this.call('POST', '/api/search', { body: { keyword, site }, scrape: true });
    return parseList(searchSchema.parse(d ?? {}).results, searchResultSchema);
  }

  async series(url: string): Promise<AniworldSeries> {
    return seriesSchema.parse((await this.call('GET', '/api/series', { query: { url }, scrape: true })) ?? {});
  }

  async seasons(url: string): Promise<AniworldSeason[]> {
    const d = await this.call('GET', '/api/seasons', { query: { url }, scrape: true });
    return parseList(seasonsSchema.parse(d ?? {}).seasons, seasonSchema);
  }

  async episodes(seasonUrl: string, seriesUrl?: string): Promise<AniworldEpisode[]> {
    const d = await this.call('GET', '/api/episodes', { query: { url: seasonUrl, series_url: seriesUrl }, scrape: true });
    return parseList(episodesSchema.parse(d ?? {}).episodes, episodeSchema);
  }

  async providers(episodeUrl: string): Promise<Record<string, string[]>> {
    const d = (await this.call('GET', '/api/providers', { query: { url: episodeUrl }, scrape: true })) as { providers?: unknown } | null;
    const p = d?.providers;
    if (!p || typeof p !== 'object') return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(p)) if (Array.isArray(v)) out[k] = v.map(String);
    return out;
  }

  /** POST /api/download → queue id (§3.7). */
  async download(body: DownloadBody): Promise<number> {
    const d = (await this.call('POST', '/api/download', { body })) as { queue_id?: unknown } | null;
    const id = Number(d?.queue_id);
    if (!Number.isInteger(id)) throw new AniworldApiError('POST /api/download: response without queue_id', 200, null);
    return id;
  }

  /** Unpaged queue: every row including the decoded `episodes` list (§3.8). */
  async queue(): Promise<AniworldQueue> {
    const d = (await this.call('GET', '/api/queue')) as { items?: unknown; ffmpeg_progress?: unknown } | null;
    return {
      items: parseList(Array.isArray(d?.items) ? d.items : [], queueItemSchema),
      ffmpegProgress: ffmpegProgressSchema.parse(d?.ffmpeg_progress ?? null),
    };
  }

  /** Paged queue: rows WITHOUT `episodes` (episodes = null), plus totals (§3.8). */
  async queuePage(params: QueuePageParams = {}): Promise<AniworldQueuePage> {
    const query: Record<string, string | number | undefined> = { limit: params.limit ?? 25, offset: params.offset, status: params.status, q: params.q, sort: params.sort };
    const d = (await this.call('GET', '/api/queue', { query })) as Record<string, unknown> | null;
    const counts: Record<string, number> = {};
    if (d?.counts && typeof d.counts === 'object') for (const [k, v] of Object.entries(d.counts)) if (typeof v === 'number') counts[k] = v;
    return {
      items: parseList(Array.isArray(d?.items) ? d.items : [], queueItemSchema),
      ffmpegProgress: ffmpegProgressSchema.parse(d?.ffmpeg_progress ?? null),
      total: typeof d?.total === 'number' ? d.total : 0,
      limit: typeof d?.limit === 'number' ? d.limit : 0,
      offset: typeof d?.offset === 'number' ? d.offset : 0,
      counts,
    };
  }

  async retry(queueId: number): Promise<void> {
    await this.call('POST', `/api/queue/${queueId}/retry`);
  }

  async cancel(queueId: number): Promise<void> {
    await this.call('POST', `/api/queue/${queueId}/cancel`);
  }

  async remove(queueId: number): Promise<void> {
    await this.call('DELETE', `/api/queue/${queueId}`);
  }

  async customPaths(): Promise<AniworldCustomPath[]> {
    const d = (await this.call('GET', '/api/custom-paths')) as { paths?: unknown } | null;
    return parseList(Array.isArray(d?.paths) ? d.paths : [], customPathSchema);
  }

  // ---------------------------------------------------------------- internals

  private async call(
    method: string,
    path: string,
    opts: { body?: unknown; query?: Record<string, string | number | undefined>; scrape?: boolean } = {},
  ): Promise<unknown> {
    if (!this.baseUrl) throw new AniworldApiError('AniWorld-Downloader URL ist nicht gesetzt', 0, null);
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    const label = `${method} ${path}`;
    let res: Response;
    try {
      res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(opts.scrape ? this.scrapeTimeoutMs : this.timeoutMs) });
    } catch (err) {
      const reason = err instanceof Error ? (err.name === 'TimeoutError' ? 'Zeitüberschreitung' : err.message) : String(err);
      throw new AniworldApiError(`${label} fehlgeschlagen: ${reason}`, 0, null);
    }
    const text = await res.text();
    let json: unknown = undefined;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
    }
    const apiError =
      json && typeof json === 'object' && 'error' in json && typeof (json as { error: unknown }).error === 'string'
        ? mask((json as { error: string }).error)
        : null;
    if (!res.ok) {
      const detail = apiError ?? (text.trimStart().startsWith('<') ? res.statusText || 'HTML-Antwort' : text.slice(0, 200));
      throw new AniworldApiError(`${label} → HTTP ${res.status}: ${detail}`, res.status, apiError);
    }
    if (text && json === undefined) throw new AniworldApiError(`${label}: ungültiges JSON`, res.status, null);
    return json ?? null;
  }
}
