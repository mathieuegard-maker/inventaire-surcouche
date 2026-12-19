// src/server/routes/shelves.routes.ts
// Routes Espace Foyer : configuration et gestion des étagères hiérarchiques (1 à 3 niveaux).

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  batchShelfSchema,
  createShelfSchema,
  deleteShelfSchema,
  reorderShelvesSchema,
  shelfConfigSchema,
  updateShelfSchema
} from '../../shared/schemas';
import type { AppVariables } from '../middleware/auth.middleware';
import type { ShelfService } from '../services/shelf.service';

export function createShelvesRoutes(deps: {
  shelfService: ShelfService;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const router = new Hono<{ Variables: AppVariables }>();
  router.use('*', deps.requireAuth);

  router.get('/', (c) => {
    const auth = c.get('auth')!;
    const payload = deps.shelfService.getLibraryShelvesPayload(auth.libraryId);
    c.header('Cache-Control', 'no-store');
    return c.json({ ok: true, ...payload });
  });

  router.put('/config', zValidator('json', shelfConfigSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const payload = deps.shelfService.updateConfig({
      libraryId: auth.libraryId,
      userId: auth.userId,
      levelLabels: body.levelLabels,
      overflowMode: body.overflowMode
    });
    return c.json({ ok: true, ...payload });
  });

  router.post('/reorder', zValidator('json', reorderShelvesSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const payload = deps.shelfService.reorderShelves({
      libraryId: auth.libraryId,
      parentId: body.parentId,
      orderedIds: body.orderedIds
    });
    return c.json({ ok: true, ...payload });
  });

  router.post('/batch', zValidator('json', batchShelfSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = deps.shelfService.assignBatchShelf({
      libraryId: auth.libraryId,
      userId: auth.userId,
      bookIds: body.bookIds,
      seriesIds: body.seriesIds,
      shelfId: body.shelfId
    });
    return c.json({ ok: true, ...result });
  });

  router.post('/', zValidator('json', createShelfSchema), (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const shelf = deps.shelfService.createShelf({
      libraryId: auth.libraryId,
      name: body.name,
      parentId: body.parentId
    });
    const payload = deps.shelfService.getLibraryShelvesPayload(auth.libraryId);
    return c.json({ ok: true, shelf, ...payload }, 201);
  });

  router.patch('/:shelfId', zValidator('json', updateShelfSchema), (c) => {
    const auth = c.get('auth')!;
    const shelfId = c.req.param('shelfId');
    const body = c.req.valid('json');
    const payload = deps.shelfService.updateShelf({
      libraryId: auth.libraryId,
      shelfId,
      name: body.name,
      parentId: body.parentId,
      sortOrder: body.sortOrder
    });
    return c.json({ ok: true, ...payload });
  });

  router.delete('/:shelfId', zValidator('json', deleteShelfSchema), (c) => {
    const auth = c.get('auth')!;
    const shelfId = c.req.param('shelfId');
    const body = c.req.valid('json');
    const payload = deps.shelfService.deleteShelf({
      libraryId: auth.libraryId,
      shelfId,
      mode: body.mode,
      targetShelfId: body.targetShelfId
    });
    return c.json({ ok: true, ...payload });
  });

  return router;
}
