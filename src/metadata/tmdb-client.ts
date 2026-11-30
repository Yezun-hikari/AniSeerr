/**
 * Thin TMDB v3 client: auth (v3 api_key or v4 read-access token), language, client-side
 * rate limiting, 429 handling, and a SQLite response cache (`tmdb_cache`) with stale fallback.
 *
 * Auth (research §C.2): a v4 "API Read Access Token" is a JWT (starts with `eyJ`) and is sent
 * as `Authorization: Bearer`; anything else is treated as a v3 key and sent as `api_key`.
 * Rate limits (research §C.3, unproven officially): ~40 req/s soft limit → we stay at
 * ≤ 20 req/s with ≤ 20 in flight (Seerr uses maxRequests 20 / maxRPS 50,
 * seerr server/api/themoviedb/index.ts Z. 192–195).
 */
import type { Db } from '../core/db.ts';
import { HttpError, request } from '../core/http.ts';
import { createLogger, mask, type Logger } from '../core/logger.ts';
import type { Settings } from '../core/settings.ts';

export const TMDB_DEFAULT_BASE_URL = 'https://api.themoviedb.org/3';

/** Anything that hands out the current settings (SettingsStore satisfies this). */
export interface SettingsSource {
  get(): Settings;
}

export interface TmdbClientOptions {
  baseUrl?: string;
  logger?: Logger;
  timeoutMs?: number;
  maxConcurrent?: number;
  /** Sustained requests per second (token refill rate). */
  ratePerSecond?: number;
  /** Bucket size (burst). */
  burst?: number;
  /** Max retries after HTTP 429. */
  maxRetries429?: number;
  /** Upper bound for a single Retry-After wait. */
  maxRetryAfterMs?: number;
  /** Wait when 429 has no Retry-After header. */
  defaultRetryAfterMs?: number;
  now?: () => number;
}

export type QueryValue = string | number | boolean | undefined | null;
export type Query = Record<string, QueryValue>;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Token bucket + concurrency limit. */
class RateLimiter {
  private tokens: number;
  private last: number;
  private active = 0;
  private readonly waiters: (() => void)[] = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly ratePerSecond: number,
    private readonly burst: number,
  ) {
    this.tokens = burst;
    this.last = Date.now();
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquireSlot();
    try {
      await this.acquireToken();
      return await fn();
    } finally {
      this.active -= 1;
      this.waiters.shift()?.();
    }
  }

  private async acquireSlot(): Promise<void> {
    while (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
  }

  private async acquireToken(): Promise<void> {
    for (;;) {
      const now = Date.now();
      this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.ratePerSecond);
      this.last = now;
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      await sleep(Math.ceil(((1 - this.tokens) / this.ratePerSecond) * 1000));
    }
  }
}

export function isBearerToken(key: string): boolean {
  return key.startsWith('eyJ');
}

/** Cache key = path + sorted query, never containing credentials. */
export function cacheKey(path: string, query: Query): string {
  const parts = Object.entries(query)
    .filter(([k, v]) => v !== undefined && v !== null && k !== 'api_key')
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `${path}?${parts.join('&')}` : path;
}

function parseRetryAfter(header: string | null, fallbackMs: number): number {
  if (!header) return fallbackMs;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? fallbackMs : Math.max(0, at - Date.now());
}

export class TmdbClient {
  readonly baseUrl: string;
  private readonly log: Logger;
  private readonly limiter: RateLimiter;
  private readonly timeoutMs: number;
  private readonly maxRetries429: number;
  private readonly maxRetryAfterMs: number;
  private readonly defaultRetryAfterMs: number;
  private readonly now: () => number;
  private lastPrune = 0;

  constructor(
    private readonly db: Db,
    private readonly settings: SettingsSource,
    opts: TmdbClientOptions = {},
  ) {
    this.baseUrl = (opts.baseUrl ?? TMDB_DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.log = opts.logger ?? createLogger('tmdb');
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.limiter = new RateLimiter(opts.maxConcurrent ?? 20, opts.ratePerSecond ?? 20, opts.burst ?? 40);
    this.maxRetries429 = opts.maxRetries429 ?? 3;
    this.maxRetryAfterMs = opts.maxRetryAfterMs ?? 30_000;
    this.defaultRetryAfterMs = opts.defaultRetryAfterMs ?? 2_000;
    this.now = opts.now ?? Date.now;
  }

  language(): string {
    return this.settings.get().tmdbLanguage || 'en-US';
  }

  /** Uncached GET. Throws HttpError (status 404 for unknown ids, 0 for network errors). */
  async fetch<T>(path: string, query: Query = {}): Promise<T> {
    const key = this.settings.get().tmdbApiKey.trim();
    if (!key) throw new HttpError('TMDB API key is not configured', 0, '');
    const headers: Record<string, string> = {};
    const q: Query = { ...query };
    if (isBearerToken(key)) headers.Authorization = `Bearer ${key}`;
    else q.api_key = key;
    const url = `${this.baseUrl}${path}`;

    for (let attempt = 0; ; attempt++) {
      const res = await this.limiter.run(() => request(url, { headers, query: q, timeoutMs: this.timeoutMs }));
      if (res.status === 429 && attempt < this.maxRetries429) {
        const wait = Math.min(this.maxRetryAfterMs, parseRetryAfter(res.headers.get('retry-after'), this.defaultRetryAfterMs));
        await res.body?.cancel().catch(() => undefined);
        this.log.warn(`TMDB rate limit hit (${path}), retrying in ${wait} ms`);
        await sleep(wait);
        continue;
      }
      const text = await res.text();
      if (!res.ok) {
        throw new HttpError(`TMDB GET ${path} → HTTP ${res.status}: ${mask(text.slice(0, 200))}`, res.status, mask(text.slice(0, 300)));
      }
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new HttpError(`TMDB GET ${path} returned invalid JSON`, res.status, '');
      }
    }
  }

  /**
   * Cached GET. Fresh cache hit → no request. On failure other than 4xx (network, 5xx,
   * 429 after retries) an expired cache entry is returned instead (logged as warning).
   */
  async get<T>(path: string, query: Query, ttlMs: number): Promise<T> {
    const key = cacheKey(path, query);
    const row = this.db.prepare('SELECT json, expires_at FROM tmdb_cache WHERE key = ?').get(key) as
      | { json: string; expires_at: string }
      | undefined;
    if (row && Date.parse(row.expires_at) > this.now()) {
      try {
        return JSON.parse(row.json) as T;
      } catch {
        /* corrupt → refetch */
      }
    }
    let data: T;
    try {
      data = await this.fetch<T>(path, query);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 0;
      const usable = status === 0 || status === 429 || status >= 500;
      if (row && usable) {
        this.log.warn(`TMDB unreachable for ${path} (${err instanceof Error ? err.message : String(err)}), using stale cache`);
        return JSON.parse(row.json) as T;
      }
      throw err;
    }
    this.db
      .prepare(
        'INSERT INTO tmdb_cache (key, json, expires_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json, expires_at = excluded.expires_at',
      )
      .run(key, JSON.stringify(data), new Date(this.now() + ttlMs).toISOString());
    this.pruneOccasionally();
    return data;
  }

  /** Drops entries that expired more than 30 days ago (kept until then as stale fallback). */
  private pruneOccasionally(): void {
    const now = this.now();
    if (now - this.lastPrune < 6 * 3600_000) return;
    this.lastPrune = now;
    this.db.prepare('DELETE FROM tmdb_cache WHERE expires_at < ?').run(new Date(now - 30 * 86400_000).toISOString());
  }
}
