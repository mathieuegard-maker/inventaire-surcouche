// src/server/routes/covers.routes.ts
// Routes Couvertures WebP : GET /api/covers/preview/:isbn13 (aperçu lazy par ISBN-13 authentifié),
// GET /api/covers/:coverKey (Cache-Control immutable), POST /api/covers/upload et POST /api/covers/import-url.

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { JobRepository } from '../repositories/job.repo';
import type { CoverService } from '../services/cover.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import type { AppVariables } from '../middleware/auth.middleware';
import { AppError } from '../middleware/error.middleware';
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import { extractClientIp } from '../utils/ssrf-guard.util';

const uploadCoverSchema = z.object({
  imageDataUrl: z.string().startsWith('data:image/').max(20_000_000)
});

const importCoverUrlSchema = z.object({
  url: z.string().url().max(2048)
});

const PREVIEW_CACHE_TTL_HIT_MS = 7 * 24 * 60 * 60 * 1000;
const PREVIEW_CACHE_TTL_MISS_MS = 24 * 60 * 60 * 1000;
const MAX_CONCURRENT_PREVIEW_FETCHES = 4;

export function createCoversRoutes(deps: {
  coverService: CoverService;
  catalogRepo?: CatalogRepository;
  jobRepo?: JobRepository;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  securityMonitor?: SecurityMonitorService;
  rateLimitEnabled?: boolean;
}) {
  const router = new Hono<{ Variables: AppVariables }>();

  // Sémaphore simple + déduplication en vol pour l'aperçu couverture par ISBN-13 (ex. grille Dictée vocale)
  const inFlightPreviews = new Map<string, Promise<string | null>>();
  let activePreviewFetches = 0;
  const previewWaitQueue: Array<() => void> = [];

  const withPreviewSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (activePreviewFetches >= MAX_CONCURRENT_PREVIEW_FETCHES) {
      await new Promise<void>((resolve) => previewWaitQueue.push(resolve));
    }
    activePreviewFetches++;
    try {
      return await fn();
    } finally {
      activePreviewFetches--;
      const next = previewWaitQueue.shift();
      if (next) next();
    }
  };

  const coverWriteLimiter = createRateLimitMiddleware({
    scope: 'covers_write',
    maxRequests: 40,
    windowMs: 15 * 60 * 1000,
    enabled: deps.rateLimitEnabled ?? false,
    keyResolver: (c) => {
      const auth = (c.get as (k: string) => { userId?: string } | undefined)('auth');
      return auth?.userId ? `u:${auth.userId}` : extractClientIp((n) => c.req.header(n));
    },
    onBlocked: (info) => {
      deps.securityMonitor?.recordEvent({
        eventType: 'RESOURCE_RATE_LIMITED',
        severity: 'medium',
        clientIp: info.clientIp,
        route: info.route,
        details: { scope: info.scope, count: info.count }
      });
    }
  });

  const coverPreviewLimiter = createRateLimitMiddleware({
    scope: 'covers_preview',
    maxRequests: 240,
    windowMs: 5 * 60 * 1000,
    enabled: deps.rateLimitEnabled ?? false,
    keyResolver: (c) => {
      const auth = (c.get as (k: string) => { userId?: string } | undefined)('auth');
      return auth?.userId ? `u:${auth.userId}` : extractClientIp((n) => c.req.header(n));
    }
  });

  // Aperçu couverture WebP à la demande pour un ISBN-13 (utilisé par la grille de tomes & éditions en Dictée vocale)
  router.get('/preview/:isbn13', deps.requireAuth, coverPreviewLimiter, async (c) => {
    const rawIsbn = c.req.param('isbn13');
    const isbn13 = isbnUtil.normalizeToIsbn13(rawIsbn);
    if (!isbn13 || !isbnUtil.isValidBookBarcode(isbn13)) {
      throw new AppError(400, 'INVALID_ISBN', 'ISBN-13 invalide.');
    }

    const serveCoverKey = async (key: string) => {
      const binary = await deps.coverService.readCoverBinary(key);
      if (!binary) return null;
      return new Response(new Uint8Array(binary.buffer), {
        status: 200,
        headers: {
          'Content-Type': binary.mimeType,
          'Cache-Control': 'private, max-age=86400',
          'X-Content-Type-Options': 'nosniff'
        }
      });
    };

    // 1. Voie instantanée Catalogue Central local (0 ms, 0 appel réseau)
    if (deps.catalogRepo) {
      const localBook = deps.catalogRepo.findBookByIsbn13(isbn13);
      if (localBook) {
        const editions = deps.catalogRepo.listEditionsByBookId(localBook.id);
        const exactEd = editions.find((e) => e.isbn13 === isbn13 && e.cover_key);
        const key = exactEd?.cover_key || localBook.cover_key;
        if (key) {
          const resp = await serveCoverKey(key);
          if (resp) return resp;
        }
      }
    }

    // 2. Voie instantanée cache disque/SQLite `external_cache`
    const cacheKey = `cover_preview:${isbn13}`;
    const nowIso = new Date().toISOString();
    const cached = deps.jobRepo?.getExternalCache<{ coverKey: string | null }>(cacheKey, nowIso);
    if (cached) {
      if (!cached.coverKey) {
        throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
      }
      const resp = await serveCoverKey(cached.coverKey);
      if (resp) return resp;
    }

    // 3. Résolution cascade bornée (max 4 en parallèle, dédupliquée par ISBN-13)
    let pending = inFlightPreviews.get(isbn13);
    if (!pending) {
      pending = withPreviewSlot(async () => {
        const stored = await deps.coverService
          .resolveBestCoverFromCascade({ isbn13, skipTitleFallback: true })
          .catch(() => null);
        const resolvedKey = stored?.coverKey ?? null;
        const expiresAt = new Date(
          Date.now() + (resolvedKey ? PREVIEW_CACHE_TTL_HIT_MS : PREVIEW_CACHE_TTL_MISS_MS)
        ).toISOString();
        deps.jobRepo?.setExternalCache(cacheKey, 'cover_preview', { coverKey: resolvedKey }, expiresAt);
        return resolvedKey;
      }).finally(() => {
        inFlightPreviews.delete(isbn13);
      });
      inFlightPreviews.set(isbn13, pending);
    }

    const coverKey = await pending;
    if (!coverKey) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }

    const resp = await serveCoverKey(coverKey);
    if (!resp) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    return resp;
  });

  router.get('/:coverKey', async (c) => {
    const coverKey = c.req.param('coverKey');
    const binary = await deps.coverService.readCoverBinary(coverKey);
    if (!binary) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }

    return new Response(new Uint8Array(binary.buffer), {
      status: 200,
      headers: {
        'Content-Type': binary.mimeType,
        'Cache-Control': 'public, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff'
      }
    });
  });

  router.post('/upload', deps.requireAuth, coverWriteLimiter, zValidator('json', uploadCoverSchema), async (c) => {
    const { imageDataUrl } = c.req.valid('json');
    const stored = await deps.coverService.storeDataUrlAsWebp(imageDataUrl);
    return c.json({ ok: true, ...stored }, 201);
  });

  router.post('/import-url', deps.requireAuth, coverWriteLimiter, zValidator('json', importCoverUrlSchema), async (c) => {
    const auth = c.get('auth')!;
    const { url } = c.req.valid('json');
    try {
      const stored = await deps.coverService.ingestFromUserProvidedUrl(url);
      if (!stored) {
        throw new AppError(400, 'COVER_IMPORT_FAILED', "Impossible d'importer cette image.");
      }
      return c.json({ ok: true, ...stored }, 201);
    } catch (err) {
      if (err instanceof AppError && err.code === 'SSRF_BLOCKED_URL') {
        deps.securityMonitor?.recordEvent({
          eventType: 'SSRF_BLOCKED',
          severity: 'critical',
          clientIp: extractClientIp((name) => c.req.header(name)),
          userId: auth.userId,
          route: '/api/covers/import-url',
          details: { targetUrl: url.slice(0, 300), reason: err.message }
        });
      }
      throw err;
    }
  });

  return router;
}
