import type { ComponentChildren } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type {
  ArrKeyDto,
  ConnectionTarget,
  ConnectionTest,
  RootFolderDto,
  SecretKey,
  SettingKey,
  SettingsDto,
  SettingsUpdateDto,
  SettingsValuesDto,
  XtreamCategoryDto,
} from '../../../src/web/dto.ts';
import { ANIWORLD_MOVIE_SITES, ANIWORLD_SERIES_SITES, LANGUAGES, type MediaCategory } from '../../../src/domain/types.ts';
import { api, errorText, notify, run } from '../api.ts';
import { OrderedPicker } from '../components/OrderedPicker.tsx';

type Values = SettingsValuesDto;
/** Secret drafts: undefined = untouched, '' never sent, null = clear, string = new value. */
type SecretDraft = Partial<Record<SecretKey, string | null>>;

const LOCK_HINT = 'über Umgebungsvariable gesetzt';
const KIND_LABEL: Record<MediaCategory, string> = { anime: 'Anime', series: 'Serien', movie: 'Filme' };

function Section({ title, children, id }: { title: string; children: ComponentChildren; id: string }) {
  return (
    <section class="card settings-section" id={id}>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function TestButton({ target, label = 'Verbindung testen' }: { target: ConnectionTarget; label?: string }) {
  const [result, setResult] = useState<ConnectionTest | null>(null);
  const [busy, setBusy] = useState(false);
  const test = async () => {
    setBusy(true);
    setResult(null);
    try {
      setResult(await api<ConnectionTest>('POST', `/test/${target}`));
    } catch (err) {
      setResult({ ok: false, message: errorText(err) });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="test-row">
      <button type="button" onClick={test} disabled={busy}>
        {busy ? 'Teste …' : label}
      </button>
      {result && <span class={result.ok ? 'ok' : 'error'}>{(result.ok ? '✓ ' : '✗ ') + result.message}</span>}
      <span class="muted small">Testet die gespeicherten Werte.</span>
    </div>
  );
}

export function SettingsPage() {
  const [loaded, setLoaded] = useState<SettingsDto | null>(null);
  const [draft, setDraft] = useState<Values | null>(null);
  const [secrets, setSecrets] = useState<SecretDraft>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = () =>
    api<SettingsDto>('GET', '/settings').then(
      (s) => {
        setLoaded(s);
        setDraft(structuredClone(s.values));
        setSecrets({});
      },
      (e) => setError(errorText(e)),
    );
  useEffect(() => void load(), []);

  if (error) return <p class="banner error">{error}</p>;
  if (!loaded || !draft) return <p class="muted">Lade …</p>;

  const locked = (k: SettingKey) => loaded.locked.includes(k);
  const set = <K extends keyof Values>(k: K, v: Values[K]) => setDraft({ ...draft, [k]: v });

  const changes: SettingsUpdateDto = {};
  for (const k of Object.keys(draft) as (keyof Values)[]) {
    if (locked(k)) continue;
    if (JSON.stringify(draft[k]) !== JSON.stringify(loaded.values[k])) (changes as Record<string, unknown>)[k] = draft[k];
  }
  for (const [k, v] of Object.entries(secrets) as [SecretKey, string | null][]) {
    if (v === null || v !== '') changes[k] = v;
  }
  const dirty = Object.keys(changes).length > 0;

  const save = async () => {
    setSaving(true);
    try {
      const s = await api<SettingsDto>('PUT', '/settings', changes);
      setLoaded(s);
      setDraft(structuredClone(s.values));
      setSecrets({});
      notify('Einstellungen gespeichert');
    } catch (err) {
      notify(errorText(err), 'error');
    } finally {
      setSaving(false);
    }
  };

  // ---------------------------------------------------------------- field helpers

  const hintField = ({ k }: { k: SettingKey }) => (locked(k) ? <small class="lock">🔒 {LOCK_HINT}</small> : null);

  const textField = ({ k, label, type = 'text', placeholder }: { k: keyof Values; label: string; type?: 'text' | 'url'; placeholder?: string }) => (
    <label>
      {label}
      <input
        type="text"
        inputMode={type === 'url' ? 'url' : 'text'}
        spellcheck={false}
        value={String(draft[k] ?? '')}
        placeholder={placeholder}
        disabled={locked(k)}
        onInput={(e) => set(k, e.currentTarget.value as never)}
      />
      {hintField({ k: k })}
    </label>
  );

  const numField = ({ k, label, min, max, nullable }: { k: keyof Values; label: string; min?: number; max?: number; nullable?: boolean }) => (
    <label>
      {label}
      <input
        type="number"
        value={draft[k] === null ? '' : String(draft[k])}
        min={min}
        max={max}
        disabled={locked(k)}
        onChange={(e) => {
          const raw = e.currentTarget.value;
          set(k, (raw === '' && nullable ? null : Number(raw)) as never);
        }}
      />
      {hintField({ k: k })}
    </label>
  );

  const checkField = ({ k, label }: { k: keyof Values; label: string }) => (
    <label class="check">
      <input type="checkbox" checked={Boolean(draft[k])} disabled={locked(k)} onChange={(e) => set(k, e.currentTarget.checked as never)} />
      {label}
    </label>
  );

  const secretField = ({ k, label }: { k: SecretKey; label: string }) => {
    const isSet = loaded.secrets[k];
    const d = secrets[k];
    const status = d === null ? 'wird gelöscht' : d ? 'wird geändert' : isSet ? 'gesetzt' : 'nicht gesetzt';
    return (
      <label>
        <span>
          {label} <span class={'pill ' + (isSet && d !== null ? 'ok' : 'muted')}>{status}</span>
        </span>
        {locked(k) ? (
          <>
            <input type="password" value="" disabled placeholder="••••••••" />
            {hintField({ k: k })}
          </>
        ) : (
          <span class="row">
            <input
              type="password"
              autoComplete="new-password"
              value={d ?? ''}
              placeholder={isSet ? 'unverändert lassen' : ''}
              onInput={(e) => setSecrets({ ...secrets, [k]: e.currentTarget.value })}
            />
            {isSet && (
              <button type="button" class="small ghost" onClick={() => setSecrets({ ...secrets, [k]: null })}>
                Löschen
              </button>
            )}
          </span>
        )}
      </label>
    );
  };

  return (
    <section class="settings">
      <div class="toolbar">
        <h2>Einstellungen</h2>
        <nav class="toc">
          {[
            ['s-seerr', 'Seerr'],
            ['s-xtream', 'Xtream'],
            ['s-aniworld', 'AniWorld'],
            ['s-tmdb', 'TMDB'],
            ['s-paths', 'Pfade'],
            ['s-langs', 'Sprachen'],
            ['s-sites', 'Seiten'],
            ['s-email', 'E-Mail'],
            ['s-intervals', 'Intervalle'],
          ].map(([id, l]) => (
            <a key={id} href={`#/einstellungen`} onClick={(e) => {
              e.preventDefault();
              document.getElementById(id!)?.scrollIntoView({ behavior: 'smooth' });
            }}>
              {l}
            </a>
          ))}
        </nav>
      </div>

      <ArrKeySection />

      <Section title="Xtream" id="s-xtream">
        {checkField({ k: 'xtreamEnabled', label: 'Xtream als Quelle verwenden (wird zuerst versucht)' })}
        <div class="grid">
          {textField({ k: 'xtreamUrl', label: 'Server-URL', type: 'url', placeholder: 'http://anbieter.example:8080' })}
          {textField({ k: 'xtreamUsername', label: 'Benutzer' })}
          {secretField({ k: 'xtreamPassword', label: 'Passwort' })}
          {textField({ k: 'xtreamUserAgent', label: 'User-Agent' })}
          {numField({ k: 'xtreamMaxParallel', label: 'Max. parallele Downloads', min: 1, max: 8 })}
          {numField({ k: 'xtreamCatalogRefreshHours', label: 'Katalog aktualisieren alle (Stunden)', min: 1, max: 168 })}
        </div>
        <TestButton target="xtream" />
        <CategoryLanguages
          value={draft.xtreamCategoryLanguages}
          onChange={(v) => set('xtreamCategoryLanguages', v)}
        />
      </Section>

      <Section title="AniWorld-Downloader" id="s-aniworld">
        {checkField({ k: 'aniworldEnabled', label: 'AniWorld-Downloader als Quelle verwenden' })}
        <div class="grid">
          {textField({ k: 'aniworldUrl', label: 'URL', type: 'url', placeholder: 'http://aniworld-downloader:8080' })}
          {secretField({ k: 'aniworldApiKey', label: 'API-Key (Scope write)' })}
          {textField({ k: 'aniworldProvider', label: 'Bevorzugter Hoster', placeholder: 'VOE' })}
          {numField({ k: 'aniworldCustomPathId', label: 'Custom-Path-ID (leer = Standard)', nullable: true })}
          {textField({ k: 'aniworldDownloadPath', label: 'Download-Verzeichnis (aus Sicht von AniSeerr)' })}
        </div>
        <TestButton target="aniworld" />
      </Section>

      <Section title="TMDB" id="s-tmdb">
        <div class="grid">
          {secretField({ k: 'tmdbApiKey', label: 'API-Key (v3)' })}
          {textField({ k: 'tmdbLanguage', label: 'Sprache der Metadaten', placeholder: 'de-DE' })}
        </div>
        <TestButton target="tmdb" />
      </Section>

      <RootFolders />

      <Section title="Sprachen" id="s-langs">
        <p class="muted small">
          Reihenfolge per Drag &amp; Drop: die erste verfügbare Sprache wird genommen. Ausnahmen pro Seerr-Nutzer unter „Nutzer“.
        </p>
        <div class="grid three">
          {(
            [
              ['langAnime', 'Anime'],
              ['langSeries', 'Serien'],
              ['langMovies', 'Filme'],
            ] as const
          ).map(([k, l]) => (
            <div key={k}>
              <h4>{l}</h4>
              <OrderedPicker value={draft[k]} all={LANGUAGES} onChange={(v) => set(k, v)} label={`Sprachen ${l}`} />
            </div>
          ))}
        </div>
      </Section>

      <Section title="Seiten-Priorität (AniWorld-Downloader)" id="s-sites">
        <p class="muted small">Seiten werden nach Xtream in dieser Reihenfolge durchsucht.</p>
        <div class="grid three">
          <div>
            <h4>Anime</h4>
            <OrderedPicker value={draft.sitesAnime} all={ANIWORLD_SERIES_SITES} onChange={(v) => set('sitesAnime', v)} />
          </div>
          <div>
            <h4>Serien</h4>
            <OrderedPicker value={draft.sitesSeries} all={ANIWORLD_SERIES_SITES} onChange={(v) => set('sitesSeries', v)} />
          </div>
          <div>
            <h4>Filme</h4>
            <OrderedPicker value={draft.sitesMovies} all={ANIWORLD_MOVIE_SITES} onChange={(v) => set('sitesMovies', v)} />
          </div>
        </div>
      </Section>

      <Section title="E-Mail-Benachrichtigung" id="s-email">
        {checkField({ k: 'notifyEmailEnabled', label: 'E-Mail-Benachrichtigungen senden' })}
        <p class="muted small">
          Eine Mail, wenn ein Download endgültig fehlschlägt (alle automatischen Versuche verbraucht) oder zum ersten Mal
          nicht gefunden wird (auch „mehrdeutig“). Keine Mail beim Wechsel zur nächsten Quelle oder bei automatischen
          Neusuchen; Ereignisse innerhalb einer Minute werden zusammengefasst.
        </p>
        <div class="grid">
          {textField({ k: 'smtpHost', label: 'SMTP-Server', placeholder: 'smtp.example.com' })}
          {numField({ k: 'smtpPort', label: 'Port', min: 1, max: 65535 })}
          {textField({ k: 'smtpUser', label: 'Benutzer' })}
          {secretField({ k: 'smtpPassword', label: 'Passwort' })}
          {textField({ k: 'smtpFrom', label: 'Absender', placeholder: 'aniseerr@example.com' })}
          {textField({ k: 'notifyEmailTo', label: 'Empfänger (kommagetrennt)', placeholder: 'ich@example.com' })}
        </div>
        {checkField({ k: 'smtpSecure', label: 'TLS ab Verbindungsaufbau (Port 465); aus = STARTTLS, falls angeboten' })}
        <TestButton target="smtp" label="Testmail senden" />
      </Section>

      <Section title="Intervalle" id="s-intervals">
        <div class="grid">
          {numField({ k: 'notFoundRetryHours', label: '„Nicht gefunden“ neu suchen alle (Stunden)', min: 1 })}
          {numField({ k: 'notFoundRetryDays', label: '… höchstens (Tage)', min: 1 })}
          {numField({ k: 'failedMaxAttempts', label: 'Automatische Versuche bei Fehlern', min: 1 })}
          {numField({ k: 'pollIntervalSeconds', label: 'Download-Status abfragen alle (Sekunden)', min: 5 })}
          {numField({ k: 'animeListRefreshDays', label: 'Anime-Liste aktualisieren alle (Tage)', min: 1 })}
          {textField({ k: 'animeListUrl', label: 'Anime-Liste (Fribb) URL', type: 'url' })}
        </div>
      </Section>

      <div class={'savebar' + (dirty ? ' visible' : '')}>
        <span>Ungespeicherte Änderungen</span>
        <button
          type="button"
          class="ghost"
          onClick={() => {
            setDraft(structuredClone(loaded.values));
            setSecrets({});
          }}
        >
          Verwerfen
        </button>
        <button type="button" class="primary" disabled={!dirty || saving} onClick={save}>
          Speichern
        </button>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ Seerr / fake api key

function ArrKeySection() {
  const [key, setKey] = useState<ArrKeyDto | null>(null);
  const [show, setShow] = useState(false);
  useEffect(() => {
    api<ArrKeyDto>('GET', '/arr-key').then(setKey, (e) => notify(errorText(e), 'error'));
  }, []);
  const copy = async () => {
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key.arrApiKey);
      notify('API-Key kopiert');
    } catch {
      setShow(true);
      notify('Kopieren nicht möglich – bitte manuell markieren.', 'error');
    }
  };
  const regenerate = async () => {
    if (!confirm('Neuen API-Key erzeugen? Seerr muss danach mit dem neuen Key aktualisiert werden.')) return;
    await run(async () => setKey(await api<ArrKeyDto>('POST', '/settings/regenerate-arr-key')), 'Neuer API-Key erzeugt');
  };
  const host = location.hostname || 'aniseerr';
  return (
    <Section title="Seerr-Anbindung (Fake-Sonarr/Radarr)" id="s-seerr">
      <div class="row key-row">
        <code class="apikey">{key ? (show ? key.arrApiKey : '•'.repeat(32)) : '…'}</code>
        <button type="button" class="small ghost" onClick={() => setShow(!show)}>
          {show ? 'Verbergen' : 'Anzeigen'}
        </button>
        <button type="button" class="small" onClick={copy}>
          Kopieren
        </button>
        {key && !key.locked && (
          <button type="button" class="small ghost" onClick={regenerate}>
            Neu erzeugen
          </button>
        )}
        {key?.locked && <small class="lock">🔒 {LOCK_HINT}</small>}
      </div>
      <ol class="instructions">
        <li>
          In Seerr unter <em>Einstellungen → Dienste</em> <strong>als Sonarr hinzufügen</strong>: Host <code>{host}</code> (bzw.
          Container-Name), Port <code>5010</code>, URL Base <code>/sonarr</code>, API-Key wie oben. Als Anime-Root-Folder den
          Anime-Pfad wählen.
        </li>
        <li>
          <strong>Als Radarr hinzufügen</strong>: gleicher Host und Port, URL Base <code>/radarr</code>, gleicher API-Key.
        </li>
        <li>
          Empfohlen: in Seerr „Tag Requests“ aktivieren (Sprach-Ausnahmen pro Nutzer) und die Jobs „Sonarr Scan“/„Radarr
          Scan“ häufiger laufen lassen (z. B. alle 15 Minuten).
        </li>
      </ol>
    </Section>
  );
}

// ------------------------------------------------------------------ xtream category → language

function CategoryLanguages({
  value,
  onChange,
}: {
  value: Values['xtreamCategoryLanguages'];
  onChange: (v: Values['xtreamCategoryLanguages']) => void;
}) {
  const [cats, setCats] = useState<XtreamCategoryDto[] | null>(null);
  const [filter, setFilter] = useState('');
  const [loading, setLoading] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      setCats(await api<XtreamCategoryDto[]>('GET', '/xtream/categories'));
    } catch (err) {
      notify(errorText(err), 'error');
    } finally {
      setLoading(false);
    }
  };
  const mapped = Object.keys(value).length;
  const shown = (cats ?? []).filter((c) => c.name.toLowerCase().includes(filter.toLowerCase()));
  return (
    <details class="subsection" onToggle={(e) => (e.currentTarget as HTMLDetailsElement).open && !cats && void load()}>
      <summary>
        Kategorie → Sprache <span class="muted small">({mapped} zugeordnet; ohne Zuordnung gilt „German Dub“)</span>
      </summary>
      {loading && <p class="muted">Lade Kategorien …</p>}
      {cats && cats.length === 0 && <p class="muted">Keine Kategorien bekannt – Katalog noch nicht geladen?</p>}
      {cats && cats.length > 0 && (
        <>
          <input type="search" placeholder="Kategorie filtern …" value={filter} onInput={(e) => setFilter(e.currentTarget.value)} />
          <div class="table-wrap">
            <table class="table compact">
              <thead>
                <tr>
                  <th>Kategorie</th>
                  <th>Art</th>
                  <th>Sprache</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((c) => {
                  const key = `${c.kind}:${c.categoryId}`;
                  return (
                    <tr key={key}>
                      <td>{c.name}</td>
                      <td>{c.kind === 'vod' ? 'Filme' : 'Serien'}</td>
                      <td>
                        <select
                          value={value[key] ?? ''}
                          onChange={(e) => {
                            const v = e.currentTarget.value;
                            const next = { ...value };
                            if (v === '') delete next[key];
                            else next[key] = v as (typeof next)[string];
                            onChange(next);
                          }}
                        >
                          <option value="">Standard (German Dub)</option>
                          {LANGUAGES.map((l) => (
                            <option key={l} value={l}>
                              {l}
                            </option>
                          ))}
                          <option value="ignore">ignorieren</option>
                        </select>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </details>
  );
}

// ------------------------------------------------------------------ root folders

function RootFolders() {
  const [rows, setRows] = useState<RootFolderDto[] | null>(null);
  const [path, setPath] = useState('');
  const [kind, setKind] = useState<MediaCategory>('anime');
  const load = () => api<RootFolderDto[]>('GET', '/root-folders').then(setRows, (e) => notify(errorText(e), 'error'));
  useEffect(() => void load(), []);

  const add = async (e: Event) => {
    e.preventDefault();
    if (await run(() => api('POST', '/root-folders', { path, kind }), 'Root-Folder hinzugefügt')) {
      setPath('');
      void load();
    }
  };
  const update = (r: RootFolderDto) =>
    run(() => api('PUT', `/root-folders/${r.id}`, { path: r.path, kind: r.kind }), 'Gespeichert').then(load);
  const remove = async (r: RootFolderDto) => {
    if (!confirm(`Root-Folder ${r.path} entfernen? Dateien bleiben erhalten.`)) return;
    if (await run(() => api('DELETE', `/root-folders/${r.id}`), 'Entfernt')) void load();
  };

  return (
    <Section title="Pfade / Root-Folder" id="s-paths">
      <p class="muted small">Ziel-Ordner der Jellyfin-Bibliotheken (Container-Pfade). Seerr wählt beim Anfragen daraus.</p>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>Pfad</th>
              <th>Art</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(rows ?? []).map((r, i) => (
              <tr key={r.id}>
                <td>
                  <input
                    value={r.path}
                    onInput={(e) => setRows(rows!.map((x, j) => (j === i ? { ...x, path: e.currentTarget.value } : x)))}
                  />
                </td>
                <td>
                  <select
                    value={r.kind}
                    onChange={(e) =>
                      setRows(rows!.map((x, j) => (j === i ? { ...x, kind: e.currentTarget.value as MediaCategory } : x)))
                    }
                  >
                    {(Object.keys(KIND_LABEL) as MediaCategory[]).map((k) => (
                      <option key={k} value={k}>
                        {KIND_LABEL[k]}
                      </option>
                    ))}
                  </select>
                </td>
                <td class="nowrap">
                  <button type="button" class="small" onClick={() => update(r)}>
                    Speichern
                  </button>{' '}
                  <button type="button" class="small ghost" onClick={() => remove(r)}>
                    Entfernen
                  </button>
                </td>
              </tr>
            ))}
            {rows && rows.length === 0 && (
              <tr>
                <td colSpan={3} class="muted">
                  Noch keine Root-Folder.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <form class="row" onSubmit={add}>
        <input placeholder="/media/anime" value={path} onInput={(e) => setPath(e.currentTarget.value)} required />
        <select value={kind} onChange={(e) => setKind(e.currentTarget.value as MediaCategory)}>
          {(Object.keys(KIND_LABEL) as MediaCategory[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>
        <button type="submit">Hinzufügen</button>
      </form>
    </Section>
  );
}
