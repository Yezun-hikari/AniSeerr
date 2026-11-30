/**
 * Fake Sonarr v4 (`/sonarr/api/v3`) and fake Radarr v7 (`/radarr/api/v3`) for Seerr.
 *
 * Usage (app composer):
 *   const app = Fastify({ ...ARR_FASTIFY_OPTIONS, ...yourOptions });
 *   registerArr(app, deps);
 *
 * The Fastify instance MUST be created with ARR_FASTIFY_OPTIONS (case-insensitive routing like ASP.NET,
 * trailing slashes ignored). Seerr calls e.g. `/qualityProfile` (docs/research/sonarr-radarr-api.md §2.1).
 */
import crypto from 'node:crypto';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../core/db.ts';
import type { Logger } from '../core/logger.ts';
import type { SettingsStore } from '../core/settings.ts';
import type { AnimeIndex, JobControl, MetadataProvider } from '../domain/contracts.ts';
import type { Library } from '../library/index.ts';
import { registerCommonRoutes } from './common.ts';
import { sendBadRequest, sendEmpty, sendJson, queryAll } from './http.ts';
import { registerRadarrRoutes } from './radarr.ts';
import type { App } from './resources.ts';
import { registerSonarrRoutes } from './sonarr.ts';

export interface ArrDeps {
  db: Db;
  settings: SettingsStore;
  library: Library;
  metadata: MetadataProvider;
  anime: AnimeIndex;
  jobs: JobControl;
  log: Logger;
  /** Process start (system/status.startTime). Default: time of registerArr. */
  startTime?: Date;
  /** Clock (tests). */
  now?: () => Date;
}

export interface ArrContext {
  app: App;
  deps: ArrDeps;
  log: Logger;
  now: () => Date;
  startTime: Date;
  urlBase: string;
}

/** Fastify server options the fake *arr API requires. Spread them into the `Fastify({...})` call. */
export const ARR_FASTIFY_OPTIONS = {
  routerOptions: { caseSensitive: false, ignoreTrailingSlash: true },
} as const;

export const SONARR_PREFIX = '/sonarr/api/v3';
export const RADARR_PREFIX = '/radarr/api/v3';

// ------------------------------------------------------------------ auth (sonarr-radarr-api.md §1)

function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

/** Key lookup order like Sonarr: query `apikey` (wins even when empty), then `X-Api-Key`, then `Authorization: Bearer`. */
export function extractApiKey(req: FastifyRequest): string | undefined {
  const q = queryAll(req, 'apikey');
  if (q.length) return q[0];
  const header = req.headers['x-api-key'];
  if (typeof header === 'string') return header;
  if (Array.isArray(header) && header[0] !== undefined) return header[0];
  const auth = req.headers.authorization;
  if (typeof auth === 'string') return auth.replace(/^Bearer\s+/i, '');
  return undefined;
}

export function isAuthorized(req: FastifyRequest, expected: string): boolean {
  const key = extractApiKey(req);
  if (!key || !key.trim() || !expected) return false;
  return safeEqual(key, expected);
}

// ------------------------------------------------------------------ plugin

function makePlugin(app: App, deps: ArrDeps) {
  return async (instance: FastifyInstance) => {
    const ctx: ArrContext = {
      app,
      deps,
      log: deps.log.child(app),
      now: deps.now ?? (() => new Date()),
      startTime: deps.startTime ?? new Date(),
      urlBase: `/${app}`,
    };

    // Seerr sends `Content-Type: application/json` on every request, including GET/DELETE without a body.
    instance.removeContentTypeParser('application/json');
    instance.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
      const text = typeof body === 'string' ? body : body.toString('utf8');
      if (!text.trim()) return done(null, undefined);
      try {
        done(null, JSON.parse(text));
      } catch {
        const err = new Error('Invalid JSON body') as Error & { statusCode: number; code: string };
        err.statusCode = 400;
        err.code = 'ARR_INVALID_JSON';
        done(err, undefined);
      }
    });
    // Tolerate clients that post JSON as text/plain.
    instance.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
      const text = typeof body === 'string' ? body : body.toString('utf8');
      if (!text.trim()) return done(null, undefined);
      try {
        done(null, JSON.parse(text));
      } catch {
        done(null, text);
      }
    });

    instance.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
      if (!isAuthorized(req, deps.settings.get().arrApiKey)) {
        await reply.code(401).send();
        return reply;
      }
      return undefined;
    });

    instance.setErrorHandler((err: FastifyError, req, reply) => {
      const status = err.statusCode ?? 500;
      if (status === 400) return sendBadRequest(reply, err.code === 'ARR_INVALID_JSON' ? 'Invalid JSON body' : err.message);
      if (status > 400 && status < 500) return sendJson(reply, status, { message: err.message });
      ctx.log.error(`${req.method} ${req.url} failed`, err);
      return sendJson(reply, 500, { message: err.message, description: err.stack });
    });

    instance.setNotFoundHandler((_req, reply) => sendEmpty(reply, 404));

    registerCommonRoutes(instance, ctx);
    if (app === 'sonarr') registerSonarrRoutes(instance, ctx);
    else registerRadarrRoutes(instance, ctx);
  };
}

/** Registers the fake Sonarr under `/sonarr/api/v3` and the fake Radarr under `/radarr/api/v3`. */
export function registerArr(app: FastifyInstance, deps: ArrDeps): void {
  void app.register(makePlugin('sonarr', deps), { prefix: SONARR_PREFIX });
  void app.register(makePlugin('radarr', deps), { prefix: RADARR_PREFIX });
}
