/**
 * JSON conventions of Sonarr/Radarr (docs/research/sonarr-radarr-api.md §2.2):
 * camelCase, null properties omitted, dates `yyyy-MM-ddTHH:mm:ssZ`, TimeSpan as `[d.]hh:mm:ss`.
 */

/** `yyyy-MM-ddTHH:mm:ssZ` (UTC, no fraction). Accepts ISO strings and `yyyy-MM-dd`. Invalid/empty → undefined. */
export function fmtDate(value: string | Date | null | undefined): string | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const d = value instanceof Date ? value : new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** .NET `TimeSpan.ToString()` ("c" format): `00:05:00`, `1.02:03:04`. Negative values clamp to 0. */
export function timeSpan(totalSeconds: number | null | undefined): string | undefined {
  if (totalSeconds === null || totalSeconds === undefined || !Number.isFinite(totalSeconds)) return undefined;
  let s = Math.max(0, Math.round(totalSeconds));
  const days = Math.floor(s / 86400);
  s -= days * 86400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  s -= m * 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${days > 0 ? `${days}.` : ''}${pad(h)}:${pad(m)}:${pad(s)}`;
}

/** Recursively drops null/undefined object properties (STJ `WhenWritingNull`). Array elements are kept. */
export function clean<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => clean(v)) as T;
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null || v === undefined) continue;
      out[k] = clean(v);
    }
    return out as T;
  }
  return value;
}

/** Removes `id` when it is 0 (RestResource `WhenWritingDefault`). */
export function withId<T extends object>(id: number | null | undefined, rest: T): T & { id?: number } {
  return id ? { id, ...rest } : rest;
}

/** `MissingEpisodeSearch` → `Missing Episode Search` (Sonarr SplitCamelCase). */
export function splitCamelCase(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .trim();
}

/** `tvdbId` → `TvdbId` (FluentValidation propertyName is the C# property name). */
export function pascal(name: string): string {
  return name ? name[0]!.toUpperCase() + name.slice(1) : name;
}
