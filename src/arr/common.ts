/** Routes shared by the fake Sonarr and Radarr. */
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { nowIso, parseJson } from '../core/db.ts';
import { QUEUE_VISIBLE_STATES, type MediaCategory } from '../domain/types.ts';
import type { QueueEntry } from '../domain/contracts.ts';
import type { RootFolderRow } from '../domain/types.ts';
import { idParam, queryBool, queryInt, queryString, sendBadRequest, sendEmpty, sendJson, sendValidation, zodFailures } from './http.ts';
import type { ArrContext } from './index.ts';
import { fmtDate, splitCamelCase } from './json.ts';
import {
  commandResource,
  episodeResource,
  qualityProfiles,
  queueResource,
  type App,
  type CommandRow,
} from './resources.ts';
import { camelKeys, commandSchema, rootFolderPostSchema, tagSchema } from './schemas.ts';
import { filterAired, movieView, seriesView, userFromTags, wantedAired, withoutFile } from './views.ts';

type Obj = Record<string, unknown>;

/** Root folder kinds each app shows. Anime folders are offered to both (anime series and anime movies). */
export const ROOT_FOLDER_KINDS: Record<App, MediaCategory[]> = { sonarr: ['series', 'anime'], radarr: ['movie', 'anime'] };

const VERSIONS: Record<App, string> = { sonarr: '4.0.20.0', radarr: '7.1.1.0' };

export function systemStatus(ctx: ArrContext): Obj {
  const name = ctx.app === 'sonarr' ? 'Sonarr' : 'Radarr';
  const res: Obj = {
    appName: name,
    instanceName: name,
    version: VERSIONS[ctx.app],
    buildTime: fmtDate(ctx.startTime),
    isDebug: false,
    isProduction: true,
    isAdmin: false,
    isUserInteractive: false,
    startupPath: '/app',
    appData: '/data',
    osName: 'linux',
    osVersion: '',
    isNetCore: true,
    isLinux: true,
    isOsx: false,
    isWindows: false,
    isDocker: true,
    mode: 'console',
    branch: 'main',
    authentication: 'external',
    migrationVersion: ctx.app === 'sonarr' ? 215 : 241,
    urlBase: ctx.urlBase,
    runtimeVersion: process.versions.node,
    runtimeName: 'node',
    startTime: fmtDate(ctx.startTime),
    packageUpdateMechanism: 'docker',
    databaseVersion: process.versions.sqlite ?? '3.0.0',
    databaseType: 'sqLite',
  };
  if (ctx.app === 'radarr') {
    res.branch = 'master';
    res.isContainerized = true;
  }
  return res;
}

async function rootFolderResource(ctx: ArrContext, r: RootFolderRow): Promise<Obj> {
  const disk = await ctx.deps.library.rootFolders.diskInfo(r.path);
  return { id: r.id, path: r.path, accessible: disk.accessible, freeSpace: disk.freeSpace, unmappedFolders: [] };
}

// ------------------------------------------------------------------ queue

function sortQueue(records: QueueEntry[], sortKey: string, desc: boolean): QueueEntry[] {
  const key = (e: QueueEntry): number | string => {
    switch (sortKey) {
      case 'title':
        return e.title.toLowerCase();
      case 'added':
        return e.addedAt;
      case 'status':
        return e.state;
      case 'size':
        return e.sizeBytes;
      case 'progress':
        return e.sizeBytes > 0 ? 1 - e.sizeLeftBytes / e.sizeBytes : 0;
      default:
        return e.timeleftSeconds ?? Number.MAX_SAFE_INTEGER;
    }
  };
  const sorted = [...records].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : a.jobId - b.jobId;
  });
  return desc ? sorted.reverse() : sorted;
}

const QUEUE_SORT_KEYS = ['timeleft', 'title', 'added', 'status', 'size', 'progress'];

// ------------------------------------------------------------------ commands

const BASE_COMMAND_FIELDS = {
  sendUpdatesToClient: true,
  updateScheduledTask: true,
  requiresDiskAccess: false,
  isExclusive: false,
  isLongRunning: false,
  trigger: 'manual',
  suppressMessages: false,
};

function mapCommand(r: Record<string, unknown>): CommandRow {
  return {
    id: Number(r.id),
    app: String(r.app) as App,
    name: String(r.name),
    body: parseJson<Obj>(r.body, {}),
    status: String(r.status),
    queuedAt: String(r.queued_at),
    startedAt: (r.started_at as string | null) ?? null,
    endedAt: (r.ended_at as string | null) ?? null,
  };
}

function getCommand(ctx: ArrContext, id: number): CommandRow | null {
  const r = ctx.deps.db.prepare('SELECT * FROM commands WHERE id = ? AND app = ?').get(id, ctx.app) as Record<string, unknown> | undefined;
  return r ? mapCommand(r) : null;
}

const numberList = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/**
 * Executes a command against JobControl. Returns a promise that settles when the work has been handed over.
 * Unknown command names are accepted and complete without doing anything (real Sonarr would answer 500).
 */
async function executeCommand(ctx: ArrContext, name: string, body: Obj): Promise<void> {
  const { jobs, library } = ctx.deps;
  const lname = name.toLowerCase();
  if (lname === 'refreshmonitoreddownloads' || lname === 'refreshdownloads' || lname === 'checkhealth') {
    jobs.refresh();
    return;
  }
  if (ctx.app === 'sonarr') {
    const seriesId = num(body.seriesId);
    const series = seriesId ? library.series.get(seriesId) : null;
    const user = series ? userFromTags(ctx, series.tags) : null;
    switch (lname) {
      case 'missingepisodesearch': {
        const list = series ? [series] : seriesId ? [] : library.series.list();
        for (const s of list) {
          if (!s.monitored) continue;
          const ids = wantedAired(ctx, s.id);
          if (ids.length) jobs.requestEpisodes(ids, { seerrUserId: userFromTags(ctx, s.tags), force: true });
        }
        return;
      }
      case 'seriessearch': {
        if (!series) return;
        const ids = wantedAired(ctx, series.id);
        if (ids.length) jobs.requestEpisodes(ids, { seerrUserId: user, force: true });
        return;
      }
      case 'seasonsearch': {
        const seasonNumber = num(body.seasonNumber);
        if (!series || seasonNumber === null) return;
        const ids = wantedAired(ctx, series.id, seasonNumber);
        if (ids.length) jobs.requestEpisodes(ids, { seerrUserId: user, force: true });
        return;
      }
      case 'episodesearch': {
        const ids = withoutFile(ctx, numberList(body.episodeIds));
        const eps = library.series.episodesByIds(ids);
        const bySeries = new Map<number, number[]>();
        for (const e of eps) bySeries.set(e.seriesId, [...(bySeries.get(e.seriesId) ?? []), e.id]);
        for (const [sid, list] of bySeries) {
          const s = library.series.get(sid);
          jobs.requestEpisodes(list, { seerrUserId: s ? userFromTags(ctx, s.tags) : null, force: true });
        }
        return;
      }
      case 'refreshseries': {
        const ids = series ? [series.id] : numberList(body.seriesIds).length ? numberList(body.seriesIds) : library.series.list().map((s) => s.id);
        for (const id of ids) {
          const added = await library.service.refreshSeries(id);
          const s = library.series.get(id);
          const wanted = s?.monitored ? filterAired(ctx, added) : [];
          if (s && wanted.length) jobs.requestEpisodes(wanted, { seerrUserId: userFromTags(ctx, s.tags) });
        }
        return;
      }
      default:
        ctx.log.debug(`Command ${name} accepted without action`);
        return;
    }
  }
  switch (lname) {
    case 'moviessearch': {
      for (const id of numberList(body.movieIds)) {
        const m = library.movies.get(id);
        if (!m || library.files.movieFileByMovie(id)) continue;
        jobs.requestMovie(id, { seerrUserId: userFromTags(ctx, m.tags), force: true });
      }
      return;
    }
    case 'missingmoviessearch': {
      for (const m of library.movies.list()) {
        if (!m.monitored || library.files.movieFileByMovie(m.id)) continue;
        jobs.requestMovie(m.id, { seerrUserId: userFromTags(ctx, m.tags), force: true });
      }
      return;
    }
    default:
      ctx.log.debug(`Command ${name} accepted without action`);
  }
}

// ------------------------------------------------------------------ routes

export function registerCommonRoutes(app: FastifyInstance, ctx: ArrContext): void {
  const { library, jobs, db } = ctx.deps;

  app.get('/system/status', async (_req, reply) => sendJson(reply, 200, systemStatus(ctx)));

  // ---- quality profiles
  app.get('/qualityprofile', async (_req, reply) => sendJson(reply, 200, qualityProfiles(ctx.app)));
  app.get('/qualityprofile/:id', async (req, reply) => {
    const p = qualityProfiles(ctx.app).find((x) => x.id === idParam(req));
    return p ? sendJson(reply, 200, p) : sendEmpty(reply, 404);
  });

  // ---- root folders
  app.get('/rootfolder', async (_req, reply) => {
    const list = library.rootFolders.list(ROOT_FOLDER_KINDS[ctx.app]);
    return sendJson(reply, 200, await Promise.all(list.map((r) => rootFolderResource(ctx, r))));
  });
  app.get('/rootfolder/:id', async (req, reply) => {
    const id = idParam(req);
    const r = id ? library.rootFolders.get(id) : null;
    return r ? sendJson(reply, 200, await rootFolderResource(ctx, r)) : sendEmpty(reply, 404);
  });
  app.post('/rootfolder', async (req, reply) => {
    const parsed = rootFolderPostSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    if (!path.isAbsolute(parsed.data.path)) return sendValidation(reply, [{ propertyName: 'Path', errorMessage: 'Invalid Path', attemptedValue: parsed.data.path }]);
    const kind: MediaCategory = ctx.app === 'sonarr' ? 'series' : 'movie';
    const row = library.rootFolders.add(parsed.data.path, kind);
    return sendJson(reply, 201, await rootFolderResource(ctx, row));
  });
  app.delete('/rootfolder/:id', async (req, reply) => {
    const id = idParam(req);
    if (!id || !library.rootFolders.get(id)) return sendEmpty(reply, 404);
    library.rootFolders.remove(id);
    return sendEmpty(reply, 200);
  });

  // ---- tags (shared by both apps)
  app.get('/tag', async (_req, reply) => sendJson(reply, 200, library.tags.list()));
  app.get('/tag/:id', async (req, reply) => {
    const id = idParam(req);
    const t = id ? library.tags.get(id) : null;
    return t ? sendJson(reply, 200, t) : sendEmpty(reply, 404);
  });
  app.post('/tag', async (req, reply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = tagSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const label = parsed.data.label.trim();
    if (!label) return sendValidation(reply, [{ propertyName: 'Label', errorMessage: "'Label' must not be empty.", attemptedValue: label }]);
    if (ctx.app === 'radarr' && !library.tags.getByLabel(label) && !/^[a-z0-9-]+$/i.test(label)) {
      return sendValidation(reply, [{ propertyName: 'Label', errorMessage: 'Allowed characters a-z, 0-9 and -', attemptedValue: label }]);
    }
    return sendJson(reply, 201, library.tags.create(label));
  });
  const putTag = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = tagSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const id = idParam(req) ?? parsed.data.id ?? 0;
    if (id <= 0) return sendBadRequest(reply, `${id} is not a valid ID`);
    const updated = library.tags.update(id, parsed.data.label);
    return updated ? sendJson(reply, 202, updated) : sendEmpty(reply, 404);
  };
  app.put('/tag', putTag);
  app.put('/tag/:id', putTag);
  app.delete('/tag/:id', async (req, reply) => {
    const id = idParam(req);
    if (!id || !library.tags.get(id)) return sendEmpty(reply, 404);
    library.tags.delete(id);
    return sendEmpty(reply, 200);
  });

  // ---- health / diskspace / calendar
  app.get('/health', async (_req, reply) => sendJson(reply, 200, []));
  app.get('/diskspace', async (_req, reply) => {
    const out: Obj[] = [];
    for (const r of library.rootFolders.list(ROOT_FOLDER_KINDS[ctx.app])) {
      const d = await library.rootFolders.diskInfo(r.path);
      if (!d.accessible) continue;
      out.push({ path: r.path, label: r.kind, freeSpace: d.freeSpace ?? 0, totalSpace: d.totalSpace ?? 0 });
    }
    return sendJson(reply, 200, out);
  });
  app.get('/calendar', async (_req, reply) => sendJson(reply, 200, []));

  // ---- queue (sonarr-radarr-api.md §4.10; Seerr reads only page 1 without paging params → all records)
  app.get('/queue', async (req, reply) => {
    const entries = jobs.queue(ctx.app).filter((e) => QUEUE_VISIBLE_STATES.includes(e.state));
    const pageParam = queryInt(req, 'page');
    const sizeParam = queryInt(req, 'pageSize');
    const sortKeyRaw = queryString(req, 'sortKey');
    const sortKey = sortKeyRaw && QUEUE_SORT_KEYS.includes(sortKeyRaw.toLowerCase()) ? sortKeyRaw.toLowerCase() : 'timeleft';
    const dirRaw = (queryString(req, 'sortDirection') ?? '').toLowerCase();
    const sortDirection = dirRaw === 'descending' ? 'descending' : 'ascending';
    const sorted = sortQueue(entries, sortKey, sortDirection === 'descending');

    const paginate = pageParam !== undefined || sizeParam !== undefined;
    const page = paginate ? Math.max(1, pageParam ?? 1) : 1;
    const pageSize = paginate ? Math.max(1, sizeParam ?? 10) : Math.max(sorted.length, 10);
    const slice = sorted.slice((page - 1) * pageSize, page * pageSize);

    const includeEpisode = queryBool(req, 'includeEpisode');
    const includeSeries = queryBool(req, 'includeSeries');
    const includeMovie = queryBool(req, 'includeMovie');
    const now = ctx.now();
    const seriesCache = new Map<number, Obj | undefined>();

    const records = slice.map((e) => {
      if (ctx.app === 'sonarr') {
        const ep = e.episodeId ? library.series.episode(e.episodeId) : null;
        const seriesId = e.seriesId ?? ep?.seriesId ?? null;
        const series = seriesId ? library.series.get(seriesId) : null;
        const fileId = ep ? (library.files.episodeFileByEpisode(ep.id)?.id ?? null) : null;
        let seriesObj: Obj | undefined;
        if (includeSeries && series) {
          if (!seriesCache.has(series.id)) seriesCache.set(series.id, seriesView(ctx, series, 'none'));
          seriesObj = seriesCache.get(series.id);
        }
        return queueResource(
          'sonarr',
          { ...e, seriesId },
          {
            episode: ep,
            episodeObj: includeEpisode && ep ? episodeResource(ep, fileId, series?.runtime ?? 0) : undefined,
            series: seriesObj,
            episodeHasFile: !!fileId,
          },
          now,
        );
      }
      const movie = e.movieId ? library.movies.get(e.movieId) : null;
      return queueResource('radarr', e, { movie: includeMovie && movie ? movieView(ctx, movie, 'embedded') : undefined }, now);
    });

    return sendJson(reply, 200, { page, pageSize, sortKey, sortDirection, totalRecords: sorted.length, records });
  });

  // ---- commands (sonarr-radarr-api.md §4.11)
  app.get('/command', async (_req, reply) => {
    const rows = (
      db.prepare('SELECT * FROM (SELECT * FROM commands WHERE app = ? ORDER BY id DESC LIMIT 100) ORDER BY id').all(ctx.app) as Record<string, unknown>[]
    ).map(mapCommand);
    return sendJson(reply, 200, rows.map((c) => commandResource(c, splitCamelCase(c.name))));
  });
  app.get('/command/:id', async (req, reply) => {
    const id = idParam(req);
    const c = id ? getCommand(ctx, id) : null;
    return c ? sendJson(reply, 200, commandResource(c, splitCamelCase(c.name))) : sendEmpty(reply, 404);
  });
  app.post('/command', async (req, reply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const raw = camelKeys(req.body) as Obj;
    const parsed = commandSchema.safeParse(raw);
    if (!parsed.success) {
      return sendValidation(reply, [{ propertyName: 'Name', errorMessage: "'Name' must not be empty.", attemptedValue: raw?.name ?? null }]);
    }
    const name = parsed.data.name;
    const extra: Obj = {};
    if (name.toLowerCase() === 'missingepisodesearch') extra.monitored = true;
    const body: Obj = { ...extra, ...raw, ...BASE_COMMAND_FIELDS, name };
    const queuedAt = nowIso();
    // Housekeeping: keep a week of history.
    db.prepare('DELETE FROM commands WHERE ended_at IS NOT NULL AND ended_at < ?').run(new Date(Date.now() - 7 * 86_400_000).toISOString());
    const res = db
      .prepare('INSERT INTO commands (app, name, body, status, queued_at) VALUES (?,?,?,?,?)')
      .run(ctx.app, name, JSON.stringify(body), 'queued', queuedAt);
    const id = Number(res.lastInsertRowid);
    const snapshot = getCommand(ctx, id)!;

    const startedAt = nowIso();
    db.prepare("UPDATE commands SET status = 'started', started_at = ? WHERE id = ?").run(startedAt, id);
    const finish = (status: 'completed' | 'failed') =>
      db.prepare('UPDATE commands SET status = ?, ended_at = ? WHERE id = ?').run(status, nowIso(), id);
    executeCommand(ctx, name, body).then(
      () => finish('completed'),
      (err: unknown) => {
        ctx.log.warn(`Command ${name} failed`, err);
        finish('failed');
      },
    );
    return sendJson(reply, 201, commandResource(snapshot, splitCamelCase(name)));
  });
}
