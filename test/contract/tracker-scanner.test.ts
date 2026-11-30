/**
 * (e) Download tracker: S18/R14 POST /command RefreshMonitoredDownloads → S19/R15 GET /queue?includeEpisode=true
 *     (seerr@f9be068 server/lib/downloadtracker.ts:L67-L222, server/api/servarr/base.ts:L164-L182)
 * (f) Scanner: GET /movie and GET /series after files exist, decision logic ported from
 *     server/lib/scanners/{radarr,sonarr}/index.ts + baseScanner.ts (see seerr-port.ts).
 * (g) Availability sync with files (availabilitySync.ts:L693-L897).
 *
 * Job rows are put into queue states directly in the DB (the engine runs without background timers),
 * so JobEngine.queue() and the arr queue mapping are exercised without a real source.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, type Harness } from './harness.ts';
import {
  existsInSonarr,
  MediaStatus,
  progressPercent,
  radarrApi,
  radarrScanNewMedia,
  sonarrApi,
  sonarrScanNewMedia,
  trackRadarr,
  trackSonarr,
  type QueueItem,
} from './seerr-port.ts';

let h: Harness;
let seriesId = 0;
let movieId = 0;
const TMDB_SEASONS = (
  JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, 'fixtures/tmdb/tv-800001.json'), 'utf8')) as {
    seasons: { season_number: number; episode_count: number }[];
  }
).seasons;

beforeAll(async () => {
  h = await startHarness();
  const series = await sonarrApi.addSeries(h.sonarr, {
    profileId: 1,
    rootFolderPath: h.roots.anime,
    title: 'Contract Anime',
    tvdbid: 900001,
    seasons: [1, 2],
    seasonFolder: true,
    seriesType: 'anime',
    tags: [],
    monitored: true,
    monitorNewItems: 'all',
    searchNow: true,
  });
  seriesId = series.series.id!;
  const movie = await radarrApi.addMovie(h.radarr, {
    profileId: 1,
    qualityProfileId: 1,
    rootFolderPath: h.roots.movies,
    minimumAvailability: 'released',
    title: 'Contract Movie',
    tmdbId: 700001,
    year: 2010,
    monitored: true,
    tags: [],
    searchNow: true,
  });
  movieId = movie.movie.id;
});
afterAll(async () => {
  await h.close();
});

type JobRow = { id: number; episode_id: number | null; movie_id: number | null };
const episodeJobs = () =>
  h.app.db
    .prepare('SELECT j.id, j.episode_id, j.movie_id FROM jobs j JOIN episodes e ON e.id = j.episode_id ORDER BY e.season_number, e.episode_number')
    .all() as JobRow[];

function setJob(id: number, patch: { state: string; bytesTotal?: number | null; bytesDone?: number | null; etaAt?: string | null; downloadId?: string | null; source?: string }) {
  h.app.db
    .prepare('UPDATE jobs SET state = ?, bytes_total = ?, bytes_done = ?, eta_at = ?, download_id = ?, source = ? WHERE id = ?')
    .run(patch.state, patch.bytesTotal ?? null, patch.bytesDone ?? null, patch.etaAt ?? null, patch.downloadId ?? null, patch.source ?? 'xtream', id);
}

function addEpisodeFile(season: number, episode: number) {
  const ep = h.app.library.series.episodes(seriesId, season).find((e) => e.episodeNumber === episode)!;
  const s = h.app.library.series.get(seriesId)!;
  const dir = path.join(s.path, `Season ${String(season).padStart(2, '0')}`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `S${season}E${episode}.mkv`);
  fs.writeFileSync(file, 'x'.repeat(100));
  h.app.library.files.setEpisodeFile(ep.id, { path: file, relativePath: path.relative(s.path, file), size: 100, source: 'aniworld', language: 'German Sub' });
  h.app.db.prepare("UPDATE jobs SET state = 'imported' WHERE episode_id = ?").run(ep.id);
}

describe('(e) download tracker', () => {
  it('Sonarr: queued/downloading/importing jobs appear with the fields Seerr reads', async () => {
    const jobs = episodeJobs();
    expect(jobs).toHaveLength(5); // S1E1-3, S2E1-2 (aired, monitored, searchForMissingEpisodes)
    const eta = new Date(Date.now() + 5 * 60_000).toISOString();
    setJob(jobs[0]!.id, { state: 'downloading', bytesTotal: 1000, bytesDone: 250, etaAt: eta, downloadId: 'xt-1' });
    setJob(jobs[1]!.id, { state: 'queued', downloadId: 'xt-2' });
    setJob(jobs[2]!.id, { state: 'importing', bytesTotal: 500, bytesDone: 500, downloadId: 'aw-3', source: 'aniworld' });

    const items = await trackSonarr(h.sonarr);
    // Seerr's call order: POST /command (awaited) then GET /queue?includeEpisode=true without paging
    const calls = h.sonarr.log.slice(-2);
    expect(calls[0]!.method).toBe('POST');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ name: 'RefreshMonitoredDownloads' });
    const q = new URL(calls[1]!.url);
    expect(q.pathname).toBe('/sonarr/api/v3/queue');
    expect(q.searchParams.get('includeEpisode')).toBe('true');
    expect(q.searchParams.has('page')).toBe(false);

    expect(items).toHaveLength(3);
    for (const it of items) {
      expect(it.externalId).toBe(seriesId); // must equal media.externalServiceId (Media.ts:L429-L482)
      expect(typeof it.size).toBe('number');
      expect(typeof it.sizeLeft).toBe('number');
      expect(typeof it.title).toBe('string');
      expect(typeof it.downloadId).toBe('string');
      expect(it.downloadId.length).toBeGreaterThan(0);
      expect(['queued', 'downloading', 'completed']).toContain(it.status);
      expect(it.episode?.seasonNumber).toBe(1);
    }
    const downloading = items.find((i) => i.downloadId === 'xt-1')!;
    expect(downloading.status).toBe('downloading');
    expect(downloading.size).toBe(1000);
    expect(downloading.sizeLeft).toBe(750);
    expect(progressPercent(downloading)).toBe(25);
    expect(downloading.episode?.episodeNumber).toBe(1);
    expect(Number.isNaN(downloading.estimatedCompletionTime.getTime())).toBe(false);
    expect(Math.abs(downloading.estimatedCompletionTime.getTime() - Date.parse(eta))).toBeLessThan(2000);
    expect(downloading.timeLeft).toMatch(/^(\d+\.)?\d{2}:\d{2}:\d{2}$/);

    const queued = items.find((i) => i.downloadId === 'xt-2')!;
    expect(queued.status).toBe('queued');
    expect(progressPercent(queued)).toBe(0);
    // No ETA known → field omitted (null) like Sonarr; Seerr gets an Invalid Date that the UI hides
    // (DownloadBlock/index.tsx:L77 checks truthiness after JSON round trip → null).
    expect(Number.isNaN(queued.estimatedCompletionTime.getTime())).toBe(true);

    const importing = items.find((i) => i.downloadId === 'aw-3')!;
    expect(importing.status).toBe('completed');
    expect(importing.sizeLeft).toBe(0);
    expect(progressPercent(importing)).toBe(100);
  });

  it('Sonarr: queue item JSON shape (raw)', async () => {
    const { data } = await h.sonarr.get<{ page: number; pageSize: number; totalRecords: number; records: QueueItem[] }>('/queue', {
      params: { includeEpisode: true },
    });
    expect(data.page).toBe(1);
    expect(data.totalRecords).toBe(3);
    const rec = data.records.find((r) => r.downloadId === 'xt-1')!;
    expect(rec).toMatchObject({ seriesId, status: 'downloading', trackedDownloadStatus: 'ok', trackedDownloadState: 'downloading', protocol: 'unknown' });
    expect(typeof rec.id).toBe('number');
    expect(rec.episodeId).toBe(rec.episode!.id);
    expect(rec.episode).toMatchObject({ seriesId, seasonNumber: 1, episodeNumber: 1 });
    // estimatedCompletionTime in Sonarr's STJUtcConverter format (no fractional seconds)
    expect(rec.estimatedCompletionTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    // Without includeEpisode no embedded episode (QueueResource.cs:L75)
    const plain = await h.sonarr.get<{ records: QueueItem[] }>('/queue');
    expect(plain.data.records.every((r) => r.episode === undefined)).toBe(true);
  });

  it('Sonarr: all records come back on page 1 although Seerr sends no pageSize (more than 10 items)', async () => {
    const eps = h.app.library.series.episodes(seriesId);
    const now = new Date().toISOString();
    const ins = h.app.db.prepare(
      "INSERT INTO jobs (kind, episode_id, state, source, download_id, bytes_total, bytes_done, created_at, updated_at) VALUES ('episode', ?, 'downloading', 'xtream', ?, 100, 10, ?, ?)",
    );
    for (let i = 0; i < 9; i++) ins.run(eps[1 + (i % 5)]!.id, `extra-${i}`, now, now);
    const items = await trackSonarr(h.sonarr);
    expect(items.length).toBe(12);
    h.app.db.prepare("DELETE FROM jobs WHERE download_id LIKE 'extra-%'").run();
  });

  it('Radarr: downloading movie job → movieId matches externalServiceId; GET /queue?includeEpisode=true is ignored by Radarr', async () => {
    const job = h.app.db.prepare('SELECT id FROM jobs WHERE movie_id = ?').get(movieId) as { id: number };
    setJob(job.id, { state: 'downloading', bytesTotal: 4000, bytesDone: 1000, etaAt: new Date(Date.now() + 90_000).toISOString(), downloadId: 'mv-1' });
    const items = await trackRadarr(h.radarr);
    expect(items).toHaveLength(1);
    const [m] = items;
    expect(m!.externalId).toBe(movieId);
    expect(m!.status).toBe('downloading');
    expect(m!.size).toBe(4000);
    expect(m!.sizeLeft).toBe(3000);
    expect(progressPercent(m!)).toBe(25);
    expect(Number.isNaN(m!.estimatedCompletionTime.getTime())).toBe(false);
    expect(m!.title).toContain('Contract Movie');
    expect(m!.downloadId).toBe('mv-1');
  });

  it('RefreshMonitoredDownloads answers 201 with a command resource (Seerr awaits it; a failure would skip the queue)', async () => {
    for (const api of [h.sonarr, h.radarr]) {
      const r = await api.post<{ id: number; name: string; status: string }>('/command', { name: 'RefreshMonitoredDownloads' });
      expect(r.status).toBe(201);
      expect(r.data).toMatchObject({ name: 'RefreshMonitoredDownloads' });
      expect(r.data.id).toBeGreaterThan(0);
    }
  });
});

describe('(f) scanners', () => {
  it('Radarr scan: monitored without file → PROCESSING; with file → AVAILABLE; slug/id stored', async () => {
    let [movie] = await radarrApi.getMovies(h.radarr);
    expect(radarrScanNewMedia(movie!)).toEqual({ status: MediaStatus.PROCESSING, externalServiceId: movieId, externalServiceSlug: '700001' });

    const m = h.app.library.movies.get(movieId)!;
    fs.mkdirSync(m.path, { recursive: true });
    const file = path.join(m.path, 'movie.mkv');
    fs.writeFileSync(file, 'x');
    h.app.library.files.setMovieFile(movieId, { path: file, relativePath: 'movie.mkv', size: 1, source: 'xtream', language: 'German Dub' });
    h.app.db.prepare("UPDATE jobs SET state = 'imported' WHERE movie_id = ?").run(movieId);

    [movie] = await radarrApi.getMovies(h.radarr);
    expect(movie!.hasFile).toBe(true);
    expect(radarrScanNewMedia(movie!)?.status).toBe(MediaStatus.AVAILABLE);
    // download tracker: imported job leaves the queue
    expect(await trackRadarr(h.radarr)).toEqual([]);
  });

  it('Radarr scan: unmonitored without file → not stored', async () => {
    const [movie] = await radarrApi.getMovies(h.radarr);
    expect(radarrScanNewMedia({ ...movie!, hasFile: false, monitored: false })).toBeNull();
  });

  it('Sonarr scan: no files yet → seasons PROCESSING, show PROCESSING', async () => {
    const [series] = await sonarrApi.getSeries(h.sonarr);
    const res = sonarrScanNewMedia(series!, TMDB_SEASONS);
    expect(res.externalServiceId).toBe(seriesId);
    expect(res.externalServiceSlug).toBe('contract-anime');
    expect(res.seasons.get(1)).toBe(MediaStatus.PROCESSING);
    expect(res.seasons.get(2)).toBe(MediaStatus.PROCESSING);
    expect(res.status).toBe(MediaStatus.PROCESSING);
  });

  it('Sonarr scan: season 1 complete, season 2 partly → S1 AVAILABLE, S2 PARTIALLY_AVAILABLE, show PARTIALLY_AVAILABLE', async () => {
    addEpisodeFile(1, 1);
    addEpisodeFile(1, 2);
    addEpisodeFile(1, 3);
    addEpisodeFile(2, 1);
    const [series] = await sonarrApi.getSeries(h.sonarr);
    const s1 = series!.seasons.find((s) => s.seasonNumber === 1)!;
    expect(s1.statistics).toMatchObject({ episodeFileCount: 3, totalEpisodeCount: 3 });
    const res = sonarrScanNewMedia(series!, TMDB_SEASONS);
    expect(res.seasons.get(1)).toBe(MediaStatus.AVAILABLE);
    expect(res.seasons.get(2)).toBe(MediaStatus.PARTIALLY_AVAILABLE);
    expect(res.status).toBe(MediaStatus.PARTIALLY_AVAILABLE);
  });

  it('Sonarr scan: all regular seasons complete → show AVAILABLE (season 0 without file does not matter)', async () => {
    addEpisodeFile(2, 2);
    const [series] = await sonarrApi.getSeries(h.sonarr);
    const res = sonarrScanNewMedia(series!, TMDB_SEASONS);
    expect(res.seasons.get(2)).toBe(MediaStatus.AVAILABLE);
    expect(res.status).toBe(MediaStatus.AVAILABLE);
    expect(await trackSonarr(h.sonarr)).toEqual([]);
  });

  it('(g) availability sync: series with files exists, seasons 1 and 2 exist', async () => {
    const r = await existsInSonarr(h.sonarr, { tvdbId: 900001, externalServiceId: seriesId, availableSeasons: [1, 2] });
    expect(r.exists).toBe(true);
    expect([...r.seasons.keys()]).toEqual([1, 2]);
  });
});
