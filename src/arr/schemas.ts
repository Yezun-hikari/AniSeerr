/**
 * Request body schemas, tolerant like System.Text.Json with PropertyNameCaseInsensitive + enum-or-int:
 * unknown properties are ignored, enums accept camelCase strings (any case) or their integer value.
 * Bodies follow what Seerr sends (docs/research/seerr.md §3.1/§3.2).
 */
import { z } from 'zod';

/** Lower-cases the first letter of every key (PascalCase bodies → camelCase), recursively. */
export function camelKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelKeys);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k ? k[0]!.toLowerCase() + k.slice(1) : k] = camelKeys(v);
    }
    return out;
  }
  return value;
}

function enumOrInt<const T extends readonly [string, ...string[]]>(values: T, ints: Record<number, T[number]>) {
  return z.preprocess((v) => {
    if (typeof v === 'number') return ints[v] ?? v;
    if (typeof v === 'string') {
      const hit = values.find((x) => x.toLowerCase() === v.toLowerCase());
      return hit ?? v;
    }
    return v;
  }, z.enum(values));
}

export const seriesTypeSchema = enumOrInt(['standard', 'daily', 'anime'] as const, { 0: 'standard', 1: 'daily', 2: 'anime' });
export const newItemMonitorSchema = enumOrInt(['all', 'none'] as const, { 0: 'all', 1: 'none' });
export const minimumAvailabilitySchema = enumOrInt(['tba', 'announced', 'inCinemas', 'released'] as const, {
  0: 'tba',
  1: 'announced',
  2: 'inCinemas',
  3: 'released',
});

const int = z.coerce.number().int();
const tags = z.array(int).nullish();
const seasonInput = z.looseObject({ seasonNumber: int, monitored: z.boolean().nullish() });

/** POST /series (seerr.md §3.1; sonarr-radarr-api.md §7.8). */
export const seriesPostSchema = z.looseObject({
  tvdbId: int,
  title: z.string().nullish(),
  qualityProfileId: int.nullish(),
  languageProfileId: int.nullish(),
  seasons: z.array(seasonInput).nullish(),
  tags,
  seasonFolder: z.boolean().nullish(),
  monitored: z.boolean().nullish(),
  monitorNewItems: newItemMonitorSchema.nullish(),
  rootFolderPath: z.string().nullish(),
  path: z.string().nullish(),
  seriesType: seriesTypeSchema.nullish(),
  addOptions: z
    .looseObject({
      searchForMissingEpisodes: z.boolean().nullish(),
      ignoreEpisodesWithFiles: z.boolean().nullish(),
      monitor: z.string().nullish(),
    })
    .nullish(),
});

/** PUT /series: the (modified) lookup/series object. */
export const seriesPutSchema = z.looseObject({
  id: int.nullish(),
  monitored: z.boolean().nullish(),
  seasons: z.array(seasonInput).nullish(),
  tags,
  seriesType: seriesTypeSchema.nullish(),
  qualityProfileId: int.nullish(),
  rootFolderPath: z.string().nullish(),
  monitorNewItems: newItemMonitorSchema.nullish(),
  seasonFolder: z.boolean().nullish(),
});

export const episodeMonitorSchema = z.looseObject({
  episodeIds: z.array(int),
  monitored: z.boolean(),
});

export const episodePutSchema = z.looseObject({ id: int.nullish(), monitored: z.boolean() });

/** POST /movie (seerr.md §3.2). */
export const moviePostSchema = z.looseObject({
  tmdbId: int,
  title: z.string().nullish(),
  qualityProfileId: int.nullish(),
  rootFolderPath: z.string().nullish(),
  path: z.string().nullish(),
  monitored: z.boolean().nullish(),
  minimumAvailability: minimumAvailabilitySchema.nullish(),
  tags,
  addOptions: z.looseObject({ searchForMovie: z.boolean().nullish(), monitor: z.string().nullish() }).nullish(),
});

/** PUT /movie: lookup object + overrides (seerr.md §3.2 step 3). */
export const moviePutSchema = z.looseObject({
  id: int.nullish(),
  monitored: z.boolean().nullish(),
  tags,
  qualityProfileId: int.nullish(),
  minimumAvailability: minimumAvailabilitySchema.nullish(),
  rootFolderPath: z.string().nullish(),
  addOptions: z.looseObject({ searchForMovie: z.boolean().nullish() }).nullish(),
});

export const tagSchema = z.looseObject({ id: int.nullish(), label: z.string() });

export const rootFolderPostSchema = z.looseObject({ path: z.string().min(1) });

export const commandSchema = z.looseObject({ name: z.string().trim().min(1) });
