import type { ErrorDto } from '../../src/web/dto.ts';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** Fired on 401 so the app can switch to the login page. */
export const UNAUTHORIZED_EVENT = 'aniseerr:unauthorized';

export async function api<T>(method: Method, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method, credentials: 'same-origin', headers: { accept: 'application/json' } };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { ...init.headers, 'content-type': 'application/json' };
  }
  let res: Response;
  try {
    res = await fetch('/api/ui' + url, init);
  } catch {
    throw new ApiError(0, 'Server nicht erreichbar');
  }
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/auth/')) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
    const msg = (data as ErrorDto | null)?.error ?? `Fehler ${res.status}`;
    throw new ApiError(res.status, msg);
  }
  return data as T;
}

export const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// ------------------------------------------------------------------ tiny toast store

export interface Toast {
  id: number;
  text: string;
  kind: 'ok' | 'error';
}
type Listener = (toasts: Toast[]) => void;
let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<Listener>();

export function subscribeToasts(l: Listener): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function notify(text: string, kind: Toast['kind'] = 'ok'): void {
  const t = { id: nextId++, text, kind };
  toasts = [...toasts, t];
  listeners.forEach((l) => l(toasts));
  setTimeout(() => {
    toasts = toasts.filter((x) => x.id !== t.id);
    listeners.forEach((l) => l(toasts));
  }, kind === 'error' ? 7000 : 3500);
}

/** Runs an action, shows success/error toast. Returns true on success. */
export async function run(action: () => Promise<unknown>, okText?: string): Promise<boolean> {
  try {
    await action();
    if (okText) notify(okText);
    return true;
  } catch (err) {
    notify(errorText(err), 'error');
    return false;
  }
}
