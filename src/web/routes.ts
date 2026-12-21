/**
 * UI API under /api/ui (registered with that prefix by registerWeb). All routes require a session
 * (see auth.ts) except /auth/*. Inputs are validated with zod; errors are `{ error: <German text> }`.
 */
import crypto from 'node:crypto';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Db, parseJson } from '../core/db.ts';
import type { Logger } from '../core/logger.ts';
import { SECRET_KEYS, settingsSchema, type Settings, type SettingsKey, type SettingsStore } from '../core/settings.ts';
import { LANGUAGES, SOURCES, type Language } from '../domain/types.ts';
import { UiBackendError, type UiBackend } from './backend.ts';
import type {
  ArrKeyDto,
  OverrideInputDto,
  RootFolderDto,
  SecretKey,
  SeerrUserDto,
  SettingsDto,
  SettingsValuesDto,
} from './dto.ts';

export interface UiApiDeps {
  settings: SettingsStore;
  db: Db;
  backend: UiBackend;
  log: Logger;
}

// Compile-time drift check: SettingsValuesDto must match the non-secret part of Settings.
type NonSecretSettings = Omit<Settings, SecretKey>;
const _settingsDtoMatches: [
  SettingsValuesDto extends NonSecretSettings ? true : false,
  NonSecretSettings extends SettingsValuesDto ? true : false,
  SecretKey extends SettingsKey ? true : false,
] = [true, true, true];
void _settingsDtoMatches;

/** Error with HTTP status and German message, answered as `{ error }`. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function describeIssues(err: z.ZodError): string {
  return err.issues
    .map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message))
    .join('; ');
}

function parse<T extends z.ZodType>(schema: T, data: unknown, what = 'Eingabe'): z.output<T> {
  const r = schema.safeParse(data);
  if (!r.success) throw new HttpError(400, `Ungültige ${what}: ${describeIssues(r.error)}`);
  return r.data;
}

const idParam = z.object({ id: z.coerce.number().int().positive() });
const mediaParams = z.object({ kind: z.enum(['movie', 'series']), id: z.coerce.number().int().positive() });
const testParams = z.object({ target: z.enum(['tmdb', 'xtream', 'aniworld', 'smtp']) });

const uniqueList = <T extends z.ZodType>(item: T) =>
  z.array(item).refine((a) => new Set(a).size === a.length, 'Einträge doppelt');

const langList = uniqueList(z.enum(LANGUAGES)).refine((a) => a.length > 0, 'mindestens eine Sprache');
const userUpdate = z.object({
  animeLangs: langList.nullable(),
  seriesLangs: langList.nullable(),
  movieLangs: langList.nullable(),
});

const rootFolderInput = z.object({
  path: z
    .string()
    .trim()
    .min(1, 'Pfad fehlt')
    .refine((p) => path.posix.isAbsolute(p), 'Pfad muss absolut sein (mit / beginnen)'),
  kind: z.enum(['anime', 'series', 'movie']),
});

const httpUrl = z
  .string()
  .refine((u) => {
    try {
      const p = new URL(u).protocol;
      return p === 'http:' || p === 'https:';
    } catch {
      return false;
    }
  }, 'muss eine http(s)-URL sein');

/** Extra checks on top of settingsSchema (URLs, duplicate-free ordered lists). */
const settingsExtra = z.object({
  xtreamUrl: z.union([z.literal(''), httpUrl]).optional(),
  aniworldUrl: z.union([z.literal(''), httpUrl]).optional(),
  animeListUrl: httpUrl.optional(),
  aniworldDownloadPath: z
    .string()
    .refine((p) => path.posix.isAbsolute(p), 'Pfad muss absolut sein')
    .optional(),
  langAnime: uniqueList(z.string()).optional(),
  langSeries: uniqueList(z.string()).optional(),
  langMovies: uniqueList(z.string()).optional(),
  sitesAnime: uniqueList(z.string()).optional(),
  sitesSeries: uniqueList(z.string()).optional(),
  sitesMovies: uniqueList(z.string()).optional(),
});

const candidatesQuery = z.object({
  term: z.string().trim().max(200).optional(),
  source: z.enum(SOURCES).optional(),
});

const overrideBody = z
  .object({
    source: z.enum(SOURCES),
    ref: z.looseObject({ source: z.enum(SOURCES), kind: z.string() }).optional(),
    xtreamId: z.number().int().positive().optional(),
    url: httpUrl.optional(),
    seasonMap: z.record(z.string().regex(/^\d+$/, 'Staffelnummer erwartet'), z.number().int().min(0)).nullable().default(null),
    episodeOffset: z.number().int().min(-10000).max(10000).default(0),
  })
  .superRefine((v, ctx) => {
    const given = [v.ref, v.xtreamId, v.url].filter((x) => x !== undefined).length;
    if (given !== 1) ctx.addIssue({ code: 'custom', message: 'genau eines von Kandidat, Xtream-ID oder URL angeben' });
    if (v.ref && v.ref.source !== v.source) ctx.addIssue({ code: 'custom', message: 'Quelle des Kandidaten passt nicht' });
    if (v.xtreamId !== undefined && v.source !== 'xtream')
      ctx.addIssue({ code: 'custom', message: 'Xtream-ID nur mit Quelle xtream' });
    if (v.url !== undefined && v.source !== 'aniworld')
      ctx.addIssue({ code: 'custom', message: 'URL nur mit Quelle aniworld' });
  });

interface UserRow {
  seerr_user_id: number;
  display_name: string;
  anime_langs: string | null;
  series_langs: string | null;
  movie_langs: string | null;
  seen_at: string;
}

const toUser = (r: UserRow): SeerrUserDto => ({
  id: r.seerr_user_id,
  displayName: r.display_name,
  animeLangs: parseJson<Language[] | null>(r.anime_langs, null),
  seriesLangs: parseJson<Language[] | null>(r.series_langs, null),
  movieLangs: parseJson<Language[] | null>(r.movie_langs, null),
  seenAt: r.seen_at,
});

const isUniqueViolation = (err: unknown): boolean => err instanceof Error && /UNIQUE constraint/i.test(err.message);

export function registerUiApi(api: FastifyInstance, deps: UiApiDeps): void {
  const { settings, db, backend, log } = deps;

  api.setErrorHandler(async (err, _req, reply) => {
    if (err instanceof HttpError || err instanceof UiBackendError) {
      return reply.code(err.status).send({ error: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'Ungültige Anfrage' });
    }
    log.error('UI-API-Fehler', err);
    return reply.code(500).send({ error: 'Interner Fehler' });
  });

  // ---------------------------------------------------------------- settings

  const settingsDto = (): SettingsDto => settings.publicView() as unknown as SettingsDto;

  api.get('/settings', async () => settingsDto());

  api.put('/settings', async (req) => {
    const body = parse(z.record(z.string(), z.unknown()), req.body, 'Einstellungen');
    const known = settingsSchema.shape;
    const partial: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(body)) {
      if (!(key in known)) throw new HttpError(400, `Unbekannte Einstellung: ${key}`);
      const k = key as SettingsKey;
      const secret = SECRET_KEYS.includes(k);
      if (secret && value === '') continue; // keep
      if (settings.isLocked(k)) {
        throw new HttpError(400, `„${key}“ ist über eine Umgebungsvariable gesetzt und kann hier nicht geändert werden.`);
      }
      if (secret) {
        if (value === null) partial[key] = '';
        else if (typeof value === 'string') partial[key] = value;
        else throw new HttpError(400, `Ungültige Einstellungen: ${key}: Text oder null erwartet`);
      } else {
        partial[key] = value;
      }
    }
    parse(settingsExtra, partial, 'Einstellungen');
    const r = settingsSchema.safeParse({ ...settings.get(), ...partial });
    if (!r.success) throw new HttpError(400, `Ungültige Einstellungen: ${describeIssues(r.error)}`);
    settings.update(partial as Partial<Settings>);
    log.info(`Einstellungen geändert: ${Object.keys(partial).join(', ') || '(keine)'}`);
    return settingsDto();
  });

  api.get('/arr-key', async (): Promise<ArrKeyDto> => ({
    arrApiKey: settings.get().arrApiKey,
    locked: settings.isLocked('arrApiKey'),
  }));

  api.post('/settings/regenerate-arr-key', async (): Promise<ArrKeyDto> => {
    if (settings.isLocked('arrApiKey')) {
      throw new HttpError(400, 'Der API-Key ist über die Umgebungsvariable ARR_API_KEY gesetzt und kann nicht neu erzeugt werden.');
    }
    settings.update({ arrApiKey: crypto.randomBytes(16).toString('hex') });
    log.info('Fake-API-Key neu erzeugt');
    return { arrApiKey: settings.get().arrApiKey, locked: false };
  });

  // ---------------------------------------------------------------- root folders

  const getFolder = (id: number): RootFolderDto | undefined =>
    db.prepare('SELECT id, path, kind FROM root_folders WHERE id = ?').get(id) as RootFolderDto | undefined;

  const normalizeDir = (p: string): string => {
    const n = path.posix.normalize(p);
    return n.length > 1 ? n.replace(/\/+$/, '') : n;
  };

  api.get('/root-folders', async () =>
    db.prepare('SELECT id, path, kind FROM root_folders ORDER BY kind, path').all() as unknown as RootFolderDto[],
  );

  api.post('/root-folders', async (req, reply) => {
    const input = parse(rootFolderInput, req.body, 'Root-Folder');
    try {
      const r = db.prepare('INSERT INTO root_folders (path, kind) VALUES (?, ?)').run(normalizeDir(input.path), input.kind);
      return reply.code(201).send(getFolder(Number(r.lastInsertRowid)));
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, 'Dieser Pfad ist bereits eingetragen.');
      throw err;
    }
  });

  api.put('/root-folders/:id', async (req) => {
    const { id } = parse(idParam, req.params, 'ID');
    const input = parse(rootFolderInput, req.body, 'Root-Folder');
    if (!getFolder(id)) throw new HttpError(404, 'Root-Folder nicht gefunden');
    try {
      db.prepare('UPDATE root_folders SET path = ?, kind = ? WHERE id = ?').run(normalizeDir(input.path), input.kind, id);
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, 'Dieser Pfad ist bereits eingetragen.');
      throw err;
    }
    return getFolder(id);
  });

  api.delete('/root-folders/:id', async (req) => {
    const { id } = parse(idParam, req.params, 'ID');
    const r = db.prepare('DELETE FROM root_folders WHERE id = ?').run(id);
    if (r.changes === 0) throw new HttpError(404, 'Root-Folder nicht gefunden');
    return { ok: true };
  });

  // ---------------------------------------------------------------- seerr users

  api.get('/users', async () =>
    (db.prepare('SELECT * FROM seerr_users ORDER BY seerr_user_id').all() as unknown as UserRow[]).map(toUser),
  );

  api.put('/users/:id', async (req) => {
    const { id } = parse(idParam, req.params, 'ID');
    const input = parse(userUpdate, req.body, 'Sprachauswahl');
    const json = (v: Language[] | null) => (v === null ? null : JSON.stringify(v));
    const r = db
      .prepare('UPDATE seerr_users SET anime_langs = ?, series_langs = ?, movie_langs = ? WHERE seerr_user_id = ?')
      .run(json(input.animeLangs), json(input.seriesLangs), json(input.movieLangs), id);
    if (r.changes === 0) throw new HttpError(404, 'Nutzer nicht gefunden');
    return toUser(db.prepare('SELECT * FROM seerr_users WHERE seerr_user_id = ?').get(id) as unknown as UserRow);
  });

  // ---------------------------------------------------------------- connection tests, xtream

  api.post('/test/:target', async (req) => {
    const { target } = parse(testParams, req.params, 'Ziel');
    try {
      return await backend.testConnection(target);
    } catch (err) {
      log.warn(`Verbindungstest ${target} fehlgeschlagen`, err);
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  });

  api.get('/xtream/categories', async () => backend.xtreamCategories());

  // ---------------------------------------------------------------- activity

  api.get('/activity', async () => backend.listActivity());

  api.get('/jobs/:id/events', async (req) => {
    const { id } = parse(idParam, req.params, 'ID');
    const events = await backend.jobEvents(id);
    if (!events) throw new HttpError(404, 'Job nicht gefunden');
    return events;
  });

  api.post('/jobs/:id/retry', async (req) => backend.retryJob(parse(idParam, req.params, 'ID').id));
  api.post('/jobs/:id/cancel', async (req) => backend.cancelJob(parse(idParam, req.params, 'ID').id));

  api.post('/media/:kind/:id/research', async (req) => {
    const { kind, id } = parse(mediaParams, req.params, 'Adresse');
    return backend.research(kind, id);
  });

  api.get('/media/:kind/:id/candidates', async (req) => {
    const { kind, id } = parse(mediaParams, req.params, 'Adresse');
    const q = parse(candidatesQuery, req.query, 'Suche');
    const query: { term?: string; source?: (typeof SOURCES)[number] } = {};
    if (q.term) query.term = q.term;
    if (q.source) query.source = q.source;
    return backend.candidates(kind, id, query);
  });

  api.put('/media/:kind/:id/override', async (req) => {
    const { kind, id } = parse(mediaParams, req.params, 'Adresse');
    const v = parse(overrideBody, req.body, 'Zuordnung');
    const input: OverrideInputDto = {
      source: v.source,
      seasonMap: kind === 'series' ? v.seasonMap : null,
      episodeOffset: kind === 'series' ? v.episodeOffset : 0,
    };
    if (v.ref) input.ref = v.ref as unknown as NonNullable<OverrideInputDto['ref']>;
    if (v.xtreamId !== undefined) input.xtreamId = v.xtreamId;
    if (v.url !== undefined) input.url = v.url;
    return backend.setOverride(kind, id, input);
  });

  api.delete('/media/:kind/:id/override', async (req) => {
    const { kind, id } = parse(mediaParams, req.params, 'Adresse');
    return backend.clearOverride(kind, id);
  });

}
