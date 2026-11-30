import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, type Db } from '../../core/db.ts';
import { setLogLevel, setLogSink } from '../../core/logger.ts';
import { settingsSchema, type Settings } from '../../core/settings.ts';
import type { DownloadRequest, DownloadStatus } from '../../domain/contracts.ts';
import type { XtreamEpisodeRef, XtreamMovieRef } from '../../domain/types.ts';
import { PASS, USER, fixture, startFakeXtream, type FakeXtream } from '../../../test/fixtures/xtream/fake-server.ts';
import { XtreamAdapter } from './adapter.ts';
import { downloadIdFor } from './downloader.ts';

const MB = 1024 * 1024;
let server: FakeXtream;
let db: Db;
let settings: Settings;
let adapter: XtreamAdapter;
let tmp: string;

beforeAll(async () => {
  server = await startFakeXtream();
});
afterAll(async () => {
  await server.close();
});

beforeEach(() => {
  db = openDatabase(':memory:');
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xtream-dl-'));
  settings = settingsSchema.parse({
    xtreamUrl: server.url,
    xtreamUsername: USER,
    xtreamPassword: PASS,
    xtreamUserAgent: 'TestAgent/1.0',
  });
  adapter = new XtreamAdapter(
    db,
    { get: () => settings },
    { client: { retries: 0 }, downloader: { retryDelaysMs: [10, 10, 10], idleTimeoutMs: 2000, connectionInfoTtlMs: 0 } },
  );
  server.files.clear();
  server.streamRequests.length = 0;
  server.apiCalls.length = 0;
  server.maxOpen = 0;
  server.open.clear();
  server.api.set('auth', fixture('auth.json'));
});
afterEach(async () => {
  await adapter.stop();
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const data = (size: number, seed = 1) => {
  const b = crypto.createHash('sha256').update(String(seed)).digest();
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) out[i] = b[i % b.length]! ^ (i & 0xff);
  return out;
};

const movieRef = (streamId: number, ext = 'mkv'): XtreamMovieRef => ({
  source: 'xtream',
  kind: 'movie',
  streamId,
  containerExtension: ext,
});
const req = (jobId: number, ref: XtreamMovieRef | XtreamEpisodeRef): DownloadRequest => ({
  jobId,
  ref,
  language: 'German Dub',
  title: `job ${jobId}`,
  tempDir: tmp,
});

async function enqueueOne(jobId: number, ref: XtreamMovieRef | XtreamEpisodeRef): Promise<string> {
  const r = (await adapter.enqueue([req(jobId, ref)])).get(jobId);
  if (!r?.ok) throw new Error(`enqueue failed: ${r?.error}`);
  return r.downloadId;
}

async function waitFor(id: string, pred: (s: DownloadStatus) => boolean, timeoutMs = 10_000): Promise<DownloadStatus> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const s = (await adapter.poll([id])).get(id)!;
    if (pred(s)) return s;
    if (Date.now() > end) throw new Error(`timeout, last status ${JSON.stringify(s)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const finished = (s: DownloadStatus) => s.state === 'completed' || s.state === 'failed';

describe('downloads', () => {
  it('downloads with Content-Length, probes Range, sends the User-Agent', async () => {
    const body = data(3 * MB);
    server.files.set('movie:101', { data: body });
    const id = await enqueueOne(1, movieRef(101));
    expect(id).toBe(downloadIdFor(1, movieRef(101)));
    expect(id).toMatch(/^xtream:1:[0-9a-f]{10}$/);
    const s = await waitFor(id, finished);
    expect(s).toMatchObject({ state: 'completed', bytesTotal: body.length, bytesDone: body.length });
    expect(s.filePath).toBe(path.join(tmp, 'xtream-movie-101.mkv'));
    expect(fs.readFileSync(s.filePath!).equals(body)).toBe(true);
    expect(fs.existsSync(`${s.filePath}.part`)).toBe(false);
    expect(server.streamRequests.map((r) => r.range)).toEqual(['bytes=0-1', null]);
    expect(server.streamRequests.every((r) => r.userAgent === 'TestAgent/1.0')).toBe(true);
    expect(server.streamRequests[0]?.path).toBe(`/movie/${USER}/${PASS}/101.mkv`);
  });

  it('enqueue is idempotent for the same job + ref', async () => {
    server.files.set('movie:101', { data: data(2 * MB) });
    const a = await enqueueOne(1, movieRef(101));
    const b = await enqueueOne(1, movieRef(101));
    expect(a).toBe(b);
    await waitFor(a, finished);
  });

  it('resumes an existing .part via Range', async () => {
    const body = data(3 * MB, 2);
    server.files.set('movie:102', { data: body });
    fs.writeFileSync(path.join(tmp, 'xtream-movie-102.mp4.part'), body.subarray(0, MB));
    const id = await enqueueOne(2, movieRef(102, 'mp4'));
    const s = await waitFor(id, finished);
    expect(s.state).toBe('completed');
    expect(fs.readFileSync(s.filePath!).equals(body)).toBe(true);
    expect(server.streamRequests.map((r) => r.range)).toEqual(['bytes=0-1', `bytes=${MB}-`]);
  });

  it('restarts from 0 when the server has no Range support', async () => {
    const body = data(2 * MB, 3);
    server.files.set('movie:103', { data: body, range: false });
    fs.writeFileSync(path.join(tmp, 'xtream-movie-103.mkv.part'), Buffer.alloc(MB, 7));
    const id = await enqueueOne(3, movieRef(103));
    const s = await waitFor(id, finished);
    expect(s.state).toBe('completed');
    expect(fs.readFileSync(s.filePath!).equals(body)).toBe(true);
    // the 200 answer to the probe is used as the download itself
    expect(server.streamRequests).toHaveLength(1);
  });

  it('retries a dropped connection and resumes', async () => {
    const body = data(3 * MB, 4);
    server.files.set('movie:104', { data: body, dropAfterBytes: MB, dropTimes: 1 });
    const id = await enqueueOne(4, movieRef(104));
    const s = await waitFor(id, finished);
    expect(s.state).toBe('completed');
    expect(fs.readFileSync(s.filePath!).equals(body)).toBe(true);
    expect(server.streamRequests.some((r) => r.range && r.range !== 'bytes=0-1' && r.range.startsWith('bytes='))).toBe(true);
  });

  it('follows redirects (CDN)', async () => {
    const body = data(MB + 5, 5);
    server.files.set('movie:105', { data: body, redirect: true });
    const s = await waitFor(await enqueueOne(5, movieRef(105)), finished);
    expect(s.state).toBe('completed');
    expect(server.streamRequests.some((r) => r.path.startsWith('/cdn/'))).toBe(true);
  });

  it('fails clearly on an HTML error page', async () => {
    server.files.set('movie:106', { data: Buffer.from('<html><body>Account expired</body></html>'), contentType: 'text/html' });
    const s = await waitFor(await enqueueOne(6, movieRef(106)), finished);
    expect(s.state).toBe('failed');
    expect(s.error).toMatch(/HTML page instead of the video/);
    expect(fs.readdirSync(tmp)).toEqual([]);
  });

  it('detects HTML bodies served with a video content type and empty files', async () => {
    server.files.set('movie:107', { data: Buffer.from('<!DOCTYPE html><html>blocked</html>') });
    const s = await waitFor(await enqueueOne(7, movieRef(107)), finished);
    expect(s).toMatchObject({ state: 'failed' });
    expect(s.error).toMatch(/error page/);
    server.files.set('movie:108', { data: Buffer.alloc(0), range: false });
    const e = await waitFor(await enqueueOne(8, movieRef(108)), finished);
    expect(e).toMatchObject({ state: 'failed', error: expect.stringMatching(/empty/) });
  });

  it('404 fails without retries', async () => {
    const s = await waitFor(await enqueueOne(9, movieRef(999)), finished);
    expect(s).toMatchObject({ state: 'failed', error: expect.stringMatching(/404/) });
    expect(server.streamRequests).toHaveLength(1);
  });

  it('downloads episodes from /series/', async () => {
    const body = data(MB, 6);
    server.files.set('series:9001', { data: body });
    const ref: XtreamEpisodeRef = { source: 'xtream', kind: 'episode', seriesId: 201, episodeId: '9001', containerExtension: 'mkv' };
    const s = await waitFor(await enqueueOne(10, ref), finished);
    expect(s.state).toBe('completed');
    expect(s.filePath).toBe(path.join(tmp, 'xtream-episode-9001.mkv'));
    expect(server.streamRequests[0]?.path).toBe(`/series/${USER}/${PASS}/9001.mkv`);
  });

  it('cancel aborts and deletes the .part file', async () => {
    server.files.set('movie:110', { data: data(4 * MB), chunkSize: 16 * 1024, chunkDelayMs: 15 });
    const id = await enqueueOne(11, movieRef(110));
    await waitFor(id, (s) => s.state === 'downloading' && (s.bytesDone ?? 0) > 64 * 1024);
    expect(fs.existsSync(path.join(tmp, 'xtream-movie-110.mkv.part'))).toBe(true);
    await adapter.cancel(id);
    expect(fs.existsSync(path.join(tmp, 'xtream-movie-110.mkv.part'))).toBe(false);
    expect((await adapter.poll([id])).get(id)).toEqual({ state: 'unknown' });
  });

  it('reports progress and an ETA while downloading', async () => {
    server.files.set('movie:111', { data: data(4 * MB), chunkSize: 32 * 1024, chunkDelayMs: 40 });
    const id = await enqueueOne(12, movieRef(111));
    const s = await waitFor(id, (x) => x.state === 'downloading' && x.etaSeconds != null);
    expect(s.bytesTotal).toBe(4 * MB);
    expect(s.etaSeconds).toBeGreaterThan(0);
    expect(s.progress).toBeGreaterThan(0);
    await adapter.cancel(id);
  });

  it('limits concurrency to min(setting, max_connections - foreign active_cons)', async () => {
    // max 3 connections, 1 used by someone else; active_cons also counts our own running downloads
    const eternal = fixture('auth-eternal.json') as { user_info: Record<string, unknown> };
    server.api.set('auth', () => [
      200,
      JSON.stringify({ ...eternal, user_info: { ...eternal.user_info, active_cons: String(1 + server.open.size) } }),
    ]);
    settings = { ...settings, xtreamMaxParallel: 4 };
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      server.files.set(`movie:${120 + i}`, { data: data(MB), chunkSize: 64 * 1024, chunkDelayMs: 10 });
      ids.push(await enqueueOne(20 + i, movieRef(120 + i)));
    }
    const states = (await adapter.poll(ids)).values();
    expect([...states].filter((s) => s.state === 'queued').length).toBeGreaterThanOrEqual(2);
    for (const id of ids) expect((await waitFor(id, finished)).state).toBe('completed');
    expect(server.maxOpen).toBe(2);
  });

  it('defaults to one download at a time', async () => {
    for (let i = 0; i < 3; i++) server.files.set(`movie:${130 + i}`, { data: data(MB), chunkDelayMs: 5 });
    const ids = await Promise.all([0, 1, 2].map((i) => enqueueOne(30 + i, movieRef(130 + i))));
    for (const id of ids) expect((await waitFor(id, finished)).state).toBe('completed');
    expect(server.maxOpen).toBe(1);
  });

  it('unknown ids → unknown; re-enqueue after restart reuses the finished file', async () => {
    expect((await adapter.poll(['xtream:77:abc'])).get('xtream:77:abc')).toEqual({ state: 'unknown' });
    const body = data(MB, 9);
    server.files.set('movie:140', { data: body });
    const id = await enqueueOne(40, movieRef(140));
    await waitFor(id, finished);
    // "restart": a fresh adapter knows nothing, the job engine re-enqueues the same job
    await adapter.stop();
    adapter = new XtreamAdapter(db, { get: () => settings }, { client: { retries: 0 } });
    expect((await adapter.poll([id])).get(id)?.state).toBe('unknown');
    server.streamRequests.length = 0;
    const again = await enqueueOne(40, movieRef(140));
    expect(again).toBe(id);
    expect((await adapter.poll([id])).get(id)).toMatchObject({ state: 'completed', bytesDone: body.length });
    expect(server.streamRequests).toHaveLength(0);
  });

  it('rejects non-Xtream refs and unconfigured settings', async () => {
    const r = await adapter.enqueue([
      {
        jobId: 50,
        ref: { source: 'aniworld', kind: 'movie', site: 'filmpalast', seriesUrl: 'x', episodeUrl: 'y' },
        language: 'German Dub',
        title: 'x',
        tempDir: tmp,
      },
    ]);
    expect(r.get(50)).toMatchObject({ ok: false });
    settings = { ...settings, xtreamUrl: '' };
    expect((await adapter.enqueue([req(51, movieRef(1))])).get(51)).toMatchObject({ ok: false });
  });
});

describe('credential masking', () => {
  it('no log line or error message contains username or password', async () => {
    const lines: string[] = [];
    const prev = setLogSink((l) => lines.push(l));
    setLogLevel('debug');
    const messages: string[] = [];
    try {
      server.files.set('movie:150', { data: data(MB), dropAfterBytes: 1000, dropTimes: 1 });
      server.files.set('movie:151', { data: Buffer.from('<html>x</html>'), contentType: 'text/html' });
      for (const [jobId, ref] of [
        [60, movieRef(150)],
        [61, movieRef(151)],
        [62, movieRef(404)],
      ] as const) {
        const s = await waitFor(await enqueueOne(jobId, ref), finished);
        messages.push(JSON.stringify(s));
      }
      server.api.set('get_vod_streams', () => [503, 'down']);
      await adapter.catalog.refresh().catch((e: Error) => messages.push(e.message, e.stack ?? ''));
      server.api.set('get_vod_streams', () => [200, '<html>blocked</html>']);
      await adapter.catalog.refresh().catch((e: Error) => messages.push(e.message));
      settings = { ...settings, xtreamUrl: 'http://127.0.0.1:1' }; // connection refused
      messages.push((await adapter.testConnection()).message);
      await adapter.catalog.refresh().catch((e: Error) => messages.push(e.message));
      const r = await adapter.enqueue([req(63, movieRef(1))]);
      messages.push(JSON.stringify([...r.values()]));
      const st = await waitFor((r.get(63) as { downloadId: string }).downloadId, finished);
      messages.push(JSON.stringify(st));
    } finally {
      server.api.set('get_vod_streams', fixture('get_vod_streams.json'));
      setLogSink(prev);
      setLogLevel('info');
    }
    const all = [...lines, ...messages].join('\n');
    expect(lines.length).toBeGreaterThan(3);
    expect(all).not.toContain(USER);
    expect(all).not.toContain(PASS);
  });
});
