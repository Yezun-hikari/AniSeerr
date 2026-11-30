/**
 * Logger with central credential masking.
 *
 * Everything that is logged goes through `mask()`. It removes:
 * - Xtream credentials in the query (`username=`, `password=`) and in the path
 *   (`/movie/<user>/<pass>/…`, `/series/<user>/<pass>/…`, `/live/<user>/<pass>/…`),
 *   see docs/research/xtream-anime-mappings-tmdb.md §A.6/§A.7
 * - `apikey=` / `api_key=` query parameters, `X-Api-Key` / `Authorization` header values
 * - every literal secret registered with `registerSecret()`
 */

type Level = 'debug' | 'info' | 'warn' | 'error';
const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const secrets = new Set<string>();

/** Registers a secret value so it is replaced literally in every log line. Values shorter than 4 chars are ignored. */
export function registerSecret(value: string | null | undefined): void {
  if (value && value.length >= 4) secrets.add(value);
}

/** Only for tests. */
export function clearSecrets(): void {
  secrets.clear();
}

const MASK = '***';

export function mask(input: string): string {
  let out = input;
  // Literal secrets first (longest first so overlapping values are fully covered).
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    out = out.split(s).join(MASK);
    const enc = encodeURIComponent(s);
    if (enc !== s) out = out.split(enc).join(MASK);
  }
  // Query parameters.
  out = out.replace(/([?&](?:username|password|apikey|api_key|token|access_token)=)[^&#\s"']*/gi, `$1${MASK}`);
  // Xtream path credentials: /movie/<u>/<p>/<id>.<ext>, /series/<u>/<p>/…, /live/<u>/<p>/…
  out = out.replace(/\/(movie|series|live|timeshift)\/[^/\s"']+\/[^/\s"']+\//gi, `/$1/${MASK}/${MASK}/`);
  // Header values in serialized form.
  out = out.replace(/(?<![?&\w])((?:x-api-key|authorization|apikey|cookie)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',;}&]+/gi, `$1${MASK}`);
  return out;
}

function serialize(value: unknown): string {
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export interface Logger {
  debug(msg: string, ...extra: unknown[]): void;
  info(msg: string, ...extra: unknown[]): void;
  warn(msg: string, ...extra: unknown[]): void;
  error(msg: string, ...extra: unknown[]): void;
  child(scope: string): Logger;
}

export type LogSink = (line: string, level: Level) => void;

let minLevel: Level = (process.env.LOG_LEVEL as Level | undefined) ?? 'info';
let sink: LogSink = (line, level) => {
  (level === 'error' || level === 'warn' ? process.stderr : process.stdout).write(line + '\n');
};

export function setLogLevel(level: Level): void {
  minLevel = level;
}

/** Replace the output target (tests). Returns the previous sink. */
export function setLogSink(next: LogSink): LogSink {
  const prev = sink;
  sink = next;
  return prev;
}

export function createLogger(scope = 'app'): Logger {
  const write = (level: Level, msg: string, extra: unknown[]) => {
    if (LEVELS[level] < LEVELS[minLevel]) return;
    const tail = extra.length ? ' ' + extra.map(serialize).join(' ') : '';
    sink(mask(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}${tail}`), level);
  };
  return {
    debug: (m, ...e) => write('debug', m, e),
    info: (m, ...e) => write('info', m, e),
    warn: (m, ...e) => write('warn', m, e),
    error: (m, ...e) => write('error', m, e),
    child: (s) => createLogger(`${scope}:${s}`),
  };
}

export const log = createLogger();
