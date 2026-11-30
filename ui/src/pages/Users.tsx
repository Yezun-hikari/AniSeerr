import { useEffect, useState } from 'preact/hooks';
import type { SeerrUserDto, SeerrUserUpdateDto, SettingsDto } from '../../../src/web/dto.ts';
import { LANGUAGES, type Language } from '../../../src/domain/types.ts';
import { api, errorText, run } from '../api.ts';
import { OrderedPicker } from '../components/OrderedPicker.tsx';

const CATS = [
  ['animeLangs', 'Anime', 'langAnime'],
  ['seriesLangs', 'Serien', 'langSeries'],
  ['movieLangs', 'Filme', 'langMovies'],
] as const;

type Globals = Pick<SettingsDto['values'], 'langAnime' | 'langSeries' | 'langMovies'>;

function UserCard({ user, globals, onSaved }: { user: SeerrUserDto; globals: Globals; onSaved: (u: SeerrUserDto) => void }) {
  const initial: SeerrUserUpdateDto = { animeLangs: user.animeLangs, seriesLangs: user.seriesLangs, movieLangs: user.movieLangs };
  const [draft, setDraft] = useState<SeerrUserUpdateDto>(initial);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);

  const save = () =>
    run(async () => onSaved(await api<SeerrUserDto>('PUT', `/users/${user.id}`, draft)), `Sprachen für ${user.displayName} gespeichert`);

  return (
    <article class="card">
      <header class="item-head">
        <div class="item-title">
          <h3>
            {user.displayName || 'Nutzer'} <span class="muted">#{user.id}</span>
          </h3>
          <span class="muted small">zuletzt gesehen {new Date(user.seenAt).toLocaleString('de-DE')}</span>
        </div>
        <div class="item-actions">
          <button type="button" class="primary small" disabled={!dirty} onClick={save}>
            Speichern
          </button>
        </div>
      </header>
      <div class="grid three">
        {CATS.map(([k, label, globalKey]) => {
          const own = draft[k];
          return (
            <div key={k}>
              <h4>{label}</h4>
              <label class="check">
                <input
                  type="checkbox"
                  checked={own === null}
                  onChange={(e) =>
                    setDraft({ ...draft, [k]: e.currentTarget.checked ? null : ([...globals[globalKey]] as Language[]) })
                  }
                />
                globale Einstellung verwenden
              </label>
              {own === null ? (
                <p class="muted small">{globals[globalKey].join(' › ')}</p>
              ) : (
                <OrderedPicker value={own} all={LANGUAGES} onChange={(v) => setDraft({ ...draft, [k]: v })} />
              )}
            </div>
          );
        })}
      </div>
    </article>
  );
}

export function Users() {
  const [users, setUsers] = useState<SeerrUserDto[] | null>(null);
  const [globals, setGlobals] = useState<Globals | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([api<SeerrUserDto[]>('GET', '/users'), api<SettingsDto>('GET', '/settings')]).then(
      ([u, s]) => {
        setUsers(u);
        setGlobals({ langAnime: s.values.langAnime, langSeries: s.values.langSeries, langMovies: s.values.langMovies });
      },
      (e) => setError(errorText(e)),
    );
  }, []);

  return (
    <section>
      <div class="toolbar">
        <h2>Nutzer</h2>
      </div>
      <p class="muted">
        Seerr-Nutzer werden automatisch aus den Request-Tags gelernt (in Seerr „Tag Requests“ aktivieren). Hier lassen sich pro
        Nutzer eigene Sprachreihenfolgen festlegen.
      </p>
      {error && <p class="banner error">{error}</p>}
      {users && globals && users.length === 0 && <p class="muted empty">Noch keine Seerr-Nutzer bekannt.</p>}
      {users &&
        globals &&
        users.map((u) => (
          <UserCard
            key={u.id}
            user={u}
            globals={globals}
            onSaved={(nu) => setUsers(users.map((x) => (x.id === nu.id ? nu : x)))}
          />
        ))}
    </section>
  );
}
