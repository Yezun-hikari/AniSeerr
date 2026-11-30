import { useEffect, useState } from 'preact/hooks';
import {
  JOB_STATE_LABELS,
  type ActivityItemDto,
  type JobDto,
  type JobEventDto,
  type OkDto,
} from '../../../src/web/dto.ts';
import type { JobState } from '../../../src/domain/types.ts';
import { api, errorText, run } from '../api.ts';
import { OverrideDialog } from '../components/OverrideDialog.tsx';

const REFRESH_MS = 5000;
const RETRYABLE: JobState[] = ['failed', 'not_found', 'cancelled'];
const CANCELLABLE: JobState[] = ['requested', 'searching', 'found', 'not_found', 'queued', 'downloading', 'importing', 'failed'];
const CATEGORY_LABEL = { anime: 'Anime', series: 'Serie', movie: 'Film' } as const;
const SOURCE_LABEL = { xtream: 'Xtream', aniworld: 'AniWorld' } as const;

const pad = (n: number) => String(n).padStart(2, '0');
const fmtTime = (iso: string) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
const fmtBytes = (b: number) =>
  b >= 1 << 30 ? `${(b / (1 << 30)).toFixed(2)} GiB` : b >= 1 << 20 ? `${(b / (1 << 20)).toFixed(0)} MiB` : `${Math.ceil(b / 1024)} KiB`;

export function StateBadge({ state }: { state: JobState }) {
  return <span class={`badge s-${state}`}>{JOB_STATE_LABELS[state]}</span>;
}

function Progress({ value }: { value: number }) {
  const pct = Math.round(Math.min(Math.max(value, 0), 1) * 100);
  return (
    <div class="progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div style={{ width: `${pct}%` }} />
      <span>{pct} %</span>
    </div>
  );
}

function History({ jobId }: { jobId: number }) {
  const [events, setEvents] = useState<JobEventDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<JobEventDto[]>('GET', `/jobs/${jobId}/events`).then(setEvents, (e) => setError(errorText(e)));
  }, [jobId]);
  if (error) return <p class="error">{error}</p>;
  if (!events) return <p class="muted">Lade Historie …</p>;
  if (!events.length) return <p class="muted">Keine Einträge.</p>;
  return (
    <ul class="history">
      {events.map((e) => (
        <li key={e.id}>
          <time>{fmtTime(e.at)}</time> {e.fromState ? JOB_STATE_LABELS[e.fromState] + ' → ' : ''}
          <strong>{JOB_STATE_LABELS[e.toState]}</strong>
          {e.message && <span class="muted"> – {e.message}</span>}
        </li>
      ))}
    </ul>
  );
}

function JobRow({ job, onChanged }: { job: JobDto; onChanged: () => void }) {
  const [showHistory, setShowHistory] = useState(false);
  const label =
    job.seasonNumber !== null && job.episodeNumber !== null
      ? `S${pad(job.seasonNumber)}E${pad(job.episodeNumber)}${job.title ? ' · ' + job.title : ''}`
      : job.title;
  const showProgress = job.progress !== null && ['queued', 'downloading', 'importing'].includes(job.state);
  const act = (what: 'retry' | 'cancel') =>
    run(() => api<OkDto>('POST', `/jobs/${job.id}/${what}`), what === 'retry' ? 'Neuer Versuch gestartet' : 'Abgebrochen').then(
      onChanged,
    );

  return (
    <li class="job">
      <div class="job-main">
        <span class="job-title">{label}</span>
        <StateBadge state={job.state} />
        {job.source && <span class="tag">{SOURCE_LABEL[job.source]}</span>}
        {job.language && <span class="tag">{job.language}</span>}
        {job.attempts > 1 && <span class="muted small">Versuch {job.attempts}</span>}
        <span class="spacer" />
        {RETRYABLE.includes(job.state) && (
          <button type="button" class="small" onClick={() => act('retry')}>
            Retry
          </button>
        )}
        {CANCELLABLE.includes(job.state) && (
          <button type="button" class="small ghost" onClick={() => act('cancel')}>
            Abbrechen
          </button>
        )}
        <button type="button" class="small ghost" onClick={() => setShowHistory(!showHistory)} aria-expanded={showHistory}>
          Historie
        </button>
      </div>
      {showProgress && (
        <div class="job-progress">
          <Progress value={job.progress ?? 0} />
          {job.bytesTotal ? (
            <span class="muted small">
              {fmtBytes(job.bytesDone ?? 0)} / {fmtBytes(job.bytesTotal)}
              {job.etaAt ? ` · fertig ca. ${fmtTime(job.etaAt)}` : ''}
            </span>
          ) : null}
        </div>
      )}
      {job.lastError && ['failed', 'not_found'].includes(job.state) && <p class="error small">{job.lastError}</p>}
      {job.nextAttemptAt && RETRYABLE.includes(job.state) && (
        <p class="muted small">Nächster automatischer Versuch: {fmtTime(job.nextAttemptAt)}</p>
      )}
      {showHistory && <History jobId={job.id} />}
    </li>
  );
}

function summarize(jobs: JobDto[]): { counts: [JobState, number][]; progress: number } {
  const map = new Map<JobState, number>();
  for (const j of jobs) map.set(j.state, (map.get(j.state) ?? 0) + 1);
  const progress = jobs.length
    ? jobs.reduce((s, j) => s + (j.state === 'imported' ? 1 : j.state === 'cancelled' ? 0 : (j.progress ?? 0)), 0) / jobs.length
    : 0;
  return { counts: [...map.entries()], progress };
}

function Summary({ jobs }: { jobs: JobDto[] }) {
  const { counts, progress } = summarize(jobs);
  return (
    <span class="summary">
      {counts.map(([state, n]) => (
        <span key={state} class={`badge s-${state}`}>
          {n}× {JOB_STATE_LABELS[state]}
        </span>
      ))}
      <Progress value={progress} />
    </span>
  );
}

function ItemCard({ item, onChanged, onFix }: { item: ActivityItemDto; onChanged: () => void; onFix: () => void }) {
  const research = () =>
    run(() => api<OkDto>('POST', `/media/${item.kind}/${item.id}/research`), 'Suche gestartet').then(onChanged);
  return (
    <article class="card item">
      <header class="item-head">
        {item.posterUrl ? <img class="poster" src={item.posterUrl} alt="" loading="lazy" /> : <div class="poster" />}
        <div class="item-title">
          <h3>
            {item.title} {item.year ? <span class="muted">({item.year})</span> : null}
          </h3>
          <div class="item-meta">
            <span class="tag">{CATEGORY_LABEL[item.category]}</span>
            {item.override && <span class="tag accent">manuelle Zuordnung ({SOURCE_LABEL[item.override.source]})</span>}
            {item.seerrUserId !== null && <span class="muted small">Seerr-Nutzer #{item.seerrUserId}</span>}
            <span class="muted small">angefragt {fmtTime(item.addedAt)}</span>
          </div>
        </div>
        <div class="item-actions">
          <button type="button" class="small" onClick={research}>
            Neu suchen
          </button>
          <button type="button" class="small ghost" onClick={onFix}>
            Zuordnung korrigieren
          </button>
        </div>
      </header>
      {item.kind === 'movie' ? (
        item.job ? (
          <ul class="jobs">
            <JobRow job={item.job} onChanged={onChanged} />
          </ul>
        ) : (
          <p class="muted">Kein Job.</p>
        )
      ) : (
        item.seasons.map((s) => (
          <details key={s.seasonNumber} class="season" open={s.jobs.some((j) => !['imported', 'cancelled'].includes(j.state))}>
            <summary>
              <strong>{s.seasonNumber === 0 ? 'Specials' : `Staffel ${s.seasonNumber}`}</strong>
              <span class="muted small"> · {s.jobs.length} Episoden</span>
              <Summary jobs={s.jobs} />
            </summary>
            <ul class="jobs">
              {s.jobs.map((j) => (
                <JobRow key={j.id} job={j} onChanged={onChanged} />
              ))}
            </ul>
          </details>
        ))
      )}
    </article>
  );
}

type Filter = 'all' | 'active' | 'problems' | 'done';
const FILTERS: [Filter, string][] = [
  ['all', 'Alle'],
  ['active', 'Laufend'],
  ['problems', 'Probleme'],
  ['done', 'Fertig'],
];

function itemJobs(item: ActivityItemDto): JobDto[] {
  return item.kind === 'movie' ? (item.job ? [item.job] : []) : item.seasons.flatMap((s) => s.jobs);
}

function matches(item: ActivityItemDto, filter: Filter, q: string): boolean {
  if (q && !item.title.toLowerCase().includes(q.toLowerCase())) return false;
  const states = itemJobs(item).map((j) => j.state);
  switch (filter) {
    case 'active':
      return states.some((s) => ['requested', 'searching', 'found', 'queued', 'downloading', 'importing'].includes(s));
    case 'problems':
      return states.some((s) => s === 'failed' || s === 'not_found');
    case 'done':
      return states.length > 0 && states.every((s) => s === 'imported');
    default:
      return true;
  }
}

export function Activity() {
  const [items, setItems] = useState<ActivityItemDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>('all');
  const [q, setQ] = useState('');
  const [fixing, setFixing] = useState<ActivityItemDto | null>(null);

  const load = () =>
    api<ActivityItemDto[]>('GET', '/activity').then(
      (data) => {
        setItems(data);
        setError(null);
      },
      (e) => setError(errorText(e)),
    );

  useEffect(() => {
    void load();
    const t = setInterval(() => {
      if (!document.hidden) void load();
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, []);

  const visible = (items ?? []).filter((i) => matches(i, filter, q));
  return (
    <section>
      <div class="toolbar">
        <h2>Aktivität</h2>
        <div class="segmented" role="tablist">
          {FILTERS.map(([f, label]) => (
            <button key={f} type="button" class={filter === f ? 'active' : ''} onClick={() => setFilter(f)}>
              {label}
            </button>
          ))}
        </div>
        <input type="search" placeholder="Titel filtern …" value={q} onInput={(e) => setQ(e.currentTarget.value)} />
      </div>
      {error && <p class="banner error">{error}</p>}
      {!items && !error && <p class="muted">Lade …</p>}
      {items && visible.length === 0 && (
        <p class="muted empty">{items.length ? 'Nichts passt zum Filter.' : 'Noch keine Anfragen. Sobald Seerr etwas anfragt, erscheint es hier.'}</p>
      )}
      {visible.map((item) => (
        <ItemCard key={`${item.kind}-${item.id}`} item={item} onChanged={load} onFix={() => setFixing(item)} />
      ))}
      {fixing && (
        <OverrideDialog
          item={fixing}
          onClose={(changed) => {
            setFixing(null);
            if (changed) void load();
          }}
        />
      )}
    </section>
  );
}
