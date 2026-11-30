/**
 * Statistics exactly as Sonarr computes them (docs/research/sonarr-radarr-api.md §4.3/§4.4):
 *   totalEpisodeCount = all episode rows
 *   episodeCount      = (monitored AND aired) OR has file
 *   episodeFileCount  = episodes with file
 *   percentOfEpisodes = episodeCount == 0 ? 0 : episodeFileCount / episodeCount * 100
 *   series totals     = sums over all seasons incl. season 0; seasonCount excludes season 0
 *   nextAiring        = min airDateUtc of monitored future episodes
 *   previousAiring    = max airDateUtc of monitored past episodes
 *   lastAired         = max airDate (series level ignores season 0)
 */

export interface SeasonStats {
  seasonNumber: number;
  totalEpisodeCount: number;
  episodeCount: number;
  episodeFileCount: number;
  sizeOnDisk: number;
  nextAiring: string | null;
  previousAiring: string | null;
  lastAired: string | null; // yyyy-MM-dd
}

export interface SeriesStats {
  seasonCount: number;
  totalEpisodeCount: number;
  episodeCount: number;
  episodeFileCount: number;
  sizeOnDisk: number;
  percentOfEpisodes: number;
  nextAiring: string | null;
  previousAiring: string | null;
  lastAired: string | null;
}

export function percentOf(fileCount: number, episodeCount: number): number {
  return episodeCount === 0 ? 0 : (fileCount / episodeCount) * 100;
}

const minStr = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : a < b ? a : b);
const maxStr = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : a > b ? a : b);

/**
 * Aggregates season rows to series totals.
 * @param seasonNumbers season numbers of the series (for seasonCount; Sonarr counts the series' seasons, not stat rows)
 */
export function aggregateSeries(seasons: SeasonStats[], seasonNumbers: number[]): SeriesStats {
  const out: SeriesStats = {
    seasonCount: seasonNumbers.filter((n) => n > 0).length,
    totalEpisodeCount: 0,
    episodeCount: 0,
    episodeFileCount: 0,
    sizeOnDisk: 0,
    percentOfEpisodes: 0,
    nextAiring: null,
    previousAiring: null,
    lastAired: null,
  };
  for (const s of seasons) {
    out.totalEpisodeCount += s.totalEpisodeCount;
    out.episodeCount += s.episodeCount;
    out.episodeFileCount += s.episodeFileCount;
    out.sizeOnDisk += s.sizeOnDisk;
    out.nextAiring = minStr(out.nextAiring, s.nextAiring);
    out.previousAiring = maxStr(out.previousAiring, s.previousAiring);
    if (s.seasonNumber > 0) out.lastAired = maxStr(out.lastAired, s.lastAired);
  }
  out.percentOfEpisodes = percentOf(out.episodeFileCount, out.episodeCount);
  return out;
}

export function emptySeriesStats(seasonNumbers: number[]): SeriesStats {
  return aggregateSeries([], seasonNumbers);
}
