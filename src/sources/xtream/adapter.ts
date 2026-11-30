/**
 * Xtream source adapter (docs/PLAN.md §6). Matching rules:
 * 1. Manual override (source 'xtream') wins.
 * 2. Catalog entries with the wanted TMDB id; categories mapped to 'ignore' are skipped;
 *    language = category language (unmapped → German Dub); the entry whose language comes
 *    first in `wanted.langs` wins; none wanted → not_found reason "language".
 * 3. No TMDB hit: exact normalized title (title/original/alternatives) AND equal year → found
 *    (PLAN §14 #1). Entries carrying a different TMDB id never match by title.
 * 4. Otherwise the top candidates without TMDB id in the list are checked via
 *    get_vod_info / get_series_info (bounded); else not_found with ranked candidates.
 */
import { createLogger, type Logger } from '../../core/logger.ts';
import type { Db } from '../../core/db.ts';
import type {
  Candidate,
  ConnectionTest,
  DownloadRequest,
  DownloadStatus,
  EnqueueResult,
  MatchOverride,
  MovieWanted,
  Resolution,
  SeriesSourceRef,
  SeriesWanted,
  SourceAdapter,
} from '../../domain/contracts.ts';
import type { Language, LanguagePrefs, MediaCategory, XtreamEpisodeRef, XtreamMovieRef } from '../../domain/types.ts';
import { normalizeTitle, scoreCandidate, yearFromTitle } from '../../matching/titles.ts';
import { XtreamCatalog, type CatalogKind, type CatalogRow, type XtreamCatalogOptions } from './catalog.ts';
import { XtreamClient, XtreamError, type SettingsSource, type XtreamClientOptions } from './client.ts';
import { XtreamDownloader, type XtreamDownloaderOptions } from './downloader.ts';
import type { XtreamEpisode } from './parse.ts';

export interface XtreamAdapterOptions {
  client?: XtreamClientOptions;
  catalog?: XtreamCatalogOptions;
  downloader?: XtreamDownloaderOptions;
  logger?: Logger;
  /** Max get_vod_info/get_series_info lookups per resolve for entries without TMDB id. Default 3. */
  infoLookups?: number;
  /** Candidates returned with not_found. Default 5. */
  maxCandidates?: number;
}

const DEFAULT_LANGUAGE: Language = 'German Dub';
/** Minimum similarity for a candidate to be worth an info lookup or a UI suggestion. */
const MIN_SCORE = 0.35;

type LangOf = Language | 'ignore';

function wantedTitles(...lists: (string | null | undefined | readonly string[])[]): string[] {
  const out = new Set<string>();
  for (const l of lists) {
    if (!l) continue;
    for (const t of typeof l === 'string' ? [l] : l) if (t && t.trim()) out.add(t.trim());
  }
  return [...out];
}

const rowYear = (r: CatalogRow): number | null => r.year ?? yearFromTitle(r.name);

export class XtreamAdapter implements SourceAdapter {
  readonly name = 'xtream' as const;
  readonly client: XtreamClient;
  readonly catalog: XtreamCatalog;
  readonly downloader: XtreamDownloader;
  private readonly log: Logger;
  private readonly infoLookups: number;
  private readonly maxCandidates: number;
  /** vod/series id → TMDB id from info calls (null = info has none). */
  private readonly infoTmdb = new Map<string, { at: number; tmdbId: number | null }>();

  constructor(
    db: Db,
    private readonly settings: SettingsSource,
    opts: XtreamAdapterOptions = {},
  ) {
    this.log = opts.logger ?? createLogger('xtream');
    this.client = new XtreamClient(settings, { logger: this.log, ...opts.client });
    this.catalog = new XtreamCatalog(db, this.client, settings, { logger: this.log.child('catalog'), ...opts.catalog });
    this.downloader = new XtreamDownloader(this.client, settings, { logger: this.log.child('download'), ...opts.downloader });
    this.infoLookups = opts.infoLookups ?? 3;
    this.maxCandidates = opts.maxCandidates ?? 5;
  }

  /** Starts the periodic catalog refresh. */
  start(): void {
    this.catalog.start();
  }

  /** Stops the refresh timer and aborts running downloads (keeping .part files). */
  async stop(): Promise<void> {
    this.catalog.stop();
    await this.downloader.stop();
  }

  isEnabled(): boolean {
    return this.settings.get().xtreamEnabled && this.client.isConfigured();
  }

  // ------------------------------------------------------------ languages

  private langOf(kind: CatalogKind, categoryId: string | null): LangOf {
    if (!categoryId) return DEFAULT_LANGUAGE;
    return this.settings.get().xtreamCategoryLanguages[`${kind}:${categoryId}`] ?? DEFAULT_LANGUAGE;
  }

  /** Best row by language preference; `language` when rows exist but none is wanted. */
  private pick(kind: CatalogKind, rows: CatalogRow[], langs: LanguagePrefs): { row: CatalogRow; lang: Language } | 'language' | null {
    let best: { row: CatalogRow; lang: Language; rank: number } | null = null;
    let usable = 0;
    for (const row of rows) {
      const lang = this.langOf(kind, row.categoryId);
      if (lang === 'ignore') continue;
      usable += 1;
      const rank = langs.indexOf(lang);
      if (rank < 0) continue;
      if (!best || rank < best.rank) best = { row, lang, rank };
    }
    if (best) return { row: best.row, lang: best.lang };
    return usable ? 'language' : null;
  }

  // ------------------------------------------------------------ matching

  private async infoTmdbId(kind: CatalogKind, id: number): Promise<number | null> {
    const key = `${kind}:${id}`;
    const hit = this.infoTmdb.get(key);
    if (hit && Date.now() - hit.at < 6 * 3_600_000) return hit.tmdbId;
    const tmdbId =
      kind === 'vod' ? (await this.client.getVodInfo(id)).tmdbId : (await this.catalog.seriesInfo(id)).tmdbId;
    this.infoTmdb.set(key, { at: Date.now(), tmdbId });
    if (tmdbId) this.catalog.setTmdb(kind, id, tmdbId);
    return tmdbId;
  }

  /** Similarity ranking for suggestions (never auto-accepted). Includes entries tagged with other TMDB ids. */
  private rank(kind: CatalogKind, titles: string[], year: number | null): { row: CatalogRow; score: number }[] {
    const scored: { row: CatalogRow; score: number }[] = [];
    for (const row of this.catalog.all(kind)) {
      if (this.langOf(kind, row.categoryId) === 'ignore') continue;
      const score = scoreCandidate(row.name, rowYear(row), titles, year);
      if (score >= MIN_SCORE) scored.push({ row, score });
    }
    return scored.sort((a, b) => b.score - a.score);
  }

  private candidate(kind: CatalogKind, row: CatalogRow, score: number): Candidate {
    const cat = this.catalog.categoryName(kind, row.categoryId);
    const lang = this.langOf(kind, row.categoryId);
    const year = rowYear(row);
    const ref: XtreamMovieRef | SeriesSourceRef =
      kind === 'vod'
        ? {
            source: 'xtream',
            kind: 'movie',
            streamId: row.xtreamId,
            containerExtension: row.containerExtension ?? 'mp4',
            categoryId: row.categoryId,
            name: row.name,
          }
        : { source: 'xtream', kind: 'series', seriesId: row.xtreamId, name: row.name };
    return {
      source: 'xtream',
      label: `${row.name}${cat ? ` – ${cat}` : ''} (${lang === 'ignore' ? DEFAULT_LANGUAGE : lang})`,
      year,
      ref,
      score: Math.round(score * 1000) / 1000,
    };
  }

  /**
   * Finds the catalog row for a TMDB id / titles+year. Returns the chosen row + language,
   * or a not_found resolution.
   */
  private async match(
    kind: CatalogKind,
    tmdbId: number,
    titles: string[],
    year: number | null,
    langs: LanguagePrefs,
  ): Promise<{ row: CatalogRow; lang: Language } | { status: 'not_found'; reason: string; candidates: Candidate[] }> {
    const label = kind === 'vod' ? 'movie' : 'series';
    if (this.catalog.count(kind) === 0 && !this.catalog.lastRefreshAt()) {
      try {
        await this.catalog.refresh();
      } catch (err) {
        return { status: 'not_found', reason: `Xtream catalog unavailable: ${(err as Error).message}`, candidates: [] };
      }
    }

    // 1. TMDB id
    const byId = this.pick(kind, this.catalog.byTmdb(kind, tmdbId), langs);
    if (byId === 'language') {
      const cands = this.catalog.byTmdb(kind, tmdbId).map((r) => this.candidate(kind, r, 1));
      return { status: 'not_found', reason: `language: Xtream has this ${label} only in unwanted languages`, candidates: cands };
    }
    if (byId) return byId;

    // 2. Exact normalized title + year (entries with a different TMDB id are a different work).
    const norms = titles.map(normalizeTitle).filter(Boolean);
    if (year) {
      const exact = this.catalog
        .byNormNames(kind, norms)
        .filter((r) => (!r.tmdbId || r.tmdbId === tmdbId) && rowYear(r) === year);
      const picked = this.pick(kind, exact, langs);
      if (picked === 'language') {
        return {
          status: 'not_found',
          reason: `language: Xtream has this ${label} only in unwanted languages`,
          candidates: exact.map((r) => this.candidate(kind, r, 1)),
        };
      }
      if (picked) return picked;
    }

    // 3. Info lookups for the best candidates without TMDB id in the list.
    const ranked = this.rank(kind, titles, year);
    const verified: CatalogRow[] = [];
    let lookups = 0;
    for (const { row } of ranked) {
      if (lookups >= this.infoLookups) break;
      if (row.tmdbId) continue;
      lookups += 1;
      try {
        if ((await this.infoTmdbId(kind, row.xtreamId)) === tmdbId) verified.push({ ...row, tmdbId });
      } catch (err) {
        this.log.debug(`info lookup ${kind} ${row.xtreamId} failed: ${(err as Error).message}`);
      }
    }
    const picked = this.pick(kind, verified, langs);
    if (picked && picked !== 'language') return picked;

    const candidates = ranked.slice(0, this.maxCandidates).map(({ row, score }) => this.candidate(kind, row, score));
    if (picked === 'language') {
      return { status: 'not_found', reason: `language: Xtream has this ${label} only in unwanted languages`, candidates };
    }
    const reason = year
      ? `no Xtream ${label} with TMDB id ${tmdbId} or exact title + year`
      : `no Xtream ${label} with TMDB id ${tmdbId}; title match needs a year`;
    return { status: 'not_found', reason, candidates };
  }

  private overrideFor(override: MatchOverride | null): MatchOverride | null | 'other' {
    if (!override) return null;
    return override.source === 'xtream' ? override : 'other';
  }

  // ------------------------------------------------------------ SourceAdapter

  async resolveMovie(wanted: MovieWanted): Promise<Resolution> {
    const ov = this.overrideFor(wanted.override);
    if (ov === 'other') return { status: 'not_found', reason: 'manual override points to another source', candidates: [] };
    if (ov) {
      const ref = ov.ref;
      if (ref.source !== 'xtream' || ref.kind !== 'movie') {
        return { status: 'not_found', reason: 'manual override is not an Xtream movie', candidates: [] };
      }
      const categoryId = ref.categoryId ?? this.catalog.get('vod', ref.streamId)?.categoryId ?? null;
      const lang = this.langOf('vod', categoryId);
      // A manual choice wins even over 'ignore' and the language preference.
      return { status: 'found', ref: { ...ref, categoryId }, language: lang === 'ignore' ? DEFAULT_LANGUAGE : lang };
    }
    const titles = wantedTitles(wanted.meta.title, wanted.meta.originalTitle, wanted.meta.alternativeTitles, wanted.movie.title);
    const year = wanted.meta.year || wanted.movie.year || null;
    const m = await this.match('vod', wanted.meta.tmdbId, titles, year, wanted.langs);
    if ('status' in m) return m;
    const ref: XtreamMovieRef = {
      source: 'xtream',
      kind: 'movie',
      streamId: m.row.xtreamId,
      containerExtension: m.row.containerExtension ?? 'mp4',
      categoryId: m.row.categoryId,
      name: m.row.name,
    };
    return { status: 'found', ref, language: m.lang };
  }

  async resolveEpisodes(wanted: SeriesWanted): Promise<Map<number, Resolution>> {
    const out = new Map<number, Resolution>();
    const fail = (reason: string, candidates: Candidate[] = []) => {
      for (const e of wanted.episodes) out.set(e.episodeId, { status: 'not_found', reason, candidates });
      return out;
    };
    if (!wanted.episodes.length) return out;

    const ov = this.overrideFor(wanted.override);
    if (ov === 'other') return fail('manual override points to another source');

    let seriesId: number;
    let categoryId: string | null;
    let lang: Language;
    let name: string;
    if (ov) {
      const ref = ov.ref;
      if (ref.source !== 'xtream' || ref.kind !== 'series') return fail('manual override is not an Xtream series');
      seriesId = ref.seriesId;
      const row = this.catalog.get('series', seriesId);
      categoryId = row?.categoryId ?? null;
      const l = this.langOf('series', categoryId);
      lang = l === 'ignore' ? DEFAULT_LANGUAGE : l;
      name = ref.name ?? row?.name ?? `series ${seriesId}`;
    } else {
      const titles = wantedTitles(wanted.meta.title, wanted.meta.originalTitle, wanted.meta.alternativeTitles, wanted.series.title);
      const year = wanted.meta.year || wanted.series.year || null;
      const m = await this.match('series', wanted.meta.tmdbId, titles, year, wanted.langs);
      if ('status' in m) return fail(m.reason, m.candidates);
      seriesId = m.row.xtreamId;
      categoryId = m.row.categoryId;
      lang = m.lang;
      name = m.row.name;
    }

    let episodes: XtreamEpisode[];
    try {
      episodes = (await this.catalog.seriesInfo(seriesId)).episodes;
    } catch (err) {
      return fail(`Xtream get_series_info failed: ${(err as Error).message}`);
    }
    const index = new Map<string, XtreamEpisode>();
    for (const e of episodes) {
      const key = `${e.season}:${e.episodeNum}`;
      if (!index.has(key)) index.set(key, e);
    }
    const seasonMap = ov ? ov.seasonMap : null;
    const offset = ov ? ov.episodeOffset : 0;
    for (const w of wanted.episodes) {
      const season = seasonMap?.[String(w.seasonNumber)] ?? w.seasonNumber;
      const num = w.episodeNumber + offset;
      const ep = index.get(`${season}:${num}`);
      const code = `S${String(season).padStart(2, '0')}E${String(num).padStart(2, '0')}`;
      if (!ep) {
        out.set(w.episodeId, { status: 'not_found', reason: `episode ${code} not in Xtream series "${name}"`, candidates: [] });
        continue;
      }
      const ref: XtreamEpisodeRef = {
        source: 'xtream',
        kind: 'episode',
        seriesId,
        episodeId: ep.id,
        containerExtension: ep.containerExtension,
        categoryId,
        name: `${name} ${code}`,
      };
      out.set(w.episodeId, { status: 'found', ref, language: lang });
    }
    return out;
  }

  async searchCandidates(kind: 'movie' | 'series', term: string, _category: MediaCategory): Promise<Candidate[]> {
    const t = term.trim();
    if (!t) return [];
    const ck: CatalogKind = kind === 'movie' ? 'vod' : 'series';
    if (this.catalog.count(ck) === 0 && !this.catalog.lastRefreshAt() && this.isEnabled()) {
      await this.catalog.refresh().catch((err: Error) => this.log.warn(`catalog refresh failed: ${err.message}`));
    }
    return this.rank(ck, [t], yearFromTitle(t))
      .slice(0, 20)
      .map(({ row, score }) => this.candidate(ck, row, score));
  }

  async enqueue(requests: DownloadRequest[]): Promise<Map<number, EnqueueResult>> {
    return this.downloader.enqueue(requests);
  }

  async poll(downloadIds: string[]): Promise<Map<string, DownloadStatus>> {
    return this.downloader.poll(downloadIds);
  }

  async cancel(downloadId: string): Promise<void> {
    await this.downloader.cancel(downloadId);
  }

  async testConnection(): Promise<ConnectionTest> {
    if (!this.client.isConfigured()) return { ok: false, message: 'Xtream URL, username and password are required' };
    try {
      const info = await this.client.authenticate();
      const exp = info.expDate ? new Date(info.expDate * 1000).toISOString().slice(0, 10) : 'unlimited';
      const conns = info.maxConnections !== null ? `${info.activeCons ?? '?'}/${info.maxConnections}` : 'unknown';
      return {
        ok: true,
        message: `Connected. Status: ${info.status ?? 'unknown'}, expires: ${exp}, connections in use: ${conns}${info.isTrial ? ', trial' : ''}`,
      };
    } catch (err) {
      const msg = err instanceof XtreamError ? err.message : `Xtream test failed: ${(err as Error).message}`;
      return { ok: false, message: msg };
    }
  }
}
