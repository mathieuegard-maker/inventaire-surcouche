// src/server/app.ts
// Fabrique d'application Hono injectable et 100 % testable sur SQLite :memory:.

import crypto from 'node:crypto';
import path from 'node:path';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { APP_VERSION } from '../shared/version';
import type { DatabaseAdapter } from './db/database.adapter';
import type { ServerConfig } from './config';
import type { MailSender } from './connectors/resend.connector';
import { createMailConnector } from './connectors/mail.connector';
import {
  createBibliographicConnectors,
  PriorityRateLimiter,
  type BibliographicConnectors
} from './connectors';
import { createGeminiConnector, type GeminiConnector } from './connectors/gemini.connector';
import { createWebPushConnector, type WebPushSender } from './connectors/webpush.connector';
import { UserRepository } from './repositories/user.repo';
import { AiBudgetRepository } from './repositories/ai-budget.repo';
import { LibraryRepository } from './repositories/library.repo';
import { CatalogRepository } from './repositories/catalog.repo';
import { JobRepository } from './repositories/job.repo';
import { LogRepository } from './repositories/log.repo';
import { LoanRepository } from './repositories/loan.repo';
import { ReadingRepository } from './repositories/reading.repo';
import { NotificationRepository } from './repositories/notification.repo';
import { SocialRepository } from './repositories/social.repo';
import { AdminRepository } from './repositories/admin.repo';
import { ContactRepository } from './repositories/contact.repo';
import { SecurityRepository } from './repositories/security.repo';
import { ManualBookMatchRepository } from './repositories/manual-match.repo';
import { CollectiveRepository } from './repositories/collective.repo';
import { HouseholdActivityRepository } from './repositories/household-activity.repo';
import { ShelfRepository } from './repositories/shelf.repo';
import { AuthService } from './services/auth.service';
import { CoverService } from './services/cover.service';
import { CollectionGuardService } from './services/acquisition/collection-guard.service';
import { BookIdentifierService } from './services/acquisition/book-identifier.service';
import { SeriesDiscoveryService } from './services/acquisition/series-discovery.service';
import { SeriesVolumeCommitService } from './services/acquisition/series-volume-commit.service';
import { TextBookResolverService } from './services/acquisition/text-book-resolver.service';
import { ComparisonTableService } from './services/acquisition/comparison-table.service';
import { SeriesGraphService } from './services/acquisition/series-graph.service';
import { IngestionService } from './services/acquisition/ingestion.service';
import { LoanService } from './services/loan.service';
import { LibraryService } from './services/library.service';
import { ShelfService } from './services/shelf.service';
import { ManualBookMatchService } from './services/manual-book-match.service';
import { SyncService } from './services/sync.service';
import { ReadingService } from './services/reading.service';
import { PhotoAiService } from './services/photo-ai.service';
import { VoiceAiService } from './services/voice-ai.service';
import { AiQuotaService } from './services/ai-quota.service';
import { SearchService } from './services/search.service';
import { SeriesManagementService } from './services/series-management.service';
import { SeriesCoverEditionService } from './services/series-cover-edition.service';
import { NotificationService } from './services/notification.service';
import { SocialService } from './services/social.service';
import { StatsExportService } from './services/stats-export.service';
import { CollectionImportService } from './services/collection-import.service';
import { AdminService } from './services/admin.service';
import { CollectiveService } from './services/collective.service';
import { HouseholdActivityService } from './services/household-activity.service';
import { ContactService } from './services/contact.service';
import { SecurityMonitorService } from './services/security-monitor.service';
import { BackgroundWorker } from './workers/background-worker';
import { CronScheduler } from './workers/cron-scheduler';
import { createApiRouter } from './routes';
import { handleServerError } from './middleware/error.middleware';
import { createCsrfOriginMiddleware } from './middleware/csrf-origin.middleware';
import { extractClientIp, type DnsLookupFn } from './utils/ssrf-guard.util';

export interface CreateAppOptions {
  db: DatabaseAdapter;
  config: ServerConfig;
  mailSender?: MailSender;
  webPushSender?: WebPushSender;
  connectors?: BibliographicConnectors;
  geminiConnector?: GeminiConnector;
  coverFetchImpl?: typeof fetch;
  dnsLookup?: DnsLookupFn;
  rateLimitEnabled?: boolean;
}

export function createApp(options: CreateAppOptions) {
  const startedAt = Date.now();
  const app = new Hono();

  app.onError(handleServerError);

  // En-têtes de sécurité, CSP stricte (SEC-11) & Permissions Caméra PWA
  const CONTENT_SECURITY_POLICY = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https:",
    "connect-src 'self' blob: data:",
    "media-src 'self' blob:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join('; ');

  app.use('*', async (c, next) => {
    await next();
    c.header('Content-Security-Policy', CONTENT_SECURITY_POLICY);
    c.header('Cross-Origin-Opener-Policy', 'same-origin');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=()');
    if (c.req.header('x-forwarded-proto') === 'https' || options.config.nodeEnv === 'production') {
      c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    if (options.config.appEnv === 'dev') {
      c.header('X-Robots-Tag', 'noindex, nofollow, noarchive');
    }
  });

  if (options.config.appEnv === 'dev') {
    app.get('/robots.txt', (c) => {
      c.header('Cache-Control', 'no-cache');
      return c.text('User-agent: *\nDisallow: /\n', 200);
    });
  }

  // Repositories SQL standard
  const userRepo = new UserRepository(options.db);
  const aiBudgetRepo = new AiBudgetRepository(options.db);
  const libraryRepo = new LibraryRepository(options.db);
  const catalogRepo = new CatalogRepository(options.db);
  const jobRepo = new JobRepository(options.db);
  const logRepo = new LogRepository(options.db);
  const loanRepo = new LoanRepository(options.db);
  const readingRepo = new ReadingRepository(options.db);
  const notifRepo = new NotificationRepository(options.db);
  const socialRepo = new SocialRepository(options.db);
  const adminRepo = new AdminRepository(options.db);
  const contactRepo = new ContactRepository(options.db);
  const securityRepo = new SecurityRepository(options.db);
  const manualMatchRepo = new ManualBookMatchRepository(options.db);
  const collectiveRepo = new CollectiveRepository(options.db);
  const householdActivityRepo = new HouseholdActivityRepository(options.db);
  const shelfRepo = new ShelfRepository(options.db);

  // Référence différée vers securityMonitor (instancié après notificationService) et déconnexion SSE au ban (BB-07)
  let securityMonitorRef: SecurityMonitorService | null = null;
  let disconnectUserSseRef: ((userId: string) => void) | null = null;

  // SEC-11 : Défense CSRF en profondeur sur toutes les mutations /api/* (Origin / Referer / Sec-Fetch-Site)
  app.use(
    '/api/*',
    createCsrfOriginMiddleware({
      nodeEnv: options.config.nodeEnv,
      onBlocked: (info) => {
        securityMonitorRef?.recordEvent({
          eventType: 'CSRF_ORIGIN_BLOCKED',
          severity: 'high',
          clientIp: info.clientIp,
          route: info.route,
          details: {
            origin: info.origin,
            referer: info.referer,
            secFetchSite: info.secFetchSite,
            expectedHost: info.expectedHost,
            reason: info.reason
          }
        });
      }
    })
  );

  // SEC-06 : limites globales de taille de corps HTTP (anti-OOM)
  const LARGE_BODY_ROUTES = new Set([
    '/api/covers/upload',
    '/api/jobs/photo',
    '/api/jobs/voice/transcribe',
    '/api/me/import',
    '/api/me/import/preview',
    '/api/admin/import-benchmarks/pending-ground-truth'
  ]);
  const isLargeBodyRoute = (p: string): boolean =>
    LARGE_BODY_ROUTES.has(p) || (p.startsWith('/api/admin/import-benchmarks/') && p.endsWith('/grade'));

  app.use('/api/*', async (c, next) => {
    const maxSize = isLargeBodyRoute(c.req.path) ? 20 * 1024 * 1024 : 1 * 1024 * 1024;
    const limiter = bodyLimit({
      maxSize,
      onError: (ctx) => {
        securityMonitorRef?.recordEvent({
          eventType: 'PAYLOAD_FLOOD',
          severity: 'medium',
          clientIp: extractClientIp((name) => ctx.req.header(name)),
          route: ctx.req.path,
          details: { maxSize }
        });
        return ctx.json(
          { error: { code: 'PAYLOAD_TOO_LARGE', message: 'Requête trop volumineuse.' } },
          413
        );
      }
    });
    return limiter(c, next);
  });

  // Ordonnanceur réseau prioritaire partagé (HIGH interactif > LOW tâches de fond)
  const rateLimiter = new PriorityRateLimiter({
    bypassTiming: options.config.nodeEnv === 'test' || Boolean(options.coverFetchImpl)
  });

  // Connecteurs isolés
  const mailSender = options.mailSender ?? createMailConnector(options.config);
  const webPushSender =
    options.webPushSender ??
    createWebPushConnector({
      vapidPublicKey: options.config.vapidPublicKey,
      vapidPrivateJwk: options.config.vapidPrivateJwk,
      vapidSubject: options.config.vapidSubject
    });
  const connectors =
    options.connectors ??
    createBibliographicConnectors({
      jobRepo,
      rateLimiter,
      googleBooksApiKey: options.config.googleBooksApiKey
    });
  const gemini = options.geminiConnector ?? createGeminiConnector(options.config.geminiApiKey);

  // Services métier
  const authService = new AuthService({
    db: options.db,
    userRepo,
    libraryRepo,
    config: options.config,
    mailSender,
    onResetBruteForce: (info) => {
      securityMonitorRef?.recordEvent({
        eventType: 'RESET_CODE_BRUTEFORCE',
        severity: 'critical',
        clientIp: info.clientIp,
        userId: info.userId,
        route: '/api/auth/reset-password',
        details: { identifier: info.identifier, attempts: info.attempts }
      });
    },
    onSessionInvalidated: (userId) => disconnectUserSseRef?.(userId)
  });

  const coverService = new CoverService({
    coversDir: options.config.coversDir,
    catalogRepo,
    libraryRepo,
    fetchImpl: options.coverFetchImpl,
    dnsLookup: options.dnsLookup,
    rateLimiter
  });

  const collectionGuard = new CollectionGuardService({ bnf: connectors.bnf });
  const bookIdentifier = new BookIdentifierService({ connectors });
  const textBookResolver = new TextBookResolverService({
    connectors,
    catalogRepo,
    coverService,
    bookIdentifier
  });
  const seriesDiscovery = new SeriesDiscoveryService({
    connectors,
    catalogRepo,
    libraryRepo
  });
  const comparisonService = new ComparisonTableService({ connectors, collectionGuard });
  const seriesGraphService = new SeriesGraphService({ catalogRepo, connectors, coverService });

  const worker = new BackgroundWorker({ jobRepo, logRepo });
  const householdActivityService = new HouseholdActivityService({
    activityRepo: householdActivityRepo,
    userRepo,
    libraryRepo
  });

  const ingestionService = new IngestionService({
    catalogRepo,
    libraryRepo,
    loanRepo,
    jobRepo,
    logRepo,
    comparisonService,
    seriesGraphService,
    coverService,
    bookIdentifier,
    connectors,
    activityService: householdActivityService,
    onJobEnqueued: () => worker.nudge(),
    onJobChanged: (row) => worker.notifyJobRow(row)
  });

  const loanService = new LoanService({
    loanRepo,
    libraryRepo,
    catalogRepo,
    activityService: householdActivityService
  });
  const readingService = new ReadingService({ readingRepo, catalogRepo });
  const collectiveService = new CollectiveService({
    db: options.db,
    config: options.config,
    collectiveRepo,
    catalogRepo,
    jobRepo,
    logRepo,
    userRepo,
    mailSender
  });
  const libraryService = new LibraryService({
    db: options.db,
    catalogRepo,
    libraryRepo,
    loanRepo,
    readingRepo,
    socialRepo,
    shelfRepo,
    jobRepo,
    ingestionService,
    comparisonService,
    seriesGraphService,
    coverService,
    loanService,
    collectiveService,
    activityService: householdActivityService,
    connectors,
    onJobEnqueued: () => worker.nudge()
  });
  const shelfService = new ShelfService({
    db: options.db,
    shelfRepo,
    libraryRepo,
    catalogRepo,
    activityService: householdActivityService
  });
  const syncService = new SyncService({
    catalogRepo,
    libraryRepo,
    loanRepo,
    readingRepo,
    shelfRepo,
    ingestionService,
    libraryService,
    activityService: householdActivityService
  });

  const notificationService = new NotificationService({
    config: options.config,
    notifRepo,
    catalogRepo,
    libraryRepo,
    ingestionService,
    seriesGraphService,
    mailSender,
    webPushSender,
    jobRepo,
    onJobEnqueued: () => worker.nudge(),
    onJobChanged: (row) => worker.notifyJobRow(row),
    dnsLookup: options.dnsLookup,
    onSsrfBlocked: (info) => {
      securityMonitorRef?.recordEvent({
        eventType: 'SSRF_BLOCKED',
        severity: 'critical',
        clientIp: info.clientIp,
        userId: info.userId,
        route: info.route,
        details: { targetUrl: info.url.slice(0, 300) }
      });
    }
  });

  const securityMonitor = new SecurityMonitorService({
    config: options.config,
    securityRepo,
    logRepo,
    userRepo,
    mailSender,
    pushSender: notificationService
  });
  securityMonitorRef = securityMonitor;

  const seriesManagementService = new SeriesManagementService({
    db: options.db,
    catalogRepo,
    libraryRepo,
    loanRepo,
    readingRepo,
    notificationRepo: notifRepo,
    ingestionService,
    seriesGraphService,
    comparisonService,
    connectors,
    jobRepo,
    collectiveService,
    activityService: householdActivityService,
    onJobEnqueued: () => worker.nudge(),
    onJobChanged: (row) => worker.notifyJobRow(row)
  });

  const seriesVolumeCommit = new SeriesVolumeCommitService({
    connectors,
    bookIdentifier,
    textBookResolver,
    ingestionService,
    libraryService
  });

  const aiQuotaService = new AiQuotaService({
    config: options.config,
    userRepo,
    aiBudgetRepo
  });

  const photoAiService = new PhotoAiService({
    db: options.db,
    config: options.config,
    gemini,
    connectors,
    userRepo,
    aiBudgetRepo,
    quotaService: aiQuotaService,
    catalogRepo,
    libraryRepo,
    jobRepo,
    coverService,
    ingestionService,
    libraryService,
    bookIdentifier,
    textBookResolver,
    activityService: householdActivityService,
    onJobChanged: (row) => worker.notifyJobRow(row),
    onNotifyUser: async ({ userId, title, body, url }) => {
      await notificationService.sendDirectPushToUser(userId, { title, body, url });
    },
    onCreateSeparateIntegral: async (input) => {
      return seriesManagementService.createOrLinkIntegralForSeries({ ...input, skipActivityLog: true });
    },
    onQuotaBypassAttempt: (info) => {
      securityMonitor.recordEvent({
        eventType: 'QUOTA_BYPASS_ATTEMPT',
        severity: 'medium',
        clientIp: info.clientIp,
        userId: info.userId,
        route: `/api/jobs/photo/${info.jobId}/retry-ocr`,
        details: { status: info.status, reason: info.reason }
      });
    },
    dnsLookup: options.dnsLookup,
    onSsrfBlocked: (info) => {
      securityMonitor.recordEvent({
        eventType: 'SSRF_BLOCKED',
        severity: 'critical',
        clientIp: info.clientIp,
        userId: info.userId,
        route: info.route,
        details: { targetUrl: info.url.slice(0, 300) }
      });
    }
  });

  const searchService = new SearchService({
    catalogRepo,
    libraryRepo,
    connectors,
    ingestionService,
    bookIdentifier,
    textBookResolver,
    seriesDiscovery,
    seriesVolumeCommit,
    jobRepo,
    logRepo,
    activityService: householdActivityService,
    onJobChanged: (row) => worker.notifyJobRow(row),
    onJobEnqueued: () => worker.nudge()
  });

  const voiceAiService = new VoiceAiService({
    config: options.config,
    gemini,
    connectors,
    userRepo,
    aiBudgetRepo,
    quotaService: aiQuotaService,
    catalogRepo,
    libraryRepo,
    jobRepo,
    logRepo,
    ingestionService,
    libraryService,
    textBookResolver,
    seriesDiscovery,
    bookIdentifier,
    seriesVolumeCommit,
    activityService: householdActivityService,
    onJobChanged: (row) => worker.notifyJobRow(row),
    onNotifyUser: async ({ userId, title, body, url }) => {
      await notificationService.sendDirectPushToUser(userId, { title, body, url });
    }
  });

  const seriesCoverEditionService = new SeriesCoverEditionService({
    db: options.db,
    catalogRepo,
    libraryRepo,
    jobRepo,
    coverService,
    ingestionService,
    bookIdentifier,
    connectors,
    activityService: householdActivityService,
    onJobEnqueued: () => worker.nudge(),
    onJobChanged: (row) => worker.notifyJobRow(row)
  });

  const manualBookMatchService = new ManualBookMatchService({
    manualMatchRepo,
    catalogRepo,
    libraryRepo,
    textBookResolver,
    ingestionService,
    libraryService,
    coverService,
    logRepo
  });

  const cronScheduler = new CronScheduler({
    config: options.config,
    jobRepo,
    logRepo,
    notifRepo,
    notificationService,
    coverService,
    catalogRepo,
    manualBookMatchService,
    collectiveService,
    securityMonitor,
    securityRepo,
    householdActivityService,
    onJobEnqueued: () => worker.nudge()
  });

  const socialService = new SocialService({
    db: options.db,
    socialRepo,
    libraryRepo,
    catalogRepo,
    loanRepo,
    ingestionService,
    activityService: householdActivityService,
    onMembershipChanged: (userId) => disconnectUserSseRef?.(userId)
  });

  const statsExportService = new StatsExportService({ libraryService });

  const collectionImportService = new CollectionImportService({
    db: options.db,
    config: options.config,
    jobRepo,
    userRepo,
    aiBudgetRepo,
    catalogRepo,
    libraryRepo,
    logRepo,
    gemini,
    ingestionService,
    textBookResolver,
    libraryService,
    readingService,
    activityService: householdActivityService,
    onJobEnqueued: () => worker.nudge(),
    onJobChanged: (row) => worker.notifyJobRow(row),
    onImportCompleted: async ({ userId, filename, certainCount, doubtCount, failedCount }) => {
      await notificationService.sendDirectPushToUser(userId, {
        title: `Import terminé : ${filename}`,
        body: `${certainCount} succès certain(s), ${doubtCount} doute(s) à vérifier, ${failedCount} échec(s).`,
        url: '/scan?tab=import#import-report'
      });
    }
  });

  const adminService = new AdminService({
    db: options.db,
    config: options.config,
    adminRepo,
    aiBudgetRepo,
    contactRepo,
    catalogRepo,
    libraryRepo,
    readingRepo,
    userRepo,
    logRepo,
    coverService,
    cronScheduler,
    manualBookMatchService,
    collectiveService,
    connectors,
    reportsDir: path.resolve(path.dirname(options.config.coversDir), 'benchmark-reports'),
    onCatalogReset: () => worker.cancelActiveJobs(),
    onUserBanned: (userId) => disconnectUserSseRef?.(userId)
  });

  const contactService = new ContactService({
    config: options.config,
    mailSender,
    contactRepo,
    userRepo,
    onNotifyAdmins: async (payload) => {
      const admins = userRepo.listAdminUsers();
      for (const admin of admins) {
        if (admin.banned_at) continue;
        await notificationService.sendDirectPushToUser(admin.id, payload);
      }
    },
    onNotifyUser: async ({ userId, title, body, url }) => {
      await notificationService.sendDirectPushToUser(userId, { title, body, url });
    }
  });

  // Enregistrement des handlers du worker continu
  worker.registerHandler('photo_ocr', async (ctx) => {
    return photoAiService.executePhotoOcrJob(ctx);
  });
  worker.registerHandler('photo_commit', async (ctx) => {
    return photoAiService.executePhotoCommitJob(ctx);
  });
  worker.registerHandler('voice_ai', async (ctx) => {
    return voiceAiService.executeVoiceAnalyzeJob(ctx);
  });
  worker.registerHandler('voice_commit', async (ctx) => {
    return voiceAiService.executeVoiceCommitJob(ctx);
  });
  worker.registerHandler('series_batch_commit', async (ctx) => {
    return searchService.executeSeriesBatchCommitJob(ctx);
  });
  worker.registerHandler('collection_import', async (ctx) => {
    return collectionImportService.executeCollectionImportJob(ctx);
  });
  worker.registerHandler('collection_import_ai_rescue', async (ctx) => {
    return collectionImportService.executeImportAiRescueJob(ctx);
  });
  worker.registerAfterComplete('collection_import', async (completedJob) => {
    await adminService.autoGradeWithPendingGroundTruth(completedJob.id);
  });
  // Purge légère au démarrage si external_cache dépasse le plafond
  jobRepo.pruneExternalCache(new Date().toISOString(), 6000);
  worker.registerHandler('series_expand', async ({ job, payload, reportProgress, isCancelled }) => {
    const seriesId = typeof payload.seriesId === 'string' ? payload.seriesId : '';
    if (!seriesId) {
      return { result: { addedCount: 0, totalVolumes: 0, incompleteVolumeCount: 0 }, total: 1 };
    }
    reportProgress(0, 1);
    const report = await seriesGraphService.expandSeriesByGraph(seriesId, { isCancelled });

    // Phases 3B + 3C en tâche de fond dédiée dès que la série comporte des tomes sans ISBN ou sans couverture
    if (!isCancelled() && report.incompleteVolumeCount > 0) {
      const existingEnrich = jobRepo.findActiveJobByTypeAndPayloadKey('series_enrich_volumes', seriesId);
      if (!existingEnrich) {
        const created = jobRepo.createJob({
          id: `job_${crypto.randomBytes(6).toString('hex')}`,
          type: 'series_enrich_volumes',
          userId: job.user_id,
          libraryId: job.library_id,
          payload: { seriesId },
          progressTotal: report.incompleteVolumeCount,
          now: new Date().toISOString()
        });
        worker.notifyJobRow(created);
        worker.nudge();
      }
    }

    return { result: report, total: 1 };
  });

  worker.registerHandler('series_enrich_volumes', async ({ job, payload, reportProgress, isCancelled }) => {
    const seriesId = typeof payload.seriesId === 'string' ? payload.seriesId : '';
    if (!seriesId) {
      return {
        result: { processed: 0, enrichedByIsbn: 0, coversAdded: 0, stillMissingIsbn: 0, rateLimitedCount: 0 },
        total: 1
      };
    }
    const report = await ingestionService.enrichIncompleteSeriesVolumes(
      seriesId,
      (done, total) => {
        reportProgress(done, total);
      },
      isCancelled
    );

    // Zéro couverture oubliée : si iTunes a appliqué un rate-limit temporaire (HTTP 429/403),
    // reprogramme automatiquement une passe différée (+75 s, max 2 relances).
    const retryAttempt = typeof payload.retryAttempt === 'number' ? payload.retryAttempt : 0;
    if (!isCancelled() && report.rateLimitedCount > 0 && retryAttempt < 2) {
      const now = new Date();
      const runAfter = new Date(now.getTime() + 75_000).toISOString();
      const retryJob = jobRepo.createJob({
        id: `job_${crypto.randomBytes(6).toString('hex')}`,
        type: 'series_enrich_volumes',
        userId: job.user_id,
        libraryId: job.library_id,
        payload: {
          seriesId,
          retryAttempt: retryAttempt + 1,
          runAfter
        },
        progressTotal: report.rateLimitedCount,
        now: now.toISOString()
      });
      worker.notifyJobRow(retryJob);
    }

    return { result: report, total: Math.max(1, report.processed) };
  });

  worker.registerHandler('series_apply_edition_covers', async ({ job, payload, reportProgress }) => {
    const seriesId = typeof payload.seriesId === 'string' ? payload.seriesId : '';
    const libraryId = typeof payload.libraryId === 'string' ? payload.libraryId : (job.library_id ?? '');
    const targetBookIds = Array.isArray(payload.targetBookIds)
      ? payload.targetBookIds.filter((x): x is string => typeof x === 'string')
      : [];
    const targetEdition =
      payload.targetEdition && typeof payload.targetEdition === 'object'
        ? (payload.targetEdition as {
            isbn13?: string | null;
            publisher?: string | null;
            collectionName?: string | null;
            isbnPrefix?: string | null;
            lineageKey?: string | null;
            label?: string | null;
          })
        : {};
    if (!seriesId || !libraryId || targetBookIds.length === 0) {
      return {
        result: { seriesId, editionLabel: '', processed: 0, updatedCount: 0, stillMissingCount: 0 },
        total: 1
      };
    }
    const report = await seriesCoverEditionService.executeApplyEditionCoversJob({
      seriesId,
      libraryId,
      targetBookIds,
      targetEdition,
      onProgress: (done, total) => reportProgress(done, total)
    });
    return { result: report, total: Math.max(1, report.processed) };
  });

  worker.registerHandler('book_enrich', async ({ payload }) => {
    const isbn13 = typeof payload.isbn13 === 'string' ? payload.isbn13 : '';
    const userId = typeof payload.userId === 'string' ? payload.userId : '';
    const libraryId = typeof payload.libraryId === 'string' ? payload.libraryId : '';
    if (!isbn13) {
      return { result: { enriched: false }, total: 1 };
    }
    const res = await ingestionService.resolveIsbns({
      rawIsbns: [isbn13],
      channel: 'manual_isbn',
      action: 'preview',
      userId,
      libraryId,
      forceRefresh: true
    });
    return { result: res, total: 1 };
  });

  worker.registerHandler('releases_check', async ({ job, payload, reportProgress, isCancelled }) => {
    const libraryId = typeof payload.libraryId === 'string' ? payload.libraryId : (job.library_id ?? '');
    if (!libraryId) {
      return { result: { checkedSeriesCount: 0, newAlertsCount: 0 }, total: 0, done: 0 };
    }
    const outcome = await notificationService.checkReleasesForLibrary(libraryId, new Date(), {
      isCancelled,
      onProgress: (done, total, currentSeriesName) => {
        reportProgress(done, total, currentSeriesName ? { currentSeriesName } : undefined);
      }
    });
    return {
      result: outcome,
      total: outcome.checkedSeriesCount,
      done: outcome.checkedSeriesCount
    };
  });

  const api = createApiRouter({
    config: options.config,
    authService,
    coverService,
    catalogRepo,
    ingestionService,
    textBookResolver,
    syncService,
    libraryService,
    shelfService,
    manualBookMatchService,
    loanService,
    readingService,
    photoAiService,
    voiceAiService,
    searchService,
    seriesManagementService,
    seriesCoverEditionService,
    notificationService,
    socialService,
    statsExportService,
    collectionImportService,
    adminService,
    collectiveService,
    householdActivityService,
    contactService,
    securityMonitor,
    rateLimitEnabled: options.rateLimitEnabled ?? options.config.nodeEnv !== 'test',
    registerSseDisconnector: (fn) => {
      disconnectUserSseRef = fn;
    },
    jobRepo,
    logRepo,
    worker,
    startedAt
  });

  app.route('/api', api);

  // Alias santé racine pour Docker healthcheck
  app.get('/health', (c) =>
    c.json({
      ok: true,
      version: APP_VERSION,
      env: options.config.appEnv,
      mode: 'self-hosted-sqlite',
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000)
    })
  );

  return {
    app,
    repos: { userRepo, libraryRepo, catalogRepo, jobRepo, logRepo, loanRepo, readingRepo, notifRepo, socialRepo, adminRepo, contactRepo, securityRepo, collectiveRepo, householdActivityRepo },
    services: {
      authService,
      coverService,
      collectionGuard,
      comparisonService,
      seriesGraphService,
      ingestionService,
      loanService,
      libraryService,
      manualBookMatchService,
      syncService,
      readingService,
      photoAiService,
      searchService,
      seriesManagementService,
      seriesCoverEditionService,
      notificationService,
      socialService,
      statsExportService,
      collectionImportService,
      adminService,
      collectiveService,
      householdActivityService,
      contactService,
      securityMonitor
    },
    worker,
    cronScheduler
  };
}
