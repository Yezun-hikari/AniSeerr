# AniWorld-Downloader: HTTP JSON API and download behaviour (from source)

- Repo: https://github.com/phoenixthrush/AniWorld-Downloader
- Commit read: `94c35e262485d0c1412e49c852b48b4859bd8d7a` (short `94c35e2`, 2026-11-29, "Merge pull request #394 ... fix/doodstream-cloudflare")
- Latest tag: `v.5.7.0` (tag name has a dot after the `v`; tag commit `6cebffa`, HEAD is `v.5.7.0-17-g94c35e2`). `pyproject.toml` says `version = "5.7.0"` (`aniworld@94c35e2:pyproject.toml:L3`).
- Everything below comes from reading the source at that commit. Citation format: `aniworld@94c35e2:<path>:L<from>-L<to>`. Paths are relative to the repo root. Things the code does not show are marked **unbelegt**.
- Stack: Flask app, served by `waitress` in production (`app.run` only with `ANIWORLD_DEBUG_MODE=1`) (`src/aniworld/web/app.py:L138-L214`, `L264-L301`). All JSON routes sit in one Flask blueprint with the prefix `/api` (`src/aniworld/web/views/__init__.py:L52-L65`).

---

## 1. Authentication

### 1.1 Modes
There are three cases:

| Case | How it is turned on | What happens on `/api/*` |
|---|---|---|
| **Auth off** (the default) | `ANIWORLD_WEB_AUTH` is not `1` and there is no `--web-auth`/SSO | Every endpoint is open without credentials. A key is optional, but if one is sent it is still validated (an invalid key gives 401). |
| **Local auth** | `ANIWORLD_WEB_AUTH=1` or `--web-auth` | You need a session cookie **or** an API key. Admin endpoints need an admin session or an `admin`-scope key. |
| **SSO / force SSO** | `ANIWORLD_WEB_SSO=1` / `ANIWORLD_WEB_FORCE_SSO=1` | The same as local auth, with OIDC login added. |

- Env overrides: `src/aniworld/web/app.py:L275-L280`.
- The API key gate is **always** registered, whatever the auth setting: `app.py:L148-L151`. It calls `apikeys.authenticate(ADMIN_ENDPOINTS)`.
- The login/admin wrapper is applied only when auth is on: `app.py:L208-L211`, `L121-L135`.
- Without auth, the code treats everyone as admin: `app.py:L163-L164` (template context) and `src/aniworld/web/views/api_keys.py:L91-L92` (`/api/ping` reports `scope: "admin"`, `method: "open"`).

### 1.2 API key transport
- Header `X-API-Key: <key>`, **or** `Authorization: Bearer <key>` (`src/aniworld/web/apikeys.py:L16`, `L44-L51`).
- The key is checked only for paths that start with `/api/` (`apikeys.py:L57-L58`). `/admin/api/users*` (user management) does not accept keys. It only uses the session (`auth.py:L372-L413`, `apikeys.py:L57`).
- Query parameters and cookies cannot carry the key. The code reads only the two headers above (`apikeys.py:L44-L51`).

### 1.3 Keys
- **There is no env var for a static API key.** Keys are generated at runtime and stored in SQLite as a sha256 hash, in table `api_keys`. The plain key is returned exactly once by `POST /api/keys` (`apikeys.py:L1-L7`, `L31-L36`; `views/api_keys.py:L135-L165`; `src/aniworld/web/db.py:L177-L189`, `L885-L931`).
- Format: `awd_` + `secrets.token_urlsafe(32)` (`apikeys.py:L17`, `L31-L32`).
- Scopes are `read`, `write` (the default) and `admin` (`apikeys.py:L19-L22`; `views/api_keys.py:L138`):
  - `read`: only GET/HEAD/OPTIONS, plus `POST /api/search`, which is whitelisted (`apikeys.py:L25`, `L74-L79`).
  - `write`: everything that is not in `ADMIN_ENDPOINTS`, which includes search, download and queue operations (`apikeys.py:L72-L73`).
  - `admin`: also settings, custom-path writes, autosync, library delete (`views/__init__.py:L19-L49`).
- Keys **cannot** list, create or delete keys. That always needs a session: 403 `{"error":"API keys cannot manage API keys"}` (`apikeys.py:L28`, `L68-L69`). When auth is off, the session wrapper is not applied, so `POST /api/keys` without a key is open (inferred from `app.py:L208-L211` together with `apikeys.py:L60-L62`; not tested at runtime).
- Optional expiry `expires_days` is 1..3650 days. Empty or 0 means no expiry (`views/api_keys.py:L76`, `L122-L132`). Expired keys fail verification (`db.py:L908-L915`).
- The UI path to create one is Settings, then "API Keys" (README `README.md:L174-L180`).

### 1.4 Auth error responses
All are JSON `{"error": "<message>"}`:

| Status | Message | Source |
|---|---|---|
| 401 | `Invalid or expired API key` | `apikeys.py:L64-L66` |
| 403 | `API keys cannot manage API keys` | `apikeys.py:L68-L69` |
| 403 | `This endpoint needs a key with full access` (non-admin key on an admin endpoint) | `apikeys.py:L71-L73` |
| 403 | `This key is read only` | `apikeys.py:L74-L79` |
| 401 | `authentication required` (no key and no session, auth on) | `auth.py:L201-L210` |
| 403 | `admin access required` (non-admin session) | `auth.py:L213-L229` |
| 415 | `Content-Type must be application/json` | `app.py:L195-L206` |

- The 415 applies to POST/PUT/DELETE on `/api/` with a non-empty body that is not `application/json`. A bodyless POST, such as `/retry` or `/cancel`, is fine without a Content-Type (`app.py:L202-L203`).
- With auth on and **no admin user yet**, every request that is not public and has no API key is redirected (302) to `/setup` (`app.py:L106-L112`). An admin can be bootstrapped from `ANIWORLD_WEB_ADMIN_USER`/`ANIWORLD_WEB_ADMIN_PASS` (`db.py:L233-L242`).
- CSRF: `api.*` endpoints are exempt (`app.py:L131-L135`).
- Every `/api/` response has `Cache-Control: no-store, no-cache, must-revalidate` (`app.py:L189-L192`).

---

## 2. Endpoint table

All paths are under `/api`. "Admin" means the endpoint is in `ADMIN_ENDPOINTS` (`views/__init__.py:L19-L49`). The "Min key scope" column applies when auth is on.

| Method | Path | Min key scope | Purpose | Source |
|---|---|---|---|---|
| GET | `/api/ping` | read | Identity and version check | `views/api_keys.py:L80`, `L106-L115` |
| POST | `/api/search` | read (whitelisted) | Title search on one site | `views/api_media.py:L78`, `L99-L123` |
| GET | `/api/series?url=` | read | Series details | `api_media.py:L79`, `L171-L206` |
| GET | `/api/seasons?url=` | read | Season list of a series | `api_media.py:L80`, `L232-L291` |
| GET | `/api/episodes?url=&series_url=` | read | Episode list of a season | `api_media.py:L81`, `L314-L337` |
| GET | `/api/providers?url=` | read | Language to hoster map for **one episode** | `api_media.py:L82`, `L547-L568` |
| GET | `/api/random?site=` | read | Random AniWorld title URL | `api_media.py:L83`, `L574-L580` |
| GET | `/api/proxy-image?url=` | read | Image proxy (binary) | `api_media.py:L84`, `L603-L672` |
| GET | `/api/downloaded-folders` | read | Folder names on disk | `api_media.py:L85`, `L675-L676` |
| GET | `/api/genres?site=` / `/api/genre?site=&slug=&page=` | read | Genre browsing | `api_media.py:L86-L87`, `L682-L757` |
| GET | `/api/new-animes`, `/popular-animes`, `/new-series`, `/popular-series`, `/popular-movies`, `/kinox-movies`, `/filmpalast-movies`, `/filmo-movies`, `/burningseries-series`, `/moflix-movies`, `/htv-trending`, `/mangafire-trending` | read | Browse rows, cached for 1 h | `api_media.py:L817-L830`, `L850-L874` |
| POST | `/api/download` | write | Add one queue item (a list of episode URLs) | `views/api_queue.py:L14`, `L38-L69` |
| GET | `/api/queue` | read | The whole queue, or one page of it | `api_queue.py:L15`, `L94-L146` |
| GET | `/api/queue/counts` | read | Counts per status | `api_queue.py:L16`, `L149-L151` |
| DELETE | `/api/queue/completed` | write | Delete every completed, failed and cancelled row | `api_queue.py:L17`, `L183-L185` |
| DELETE | `/api/queue/<id>` | write | Remove a row that is not running | `api_queue.py:L18`, `L158-L159` |
| POST | `/api/queue/<id>/cancel` | write | Graceful cancel | `api_queue.py:L19-L21`, `L162-L163` |
| POST | `/api/queue/<id>/force-cancel` | write | Hard cancel (kills ffmpeg) | `api_queue.py:L22-L26`, `L166-L167` |
| POST | `/api/queue/<id>/move` | write | Reorder queued items | `api_queue.py:L27`, `L170-L172` |
| POST | `/api/queue/<id>/retry` | write | Requeue a failed or cancelled item | `api_queue.py:L28-L30`, `L175-L180` |
| GET | `/api/captcha/<id>/screenshot` | read | JPEG of the captcha browser | `api_queue.py:L31`, `L198-L207` |
| GET | `/api/captcha/<id>/status` | read | `{active, done}` | `api_queue.py:L32`, `L210-L214` |
| POST | `/api/captcha/<id>/click` | write | Send a click `{x,y}` | `api_queue.py:L33-L35`, `L217-L231` |
| GET | `/api/custom-paths` | read (**not** admin) | List download roots | `views/api_settings.py:L29`, `L219-L220` |
| POST / PUT / DELETE | `/api/custom-paths[/<id>]` | admin | Manage download roots | `api_settings.py:L30-L36`, `L223-L...` |
| GET / PUT | `/api/settings` | admin | App settings | `api_settings.py:L15-L16` |
| GET | `/api/settings/public-ip`, `/settings/env`, `/settings/path-preview`; POST `/settings/schedule-preview` | admin | Settings helpers | `api_settings.py:L17-L22` |
| GET / PUT | `/api/custom-css`, `/api/custom-shader` | admin | Theming | `api_settings.py:L23-L26` |
| GET | `/api/discord/status`; POST `/api/webhook/test` | admin | Integrations | `api_settings.py:L27-L28` |
| GET | `/api/library/locations`, `/library/titles`, `/library/title`; POST `/library/delete` (admin) | read / admin | On-disk library (404 when the library is disabled) | `views/api_library.py:L12-L32` |
| GET / POST / DELETE | `/api/autosync/*` | admin | Auto-sync | `views/api_autosync.py:L14-L30` |
| GET / POST / DELETE | `/api/keys[/<id>]` | session only | API key management | `views/api_keys.py:L81-L83` |

The code has **no** dedicated endpoint for health, version (outside `/api/ping`), languages, or a list of sites or hosters. Unknown paths get Flask's default 404, which is HTML rather than JSON (inferred: no custom error handler was found in `app.py`).

---

## 3. Endpoint details

### 3.1 `GET /api/ping`
Code: `views/api_keys.py:L86-L115`.

```json
{ "ok": true, "version": "5.7.0", "auth_enabled": true,
  "method": "api_key", "name": "aniseerr", "scope": "write" }
```

- `method` is one of `api_key`, `open` (auth off), `session` or `none`. `name` is a string or null. `scope` is `read`, `write` or `admin`.
- This is the best way to test a connection. It is not in ADMIN_ENDPOINTS, so any valid key works. When auth is on, `login_required` wraps it, so a call without a key or session gets 401 `authentication required` (`app.py:L125-L129`). When auth is off it returns 200 with `method: "open"`.

### 3.2 `POST /api/search`
Code: `api_media.py:L99-L123`, `src/aniworld/web/sitesearch.py:L38-L151`.

Request:
```json
{ "keyword": "Frieren", "site": "aniworld" }
```

- `keyword` is a string and is required. Missing or empty gives 400 `{"error":"keyword is required"}`.
- `site` is a string with default `"aniworld"`. Valid values are the keys of `SITE_SEARCH`: `moflix, aniworld, sto, megakino, kinox, filmpalast, filmo, burningseries, mangafire, htv, hentaitv, hentaihaven` (`sitesearch.py:L38-L51`).
- An **unknown site returns `{"results": []}` with status 200**, not an error (`sitesearch.py:L118-L120`).

Response 200:
```json
{ "results": [
  { "title": "Frieren: Beyond Journey's End",
    "url": "https://aniworld.to/anime/stream/frieren-beyond-journeys-end",
    "poster_url": "/api/proxy-image?url=https%3A%2F%2F..." } ] }
```

- `poster_url` is a **relative** URL pointing at the downloader's own image proxy (`src/aniworld/web/media.py:L119-L124`).
- For aniworld and sto, only series-level links are kept. Season and episode links are dropped (`sitesearch.py:L53-L64`, `L144-L151`).
- The aniworld search posts `keyword` to AniWorld's own search endpoint and returns its JSON list (`src/aniworld/search.py:L66-L72`, `L629-L654`).
- The search matches **titles only**. There is no ID-based search (TMDB/TVDB/IMDb/AniList/MAL) anywhere in the search code. Results carry only `title`, `url` and `poster_url`.
- Errors: 502 `{"error":"Search on <site> failed. Please try again."}`, or the Moflix error text (`api_media.py:L118-L122`).
- The `ANIWORLD_ENABLE_<SITE>` flags are **not** enforced on the API. They only feed the UI (`settings_store.py:L157-L169`; grep shows `site_enabled` is used only in `settings_store.py` and `views/pages.py:L70`).

### 3.3 `GET /api/series?url=<series url>`
Code: `api_media.py:L171-L206`.

```json
{ "title": "...", "poster_url": "/api/proxy-image?url=...", "description": "...",
  "genres": ["..."], "release_year": "2023" }
```

- 400 `{"error":"url is required"}`. 500 `{"error":"<exception text>"}` (for example `Unsupported URL: ...` from `providers.py:L213-L224`).
- **The response has no IMDb ID**, even though the models scrape one. See section 6.

### 3.4 `GET /api/seasons?url=<series url>`
Code: `api_media.py:L232-L311`.

```json
{ "seasons": [
  { "url": "https://aniworld.to/anime/stream/<slug>/filme", "season_number": 0, "episode_count": 2,
    "are_movies": true, "chapter_type": "", "is_volume": false },
  { "url": "https://aniworld.to/anime/stream/<slug>/staffel-1", "season_number": 1, "episode_count": 28,
    "are_movies": false, "chapter_type": "", "is_volume": false } ] }
```

- On AniWorld the movie collection `/filme` has `season_number` 0 and `are_movies` true (`src/aniworld/models/aniworld_to/season.py:L146-L171`).
- `episode_count` is null for BurningSeries (`api_media.py:L260-L263`).
- Single-page movie sites (MegaKino, FilmPalast, Filmo) return one pseudo-season: `{url, season_number:1, episode_count:1, are_movies:true}`. A MegaKino serial is the exception (`api_media.py:L53`, `L241-L242`, `L294-L311`).
- 500 on errors. HanimeTV falls back to `{"seasons": []}`.

### 3.5 `GET /api/episodes?url=<season url>[&series_url=<series url>]`
Code: `api_media.py:L314-L461`.

```json
{ "episodes": [
  { "url": "https://aniworld.to/anime/stream/<slug>/staffel-1/episode-1", "episode_number": 1,
    "title_de": "...", "title_en": "...", "downloaded": false,
    "available_languages": ["German Dub", "German Sub", "English Sub"], "page_count": 0 } ] }
```

- Without `series_url`, the series URL is derived by stripping `/staffel-N` or `/filme` (`api_media.py:L380-L384`).
- For single-page movie sites, `url` must be the movie page. The result is one entry whose `url` is that page (`api_media.py:L340-L372`).
- `available_languages` is computed per episode from the site's language flags (`api_media.py:L401-L448`). For MangaFire the entries are pages, with extra fields `chapter_url` and `page_number` (`L499-L544`).

### 3.6 `GET /api/providers?url=<episode url>`
Code: `api_media.py:L547-L568`, `media.py:L157-L185`.

```json
{ "providers": { "German Dub": ["VOE", "Vidoza"], "German Sub": ["VOE", "Filemoon"] } }
```

- Only hosters that have a working extractor are listed (`media.py:L15-L36`).
- `English Sub` is dropped when the "disable English Sub" setting is on.
- MangaFire returns `{"providers": {}}`.

### 3.7 `POST /api/download`
Code: `views/api_queue.py:L38-L81`, `db.py:L421-L463`.

Request:
```json
{ "title": "Frieren", "series_url": "https://aniworld.to/anime/stream/frieren-beyond-journeys-end",
  "episodes": ["https://aniworld.to/anime/stream/frieren-beyond-journeys-end/staffel-1/episode-1",
               "https://aniworld.to/anime/stream/frieren-beyond-journeys-end/staffel-1/episode-2"],
  "language": "German Sub", "provider": "VOE", "custom_path_id": 2 }
```

| Field | Type | Default | Notes |
|---|---|---|---|
| `episodes` | array, required and non-empty | none | Each entry is an episode URL string, or an object `{url, selected_pages?, series_url?, mangafire_format?}` (`worker.py:L96-L108`). Missing or empty gives 400 `{"error":"episodes list is required"}`. |
| `language` | string | `"German Dub"` | One of `German Dub`, `English Sub`, `German Sub`, `English Dub`. It is **not validated** here, so a wrong value only fails later per episode. 403 `English Sub downloads are disabled` when the setting blocks it (`api_queue.py:L44-L52`). |
| `provider` | string | `"VOE"` | The preferred hoster, from `SUPPORTED_PROVIDERS`. `MangaFire`, `HentaiTV` and `HentaiHaven` are used as pseudo-providers for those sites (`api_queue.py:L54-L55`, `media.py:L85`). Not validated. |
| `title` | string | `"Unknown"` | Display only. |
| `series_url` | string | `""` | Stored. Autosync and duplicate checks use it (`db.py:L578-L603`). |
| `custom_path_id` | int or null | null | Id from `/api/custom-paths`. An id that does not exist falls back to the default path (`paths.py:L41-L53`). |
| `mangafire_format` | string | setting | MangaFire only. |

- Response 200: `{"queue_id": 17}`. There is **no** duplicate check on manual adds.
- One call creates **one queue item** that holds N episodes (`total_episodes = len(episodes)`).

### 3.8 `GET /api/queue`
Code: `api_queue.py:L84-L146`, `db.py:L466-L575`.

- **Without query params** it returns every row, including `episodes`:
  ```json
  { "items": [ <row>, ... ], "ffmpeg_progress": { "percent": 42.3, "time": "00:10:12.34", "speed": "3.1x", "bandwidth": "4.2 MB/s", "active": true } }
  ```
- **With any of** `limit, offset, status, q, sort` it returns one page. Paged rows **omit `episodes`** (`db.py:L503-L512`).
  ```json
  { "items": [...], "total": 120, "limit": 25, "offset": 0,
    "counts": {"queued":1,"running":1,"completed":100,"failed":3,"cancelled":15,"active":2,"finished":118,"all":120},
    "ffmpeg_progress": {...} }
  ```
- `status` takes `queued|running|completed|failed|cancelled|active|finished`. `sort` takes `smart|newest|oldest|title`. `limit` defaults to 25 and is capped at 200 (`QUEUE_PAGE_MAX`). `offset` defaults to 0. `q` is a substring match on `title`.
- 400 errors: `unknown status filter: x`, `unknown sort: x`, `limit and offset must be whole numbers`, `limit must be positive and offset cannot be negative`.

Row shape: the `download_queue` columns (`db.py:L135-L160`) plus a computed `duration_seconds` (`db.py:L457-L463`):

| Field | Type | Meaning |
|---|---|---|
| `id` | int | Queue id |
| `title`, `series_url` | string | As submitted |
| `episodes` | **string** (JSON-encoded array) | Only in the unpaged list. It is stored as a JSON text column and **not decoded** before it goes out (`db.py:L96-L98`, `L432-L447`). |
| `total_episodes` | int | `len(episodes)` |
| `language`, `provider` | string | As submitted |
| `username` | string or null | Session user. Null for API keys or when auth is off (`auth.py:L164-L169`). |
| `status` | enum | See section 4 |
| `position` | int | Queue order |
| `current_episode` | int | 0-based index of the episode in progress. After it finishes it equals the number done (`worker.py:L169`, `L192-L210`). |
| `current_url` | string or null | Episode URL being downloaded. `""` when done. |
| `errors` | **string** (JSON-encoded array of `{url, error, captcha_url?}`) | Per-episode failures (`worker.py:L185-L190`, `db.py:L649-L654`) |
| `custom_path_id` | int or null | |
| `source` | string | `manual` (API/UI), `discord`, or the autosync value (**unbelegt**: autosync's exact value was not checked) |
| `captcha_url` | string or null | Set while a Playwright captcha is active |
| `discord_user_id` | string or null | |
| `cancel_requested`, `force_cancelled` | int 0/1 | |
| `created_at`, `started_at`, `completed_at` | string `YYYY-MM-DD HH:MM:SS` (SQLite `datetime('now')`, UTC) or null | |
| `duration_seconds` | int or null | |

- **Per-item progress is coarse**: you get `current_episode/total_episodes`. Byte-level progress (`percent`, `time`, `speed`, `bandwidth`) exists only as **one global** `ffmpeg_progress` object for whatever is downloading right now. It is not per item and has no byte counts or ETA (`models/common/common.py:L488-L509`, `L703-L711`, `L1194-L1202`). For manual HLS, `time` is `"i/N segments"`.

### 3.9 Queue mutations
All of these return `{"ok": true}`, or `{"error": msg}` with status 400 (`api_queue.py:L154-L155`).

- `POST /queue/<id>/cancel`
  - A queued item becomes `cancelled` immediately.
  - A running item only gets `cancel_requested=1`. It stops after the current episode, and then its status is `cancelled`, or `completed` when the last episode was already done and there were no errors (`db.py:L657-L696`, `worker.py:L192-L208`).
  - Errors: `Item not found`, `Only queued or running items can be cancelled`.
- `POST /queue/<id>/force-cancel`: status becomes `cancelled` immediately and the ffmpeg loop is killed (`db.py:L686-L693`).
- `POST /queue/<id>/retry`
  - Only for `failed` or `cancelled` items.
  - Resets `status=queued`, `errors='[]'`, `current_episode=0`, the timestamps and the flags. The **whole item** is requeued, every episode in it (`db.py:L723-L735`).
  - Already-present files are skipped at download time, so a retry only re-downloads what is missing (`models/common/common.py:L1331-L1381`).
  - 400 `{"error":"Item not found or not retryable"}`.
- `DELETE /queue/<id>`: refused while running (`Cancel the item before removing it`) (`db.py:L738-L746`).
- `POST /queue/<id>/move`: body `{"direction":"up"|"down"}`. Only for queued items (`db.py:L749-L782`).
- `DELETE /queue/completed`: deletes every row in completed, failed or cancelled (`db.py:L785-L789`).

### 3.10 `GET /api/custom-paths`
Code: `api_settings.py:L219-L220`, `db.py:L126-L132`.

```json
{ "paths": [ { "id": 2, "name": "Anime", "path": "/media/anime", "default_sites": "aniworld", "created_at": "..." } ] }
```

---

## 4. Status values (state machine)

`queued`, `running`, `completed`, `failed`, `cancelled`. These are the only values and they are enforced by a CHECK constraint (`db.py:L20`, `L144-L145`). The status filter also accepts two groups: `active` = queued + running, and `finished` = the other three (`db.py:L498-L502`).

| From | To | When |
|---|---|---|
| queued | running | The worker claims the item (`worker.py:L36-L48`) |
| running | completed | The loop finished and **not every** episode failed. **Partial failure still counts as `completed`.** Check `errors` (`worker.py:L210-L212`). |
| running | failed | Every episode failed, or the worker crashed (`worker.py:L63-L69`, `L211`) |
| running or queued | cancelled | Cancel or force-cancel |
| failed or cancelled | queued | Retry |
| running | queued | On restart: `reset_stale_running` (`db.py:L792-L800`, called from `worker.ensure_started`, `worker.py:L25-L33`) |

---

## 5. Download model, concurrency, persistence, files

- **Persistence**: SQLite at `<ANIWORLD_CONFIG_DIR>/aniworld.db` (`db.py:L18`), with WAL and retry on lock (`db.py:L29-L72`). The config dir defaults to `~/.aniworld`, which is `/home/aniworld/.aniworld` in Docker. `ANIWORLD_INSTALL_FOLDER` overrides it (`src/aniworld/env.py:L32-L53`, `config.py:L58-L61`). The queue survives restarts.
- **Concurrency**: one global worker thread processes **one queue item at a time**, with episodes in sequence (`worker.py:L1-L5`, `L36-L48`). It polls every 3 s when the queue is idle (`worker.py:L22`). `ANIWORLD_HLS_CONCURRENCY` is about segment fetching inside one download (docker-compose comment; usage **unbelegt**: not traced).
- **Granularity**: a queue item is whatever list of episode URLs the client submits. That can be one episode, a season, a whole series, or one movie.
- **Hoster fallback**: the requested `provider` is tried first, then `ANIWORLD_PROVIDER_FALLBACK_ORDER`, then the remaining available hosters. Each gets up to 3 tries (one try for `SINGLE_ATTEMPT_PROVIDERS`) (`config.py:L199-L270`; `models/common/common.py:L1304-L1330`).
- **Stall detection**: ffmpeg is killed after `STALL_TIMEOUT` with no progress (`common.py:L575`, `L713-L723`).
- **Skip and merge**:
  - Before downloading, the existing target file is probed with ffprobe.
  - If the wanted audio language (and the subtitle video track, for sub variants) is already present, the episode is skipped.
  - If the file exists with a different language, the new audio is **muxed into the same MKV**, giving multi-audio files (`common.py:L258-L285`, `L1331-L1381`, `L1464-L1478`).
  - Language codes: `deu` and `eng` (`config.py:L376-L384`).
- **Download root**:
  - The default is `ANIWORLD_DOWNLOAD_PATH`. When unset it is `~/Downloads`. A relative path is taken relative to `$HOME`. In Docker it is `/app/Downloads` (`web/paths.py:L36-L38`; `models/common/paths.py:L5-L11`; `Dockerfile` ENV).
  - `custom_path_id` selects another root.
  - `ANIWORLD_LANG_SEPARATION=1` adds a subfolder `german-dub|german-sub|english-dub|english-sub` (`web/paths.py:L9-L25`, `L80-L87`).
- **Naming**:
  - `ANIWORLD_NAMING_TEMPLATE` defaults to `{title} ({year}) [imdbid-{imdbid}]/Season {season}/{title} S{season}E{episode}.mkv` (`config.py:L77-L80`).
  - Placeholders are `{title} {year} {imdbid} {season} {episode} {language} {resolution}`, and `%key%` is accepted as an alternative (`models/common/naming.py:L17-L43`).
  - Season is zero-padded to 2 digits. Episode is padded to 3 by default; 2-digit files are also recognised (`naming.py:L24-L25`, `L62-L101`).
  - AniWorld movies (`/filme/film-N`) live in season `00` (`season_number` 0).
  - For non-series titles, `template_path` drops the season folder and turns the filename into `{title} ({year})`. `ANIWORLD_MOVIE_FOLDER=0` drops the folder entirely (`naming.py:L104-L129`).
  - An empty IMDb ID removes `[imdbid-]` (`naming.py:L119`).
  - `ANIWORLD_SEASON_EPISODE_NUMBERS` switches between the absolute and the per-season episode number (`naming.py:L64-L65`).
  - The exact path for each site model (s.to, MegaKino and so on) is **unbelegt in detail**. Only the AniWorld path was traced (`models/aniworld_to/episode.py:L200-L218`).
- **Movies**: supported. There are movie sites (`megakino`, `filmpalast`, `filmo`, `kinox`, `moflix`), and AniWorld/s.to have `/filme` collections. The UI's Discord helper uses `MOVIE_SITES = ("megakino","filmpalast","filmo","kinox","moflix")` and `SERIES_SITES = ("sto","burningseries","aniworld","kinox","moflix")` (`sitesearch.py:L71-L78`).
- **Completion notification**: once the queue runs dry and at least one item completed, one outbound webhook is sent to `ANIWORLD_WEBHOOK_URL`. The method comes from `ANIWORLD_WEBHOOK_METHOD`, the headers and body from `ANIWORLD_WEBHOOK_HEADERS`/`ANIWORLD_WEBHOOK_BODY`, and the body is static with no per-item data (`web/webhook.py:L36-L49`, `L121-L189`; `worker.py:L74-L93`). There is no per-item callback, so AniSeerr has to poll `/api/queue`.

---

## 6. Sites, URLs, IDs

### 6.1 Site keys
`SITE_LABELS` (`media.py:L42-L58`) maps each key to a label:

| Key (`site` in search) | Label | Hosts or URL patterns (`config.py`) | Off by default |
|---|---|---|---|
| `aniworld` | AniWorld | `aniworld.to/anime/stream/<slug>[/staffel-N[/episode-M] \| /filme[/film-N]]` (L394-L414) | |
| `sto` | SerienStream | `serienstream.to`, `serienstream.cx`, IP `186.2.175.5`, legacy `s.to` (rewritten); `/serie/<slug>[/staffel-N[/episode-M]]` (L458-L498) | |
| `burningseries` | BurningSeries | `bs.to`, `burning-series.io/.net`, `burningseries.ac/.cx`, `bs.cine.to` (L529-L546) | yes |
| `megakino` | MegaKino | `megakino*.<tld>/(action\|films\|serials)/...` (L501-L504) | |
| `moflix` | Moflix | `moflix-stream.xyz/titles/<id>[/slug][/season/N[/episodes/M]]` (L571-L577) | |
| `kinox` | Kinox | `kinox*.<tld>/Stream/<name>.html[?s=&e=]` (L524-L527) | yes |
| `filmpalast` | FilmPalast | `filmpalast.<tld>/stream/<slug>` (L516-L521) | |
| `filmo` | Filmo | `FILMO_EPISODE_PATTERN` (`models/filmo_to/episode.py`, not expanded) | |
| `htv` | Hanime | `hanime.tv/videos/hentai/<slug>` (L423-L428) | yes |
| `hentaitv` | HentaiTV | `hentai.tv/hentai/<slug>` (L430-L433) | yes |
| `hentaihaven` | HentaiHaven | `hentaihaven.xxx/watch/<slug>[/episode-N]` (L442-L452) | yes |
| `mangafire` | MangaFire | `mangafire.to/title/<id-slug>[/chapter/N \| /volume/N]` (L506-L514) | |

- "Off by default" comes from `SITES_OFF_BY_DEFAULT` (`media.py:L79-L81`), which feeds the `ANIWORLD_ENABLE_<KEY>` env flags (`settings_store.py:L157-L164`). These flags only affect the UI; see section 3.2.
- URL routing to a site model: `providers.py:L74-L224` (`resolve_provider`, which raises `ValueError("Unsupported URL")`).
- A title, season or episode is identified **only by its site URL** (the slug path). There is no other ID in the API.

### 6.2 External IDs
- AniWorld series pages carry `data-imdb="tt..."`, which is scraped to `series.imdb` (`models/aniworld_to/series.py:L178-L181`, `L651-L660`).
- serienstream series pages carry an `imdb.com/title/tt...` link, which is scraped to `series.imdb` (`models/s_to/series.py:L149-L152`, `L527-L538`).
- AniWorld also has `mal_id`, but it is looked up through AniSkip/Jikan by title rather than scraped (`series.py:L184-L187`, `L211-L214`).
- These IDs are used **only for file naming** (`{imdbid}`). **No API endpoint returns them, and none accepts them as input.** There are no TMDB or TVDB references in the web code (grep `imdb|tmdb|tvdb` in `src/aniworld/web` only hits naming/preview helpers: `settings_store.py:L254`, `media.py:L212-L244`).
- Consequence for AniSeerr: to match a Seerr request (TMDB/TVDB ID) to a site, AniSeerr must search by title. It could then check the IMDb ID itself, by fetching the site page or by reading the `[imdbid-tt…]` folder name after the download. Neither is offered by the API.

### 6.3 Languages
- Labels: `German Dub`, `English Sub`, `German Sub`, `English Dub`. Internal keys are 1 to 4 (`config.py:L362-L387`).
- serienstream accepts only `German Dub`/`German`/`Deutsch` and `English Dub`/`English`/`Englisch` (`models/s_to/episode.py:L458-L470`).
- MegaKino and Filmo are pinned to `German Dub` (`api_media.py:L64-L74`). Moflix is effectively `German Dub` (`L62`). HentaiTV and HentaiHaven are `English Sub` (`media.py:L85`). MangaFire shows `English Dub` as a placeholder (`api_media.py:L541`).
- The authoritative per-episode list is `available_languages` from `/api/episodes`.

### 6.4 Hosters
- `SUPPORTED_PROVIDERS = VOE, MegaKino, Vidmoly, Vidoza, Doodstream, Filemoon, Gupload, MoflixClick, Vidara` (`config.py:L186-L196`).
- Only those with an implemented extractor appear in `/api/providers` (`media.py:L15-L36`).
- Defaults: `ANIWORLD_PROVIDER` = `VOE`, `ANIWORLD_PROVIDER_FALLBACK_ORDER` (docker-compose comments). The API default is `"VOE"` (`api_queue.py:L45`).

---

## 7. Docker

From `Dockerfile` and `docker-compose.yaml` at `94c35e2`:

- Image: `ghcr.io/phoenixthrush/aniworld-downloader:latest`. Container name in the compose file: `aniworld-downloader`.
- Port: `8080` (`EXPOSE 8080`). CMD: `aniworld --web-ui --web-expose --no-browser --web-port 8080`. `--web-expose` binds to `0.0.0.0` (`src/aniworld/entry.py:L88`).
- Runs as user `aniworld` under `tini` + `xvfb-run` (for headless Chromium captcha solving through patchright).
- Volumes: `./Downloads:/app/Downloads` and `aniworld-data:/home/aniworld/.aniworld` (`.env`, `aniworld.db`, themes, `.flask_secret`).
- Image ENV: `ANIWORLD_DOWNLOAD_PATH=/app/Downloads`, `ANIWORLD_MENU_DOWNLOAD_ONLY=1`, `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`.
- Relevant optional env vars (compose comments):
  - `ANIWORLD_WEB_AUTH`, `ANIWORLD_WEB_ADMIN_USER`, `ANIWORLD_WEB_ADMIN_PASS`, `ANIWORLD_WEB_SSO*`, `ANIWORLD_OIDC_*`
  - `ANIWORLD_LANGUAGE`, `ANIWORLD_PROVIDER`, `ANIWORLD_PROVIDER_FALLBACK_ORDER`
  - `ANIWORLD_NAMING_TEMPLATE`, `ANIWORLD_LANG_SEPARATION`, `ANIWORLD_MOVIE_FOLDER`, `ANIWORLD_SEASON_EPISODE_NUMBERS`
  - `ANIWORLD_ENABLE_<SITE>`, `ANIWORLD_DISABLE_ENGLISH_SUB`
  - `ANIWORLD_WEBHOOK_*`, `ANIWORLD_ENABLE_AUTOSYNC*`
  - `ANIWORLD_WEB_BASE_URL`, `ANIWORLD_WEB_TRUSTED_PROXY`
- **There is no API key env var.**

---

## 8. Outbound traffic and uploads (check for seeding)

- No torrent, P2P or seeding code. Grep for `torrent|seed|seeding|bittorrent|telemetry|analytics` finds only the Syncplay room-name seed in `arguments.py:L372`.
- Outbound requests, from code read:
  - Scraping the configured sites and hosters (HTTP GET, plus form POSTs for searches and extractors: `search.py:L44`, `L68`, `L1448`; `extractors/provider/vidara.py:L20`; `hanime_tv.py:L382`; `filmo_to/episode.py:L246`).
  - The image proxy (`api_media.py:L603-L672`).
  - A PyPI version check (`config.py:L27-L42`).
  - The user-configured webhook and the optional Discord bot.
  - Settings `public-ip` (target host **unbelegt**: not checked).
  - Jikan/AniSkip lookups (`aniskip/`).
- No upload of downloaded media was found. The search was grep-based, not a full audit.

---

## 9. Comparison with the old AniSeerr client (`/home/user/AniSeerr/src/aniworld.js`, AniSeerr `94832bf`)

| Old assumption | Real behaviour (`94c35e2`) | Verdict |
|---|---|---|
| `X-API-Key` header (`aniworld.js:L14-L15`) | Correct. `Authorization: Bearer` also works. | OK |
| `POST /api/search {keyword, site}` reads `data.results` (`L30-L33`) | Correct. An unknown site gives 200 with `[]`. Site errors give 502. | OK |
| `GET /api/seasons?url=` reads `data.seasons` | Correct. Includes `season_number` 0 for AniWorld/s.to `filme`. | OK. The old filter skips season 0 when specific seasons are requested (`webhook.js:L94-L100`). |
| `GET /api/episodes?url=&series_url=` maps to `ep.url` | Correct. It discards `available_languages`, which could validate the language per episode. | OK, but loses information |
| `POST /api/download` with the response ignored (`L44-L46`) | Returns `{"queue_id": n}`. The old client never stores it, so it cannot track status, retry or cancel. | **Gap** |
| `GET /api/custom-paths` | Returns `{"paths":[{id,name,path,default_sites,created_at}]}`. Works with a `read` key. | OK |
| Takes the first search hit as the match (`webhook.js:L119-L126`) | The search is a fuzzy title search with no ID. The first hit can be a different title. | **Risk**: needs title/year/IMDb verification |
| Static `SITE_LANGUAGES` table (`constants.js:L6-L15`) | The authoritative per-episode data is `available_languages` / `/api/providers`. serienstream really accepts only German/English Dub. | Partly stale. Prefer the live data. |
| `PROVIDERS` list (`constants.js:L19`) | Matches `SUPPORTED_PROVIDERS`. | OK |
| No status polling | `GET /api/queue` (paged) plus `/queue/counts`. Partial failures are hidden inside `completed` and show up in `errors` (a JSON string). | **Gap** |
| Error body discarded (`aniworld.js:L24`) | The server returns `{"error": "..."}`. Worth surfacing. | Improvement |
| No connection test | `GET /api/ping` returns version and scope. | Improvement |
| The key must be "write" | Download needs `write`. `read` cannot POST `/api/download`. | Document for users |

---

## 10. Unbelegt / open questions

1. With auth **off**, `POST /api/keys` appears to be reachable without login. This is inferred from the wrapper logic and was not tested. It does not matter to AniSeerr, but it is a security note.
2. The exact `source` value that autosync uses for queue rows was not traced.
3. The on-disk path for non-AniWorld site models (s.to, MegaKino, Moflix and others) was not traced line by line. Only the AniWorld episode path and the generic `template_path` were.
4. Whether `ffmpeg_progress` can be tied to a queue item other than "the `running` one" is open. In practice only one item runs at a time, so attributing it to the `running` row is safe by construction (`worker.py:L36-L48`), but the field itself carries no id.
5. The behaviour of `/api/*` 404 and 405 responses was not checked. They are probably Flask HTML, not JSON.
6. Rate limits on the API: none were found. The login throttle covers only `/login`.
7. Whether timestamps are UTC: SQLite `datetime('now')` is UTC by definition. No timezone suffix is sent.
8. `ANIWORLD_HLS_CONCURRENCY` and the exact `STALL_TIMEOUT` value were not traced.
9. The site-reported IMDb ID can be missing or wrong on some pages. How reliable it is was not checked.
