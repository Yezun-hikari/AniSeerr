/** Fake Sonarr v4 routes: series, lookup, episodes, episode files, language profiles. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SeriesMeta } from '../domain/contracts.ts';
import type { SeriesRow } from '../domain/types.ts';
import { cleanRootPath } from '../library/rootFolderRepo.ts';
import {
  idParam,
  queryBool,
  queryInt,
  queryInts,
  queryString,
  sendBadRequest,
  sendEmpty,
  sendJson,
  sendValidation,
  zodFailures,
} from './http.ts';
import type { ArrContext } from './index.ts';
import { episodeFileResource, isQualityProfileId, languageProfiles, seriesLookupFromMeta } from './resources.ts';
import { camelKeys, episodeMonitorSchema, episodePutSchema, seriesPostSchema, seriesPutSchema } from './schemas.ts';
import { episodeViews, filterAired, seriesListView, seriesView, userFromTags, wantedAired, withoutFile } from './views.ts';

type Obj = Record<string, unknown>;

export function registerSonarrRoutes(app: FastifyInstance, ctx: ArrContext): void {
  const { library, metadata, anime, jobs } = ctx.deps;

  const isAnimeSeries = (tvdbId: number, meta: SeriesMeta | null) =>
    anime.isAnimeTvdb(tvdbId) || (meta ? anime.isAnimeTmdbTv(meta.tmdbId) || meta.hasAnimeKeyword : false);

  // ---- language profile (v4 stub, sonarr-radarr-api.md §4.15)
  app.get('/languageprofile', async (_req, reply) => sendJson(reply.header('Deprecation', 'true'), 200, languageProfiles()));
  app.get('/languageprofile/:id', async (req, reply) => {
    const p = languageProfiles().find((x) => x.id === idParam(req));
    return p ? sendJson(reply.header('Deprecation', 'true'), 200, p) : sendEmpty(reply, 404);
  });

  // ---- series
  app.get('/series', async (req, reply) => {
    const tvdbId = queryInt(req, 'tvdbId');
    if (tvdbId !== undefined) {
      const s = library.series.getByTvdb(tvdbId);
      return sendJson(reply, 200, s ? seriesListView(ctx, [s]) : []);
    }
    return sendJson(reply, 200, seriesListView(ctx, library.series.list()));
  });

  app.get('/series/lookup', async (req, reply) => {
    const term = (queryString(req, 'term') ?? '').trim();
    if (!term) return sendJson(reply, 200, []);
    const idMatch = /^tvdb(?:id)?:\s*(.*)$/i.exec(term);
    if (idMatch) {
      const id = Number(idMatch[1]);
      if (!Number.isInteger(id) || id <= 0) return sendJson(reply, 200, []);
      const existing = library.series.getByTvdb(id);
      if (existing) {
        // Seerr only monitors seasons the lookup lists (seerr sonarr.ts:L215-L225, L408-L431), so pick up
        // seasons TMDB added since the series was stored (e.g. a sequel season of an "ended" show).
        try {
          await library.service.refreshSeries(existing.id);
        } catch (err) {
          ctx.log.warn(`Lookup refresh of "${existing.title}" failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        return sendJson(reply, 200, [seriesView(ctx, library.series.get(existing.id) ?? existing, 'lookup')]);
      }
      const meta = await metadata.seriesByTvdb(id);
      return sendJson(reply, 200, meta ? [seriesLookupFromMeta(meta, id, isAnimeSeries(id, meta))] : []);
    }
    const results = await metadata.searchSeries(term);
    const out: Obj[] = [];
    for (const [i, hit] of results.entries()) {
      // TMDB search hits carry no external ids: load details (with external_ids) for the first hits.
      const meta = hit.tvdbId || i >= 10 ? hit : ((await metadata.seriesByTmdb(hit.tmdbId).catch(() => null)) ?? hit);
      if (!meta.tvdbId) continue; // cannot be added without a TVDB id (Seerr needs tvdbId)
      const existing = library.series.getByTvdb(meta.tvdbId);
      out.push(existing ? seriesView(ctx, existing, 'lookup') : seriesLookupFromMeta(meta, meta.tvdbId, isAnimeSeries(meta.tvdbId, meta)));
    }
    return sendJson(reply, 200, out);
  });

  app.get('/series/:id', async (req, reply) => {
    const id = idParam(req);
    const s = id ? library.series.get(id) : null;
    return s ? sendJson(reply, 200, seriesView(ctx, s, 'single')) : sendEmpty(reply, 404);
  });

  app.post('/series', async (req, reply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = seriesPostSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const b = parsed.data;
    if (b.tvdbId <= 0) {
      return sendValidation(reply, [{ propertyName: 'TvdbId', errorMessage: "'Tvdb Id' must be greater than '0'.", attemptedValue: b.tvdbId }]);
    }
    if (library.series.getByTvdb(b.tvdbId)) {
      return sendValidation(reply, [
        {
          propertyName: 'TvdbId',
          errorMessage: 'This series has already been added',
          attemptedValue: b.tvdbId,
          errorCode: 'SeriesExistsValidator',
        },
      ]);
    }
    const qualityProfileId = b.qualityProfileId ?? 0;
    if (!isQualityProfileId(qualityProfileId)) {
      return sendValidation(reply, [
        { propertyName: 'QualityProfileId', errorMessage: 'Quality Profile does not exist', attemptedValue: qualityProfileId },
      ]);
    }
    const explicitPath = b.path?.trim() || null;
    let rootFolderPath = b.rootFolderPath?.trim() || '';
    if (!explicitPath) {
      if (!rootFolderPath) {
        return sendValidation(reply, [{ propertyName: 'RootFolderPath', errorMessage: "'Root Folder Path' must not be empty.", attemptedValue: rootFolderPath }]);
      }
      const root = library.rootFolders.getByPath(rootFolderPath);
      if (!root) {
        return sendValidation(reply, [
          { propertyName: 'RootFolderPath', errorMessage: `Root folder '${rootFolderPath}' does not exist`, attemptedValue: rootFolderPath },
        ]);
      }
      rootFolderPath = root.path;
    } else {
      rootFolderPath = library.rootFolders.containing(explicitPath)?.path ?? cleanRootPath(explicitPath.replace(/[\\/][^\\/]+[\\/]?$/, ''));
    }
    const meta = await metadata.seriesByTvdb(b.tvdbId);
    if (!meta) {
      return sendValidation(reply, [
        { propertyName: 'TvdbId', errorMessage: `A series with this ID was not found. Path: ${explicitPath ?? ''}`, attemptedValue: b.tvdbId },
      ]);
    }
    const seriesType = b.seriesType ?? 'standard';
    const tags = (b.tags ?? []).filter((t) => t > 0);
    const series = await library.service.addSeries({
      tvdbId: b.tvdbId,
      meta,
      rootFolderPath,
      path: explicitPath,
      seriesType,
      isAnime: seriesType === 'anime' || isAnimeSeries(b.tvdbId, meta),
      monitored: b.monitored ?? true,
      seasonFolder: b.seasonFolder ?? true,
      monitorNewItems: b.monitorNewItems ?? 'all',
      qualityProfileId,
      tags,
      seasons: b.seasons?.map((s) => ({ seasonNumber: s.seasonNumber, monitored: !!s.monitored })) ?? null,
    });
    const seerrUserId = library.seerrUsers.registerFromTags(series.tags);
    if (b.addOptions?.searchForMissingEpisodes && series.monitored) {
      const ids = wantedAired(ctx, series.id);
      if (ids.length) jobs.requestEpisodes(ids, { seerrUserId });
    }
    return sendJson(reply, 201, seriesView(ctx, series, 'single'));
  });

  const putSeries = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = seriesPutSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const b = parsed.data;
    const id = b.id && b.id > 0 ? b.id : idParam(req);
    if (!id) return sendBadRequest(reply, `${b.id ?? 0} is not a valid ID`);
    const current = library.series.get(id);
    if (!current) return sendEmpty(reply, 404);

    if (b.qualityProfileId !== undefined && b.qualityProfileId !== null && !isQualityProfileId(b.qualityProfileId)) {
      return sendValidation(reply, [
        { propertyName: 'QualityProfileId', errorMessage: 'Quality Profile does not exist', attemptedValue: b.qualityProfileId },
      ]);
    }
    const tags = b.tags ? [...new Set(b.tags.filter((t) => t > 0))] : current.tags;
    const seriesType = b.seriesType ?? current.seriesType;
    const patch: Parameters<typeof library.series.update>[1] = {
      monitored: b.monitored ?? current.monitored,
      tags,
      seriesType,
      isAnime: seriesType === 'anime' || current.isAnime,
      qualityProfileId: b.qualityProfileId ?? current.qualityProfileId,
      monitorNewItems: b.monitorNewItems ?? current.monitorNewItems,
      seasonFolder: b.seasonFolder ?? current.seasonFolder,
    };
    // rootFolderPath: stored, files are never moved (moveFiles is not supported).
    if (b.rootFolderPath?.trim()) patch.rootFolderPath = b.rootFolderPath.trim();
    library.series.update(id, patch);

    const change = b.seasons
      ? library.service.applySeasonMonitoring(
          id,
          b.seasons.map((s) => ({ seasonNumber: s.seasonNumber, monitored: !!s.monitored })),
        )
      : { monitored: [], unmonitored: [] };

    // The requester's tag is the one Seerr just added; fall back to any Seerr tag on the series.
    library.seerrUsers.registerFromTags(tags);
    const added = tags.filter((t) => !current.tags.includes(t));
    const seerrUserId = library.seerrUsers.userFromTags(added) ?? userFromTags(ctx, tags);

    const updated = library.series.get(id)!;
    if (change.unmonitored.length) await jobs.cancelEpisodes(change.unmonitored, 'episodes unmonitored');
    if (updated.monitored) {
      const wanted = filterAired(ctx, withoutFile(ctx, change.monitored));
      if (wanted.length) jobs.requestEpisodes(wanted, { seerrUserId });
    }
    return sendJson(reply, 202, seriesView(ctx, updated, 'single'));
  };
  app.put('/series', putSeries);
  app.put('/series/:id', putSeries);

  app.delete('/series/:id', async (req, reply) => {
    const id = idParam(req);
    const series: SeriesRow | null = id ? library.series.get(id) : null;
    if (!series) return sendEmpty(reply, 404);
    const deleteFiles = queryBool(req, 'deleteFiles');
    const episodeIds = library.series.episodes(series.id).map((e) => e.id);
    if (episodeIds.length) await jobs.cancelEpisodes(episodeIds, 'series deleted');
    await library.service.deleteSeries(series.id, { deleteFiles });
    return sendEmpty(reply, 200);
  });

  // ---- episodes
  app.get('/episode', async (req, reply) => {
    const seriesId = queryInt(req, 'seriesId');
    const episodeIds = queryInts(req, 'episodeIds');
    const episodeFileId = queryInt(req, 'episodeFileId');
    const opts = { includeSeries: queryBool(req, 'includeSeries'), includeEpisodeFile: queryBool(req, 'includeEpisodeFile') };
    if (seriesId !== undefined) {
      const seasonNumber = queryInt(req, 'seasonNumber');
      if (!library.series.get(seriesId)) return sendJson(reply, 200, []);
      return sendJson(reply, 200, episodeViews(ctx, library.series.episodes(seriesId, seasonNumber), opts));
    }
    if (episodeIds.length) return sendJson(reply, 200, episodeViews(ctx, library.series.episodesByIds(episodeIds), opts));
    if (episodeFileId !== undefined) {
      const f = library.files.episodeFile(episodeFileId);
      const ep = f ? library.series.episode(f.ownerId) : null;
      return sendJson(reply, 200, ep ? episodeViews(ctx, [ep], opts) : []);
    }
    return sendBadRequest(reply, 'seriesId or episodeIds must be provided');
  });

  app.put('/episode/monitor', async (req, reply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = episodeMonitorSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const { episodeIds, monitored } = parsed.data;
    const change = library.service.setEpisodesMonitored(episodeIds, monitored);
    if (monitored) {
      const eps = library.series.episodesByIds(withoutFile(ctx, filterAired(ctx, episodeIds)));
      const bySeries = new Map<number, number[]>();
      for (const e of eps) bySeries.set(e.seriesId, [...(bySeries.get(e.seriesId) ?? []), e.id]);
      for (const [sid, list] of bySeries) {
        const s = library.series.get(sid);
        if (s?.monitored) jobs.requestEpisodes(list, { seerrUserId: userFromTags(ctx, s.tags) });
      }
    } else if (change.unmonitored.length) {
      await jobs.cancelEpisodes(change.unmonitored, 'episodes unmonitored');
    }
    return sendJson(reply, 202, episodeViews(ctx, library.series.episodesByIds(episodeIds)));
  });

  app.get('/episode/:id', async (req, reply) => {
    const id = idParam(req);
    const ep = id ? library.series.episode(id) : null;
    return ep ? sendJson(reply, 200, episodeViews(ctx, [ep])[0]) : sendEmpty(reply, 404);
  });

  app.put('/episode/:id', async (req, reply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = episodePutSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const id = idParam(req) ?? parsed.data.id ?? 0;
    const ep = id ? library.series.episode(id) : null;
    if (!ep) return sendEmpty(reply, 404);
    const change = library.service.setEpisodesMonitored([ep.id], parsed.data.monitored);
    if (change.unmonitored.length) await jobs.cancelEpisodes(change.unmonitored, 'episode unmonitored');
    if (change.monitored.length) {
      const s = library.series.get(ep.seriesId);
      const wanted = withoutFile(ctx, filterAired(ctx, change.monitored));
      if (s?.monitored && wanted.length) jobs.requestEpisodes(wanted, { seerrUserId: userFromTags(ctx, s.tags) });
    }
    return sendJson(reply, 202, episodeViews(ctx, [library.series.episode(ep.id)!])[0]);
  });

  // ---- episode files
  app.get('/episodefile', async (req, reply) => {
    const seriesId = queryInt(req, 'seriesId');
    const ids = queryInts(req, 'episodeFileIds');
    if (seriesId !== undefined) {
      const s = library.series.get(seriesId);
      return sendJson(reply, 200, s ? library.files.episodeFilesBySeries(seriesId).map((f) => episodeFileResource(f, s.isAnime)) : []);
    }
    if (ids.length) {
      const out = ids
        .map((i) => library.files.episodeFile(i))
        .filter((f) => f !== null)
        .map((f) => episodeFileResource(f, library.series.get(f.seriesId)?.isAnime ?? false));
      return sendJson(reply, 200, out);
    }
    return sendBadRequest(reply, 'seriesId or episodeFileIds must be provided');
  });
  app.get('/episodefile/:id', async (req, reply) => {
    const id = idParam(req);
    const f = id ? library.files.episodeFile(id) : null;
    return f ? sendJson(reply, 200, episodeFileResource(f, library.series.get(f.seriesId)?.isAnime ?? false)) : sendEmpty(reply, 404);
  });

}
