/**
 * Seerr request for a season that TMDB added after the series was put into AniSeerr (typical for anime
 * sequels: TMDB appends "Season 3" and flips the status back to "Returning Series").
 *
 * Seerr's flow (sonarr.ts:L215-L268) only re-monitors seasons that the Sonarr lookup already lists
 * (buildSeasonList maps `existingSeasons`), so the new season reaches AniSeerr only through AniSeerr's own
 * metadata refresh. Real Sonarr refreshes every series at least every 30 days, ended ones included
 * (Sonarr@bc54afb src/NzbDrone.Core/Tv/ShouldRefreshSeries.cs:L21-L64).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startHarness, tmdbFixture, type Harness } from './harness.ts';
import { sonarrApi, type AddSeriesOptions } from './seerr-port.ts';

type Tv = { status: string; seasons: { id: number; air_date: string; episode_count: number; name: string; season_number: number }[] };

const SEASON3 = {
  id: 13,
  season_number: 3,
  name: 'Season 3',
  air_date: '2022-01-02',
  episodes: [
    { id: 9301, air_date: '2022-01-02', episode_number: 1, season_number: 3, name: 'Six', overview: '', runtime: 24 },
    { id: 9302, air_date: '2022-01-09', episode_number: 2, season_number: 3, name: 'Seven', overview: '', runtime: 24 },
  ],
};

function withSeason3(status: string): Tv {
  const tv = tmdbFixture<Tv>('tv-800001.json');
  return { ...tv, status, seasons: [...tv.seasons, { id: 13, air_date: '2022-01-02', episode_count: 2, name: 'Season 3', season_number: 3 }] };
}

const options = (h: Harness, seasons: number[]): AddSeriesOptions => ({
  profileId: 1,
  rootFolderPath: h.roots.anime,
  title: 'Contract Anime',
  tvdbid: 900001,
  seasons,
  seasonFolder: true,
  seriesType: 'anime',
  tags: [],
  monitored: true,
  monitorNewItems: 'all',
  searchNow: true,
});

async function scenario(h: Harness, initialStatus: string) {
  h.tmdb.override('/tv/800001', { ...tmdbFixture<Tv>('tv-800001.json'), status: initialStatus });
  const added = await sonarrApi.addSeries(h.sonarr, options(h, [1, 2]));
  // TMDB announces season 3; AniSeerr's TMDB cache is cleared so only the refresh policy matters.
  h.tmdb.override('/tv/800001', withSeason3('Returning Series'));
  h.tmdb.override('/tv/800001/season/3', SEASON3);
  h.app.db.prepare('DELETE FROM tmdb_cache').run();
  await h.app.engine.refreshLibrary();
  // Seerr: user requests season 3
  const res = await sonarrApi.addSeries(h.sonarr, options(h, [3]));
  await res.search;
  const seasons = (await sonarrApi.getSeriesById(h.sonarr, added.series.id!)).seasons;
  const jobs = h.app.db
    .prepare('SELECT e.season_number AS s, e.episode_number AS e FROM jobs j JOIN episodes e ON e.id = j.episode_id WHERE e.season_number = 3 ORDER BY e')
    .all() as { s: number; e: number }[];
  return { seasons, jobs };
}

describe('new TMDB season of a continuing series', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  it('library refresh adds season 3; Seerr\'s season-3 request then monitors it and jobs are created', async () => {
    const { seasons, jobs } = await scenario(h, 'Returning Series');
    expect(seasons.find((s) => s.seasonNumber === 3)?.monitored).toBe(true);
    expect(jobs).toEqual([
      { s: 3, e: 1 },
      { s: 3, e: 2 },
    ]);
  });
});

describe('new TMDB season of a series that was "Ended" when it was added', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  // BUG (src/jobs/engine.ts refreshLibrary: `if (series.status !== 'ended') refreshSeries(...)`): a series
  // stored as ended is never refreshed again, so its status never flips back and a new season never appears.
  // Seerr's request for that season "succeeds" (PUT /series 202, MissingEpisodeSearch 201) but nothing is
  // monitored or downloaded, and the Sonarr scan keeps the season unavailable forever. Real Sonarr refreshes
  // ended series at least every 30 days (ShouldRefreshSeries.cs:L23-L27). Fix idea: refresh ended series too
  // (e.g. every 7–30 days), or refresh on a Seerr request (PUT /series) when the lookup is older than N days.
  it.fails('library refresh still picks up the new season (Sonarr: ended series refresh at least every 30 days)', async () => {
    const { seasons, jobs } = await scenario(h, 'Ended');
    expect(seasons.map((s) => s.seasonNumber)).toContain(3);
    expect(jobs).toHaveLength(2);
  });
});
