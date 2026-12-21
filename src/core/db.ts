/**
 * SQLite access via node:sqlite (built in, no native module → clean arm64 builds).
 * Schema per docs/PLAN.md §7. Migrations are append-only: never edit a released
 * migration, add a new one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const MIGRATIONS: string[] = [
  // 1: initial schema
  `
  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE seerr_users (
    seerr_user_id INTEGER PRIMARY KEY,
    display_name  TEXT NOT NULL DEFAULT '',
    anime_langs   TEXT,
    series_langs  TEXT,
    movie_langs   TEXT,
    seen_at       TEXT NOT NULL
  );

  CREATE TABLE root_folders (
    id   INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('anime','series','movie'))
  );

  CREATE TABLE tags (
    id    INTEGER PRIMARY KEY AUTOINCREMENT,
    label TEXT NOT NULL UNIQUE
  );

  CREATE TABLE series (
    id                  INTEGER PRIMARY KEY AUTOINCREMENT,
    tvdb_id             INTEGER NOT NULL UNIQUE,
    tmdb_id             INTEGER,
    imdb_id             TEXT,
    title               TEXT NOT NULL,
    sort_title          TEXT NOT NULL,
    title_slug          TEXT NOT NULL,
    year                INTEGER NOT NULL DEFAULT 0,
    status              TEXT NOT NULL DEFAULT 'continuing',
    overview            TEXT,
    network             TEXT,
    runtime             INTEGER NOT NULL DEFAULT 0,
    first_aired         TEXT,
    series_type         TEXT NOT NULL DEFAULT 'standard',
    is_anime            INTEGER NOT NULL DEFAULT 0,
    monitored           INTEGER NOT NULL DEFAULT 1,
    monitor_new_items   TEXT NOT NULL DEFAULT 'all',
    quality_profile_id  INTEGER NOT NULL DEFAULT 1,
    language_profile_id INTEGER NOT NULL DEFAULT 1,
    root_folder_path    TEXT NOT NULL,
    path                TEXT NOT NULL,
    season_folder       INTEGER NOT NULL DEFAULT 1,
    tags                TEXT NOT NULL DEFAULT '[]',
    poster_url          TEXT,
    added_at            TEXT NOT NULL
  );
  CREATE INDEX idx_series_tmdb ON series(tmdb_id);

  CREATE TABLE seasons (
    series_id     INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    season_number INTEGER NOT NULL,
    monitored     INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (series_id, season_number)
  );

  CREATE TABLE episodes (
    id                      INTEGER PRIMARY KEY AUTOINCREMENT,
    series_id               INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
    season_number           INTEGER NOT NULL,
    episode_number          INTEGER NOT NULL,
    absolute_episode_number INTEGER,
    title                   TEXT NOT NULL DEFAULT '',
    air_date                TEXT,
    air_date_utc            TEXT,
    overview                TEXT,
    monitored               INTEGER NOT NULL DEFAULT 0,
    tmdb_episode_id         INTEGER,
    UNIQUE (series_id, season_number, episode_number)
  );

  CREATE TABLE episode_files (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id    INTEGER NOT NULL UNIQUE REFERENCES episodes(id) ON DELETE CASCADE,
    path          TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    size          INTEGER NOT NULL DEFAULT 0,
    source        TEXT NOT NULL,
    language      TEXT,
    added_at      TEXT NOT NULL
  );

  CREATE TABLE movies (
    id                   INTEGER PRIMARY KEY AUTOINCREMENT,
    tmdb_id              INTEGER NOT NULL UNIQUE,
    imdb_id              TEXT,
    title                TEXT NOT NULL,
    original_title       TEXT,
    sort_title           TEXT NOT NULL,
    title_slug           TEXT NOT NULL,
    year                 INTEGER NOT NULL DEFAULT 0,
    status               TEXT NOT NULL DEFAULT 'released',
    overview             TEXT,
    runtime              INTEGER NOT NULL DEFAULT 0,
    in_cinemas           TEXT,
    digital_release      TEXT,
    physical_release     TEXT,
    is_anime             INTEGER NOT NULL DEFAULT 0,
    monitored            INTEGER NOT NULL DEFAULT 1,
    minimum_availability TEXT NOT NULL DEFAULT 'released',
    quality_profile_id   INTEGER NOT NULL DEFAULT 1,
    root_folder_path     TEXT NOT NULL,
    path                 TEXT NOT NULL,
    tags                 TEXT NOT NULL DEFAULT '[]',
    poster_url           TEXT,
    added_at             TEXT NOT NULL
  );

  CREATE TABLE movie_files (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    movie_id      INTEGER NOT NULL UNIQUE REFERENCES movies(id) ON DELETE CASCADE,
    path          TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    size          INTEGER NOT NULL DEFAULT 0,
    source        TEXT NOT NULL,
    language      TEXT,
    added_at      TEXT NOT NULL
  );

  CREATE TABLE jobs (
    id               INTEGER PRIMARY KEY AUTOINCREMENT,
    kind             TEXT NOT NULL CHECK (kind IN ('movie','episode')),
    movie_id         INTEGER REFERENCES movies(id) ON DELETE CASCADE,
    episode_id       INTEGER REFERENCES episodes(id) ON DELETE CASCADE,
    state            TEXT NOT NULL,
    source           TEXT,
    source_ref       TEXT,
    language         TEXT,
    seerr_user_id    INTEGER,
    attempts         INTEGER NOT NULL DEFAULT 0,
    last_error       TEXT,
    download_id      TEXT,
    bytes_total      INTEGER,
    bytes_done       INTEGER,
    eta_at           TEXT,
    next_attempt_at  TEXT,
    not_found_since  TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL,
    CHECK ((kind = 'movie' AND movie_id IS NOT NULL) OR (kind = 'episode' AND episode_id IS NOT NULL))
  );
  CREATE INDEX idx_jobs_state ON jobs(state);
  CREATE INDEX idx_jobs_movie ON jobs(movie_id);
  CREATE INDEX idx_jobs_episode ON jobs(episode_id);
  CREATE INDEX idx_jobs_download ON jobs(download_id);

  CREATE TABLE job_events (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
    from_state TEXT,
    to_state   TEXT NOT NULL,
    message    TEXT,
    at         TEXT NOT NULL
  );
  CREATE INDEX idx_job_events_job ON job_events(job_id);

  CREATE TABLE match_overrides (
    id             INTEGER PRIMARY KEY AUTOINCREMENT,
    media_kind     TEXT NOT NULL CHECK (media_kind IN ('movie','series')),
    media_id       INTEGER NOT NULL,
    source         TEXT NOT NULL,
    ref            TEXT NOT NULL,
    season_map     TEXT,
    episode_offset INTEGER NOT NULL DEFAULT 0,
    created_at     TEXT NOT NULL,
    UNIQUE (media_kind, media_id, source)
  );

  CREATE TABLE commands (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    app        TEXT NOT NULL CHECK (app IN ('sonarr','radarr')),
    name       TEXT NOT NULL,
    body       TEXT NOT NULL,
    status     TEXT NOT NULL,
    queued_at  TEXT NOT NULL,
    started_at TEXT,
    ended_at   TEXT
  );

  CREATE TABLE xtream_catalog (
    kind                TEXT NOT NULL CHECK (kind IN ('vod','series')),
    xtream_id           INTEGER NOT NULL,
    name                TEXT NOT NULL,
    norm_name           TEXT NOT NULL,
    tmdb_id             INTEGER,
    year                INTEGER,
    category_id         TEXT,
    container_extension TEXT,
    updated_at          TEXT NOT NULL,
    PRIMARY KEY (kind, xtream_id)
  );
  CREATE INDEX idx_xtream_tmdb ON xtream_catalog(kind, tmdb_id);
  CREATE INDEX idx_xtream_norm ON xtream_catalog(kind, norm_name);

  CREATE TABLE xtream_categories (
    kind        TEXT NOT NULL CHECK (kind IN ('vod','series')),
    category_id TEXT NOT NULL,
    name        TEXT NOT NULL,
    PRIMARY KEY (kind, category_id)
  );

  CREATE TABLE anime_ids (
    tvdb_id       INTEGER,
    tmdb_tv_id    INTEGER,
    tmdb_movie_id INTEGER,
    imdb_id       TEXT
  );
  CREATE INDEX idx_anime_tvdb ON anime_ids(tvdb_id);
  CREATE INDEX idx_anime_tmdb_tv ON anime_ids(tmdb_tv_id);
  CREATE INDEX idx_anime_tmdb_movie ON anime_ids(tmdb_movie_id);

  CREATE TABLE tmdb_cache (
    key        TEXT PRIMARY KEY,
    json       TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  `,
  // 2: download fallback – sources whose download failed in the current attempt (JSON array)
  `ALTER TABLE jobs ADD COLUMN failed_sources TEXT;`,
];

export function migrate(db: Db): number {
  db.exec('CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)');
  const row = db.prepare('SELECT version FROM schema_version').get() as { version: number } | undefined;
  let version = row?.version ?? 0;
  if (!row) db.prepare('INSERT INTO schema_version (version) VALUES (0)').run();
  while (version < MIGRATIONS.length) {
    const sql = MIGRATIONS[version]!;
    db.exec('BEGIN');
    try {
      db.exec(sql);
      version += 1;
      db.prepare('UPDATE schema_version SET version = ?').run(version);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  return version;
}

export function openDatabase(file: string): Db {
  const memory = file === ':memory:';
  if (!memory) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  if (!memory) {
    // Secrets are stored here (docs/PLAN.md §14 #6): owner read/write only.
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* not fatal (e.g. foreign-owned volume) */
    }
    db.exec('PRAGMA journal_mode = WAL');
  }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

/** Run fn inside a transaction (node:sqlite has no helper). Nested calls join the outer transaction. */
export function tx<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export const nowIso = (): string => new Date().toISOString();

/** Parse a JSON column; returns fallback on null/invalid. */
export function parseJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || value === '') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
