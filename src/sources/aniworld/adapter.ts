/**
 * SourceAdapter for the AniWorld-Downloader (docs/PLAN.md §5 "AniWorld-Feinheit", §6, §14 #7;
 * docs/research/aniworld-downloader.md).
 *
 * Matching: the API has no IDs (research §6.2), so titles are searched per site and every
 * candidate is verified with GET /api/series (exact normalized title + release year ±1).
 * Only a unique verified series URL is accepted automatically.
 *
 * Movies: AniWorld (and s.to) list films as a `/filme` season (season_number 0, are_movies true,
 * research §3.4). A standalone AniWorld movie entry is a "series" whose only season is that
 * `/filme` list. Single-page movie sites (megakino, filmpalast, filmo) return one pseudo-season
 * with one entry whose url is the movie page (research §3.4, §3.5).
 *
 * Download ids: `aniworld:<queueId>:<episodeUrl>` (see files.ts) – one per episode, self-contained.
 */
import type { Settings } from '../../core/settings.ts';
import { createLogger, mask, type Logger } from '../../core/logger.ts';
import { matchesAnyTitle, normalizeTitle, scoreCandidate, yearMatches } from '../../matching/titles.ts';
import {
  LANGUAGES,
  type AniworldEpisodeRef,
  type AniworldMovieRef,
  type AniworldSite,
  type Language,
  type LanguagePrefs,
  type MediaCategory,
} from '../../domain/types.ts';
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
import fs from 'node:fs';
import path from 'node:path';
import {
  AniworldClient,
  type AniworldCustomPath,
  type AniworldEpisode,
  type AniworldFfmpegProgress,
  type AniworldQueueItem,
  type AniworldSearchResult,
  type AniworldSeason,
  type AniworldSeries,
} from './client.ts';
import {
  findDownloadedFile,
  imdbIdForFile,
  listVideoFiles,
  makeDownloadId,
  mapDownloaderPath,
  normalizeUrl,
  parseDownloadId,
  sameEpisodeUrl,
  siteNumbersFromUrl,
  type FileEntry,
} from './files.ts';

/**
 * Languages assumed when `/api/episodes` has no `available_languages` (research §6.3).
 * Unknown sites → German Dub only (conservative).
 */
export const SITE_FALLBACK_LANGUAGES: Partial<Record<AniworldSite, Language[]>> = {
  aniworld: ['German Dub', 'German Sub', 'English Sub'],
  sto: ['German Dub', 'English Dub'],
  megakino: ['German Dub'],
  filmo: ['German Dub'],
  moflix: ['German Dub'],
};

export const REASON_LANGUAGE = 'Sprache nicht verfügbar';
export const REASON_NOT_FOUND = 'nicht gefunden';
export const REASON_AMBIGUOUS = 'mehrdeutig – bitte manuell zuordnen';

export interface AniworldAdapterOptions {
  settings: () => Settings;
  logger?: Logger;
  /** TTL of the in-memory response cache (search/series/seasons/episodes). Default 5 min. */
  cacheTtlMs?: number;
  /** The downloader's own default download root (Docker image: /app/Downloads, research §7). */
  downloaderRoot?: string;
  /** Max. distinct titles searched per site. Default 5. */
  maxTitles?: number;
  /** Max. search results verified with /api/series per site. Default 5. */
  maxVerify?: number;
  /** Depth of the download directory walk. Default 5 (root/lang/series/season/file). */
  fileSearchDepth?: number;
  timeoutMs?: number;
}

class TtlCache {
  private readonly map = new Map<string, { at: number; value: Promise<unknown> }>();
  constructor(private readonly ttlMs: number) {}

  get<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.map.get(key);
    if (hit && now - hit.at < this.ttlMs) return hit.value as Promise<T>;
    const value = load();
    this.map.set(key, { at: now, value });
    value.catch(() => {
      if (this.map.get(key)?.value === value) this.map.delete(key);
    });
    if (this.map.size > 2000) for (const [k, v] of this.map) if (now - v.at >= this.ttlMs) this.map.delete(k);
    return value;
  }

  clear(): void {
    this.map.clear();
  }
}

type SeriesMatch =
  | { status: 'unique'; site: AniworldSite; seriesUrl: string; title: string }
  | { status: 'none' | 'ambiguous'; candidates: Candidate[]; error?: string };

interface RefHint {
  season: number | null;
  episodes: number[];
}

/** First 4-digit year of `release_year` ("2023", "2012-2018", 2023). */
export function parseReleaseYear(v: unknown): number | null {
  if (typeof v === 'number' && v > 1800) return v;
  if (typeof v !== 'string') return null;
  const m = /(?:19|20)\d{2}/.exec(v);
  return m ? Number(m[0]) : null;
}

function dedupeTitles(titles: (string | null | undefined)[], limit: number): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const t of titles) {
    if (!t) continue;
    const n = normalizeTitle(t);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(t.trim());
    if (out.length >= limit) break;
  }
  return out;
}

function errMsg(err: unknown): string {
  return mask(err instanceof Error ? err.message : String(err));
}

function isLanguage(v: string): v is Language {
  return (LANGUAGES as readonly string[]).includes(v);
}

export class AniworldAdapter implements SourceAdapter {
  readonly name = 'aniworld' as const;
  private readonly log: Logger;
  private readonly cache: TtlCache;
  private readonly downloaderRoot: string;
  private readonly maxTitles: number;
  private readonly maxVerify: number;
  private readonly fileSearchDepth: number;
  private readonly timeoutMs: number | undefined;
  private clientKey = '';
  private clientInstance: AniworldClient | null = null;
  /** normalized seriesUrl → site title (folder name on disk). */
  private readonly seriesTitles = new Map<string, string>();
  /** normalized episodeUrl → numbers used in the file name. Lost on restart (URL parsing is the fallback). */
  private readonly refHints = new Map<string, RefHint>();
  /** `${queueId}|${normalizedEpisodeUrl}` cancelled locally while the queue item continues. In-memory. */
  private readonly cancelledLocally = new Set<string>();
  /** Download roots already reported as not visible (warn once per root). */
  private readonly warnedUnmounted = new Set<string>();

  constructor(private readonly opts: AniworldAdapterOptions) {
    this.log = opts.logger ?? createLogger('aniworld');
    this.cache = new TtlCache(opts.cacheTtlMs ?? 5 * 60_000);
    this.downloaderRoot = opts.downloaderRoot ?? '/app/Downloads';
    this.maxTitles = opts.maxTitles ?? 5;
    this.maxVerify = opts.maxVerify ?? 5;
    this.fileSearchDepth = opts.fileSearchDepth ?? 5;
    this.timeoutMs = opts.timeoutMs;
  }

  // ---------------------------------------------------------------- basics

  isEnabled(): boolean {
    const s = this.opts.settings();
    return s.aniworldEnabled && !!s.aniworldUrl.trim();
  }

  /** Client for the current settings (recreated when URL or key change). */
  client(): AniworldClient {
    const s = this.opts.settings();
    const key = `${s.aniworldUrl}\n${s.aniworldApiKey}`;
    if (!this.clientInstance || key !== this.clientKey) {
      this.clientInstance = new AniworldClient({ baseUrl: s.aniworldUrl, apiKey: s.aniworldApiKey, timeoutMs: this.timeoutMs });
      this.clientKey = key;
      this.cache.clear();
    }
    return this.clientInstance;
  }

  /** IMDb id from the downloader's `[imdbid-tt…]` folder, for the importer's verification (PLAN §6.3). */
  imdbIdForFile(filePath: string): string | null {
    return imdbIdForFile(filePath);
  }

  /** Clears the response cache (e.g. before a manual re-search). */
  clearCache(): void {
    this.cache.clear();
  }

  async testConnection(): Promise<ConnectionTest> {
    if (!this.opts.settings().aniworldUrl.trim()) return { ok: false, message: 'AniWorld-Downloader URL ist nicht gesetzt' };
    try {
      const p = await this.client().ping();
      const base = `AniWorld-Downloader ${p.version || '?'} erreichbar (Auth: ${p.method || '?'}, Scope: ${p.scope || '?'})`;
      if (p.scope === 'read') {
        return { ok: false, message: `${base}. Warnung: Der API-Key hat nur Scope "read" – Downloads brauchen "write".` };
      }
      if (p.method === 'open') return { ok: true, message: `${base}. Hinweis: Auth ist im Downloader aus.` };
      return { ok: true, message: base };
    } catch (err) {
      return { ok: false, message: errMsg(err) };
    }
  }

  // ---------------------------------------------------------------- cached API

  private search(site: string, keyword: string): Promise<AniworldSearchResult[]> {
    return this.cache.get(`search|${site}|${keyword.toLowerCase()}`, () => this.client().search(keyword, site));
  }
  private series(url: string): Promise<AniworldSeries> {
    return this.cache.get(`series|${normalizeUrl(url)}`, () => this.client().series(url));
  }
  private seasons(url: string): Promise<AniworldSeason[]> {
    return this.cache.get(`seasons|${normalizeUrl(url)}`, () => this.client().seasons(url));
  }
  private episodes(seasonUrl: string, seriesUrl?: string): Promise<AniworldEpisode[]> {
    return this.cache.get(`episodes|${normalizeUrl(seasonUrl)}`, () => this.client().episodes(seasonUrl, seriesUrl));
  }
  private customPathList(): Promise<AniworldCustomPath[]> {
    return this.cache.get('custom-paths', () => this.client().customPaths());
  }

  // ---------------------------------------------------------------- download paths

  /**
   * `custom_path_id` for a download found on `site` (GitHub issue #9). An explicitly configured
   * id (settings.aniworldCustomPathId) wins for every site. With "Standard" (null) the first custom
   * path whose `default_sites` (CSV of site keys) lists the site is used – the downloader applies
   * `default_sites` only in its own web UI, never server-side (web/paths.py `base_for`). No match or
   * `/api/custom-paths` unreadable → null (the downloader's general default path).
   */
  async customPathIdFor(site: AniworldSite): Promise<number | null> {
    const configured = this.opts.settings().aniworldCustomPathId;
    if (configured !== null && configured !== undefined) return configured;
    try {
      const list = await this.customPathList();
      const hit = list.find((c) =>
        (c.default_sites ?? '')
          .split(',')
          .map((x) => x.trim().toLowerCase())
          .includes(site),
      );
      return hit ? hit.id : null;
    } catch (err) {
      this.log.warn(`/api/custom-paths nicht lesbar – nehme den Standardpfad des Downloaders: ${errMsg(err)}`);
      return null;
    }
  }

  /**
   * Where AniSeerr looks for the files of a queue item: `primary` is the item's download root as seen
   * from AniSeerr (mapped custom path, else settings.aniworldDownloadPath); `roots` adds the default
   * path as a fallback.
   */
  private async locationFor(item: AniworldQueueItem): Promise<{ primary: string; roots: string[] }> {
    const local = this.opts.settings().aniworldDownloadPath;
    let primary = local;
    if (item.custom_path_id) {
      const list = await this.customPathList().catch((err: unknown) => {
        this.log.warn(`/api/custom-paths nicht lesbar: ${errMsg(err)}`);
        return [] as AniworldCustomPath[];
      });
      const cp = list.find((c) => c.id === item.custom_path_id);
      if (cp) primary = mapDownloaderPath(cp.path, this.downloaderRoot, local);
    }
    return { primary, roots: [...new Set([primary, local])] };
  }

  private rootVisible(root: string): boolean {
    try {
      if (fs.statSync(root).isDirectory()) return true;
    } catch {
      /* missing */
    }
    if (!this.warnedUnmounted.has(root)) {
      this.warnedUnmounted.add(root);
      this.log.warn(
        `AniWorld-Downloadordner ${root} ist in AniSeerr nicht sichtbar – fertige Downloads werden laut Queue-Status ohne Prüfung eingetragen. ` +
          'Den Download-Ordner des Downloaders read-only einbinden (gleicher Pfad bzw. ANIWORLD_DOWNLOAD_PATH), damit AniSeerr die Dateien prüfen kann.',
      );
    }
    return false;
  }

  // ---------------------------------------------------------------- site order / languages

  private sitesFor(kind: 'movie' | 'series', category: MediaCategory): AniworldSite[] {
    const s = this.opts.settings();
    let list: AniworldSite[];
    if (kind === 'series') list = category === 'anime' ? s.sitesAnime : s.sitesSeries;
    else list = category === 'anime' ? [...s.sitesAnime, ...s.sitesMovies] : s.sitesMovies;
    return [...new Set(list)];
  }

  private languagesOf(site: AniworldSite, ep: AniworldEpisode): Language[] {
    if (ep.available_languages) return ep.available_languages.filter(isLanguage);
    const fb = SITE_FALLBACK_LANGUAGES[site] ?? ['German Dub'];
    this.log.info(`${site}: keine available_languages für ${ep.url} – nehme Seiten-Sprachen an (${fb.join(', ')})`);
    return fb;
  }

  private static pickLanguage(available: Language[], wanted: LanguagePrefs): Language | null {
    return wanted.find((l) => available.includes(l)) ?? null;
  }

  // ---------------------------------------------------------------- matching

  /** Search all titles on one site, verify via /api/series, accept only a unique series. */
  private async matchSeries(site: AniworldSite, titles: string[], year: number): Promise<SeriesMatch> {
    const results = new Map<string, AniworldSearchResult>();
    let lastError: string | undefined;
    for (const t of titles) {
      try {
        for (const r of await this.search(site, t)) if (r.url && !results.has(normalizeUrl(r.url))) results.set(normalizeUrl(r.url), r);
      } catch (err) {
        lastError = errMsg(err);
        this.log.warn(`Suche auf ${site} nach "${t}" fehlgeschlagen: ${lastError}`);
      }
    }
    const ranked = [...results.values()]
      .map((r) => ({ r, score: scoreCandidate(r.title, null, titles, null) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, this.maxVerify);
    const verified: { url: string; title: string }[] = [];
    const candidates: Candidate[] = [];
    for (const { r } of ranked) {
      let detail: AniworldSeries | null = null;
      try {
        detail = await this.series(r.url);
      } catch (err) {
        this.log.warn(`/api/series für ${r.url} fehlgeschlagen: ${errMsg(err)}`);
      }
      const siteTitle = detail?.title || r.title;
      const siteYear = parseReleaseYear(detail?.release_year);
      const titleOk = matchesAnyTitle(siteTitle, titles) || matchesAnyTitle(r.title, titles);
      const yearOk = yearMatches(year, siteYear, 1);
      const ref: SeriesSourceRef = { source: 'aniworld', kind: 'series', site, seriesUrl: r.url, name: siteTitle };
      candidates.push({
        source: 'aniworld',
        label: `${siteTitle}${siteYear ? ` (${siteYear})` : ''} – ${site}`,
        year: siteYear,
        ref,
        score: Math.max(scoreCandidate(siteTitle, siteYear, titles, year), scoreCandidate(r.title, siteYear, titles, year)),
      });
      if (titleOk && yearOk) {
        verified.push({ url: r.url, title: siteTitle });
        this.seriesTitles.set(normalizeUrl(r.url), siteTitle);
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    const distinct = [...new Map(verified.map((v) => [normalizeUrl(v.url), v])).values()];
    if (distinct.length === 1) return { status: 'unique', site, seriesUrl: distinct[0]!.url, title: distinct[0]!.title };
    if (distinct.length > 1) {
      this.log.info(`${site}: ${distinct.length} passende Serien für "${titles[0]}" – keine automatische Zuordnung`);
      return { status: 'ambiguous', candidates };
    }
    return { status: 'none', candidates, ...(lastError && results.size === 0 ? { error: lastError } : {}) };
  }

  // ---------------------------------------------------------------- series

  async resolveEpisodes(wanted: SeriesWanted): Promise<Map<number, Resolution>> {
    const out = new Map<number, Resolution>();
    if (!this.isEnabled()) {
      for (const e of wanted.episodes) out.set(e.episodeId, { status: 'not_found', reason: 'AniWorld ist deaktiviert', candidates: [] });
      return out;
    }
    const override = aniworldSeriesOverride(wanted.override);
    const titles = dedupeTitles([wanted.meta.title, wanted.meta.originalTitle, ...wanted.meta.alternativeTitles, wanted.series.title], this.maxTitles);
    let remaining = [...wanted.episodes];
    const languageMissing = new Set<number>();
    const candidates: Candidate[] = [];
    let ambiguous = false;
    const errors: string[] = [];

    const plans: (() => Promise<SeriesMatch>)[] = override
      ? [async () => ({ status: 'unique', site: override.ref.site, seriesUrl: override.ref.seriesUrl, title: override.ref.name ?? '' })]
      : this.sitesFor('series', wanted.category).map((site) => () => this.matchSeries(site, titles, wanted.meta.year));

    for (const plan of plans) {
      if (!remaining.length) break;
      const match = await plan();
      if (match.status !== 'unique') {
        candidates.push(...match.candidates);
        if (match.status === 'ambiguous') ambiguous = true;
        if (match.error) errors.push(match.error);
        continue;
      }
      const { site, seriesUrl } = match;
      if (match.title) this.seriesTitles.set(normalizeUrl(seriesUrl), match.title);
      let seasons: AniworldSeason[];
      try {
        seasons = await this.seasons(seriesUrl);
      } catch (err) {
        errors.push(errMsg(err));
        this.log.warn(`/api/seasons für ${seriesUrl} fehlgeschlagen: ${errMsg(err)}`);
        continue;
      }
      const next: typeof remaining = [];
      for (const ep of remaining) {
        const siteSeason = override?.seasonMap?.[String(ep.seasonNumber)] ?? ep.seasonNumber;
        const siteEpisode = ep.episodeNumber + (override ? override.episodeOffset : 0);
        const season =
          seasons.find((s) => s.season_number === siteSeason && (siteSeason === 0 || !s.are_movies)) ??
          seasons.find((s) => s.season_number === siteSeason);
        if (!season) {
          next.push(ep);
          continue;
        }
        let list: AniworldEpisode[];
        try {
          list = await this.episodes(season.url, seriesUrl);
        } catch (err) {
          errors.push(errMsg(err));
          this.log.warn(`/api/episodes für ${season.url} fehlgeschlagen: ${errMsg(err)}`);
          next.push(ep);
          continue;
        }
        const found =
          list.find((e) => siteNumbersFromUrl(e.url).episode === siteEpisode) ?? list.find((e) => e.episode_number === siteEpisode);
        if (!found) {
          next.push(ep);
          continue;
        }
        const lang = AniworldAdapter.pickLanguage(this.languagesOf(site, found), wanted.langs);
        if (!lang) {
          languageMissing.add(ep.episodeId);
          next.push(ep);
          continue;
        }
        const ref: AniworldEpisodeRef = {
          source: 'aniworld',
          kind: 'episode',
          site,
          seriesUrl,
          episodeUrl: found.url,
          siteSeason,
          siteEpisode,
        };
        this.refHints.set(normalizeUrl(found.url), { season: siteSeason, episodes: [...new Set([siteEpisode, found.episode_number])] });
        out.set(ep.episodeId, { status: 'found', ref, language: lang });
      }
      remaining = next;
    }

    const uniq = dedupeCandidates(candidates);
    for (const ep of remaining) {
      let reason: string;
      if (languageMissing.has(ep.episodeId)) reason = `${REASON_LANGUAGE} (gewünscht: ${wanted.langs.join(', ')})`;
      else if (ambiguous) reason = REASON_AMBIGUOUS;
      else if (errors.length && !uniq.length) reason = `${REASON_NOT_FOUND} (Fehler: ${errors[0]})`;
      else reason = REASON_NOT_FOUND;
      out.set(ep.episodeId, { status: 'not_found', reason, candidates: uniq });
    }
    return out;
  }

  // ---------------------------------------------------------------- movies

  async resolveMovie(wanted: MovieWanted): Promise<Resolution> {
    if (!this.isEnabled()) return { status: 'not_found', reason: 'AniWorld ist deaktiviert', candidates: [] };
    const ov = wanted.override;
    if (ov && ov.source === 'aniworld' && ov.ref.source === 'aniworld' && ov.ref.kind === 'movie') {
      const ref = ov.ref;
      const langs = await this.movieLanguages(ref).catch((err: unknown) => {
        this.log.warn(`Sprachen für ${ref.episodeUrl} nicht lesbar: ${errMsg(err)}`);
        return SITE_FALLBACK_LANGUAGES[ref.site] ?? (['German Dub'] as Language[]);
      });
      const lang = AniworldAdapter.pickLanguage(langs, wanted.langs);
      if (!lang) return { status: 'not_found', reason: `${REASON_LANGUAGE} (gewünscht: ${wanted.langs.join(', ')})`, candidates: [] };
      this.refHints.set(normalizeUrl(ref.episodeUrl), movieHint(ref.episodeUrl));
      return { status: 'found', ref, language: lang };
    }

    const titles = dedupeTitles([wanted.meta.title, wanted.meta.originalTitle, ...wanted.meta.alternativeTitles, wanted.movie.title], this.maxTitles);
    const candidates: Candidate[] = [];
    let languageMissing = false;
    let ambiguous = false;
    for (const site of this.sitesFor('movie', wanted.category)) {
      const films = await this.findFilms(site, titles, wanted.meta.year, candidates);
      const distinct = [...new Map(films.map((f) => [normalizeUrl(f.ep.url), f])).values()];
      if (distinct.length > 1) {
        ambiguous = true;
        continue;
      }
      const film = distinct[0];
      if (!film) continue;
      const lang = AniworldAdapter.pickLanguage(this.languagesOf(site, film.ep), wanted.langs);
      if (!lang) {
        languageMissing = true;
        continue;
      }
      const ref: AniworldMovieRef = { source: 'aniworld', kind: 'movie', site, seriesUrl: film.seriesUrl, episodeUrl: film.ep.url };
      this.refHints.set(normalizeUrl(film.ep.url), movieHint(film.ep.url, film.ep.episode_number));
      return { status: 'found', ref, language: lang };
    }
    const uniq = dedupeCandidates(candidates);
    const reason = languageMissing
      ? `${REASON_LANGUAGE} (gewünscht: ${wanted.langs.join(', ')})`
      : ambiguous
        ? REASON_AMBIGUOUS
        : REASON_NOT_FOUND;
    return { status: 'not_found', reason, candidates: uniq };
  }

  /**
   * Films on one site matching the movie:
   *  a) "movie page": the entry's only season is a movie list with exactly one entry, and the
   *     entry title + release year (±1) match (standalone AniWorld movie, megakino/filmpalast/filmo);
   *  b) film inside a series' `/filme` list whose title_de/title_en matches exactly
   *     (no year available per film → title only).
   */
  private async findFilms(
    site: AniworldSite,
    titles: string[],
    year: number,
    candidates: Candidate[],
  ): Promise<{ seriesUrl: string; ep: AniworldEpisode }[]> {
    const results = new Map<string, AniworldSearchResult>();
    for (const t of titles) {
      try {
        for (const r of await this.search(site, t)) if (r.url && !results.has(normalizeUrl(r.url))) results.set(normalizeUrl(r.url), r);
      } catch (err) {
        this.log.warn(`Suche auf ${site} nach "${t}" fehlgeschlagen: ${errMsg(err)}`);
      }
    }
    const ranked = [...results.values()]
      .map((r) => ({ r, score: scoreCandidate(r.title, null, titles, null) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, this.maxVerify);
    const films: { seriesUrl: string; ep: AniworldEpisode }[] = [];
    for (const { r } of ranked) {
      try {
        const seasons = await this.seasons(r.url);
        const movieSeasons = seasons.filter((s) => s.are_movies);
        if (!movieSeasons.length) continue;
        if (seasons.length === 1 && movieSeasons.length === 1) {
          const detail = await this.series(r.url).catch(() => null);
          const siteTitle = detail?.title || r.title;
          const siteYear = parseReleaseYear(detail?.release_year);
          const eps = await this.episodes(movieSeasons[0]!.url, r.url);
          const ep = eps.length === 1 ? eps[0] : undefined;
          if (ep) {
            candidates.push(movieCandidate(site, r.url, ep.url, siteTitle, siteYear, titles, year));
            if ((matchesAnyTitle(siteTitle, titles) || matchesAnyTitle(r.title, titles)) && yearMatches(year, siteYear, 1)) {
              this.seriesTitles.set(normalizeUrl(r.url), siteTitle);
              films.push({ seriesUrl: r.url, ep });
            }
            continue;
          }
        }
        const detail = await this.series(r.url).catch(() => null);
        for (const ms of movieSeasons) {
          for (const ep of await this.episodes(ms.url, r.url)) {
            const filmTitle = [ep.title_de, ep.title_en].find((t) => t && matchesAnyTitle(t, titles));
            const label = ep.title_de || ep.title_en || ep.url;
            candidates.push(movieCandidate(site, r.url, ep.url, label, null, titles, year));
            if (filmTitle) {
              if (detail?.title) this.seriesTitles.set(normalizeUrl(r.url), detail.title);
              films.push({ seriesUrl: r.url, ep });
            }
          }
        }
      } catch (err) {
        this.log.warn(`${site}: Prüfung von ${r.url} fehlgeschlagen: ${errMsg(err)}`);
      }
    }
    return films;
  }

  private async movieLanguages(ref: AniworldMovieRef): Promise<Language[]> {
    const nums = siteNumbersFromUrl(ref.episodeUrl);
    const seasonUrl = nums.season === 0 ? ref.episodeUrl.replace(/\/film-\d+\/?$/, '') : ref.episodeUrl;
    const eps = await this.episodes(seasonUrl, ref.seriesUrl);
    const ep = eps.find((e) => sameEpisodeUrl(e.url, ref.episodeUrl)) ?? (eps.length === 1 ? eps[0] : undefined);
    if (!ep) throw new Error('Film nicht in der Episodenliste');
    return this.languagesOf(ref.site, ep);
  }

  // ---------------------------------------------------------------- candidates (manual UI)

  async searchCandidates(kind: 'movie' | 'series', term: string, category: MediaCategory): Promise<Candidate[]> {
    if (!this.isEnabled() || !term.trim()) return [];
    const out: Candidate[] = [];
    for (const site of this.sitesFor(kind, category)) {
      let results: AniworldSearchResult[];
      try {
        results = await this.search(site, term.trim());
      } catch (err) {
        this.log.warn(`Kandidatensuche auf ${site} fehlgeschlagen: ${errMsg(err)}`);
        continue;
      }
      if (kind === 'series') {
        for (const r of results) {
          const ref: SeriesSourceRef = { source: 'aniworld', kind: 'series', site, seriesUrl: r.url, name: r.title };
          out.push({ source: 'aniworld', label: `${r.title} – ${site}`, year: null, ref, score: scoreCandidate(r.title, null, [term], null) });
        }
        continue;
      }
      const ranked = results.map((r) => ({ r, score: scoreCandidate(r.title, null, [term], null) })).sort((a, b) => b.score - a.score);
      for (const { r, score } of ranked.slice(0, 3)) {
        try {
          const seasons = await this.seasons(r.url);
          for (const ms of seasons.filter((s) => s.are_movies)) {
            for (const ep of await this.episodes(ms.url, r.url)) {
              const label = ep.title_de || ep.title_en || r.title;
              const ref: AniworldMovieRef = { source: 'aniworld', kind: 'movie', site, seriesUrl: r.url, episodeUrl: ep.url };
              out.push({ source: 'aniworld', label: `${label} – ${site}`, year: null, ref, score: Math.max(score, scoreCandidate(label, null, [term], null)) });
            }
          }
        } catch (err) {
          this.log.warn(`${site}: Filme von ${r.url} nicht lesbar: ${errMsg(err)}`);
        }
      }
    }
    return dedupeCandidates(out);
  }

  // ---------------------------------------------------------------- enqueue

  async enqueue(requests: DownloadRequest[]): Promise<Map<number, EnqueueResult>> {
    const out = new Map<number, EnqueueResult>();
    const s = this.opts.settings();
    const groups = new Map<string, { seriesUrl: string; site: AniworldSite; language: Language; reqs: DownloadRequest[] }>();
    for (const req of requests) {
      if (req.ref.source !== 'aniworld') {
        out.set(req.jobId, { ok: false, error: 'Keine AniWorld-Referenz' });
        continue;
      }
      const key = `${normalizeUrl(req.ref.seriesUrl)}|${req.language}`;
      const g = groups.get(key) ?? { seriesUrl: req.ref.seriesUrl, site: req.ref.site, language: req.language, reqs: [] };
      g.reqs.push(req);
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      const sorted = [...g.reqs].sort((a, b) => order(a) - order(b));
      const urls: string[] = [];
      for (const r of sorted) {
        const u = (r.ref as AniworldEpisodeRef | AniworldMovieRef).episodeUrl;
        if (!urls.some((x) => sameEpisodeUrl(x, u))) urls.push(u);
      }
      for (const r of sorted) {
        const ref = r.ref as AniworldEpisodeRef | AniworldMovieRef;
        if (!this.refHints.has(normalizeUrl(ref.episodeUrl))) {
          this.refHints.set(normalizeUrl(ref.episodeUrl), ref.kind === 'episode' ? { season: ref.siteSeason, episodes: [ref.siteEpisode] } : movieHint(ref.episodeUrl));
        }
      }
      const title = await this.titleFor(g.seriesUrl, sorted[0]!.title);
      const customPathId = await this.customPathIdFor(g.site);
      try {
        const queueId = await this.client().download({
          episodes: urls,
          language: g.language,
          provider: s.aniworldProvider,
          title,
          series_url: g.seriesUrl,
          custom_path_id: customPathId,
        });
        this.log.info(`AniWorld-Queue #${queueId}: "${title}" ${urls.length} Episode(n), ${g.language}, Pfad ${customPathId ?? 'Standard'}`);
        for (const r of g.reqs) out.set(r.jobId, { ok: true, downloadId: makeDownloadId(queueId, (r.ref as AniworldEpisodeRef | AniworldMovieRef).episodeUrl) });
      } catch (err) {
        const error = errMsg(err);
        this.log.warn(`POST /api/download für "${title}" fehlgeschlagen: ${error}`);
        for (const r of g.reqs) out.set(r.jobId, { ok: false, error });
      }
    }
    return out;
  }

  /** Site series title (= folder name the downloader writes); fallback: request title without SxxEyy. */
  private async titleFor(seriesUrl: string, requestTitle: string): Promise<string> {
    const known = this.seriesTitles.get(normalizeUrl(seriesUrl));
    if (known) return known;
    try {
      const d = await this.series(seriesUrl);
      if (d.title) {
        this.seriesTitles.set(normalizeUrl(seriesUrl), d.title);
        return d.title;
      }
    } catch (err) {
      this.log.debug(`Titel für ${seriesUrl} nicht lesbar: ${errMsg(err)}`);
    }
    return requestTitle.replace(/\s+S\d+E\d+.*$/i, '').trim() || requestTitle;
  }

  // ---------------------------------------------------------------- poll

  async poll(downloadIds: string[]): Promise<Map<string, DownloadStatus>> {
    const out = new Map<string, DownloadStatus>();
    const parsed = downloadIds.map((id) => ({ id, p: parseDownloadId(id) }));
    for (const { id, p } of parsed) if (!p) out.set(id, { state: 'unknown', error: 'Ungültige AniWorld-Download-ID' });
    if (!parsed.some((x) => x.p)) return out;

    const queue = await this.client().queue(); // throws on connection errors – the caller keeps the job state
    const items = new Map(queue.items.map((i) => [i.id, i]));
    const fileIndex = new Map<string, FileEntry[]>();
    const filesFor = async (item: AniworldQueueItem): Promise<ItemFiles> => {
      const loc = await this.locationFor(item);
      const files: FileEntry[] = [];
      for (const root of loc.roots) {
        let list = fileIndex.get(root);
        if (!list) {
          list = listVideoFiles([root], { maxDepth: this.fileSearchDepth });
          fileIndex.set(root, list);
        }
        files.push(...list);
      }
      return { ...loc, files };
    };

    for (const { id, p } of parsed) {
      if (!p) continue;
      if (this.cancelledLocally.has(cancelKey(p.queueId, p.episodeUrl))) {
        out.set(id, { state: 'failed', error: 'Abgebrochen' });
        continue;
      }
      const item = items.get(p.queueId);
      if (!item) {
        out.set(id, { state: 'unknown', error: `AniWorld-Queue-Eintrag #${p.queueId} nicht gefunden` });
        continue;
      }
      out.set(id, await this.episodeStatus(item, p.episodeUrl, queue.ffmpegProgress, filesFor));
    }
    return out;
  }

  private async episodeStatus(
    item: AniworldQueueItem,
    episodeUrl: string,
    ffmpeg: AniworldFfmpegProgress | null,
    filesFor: (item: AniworldQueueItem) => Promise<ItemFiles>,
  ): Promise<DownloadStatus> {
    const episodes = item.episodes ?? [];
    const idx = episodes.findIndex((u) => sameEpisodeUrl(u, episodeUrl));
    if (idx < 0) return { state: 'unknown', error: `Episode nicht in AniWorld-Queue-Eintrag #${item.id}` };
    const failure = item.errors.find((e) => sameEpisodeUrl(e.url, episodeUrl));
    const failMsg = failure
      ? mask(`AniWorld: ${failure.error || 'Download fehlgeschlagen'}${failure.captcha_url ? ` (Captcha lösen: ${failure.captcha_url})` : ''}`)
      : null;

    let searched: ItemFiles | null = null;
    const locate = async (): Promise<DownloadStatus | null> => {
      const hint = this.refHints.get(normalizeUrl(episodeUrl)) ?? hintFromUrl(episodeUrl);
      searched = await filesFor(item);
      const file = findDownloadedFile(searched.files, { title: item.title, season: hint.season, episodes: hint.episodes, episodeUrl });
      if (!file) return null;
      const root = searched.roots.find((r) => isInsideDir(r, file));
      return { state: 'completed', progress: 1, filePath: file, relativePath: root ? path.relative(path.resolve(root), path.resolve(file)) : path.basename(file) };
    };
    /**
     * Downloader says the episode is done but its folder is not mounted into AniSeerr: trust the queue
     * status (no episode error) and register a placeholder – the file itself stays untouched anyway.
     */
    const trusted = (): DownloadStatus | null => {
      if (!searched || this.rootVisible(searched.primary)) return null;
      return { state: 'completed', progress: 1, filePath: placeholderPath(item.id, episodeUrl), relativePath: null, fileVerified: false };
    };

    switch (item.status) {
      case 'queued':
        return { state: 'queued', progress: 0 };
      case 'running': {
        if (failMsg) return { state: 'failed', error: failMsg };
        if (idx < item.current_episode) return (await locate()) ?? { state: 'downloading', progress: 1 };
        if (idx === item.current_episode) {
          const pct = ffmpeg?.active ? Math.max(0, Math.min(100, ffmpeg.percent)) / 100 : 0;
          return { state: 'downloading', progress: pct };
        }
        return { state: 'queued', progress: 0 };
      }
      case 'completed':
      case 'failed':
      case 'cancelled': {
        if (failMsg) return { state: 'failed', error: failMsg };
        if (item.status === 'cancelled' && idx >= item.current_episode) return { state: 'failed', error: 'Im AniWorld-Downloader abgebrochen' };
        const found = await locate();
        if (found) return found;
        if (item.status === 'failed') return { state: 'failed', error: 'AniWorld-Downloader meldet "failed" ohne Episodenfehler' };
        const trust = trusted();
        if (trust) return trust;
        const roots = (searched as ItemFiles | null)?.roots ?? [this.opts.settings().aniworldDownloadPath];
        return {
          state: 'failed',
          error: `Download laut AniWorld fertig, aber Datei nicht gefunden (gesucht in ${roots.join(', ')}, Titel "${item.title}")`,
        };
      }
    }
  }

  // ---------------------------------------------------------------- cancel

  /**
   * One queue item holds several episodes. The item is cancelled in the downloader only when every
   * episode that is still to be downloaded (index ≥ current_episode) has been cancelled through
   * AniSeerr; otherwise the episode is only marked as cancelled locally (in memory: after a restart
   * the downloader may still finish it – the job engine ignores results of cancelled jobs).
   */
  async cancel(downloadId: string): Promise<void> {
    const p = parseDownloadId(downloadId);
    if (!p) return;
    this.cancelledLocally.add(cancelKey(p.queueId, p.episodeUrl));
    const queue = await this.client().queue();
    const item = queue.items.find((i) => i.id === p.queueId);
    if (!item || (item.status !== 'queued' && item.status !== 'running')) return;
    const episodes = item.episodes ?? [];
    const open = item.status === 'running' ? episodes.slice(item.current_episode) : episodes;
    const allCancelled = open.every((u) => this.cancelledLocally.has(cancelKey(item.id, u)));
    if (!allCancelled) {
      this.log.info(`AniWorld #${item.id}: Episode lokal abgebrochen, Rest des Eintrags läuft weiter`);
      return;
    }
    try {
      await this.client().cancel(item.id);
      this.log.info(`AniWorld-Queue-Eintrag #${item.id} abgebrochen`);
    } catch (err) {
      this.log.warn(`Abbruch von AniWorld #${item.id} fehlgeschlagen: ${errMsg(err)}`);
    }
  }
}

// ------------------------------------------------------------------ helpers

interface ItemFiles {
  /** The queue item's download root as seen from AniSeerr. */
  primary: string;
  roots: string[];
  files: FileEntry[];
}

/** Registered path for a download whose file AniSeerr cannot see (downloader folders not mounted). */
export function placeholderPath(queueId: number, episodeUrl: string): string {
  return `aniworld://${queueId}/${episodeUrl}`;
}

function isInsideDir(dir: string, file: string): boolean {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function aniworldSeriesOverride(
  ov: MatchOverride | null,
): (MatchOverride & { ref: Extract<SeriesSourceRef, { source: 'aniworld' }> }) | null {
  if (!ov || ov.source !== 'aniworld' || ov.ref.source !== 'aniworld' || ov.ref.kind !== 'series') return null;
  return ov as MatchOverride & { ref: Extract<SeriesSourceRef, { source: 'aniworld' }> };
}

function cancelKey(queueId: number, url: string): string {
  return `${queueId}|${normalizeUrl(url)}`;
}

function order(r: DownloadRequest): number {
  return r.ref.source === 'aniworld' && r.ref.kind === 'episode' ? r.ref.siteSeason * 100_000 + r.ref.siteEpisode : 0;
}

function hintFromUrl(url: string): RefHint {
  const n = siteNumbersFromUrl(url);
  if (n.season === null && n.episode === null) return { season: null, episodes: [] };
  return { season: n.season ?? 1, episodes: n.episode !== null ? [n.episode] : [] };
}

function movieHint(url: string, episodeNumber?: number): RefHint {
  const n = siteNumbersFromUrl(url);
  if (n.season === 0 && n.episode !== null) return { season: 0, episodes: [...new Set([n.episode, ...(episodeNumber ? [episodeNumber] : [])])] };
  return { season: null, episodes: [] };
}

function movieCandidate(
  site: AniworldSite,
  seriesUrl: string,
  episodeUrl: string,
  label: string,
  year: number | null,
  titles: string[],
  wantedYear: number,
): Candidate {
  const ref: AniworldMovieRef = { source: 'aniworld', kind: 'movie', site, seriesUrl, episodeUrl };
  return { source: 'aniworld', label: `${label}${year ? ` (${year})` : ''} – ${site}`, year, ref, score: scoreCandidate(label, year, titles, wantedYear) };
}

function dedupeCandidates(list: Candidate[]): Candidate[] {
  const seen = new Map<string, Candidate>();
  for (const c of list) {
    const r = c.ref as { seriesUrl?: string; episodeUrl?: string; kind: string };
    const key = `${r.kind}|${normalizeUrl(r.episodeUrl ?? r.seriesUrl ?? '')}`;
    const prev = seen.get(key);
    if (!prev || prev.score < c.score) seen.set(key, c);
  }
  return [...seen.values()].sort((a, b) => b.score - a.score).slice(0, 20);
}
