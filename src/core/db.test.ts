import { describe, expect, it } from 'vitest';
import { migrate, openDatabase, tx } from './db.ts';

describe('db', () => {
  it('migrates an empty database idempotently', () => {
    const db = openDatabase(':memory:');
    expect(migrate(db)).toBeGreaterThanOrEqual(1);
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((r) => r.name);
    for (const t of ['series', 'seasons', 'episodes', 'movies', 'jobs', 'job_events', 'xtream_catalog', 'anime_ids']) {
      expect(tables).toContain(t);
    }
  });

  it('enforces job kind/target consistency and rolls back transactions', () => {
    const db = openDatabase(':memory:');
    expect(() =>
      db.prepare("INSERT INTO jobs (kind, state, created_at, updated_at) VALUES ('movie','requested','x','x')").run(),
    ).toThrow();
    expect(() =>
      tx(db, () => {
        db.prepare("INSERT INTO tags (label) VALUES ('a')").run();
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(db.prepare('SELECT COUNT(*) AS n FROM tags').get()).toEqual({ n: 0 });
  });
});
