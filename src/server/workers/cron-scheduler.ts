// src/server/workers/cron-scheduler.ts
// CRON calendaire idempotent basé sur `cron_runs` : digests horaires, veille nocturne + purge logs & couvertures orphelines (> 30j), avec rattrapage au démarrage.

import crypto from 'node:crypto';
import type { ServerConfig } from '../config';
import { runWithRequestPriority } from '../connectors/request-priority';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { JobRepository } from '../repositories/job.repo';
import type { LogRepository } from '../repositories/log.repo';
import type { NotificationRepository } from '../repositories/notification.repo';
import type { CoverService } from '../services/cover.service';
import type { CollectiveService } from '../services/collective.service';
import type { ManualBookMatchService } from '../services/manual-book-match.service';
import type { NotificationService } from '../services/notification.service';
import type { SecurityMonitorService } from '../services/security-monitor.service';
import type { SecurityRepository } from '../repositories/security.repo';
import type { HouseholdActivityService } from '../services/household-activity.service';

export interface HourlyCronReport {
  skipped: boolean;
  runKey: string;
  notifiedUsers: number;
  pushSent: number;
  emailsSent: number;
  expiredCachePurged: number;
}

export interface NightlyCronReport {
  skipped: boolean;
  runKey: string;
  librariesChecked: number;
  newAlertsCount: number;
  logsPurged: number;
  orphanCoversDeleted: number;
  coverCatchupJobsEnqueued: number;
  manualMatchesChecked?: number;
  manualMatchesFound?: number;
  collectiveAutoApplied?: number;
  collectivePending?: number;
  activityEventsPurged?: number;
}

export class CronScheduler {
  private readonly config: ServerConfig;
  private readonly jobRepo: JobRepository;
  private readonly logRepo: LogRepository;
  private readonly notifRepo: NotificationRepository;
  private readonly notificationService: NotificationService;
  private readonly coverService: CoverService;
  private readonly catalogRepo?: CatalogRepository;
  private readonly manualBookMatchService?: ManualBookMatchService;
  private readonly collectiveService?: CollectiveService;
  private readonly securityMonitor?: SecurityMonitorService;
  private readonly securityRepo?: SecurityRepository;
  private readonly householdActivityService?: HouseholdActivityService;
  private readonly onJobEnqueued?: () => void;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: {
    config: ServerConfig;
    jobRepo: JobRepository;
    logRepo: LogRepository;
    notifRepo: NotificationRepository;
    notificationService: NotificationService;
    coverService: CoverService;
    catalogRepo?: CatalogRepository;
    manualBookMatchService?: ManualBookMatchService;
    collectiveService?: CollectiveService;
    securityMonitor?: SecurityMonitorService;
    securityRepo?: SecurityRepository;
    householdActivityService?: HouseholdActivityService;
    onJobEnqueued?: () => void;
  }) {
    this.config = deps.config;
    this.jobRepo = deps.jobRepo;
    this.logRepo = deps.logRepo;
    this.notifRepo = deps.notifRepo;
    this.notificationService = deps.notificationService;
    this.coverService = deps.coverService;
    this.catalogRepo = deps.catalogRepo;
    this.manualBookMatchService = deps.manualBookMatchService;
    this.collectiveService = deps.collectiveService;
    this.securityMonitor = deps.securityMonitor;
    this.securityRepo = deps.securityRepo;
    this.householdActivityService = deps.householdActivityService;
    this.onJobEnqueued = deps.onJobEnqueued;
  }

  /**
   * Passe horaire idempotente (`YYYY-MM-DDTHH`) : digests Push/E-mail + purge external_cache expiré.
   */
  async runHourlyPass(nowDate = new Date()): Promise<HourlyCronReport> {
    const runKey = nowDate.toISOString().slice(0, 13); // ex: 2026-11-23T14
    const existing = this.jobRepo.getCronRun('hourly_digest');
    if (existing && existing.last_run_key === runKey && existing.status === 'ok') {
      return {
        skipped: true,
        runKey,
        notifiedUsers: 0,
        pushSent: 0,
        emailsSent: 0,
        expiredCachePurged: 0
      };
    }

    const nowIso = nowDate.toISOString();
    const digest = await this.notificationService.runHourlyDigestDispatch(nowDate);
    const expiredCachePurged = this.jobRepo.purgeExpiredExternalCache(nowIso);

    const summary = { ...digest, expiredCachePurged };
    this.jobRepo.upsertCronRun({
      job_name: 'hourly_digest',
      last_run_key: runKey,
      last_run_at: nowIso,
      status: 'ok',
      summary_json: JSON.stringify(summary)
    });

    return { skipped: false, runKey, ...summary };
  }

  /**
   * Passe nocturne idempotente (`YYYY-MM-DD`, rattrapée après redémarrage si heure >= cronNightlyHour) :
   * - Veille nouveautés de tous les foyers
   * - Purge TTL des pipeline_logs (> 30 jours)
   * - Purge des couvertures orphelines sur disque `/data/covers/` (> 30 jours)
   */
  async runNightlyPass(nowDate = new Date(), options?: { force?: boolean }): Promise<NightlyCronReport> {
    const runKey = nowDate.toISOString().slice(0, 10); // ex: 2026-11-23
    const existing = this.jobRepo.getCronRun('nightly_sweep');

    if (!options?.force) {
      if (nowDate.getHours() < this.config.cronNightlyHour) {
        return {
          skipped: true,
          runKey,
          librariesChecked: 0,
          newAlertsCount: 0,
          logsPurged: 0,
          orphanCoversDeleted: 0,
          coverCatchupJobsEnqueued: 0
        };
      }
      if (existing && existing.last_run_key === runKey && existing.status === 'ok') {
        return {
          skipped: true,
          runKey,
          librariesChecked: 0,
          newAlertsCount: 0,
          logsPurged: 0,
          orphanCoversDeleted: 0,
          coverCatchupJobsEnqueued: 0
        };
      }
    }

    const nowIso = nowDate.toISOString();
    const libraryIds = this.notifRepo.listAllLibraryIds();
    let newAlertsCount = 0;

    await runWithRequestPriority('low', async () => {
      for (const libId of libraryIds) {
        const res = await this.notificationService.checkReleasesForLibrary(libId, nowDate);
        newAlertsCount += res.newAlertsCount;
      }
    });

    const logsCutoff = new Date(nowDate.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const logsPurged = this.logRepo.purgeOlderThan(logsCutoff);
    this.jobRepo.purgePhotoJobsOlderThan(logsCutoff);
    this.jobRepo.pruneExternalCache(nowIso, 6000);
    const coverPurge = await this.coverService.purgeOrphanCovers(30, nowDate.getTime());
    await this.coverService.purgeOldPhotoPreviews(30, nowDate.getTime());

    // Digest quotidien sécurité par e-mail (envoyé uniquement s'il existe au moins 1 événement sécurité non digéré)
    if (this.securityMonitor) {
      try {
        await this.securityMonitor.runDailySecurityDigest(nowDate);
      } catch {
        // non bloquant pour la passe nocturne
      }
    }
    if (this.securityRepo) {
      const secCutoff = new Date(nowDate.getTime() - 90 * 24 * 60 * 60 * 1000).toISOString();
      this.securityRepo.purgeOlderThan(secCutoff);
    }

    // Filet de sécurité nocturne : reprogramme jusqu'à 3 séries ayant encore des tomes sans couverture
    let coverCatchupJobsEnqueued = 0;
    if (this.catalogRepo) {
      const seriesWithMissingCovers = this.catalogRepo.listSeriesIdsWithMissingCovers(3);
      for (const seriesId of seriesWithMissingCovers) {
        const activeExpand = this.jobRepo.findActiveJobByTypeAndPayloadKey('series_expand', seriesId);
        const activeEnrich = this.jobRepo.findActiveJobByTypeAndPayloadKey('series_enrich_volumes', seriesId);
        if (activeExpand || activeEnrich) continue;
        this.jobRepo.createJob({
          id: `job_${crypto.randomBytes(6).toString('hex')}`,
          type: 'series_enrich_volumes',
          userId: null,
          libraryId: null,
          payload: { seriesId, source: 'nightly_catchup' },
          progressTotal: 1,
          now: nowIso
        });
        coverCatchupJobsEnqueued++;
      }
      if (coverCatchupJobsEnqueued > 0) {
        this.onJobEnqueued?.();
      }
    }

    // Rattrapage nocturne (fenêtre 60j, cooldown 7j, 0 appel Google Books) des fiches créées manuellement
    let manualMatchesChecked = 0;
    let manualMatchesFound = 0;
    if (this.manualBookMatchService) {
      try {
        const res = await runWithRequestPriority('low', () =>
          this.manualBookMatchService!.runCatchupPass({ nowDate, force: options?.force })
        );
        manualMatchesChecked = res.checkedCount;
        manualMatchesFound = res.foundCount;
      } catch {
        // non bloquant pour la passe nocturne
      }
    }

    // Intelligence collective (Couche 1.5) : strictement en sommeil sous 10 foyers actifs (>= 10 livres),
    // puis agrégation nocturne + digeste hebdomadaire Admin (dimanche, 0 e-mail si vide).
    let collectiveAutoApplied = 0;
    let collectivePending = 0;
    if (this.collectiveService) {
      try {
        const sweep = this.collectiveService.runEvaluationPass({ nowDate });
        if (!sweep.skipped) {
          collectiveAutoApplied = sweep.autoAppliedCount;
          collectivePending = sweep.pendingUpsertedCount;
        }
        await this.collectiveService.runWeeklyAdminDigest(nowDate);
      } catch {
        // non bloquant pour la passe nocturne
      }
    }

    let activityEventsPurged = 0;
    if (this.householdActivityService) {
      try {
        activityEventsPurged = this.householdActivityService.runRetentionCleanup(nowDate).totalDeleted;
      } catch {
        // non bloquant pour la passe nocturne
      }
    }

    const summary = {
      librariesChecked: libraryIds.length,
      newAlertsCount,
      logsPurged,
      orphanCoversDeleted: coverPurge.deletedCount,
      coverCatchupJobsEnqueued,
      manualMatchesChecked,
      manualMatchesFound,
      collectiveAutoApplied,
      collectivePending,
      activityEventsPurged
    };

    this.jobRepo.upsertCronRun({
      job_name: 'nightly_sweep',
      last_run_key: runKey,
      last_run_at: nowIso,
      status: 'ok',
      summary_json: JSON.stringify(summary)
    });

    this.logRepo.append({
      traceId: `cron_${runKey}`,
      channel: 'cron',
      stage: 'nightly_sweep',
      step: 'complete',
      status: 'ok',
      summary: `Veille nocturne : ${libraryIds.length} foyer(s), ${newAlertsCount} alerte(s), ${coverPurge.deletedCount} couverture(s) orpheline(s) purgée(s), ${coverCatchupJobsEnqueued} rattrapage(s) couverture programmé(s).`,
      payload: summary,
      now: nowIso
    });

    return { skipped: false, runKey, ...summary };
  }

  start(): void {
    if (!this.config.cronEnabled || this.timer) return;

    const tick = async () => {
      try {
        await this.runHourlyPass(new Date());
        await this.runNightlyPass(new Date());
      } catch {
        // journalisé au niveau interne, ne jamais crasher la boucle CRON
      }
    };

    // Rattrapage immédiat après redémarrage Docker, puis vérification toutes les 10 min (idempotent via cron_runs)
    void tick();
    this.timer = setInterval(() => {
      void tick();
    }, 10 * 60 * 1000);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
