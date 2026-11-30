# Contract review: AniSeerr fake Sonarr/Radarr vs. Seerr

Independent review of `src/arr/**`, `src/library/**` and `JobEngine.queue` (`src/jobs/engine.ts`) against
the code Seerr really runs and the real Sonarr/Radarr resources. AniSeerr commit under review: `50e85e8`.

## Ground truth

| Repo | Commit | Used for |
|---|---|---|
| seerr | `f9be068` (`f9be06872644eb780888add2119a27a490bd365c`, develop) | requests, bodies, fields read, decision logic |
| Sonarr | `bc54afb` (main, v4) | `src/Sonarr.Api.V3/**`, `src/Sonarr.Http/**`, STJ settings |
| Radarr | `d52a7c9` (develop) | `src/Radarr.Api.V3/**` |

Citation format: `repo@commit:path:Lx-Ly`. The research documents `docs/research/seerr.md` and `docs/research/sonarr-radarr-api.md`
were checked against the code; every statement in them that the tests depend on was confirmed (no contradictions found).

## Result

- New tests: `test/contract/*.test.ts`, 6 files, **80 tests: 78 pass, 2 `it.fails`** (= confirmed bugs, see F1, F2).
  `npx vitest run test/contract`, `npx eslint test/contract` and `npx tsc --noEmit` are clean; the full suite (341 tests) passes.
- Harness: the real app from `createApp` (src/app.ts) with `startBackground:false`, temp data dir, real TCP port,
  fake TMDB (node:http, fixtures in `test/contract/fixtures/tmdb/`), and a client that sends exactly what Seerr's
  axios sends (query `apikey` first, `Content-Type: application/json` and `Accept: application/json` on **every**
  request including GET/DELETE, `term=tvdb:123` with an unescaped `:`; non-2xx → `Request failed with status code N`).
- Seerr logic is ported line by line in `test/contract/seerr-port.ts` (addSeries/addMovie, buildSeasonList, tag
  requests, settings test, download tracker mapping, Radarr/Sonarr scanner decisions, availability sync), each
  function citing its Seerr source lines.

**Verdict:** every call sequence Seerr makes against Sonarr/Radarr works end to end. The happy paths
(a)–(j) from the task all pass. The two bugs found are in edge flows: one silently loses requests for new seasons, the
other breaks the "search by name" modal.

## Findings (ranked by impact on Seerr)

### F1: HIGH. A series stored as "ended" is never refreshed, so a later season can never be requested
- Code: `src/jobs/engine.ts:227` `if (series.status !== 'ended') await this.library.service.refreshSeries(series.id);`
- Seerr only re-monitors seasons that the Sonarr lookup already lists. `buildSeasonList` maps `existingSeasons`
  (`seerr@f9be068:server/api/servarr/sonarr.ts:L215-L225, L408-L431`), so a season AniSeerr does not know about is
  dropped without any error. The PUT returns 202, `MissingEpisodeSearch` returns 201, and the Seerr request counts
  as sent, but nothing gets monitored or downloaded. The Sonarr scan then keeps that season unavailable for good.
- This is common for anime. A show added while TMDB says "Ended" later gets a sequel cour added as season N, and its
  status flips back to "Returning Series". AniSeerr never sees the flip because it never refreshes ended series.
- Real Sonarr refreshes every series at least every 30 days, ended ones included
  (`Sonarr@bc54afb:src/NzbDrone.Core/Tv/ShouldRefreshSeries.cs:L23-L27`). It also refreshes ended series whose last
  episode aired within the last 30 days (`L52-L58`).
- Test: `test/contract/new-season.test.ts`, `it.fails('library refresh still picks up the new season …')`.
  The same scenario passes for a continuing series.
- Fix idea: also refresh ended series every N days (Sonarr uses 30; 7 fits anime better). Alternatively, refresh
  the series on `PUT /series` when Seerr's body or the lookup is older than N days. Note that the TMDB detail cache TTL
  is 24 h (`src/metadata/tmdb-provider.ts` `TTL.details`), so the refresh is only as fresh as that cache.

### F2: MEDIUM. `GET /series/lookup?term=<title>` (S12) always returns `[]`
- Code: `src/metadata/tmdb-provider.ts:347` (`mapTvResult` sets `tvdbId: null`, because TMDB search results carry no
  external ids). `src/arr/sonarr.ts:63` (`if (!meta.tvdbId) continue;`) then drops every hit.
- Seerr shows the SearchByNameModal for TMDB series that have no TVDB id
  (`seerr@f9be068:src/components/RequestModal/TvRequestModal.tsx:L399-L416`) and calls
  `GET /api/v1/service/sonarr/lookup/:tmdbId` → `getSeriesByTitle` (`server/routes/service.ts:L170-L214`,
  `server/api/servarr/sonarr.ts:L163-L184`). An empty array throws `No series found`, so the endpoint answers 500.
  Those series can therefore never be requested. `docs/PLAN.md` §4.1 row 7 lists `term=<titel>` as required.
- Test: `test/contract/sonarr-flow.test.ts`, `it.fails('S12 lookup by title …')`.
- Fix idea: for the first N search hits, load `/tv/{id}?append_to_response=external_ids` (already cached by the
  provider) and keep the hits that have a `tvdb_id`. The UI reads `tvdbId`, `title`, `year`, `remotePoster` and
  `overview` (`SearchByNameModal/index.tsx:L82-L129`). Optional: `/find` by title cannot work, because TMDB has no
  TVDB search.

### F3: LOW (setup/docs). Seerr's URL base must be exactly `/sonarr` or `/radarr`
- Seerr does not normalise `baseUrl` (`seerr@f9be068:server/api/servarr/base.ts:L82-L86`). `/sonarr/` produces
  `/sonarr//api/v3/…`, an empty base produces `/api/v3/…`, and both get 404. The Seerr "Test" button then fails with
  "Failed to connect to Sonarr". The UI only fills `urlBase` in after a test has succeeded
  (`SonarrModal/index.tsx:L360-L362`). PLAN §3 documents `/sonarr`, so this needs a prominent README note. A
  tolerant redirect or route for `//api/v3` would be optional.
- Test: `settings-auth.test.ts` "Seerr baseUrl must be exactly …" (documents the current behaviour).

### F4: INFO. Behaviour that matches real Sonarr/Radarr and is therefore not a bug
- Queue items without a known ETA (state `queued`) omit `estimatedCompletionTime`, as Sonarr does
  (`QueueResource.cs:L34`, `DateTime?` with WhenWritingNull). Seerr turns it into an Invalid Date, which JSON-encodes to
  `null`. The UI then hides the ETA (`DownloadBlock/index.tsx:L77`). Covered by tests.
- A Radarr lookup of a library movie carries no `hasFile`, so Seerr's `if (movie.hasFile)` short-circuit
  (`radarr.ts:L143`) never fires. That is identical to Radarr, where only `MovieController` links statistics
  (`Radarr@d52a7c9:src/Radarr.Api.V3/Movies/MovieController.cs:L311-L316`). Seerr never reaches the call anyway,
  because media that is already available is short-circuited first (`MediaRequestSubscriber.ts:L384-L397`).
- `PUT /movie` and `PUT /series` without a search flag still create jobs when items become monitored. That plays
  the role of Sonarr/Radarr RSS sync and is intended (PLAN §5).
- Tags are shared between the fake Sonarr and the fake Radarr (one table). Seerr does not notice, because tag ids
  are only used inside the same service.
- `/rootfolder` has no `totalSpace`, exactly like the real resource
  (`Sonarr@bc54afb:src/Sonarr.Api.V3/RootFolders/RootFolderResource.cs:L9-L16`, Radarr identical). Seerr's service
  route maps it to `undefined` with real *arrs too.

## Field-by-field deviations from the real C# resources

Severity: **breaks Seerr** / **cosmetic** (visible somewhere but harmless) / **not used** (Seerr never reads it).
Nothing in the "breaks Seerr" class was found apart from F1 and F2 above. All endpoints follow the STJ conventions:
camelCase, nulls omitted, `id` omitted when 0, dates as `yyyy-MM-ddTHH:mm:ssZ`, TimeSpan in "c" format, camelCase
enums (`field-shapes.test.ts`).

| Endpoint | Field | Expected (source) | AniSeerr | Severity |
|---|---|---|---|---|
| S1 `/system/status` | `sqliteVersion` | `Version` (`Sonarr@bc54afb:src/Sonarr.Api.V3/System/SystemResource.cs`, property list) | missing (`databaseVersion` is set) | not used (Seerr types it, `base.ts:L26`, never reads it) |
| S1/R1 | `runtimeName` | `PlatformInfo.PlatformName` = ".NET" (`System/SystemController.cs:L87`) | `"node"` | not used |
| S1/R1 | `packageVersion`, `packageAuthor` | strings | missing | not used |
| S11 lookup (new series) | `monitored` | `true` (SkyHook sets `series.Monitored = true`, `NzbDrone.Core/MetadataSource/SkyHook/SkyHookProxy.cs:L250`) | `false` | not used (Seerr reads `monitored` only on existing series) |
| S11 lookup (new series) | `seriesType` | SkyHook: `standard` / `daily` (`SkyHookProxy.cs:L244`) | always `standard` (also for anime) | not used (Seerr sends its own `seriesType`) |
| S11 lookup (existing) | `genres` | the series' genres | `[]` (library does not store genres, `src/arr/resources.ts:180`) | cosmetic |
| S11 lookup (existing) | `alternateTitles` | list | omitted in lookup mode | not used |
| S8/S10 series | `airTime`, `certification`, `profileName`, `episodesChanged` | strings/bool (`SeriesResource.cs:L28-L72`) | missing | not used |
| S8/S10 series | `ratings` | real TVDB ratings | `{votes:0,value:0}` | not used |
| S10 `seasons[].statistics.percentOfEpisodes` | `decimal` with up to 28 digits | JS double (e.g. `33.333333333333336`) | cosmetic |
| S15 `/episode` | `tvdbId` | episode TVDB id | `0` | not used |
| S15 `/episode` | `finaleType`, `images`, `lastSearchTime`, `sceneEpisodeNumber` … | optional | missing | not used |
| R10 lookup (new movie) | `folderName` | `""` when `Path` is empty (`NzbDrone.Core/Movies/Movie.cs:L65-L70`) | `""` | OK |
| R7/R9 movie | `movieFile.mediaInfo` | `MediaInfoResource` incl. `resolution` `"WxH"` | missing | not used as long as the same host:port is not configured as both 4K and non-4K Radarr. With that set-up Seerr falls back to "exists" (`availabilitySync.ts:L733-L746`) |
| R7/R9 movie | `studio`, `certification`, `youTubeTrailerId`, `collection`, `lastSearchTime` | optional | missing | not used |
| S19/R15 `/queue` | `outputPath` | string | missing | not used |
| S19/R15 `/queue` | `protocol` | `usenet` / `torrent` / `unknown` | `unknown` | not used |
| S19/R15 `/queue` | `status` for importing jobs | — | `completed` (`trackedDownloadState: importing`) | cosmetic (badge text "completed") |
| S19/R15 `/queue` | `status` for failed jobs that will be retried | — | `failed`, shown in Seerr as a 0 % download | cosmetic |
| S17/S18/R13/R14 `POST /command` | unknown command name | 500 (Sonarr cannot resolve the command type) | 201 accepted, no-op | not used (Seerr only sends known names) |
| S17/S18 `POST /command` | `clientUserAgent`, `lastExecutionTime`, `started` | set by Sonarr (`Commands/CommandResource.cs:L27-L60`) | missing in the 201 snapshot (`status: queued`) | not used (Seerr only awaits 2xx) |
| 400 validation | `errorMessage` text for type errors | FluentValidation text | zod text, e.g. `'TvdbId' Invalid input: expected number, received NaN` | not used (Seerr only logs `response.data`) |
| 400 validation | `formattedMessagePlaceholderValues`, `customState` | FluentValidation 9.5.4 base properties | missing | not used |

## Task 1: Seerr's requests (derived from the Seerr code) and the fields it reads

Every call goes to `http://<host>:<port><baseUrl>/api/v3<path>?apikey=<key>[&params]` with the headers
`Content-Type: application/json`, `Accept: application/json` and `User-Agent: Seerr/<v>`
(`base.ts:L82-L112`, `externalapi.ts:L30-L44`). GET and DELETE have no body.

| # | Request (exact) | Seerr source | Fields read (type) |
|---|---|---|---|
| S1/R1 | `GET /system/status` | base.ts:L117-L128 | `version` (string, `.split('.')`, Sonarr only), `urlBase` (string) |
| S2/R2 | `GET /qualityProfile` (capital P) | base.ts:L130-L145 | `[].id` (number), `[].name` (string) |
| S3/R3 | `GET /rootfolder` | base.ts:L147-L162 | `[].id`, `[].path`, `[].freeSpace`, `[].totalSpace` (numbers / string) |
| S4 | `GET /languageprofile`, only when major ≤ 3 | sonarr.ts:L334-L354 | `[].id`, `[].name` |
| S5/R4 | `GET /tag` | base.ts:L184-L195 | `[].id` (number), `[].label` (string, `startsWith`) |
| S6/R5 | `POST /tag` `{"label":"5-alice"}` | base.ts:L197-L209, MediaRequestSubscriber.ts:L406-L449, L757-L800 | `id` (truthy) |
| S7/R6 | `PUT /tag/{id}` `{"id":n,"label":s}` | base.ts:L211-L230 (migration 0007) | — |
| S8 | `GET /series` | sonarr.ts:L121-L131 | `id`, `tvdbId`, `title`, `titleSlug`, `seasons[].seasonNumber/monitored/statistics.episodeFileCount/totalEpisodeCount` (scanners/sonarr/index.ts:L181-L277) |
| S9 | `GET /series?tvdbId=<n>` | sonarr.ts:L133-L148 | array length / `tvdbId` |
| S10 | `GET /series/{id}` | sonarr.ts:L150-L161 | `tvdbId`, `statistics.episodeFileCount` (needed, otherwise TypeError), `seasons[].statistics.episodeFileCount` (availabilitySync.ts:L790-L897) |
| S11 | `GET /series/lookup?term=tvdb:<n>` | sonarr.ts:L186-L208 | `[0]` must exist; `id` (falsy = new), `seasons[]` (required), `tags[]` (spread), `monitored`, `title` |
| S12 | `GET /series/lookup?term=<title>` | sonarr.ts:L163-L184 | `[0]` must exist; `tvdbId`, `title`, `year`, `remotePoster`, `overview` |
| S13 | `POST /series` `{tvdbId,title,qualityProfileId,(languageProfileId),seasons:[{seasonNumber,monitored}],tags,seasonFolder,monitored:true,monitorNewItems,rootFolderPath,seriesType,addOptions:{ignoreEpisodesWithFiles:true,searchForMissingEpisodes}}` | sonarr.ts:L280-L306 | `id` (truthy), `titleSlug` (string) |
| S14 | `PUT /series` (no id in path), body = lookup object with `monitored`, `tags`, `seasons` modified | sonarr.ts:L215-L225 | `id` (truthy), `titleSlug` |
| S15 | `GET /episode?seriesId=<id>` | sonarr.ts:L376-L390 | `[].id`, `[].seasonNumber`, `[].monitored` |
| S16 | `PUT /episode/monitor` `{episodeIds:[…],monitored:true}` | sonarr.ts:L392-L406 | 2xx |
| S17 | `POST /command` `{name:"MissingEpisodeSearch",seriesId}` | sonarr.ts:L356-L374 | 2xx (not awaited) |
| S18/R14 | `POST /command` `{name:"RefreshMonitoredDownloads"}` | base.ts:L232-L250 | 2xx (awaited; a failure skips the queue) |
| S19/R15 | `GET /queue?includeEpisode=true` (also sent to Radarr, never with page/pageSize) | base.ts:L164-L182 | `records[]`: `size` (number), `sizeleft` (number), `timeleft` (string), `estimatedCompletionTime` (`new Date()`), `status`, `title`, `downloadId`, `seriesId`/`movieId` (= externalServiceId), `episode.seasonNumber/episodeNumber` (downloadtracker.ts:L87-L102, L165-L181) |
| S20/R16 | `DELETE /series/{id}?deleteFiles=true&addImportExclusion=false` (`/movie/{id}` for Radarr) | sonarr.ts:L432-L459, radarr.ts:L294-L321 | 2xx; 404 is tolerated |
| R7 | `GET /movie` | radarr.ts:L72-L82 | `id`, `tmdbId`, `title`, `titleSlug`, `hasFile` (bool), `monitored` (bool) (scanners/radarr/index.ts:L156-L189) |
| R8 | `GET /movie?tmdbId=<n>` | radarr.ts:L84-L99 | array / `tmdbId` |
| R9 | `GET /movie/{id}` | radarr.ts:L101-L111 | `tmdbId`, `hasFile`, `movieFile.mediaInfo.resolution` (optional); a 404 message means "gone" (availabilitySync.ts:L693-L768) |
| R10 | `GET /movie/lookup?term=tmdb:<n>` | radarr.ts:L113-L135 | `[0]` must exist; `hasFile`, `id`, `monitored`, `isAvailable`, `tags[]` (spread), `title` |
| R11 | `POST /movie` `{title,qualityProfileId,profileId,titleSlug:"<tmdbId>",minimumAvailability,tmdbId,year,rootFolderPath,monitored:true,tags,addOptions:{searchForMovie}}` | radarr.ts:L231-L260 | `id` (truthy), `titleSlug` |
| R12 | `PUT /movie` (no id in path), body = `{...lookup, title, qualityProfileId, profileId, titleSlug, minimumAvailability, tmdbId, year, tags, rootFolderPath, monitored, addOptions:{searchForMovie}}` | radarr.ts:L155-L204 | `monitored` (truthy), `id`, `isAvailable` |
| R13 | `POST /command` `{name:"MoviesSearch",movieIds:[id]}` | radarr.ts:L275-L293 | 2xx (not awaited) |

## What the contract tests cover

| Task | File | Notes |
|---|---|---|
| (a) settings test | `settings-auth.test.ts` | exact call order; `/languageprofile` skipped because major is 4; `urlBase` `/sonarr` / `/radarr`; root folders split by app; case-insensitive paths |
| (b) new movie | `radarr-flow.test.ts` | lookup → POST with Seerr's exact body; `id` truthy; `titleSlug` = `"700001"`; job created with the requester taken from the tag |
| (c) new series, season 1 | `sonarr-flow.test.ts` | exact POST body (with `languageProfileId: undefined` dropped); seasons 0/1/2 monitored as sent; jobs only for aired season-1 episodes |
| (d) season 2 of an existing series | `sonarr-flow.test.ts` | PUT without id → GET /episode → (PUT /episode/monitor when single episodes were unmonitored) → MissingEpisodeSearch → jobs for season 2 |
| (e) download tracker | `tracker-scanner.test.ts` | queued/downloading/importing jobs; `externalId` = series/movie id; progress %; ETA parseable; all 12 records on page 1 |
| (f) scanners | `tracker-scanner.test.ts` | Radarr PROCESSING → AVAILABLE; Sonarr PROCESSING → PARTIALLY_AVAILABLE → AVAILABLE |
| (g) availability sync and deletion | `radarr-flow.test.ts`, `sonarr-flow.test.ts`, `tracker-scanner.test.ts` | DELETE with Seerr's query; then GET → 404; `existsIn*` false; files and folder removed; second remove is a no-op; unknown id → 404 |
| (h) tags | both flow files | `GET /tag` → `POST /tag {label:"5-alice"}` → reused on the next request; labels stored lowercase |
| (i) auth | `settings-auth.test.ts` | query / `X-Api-Key` / Bearer; wrong, missing or empty key → 401 with empty body; empty query key beats a valid header |
| (j) duplicate POST | both flow files | 400 with an array `[{propertyName:"TvdbId"/"TmdbId", errorMessage, attemptedValue, severity:"error"}]` |
| conventions | `field-shapes.test.ts` | every Seerr GET: no nulls, camelCase, no `id: 0`, date and TimeSpan formats, enum values, field types |
| new season | `new-season.test.ts` | F1 |
