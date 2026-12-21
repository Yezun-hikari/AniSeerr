/**
 * jobs + job_events (docs/PLAN.md §5, §7). Every state change goes through `transition()`,
 * which checks the state machine and writes a job_event in the same transaction.
 */
import { type Db, parseJson, tx } from '../core/db.ts';
import type { JobKind, JobRow, JobState, Language, SourceName, SourceRef } from '../domain/types.ts';
import { assertTransition } from './stateMachine.ts';

type Row = Record<string, unknown>;

export interface JobEventRow {
  id: number;
  jobId: number;
  fromState: JobState | null;
  toState: JobState;
  message: string | null;
  at: string;
}

/** Fields that may be changed together with (or without) a state change. */
export type JobPatch = Partial<
  Pick<
    JobRow,
    | 'source'
    | 'sourceRef'
    | 'language'
    | 'seerrUserId'
    | 'attempts'
    | 'lastError'
    | 'downloadId'
    | 'bytesTotal'
    | 'bytesDone'
    | 'etaAt'
    | 'nextAttemptAt'
    | 'notFoundSince'
    | 'failedSources'
  >
>;

const COLUMNS: Record<keyof JobPatch, string> = {
  source: 'source',
  sourceRef: 'source_ref',
  language: 'language',
  seerrUserId: 'seerr_user_id',
  attempts: 'attempts',
  lastError: 'last_error',
  downloadId: 'download_id',
  bytesTotal: 'bytes_total',
  bytesDone: 'bytes_done',
  etaAt: 'eta_at',
  nextAttemptAt: 'next_attempt_at',
  notFoundSince: 'not_found_since',
  failedSources: 'failed_sources',
};

const numOrNull = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export function mapJob(r: Row): JobRow {
  return {
    id: Number(r.id),
    kind: String(r.kind) as JobKind,
    movieId: numOrNull(r.movie_id),
    episodeId: numOrNull(r.episode_id),
    state: String(r.state) as JobState,
    source: strOrNull(r.source) as SourceName | null,
    sourceRef: parseJson<SourceRef | null>(r.source_ref, null),
    language: strOrNull(r.language) as Language | null,
    seerrUserId: numOrNull(r.seerr_user_id),
    attempts: Number(r.attempts ?? 0),
    lastError: strOrNull(r.last_error),
    downloadId: strOrNull(r.download_id),
    bytesTotal: numOrNull(r.bytes_total),
    bytesDone: numOrNull(r.bytes_done),
    etaAt: strOrNull(r.eta_at),
    nextAttemptAt: strOrNull(r.next_attempt_at),
    notFoundSince: strOrNull(r.not_found_since),
    failedSources: parseJson<string[]>(r.failed_sources, []),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function sqlValue(key: keyof JobPatch, v: unknown): string | number | null {
  if (v === undefined || v === null) return null;
  if (key === 'sourceRef' || key === 'failedSources') return JSON.stringify(v);
  return v as string | number;
}

export class JobRepo {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  private iso(): string {
    return this.now().toISOString();
  }

  get(id: number): JobRow | null {
    const r = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Row | undefined;
    return r ? mapJob(r) : null;
  }

  all(): JobRow[] {
    return (this.db.prepare('SELECT * FROM jobs ORDER BY id').all() as Row[]).map(mapJob);
  }

  byStates(states: readonly JobState[]): JobRow[] {
    if (!states.length) return [];
    return (
      this.db.prepare(`SELECT * FROM jobs WHERE state IN (${states.map(() => '?').join(',')}) ORDER BY id`).all(...states) as Row[]
    ).map(mapJob);
  }

  /** The current (newest) job of a movie. */
  latestForMovie(movieId: number): JobRow | null {
    const r = this.db.prepare('SELECT * FROM jobs WHERE movie_id = ? ORDER BY id DESC LIMIT 1').get(movieId) as Row | undefined;
    return r ? mapJob(r) : null;
  }

  latestForEpisode(episodeId: number): JobRow | null {
    const r = this.db.prepare('SELECT * FROM jobs WHERE episode_id = ? ORDER BY id DESC LIMIT 1').get(episodeId) as Row | undefined;
    return r ? mapJob(r) : null;
  }

  byMovie(movieId: number): JobRow[] {
    return (this.db.prepare('SELECT * FROM jobs WHERE movie_id = ? ORDER BY id').all(movieId) as Row[]).map(mapJob);
  }

  bySeries(seriesId: number): JobRow[] {
    return (
      this.db
        .prepare('SELECT j.* FROM jobs j JOIN episodes e ON e.id = j.episode_id WHERE e.series_id = ? ORDER BY j.id')
        .all(seriesId) as Row[]
    ).map(mapJob);
  }

  /** Creates a job in state `requested` (+ event). */
  create(input: { kind: JobKind; movieId?: number | null; episodeId?: number | null; seerrUserId: number | null }, message: string): JobRow {
    return tx(this.db, () => {
      const at = this.iso();
      const res = this.db
        .prepare(
          `INSERT INTO jobs (kind, movie_id, episode_id, state, seerr_user_id, attempts, created_at, updated_at)
           VALUES (?, ?, ?, 'requested', ?, 0, ?, ?)`,
        )
        .run(input.kind, input.movieId ?? null, input.episodeId ?? null, input.seerrUserId, at, at);
      const id = Number(res.lastInsertRowid);
      this.addEvent(id, null, 'requested', message, at);
      return this.get(id)!;
    });
  }

  /** Updates fields without a state change (progress, user id). No event. */
  update(id: number, patch: JobPatch): void {
    const keys = (Object.keys(patch) as (keyof JobPatch)[]).filter((k) => k in COLUMNS && patch[k] !== undefined);
    if (!keys.length) return;
    this.db
      .prepare(`UPDATE jobs SET ${keys.map((k) => `${COLUMNS[k]} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => sqlValue(k, patch[k])), this.iso(), id);
  }

  /**
   * Changes the state (asserted against the state machine), applies `patch` and writes a job_event.
   * With `expectFrom`, nothing happens (returns null) when the job is no longer in that state –
   * protects async work (polling, import) against concurrent cancels.
   */
  transition(id: number, to: JobState, message: string | null, patch: JobPatch = {}, expectFrom?: JobState): JobRow | null {
    return tx(this.db, () => {
      const cur = this.get(id);
      if (!cur) return null;
      if (expectFrom !== undefined && cur.state !== expectFrom) return null;
      assertTransition(cur.state, to);
      const at = this.iso();
      const keys = (Object.keys(patch) as (keyof JobPatch)[]).filter((k) => k in COLUMNS && patch[k] !== undefined);
      const sets = ['state = ?', 'updated_at = ?', ...keys.map((k) => `${COLUMNS[k]} = ?`)];
      this.db
        .prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`)
        .run(to, at, ...keys.map((k) => sqlValue(k, patch[k])), id);
      this.addEvent(id, cur.state, to, message, at);
      return this.get(id);
    });
  }

  private addEvent(jobId: number, from: JobState | null, to: JobState, message: string | null, at: string): void {
    this.db
      .prepare('INSERT INTO job_events (job_id, from_state, to_state, message, at) VALUES (?, ?, ?, ?, ?)')
      .run(jobId, from, to, message, at);
  }

  events(jobId: number): JobEventRow[] {
    return (this.db.prepare('SELECT * FROM job_events WHERE job_id = ? ORDER BY id').all(jobId) as Row[]).map((r) => ({
      id: Number(r.id),
      jobId: Number(r.job_id),
      fromState: strOrNull(r.from_state) as JobState | null,
      toState: String(r.to_state) as JobState,
      message: strOrNull(r.message),
      at: String(r.at),
    }));
  }
}
