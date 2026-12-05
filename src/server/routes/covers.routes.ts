// src/server/routes/covers.routes.ts
// Routes Couvertures WebP : GET /api/covers/preview/:isbn13, GET /api/covers/preview-by-title,
// GET /api/covers/:coverKey (Cache-Control immutable), POST /api/covers/upload et POST /api/covers/import-url.

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { JobRepository } from '../repositories/job.repo';
import { CoverPreviewService } from '../services/cover-preview.service';
import type { CoverService } from '../services/cover.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import type { AppVariables } from '../middleware/auth.middleware';
import { AppError } from '../middleware/error.middleware';
import { createUserRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import { extractClientIp } from '../utils/ssrf-guard.util';

const uploadCoverSchema = z.object({
  imageDataUrl: z.string().startsWith('data:image/').max(20_000_000)
});

const importCoverUrlSchema = z.object({
  url: z.string().url().max(2048)
});

export function createCoversRoutes(deps: {
  coverService: CoverService;
  coverPreviewService?: CoverPreviewService;
  catalogRepo?: CatalogRepository;
  jobRepo?: JobRepository;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  securityMonitor?: SecurityMonitorService;
  rateLimitEnabled?: boolean;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  const previewService =
    deps.coverPreviewService ??
    new CoverPreviewService({
      coverService: deps.coverService,
      catalogRepo: deps.catalogRepo,
      jobRepo: deps.jobRepo
    });

  const coverWriteLimiter = createUserRateLimitMiddleware({
    scope: 'covers_write',
    maxRequests: 40,
    windowMs: 15 * 60 * 1000,
    enabled: deps.rateLimitEnabled ?? false,
    securityMonitor: deps.securityMonitor
  });

  const coverPreviewLimiter = createUserRateLimitMiddleware({
    scope: 'covers_preview',
    maxRequests: 240,
    windowMs: 5 * 60 * 1000,
    enabled: deps.rateLimitEnabled ?? false
  });

  const binaryResponse = (binary: { buffer: Buffer; mimeType: string }, cacheControl: string) =>
    new Response(new Uint8Array(binary.buffer), {
      status: 200,
      headers: {
        'Content-Type': binary.mimeType,
        'Cache-Control': cacheControl,
        'X-Content-Type-Options': 'nosniff'
      }
    });

  router.get('/preview-by-title', deps.requireAuth, coverPreviewLimiter, async (c) => {
    const binary = await previewService.resolvePreviewByTitle({
      title: c.req.query('title'),
      series: c.req.query('series'),
      author: c.req.query('author')
    });
    return binaryResponse(binary, 'private, max-age=86400');
  });

  router.get('/preview/:isbn13', deps.requireAuth, coverPreviewLimiter, async (c) => {
    const binary = await previewService.resolvePreviewByIsbn({
      rawIsbn: c.req.param('isbn13'),
      alt: c.req.query('alt'),
      title: c.req.query('title'),
      series: c.req.query('series'),
      author: c.req.query('author')
    });
    return binaryResponse(binary, 'private, max-age=86400');
  });

  router.get('/:coverKey', async (c) => {
    const coverKey = c.req.param('coverKey');
    const binary = await deps.coverService.readCoverBinary(coverKey);
    if (!binary) {
      throw new AppError(404, 'COVER_NOT_FOUND', 'Couverture introuvable.');
    }
    return binaryResponse(binary, 'public, max-age=31536000, immutable');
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
