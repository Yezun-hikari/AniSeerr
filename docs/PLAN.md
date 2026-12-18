# AniSeerr – Neuaufbau: Plan

Stand: 2026-11-30 · Grundlage: `docs/research/*.md` (Seerr `f9be068`, Sonarr `main@bc54afb` v4.0.20, Radarr `develop@d52a7c9` v7.1.1, AniWorld-Downloader `94c35e2` v5.7.0, Xtream-Quellen go.xtream-codes/py-xtream-codes/Dispatcharr, Fribb/anime-lists).

Verweise wie **[seerr §3.1]** zeigen auf Abschnitte der Research-Dokumente.

---

## 1. Ziel in einem Satz

AniSeerr ist ein einzelner Dienst, der sich gegenüber Seerr als **Sonarr v4** (unter `/sonarr`) und **Radarr** (unter `/radarr`) ausgibt, Requests als Zustandsmaschine verfolgt und Dateien aus **Xtream** (zuerst) oder dem **AniWorld-Downloader** (danach) besorgt und in die Jellyfin-Bibliothek legt.

## 2. Architektur

```
                 ┌──────────────────────────── AniSeerr (ein Container, ein Port 5010) ───────────────────────────┐
 Seerr ──apikey──▶ /sonarr/api/v3/*  ┐                                                                          │
                 │ /radarr/api/v3/*  ┴▶ arr-api (Fake-Sonarr/Radarr)                                             │
                 │                        │ liest/schreibt                                                       │
 Browser ─login─▶│ /ui, /api/ui/*  ──▶ web-ui + ui-api                                                           │
                 │                        ▼                                                                      │
                 │                  library (Serien/Staffeln/Episoden/Filme/Dateien)  ◀── metadata (TMDB, Cache) │
                 │                        │                                            ◀── anime-ids (Fribb)     │
                 │                        ▼                                                                      │
                 │                  jobs (Zustandsmaschine + Scheduler)                                          │
                 │                    │            │                                                             │
                 │                    ▼            ▼                                                             │
                 │             source:xtream   source:aniworld ──HTTP──▶ AniWorld-Downloader (eigener Container) │
                 │               │ (eigener Downloader)              │ schreibt nach /downloads/aniworld         │
                 │               ▼                                   ▼                                           │
                 │             importer: verschiebt/benennt nach Root-Folder (= Jellyfin-Bibliothek)             │
                 └──────────────────────────────────────── SQLite (/data/aniseerr.db) ─────────────────────────────┘
```

**Stack** (Begründung: läuft nativ auf arm64 ohne Kompilieren, Typen gegen Fehler):
- Node 22 LTS, **TypeScript** (strict), **Fastify** (Routing, case-insensitive aktivierbar), **zod** (Eingabe-Validierung), `node:sqlite` (eingebaut, keine nativen Module → problemloser arm64-Build).
- Web-UI: **Preact + Vite** als kleine SPA, ausgeliefert als statische Dateien; Drag & Drop mit SortableJS.
- Tests: **vitest**; Lint: **eslint + typescript-eslint**; Typecheck: `tsc --noEmit`.
- Docker: Multi-Stage auf `node:22-alpine`, Build für `linux/amd64,linux/arm64`.

### 2.1 Module (= Arbeitspakete für Sub-Agenten in Phase 3)

| Modul | Verzeichnis | Inhalt |
|---|---|---|
| core | `src/core/` | Config (Env + DB-Settings), Logger mit Credential-Maskierung, DB + Migrationen, HTTP-Client (Timeouts, Retry, Maskierung) |
| arr-api | `src/arr/` | Fake-Sonarr und Fake-Radarr: Routen, Resource-Serializer (camelCase, `null` weglassen, `id`=0 weglassen, Datumsformat, TimeSpan), Fehlerformate |
| metadata | `src/metadata/` | TMDB-Client (`/find`, `/tv`, `/tv/{id}/season/{n}`, `/movie`, Alternativtitel, Keywords), Cache in SQLite; Fribb-Anime-Liste laden/aktualisieren |
| library | `src/library/` | Serien/Staffeln/Episoden/Filme/Dateien, Statistiken (wie Sonarr berechnet), Löschen |
| sources/xtream | `src/sources/xtream/` | API-Client (tolerantes Parsing), Katalog-Cache, Matching per TMDB-ID, Download mit Range/Resume, Verbindungslimit |
| sources/aniworld | `src/sources/aniworld/` | API-Client, Titelsuche + Verifikation, Sprach-/Seitenwahl, Queue-Polling, Retry/Cancel |
| matching | `src/matching/` | Titel-Normalisierung, Kandidaten-Bewertung (Titel + Jahr + Typ), manuelle Overrides |
| jobs | `src/jobs/` | Zustandsmaschine, Scheduler, Ereignis-Historie, Retry-Logik |
| importer | `src/importer/` | Dateien finden (AniWorld-Ausgabe), umbenennen/verschieben, prüfen, `episode_files`/`movie_files` anlegen |
| web | `src/web/` + `ui/` | Login, UI-API, SPA |

## 3. Wie AniSeerr in Seerr eingebunden wird

- Seerr → Settings → Services → **Sonarr hinzufügen**: Host `aniseerr`, Port `5010`, **URL Base `/sonarr`**, API-Key aus der AniSeerr-Settings-Seite. Analog **Radarr** mit URL Base `/radarr`. Seerr baut die URL als `host:port{baseUrl}/api/v3/...` **[seerr §1 Nr. 1]**.
- `system/status` meldet `appName` „Sonarr“ bzw. „Radarr“, `version` `"4.0.20.0"` bzw. `"7.1.1.0"` (vierteilig wie echt **[sonarr-radarr §4.1]**). Bei Sonarr-Major ≥ 4 ruft Seerr `/languageprofile` nicht ab **[seerr §4]**. Wir liefern trotzdem den v4-Stub (`[{id:1,name:"Deprecated"}]`) für Robustheit.
- **Empfehlung im README:** In Seerr „Tag Requests“ aktivieren (sonst keine Sprach-Ausnahmen pro Nutzer, s. §6) und unter Settings → Jobs `Sonarr Scan`/`Radarr Scan` von täglich auf z. B. alle 15 min stellen, da Seerr „Verfügbar“ sonst erst nach dem nächtlichen Scan setzt **[seerr §6.3]**. Alternativ setzt der Jellyfin-„Recently Added“-Scan (alle 5 min) den Status, sobald Jellyfin die Datei sieht.

### 3.1 Authentifizierung der Fake-API
Wie echtes Sonarr/Radarr **[sonarr-radarr §1]**: Query `apikey`, dann Header `X-Api-Key`, dann `Authorization: Bearer`. Falsch/fehlend → `401` mit leerem Body. Seerr nutzt `?apikey=` **[seerr §2]**. Ein API-Key für beide Dienste (Env `ARR_API_KEY`, sonst generiert und in der UI angezeigt).

## 4. Endpunkte der Fake-API

Alle unter `/{sonarr|radarr}/api/v3`, **Pfad-Matching case-insensitive** (Seerr ruft `/qualityProfile`, echtes Sonarr matcht case-insensitive **[sonarr-radarr §2.1]**). Antworten: camelCase, `null`-Felder weggelassen, `id` 0 weggelassen, Datumsangaben `yyyy-MM-ddTHH:mm:ssZ`, `timeleft` als .NET-TimeSpan (`00:05:00`, `1.02:03:04`).

### 4.1 Von Seerr genutzt (Pflicht, gegen Research getestet)

| # | Dienst | Methode + Pfad | Status | Verhalten in AniSeerr |
|---|---|---|---|---|
| 1 | beide | `GET /system/status` | 200 | appName, version, urlBase, … |
| 2 | beide | `GET /qualityprofile` | 200 | Ein Profil `{id:1,name:"Any"}` + echte Pflichtfelder; optional pro Sprache weitere (s. §11 Frage 4) |
| 3 | beide | `GET /rootfolder` | 200 | Konfigurierte Root-Folder (Filme / Serien / Anime) inkl. `freeSpace`, `accessible` |
| 4 | Sonarr | `GET /languageprofile` | 200 | v4-Stub |
| 5 | beide | `GET /tag`, `POST /tag`, `PUT /tag/{id}` | 200/201/202 | Tag-Verwaltung; POST mit vorhandenem Label liefert vorhandenen Tag; Label lowercase |
| 6 | Sonarr | `GET /series`, `GET /series?tvdbId=`, `GET /series/{id}` | 200/404 | aus Library inkl. `statistics` und `seasons[].statistics` |
| 7 | Sonarr | `GET /series/lookup?term=tvdb:<id>` (und `term=<titel>`) | 200 | Library-Objekt falls vorhanden, sonst aus TMDB gebaut **ohne `id`**, mit `seasons[]` (Pflicht für Seerr) |
| 8 | Sonarr | `POST /series` | 201 | anlegen, Episoden aus TMDB, Monitoring je Staffel, Jobs anlegen wenn `addOptions.searchForMissingEpisodes`; Duplikat → 400 `[{propertyName:"TvdbId",errorMessage:"This series has already been added"}]` |
| 9 | Sonarr | `PUT /series` und `PUT /series/{id}` | 202 | Staffel-Monitoring/Tags übernehmen; neu überwachte Staffeln → Jobs |
| 10 | Sonarr | `GET /episode?seriesId=[&seasonNumber=]` | 200 | Episodenliste mit `hasFile`, `monitored` |
| 11 | Sonarr | `PUT /episode/monitor` | 202 | `{episodeIds, monitored}`; Antwort: Array der Episoden |
| 12 | Sonarr | `DELETE /series/{id}?deleteFiles=&addImportExclusion=` | 200 | Jobs abbrechen (inkl. AniWorld-Queue), Dateien löschen wenn `deleteFiles=true` |
| 13 | Radarr | `GET /movie`, `GET /movie?tmdbId=`, `GET /movie/{id}` | 200/404 | aus Library inkl. `hasFile`, `movieFile`, `sizeOnDisk`, `isAvailable` |
| 14 | Radarr | `GET /movie/lookup?term=tmdb:<id>` | 200 | Library-Objekt oder TMDB-basiert ohne `id` (`monitored:false`, `minimumAvailability:"tba"`, `isAvailable:true`, kein `hasFile`) |
| 15 | Radarr | `POST /movie` | 201 | anlegen; Job wenn `addOptions.searchForMovie`; Duplikat → 400 (`TmdbId`, „This movie has already been added“) |
| 16 | Radarr | `PUT /movie` und `PUT /movie/{id}` | 202 | Monitoring/Tags; Antwort mit `monitored` (Seerr prüft das) |
| 17 | Radarr | `DELETE /movie/{id}?deleteFiles=&addImportExclusion=` | 200 | wie #12 |
| 18 | beide | `GET /queue` (`includeEpisode`, `includeSeries`, `includeMovie`, `page`, `pageSize`) | 200 | **Alle** aktiven Jobs auf Seite 1 (Seerr paginiert nicht **[seerr §7]**); bei explizitem `pageSize` korrekt paginieren |
| 19 | beide | `POST /command` | 201 | `RefreshMonitoredDownloads` (Polling-Tick), `MissingEpisodeSearch`/`SeriesSearch`/`SeasonSearch`/`EpisodeSearch` (Sonarr), `MoviesSearch` (Radarr) → Jobs neu starten; Body wird als CommandResource zurückgegeben |
| 20 | beide | `GET /command`, `GET /command/{id}` | 200 | Status der Kommandos (sofort `completed`) |

### 4.2 Zusätzlich (Robustheit, nicht von Seerr genutzt)
`GET /health` (leeres Array), `GET /diskspace`, `GET /episodefile?seriesId=`, `GET /moviefile?movieId=`, `GET /calendar` (leer). Alles andere → `404` leer.

### 4.3 Queue-Datensatz (was Seerr liest **[seerr §7]**)
`id`, `seriesId`/`movieId`, `episodeId`, `episode{seasonNumber,episodeNumber,title,…}`, `title`, `size`, `sizeleft`, `timeleft`, `estimatedCompletionTime`, `status`, `trackedDownloadStatus`, `trackedDownloadState`, `downloadId`, `protocol:"unknown"`, `downloadClient:"AniSeerr (Xtream|AniWorld)"`.
- **Xtream:** echte Bytes (`Content-Length`), Restzeit aus gleitender Rate.
- **AniWorld:** liefert nur `current_episode/total_episodes` und einen globalen `ffmpeg_progress` **[aniworld §3.8, §5]**. Wir schätzen: Episode = 1 Einheit, laufende Episode anteilig nach `ffmpeg_progress.percent`; `size` = synthetische Größe (`episoden × 1 GiB`), damit Seerr einen Balken zeigt. Im README als „geschätzt“ dokumentiert.
- `downloadId` = eine ID pro Xtream-Datei bzw. pro AniWorld-Queue-Eintrag (Seerr gruppiert danach Season-Packs).

## 5. Zustandsmaschine

**Einheit = ein Job pro Film bzw. pro Episode** (Sonarr-Queue ist episodenbasiert **[sonarr-radarr §4.10]**). Die UI fasst Episoden-Jobs je Request/Staffel zusammen.

```
          ┌──────────── retry / manuelle Zuordnung ───────────────┐
          ▼                                                       │
 requested ─▶ searching ─┬─▶ found ─▶ queued ─▶ downloading ─▶ importing ─▶ imported
                         │                          │               │
                         └─▶ not_found              └──────▶ failed ◀┘
                               │  (Auto-Neusuche alle N h)   │ (Auto-Retry max. 3×, Backoff)
                               └──────────▶ searching ◀──────┘
 jeder Zustand ─▶ cancelled   (Löschen in Seerr, Unmonitor, manuell)
```

| Zustand | Bedeutung | Ausstieg | An Seerr gemeldet als |
|---|---|---|---|
| requested | durch `POST/PUT series/movie` oder Search-Command angelegt | Scheduler → searching | Serie/Film `monitored`, kein File → Seerr „Processing“ |
| searching | Quellen in Reihenfolge prüfen | found / not_found | wie oben |
| found | Quelle + Referenz festgelegt (auto oder manuell) | queued | wie oben |
| not_found | keine Quelle hat es | Auto-Neusuche (Default 12 h), manuell | wie oben, in AniSeerr-UI rot |
| queued | bei Xtream in eigener Warteschlange / an AniWorld übergeben | downloading / failed | Queue: `status:"queued"`, `trackedDownloadState:"downloading"` |
| downloading | Datei wird geladen | importing / failed | Queue: `status:"downloading"`, Fortschritt |
| importing | Datei wird verschoben/geprüft | imported / failed | Queue: `trackedDownloadState:"importing"` |
| imported | Datei im Root-Folder, `*_files` angelegt | — (Löschen → Datei weg, Job bleibt in Historie) | `hasFile:true` bzw. `episodeFileCount` → Seerr „Verfügbar“ |
| failed | Fehler mit Grund | Auto-Retry / manuell | Queue: `status:"failed"`, `trackedDownloadStatus:"error"`, `errorMessage`; nach Abbruch aller Retries nicht mehr in Queue |
| cancelled | abgebrochen | manuell neu starten | nicht in Queue |

Jeder Übergang wird in `job_events` mit Zeit und Grund protokolliert (UI-Historie). Ungültige Übergänge werfen einen Fehler (getestet). Beim Neustart: `downloading`/`importing` von Xtream → `queued` (Resume per Range), AniWorld-Jobs → Status aus `/api/queue` neu abgleichen.

**AniWorld-Feinheit:** Ein AniWorld-Queue-Eintrag gilt auch dann als `completed`, wenn einzelne Episoden fehlschlugen; Fehler stehen als JSON-String in `errors` **[aniworld §3.8, §5]**. AniSeerr prüft deshalb pro Episode die Datei auf der Platte und wertet `errors` aus → einzelne Episoden-Jobs `failed`, Rest `importing`.

## 6. Quellen, Reihenfolge, Sprachen

### 6.1 Reihenfolge
1. **Xtream** (Filme: `get_vod_streams`; Serien: `get_series` → `get_series_info`).
2. **AniWorld-Downloader**: Anime → Seite `aniworld`; Serien → Seitenliste (Default `sto, burningseries, kinox, moflix`); Filme → Seitenliste (Default `megakino, filmpalast, filmo, moflix, kinox`). Reihenfolge per Drag & Drop. Seitennamen laut **[aniworld §6.1]**.
Keine Torrents, kein Upload: AniSeerr enthält keinen P2P-Code; AniWorld-Downloader ebenfalls nicht (grep **[aniworld §8]**, keine Voll-Prüfung).

### 6.2 Anime-Erkennung (ID-basiert, keine Raterei)
- Serie: `seriesType:"anime"` aus Seerrs `POST /series` (Seerr setzt das per TMDB-Keyword 210024 **[seerr §3.1]**) **oder** TVDB-ID in der Fribb-Liste.
- Film: TMDB-Film-ID in Fribb (`themoviedb_id.movie[]`) **oder** TMDB-Keyword 210024 (eigener TMDB-Abruf).
- Fribb `anime-list-mini.json` wird beim Start und wöchentlich geladen, Fallback auf zuletzt gespeicherte Kopie **[xtream §B.2, B.3]**.

### 6.3 Matching
- **Xtream:** Katalog wird periodisch (Default 6 h) gecacht und nach `tmdb`/`tmdb_id` indiziert (beide Schreibweisen, `''`/`0` = fehlt **[xtream §A.3–A.7]**). Ohne TMDB-ID: exakter Treffer auf normalisierten Titel (DE/Original/Alternativtitel aus TMDB) **und** Jahr → automatisch; sonst kein Auto-Match (Vorschlag in der UI). Episoden über `season` + `episode_num`.
- **AniWorld:** Suche mit allen TMDB-Titeln (de-DE, Original, Alternativtitel) auf der jeweiligen Seite; Kandidaten mit `GET /api/series` prüfen (`release_year` ± 1 gegen TMDB-Jahr, normalisierter Titel). Nur eindeutiger Treffer → automatisch; mehrdeutig → `not_found` mit Kandidatenliste in der UI zur manuellen Auswahl. Nach dem Download wird die IMDb-ID im Ordnernamen (`[imdbid-tt…]`) gegen TMDB geprüft; Abweichung → Warnung + Job `failed` („falsche Zuordnung?“).
- **Staffeln:** Seerr arbeitet mit TMDB-Staffeln **[seerr §6.2]**. Standard: AniWorld-Staffel N = TMDB-Staffel N, Episode per Nummer. Abweichungen (häufig bei Anime) per manuellem Override: Staffel-Mapping + Episoden-Offset pro Serie und Quelle.
- **Manuelle Korrektur:** In der UI pro Film/Serie Quelle + Referenz (Xtream-Stream/Serie, AniWorld-URL) setzen, Staffel-Mapping pflegen; betroffene Jobs → `found`.

### 6.4 Sprachen
- Globale Präferenzlisten (geordnet, mit Fallback) für **Anime / Serien / Filme**, z. B. `German Dub > German Sub > English Sub`.
- **Ausnahmen pro Seerr-Nutzer:** Seerr hängt bei aktivem „Tag Requests“ den Tag `"<userId>-<name>"` an **[seerr §3.1 Nr. 4]**. AniSeerr leitet daraus die Seerr-User-ID ab und nutzt deren Ausnahme-Listen. Ohne Tag → global.
- AniWorld: gewählt wird die erste Präferenz, die in `available_languages` der Episode steht **[aniworld §3.5, §6.3]**. Keine passt → nächste Seite, sonst `not_found` (Grund „Sprache nicht verfügbar“).
- Xtream: liefert keine Sprachinfo pro Stream. Sprachzuordnung über Kategorie-Regeln (s. §11 Frage 2).

### 6.5 Downloads und Import
- **Xtream:** AniSeerr lädt selbst per HTTP-Stream in `<root>/.aniseerr-tmp/…`, Resume per `Range` wenn vom Server unterstützt (Probe `Range: bytes=0-1` **[xtream §A.3–A.7]**), max. parallele Downloads = min(Einstellung, `max_connections`), Default 1. Konfigurierbarer User-Agent. Danach Import.
- **AniWorld:** `POST /api/download` mit den Episoden-URLs einer Staffel, Sprache, Provider, `custom_path_id`. AniSeerr pollt `/api/queue` (alle 15 s, nur solange Jobs aktiv sind). ~~AniSeerr braucht Lesezugriff auf das AniWorld-Download-Verzeichnis (gemeinsames Volume) und verschiebt fertige Dateien in den Root-Folder.~~ **Überholt durch §15:** AniWorld-Dateien bleiben unberührt und werden nur am Ort eingetragen.
- **Benennung im Root-Folder** (Jellyfin-tauglich, nur Xtream – siehe §15): `Filme/<Titel> (<Jahr>) [tmdbid-<id>]/<Titel> (<Jahr>).<ext>`, `Serien/<Titel> (<Jahr>) [tvdbid-<id>]/Season <SS>/<Titel> S<SS>E<EE>.<ext>`.
- Verschieben per `rename` (gleiches Dateisystem), sonst kopieren + prüfen + löschen.

## 7. Datenmodell (SQLite)

| Tabelle | Wichtige Spalten |
|---|---|
| `settings` | `key` PK, `value` (JSON) – inkl. Quellen-URLs, Keys (verschlüsselt? s. §9), Sprachen, Seitenreihenfolge |
| `seerr_users` | `seerr_user_id` PK, `display_name`, `anime_langs`, `series_langs`, `movie_langs` (JSON-Listen, NULL = global) |
| `root_folders` | `id`, `path`, `kind` (movie/series/anime) |
| `tags` | `id`, `label` UNIQUE |
| `series` | `id`, `tvdb_id` UNIQUE, `tmdb_id`, `imdb_id`, `title`, `sort_title`, `title_slug`, `year`, `series_type`, `is_anime`, `monitored`, `quality_profile_id`, `root_folder_path`, `path`, `season_folder`, `monitor_new_items`, `tags` (JSON), `added_at` |
| `seasons` | (`series_id`, `season_number`) PK, `monitored` |
| `episodes` | `id`, `series_id`, `season_number`, `episode_number`, `title`, `air_date_utc`, `overview`, `monitored`, `tmdb_episode_id` |
| `episode_files` | `id`, `episode_id` UNIQUE, `path`, `size`, `source`, `language`, `added_at` |
| `movies` | `id`, `tmdb_id` UNIQUE, `imdb_id`, `title`, `original_title`, `title_slug`, `year`, `is_anime`, `monitored`, `minimum_availability`, `quality_profile_id`, `root_folder_path`, `path`, `tags`, `added_at` |
| `movie_files` | `id`, `movie_id` UNIQUE, `path`, `size`, `source`, `language`, `added_at` |
| `jobs` | `id`, `kind` (movie/episode), `movie_id`/`episode_id`, `state`, `source`, `source_ref` (JSON), `language`, `seerr_user_id`, `attempts`, `last_error`, `download_id`, `aniworld_queue_id`, `bytes_total`, `bytes_done`, `next_attempt_at`, `created_at`, `updated_at` |
| `job_events` | `id`, `job_id`, `from_state`, `to_state`, `message`, `at` |
| `match_overrides` | `media_kind`, `media_id`, `source`, `ref` (JSON), `season_map` (JSON), `episode_offset` |
| `commands` | `id`, `name`, `body` (JSON), `status`, `queued_at`, `ended_at` |
| `xtream_catalog` | `kind` (vod/series), `xtream_id`, `name`, `tmdb_id`, `year`, `category_id`, `container_extension`, `updated_at` |
| `anime_ids` | `tvdb_id`, `tmdb_tv_id`, `tmdb_movie_id` (indiziert) |
| `tmdb_cache` | `key` PK, `json`, `expires_at` |

Migrationen versioniert (`schema_version`), Tests für Migration von leerer DB.

## 8. Web-UI

- **Login** (Passwort aus `ADMIN_PASSWORD`; ohne Passwort: Warnung im Log und Banner).
- **Aktivität:** Liste aller Requests (Film / Serie + Staffeln), Zustand pro Job, Fortschritt, Quelle, Sprache, Historie; Aktionen: Retry, Abbrechen, Neu suchen, „Zuordnung korrigieren“ (Kandidaten aus Xtream/AniWorld + freie URL-Eingabe, Staffel-Mapping).
- **Bibliothek:** Serien/Filme mit Staffel- und Datei-Status.
- **Einstellungen:** Xtream (URL, Benutzer, Passwort, User-Agent, max. parallel), AniWorld (URL, API-Key, Custom-Path), TMDB-Key, Root-Folder, globale Sprachen (Drag & Drop), Seitenpriorität (Drag & Drop), Fake-API-Key (anzeigen/neu erzeugen), Intervalle, Verbindungstests.
- **Nutzer:** Seerr-Nutzer (automatisch aus Tags gelernt) mit Sprach-Ausnahmen.
- Secrets werden in der UI nie zurückgegeben (nur „gesetzt“/„leer“).

## 9. Sicherheit und Konfiguration

- Env: `ADMIN_PASSWORD`, `SESSION_SECRET`, `ARR_API_KEY`, `TMDB_API_KEY`, `XTREAM_URL`/`XTREAM_USERNAME`/`XTREAM_PASSWORD`, `ANIWORLD_URL`/`ANIWORLD_API_KEY`, `PORT`, `DATA_DIR`, `TZ`. Env-Werte haben Vorrang vor DB-Settings und sind in der UI als „über Umgebung gesetzt“ gesperrt.
- **Log-Maskierung zentral:** Xtream-Credentials in Query (`username=`, `password=`) **und** im Pfad (`/movie/<u>/<p>/…`, `/series/<u>/<p>/…`), `apikey=`, `X-Api-Key`, `Authorization`. Bekannte Secret-Werte werden zusätzlich wörtlich ersetzt. Unit-Tests dafür.
- Secrets in SQLite im Klartext (DB-Datei liegt im eigenen Volume); Verschlüsselung mit `SESSION_SECRET`-abgeleitetem Schlüssel wäre möglich, ist aber ohne echten Mehrwert, weil der Schlüssel daneben liegt. → offene Frage §11.6.
- Container läuft als Nicht-Root (`PUID`/`PGID` wie bei *arr üblich), damit Dateien in der Jellyfin-Bibliothek die richtigen Rechte haben.

## 10. Teststrategie

| Ebene | Was | Werkzeug |
|---|---|---|
| Unit | Zustandsmaschine (alle erlaubten/verbotenen Übergänge), Titel-Normalisierung/Matching, Xtream-Parser (alle Feldvarianten aus Research), Statistik-Berechnung, TimeSpan-/Datumsformat, Log-Maskierung, Sprachauflösung | vitest |
| Contract (Fake-API) | Jede Route mit **aus dem Seerr-Code abgeleiteten Requests** (Bodies aus [seerr §3]) und Prüfung der Antworten gegen die **Fixtures/Feldtabellen aus [sonarr-radarr]**; zusätzlich Seerrs Lesepfade nachgestellt (Scanner-Logik: AVAILABLE/PARTIALLY_AVAILABLE aus unseren Antworten) | vitest + Fastify `inject` |
| Integration | Fake-Xtream-Server, Fake-AniWorld-Server (Antwortformate laut Research), Fake-TMDB: kompletter Ablauf requested → imported, Fehlerfälle, Neustart-Recovery, Teil-Fehler bei AniWorld | vitest, lokale HTTP-Server, Temp-Verzeichnisse |
| E2E | **Echte Seerr-Instanz** (`ghcr.io/seerr-team/seerr`) + AniSeerr + Fake-Xtream/AniWorld in docker compose: Seerr einrichten, AniSeerr als Sonarr/Radarr hinzufügen (Test-Button), Film + eine Staffel anfragen, Fortschritt in Seerr sehen, Scan auslösen, „Verfügbar“ prüfen, löschen | Skript gegen Seerr-API (`/api/v1/...`), ggf. Playwright |
| Build | `tsc --noEmit`, eslint, `docker buildx build --platform linux/arm64` (QEMU) | CI + lokal |

**Bekannte E2E-Hürden:**
1. Seerr braucht für Requests Zugriff auf `api.themoviedb.org`. Dieser Host ist **in dieser Cloud-Umgebung gesperrt**. Ich würde in Phase 4 eine Netzwerk-Freigabe für `api.themoviedb.org` (und ggf. `image.tmdb.org`) beantragen; du bekommst dafür eine Bestätigungsabfrage.
2. Seerr-Ersteinrichtung verlangt einen Mediaserver. Plan: einen echten Jellyfin-Container im E2E-Compose per API einrichten. Falls das scheitert, melde ich es offen.

Die Seerr-Scanner-Jobs werden im E2E-Test manuell angestoßen (Seerr-Job-Route wird in Phase 4 im Seerr-Code belegt).

## 11. Offene Fragen an dich

1. **Xtream ohne TMDB-ID:** Soll ein exakter Treffer aus normalisiertem Titel und Jahr automatisch genommen werden (mein Vorschlag), oder nur per manueller Bestätigung?
2. **Sprache bei Xtream:** Xtream liefert keine Sprache pro Stream. Mein Vorschlag: Du ordnest in der UI Kategorien Sprachen zu (z. B. „DE | Filme“ → German Dub). Nur Kategorien mit Zuordnung werden genutzt. Ohne Zuordnung gilt alles als „German Dub“. Passt das, oder wie heißen deine Kategorien?
3. **Dateipfade:** Wo liegen auf dem Pi die Jellyfin-Bibliotheken und das AniWorld-Download-Verzeichnis? AniSeerr muss beides mounten (Vorschlag in `docker-compose.yml`: `/media/movies`, `/media/tv`, `/media/anime`, `/downloads/aniworld`).
4. **Qualitätsprofile:** Ein einziges Profil „Any“ oder Profile, die eine Sprache erzwingen (z. B. „German Dub“, „Japanese + German Sub“), sodass man in Seerr pro Request wählen kann? Vorschlag: zunächst eines.
5. **Auto-Neusuche** für `not_found`: alle 12 h, bis zu 14 Tage lang. Einverstanden?
6. **Secrets in der DB:** im Klartext in der SQLite-Datei im Volume (wie Sonarr selbst) – ok?
7. **AniWorld-Auth:** Läuft dein AniWorld-Downloader mit `ANIWORLD_WEB_AUTH` an? Ohne Auth ist die API offen; AniSeerr braucht dann einen Key mit Scope `write` (der Key wird trotzdem geprüft).

## 12. Phase 3: Löschen und Neuaufbau

1. Löschen (ein Commit): `server.js`, `src/`, `test/`, `views/`, `package*.json`, `Dockerfile`, `docker-compose.yml`, `.dockerignore`, `.jules/`, README-Inhalt. Behalten: `.git`, `LICENSE`, `.gitignore`, `docs/`, `.github/` (Workflow wird ersetzt).
2. Gerüst (ich selbst): `package.json`, tsconfig, eslint, vitest, Ordnerstruktur, core (Config, Logger, DB, Migrationen), gemeinsame Typen.
3. Parallel per Sub-Agent: arr-api · metadata + anime-ids · sources/xtream · sources/aniworld + matching · web-UI. Danach seriell: jobs + importer (verbindet alles).
4. Integration, Dockerfile, compose, README, CI-Workflow (Test + Lint + Typecheck + arm64-Build).

## 13. Phase 4: Unabhängige Prüfung
Ein Review-Agent, der keinen Code geschrieben hat, prüft jede Fake-API-Antwort gegen die Research-Dokumente, ergänzt Contract-Tests mit Seerr-abgeleiteten Beispielen und baut den E2E-Test (§10). Gefundene Abweichungen werden behoben und erneut geprüft. Fertig erst wenn: Typecheck, Lint, Unit, Integration, E2E grün und `linux/arm64`-Image baut. Was nicht testbar war, steht in der Abschlussmeldung.

## 14. Entscheidungen (2026-11-30, nach Rückmeldung)

| Frage | Entscheidung |
|---|---|
| 1 Xtream ohne TMDB-ID | Exakter Treffer (normalisierter Titel + Jahr) wird automatisch übernommen; alles andere nur manuell. |
| 2 Sprache bei Xtream | Kategorie→Sprache-Zuordnung in der UI; Kategorien ohne Zuordnung gelten als „German Dub“. |
| 3 Pfade | Wie vorgeschlagen: `/media/movies`, `/media/tv`, `/media/anime`, `/downloads/aniworld` (Container-Pfade, im Compose auf Host-Pfade gemappt). |
| 4 Qualitätsprofile | Ein Profil „Any“. |
| 5 Auto-Neusuche | Alle 12 h, maximal 14 Tage. |
| 6 Secrets | Klartext in SQLite wie Sonarr; DB-Datei `0600`; per Env gesetzte Secrets werden nie in die DB geschrieben; UI gibt Secrets nie zurück; Logs maskieren. |
| 7 AniWorld | API-Key mit Scope `write`. |

## 15. Änderung 2026-11-30: AniWorld-Dateien bleiben unberührt

Vorgabe des Eigentümers, ersetzt §6.5 für AniWorld (Xtream bleibt unverändert):

- **AniSeerr fasst Dateien des AniWorld-Downloaders nie an:** kein Verschieben, Umbenennen, Kopieren oder Löschen – nicht beim Import, nicht bei IMDb-Abweichung, nicht beim Löschen aus Seerr (`deleteFiles=true`), nicht beim Ersetzen durch einen neuen Download. Pfade und Ordnerstruktur des Downloaders (inkl. Custom Paths) werden respektiert.
- **Import = Eintragen am Ort:** Zeile in `episode_files`/`movie_files` mit dem absoluten Pfad, wie AniSeerr ihn sieht; Größe per `stat`; `relative_path` = Pfad relativ zum Download-Root, unter dem die Datei gefunden wurde (sonst Dateiname); `source = 'aniworld'`. Job → `imported`. Seerr sieht `hasFile`/`episodeFileCount` wie bisher.
- **Eigentum:** Die vorhandene Spalte `source` reicht, keine Migration. `source = 'aniworld'` heißt „gehört dem Downloader“: `deleteSeries`/`deleteMovie` mit `deleteFiles=true` entfernen dafür nur die DB-Zeilen; gelöscht werden nur Xtream-Dateien und eigene Ordner, und ein Ordner, der eine AniWorld-Datei enthält, wird nie entfernt. Beim Ersetzen einer Datei wird eine alte AniWorld-Datei nie gelöscht (eine alte Xtream-Datei im Root-Folder weiterhin schon).
- **IMDb-Abweichung** (`[imdbid-…]` im Pfad ≠ TMDB) → Job `failed` mit der bisherigen Meldung, Datei unberührt.
- **Datei nicht auffindbar** (Downloader-Ordner nicht eingebunden oder Datei nicht zugeordnet): kein Fehler. AniSeerr vertraut dem Queue-Status (Eintrag `completed`, bzw. `cancelled` nach der Episode, und Episode nicht in `errors`) und trägt den Platzhalter `aniworld://<queueId>/<episodeUrl>` mit Größe 0 ein (Debug-Zeile im Log). Den echten Pfad leitet AniSeerr bewusst **nicht** her: `/api/series` liefert keine IMDb-ID, und Namensschema (`ANIWORLD_NAMING_TEMPLATE`), Sprachordner (`ANIWORLD_LANG_SEPARATION`) und Film-Ordner sind Einstellungen des Downloaders, die die API nicht meldet. Das gilt auch, wenn der Root sichtbar ist (Änderung 2026-12-18: meldet der Downloader keinen Fehler, gilt der Download als erfolgreich – keine zusätzliche Dateiprüfung).
- **Empfehlung:** Download-Ordner des Downloaders read-only in AniSeerr einbinden (Standard `/app/Downloads` → `ANIWORLD_DOWNLOAD_PATH`, Custom Paths unter gleichem Pfad). Jellyfin braucht diese Ordner als Bibliotheken.

### 15.1 GitHub-Issue #9: Standard-Pfad pro Seite

- Der Downloader wertet `default_sites` seiner Custom Paths nur in der eigenen Web-UI aus (Vorauswahl, `home.js`), **nicht** serverseitig (`web/paths.py` `base_for` nutzt nur `custom_path_id`).
- Steht `aniworldCustomPathId` auf „Standard“ (`null`), holt AniSeerr `GET /api/custom-paths` (Cache 5 min) und nimmt pro Enqueue-Gruppe (Serien-URL + Sprache, damit genau eine Seite) die ID des ersten Custom Paths, dessen `default_sites` (CSV) die Seite enthält, auf der der Titel gefunden wurde. Kein Treffer oder Liste nicht lesbar → `null` (Standardpfad des Downloaders).
- Ein fest eingestellter `aniworldCustomPathId` gilt weiter für alle Seiten.
- Die Dateisuche nutzt die `custom_path_id` des Queue-Eintrags: Custom Paths unter dem Downloader-Root (`/app/Downloads`) werden auf `ANIWORLD_DOWNLOAD_PATH` umgerechnet, andere werden unter gleichem Pfad erwartet.
