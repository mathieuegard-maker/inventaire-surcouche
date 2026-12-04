// src/server/routes/books.routes.ts
// Routes Livres & Acquisition : resolve-isbn, manual, GET /:bookId, GET /:bookId/covers.

import crypto from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  manualBookCreateSchema,
  quickCheckLogSchema,
  replaceBookSchema,
  resolveIsbnSchema,
  retryPhotoItemBnfSchema
} from '../../shared/schemas';
import type { AppVariables } from '../middleware/auth.middleware';
import { createRateLimitMiddleware } from '../middleware/rate-limit.middleware';
import type { LogRepository } from '../repositories/log.repo';
import type { IngestionService } from '../services/acquisition/ingestion.service';
import type { TextBookResolverService } from '../services/acquisition/text-book-resolver.service';
import type { LibraryService } from '../services/library.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import { extractClientIp } from '../utils/ssrf-guard.util';

export function createBooksRoutes(deps: {
  ingestionService: IngestionService;
  libraryService: LibraryService;
  textBookResolver?: TextBookResolverService;
  logRepo?: LogRepository;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  securityMonitor?: SecurityMonitorService;
  rateLimitEnabled?: boolean;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  const rlEnabled = deps.rateLimitEnabled ?? false;
  const userKey = (c: Parameters<NonNullable<Parameters<typeof createRateLimitMiddleware>[0]['keyResolver']>>[0]) => {
    const auth = (c.get as (k: string) => { userId?: string } | undefined)('auth');
    return auth?.userId ? `u:${auth.userId}` : extractClientIp((n) => c.req.header(n));
  };
  const onBlocked = (info: { clientIp: string; route: string; scope: string; count: number }) => {
    deps.securityMonitor?.recordEvent({
      eventType: 'RESOURCE_RATE_LIMITED',
      severity: 'medium',
      clientIp: info.clientIp,
      route: info.route,
      details: { scope: info.scope, count: info.count }
    });
  };
  const resolveLimiter = createRateLimitMiddleware({
    scope: 'books_resolve',
    maxRequests: 120,
    windowMs: 15 * 60 * 1000,
    enabled: rlEnabled,
    keyResolver: userKey,
    onBlocked
  });
  const lookupLimiter = createRateLimitMiddleware({
    scope: 'books_lookup',
    maxRequests: 90,
    windowMs: 15 * 60 * 1000,
    enabled: rlEnabled,
    keyResolver: userKey,
    onBlocked
  });

  router.use('*', deps.requireAuth);

  router.post('/resolve-isbn', resolveLimiter, zValidator('json', resolveIsbnSchema), async (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const outcome = await deps.ingestionService.resolveIsbns({
      rawIsbns: body.isbns,
      channel: body.channel,
      action: body.action,
      userId: auth.userId,
      libraryId: auth.libraryId
    });
    return c.json({ ok: true, ...outcome });
  });

  router.post('/manual', zValidator('json', manualBookCreateSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const outcome = deps.libraryService.createManualBook({
      libraryId: auth.libraryId,
      userId: auth.userId,
      isAdmin: auth.isAdmin,
      ...body
    });
    return c.json({ ok: true, ...outcome }, 201);
  });

  router.post('/lookup', lookupLimiter, zValidator('json', retryPhotoItemBnfSchema), async (c) => {
    const auth = c.get('auth')!;
    const startedAt = Date.now();
    const hints = c.req.valid('json');
    const options = deps.textBookResolver ? await deps.textBookResolver.searchCandidates(hints) : [];
    deps.logRepo?.safeAppend({
      traceId: `lkp_${crypto.randomBytes(6).toString('hex')}`,
      userId: auth.userId,
      channel: 'text_search',
      stage: 'book_lookup',
      step: 'candidates',
      status: options.length > 0 ? 'ok' : 'warn',
      durationMs: Date.now() - startedAt,
      summary: `Lookup candidats ("${hints.title || hints.series || hints.isbn || '—'}") -> ${options.length} résultat(s)`,
      payload: {
        hints,
        count: options.length,
        topIsbns: options.slice(0, 5).map((o) => o.isbn13)
      }
    });
    return c.json({ ok: true, options });
  });

  router.post('/quick-check-log', zValidator('json', quickCheckLogSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    deps.logRepo?.safeAppend({
      traceId: `qck_${crypto.randomBytes(6).toString('hex')}`,
      userId: auth.userId,
      channel: 'quick_check',
      stage: 'stage1_isbn',
      step: body.source === 'local_mirror' ? 'local_mirror_hit' : 'server_hit',
      status: 'ok',
      durationMs: 0,
      summary: `ISBN ${body.isbn13} -> miroir local "${body.title ?? '?'}" [statut: ${body.ownershipStatus}${body.coveredByIntegral ? ', via intégrale' : ''}]`,
      payload: {
        isbn13: body.isbn13,
        bookId: body.bookId ?? null,
        title: body.title ?? null,
        ownershipStatus: body.ownershipStatus,
        coveredByIntegral: body.coveredByIntegral,
        source: body.source
      }
    });
    return c.json({ ok: true });
  });

  router.post('/:bookId/replace', zValidator('json', replaceBookSchema), async (c) => {
    const auth = c.get('auth')!;
    const bookId = c.req.param('bookId');
    const body = c.req.valid('json');
    const outcome = await deps.libraryService.replaceBookInLibrary({
      libraryId: auth.libraryId,
      userId: auth.userId,
      oldBookId: bookId,
      targetIsbn13: body.targetIsbn13
    });
    return c.json({ ok: true, ...outcome });
  });

  router.get('/:bookId/covers', async (c) => {
    const auth = c.get('auth')!;
    const bookId = c.req.param('bookId');
    const includeExternal = c.req.query('external') === '1' || c.req.query('external') === 'true';
    const covers = await deps.libraryService.listBookCoverCandidates(auth.libraryId, bookId, includeExternal);
    return c.json({ ok: true, covers });
  });

  router.get('/:bookId', (c) => {
    const auth = c.get('auth')!;
    const bookId = c.req.param('bookId');
    const detail = deps.libraryService.getBookDetail(auth.libraryId, auth.userId, bookId, auth.isAdmin);
    return c.json({ ok: true, ...detail });
  });

  return router;
}
