// src/server/routes/series.routes.ts
// Routes Séries : GET /:seriesId, POST /:seriesId/expand, POST /attach, POST /:seriesId/exclude.

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  applySeriesEditionCoversSchema,
  attachSeriesSchema,
  createSeriesIntegralSchema,
  excludeFromSeriesSchema,
  mergeSeriesSchema,
  previewSeriesEditionCoversSchema
} from '../../shared/schemas';
import type { AppVariables } from '../middleware/auth.middleware';
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import type { SeriesCoverEditionService } from '../services/series-cover-edition.service';
import type { SeriesManagementService } from '../services/series-management.service';
import { extractClientIp } from '../utils/ssrf-guard.util';

export function createSeriesRoutes(deps: {
  seriesManagementService: SeriesManagementService;
  seriesCoverEditionService: SeriesCoverEditionService;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  securityMonitor?: SecurityMonitorService;
  rateLimitEnabled?: boolean;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  const expandLimiter = createRateLimitMiddleware({
    scope: 'series_expand',
    maxRequests: 30,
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

  router.post('/attach', zValidator('json', attachSeriesSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = deps.seriesManagementService.attachBooksToSeries({
      libraryId: auth.libraryId,
      userId: auth.userId,
      isAdmin: auth.isAdmin,
      ...body
    });
    return c.json({ ok: true, ...result });
  });

  router.post('/merge', zValidator('json', mergeSeriesSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = deps.seriesManagementService.mergeSeriesForLibrary({
      libraryId: auth.libraryId,
      userId: auth.userId,
      sourceSeriesIds: body.sourceSeriesIds,
      targetSeriesId: body.targetSeriesId,
      newSeriesName: body.newSeriesName
    });
    return c.json({ ok: true, ...result });
  });

  router.get('/:seriesId', (c) => {
    const auth = c.get('auth')!;
    const seriesId = c.req.param('seriesId');
    const detail = deps.seriesManagementService.getSeriesDetail(auth.libraryId, auth.userId, seriesId);
    return c.json({ ok: true, ...detail });
  });

  router.post('/:seriesId/expand', expandLimiter, async (c) => {
    const auth = c.get('auth')!;
    const seriesId = c.req.param('seriesId');
    const outcome = await deps.seriesManagementService.expandSeriesNow(auth.libraryId, auth.userId, seriesId);
    return c.json({ ok: true, ...outcome });
  });

  router.post('/:seriesId/exclude', zValidator('json', excludeFromSeriesSchema), (c) => {
    const auth = c.get('auth')!;
    const seriesId = c.req.param('seriesId');
    const { bookIds } = c.req.valid('json');
    const result = deps.seriesManagementService.excludeBooksFromSeries(auth.libraryId, seriesId, bookIds);
    return c.json({ ok: true, ...result });
  });

  router.post('/:seriesId/integrals', zValidator('json', createSeriesIntegralSchema), async (c) => {
    const auth = c.get('auth')!;
    const seriesId = c.req.param('seriesId');
    const body = c.req.valid('json');
    const result = await deps.seriesManagementService.createOrLinkIntegralForSeries({
      libraryId: auth.libraryId,
      userId: auth.userId,
      isAdmin: auth.isAdmin,
      seriesId,
      ...body
    });
    return c.json({ ok: true, ...result }, 201);
  });

  router.post(
    '/:seriesId/covers/preview-edition',
    zValidator('json', previewSeriesEditionCoversSchema),
    (c) => {
      const auth = c.get('auth')!;
      const seriesId = c.req.param('seriesId');
      const body = c.req.valid('json');
      const preview = deps.seriesCoverEditionService.previewSeriesEditionCovers({
        libraryId: auth.libraryId,
        seriesId,
        sourceBookId: body.sourceBookId,
        targetEdition: body.targetEdition
      });
      return c.json({ ok: true, ...preview });
    }
  );

  router.post(
    '/:seriesId/covers/apply-edition',
    zValidator('json', applySeriesEditionCoversSchema),
    (c) => {
      const auth = c.get('auth')!;
      const seriesId = c.req.param('seriesId');
      const body = c.req.valid('json');
      const outcome = deps.seriesCoverEditionService.applySeriesEditionCovers({
        libraryId: auth.libraryId,
        userId: auth.userId,
        seriesId,
        sourceBookId: body.sourceBookId,
        sourceCoverKey: body.sourceCoverKey,
        scope: body.scope,
        bookIds: body.bookIds,
        targetEdition: body.targetEdition ?? null,
        searchMissingInBackground: body.searchMissingInBackground
      });
      return c.json({ ok: true, ...outcome });
    }
  );

  return router;
}
