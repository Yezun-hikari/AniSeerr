import { describe, expect, it } from 'vitest';
import { JOB_STATES, type JobState } from '../domain/types.ts';
import { InvalidTransitionError, allowedNext, assertTransition, canTransition } from './stateMachine.ts';

describe('job state machine', () => {
  it('allows the happy path requested → imported', () => {
    const path: JobState[] = ['requested', 'searching', 'found', 'queued', 'downloading', 'importing', 'imported'];
    for (let i = 1; i < path.length; i++) expect(() => assertTransition(path[i - 1]!, path[i]!)).not.toThrow();
  });

  it('allows not_found → re-search and failed → retry', () => {
    expect(canTransition('searching', 'not_found')).toBe(true);
    expect(canTransition('not_found', 'searching')).toBe(true);
    expect(canTransition('downloading', 'failed')).toBe(true);
    expect(canTransition('failed', 'searching')).toBe(true);
  });

  it('every non-terminal state can be cancelled', () => {
    for (const s of JOB_STATES) {
      if (s === 'cancelled' || s === 'imported') continue;
      expect(canTransition(s, 'cancelled'), s).toBe(true);
    }
  });

  it('rejects skipping steps and leaving imported sideways', () => {
    for (const [from, to] of [
      ['requested', 'downloading'],
      ['requested', 'imported'],
      ['searching', 'imported'],
      ['found', 'imported'],
      ['not_found', 'downloading'],
      ['imported', 'failed'],
      ['imported', 'downloading'],
      ['cancelled', 'imported'],
    ] as [JobState, JobState][]) {
      expect(canTransition(from, to), `${from}→${to}`).toBe(false);
      expect(() => assertTransition(from, to)).toThrow(InvalidTransitionError);
    }
  });

  it('every state has at least one exit and only known targets', () => {
    for (const s of JOB_STATES) {
      expect(allowedNext(s).length).toBeGreaterThan(0);
      for (const t of allowedNext(s)) expect(JOB_STATES).toContain(t);
    }
  });
});
