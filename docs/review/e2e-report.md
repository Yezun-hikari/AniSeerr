# E2E report: AniSeerr against a real Seerr instance

Date: 2026-11-30. Reviewer: an independent agent that did not write the AniSeerr code. AniSeerr commit `50e85e8` (clean tree plus the new `e2e/` files).

**Result: all 21 steps PASS.** The test ran green three times in a row. I found no bug in AniSeerr on the path Seerr uses. Some cosmetic observations are listed in §5.

Run it with:

```sh
npm run build
npm run test:e2e          # = node e2e/run.mjs; E2E_KEEP=1 keeps containers and temp data
```

## 1. Setup

| Component | How it runs | Version |
|---|---|---|
| Seerr | `docker run --network host seerr/seerr:latest`, `PORT=15055`, config in `e2e/.tmp/<run>/seerr-config` | v3.5.2, commit `18a90b4` (image label) |
| Jellyfin | `docker run -p 127.0.0.1:18096:8096 jellyfin/jellyfin:latest`, only used for Seerr's initial setup and admin login | 12.4.0 |
| AniSeerr | host process `node dist/main.js`, port 15010, temp `DATA_DIR` and root folders under `e2e/.tmp/<run>/media/{movies,tv,anime}` | working tree `50e85e8` |
| Fake Xtream | `e2e/fake-xtream.ts`, which reuses `test/fixtures/xtream/fake-server.ts`. It replaces the catalogue with the test movie and series, tagged with their real TMDB ids, and serves throttled `video/mp4` dummy files (MP4 `ftyp` header plus random bytes) | – |
| Fake AniWorld-Downloader | `e2e/fake-aniworld.ts`, which reuses `test/fixtures/aniworld/fakeServer.ts`. It adds a simulated worker that moves queue rows through queued → running → completed, sets `ffmpeg_progress`, and writes one `.mkv` per episode using the downloader's default naming (`{title} ({year}) [imdbid-…]/Season 01/{title} S01E001.mkv`, plus an `aniworld_episode_url=` comment tag) | – |

Test media:

| Media | TMDB | TVDB | Path through AniSeerr |
|---|---|---|---|
| Movie "Spirited Away" | 129 | – | Xtream VOD, 6 MB |
| Series "Chernobyl" S1 | 87108 | 360893 | Xtream series, 5 episodes × 2 MB |
| Anime "Cyberpunk: Edgerunners" S1 | 105248 | 384541 | Not in Xtream, so it falls through to AniWorld-Downloader. 10 episodes × 0.5 MB. TMDB also lists S2 (10 episodes), which is not requested. |

Secrets: none are stored in files. The script generates the API keys and passwords (AniSeerr `ARR_API_KEY`, admin password, Jellyfin admin password, AniWorld API key) for each run. TMDB: Seerr uses its built-in key. AniSeerr gets `TMDB_API_KEY=eyJproxy-injected` because the sandbox egress proxy overwrites the bearer token.

### Seerr routes used (source: seerr-team/seerr clone at `f9be068`, `server/…`)

| Purpose | Route | Source |
|---|---|---|
| Health / version | `GET /api/v1/status` | `routes/index.ts:50` |
| "Initialized?" | `GET /api/v1/settings/public` | `routes/index.ts:113` |
| First admin via Jellyfin | `POST /api/v1/auth/jellyfin` `{username,password,hostname,port,urlBase,useSsl,email,serverType:2}` | `routes/auth.ts:255` (admin creation `:345-:378`, Jellyfin API key `:423-:440`) |
| API key for later calls | `GET /api/v1/settings/main` → `apiKey`, then header `X-Api-Key` (acts as user 1) | `routes/settings/index.ts:71`, `middleware/auth.ts:13-21` |
| Finish setup | `POST /api/v1/settings/initialize` | `routes/settings/index.ts:869-880` |
| Test / add Sonarr | `POST /api/v1/settings/sonarr/test`, `POST /api/v1/settings/sonarr` | `routes/settings/sonarr.ts:39`, `:15` |
| Test / add Radarr | `POST /api/v1/settings/radarr/test`, `POST /api/v1/settings/radarr` | `routes/settings/radarr.ts:43`, `:15` |
| Request | `POST /api/v1/request` `{mediaType, mediaId, seasons}` | `routes/request.ts:313` |
| Request status | `GET /api/v1/request/:id` | `routes/request.ts:438` |
| Media status and download progress | `GET /api/v1/movie/:id`, `GET /api/v1/tv/:id` → `mediaInfo.status`, `mediaInfo.seasons[]`, `mediaInfo.downloadStatus[]` | `routes/movie.ts:16`, `routes/tv.ts:17`, `entity/Media.ts:245,438` |
| Jobs | `GET /api/v1/settings/jobs`, `POST /api/v1/settings/jobs/:jobId/run` (ids `radarr-scan`, `sonarr-scan`, `download-sync`) | `routes/settings/index.ts:718`, `:732`; ids in `job/schedule.ts:156,171,203` |
| Remove from *arr | `DELETE /api/v1/media/:id/file` → `RadarrAPI.removeMovie` / `SonarrAPI.removeSeries` (lookup, then `DELETE …?deleteFiles=true`) | `routes/media.ts:203-306`, `api/servarr/radarr.ts:294`, `api/servarr/sonarr.ts:432` |

**Is a media server needed?** Yes, for the setup. Seerr creates the first (admin) user only through a Plex or Jellyfin/Emby login (`auth.ts:255ff`). `POST /auth/local` needs an existing user (`auth.ts:862-890`). Jobs only start once a user exists (`server/index.ts:155-157`). Without a media server there is no supported way to set Seerr up through its API. Jellyfin is therefore set up through its own REST API: `/Startup/Configuration`, `GET+POST /Startup/User`, `/Startup/RemoteAccess`, `/Startup/Complete`. It holds no media; it only serves the login. The test never triggers `availability-sync` and never uses the Jellyfin scans.

## 2. Steps and results (last run `e2e/.tmp/2026-11-30T15-52-06-756Z`)

| # | Step | Result |
|---|---|---|
| 01 | Preconditions: docker, images, `dist/main.js` | PASS |
| 02 | Start fake Xtream | PASS |
| 03 | Start fake AniWorld-Downloader with its worker | PASS |
| 04 | Start AniSeerr. `system/status` is 200 with the key, 401 without it | PASS |
| 05 | Start Jellyfin and complete its wizard through REST | PASS |
| 06 | Start Seerr. It reports `initialized=false` | PASS |
| 07 | Seerr setup: Jellyfin login creates admin #1, then get the API key, then `initialize` | PASS |
| 08 | Seerr Sonarr **test**: a wrong key gives 500, the right key gives profiles, root folders, tags and `urlBase:"/sonarr"`. Then add the server | PASS |
| 09 | The same for Radarr (`urlBase:"/radarr"`) | PASS |
| 10 | Request the movie. It is APPROVED, and AniSeerr gets `POST /movie` (monitored, tag `1`) | PASS |
| 11 | Request Chernobyl S1. AniSeerr has the series with `seriesType:"standard"` and only S1 monitored | PASS |
| 12 | Request Edgerunners S1. AniSeerr has the series with `seriesType:"anime"` (Seerr sent it for TMDB keyword 210024), the anime root folder, and only S1 monitored | PASS |
| 13 | After `download-sync`, Seerr shows `downloadStatus` for the movie, the Xtream episodes and the AniWorld episodes | PASS |
| 14 | AniSeerr finishes all downloads and imports: movie `hasFile`, 5/5 and 10/10 episode files on disk | PASS |
| 15 | `radarr-scan` sets the movie AVAILABLE (5). Request COMPLETED (5). `externalServiceId` = AniSeerr id | PASS |
| 16 | `sonarr-scan`: Chernobyl S1 and the show are AVAILABLE (5). Edgerunners S1 is AVAILABLE (5), S2 UNKNOWN, and the show PARTIALLY_AVAILABLE (4). Both requests COMPLETED | PASS |
| 17 | `DELETE /media/:id/file` (movie) removes the movie from AniSeerr, deletes the file and the folder, and Seerr shows DELETED (7) | PASS |
| 18 | The same for Chernobyl: series gone, 5 files and the folder deleted | PASS |
| 19 | The same for Edgerunners (AniWorld-sourced): series gone, 10 files and the folder deleted | PASS |
| 20 | Running radarr-scan, sonarr-scan and download-sync again resurrects nothing. All 3 media stay DELETED and both AniSeerr queues are empty | PASS |
| 21 | Requesting the deleted movie again: AniSeerr adds it as new (id 2), downloads and imports it, and Seerr shows AVAILABLE with `externalServiceId=2` | PASS |

Total runtime is about 3.5 min, mostly the throttled downloads. Earlier runs `…15-44-38…` (16 steps, without the AniWorld case) and `…15-49-04…` (20 steps) were also green.

## 3. Evidence (taken from `evidence.jsonl` of the runs)

Seerr Sonarr test response (`POST /api/v1/settings/sonarr/test`):
```json
{"profiles":[{"id":1,"name":"Any",…}],"rootFolders":[{"id":2,"path":"…/media/tv"},{"id":3,"path":"…/media/anime"}],"languageProfiles":null,"tags":[],"urlBase":"/sonarr"}
```
Download progress as Seerr reports it (`GET /api/v1/movie/129` → `mediaInfo.downloadStatus`, right after `download-sync`):
```json
[{"externalId":1,"mediaType":"movie","size":6291456,"sizeLeft":5832704,"status":"downloading","timeLeft":"00:00:43",
  "estimatedCompletionTime":"2026-11-30T15:45:42.000Z","title":"Chihiros Reise ins Zauberland (2001)","downloadId":"xtream:1:44337aa5c4"}]
```
AniWorld episodes (`GET /api/v1/tv/105248` → `mediaInfo.downloadStatus`, first three items):
```json
[{"size":1073741824,"sizeLeft":0,"status":"downloading","title":"Cyberpunk: Edgerunners - S01E01","episode":{"seasonNumber":1,"episodeNumber":1},"downloadId":"aniworld:1:https://aniworld.to/anime/stream/cyberpunk-edgerunners/staffel-1/episode-1"},
 {"size":1073741824,"sizeLeft":644245094,"status":"downloading","title":"Cyberpunk: Edgerunners - S01E02",…},
 {"size":1073741824,"sizeLeft":1073741824,"status":"queued","title":"Cyberpunk: Edgerunners - S01E03",…}]
```
Status after the scans:
```json
{"title":"Seerr GET /movie/129 mediaInfo after radarr-scan","data":{"id":1,"status":5,"serviceId":0,"externalServiceId":1,"externalServiceSlug":"129","requests":[{"id":1,"status":5}]}}
{"title":"Seerr GET /tv/87108 mediaInfo after sonarr-scan (tv)","data":{"status":5,"externalServiceId":1,"seasons":[{"n":1,"status":5}],"requests":[{"id":2,"status":5}],"tmdbSeasons":[{"n":1,"episodeCount":5}]}}
{"title":"Seerr GET /tv/105248 mediaInfo after sonarr-scan (anime)","data":{"status":4,"externalServiceId":2,"seasons":[{"n":1,"status":5},{"n":2,"status":1}],"requests":[{"id":3,"status":5}]}}
```
AniSeerr season statistics that feed Seerr's scanner (Edgerunners):
```json
[{"n":1,"monitored":true,"stats":{"episodeFileCount":10,"episodeCount":10,"totalEpisodeCount":10,"percentOfEpisodes":100}},
 {"n":2,"monitored":false,"stats":{"episodeFileCount":0,"episodeCount":0,"totalEpisodeCount":10}}]
```
After the delete: `{"status":7,"seasons":[{"n":1,"status":7},{"n":2,"status":7}]}`. The AniSeerr log shows `Movie deleted: … (deleteFiles=true)` and `Series deleted: Chernobyl (deleteFiles=true, 5 files)`. The library folders no longer exist.

Calls the fake sources received (credentials masked):
- Xtream: `get_vod_categories, get_series_categories, get_vod_streams, get_series, auth, get_series_info:87, auth`, and streams `/movie/***/***/9129.mp4` and `/series/***/***/8701..8705.mp4`, each as a range probe plus the download.
- AniWorld: `POST /api/search` with the TMDB title variants (`Cyberpunk: Edgerunners`, `Cyberpunk: Mercenários`, `赛博朋克：边缘行者`, …), `GET /api/series|seasons|episodes`, one `POST /api/download` (10 episodes, German Dub, VOE), then polling `GET /api/queue` until completed.

Logs per run are in `e2e/.tmp/<run>/`: `aniseerr.log`, `fake-xtream.log`, `fake-aniworld.log`, `aniseerr-e2e-seerr.log` (Seerr, debug level), `aniseerr-e2e-jellyfin.log`, plus `results.json` and `evidence.jsonl`. The only errors in the Seerr log come from the intended wrong-key test (`[Sonarr] Failed to retrieve system status: 401`, `[Radarr] Failed to retrieve profiles: 401`) and the GitHub release check, which the sandbox blocks.

## 4. Bugs found

None on the tested path. Everything Seerr sent was answered the way Seerr's code expects:
- the test endpoints
- `POST /series` and `POST /movie`, including `seriesType: anime`
- the queue with `includeEpisode` and `RefreshMonitoredDownloads`
- `GET /movie` and `GET /series` for the scanners
- the lookup followed by `DELETE …?deleteFiles=true&addImportExclusion=false`

## 5. Observations (not bugs, for awareness)

1. **Queued Xtream items show a synthetic size of 1 GiB.** Before the first byte arrives, the queue record has `size = sizeleft = 1073741824` (`SYNTHETIC_ITEM_BYTES`, `src/jobs/engine.ts:42,415`). Seerr therefore shows "0 %" bars with a 1 GiB size for episodes still waiting for their turn. Once a download starts, the real `Content-Length` is used. This is intentional (`engine.test.ts:156`). PLAN §4.3 only mentions the synthetic size for AniWorld.
2. **A finished AniWorld episode stays "downloading" until it is imported.** An episode whose file is complete but not yet imported is reported as `status:"downloading"` with `sizeLeft:0` until the next poll (every 15 s). Seerr then shows 100 % / "downloading". This is cosmetic.
3. **Library names use the TMDB language.** Folders and titles are in `de-DE` ("Chihiros Reise ins Zauberland"), because `tmdbLanguage` defaults to German. Jellyfin matching relies on `[tmdbid-…]`/`[tvdbid-…]` in the folder name, so this is fine.
4. **The anime movie went to the movie folder.** Spirited Away is anime per Fribb, but it went to the *movies* root folder, because Seerr's Radarr settings have no separate anime directory and AniSeerr honours the `rootFolderPath` Seerr sends. That is correct behaviour.

## 6. Sandbox workarounds (test harness only, no production changes)

- **Seerr image from Docker Hub.** `ghcr.io/seerr-team/seerr` cannot be pulled here: the blob host `pkg-containers.githubusercontent.com` is denied by the egress proxy. The run uses `seerr/seerr:latest` from Docker Hub instead, which is the same project (label `org.opencontainers.image.source=https://github.com/seerr-team/seerr`, v3.5.2). Override with `E2E_SEERR_IMAGE`.
- **Seerr on the host network.** Seerr runs with `--network host`, `HTTPS_PROXY=<session proxy>`, `NODE_EXTRA_CA_CERTS=/ca.crt` (the CA bundle mounted read-only) and `NO_PROXY=localhost,127.0.0.1`, so it can reach TMDB through the TLS-intercepting proxy and reach AniSeerr and Jellyfin directly. The proxy URL is taken from the runner's own `HTTPS_PROXY`; if it is unset, nothing is added.
- **AniSeerr runs as a host process.** It is started with `NODE_USE_ENV_PROXY=1`, `NODE_EXTRA_CA_CERTS=/root/.ccr/ca-bundle.crt` (only if present) and the placeholder `TMDB_API_KEY=eyJproxy-injected`, because the proxy injects the real TMDB credential. Outside the sandbox, set `E2E_TMDB_API_KEY` to a real v4 token. AniSeerr also downloaded the real Fribb anime list from GitHub raw (8869 rows).
- **Jellyfin on a bridge network.** Jellyfin needs no outbound access, so it runs on the default bridge with a published port on 127.0.0.1.
- **Scans triggered manually.** The Seerr scans are started with the job-run API instead of waiting for the daily cron.
- **No `docker-compose.e2e.yml`.** Seerr has to run on the host network (because of the proxy) and AniSeerr and the fakes are host processes, so compose would only wrap two `docker run` calls. The runner manages and removes both containers itself (`aniseerr-e2e-seerr`, `aniseerr-e2e-jellyfin`), and the cleanup also runs on failure.

## 7. Not tested, and why

- **Real Xtream panel and real AniWorld-Downloader.** None is available here, so fakes are used. The fake AniWorld worker is my simulation of the downloader's queue and file naming based on `docs/research/aniworld-downloader.md`, not the real program. Captcha, partial `errors`, and the custom-path / language-separation layouts are not covered end to end.
- **The AniSeerr Docker image.** The test runs `dist/main.js` on the host. The image build, PUID/PGID and volume permissions are not exercised.
- **Seerr web UI rendering.** The progress bar and badges were checked only through the API data the UI renders (`DownloadBlock` uses `size`, `sizeLeft`, `status`, `estimatedCompletionTime`). No Playwright screenshots were taken.
- **Jellyfin-driven availability.** Neither the Jellyfin library scan nor `availability-sync` was tested: Jellyfin has no media library configured and only serves the login.
- **Other untested features:**
  - 4K servers
  - multiple Sonarr/Radarr instances
  - "Tag Requests" per-user language exceptions (the tag `1-…` is created and attached; that language exceptions are applied is not checked)
  - Seerr override rules
  - notifications
- **Failure paths through Seerr:**
  - `not_found`
  - failed downloads with retries
  - manual mapping in the AniSeerr UI
  - AniSeerr restart in the middle of a download
- **Season-level removal.** Seerr itself always deletes the whole series.
