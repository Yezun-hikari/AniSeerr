/** In-memory UiBackend for tests. Records every call in `calls`. */
import { UiBackendError, type UiBackend } from './backend.ts';
import type {
  ActivityItemDto,
  CandidateDto,
  ConnectionTarget,
  ConnectionTest,
  JobDto,
  JobEventDto,
  MediaKind,
  OkDto,
  OverrideInputDto,
  XtreamCategoryDto,
} from './dto.ts';
import type { SourceName } from '../domain/types.ts';

export interface FakeCall {
  method: keyof UiBackend;
  args: unknown[];
}

const job = (id: number, extra: Partial<JobDto> = {}): JobDto => ({
  id,
  state: 'downloading',
  seasonNumber: null,
  episodeNumber: null,
  title: 'Job ' + id,
  source: 'xtream',
  language: 'German Dub',
  progress: 0.5,
  bytesTotal: 1000,
  bytesDone: 500,
  etaAt: null,
  attempts: 0,
  lastError: null,
  nextAttemptAt: null,
  updatedAt: '2026-11-30T10:00:00.000Z',
  ...extra,
});

export class FakeUiBackend implements UiBackend {
  calls: FakeCall[] = [];
  activity: ActivityItemDto[] = [
    {
      kind: 'movie',
      id: 1,
      title: 'Your Name.',
      year: 2016,
      category: 'anime',
      posterUrl: null,
      seerrUserId: 2,
      addedAt: '2026-11-30T09:00:00.000Z',
      override: null,
      job: job(1),
    },
    {
      kind: 'series',
      id: 7,
      title: 'Frieren',
      year: 2023,
      category: 'anime',
      posterUrl: null,
      seerrUserId: null,
      addedAt: '2026-11-30T08:00:00.000Z',
      override: null,
      seasons: [
        {
          seasonNumber: 1,
          jobs: [
            job(2, { seasonNumber: 1, episodeNumber: 1, state: 'imported', progress: 1, source: 'aniworld' }),
            job(3, { seasonNumber: 1, episodeNumber: 2, state: 'failed', lastError: 'Timeout', source: 'aniworld' }),
          ],
        },
      ],
    },
  ];
  events: Record<number, JobEventDto[]> = {
    1: [{ id: 1, fromState: null, toState: 'requested', message: 'angefragt', at: '2026-11-30T09:00:00.000Z' }],
  };
  connection: ConnectionTest = { ok: true, message: 'Verbindung ok' };
  categories: XtreamCategoryDto[] = [
    { kind: 'vod', categoryId: '10', name: 'DE | Filme' },
    { kind: 'series', categoryId: '20', name: 'DE | Serien' },
  ];
  candidateList: CandidateDto[] = [
    {
      source: 'aniworld',
      label: 'Frieren (2023) – aniworld',
      year: 2023,
      score: 0.9,
      ref: { source: 'aniworld', kind: 'series', site: 'aniworld', seriesUrl: 'https://aniworld.to/anime/stream/frieren' },
    },
  ];

  private rec(method: keyof UiBackend, ...args: unknown[]): void {
    this.calls.push({ method, args });
  }
  private knownJob(id: number): boolean {
    return id in this.events || this.activity.some((a) =>
      a.kind === 'movie' ? a.job?.id === id : a.seasons.some((s) => s.jobs.some((j) => j.id === id)),
    );
  }
  private knownMedia(kind: MediaKind, id: number): void {
    if (!this.activity.some((a) => a.kind === kind && a.id === id)) throw new UiBackendError(404, 'Eintrag nicht gefunden');
  }

  async listActivity(): Promise<ActivityItemDto[]> {
    this.rec('listActivity');
    return this.activity;
  }
  async jobEvents(jobId: number): Promise<JobEventDto[] | null> {
    this.rec('jobEvents', jobId);
    return this.knownJob(jobId) ? (this.events[jobId] ?? []) : null;
  }
  async retryJob(jobId: number): Promise<OkDto> {
    this.rec('retryJob', jobId);
    if (!this.knownJob(jobId)) throw new UiBackendError(404, 'Job nicht gefunden');
    return { ok: true };
  }
  async cancelJob(jobId: number): Promise<OkDto> {
    this.rec('cancelJob', jobId);
    if (!this.knownJob(jobId)) throw new UiBackendError(404, 'Job nicht gefunden');
    return { ok: true };
  }
  async research(kind: MediaKind, mediaId: number): Promise<OkDto> {
    this.rec('research', kind, mediaId);
    this.knownMedia(kind, mediaId);
    return { ok: true };
  }
  async candidates(kind: MediaKind, mediaId: number, query: { term?: string; source?: SourceName }): Promise<CandidateDto[]> {
    this.rec('candidates', kind, mediaId, query);
    this.knownMedia(kind, mediaId);
    return this.candidateList.filter((c) => !query.source || c.source === query.source);
  }
  async setOverride(kind: MediaKind, mediaId: number, input: OverrideInputDto): Promise<OkDto> {
    this.rec('setOverride', kind, mediaId, input);
    this.knownMedia(kind, mediaId);
    return { ok: true };
  }
  async clearOverride(kind: MediaKind, mediaId: number): Promise<OkDto> {
    this.rec('clearOverride', kind, mediaId);
    this.knownMedia(kind, mediaId);
    return { ok: true };
  }
  async testConnection(target: ConnectionTarget): Promise<ConnectionTest> {
    this.rec('testConnection', target);
    return this.connection;
  }
  async xtreamCategories(): Promise<XtreamCategoryDto[]> {
    this.rec('xtreamCategories');
    return this.categories;
  }
}
