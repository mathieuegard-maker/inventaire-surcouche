// src/server/routes/search.routes.ts
// Route de recherche catalogue exhaustive : POST /api/search/catalog.

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { catalogSearchSchema, commitSeriesVolumesSchema } from '../../shared/schemas';
import type { AppVariables } from '../middleware/auth.middleware';
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import type { SearchService } from '../services/search.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import { extractClientIp } from '../utils/ssrf-guard.util';

export function createSearchRoutes(deps: {
  searchService: SearchService;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  securityMonitor?: SecurityMonitorService;
  rateLimitEnabled?: boolean;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  const searchLimiter = createRateLimitMiddleware({
    scope: 'catalog_search',
    maxRequests: 90,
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
  router.use('*', deps.requireAuth);

  router.post('/catalog', searchLimiter, zValidator('json', catalogSearchSchema), async (c) => {
    const auth = c.get('auth')!;
    const criteria = c.req.valid('json');
    const result = await deps.searchService.searchCatalog({
      libraryId: auth.libraryId,
      userId: auth.userId,
      ...criteria
    });
    return c.json({ ok: true, ...result });
  });

  router.post('/series-commit', searchLimiter, zValidator('json', commitSeriesVolumesSchema), async (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const outcome = await deps.searchService.commitSeriesVolumes({
      userId: auth.userId,
      libraryId: auth.libraryId,
      seriesName: body.seriesName,
      authors: body.authors,
      publisher: body.publisher ?? null,
      collectionName: body.collectionName ?? null,
      editionSignature: body.editionSignature ?? null,
      mediaFamily: body.mediaFamily,
      targetStatus: body.targetStatus,
      channel: body.channel,
      volumes: body.volumes.map((v) => ({
        volumeNumber: v.volumeNumber ?? null,
        volumeLabel: v.volumeLabel,
        title: v.title,
        bookId: v.bookId ?? null,
        isbn13: v.isbn13 ?? null
      }))
    });
    return c.json({ ok: true, ...outcome });
  });

  return router;
}
