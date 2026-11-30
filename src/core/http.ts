/**
 * Small fetch wrapper for outgoing calls: timeout, JSON, and errors that never
 * contain credentials (messages are masked).
 */
import { mask } from './logger.ts';

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(mask(message));
    this.name = 'HttpError';
  }
}

export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  query?: Record<string, string | number | boolean | undefined | null>;
  signal?: AbortSignal;
}

export function withQuery(url: string, query?: RequestOptions['query']): string {
  if (!query) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
  return u.toString();
}

/** Strips query and Xtream path credentials for error messages. */
function describe(method: string, url: string): string {
  try {
    const u = new URL(url);
    return mask(`${method} ${u.origin}${u.pathname}`);
  } catch {
    return `${method} <invalid url>`;
  }
}

export async function request(url: string, opts: RequestOptions = {}): Promise<Response> {
  const method = opts.method ?? 'GET';
  const full = withQuery(url, opts.query);
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers['Content-Type'] ??= 'application/json';
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  try {
    return await fetch(full, { method, headers, body, signal });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new HttpError(`${describe(method, full)} failed: ${reason}`, 0, '');
  }
}

export async function requestJson<T>(url: string, opts: RequestOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET';
  const res = await request(url, opts);
  const text = await res.text();
  if (!res.ok) {
    throw new HttpError(`${describe(method, withQuery(url, opts.query))} → HTTP ${res.status}: ${mask(text.slice(0, 300))}`, res.status, text);
  }
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(`${describe(method, url)} returned invalid JSON`, res.status, text.slice(0, 300));
  }
}

export function normalizeBaseUrl(url: string): string {
  let base = url.trim();
  if (!base) return '';
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  return base.replace(/\/+$/, '');
}
