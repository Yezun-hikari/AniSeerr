# AniSeerr

AniSeerr gibt sich gegenüber [Seerr](https://github.com/seerr-team/seerr) als **Sonarr** (Serien) und **Radarr** (Filme) aus. Seerr bindet es wie normale *arr-Server ein und nutzt alles, was es mit echten Servern auch kann: Requests, einzelne Staffeln, Download-Fortschritt, „Verfügbar“-Status und Löschen.

Die Dateien kommen aus zwei Quellen, in fester Reihenfolge:

1. **Xtream-Codes-Account** (VOD-Filme und -Serien): Abgleich über die TMDB-ID, die Datei wird echt heruntergeladen (keine `.strm`).
2. **[AniWorld-Downloader](https://github.com/phoenixthrush/AniWorld-Downloader)** (v5+) über seine JSON-API: Anime über AniWorld, Serien und Filme über die übrigen Seiten mit einstellbarer Priorität.

Keine Torrents, nichts, was Daten hochlädt.

Xtream-Downloads legt AniSeerr Jellyfin-gerecht in die Bibliothek (`Titel (Jahr) [tmdbid-…]/Titel (Jahr).mkv`, `Titel (Jahr) [tvdbid-…]/Season 01/Titel S01E01.mkv`). Dateien des AniWorld-Downloaders bleiben dagegen genau dort, wo der Downloader sie ablegt: AniSeerr verschiebt, kopiert, benennt und löscht sie nie (siehe [AniWorld-Downloader: Pfade und Dateien](#aniworld-downloader-pfade-und-dateien)).

## Funktionen

- Fake-Sonarr (`/sonarr`) und Fake-Radarr (`/radarr`) mit der API v3, die Seerr verwendet.
- Zustandsmaschine pro Film bzw. Episode: angefragt → sucht → gefunden / nicht gefunden → in Warteschlange → lädt → importiert / fehlgeschlagen. Sichtbar in der Web-UI und als Queue an Seerr gemeldet.
- Automatische Wiederholung: „nicht gefunden“ wird alle 12 h neu gesucht (bis 14 Tage), Fehler bis zu 3× mit Pause.
- Manuelle Korrektur falscher Zuordnungen (Kandidatenliste, Xtream-ID oder AniWorld-URL, Staffel-Mapping) und Retry.
- Anime-Erkennung über IDs: Seerrs `seriesType: anime` und die [Fribb/anime-lists](https://github.com/Fribb/anime-lists)-Liste. Metadaten (Staffeln, Episoden, deutsche Titel) aus der TMDB-API.
- Globale Sprachpräferenzen für Anime, Serien und Filme mit Fallback, Ausnahmen pro Seerr-Nutzer.
- Seiten-Priorität per Drag & Drop.
- Optionale E-Mail-Benachrichtigung (SMTP), wenn ein Download endgültig fehlschlägt oder nicht gefunden bzw. mehrdeutig ist (zusammengefasst pro Minute, mit Testmail-Knopf).
- Web-UI mit Login, SQLite-Datenbank, Docker-Image für `linux/amd64` und `linux/arm64` (Raspberry Pi).

## Installation (Docker Compose)

Voraussetzungen: Docker mit Compose, laufendes Seerr und Jellyfin, ein [TMDB-API-Key](https://www.themoviedb.org/settings/api).

1. `docker-compose.yml` aus diesem Repo herunterladen und anpassen:
   - Alle `change-me` ersetzen (z. B. mit `openssl rand -hex 32`).
   - `TMDB_API_KEY` eintragen.
   - Die Host-Pfade unter `volumes:` auf deine Jellyfin-Bibliotheken und das Download-Verzeichnis des AniWorld-Downloaders setzen. Die Pfade **im Container** (`/media/movies`, `/media/tv`, `/media/anime`) sind die Root-Folder, die Seerr später auswählt. Das AniWorld-Verzeichnis wird nur **read-only** eingebunden.
   - `user:` auf den Besitzer deiner Bibliotheksordner setzen (`id -u` / `id -g`), damit AniSeerr dort schreiben darf.
2. Starten:

   ```bash
   docker compose up -d
   ```

3. AniSeerr-UI öffnen: `http://<IP>:5010`, mit `ADMIN_PASSWORD` anmelden.
4. Im **AniWorld-Downloader** (`http://<IP>:8080`) unter *Settings → API Keys* einen Key mit Scope **write** anlegen und in AniSeerr unter *Einstellungen → AniWorld* eintragen (oder per `ANIWORLD_API_KEY`).
5. Optional den Xtream-Account unter *Einstellungen → Xtream* eintragen und mit „Verbindung testen“ prüfen. Unter *Kategorien* den Xtream-Kategorien eine Sprache zuordnen. Kategorien ohne Zuordnung gelten als „German Dub“, „ignorieren“ schließt sie aus.

## In Seerr als Sonarr/Radarr hinzufügen

Den API-Key zeigt AniSeerr unter *Einstellungen → Fake-API-Key* an (oder du setzt ihn fest per `ARR_API_KEY`).

**Seerr → Settings → Services → Add Sonarr Server**

| Feld | Wert |
|---|---|
| Default Server | an |
| Server Name | z. B. `AniSeerr Serien` |
| Hostname or IP Address | `aniseerr` (gleiches Docker-Netz) oder die IP des Pi |
| Port | `5010` |
| Use SSL | aus |
| API Key | Fake-API-Key aus AniSeerr |
| URL Base | **`/sonarr`** |

> **Wichtig:** Die URL Base muss **exakt** `/sonarr` (bzw. `/radarr`) lauten, ohne Schrägstrich am Ende. Seerr übernimmt den Wert unverändert. Mit `/sonarr/` oder leerem Feld schlägt „Test“ mit „Failed to connect“ fehl.

Dann **Test** klicken. Danach erscheinen Quality Profile (`Any`), Root Folder (`/media/tv`, `/media/anime`) und Tags. Wählen:

- Quality Profile: `Any`, Root Folder: `/media/tv`
- Anime Quality Profile: `Any`, Anime Root Folder: `/media/anime`
- Season Folders: an
- **Tag Requests: an.** Damit erkennt AniSeerr den anfragenden Seerr-Nutzer (für Sprach-Ausnahmen pro Nutzer).
- Enable Scan: an

**Seerr → Settings → Services → Add Radarr Server**: genauso, aber **URL Base `/radarr`**, Root Folder `/media/movies`, Minimum Availability `Released`.

### Damit „Verfügbar“ schnell erscheint

Seerr setzt den Status „Verfügbar“ beim *Sonarr Scan* / *Radarr Scan*. Diese Jobs laufen in Seerr standardmäßig nur **einmal täglich** (04:00 / 04:30). Unter **Seerr → Settings → Jobs & Cache** die Häufigkeit von *Radarr Scan* und *Sonarr Scan* z. B. auf alle 15 Minuten stellen. Alternativ setzt der *Jellyfin Recently Added Scan* (alle 5 Minuten) den Status, sobald Jellyfin die Datei sieht. Den Download-Fortschritt fragt Seerr ohnehin jede Minute ab.

## Umgebungsvariablen

Werte aus Umgebungsvariablen haben Vorrang vor der Einstellungsseite. Sie werden **nicht** in die Datenbank geschrieben und sind in der UI gesperrt.

| Variable | Standard | Bedeutung |
|---|---|---|
| `ADMIN_PASSWORD` | *(leer)* | Passwort der Web-UI. Leer = kein Login (Warnung im Log). |
| `SESSION_SECRET` | *(zufällig)* | Signiert das Login-Cookie. Leer = Abmeldung bei jedem Neustart. |
| `ARR_API_KEY` | *(generiert)* | API-Key, den Seerr für `/sonarr` und `/radarr` nutzt. |
| `TMDB_API_KEY` | – | TMDB v3-Key oder v4 Read Access Token (beginnt mit `eyJ`). |
| `XTREAM_URL`, `XTREAM_USERNAME`, `XTREAM_PASSWORD` | – | Xtream-Account (auch in der UI einstellbar). |
| `ANIWORLD_URL`, `ANIWORLD_API_KEY` | – | AniWorld-Downloader-API und Key mit Scope `write`. |
| `ANIWORLD_DOWNLOAD_PATH` | `/downloads/aniworld` | Wo AniSeerr den Standard-Download-Ordner des AniWorld-Downloaders (`/app/Downloads`) sieht (read-only eingebunden, nur zum Prüfen). |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | – | SMTP-Zugang für E-Mail-Benachrichtigungen (auch in der UI einstellbar; Port, TLS und Aktivierung nur dort). |
| `NOTIFY_EMAIL_TO` | – | Empfänger der Benachrichtigungen, mehrere kommagetrennt. |
| `MOVIES_PATH`, `TV_PATH`, `ANIME_PATH` | `/media/movies`, `/media/tv`, `/media/anime` | Root-Folder, die beim ersten Start angelegt werden (später in der UI änderbar). |
| `PORT` | `5010` | HTTP-Port. |
| `DATA_DIR` | `/data` | Ort der SQLite-Datenbank. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. |

### Sicherheit

- Zugangsdaten (Xtream-Passwort, SMTP-Passwort, API-Keys) werden in Logs maskiert, auch in Xtream-URLs (`/movie/<user>/<pass>/…`).
- Die UI gibt gespeicherte Zugangsdaten nie zurück, nur „gesetzt“ / „nicht gesetzt“.
- In der UI eingegebene Zugangsdaten liegen wie bei Sonarr im Klartext in der SQLite-Datei (`/data/aniseerr.db`, Rechte `0600`). Wer das nicht möchte, setzt sie per Umgebungsvariable.

## AniWorld-Downloader: Pfade und Dateien

- **Der Downloader behält seine Pfade und seine Ordnerstruktur.** Er legt die Dateien wie gewohnt ab (Standard `{Titel} ({Jahr}) [imdbid-…]/Season 01/{Titel} S01E001.mkv` in `/app/Downloads` bzw. im gewählten Custom Path). AniSeerr verschiebt, kopiert, benennt und löscht diese Dateien **nie** – weder beim Import noch bei einer falschen Zuordnung noch beim Löschen in Seerr.
- **Import = Eintragen am Ort.** Ist ein Download laut Queue fertig, sucht AniSeerr die Datei und trägt sie mit ihrem Pfad in die Bibliothek ein. Seerr sieht danach `hasFile` / `episodeFileCount` wie bei Xtream.
- **Ordner read-only in AniSeerr einbinden**, damit AniSeerr die Dateien prüfen kann (Datei vorhanden, Größe, IMDb-ID im Ordnernamen):
  - den Standard-Ordner des Downloaders (`/app/Downloads`) unter `/downloads/aniworld` (bzw. `ANIWORLD_DOWNLOAD_PATH`), siehe `docker-compose.yml`;
  - jeden Custom Path des Downloaders **unter demselben Pfad** wie im Downloader-Container (z. B. `- /srv/media/anime-aw:/media/anime-aw:ro`, wenn der Custom Path dort `/media/anime-aw` heißt). Custom Paths unterhalb von `/app/Downloads` werden automatisch auf `ANIWORLD_DOWNLOAD_PATH` umgerechnet.
- **Nicht eingebunden oder Datei nicht gefunden?** Dann vertraut AniSeerr dem Queue-Status des Downloaders (Eintrag fertig, Episode ohne Fehler) und trägt die Episode mit einem Platzhalterpfad `aniworld://<Queue-ID>/<Episoden-URL>` und Größe 0 ein. Seerr zeigt sie trotzdem als verfügbar; die IMDb-Prüfung entfällt. Meldet der Downloader keinen Fehler, gilt der Download immer als erfolgreich.
- **Jellyfin** braucht die Download-Ordner des Downloaders als eigene Bibliotheken (bzw. als zusätzliche Ordner einer Bibliothek), denn dort liegen die AniWorld-Dateien – nicht in den Root-Foldern von AniSeerr.
- **Löschen in Seerr** („Remove from Sonarr/Radarr“, auch mit „Dateien löschen“) entfernt bei AniWorld-Dateien nur den Eintrag in AniSeerr. Die Dateien bleiben liegen; aufräumen geht im Downloader bzw. im Dateisystem. Xtream-Dateien löscht AniSeerr wie bisher.
- **Ordner pro Seite** ([#9](https://github.com/yezun-hikari/AniSeerr/issues/9)): Steht in AniSeerr unter *Einstellungen → AniWorld* der Download-Pfad auf „Standard“, nimmt AniSeerr für jeden Download den ersten Custom Path, dessen **„Default for sites“** im Downloader die Seite enthält, auf der der Titel gefunden wurde (z. B. `aniworld` → Anime-Ordner, `sto` → Serien-Ordner). Ohne Treffer gilt der Standardpfad des Downloaders. Ein in AniSeerr fest gewählter Custom Path gilt dagegen für alle Seiten. Die Liste der Custom Paths wird 5 Minuten zwischengespeichert.

## Wie es funktioniert

1. Seerr genehmigt einen Request und ruft `GET /series/lookup?term=tvdb:<id>` bzw. `/movie/lookup?term=tmdb:<id>` auf. AniSeerr antwortet mit Daten aus TMDB.
2. Seerr legt die Serie bzw. den Film per `POST` an. AniSeerr übernimmt Staffeln, Episoden und Tags und erzeugt einen Job pro Episode bzw. Film.
3. Die Job-Engine sucht zuerst bei Xtream (über die TMDB-ID, ohne ID nur bei exakt gleichem Titel *und* Jahr), dann beim AniWorld-Downloader (Titelsuche, geprüft über Titel und Erscheinungsjahr; nach dem Download zusätzlich über die IMDb-ID im Ordnernamen).
4. Xtream-Dateien lädt AniSeerr selbst (mit Fortsetzen nach Abbruch). AniWorld-Downloads werden an den Downloader übergeben und dessen Queue wird abgefragt.
5. Fertige Xtream-Dateien werden in die Bibliothek verschoben. AniWorld-Dateien bleiben, wo der Downloader sie abgelegt hat, und werden nur mit ihrem Pfad eingetragen. Seerr sieht über `/queue` den Fortschritt und über `hasFile` / `episodeFileCount` die Verfügbarkeit.
6. Löschen in Seerr („Remove from Sonarr/Radarr“) bricht Jobs ab und löscht nur die Dateien, die AniSeerr selbst geladen hat (Xtream). Dateien des AniWorld-Downloaders bleiben erhalten.

Neu ausgestrahlte Episoden überwachter Serien werden alle 6 h nachgeholt.

## Entwicklung

```bash
npm ci
```

```bash
npm run dev
```

```bash
npm run typecheck && npm run lint && npm test
```

```bash
npm run build
```

```bash
npm run test:e2e
```

Der E2E-Test startet eine echte Seerr-Instanz in Docker (siehe `docs/review/e2e-report.md`).

Planung und belegte API-Recherche (Seerr, Sonarr/Radarr, AniWorld-Downloader, Xtream, TMDB) liegen in `docs/PLAN.md` und `docs/research/`.

## Bekannte Grenzen

- Der AniWorld-Downloader meldet nur „Episode x von y“, keine Bytes. Der Fortschritt in Seerr ist für AniWorld-Downloads daher **geschätzt**.
- Seerr verwendet TMDB-Staffeln. Weicht die Staffelaufteilung einer Quelle ab (häufig bei Anime), muss sie in der UI per Staffel-Mapping korrigiert werden.
- Ohne TMDB-ID bei einem Xtream-Eintrag wird nur bei exakt gleichem Titel und Jahr automatisch zugeordnet.
- Qualität wird nicht unterschieden (ein Profil „Any“).

## Lizenz

MIT, siehe [LICENSE](LICENSE).
