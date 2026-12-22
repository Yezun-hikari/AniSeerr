/** Fake Radarr v7 routes: movies, lookup, movie files. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MovieMeta } from '../domain/contracts.ts';
import { cleanRootPath } from '../library/rootFolderRepo.ts';
import { idParam, queryBool, queryInt, queryInts, queryString, sendBadRequest, sendEmpty, sendJson, sendValidation, zodFailures } from './http.ts';
import type { ArrContext } from './index.ts';
import { isQualityProfileId, movieFileResource, movieLookupFromMeta } from './resources.ts';
import { camelKeys, moviePostSchema, moviePutSchema } from './schemas.ts';
import { movieListView, movieView } from './views.ts';

type Obj = Record<string, unknown>;

export function registerRadarrRoutes(app: FastifyInstance, ctx: ArrContext): void {
  const { library, metadata, anime, jobs } = ctx.deps;

  const isAnimeMovie = (meta: MovieMeta) => anime.isAnimeTmdbMovie(meta.tmdbId) || meta.hasAnimeKeyword;

  app.get('/movie', async (req, reply) => {
    const tmdbId = queryInt(req, 'tmdbId');
    if (tmdbId !== undefined) {
      const m = library.movies.getByTmdb(tmdbId);
      return sendJson(reply, 200, m ? movieListView(ctx, [m]) : []);
    }
    return sendJson(reply, 200, movieListView(ctx, library.movies.list()));
  });

  // Always a fresh metadata object, never the library movie (sonarr-radarr-api.md §5).
  app.get('/movie/lookup/tmdb', async (req, reply) => {
    const tmdbId = queryInt(req, 'tmdbId');
    if (!tmdbId || tmdbId <= 0) return sendEmpty(reply, 404);
    const meta = await metadata.movieByTmdb(tmdbId);
    return meta ? sendJson(reply, 200, movieLookupFromMeta(meta, isAnimeMovie(meta))) : sendEmpty(reply, 404);
  });

  app.get('/movie/lookup', async (req, reply) => {
    const term = (queryString(req, 'term') ?? '').trim();
    if (!term) return sendJson(reply, 200, []);
    const idMatch = /^tmdb(?:id)?:\s*(.*)$/i.exec(term);
    if (idMatch) {
      const id = Number(idMatch[1]);
      if (!Number.isInteger(id) || id <= 0) return sendJson(reply, 200, []);
      const existing = library.movies.getByTmdb(id);
      if (existing) return sendJson(reply, 200, [movieView(ctx, existing, 'lookup')]);
      const meta = await metadata.movieByTmdb(id);
      return sendJson(reply, 200, meta ? [movieLookupFromMeta(meta, isAnimeMovie(meta))] : []);
    }
    if (/^imdb(?:id)?:/i.test(term)) return sendJson(reply, 200, []); // no IMDb lookup in the metadata provider
    const results = await metadata.searchMovies(term);
    const out: Obj[] = results.map((meta) => {
      const existing = library.movies.getByTmdb(meta.tmdbId);
      return existing ? movieView(ctx, existing, 'lookup') : movieLookupFromMeta(meta, isAnimeMovie(meta));
    });
    return sendJson(reply, 200, out);
  });

  app.get('/movie/:id', async (req, reply) => {
    const id = idParam(req);
    const m = id ? library.movies.get(id) : null;
    return m ? sendJson(reply, 200, movieView(ctx, m, 'controller')) : sendEmpty(reply, 404);
  });

  app.post('/movie', async (req, reply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = moviePostSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const b = parsed.data;
    if (b.tmdbId <= 0) {
      return sendValidation(reply, [{ propertyName: 'TmdbId', errorMessage: "'Tmdb Id' must not be empty.", attemptedValue: b.tmdbId }]);
    }
    if (library.movies.getByTmdb(b.tmdbId)) {
      return sendValidation(reply, [
        { propertyName: 'TmdbId', errorMessage: 'This movie has already been added', attemptedValue: b.tmdbId, errorCode: 'MovieExistsValidator' },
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
    const meta = await metadata.movieByTmdb(b.tmdbId);
    if (!meta) {
      return sendValidation(reply, [{ propertyName: 'TmdbId', errorMessage: 'A movie with this ID was not found.', attemptedValue: b.tmdbId }]);
    }
    const movie = await library.service.addMovie({
      meta,
      rootFolderPath,
      path: explicitPath,
      isAnime: isAnimeMovie(meta),
      monitored: b.monitored ?? true,
      minimumAvailability: b.minimumAvailability ?? 'released',
      qualityProfileId,
      tags: (b.tags ?? []).filter((t) => t > 0),
    });
    const seerrUserId = library.seerrUsers.registerFromTags(movie.tags);
    if (b.addOptions?.searchForMovie && movie.monitored) jobs.requestMovie(movie.id, { seerrUserId });
    return sendJson(reply, 201, movieView(ctx, movie, 'controller'));
  });

  const putMovie = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.body === undefined) return sendBadRequest(reply, "Request body can't be empty");
    const parsed = moviePutSchema.safeParse(camelKeys(req.body));
    if (!parsed.success) return sendValidation(reply, zodFailures(parsed.error, req.body));
    const b = parsed.data;
    const id = b.id && b.id > 0 ? b.id : idParam(req);
    if (!id) return sendBadRequest(reply, `${b.id ?? 0} is not a valid ID`);
    const current = library.movies.get(id);
    if (!current) return sendEmpty(reply, 404);
    if (b.qualityProfileId !== undefined && b.qualityProfileId !== null && !isQualityProfileId(b.qualityProfileId)) {
      return sendValidation(reply, [
        { propertyName: 'QualityProfileId', errorMessage: 'Quality Profile does not exist', attemptedValue: b.qualityProfileId },
      ]);
    }
    const tags = b.tags ? [...new Set(b.tags.filter((t) => t > 0))] : current.tags;
    const monitored = b.monitored ?? current.monitored;
    library.movies.update(id, {
      monitored,
      tags,
      qualityProfileId: b.qualityProfileId ?? current.qualityProfileId,
      minimumAvailability: b.minimumAvailability ?? current.minimumAvailability,
      // stored only; files are never moved
      rootFolderPath: b.rootFolderPath?.trim() || current.rootFolderPath,
    });
    library.seerrUsers.registerFromTags(tags);
    const added = tags.filter((t) => !current.tags.includes(t));
    const seerrUserId = library.seerrUsers.userFromTags(added) ?? library.seerrUsers.userFromTags(tags);
    const hasFile = !!library.files.movieFileByMovie(id);
    if (!monitored && current.monitored) {
      await jobs.cancelMovie(id, 'movie unmonitored');
    } else if (monitored && !hasFile && (!current.monitored || b.addOptions?.searchForMovie)) {
      jobs.requestMovie(id, { seerrUserId });
    }
    return sendJson(reply, 202, movieView(ctx, library.movies.get(id)!, 'controller'));
  };
  app.put('/movie', putMovie);
  app.put('/movie/:id', putMovie);

  app.delete('/movie/:id', async (req, reply) => {
    const id = idParam(req);
    const movie = id ? library.movies.get(id) : null;
    if (!movie) return sendEmpty(reply, 404);
    await jobs.cancelMovie(movie.id, 'movie deleted');
    await library.service.deleteMovie(movie.id, { deleteFiles: queryBool(req, 'deleteFiles') });
    return sendEmpty(reply, 200);
  });

  // ---- movie files
  app.get('/moviefile', async (req, reply) => {
    const movieIds = queryInts(req, 'movieId');
    const fileIds = queryInts(req, 'movieFileIds');
    if (!movieIds.length && !fileIds.length) return sendBadRequest(reply, 'movieId or movieFileIds must be provided');
    const out: Obj[] = [];
    for (const mid of movieIds) {
      const m = library.movies.get(mid);
      const f = m ? library.files.movieFileByMovie(mid) : null;
      if (m && f) out.push(movieFileResource(f, m.isAnime));
    }
    for (const fid of fileIds) {
      const f = library.files.movieFile(fid);
      if (f) out.push(movieFileResource(f, library.movies.get(f.ownerId)?.isAnime ?? false));
    }
    return sendJson(reply, 200, out);
  });
  app.get('/moviefile/:id', async (req, reply) => {
    const id = idParam(req);
    const f = id ? library.files.movieFile(id) : null;
    return f ? sendJson(reply, 200, movieFileResource(f, library.movies.get(f.ownerId)?.isAnime ?? false)) : sendEmpty(reply, 404);
  });
}
