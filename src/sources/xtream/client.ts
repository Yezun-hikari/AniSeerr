/**
 * Xtream `player_api.php` client (docs/research/xtream-anime-mappings-tmdb.md §A.1).
 *
 * Credentials appear in the query of every API call and in the path of every stream
 * URL (§A.6/§A.7). Nothing in here puts a raw URL into an error or log line: messages
 * name only the action, and everything passes through `mask()` as a second line of defence.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { normalizeBaseUrl } from '../../core/http.ts';
import { createLogger, mask, registerSecret, type Logger } from '../../core/logger.ts';
import type { Settings } from '../../core/settings.ts';
import {
  isObj,
  parseAuth,
  parseCategories,
  parseSeriesInfo,
  parseSeriesList,
  parseVodInfo,
  parseVodStreams,
  type XtreamCategory,
  type XtreamSeries,
  type XtreamSeriesInfo,
  type XtreamUserInfo,
  type XtreamVodInfo,
  type XtreamVodStream,
} from './parse.ts';

/** Anything that yields the current settings (SettingsStore satisfies this). */
export interface SettingsSource {
  get(): Settings;
}

export type XtreamErrorKind = 'config' | 'auth' | 'http' | 'network' | 'format';

export class XtreamError extends Error {
  constructor(
    message: string,
    readonly kind: XtreamErrorKind,
    readonly status = 0,
  ) {
    super(mask(message));
    this.name = 'XtreamError';
  }
  get transient(): boolean {
    return this.kind === 'network' || (this.kind === 'http' && (this.status >= 500 || this.status === 429));
  }
}

export interface XtreamClientOptions {
  /** Per-request timeout for small calls (auth, info). Default 30 s. */
  timeoutMs?: number;
  /** Timeout for catalog lists (can be many MB). Default 180 s. */
  listTimeoutMs?: number;
  /** Retries for transient errors. Default 2. */
  retries?: number;
  /** Base delay between retries (multiplied by attempt). Default 1000 ms. */
  retryDelayMs?: number;
  logger?: Logger;
}

/** `http://host:8080/sub/player_api.php?x` → `http://host:8080/sub` (DISP normalize_server_url). */
export function normalizeXtreamBase(url: string): string {
  let base = normalizeBaseUrl(url);
  if (!base) return '';
  base = base.replace(/[?#].*$/, '').replace(/\/+$/, '');
  base = base.replace(/\/[^/]+\.php$/i, '');
  return base.replace(/\/+$/, '');
}

export class XtreamClient {
  private readonly log: Logger;
  private readonly timeoutMs: number;
  private readonly listTimeoutMs: number;
  private readonly retries: number;
  private readonly retryDelayMs: number;

  constructor(
    private readonly settings: SettingsSource,
    opts: XtreamClientOptions = {},
  ) {
    this.log = opts.logger ?? createLogger('xtream');
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.listTimeoutMs = opts.listTimeoutMs ?? 180_000;
    this.retries = opts.retries ?? 2;
    this.retryDelayMs = opts.retryDelayMs ?? 1000;
  }

  /** URL, username and password are set. */
  isConfigured(): boolean {
    const s = this.settings.get();
    return !!(normalizeXtreamBase(s.xtreamUrl) && s.xtreamUsername && s.xtreamPassword);
  }

  userAgent(): string {
    return this.settings.get().xtreamUserAgent;
  }

  private creds(): { base: string; username: string; password: string } {
    const s = this.settings.get();
    const base = normalizeXtreamBase(s.xtreamUrl);
    if (!base || !s.xtreamUsername || !s.xtreamPassword) {
      throw new XtreamError('Xtream is not configured (URL, username and password required)', 'config');
    }
    // Defensive: make sure literal values are masked even if SettingsStore did not register them.
    registerSecret(s.xtreamUsername);
    registerSecret(s.xtreamPassword);
    return { base, username: s.xtreamUsername, password: s.xtreamPassword };
  }

  /** Stream URL for a movie (§A.6). Contains credentials – never log or return it unmasked. */
  movieUrl(streamId: number, ext: string): string {
    const { base, username, password } = this.creds();
    return `${base}/movie/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${streamId}.${ext}`;
  }

  /** Stream URL for an episode (§A.6). Contains credentials – never log or return it unmasked. */
  episodeUrl(episodeId: string, ext: string): string {
    const { base, username, password } = this.creds();
    return `${base}/series/${encodeURIComponent(username)}/${encodeURIComponent(password)}/${encodeURIComponent(episodeId)}.${ext}`;
  }

  /** Raw `player_api.php` call. `action` undefined = auth call. */
  async call(action?: string, params: Record<string, string | number> = {}, timeoutMs = this.timeoutMs): Promise<unknown> {
    const { base, username, password } = this.creds();
    const qs = new URLSearchParams({ username, password });
    if (action) qs.set('action', action);
    for (const [k, v] of Object.entries(params)) qs.set(k, String(v));
    const url = `${base}/player_api.php?${qs.toString()}`;
    const label = action ?? 'auth';
    let attempt = 0;
    for (;;) {
      try {
        return await this.once(url, label, timeoutMs);
      } catch (err) {
        const xe = err instanceof XtreamError ? err : new XtreamError(`${label}: ${String(err)}`, 'network');
        if (!xe.transient || attempt >= this.retries) throw xe;
        attempt += 1;
        this.log.warn(`${label} failed (${xe.message}), retry ${attempt}/${this.retries}`);
        await sleep(this.retryDelayMs * attempt);
      }
    }
  }

  private async once(url: string, label: string, timeoutMs: number): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { 'User-Agent': this.userAgent(), Accept: 'application/json, */*' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } };
      const reason = e.cause?.code ?? e.cause?.message ?? e.message ?? String(err);
      throw new XtreamError(`Xtream ${label} request failed: ${reason}`, 'network');
    }
    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      throw new XtreamError(`Xtream ${label}: reading response failed: ${(err as Error).message}`, 'network');
    }
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? ' (wrong credentials, expired account, blocked IP or User-Agent?)' : '';
      throw new XtreamError(`Xtream ${label} → HTTP ${res.status}${hint}`, 'http', res.status);
    }
    const trimmed = text.trim();
    if (!trimmed) {
      // Some panels answer an empty body for empty lists.
      return null;
    }
    if (trimmed.startsWith('<') || /^(blocked|forbidden|banned|access denied)/i.test(trimmed)) {
      throw new XtreamError(
        `Xtream ${label} returned HTML/text instead of JSON (wrong URL, blocked IP or User-Agent?)`,
        'format',
        res.status,
      );
    }
    let json: unknown;
    try {
      json = JSON.parse(trimmed);
    } catch {
      throw new XtreamError(`Xtream ${label} returned invalid JSON`, 'format', res.status);
    }
    if (isObj(json) && typeof json.error === 'string' && !('user_info' in json)) {
      throw new XtreamError(`Xtream ${label} error: ${json.error.slice(0, 200)}`, 'http', res.status);
    }
    return json;
  }

  /** Auth call. Throws XtreamError('auth') when the panel rejects the credentials. */
  async authenticate(): Promise<XtreamUserInfo> {
    let raw: unknown;
    try {
      raw = await this.call(undefined);
    } catch (err) {
      if (err instanceof XtreamError && err.kind === 'http' && (err.status === 401 || err.status === 403)) {
        throw new XtreamError(`Xtream login rejected (HTTP ${err.status})`, 'auth', err.status);
      }
      throw err;
    }
    const info = parseAuth(raw);
    if (!info) throw new XtreamError('Xtream login failed: response has no user_info', 'auth');
    if (!info.auth) throw new XtreamError(`Xtream login rejected (status: ${info.status ?? 'unknown'})`, 'auth');
    return info;
  }

  async getVodCategories(): Promise<XtreamCategory[]> {
    return parseCategories(await this.call('get_vod_categories'));
  }
  async getSeriesCategories(): Promise<XtreamCategory[]> {
    return parseCategories(await this.call('get_series_categories'));
  }
  async getVodStreams(): Promise<XtreamVodStream[]> {
    return parseVodStreams(await this.call('get_vod_streams', {}, this.listTimeoutMs));
  }
  async getSeries(): Promise<XtreamSeries[]> {
    return parseSeriesList(await this.call('get_series', {}, this.listTimeoutMs));
  }
  async getVodInfo(vodId: number): Promise<XtreamVodInfo> {
    return parseVodInfo(await this.call('get_vod_info', { vod_id: vodId }));
  }
  async getSeriesInfo(seriesId: number): Promise<XtreamSeriesInfo> {
    return parseSeriesInfo(await this.call('get_series_info', { series_id: seriesId }, this.listTimeoutMs));
  }
}
