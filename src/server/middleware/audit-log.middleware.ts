// src/server/middleware/audit-log.middleware.ts
// Middleware transverse d'audit API (DRY, fail-safe, zéro fuite de secrets ni de base64) :
// enregistre dans `pipeline_logs` toute action utilisateur (mutations POST/PUT/PATCH/DELETE),
// les consultations ciblées (export, recherche de couvertures externes) et toute erreur HTTP 4xx/5xx.

import crypto from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import type { LogRepository } from '../repositories/log.repo';
import type { AppVariables } from './auth.middleware';
import { AppError } from './error.middleware';

const SENSITIVE_KEY_RE =
  /(password|passwd|secret|token|cookie|authorization|apikey|api_key|privatekey|private_jwk|p256dh|auth|invitecode|notes)/i;
const HEAVY_CONTENT_KEY_RE =
  /(imagedataurl|audiobase64|csvcontent|dataurl|filecontent|imagebase64|rawxml|filedata|base64)/i;
const MAX_BODY_INSPECT_BYTES = 64 * 1024;
const MAX_STRING_LEN = 300;
const MAX_ARRAY_ITEMS = 25;
const MAX_OBJECT_KEYS = 30;
const MAX_DEPTH = 4;
const MAX_SERIALIZED_PAYLOAD_LEN = 4000;

/**
 * Routes ayant déjà un log métier riche dédié lorsque la requête réussit (HTTP < 400).
 * En cas d'erreur (4xx/5xx, ex. validation Zod 400, rate-limit 429, crash 500), le middleware les trace quand même.
 */
const DOMAIN_LOGGED_ON_SUCCESS_PATHS = new Set([
  '/api/books/resolve-isbn',
  '/api/books/lookup',
  '/api/books/quick-check-log',
  '/api/search/catalog',
  '/api/search/series-commit'
]);

/** Routes volumineuses (photos, audio, CSV) dont on ne clone jamais le body brut en mémoire. */
const HEAVY_UPLOAD_PATH_PREFIXES = [
  '/api/jobs/photo',
  '/api/jobs/voice/transcribe',
  '/api/covers/upload',
  '/api/me/import'
];

export function sanitizeAuditPayload(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (value.startsWith('data:') && value.includes(';base64,')) {
      return `[OMITTED_DATA_URL:${value.length}c]`;
    }
    if (value.length > MAX_STRING_LEN) {
      return `${value.slice(0, MAX_STRING_LEN)}… (+${value.length - MAX_STRING_LEN}c)`;
    }
    return value;
  }
  if (depth >= MAX_DEPTH) {
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeAuditPayload(item, depth + 1));
    if (value.length > MAX_ARRAY_ITEMS) {
      sliced.push(`… (+${value.length - MAX_ARRAY_ITEMS} items)`);
    }
    return sliced;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, val] of entries) {
      if (count >= MAX_OBJECT_KEYS) {
        out._truncatedKeys = entries.length - MAX_OBJECT_KEYS;
        break;
      }
      count++;
      if (SENSITIVE_KEY_RE.test(key)) {
        out[key] = '[REDACTED]';
      } else if (HEAVY_CONTENT_KEY_RE.test(key) && typeof val === 'string' && val.length > 80) {
        out[key] = `[OMITTED:${val.length}c]`;
      } else {
        out[key] = sanitizeAuditPayload(val, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function capSerializedPayload(payload: Record<string, unknown>): Record<string, unknown> {
  try {
    const json = JSON.stringify(payload);
    if (json.length <= MAX_SERIALIZED_PAYLOAD_LEN) return payload;
    return {
      method: payload.method,
      path: payload.path,
      statusCode: payload.statusCode,
      truncated: true,
      preview: json.slice(0, 1200)
    };
  } catch {
    return {
      method: payload.method,
      path: payload.path,
      statusCode: payload.statusCode
    };
  }
}

function normalizePathForStep(apiPath: string): { stage: string; step: string } {
  const withoutApi = apiPath.replace(/^\/api\/?/, '');
  const segments = withoutApi.split('/').filter(Boolean);
  const domain = segments[0] || 'root';
  const normalizedSegments = segments.slice(1).map((seg) => {
    if (
      /^(bk|ser|fr|usr|lib|job|pjob|pcom|vjob|vcom|scom|imp|loan|thr|msg|alt|res)_[a-f0-9]+$/i.test(seg) ||
      /^[0-9a-f]{16,}$/i.test(seg) ||
      /^\d{10,13}$/.test(seg)
    ) {
      return ':id';
    }
    return seg;
  });
  return {
    stage: `api_${domain}`,
    step: normalizedSegments.length > 0 ? normalizedSegments.join('/') : domain
  };
}

function shouldAuditRequest(method: string, path: string, query: string, statusCode: number): boolean {
  const upperMethod = method.toUpperCase();
  const isError = statusCode >= 400;

  // Ne jamais boucler sur la lecture des logs admin ni sur le healthcheck ou les images statiques réussis
  if (!isError) {
    if (path === '/api/health' || path === '/api/admin/logs') return false;
    if (path.startsWith('/api/covers/') && upperMethod === 'GET') return false;
    if (path === '/api/jobs/stream' || (path === '/api/jobs' && upperMethod === 'GET')) return false;
    if (path === '/api/sync/pull' && upperMethod === 'GET') return false;
    if (DOMAIN_LOGGED_ON_SUCCESS_PATHS.has(path)) return false;
  }

  // Toujours tracer toutes les erreurs 4xx/5xx (sauf reconnexions SSE 401 anonymes sur /api/jobs/stream qui bouclent toutes les 6s)
  if (isError) {
    if (path === '/api/health') return false;
    if (path === '/api/jobs/stream' && statusCode === 401) return false;
    return true;
  }

  // Toujours tracer toutes les mutations utilisateur
  if (upperMethod === 'POST' || upperMethod === 'PUT' || upperMethod === 'PATCH' || upperMethod === 'DELETE') {
    return true;
  }

  // Tracer aussi les GET qui déclenchent une vraie recherche ou action explicite
  if (upperMethod === 'GET') {
    if (path.startsWith('/api/me/export')) return true;
    if (/^\/api\/books\/[^/]+\/covers$/.test(path) && /(?:^|&)external=(?:1|true)(?:&|$)/i.test(query)) {
      return true;
    }
  }

  return false;
}

function isHeavyUploadPath(path: string): boolean {
  return HEAVY_UPLOAD_PATH_PREFIXES.some((prefix) => path.startsWith(prefix));
}

export function createApiAuditMiddleware(logRepo: LogRepository): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    const startedAt = Date.now();
    const method = c.req.method.toUpperCase();
    const path = c.req.path;
    const rawUrl = c.req.url;
    const queryIdx = rawUrl.indexOf('?');
    const queryString = queryIdx >= 0 ? rawUrl.slice(queryIdx + 1) : '';

    let capturedBody: unknown = undefined;
    const isMutation = method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
    if (isMutation) {
      const contentType = c.req.header('content-type') || '';
      const contentLength = Number(c.req.header('content-length') || 0);
      if (isHeavyUploadPath(path) || contentLength > MAX_BODY_INSPECT_BYTES) {
        capturedBody = { _bodyOmittedBytes: Number.isFinite(contentLength) ? contentLength : 0 };
      } else if (contentType.toLowerCase().includes('application/json')) {
        try {
          const parsed = await c.req.raw.clone().json();
          capturedBody = sanitizeAuditPayload(parsed);
        } catch {
          capturedBody = undefined;
        }
      }
    }

    let caughtError: unknown = null;
    try {
      await next();
    } catch (err) {
      caughtError = err;
      throw err;
    } finally {
      const durationMs = Date.now() - startedAt;
      const errObj = caughtError ?? c.error ?? null;
      const statusCode = caughtError
        ? caughtError instanceof AppError
          ? caughtError.status
          : 500
        : c.res.status;
      if (shouldAuditRequest(method, path, queryString, statusCode)) {
        const auth = c.get('auth');
        const { stage, step } = normalizePathForStep(path);
        const status: 'ok' | 'warn' | 'error' =
          statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'ok';

        const sanitizedQuery = queryString
          ? Object.fromEntries(
              Array.from(new URLSearchParams(queryString).entries()).map(([k, v]) => [
                k,
                SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : sanitizeAuditPayload(v, 1)
              ])
            )
          : undefined;

        const payload = capSerializedPayload({
          method,
          path,
          statusCode,
          ...(sanitizedQuery && Object.keys(sanitizedQuery).length > 0 ? { query: sanitizedQuery } : {}),
          ...(capturedBody !== undefined ? { body: capturedBody } : {}),
          ...(errObj instanceof Error ? { error: errObj.message } : {})
        });

        logRepo.safeAppend({
          traceId: `act_${crypto.randomBytes(6).toString('hex')}`,
          userId: auth?.userId ?? null,
          channel: 'api_action',
          stage,
          step: `${method} ${step}`,
          status,
          durationMs,
          summary: `${method} ${path} -> ${statusCode} (${durationMs} ms)`,
          payload
        });
      }
    }
  };
}
