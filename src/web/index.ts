/**
 * Web module entry: login, UI API (/api/ui/*), SPA static files, /healthz.
 * Does not touch /sonarr/* or /radarr/* (arr-api, API-key auth).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db } from '../core/db.ts';
import type { Logger } from '../core/logger.ts';
import type { AppEnv, SettingsStore } from '../core/settings.ts';
import { createAuth } from './auth.ts';
import type { UiBackend } from './backend.ts';
import { registerUiApi } from './routes.ts';

export type { UiBackend } from './backend.ts';
export { UiBackendError } from './backend.ts';

export interface WebDeps {
  settings: SettingsStore;
  db: Db;
  env: AppEnv;
  backend: UiBackend;
  log: Logger;
  /** Built SPA directory, default `<repo>/ui/dist` (resolved from this file, works for src/ and dist/). */
  uiDir?: string;
}

/** src/web or dist/web → <root>/ui/dist */
export const DEFAULT_UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../ui/dist');

/** Paths that belong to other modules / the API and must never get the SPA fallback. */
const NO_FALLBACK = /^\/(api|sonarr|radarr|healthz)(\/|$)/i;

/** Rejects cross-origin state-changing requests (in addition to SameSite=Lax cookies). */
function sameOrigin(req: FastifyRequest): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const host = new URL(origin).host.toLowerCase();
    const candidates = [req.headers.host, req.headers['x-forwarded-host']]
      .flat()
      .filter((h): h is string => typeof h === 'string')
      .map((h) => h.split(',')[0]!.trim().toLowerCase());
    return candidates.includes(host);
  } catch {
    return false;
  }
}

export async function registerWeb(app: FastifyInstance, deps: WebDeps): Promise<void> {
  const log = deps.log;
  await app.register(cookie, { secret: deps.env.sessionSecret });

  app.get('/healthz', async () => ({ status: 'ok' }));

  const auth = createAuth({ password: deps.env.adminPassword, sessionSecret: deps.env.sessionSecret, log });

  await app.register(
    async (api) => {
      api.addHook('onRequest', async (req, reply) => {
        if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) {
          return reply.code(403).send({ error: 'Anfrage von fremder Herkunft abgelehnt' });
        }
        const url = req.url.split('?')[0]!;
        if (/^\/api\/ui\/auth\//i.test(url)) return;
        await auth.requireAuth(req, reply);
      });
      auth.registerRoutes(api);
      registerUiApi(api, deps);
    },
    { prefix: '/api/ui' },
  );

  const uiDir = deps.uiDir ?? DEFAULT_UI_DIR;
  const indexFile = path.join(uiDir, 'index.html');
  const hasUi = fs.existsSync(indexFile);

  if (hasUi) {
    await app.register(fastifyStatic, {
      root: uiDir,
      wildcard: false,
      index: false,
      setHeaders: (reply, filePath) => {
        reply.header(
          'cache-control',
          filePath.includes(`${path.sep}assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache',
        );
      },
    });
  } else {
    log.warn(`Web-UI nicht gebaut (${indexFile} fehlt) – "npm run build:ui" ausführen.`);
  }

  // SPA fallback (hash routing, so mostly "/"); never for API / arr paths.
  app.get('/*', async (req, reply) => {
    const url = req.url.split('?')[0]!;
    if (NO_FALLBACK.test(url)) {
      if (/^\/api\//i.test(url)) return reply.code(404).send({ error: 'Nicht gefunden' });
      return reply.code(404).send();
    }
    // Missing asset files (e.g. stale hashed bundle names) get a real 404, not index.html.
    if (/\.[a-z0-9]{1,8}$/i.test(url)) return reply.code(404).type('text/plain; charset=utf-8').send('Nicht gefunden');
    if (!hasUi) {
      return reply
        .code(503)
        .type('text/plain; charset=utf-8')
        .send('AniSeerr: Web-UI ist nicht gebaut. Bitte "npm run build:ui" ausführen.');
    }
    reply.header('cache-control', 'no-cache');
    return reply.sendFile('index.html');
  });
}
