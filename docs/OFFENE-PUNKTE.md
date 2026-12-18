# Offene Punkte

Stand: 2026-11-30, nach Phase 4 (Vertragsprüfung `docs/review/contract-review.md`, E2E `docs/review/e2e-report.md`).

## Nicht getestet (nur gegen Nachbauten)

1. **Echter Xtream-Account:** Getestet wurde nur gegen einen nachgebauten Xtream-Server. Offen sind: Verhalten bei falschem Passwort, bei überschrittenem `max_connections`, ob `Range` (Fortsetzen) unterstützt wird, CDN-Weiterleitungen, und wie oft die TMDB-ID im Katalog fehlt. → Beim ersten Einsatz Einstellungen → Xtream → „Verbindung testen“ und einen Film anfragen; Log beobachten.
2. **Echter AniWorld-Downloader:** Getestet gegen einen Nachbau der API (Antwortformate aus dem Quellcode v5.7.0). Nicht abgedeckt: Captchas, Teil-Fehler einzelner Episoden, eigene Download-Pfade (`custom_path_id`, auch die Auswahl pro Seite über `default_sites`, Issue #9 – nur Unit-Tests), Dateinamen anderer Seiten als AniWorld.
3. **arm64-Image auf dem Pi:** Das Image baut für `linux/arm64`, konnte hier aber nicht gestartet werden (kein arm64/QEMU). amd64 läuft. Dateirechte (`user:` in compose) gegen deine Bibliotheksordner nicht geprüft.
4. **Seerr-UI** nur über Seerrs API geprüft, nicht im Browser.
5. **Fehlerpfade im E2E:** „nicht gefunden“, fehlgeschlagene Downloads mit Retry, manuelle Zuordnung und Neustart mitten im Download sind nur in Unit-/Integrationstests abgedeckt, nicht mit echter Seerr-Instanz.
6. **Sprach-Ausnahmen pro Nutzer:** Seerrs Tag wird angelegt und erkannt; dass die Ausnahme die Sprachwahl ändert, ist nur in Unit-Tests geprüft.
7. **4K-Server, mehrere Sonarr/Radarr-Instanzen, Override Rules** in Seerr: nicht getestet.

## Bekannte fachliche Grenzen

8. **Staffelaufteilung bei Anime:** Seerr nutzt TMDB-Staffeln. TMDB führt z. B. Frieren Staffel 1 mit 38 Episoden, AniWorld teilt anders auf. Das Staffel-Mapping in der UI kann ganze Staffeln umlegen und Episoden versetzen, aber **nicht eine TMDB-Staffel auf zwei Quell-Staffeln aufteilen** (z. B. TMDB S1E29 → AniWorld S2E1). → Erweiterung: Mapping pro Episodenbereich.
9. **Fortschritt bei AniWorld geschätzt:** Der Downloader liefert nur „Episode x von y“; Größe in Seerr ist ein Platzhalter (1 GiB pro Episode). Auch Xtream-Downloads zeigen 1 GiB, solange sie noch nicht gestartet sind.
10. **„Verfügbar“-Verzögerung:** hängt von Seerrs Scan-Intervall ab (Standard täglich). README beschreibt, wie man es verkürzt.
11. **Anime-Filme** landen im Film-Root-Folder, weil Seerrs Radarr-Einstellungen keinen Anime-Ordner kennen (Seerr-Verhalten).
12. **Ordner- und Dateinamen** folgen der TMDB-Sprache (Standard `de-DE`, z. B. „Chihiros Reise ins Zauberland (2001)“). Umstellbar über `tmdbLanguage`.
13. **AniWorld-Abbruch einzelner Episoden:** Der Downloader kann nur ganze Queue-Einträge abbrechen. Wird nur ein Teil abgebrochen, merkt AniSeerr sich das im Speicher; nach einem Neustart geht diese Markierung verloren.
14. **URL-Override** in der UI akzeptiert nur aniworld.to, s.to/serienstream und bs.to. Für reine Film-Seiten (megakino usw.) einen Kandidaten aus der Liste wählen.
14a. **AniWorld-Dateien bleiben liegen (PLAN §15):** AniSeerr löscht sie auch bei „Remove from Sonarr/Radarr“ mit Dateien nicht; Aufräumen nur im Downloader/Dateisystem. Ohne read-only eingebundene Downloader-Ordner (oder wenn die Datei nicht gefunden wird) trägt AniSeerr fertige Episoden ungeprüft mit Platzhalterpfad (`aniworld://…`, Größe 0) ein – IMDb-Prüfung und Größe fehlen dann.

## Noch unbelegt (Recherche)

15. Radarr-Statusregel „released 90 Tage nach Kinostart ohne Heim-Release“ im TMDB-Mapping stammt nicht aus dem Radarr-Code. Für Seerr irrelevant (es fragt `hasFile`), aber für die automatische Nachsuche bei Filmen relevant.
16. TMDB-Detailfragen aus `docs/research/xtream-anime-mappings-tmdb.md` (Rate-Limit, Feldnamen bei Alternativtiteln). Die offizielle TMDB-Doku ist jetzt erreichbar; Live-Abruf funktioniert (getestet mit Frieren, Spirited Away).
17. Lizenz der Fribb/anime-lists (kein LICENSE-File). AniSeerr lädt die Liste nur zur Laufzeit herunter, verteilt sie nicht.

## Betrieb

18. Die Umgebung „AniSeerr“ für Claude-Sitzungen hat Zugriff auf TMDB und einen gespeicherten TMDB-Token (für E2E-Tests). Für den Betrieb auf dem Pi brauchst du einen eigenen `TMDB_API_KEY`.
19. Release: Ein Tag `v3.0.0` löst den CI-Build und die Veröffentlichung des Multi-Arch-Images auf ghcr.io aus (Workflow unverändert übernommen, um Typecheck/Lint/arm64-Build erweitert).
