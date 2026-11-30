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
