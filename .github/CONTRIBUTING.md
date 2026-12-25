# Mitwirken

Issues und Pull Requests sind willkommen, auf Deutsch oder Englisch. / Issues and pull requests are welcome in German or English.

## Issues

Fehler, Vorschläge und Fragen bitte über die [Vorlagen](https://github.com/Yezun-hikari/AniSeerr/issues/new/choose) melden. Sicherheitslücken nicht öffentlich melden, siehe [SECURITY.md](SECURITY.md).

## Pull Requests

Bei größeren Änderungen bitte vorher ein Issue öffnen, damit der Ansatz geklärt ist.

1. Repository forken und einen Branch von `main` anlegen.
2. Entwicklungsumgebung wie in der [README](../README.md#entwicklung) einrichten (Node.js ab 22.13).
3. Änderung umsetzen und Tests ergänzen. Unit-Tests liegen als `*.test.ts` neben dem Code.
4. Vor dem Push prüfen, was auch die CI prüft:

   ```bash
   npm run typecheck
   npm run lint
   npm test
   npm run build
   ```

5. Pull Request gegen `main` öffnen.

Commit-Nachrichten sind auf Englisch und folgen [Conventional Commits](https://www.conventionalcommits.org), z. B. `fix(aniworld): trust downloader status when the file is not found`.

Aufbau und Entwurfsentscheidungen stehen in [docs/PLAN.md](../docs/PLAN.md).
