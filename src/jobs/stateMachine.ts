/**
 * Job state machine (docs/PLAN.md §5). Pure: no I/O. The engine calls `assertTransition`
 * before every state change, so an invalid change is a bug that fails loudly.
 */
import type { JobState } from '../domain/types.ts';

const TRANSITIONS: Record<JobState, readonly JobState[]> = {
  requested: ['searching', 'cancelled'],
  searching: ['found', 'not_found', 'failed', 'cancelled'],
  found: ['queued', 'failed', 'searching', 'cancelled'],
  not_found: ['searching', 'found', 'cancelled'],
  queued: ['downloading', 'importing', 'failed', 'cancelled', 'queued', 'searching'],
  downloading: ['importing', 'failed', 'cancelled', 'queued', 'downloading', 'searching'],
  importing: ['imported', 'failed', 'cancelled', 'queued'],
  imported: ['requested', 'searching'],
  failed: ['searching', 'found', 'cancelled'],
  cancelled: ['requested', 'searching', 'found'],
};

/*
 * Notes on the less obvious edges:
 * - queued → queued / downloading → downloading: progress updates and re-enqueue after a restart.
 * - downloading → queued: source lost the download (e.g. restart) and it is re-enqueued.
 * - queued → importing: a source reports completion without ever reporting "downloading" (fast/poll gap).
 * - found/queued/downloading → searching: the source refused the enqueue or the download failed
 *   → search again without that source/site (download fallback, issue #15).
 * - not_found/failed/cancelled → found: manual correction sets a match directly.
 * - imported → requested/searching: file deleted on disk or "search again" forced by the user.
 * - importing → queued: restart recovery (import interrupted) or the source forgot the finished download;
 *   the download is re-polled / re-enqueued (Xtream finds the finished temp file, AniWorld reports completed).
 */

export class InvalidTransitionError extends Error {
  constructor(
    readonly from: JobState,
    readonly to: JobState,
  ) {
    super(`Invalid job state transition ${from} → ${to}`);
    this.name = 'InvalidTransitionError';
  }
}

export function canTransition(from: JobState, to: JobState): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: JobState, to: JobState): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

export function allowedNext(from: JobState): readonly JobState[] {
  return TRANSITIONS[from];
}

/** German labels for UI and logs. */
export const STATE_LABELS_DE: Record<JobState, string> = {
  requested: 'angefragt',
  searching: 'sucht',
  found: 'gefunden',
  not_found: 'nicht gefunden',
  queued: 'in Warteschlange',
  downloading: 'lädt',
  importing: 'importiert gerade',
  imported: 'importiert',
  failed: 'fehlgeschlagen',
  cancelled: 'abgebrochen',
};
