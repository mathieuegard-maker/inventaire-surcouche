// src/server/routes/index.ts
// Routeur API unique V2 monté sous /api/* (zéro /api/gateway).

import { Hono } from 'hono';
import { APP_VERSION } from '../../shared/version';
import type { ServerConfig } from '../config';
import type { AuthService } from '../services/auth.service';
import type { CoverService } from '../services/cover.service';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { IngestionService } from '../services/acquisition/ingestion.service';
import type { TextBookResolverService } from '../services/acquisition/text-book-resolver.service';
import type { JobRepository } from '../repositories/job.repo';
import type { LogRepository } from '../repositories/log.repo';
import type { BackgroundWorker } from '../workers/background-worker';
import type { SyncService } from '../services/sync.service';
import type { LibraryService } from '../services/library.service';
import type { ShelfService } from '../services/shelf.service';
import type { ManualBookMatchService } from '../services/manual-book-match.service';
import type { LoanService } from '../services/loan.service';
import type { ReadingService } from '../services/reading.service';
import type { PhotoAiService } from '../services/photo-ai.service';
import type { VoiceAiService } from '../services/voice-ai.service';
import type { SearchService } from '../services/search.service';
import type { SeriesManagementService } from '../services/series-management.service';
import type { SeriesCoverEditionService } from '../services/series-cover-edition.service';
import type { NotificationService } from '../services/notification.service';
import type { SocialService } from '../services/social.service';
import type { StatsExportService } from '../services/stats-export.service';
import type { CollectionImportService } from '../services/collection-import.service';
import type { AdminService } from '../services/admin.service';
import type { CollectiveService } from '../services/collective.service';
import type { HouseholdActivityService } from '../services/household-activity.service';
import type { ContactService } from '../services/contact.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import {
  createRequireAdminMiddleware,
  createRequireAuthMiddleware,
  type AppVariables
} from '../middleware/auth.middleware';
import { createApiAuditMiddleware } from '../middleware/audit-log.middleware';
import { createAuthRoutes } from './auth.routes';
import { createProfileRoutes } from './profile.routes';
import { createCoversRoutes } from './covers.routes';
import { createBooksRoutes } from './books.routes';
import { createJobsRoutes } from './jobs.routes';
import { createSyncRoutes } from './sync.routes';
import { createLibraryRoutes } from './library.routes';
import { createShelvesRoutes } from './shelves.routes';
import { createLoansRoutes } from './loans.routes';
import { createReadingRoutes } from './reading.routes';
import { createSearchRoutes } from './search.routes';
import { createSeriesRoutes } from './series.routes';
import { createAuthorsRoutes } from './authors.routes';
import { createNotificationsRoutes, createReleasesRoutes } from './notifications.routes';
import { createSocialRoutes } from './social.routes';
import { createStatsRoutes } from './stats.routes';
import { createAdminRoutes } from './admin.routes';
import { createContactRoutes } from './contact.routes';

export interface ApiRouterDeps {
  config: ServerConfig;
  authService: AuthService;
  coverService: CoverService;
  catalogRepo?: CatalogRepository;
  ingestionService: IngestionService;
  textBookResolver: TextBookResolverService;
  syncService: SyncService;
  libraryService: LibraryService;
  shelfService?: ShelfService;
  manualBookMatchService?: ManualBookMatchService;
  loanService: LoanService;
  readingService: ReadingService;
  photoAiService: PhotoAiService;
  voiceAiService: VoiceAiService;
  searchService: SearchService;
  seriesManagementService: SeriesManagementService;
  seriesCoverEditionService: SeriesCoverEditionService;
  notificationService: NotificationService;
  socialService: SocialService;
  statsExportService: StatsExportService;
  collectionImportService: CollectionImportService;
  adminService: AdminService;
  collectiveService?: CollectiveService;
  householdActivityService?: HouseholdActivityService;
  contactService: ContactService;
  securityMonitor?: SecurityMonitorService;
  rateLimitEnabled?: boolean;
  registerSseDisconnector?: (fn: (userId: string) => void) => void;
  jobRepo: JobRepository;
  logRepo?: LogRepository;
  worker: BackgroundWorker;
  startedAt: number;
}

export function createApiRouter(deps: ApiRouterDeps) {
  const api = new Hono<{ Variables: AppVariables }>();
  if (deps.logRepo) {
    api.use('*', createApiAuditMiddleware(deps.logRepo));
  }
  const requireAuth = createRequireAuthMiddleware(deps.authService);
  const requireAdmin = createRequireAdminMiddleware(deps.authService, (info) => {
    deps.securityMonitor?.recordEvent({
      eventType: 'ADMIN_FORBIDDEN_PROBE',
      severity: 'high',
      clientIp: info.clientIp,
      userId: info.userId,
      route: info.route
    });
  });

  api.get('/health', (c) =>
    c.json({
      ok: true,
      version: APP_VERSION,
      env: deps.config.appEnv,
      mode: 'self-hosted-sqlite',
      uptimeSec: Math.floor((Date.now() - deps.startedAt) / 1000)
    })
  );

  api.route(
    '/auth',
    createAuthRoutes(deps.authService, deps.config, {
      rateLimitEnabled: deps.rateLimitEnabled,
      securityMonitor: deps.securityMonitor
    })
  );
  api.route(
    '/me',
    createProfileRoutes(deps.authService, deps.statsExportService, deps.collectionImportService, {
      rateLimitEnabled: deps.rateLimitEnabled,
      securityMonitor: deps.securityMonitor,
      householdActivityService: deps.householdActivityService
    })
  );
  api.route(
    '/covers',
    createCoversRoutes({
      coverService: deps.coverService,
      catalogRepo: deps.catalogRepo,
      jobRepo: deps.jobRepo,
      requireAuth,
      securityMonitor: deps.securityMonitor,
      rateLimitEnabled: deps.rateLimitEnabled
    })
  );
  api.route(
    '/books',
    createBooksRoutes({
      ingestionService: deps.ingestionService,
      libraryService: deps.libraryService,
      textBookResolver: deps.textBookResolver,
      logRepo: deps.logRepo,
      requireAuth,
      securityMonitor: deps.securityMonitor,
      rateLimitEnabled: deps.rateLimitEnabled
    })
  );
  api.route(
    '/jobs',
    createJobsRoutes({
      jobRepo: deps.jobRepo,
      worker: deps.worker,
      photoAiService: deps.photoAiService,
      voiceAiService: deps.voiceAiService,
      requireAuth,
      registerSseDisconnector: deps.registerSseDisconnector,
      rateLimitEnabled: deps.rateLimitEnabled,
      securityMonitor: deps.securityMonitor
    })
  );
  api.route(
    '/search',
    createSearchRoutes({
      searchService: deps.searchService,
      requireAuth,
      securityMonitor: deps.securityMonitor,
      rateLimitEnabled: deps.rateLimitEnabled
    })
  );
  api.route('/sync', createSyncRoutes({ syncService: deps.syncService, requireAuth }));
  if (deps.shelfService) {
    api.route('/library/shelves', createShelvesRoutes({ shelfService: deps.shelfService, requireAuth }));
  }
  api.route(
    '/library',
    createLibraryRoutes({
      libraryService: deps.libraryService,
      manualBookMatchService: deps.manualBookMatchService,
      requireAuth
    })
  );
  api.route('/loans', createLoansRoutes({ loanService: deps.loanService, requireAuth }));
  api.route('/reading', createReadingRoutes({ readingService: deps.readingService, requireAuth }));
  api.route(
    '/series',
    createSeriesRoutes({
      seriesManagementService: deps.seriesManagementService,
      seriesCoverEditionService: deps.seriesCoverEditionService,
      requireAuth,
      securityMonitor: deps.securityMonitor,
      rateLimitEnabled: deps.rateLimitEnabled
    })
  );
  api.route('/authors', createAuthorsRoutes({ seriesManagementService: deps.seriesManagementService, requireAuth }));
  api.route(
    '/releases',
    createReleasesRoutes({
      notificationService: deps.notificationService,
      requireAuth,
      securityMonitor: deps.securityMonitor,
      rateLimitEnabled: deps.rateLimitEnabled
    })
  );
  api.route('/notifications', createNotificationsRoutes({ notificationService: deps.notificationService, requireAuth }));
  api.route(
    '/social',
    createSocialRoutes({
      socialService: deps.socialService,
      authService: deps.authService,
      requireAuth,
      rateLimitEnabled: deps.rateLimitEnabled,
      securityMonitor: deps.securityMonitor
    })
  );
  api.route('/stats', createStatsRoutes({ statsExportService: deps.statsExportService, requireAuth }));
  api.route(
    '/admin',
    createAdminRoutes({
      adminService: deps.adminService,
      collectiveService: deps.collectiveService,
      contactService: deps.contactService,
      config: deps.config,
      requireAuth,
      requireAdmin
    })
  );
  api.route(
    '/contact',
    createContactRoutes({
      contactService: deps.contactService,
      authService: deps.authService,
      securityMonitor: deps.securityMonitor
    })
  );

  return api;
}
