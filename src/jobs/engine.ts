/**
 * Job engine (docs/PLAN.md §5): creates jobs for requests, drives them through the state machine
 * (search → enqueue → poll → import) on a timer and answers the *arr queue.
 *
 * One tick = retries → search → enqueue → poll/import. Ticks never overlap; `kick()` asks for an
 * extra tick right away (after requests / RefreshMonitoredDownloads).
 */
import path from 'node:path';
import type { Db } from '../core/db.ts';
import type { Logger } from '../core/logger.ts';
import type { Settings } from '../core/settings.ts';
import type {
  AnimeIndex,
  DownloadRequest,
  DownloadStatus,
  EpisodeWanted,
  JobControl,
  MatchOverride,
  MetadataProvider,
  MovieMeta,
  QueueEntry,
  RequestOptions,
  Resolution,
  SeriesMeta,
  SourceAdapter,
} from '../domain/contracts.ts';
import {
  QUALITY_PROFILES,
  sourceKey,
  type AniworldSite,
  type EpisodeRow,
  type JobRow,
  type JobState,
  type Language,
  type LanguagePrefs,
  type MediaCategory,
  type MovieRow,
  type SeriesRow,
  type SourceName,
} from '../domain/types.ts';
import { Importer, type ImportOptions } from '../importer/importer.ts';
import type { Library } from '../library/index.ts';
import { JobRepo, type JobPatch } from './jobRepo.ts';

/** Synthetic size of one item when the source reports no bytes (AniWorld), PLAN §4.3. */
export const SYNTHETIC_ITEM_BYTES = 1024 ** 3;
/** Backoff for failed jobs: attempts × 5 min. */
export const FAILED_BACKOFF_MS = 5 * 60_000;
export const TEMP_DIR_NAME = '.aniseerr-tmp';

const TERMINAL_RESTARTABLE: readonly JobState[] = ['failed', 'not_found', 'cancelled'];
const ACTIVE: readonly JobState[] = ['requested', 'searching', 'found', 'queued', 'downloading', 'importing'];
const CANCELLABLE: readonly JobState[] = [...ACTIVE, 'failed', 'not_found'];

export interface SettingsLike {
  get(): Settings;
}

export interface JobEngineDeps {
  db: Db;
  settings: SettingsLike;
  library: Library;
  metadata: MetadataProvider;
  /** Ordered by priority: xtream first, then aniworld. */
  sources: SourceAdapter[];
  animeIndex?: AnimeIndex;
  log: Logger;
  now?: () => Date;
  /** Defaults to a new Importer over library + sources. */
  importer?: Importer;
  /** Interval of refreshLibrary() while started. Default 6 h. */
  libraryRefreshMs?: number;
  /** Told about jobs that need attention (final failure, first not_found), e.g. by e-mail. */
  notifier?: { notify(line: string): void };
}

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** Language the quality profile pins; null = "Any" (or unknown id). */
const profileLanguage = (profileId: number): Language | null => QUALITY_PROFILES.find((p) => p.id === profileId)?.language ?? null;
/** Manual Xtream overrides ignore `langs`, so a pinned language is checked on every result, too. */
const wrongLanguageReason = (wanted: Language, got: Language) => `Sprache nicht verfügbar (gewünscht: ${wanted}, gefunden: ${got})`;
const pad = (n: number) => String(n).padStart(2, '0');

interface PollTarget {
  job: JobRow;
  downloadId: string;
}

export class JobEngine implements JobControl {
  readonly jobs: JobRepo;
  private readonly db: Db;
  private readonly settings: SettingsLike;
  private readonly library: Library;
  private readonly metadata: MetadataProvider;
  private readonly sources: SourceAdapter[];
  private readonly animeIndex: AnimeIndex | undefined;
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly importer: Importer;

  private started = false;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private libraryTimer: NodeJS.Timeout | null = null;
  private firstRefresh: NodeJS.Timeout | null = null;
  private refreshing: Promise<void> | null = null;
  private readonly libraryRefreshMs: number;
  private readonly notifier: { notify(line: string): void } | undefined;

  constructor(deps: JobEngineDeps) {
    this.db = deps.db;
    this.settings = deps.settings;
    this.library = deps.library;
    this.metadata = deps.metadata;
    this.sources = deps.sources;
    this.animeIndex = deps.animeIndex;
    this.log = deps.log;
    this.now = deps.now ?? (() => new Date());
    this.jobs = new JobRepo(this.db, this.now);
    this.importer = deps.importer ?? new Importer({ library: this.library, sources: this.sources, log: this.log });
    this.libraryRefreshMs = deps.libraryRefreshMs ?? 6 * 3_600_000;
    this.notifier = deps.notifier;
  }

  // ================================================================ lifecycle

  /** Restart recovery, then a tick every pollIntervalSeconds (timer unref'd). */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.recover();
    this.schedule();
    this.kick();
    const runRefresh = () => {
      if (this.refreshing) return;
      this.refreshing = this.refreshLibrary()
        .catch((err: unknown) => this.log.error('Library refresh failed', err))
        .then(() => undefined)
        .finally(() => (this.refreshing = null));
    };
    this.libraryTimer = setInterval(runRefresh, this.libraryRefreshMs);
    this.libraryTimer.unref();
    const first = setTimeout(runRefresh, 30_000);
    first.unref();
    this.firstRefresh = first;
  }

  async stop(): Promise<void> {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.libraryTimer) clearInterval(this.libraryTimer);
    if (this.firstRefresh) clearTimeout(this.firstRefresh);
    this.timer = null;
    this.libraryTimer = null;
    this.firstRefresh = null;
    if (this.refreshing) await this.refreshing;
    if (this.running) await this.running.catch(() => undefined);
  }

  /**
   * After a restart: an import that was interrupted is redone from the source (Xtream re-enqueue
   * finds the finished temp file, AniWorld reports completed again). `searching` jobs are simply
   * searched again by the next tick; queued/downloading are re-polled ('unknown' → re-enqueue).
   */
  recover(): void {
    for (const job of this.jobs.byStates(['importing'])) {
      if (job.downloadId) this.jobs.transition(job.id, 'queued', 'Neustart: Import wird wiederholt', {}, 'importing');
      else this.fail(job, 'Neustart während des Imports ohne Download-ID');
    }
  }

  private schedule(): void {
    if (!this.started) return;
    const secs = Math.max(5, this.settings.get().pollIntervalSeconds || 15);
    this.timer = setTimeout(() => {
      this.kick();
      this.schedule();
    }, secs * 1000);
    this.timer.unref();
  }

  /** Runs a tick soon (only while started). */
  kick(): void {
    if (!this.started) return;
    void this.tick().catch((err: unknown) => this.log.error('Job tick failed', err));
  }

  /** One full engine pass. Concurrent calls join the running tick (and request one more pass). */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.runPhases();
        } while (this.again && this.started);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async runPhases(): Promise<void> {
    const phases: [string, () => Promise<void> | void][] = [
      ['retry', () => this.phaseRetry()],
      ['language', () => this.phaseLanguage()],
      ['search', () => this.phaseSearch()],
      ['enqueue', () => this.phaseEnqueue()],
      ['poll', () => this.phasePoll()],
    ];
    for (const [name, fn] of phases) {
      try {
        await fn();
      } catch (err) {
        this.log.error(`Job phase "${name}" failed`, err);
      }
    }
  }

  // ================================================================ library refresh

  /**
   * Periodic library refresh: new episodes of running series (TMDB) and episodes/movies that became
   * available since the request. Only creates jobs where none exists yet (or an imported file vanished);
   * failed / not_found / cancelled jobs are left to their own retry logic or the user.
   */
  async refreshLibrary(): Promise<{ episodes: number; movies: number }> {
    const now = this.now().getTime();
    const airedBy = new Date(now + 86_400_000).toISOString();
    let episodes = 0;
    let movies = 0;
    for (const series of this.library.series.list()) {
      if (!series.monitored) continue;
      try {
        // Ended series too: TMDB can add a sequel season later (Sonarr refreshes ended series as well,
        // ShouldRefreshSeries.cs); TMDB responses are cached for 24 h, so this stays cheap.
        await this.library.service.refreshSeries(series.id);
        const wanted = this.library.series
          .episodesByIds(this.library.series.wantedEpisodeIds(series.id))
          .filter((e) => e.airDateUtc !== null && e.airDateUtc <= airedBy)
          .filter((e) => {
            const job = this.jobs.latestForEpisode(e.id);
            return !job || job.state === 'imported';
          })
          .map((e) => e.id);
        if (wanted.length) {
          this.requestEpisodes(wanted, { seerrUserId: this.library.seerrUsers.userFromTags(series.tags) });
          episodes += wanted.length;
        }
      } catch (err) {
        this.log.warn(`Library refresh of series "${series.title}" failed: ${errMsg(err)}`);
      }
    }
    const released = (d: string | null) => !!d && Date.parse(d) <= now;
    for (const movie of this.library.movies.list()) {
      try {
        if (!movie.monitored || this.library.files.movieFileByMovie(movie.id)) continue;
        const job = this.jobs.latestForMovie(movie.id);
        if (job && job.state !== 'imported') continue;
        if (movie.status !== 'released' && !released(movie.digitalRelease) && !released(movie.physicalRelease)) continue;
        this.requestMovie(movie.id, { seerrUserId: this.library.seerrUsers.userFromTags(movie.tags) });
        movies += 1;
      } catch (err) {
        this.log.warn(`Library refresh of movie "${movie.title}" failed: ${errMsg(err)}`);
      }
    }
    if (episodes || movies) this.log.info(`Library refresh: ${episodes} episode(s), ${movies} movie(s) requested`);
    return { episodes, movies };
  }

  // ================================================================ JobControl

  requestMovie(movieId: number, opts: RequestOptions): void {
    const movie = this.library.movies.get(movieId);
    if (!movie) return;
    const hasFile = !!this.library.files.movieFileByMovie(movieId);
    const job = this.jobs.latestForMovie(movieId);
    if (!job) {
      if (hasFile) return;
      this.jobs.create({ kind: 'movie', movieId, seerrUserId: opts.seerrUserId }, 'Angefragt');
    } else {
      this.restart(job, hasFile, opts);
    }
    this.kick();
  }

  requestEpisodes(episodeIds: number[], opts: RequestOptions): void {
    const eps = this.library.series.episodesByIds([...new Set(episodeIds)]);
    for (const ep of eps) {
      const hasFile = !!this.library.files.episodeFileByEpisode(ep.id);
      const job = this.jobs.latestForEpisode(ep.id);
      if (!job) {
        if (!hasFile) this.jobs.create({ kind: 'episode', episodeId: ep.id, seerrUserId: opts.seerrUserId }, 'Angefragt');
      } else {
        this.restart(job, hasFile, opts);
      }
    }
    this.kick();
  }

  /** Brings an existing job back to life when appropriate (see JobControl docs). */
  private restart(job: JobRow, hasFile: boolean, opts: RequestOptions): void {
    if (opts.seerrUserId !== null && opts.seerrUserId !== job.seerrUserId) this.jobs.update(job.id, { seerrUserId: opts.seerrUserId });
    const reset: JobPatch = { attempts: 0, language: null, lastError: null, nextAttemptAt: null, notFoundSince: null, downloadId: null, etaAt: null, failedSources: [] };
    if (ACTIVE.includes(job.state)) return;
    if (job.state === 'imported') {
      if (!hasFile) this.jobs.transition(job.id, 'requested', 'Datei fehlt – erneut angefragt', reset);
      return;
    }
    if (hasFile) return;
    if (job.state === 'cancelled') {
      this.jobs.transition(job.id, 'requested', 'Erneut angefragt', reset);
    } else if (opts.force) {
      this.jobs.transition(job.id, 'searching', 'Suche erneut angestoßen', reset);
    }
  }

  async cancelMovie(movieId: number, reason: string): Promise<void> {
    for (const job of this.jobs.byMovie(movieId)) await this.cancelJob(job.id, reason);
  }

  async cancelEpisodes(episodeIds: number[], reason: string): Promise<void> {
    for (const id of new Set(episodeIds)) {
      const job = this.jobs.latestForEpisode(id);
      if (job) await this.cancelJob(job.id, reason);
    }
  }

  /** Cancels one job (also at the source while queued/downloading). Returns false when not cancellable. */
  async cancelJob(jobId: number, reason: string): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || !CANCELLABLE.includes(job.state)) return false;
    if ((job.state === 'queued' || job.state === 'downloading') && job.downloadId && job.source) {
      const adapter = this.adapter(job.source);
      try {
        await adapter?.cancel(job.downloadId);
      } catch (err) {
        this.log.warn(`Cancel at ${job.source} failed for job ${job.id}: ${errMsg(err)}`);
      }
    }
    // The state may have changed while the adapter call was running.
    const cur = this.jobs.get(jobId);
    if (!cur || !CANCELLABLE.includes(cur.state)) return false;
    this.jobs.transition(jobId, 'cancelled', reason, { nextAttemptAt: null, etaAt: null });
    return true;
  }

  /** Manual retry (UI): failed / not_found / cancelled → searching with a fresh attempt counter. */
  retryJob(jobId: number): 'ok' | 'not_found' | 'invalid' {
    const job = this.jobs.get(jobId);
    if (!job) return 'not_found';
    if (!TERMINAL_RESTARTABLE.includes(job.state)) return 'invalid';
    this.jobs.transition(jobId, 'searching', 'Manuell neu gestartet', {
      attempts: 0,
      lastError: null,
      nextAttemptAt: null,
      notFoundSince: null,
      downloadId: null,
      etaAt: null,
      failedSources: [],
    });
    this.kick();
    return 'ok';
  }

  /**
   * Re-search after a manual match change: jobs that are not imported are searched again,
   * running downloads (queued/downloading) are cancelled at the source first.
   */
  async researchJobs(jobIds: number[], reason: string, opts: { restartDownloads: boolean }): Promise<number> {
    let n = 0;
    const reset: JobPatch = { attempts: 0, language: null, lastError: null, nextAttemptAt: null, notFoundSince: null, downloadId: null, etaAt: null, failedSources: [] };
    for (const id of jobIds) {
      const job = this.jobs.get(id);
      if (!job) continue;
      if (job.state === 'found' || TERMINAL_RESTARTABLE.includes(job.state)) {
        this.jobs.transition(id, 'searching', reason, reset);
        n += 1;
      } else if (opts.restartDownloads && (job.state === 'queued' || job.state === 'downloading')) {
        if (await this.cancelJob(id, reason)) {
          this.jobs.transition(id, 'searching', reason, reset);
          n += 1;
        }
      }
    }
    this.kick();
    return n;
  }

  refresh(): void {
    try {
      this.kick();
    } catch (err) {
      this.log.warn(`refresh failed: ${errMsg(err)}`);
    }
  }

  queue(app: 'sonarr' | 'radarr'): QueueEntry[] {
    const s = this.settings.get();
    const now = this.now().getTime();
    const kind = app === 'sonarr' ? 'episode' : 'movie';
    const jobs = this.jobs
      .byStates(['queued', 'downloading', 'importing', 'failed'])
      .filter((j) => j.kind === kind)
      .filter((j) => j.state !== 'failed' || (j.attempts < s.failedMaxAttempts && j.nextAttemptAt !== null));
    const seriesCache = new Map<number, SeriesRow | null>();
    const out: QueueEntry[] = [];
    for (const j of jobs) {
      let title: string;
      let seriesId: number | null = null;
      if (j.kind === 'movie') {
        const m = j.movieId !== null ? this.library.movies.get(j.movieId) : null;
        if (!m) continue;
        title = m.year ? `${m.title} (${m.year})` : m.title;
      } else {
        const ep = j.episodeId !== null ? this.library.series.episode(j.episodeId) : null;
        if (!ep) continue;
        if (!seriesCache.has(ep.seriesId)) seriesCache.set(ep.seriesId, this.library.series.get(ep.seriesId));
        const series = seriesCache.get(ep.seriesId);
        if (!series) continue;
        seriesId = series.id;
        title = `${series.title} - S${pad(ep.seasonNumber)}E${pad(ep.episodeNumber)}`;
      }
      const size = j.bytesTotal && j.bytesTotal > 0 ? j.bytesTotal : SYNTHETIC_ITEM_BYTES;
      const done = j.state === 'importing' ? size : Math.min(size, Math.max(0, j.bytesDone ?? 0));
      const etaMs = j.etaAt ? Date.parse(j.etaAt) : NaN;
      const timeleft = j.state === 'importing' ? 0 : Number.isFinite(etaMs) ? Math.max(0, Math.round((etaMs - now) / 1000)) : null;
      out.push({
        jobId: j.id,
        kind: j.kind,
        state: j.state,
        movieId: j.movieId,
        seriesId,
        episodeId: j.episodeId,
        title,
        source: j.source,
        downloadId: j.downloadId || `aniseerr-${j.id}`,
        sizeBytes: size,
        sizeLeftBytes: size - done,
        timeleftSeconds: timeleft,
        etaAt: timeleft === null ? null : new Date(now + timeleft * 1000).toISOString(),
        errorMessage: j.state === 'failed' ? j.lastError : null,
        addedAt: j.createdAt,
      });
    }
    return out;
  }

  // ================================================================ helpers

  private adapter(name: SourceName): SourceAdapter | undefined {
    return this.sources.find((s) => s.name === name);
  }

  private nowIso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  /**
   * → failed with attempts+1 and backoff (no backoff once max attempts are used up). The attempt is
   * over, so failedSources is reset: the next retry tries all sources from the top again.
   */
  private fail(job: JobRow, reason: string, opts: { retryable?: boolean; expectFrom?: JobState } = {}): void {
    const max = this.settings.get().failedMaxAttempts;
    const attempts = opts.retryable === false ? Math.max(max, job.attempts + 1) : job.attempts + 1;
    const nextAttemptAt = attempts < max ? this.nowIso(FAILED_BACKOFF_MS * attempts) : null;
    const res = this.jobs.transition(job.id, 'failed', reason, { attempts, lastError: reason, nextAttemptAt, etaAt: null, failedSources: [] }, opts.expectFrom ?? job.state);
    if (res && nextAttemptAt === null) this.notifier?.notify(`Fehlgeschlagen: ${this.jobTitle(job)} – ${reason}`);
  }

  /**
   * The download at the job's source failed (status 'failed' or enqueue refused): back to searching
   * with that source/site excluded, so the next one in priority order is tried within the same
   * attempt (issue #15). Once no source is left, the search ends in fail() with this error.
   */
  private downloadFailed(job: JobRow, error: string): void {
    if (!job.sourceRef) {
      this.fail(job, error);
      return;
    }
    const key = sourceKey(job.sourceRef);
    const failedSources = [...new Set([...job.failedSources, key])];
    this.jobs.transition(
      job.id,
      'searching',
      `Download bei ${key} fehlgeschlagen (${error}) – nächste Quelle wird versucht`,
      { failedSources, lastError: error, downloadId: null, etaAt: null, bytesTotal: null, bytesDone: null },
      job.state,
    );
    this.kick();
  }

  /** Search ended without a hit: after a failed download the attempt failed (keeps the download error), else not_found / fail. */
  private searchMissed(job: JobRow, reason: string, definitive: boolean): void {
    if (job.failedSources.length) this.fail(job, job.lastError ?? reason, { expectFrom: 'searching' });
    else if (definitive) this.notFound(job, reason);
    else this.fail(job, reason, { expectFrom: 'searching' });
  }

  private notFound(job: JobRow, reason: string): void {
    const s = this.settings.get();
    const since = job.notFoundSince ?? this.nowIso();
    const windowEnd = Date.parse(since) + s.notFoundRetryDays * 86_400_000;
    const next = this.now().getTime() + s.notFoundRetryHours * 3_600_000;
    const res = this.jobs.transition(
      job.id,
      'not_found',
      reason,
      { lastError: reason, notFoundSince: since, nextAttemptAt: next <= windowEnd ? new Date(next).toISOString() : null },
      'searching',
    );
    // Automatic re-searches keep notFoundSince: only the first miss is reported.
    if (res && job.notFoundSince === null) this.notifier?.notify(`Nicht gefunden: ${this.jobTitle(job)} – ${reason}`);
  }

  /** Display title like in queue(). */
  private jobTitle(job: JobRow): string {
    if (job.kind === 'movie') {
      const m = job.movieId !== null ? this.library.movies.get(job.movieId) : null;
      if (m) return m.year ? `${m.title} (${m.year})` : m.title;
    } else {
      const ep = job.episodeId !== null ? this.library.series.episode(job.episodeId) : null;
      const series = ep ? this.library.series.get(ep.seriesId) : null;
      if (ep && series) return `${series.title} - S${pad(ep.seasonNumber)}E${pad(ep.episodeNumber)}`;
    }
    return `Job #${job.id}`;
  }

  private langsFor(category: MediaCategory, seerrUserId: number | null, profileId: number): LanguagePrefs {
    const pinned = profileLanguage(profileId);
    if (pinned) return [pinned];
    const s = this.settings.get();
    const user = seerrUserId !== null ? this.library.seerrUsers.get(seerrUserId) : null;
    const own = category === 'anime' ? user?.animeLangs : category === 'series' ? user?.seriesLangs : user?.movieLangs;
    if (own && own.length) return own;
    return category === 'anime' ? s.langAnime : category === 'series' ? s.langSeries : s.langMovies;
  }

  /** The job's match is in another language than its movie/series profile pins (profile changed meanwhile). */
  private wrongLanguage(job: JobRow): boolean {
    let profileId: number | undefined;
    if (job.kind === 'movie') {
      profileId = job.movieId !== null ? this.library.movies.get(job.movieId)?.qualityProfileId : undefined;
    } else {
      const ep = job.episodeId !== null ? this.library.series.episode(job.episodeId) : null;
      profileId = ep ? this.library.series.get(ep.seriesId)?.qualityProfileId : undefined;
    }
    const pinned = profileId === undefined ? null : profileLanguage(profileId);
    return pinned !== null && job.language !== pinned;
  }

  movieCategory(movie: MovieRow): MediaCategory {
    return movie.isAnime || this.animeIndex?.isAnimeTmdbMovie(movie.tmdbId) ? 'anime' : 'movie';
  }

  seriesCategory(series: SeriesRow): MediaCategory {
    return series.isAnime || series.seriesType === 'anime' || this.animeIndex?.isAnimeTvdb(series.tvdbId) ? 'anime' : 'series';
  }

  /**
   * Enabled sources in priority order; sources with a manual override come first. Sources in
   * `failedSources` are skipped: xtream by name (its key is 'xtream'), any adapter whose override
   * pins a failed source/site. Single AniWorld sites are excluded by the adapter via excludeSites.
   */
  private plan(kind: 'movie' | 'series', mediaId: number, failedSources: readonly string[]): { adapter: SourceAdapter; override: MatchOverride | null }[] {
    const enabled = this.sources.filter((a) => {
      try {
        return a.isEnabled();
      } catch {
        return false;
      }
    });
    const withOv = enabled
      .map((adapter) => ({ adapter, override: this.library.overrides.get(kind, mediaId, adapter.name) as MatchOverride | null }))
      .filter(({ adapter, override }) => !failedSources.includes(adapter.name) && !(override && failedSources.includes(sourceKey(override.ref))));
    return [...withOv.filter((x) => x.override), ...withOv.filter((x) => !x.override)];
  }

  /** AniWorld sites among the failed source keys ('aniworld:<site>'). */
  private excludeSites(failedSources: readonly string[]): AniworldSite[] {
    return failedSources.filter((k) => k.startsWith('aniworld:')).map((k) => k.slice('aniworld:'.length) as AniworldSite);
  }

  // ================================================================ phase: retries

  private phaseRetry(): void {
    const s = this.settings.get();
    const now = this.now().getTime();
    for (const job of this.jobs.byStates(['failed', 'not_found'])) {
      if (!job.nextAttemptAt) continue;
      const due = Date.parse(job.nextAttemptAt) <= now;
      if (job.state === 'failed') {
        if (job.attempts >= s.failedMaxAttempts) {
          // failedMaxAttempts was lowered: no more retries, so this is the final failure.
          this.jobs.update(job.id, { nextAttemptAt: null });
          this.notifier?.notify(`Fehlgeschlagen: ${this.jobTitle(job)} – ${job.lastError ?? 'unbekannter Fehler'}`);
        } else if (due) {
          this.jobs.transition(job.id, 'searching', `Automatischer Neuversuch (${job.attempts + 1}/${s.failedMaxAttempts})`, { downloadId: null, etaAt: null }, 'failed');
        }
      } else {
        const since = job.notFoundSince ? Date.parse(job.notFoundSince) : now;
        if (now - since >= s.notFoundRetryDays * 86_400_000) {
          this.jobs.update(job.id, { nextAttemptAt: null });
        } else if (due) {
          this.jobs.transition(job.id, 'searching', 'Automatische Neusuche', {}, 'not_found');
        }
      }
    }
  }

  // ================================================================ phase: language

  /** Drops matches/downloads in a language the profile no longer allows and searches again. */
  private async phaseLanguage(): Promise<void> {
    const wrong = this.jobs.byStates(['found', 'queued', 'downloading']).filter((j) => this.wrongLanguage(j));
    if (wrong.length) await this.researchJobs(wrong.map((j) => j.id), 'Sprache geändert', { restartDownloads: true });
  }

  // ================================================================ phase: search

  private async phaseSearch(): Promise<void> {
    for (const job of this.jobs.byStates(['requested'])) {
      this.jobs.transition(job.id, 'searching', 'Suche in den Quellen', {}, 'requested');
    }
    const searching = this.jobs.byStates(['searching']);
    for (const job of searching.filter((j) => j.kind === 'movie')) {
      try {
        await this.resolveMovieJob(job);
      } catch (err) {
        this.fail(job, `Suche fehlgeschlagen: ${errMsg(err)}`, { expectFrom: 'searching' });
      }
    }
    // Episodes: one resolve call per series, requesting user (languages may differ) and set of failed sources.
    const episodeJobs = searching.filter((j) => j.kind === 'episode' && j.episodeId !== null);
    const episodes = new Map(this.library.series.episodesByIds(episodeJobs.map((j) => j.episodeId!)).map((e) => [e.id, e]));
    const groups = new Map<string, { seriesId: number; seerrUserId: number | null; failedSources: string[]; items: { job: JobRow; ep: EpisodeRow }[] }>();
    for (const job of episodeJobs) {
      const ep = episodes.get(job.episodeId!);
      if (!ep) continue;
      const failedSources = [...job.failedSources].sort();
      const key = `${ep.seriesId}|${job.seerrUserId ?? ''}|${JSON.stringify(failedSources)}`;
      const g = groups.get(key) ?? { seriesId: ep.seriesId, seerrUserId: job.seerrUserId, failedSources, items: [] };
      g.items.push({ job, ep });
      groups.set(key, g);
    }
    for (const g of groups.values()) {
      try {
        await this.resolveSeriesGroup(g.seriesId, g.seerrUserId, g.failedSources, g.items);
      } catch (err) {
        for (const { job } of g.items) this.fail(job, `Suche fehlgeschlagen: ${errMsg(err)}`, { expectFrom: 'searching' });
      }
    }
  }

  private async resolveMovieJob(job: JobRow): Promise<void> {
    const movie = job.movieId !== null ? this.library.movies.get(job.movieId) : null;
    if (!movie) return;
    let meta: MovieMeta | null;
    try {
      meta = await this.metadata.movieByTmdb(movie.tmdbId);
    } catch (err) {
      this.fail(job, `Metadaten nicht abrufbar: ${errMsg(err)}`, { expectFrom: 'searching' });
      return;
    }
    if (!meta) {
      this.fail(job, `TMDB kennt den Film ${movie.tmdbId} nicht`, { expectFrom: 'searching' });
      return;
    }
    const category = this.movieCategory(movie);
    const langs = this.langsFor(category, job.seerrUserId, movie.qualityProfileId);
    const pinned = profileLanguage(movie.qualityProfileId);
    const plan = this.plan('movie', movie.id, job.failedSources);
    if (!plan.length) {
      this.searchMissed(job, 'Keine Quelle aktiviert', true);
      return;
    }
    const excludeSites = this.excludeSites(job.failedSources);
    const reasons: string[] = [];
    let definitive = false;
    for (const { adapter, override } of plan) {
      let res: Resolution;
      try {
        res = await adapter.resolveMovie({ movie, meta, category, langs, override, excludeSites });
      } catch (err) {
        reasons.push(`${adapter.name}: Fehler: ${errMsg(err)}`);
        continue;
      }
      if (res.status === 'found' && (!pinned || res.language === pinned)) {
        this.found(job, adapter.name, res);
        return;
      }
      definitive = true;
      reasons.push(`${adapter.name}: ${res.status === 'found' ? wrongLanguageReason(pinned!, res.language) : res.reason}`);
    }
    this.searchMissed(job, reasons.join('; '), definitive);
  }

  private found(job: JobRow, source: SourceName, res: Extract<Resolution, { status: 'found' }>): void {
    this.jobs.transition(
      job.id,
      'found',
      `Gefunden bei ${source} (${res.language})`,
      {
        source,
        sourceRef: res.ref,
        language: res.language,
        lastError: null,
        notFoundSince: null,
        nextAttemptAt: null,
        downloadId: null,
        bytesTotal: null,
        bytesDone: null,
        etaAt: null,
      },
      'searching',
    );
  }

  private async seriesMeta(series: SeriesRow): Promise<SeriesMeta | null> {
    if (series.tmdbId) return this.metadata.seriesByTmdb(series.tmdbId);
    return this.metadata.seriesByTvdb(series.tvdbId);
  }

  private async resolveSeriesGroup(
    seriesId: number,
    seerrUserId: number | null,
    failedSources: readonly string[],
    items: { job: JobRow; ep: EpisodeRow }[],
  ): Promise<void> {
    const series = this.library.series.get(seriesId);
    if (!series) return;
    let meta: SeriesMeta | null;
    try {
      meta = await this.seriesMeta(series);
    } catch (err) {
      for (const { job } of items) this.fail(job, `Metadaten nicht abrufbar: ${errMsg(err)}`, { expectFrom: 'searching' });
      return;
    }
    if (!meta) {
      for (const { job } of items) this.fail(job, `TMDB kennt die Serie "${series.title}" nicht`, { expectFrom: 'searching' });
      return;
    }
    const category = this.seriesCategory(series);
    const langs = this.langsFor(category, seerrUserId, series.qualityProfileId);
    const pinned = profileLanguage(series.qualityProfileId);
    const plan = this.plan('series', series.id, failedSources);
    if (!plan.length) {
      for (const { job } of items) this.searchMissed(job, 'Keine Quelle aktiviert', true);
      return;
    }
    const excludeSites = this.excludeSites(failedSources);
    let remaining = [...items];
    const reasons = new Map<number, string[]>(items.map(({ job }) => [job.id, []]));
    const definitive = new Set<number>();
    for (const { adapter, override } of plan) {
      if (!remaining.length) break;
      const episodes: EpisodeWanted[] = remaining.map(({ ep }) => ({
        episodeId: ep.id,
        seasonNumber: ep.seasonNumber,
        episodeNumber: ep.episodeNumber,
        absoluteEpisodeNumber: ep.absoluteEpisodeNumber,
      }));
      let result: Map<number, Resolution>;
      try {
        result = await adapter.resolveEpisodes({ series, meta, category, langs, episodes, override, excludeSites });
      } catch (err) {
        for (const { job } of remaining) reasons.get(job.id)!.push(`${adapter.name}: Fehler: ${errMsg(err)}`);
        continue;
      }
      const next: typeof remaining = [];
      for (const item of remaining) {
        const res = result.get(item.ep.id);
        if (res?.status === 'found' && (!pinned || res.language === pinned)) {
          this.found(item.job, adapter.name, res);
          continue;
        }
        definitive.add(item.job.id);
        const reason = !res ? 'Episode nicht gefunden' : res.status === 'found' ? wrongLanguageReason(pinned!, res.language) : res.reason;
        reasons.get(item.job.id)!.push(`${adapter.name}: ${reason}`);
        next.push(item);
      }
      remaining = next;
    }
    for (const { job } of remaining) this.searchMissed(job, reasons.get(job.id)!.join('; '), definitive.has(job.id));
  }

  // ================================================================ phase: enqueue

  private requestFor(job: JobRow): DownloadRequest | string {
    if (!job.sourceRef || !job.language) return 'Keine Quellen-Referenz gespeichert';
    let title: string;
    let root: string;
    if (job.kind === 'movie') {
      const m = job.movieId !== null ? this.library.movies.get(job.movieId) : null;
      if (!m) return 'Film nicht mehr in der Bibliothek';
      title = m.year ? `${m.title} (${m.year})` : m.title;
      root = m.rootFolderPath;
    } else {
      const ep = job.episodeId !== null ? this.library.series.episode(job.episodeId) : null;
      const s = ep ? this.library.series.get(ep.seriesId) : null;
      if (!ep || !s) return 'Episode nicht mehr in der Bibliothek';
      title = `${s.title} S${pad(ep.seasonNumber)}E${pad(ep.episodeNumber)}`;
      root = s.rootFolderPath;
    }
    return { jobId: job.id, ref: job.sourceRef, language: job.language, title, tempDir: path.join(root, TEMP_DIR_NAME) };
  }

  /** Hands jobs to their source; `from` is the state the jobs are expected to be in. */
  private async enqueueJobs(jobs: JobRow[], message: string): Promise<void> {
    const bySource = new Map<SourceName, { job: JobRow; req: DownloadRequest }[]>();
    for (const job of jobs) {
      const adapter = job.source ? this.adapter(job.source) : undefined;
      if (!adapter) {
        this.fail(job, `Quelle ${job.source ?? '?'} nicht verfügbar`);
        continue;
      }
      const req = this.requestFor(job);
      if (typeof req === 'string') {
        this.fail(job, req);
        continue;
      }
      const list = bySource.get(adapter.name) ?? [];
      list.push({ job, req });
      bySource.set(adapter.name, list);
    }
    for (const [name, list] of bySource) {
      const adapter = this.adapter(name)!;
      let result: Map<number, { ok: true; downloadId: string } | { ok: false; error: string }>;
      try {
        result = await adapter.enqueue(list.map((x) => x.req));
      } catch (err) {
        for (const { job } of list) this.fail(job, `${name}: Übergabe fehlgeschlagen: ${errMsg(err)}`);
        continue;
      }
      for (const { job } of list) {
        const r = result.get(job.id);
        if (r?.ok) {
          this.jobs.transition(job.id, 'queued', `${message} (${name})`, { downloadId: r.downloadId, lastError: null, etaAt: null }, job.state);
        } else {
          this.downloadFailed(job, `${name}: ${r ? r.error : 'keine Antwort auf Download-Auftrag'}`);
        }
      }
    }
  }

  private async phaseEnqueue(): Promise<void> {
    const found = this.jobs.byStates(['found']);
    if (found.length) await this.enqueueJobs(found, 'An Quelle übergeben');
  }

  // ================================================================ phase: poll + import

  private async phasePoll(): Promise<void> {
    const targets = this.jobs
      .byStates(['queued', 'downloading', 'importing'])
      .filter((j) => j.downloadId && j.source)
      .map((job) => ({ job, downloadId: job.downloadId! }));
    const bySource = new Map<SourceName, PollTarget[]>();
    for (const t of targets) {
      const list = bySource.get(t.job.source!) ?? [];
      list.push(t);
      bySource.set(t.job.source!, list);
    }
    for (const [name, list] of bySource) {
      const adapter = this.adapter(name);
      if (!adapter) continue;
      let statuses: Map<string, DownloadStatus>;
      try {
        statuses = await adapter.poll([...new Set(list.map((t) => t.downloadId))]);
      } catch (err) {
        this.log.warn(`Polling ${name} failed, keeping job states: ${errMsg(err)}`);
        continue;
      }
      const reEnqueue: JobRow[] = [];
      for (const { job, downloadId } of list) {
        const st = statuses.get(downloadId) ?? { state: 'unknown' as const };
        try {
          if (st.state === 'unknown') reEnqueue.push(job);
          else await this.applyStatus(job, st);
        } catch (err) {
          this.log.error(`Applying status for job ${job.id} failed`, err);
        }
      }
      if (reEnqueue.length) {
        // Not an attempt: the source simply forgot the download (restart).
        for (const job of reEnqueue) {
          if (job.state === 'importing') this.jobs.transition(job.id, 'queued', 'Quelle kennt den Download nicht mehr', {}, 'importing');
        }
        const fresh = reEnqueue.map((j) => this.jobs.get(j.id)).filter((j): j is JobRow => !!j && (j.state === 'queued' || j.state === 'downloading') && !this.wrongLanguage(j));
        await this.enqueueJobs(fresh, 'Download neu eingereiht');
      }
    }
  }

  private progressPatch(st: DownloadStatus): JobPatch {
    const patch: JobPatch = {};
    if (st.bytesTotal != null && st.bytesTotal > 0) {
      patch.bytesTotal = st.bytesTotal;
      patch.bytesDone = st.bytesDone ?? 0;
    } else if (st.progress != null) {
      patch.bytesTotal = SYNTHETIC_ITEM_BYTES;
      patch.bytesDone = Math.round(Math.max(0, Math.min(1, st.progress)) * SYNTHETIC_ITEM_BYTES);
    }
    patch.etaAt = st.etaSeconds != null && st.etaSeconds >= 0 ? this.nowIso(st.etaSeconds * 1000) : null;
    return patch;
  }

  private async applyStatus(job: JobRow, st: DownloadStatus): Promise<void> {
    switch (st.state) {
      case 'queued':
        if (job.state !== 'importing') this.jobs.update(job.id, this.progressPatch(st));
        return;
      case 'downloading':
        if (job.state === 'queued') this.jobs.transition(job.id, 'downloading', 'Download läuft', this.progressPatch(st), 'queued');
        else if (job.state === 'downloading') this.jobs.update(job.id, this.progressPatch(st));
        return;
      case 'failed':
        if (job.state === 'importing') return;
        if (st.cancelled) this.fail(job, st.error || 'Download abgebrochen');
        else this.downloadFailed(job, st.error || 'Download fehlgeschlagen');
        return;
      case 'completed': {
        if (!st.filePath) {
          this.fail(job, 'Download fertig, aber kein Dateipfad gemeldet');
          return;
        }
        let cur: JobRow | null = job;
        if (job.state !== 'importing') {
          const p = this.progressPatch(st);
          cur = this.jobs.transition(job.id, 'importing', 'Download fertig, Import läuft', { ...p, bytesDone: p.bytesTotal ?? job.bytesTotal, etaAt: null }, job.state);
        }
        if (!cur) return;
        await this.runImport(cur, st.filePath, { relativePath: st.relativePath ?? null, verified: st.fileVerified !== false });
        return;
      }
      default:
        return;
    }
  }

  private async runImport(job: JobRow, filePath: string, opts: ImportOptions = {}): Promise<void> {
    const res = await this.importer.importFile(job, filePath, opts);
    if (res.ok) {
      this.jobs.transition(job.id, 'imported', `Importiert: ${res.path}`, { lastError: null, nextAttemptAt: null, etaAt: null }, 'importing');
    } else {
      this.fail(job, res.error, { retryable: res.retryable, expectFrom: 'importing' });
    }
  }
}
