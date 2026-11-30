# Seerr <-> Sonarr/Radarr: what Seerr sends and expects (source-code research)

- **Repo:** https://github.com/seerr-team/seerr (shallow clone, default branch)
- **Commit:** `f9be06872644eb780888add2119a27a490bd365c` (commit date 2026-11-27). Short hash in citations: `f9be068`
- **Citation format:** `seerr@f9be068:<path>:L<from>-L<to>`
- **Method:** Everything below comes from reading the source at that commit. Anything the code does not prove is marked **unbelegt** (unproven).

---

## 0. TL;DR for AniSeerr

1. **Base URL:** `http(s)://{hostname}:{port}{baseUrl}/api/v3` + path. Every API client is built with `buildUrl(settings, '/api/v3')` (`seerr@f9be068:server/api/servarr/base.ts:L82-L86`, call sites such as `server/lib/scanners/sonarr/index.ts:L97-L100`).
2. **Auth:** the API key goes in the **query string as `apikey=<key>`**, never in a header. `ExternalAPI` passes `{ apikey: apiKey }` as axios default `params` (`base.ts:L103-L112`, `server/api/externalapi.ts:L30-L44`). Seerr never sends `X-Api-Key`. Other headers: `Content-Type: application/json`, `Accept: application/json` (`externalapi.ts:L39-L43`), `User-Agent: Seerr/<version>` (`server/utils/userAgent.ts:L5-L19`).
3. **Timeout:** `settings.network.apiRequestTimeout`, default 10000 ms (`base.ts:L101`, `server/lib/settings/index.ts:L637`).
4. **Availability without Plex/Jellyfin:** the Radarr and Sonarr scanners alone can set `AVAILABLE` / `PARTIALLY_AVAILABLE`. A Radarr movie needs `hasFile: true`. A Sonarr season needs `seasons[].statistics.episodeFileCount === totalEpisodeCount > 0`. The scan jobs are scheduled whatever the media-server type (`server/job/schedule.ts:L154-L182`). However, the **availability-sync** job only runs when Plex, Jellyfin or Emby is configured. It can then *downgrade* an item to DELETED when neither the media server nor the *arr reports it (see §8).
5. **Download progress** comes from `GET /queue?includeEpisode=true`, **with no pagination parameters**. Only `records` of the first page is read (`base.ts:L164-L182`).
6. **Request flow:** lookup (`/series/lookup?term=tvdb:X` or `/movie/lookup?term=tmdb:X`). If the result has no `id` → `POST /series` or `POST /movie`. If it has an `id` → `PUT /series` or `PUT /movie`, with **no id in the path**.

---

## 1. Endpoint table

### 1.1 Sonarr (`/api/v3` prefix, `?apikey=` on every call)

| # | Method | Path | Query params | Body | Seerr caller (purpose) | Citation |
|---|---|---|---|---|---|---|
| S1 | GET | `/system/status` | – | – | Settings test, service details (major-version check) | base.ts:L117-L128; routes/settings/sonarr.ts:L46-L49; routes/service.ts:L126-L127 |
| S2 | GET | `/qualityProfile` | – | – | Settings test, service details, request list (profile names). Cached for 3600 s (rolling) | base.ts:L130-L145; routes/request.ts:L197-L209 |
| S3 | GET | `/rootfolder` | – | – | Settings test, service details. Cached for 3600 s | base.ts:L147-L162 |
| S4 | GET | `/languageprofile` | – | – | Only when the major version is `<= 3` (settings test and service details). Cached for 3600 s | sonarr.ts:L334-L354; routes/settings/sonarr.ts:L52-L53; routes/service.ts:L131-L132 |
| S5 | GET | `/tag` | – | – | Settings test, service details, `tagRequests`, tag migration | base.ts:L184-L195 |
| S6 | POST | `/tag` | – | `{label}` | Creates a per-user tag when `tagRequests` is set | base.ts:L197-L209; MediaRequestSubscriber.ts:L769-L786 |
| S7 | PUT | `/tag/{id}` | – | `{id,label}` | One-off settings migration 0007 (renames tags) | base.ts:L211-L230; migrations/0007_migrate_arr_tags.ts:L67-L93 |
| S8 | GET | `/series` | – | – | Sonarr scan (full library) | sonarr.ts:L121-L131; scanners/sonarr/index.ts:L102 |
| S9 | GET | `/series` | `tvdbId=<n>` | – | Orphan cleanup ("does it exist on any server?") | sonarr.ts:L133-L148; scanners/sonarr/index.ts:L304-L308 |
| S10 | GET | `/series/{id}` | – | – | Availability sync (existence and season statistics) | sonarr.ts:L150-L161; availabilitySync.ts:L790-L796 |
| S11 | GET | `/series/lookup` | `term=tvdb:<tvdbId>` | – | Request add/update, media file deletion | sonarr.ts:L186-L208 |
| S12 | GET | `/series/lookup` | `term=<title>` | – | "Search by name" modal for series without a TVDB id | sonarr.ts:L163-L184; routes/service.ts:L170-L214 |
| S13 | POST | `/series` | – | see §3.1 | Request for a new series | sonarr.ts:L280-L306 |
| S14 | PUT | `/series` (no id in path) | – | full lookup object, modified | Request for an existing series | sonarr.ts:L215-L225 |
| S15 | GET | `/episode` | `seriesId=<id>` | – | After S14: find unmonitored episodes | sonarr.ts:L376-L390; L238-L245 |
| S16 | PUT | `/episode/monitor` | – | `{episodeIds:number[], monitored:true}` | After S14 | sonarr.ts:L392-L406 |
| S17 | POST | `/command` | – | `{name:'MissingEpisodeSearch', seriesId}` | After S14 when `searchNow` is set (fire and forget) | sonarr.ts:L356-L374; L266-L268; base.ts:L236-L250 |
| S18 | POST | `/command` | – | `{name:'RefreshMonitoredDownloads'}` | Download sync, every minute | base.ts:L232-L234; downloadtracker.ts:L167 |
| S19 | GET | `/queue` | `includeEpisode=true` | – | Download sync | base.ts:L164-L182; downloadtracker.ts:L168 |
| S20 | DELETE | `/series/{id}` | `deleteFiles=true&addImportExclusion=false` | – | "Remove from Sonarr" (media file deletion) | sonarr.ts:L432-L459; routes/media.ts:L276-L282 |

### 1.2 Radarr (`/api/v3` prefix, `?apikey=` on every call)

| # | Method | Path | Query params | Body | Seerr caller (purpose) | Citation |
|---|---|---|---|---|---|---|
| R1 | GET | `/system/status` | – | – | Settings test. Only `urlBase` is read; a failure is tolerated | base.ts:L117-L128; routes/settings/radarr.ts:L50-L53 |
| R2 | GET | `/qualityProfile` | – | – | Settings test, `/settings/radarr/:id/profiles`, service details, request list | base.ts:L130-L145; routes/settings/radarr.ts:L111-L135 |
| R3 | GET | `/rootfolder` | – | – | Settings test, service details | base.ts:L147-L162 |
| R4 | GET | `/tag` | – | – | Settings test, service details, `tagRequests`, migration | base.ts:L184-L195 |
| R5 | POST | `/tag` | – | `{label}` | `tagRequests` | base.ts:L197-L209; MediaRequestSubscriber.ts:L406-L449 |
| R6 | PUT | `/tag/{id}` | – | `{id,label}` | Migration 0007 | migrations/0007_migrate_arr_tags.ts:L20-L52 |
| R7 | GET | `/movie` | – | – | Radarr scan (full library) | radarr.ts:L72-L82; scanners/radarr/index.ts:L86 |
| R8 | GET | `/movie` | `tmdbId=<n>` | – | Orphan cleanup | radarr.ts:L84-L99; scanners/radarr/index.ts:L206-L210 |
| R9 | GET | `/movie/{id}` | – | – | Availability sync | radarr.ts:L101-L111; availabilitySync.ts:L719-L729 |
| R10 | GET | `/movie/lookup` | `term=tmdb:<tmdbId>` | – | Request add/update, media file deletion | radarr.ts:L113-L135 |
| R11 | POST | `/movie` | – | see §3.2 | Request for a new movie | radarr.ts:L231-L245 |
| R12 | PUT | `/movie` (no id in path) | – | `{...lookupMovie, overrides}` | Request for an existing, unmonitored movie | radarr.ts:L155-L171 |
| R13 | POST | `/command` | – | `{name:'MoviesSearch', movieIds:[id]}` | Existing movie with `isAvailable` set, no file, `searchNow` set (fire and forget) | radarr.ts:L275-L293; L187-L194; L216-L226 |
| R14 | POST | `/command` | – | `{name:'RefreshMonitoredDownloads'}` | Download sync | base.ts:L232-L234; downloadtracker.ts:L89 |
| R15 | GET | `/queue` | `includeEpisode=true` (also sent to Radarr) | – | Download sync | base.ts:L164-L182; downloadtracker.ts:L90 |
| R16 | DELETE | `/movie/{id}` | `deleteFiles=true&addImportExclusion=false` | – | Media file deletion | radarr.ts:L294-L321; routes/media.ts:L273-L274 |

No other Sonarr or Radarr endpoints are used. Verified: these are all `axios.*`, `getRolling` and `runCommand` calls in `server/api/servarr/*.ts`, and every importer of the servarr classes (grep `servarr/sonarr|servarr/radarr` finds only the files cited here, plus types in `serviceInterfaces.ts` and the frontend `SearchByNameModal`).

---

## 2. Transport, caching and error handling (common)

- **URL building:** `${useSsl?'https':'http'}://${hostname}:${port}${baseUrl ?? ''}${path}` (`base.ts:L82-L86`). `baseUrl` is put in verbatim, so it should start with `/` and have no trailing slash (the code does not normalise it).
- **API key:** `new ExternalAPI(url, { apikey: apiKey }, …)` → `axios.create({ baseURL, params })` (`base.ts:L103-L112`, `externalapi.ts:L30-L44`). Every request therefore carries `?apikey=…`. Per-request `params` (`term`, `tvdbId` and so on) are merged into it by axios (axios `1.21.0`, `package.json:L48`). That the merge happens is axios behaviour, not Seerr code: **unbelegt in Seerr**, but standard.
- **Cache (node-cache, per *arr type `'sonarr'`/`'radarr'`):** `cacheManager.getCache(cacheName)` (`base.ts:L109`, `server/lib/cache.ts:L228-L229`). Only `getRolling` uses it: `/qualityProfile`, `/rootfolder` and `/languageprofile` with a TTL of 3600 s. A stale entry is still served and refreshed in the background (`externalapi.ts:L113-L156`). The cache key is `baseUrl + endpoint + JSON(params)` (`externalapi.ts:L165-L174`). All other calls go straight through `this.axios` and are **not cached**. `clearCache()` removes the lookup and `/series/{id}` / `/movie/{id}` keys after a request (`sonarr.ts:L461-L483`, `radarr.ts:L323-L338`, called at `MediaRequestSubscriber.ts:L523-L530, L876-L884`). These keys are not filled by `axios.get` anyway, so the clearing has no effect.
- **Errors:** almost every method wraps the error as `new Error('[Sonarr] Failed to …: ' + e.message)` (for example `sonarr.ts:L126-L130`). Seerr does not read error bodies, except to log them (`response: e?.response?.data`, `sonarr.ts:L324-L329`, `radarr.ts:L262-L271`).
  - The status codes it checks are: **404 on DELETE** (`e.response.status === 404` → treated as "already removed", `sonarr.ts:L451-L456`, `radarr.ts:L313-L318`), and in availability sync `ex.message.includes('404')` → "does not exist". **Any other error means "exists"**, which prevents removal (`availabilitySync.ts:L749-L761, L813-L827`). The axios message has the form `Request failed with status code 404`. That this text contains '404' is an axios detail: **unbelegt in Seerr**, but implied by the check.
  - Add/update is judged **by the response, not by status codes**. `POST /series`, `PUT /series` and `POST /movie` count as successful only if `response.data.id` is truthy (`sonarr.ts:L227, L308-L320`, `radarr.ts:L247-L259`). `PUT /movie` counts as successful only if `response.data.monitored` is truthy (`radarr.ts:L173-L203`). Any thrown error ends in `'Failed to add …'` → the request is marked FAILED and a `MEDIA_FAILED` notification is sent (`MediaRequestSubscriber.ts:L488-L522, L841-L875`).
  - "Series already exists" is never handled as an HTTP error. Seerr avoids it by first calling the lookup and checking `id` (§3).

---

## 3. Request flow (approve → *arr)

**Trigger:** the TypeORM subscriber `MediaRequestSubscriber`, in `afterInsert` (an auto-approved request, `L1196-L1203`) and in `afterUpdate` (status change to APPROVED, `L1145-L1159`). `sendToRadarr` and `sendToSonarr` only act if `status === APPROVED` and the type matches (`L268-L271`, `L572-L575`).

**Choosing the server:** the `isDefault && is4k === request.is4k` server. A request-level `serverId` overrides it if that server exists with the same `is4k`; otherwise Seerr falls back to the default and ignores the overrides (`L279-L317`, `L583-L621`). If no server is found → `handleUnresolvedServer`: the request becomes COMPLETED if the media is already available, otherwise FAILED (`L185-L262`).

**Short-circuit:** if `media.status`/`status4k` is already AVAILABLE, the request is set to COMPLETED and **no *arr call is made** (`L384-L397`, `L635-L651`).

The *arr call itself runs **asynchronously** (a `.then` chain that is not awaited, `L464-L530`, `L817-L884`). On success Seerr stores:
`media.externalServiceId[4k] = resp.id`, `media.externalServiceSlug[4k] = resp.titleSlug`, `media.serviceId[4k] = settings.id` (`L479-L486`, `L832-L839`).

### 3.1 Sonarr (`sendToSonarr`, `MediaRequestSubscriber.ts:L568-L915`; `SonarrAPI.addSeries`, `sonarr.ts:L210-L332`)

Preparation in Seerr:
1. `tvdbId = tmdb.getTvShow(...).external_ids.tvdb_id ?? media.tvdbId`. If there is none, the **media and the request are deleted** and an error is thrown (`L658-L666`).
2. `isAnime` = the TMDB keywords contain id `210024` (`ANIME_KEYWORD_ID`, `server/api/themoviedb/constants.ts:L1`; `L668-L670`).
3. `seriesType = isAnime ? (animeSeriesType ?? 'anime') : (seriesType ?? 'standard')` (`L674-L679`). For anime, rootFolder, profile, languageProfile and tags come from `activeAnime*` / `animeTags` when those are set (`L681-L699`). Request-level overrides follow (`L701-L755`).
4. When `tagRequests` is set: `GET /tag`, then look for the label prefix `"<userId> - "` or `"<userId>-"`. If none matches → `POST /tag {label:"<userId>-<sanitizedDisplayName>"}`, and the returned `id` is added to `tags` (`L757-L800`).
5. `AddSeriesOptions` (`L802-L815`): `profileId`, `languageProfileId`, `rootFolderPath`, `title` (TMDB name), `tvdbid`, `seasons` (requested season numbers), `seasonFolder = enableSeasonFolders`, `seriesType`, `tags`, `monitored: true`, `monitorNewItems`, `searchNow: !preventSearch`.

Calls in `addSeries`:
1. **S11** `GET /series/lookup?term=tvdb:<tvdbId>` → uses `data[0]`. An empty array → `Error('Series not found')` → request FAILED (`sonarr.ts:L186-L208`). Fields read: `id`, `seasons[]` (`seasonNumber`, `monitored`, and whatever else is present), `tags`, `monitored`, `title`. The test shows that "not in library" is represented by `id: 0` (`sonarr.test.ts:L34-L37`).
2. **If `series.id` is truthy (the series exists):** (`sonarr.ts:L215-L278`)
   - It modifies the **lookup object**: `monitored = options.monitored ?? monitored`, `tags = union(series.tags, options.tags)` (this needs `series.tags` to be an array when tags are passed), and `seasons = existingSeasons` with `monitored=true` for each requested `seasonNumber` (`buildSeasonList`, `L408-L431`).
   - **S14** `PUT /series` with the whole object as the body (no `/{id}` in the path). Success requires `response.data.id`.
   - **S15** `GET /episode?seriesId=<id>` → reads `seasonNumber`, `monitored` and `id` per episode. **S16** `PUT /episode/monitor {episodeIds, monitored:true}` for the episodes in requested seasons where `monitored === false`. Errors in this step are only logged as warnings (`L238-L264`).
   - If `searchNow`: **S17** `POST /command {name:'MissingEpisodeSearch', seriesId}`, not awaited (`L266-L268`).
3. **Otherwise (new):** **S13** `POST /series` with this body (`sonarr.ts:L280-L306`):

```jsonc
{
  "tvdbId": number,                 // options.tvdbid
  "title": string,                  // TMDB name
  "qualityProfileId": number,       // options.profileId
  "languageProfileId": number|undefined, // from settings; undefined is dropped by JSON.stringify
  "seasons": [{ "seasonNumber": n, "monitored": bool }], // ALL seasons from the lookup, monitored=false; requested ones true
  "tags": number[],
  "seasonFolder": boolean,          // enableSeasonFolders
  "monitored": true,
  "monitorNewItems": "all"|"none"|undefined,
  "rootFolderPath": string,
  "seriesType": "standard"|"daily"|"anime",
  "addOptions": { "ignoreEpisodesWithFiles": true, "searchForMissingEpisodes": boolean } // = !preventSearch
}
```
   - `seasons` is built from `series.seasons.map(...)` of the lookup result. **The lookup result must contain `seasons`**, otherwise a TypeError is thrown (`L287-L294`).
   - Success requires `response.data.id` to be truthy. Seerr also reads `titleSlug`.
   - No separate search command is sent; the search relies on `addOptions.searchForMissingEpisodes`.

### 3.2 Radarr (`sendToRadarr`, `MediaRequestSubscriber.ts:L264-L566`; `RadarrAPI.addMovie`, `radarr.ts:L137-L273`)

Options (`L451-L462`): `profileId = qualityProfileId = qualityProfile`, `rootFolderPath`, `minimumAvailability` (setting), `title` (TMDB), `tmdbId`, `year = Number(release_date.slice(0,4))`, `monitored: true`, `tags`, `searchNow: !preventSearch`. Tag handling is the same as for Sonarr (`L406-L449`).

Calls:
1. **R10** `GET /movie/lookup?term=tmdb:<tmdbId>` → `data[0]`. An empty array → `Error('Movie not found')` (`radarr.ts:L113-L135`).
2. `if (movie.hasFile)` → no write call; the lookup object is returned as success. `externalServiceId` is then set to the lookup's `id` (`L143-L152`).
3. `if (movie.id && !movie.monitored)` → **R12** `PUT /movie` with `{...movie, title, qualityProfileId, profileId, titleSlug: String(tmdbId), minimumAvailability, tmdbId, year, tags: union(movie.tags, options.tags), rootFolderPath, monitored, addOptions:{searchForMovie}}`. Success requires `response.data.monitored`. If `searchNow && response.data.isAvailable` → **R13** `MoviesSearch` (`L155-L204`). `movie.tags` must be an array (spread at L165).
4. `if (movie.id)` (already monitored) → no write. If `searchNow && !hasFile && isAvailable` → R13 (`L206-L229`).
5. Otherwise **R11** `POST /movie`:

```jsonc
{
  "title": string, "qualityProfileId": number, "profileId": number,
  "titleSlug": "<tmdbId as string>", "minimumAvailability": string,
  "tmdbId": number, "year": number, "rootFolderPath": string,
  "monitored": true, "tags": number[],
  "addOptions": { "searchForMovie": boolean }
}
```
   Success requires `response.data.id` to be truthy. Seerr also reads `titleSlug` (`radarr.ts:L231-L260`).

---

## 4. Settings UI "Test" and service endpoints

### Sonarr `POST /api/v1/settings/sonarr/test` (`routes/settings/sonarr.ts:L39-L74`)
In order. **Any failure → HTTP 500 "Failed to connect to Sonarr"**:
1. **S1** `/system/status`. It reads `version` (a string, split on `.`; the major version is `Number(...)`) and `urlBase`. If `version` is not a string, a TypeError is thrown and the test fails.
2. **S2** `/qualityProfile` → passed through unchanged as `profiles`. The frontend uses `id` and `name` (`routes/service.ts:L151-L154`; the modal shows `profiles`, `SonarrModal/index.tsx:L607-L608, L269-L275`).
3. **S3** `/rootfolder` → mapped to `{id, path}`.
4. **S4** `/languageprofile`, **only when major <= 3**; otherwise `languageProfiles: null` → the language-profile field is hidden (`SonarrModal/index.tsx:L672`). The frontend uses `id` and `name` (`sonarr.ts:L107-L110`).
5. **S5** `/tag` → passed through (`{id,label}`).
- Response to the UI: `{profiles, rootFolders, languageProfiles, tags, urlBase}`. If the user left `baseUrl` empty or `/`, the UI fills in `urlBase` (`SonarrModal/index.tsx:L360-L362`).
- **Recommendation for AniSeerr (inference):** report `version` as `"4.x.x"` so that `/languageprofile` is not needed. Doing so also leaves `languageProfileId` undefined in the POST.

### Radarr `POST /api/v1/settings/radarr/test` (`routes/settings/radarr.ts:L39-L75`)
- **R1** `/system/status` → `urlBase`. **A failure is tolerated** (`.catch(() => req.body.baseUrl)`).
- **R2** `/qualityProfile`, **R3** `/rootfolder` (`{id,path}`), **R4** `/tag`. Any failure → 500.
- There is no version check for Radarr.

### Other read paths
- `GET /api/v1/service/radarr/:id` and `GET /api/v1/service/sonarr/:id` (request modal, advanced options). They call R2, R3, R4 and S1-S5. Root folders are mapped to `{id, freeSpace, path, totalSpace}`, profiles to `{id,name}` (`routes/service.ts:L32-L80, L104-L168`). The Sonarr variant again needs `system/status.version`.
- Request list: `GET /qualityProfile` for every server, to show profile names. Errors are swallowed (`routes/request.ts:L196-L224`).
- Media links in the UI: `serviceUrl = externalUrl ? externalUrl + '/movie/<slug>' : buildUrl(server, '/movie/<slug>')`, and the same with `/series/<slug>` for Sonarr. **No `/api/v3`**; this is the web UI path (`server/entity/Media.ts:L364-L427`). The slug is `titleSlug` from the add response or the scan.

---

## 5. Settings shape (`server/lib/settings/index.ts`)

`DVRSettings` (`L68-L87`): `id:number, name, hostname, port:number, apiKey, useSsl:boolean, baseUrl?, activeProfileId:number, activeProfileName, activeDirectory, tags:number[], is4k, isDefault, externalUrl?, syncEnabled, preventSearch, tagRequests, overrideRule:number[]`.
`RadarrSettings` adds `minimumAvailability:string` (`L89-L91`).
`SonarrSettings` adds `seriesType, animeSeriesType ('standard'|'daily'|'anime'), activeAnimeProfileId?, activeAnimeProfileName?, activeAnimeDirectory?, activeAnimeLanguageProfileId?, activeLanguageProfileId?, animeTags?:number[], enableSeasonFolders:boolean, monitorNewItems:'all'|'none'` (`L93-L104`).

- **`syncEnabled`** controls whether the scanners and the download tracker use a server at all (`scanners/sonarr/index.ts:L91`, `scanners/radarr/index.ts:L75`, `downloadtracker.ts:L82, L160`). For AniSeerr, users must enable "Enable Scan" (the UI label is **unbelegt**; the field name is `syncEnabled`).
- Servers with the same `hostname:port:baseUrl` are deduplicated for scans and the download tracker (`uniqWith`, `scanners/sonarr/index.ts:L81-L87`; `downloadtracker.ts:L71-L77`). The download data is then copied to the duplicate server ids (`downloadtracker.ts:L119-L139`).
- Any server with `is4k = true` turns on 4K detection for that media type (`baseScanner.ts:L948, L956`; `availabilitySync.ts:L64-L65`).

---

## 6. Scanner logic (Sonarr and Radarr → media status)

`MediaStatus`: `UNKNOWN=1, PENDING=2, PROCESSING=3, PARTIALLY_AVAILABLE=4, AVAILABLE=5, BLOCKLISTED=6, DELETED=7` (`server/constants/media.ts:L14-L22`).

### 6.1 Radarr scan (`server/lib/scanners/radarr/index.ts`)
- For each server with `syncEnabled`: **R7** `GET /movie` (all movies, not paginated) (`L73-L111`).
- Per movie (`processRadarrMovie`, `L156-L189`), these fields are read: `tmdbId`, `hasFile`, `monitored`, `id`, `titleSlug`, `title`. `processing = !hasFile && monitored`. Then `processMovie(tmdbId, {is4k, serviceId: server.id, externalServiceId: movie.id, externalServiceSlug: movie.titleSlug, title, processing, hasFile})`.
- `processMovie` (`baseScanner.ts:L116-L297`):
  - **New media:** if `!processing && !hasFile` (unmonitored, no file), nothing is stored (`L248-L250`). Otherwise the status is `AVAILABLE` when `!processing`, `PROCESSING` when `processing`. For a 4K server the 4K status is used, and only if 4K is enabled (`L256-L267`).
  - **Existing media:** if the status is already AVAILABLE, it stays AVAILABLE (`L152`). Otherwise `hasFile && !processing` → AVAILABLE; `processing` → PROCESSING (DELETED stays DELETED); "abandoned" (no file, unmonitored) and previously PROCESSING → UNKNOWN, decided only after the whole run (`L141-L170`). `serviceId`, `externalServiceId` and `externalServiceSlug` are overwritten unless the entry is abandoned (`L208-L236`).
  - Matching is **by `tmdbId` only** (`getExisting`, `L106-L114`). `imdbId` is not passed by the Radarr scanner.
- Orphan cleanup: media that is PROCESSING in Seerr but missing from every scanned server → **R8** `GET /movie?tmdbId=` against all servers. If none has it, the status becomes UNKNOWN and APPROVED requests become DECLINED. This is skipped when any server has `syncEnabled=false` or returned an empty list (`L113-L147, L191-L285`; `baseScanner.ts:L726-L740`).

### 6.2 Sonarr scan (`server/lib/scanners/sonarr/index.ts`)
- **S8** `GET /series` (all series) (`L102`).
- Per series (`processSonarrSeries`, `L181-L287`):
  - Fields read: `tvdbId`, `id`, `titleSlug`, `title`, `seasons[].seasonNumber`, `seasons[].monitored`, `seasons[].statistics.episodeFileCount`, `seasons[].statistics.totalEpisodeCount`. The series-level `monitored` and `statistics` are **not** read in the scan.
  - **The TMDB id is resolved through TVDB:** Seerr looks for an existing media row by `tvdbId`. If there is none, it calls TMDB `getShowByTvdbIdForScan({tvdbId})` (`L194-L204`). If TMDB has no match, an exception is thrown → the tvdbId is recorded as "failed" and the series is not stored (`L278-L286`). **A series with no or an unknown tvdbId cannot be imported.**
  - The **season list comes from TMDB** (or, for anime/TV, from the configured metadata provider such as TVDB, `L208-L216`), **not from Sonarr**. Each TMDB season is matched to the Sonarr season with the same `seasonNumber`. If Sonarr has no such season → `{monitored:false, episodeFileCount:0, totalEpisodeCount: TMDB episode_count}`. **Sonarr seasons that TMDB does not know are ignored** (`L220-L241`). Season 0 is skipped unless `enableSpecialEpisodes` is set (`L221-L223`).
  - Per season: `episodes = statistics.episodeFileCount ?? 0`, `totalEpisodes = statistics.totalEpisodeCount ?? 0`, `processing = season.monitored && episodeFileCount === 0`, and for a 4K server `episodes4k` is set instead (`L243-L254`).
  - `processShow(tmdbId, tvdbId, seasons, {serviceId, externalServiceId: series.id, externalServiceSlug: series.titleSlug, title, is4k})` (`L271-L277`).
- Season status (`baseScanner.ts:L343-L478`):
  - If `totalEpisodes <= 0`, the episode counts are zeroed, so the season cannot be promoted (`L346-L349`).
  - `episodes === totalEpisodes && episodes > 0` → **AVAILABLE**. `episodes > 0` → **PARTIALLY_AVAILABLE**. `processing` → **PROCESSING**. Otherwise UNKNOWN or the previous status. An existing AVAILABLE status is "sticky" (`L415-L431`, new seasons `L454-L476`).
  - So `totalEpisodeCount` from Sonarr is the denominator. **What Sonarr itself counts there** (aired, monitored or all episodes) is **unbelegt** in Seerr. AniSeerr has to report numbers that equal `episodeFileCount` when the season is complete.
- Show status rollup (`rollUpShowStatus`, `L672-L719`): all non-special seasons with `totalEpisodes > 0` AVAILABLE → **AVAILABLE**. At least one season AVAILABLE or partial → **PARTIALLY_AVAILABLE**. Any PROCESSING season → **PROCESSING**. For new media the logic is the same (`L571-L664`).
- When the number of AVAILABLE seasons goes up, `lastSeasonChange` is updated (this drives notifications, `L496-L520`).
- Orphan cleanup as for Radarr, with **S9** `GET /series?tvdbId=` (`L289-L390`).

### 6.3 Schedules (defaults, 6-field node-schedule cron with seconds) (`server/lib/settings/index.ts:L577-L617`, `server/job/schedule.ts`)
| Job | Default cron | Meaning |
|---|---|---|
| `radarr-scan` | `0 0 4 * * *` | daily 04:00 |
| `sonarr-scan` | `0 30 4 * * *` | daily 04:30 |
| `availability-sync` | `0 0 5 * * *` | daily 05:00 |
| `download-sync` | `0 * * * * *` | every minute |
| `download-sync-reset` | `0 0 1 * * *` | daily 01:00 (empties the tracker) |
| `jellyfin-recently-added-scan` / `plex-recently-added-scan` | `0 */5 * * * *` | every 5 min |
| `jellyfin-full-scan` / `plex-full-scan` | `0 0 3 * * *` | daily 03:00 |

The radarr-scan, sonarr-scan, availability-sync and download-sync jobs are scheduled **regardless of** `mediaServerType` (`schedule.ts:L154-L214`, which sit outside the Plex/Jellyfin `if` at `L41-L152`). Jobs only start once at least one user exists (`server/index.ts:L154-L160`). The schedules can be changed by users. **The Sonarr/Radarr scan runs only once a day by default**, so availability appears late unless the user shortens the cron or starts the job manually. (The manual-run route is **unbelegt**: not looked up.)

---

## 7. Download tracker (`server/lib/downloadtracker.ts`)

- Runs every minute (`download-sync`) and polls every server with `syncEnabled`, in parallel (`L62-L65, L67-L143, L145-L222`).
- Per server, in order: **S18/R14** `POST /command {name:'RefreshMonitoredDownloads'}` (awaited; if it fails, the whole server block falls into the catch), then **S19/R15** `GET /queue?includeEpisode=true`. Only `response.data.records` is used (`base.ts:L164-L182`). **There is no `page`/`pageSize` and no further pages** (`page`, `pageSize` and `totalRecords` are typed but never read, `base.ts:L72-L79`). If `records` is missing → `.map` on undefined → caught → error log, and the old data stays.
- Mapping per record (Radarr `L92-L102`, Sonarr `L170-L181`):
  - `externalId = item.movieId` (Radarr) or `item.seriesId` (Sonarr)
  - `estimatedCompletionTime = new Date(item.estimatedCompletionTime)`, `size`, `sizeLeft = item.sizeleft` (note the lowercase **l** in the source field), `status`, `timeLeft = item.timeleft`, `title`, `downloadId`, and for Sonarr `episode = item.episode` (needs `includeEpisode=true`; the UI uses `seasonNumber`, `episodeNumber`, typed as `EpisodeResult`, `sonarr.ts:L17-L31`).
  - These fields are typed but **not read**: `trackedDownloadStatus`, `trackedDownloadState`, `protocol`, `downloadClient`, `indexer`, `id`, `episodeId` (`base.ts:L51-L65`, `sonarr.ts:L112-L116`).
- **Matching to media:** `Media.getDownloadingItem` (an `@AfterLoad` hook) takes the tracker items of the server `serviceId` (or `serviceId4k`) whose `externalId === media.externalServiceId` (or `externalServiceId4k`) (`server/entity/Media.ts:L429-L482`, `downloadtracker.ts:L31-L55`). In other words, **queue `seriesId`/`movieId` must equal the `id` from `/series` or `/movie`** that the scan or the add stored.
- **UI:** progress = `round((size - sizeLeft) / size * 100)` (`src/components/StatusBadge/index.tsx:L56-L58`, `src/components/DownloadBlock/index.tsx:L44-L59`). The badge shows `status` (`DownloadBlock:L74`). An ETA is shown as relative time from `estimatedCompletionTime` (`DownloadBlock:L77-L83`). The title is `title`, or "Season X Episode Y" from `episode` (`DownloadBlock:L30-L37`). TV items that share one `downloadId` are grouped into a single entry, e.g. a season pack (`StatusBadge:L111-L121`). "In progress" = `downloadStatus.length > 0` (`src/components/TvDetails/index.tsx:L592-L594`).

---

## 8. Availability sync (`server/lib/availabilitySync.ts`), and whether Plex/Jellyfin is needed

- **Requires Plex/Jellyfin/Emby:** when `mediaServerType` is anything else, the run logs "An admin is not configured." and **returns immediately** (`L95-L139`). Jellyfin is even contacted first (`getSystemInfo`); if that fails, the run aborts (`L114-L126`).
- The job only checks media that is AVAILABLE or PARTIALLY_AVAILABLE (including at season level) (`L508-L532`). It can only **downgrade** media, never set it available.
- **Movie:** `existsInRadarr` = for each Radarr server with the matching `is4k`: **R9** `GET /movie/{externalServiceId}`. The response must have `tmdbId === media.tmdbId` (otherwise the server is skipped) and `hasFile === true`. When the same host:port is configured as both 4K and non-4K, `movieFile.mediaInfo.resolution` (`"WxH"`, W >= 2000 means 4K) decides (`L693-L768`). The movie counts as "still existing" if **(media server OR Radarr)** has it (`L180-L232`). Otherwise `mediaUpdater` → status **DELETED**, and the service fields are cleared unless an APPROVED request exists (`L234-L240, L534-L600`).
- **Series:** **S10** `GET /series/{externalServiceId}`. `tvdbId` must match when `media.tvdbId` is set. `statistics.episodeFileCount > 0` → the series exists. Per season: `seasons[].statistics.episodeFileCount > 0` → the season exists (`L770-L897`). The decision is again media server OR Sonarr (`L285-L339`); the season maps are merged (`L346-L394`), then `mediaUpdater` / `seasonUpdater`.
  - If series-level `statistics` is missing → TypeError → caught; the error text has no "404", so the series counts as existing (`L809, L813-L816`). That makes the job harmless, but not reliably so.
- **Answer to the question "does Seerr need Jellyfin/Plex to show availability?":**
  - **No, not to *set* it.** The Radarr and Sonarr scanners set AVAILABLE / PARTIALLY_AVAILABLE purely from the *arr data (`hasFile`, `episodeFileCount`/`totalEpisodeCount`) (§6). When media becomes AVAILABLE, the subscriber sets APPROVED/FAILED requests to COMPLETED (TV: per season) and PENDING requests to COMPLETED (`server/subscriber/MediaSubscriber.ts:L21-L141, L160-L214`). That in turn triggers the `MEDIA_AVAILABLE` notification (`MediaRequestSubscriber.ts:L1173-L1183, L46-L180`).
  - **But:** Seerr as a product needs a media server for login and setup. Jobs only start once a user exists (`server/index.ts:L154-L160`; the media server's role in login was not examined in detail and is **unbelegt** here). If AniSeerr reports `hasFile`/`episodeFileCount` correctly, availability sync will keep media available even when the media server does not have it, because the check is an OR (`L180, L213, L287, L315`).
  - A "Play" link in the UI comes from the media server (ratingKey/jellyfinMediaId). That is not set by *arr scans. (Inference from `processMovie`: the Radarr scanner never passes `ratingKey`/`jellyfinMediaId`.)

---

## 9. Media deletion ("Remove from *arr")

`DELETE /api/v1/media/:id/file?is4k=` (Permission MANAGE_REQUESTS) (`server/routes/media.ts:L203-L306`):
- Server choice: the default server for the `is4k` tier, or the server recorded in `media.serviceId[4k]` (`L217-L243`). No server → 409.
- Radarr: `removeMovie(tmdbId)` = **R10** lookup `term=tmdb:` → `id`. If `id` is falsy → no-op. Otherwise **R16** `DELETE /movie/{id}?deleteFiles=true&addImportExclusion=false`; 404 is tolerated (`radarr.ts:L294-L321`).
- Sonarr: tvdbId from TMDB or `media.tvdbId` → `removeSeries(tvdbId)` = **S11** lookup → **S20** `DELETE /series/{id}?deleteFiles=true&addImportExclusion=false` (`sonarr.ts:L432-L459`). Note: the **whole series** is deleted, not single seasons.
- Afterwards: media (and for TV every season) is set to `DELETED`, and `resetServiceData(is4k)` clears serviceId, externalServiceId and slug (`media.ts:L284-L291`; `Media.ts:L291-L309`).
- The plain media delete (`DELETE /api/v1/media/:id`) makes **no** *arr call (grep for `removeMovie`/`removeSeries` finds only `media.ts:L274, L282`).

---

## 10. Series without a TVDB id

- In the TV request modal, if TMDB has no `externalIds.tvdbId`, the `SearchByNameModal` is shown (`src/components/RequestModal/TvRequestModal.tsx:L399-L416`). It calls `GET /api/v1/service/sonarr/lookup/:tmdbId` → **S12** `GET /series/lookup?term=<English TMDB name>`, always against **`settings.sonarr[0]`** (`routes/service.ts:L170-L214`). An empty result → 500.
- UI fields: `tvdbId` (selection key), `remotePoster`, `year`, `title`, `overview` (`SearchByNameModal/index.tsx:L82-L129`).
- The chosen `tvdbId` is stored in the request and on the media (`server/entity/MediaRequest.ts:L185`). `sendToSonarr` uses `tmdb tvdb_id ?? media.tvdbId` (`MediaRequestSubscriber.ts:L659`).
- The Sonarr scan needs TMDB to resolve the tvdbId (§6.2).

---

## 11. Notifications / webhooks (brief)

- Seerr **does not receive webhooks** from Sonarr or Radarr. All state comes from polling (scan, download sync, availability sync). There is no inbound *arr route; `routes/*` only has the notification settings for Seerr's own outgoing webhook agent (`server/routes/settings/notifications.ts:L276-L292`).
- Outgoing notification agents: discord, email, gotify, ntfy, pushbullet, pushover, slack, telegram, webhook and webpush (`server/lib/notifications/agents/`). Types include `MEDIA_AVAILABLE=8` and `MEDIA_FAILED=16` (`server/lib/notifications/index.ts:L7-L19`). FAILED is sent when the *arr add fails (§2).

---

## 12. Minimal response fields AniSeerr must deliver (derived from the above)

| Endpoint | Fields Seerr really needs |
|---|---|
| `GET /system/status` | `version` (string, e.g. `"4.0.0"` for Sonarr), `urlBase` (string or empty) |
| `GET /qualityProfile` | `[{id:number, name:string}]` |
| `GET /rootfolder` | `[{id, path, freeSpace, totalSpace}]` |
| `GET /tag`, `POST /tag` | `[{id, label}]` / `{id, label}` |
| `GET /languageprofile` (Sonarr v3 only) | `[{id, name}]` |
| `GET /series` | `[{id, tvdbId, title, titleSlug, seasons:[{seasonNumber, monitored, statistics:{episodeFileCount, totalEpisodeCount}}]}]` |
| `GET /series/{id}` | `tvdbId`, `seasons[...]` as above, `statistics.episodeFileCount` (series level) |
| `GET /series?tvdbId=` | array containing items with `tvdbId` |
| `GET /series/lookup?term=tvdb:X` | **non-empty** array; `[0]` with `id` (0/absent = not in library), `seasons[{seasonNumber, monitored}]`, `tags[]`, `monitored`, `title`, `titleSlug`. For a title search also `remotePoster`, `year`, `overview` |
| `POST /series`, `PUT /series` | response with a truthy `id` and `titleSlug` |
| `GET /episode?seriesId=` | `[{id, seasonNumber, monitored}]` |
| `PUT /episode/monitor` | any 2xx |
| `GET /movie` | `[{id, tmdbId, title, titleSlug, hasFile, monitored}]` |
| `GET /movie/{id}` | `tmdbId`, `hasFile`, optionally `movieFile.mediaInfo.resolution` |
| `GET /movie?tmdbId=` | array containing items with `tmdbId` |
| `GET /movie/lookup?term=tmdb:X` | **non-empty** array; `[0]` with `id`, `hasFile`, `monitored`, `isAvailable`, `tags[]`, `title` |
| `POST /movie` | truthy `id`, `titleSlug` |
| `PUT /movie` | `monitored: true`, `id`, `titleSlug`, `isAvailable` |
| `POST /command` | any 2xx (`MissingEpisodeSearch`, `MoviesSearch`, `RefreshMonitoredDownloads`) |
| `GET /queue?includeEpisode=true` | `{records:[{movieId \| seriesId, size, sizeleft, status, timeleft, estimatedCompletionTime, title, downloadId, episode:{seasonNumber, episodeNumber}}]}`, with **all** records on the first page |
| `DELETE /series/{id}`, `/movie/{id}` | 2xx or 404 |

---

## Unbelegt / open questions

1. **Queue default page size:** Seerr sends no `pageSize`. How many records real Sonarr/Radarr return on page 1 by default is not in Seerr's code. AniSeerr should simply return all records.
2. **`PUT /series` and `PUT /movie` with no id in the path:** Seerr does this (`sonarr.ts:L222-L225`, `radarr.ts:L156`). Whether real Sonarr/Radarr accept it is irrelevant to Seerr; AniSeerr must accept both forms (with and without `/{id}`).
3. **What `totalEpisodeCount` means in real Sonarr** (all, aired, or monitored episodes) is not provable from Seerr. For anime with absolute numbering or a different season split than TMDB/TVDB, season matching is purely by `seasonNumber` against TMDB seasons. Sonarr seasons that TMDB does not know are ignored (`scanners/sonarr/index.ts:L220-L241`).
4. **The axios merge of default `params` (apikey) with request params**, and the axios error text containing "404": both are axios behaviour, not Seerr code.
5. **Media server and login:** that Seerr cannot be used at all without Plex/Jellyfin/Emby (setup or login) was not verified in detail. Proven only: jobs start once a user exists (`server/index.ts:L154-L160`), and availability sync stops without a media server (`availabilitySync.ts:L134-L139`).
6. **Manual job run route** (to trigger `sonarr-scan` right away) was not looked up.
7. **The TVDB metadata provider for anime** (`getMetadataProvider('anime')`, `scanners/sonarr/index.ts:L208-L216`): when TVDB is configured, the season list comes from TVDB instead of TMDB. Its exact shape was not examined.
8. **The Sonarr v4 `languageProfileId`:** in v4 the value is not fetched, so the setting stays `undefined` and is dropped from the JSON. That holds only if the user never configured it under v3, which is unbelegt.
9. **Radarr `includeEpisode=true`:** the parameter is also sent to Radarr (shared `getQueue`). How Radarr reacts to it is unbelegt (AniSeerr should ignore it).
10. **The exact UI label for `syncEnabled`** ("Enable Scan") was not looked up in i18n.
