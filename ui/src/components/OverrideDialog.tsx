import { useEffect, useRef, useState } from 'preact/hooks';
import type { ActivityItemDto, CandidateDto, OkDto, OverrideInputDto } from '../../../src/web/dto.ts';
import type { SourceName } from '../../../src/domain/types.ts';
import { api, errorText, notify, run } from '../api.ts';

type Mode = 'candidate' | 'manual';

interface Props {
  item: ActivityItemDto;
  onClose: (changed: boolean) => void;
}

/** "Zuordnung korrigieren": pick a candidate or enter an Xtream ID / AniWorld URL, plus season mapping. */
export function OverrideDialog({ item, onClose }: Props) {
  const ref = useRef<HTMLDialogElement>(null);
  const current = item.override;
  const [source, setSource] = useState<SourceName>(current?.source ?? 'aniworld');
  const [term, setTerm] = useState(item.title);
  const [candidates, setCandidates] = useState<CandidateDto[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [picked, setPicked] = useState<number | null>(null);
  const [mode, setMode] = useState<Mode>('candidate');
  const [manual, setManual] = useState('');
  const seasons = item.kind === 'series' ? item.seasons.map((s) => s.seasonNumber) : [];
  const [seasonMap, setSeasonMap] = useState<Record<string, string>>(() =>
    Object.fromEntries(seasons.map((n) => [String(n), String(current?.seasonMap?.[String(n)] ?? n)])),
  );
  const [offset, setOffset] = useState(String(current?.episodeOffset ?? 0));

  useEffect(() => {
    ref.current?.showModal();
  }, []);

  const search = async () => {
    setSearching(true);
    setSearchError(null);
    setPicked(null);
    try {
      const qs = new URLSearchParams({ term, source });
      setCandidates(await api<CandidateDto[]>('GET', `/media/${item.kind}/${item.id}/candidates?${qs}`));
    } catch (err) {
      setSearchError(errorText(err));
    } finally {
      setSearching(false);
    }
  };

  useEffect(() => {
    void search();
    // re-search when the source changes
  }, [source]);

  const save = async (e: Event) => {
    e.preventDefault();
    const input: OverrideInputDto = { source, seasonMap: null, episodeOffset: 0 };
    if (mode === 'candidate') {
      const c = picked !== null ? candidates?.[picked] : undefined;
      if (!c) return notify('Bitte einen Kandidaten auswählen.', 'error');
      input.ref = c.ref;
    } else if (source === 'xtream') {
      const id = Number(manual);
      if (!Number.isInteger(id) || id <= 0) return notify('Bitte eine gültige Xtream-ID eingeben.', 'error');
      input.xtreamId = id;
    } else {
      if (!/^https?:\/\//.test(manual.trim())) return notify('Bitte eine gültige URL eingeben.', 'error');
      input.url = manual.trim();
    }
    if (item.kind === 'series') {
      const map: Record<string, number> = {};
      for (const [k, v] of Object.entries(seasonMap)) {
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0) return notify(`Ungültige Staffel für TMDB-Staffel ${k}.`, 'error');
        if (n !== Number(k)) map[k] = n;
      }
      input.seasonMap = Object.keys(map).length ? map : null;
      const off = Number(offset);
      if (!Number.isInteger(off)) return notify('Episoden-Versatz muss eine ganze Zahl sein.', 'error');
      input.episodeOffset = off;
    }
    const ok = await run(() => api<OkDto>('PUT', `/media/${item.kind}/${item.id}/override`, input), 'Zuordnung gespeichert');
    if (ok) onClose(true);
  };

  const clear = async () => {
    const ok = await run(() => api<OkDto>('DELETE', `/media/${item.kind}/${item.id}/override`), 'Zuordnung entfernt');
    if (ok) onClose(true);
  };

  return (
    <dialog ref={ref} class="dialog" onClose={() => onClose(false)}>
      <form onSubmit={save}>
        <h2>Zuordnung korrigieren</h2>
        <p class="muted">
          {item.title} {item.year ? `(${item.year})` : ''}
        </p>
        {current && (
          <p class="banner info">
            Aktuell manuell zugeordnet ({current.source}).{' '}
            <button type="button" class="small ghost" onClick={clear}>
              Zuordnung entfernen
            </button>
          </p>
        )}

        <div class="row">
          <label>
            Quelle
            <select value={source} onChange={(e) => setSource(e.currentTarget.value as SourceName)}>
              <option value="xtream">Xtream</option>
              <option value="aniworld">AniWorld-Downloader</option>
            </select>
          </label>
          <div class="segmented">
            <button type="button" class={mode === 'candidate' ? 'active' : ''} onClick={() => setMode('candidate')}>
              Kandidaten
            </button>
            <button type="button" class={mode === 'manual' ? 'active' : ''} onClick={() => setMode('manual')}>
              {source === 'xtream' ? 'Xtream-ID' : 'URL'} eingeben
            </button>
          </div>
        </div>

        {mode === 'candidate' ? (
          <>
            <div class="row">
              <input
                type="search"
                value={term}
                onInput={(e) => setTerm(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void search();
                  }
                }}
              />
              <button type="button" onClick={search} disabled={searching}>
                Suchen
              </button>
            </div>
            {searchError && <p class="error">{searchError}</p>}
            {searching && <p class="muted">Suche …</p>}
            {candidates && !searching && candidates.length === 0 && <p class="muted">Keine Kandidaten gefunden.</p>}
            {candidates && candidates.length > 0 && (
              <ul class="candidates">
                {candidates.map((c, i) => (
                  <li key={i}>
                    <label>
                      <input type="radio" name="cand" checked={picked === i} onChange={() => setPicked(i)} />
                      <span>{c.label}</span>
                      {c.year && <span class="muted small">{c.year}</span>}
                      <span class="muted small">Treffer {Math.round(c.score * 100)} %</span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : (
          <label>
            {source === 'xtream'
              ? item.kind === 'movie'
                ? 'Xtream-Stream-ID'
                : 'Xtream-Serien-ID'
              : 'URL auf der Seite (z. B. https://aniworld.to/anime/stream/…)'}
            <input
              type="text"
              inputMode={source === 'xtream' ? 'numeric' : 'url'}
              value={manual}
              onInput={(e) => setManual(e.currentTarget.value)}
              required
            />
          </label>
        )}

        {item.kind === 'series' && (
          <fieldset>
            <legend>Staffel-Zuordnung</legend>
            <p class="muted small">TMDB-Staffel (wie in Seerr) → Staffel bei der Quelle.</p>
            <table class="table compact">
              <thead>
                <tr>
                  <th>TMDB-Staffel</th>
                  <th>Quelle-Staffel</th>
                </tr>
              </thead>
              <tbody>
                {seasons.map((n) => (
                  <tr key={n}>
                    <td>{n}</td>
                    <td>
                      <input
                        type="number"
                        min={0}
                        value={seasonMap[String(n)] ?? String(n)}
                        onInput={(e) => setSeasonMap({ ...seasonMap, [String(n)]: e.currentTarget.value })}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <label>
              Episoden-Versatz (wird zur TMDB-Episodennummer addiert)
              <input type="number" value={offset} onInput={(e) => setOffset(e.currentTarget.value)} />
            </label>
          </fieldset>
        )}

        <div class="dialog-actions">
          <button type="button" class="ghost" onClick={() => onClose(false)}>
            Abbrechen
          </button>
          <button type="submit" class="primary">
            Speichern
          </button>
        </div>
      </form>
    </dialog>
  );
}
