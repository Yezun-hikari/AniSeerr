/**
 * Test harness for jobs/importer tests (a *.test.ts file so it stays out of the build; imported by
 * the other test files). In-memory DB, real Library + SettingsStore, scriptable fake sources.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { openDatabase, type Db } from '../core/db.ts';
import { SettingsStore } from '../core/settings.ts';
import type {
  Candidate,
  ConnectionTest,
  DownloadRequest,
  DownloadStatus,
  EnqueueResult,
  MovieWanted,
  Resolution,
  SeriesWanted,
  SourceAdapter,
} from '../domain/contracts.ts';
import type { JobRow, MediaCategory, SourceName, SourceRef } from '../domain/types.ts';
import { createLibrary, type Library } from '../library/index.ts';
import { imdbIdForFile } from '../sources/aniworld/files.ts';
import { FakeMetadata, FRIEREN, SPIRITED, silentLog } from '../../test/fixtures/arr/fakes.ts';
import { JobEngine } from './engine.ts';
import { canTransition } from './stateMachine.ts';

const NOT_FOUND: Resolution = { status: 'not_found', reason: 'nichts', candidates: [] };

export function movieRef(source: SourceName, n = 1): SourceRef {
  return source === 'xtream'
    ? { source: 'xtream', kind: 'movie', streamId: 100 + n, containerExtension: 'mkv' }
    : { source: 'aniworld', kind: 'movie', site: 'aniworld', seriesUrl: 'https://aniworld.to/anime/stream/x', episodeUrl: `https://aniworld.to/anime/stream/x/filme/film-${n}` };
}

export function episodeRef(source: SourceName, season: number, episode: number): SourceRef {
  return source === 'xtream'
    ? { source: 'xtream', kind: 'episode', seriesId: 9, episodeId: `${season}0${episode}`, containerExtension: 'mp4' }
    : {
        source: 'aniworld',
        kind: 'episode',
        site: 'aniworld',
        seriesUrl: 'https://aniworld.to/anime/stream/frieren',
        episodeUrl: `https://aniworld.to/anime/stream/frieren/staffel-${season}/episode-${episode}`,
        siteSeason: season,
        siteEpisode: episode,
      };
}

export class FakeSource implements SourceAdapter {
  enabled = true;
  seq = 0;
  movieFn: (w: MovieWanted) => Resolution = () => NOT_FOUND;
  episodesFn: (w: SeriesWanted) => Map<number, Resolution> = (w) => new Map(w.episodes.map((e) => [e.episodeId, NOT_FOUND]));
  enqueueFn: (r: DownloadRequest) => EnqueueResult = (r) => ({ ok: true, downloadId: `${this.name}-${r.jobId}-${++this.seq}` });
  /** Ids this source handed out; others poll as 'unknown'. */
  issued = new Set<string>();
  statuses = new Map<string, DownloadStatus>();
  pollError: Error | null = null;
  movieWanted: MovieWanted[] = [];
  seriesWanted: SeriesWanted[] = [];
  enqueued: DownloadRequest[] = [];
  polled: string[][] = [];
  cancelled: string[] = [];
  candidateList: Candidate[] = [];
  connection: ConnectionTest = { ok: true, message: 'ok' };

  constructor(readonly name: SourceName) {}

  isEnabled() {
    return this.enabled;
  }
  async resolveMovie(w: MovieWanted) {
    this.movieWanted.push(w);
    return this.movieFn(w);
  }
  async resolveEpisodes(w: SeriesWanted) {
    this.seriesWanted.push(w);
    return this.episodesFn(w);
  }
  async searchCandidates(_kind: 'movie' | 'series', _term: string, _category: MediaCategory) {
    return this.candidateList;
  }
  async enqueue(reqs: DownloadRequest[]) {
    this.enqueued.push(...reqs);
    const out = new Map(reqs.map((r) => [r.jobId, this.enqueueFn(r)]));
    for (const r of out.values()) if (r.ok) this.issued.add(r.downloadId);
    return out;
  }
  async poll(ids: string[]) {
    this.polled.push(ids);
    if (this.pollError) throw this.pollError;
    return new Map(
      ids.map((id): [string, DownloadStatus] => [id, this.statuses.get(id) ?? (this.issued.has(id) ? { state: 'queued' } : { state: 'unknown' })]),
    );
  }
  /** Simulates a source restart: all download ids are forgotten. */
  forget() {
    this.issued.clear();
    this.statuses.clear();
  }
  async cancel(id: string) {
    this.cancelled.push(id);
  }
  async testConnection() {
    return this.connection;
  }
  imdbIdForFile(p: string) {
    return this.name === 'aniworld' ? imdbIdForFile(p) : null;
  }
}

export interface Harness {
  db: Db;
  base: string;
  animeRoot: string;
  moviesRoot: string;
  settings: SettingsStore;
  library: Library;
  metadata: FakeMetadata;
  xtream: FakeSource;
  aniworld: FakeSource;
  engine: JobEngine;
  /** Lines the engine passed to its notifier. */
  notified: string[];
  clock: { t: Date };
  advance(ms: number): void;
  addMovie(): Promise<number>;
  addSeries(seasons?: { seasonNumber: number; monitored: boolean }[]): Promise<number>;
  episodeId(season: number, episode: number): number;
  /** Writes a fake download file and returns its path. */
  file(rel: string, content?: string): string;
  cleanup(): void;
}

export async function harness(): Promise<Harness> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'aniseerr-jobs-'));
  const animeRoot = path.join(base, 'anime');
  const moviesRoot = path.join(base, 'movies');
  fs.mkdirSync(animeRoot);
  fs.mkdirSync(moviesRoot);
  const db = openDatabase(':memory:');
  const settings = new SettingsStore(db, {});
  const metadata = new FakeMetadata();
  const library = createLibrary(db, { metadata, log: silentLog });
  library.rootFolders.seedDefaults([
    { path: moviesRoot, kind: 'movie' },
    { path: animeRoot, kind: 'anime' },
  ]);
  const clock = { t: new Date('2026-11-30T10:00:00.000Z') };
  const xtream = new FakeSource('xtream');
  const aniworld = new FakeSource('aniworld');
  const notified: string[] = [];
  const notifier = { notify: (line: string) => void notified.push(line) };
  const engine = new JobEngine({ db, settings, library, metadata, sources: [xtream, aniworld], log: silentLog, now: () => clock.t, notifier });
  let seriesId = 0;
  return {
    db,
    base,
    animeRoot,
    moviesRoot,
    settings,
    library,
    metadata,
    xtream,
    aniworld,
    engine,
    notified,
    clock,
    advance(ms) {
      clock.t = new Date(clock.t.getTime() + ms);
    },
    async addMovie() {
      const m = await library.service.addMovie({
        meta: SPIRITED,
        rootFolderPath: animeRoot,
        isAnime: true,
        monitored: true,
        minimumAvailability: 'released',
        qualityProfileId: 1,
        tags: [],
      });
      return m.id;
    },
    async addSeries(seasons = [{ seasonNumber: 1, monitored: true }]) {
      const s = await library.service.addSeries({
        tvdbId: FRIEREN.tvdbId!,
        meta: FRIEREN,
        rootFolderPath: animeRoot,
        seriesType: 'anime',
        isAnime: true,
        monitored: true,
        seasonFolder: true,
        monitorNewItems: 'all',
        qualityProfileId: 1,
        tags: [],
        seasons,
      });
      seriesId = s.id;
      return s.id;
    },
    episodeId(season, episode) {
      const e = library.series.episodes(seriesId, season).find((x) => x.episodeNumber === episode);
      if (!e) throw new Error(`no episode ${season}x${episode}`);
      return e.id;
    },
    file(rel, content = 'video-data') {
      const p = path.join(base, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content);
      return p;
    },
    cleanup() {
      fs.rmSync(base, { recursive: true, force: true });
    },
  };
}

/** Every job's event chain is a valid path through the state machine ending in its current state. */
export function expectValidHistory(h: Harness): void {
  for (const job of h.engine.jobs.all() as JobRow[]) {
    const events = h.engine.jobs.events(job.id);
    expect(events[0]?.fromState, `job ${job.id}`).toBeNull();
    expect(events[0]?.toState).toBe('requested');
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.fromState, `job ${job.id} event ${i}`).toBe(events[i - 1]!.toState);
      expect(canTransition(events[i]!.fromState!, events[i]!.toState), `${events[i]!.fromState}→${events[i]!.toState}`).toBe(true);
    }
    expect(events.at(-1)!.toState).toBe(job.state);
  }
}

it('harness builds', async () => {
  const h = await harness();
  expect(h.engine.jobs.all()).toEqual([]);
  h.cleanup();
});
