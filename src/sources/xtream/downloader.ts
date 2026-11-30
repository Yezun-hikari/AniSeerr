/**
 * Xtream download manager (docs/PLAN.md §6.5, research §A.6/§A.7).
 *
 * - One in-memory job per downloadId (`xtream:<jobId>:<refHash>`), writing to
 *   `<tempDir>/xtream-<movie|episode>-<id>.<ext>.part`, renamed to the final name on success.
 * - Concurrency = min(xtreamMaxParallel, max_connections - foreign active_cons), at least 1.
 * - Range probe (`bytes=0-1` → 206) decides whether an existing .part can be resumed;
 *   a 200 answer to a range request restarts from 0.
 * - Streams to disk with backpressure; progress from Content-Length/Content-Range,
 *   speed as exponential moving average.
 * - Transient errors are retried with backoff and resume where possible.
 * - Stream URLs contain the credentials in the path: they never appear in errors or logs.
 */
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger, mask, type Logger } from '../../core/logger.ts';
import type { DownloadRequest, DownloadStatus, EnqueueResult } from '../../domain/contracts.ts';
import type { XtreamEpisodeRef, XtreamMovieRef } from '../../domain/types.ts';
import type { SettingsSource, XtreamClient } from './client.ts';

export type XtreamRef = XtreamMovieRef | XtreamEpisodeRef;

export interface XtreamDownloaderOptions {
  logger?: Logger;
  /** Backoff between attempts; its length is the number of retries. Default [2 s, 10 s, 30 s]. */
  retryDelaysMs?: number[];
  /** Abort an attempt when no bytes arrive for this long. Default 60 s. */
  idleTimeoutMs?: number;
  /** Timeout until response headers arrive. Default 30 s. */
  connectTimeoutMs?: number;
  /** How long a user_info (max_connections/active_cons) probe is reused. Default 60 s. */
  connectionInfoTtlMs?: number;
  /** Finished (completed/failed) jobs are forgotten after this long. Default 24 h. */
  retainFinishedMs?: number;
}

const HTML_LIMIT = 1024 * 1024;

class DownloadError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
  ) {
    super(mask(message));
    this.name = 'DownloadError';
  }
}

interface Job {
  id: string;
  jobId: number;
  ref: XtreamRef;
  title: string;
  partPath: string;
  finalPath: string;
  state: 'queued' | 'downloading' | 'completed' | 'failed';
  bytesDone: number;
  bytesTotal: number | null;
  speed: number | null;
  error: string | null;
  filePath: string | null;
  abort: AbortController;
  cancelled: boolean;
  finishedAt: number | null;
  running: Promise<void> | null;
}

/** Stable hash of the parts of a ref that identify the file. */
export function refHash(ref: XtreamRef): string {
  const key = ref.kind === 'movie' ? `m:${ref.streamId}:${ref.containerExtension}` : `e:${ref.seriesId}:${ref.episodeId}:${ref.containerExtension}`;
  return crypto.createHash('sha1').update(key).digest('hex').slice(0, 10);
}

export function downloadIdFor(jobId: number, ref: XtreamRef): string {
  return `xtream:${jobId}:${refHash(ref)}`;
}

function safeExt(ext: string): string {
  const e = ext.replace(/^\./, '').toLowerCase();
  return /^[a-z0-9]{1,8}$/.test(e) ? e : 'mp4';
}

/** File base name in tempDir, e.g. `xtream-movie-130529.mkv`. */
export function fileNameFor(ref: XtreamRef): string {
  const id = ref.kind === 'movie' ? String(ref.streamId) : ref.episodeId.replace(/[^A-Za-z0-9_-]/g, '_');
  return `xtream-${ref.kind}-${id}.${safeExt(ref.containerExtension)}`;
}

/** `bytes 0-1/12345` → {start: 0, total: 12345}; the unsatisfied form (`*` instead of start-end) → total only. */
export function parseContentRange(h: string | null): { start: number | null; total: number | null } {
  if (!h) return { start: null, total: null };
  const m = /bytes\s+(?:(\d+)-\d+|\*)\/(\d+|\*)/i.exec(h);
  if (!m) return { start: null, total: null };
  return { start: m[1] !== undefined ? Number(m[1]) : null, total: m[2] && m[2] !== '*' ? Number(m[2]) : null };
}

function contentLength(res: Response): number | null {
  const v = res.headers.get('content-length');
  if (v === null || !/^\d+$/.test(v.trim())) return null;
  return Number(v);
}

async function fileSize(p: string): Promise<number> {
  try {
    return (await fsp.stat(p)).size;
  } catch {
    return 0;
  }
}

async function discard(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    /* ignore */
  }
}

function httpError(status: number): DownloadError {
  if (status === 404) return new DownloadError('HTTP 404: stream not found on the Xtream server (removed?)', false);
  if (status === 401) return new DownloadError('HTTP 401: Xtream rejected the credentials', false);
  if (status === 403) {
    return new DownloadError('HTTP 403: access denied (max connections reached, account expired or IP/User-Agent blocked?)', true);
  }
  return new DownloadError(`HTTP ${status} from Xtream server`, status >= 500 || status === 429 || status === 408);
}

export class XtreamDownloader {
  private readonly log: Logger;
  private readonly retryDelays: number[];
  private readonly idleTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly connInfoTtlMs: number;
  private readonly retainFinishedMs: number;
  private readonly jobs = new Map<string, Job>();
  private readonly queue: Job[] = [];
  private active = 0;
  private pumping = false;
  private pumpAgain = false;
  private connInfo: { at: number; max: number | null; foreign: number } | null = null;

  constructor(
    private readonly client: XtreamClient,
    private readonly settings: SettingsSource,
    opts: XtreamDownloaderOptions = {},
  ) {
    this.log = opts.logger ?? createLogger('xtream:download');
    this.retryDelays = opts.retryDelaysMs ?? [2_000, 10_000, 30_000];
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 60_000;
    this.connectTimeoutMs = opts.connectTimeoutMs ?? 30_000;
    this.connInfoTtlMs = opts.connectionInfoTtlMs ?? 60_000;
    this.retainFinishedMs = opts.retainFinishedMs ?? 24 * 3_600_000;
  }

  activeCount(): number {
    return this.active;
  }

  enqueue(requests: DownloadRequest[]): Map<number, EnqueueResult> {
    const out = new Map<number, EnqueueResult>();
    for (const req of requests) {
      const ref = req.ref;
      if (ref.source !== 'xtream' || (ref.kind !== 'movie' && ref.kind !== 'episode')) {
        out.set(req.jobId, { ok: false, error: 'not an Xtream movie/episode reference' });
        continue;
      }
      if (!this.client.isConfigured()) {
        out.set(req.jobId, { ok: false, error: 'Xtream is not configured' });
        continue;
      }
      if (!req.tempDir) {
        out.set(req.jobId, { ok: false, error: 'no temp directory given' });
        continue;
      }
      const id = downloadIdFor(req.jobId, ref);
      const existing = this.jobs.get(id);
      if (existing && existing.state !== 'failed') {
        out.set(req.jobId, { ok: true, downloadId: id });
        continue;
      }
      // Same job with a different ref (manual re-match) → drop the old download.
      for (const other of this.jobs.values()) {
        if (other.jobId === req.jobId && other.id !== id) void this.cancel(other.id);
      }
      const name = fileNameFor(ref);
      const finalPath = path.join(req.tempDir, name);
      const job: Job = {
        id,
        jobId: req.jobId,
        ref,
        title: req.title,
        partPath: `${finalPath}.part`,
        finalPath,
        state: 'queued',
        bytesDone: 0,
        bytesTotal: null,
        speed: null,
        error: null,
        filePath: null,
        abort: new AbortController(),
        cancelled: false,
        finishedAt: null,
        running: null,
      };
      try {
        fs.mkdirSync(req.tempDir, { recursive: true });
      } catch (err) {
        out.set(req.jobId, { ok: false, error: mask(`cannot create temp directory: ${(err as Error).message}`) });
        continue;
      }
      this.jobs.set(id, job);
      // Finished earlier (e.g. restart between download and import): reuse the file.
      const finalSize = fs.existsSync(job.partPath) ? 0 : fs.statSync(finalPath, { throwIfNoEntry: false })?.size ?? 0;
      if (finalSize > 0) {
        job.state = 'completed';
        job.filePath = finalPath;
        job.bytesDone = job.bytesTotal = finalSize;
        job.finishedAt = Date.now();
      } else {
        this.queue.push(job);
        this.log.info(`queued ${req.title} (${id})`);
      }
      out.set(req.jobId, { ok: true, downloadId: id });
    }
    void this.pump();
    return out;
  }

  poll(ids: string[]): Map<string, DownloadStatus> {
    this.prune();
    const out = new Map<string, DownloadStatus>();
    for (const id of ids) {
      const j = this.jobs.get(id);
      if (!j) {
        out.set(id, { state: 'unknown' });
        continue;
      }
      const eta =
        j.state === 'downloading' && j.bytesTotal && j.speed && j.speed > 0
          ? Math.max(0, Math.ceil((j.bytesTotal - j.bytesDone) / j.speed))
          : null;
      out.set(id, {
        state: j.state,
        bytesTotal: j.bytesTotal,
        bytesDone: j.bytesDone,
        progress: j.bytesTotal ? Math.min(1, j.bytesDone / j.bytesTotal) : null,
        etaSeconds: eta,
        filePath: j.state === 'completed' ? j.filePath : null,
        error: j.error,
      });
    }
    return out;
  }

  /** Aborts and deletes the .part file. Unknown ids are ignored. */
  async cancel(downloadId: string): Promise<void> {
    const j = this.jobs.get(downloadId);
    if (!j) return;
    j.cancelled = true;
    this.jobs.delete(downloadId);
    const qi = this.queue.indexOf(j);
    if (qi >= 0) this.queue.splice(qi, 1);
    j.abort.abort(new Error('cancelled'));
    if (j.running) await j.running.catch(() => undefined);
    await fsp.rm(j.partPath, { force: true }).catch(() => undefined);
    this.log.info(`cancelled ${j.title} (${downloadId})`);
  }

  /** Shutdown: abort running downloads but keep .part files for resume. */
  async stop(): Promise<void> {
    const running: Promise<void>[] = [];
    this.queue.length = 0;
    for (const j of this.jobs.values()) {
      if (j.running) {
        j.cancelled = true;
        j.abort.abort(new Error('shutdown'));
        running.push(j.running.catch(() => undefined));
      }
    }
    await Promise.all(running);
    this.jobs.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, j] of this.jobs) {
      if (j.finishedAt && now - j.finishedAt > this.retainFinishedMs) this.jobs.delete(id);
    }
  }

  // ------------------------------------------------------------ scheduling

  /** Current parallel limit: min(setting, free provider slots), at least 1. */
  private async limit(): Promise<number> {
    const maxParallel = Math.max(1, this.settings.get().xtreamMaxParallel);
    const now = Date.now();
    // Re-probe only while idle: active_cons then counts foreign streams only (a player in the
    // household). While our downloads run, the panel's count would include them with some lag.
    if (!this.connInfo || (this.active === 0 && now - this.connInfo.at > this.connInfoTtlMs)) {
      try {
        const ours = this.active;
        const info = await this.client.authenticate();
        const foreign = Math.max(0, (info.activeCons ?? 0) - ours);
        this.connInfo = { at: now, max: info.maxConnections && info.maxConnections > 0 ? info.maxConnections : null, foreign };
      } catch (err) {
        this.log.debug(`connection info unavailable: ${(err as Error).message}`);
        this.connInfo = { at: now, max: null, foreign: 0 };
      }
    }
    const { max, foreign } = this.connInfo;
    const free = max === null ? maxParallel : max - foreign;
    return Math.max(1, Math.min(maxParallel, free));
  }

  private async pump(): Promise<void> {
    if (this.pumping) {
      this.pumpAgain = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.pumpAgain = false;
        if (!this.queue.length) continue;
        const lim = await this.limit();
        while (this.active < lim && this.queue.length) {
          const job = this.queue.shift()!;
          if (job.cancelled) continue;
          this.active += 1;
          job.running = this.run(job).finally(() => {
            this.active -= 1;
            job.running = null;
            void this.pump();
          });
        }
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
  }

  // ------------------------------------------------------------ transfer

  private async run(job: Job): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      if (job.cancelled) return;
      try {
        job.state = 'downloading';
        await this.attempt(job);
        job.state = 'completed';
        job.filePath = job.finalPath;
        job.finishedAt = Date.now();
        this.log.info(`completed ${job.title} (${job.bytesDone} bytes)`);
        return;
      } catch (err) {
        if (job.cancelled) return;
        const e = err instanceof DownloadError ? err : new DownloadError((err as Error).message ?? String(err), true);
        if (!e.transient || attempt >= this.retryDelays.length) {
          job.state = 'failed';
          job.error = e.message;
          job.speed = null;
          job.finishedAt = Date.now();
          this.log.warn(`download failed: ${job.title}: ${e.message}`);
          return;
        }
        const delay = this.retryDelays[attempt] ?? 0;
        this.log.warn(`download error (${job.title}): ${e.message} – retry ${attempt + 1}/${this.retryDelays.length} in ${delay} ms`);
        job.speed = null;
        try {
          await sleep(delay, undefined, { signal: job.abort.signal });
        } catch {
          return;
        }
      }
    }
  }

  private url(ref: XtreamRef): string {
    return ref.kind === 'movie'
      ? this.client.movieUrl(ref.streamId, safeExt(ref.containerExtension))
      : this.client.episodeUrl(ref.episodeId, safeExt(ref.containerExtension));
  }

  /** GET with a connect timeout; returns the response once headers arrived. Signal stays usable for the body. */
  private async get(job: Job, url: string, range: string | null): Promise<{ res: Response; ctrl: AbortController }> {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(job.abort.signal.reason);
    job.abort.signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => ctrl.abort(new Error('connect timeout')), this.connectTimeoutMs);
    const headers: Record<string, string> = { 'User-Agent': this.client.userAgent(), Accept: '*/*' };
    if (range) headers.Range = range;
    try {
      const res = await fetch(url, { headers, redirect: 'follow', signal: ctrl.signal });
      return { res, ctrl };
    } catch (err) {
      throw this.netError(err, ctrl);
    } finally {
      clearTimeout(timer);
    }
  }

  private netError(err: unknown, ctrl: AbortController): DownloadError {
    if (ctrl.signal.aborted) {
      const reason = ctrl.signal.reason instanceof Error ? ctrl.signal.reason.message : 'aborted';
      return new DownloadError(`network: ${reason}`, true);
    }
    const e = err as Error & { cause?: { code?: string; message?: string } };
    return new DownloadError(`network error: ${e.cause?.code ?? e.cause?.message ?? e.message ?? String(err)}`, true);
  }

  private async attempt(job: Job): Promise<void> {
    const url = this.url(job.ref);
    let have = await fileSize(job.partPath);

    // Range probe (research §A.7: providers don't support HEAD).
    const probe = await this.get(job, url, 'bytes=0-1');
    if (probe.res.status === 200) {
      // No Range support: this response already is the whole file → use it, from 0.
      if (have > 0) this.log.info(`server ignores Range, restarting ${job.title} from 0`);
      await this.consume(job, probe.res, probe.ctrl, 0, contentLength(probe.res));
      return;
    }
    if (probe.res.status !== 206) {
      await discard(probe.res);
      throw httpError(probe.res.status);
    }
    const total = parseContentRange(probe.res.headers.get('content-range')).total;
    await discard(probe.res);

    if (total !== null && have === total) {
      await this.finish(job, total);
      return;
    }
    if (total !== null && have > total) have = 0;

    const main = await this.get(job, url, have > 0 ? `bytes=${have}-` : null);
    const { res, ctrl } = main;
    if (res.status === 206) {
      const cr = parseContentRange(res.headers.get('content-range'));
      if (cr.start !== null && cr.start !== have) {
        await discard(res);
        await fsp.rm(job.partPath, { force: true });
        throw new DownloadError(`server resumed at byte ${cr.start} instead of ${have}; restarting`, true);
      }
      await this.consume(job, res, ctrl, have, cr.total ?? total);
      return;
    }
    if (res.status === 200) {
      if (have > 0) this.log.info(`server answered 200 to a range request, restarting ${job.title} from 0`);
      await this.consume(job, res, ctrl, 0, contentLength(res) ?? total);
      return;
    }
    if (res.status === 416 && total === null) {
      // Range beyond the end with unknown size: our .part may be complete or garbage – restart.
      await discard(res);
      await fsp.rm(job.partPath, { force: true });
      throw new DownloadError('HTTP 416 on resume; restarting from 0', true);
    }
    await discard(res);
    throw httpError(res.status);
  }

  /** Writes the body to the .part file (append from `offset`), then verifies and renames. */
  private async consume(job: Job, res: Response, ctrl: AbortController, offset: number, total: number | null): Promise<void> {
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    const len = contentLength(res);
    if (type.includes('text/html') && (len === null || len < HTML_LIMIT)) {
      await discard(res);
      throw new DownloadError(
        'server returned an HTML page instead of the video (account expired, blocked IP/User-Agent or max connections reached?)',
        false,
      );
    }
    if (!res.body) throw new DownloadError('empty response body', true);

    job.bytesDone = offset;
    job.bytesTotal = total;
    const ws = fs.createWriteStream(job.partPath, { flags: offset > 0 ? 'a' : 'w' });
    const wsError = new Promise<never>((_, reject) => ws.once('error', reject));
    wsError.catch(() => undefined);
    let idle: NodeJS.Timeout | null = null;
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(new Error(`no data for ${Math.round(this.idleTimeoutMs / 1000)} s`)), this.idleTimeoutMs);
    };
    let sampleAt = Date.now();
    let sampleBytes = 0;
    try {
      armIdle();
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        armIdle();
        if (!ws.write(chunk)) await Promise.race([once(ws, 'drain'), wsError]);
        job.bytesDone += chunk.length;
        sampleBytes += chunk.length;
        const now = Date.now();
        const dt = now - sampleAt;
        if (dt >= 1000) {
          const inst = (sampleBytes * 1000) / dt;
          job.speed = job.speed === null ? inst : 0.3 * inst + 0.7 * job.speed;
          sampleAt = now;
          sampleBytes = 0;
        }
      }
      ws.end();
      await Promise.race([once(ws, 'finish'), wsError]);
    } catch (err) {
      ws.destroy();
      if (err instanceof DownloadError) throw err;
      if (job.cancelled) throw new DownloadError('cancelled', false);
      if (ctrl.signal.aborted) throw this.netError(err, ctrl);
      const e = err as NodeJS.ErrnoException;
      if (e.code && ['ENOSPC', 'EACCES', 'EROFS', 'EPERM'].includes(e.code)) {
        throw new DownloadError(`cannot write temp file: ${e.code}`, false);
      }
      throw this.netError(err, ctrl);
    } finally {
      if (idle) clearTimeout(idle);
    }
    await new Promise<void>((resolve) => (ws.closed ? resolve() : ws.once('close', () => resolve())));

    const size = await fileSize(job.partPath);
    if (total !== null && size !== total) {
      if (size > total) await fsp.rm(job.partPath, { force: true });
      throw new DownloadError(`incomplete download (${size} of ${total} bytes)`, true);
    }
    await this.finish(job, size);
  }

  private async finish(job: Job, size: number): Promise<void> {
    if (size === 0) {
      await fsp.rm(job.partPath, { force: true });
      throw new DownloadError('server returned an empty file', false);
    }
    if (size < HTML_LIMIT) {
      const fh = await fsp.open(job.partPath, 'r');
      try {
        const buf = Buffer.alloc(Math.min(512, size));
        await fh.read(buf, 0, buf.length, 0);
        if (/^\s*(?:<!doctype html|<html|<\?xml|\{\s*"(?:error|user_info)")/i.test(buf.toString('latin1'))) {
          await fsp.rm(job.partPath, { force: true });
          throw new DownloadError('server returned an HTML/JSON error page instead of the video', false);
        }
      } finally {
        await fh.close();
      }
    }
    await fsp.rename(job.partPath, job.finalPath);
    job.bytesDone = size;
    job.bytesTotal = size;
  }
}
