/**
 * Xtream catalog cache (docs/PLAN.md §6.3): VOD streams, series list and categories are
 * stored in `xtream_catalog` / `xtream_categories` and indexed by TMDB id and normalized
 * name. Episode lists (`get_series_info`) are fetched lazily and cached in memory with a TTL.
 */
import { type Db, nowIso, tx } from '../../core/db.ts';
import { createLogger, type Logger } from '../../core/logger.ts';
import { normalizeTitle } from '../../matching/titles.ts';
import type { SettingsSource, XtreamClient } from './client.ts';
import type { XtreamSeriesInfo } from './parse.ts';

export type CatalogKind = 'vod' | 'series';

export interface CatalogRow {
  kind: CatalogKind;
  xtreamId: number;
  name: string;
  normName: string;
  tmdbId: number | null;
  year: number | null;
  categoryId: string | null;
  containerExtension: string | null;
}

interface DbRow {
  kind: CatalogKind;
  xtream_id: number;
  name: string;
  norm_name: string;
  tmdb_id: number | null;
  year: number | null;
  category_id: string | null;
  container_extension: string | null;
}

const toRow = (r: DbRow): CatalogRow => ({
  kind: r.kind,
  xtreamId: Number(r.xtream_id),
  name: r.name,
  normName: r.norm_name,
  tmdbId: r.tmdb_id === null ? null : Number(r.tmdb_id),
  year: r.year === null ? null : Number(r.year),
  categoryId: r.category_id,
  containerExtension: r.container_extension,
});

export interface XtreamCatalogOptions {
  logger?: Logger;
  /** TTL of the in-memory get_series_info cache. Default 30 min. */
  seriesInfoTtlMs?: number;
  /** Delay of the first refresh after start() when the cache is stale. Default 2 s. */
  initialDelayMs?: number;
}

export interface RefreshResult {
  vod: number;
  series: number;
  categories: number;
}

export class XtreamCatalog {
  private readonly log: Logger;
  private readonly seriesInfoTtlMs: number;
  private readonly initialDelayMs: number;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<RefreshResult> | null = null;
  private lastRefresh: number | null = null;
  private memo = new Map<CatalogKind, CatalogRow[]>();
  private seriesInfoCache = new Map<number, { at: number; value: Promise<XtreamSeriesInfo> }>();

  constructor(
    private readonly db: Db,
    private readonly client: XtreamClient,
    private readonly settings: SettingsSource,
    opts: XtreamCatalogOptions = {},
  ) {
    this.log = opts.logger ?? createLogger('xtream:catalog');
    this.seriesInfoTtlMs = opts.seriesInfoTtlMs ?? 30 * 60_000;
    this.initialDelayMs = opts.initialDelayMs ?? 2_000;
    const row = db.prepare('SELECT MAX(updated_at) AS at FROM xtream_catalog').get() as { at: string | null } | undefined;
    if (row?.at) this.lastRefresh = Date.parse(row.at);
  }

  /** Starts the periodic refresh (every settings.xtreamCatalogRefreshHours). Refreshes soon if the cache is stale. */
  start(): void {
    if (this.timer) return;
    const intervalMs = () => this.settings.get().xtreamCatalogRefreshHours * 3_600_000;
    const schedule = (delay: number) => {
      this.timer = setTimeout(() => {
        void this.tick().finally(() => {
          if (this.timer) schedule(intervalMs());
        });
      }, delay);
      this.timer.unref();
    };
    const age = this.lastRefresh ? Date.now() - this.lastRefresh : Infinity;
    schedule(age >= intervalMs() ? this.initialDelayMs : intervalMs() - age);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async tick(): Promise<void> {
    const s = this.settings.get();
    if (!s.xtreamEnabled || !this.client.isConfigured()) return;
    try {
      await this.refresh();
    } catch (err) {
      this.log.warn(`catalog refresh failed: ${(err as Error).message}`);
    }
  }

  lastRefreshAt(): string | null {
    return this.lastRefresh ? new Date(this.lastRefresh).toISOString() : null;
  }

  /** Fetches categories, VOD streams and series and replaces the cache in one transaction. Concurrent calls share one run. */
  refresh(): Promise<RefreshResult> {
    this.running ??= this.doRefresh().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRefresh(): Promise<RefreshResult> {
    const started = Date.now();
    const [vodCats, seriesCats, vod, series] = await Promise.all([
      this.client.getVodCategories(),
      this.client.getSeriesCategories(),
      this.client.getVodStreams(),
      this.client.getSeries(),
    ]);
    const at = nowIso();
    tx(this.db, () => {
      this.db.exec('DELETE FROM xtream_catalog; DELETE FROM xtream_categories;');
      const cat = this.db.prepare('INSERT OR REPLACE INTO xtream_categories (kind, category_id, name) VALUES (?, ?, ?)');
      for (const c of vodCats) cat.run('vod', c.categoryId, c.name);
      for (const c of seriesCats) cat.run('series', c.categoryId, c.name);
      const ins = this.db.prepare(
        `INSERT OR REPLACE INTO xtream_catalog
           (kind, xtream_id, name, norm_name, tmdb_id, year, category_id, container_extension, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const v of vod) {
        ins.run('vod', v.streamId, v.name, normalizeTitle(v.name), v.tmdbId, v.year, v.categoryId, v.containerExtension, at);
      }
      for (const s of series) {
        ins.run('series', s.seriesId, s.name, normalizeTitle(s.name), s.tmdbId, s.year, s.categoryId, null, at);
      }
    });
    this.memo.clear();
    this.seriesInfoCache.clear();
    this.lastRefresh = Date.parse(at);
    const result = { vod: vod.length, series: series.length, categories: vodCats.length + seriesCats.length };
    this.log.info(
      `catalog refreshed: ${result.vod} movies, ${result.series} series, ${result.categories} categories in ${Date.now() - started} ms`,
    );
    return result;
  }

  count(kind: CatalogKind): number {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM xtream_catalog WHERE kind = ?').get(kind) as { n: number };
    return Number(r.n);
  }

  get(kind: CatalogKind, xtreamId: number): CatalogRow | null {
    const r = this.db.prepare('SELECT * FROM xtream_catalog WHERE kind = ? AND xtream_id = ?').get(kind, xtreamId) as
      | DbRow
      | undefined;
    return r ? toRow(r) : null;
  }

  byTmdb(kind: CatalogKind, tmdbId: number): CatalogRow[] {
    const rows = this.db
      .prepare('SELECT * FROM xtream_catalog WHERE kind = ? AND tmdb_id = ? ORDER BY xtream_id')
      .all(kind, tmdbId) as unknown as DbRow[];
    return rows.map(toRow);
  }

  byNormNames(kind: CatalogKind, normNames: readonly string[]): CatalogRow[] {
    const names = [...new Set(normNames.filter(Boolean))];
    if (!names.length) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM xtream_catalog WHERE kind = ? AND norm_name IN (${names.map(() => '?').join(',')}) ORDER BY xtream_id`,
      )
      .all(kind, ...names) as unknown as DbRow[];
    return rows.map(toRow);
  }

  /** All rows of a kind (memoized until the next refresh) – for candidate ranking. */
  all(kind: CatalogKind): CatalogRow[] {
    let rows = this.memo.get(kind);
    if (!rows) {
      rows = (this.db.prepare('SELECT * FROM xtream_catalog WHERE kind = ?').all(kind) as unknown as DbRow[]).map(toRow);
      this.memo.set(kind, rows);
    }
    return rows;
  }

  categoryName(kind: CatalogKind, categoryId: string | null): string | null {
    if (!categoryId) return null;
    const r = this.db
      .prepare('SELECT name FROM xtream_categories WHERE kind = ? AND category_id = ?')
      .get(kind, categoryId) as { name: string } | undefined;
    return r?.name ?? null;
  }

  /** Remembers a TMDB id learned from get_vod_info / get_series_info (until the next refresh overwrites it). */
  setTmdb(kind: CatalogKind, xtreamId: number, tmdbId: number): void {
    this.db.prepare('UPDATE xtream_catalog SET tmdb_id = ? WHERE kind = ? AND xtream_id = ?').run(tmdbId, kind, xtreamId);
    const memo = this.memo.get(kind)?.find((r) => r.xtreamId === xtreamId);
    if (memo) memo.tmdbId = tmdbId;
  }

  /** get_series_info, cached in memory (TTL). Failed lookups are not cached. */
  seriesInfo(seriesId: number): Promise<XtreamSeriesInfo> {
    const hit = this.seriesInfoCache.get(seriesId);
    if (hit && Date.now() - hit.at < this.seriesInfoTtlMs) return hit.value;
    const value = this.client.getSeriesInfo(seriesId);
    this.seriesInfoCache.set(seriesId, { at: Date.now(), value });
    value.catch(() => {
      if (this.seriesInfoCache.get(seriesId)?.value === value) this.seriesInfoCache.delete(seriesId);
    });
    return value;
  }
}
