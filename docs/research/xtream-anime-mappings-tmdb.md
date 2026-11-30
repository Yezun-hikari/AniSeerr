# Research: Xtream Codes API, Anime-ID-Mappings, TMDB/TVDB

Stand: 2026-11-30. Kontext: AniSeerr wird als „Fake-Sonarr/Radarr" für Seerr neu gebaut.
Regel dieses Dokuments: Jede Aussage hat eine Quelle (Repo + Datei + Zeile + Commit, oder URL).
Was nicht belegt werden konnte, ist als **unbelegt** markiert.

## Quellen (geklonte Repos, alle `--depth 1` bzw. etwas tiefer für die Historie)

| Kürzel | Repo | Commit | Commit-Datum |
|---|---|---|---|
| GOXC | https://github.com/tellytv/go.xtream-codes | `59925bc76764f71e5de22f643ec227dd14bb292a` | 2022-02-03 |
| PYXC | https://github.com/chazlarson/py-xtream-codes | `6bc8f6299a2ea9658b7123b9344d9a59e1554a6e` | 2019-04-25 |
| DISP | https://github.com/Dispatcharr/Dispatcharr | `7fa91c1bf9b50062e1791d718bf25ba9daf3ac3f` | 2026-11-24 |
| KOM | https://github.com/Kometa-Team/Anime-IDs | `d12338a8744012658dcee619858ea4b21ce33f6d` | 2026-11-29 |
| FRIBB | https://github.com/Fribb/anime-lists | `1a80d77d3d36aff50a3c559d6e78715d4c3b410b` | 2026-11-24 |
| FRGEN | https://github.com/Fribb/anime-lists-generator | `c9ce36c22ebb8cc0ea494885cf0ea7bcadd4a683` | – |
| SEERR | https://github.com/seerr-team/seerr | `f9be06872644eb780888add2119a27a490bd365c` | 2026-11-27 |
| TMDBTS | https://github.com/blakejoy/tmdb-ts (Drittanbieter-TMDB-Client) | `65209afe9317e05e50b46423743a8cc474b68433` | 2026-02-16 |
| TVDB4 | https://github.com/thetvdb/v4-api (offizielles Spec-Repo) | `ebb7cad70824a6702e2f322b0b2d7e7491ea6108` | 2026-11-17 |

`https://github.com/superolmo/py-xtream-codes` ließ sich nicht klonen (GitHub fragte nach Zugangsdaten, d. h. das Repo existiert nicht oder ist privat). xteve und sergelogvinov wurden nicht untersucht.

**Netzwerk-Einschränkung:** `developer.themoviedb.org`, `api.themoviedb.org`, `www.themoviedb.org`, `api4.thetvdb.com` und `thetvdb.github.io` sind in dieser Session nicht erreichbar (DNS ENOTFOUND bzw. HTTP 000). Die offizielle TMDB-Doku konnte deshalb **nicht** direkt gelesen werden. Teil C stützt sich auf Seerrs produktiven TMDB-Client, einen Drittanbieter-Client mit Links zur Doku und auf Websuche-Zusammenfassungen. Wo die Primärquelle fehlt, ist das markiert.

---

## A) Xtream Codes API (`player_api.php`)

Es gibt keine offizielle Spezifikation. Unten steht, was Clients (GOXC, PYXC, DISP `core/xtream_codes.py`) und eine Server-Emulation (DISP `apps/output/views.py`) übereinstimmend implementieren.

### A.1 Request-Schema

Alle API-Aufrufe sind `GET {server}/player_api.php?username={u}&password={p}[&action={a}][&param=...]`.

- GOXC `xtream-codes.go` Z. 305–323: `url := fmt.Sprintf("%s/%s?username=%s&password=%s", c.BaseURL, file, ...)`, danach `&action=` und weitere Parameter. Ohne `action` ist es der Auth-Aufruf (Z. 55: `client.sendRequest("", nil)`).
- PYXC `xtream.py` Z. 118–163: identische URL-Builder für alle Actions.
- DISP `core/xtream_codes.py` Z. 128–137: Auth = `player_api.php` mit nur `username`/`password`.
- DISP `core/xtream_codes.py` Z. 9–25 (`normalize_server_url`): Wenn ein Nutzer eine URL mit `…/player_api.php` einfügt, wird das letzte `.php`-Segment entfernt. Ein Unterpfad als Basis bleibt erhalten.
- PYXC `xtream.py` Z. 30: Kommentar „you can use params[offset]=X & params[items_per_page]=X" (Paging). Ob das funktioniert, hängt vom Panel ab: **unbelegt**.

| Action | Zusatzparameter | Antwort | Quelle |
|---|---|---|---|
| *(keine)* = Auth | – | Objekt `{user_info, server_info}` | GOXC `structs.go` Z. 34–38; DISP `core/xtream_codes.py` Z. 128–149 |
| `get_vod_categories` | – | Array `[{category_id, category_name, parent_id}]` | GOXC `structs.go` Z. 40–48; PYXC Z. 134 |
| `get_vod_streams` | optional `category_id` | Array von Streams | GOXC `xtream-codes.go` Z. 174–186; PYXC Z. 138–143 |
| `get_vod_info` | `vod_id` | Objekt `{info, movie_data}` | GOXC Z. 251; PYXC Z. 162–163; GOXC `structs.go` Z. 120–148 |
| `get_series_categories` | – | wie VOD-Kategorien | GOXC Z. 136–144 |
| `get_series` | optional `category_id` | Array von Serien (Action heißt **nicht** `get_series_streams`) | GOXC `xtream-codes.go` Z. 181–186, 204–213 |
| `get_series_info` | `series_id` | Objekt `{seasons, info, episodes}` | GOXC Z. 227–233; `structs.go` Z. 114–118 |

### A.2 Auth-Antwort (`user_info` / `server_info`)

Felder laut GOXC `structs.go` Z. 6–32. Beispiele stammen aus GOXC `testData/*/auth.json` (anonymisierte echte Provider-Antworten von 2018):

```json
{"user_info":{"username":"HELLRAISER_USERNAME","password":"HELLRAISER_PASSWORD","message":"","auth":1,
  "status":"Active","exp_date":"1550619710","is_trial":"0","active_cons":"0","created_at":"1519083710",
  "max_connections":"2","allowed_output_formats":["m3u8","ts","rtmp"]},
 "server_info":{"url":"liquidit.info","port":"8080","https_port":"25463","server_protocol":"http",
  "rtmp_port":"25462","timezone":"Europe/London","timestamp_now":1535230020,
  "time_now":"2018-08-25 21:47:00","process":false}}
```

| Feld | Typ in der Praxis | Bedeutung / Hinweis | Quelle |
|---|---|---|---|
| `auth` | int `1`/`0` (auch `"true"`) | Login gültig | GOXC `structs.go` Z. 23 + `flex_types.go` Z. 58–71 (ConvertibleBoolean) |
| `status` | string, z. B. `"Active"` | Kontostatus | GOXC Z. 30; testData |
| `exp_date` | Unix-Timestamp **als String** oder `null` (unbegrenzt) | Ablaufdatum | `testData/eternal/auth.json` (`null`) vs. `hellraiser` (`"1550619710"`); GOXC `structs.go` Z. 25 (`*Timestamp`) |
| `max_connections` | String-Zahl | gleichzeitig erlaubte Streams | GOXC Z. 27 (`FlexInt ,string`) |
| `active_cons` | String-Zahl | aktuell offene Verbindungen | GOXC Z. 21 |
| `allowed_output_formats` | string[] | z. B. `m3u8`, `ts`, `rtmp`; GOXC prüft das nur für Live-URLs | GOXC Z. 22; `xtream-codes.go` Z. 105–115 |
| `is_trial`, `created_at` | String | – | GOXC Z. 24, 26 |
| `server_info.url/port/https_port/server_protocol` | Strings | Server-Hostname/Port, wie der Panel ihn meldet | GOXC Z. 7–17 |

Bei einem Fehler: DISP behandelt eine Antwort ohne `user_info` als fehlgeschlagene Auth (`core/xtream_codes.py` Z. 138–141) bzw. ein Dict mit `error`-Key (Z. 105–109). Der Klartext-Body `blocked`/`forbidden`/… wird als IP/UA-Sperre gedeutet (Z. 86–92). Wie ein echter Panel bei falschem Passwort antwortet (HTTP-Status, `auth:0`?): **unbelegt**.

### A.3 `get_vod_streams` – Felder

Beispiel GOXC `testData/hellraiser/get_vod_streams.json` (Eintrag 0):

```json
{"num":1,"name":"The Equalizer 2 (CAM)","stream_type":"movie","stream_id":130529,
 "stream_icon":"http://liquidit.info:8080/images/....jpg","rating":"6.3","rating_5based":3.2,
 "added":"1535126376","category_id":"324","container_extension":"mp4","custom_sid":"","direct_source":""}
```

| Feld | Hinweis | Quelle |
|---|---|---|
| `stream_id` | int (manchmal String) → ID für Download-URL und `vod_id` | GOXC `structs.go` Z. 60 (FlexInt) |
| `name` | oft mit Jahr/Qualität im Titel, z. B. `"Madagascar: Escape 2 Africa (2008)"` | `testData/iris/get_vod_streams.json` |
| `stream_icon`, `category_id` (String), `added` (Unix-String), `rating` (String, auch `""`), `rating_5based` | – | GOXC Z. 52–67; `testData/iris` (`"rating": ""`) |
| `container_extension` | `mp4`, `mkv`, … → Dateiendung der Download-URL | GOXC Z. 55; testData |
| `tmdb` **oder** `tmdb_id` | **nicht in allen Panels vorhanden.** In den GOXC-Testdaten von 2018 gibt es kein TMDB-Feld (grep auf `tmdb` in `testData` ohne Treffer). DISP liest beide Varianten: `movie_data.get('tmdb_id') or movie_data.get('tmdb')` und behandelt `''`, `0` und `'0'` als „nicht vorhanden" | DISP `apps/vod/tasks.py` Z. 552–559 |
| `imdb_id` / `imdb` | analog | DISP `apps/vod/tasks.py` Z. 553, 558 |

### A.4 `get_vod_info&vod_id=`

Struktur nach GOXC `structs.go` Z. 120–148 und DISP-Emulation `apps/output/views.py` Z. 1770–1806:

```json
{
  "info": {
    "name": "…", "o_name": "…", "plot": "…", "releasedate": "…", "release_date": "…",
    "duration_secs": 5520, "duration": "01:32:00",
    "tmdb_id": "12345", "imdb_id": "tt…", "rating": 7.1,
    "movie_image": "…", "backdrop_path": ["…"], "youtube_trailer": "…",
    "video": {…ffprobe…}, "audio": {…}, "bitrate": 0
  },
  "movie_data": {
    "stream_id": 130529, "name": "…", "added": "1535126376",
    "category_id": "324", "container_extension": "mkv", "custom_sid": null, "direct_source": ""
  }
}
```

- `info.tmdb_id`: GOXC `structs.go` Z. 135 (FlexInt, also Zahl oder String). DISP liefert `""`, wenn es fehlt (`views.py` Z. 1785).
- `info.duration` ist uneinheitlich: `"HH:MM:SS"`, `"MM:SS"` oder eine bloße Zahl (= Minuten). `duration_secs` hat Vorrang, `0` bedeutet „unbekannt" (DISP `apps/vod/tasks.py` Z. 1234–1288).
- Hinweis aus DISP: `info` ist bei manchen Panels eine **Liste mit einem Element** statt eines Objekts (`_coerce_provider_info`, `apps/vod/tasks.py` Z. 1422–1430).
- `movie_data.container_extension` ist laut DISP die maßgebliche Endung (`views.py` Z. 1804). Fehlt sie, nimmt DISP `mp4` (`tasks.py` Z. 747/768).

### A.5 `get_series` und `get_series_info&series_id=`

`get_series` (Beispiel GOXC `testData/hellraiser/get_series.json`, gekürzt):

```json
{"num":1,"name":"Criminal Minds","series_id":3,"cover":"…","plot":"…","cast":"…","genre":"…",
 "releaseDate":"2005-09-22","last_modified":"1530461599","rating":"7","rating_5based":3.5,
 "backdrop_path":["…"],"youtube_trailer":"…","episode_run_time":"42","category_id":"365"}
```

- In den GOXC-Testdaten hat `get_series` kein TMDB-Feld. `backdrop_path` kann ein Array, `""` oder `null` sein (`testData/iris` bzw. `tnt`; GOXC behandelt das über `JSONStringSlice`, `flex_types.go` Z. 112–143). `category_id` kann `null` sein (`testData/iris`).
- DISP liest für Serien `series_data.get('tmdb') or series_data.get('tmdb_id')` (`apps/vod/tasks.py` Z. 930–935). Die Reihenfolge ist also umgekehrt zu den Filmen: Beide Varianten kommen vor.
- DISP selbst gibt in `get_series` den Key `tmdb_id` aus (`views.py` Z. 1366), in `get_series_info.info` dagegen `tmdb` (`views.py` Z. 1634). Das zeigt, wie uneinheitlich das Ökosystem ist.

`get_series_info` (Struktur GOXC `structs.go` Z. 91–118; Emulation DISP `views.py` Z. 1491–1641):

```json
{
  "seasons": [ {"season_number": 1, "name": "Season 1"} ],
  "info": { "name": "…", "cover": "…", "plot": "…", "releaseDate": "…",
            "tmdb": "1429", "imdb": "", "episode_run_time": "24", "category_id": "12" },
  "episodes": {
    "1": [
      { "id": "98765", "episode_num": 1, "title": "…", "container_extension": "mkv",
        "season": 1, "added": "…", "custom_sid": null, "direct_source": "",
        "info": { "tmdb_id": 64123, "duration_secs": 1440, "duration": "00:24:00",
                  "movie_image": "…", "plot": "…", "air_date": "…", "rating": 0 } }
    ]
  }
}
```

| Feld | Hinweis | Quelle |
|---|---|---|
| `episodes` | Dict **Season-Nummer (String) → Liste von Episoden**. Achtung: Fängt die Staffel bei 0 an (Specials) und sind die Keys lückenlos, liefert PHP `json_encode` ein **JSON-Array** statt eines Objekts; dann ist der Index die Staffelnummer | DISP `apps/vod/tasks.py` Z. 1582–1589 |
| `episodes[n][].id` | **Episoden-Stream-ID** (in GOXC ein String), wird für die Download-URL gebraucht | GOXC `structs.go` Z. 97; DISP `tasks.py` Z. 1650 |
| `episode_num`, `season` | int oder String, also casten | GOXC Z. 96, 110 (FlexInt); DISP `tasks.py` Z. 1651–1661 |
| `info.tmdb_id` (Episode) | optional, fehlt oft | DISP `tasks.py` Z. 1671 |
| `info.duration_secs`/`duration` | wie bei VOD | GOXC Z. 101–102 |
| `seasons` | in GOXC `[]interface{}`, also untypisiert. Inhalt panel-abhängig und oft leer: **unbelegt**, ob verlässlich | GOXC `structs.go` Z. 117 |

### A.6 Download-URLs

- Film: `{server}/movie/{username}/{password}/{stream_id}.{container_extension}`
- Episode: `{server}/series/{username}/{password}/{episode_id}.{container_extension}`

Quellen: DISP `core/xtream_codes.py` Z. 280–286 (`get_episode_stream_url`, `get_vod_stream_url`); GOXC `xtream-codes.go` Z. 98–103 (Kommentar) und Z. 123; PYXC `xtream.py` Z. 18–27. Laut GOXC/PYXC-Kommentar stehen gültige Endungen im Element `target_container`. In der Praxis nutzen DISP und GOXC `container_extension`.

### A.7 Betriebsaspekte

- **max_connections:** `user_info.max_connections` begrenzt die gleichzeitigen Streams. DISP setzt pro Provider-Profil ein Verbindungslimit durch und lehnt neue Verbindungen ab, wenn es erreicht ist (`apps/proxy/vod_proxy/multi_worker_connection_manager.py` Z. 2062–2065; Profilauswahl nach Kapazität in `apps/proxy/vod_proxy/views.py` Z. 668–728). DISP liest den Wert aus `custom_properties.user_info.max_connections` (`apps/m3u/models.py` Z. 361–367). → Für AniSeerr gilt: Parallele Downloads dürfen `max_connections - active_cons` nicht übersteigen. Ein Download belegt einen Slot, ebenso ein parallel laufender Player des Nutzers. Was der Panel beim Überschreiten tut (Abbruch, 403, 509 …): **unbelegt**.
- **Range/Resume:** DISP kommentiert „providers don't support HEAD" und holt die Größe per `GET` mit `Range: bytes=0-1`. Bei 206 kommt die Größe aus `Content-Range`, bei 200 (keine Range-Unterstützung) aus `Content-Length` (`apps/proxy/vod_proxy/views.py` Z. 1114–1143, `allow_redirects=True`). → Resume ist **nicht garantiert**; erst mit einem Range-Probe prüfen, bei 200 den Download neu starten. Dass Provider oft auf CDN-Hosts weiterleiten, folgt indirekt aus `allow_redirects=True`. Dass Credentials im Redirect-Ziel tokenisiert werden, ist **unbelegt**.
- **User-Agent:** DISP nutzt standardmäßig `Mozilla/5.0 (Windows NT 10.0; Win64; x64)` und macht den UA pro Account konfigurierbar (`core/xtream_codes.py` Z. 37–51). Für Stream-Requests nutzt es den UA des Accounts, sonst den des Clients (`vod_proxy/views.py` Z. 1116–1121). GOXC sendet `go.xstream-codes (Go-http-client/1.1)` und bietet `NewClientWithUserAgent` an (`xtream-codes.go` Z. 15, 84). DISP loggt bei geblockten Antworten ausdrücklich „IP blocking, User-Agent filtering, or rate limiting" (`core/xtream_codes.py` Z. 89–91). → Den UA konfigurierbar machen, Default browserähnlich.
- **Robustheit:** DISP setzt `timeout=60` und `max_retries=3` und erkennt HTML-Fehlerseiten statt JSON (`core/xtream_codes.py` Z. 53–60, 77, 94–103). Zahlen und Booleans kommen mal gequotet, mal nicht (GOXC `flex_types.go` Z. 12–110: Timestamp, ConvertibleBoolean, FlexInt, FlexFloat; leerer String → 0).
- **Credentials in URLs:** Benutzername und Passwort stehen sowohl in der Query (`player_api.php?username=&password=`) als auch im **Pfad** (`/movie/{user}/{pass}/…`). DISP hat dafür einen eigenen Log-Redaktor mit Regexen für `/(live|movie|series|timeshift)/{user}/{pass}/`, `player_api.php`-Hosts und Query-Parameter (`dispatcharr/log_redaction.py` Z. 1–60). DISP loggt die Request-URL inkl. Params sogar im Debug-Log (`core/xtream_codes.py` Z. 74) und verlässt sich dabei auf diesen Redaktor. → AniSeerr muss URLs vor dem Loggen maskieren und darf sie nie an Seerr oder die UI zurückgeben, sowohl Pfad- als auch Query-Form.

---

## B) Anime-ID-Mappings

### B.1 Kometa-Team/Anime-IDs

| Aspekt | Befund | Quelle |
|---|---|---|
| Datei | `anime_ids.json` (1 707 187 Bytes, 17 153 Einträge) | KOM-Checkout; `curl -I` liefert `content-length: 1707187` |
| Raw-URL | `https://raw.githubusercontent.com/Kometa-Team/Anime-IDs/master/anime_ids.json` (200, `accept-ranges: bytes`, ETag) | KOM `README.md` Z. 11; per HEAD geprüft |
| Schema | Objekt, **Key = AniDB-ID (String)**. Werte: `tvdb_id` (int), `tvdb_season` (int, **−1 = absolute Nummerierung**), `tvdb_epoffset` (int, immer vorhanden), `imdb_id` (String, ggf. kommagetrennt), `mal_id` (int oder kommagetrennter String), `anilist_id` (int) | KOM `update_anime_ids.py` Z. 33–62, 128–132; Feldzählung im Checkout: tvdb_epoffset 17153, mal_id 14103 (davon 6 als String), anilist_id 13504, tvdb_id 7525, tvdb_season 7525, imdb_id 1660 |
| `tmdb_movie_id` / `tmdb_show_id` | stehen im README (Z. 13–30), sind aber im aktuellen JSON **in keinem Eintrag** vorhanden: Der AnimeAggregations-Block, der sie erzeugt hat, ist auskommentiert (`update_anime_ids.py` Z. 136–154), und `anime_id_edits.json` enthält nur `mal_id`-Korrekturen | KOM `update_anime_ids.py` Z. 136–154; `anime_id_edits.json` |
| `type` | nicht vorhanden | Feldzählung |
| Quellen | Anime-Lists `anime-list-master.xml` (TVDB/IMDb/Season/Offset) + cedya77/anime-offline-database (MAL/AniList) | `update_anime_ids.py` Z. 33, 65–66 |
| Saisonlogik | `defaulttvdbseason="a"` → `tvdb_season: -1`; `episodeoffset` → `tvdb_epoffset` (Default 0) | `update_anime_ids.py` Z. 47–58 |
| Update-Frequenz | Workflow-Cron `0 */6 * * *` (alle 6 h), commit nur bei Diff. Das README sagt „daily at 12:00 AM UTC" und ist damit veraltet. Tatsächliche Commits: 2026-11-29, -23, -22, -17, -16, -15, -13, -11 … (also alle paar Tage) | `.github/workflows/update-anime-list.yml` Z. 3–5; `README.md` Z. 7; `git log` |
| Lizenz | MIT (Copyright meisnate12) | KOM `LICENSE` Z. 1–3 |

Beispiele (aus dem Checkout):

```json
"69":    {"tvdb_id": 81797,  "tvdb_season": -1, "tvdb_epoffset": 0,  "mal_id": 21,    "anilist_id": 21},
"11":    {"tvdb_id": 70900,  "tvdb_season": 0,  "tvdb_epoffset": 2,  "imdb_id": "tt7941838", "mal_id": 821, "anilist_id": 821},
"10846": {"tvdb_id": 279827, "tvdb_season": 1,  "tvdb_epoffset": 12, "mal_id": 27655, "anilist_id": 20853}
```
(69 = One Piece, absolut; 10846 = Aldnoah.Zero 2nd Season, TVDB S1 ab Ep. 13.)

### B.2 Fribb/anime-lists

| Aspekt | Befund | Quelle |
|---|---|---|
| Dateien | `anime-list-full.json` (7 536 323 B, pretty), `anime-list-mini.json` (5 894 746 B, gleicher Inhalt minifiziert), `anime-lists-reduced.json` (1 285 947 B, nur die Anime-Lists-Felder), `anime-offline-database-reduced.json` (6 279 612 B), `indices/*_index.json`, `collections/*_collection.json` | FRIBB-Checkout; `README.md` |
| Raw-URLs | `https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json`, `…/anime-list-mini.json` (beide 200, `accept-ranges: bytes`, ETag) | per HEAD geprüft |
| Schema | **Array** von Objekten, 39 846 Einträge, davon 16 085 mit `anidb_id`. Felder: `type` (`TV`, `MOVIE`, `OVA`, `ONA`, `SPECIAL`, `UNKNOWN`; fehlt bei 1 327 Einträgen), `anidb_id`, `anilist_id`, `mal_id`, `kitsu_id`, `anisearch_id`, `anime-planet_id` (String), `animecountdown_id`, `animenewsnetwork_id`, `livechart_id`, `simkl_id`, `imdb_id` (**Array** von Strings), `tvdb_id` (int), **`themoviedb_id`: `{ "tv": <int> }` oder `{ "movie": [<int>, …] }`**, `season: { "tvdb": int, "tmdb": int }`, `episode_offset: { "tvdb": int, "tmdb": int }` | FRIBB `README.md` (Abschnitte „anime-lists-reduced"/„anime-list-full"); Feldzählung im Checkout |
| Abdeckung | `tvdb_id` 7 527 Einträge (4 392 verschiedene TVDB-Serien, 1 307 davon mit >1 AniDB-Eintrag), `themoviedb_id.tv` 7 152, `themoviedb_id.movie` 1 394; nie tv und movie gleichzeitig | Auswertung des Checkouts |
| Schema-Änderung | Das frühere Schema hatte flache Felder (`thetvdb_id`, `themoviedb_id` als Zahl). Das aktuelle Objekt-Schema ist seit ca. Mai/Juni 2026 im Repo (`git log -S` findet den Übergang in den Commits 2026-05-19…06-02). → **Nicht auf alte Feldnamen aus Blogposts verlassen.** | FRIBB `git log`; README |
| Saisonlogik | `season.tvdb` fehlt, wenn Anime-Lists `defaulttvdbseason="a"` (absolut) hat oder `tvdbid="movie"`. Ein **Fehlen bedeutet also „absolut/keine Staffel"**, nicht −1 (0 Einträge mit negativer Staffel; 76 Einträge mit `tvdb_id`, aber ohne `season.tvdb`, z. B. One Piece, Cardcaptor Sakura). `season: 0` = Specials/Movies/OVAs innerhalb der TVDB-Serie | FRGEN `src/main/java/.../models/AnimeItem.java` Z. 153–169; Auswertung |
| Index | `indices/themoviedb_index.json`: Keys `"movie:<id>"` / `"tv:<id>"` → `{"anime-list": [Array-Index]}`. Es gibt **keinen** `tvdb_index.json` (TVDB-Lookup selbst indizieren) | Checkout (`movie:128` → `[6]`, `tv:37854` → `[63]`) |
| Quellen | cedya77/anime-offline-database + Anime-Lists `anime-list-full.xml` | FRIBB `README.md`; FRGEN `Constants.java` Z. 11 |
| Update-Frequenz | Kein Workflow im Repo. Commits „automated list update" etwa **wöchentlich** (dienstags ~18:00 CET: 11-24, 11-17, 11-12, 11-03, 10-27, …) | FRIBB `git log` |
| Lizenz | **Keine LICENSE-Datei**, keine Lizenzangabe im README (auch FRGEN ohne LICENSE) → **rechtlicher Status unbelegt**. Die Lizenzen der Upstream-Quellen (Anime-Lists, anime-offline-database) wurden nicht geprüft | Checkout (`ls`, `grep -i licen README.md` ohne Treffer) |

Beispiele (aus dem Checkout):

```json
{"type":"MOVIE","anidb_id":7,"anilist_id":164,"mal_id":164,"imdb_id":["tt0119698"],
 "themoviedb_id":{"movie":[128]}}
{"type":"TV","anidb_id":69,"mal_id":21,"imdb_id":["tt0388629"],"themoviedb_id":{"tv":37854},"tvdb_id":81797}
{"type":"TV","anidb_id":10846,"mal_id":27655,"themoviedb_id":{"tv":61259},"tvdb_id":279827,
 "season":{"tvdb":1,"tmdb":1},"episode_offset":{"tvdb":12,"tmdb":12}}
{"type":"MOVIE","anidb_id":7439,"imdb_id":["tt1754177","tt2048804","tt2423504"],
 "themoviedb_id":{"movie":[73529,73530,122662]}}
```
(Attack on Titan, TVDB 267440: 11 AniDB-Einträge mit Staffeln 0–4 und Offsets 12/16/28, darunter `MOVIE`/`OVA` mit `season.tvdb: 0`.)

### B.3 Empfehlung: „Ist dieser TMDB-Film bzw. diese TVDB-Serie ein Anime?"

1. **Fribb `anime-list-mini.json`** als Primärquelle, beim Start bzw. wöchentlich mit ETag/`If-None-Match` laden und daraus zwei Sets bauen:
   - `animeTvdbIds = {e.tvdb_id}` für Sonarr-Lookups (`tvdb:<id>`),
   - `animeTmdbMovieIds = ⋃ e.themoviedb_id.movie` für Radarr-Lookups (`tmdb:<id>`),
   - optional `animeTmdbTvIds = {e.themoviedb_id.tv}`.

   Begründung: Nur Fribb enthält TMDB-Movie-IDs (1 394 Einträge). Kometa hat aktuell **keine einzige** TMDB-ID (siehe B.1).
2. **Kometa** nur, wenn ausschließlich TVDB-Serien geprüft werden. Vorteile: MIT-Lizenz, häufigere Updates, kleiner (1,7 MB). Kometa kodiert absolute Nummerierung als `tvdb_season: -1`.
3. **Ergänzung / Alternative ohne Mapping-Datei:** Seerr selbst erkennt Anime am **TMDB-Keyword 210024** (`ANIME_KEYWORD_ID`, SEERR `server/api/themoviedb/constants.ts` Z. 1). Es nutzt das, um `seriesType` auf `animeSeriesType ?? 'anime'` zu setzen und Anime-Root-Folder/-Profil/-Tags zu wählen (SEERR `server/subscriber/MediaRequestSubscriber.ts` Z. 668–693; `seriesType` wird im addSeries-Payload mitgeschickt, Z. 810). → Für Sonarr-Requests sieht AniSeerr also direkt `seriesType: "anime"` im POST `/series`. Für Radarr gibt es kein solches Feld; ob Seerr bei Anime-Filmen ein eigenes Profil oder Root-Folder schickt, ist hier **unbelegt** (anderer Rechercheauftrag).
4. Seerr lädt außerdem selbst das Anime-Lists-XML (`https://raw.githubusercontent.com/Anime-Lists/anime-lists/master/anime-list.xml`, SEERR `server/api/animelist.ts` Z. 8–10) und ignoriert dabei TVDB-IDs mit `defaulttvdbseason="0"` (Z. 97–101).

**Staffel-Mapping für Downloads** (AniDB-Teil → TVDB S/E): `tvdbEpisode = anidbEpisode + episode_offset.tvdb` in Staffel `season.tvdb`. Fehlt `season.tvdb` (Fribb) bzw. ist es −1 (Kometa), ist die Nummerierung absolut. Mehrere AniDB-Einträge können auf dieselbe TVDB-Serie und Staffel zeigen (z. B. AoT S3 Teil 1/2 mit Offset 12). Detaillierte `<mapping-list>`-Einträge aus dem Anime-Lists-XML (Episoden-Remapping) fehlen in beiden JSON-Dateien (FRGEN `AnimeItem.java` liest nur `defaulttvdbseason`/`episodeoffset`/`tmdbseason`/`tmdboffset`; KOM Z. 47–58 analog).

---

## C) TMDB API v3 (und TVDB v4) für Lookup-Metadaten

**Hinweis zur Beleglage:** Die offizielle Doku (developer.themoviedb.org) war aus dieser Session nicht erreichbar. Endpunkte und Felder unten sind durch **Seerrs produktiven Code** (SEERR) belegt, der genau diese Calls macht, sowie durch TMDBTS (dort mit `@see`-Links auf die offizielle Doku). Die Doku-URLs sind genannt, aber nicht selbst gelesen.

### C.1 Benötigte Endpunkte

| Zweck | Endpunkt | Wichtige Params | Wichtige Response-Felder | Beleg |
|---|---|---|---|---|
| TVDB-ID → TMDB-TV-ID | `GET /3/find/{external_id}` | `external_source=tvdb_id` (weitere: `imdb_id`, `freebase_mid`, `freebase_id`, `tvrage_id`, `facebook_id`, `twitter_id`, `instagram_id`), `language` | `movie_results[]`, `tv_results[]`, `person_results[]` (bei TMDBTS zusätzlich `tv_episode_results`/`tv_season_results`: **unbelegt**) | SEERR `server/api/themoviedb/index.ts` Z. 980–999, 1042–1057 (`tv_results[0].id`); `interfaces.ts` Z. 84–88; TMDBTS `src/types/find.ts` Z. 8–24. Doku: https://developer.themoviedb.org/reference/find-by-id |
| Seriendetails | `GET /3/tv/{id}` | `language`, `append_to_response=external_ids,keywords,…` (Seerr nutzt `aggregate_credits,credits,external_ids,keywords,videos,content_ratings,watch/providers`; für Scans `keywords,external_ids`) | `id`, `name`, `original_name`, `first_air_date`, `status`, `number_of_seasons`, `number_of_episodes`, `episode_run_time[]`, `genres[]`, `networks[]`, `original_language`, `seasons[]` = `{id, air_date, episode_count, name, overview, poster_path, season_number}`, `external_ids` (`imdb_id`, `tvdb_id`, …), `keywords.results[]` | SEERR `index.ts` Z. 146–149, 395–425; `interfaces.ts` Z. 119–128 (ExternalIds), 226–234 (Season), 236–311 (TvDetails). Doku: https://developer.themoviedb.org/reference/tv-series-details |
| Episoden einer Staffel | `GET /3/tv/{id}/season/{n}` | `language`, `append_to_response=external_ids` | `episodes[]` = `{id, air_date (nullable), episode_number, name, overview, season_number, show_id, still_path, vote_average, …}` | SEERR `index.ts` Z. 517–521; `interfaces.ts` Z. 212–224, 405–411. Doku: https://developer.themoviedb.org/reference/tv-season-details |
| Externe IDs einer Serie | `GET /3/tv/{id}/external_ids` (oder per `append_to_response`) | – | `imdb_id`, `tvdb_id`, `tvrage_id`, … | TMDBTS `src/endpoints/tv-shows.ts` Z. 168–171; SEERR `interfaces.ts` Z. 119–128. Doku: https://developer.themoviedb.org/reference/tv-series-external-ids |
| Filmdetails | `GET /3/movie/{id}` | `language`, `append_to_response=external_ids,keywords,release_dates,…` | `id`, `title`, `original_title`, `release_date`, `runtime?`, `imdb_id?`, `status`, `original_language`, `genres[]`, `belongs_to_collection?`, `release_dates`, `keywords.keywords[]` (**bei Filmen `keywords`, bei TV `results`**) | SEERR `index.ts` Z. 328–344; `interfaces.ts` Z. 140–206. Doku: https://developer.themoviedb.org/reference/movie-details |
| Alternativtitel Film | `GET /3/movie/{id}/alternative_titles` | optional `country` (**unbelegt**) | `{id, titles: [{iso_3166_1, title, type}]}` | TMDBTS `src/types/credits.ts` Z. 47–63 (`@see …/movie-alternative-titles`) |
| Alternativtitel TV | `GET /3/tv/{id}/alternative_titles` | – | Laut einem Live-Beispiel in einem TMDB-Forum ist das Wrapper-Key **`results`** (nicht `titles`), `type` oft `""`. TMDBTS typisiert es fälschlich gleich wie den Film → **Wrapper-Key teilweise unbelegt, defensiv beide lesen** | TMDBTS `tv-shows.ts` Z. 72–82; Websuche (Forum-/R-Paket-Zitate, Primärquelle nicht abrufbar) |
| Übersetzungen | `GET /3/tv/{id}/translations`, `GET /3/movie/{id}/translations` | – | `{id, translations: [{iso_3166_1, iso_639_1, name, english_name, data: {title/name, overview, …}}]}`. Dass TV im `data`-Objekt `name` statt `title` hat: **unbelegt** | TMDBTS `src/types/index.ts` Z. 218–238; `tv-shows.ts` Z. 263–269 |

Für die Suche nach deutschen Titeln auf AniWorld/s.to gibt es drei Quellen: (a) `name`/`title` mit `language=de-DE`, (b) `translations` mit `iso_639_1 == "de"`, (c) `alternative_titles` mit `iso_3166_1 == "DE"`. Dazu kommen `original_name`/`original_title` (oft Romaji/Japanisch). Seerr fragt TMDB mit seiner Locale-Einstellung (`this.locale = getSettings().main?.locale || 'en'`, SEERR `index.ts` Z. 198). Ein `language`-Parameter im Format `de-DE` oder `de` wird übergeben (Z. 207 ff.). Wann TMDB auf Englisch zurückfällt, wenn die Übersetzung fehlt: **unbelegt** (Seerr lädt bei nicht-englischer Sprache Videos zusätzlich in `en`, Z. 349–359; das deutet auf ein sprachspezifisches Fallback-Problem hin).

### C.2 Auth

- **v3 `api_key` als Query-Parameter:** Seerr nutzt das so, mit einem **fest eingebauten Key**: `super('https://api.themoviedb.org/3', { api_key: '431a8708161bcd1f1fbe7536137e61ed' }, …)` (SEERR `server/api/themoviedb/index.ts` Z. 185–196). Seerr braucht also vom Nutzer keinen TMDB-Key. Ob AniSeerr diesen Key (aus einem MIT-Projekt) wiederverwenden darf, hängt von den TMDB-Nutzungsbedingungen ab: **unbelegt / nicht empfohlen ohne Prüfung**. Ein eigener (kostenloser) Key ist sauberer.
- **Bearer „API Read Access Token":** TMDBTS sendet `Authorization: Bearer <token>` an v3-Endpunkte (`src/api.ts` Z. 18–25). Laut Websuche-Zusammenfassung der offiziellen Seite https://developer.themoviedb.org/docs/authentication-application ist das die Default-Methode, ein Token funktioniert für v3 und v4, und beide Methoden geben denselben Zugriff. Primärtext nicht gelesen → **teilweise unbelegt**.
- Empfehlung: Beide Formen unterstützen (Key mit 32 Hex-Zeichen → `api_key`, JWT → Bearer). Den Key bzw. das Token ebenfalls in Logs maskieren.

### C.3 Rate Limits

- Seerr drosselt clientseitig auf `maxRequests: 20, maxRPS: 50` (SEERR `index.ts` Z. 192–195, via `axios-rate-limit`, `server/api/externalapi.ts` Z. 48–52) und cacht Antworten (`nodeCache`, TTL z. B. 43200 s für Movie-Details, Z. 344).
- Laut Websuche (TMDB-Forum-Antworten von Mitarbeitern, Drittanbieter-Doku) wurde das alte Limit von 40 Requests/10 s im Dezember 2019 abgeschafft. Heute gilt eine weiche Grenze von etwa 40 Requests/s, darüber gibt es HTTP 429. Die offizielle Seite https://developer.themoviedb.org/docs/rate-limiting wurde **nicht gelesen → unbelegt**. Empfehlung: Responses cachen, 429 mit Backoff behandeln, konservativ ≤ 20 req/s.

### C.4 Ablauf für AniSeerr-Lookups

- **Sonarr `GET /api/v3/series/lookup?term=tvdb:<id>`:** `GET /find/<tvdbId>?external_source=tvdb_id` → `tv_results[0].id` → `GET /tv/<tmdbId>?append_to_response=external_ids,keywords,alternative_titles,translations&language=de-DE` → Staffeln aus `seasons[]` (`season_number`, `episode_count`, `air_date`). Episoden bei Bedarf über `/tv/<id>/season/<n>`. Das entspricht Seerrs `getShowByTvdbId` (SEERR `index.ts` Z. 1042–1088). Wichtig: TMDB-Staffelstruktur ≠ TVDB-Staffelstruktur, gerade bei Anime (vgl. Fribb `season.tvdb` vs. `season.tmdb`). Die Fake-Sonarr-Antwort spricht TVDB-Semantik.
- **Radarr `GET /api/v3/movie/lookup?term=tmdb:<id>`:** direkt `GET /movie/<id>?append_to_response=external_ids,alternative_titles,translations,release_dates&language=de-DE`.
- Wie viele Unterressourcen `append_to_response` maximal kombinieren kann (oft „20" genannt): **unbelegt**.

### C.5 TVDB v4 als Alternative

- Offizielles README: zwei Zugangsmodelle, „negotiated license model" für Firmen und „user-subscription model". Direkter Endnutzer-Zugriff erfordert entweder einen Vertrag („generally requiring attribution") oder einen „subscriber-supported API key that requires that each of your users has a $12/year TheTVDB subscription" (TVDB4 `README.md` Z. 2, 39). Die API-Keys entstehen im Dashboard (Z. 4).
- Auth: `POST /login` mit `apikey` (+ optional `pin` des Abonnenten) liefert ein Bearer-Token, das einen Monat gültig ist (TVDB4 `docs/swagger.yml` Z. 7, 17–30).
- Seerr nutzt TVDB v4 mit eingebautem Projekt-Key (`apiKey: 'd00d9ecb-…'`, optional Nutzer-PIN), Base `https://api4.thetvdb.com/v4`, Throttle 20/50 (SEERR `server/api/tvdb/index.ts` Z. 28–32, 113–121).
- Fazit: TVDB ist für ein selbst gehostetes Projekt nur mit eigenem lizenziertem Key oder per User-Abo/PIN nutzbar. Ob ein Hobby-/Open-Source-Key kostenlos genehmigt wird, ist **unbelegt** (laut Websuche gibt es eine Freistufe „<$50k revenue, free with attribution", aber nur aus einem Aggregator). **TMDB ist für AniSeerr die einfachere Wahl.** TVDB nur dann, wenn exakte TVDB-Staffel- und Episodenlisten gebraucht werden.

---

## Unbelegt / offene Fragen

1. Wie echte Xtream-Panels auf falsche Credentials antworten (HTTP-Status, `auth: 0`, leeres `user_info`?), und was beim Überschreiten von `max_connections` passiert.
2. Ob Download-URLs zuverlässig `Range` unterstützen und ob Redirects auf CDN-Hosts mit Token üblich sind (DISP zeigt nur, dass beides vorkommen kann).
3. Wie verbreitet `tmdb`/`tmdb_id` in `get_vod_streams`/`get_series` ist. In den Testdaten von 2018 fehlt es ganz. Bei AniWorld-/Anime-Providern ist die Abdeckung unbekannt, deshalb wird ein Fallback über Titel + Jahr gebraucht.
4. Inhalt und Verlässlichkeit von `get_series_info.seasons[]` sowie Paging-Parameter (`params[offset]`).
5. Lizenz von Fribb/anime-lists (keine LICENSE-Datei) und der Upstream-Listen.
6. Offizielle TMDB-Doku (Auth-Details, Rate Limits, `append_to_response`-Limit, Wrapper-Key von TV-`alternative_titles`, `data.name` vs. `data.title` in TV-Translations). Zum Prüfen muss `developer.themoviedb.org` in den Netzwerkeinstellungen der Session freigegeben werden.
7. Ob AniSeerr Seerrs eingebauten TMDB-Key mitbenutzen darf. Empfehlung: eigenen Key verlangen.
8. TVDB-Freistufe für Open-Source-Projekte (nur über Aggregator erwähnt).
9. Ob Seerr Radarr-Requests für Anime-Filme besonders kennzeichnet (für Sonarr belegt: `seriesType`).
