/**
 * Real implementation of the UI API backend (src/web/backend.ts) over library, jobs, sources and metadata.
 */
import type { Db } from '../core/db.ts';
import type { Logger } from '../core/logger.ts';
import type { Candidate, MatchOverride, MetadataProvider, SeriesSourceRef, SourceAdapter } from '../domain/contracts.ts';
import type { AniworldSite, JobRow, Language, SourceName, SourceRef } from '../domain/types.ts';
import type { Library, MatchOverrideRow } from '../library/index.ts';
import { UiBackendError, type UiBackend } from '../web/backend.ts';
import type {
  ActivityItemDto,
  CandidateDto,
  ConnectionTarget,
  ConnectionTest,
  JobDto,
  JobEventDto,
  MediaKind,
  OkDto,
  OverrideDto,
  OverrideInputDto,
  SeasonActivityDto,
  XtreamCategoryDto,
} from '../web/dto.ts';
import type { JobEngine, SettingsLike } from './engine.ts';

export interface RealUiBackendDeps {
  db: Db;
  library: Library;
  engine: JobEngine;
  metadata: MetadataProvider;
  sources: SourceAdapter[];
  settings: SettingsLike;
  log: Logger;
  /** Sends the test mail for target 'smtp'. */
  notifier?: { sendTest(): Promise<ConnectionTest> };
}

/** Xtream category with its current language mapping (extra field beyond XtreamCategoryDto). */
export interface XtreamCategoryWithLanguage extends XtreamCategoryDto {
  language: Language | 'ignore';
}

const SERIES_SITES: Record<string, AniworldSite> = {
  'aniworld.to': 'aniworld',
  's.to': 'sto',
  'serienstream.to': 'sto',
  'bs.to': 'burningseries',
  'burningseries.co': 'burningseries',
  'burningseries.tw': 'burningseries',
};

/** Site key from an AniWorld-Downloader-supported URL host; null = unsupported. */
export function siteFromUrl(url: string): AniworldSite | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
  const known = SERIES_SITES[host];
  if (known) return known;
  if (host.startsWith('serienstream.')) return 'sto';
  if (host.startsWith('burningseries.')) return 'burningseries';
  return null;
}

/** Series root of a site URL: drops `/staffel-…`, `/filme…` (aniworld/s.to) resp. season paths (bs.to). */
export function seriesRootUrl(url: string, site: AniworldSite): string {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  let p = u.pathname.replace(/\/+$/, '');
  if (site === 'burningseries') {
    const segs = p.split('/').filter(Boolean);
    if (segs[0] === 'serie' && segs.length > 2) p = `/${segs.slice(0, 2).join('/')}`;
  } else {
    p = p.replace(/\/(staffel-\d+|filme)(\/.*)?$/i, '');
  }
  u.pathname = p;
  return u.toString().replace(/\/+$/, '');
}

export class RealUiBackend implements UiBackend {
  constructor(private readonly deps: RealUiBackendDeps) {}

  // ------------------------------------------------------------ helpers

  private override(kind: MediaKind, id: number): OverrideDto | null {
    const list: MatchOverrideRow[] = this.deps.library.overrides.list(kind, id);
    const o = list[0];
    return o ? { source: o.source, ref: o.ref, seasonMap: o.seasonMap, episodeOffset: o.episodeOffset } : null;
  }

  private jobDto(j: JobRow, title: string, season: number | null, episode: number | null): JobDto {
    const progress =
      j.state === 'imported' ? 1 : j.bytesTotal && j.bytesTotal > 0 && j.bytesDone !== null ? Math.min(1, j.bytesDone / j.bytesTotal) : null;
    return {
      id: j.id,
      state: j.state,
      seasonNumber: season,
      episodeNumber: episode,
      title,
      source: j.source,
      language: j.language,
      progress,
      bytesTotal: j.bytesTotal,
      bytesDone: j.bytesDone,
      etaAt: j.etaAt,
      attempts: j.attempts,
      lastError: j.lastError,
      nextAttemptAt: j.nextAttemptAt,
      updatedAt: j.updatedAt,
    };
  }

  private requireMedia(kind: MediaKind, id: number): { title: string; originalTitle: string | null; category: 'anime' | 'series' | 'movie' } {
    const { library, engine } = this.deps;
    if (kind === 'movie') {
      const m = library.movies.get(id);
      if (!m) throw new UiBackendError(404, 'Film nicht gefunden');
      return { title: m.title, originalTitle: m.originalTitle, category: engine.movieCategory(m) };
    }
    const s = library.series.get(id);
    if (!s) throw new UiBackendError(404, 'Serie nicht gefunden');
    return { title: s.title, originalTitle: null, category: engine.seriesCategory(s) };
  }

  private jobIdsOf(kind: MediaKind, id: number): number[] {
    const jobs = kind === 'movie' ? this.deps.engine.jobs.byMovie(id) : this.deps.engine.jobs.bySeries(id);
    return jobs.map((j) => j.id);
  }

  // ------------------------------------------------------------ activity

  async listActivity(): Promise<ActivityItemDto[]> {
    const { library, engine } = this.deps;
    const items: { at: string; item: ActivityItemDto }[] = [];

    const movieJobs = new Map<number, JobRow>();
    const episodeJobs: JobRow[] = [];
    for (const j of engine.jobs.all()) {
      if (j.kind === 'movie' && j.movieId !== null) movieJobs.set(j.movieId, j); // newest (highest id) wins
      else if (j.kind === 'episode' && j.episodeId !== null) episodeJobs.push(j);
    }

    for (const [movieId, job] of movieJobs) {
      const m = library.movies.get(movieId);
      if (!m) continue;
      items.push({
        at: job.updatedAt,
        item: {
          kind: 'movie',
          id: m.id,
          title: m.title,
          year: m.year,
          category: engine.movieCategory(m),
          posterUrl: m.posterUrl,
          seerrUserId: job.seerrUserId ?? library.seerrUsers.userFromTags(m.tags),
          addedAt: m.addedAt,
          override: this.override('movie', m.id),
          job: this.jobDto(job, m.title, null, null),
        },
      });
    }

    // Newest job per episode, grouped by series → season.
    const latestByEpisode = new Map<number, JobRow>();
    for (const j of episodeJobs) latestByEpisode.set(j.episodeId!, j);
    const episodes = library.series.episodesByIds([...latestByEpisode.keys()]);
    const bySeries = new Map<number, { job: JobRow; season: number; episode: number; title: string }[]>();
    for (const ep of episodes) {
      const job = latestByEpisode.get(ep.id)!;
      const list = bySeries.get(ep.seriesId) ?? [];
      list.push({ job, season: ep.seasonNumber, episode: ep.episodeNumber, title: ep.title || `Episode ${ep.episodeNumber}` });
      bySeries.set(ep.seriesId, list);
    }
    for (const [seriesId, list] of bySeries) {
      const s = library.series.get(seriesId);
      if (!s) continue;
      const seasons = new Map<number, SeasonActivityDto>();
      let at = '';
      let user: number | null = null;
      for (const x of list.sort((a, b) => a.season - b.season || a.episode - b.episode)) {
        const season = seasons.get(x.season) ?? { seasonNumber: x.season, jobs: [] };
        season.jobs.push(this.jobDto(x.job, x.title, x.season, x.episode));
        seasons.set(x.season, season);
        if (x.job.updatedAt > at) at = x.job.updatedAt;
        if (x.job.seerrUserId !== null) user = x.job.seerrUserId;
      }
      items.push({
        at,
        item: {
          kind: 'series',
          id: s.id,
          title: s.title,
          year: s.year,
          category: engine.seriesCategory(s),
          posterUrl: s.posterUrl,
          seerrUserId: user ?? library.seerrUsers.userFromTags(s.tags),
          addedAt: s.addedAt,
          override: this.override('series', s.id),
          seasons: [...seasons.values()],
        },
      });
    }
    return items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).map((x) => x.item);
  }

  async jobEvents(jobId: number): Promise<JobEventDto[] | null> {
    const { jobs } = this.deps.engine;
    if (!jobs.get(jobId)) return null;
    return jobs.events(jobId).map((e) => ({ id: e.id, fromState: e.fromState, toState: e.toState, message: e.message, at: e.at }));
  }

  // ------------------------------------------------------------ actions

  async retryJob(jobId: number): Promise<OkDto> {
    const r = this.deps.engine.retryJob(jobId);
    if (r === 'not_found') throw new UiBackendError(404, 'Job nicht gefunden');
    if (r === 'invalid') throw new UiBackendError(409, 'Nur fehlgeschlagene, nicht gefundene oder abgebrochene Jobs können neu gestartet werden');
    return { ok: true, message: 'Suche neu gestartet' };
  }

  async cancelJob(jobId: number): Promise<OkDto> {
    const { engine } = this.deps;
    if (!engine.jobs.get(jobId)) throw new UiBackendError(404, 'Job nicht gefunden');
    if (!(await engine.cancelJob(jobId, 'Manuell abgebrochen'))) throw new UiBackendError(409, 'Job kann in diesem Zustand nicht abgebrochen werden');
    return { ok: true, message: 'Abgebrochen' };
  }

  async research(kind: MediaKind, mediaId: number): Promise<OkDto> {
    this.requireMedia(kind, mediaId);
    const n = await this.restart(kind, mediaId, false);
    return { ok: true, message: n ? `${n} Job(s) suchen neu` : 'Keine Jobs zum Neusuchen' };
  }

  /** Re-search existing jobs and create jobs for wanted items that have none. */
  private async restart(kind: MediaKind, mediaId: number, restartDownloads: boolean): Promise<number> {
    const { engine, library } = this.deps;
    let n = await engine.researchJobs(this.jobIdsOf(kind, mediaId), 'Neu suchen (manuell)', { restartDownloads });
    if (kind === 'movie') {
      const m = library.movies.get(mediaId);
      if (m?.monitored && !engine.jobs.latestForMovie(mediaId)) {
        engine.requestMovie(mediaId, { seerrUserId: library.seerrUsers.userFromTags(m.tags), force: true });
        n += 1;
      }
    } else {
      const s = library.series.get(mediaId);
      const missing = library.series.wantedEpisodeIds(mediaId).filter((id) => !engine.jobs.latestForEpisode(id));
      if (s && missing.length) {
        engine.requestEpisodes(missing, { seerrUserId: library.seerrUsers.userFromTags(s.tags), force: true });
        n += missing.length;
      }
    }
    return n;
  }

  async candidates(kind: MediaKind, mediaId: number, query: { term?: string; source?: SourceName }): Promise<CandidateDto[]> {
    const media = this.requireMedia(kind, mediaId);
    const term = query.term?.trim();
    const terms = term ? [term] : [...new Set([media.title, media.originalTitle].filter((t): t is string => !!t && !!t.trim()))];
    const adapters = this.deps.sources.filter((s) => (!query.source || s.name === query.source) && s.isEnabled());
    const seen = new Map<string, Candidate>();
    const errors: string[] = [];
    for (const a of adapters) {
      for (const t of terms) {
        try {
          for (const c of await a.searchCandidates(kind, t, media.category)) {
            const key = JSON.stringify(c.ref);
            const prev = seen.get(key);
            if (!prev || prev.score < c.score) seen.set(key, c);
          }
        } catch (err) {
          errors.push(`${a.name}: ${(err as Error).message}`);
          this.deps.log.warn(`Candidate search at ${a.name} failed: ${(err as Error).message}`);
        }
      }
    }
    if (!seen.size && errors.length && errors.length === adapters.length * terms.length) {
      throw new UiBackendError(502, `Kandidatensuche fehlgeschlagen: ${errors.join('; ')}`);
    }
    return [...seen.values()]
      .sort((a, b) => b.score - a.score)
      .map((c) => ({ source: c.source, label: c.label, year: c.year, ref: c.ref, score: c.score }));
  }

  // ------------------------------------------------------------ overrides

  private buildRef(kind: MediaKind, input: OverrideInputDto): SourceRef | SeriesSourceRef {
    const given = [input.ref !== undefined, input.xtreamId !== undefined, input.url !== undefined].filter(Boolean).length;
    if (given !== 1) throw new UiBackendError(400, 'Genau eines von Referenz, Xtream-ID oder URL angeben');

    if (input.ref) {
      const ref = input.ref;
      if (ref.source !== input.source) throw new UiBackendError(400, 'Referenz passt nicht zur gewählten Quelle');
      if (kind === 'movie' && ref.kind !== 'movie') throw new UiBackendError(400, 'Für Filme wird eine Film-Referenz benötigt');
      if (kind === 'series' && ref.kind !== 'series') throw new UiBackendError(400, 'Für Serien wird eine Serien-Referenz benötigt');
      return ref;
    }

    if (input.xtreamId !== undefined) {
      if (input.source !== 'xtream') throw new UiBackendError(400, 'Eine Xtream-ID passt nur zur Quelle Xtream');
      const id = input.xtreamId;
      if (!Number.isInteger(id) || id <= 0) throw new UiBackendError(400, 'Ungültige Xtream-ID');
      const row = this.deps.db
        .prepare('SELECT name, category_id, container_extension FROM xtream_catalog WHERE kind = ? AND xtream_id = ?')
        .get(kind === 'movie' ? 'vod' : 'series', id) as { name: string; category_id: string | null; container_extension: string | null } | undefined;
      if (kind === 'movie') {
        if (!row) throw new UiBackendError(400, `Xtream-Stream ${id} ist nicht im Katalog – Katalog aktualisieren?`);
        return {
          source: 'xtream',
          kind: 'movie',
          streamId: id,
          containerExtension: row.container_extension || 'mp4',
          categoryId: row.category_id,
          name: row.name,
        };
      }
      return row ? { source: 'xtream', kind: 'series', seriesId: id, name: row.name } : { source: 'xtream', kind: 'series', seriesId: id };
    }

    if (input.source !== 'aniworld') throw new UiBackendError(400, 'Eine URL passt nur zur Quelle AniWorld');
    const url = input.url!.trim();
    const site = siteFromUrl(url);
    if (!site) throw new UiBackendError(400, 'URL nicht unterstützt (erlaubt: aniworld.to, s.to/serienstream, bs.to/burningseries)');
    const seriesUrl = seriesRootUrl(url, site);
    if (kind === 'series') return { source: 'aniworld', kind: 'series', site, seriesUrl };
    return { source: 'aniworld', kind: 'movie', site, seriesUrl, episodeUrl: url.replace(/\/+$/, '') };
  }

  async setOverride(kind: MediaKind, mediaId: number, input: OverrideInputDto): Promise<OkDto> {
    this.requireMedia(kind, mediaId);
    const ref = this.buildRef(kind, input);
    const seasonMap = kind === 'series' && input.seasonMap && Object.keys(input.seasonMap).length ? input.seasonMap : null;
    const o: MatchOverride = { source: input.source, ref, seasonMap, episodeOffset: kind === 'series' ? input.episodeOffset || 0 : 0 };
    // One manual match per item: a new choice replaces the one of the other source.
    this.deps.library.overrides.delete(kind, mediaId);
    this.deps.library.overrides.set(kind, mediaId, o);
    const n = await this.restart(kind, mediaId, true);
    return { ok: true, message: `Zuordnung gespeichert, ${n} Job(s) suchen neu` };
  }

  async clearOverride(kind: MediaKind, mediaId: number): Promise<OkDto> {
    this.requireMedia(kind, mediaId);
    this.deps.library.overrides.delete(kind, mediaId);
    await this.restart(kind, mediaId, false);
    return { ok: true, message: 'Zuordnung entfernt' };
  }

  // ------------------------------------------------------------ settings helpers

  async testConnection(target: ConnectionTarget): Promise<ConnectionTest> {
    try {
      if (target === 'tmdb') return await this.deps.metadata.testConnection();
      if (target === 'smtp') return this.deps.notifier ? await this.deps.notifier.sendTest() : { ok: false, message: 'E-Mail ist nicht eingerichtet' };
      const adapter = this.deps.sources.find((s) => s.name === target);
      if (!adapter) return { ok: false, message: `Quelle ${target} ist nicht eingerichtet` };
      return await adapter.testConnection();
    } catch (err) {
      return { ok: false, message: `Test fehlgeschlagen: ${(err as Error).message}` };
    }
  }

  async xtreamCategories(): Promise<XtreamCategoryWithLanguage[]> {
    const map = this.deps.settings.get().xtreamCategoryLanguages;
    const rows = this.deps.db
      .prepare('SELECT kind, category_id, name FROM xtream_categories ORDER BY kind DESC, name')
      .all() as { kind: 'vod' | 'series'; category_id: string; name: string }[];
    return rows.map((r) => ({
      kind: r.kind,
      categoryId: String(r.category_id),
      name: r.name,
      language: map[`${r.kind}:${r.category_id}`] ?? 'German Dub',
    }));
  }
}
