/**
 * Composition root: wires all modules into one Fastify instance (docs/PLAN.md §2).
 * `createApp` is used by main.ts and by integration/E2E tests.
 */
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { ARR_FASTIFY_OPTIONS, registerArr } from './arr/index.ts';
import { openDatabase, type Db } from './core/db.ts';
import { createLogger, type Logger } from './core/logger.ts';
import { SettingsStore, type AppEnv } from './core/settings.ts';
import type { SourceAdapter } from './domain/contracts.ts';
import { JobEngine, RealUiBackend } from './jobs/index.ts';
import { createLibrary, type Library } from './library/index.ts';
import { EmailNotifier } from './notify/email.ts';
import { FribbAnimeIndex, TmdbClient, TmdbMetadataProvider } from './metadata/index.ts';
import { AniworldAdapter } from './sources/aniworld/index.ts';
import { XtreamAdapter } from './sources/xtream/index.ts';
import { registerWeb } from './web/index.ts';

export interface AppOptions {
  env: AppEnv;
  /** Defaults to `<dataDir>/aniseerr.db`. */
  dbFile?: string;
  processEnv?: NodeJS.ProcessEnv;
  /** Overrides for tests (e.g. fake TMDB base URL). */
  tmdbBaseUrl?: string;
  uiDir?: string;
  /** Start background timers (job engine, catalog/anime refresh). Default true. */
  startBackground?: boolean;
}

export interface App {
  server: FastifyInstance;
  db: Db;
  settings: SettingsStore;
  library: Library;
  engine: JobEngine;
  log: Logger;
  close(): Promise<void>;
}

export async function createApp(opts: AppOptions): Promise<App> {
  const log = createLogger('aniseerr');
  const db = openDatabase(opts.dbFile ?? path.join(opts.env.dataDir, 'aniseerr.db'));
  const settings = new SettingsStore(db, opts.processEnv ?? process.env);

  const tmdb = new TmdbClient(db, settings, opts.tmdbBaseUrl ? { baseUrl: opts.tmdbBaseUrl } : {});
  const metadata = new TmdbMetadataProvider(tmdb);
  const animeIndex = new FribbAnimeIndex(db, settings);

  const library = createLibrary(db, { metadata, log: log.child('library') });
  library.rootFolders.seedDefaults(opts.env.defaultRootFolders);

  const xtream = new XtreamAdapter(db, settings, { logger: log.child('xtream') });
  const aniworld = new AniworldAdapter({ settings: () => settings.get(), logger: log.child('aniworld') });
  // Fixed source order (docs/PLAN.md §6.1): Xtream first, then AniWorld-Downloader.
  const sources: SourceAdapter[] = [xtream, aniworld];

  const notifier = new EmailNotifier({ settings, log: log.child('notify') });
  const engine = new JobEngine({ db, settings, library, metadata, sources, animeIndex, log: log.child('jobs'), notifier });
  const backend = new RealUiBackend({ db, library, engine, metadata, sources, settings, log: log.child('ui'), notifier });

  const server = Fastify({
    ...ARR_FASTIFY_OPTIONS,
    logger: false,
    trustProxy: true,
    bodyLimit: 2 * 1024 * 1024,
  });

  registerArr(server, { db, settings, library, metadata, anime: animeIndex, jobs: engine, log: log.child('arr') });
  await registerWeb(server, {
    settings,
    db,
    env: opts.env,
    backend,
    log: log.child('web'),
    ...(opts.uiDir ? { uiDir: opts.uiDir } : {}),
  });

  server.setErrorHandler((err, req, reply) => {
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) log.error(`${req.method} ${req.url.split('?')[0]} failed`, err);
    if (reply.sent) return;
    const message = err instanceof Error ? err.message : 'Bad Request';
    reply.code(status).send(status >= 500 ? { message: 'Internal Server Error' } : { message });
  });

  if (opts.startBackground !== false) {
    engine.start();
    xtream.start();
    animeIndex.startAutoRefresh();
  }

  return {
    server,
    db,
    settings,
    library,
    engine,
    log,
    async close() {
      await server.close();
      await engine.stop();
      await notifier.flush();
      await xtream.stop();
      animeIndex.stop();
      db.close();
    },
  };
}
