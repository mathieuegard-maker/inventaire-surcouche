// src/server/routes/profile.routes.ts
import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  collectionImportPreviewRequestSchema,
  collectionImportRequestSchema,
  deleteAccountSchema,
  householdActivityQuerySchema,
  importAiRescueSchema,
  importReportActionSchema,
  reorderDefaultGenresSchema,
  updateDefaultGenresSchema,
  updateProfileSchema
} from '../../shared/schemas/auth.schema';
import type { AuthService } from '../services/auth.service';
import type { HouseholdActivityService } from '../services/household-activity.service';
import type { StatsExportService } from '../services/stats-export.service';
import type { CollectionImportService } from '../services/collection-import.service';
import {
  clearSessionCookie,
  createRequireAuthMiddleware,
  type AppVariables
} from '../middleware/auth.middleware';
import { createUserRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import type { SecurityMonitorService } from '../services/security-monitor.service';

export function createProfileRoutes(
  authService: AuthService,
  statsExportService?: StatsExportService,
  collectionImportService?: CollectionImportService,
  securityOpts?: {
    rateLimitEnabled?: boolean;
    securityMonitor?: SecurityMonitorService;
    householdActivityService?: HouseholdActivityService;
  }
) {
  const router = new Hono<{ Variables: AppVariables }>();
  const requireAuth = createRequireAuthMiddleware(authService);
  const importLimiter = createUserRateLimitMiddleware({
    scope: 'collection_import',
    maxRequests: 20,
    windowMs: 15 * 60 * 1000,
    enabled: securityOpts?.rateLimitEnabled ?? false,
    securityMonitor: securityOpts?.securityMonitor
  });

  router.use('*', requireAuth);

  router.get('/', (c) => {
    const auth = c.get('auth')!;
    return c.json({ ok: true, profile: authService.buildProfilePayload(auth.userId) });
  });

  router.get('/activity', zValidator('query', householdActivityQuerySchema), (c) => {
    const auth = c.get('auth')!;
    if (!securityOpts?.householdActivityService) {
      return c.json({ error: { code: 'ACTIVITY_UNAVAILABLE', message: 'Journal d’activité non disponible.' } }, 503);
    }
    const query = c.req.valid('query');
    const payload = securityOpts.householdActivityService.listActivity(auth.libraryId, {
      limit: query.limit,
      offset: query.offset,
      actorUserId: query.actorUserId,
      category: query.category
    });
    c.header('Cache-Control', 'no-store');
    return c.json(payload);
  });

  router.patch('/', zValidator('json', updateProfileSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const profile = authService.updateProfile(auth.userId, body, auth.sessionTokenHash);
    return c.json({ ok: true, profile });
  });

  router.delete('/', zValidator('json', deleteAccountSchema), (c) => {
    const auth = c.get('auth')!;
    const { password } = c.req.valid('json');
    const result = authService.deleteAccount(auth.userId, password);
    clearSessionCookie(c);
    return c.json({ ok: true, ...result });
  });

  router.put('/genres', zValidator('json', updateDefaultGenresSchema), (c) => {
    const auth = c.get('auth')!;
    const { action, genre } = c.req.valid('json');
    const defaultGenres = authService.updateDefaultGenres(auth.userId, action, genre);
    return c.json({ ok: true, defaultGenres });
  });

  router.put('/genres/reorder', zValidator('json', reorderDefaultGenresSchema), (c) => {
    const auth = c.get('auth')!;
    const { genres } = c.req.valid('json');
    const defaultGenres = authService.reorderDefaultGenres(auth.userId, genres);
    return c.json({ ok: true, defaultGenres });
  });

  router.get('/export', (c) => {
    const auth = c.get('auth')!;
    if (!statsExportService) {
      return c.json({ error: { code: 'EXPORT_UNAVAILABLE', message: 'Service export non disponible.' } }, 503);
    }
    const format = c.req.query('format') === 'csv' ? 'csv' : 'json';
    const exported = statsExportService.exportLibrary(auth.libraryId, auth.userId, format);
    return new Response(exported.body, {
      status: 200,
      headers: {
        'Content-Type': exported.contentType,
        'Content-Disposition': `attachment; filename="${exported.filename}"`,
        'Cache-Control': 'no-store'
      }
    });
  });

  router.post('/import/preview', importLimiter, zValidator('json', collectionImportPreviewRequestSchema), async (c) => {
    if (!collectionImportService) {
      return c.json({ error: { code: 'IMPORT_UNAVAILABLE', message: 'Service import non disponible.' } }, 503);
    }
    const body = c.req.valid('json');
    const preview = await collectionImportService.previewUploadedFile({
      filename: body.filename,
      contentBase64: body.contentBase64,
      hasHeaderRow: body.hasHeaderRow
    });
    return c.json({ ok: true, preview });
  });

  router.post('/import', importLimiter, zValidator('json', collectionImportRequestSchema), async (c) => {
    const auth = c.get('auth')!;
    if (!collectionImportService) {
      return c.json({ error: { code: 'IMPORT_UNAVAILABLE', message: 'Service import non disponible.' } }, 503);
    }
    const body = c.req.valid('json');
    const enqueued = await collectionImportService.enqueueImportJob({
      userId: auth.userId,
      libraryId: auth.libraryId,
      filename: body.filename,
      contentBase64: body.contentBase64,
      defaultStatus: body.defaultStatus,
      hasHeaderRow: body.hasHeaderRow,
      columnMapping: body.columnMapping
    });
    return c.json({ ok: true, ...enqueued }, 202);
  });

  router.get('/imports', (c) => {
    const auth = c.get('auth')!;
    if (!collectionImportService) {
      return c.json({ error: { code: 'IMPORT_UNAVAILABLE', message: 'Service import non disponible.' } }, 503);
    }
    const limit = Number(c.req.query('limit') || 10) || 10;
    const imports = collectionImportService.listUserImportJobs(auth.userId, auth.libraryId, limit);
    return c.json({ ok: true, imports });
  });

  router.get('/imports/:jobId/report', (c) => {
    const auth = c.get('auth')!;
    if (!collectionImportService) {
      return c.json({ error: { code: 'IMPORT_UNAVAILABLE', message: 'Service import non disponible.' } }, 503);
    }
    const jobId = c.req.param('jobId');
    const rawBucket = c.req.query('bucket');
    const bucket =
      rawBucket === 'certain' || rawBucket === 'doubt' || rawBucket === 'failed' || rawBucket === 'all'
        ? rawBucket
        : 'all';
    const search = c.req.query('q') || undefined;
    const page = Number(c.req.query('page') || 1) || 1;
    const pageSize = Number(c.req.query('pageSize') || 20) || 20;

    const report = collectionImportService.getUserImportReport({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      bucket,
      search,
      page,
      pageSize
    });
    return c.json({ ok: true, report });
  });

  router.get('/imports/:jobId/report.csv', (c) => {
    const auth = c.get('auth')!;
    if (!collectionImportService) {
      return c.json({ error: { code: 'IMPORT_UNAVAILABLE', message: 'Service import non disponible.' } }, 503);
    }
    const jobId = c.req.param('jobId');
    const scope = c.req.query('scope') === 'all' ? 'all' : 'issues';
    const csv = collectionImportService.exportUserImportReportCsv({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      scope
    });
    return new Response(csv.body, {
      status: 200,
      headers: {
        'Content-Type': csv.contentType,
        'Content-Disposition': `attachment; filename="${csv.filename}"`,
        'Cache-Control': 'no-store'
      }
    });
  });

  router.post('/imports/:jobId/report/action', zValidator('json', importReportActionSchema), (c) => {
    const auth = c.get('auth')!;
    if (!collectionImportService) {
      return c.json({ error: { code: 'IMPORT_UNAVAILABLE', message: 'Service import non disponible.' } }, 503);
    }
    const jobId = c.req.param('jobId');
    const body = c.req.valid('json');
    const outcome = collectionImportService.updateImportReportRow({
      userId: auth.userId,
      libraryId: auth.libraryId,
      jobId,
      rowNumber: body.rowNumber,
      action: body.action,
      resolvedBookId: body.resolvedBookId,
      resolvedIsbn13: body.resolvedIsbn13
    });
    return c.json({ ok: true, ...outcome });
  });

  router.post('/imports/:jobId/ai-rescue', zValidator('json', importAiRescueSchema), (c) => {
    const auth = c.get('auth')!;
    if (!collectionImportService) {
      return c.json({ error: { code: 'IMPORT_UNAVAILABLE', message: 'Service import non disponible.' } }, 503);
    }
    const jobId = c.req.param('jobId');
    const body = c.req.valid('json');
    const outcome = collectionImportService.startImportAiWebRescue({
      userId: auth.userId,
      libraryId: auth.libraryId,
      isAdmin: auth.isAdmin,
      jobId,
      retryAlreadyTried: body.retryAlreadyTried,
      maxItems: body.maxItems
    });
    return c.json({ ok: true, ...outcome }, 201);
  });

  return router;
}
