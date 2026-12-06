// src/server/routes/library.routes.ts
// Routes Espace Foyer : batch-status, batch-genres, PATCH /books/:bookId (Couche 3) & DELETE /books/:bookId/overrides.

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  batchGenresSchema,
  batchStatusSchema,
  libraryBookOverridePatchSchema,
  manualBookMatchMergeSchema,
  mergeBooksSchema
} from '../../shared/schemas';
import type { AppVariables } from '../middleware/auth.middleware';
import type { LibraryService } from '../services/library.service';
import type { ManualBookMatchService } from '../services/manual-book-match.service';

export function createLibraryRoutes(deps: {
  libraryService: LibraryService;
  manualBookMatchService?: ManualBookMatchService;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  router.use('*', deps.requireAuth);

  router.post('/books/batch-status', zValidator('json', batchStatusSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = deps.libraryService.applyBatchStatus({
      libraryId: auth.libraryId,
      userId: auth.userId,
      bookIds: body.bookIds,
      status: body.status,
      lentDecisions: body.lentDecisions
    });
    return c.json({ ok: true, ...result });
  });

  router.post('/books/batch-genres', zValidator('json', batchGenresSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = deps.libraryService.applyBatchGenres({
      libraryId: auth.libraryId,
      userId: auth.userId,
      bookIds: body.bookIds,
      seriesIds: body.seriesIds,
      mainCategory: body.mainCategory,
      genres: body.genres,
      genresMode: body.genresMode
    });
    return c.json({ ok: true, ...result });
  });

  router.post('/books/merge', zValidator('json', mergeBooksSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = deps.libraryService.mergeBooksForLibrary({
      libraryId: auth.libraryId,
      userId: auth.userId,
      keepBookId: body.keepBookId,
      dropBookId: body.dropBookId,
      overrides: body.overrides
    });
    return c.json({ ok: true, ...result });
  });

  router.patch('/books/:bookId', zValidator('json', libraryBookOverridePatchSchema), (c) => {
    const auth = c.get('auth')!;
    const bookId = c.req.param('bookId');
    const patch = c.req.valid('json');
    const book = deps.libraryService.updateBookOverrides(auth.libraryId, auth.userId, bookId, patch, {
      isAdmin: auth.isAdmin
    });
    return c.json({ ok: true, book });
  });

  router.delete('/books/:bookId/overrides', (c) => {
    const auth = c.get('auth')!;
    const bookId = c.req.param('bookId');
    const book = deps.libraryService.resetBookOverrides(auth.libraryId, auth.userId, bookId);
    return c.json({ ok: true, book });
  });

  // ==================== RATTRAPAGE NOCTURNE DES FICHES MANUELLES ====================

  router.get('/manual-matches', (c) => {
    const auth = c.get('auth')!;
    const matches = deps.manualBookMatchService
      ? deps.manualBookMatchService.listPendingForLibrary(auth.libraryId)
      : [];
    return c.json({ ok: true, matches });
  });

  router.post(
    '/manual-matches/:bookId/merge',
    zValidator('json', manualBookMatchMergeSchema),
    async (c) => {
      const auth = c.get('auth')!;
      if (!deps.manualBookMatchService) {
        return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Service non disponible.' } }, 503);
      }
      const bookId = c.req.param('bookId');
      const body = c.req.valid('json');
      const result = await deps.manualBookMatchService.acceptAndMerge({
        libraryId: auth.libraryId,
        userId: auth.userId,
        manualBookId: bookId,
        targetIsbn13: body.targetIsbn13,
        overrides: body.overrides
      });
      return c.json({ ok: true, ...result });
    }
  );

  router.post('/manual-matches/:bookId/reject', (c) => {
    const auth = c.get('auth')!;
    if (!deps.manualBookMatchService) {
      return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Service non disponible.' } }, 503);
    }
    const bookId = c.req.param('bookId');
    const result = deps.manualBookMatchService.rejectSuggestion(auth.libraryId, bookId);
    return c.json(result);
  });

  router.post('/manual-matches/:bookId/mute', (c) => {
    const auth = c.get('auth')!;
    if (!deps.manualBookMatchService) {
      return c.json({ error: { code: 'SERVICE_UNAVAILABLE', message: 'Service non disponible.' } }, 503);
    }
    const bookId = c.req.param('bookId');
    const result = deps.manualBookMatchService.muteManualBook(auth.libraryId, bookId);
    return c.json(result);
  });

  return router;
}
