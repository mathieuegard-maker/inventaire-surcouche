// src/server/routes/admin.routes.ts
// Routes Console Administration (`/api/admin/*`, protégées par requireAuth + requireAdmin).

import { Hono, type MiddlewareHandler } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  adminBenchmarkGradeSchema,
  adminCatalogDeleteSchema,
  adminCatalogPatchSchema,
  adminContactComposeSchema,
  adminContactReplySchema,
  adminContactStatusSchema,
  adminDefaultGenresSchema,
  adminMaintenanceTaskSchema,
  adminResetCatalogSchema
} from '../../shared/schemas';
import {
  ADMIN_CATALOG_SORT_KEYS,
  type AdminCatalogSortKey,
  type CollectiveProposalStatus,
  type ContactThreadStatus
} from '../../shared/types/domain.types';
import type { ServerConfig } from '../config';
import type { AppVariables } from '../middleware/auth.middleware';
import type { AdminService } from '../services/admin.service';
import type { CollectiveService } from '../services/collective.service';
import type { ContactService } from '../services/contact.service';
import { AppError } from '../middleware/error.middleware';

export function createAdminRoutes(deps: {
  adminService: AdminService;
  collectiveService?: CollectiveService;
  contactService?: ContactService;
  config?: ServerConfig;
  requireAuth: MiddlewareHandler<{ Variables: AppVariables }>;
  requireAdmin: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const router = new Hono<{ Variables: AppVariables }>();

  router.use('*', deps.requireAuth);
  router.use('*', deps.requireAdmin);

  router.get('/overview', (c) => {
    const rawDays = Number(c.req.query('days') || 30);
    const days = rawDays === 7 || rawDays === 90 || rawDays === 365 ? rawDays : 30;
    return c.json({ ok: true, overview: deps.adminService.getOverview(days) });
  });

  router.get('/catalog', (c) => {
    const search = c.req.query('search') || undefined;
    const rawFilter = c.req.query('filter');
    const filter =
      rawFilter === 'no_cover' || rawFilter === 'no_series' ? rawFilter : 'all';
    const category = c.req.query('category') || undefined;
    const rawSort = c.req.query('sort') || 'updated_desc';
    const sort: AdminCatalogSortKey = (ADMIN_CATALOG_SORT_KEYS as readonly string[]).includes(rawSort)
      ? (rawSort as AdminCatalogSortKey)
      : 'updated_desc';
    const page = Number(c.req.query('page') || 1) || 1;
    const pageSize = Number(c.req.query('pageSize') || 24) || 24;

    const result = deps.adminService.listCatalog({ search, filter, category, sort, page, pageSize });
    return c.json({ ok: true, ...result });
  });

  router.patch('/catalog/bulk', zValidator('json', adminCatalogPatchSchema), (c) => {
    const body = c.req.valid('json');
    const result = deps.adminService.updateCatalogBulk(body);
    return c.json({ ok: true, ...result });
  });

  router.post('/catalog/delete', zValidator('json', adminCatalogDeleteSchema), (c) => {
    const { bookIds } = c.req.valid('json');
    const result = deps.adminService.deleteCatalogBooks(bookIds);
    return c.json({ ok: true, ...result });
  });

  router.get('/default-genres', (c) => {
    return c.json({ ok: true, defaultGenres: deps.adminService.listGlobalDefaultGenres() });
  });

  router.put('/default-genres', zValidator('json', adminDefaultGenresSchema), (c) => {
    const { genres } = c.req.valid('json');
    const defaultGenres = deps.adminService.setGlobalDefaultGenres(genres);
    return c.json({ ok: true, defaultGenres });
  });

  router.post('/default-genres/reset', (c) => {
    const defaultGenres = deps.adminService.resetGlobalDefaultGenres();
    return c.json({ ok: true, defaultGenres });
  });

  router.get('/users', (c) => {
    return c.json({ ok: true, users: deps.adminService.listUsers() });
  });

  router.post('/users/:userId/reset-ai-quota', (c) => {
    const userId = c.req.param('userId');
    deps.adminService.resetUserAiQuota(userId);
    return c.json({ ok: true });
  });

  router.post('/users/:userId/ban', (c) => {
    const auth = c.get('auth')!;
    const userId = c.req.param('userId');
    const result = deps.adminService.setUserBanned(userId, auth.userId, true);
    return c.json({ ok: true, ...result });
  });

  router.post('/users/:userId/unban', (c) => {
    const auth = c.get('auth')!;
    const userId = c.req.param('userId');
    const result = deps.adminService.setUserBanned(userId, auth.userId, false);
    return c.json({ ok: true, ...result });
  });

  router.get('/logs', (c) => {
    const channel = c.req.query('channel') || undefined;
    const stage = c.req.query('stage') || undefined;
    const status = c.req.query('status') || undefined;
    const query = c.req.query('query') || undefined;
    const limit = Number(c.req.query('limit') || 100) || 100;
    return c.json({ ok: true, logs: deps.adminService.listLogs({ channel, stage, status, query, limit }) });
  });

  router.delete('/logs', (c) => {
    const days = Number(c.req.query('days') || 30) || 30;
    const res = deps.adminService.purgeLogs(days);
    return c.json({ ok: true, ...res });
  });

  router.post('/maintenance/:task', async (c) => {
    const auth = c.get('auth')!;
    const parsed = adminMaintenanceTaskSchema.safeParse(c.req.param('task'));
    if (!parsed.success) {
      throw new AppError(400, 'INVALID_MAINTENANCE_TASK', 'Tâche de maintenance inconnue.');
    }
    const dryRun = c.req.query('dryRun') === '1' || c.req.query('dryRun') === 'true';
    const cacheOnly = c.req.query('cacheOnly') === '1' || c.req.query('cacheOnly') === 'true';
    const ignoreActivationGate = c.req.query('ignoreGate') === '1' || c.req.query('ignoreGate') === 'true';
    const result = await deps.adminService.runMaintenanceTask(parsed.data, {
      dryRun,
      allowNetworkFetch: !cacheOnly,
      adminUserId: auth.userId,
      ignoreActivationGate
    });
    return c.json({ ok: true, task: parsed.data, result });
  });

  router.get('/import-benchmarks', (c) => {
    const limit = Number(c.req.query('limit') || 15) || 15;
    const data = deps.adminService.listImportBenchmarks(limit);
    const pendingGroundTruth = deps.adminService.getPendingGroundTruthMeta();
    return c.json({ ok: true, ...data, pendingGroundTruth });
  });

  router.get('/import-benchmarks/pending-ground-truth', (c) => {
    const pendingGroundTruth = deps.adminService.getPendingGroundTruthMeta();
    return c.json({ ok: true, pendingGroundTruth });
  });

  router.post(
    '/import-benchmarks/pending-ground-truth',
    zValidator('json', adminBenchmarkGradeSchema),
    async (c) => {
      const body = c.req.valid('json');
      const pendingGroundTruth = await deps.adminService.savePendingGroundTruth(body);
      return c.json({ ok: true, pendingGroundTruth });
    }
  );

  router.delete('/import-benchmarks/pending-ground-truth', async (c) => {
    await deps.adminService.clearPendingGroundTruth();
    return c.json({ ok: true });
  });

  router.get('/import-benchmarks/:jobId/grade', async (c) => {
    const jobId = c.req.param('jobId');
    const res = await deps.adminService.getImportBenchmarkGrade(jobId);
    return c.json({ ok: true, ...res });
  });

  router.post(
    '/import-benchmarks/:jobId/grade',
    zValidator('json', adminBenchmarkGradeSchema),
    async (c) => {
      const jobId = c.req.param('jobId');
      const body = c.req.valid('json');
      const res = await deps.adminService.gradeImportBenchmark(jobId, body);
      return c.json({ ok: true, ...res });
    }
  );

  router.post('/import-benchmarks/:jobId/regrade', async (c) => {
    const jobId = c.req.param('jobId');
    const res = await deps.adminService.regradeImportBenchmark(jobId);
    return c.json({ ok: true, ...res });
  });

  router.get('/import-benchmarks/:jobId/report.md', async (c) => {
    const jobId = c.req.param('jobId');
    const found = await deps.adminService.getBenchmarkMarkdownReport(jobId);
    if (!found) {
      throw new AppError(404, 'BENCHMARK_REPORT_NOT_FOUND', 'Aucun rapport Markdown généré pour ce lot.');
    }
    return new Response(found.markdown, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${found.filename}"`,
        'Cache-Control': 'no-store'
      }
    });
  });

  router.get('/import-benchmarks/:jobId/series-report.md', async (c) => {
    const jobId = c.req.param('jobId');
    const found = await deps.adminService.getBenchmarkSeriesMarkdownReport(jobId);
    if (!found) {
      throw new AppError(404, 'BENCHMARK_SERIES_REPORT_NOT_FOUND', 'Aucun rapport séries généré pour ce lot.');
    }
    return new Response(found.markdown, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${found.filename}"`,
        'Cache-Control': 'no-store'
      }
    });
  });

  router.post('/reset-book-catalog', zValidator('json', adminResetCatalogSchema), async (c) => {
    // BB-08 : désactive la réinitialisation destructive de test en production (autorisée uniquement en dev/test)
    if (deps.config && deps.config.appEnv === 'production' && deps.config.nodeEnv !== 'test') {
      throw new AppError(
        403,
        'FORBIDDEN_IN_PRODUCTION',
        'La réinitialisation complète du catalogue de test est désactivée en production.'
      );
    }
    const result = await deps.adminService.resetBookCatalogForTests();
    return c.json({ ok: true, ...result });
  });

  // ==================== MESSAGERIE SUPPORT ADMIN ====================

  const requireContactService = (): ContactService => {
    if (!deps.contactService) {
      throw new AppError(503, 'CONTACT_STORE_UNAVAILABLE', 'Messagerie admin indisponible.');
    }
    return deps.contactService;
  };

  router.get('/messages', (c) => {
    const rawStatus = c.req.query('status') || 'all';
    const status: ContactThreadStatus | 'all' =
      rawStatus === 'open' || rawStatus === 'replied' || rawStatus === 'closed' ? rawStatus : 'all';
    const search = c.req.query('search') || undefined;
    const limit = Number(c.req.query('limit') || 100) || 100;
    const data = requireContactService().listThreadsForAdmin({ status, search, limit });
    return c.json({ ok: true, ...data });
  });

  router.post('/messages/compose', zValidator('json', adminContactComposeSchema), async (c) => {
    const auth = c.get('auth')!;
    const body = c.req.valid('json');
    const result = await requireContactService().composeAsAdmin({
      adminAuth: auth,
      input: body
    });
    return c.json({ ok: true, ...result }, 201);
  });

  router.get('/messages/:threadId', (c) => {
    const threadId = c.req.param('threadId');
    const thread = requireContactService().getThreadDetailForAdmin(threadId);
    return c.json({ ok: true, thread });
  });

  router.post('/messages/:threadId/reply', zValidator('json', adminContactReplySchema), async (c) => {
    const auth = c.get('auth')!;
    const threadId = c.req.param('threadId');
    const { message } = c.req.valid('json');
    const result = await requireContactService().replyAsAdmin({
      threadId,
      adminAuth: auth,
      message
    });
    return c.json({ ok: true, ...result });
  });

  router.patch('/messages/:threadId/status', zValidator('json', adminContactStatusSchema), (c) => {
    const threadId = c.req.param('threadId');
    const { status } = c.req.valid('json');
    const thread = requireContactService().updateThreadStatusForAdmin(threadId, status);
    return c.json({ ok: true, thread });
  });

  router.delete('/messages/:threadId', (c) => {
    const threadId = c.req.param('threadId');
    requireContactService().deleteThreadForAdmin(threadId);
    return c.json({ ok: true, deleted: true });
  });

  // ==================== INTELLIGENCE COLLECTIVE (COUCHE 1.5) & PROMOTION ADMIN ====================

  const requireCollectiveService = () => {
    if (!deps.collectiveService) {
      throw new AppError(503, 'COLLECTIVE_UNAVAILABLE', 'Service intelligence collective indisponible.');
    }
    return deps.collectiveService;
  };

  router.get('/collective/status', (c) => {
    const rawStatus = c.req.query('status');
    const status: CollectiveProposalStatus | 'all' =
      rawStatus === 'pending' ||
      rawStatus === 'auto_applied' ||
      rawStatus === 'admin_approved' ||
      rawStatus === 'admin_rejected'
        ? rawStatus
        : 'all';
    const svc = requireCollectiveService();
    return c.json({
      ok: true,
      status: svc.getStatus(),
      proposals: svc.listProposals({ status, limit: 100 })
    });
  });

  router.post('/collective/simulate', (c) => {
    const svc = requireCollectiveService();
    const ignoreActivationGate = c.req.query('ignoreGate') !== '0';
    const report = svc.runEvaluationPass({
      dryRun: true,
      ignoreActivationGate
    });
    return c.json({ ok: true, report });
  });

  router.post('/collective/proposals/:proposalId/approve', (c) => {
    const auth = c.get('auth')!;
    const proposalId = c.req.param('proposalId');
    const proposal = requireCollectiveService().approveProposal(proposalId, auth.userId);
    return c.json({ ok: true, proposal });
  });

  router.post('/collective/proposals/:proposalId/reject', (c) => {
    const auth = c.get('auth')!;
    const proposalId = c.req.param('proposalId');
    const proposal = requireCollectiveService().rejectProposal(proposalId, auth.userId);
    return c.json({ ok: true, proposal });
  });

  router.post('/collective/promote-admin-overrides', (c) => {
    const auth = c.get('auth')!;
    const dryRun = c.req.query('dryRun') === '1' || c.req.query('dryRun') === 'true';
    const report = deps.adminService.promoteAdminOverrides({
      adminUserId: auth.userId,
      dryRun
    });
    return c.json({ ok: true, report });
  });

  return router;
}
