import { createApp } from './app.ts';
import { log } from './core/logger.ts';
import { loadAppEnv } from './core/settings.ts';

async function main(): Promise<void> {
  const env = loadAppEnv();
  if (!env.adminPassword) log.warn('ADMIN_PASSWORD is empty: the web UI is NOT protected by a login.');
  if (!process.env.SESSION_SECRET) log.warn('SESSION_SECRET is empty: logins end on every restart.');

  const app = await createApp({ env });
  await app.server.listen({ port: env.port, host: '0.0.0.0' });
  log.info(`AniSeerr listening on :${env.port} (Sonarr: /sonarr, Radarr: /radarr, data: ${env.dataDir})`);

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info(`${signal} received, shutting down`);
    app
      .close()
      .then(() => process.exit(0))
      .catch((err: unknown) => {
        log.error('Shutdown failed', err);
        process.exit(1);
      });
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  log.error('Startup failed', err);
  process.exit(1);
});
