/**
 * What the UI API needs from the rest of the app (jobs, library, sources, metadata).
 * Implemented by the integration step; tests use `FakeUiBackend` (fake-backend.ts).
 */
import type {
  ActivityItemDto,
  CandidateDto,
  ConnectionTarget,
  ConnectionTest,
  JobEventDto,
  MediaKind,
  OkDto,
  OverrideInputDto,
  XtreamCategoryDto,
} from './dto.ts';
import type { SourceName } from '../domain/types.ts';

/** Throw from a backend method to answer with this HTTP status and (German) message. */
export class UiBackendError extends Error {
  readonly status: 400 | 404 | 409 | 502;
  constructor(status: 400 | 404 | 409 | 502, message: string) {
    super(message);
    this.status = status;
    this.name = 'UiBackendError';
  }
}

export interface UiBackend {
  /** All requests (movies, series → seasons → episode jobs), newest first. */
  listActivity(): Promise<ActivityItemDto[]>;
  /** State history of a job, oldest first. null = job unknown (404). */
  jobEvents(jobId: number): Promise<JobEventDto[] | null>;
  /** Restart a failed / not_found / cancelled job. */
  retryJob(jobId: number): Promise<OkDto>;
  cancelJob(jobId: number): Promise<OkDto>;
  /** Re-run the source search for all not-imported jobs of a movie/series. */
  research(kind: MediaKind, mediaId: number): Promise<OkDto>;
  /** Candidates for manual correction. term empty = use the media title; source undefined = all sources. */
  candidates(kind: MediaKind, mediaId: number, query: { term?: string; source?: SourceName }): Promise<CandidateDto[]>;
  /** Store a manual match; affected jobs go to `found`. Input is already validated. */
  setOverride(kind: MediaKind, mediaId: number, input: OverrideInputDto): Promise<OkDto>;
  clearOverride(kind: MediaKind, mediaId: number): Promise<OkDto>;
  testConnection(target: ConnectionTarget): Promise<ConnectionTest>;
  /** Cached Xtream VOD + series categories (for the category → language table). */
  xtreamCategories(): Promise<XtreamCategoryDto[]>;
}
