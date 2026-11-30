/** Request/response helpers for the fake *arr API (status codes and error bodies per sonarr-radarr-api.md §2.3). */
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { clean, pascal } from './json.ts';

export function sendJson(reply: FastifyReply, status: number, body: unknown): FastifyReply {
  return reply.code(status).type('application/json; charset=utf-8').send(JSON.stringify(clean(body)));
}

/** 404 / 401 / DELETE 200: empty body. */
export function sendEmpty(reply: FastifyReply, status: number): FastifyReply {
  return reply.code(status).send();
}

export interface ValidationFailure {
  propertyName: string;
  errorMessage: string;
  attemptedValue?: unknown;
  severity?: string;
  errorCode?: string;
}

/** 400 with a FluentValidation failure array. */
export function sendValidation(reply: FastifyReply, failures: ValidationFailure[]): FastifyReply {
  return sendJson(
    reply,
    400,
    failures.map((f) => ({ severity: 'error', ...f })),
  );
}

/** 400 BadRequestException → ErrorModel {message, content}. */
export function sendBadRequest(reply: FastifyReply, message: string): FastifyReply {
  return sendJson(reply, 400, { message: `BadRequest: ${message}`, content: message });
}

/** zod issues → FluentValidation-like failures (`propertyName` PascalCase like the C# property). */
export function zodFailures(error: z.ZodError, body: unknown): ValidationFailure[] {
  return error.issues.map((issue) => {
    const pathParts = issue.path.map((p) => (typeof p === 'number' ? `[${p}]` : pascal(String(p))));
    const propertyName = pathParts.join('.').replace(/\.\[/g, '[');
    let attempted: unknown = body;
    for (const p of issue.path) attempted = attempted && typeof attempted === 'object' ? (attempted as Record<PropertyKey, unknown>)[p as PropertyKey] : undefined;
    return { propertyName, errorMessage: `'${propertyName}' ${issue.message}`, attemptedValue: attempted };
  });
}

// ------------------------------------------------------------------ query (case-insensitive like ASP.NET)

type Query = Record<string, string | string[] | undefined>;

function queryOf(req: FastifyRequest): Query {
  return (req.query ?? {}) as Query;
}

/** Raw value(s) of a query parameter, name matched case-insensitively (also `name[]`). */
export function queryAll(req: FastifyRequest, name: string): string[] {
  const lower = name.toLowerCase();
  const out: string[] = [];
  for (const [k, v] of Object.entries(queryOf(req))) {
    const key = k.toLowerCase();
    if (key !== lower && key !== `${lower}[]`) continue;
    if (Array.isArray(v)) out.push(...v);
    else if (v !== undefined) out.push(v);
  }
  return out;
}

export function queryString(req: FastifyRequest, name: string): string | undefined {
  return queryAll(req, name)[0];
}

export function queryInt(req: FastifyRequest, name: string): number | undefined {
  const v = queryString(req, name);
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isInteger(n) ? n : undefined;
}

export function queryBool(req: FastifyRequest, name: string, fallback = false): boolean {
  const v = queryString(req, name);
  if (v === undefined) return fallback;
  return v.toLowerCase() === 'true' || v === '1';
}

/** Integer list from repeated params and/or comma lists (`episodeIds=1&episodeIds=2`, `episodeIds=1,2`). */
export function queryInts(req: FastifyRequest, name: string): number[] {
  return queryAll(req, name)
    .flatMap((v) => v.split(','))
    .map((v) => Number(v.trim()))
    .filter((n) => Number.isInteger(n));
}

/** Positive int route param or null. */
export function idParam(req: FastifyRequest, name = 'id'): number | null {
  const raw = (req.params as Record<string, string | undefined>)[name];
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return n > 0 ? n : null;
}
