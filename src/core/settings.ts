/**
 * Runtime settings: stored as key/value JSON in the `settings` table, overridable by env.
 * Env values win, are never written to the DB and are shown as locked in the UI
 * (docs/PLAN.md §9, §14 #6).
 */
import crypto from 'node:crypto';
import { z } from 'zod';
import { LANGUAGES, ANIWORLD_MOVIE_SITES, ANIWORLD_SERIES_SITES } from '../domain/types.ts';
import { type Db, nowIso } from './db.ts';
import { registerSecret } from './logger.ts';

const language = z.enum(LANGUAGES);
const seriesSite = z.enum(ANIWORLD_SERIES_SITES);
const movieSite = z.enum(ANIWORLD_MOVIE_SITES);

export const settingsSchema = z.object({
  /** API key Seerr uses for the fake Sonarr/Radarr. Generated on first start if empty. */
  arrApiKey: z.string().default(''),

  tmdbApiKey: z.string().default(''),
  tmdbLanguage: z.string().default('de-DE'),

  xtreamEnabled: z.boolean().default(true),
  xtreamUrl: z.string().default(''),
  xtreamUsername: z.string().default(''),
  xtreamPassword: z.string().default(''),
  xtreamUserAgent: z
    .string()
    .default('Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'),
  xtreamMaxParallel: z.number().int().min(1).max(8).default(1),
  xtreamCatalogRefreshHours: z.number().min(1).max(168).default(6),
  /** Key `${'vod'|'series'}:${categoryId}` → language, or 'ignore' to never use that category. Unmapped = German Dub. */
  xtreamCategoryLanguages: z.record(z.string(), z.union([language, z.literal('ignore')])).default({}),

  aniworldEnabled: z.boolean().default(true),
  aniworldUrl: z.string().default(''),
  aniworldApiKey: z.string().default(''),
  aniworldProvider: z.string().default('VOE'),
  aniworldCustomPathId: z.number().int().nullable().default(null),
  /** Where AniSeerr sees the AniWorld-Downloader's download root (shared volume). */
  aniworldDownloadPath: z.string().default('/downloads/aniworld'),

  /** Site priority (drag & drop), first = tried first. */
  sitesAnime: z.array(seriesSite).default(['aniworld']),
  sitesSeries: z.array(seriesSite).default(['sto', 'burningseries', 'kinox', 'moflix']),
  sitesMovies: z.array(movieSite).default(['megakino', 'filmpalast', 'filmo', 'moflix', 'kinox']),

  langAnime: z.array(language).min(1).default(['German Dub', 'German Sub', 'English Sub']),
  langSeries: z.array(language).min(1).default(['German Dub', 'English Dub']),
  langMovies: z.array(language).min(1).default(['German Dub', 'English Dub']),

  notFoundRetryHours: z.number().min(1).default(12),
  notFoundRetryDays: z.number().min(1).default(14),
  failedMaxAttempts: z.number().int().min(1).default(3),
  pollIntervalSeconds: z.number().int().min(5).default(15),

  animeListUrl: z
    .string()
    .default('https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json'),
  animeListRefreshDays: z.number().min(1).default(7),

  notifyEmailEnabled: z.boolean().default(false),
  smtpHost: z.string().default(''),
  smtpPort: z.number().int().min(1).max(65535).default(587),
  /** true = TLS from connect (port 465); false = STARTTLS when offered. */
  smtpSecure: z.boolean().default(false),
  smtpUser: z.string().default(''),
  smtpPassword: z.string().default(''),
  smtpFrom: z.string().default(''),
  /** Comma-separated recipients. */
  notifyEmailTo: z.string().default(''),
});

export type Settings = z.infer<typeof settingsSchema>;
export type SettingsKey = keyof Settings;

export const SECRET_KEYS: readonly SettingsKey[] = ['arrApiKey', 'tmdbApiKey', 'xtreamPassword', 'aniworldApiKey', 'smtpPassword'];

/** Env variable → setting. */
export const ENV_MAP: Partial<Record<SettingsKey, string>> = {
  arrApiKey: 'ARR_API_KEY',
  tmdbApiKey: 'TMDB_API_KEY',
  xtreamUrl: 'XTREAM_URL',
  xtreamUsername: 'XTREAM_USERNAME',
  xtreamPassword: 'XTREAM_PASSWORD',
  aniworldUrl: 'ANIWORLD_URL',
  aniworldApiKey: 'ANIWORLD_API_KEY',
  aniworldDownloadPath: 'ANIWORLD_DOWNLOAD_PATH',
  smtpHost: 'SMTP_HOST',
  smtpUser: 'SMTP_USER',
  smtpPassword: 'SMTP_PASSWORD',
  smtpFrom: 'SMTP_FROM',
  notifyEmailTo: 'NOTIFY_EMAIL_TO',
};

export interface PublicSettings {
  values: Partial<Settings>;
  /** Secrets: only whether they are set. */
  secrets: Partial<Record<SettingsKey, boolean>>;
  /** Keys controlled by env (read-only in the UI). */
  locked: SettingsKey[];
}

export class SettingsStore {
  private cache: Settings;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly db: Db,
    env: NodeJS.ProcessEnv = process.env,
  ) {
    this.env = env;
    this.cache = this.load();
    if (!this.cache.arrApiKey) {
      this.update({ arrApiKey: crypto.randomBytes(16).toString('hex') });
    }
    this.registerSecrets();
  }

  get(): Settings {
    return structuredClone(this.cache);
  }

  isLocked(key: SettingsKey): boolean {
    const envName = ENV_MAP[key];
    return !!envName && !!this.env[envName];
  }

  /** Validates and stores the given keys. Locked (env) keys are rejected. Returns the new settings. */
  update(partial: Partial<Settings>): Settings {
    const merged = settingsSchema.parse({ ...this.cache, ...partial });
    const stmt = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    for (const key of Object.keys(partial) as SettingsKey[]) {
      if (!(key in settingsSchema.shape)) continue;
      if (this.isLocked(key)) throw new Error(`Setting ${key} is set via environment and cannot be changed`);
      stmt.run(key, JSON.stringify(merged[key]));
    }
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run('_updatedAt', JSON.stringify(nowIso()));
    this.cache = this.load();
    this.registerSecrets();
    return this.get();
  }

  publicView(): PublicSettings {
    const values: Partial<Settings> = {};
    const secrets: Partial<Record<SettingsKey, boolean>> = {};
    for (const key of Object.keys(settingsSchema.shape) as SettingsKey[]) {
      if (SECRET_KEYS.includes(key)) secrets[key] = !!this.cache[key];
      else (values as Record<string, unknown>)[key] = this.cache[key];
    }
    const locked = (Object.keys(ENV_MAP) as SettingsKey[]).filter((k) => this.isLocked(k));
    return { values, secrets, locked };
  }

  private load(): Settings {
    const raw: Record<string, unknown> = {};
    for (const row of this.db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[]) {
      try {
        raw[row.key] = JSON.parse(row.value);
      } catch {
        /* ignore corrupt value → default */
      }
    }
    for (const [key, envName] of Object.entries(ENV_MAP)) {
      const v = envName ? this.env[envName] : undefined;
      if (v) raw[key] = v;
    }
    const parsed = settingsSchema.safeParse(raw);
    if (parsed.success) return parsed.data;
    // Drop invalid keys one by one instead of failing the whole start.
    const cleaned = { ...raw };
    for (const issue of parsed.error.issues) {
      const k = issue.path[0];
      if (typeof k === 'string') delete cleaned[k];
    }
    return settingsSchema.parse(cleaned);
  }

  private registerSecrets(): void {
    for (const k of SECRET_KEYS) registerSecret(this.cache[k] as string);
    registerSecret(this.cache.xtreamUsername);
  }
}

/** Process-level config that is not editable at runtime. */
export interface AppEnv {
  port: number;
  dataDir: string;
  adminPassword: string;
  sessionSecret: string;
  /** Default root folders created on first start. */
  defaultRootFolders: { path: string; kind: 'movie' | 'series' | 'anime' }[];
}

export function loadAppEnv(env: NodeJS.ProcessEnv = process.env): AppEnv {
  const adminPassword = env.ADMIN_PASSWORD ?? '';
  const sessionSecret = env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  registerSecret(adminPassword);
  registerSecret(sessionSecret);
  return {
    port: Number(env.PORT) || 5010,
    dataDir: env.DATA_DIR || '/data',
    adminPassword,
    sessionSecret,
    defaultRootFolders: [
      { path: env.MOVIES_PATH || '/media/movies', kind: 'movie' },
      { path: env.TV_PATH || '/media/tv', kind: 'series' },
      { path: env.ANIME_PATH || '/media/anime', kind: 'anime' },
    ],
  };
}
