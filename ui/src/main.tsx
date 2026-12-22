import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import type { AuthStatusDto } from '../../src/web/dto.ts';
import { api, run, subscribeToasts, UNAUTHORIZED_EVENT, type Toast } from './api.ts';
import { Login } from './pages/Login.tsx';
import { Activity } from './pages/Activity.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { Users } from './pages/Users.tsx';
import './styles.css';

const PAGES = [
  { hash: '#/aktivitaet', label: 'Aktivität' },
  { hash: '#/einstellungen', label: 'Einstellungen' },
  { hash: '#/nutzer', label: 'Nutzer' },
] as const;

function useHash(): string {
  const [hash, setHash] = useState(location.hash || PAGES[0].hash);
  useEffect(() => {
    const on = () => setHash(location.hash || PAGES[0].hash);
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return hash;
}

function Toasts() {
  const [list, setList] = useState<Toast[]>([]);
  useEffect(() => subscribeToasts(setList), []);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} class={'toast ' + t.kind}>
          {t.text}
        </div>
      ))}
    </div>
  );
}

function App() {
  const [auth, setAuth] = useState<AuthStatusDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const hash = useHash();

  const loadAuth = () =>
    api<AuthStatusDto>('GET', '/auth/status')
      .then((a) => {
        setAuth(a);
        setError(null);
      })
      .catch((e: Error) => setError(e.message));

  useEffect(() => {
    void loadAuth();
    const onUnauth = () => setAuth((a) => (a ? { ...a, authenticated: false } : a));
    window.addEventListener(UNAUTHORIZED_EVENT, onUnauth);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauth);
  }, []);

  if (!auth) return <div class="center muted">{error ?? 'Lade …'}</div>;
  if (!auth.authenticated) return <Login onLoggedIn={() => void loadAuth()} />;

  const logout = () => run(() => api('POST', '/auth/logout')).then(() => void loadAuth());
  const page = PAGES.find((p) => p.hash === hash) ?? PAGES[0];

  return (
    <>
      <header class="topbar">
        <div class="brand">AniSeerr</div>
        <nav>
          {PAGES.map((p) => (
            <a key={p.hash} href={p.hash} class={p === page ? 'active' : ''}>
              {p.label}
            </a>
          ))}
        </nav>
        <a
          class="github"
          href="https://github.com/Yezun-hikari/AniSeerr"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="AniSeerr auf GitHub (neuer Tab)"
          title="AniSeerr auf GitHub"
        >
          <svg viewBox="0 0 16 16" width="20" height="20" fill="currentColor" aria-hidden="true">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
          </svg>
        </a>
        {auth.authEnabled && (
          <button type="button" class="ghost" onClick={logout}>
            Abmelden
          </button>
        )}
      </header>
      {!auth.authEnabled && (
        <div class="banner warn">
          Kein Admin-Passwort gesetzt – die Oberfläche ist ohne Anmeldung erreichbar. Setze <code>ADMIN_PASSWORD</code>.
        </div>
      )}
      <main>
        {page.hash === '#/aktivitaet' && <Activity />}
        {page.hash === '#/einstellungen' && <SettingsPage />}
        {page.hash === '#/nutzer' && <Users />}
      </main>
      <Toasts />
    </>
  );
}

render(<App />, document.getElementById('app')!);
