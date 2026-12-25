<div align="center">

<img src="docs/images/logo.svg" width="88" height="88" alt="">

# AniSeerr

Verbindet [Seerr](https://github.com/seerr-team/seerr) mit Xtream-Codes-Accounts und dem [AniWorld-Downloader](https://github.com/phoenixthrush/AniWorld-Downloader).

[![Release](https://img.shields.io/github/v/tag/Yezun-hikari/AniSeerr?label=Release&color=6d5dfc)](https://github.com/Yezun-hikari/AniSeerr/releases)
[![Build](https://github.com/Yezun-hikari/AniSeerr/actions/workflows/docker-publish.yml/badge.svg?branch=main)](https://github.com/Yezun-hikari/AniSeerr/actions/workflows/docker-publish.yml)
[![Lizenz](https://img.shields.io/github/license/Yezun-hikari/AniSeerr?label=Lizenz&color=6d5dfc)](LICENSE)

[Installation](#installation) · [Seerr einrichten](#seerr-einrichten) · [Konfiguration](#konfiguration) · [Pfade und Dateien](#pfade-und-dateien) · [Entwicklung](#entwicklung)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/aktivitaet-dark.png">
  <img src="docs/images/aktivitaet-light.png" width="820" alt="Aktivitätsseite von AniSeerr mit laufenden, wartenden und fertigen Downloads">
</picture>

</div>

## Überblick

AniSeerr stellt die APIs von Sonarr (Serien) und Radarr (Filme) nach. Seerr bindet es wie gewöhnliche Server ein, mit Requests, einzelnen Staffeln, Download-Fortschritt, Verfügbarkeitsstatus und Löschen.

Gesucht wird in fester Reihenfolge:

1. **Xtream Codes:** Filme und Serien aus dem VOD-Katalog, abgeglichen über die TMDB-ID. AniSeerr lädt die Datei selbst herunter, es entstehen keine `.strm`-Dateien.
2. **AniWorld-Downloader** (ab v5): Anime über AniWorld, andere Serien und Filme über die übrigen Seiten mit einstellbarer Priorität.

Torrents werden nicht verwendet, und es werden keine Daten hochgeladen.

### Funktionen

- Status und Verlauf für jeden Film und jede Episode in der Web-Oberfläche
- Neue Suche bei nicht gefundenen Titeln alle 12 Stunden, bis zu 14 Tage lang
- Bis zu drei automatische Versuche bei fehlgeschlagenen Downloads
- Neue Episoden überwachter Serien werden alle 6 Stunden nachgeholt
- Zuordnungen lassen sich von Hand korrigieren, auch mit Staffel-Mapping
- Sprachreihenfolge getrennt für Anime, Serien und Filme, mit Ausnahmen pro Seerr-Nutzer
- Sprachwahl pro Request über das Quality Profile in Seerr
- E-Mail, wenn ein Download endgültig fehlschlägt oder ein Titel nicht eindeutig gefunden wird (optional)
- Docker-Image für `linux/amd64` und `linux/arm64`, also auch für den Raspberry Pi

## Installation

Benötigt werden Docker mit Compose, ein laufendes Seerr und Jellyfin, ein [TMDB-API-Key](https://www.themoviedb.org/settings/api) sowie mindestens eine der beiden Quellen.

**1. Compose-Datei herunterladen**

```bash
curl -O https://raw.githubusercontent.com/Yezun-hikari/AniSeerr/main/docker-compose.yml
```

**2. Datei anpassen**

| Eintrag | Anpassung |
|---|---|
| `ADMIN_PASSWORD` | Eigenes Passwort für die Web-Oberfläche |
| `SESSION_SECRET` | Zufälliger Wert, z. B. aus `openssl rand -hex 32` |
| `TMDB_API_KEY` | Eigener TMDB-Key |
| `user` | Besitzer der Bibliotheksordner (`id -u` und `id -g`), damit AniSeerr dort schreiben darf |
| `volumes` | Host-Pfade der Jellyfin-Bibliotheken und des Download-Ordners vom AniWorld-Downloader |
| `ANIWORLD_URL` | Adresse des AniWorld-Downloaders, falls er nicht unter `http://aniworld:8080` erreichbar ist |

Die Compose-Datei startet nur AniSeerr. Der AniWorld-Downloader muss separat laufen. Der Hostname `aniworld` funktioniert nur, wenn sein Container so heißt und im selben Docker-Netz ist.

**3. Starten**

```bash
docker compose up -d
```

Die Oberfläche ist danach unter `http://<IP>:5010` erreichbar.

**4. Quellen eintragen**

- **AniWorld-Downloader:** In dessen Oberfläche unter *Settings → API Keys* einen Key mit Scope `write` anlegen und in AniSeerr unter *Einstellungen → AniWorld-Downloader* eintragen.
- **Xtream:** Zugangsdaten unter *Einstellungen → Xtream* eintragen und die Verbindung testen. Den Kategorien kann dort eine Sprache zugeordnet werden. Ohne Zuordnung gelten sie als „German Dub“, mit „ignorieren“ werden sie übersprungen.

## Seerr einrichten

In Seerr unter *Settings → Services* je einen Sonarr- und einen Radarr-Server anlegen:

| Feld | Sonarr | Radarr |
|---|---|---|
| Default Server | an | an |
| Hostname or IP Address | `aniseerr` oder IP des Hosts | `aniseerr` oder IP des Hosts |
| Port | `5010` | `5010` |
| Use SSL | aus | aus |
| API Key | siehe unten | siehe unten |
| URL Base | `/sonarr` | `/radarr` |
| Quality Profile | `Any` | `Any` |
| Root Folder | `/media/tv` | `/media/movies` |
| Anime Quality Profile | `Any` | |
| Anime Root Folder | `/media/anime` | |
| Season Folders | an | |
| Minimum Availability | | `Released` |
| Tag Requests | an | an |
| Enable Scan | an | an |

Der API-Key steht in AniSeerr unter *Einstellungen → Seerr-Anbindung*. Der Hostname `aniseerr` funktioniert nur, wenn beide Container im selben Docker-Netz sind. Profile und Ordner erscheinen erst nach einem Klick auf **Test**.

> [!IMPORTANT]
> Die URL Base muss genau `/sonarr` bzw. `/radarr` lauten, ohne Schrägstrich am Ende. Sonst meldet Seerr „Failed to connect“.

Über *Tag Requests* erkennt AniSeerr, wer etwas angefragt hat. Das ist für die Sprach-Ausnahmen pro Nutzer nötig.

### Sprache pro Request

Nutzer wählen die Sprache im Request-Dialog von Seerr unter *Advanced* als Quality Profile. Dafür brauchen sie in Seerr die Berechtigung für erweiterte Requests.

| Quality Profile | Bedeutung |
|---|---|
| `Any` | Eingestellte Sprachreihenfolge mit den Ausnahmen pro Nutzer |
| `German Dub`, `German Sub`, `English Sub`, `English Dub` | Nur diese Sprache, ohne Ausweichen auf eine andere |

Gibt es einen Titel nicht in der gewählten Sprache, gilt er als nicht gefunden. Xtream-Kategorien ohne Zuordnung zählen als „German Dub“, anderssprachige Kategorien sollten deshalb zugeordnet sein. Nach einem Update kann es etwa eine Stunde dauern, bis Seerr neue Profile anzeigt.

### Verfügbarkeit schneller anzeigen

Seerr prüft Sonarr und Radarr standardmäßig nur einmal am Tag. Unter *Settings → Jobs & Cache* lassen sich *Sonarr Scan* und *Radarr Scan* häufiger ausführen, z. B. alle 15 Minuten. Unabhängig davon setzt der *Jellyfin Recently Added Scan* den Status, sobald Jellyfin die Datei kennt.

## Konfiguration

Fast alles lässt sich in der Web-Oberfläche einstellen. Umgebungsvariablen haben Vorrang, werden nicht in der Datenbank gespeichert und sind in der Oberfläche gesperrt. Eine Ausnahme sind die drei Bibliothekspfade, die nur beim ersten Start übernommen werden.

| Variable | Standard | Bedeutung |
|---|---|---|
| `ADMIN_PASSWORD` | leer | Passwort der Web-Oberfläche. Leer bedeutet kein Login. |
| `SESSION_SECRET` | zufällig | Signiert das Login-Cookie. Ohne festen Wert endet die Anmeldung bei jedem Neustart. |
| `ARR_API_KEY` | generiert | API-Key für Seerr |
| `TMDB_API_KEY` | | TMDB-Key (v3) oder Read Access Token (v4) |

<details>
<summary><b>Alle weiteren Variablen</b></summary>

| Variable | Standard | Bedeutung |
|---|---|---|
| `XTREAM_URL` | | Adresse des Xtream-Servers |
| `XTREAM_USERNAME`, `XTREAM_PASSWORD` | | Zugangsdaten für Xtream |
| `ANIWORLD_URL` | | Adresse des AniWorld-Downloaders |
| `ANIWORLD_API_KEY` | | API-Key mit Scope `write` |
| `ANIWORLD_DOWNLOAD_PATH` | `/downloads/aniworld` | Pfad, unter dem AniSeerr den Standardordner des Downloaders sieht |
| `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | | SMTP-Zugang. Port, TLS und Aktivierung werden in der Oberfläche eingestellt. |
| `NOTIFY_EMAIL_TO` | | Empfänger der E-Mails, mehrere durch Komma getrennt |
| `MOVIES_PATH` | `/media/movies` | Ordner für Filme |
| `TV_PATH` | `/media/tv` | Ordner für Serien |
| `ANIME_PATH` | `/media/anime` | Ordner für Anime |
| `PORT` | `5010` | HTTP-Port |
| `DATA_DIR` | `/data` | Ordner der SQLite-Datenbank |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` oder `error` |

</details>

### Umgang mit Zugangsdaten

Passwörter und API-Keys werden in den Logs maskiert. Die Oberfläche zeigt bei gespeicherten Zugangsdaten nur, ob sie gesetzt sind; der API-Key für Seerr lässt sich dort anzeigen. In der Oberfläche eingegebene Werte liegen im Klartext in `/data/aniseerr.db` (Dateirechte `0600`). Wer das vermeiden möchte, setzt sie als Umgebungsvariable.

## Pfade und Dateien

Die beiden Quellen werden unterschiedlich behandelt:

| | Xtream | AniWorld-Downloader |
|---|---|---|
| Speicherort | Root-Folder von AniSeerr | Ordner des Downloaders |
| Benennung | durch AniSeerr, passend für Jellyfin | durch den Downloader |
| Löschen über Seerr mit Dateien | Datei wird gelöscht | Nur der Eintrag wird entfernt, die Datei bleibt |

Xtream-Dateien landen in dieser Struktur:

```text
/media/movies/Titel (Jahr) [tmdbid-…]/Titel (Jahr).mkv
/media/tv/Titel (Jahr) [tvdbid-…]/Season 01/Titel S01E01.mkv
```

### Ordner des AniWorld-Downloaders einbinden

AniSeerr verschiebt, kopiert, benennt und löscht die Dateien des Downloaders nie. Es prüft nur, ob sie vorhanden sind, deshalb reicht Lesezugriff:

```yaml
volumes:
  # Standardordner des Downloaders (dort /app/Downloads)
  - /srv/downloads/aniworld:/downloads/aniworld:ro
  # Custom Path, mit demselben Zielpfad wie im Container des Downloaders
  - /srv/media/anime-aw:/media/anime-aw:ro
```

Custom Paths unterhalb von `/app/Downloads` rechnet AniSeerr automatisch um. In Jellyfin müssen die Ordner des Downloaders ebenfalls als Bibliothek eingetragen sein.

Findet AniSeerr eine Datei nicht, etwa weil der Ordner nicht eingebunden ist, verlässt es sich auf den Status des Downloaders. Seerr zeigt den Titel dann trotzdem als verfügbar an, allerdings mit Größe 0 und ohne Prüfung der IMDb-ID.

### Eigener Ordner pro Seite

Ist in AniSeerr keine Custom-Path-ID eingetragen, gilt der erste Custom Path, bei dem die jeweilige Seite im Downloader unter *Default for sites* steht. So lassen sich z. B. Anime und Serien trennen. Gibt es keinen passenden Eintrag, wird der Standardordner verwendet. Eine fest eingetragene ID gilt für alle Seiten.

## Bekannte Grenzen

- Der AniWorld-Downloader meldet nur die aktuelle Episode und keine Dateigröße. Der Fortschritt in Seerr ist dort geschätzt.
- Seerr verwendet die Staffeln von TMDB. Teilt eine Quelle sie anders auf, was bei Anime häufig vorkommt, ist ein Staffel-Mapping nötig. Eine TMDB-Staffel lässt sich dabei nicht auf zwei Staffeln der Quelle verteilen.
- Xtream-Einträge ohne TMDB-ID werden nur bei gleichem Titel und Jahr automatisch zugeordnet.
- Qualitätsstufen werden nicht unterschieden, die Quality Profiles dienen nur der Sprachwahl.
- Die gewählte Sprache gilt für den ganzen Film bzw. die ganze Serie und steht mit dem ersten Request fest, weil Seerr bei späteren Requests kein neues Profil schickt. Zum Ändern muss der Titel in Seerr entfernt („Remove from Sonarr/Radarr“) und neu angefragt werden. Dabei werden bereits geladene Xtream-Dateien des Titels gelöscht.

Weitere Einschränkungen und bisher nicht getestete Fälle stehen in [docs/OFFENE-PUNKTE.md](docs/OFFENE-PUNKTE.md).

## Entwicklung

Voraussetzung ist Node.js ab Version 22.13.

```bash
npm ci
npm run build
DATA_DIR=./data npm run dev
```

| Befehl | Zweck |
|---|---|
| `npm run dev` | Server starten, Neustart bei Änderungen |
| `npm run build` | Server und Web-Oberfläche bauen |
| `npm run typecheck` | Typen prüfen |
| `npm run lint` | ESLint ausführen |
| `npm test` | Unit- und Integrationstests |
| `npm run test:e2e` | Test gegen eine echte Seerr-Instanz in Docker |

Architektur und API-Recherche sind in [docs/PLAN.md](docs/PLAN.md) und [docs/research](docs/research) dokumentiert, die Ergebnisse des E2E-Tests im [E2E-Bericht](docs/review/e2e-report.md).

Fehler und Vorschläge bitte als [Issue](https://github.com/Yezun-hikari/AniSeerr/issues/new/choose) melden. Hinweise für Pull Requests stehen in [CONTRIBUTING.md](.github/CONTRIBUTING.md).

## Lizenz

[MIT](LICENSE)

Metadaten stammen von [TMDB](https://www.themoviedb.org), die Anime-Zuordnung von [Fribb/anime-lists](https://github.com/Fribb/anime-lists). AniSeerr wird von TMDB weder unterstützt noch zertifiziert. Der Screenshot zeigt Demodaten mit freien Filmen der [Blender Foundation](https://studio.blender.org/films/).
