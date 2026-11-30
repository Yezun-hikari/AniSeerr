/**
 * Single-admin login for the web UI (docs/PLAN.md §8, §9).
 *
 * - Password from ADMIN_PASSWORD; empty → auth disabled (warning in log, banner in UI).
 * - Stateless session: signed cookie (HMAC via @fastify/cookie, secret = SESSION_SECRET) with
 *   expiry, a nonce and a fingerprint of the password (changing the password logs everyone out).
 *   Logout revokes the nonce in memory until the session would have expired anyway.
 * - Login rate limit per client IP (in memory), constant-time password comparison.
 * Only `/api/ui/*` is protected (the SPA bundle itself holds no data); `/sonarr`, `/radarr`
 * and `/healthz` never pass through here.
 */
import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Logger } from '../core/logger.ts';
import type { AuthStatusDto } from './dto.ts';

export const SESSION_COOKIE = 'aniseerr_session';

export interface AuthOptions {
  password: string;
  sessionSecret: string;
  log: Logger;
  /** Session lifetime, default 30 days. */
  ttlMs?: number;
  /** Failed logins per IP and window before 429, default 5 per 15 min. */
  maxAttempts?: number;
  windowMs?: number;
  now?: () => number;
}

export interface Auth {
  readonly enabled: boolean;
  isAuthenticated(req: FastifyRequest): boolean;
  /** onRequest hook for protected routes. */
  requireAuth(req: FastifyRequest, reply: FastifyReply): Promise<void>;
  /** Registers /auth/status, /auth/login, /auth/logout on the given (prefixed) instance. */
  registerRoutes(api: FastifyInstance): void;
}

const sha256 = (s: string): Buffer => crypto.createHash('sha256').update(s, 'utf8').digest();

/** Constant-time comparison independent of input lengths. */
export function safeEqual(a: string, b: string): boolean {
  return crypto.timingSafeEqual(sha256(a), sha256(b));
}

const loginBody = z.object({ password: z.string().max(1024) });

export function createAuth(opts: AuthOptions): Auth {
  const enabled = opts.password !== '';
  const ttlMs = opts.ttlMs ?? 30 * 24 * 3600 * 1000;
  const maxAttempts = opts.maxAttempts ?? 5;
  const windowMs = opts.windowMs ?? 15 * 60 * 1000;
  const now = opts.now ?? Date.now;
  const fingerprint = crypto
    .createHmac('sha256', opts.sessionSecret)
    .update('pw:' + opts.password)
    .digest('hex')
    .slice(0, 16);

  const revoked = new Map<string, number>(); // nonce → expiry
  const failures = new Map<string, { count: number; first: number }>();

  if (!enabled) opts.log.warn('ADMIN_PASSWORD ist leer – die Web-Oberfläche ist ohne Login erreichbar!');

  const prune = (): void => {
    const t = now();
    for (const [k, exp] of revoked) if (exp < t) revoked.delete(k);
    for (const [k, f] of failures) if (t - f.first > windowMs) failures.delete(k);
  };

  const readSession = (req: FastifyRequest): { exp: number; nonce: string } | null => {
    const raw = req.cookies[SESSION_COOKIE];
    if (!raw) return null;
    const un = req.unsignCookie(raw);
    if (!un.valid || !un.value) return null;
    const [expStr, nonce, fp] = un.value.split('.');
    const exp = Number(expStr);
    if (!nonce || !fp || !Number.isFinite(exp) || exp < now()) return null;
    if (!safeEqual(fp, fingerprint) || revoked.has(nonce)) return null;
    return { exp, nonce };
  };

  const isAuthenticated = (req: FastifyRequest): boolean => !enabled || readSession(req) !== null;

  const cookieOpts = (req: FastifyRequest) => ({
    path: '/',
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: req.protocol === 'https',
    signed: true,
  });

  return {
    enabled,
    isAuthenticated,
    async requireAuth(req, reply) {
      if (!isAuthenticated(req)) {
        await reply.code(401).send({ error: 'Nicht angemeldet' });
      }
    },
    registerRoutes(api) {
      api.get('/auth/status', async (req): Promise<AuthStatusDto> => ({
        authEnabled: enabled,
        authenticated: isAuthenticated(req),
      }));

      api.post('/auth/login', async (req, reply) => {
        if (!enabled) return { ok: true };
        prune();
        const ip = req.ip;
        const f = failures.get(ip);
        if (f && f.count >= maxAttempts) {
          const retry = Math.ceil((f.first + windowMs - now()) / 1000);
          reply.header('retry-after', String(Math.max(retry, 1)));
          return reply.code(429).send({ error: 'Zu viele Fehlversuche – bitte später erneut versuchen.' });
        }
        const body = loginBody.safeParse(req.body);
        const ok = body.success && safeEqual(body.data.password, opts.password);
        if (!ok) {
          if (f) f.count += 1;
          else failures.set(ip, { count: 1, first: now() });
          opts.log.warn(`Fehlgeschlagener Login von ${ip}`);
          return reply.code(401).send({ error: 'Falsches Passwort' });
        }
        failures.delete(ip);
        const exp = now() + ttlMs;
        const nonce = crypto.randomBytes(16).toString('hex');
        reply.setCookie(SESSION_COOKIE, `${exp}.${nonce}.${fingerprint}`, {
          ...cookieOpts(req),
          maxAge: Math.floor(ttlMs / 1000),
        });
        return { ok: true };
      });

      api.post('/auth/logout', async (req, reply) => {
        const s = readSession(req);
        if (s) revoked.set(s.nonce, s.exp);
        reply.clearCookie(SESSION_COOKIE, cookieOpts(req));
        return { ok: true };
      });
    },
  };
}
