// src/server/services/admin.service.ts
// Service Console Administration (`/admin` uniquement) : Catalogue Maître Couche 2 (locked_fields), Comptes, Quotas, Maintenance & Logs.
// Zéro SQL brut : délègue 100 % des requêtes à AdminRepository / CatalogRepository / UserRepository / LogRepository.

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  sanitizeSecondaryGenres,
  SUGGESTED_GENRE_CHIPS
} from '../../shared/bibliographic/category-classifier';
import {
  parseMarcRecord,
  splitMarcSruRecords,
  type ParsedMarcRecord
} from '../../shared/bibliographic/intermarc-parser';
import { computeImportComparisonWarnings } from '../../shared/bibliographic/import-report.util';
import {
  alignGroundTruthToItems,
  buildBenchmarkGradedReport,
  buildSeriesAuditEntries,
  evaluateBenchmarkItemAgainstGroundTruth,
  generateBenchmarkMarkdownReport,
  generateBenchmarkSeriesStandaloneMarkdown,
  parseGroundTruthCsv,
  type RawSeriesAuditInput
} from '../../shared/bibliographic/benchmark-grading.util';
import {
  extractIncludedVolumesFromEditorialText,
  extractIncludedVolumesFromTitle
} from '../../shared/bibliographic/integral.util';
import { normalizeTextKey } from '../../shared/bibliographic/text-normalize.util';
import type {
  AdminBenchmarkGradedReport,
  AdminBenchmarkJobView,
  AdminBenchmarkLiveBookState,
  AdminBenchmarkLiveItem,
  AdminCatalogEvolutionPoint,
  AdminCatalogSortKey,
  AdminOverviewView,
  AdminPromoteOverrideItemPreview,
  AdminPromoteOverridesReport,
  AdminRecentActivityItem,
  AdminUserView,
  BenchmarkGradedActualState,
  BenchmarkVerdict,
  BenchmarkWarningCode,
  BookMainCategory,
  CollectionImportComparisonItem,
  CollectionImportComparisonSnapshot,
  GroundTruthRow,
  LibraryBookOverrides
} from '../../shared/types/domain.types';
import type { DatabaseAdapter } from '../db/database.adapter';
import type { ServerConfig } from '../config';
import type { BibliographicConnectors, SourceCandidateRecord } from '../connectors/types';
import { AppError } from '../middleware/error.middleware';
import type { AdminRepository } from '../repositories/admin.repo';
import type { AiBudgetRepository } from '../repositories/ai-budget.repo';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { ContactRepository } from '../repositories/contact.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { LogRepository } from '../repositories/log.repo';
import type { ReadingRepository } from '../repositories/reading.repo';
import type { UserRepository } from '../repositories/user.repo';
import type { CollectionImportResultPayload } from './collection-import.service';
import type { CoverService } from './cover.service';
import type { CollectiveService } from './collective.service';
import type { ManualBookMatchService } from './manual-book-match.service';
import type { CronScheduler } from '../workers/cron-scheduler';

const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/;
const MAX_GROUND_TRUTH_BYTES = 10 * 1024 * 1024;

interface StoredGroundTruthFile {
  filename: string;
  uploadedAt: string;
  rows: GroundTruthRow[];
}

export interface AdminCatalogBookItem {
  id: string;
  title: string;
  seriesId: string | null;
  seriesName: string | null;
  volumeNumber: number | null;
  authors: string[];
  scriptwriters: string[];
  illustrators: string[];
  colorists: string[];
  publisher: string | null;
  publishYear: string | null;
  mainCategory: BookMainCategory;
  subgenres: string[];
  coverKey: string | null;
  coverUrl: string | null;
  lockedFields: string[];
  primaryIsbn13: string | null;
  householdsCount: number;
  createdAt: string;
  updatedAt: string;
}

function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function extractSafeNumericJobCounts(rawResultJson: string | null | undefined): {
  importedCount: number | null;
  doubtCount: number | null;
  unmatchedCount: number | null;
} {
  if (!rawResultJson) {
    return { importedCount: null, doubtCount: null, unmatchedCount: null };
  }
  try {
    const parsed = JSON.parse(rawResultJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') {
      return { importedCount: null, doubtCount: null, unmatchedCount: null };
    }
    const asNum = (v: unknown): number | null =>
      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
    const importedCount =
      asNum(parsed.importedCount) ??
      asNum(parsed.committedCount) ??
      asNum(parsed.addedCount) ??
      asNum(parsed.processedCount);
    const doubtCount = asNum(parsed.doubtCount);
    const unmatchedCount = asNum(parsed.unmatchedCount);
    return { importedCount, doubtCount, unmatchedCount };
  } catch {
    return { importedCount: null, doubtCount: null, unmatchedCount: null };
  }
}

function roundPct(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

function maxIsoDate(a: string | null | undefined, b: string | null | undefined): string | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a >= b ? a : b;
}

export class AdminService {
  private readonly db: DatabaseAdapter;
  private readonly config?: ServerConfig;
  private readonly adminRepo: AdminRepository;
  private readonly aiBudgetRepo?: AiBudgetRepository;
  private readonly contactRepo?: ContactRepository;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo?: LibraryRepository;
  private readonly readingRepo?: ReadingRepository;
  private readonly userRepo: UserRepository;
  private readonly logRepo: LogRepository;
  private readonly coverService: CoverService;
  private readonly cronScheduler: CronScheduler;
  private readonly manualBookMatchService?: ManualBookMatchService;
  private readonly collectiveService?: CollectiveService;
  private readonly connectors?: BibliographicConnectors;
  private readonly reportsDir: string;
  private readonly onCatalogReset?: () => void;
  private readonly onUserBanned?: (userId: string) => void;

  constructor(deps: {
    db: DatabaseAdapter;
    config?: ServerConfig;
    adminRepo: AdminRepository;
    aiBudgetRepo?: AiBudgetRepository;
    contactRepo?: ContactRepository;
    catalogRepo: CatalogRepository;
    libraryRepo?: LibraryRepository;
    readingRepo?: ReadingRepository;
    userRepo: UserRepository;
    logRepo: LogRepository;
    coverService: CoverService;
    cronScheduler: CronScheduler;
    manualBookMatchService?: ManualBookMatchService;
    collectiveService?: CollectiveService;
    connectors?: BibliographicConnectors;
    reportsDir?: string;
    onCatalogReset?: () => void;
    onUserBanned?: (userId: string) => void;
  }) {
    this.db = deps.db;
    this.config = deps.config;
    this.adminRepo = deps.adminRepo;
    this.aiBudgetRepo = deps.aiBudgetRepo;
    this.contactRepo = deps.contactRepo;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.readingRepo = deps.readingRepo;
    this.userRepo = deps.userRepo;
    this.logRepo = deps.logRepo;
    this.coverService = deps.coverService;
    this.cronScheduler = deps.cronScheduler;
    this.manualBookMatchService = deps.manualBookMatchService;
    this.collectiveService = deps.collectiveService;
    this.connectors = deps.connectors;
    this.reportsDir = path.resolve(deps.reportsDir ?? path.join(process.cwd(), 'data', 'benchmark-reports'));
    this.onCatalogReset = deps.onCatalogReset;
    this.onUserBanned = deps.onUserBanned;
  }

  getOverview(rawDays?: number): AdminOverviewView {
    const allowedDays = rawDays === 7 || rawDays === 90 || rawDays === 365 ? rawDays : 30;
    const now = new Date();
    const nowMs = now.getTime();
    const DAY_MS = 24 * 60 * 60 * 1000;

    const base = this.adminRepo.getOverviewCounts();
    const rollingActivity = this.adminRepo.getRollingActivityCounts({
      since24h: new Date(nowMs - DAY_MS).toISOString(),
      since7d: new Date(nowMs - 7 * DAY_MS).toISOString(),
      since30d: new Date(nowMs - 30 * DAY_MS).toISOString()
    });
    const healthRaw = this.adminRepo.getCatalogHealthCounts();
    const catalogHealth = {
      ...healthRaw,
      coverCoveragePct: roundPct(healthRaw.booksWithCoverCount, base.booksCount),
      seriesLinkPct: roundPct(healthRaw.booksInSeriesCount, base.booksCount),
      mutualizationPct: roundPct(healthRaw.sharedBooksCount, healthRaw.activeCatalogBooksCount)
    };

    const rawCategories = this.adminRepo.listCatalogCategoryBreakdown();
    const categoryBreakdown = rawCategories.map((row) => ({
      category: row.main_category,
      count: Number(row.cnt ?? 0),
      pct: roundPct(Number(row.cnt ?? 0), base.booksCount)
    }));

    // Construction d'une série quotidienne continue (UTC YYYY-MM-DD) sur les `allowedDays` derniers jours
    const todayUtcStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const windowStartUtc = new Date(todayUtcStart.getTime() - (allowedDays - 1) * DAY_MS);
    const windowStartIso = windowStartUtc.toISOString();
    const evoRaw = this.adminRepo.getCatalogEvolutionRaw(windowStartIso);

    const catByDay = new Map<string, number>();
    for (const r of evoRaw.catalogDailyCounts) catByDay.set(r.day, Number(r.cnt ?? 0));
    const houseByDay = new Map<string, number>();
    for (const r of evoRaw.householdDailyCounts) houseByDay.set(r.day, Number(r.cnt ?? 0));

    const points: AdminCatalogEvolutionPoint[] = [];
    let cumulative = evoRaw.baselineCatalogBooks;
    for (let i = 0; i < allowedDays; i++) {
      const dayIso = new Date(windowStartUtc.getTime() + i * DAY_MS).toISOString().slice(0, 10);
      const newCatalogBooks = catByDay.get(dayIso) ?? 0;
      const newHouseholdAdditions = houseByDay.get(dayIso) ?? 0;
      cumulative += newCatalogBooks;
      points.push({
        date: dayIso,
        newCatalogBooks,
        cumulativeCatalogBooks: cumulative,
        newHouseholdAdditions
      });
    }

    const recentActivities: AdminRecentActivityItem[] = this.adminRepo
      .listRecentBulkActivityJobs(20)
      .map((row) => {
        const counts = extractSafeNumericJobCounts(row.result_json);
        const startMs = Date.parse(row.created_at);
        const endMs = row.status === 'running' ? nowMs : Date.parse(row.updated_at);
        const durationSec =
          row.status === 'pending' || !Number.isFinite(startMs) || !Number.isFinite(endMs)
            ? null
            : Math.max(0, Math.round((endMs - startMs) / 1000));

        return {
          id: row.id,
          type: row.type,
          username: row.username?.trim() || 'Utilisateur',
          libraryName: row.library_name ?? null,
          status: row.status,
          progressDone: Number(row.progress_done ?? 0),
          progressTotal: Number(row.progress_total ?? 0),
          importedCount: counts.importedCount,
          doubtCount: counts.doubtCount,
          unmatchedCount: counts.unmatchedCount,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          durationSec
        };
      });

    const monthKey = now.toISOString().slice(0, 7);
    const aiCallsCap = this.config?.monthlyGlobalAiCap ?? 1500;
    const searchQueriesCap = this.config?.monthlyGlobalSearchCap ?? 4500;
    const dailyUserQuota = this.config?.dailyAiQuota ?? this.config?.monthlyAiQuota ?? 5;
    const aiBudgetSnap = this.aiBudgetRepo?.getMonthlySnapshot(monthKey, aiCallsCap, searchQueriesCap);
    const contactCounts = this.contactRepo?.getAdminBadgeCounts();
    const pendingCollectiveProposalsCount = this.collectiveService?.getStatus().pendingCount ?? 0;

    return {
      ...base,
      activeImportsCount: this.adminRepo.countActiveCollectionImports(),
      openMessagesCount: contactCounts?.openCount ?? 0,
      unreadMessagesCount: contactCounts?.unreadCount ?? 0,
      pendingCollectiveProposalsCount,
      rollingActivity,
      catalogHealth,
      categoryBreakdown,
      catalogEvolution: {
        days: allowedDays,
        baselineCatalogBooks: evoRaw.baselineCatalogBooks,
        points
      },
      recentActivities,
      aiGlobalBudget: aiBudgetSnap
        ? {
            monthKey: aiBudgetSnap.monthKey,
            aiCallsUsed: aiBudgetSnap.aiCallsUsed,
            aiCallsCap: aiBudgetSnap.aiCallsCap,
            aiCallsRemaining: aiBudgetSnap.aiCallsRemaining,
            searchQueriesUsed: aiBudgetSnap.searchQueriesUsed,
            searchQueriesCap: aiBudgetSnap.searchQueriesCap,
            searchQueriesRemaining: aiBudgetSnap.searchQueriesRemaining,
            dailyUserQuota
          }
        : undefined
    };
  }

  listCatalog(input: {
    search?: string;
    filter?: 'all' | 'no_cover' | 'no_series';
    category?: string;
    sort?: AdminCatalogSortKey;
    page?: number;
    pageSize?: number;
  }): { total: number; page: number; pageSize: number; items: AdminCatalogBookItem[] } {
    const page = Math.max(1, input.page ?? 1);
    const pageSize = Math.min(100, Math.max(10, input.pageSize ?? 20));
    const offset = (page - 1) * pageSize;

    const searchRaw = input.search?.trim() || undefined;
    const searchNormalized = searchRaw ? normalizeTextKey(searchRaw) : undefined;

    const { total, rows } = this.adminRepo.listCatalogBooks({
      searchNormalized,
      searchRaw,
      filter: input.filter,
      category: input.category?.trim() || undefined,
      sort: input.sort ?? 'updated_desc',
      limit: pageSize,
      offset
    });

    const items: AdminCatalogBookItem[] = rows.map((r) => {
      const editions = this.catalogRepo.listEditionsByBookId(r.id);
      return {
        id: r.id,
        title: r.title,
        seriesId: r.series_id,
        seriesName: r.series_name,
        volumeNumber: r.volume_number,
        authors: parseJsonArray(r.authors_json),
        scriptwriters: parseJsonArray(r.scriptwriters_json),
        illustrators: parseJsonArray(r.illustrators_json),
        colorists: parseJsonArray(r.colorists_json),
        publisher: r.publisher,
        publishYear: r.publish_year,
        mainCategory: r.main_category,
        subgenres: parseJsonArray(r.subgenres_json),
        coverKey: r.cover_key,
        coverUrl: r.cover_key ? `/api/covers/${r.cover_key}` : null,
        lockedFields: parseJsonArray(r.locked_fields_json),
        primaryIsbn13: editions[0]?.isbn13 ?? null,
        householdsCount: Number(r.households_count ?? 0),
        createdAt: r.created_at,
        updatedAt: r.updated_at
      };
    });

    return { total, page, pageSize, items };
  }

  /**
   * Mise à jour Couche 2 Admin (unitaire ou par lot) :
   * Modifie le Catalogue Maître ET inscrit automatiquement chaque champ édité dans `locked_fields_json`
   * afin qu'aucun robot (Couche 1) ne puisse jamais l'écraser.
   */
  updateCatalogBulk(input: {
    bookIds: string[];
    patch: {
      title?: string;
      authors?: string[];
      scriptwriters?: string[];
      illustrators?: string[];
      colorists?: string[];
      seriesName?: string | null;
      volumeNumber?: number | null;
      publisher?: string | null;
      publishYear?: string | null;
      mainCategory?: BookMainCategory;
      subgenres?: string[];
      coverKey?: string | null;
    };
  }): { updatedCount: number; lockedFieldsAdded: string[] } {
    const now = new Date().toISOString();
    const { patch } = input;
    const lockedToAdd: string[] = [];

    let resolvedSeriesId: string | null | undefined = undefined;
    if (patch.seriesName !== undefined) {
      lockedToAdd.push('seriesId');
      if (patch.seriesName === null || !patch.seriesName.trim()) {
        resolvedSeriesId = null;
      } else {
        const norm = normalizeTextKey(patch.seriesName);
        const existing = this.catalogRepo.findSeriesByKeyAndSignature(norm, '');
        if (existing) {
          resolvedSeriesId = existing.id;
        } else {
          const created = this.catalogRepo.createSeries({
            id: `ser_${crypto.randomBytes(6).toString('hex')}`,
            franchiseId: null,
            canonicalName: patch.seriesName.trim(),
            normalizedKey: norm,
            editionSignature: '',
            aliases: [],
            primaryAuthors: patch.authors ?? [],
            wikidataQid: null,
            bnfEnsembleIds: [],
            now
          });
          resolvedSeriesId = created.id;
        }
      }
    }

    if (patch.title !== undefined) lockedToAdd.push('title');
    if (patch.authors !== undefined) lockedToAdd.push('authors');
    if (patch.scriptwriters !== undefined) lockedToAdd.push('scriptwriters');
    if (patch.illustrators !== undefined) lockedToAdd.push('illustrators');
    if (patch.colorists !== undefined) lockedToAdd.push('colorists');
    if (patch.volumeNumber !== undefined) lockedToAdd.push('volumeNumber', 'volumeLabel', 'sortOrder');
    if (patch.publisher !== undefined) lockedToAdd.push('publisher');
    if (patch.publishYear !== undefined) lockedToAdd.push('publishYear');
    if (patch.mainCategory !== undefined) lockedToAdd.push('mainCategory');
    if (patch.subgenres !== undefined) lockedToAdd.push('subgenres');
    if (patch.coverKey !== undefined) lockedToAdd.push('coverKey');

    let updatedCount = 0;

    this.db.transaction(() => {
      for (const bookId of input.bookIds) {
        const existing = this.catalogRepo.findBookById(bookId);
        if (!existing) continue;

        const mergedLocked = Array.from(new Set([...parseJsonArray(existing.locked_fields_json), ...lockedToAdd]));

        const effectiveMain = patch.mainCategory ?? existing.main_category;
        const nextSubgenresJson =
          patch.subgenres !== undefined
            ? JSON.stringify(sanitizeSecondaryGenres(patch.subgenres, effectiveMain))
            : patch.mainCategory !== undefined
              ? JSON.stringify(sanitizeSecondaryGenres(parseJsonArray(existing.subgenres_json), effectiveMain))
              : undefined;

        this.adminRepo.updateCatalogBookLocked(bookId, {
          title: patch.title !== undefined ? patch.title.trim() : undefined,
          normalizedTitle: patch.title !== undefined ? normalizeTextKey(patch.title) : undefined,
          authorsJson: patch.authors !== undefined ? JSON.stringify(patch.authors) : undefined,
          scriptwritersJson: patch.scriptwriters !== undefined ? JSON.stringify(patch.scriptwriters) : undefined,
          illustratorsJson: patch.illustrators !== undefined ? JSON.stringify(patch.illustrators) : undefined,
          coloristsJson: patch.colorists !== undefined ? JSON.stringify(patch.colorists) : undefined,
          seriesId: resolvedSeriesId,
          volumeNumber: patch.volumeNumber,
          volumeLabel: patch.volumeNumber !== undefined && patch.volumeNumber !== null ? String(patch.volumeNumber) : null,
          sortOrder: patch.volumeNumber,
          publisher: patch.publisher,
          publishYear: patch.publishYear,
          mainCategory: patch.mainCategory,
          subgenresJson: nextSubgenresJson,
          coverKey: patch.coverKey,
          lockedFieldsJson: JSON.stringify(mergedLocked),
          updatedAt: now
        });
        updatedCount++;
      }
    });

    return { updatedCount, lockedFieldsAdded: lockedToAdd };
  }

  /**
   * Suppression définitive d'une ou plusieurs œuvres du Catalogue Maître (admin uniquement) :
   * cascade SQLite vers éditions, bibliothèques foyers, prêts, lectures, réservations et alertes,
   * recalcul des séries touchées, nettoyage des séries/franchises devenues vides et purge du cache ISBN.
   */
  deleteCatalogBooks(bookIds: string[]): {
    deletedBooksCount: number;
    deletedSeriesCount: number;
    deletedFranchisesCount: number;
  } {
    const uniqueIds = Array.from(new Set(bookIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) {
      return { deletedBooksCount: 0, deletedSeriesCount: 0, deletedFranchisesCount: 0 };
    }

    let deletedBooksCount = 0;
    let deletedSeriesCount = 0;
    let deletedFranchisesCount = 0;

    this.db.transaction(() => {
      const del = this.adminRepo.deleteCatalogBooksByIds(uniqueIds);
      deletedBooksCount = del.deletedBooksCount;
      const cleaned = this.adminRepo.cleanupOrphanSeriesAndFranchises(del.touchedSeriesIds);
      deletedSeriesCount = cleaned.deletedSeriesCount;
      deletedFranchisesCount = cleaned.deletedFranchisesCount;
      if (del.deletedIsbns.length > 0) {
        this.adminRepo.purgeExternalCacheByIsbns(del.deletedIsbns);
      }
    });

    return { deletedBooksCount, deletedSeriesCount, deletedFranchisesCount };
  }

  listUsers(): AdminUserView[] {
    const monthKey = new Date().toISOString().slice(0, 7);
    const latestImportByUser = new Map<
      string,
      {
        status: AdminUserView['lastImportStatus'];
        progressDone: number;
        progressTotal: number;
        importedCount: number | null;
        createdAt: string;
      }
    >();
    for (const row of this.adminRepo.listLatestImportByUser()) {
      if (latestImportByUser.has(row.user_id)) continue;
      const counts = extractSafeNumericJobCounts(row.result_json);
      latestImportByUser.set(row.user_id, {
        status: row.status,
        progressDone: Number(row.progress_done ?? 0),
        progressTotal: Number(row.progress_total ?? 0),
        importedCount: counts.importedCount,
        createdAt: row.created_at
      });
    }

    const todayKey = new Date().toISOString().slice(0, 10);
    return this.adminRepo.listUsersWithLibraryAndAi().map((u) => {
      const latestImp = latestImportByUser.get(u.id);
      return {
        id: u.id,
        username: u.username,
        email: u.email,
        isAdmin: u.is_admin === 1,
        bannedAt: u.banned_at ?? null,
        isBanned: Boolean(u.banned_at),
        createdAt: u.created_at,
        libraryName: u.library_name,
        aiDayUsed: u.day_key === todayKey ? Number(u.day_used ?? 0) : 0,
        aiMonthUsed: u.month_key === monthKey ? Number(u.month_used ?? 0) : 0,
        aiTotalUsed: Number(u.total_used ?? 0),
        ownedCount: Number(u.owned_count ?? 0),
        wishedCount: Number(u.wished_count ?? 0),
        importsCount: Number(u.imports_count ?? 0),
        lastImportStatus: latestImp?.status ?? null,
        lastImportProgressDone: latestImp?.progressDone ?? null,
        lastImportProgressTotal: latestImp?.progressTotal ?? null,
        lastImportImportedCount: latestImp?.importedCount ?? null,
        lastImportAt: latestImp?.createdAt ?? null,
        lastActivityAt: maxIsoDate(u.last_library_activity_at, u.last_job_activity_at)
      };
    });
  }

  setUserBanned(targetUserId: string, actorUserId: string, banned: boolean): { userId: string; bannedAt: string | null } {
    if (targetUserId === actorUserId && banned) {
      throw new AppError(400, 'CANNOT_BAN_SELF', 'Impossible de suspendre votre propre compte administrateur.');
    }
    const user = this.userRepo.findById(targetUserId);
    if (!user) {
      throw new AppError(404, 'USER_NOT_FOUND', 'Utilisateur introuvable.');
    }
    const now = new Date().toISOString();
    const bannedAt = banned ? now : null;
    this.db.transaction(() => {
      this.userRepo.updateUser(targetUserId, { bannedAt, updatedAt: now });
      if (banned) {
        this.userRepo.deleteAllUserSessions(targetUserId);
      }
    });
    if (banned) {
      this.onUserBanned?.(targetUserId);
    }
    return { userId: targetUserId, bannedAt };
  }

  resetUserAiQuota(userId: string): void {
    const monthKey = new Date().toISOString().slice(0, 7);
    this.userRepo.resetAiUsage(userId, monthKey, new Date().toISOString());
  }

  listGlobalDefaultGenres(): string[] {
    const stored = this.userRepo.listGlobalDefaultGenres();
    return stored.length > 0 ? stored : [...SUGGESTED_GENRE_CHIPS];
  }

  setGlobalDefaultGenres(genres: string[]): string[] {
    const clean = sanitizeSecondaryGenres(genres);
    if (clean.length === 0) {
      throw new AppError(400, 'EMPTY_DEFAULT_GENRES', 'Au moins un genre par défaut est requis.');
    }
    return this.userRepo.replaceGlobalDefaultGenres(clean, new Date().toISOString());
  }

  resetGlobalDefaultGenres(): string[] {
    return this.userRepo.replaceGlobalDefaultGenres(SUGGESTED_GENRE_CHIPS, new Date().toISOString());
  }

  listLogs(input: { channel?: string; stage?: string; status?: string; query?: string; limit?: number }) {
    const limit = Math.min(300, Math.max(10, input.limit ?? 100));
    return this.adminRepo.listPipelineLogs({
      channel: input.channel?.trim() || undefined,
      stage: input.stage?.trim() || undefined,
      status: input.status?.trim() || undefined,
      query: input.query?.trim() || undefined,
      limit
    });
  }

  purgeLogs(days = 30): { purgedCount: number } {
    const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
    return { purgedCount: this.logRepo.purgeOlderThan(cutoff) };
  }

  async runMaintenanceTask(
    task:
      | 'release_sweep'
      | 'sister_editions'
      | 'purge_orphan_covers'
      | 'purge_logs'
      | 'backfill_creator_roles'
      | 'backfill_integrals_and_franchises'
      | 'manual_book_matches'
      | 'promote_admin_overrides'
      | 'collective_sweep',
    options?: {
      dryRun?: boolean;
      allowNetworkFetch?: boolean;
      adminUserId?: string;
      ignoreActivationGate?: boolean;
    }
  ): Promise<unknown> {
    if (task === 'release_sweep') {
      return this.cronScheduler.runNightlyPass(new Date(), { force: true });
    }
    if (task === 'manual_book_matches') {
      if (!this.manualBookMatchService) {
        return { checkedCount: 0, foundCount: 0, skippedCount: 0 };
      }
      return this.manualBookMatchService.runCatchupPass({ nowDate: new Date(), force: true });
    }
    if (task === 'purge_orphan_covers') {
      return this.coverService.purgeOrphanCovers(30);
    }
    if (task === 'purge_logs') {
      return this.purgeLogs(30);
    }
    if (task === 'backfill_creator_roles') {
      return this.backfillCreatorRoles({
        dryRun: options?.dryRun,
        allowNetworkFetch: options?.allowNetworkFetch
      });
    }
    if (task === 'backfill_integrals_and_franchises') {
      return this.backfillIntegralsAndFranchises({
        dryRun: options?.dryRun
      });
    }
    if (task === 'promote_admin_overrides') {
      return this.promoteAdminOverrides({
        adminUserId: options?.adminUserId,
        dryRun: options?.dryRun
      });
    }
    if (task === 'collective_sweep') {
      if (!this.collectiveService) {
        return { skipped: true, reason: 'service_unavailable' };
      }
      return this.collectiveService.runEvaluationPass({
        dryRun: options?.dryRun,
        ignoreActivationGate: options?.ignoreActivationGate
      });
    }
    // sister_editions : rapport synthétique d'état des éditions sœurs
    return { editionsIndexed: this.adminRepo.countEditions() };
  }

  /**
   * Passe rétroactive ponctuelle : promeut vers la Couche 2 (`books.locked_fields_json`) les corrections
   * bibliographiques FACTUELLES déjà effectuées dans le foyer de l'administrateur avant l'activation
   * de la propagation au fil de l'eau.
   * - Exclut strictement : couvertures (`coverKey`), sous-genres (`genres`), exclusions séries (`hiddenSeriesIds`)
   *   et livres privés manuels (`private_library_id IS NOT NULL`).
   * - Croise avec `pipeline_logs` pour indiquer les fiches explicitement tracées sous le `user_id` de l'Admin.
   * - Ne touche jamais aux surcharges Couche 3 des autres foyers.
   */
  promoteAdminOverrides(options?: {
    adminUserId?: string;
    dryRun?: boolean;
    sampleLimit?: number;
  }): AdminPromoteOverridesReport {
    const dryRun = Boolean(options?.dryRun);
    const sampleLimit = Math.max(10, Math.min(250, options?.sampleLimit ?? 100));

    let targetAdminUserId = options?.adminUserId ?? null;
    if (!targetAdminUserId) {
      const firstAdmin = this.userRepo.listAdminUsers().find((u) => !u.banned_at);
      targetAdminUserId = firstAdmin?.id ?? null;
    }

    const adminLibrary =
      targetAdminUserId && this.libraryRepo ? this.libraryRepo.findLibraryByUserId(targetAdminUserId) : null;

    if (!adminLibrary || !this.libraryRepo) {
      return {
        dryRun,
        adminLibraryId: null,
        scannedOverridesCount: 0,
        eligibleBooksCount: 0,
        promotedBooksCount: 0,
        confirmedByAuditLogCount: 0,
        skippedPrivateBooksCount: 0,
        skippedNoFactualDiffCount: 0,
        samples: []
      };
    }

    const overrideRows = this.libraryRepo.listLibraryBooksWithOverrides(adminLibrary.id);
    const auditConfirmedBookIds = targetAdminUserId
      ? this.adminRepo.listBookIdsMutatedByUser(targetAdminUserId)
      : new Set<string>();

    const now = new Date().toISOString();
    let eligibleBooksCount = 0;
    let promotedBooksCount = 0;
    let confirmedByAuditLogCount = 0;
    let skippedPrivateBooksCount = 0;
    let skippedNoFactualDiffCount = 0;
    const samples: AdminPromoteOverrideItemPreview[] = [];

    const runCore = () => {
      for (const row of overrideRows) {
        const bookRow = this.catalogRepo.findBookById(row.book_id);
        if (!bookRow) continue;
        if (bookRow.private_library_id) {
          skippedPrivateBooksCount++;
          continue;
        }

        let parsedOv: LibraryBookOverrides = {};
        try {
          const parsed = JSON.parse(row.overrides_json);
          if (parsed && typeof parsed === 'object') parsedOv = parsed as LibraryBookOverrides;
        } catch {
          continue;
        }

        const diff = this.catalogRepo.computeFactualBookDiff(bookRow, parsedOv);
        if (diff.changedFields.length === 0) {
          skippedNoFactualDiffCount++;
          continue;
        }

        eligibleBooksCount++;
        const confirmedByAuditLog = auditConfirmedBookIds.has(bookRow.id);
        if (confirmedByAuditLog) confirmedByAuditLogCount++;

        if (samples.length < sampleLimit) {
          samples.push({
            bookId: bookRow.id,
            title: bookRow.title,
            changedFields: diff.changedFields,
            confirmedByAuditLog,
            overridesUpdatedAt: row.overrides_updated_at
          });
        }

        if (!dryRun) {
          const applied = this.catalogRepo.applyLockedBookFields(bookRow.id, 'admin', diff.patch, now);
          if (applied.updated) promotedBooksCount++;
        }
      }
    };

    if (dryRun) {
      runCore();
    } else {
      this.db.transaction(() => {
        runCore();
      });
      this.logRepo.safeAppend({
        traceId: `adm_prom_${crypto.randomBytes(4).toString('hex')}`,
        userId: targetAdminUserId,
        channel: 'admin',
        stage: 'promote_admin_overrides',
        step: 'complete',
        status: 'ok',
        summary: `Promotion rétroactive Admin : ${promotedBooksCount} fiche(s) promue(s) en Couche 2 (sur ${overrideRows.length} surcharges inspectées).`,
        payload: {
          adminLibraryId: adminLibrary.id,
          scannedOverridesCount: overrideRows.length,
          eligibleBooksCount,
          promotedBooksCount,
          confirmedByAuditLogCount
        },
        now
      });
    }

    return {
      dryRun,
      adminLibraryId: adminLibrary.id,
      scannedOverridesCount: overrideRows.length,
      eligibleBooksCount,
      promotedBooksCount,
      confirmedByAuditLogCount,
      skippedPrivateBooksCount,
      skippedNoFactualDiffCount,
      samples
    };
  }

  /**
   * Enrichissement rétroactif des rôles créateurs (Scénaristes / Dessinateurs / Coloristes) sur le Catalogue Central :
   * - Exploite en priorité les notices BnF déjà présentes dans `external_cache` (0 appel réseau) ;
   * - Interroge BnF / SUDOC / Wikidata avec limiteur de débit pour les ISBN absents du cache (sauf `allowNetworkFetch: false`) ;
   * - Respecte strictement `locked_fields_json` (Couche 2 Admin) et ne touche jamais aux `overrides_json` (Couche 3 Foyer) ;
   * - Ne modifie QUE `scriptwriters_json`, `illustrators_json`, `colorists_json` et `updated_at` (propage le delta aux PWA) ;
   * - Nettoie les `scriptwriters` indus sur les œuvres textuelles pures (Romans / Essais sans illustrateur ni coloriste).
   */
  async backfillCreatorRoles(options?: {
    dryRun?: boolean;
    allowNetworkFetch?: boolean;
    sampleLimit?: number;
  }): Promise<{
    dryRun: boolean;
    totalBooks: number;
    inspectedWithIsbn: number;
    cacheHits: number;
    networkLookups: number;
    updatedBooks: number;
    skippedLocked: number;
    cleanedProseScriptwriters: number;
    before: { withScriptwriters: number; withIllustrators: number; withColorists: number };
    after: { withScriptwriters: number; withIllustrators: number; withColorists: number };
    samples: Array<{
      bookId: string;
      title: string;
      category: BookMainCategory;
      before: { scriptwriters: string[]; illustrators: string[]; colorists: string[] };
      after: { scriptwriters: string[]; illustrators: string[]; colorists: string[] };
    }>;
  }> {
    const dryRun = Boolean(options?.dryRun);
    const allowNetworkFetch = options?.allowNetworkFetch !== false;
    const sampleLimit = Math.max(0, Math.min(200, options?.sampleLimit ?? 30));
    const startedAt = Date.now();
    const nowIso = new Date().toISOString();

    const PURE_PROSE_CATEGORIES = new Set<BookMainCategory>([
      'Roman',
      'Essai',
      'Pratique',
      'Poésie / Théâtre',
      'Autre'
    ]);

    const roleRichnessScore = (r: { scriptwriters: string[]; illustrators: string[]; colorists: string[] }): number =>
      r.colorists.length * 4 + r.illustrators.length * 2 + r.scriptwriters.length;

    const mergeUniqueRoles = (lists: string[][]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const list of lists) {
        for (const raw of list) {
          const clean = raw.trim();
          const key = normalizeTextKey(clean);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          out.push(clean);
        }
      }
      return out;
    };

    const sameRoleList = (a: string[], b: string[]): boolean =>
      a.length === b.length && a.every((v, idx) => v === b[idx]);

    // 1. Indexer en mémoire toutes les notices BnF déjà présentes dans `external_cache` (ISBN direct + ensembles 460)
    const cachedBnfByIsbn = new Map<string, ParsedMarcRecord>();
    for (const row of this.adminRepo.listExternalCacheBySource('bnf')) {
      let xml = '';
      try {
        const parsed = JSON.parse(row.response_json) as unknown;
        xml =
          typeof parsed === 'string'
            ? parsed
            : parsed && typeof parsed === 'object' && typeof (parsed as { text?: unknown }).text === 'string'
              ? (parsed as { text: string }).text
              : '';
      } catch {
        xml = '';
      }
      if (!xml) continue;
      for (const recXml of splitMarcSruRecords(xml)) {
        const rec = parseMarcRecord(recXml);
        if (!rec || rec.isNonBook || !rec.isbn13) continue;
        const prev = cachedBnfByIsbn.get(rec.isbn13);
        if (!prev || roleRichnessScore(rec) > roleRichnessScore(prev)) {
          cachedBnfByIsbn.set(rec.isbn13, rec);
        }
      }
    }

    const books = this.adminRepo.listBooksForCreatorRolesBackfill();
    const before = { withScriptwriters: 0, withIllustrators: 0, withColorists: 0 };
    const after = { withScriptwriters: 0, withIllustrators: 0, withColorists: 0 };
    let inspectedWithIsbn = 0;
    let cacheHits = 0;
    let networkLookups = 0;
    let updatedBooks = 0;
    let skippedLocked = 0;
    let cleanedProseScriptwriters = 0;

    const samples: Array<{
      bookId: string;
      title: string;
      category: BookMainCategory;
      before: { scriptwriters: string[]; illustrators: string[]; colorists: string[] };
      after: { scriptwriters: string[]; illustrators: string[]; colorists: string[] };
    }> = [];

    for (const book of books) {
      const existingSc = parseJsonArray(book.scriptwriters_json);
      const existingIl = parseJsonArray(book.illustrators_json);
      const existingCo = parseJsonArray(book.colorists_json);
      const locked = new Set(parseJsonArray(book.locked_fields_json));

      if (existingSc.length > 0) before.withScriptwriters++;
      if (existingIl.length > 0) before.withIllustrators++;
      if (existingCo.length > 0) before.withColorists++;

      const allRolesLocked = locked.has('scriptwriters') && locked.has('illustrators') && locked.has('colorists');
      if (allRolesLocked) {
        skippedLocked++;
        if (existingSc.length > 0) after.withScriptwriters++;
        if (existingIl.length > 0) after.withIllustrators++;
        if (existingCo.length > 0) after.withColorists++;
        continue;
      }

      const isbns = (book.isbns_csv ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const roleCandidates: Array<{
        scriptwriters: string[];
        illustrators: string[];
        colorists: string[];
        contentKind?: 'illustrated' | 'text_only';
      }> = [];

      if (isbns.length > 0) {
        inspectedWithIsbn++;
        let matchedCache = false;
        for (const isbn of isbns) {
          const cached = cachedBnfByIsbn.get(isbn);
          if (cached) {
            matchedCache = true;
            roleCandidates.push({
              scriptwriters: cached.scriptwriters,
              illustrators: cached.illustrators,
              colorists: cached.colorists,
              contentKind: cached.contentKind
            });
          }
        }
        if (matchedCache) {
          cacheHits++;
        } else if (allowNetworkFetch && this.connectors) {
          networkLookups++;
          try {
            const bnfCand: SourceCandidateRecord | null = await this.connectors.bnf.lookupByIsbn(isbns[0]);
            if (bnfCand && !bnfCand.isNonBook) {
              roleCandidates.push({
                scriptwriters: bnfCand.scriptwriters,
                illustrators: bnfCand.illustrators,
                colorists: bnfCand.colorists ?? [],
                contentKind: bnfCand.contentKind
              });
            }
          } catch {
            // BnF optionnel si erreur transitoire
          }

          const hasAnyFromBnf = roleCandidates.some(
            (c) => c.scriptwriters.length > 0 || c.illustrators.length > 0 || c.colorists.length > 0
          );
          if (!hasAnyFromBnf) {
            try {
              const sudocCand = await this.connectors.sudoc.lookupByIsbn(isbns[0]);
              if (sudocCand && !sudocCand.isNonBook) {
                roleCandidates.push({
                  scriptwriters: sudocCand.scriptwriters,
                  illustrators: sudocCand.illustrators,
                  colorists: sudocCand.colorists ?? [],
                  contentKind: sudocCand.contentKind
                });
              }
            } catch {
              // SUDOC optionnel
            }
          }
        }
      }

      if (book.wikidata_qid && allowNetworkFetch && this.connectors) {
        try {
          const wdCand = await this.connectors.wikidata.lookupWorkByQid(book.wikidata_qid, isbns[0] ?? '');
          if (wdCand) {
            roleCandidates.push({
              scriptwriters: wdCand.scriptwriters,
              illustrators: wdCand.illustrators,
              colorists: wdCand.colorists ?? []
            });
          }
        } catch {
          // Wikidata optionnel
        }
      }

      const candSc = mergeUniqueRoles(roleCandidates.map((c) => c.scriptwriters));
      const candIl = mergeUniqueRoles(roleCandidates.map((c) => c.illustrators));
      const candCo = mergeUniqueRoles(roleCandidates.map((c) => c.colorists));
      const hasAnyCandRoles = candSc.length > 0 || candIl.length > 0 || candCo.length > 0;
      const candIsIllustrated = roleCandidates.some((c) => c.contentKind === 'illustrated');
      const isPureProseBook = PURE_PROSE_CATEGORIES.has(book.main_category) && !candIsIllustrated;

      let nextIl = locked.has('illustrators') ? existingIl : hasAnyCandRoles ? candIl : existingIl;
      let nextCo = locked.has('colorists') ? existingCo : hasAnyCandRoles ? candCo : existingCo;
      let nextSc: string[];

      if (locked.has('scriptwriters')) {
        nextSc = existingSc;
      } else if (isPureProseBook && nextIl.length === 0 && nextCo.length === 0 && candSc.length === 0) {
        nextSc = [];
        if (existingSc.length > 0) cleanedProseScriptwriters++;
      } else if (hasAnyCandRoles) {
        nextSc = candSc;
      } else {
        nextSc = existingSc;
      }

      if (nextSc.length > 0) after.withScriptwriters++;
      if (nextIl.length > 0) after.withIllustrators++;
      if (nextCo.length > 0) after.withColorists++;

      const changed =
        !sameRoleList(existingSc, nextSc) || !sameRoleList(existingIl, nextIl) || !sameRoleList(existingCo, nextCo);

      if (changed) {
        updatedBooks++;
        if (!dryRun) {
          this.adminRepo.updateBookCreatorRoles(book.id, {
            scriptwritersJson: JSON.stringify(nextSc),
            illustratorsJson: JSON.stringify(nextIl),
            coloristsJson: JSON.stringify(nextCo),
            updatedAt: nowIso
          });
        }
        if (samples.length < sampleLimit) {
          samples.push({
            bookId: book.id,
            title: book.title,
            category: book.main_category,
            before: { scriptwriters: existingSc, illustrators: existingIl, colorists: existingCo },
            after: { scriptwriters: nextSc, illustrators: nextIl, colorists: nextCo }
          });
        }
      }
    }

    const report = {
      dryRun,
      totalBooks: books.length,
      inspectedWithIsbn,
      cacheHits,
      networkLookups,
      updatedBooks,
      skippedLocked,
      cleanedProseScriptwriters,
      before,
      after,
      samples
    };

    if (!dryRun) {
      this.logRepo.append({
        traceId: `maint_${crypto.randomBytes(4).toString('hex')}`,
        channel: 'admin',
        stage: 'admin_maintenance',
        step: 'backfill_creator_roles',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `Rattrapage rôles créateurs : ${updatedBooks}/${books.length} œuvres mises à jour (coloristes ${before.withColorists}→${after.withColorists}, dessinateurs ${before.withIllustrators}→${after.withIllustrators}, scénaristes ${before.withScriptwriters}→${after.withScriptwriters}).`,
        payload: {
          totalBooks: report.totalBooks,
          inspectedWithIsbn: report.inspectedWithIsbn,
          cacheHits: report.cacheHits,
          networkLookups: report.networkLookups,
          updatedBooks: report.updatedBooks,
          skippedLocked: report.skippedLocked,
          cleanedProseScriptwriters: report.cleanedProseScriptwriters,
          before: report.before,
          after: report.after
        }
      });
    }

    return report;
  }

  /**
   * Rattrapage idempotent du Catalogue Central (Couche 1 uniquement — respecte strictement `locked_fields_json`
   * et ne touche jamais aux `overrides_json` Couche 3 des foyers) :
   * 1. Détecte les intégrales non flaggées (ex. chiffres romains `De cape et de crocs actes X-XI-XII`) ;
   * 2. Nettoie les faux `included_volumes_json` extraits d'un chiffre de titre (ex. `["3"]` sur *3 Adolf*, `["1","47"]` sur *47 cordes*) ;
   * 3. Rattache les séries orphelines (`franchise_id IS NULL`) à leur franchise parente (ex. *Fables Nomad* -> *Fables*).
   */
  backfillIntegralsAndFranchises(options?: { dryRun?: boolean; sampleLimit?: number }): {
    dryRun: boolean;
    totalBooks: number;
    upgradedIntegrals: number;
    cleanedIncludedVolumes: number;
    skippedLockedBooks: number;
    totalOrphanSeries: number;
    linkedFranchises: number;
    integralSamples: Array<{
      bookId: string;
      title: string;
      action: 'upgraded_integral' | 'cleaned_included_volumes' | 'populated_included_volumes';
      before: { isIntegral: boolean; includedVolumes: string[] };
      after: { isIntegral: boolean; includedVolumes: string[] };
    }>;
    franchiseSamples: Array<{ seriesId: string; seriesName: string; franchiseId: string; franchiseName: string }>;
  } {
    const startedAt = Date.now();
    const dryRun = Boolean(options?.dryRun);
    const sampleLimit = Math.max(5, Math.min(options?.sampleLimit ?? 40, 100));
    const now = new Date().toISOString();

    const books = this.adminRepo.listAllCatalogBooksForBackfill();
    let upgradedIntegrals = 0;
    let cleanedIncludedVolumes = 0;
    let skippedLockedBooks = 0;
    const integralSamples: Array<{
      bookId: string;
      title: string;
      action: 'upgraded_integral' | 'cleaned_included_volumes' | 'populated_included_volumes';
      before: { isIntegral: boolean; includedVolumes: string[] };
      after: { isIntegral: boolean; includedVolumes: string[] };
    }> = [];

    const INTEGRAL_TITLE_CONTEXT_RE =
      /\b(int[ée]grale|coffret|omnibus|compendium|tomes?|actes?|vol\.?|volumes?|livres?|albums?)\b/i;

    for (const book of books) {
      const locked = new Set([
        ...parseJsonArray(book.locked_fields_json),
        ...parseJsonArray(book.collective_locked_fields_json)
      ]);
      if (locked.has('isIntegral') || locked.has('includedVolumes')) {
        skippedLockedBooks++;
        continue;
      }

      const storedIsIntegral = book.is_integral === 1;
      const storedIncluded = parseJsonArray(book.included_volumes_json);
      const titleVols = extractIncludedVolumesFromTitle(book.title);
      const descVols = extractIncludedVolumesFromEditorialText(book.description);
      const bestStrict =
        descVols.length > titleVols.length ? descVols : titleVols.length >= 2 ? titleVols : descVols;

      if (!storedIsIntegral && titleVols.length >= 2 && INTEGRAL_TITLE_CONTEXT_RE.test(book.title)) {
        upgradedIntegrals++;
        if (integralSamples.length < sampleLimit) {
          integralSamples.push({
            bookId: book.id,
            title: book.title,
            action: 'upgraded_integral',
            before: { isIntegral: false, includedVolumes: storedIncluded },
            after: { isIntegral: true, includedVolumes: bestStrict.length >= 2 ? bestStrict : titleVols }
          });
        }
        if (!dryRun) {
          this.catalogRepo.updateBookIntegralFieldsAutomatic(book.id, {
            isIntegral: true,
            includedVolumes: bestStrict.length >= 2 ? bestStrict : titleVols,
            now
          });
        }
        continue;
      }

      if (storedIsIntegral) {
        const storedNums = storedIncluded
          .map((v) => parseFloat(v))
          .filter((n) => Number.isFinite(n))
          .sort((a, b) => a - b);
        const hasWildJumpWithoutBacking =
          storedNums.length >= 2 &&
          bestStrict.length === 0 &&
          Math.max(...storedNums) - Math.min(...storedNums) > 15;

        const needsCleanup = storedIncluded.length === 1 || hasWildJumpWithoutBacking;
        const needsPopulate = storedIncluded.length === 0 && bestStrict.length >= 2;

        if (needsCleanup || needsPopulate) {
          let nextVols: string[] = bestStrict.length >= 2 ? bestStrict : [];
          // Préserver une plage contiguë légitime si seul un outlier isolé s'y était glissé
          // (ex. "Les Bidochon" ["1","2","3","4","40"] issu de "40 ans" -> ["1","2","3","4"],
          // alors que ["1","47"] sur "47 cordes" ou ["11","44"] sur "Airborne 44" n'ont pas de plage -> []).
          if (hasWildJumpWithoutBacking && nextVols.length === 0) {
            const densePrefix: number[] = [storedNums[0]];
            for (let i = 1; i < storedNums.length; i++) {
              if (storedNums[i] - densePrefix[densePrefix.length - 1] <= 2) {
                densePrefix.push(storedNums[i]);
              } else {
                break;
              }
            }
            if (densePrefix.length >= 2 && densePrefix.length < storedNums.length) {
              nextVols = densePrefix.map((n) => String(n));
            }
          }
          if (JSON.stringify(storedIncluded) !== JSON.stringify(nextVols)) {
            cleanedIncludedVolumes++;
            if (integralSamples.length < sampleLimit) {
              integralSamples.push({
                bookId: book.id,
                title: book.title,
                action: needsPopulate ? 'populated_included_volumes' : 'cleaned_included_volumes',
                before: { isIntegral: true, includedVolumes: storedIncluded },
                after: { isIntegral: true, includedVolumes: nextVols }
              });
            }
            if (!dryRun) {
              this.catalogRepo.updateBookIntegralFieldsAutomatic(book.id, {
                isIntegral: true,
                includedVolumes: nextVols,
                now
              });
            }
          }
        }
      }
    }

    // Passe 2 : rattachement des séries sans franchise_id à leur franchise parente
    const allSeries = this.catalogRepo.listAllSeries();
    const orphanSeries = allSeries.filter((s) => !s.franchise_id);
    let linkedFranchises = 0;
    const franchiseSamples: Array<{
      seriesId: string;
      seriesName: string;
      franchiseId: string;
      franchiseName: string;
    }> = [];

    for (const ser of orphanSeries) {
      const locked = new Set(parseJsonArray(ser.locked_fields_json));
      if (locked.has('franchiseId')) continue;

      const authors = new Set<string>(parseJsonArray(ser.primary_authors_json));
      if (authors.size === 0) {
        for (const b of this.catalogRepo.listBooksBySeriesId(ser.id).slice(0, 5)) {
          for (const a of parseJsonArray(b.authors_json)) authors.add(a);
        }
      }

      const inferredId = this.catalogRepo.inferFranchiseIdForSeries({
        seriesName: ser.canonical_name,
        authors: Array.from(authors)
      });
      if (!inferredId) continue;

      const fr = this.catalogRepo.findFranchiseById(inferredId);
      if (!fr) continue;

      linkedFranchises++;
      if (franchiseSamples.length < sampleLimit) {
        franchiseSamples.push({
          seriesId: ser.id,
          seriesName: ser.canonical_name,
          franchiseId: fr.id,
          franchiseName: fr.canonical_name
        });
      }
      if (!dryRun) {
        this.catalogRepo.updateSeriesFranchiseId(ser.id, fr.id, now);
      }
    }

    const report = {
      dryRun,
      totalBooks: books.length,
      upgradedIntegrals,
      cleanedIncludedVolumes,
      skippedLockedBooks,
      totalOrphanSeries: orphanSeries.length,
      linkedFranchises,
      integralSamples,
      franchiseSamples
    };

    if (!dryRun) {
      this.logRepo.safeAppend({
        traceId: `maint_${crypto.randomBytes(4).toString('hex')}`,
        channel: 'admin',
        stage: 'admin_maintenance',
        step: 'backfill_integrals_and_franchises',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `Rattrapage intégrales & franchises : ${upgradedIntegrals} intégrale(s) détectée(s), ${cleanedIncludedVolumes} plage(s) corrigée(s), ${linkedFranchises}/${orphanSeries.length} série(s) reliée(s) à leur franchise.`,
        payload: {
          totalBooks: report.totalBooks,
          upgradedIntegrals,
          cleanedIncludedVolumes,
          skippedLockedBooks,
          totalOrphanSeries: orphanSeries.length,
          linkedFranchises
        }
      });
    }

    return report;
  }

  /**
   * Calcule automatiquement les anomalies probables entre l'entrée CSV de test et l'état résolu (live ou snapshot).
   * Délègue au moteur partagé `import-report.util.ts` (DRY) avec `includeMissingCover: true`.
   */
  private computeBenchmarkWarnings(
    item: CollectionImportComparisonItem,
    effective: CollectionImportComparisonSnapshot | null
  ): BenchmarkWarningCode[] {
    return computeImportComparisonWarnings(item, effective, { includeMissingCover: true });
  }

  /**
   * Retourne l'historique des imports CSV/JSON/XLSX enrichis en direct avec l'état courant du Catalogue Central
   * (couvertures WebP arrivées en différé, déploiement de séries, éditions) + détection automatique d'anomalies.
   */
  listImportBenchmarks(limit = 15): { activeCatalogJobsCount: number; jobs: AdminBenchmarkJobView[] } {
    const safeLimit = Math.min(30, Math.max(1, limit));
    const jobRows = this.adminRepo.listCollectionImportJobs(safeLimit);
    const activeCatalogJobsCount = this.adminRepo.countActiveSeriesBackgroundJobs();

    const jobs: AdminBenchmarkJobView[] = jobRows.map((row) => {
      let parsedResult: CollectionImportResultPayload | null = null;
      let parsedPayload: { filename?: string; rows?: unknown[] } | null = null;
      try {
        if (row.result_json) parsedResult = JSON.parse(row.result_json) as CollectionImportResultPayload;
      } catch {
        parsedResult = null;
      }
      try {
        if (row.payload_json) parsedPayload = JSON.parse(row.payload_json) as { filename?: string; rows?: unknown[] };
      } catch {
        parsedPayload = null;
      }

      const rawItems: CollectionImportComparisonItem[] = Array.isArray(parsedResult?.items)
        ? parsedResult.items
        : [];

      let okCount = 0;
      let warningCount = 0;
      let unmatchedCount = 0;
      let missingCoverCount = 0;
      let totalDurationMs = 0;

      const enrichedItems: AdminBenchmarkLiveItem[] = rawItems.map((item) => {
        totalDurationMs += Number(item.durationMs ?? 0);
        let live: AdminBenchmarkLiveBookState | null = null;

        if (item.resolvedBookId) {
          const bookRow = this.catalogRepo.findBookById(item.resolvedBookId);
          if (bookRow) {
            const seriesRow = bookRow.series_id ? this.catalogRepo.findSeriesById(bookRow.series_id) : null;
            const editions = this.catalogRepo.listEditionsByBookId(bookRow.id);
            live = {
              title: bookRow.title,
              seriesId: bookRow.series_id,
              seriesName: seriesRow?.canonical_name ?? null,
              seriesTotalVolumes: seriesRow?.known_volumes_count ?? 0,
              seriesExpanded: seriesRow?.is_complete_expanded === 1,
              volumeNumber: bookRow.volume_number,
              isIntegral: bookRow.is_integral === 1,
              includedVolumes: parseJsonArray(bookRow.included_volumes_json),
              authors: parseJsonArray(bookRow.authors_json),
              publisher: bookRow.publisher,
              mainCategory: bookRow.main_category,
              coverUrl: bookRow.cover_key ? `/api/covers/${bookRow.cover_key}` : null,
              editionsCount: editions.length
            };
          }
        }

        const effective: CollectionImportComparisonSnapshot | null = live ?? item.snapshot;
        const warnings = this.computeBenchmarkWarnings(item, effective);
        const verdict: BenchmarkVerdict =
          item.status === 'unmatched' ? 'failed' : warnings.length > 0 ? 'warning' : 'ok';

        if (verdict === 'failed') unmatchedCount++;
        else if (verdict === 'warning') warningCount++;
        else okCount++;

        if (item.status === 'matched' && warnings.includes('missing_cover')) {
          missingCoverCount++;
        }

        return {
          ...item,
          live,
          warnings,
          verdict
        };
      });

      const totalRows =
        parsedResult?.totalRows ??
        row.progress_total ??
        (Array.isArray(parsedPayload?.rows) ? parsedPayload.rows.length : 0);
      const matchedCount = okCount + warningCount;
      const processedRows = enrichedItems.length > 0 ? enrichedItems.length : row.progress_done;
      const gtMeta = this.readGroundTruthMetaSync(row.id);

      return {
        id: row.id,
        filename: parsedResult?.filename || parsedPayload?.filename || 'import',
        status: row.status,
        progressDone: row.progress_done,
        progressTotal: row.progress_total || totalRows,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        summary: {
          totalRows,
          processedRows,
          matchedCount: enrichedItems.length > 0 ? matchedCount : (parsedResult?.importedCount ?? 0),
          okCount,
          warningCount,
          unmatchedCount: enrichedItems.length > 0 ? unmatchedCount : (parsedResult?.unmatchedCount ?? 0),
          missingCoverCount,
          resolvedByIsbnCount: parsedResult?.resolvedByIsbnCount ?? 0,
          resolvedBySearchCount: parsedResult?.resolvedBySearchCount ?? 0,
          avgDurationMs: enrichedItems.length > 0 ? Math.round(totalDurationMs / enrichedItems.length) : 0
        },
        items: enrichedItems,
        hasGroundTruth: gtMeta.hasGroundTruth,
        groundTruthFilename: gtMeta.groundTruthFilename,
        latestReportFilename: gtMeta.latestReportFilename
      };
    });

    return { activeCatalogJobsCount, jobs };
  }

  private assertSafeJobId(jobId: string): string {
    if (!SAFE_JOB_ID_RE.test(jobId)) {
      throw new AppError(400, 'INVALID_JOB_ID', 'Identifiant de lot invalide.');
    }
    return jobId;
  }

  private getGroundTruthPath(jobId: string): string {
    return path.join(this.reportsDir, `ground-truth-${this.assertSafeJobId(jobId)}.json`);
  }

  private getLatestReportPath(jobId: string): string {
    return path.join(this.reportsDir, `report-${this.assertSafeJobId(jobId)}.md`);
  }

  private getLatestSeriesReportPath(jobId: string): string {
    return path.join(this.reportsDir, `series-${this.assertSafeJobId(jobId)}.md`);
  }

  private getPendingGroundTruthPath(): string {
    return path.join(this.reportsDir, 'pending-ground-truth.json');
  }

  async savePendingGroundTruth(input: {
    filename: string;
    contentBase64: string;
  }): Promise<{ filename: string; rowCount: number; uploadedAt: string }> {
    const cleanBase64 =
      input.contentBase64.startsWith('data:') && input.contentBase64.includes(',')
        ? input.contentBase64.slice(input.contentBase64.indexOf(',') + 1)
        : input.contentBase64;
    const buf = Buffer.from(cleanBase64, 'base64');
    if (buf.byteLength === 0) {
      throw new AppError(400, 'GROUND_TRUTH_EMPTY', 'Le fichier de correction est vide.');
    }
    if (buf.byteLength > MAX_GROUND_TRUTH_BYTES) {
      throw new AppError(400, 'GROUND_TRUTH_TOO_LARGE', 'Fichier de correction trop volumineux (max 10 Mo).');
    }
    const rows = parseGroundTruthCsv(buf.toString('utf8'));
    if (rows.length === 0) {
      throw new AppError(
        400,
        'GROUND_TRUTH_INVALID',
        'Aucune ligne exploitable détectée dans le CSV de correction (colonnes attendues : Ligne, Titre_Attendu, Serie_Attendue...).'
      );
    }
    const stored: StoredGroundTruthFile = {
      filename: input.filename.trim() || 'correction.csv',
      uploadedAt: new Date().toISOString(),
      rows
    };
    await fs.mkdir(this.reportsDir, { recursive: true });
    await fs.writeFile(this.getPendingGroundTruthPath(), JSON.stringify(stored), 'utf8');
    return { filename: stored.filename, rowCount: rows.length, uploadedAt: stored.uploadedAt };
  }

  getPendingGroundTruthMeta(): { filename: string; rowCount: number; uploadedAt: string } | null {
    const p = this.getPendingGroundTruthPath();
    try {
      if (!fsSync.existsSync(p)) return null;
      const parsed = JSON.parse(fsSync.readFileSync(p, 'utf8')) as Partial<StoredGroundTruthFile>;
      if (!Array.isArray(parsed.rows) || parsed.rows.length === 0) return null;
      return {
        filename: typeof parsed.filename === 'string' ? parsed.filename : 'correction.csv',
        rowCount: parsed.rows.length,
        uploadedAt: typeof parsed.uploadedAt === 'string' ? parsed.uploadedAt : new Date().toISOString()
      };
    } catch {
      return null;
    }
  }

  async clearPendingGroundTruth(): Promise<void> {
    await fs.rm(this.getPendingGroundTruthPath(), { force: true }).catch(() => undefined);
  }

  /**
   * Si un CSV de correction a été préchargé sur le serveur avant/pendant l'import,
   * exécute automatiquement la notation complète dès la fin du job (même si le navigateur est fermé).
   */
  async autoGradeWithPendingGroundTruth(jobId: string): Promise<boolean> {
    const pendingPath = this.getPendingGroundTruthPath();
    if (!fsSync.existsSync(pendingPath)) return false;
    try {
      const raw = await fs.readFile(pendingPath, 'utf8');
      const storedGt = JSON.parse(raw) as StoredGroundTruthFile;
      if (!storedGt || !Array.isArray(storedGt.rows) || storedGt.rows.length === 0) {
        return false;
      }
      const { report, markdown, seriesMarkdown } = this.computeLiveGradedReport(jobId, storedGt);
      await fs.mkdir(this.reportsDir, { recursive: true });
      await fs.writeFile(this.getGroundTruthPath(jobId), JSON.stringify(storedGt), 'utf8');
      await this.persistReportAndLog(jobId, report, markdown, seriesMarkdown);
      await fs.rm(pendingPath, { force: true }).catch(() => undefined);
      return true;
    } catch (err) {
      console.warn(`[benchmark_report] Auto-notation différée impossible pour ${jobId}:`, err);
      return false;
    }
  }

  private readGroundTruthMetaSync(jobId: string): {
    hasGroundTruth: boolean;
    groundTruthFilename: string | null;
    latestReportFilename: string | null;
  } {
    if (!SAFE_JOB_ID_RE.test(jobId)) {
      return { hasGroundTruth: false, groundTruthFilename: null, latestReportFilename: null };
    }
    const gtPath = path.join(this.reportsDir, `ground-truth-${jobId}.json`);
    const repFilename = `report-${jobId}.md`;
    const repPath = path.join(this.reportsDir, repFilename);
    let groundTruthFilename: string | null = null;
    let hasGroundTruth = false;
    try {
      if (fsSync.existsSync(gtPath)) {
        const parsed = JSON.parse(fsSync.readFileSync(gtPath, 'utf8')) as Partial<StoredGroundTruthFile>;
        if (Array.isArray(parsed.rows) && parsed.rows.length > 0) {
          hasGroundTruth = true;
          groundTruthFilename = typeof parsed.filename === 'string' ? parsed.filename : null;
        }
      }
    } catch {
      hasGroundTruth = false;
    }
    const latestReportFilename = fsSync.existsSync(repPath) ? repFilename : null;
    return { hasGroundTruth, groundTruthFilename, latestReportFilename };
  }

  private buildActualStateForItem(
    item: CollectionImportComparisonItem,
    userId: string | null,
    libraryId: string | null
  ): BenchmarkGradedActualState {
    if (item.status === 'unmatched' || !item.resolvedBookId) {
      return {
        resolved: false,
        bookId: null,
        primaryIsbn13: null,
        knownIsbns: [],
        title: null,
        seriesId: null,
        seriesName: null,
        seriesTotalVolumes: 0,
        seriesExpanded: false,
        volumeNumber: null,
        authors: [],
        publisher: null,
        allPublishers: [],
        collectionName: null,
        mainCategory: null,
        catalogIsIntegral: false,
        effectiveIsIntegral: false,
        effectiveIncludedVolumes: [],
        coverUrl: null,
        ownershipStatus: null,
        readingStatus: null,
        rating: null,
        notes: null,
        resolutionChannel: item.resolutionChannel,
        unmatchedReason: item.unmatchedReason,
        durationMs: item.durationMs
      };
    }

    const bookRow = this.catalogRepo.findBookById(item.resolvedBookId);
    const seriesRow = bookRow?.series_id ? this.catalogRepo.findSeriesById(bookRow.series_id) : null;
    const editions = bookRow ? this.catalogRepo.listEditionsByBookId(bookRow.id) : [];
    const libRow = bookRow && libraryId && this.libraryRepo ? this.libraryRepo.findLibraryBook(libraryId, bookRow.id) : null;
    const readRow = bookRow && userId && this.readingRepo ? this.readingRepo.findByUserAndBook(userId, bookRow.id) : null;

    let overrides: LibraryBookOverrides = {};
    if (libRow?.overrides_json) {
      try {
        const parsed = JSON.parse(libRow.overrides_json);
        if (parsed && typeof parsed === 'object') overrides = parsed as LibraryBookOverrides;
      } catch {
        overrides = {};
      }
    }

    const catalogAuthors = bookRow
      ? Array.from(
          new Set([
            ...parseJsonArray(bookRow.authors_json),
            ...parseJsonArray(bookRow.scriptwriters_json),
            ...parseJsonArray(bookRow.illustrators_json),
            ...parseJsonArray(bookRow.colorists_json)
          ])
        )
      : item.snapshot?.authors ?? [];

    const catalogIsIntegral = bookRow ? bookRow.is_integral === 1 : Boolean(item.snapshot?.isIntegral);
    const effectiveIsIntegral =
      typeof overrides.isIntegral === 'boolean' ? overrides.isIntegral : catalogIsIntegral;

    const catalogIncluded = bookRow
      ? parseJsonArray(bookRow.included_volumes_json)
      : item.snapshot?.includedVolumes ?? [];
    const effectiveIncludedVolumes =
      Array.isArray(overrides.includedVolumes) && overrides.includedVolumes.length > 0
        ? overrides.includedVolumes
        : catalogIncluded;

    const knownIsbns = Array.from(
      new Set([
        ...(item.resolvedIsbn13 ? [item.resolvedIsbn13] : []),
        ...editions.map((e) => e.isbn13)
      ])
    );
    const allPublishers = Array.from(
      new Set(
        [
          bookRow?.publisher ?? item.snapshot?.publisher ?? null,
          ...editions.map((e) => e.publisher)
        ].filter((p): p is string => Boolean(p && p.trim()))
      )
    );

    const coverKey = overrides.coverKey !== undefined ? overrides.coverKey : bookRow?.cover_key ?? null;
    const coverUrl = coverKey ? `/api/covers/${coverKey}` : item.snapshot?.coverUrl ?? null;

    return {
      resolved: true,
      bookId: bookRow?.id ?? item.resolvedBookId,
      primaryIsbn13: editions[0]?.isbn13 ?? item.resolvedIsbn13,
      knownIsbns,
      title: bookRow?.title ?? item.snapshot?.title ?? null,
      seriesId: bookRow?.series_id ?? item.snapshot?.seriesId ?? null,
      seriesName: seriesRow?.canonical_name ?? item.snapshot?.seriesName ?? null,
      seriesTotalVolumes: seriesRow?.known_volumes_count ?? 0,
      seriesExpanded: seriesRow?.is_complete_expanded === 1,
      volumeNumber: bookRow ? bookRow.volume_number : (item.snapshot?.volumeNumber ?? null),
      authors: catalogAuthors,
      publisher: bookRow?.publisher ?? item.snapshot?.publisher ?? null,
      allPublishers,
      collectionName: bookRow?.collection_name ?? null,
      mainCategory: bookRow?.main_category ?? item.snapshot?.mainCategory ?? null,
      catalogIsIntegral,
      effectiveIsIntegral,
      effectiveIncludedVolumes,
      coverUrl,
      ownershipStatus: libRow ? libRow.status : null,
      readingStatus: readRow ? readRow.status : 'none',
      rating: readRow ? readRow.rating : 0,
      notes: readRow ? readRow.notes : '',
      resolutionChannel: item.resolutionChannel,
      unmatchedReason: item.unmatchedReason,
      durationMs: item.durationMs
    };
  }

  private collectLiveSeriesAudit(
    gradedItems: Array<{ dataLineNumber: number; actual: BenchmarkGradedActualState }>
  ) {
    const rowsBySeriesId = new Map<string, number[]>();
    for (const it of gradedItems) {
      if (!it.actual.seriesId) continue;
      const list = rowsBySeriesId.get(it.actual.seriesId) ?? [];
      list.push(it.dataLineNumber);
      rowsBySeriesId.set(it.actual.seriesId, list);
    }

    // Inclut aussi les séries sœurs partageant la même franchise afin de repérer immédiatement une fragmentation
    const allSeriesIds = new Set<string>(rowsBySeriesId.keys());
    const franchiseCache = new Map<string, string>();
    for (const sId of Array.from(allSeriesIds)) {
      const sRow = this.catalogRepo.findSeriesById(sId);
      if (!sRow?.franchise_id) continue;
      const fRow = this.catalogRepo.findFranchiseById(sRow.franchise_id);
      if (fRow) franchiseCache.set(fRow.id, fRow.canonical_name);
      for (const sibling of this.catalogRepo.findSeriesByFranchiseId(sRow.franchise_id)) {
        allSeriesIds.add(sibling.id);
      }
    }

    const rawInputs: RawSeriesAuditInput[] = [];
    for (const sId of allSeriesIds) {
      const sRow = this.catalogRepo.findSeriesById(sId);
      if (!sRow) continue;
      let franchiseName: string | null = null;
      if (sRow.franchise_id) {
        franchiseName =
          franchiseCache.get(sRow.franchise_id) ??
          this.catalogRepo.findFranchiseById(sRow.franchise_id)?.canonical_name ??
          null;
      }

      const books = this.catalogRepo.listBooksBySeriesId(sId);
      rawInputs.push({
        seriesId: sRow.id,
        canonicalName: sRow.canonical_name,
        editionSignature: sRow.edition_signature || null,
        franchiseName,
        wikidataQid: sRow.wikidata_qid,
        isCompleteExpanded: sRow.is_complete_expanded === 1,
        sourceRowNumbers: rowsBySeriesId.get(sId) ?? [],
        volumes: books.map((b) => {
          const editions = this.catalogRepo.listEditionsByBookId(b.id);
          return {
            bookId: b.id,
            title: b.title,
            volumeNumber: b.volume_number,
            volumeLabel: b.volume_label,
            sortOrder: b.sort_order,
            isHorsSerie: b.is_hors_serie === 1,
            isIntegral: b.is_integral === 1,
            includedVolumes: parseJsonArray(b.included_volumes_json),
            primaryIsbn13: editions[0]?.isbn13 ?? null,
            publisher: b.publisher,
            mainCategory: b.main_category,
            hasCover: Boolean(b.cover_key),
            authors: parseJsonArray(b.authors_json)
          };
        })
      });
    }

    return buildSeriesAuditEntries(rawInputs);
  }

  private computeLiveGradedReport(
    jobId: string,
    storedGt: StoredGroundTruthFile
  ): { report: AdminBenchmarkGradedReport; markdown: string; seriesMarkdown: string } {
    const jobRow = this.adminRepo.findCollectionImportJobById(jobId);
    if (!jobRow) {
      throw new AppError(404, 'BENCHMARK_JOB_NOT_FOUND', 'Lot d’import introuvable.');
    }

    let parsedResult: CollectionImportResultPayload | null = null;
    let parsedPayload: { filename?: string; userId?: string; libraryId?: string } | null = null;
    try {
      if (jobRow.result_json) parsedResult = JSON.parse(jobRow.result_json) as CollectionImportResultPayload;
    } catch {
      parsedResult = null;
    }
    try {
      if (jobRow.payload_json) {
        parsedPayload = JSON.parse(jobRow.payload_json) as { filename?: string; userId?: string; libraryId?: string };
      }
    } catch {
      parsedPayload = null;
    }

    const rawItems: CollectionImportComparisonItem[] = Array.isArray(parsedResult?.items)
      ? parsedResult.items
      : [];
    if (rawItems.length === 0) {
      throw new AppError(
        400,
        'BENCHMARK_NO_ITEMS',
        'Ce lot d’import ne contient pas encore de lignes traitées à comparer.'
      );
    }

    const inputFilename = parsedResult?.filename || parsedPayload?.filename || 'import.csv';
    const userId = jobRow.user_id ?? parsedPayload?.userId ?? null;
    const libraryId = jobRow.library_id ?? parsedPayload?.libraryId ?? null;
    const activeCatalogJobsCount = this.adminRepo.countActiveSeriesBackgroundJobs();

    const { alignmentMode, pairs, unalignedCount } = alignGroundTruthToItems(
      inputFilename,
      rawItems,
      storedGt.rows
    );
    if (pairs.length === 0) {
      throw new AppError(
        400,
        'BENCHMARK_ALIGNMENT_EMPTY',
        'Aucune ligne du CSV de correction n’a pu être alignée avec ce lot d’import.'
      );
    }

    const gradedItems = pairs.map(({ item, dataLineNumber, expected }) =>
      evaluateBenchmarkItemAgainstGroundTruth({
        item,
        dataLineNumber,
        expected,
        actual: this.buildActualStateForItem(item, userId, libraryId)
      })
    );

    const seriesAudit = this.collectLiveSeriesAudit(gradedItems);

    const report = buildBenchmarkGradedReport({
      jobId,
      inputFilename,
      groundTruthFilename: storedGt.filename,
      alignmentMode,
      activeCatalogJobsCount,
      unalignedRows: unalignedCount,
      items: gradedItems,
      seriesAudit
    });
    const markdown = generateBenchmarkMarkdownReport(report);
    const seriesMarkdown = generateBenchmarkSeriesStandaloneMarkdown(report);
    return { report, markdown, seriesMarkdown };
  }

  private async persistReportAndLog(
    jobId: string,
    report: AdminBenchmarkGradedReport,
    markdown: string,
    seriesMarkdown: string
  ): Promise<{
    reportFilename: string;
    archiveFilename: string;
    seriesReportFilename: string;
    seriesArchiveFilename: string;
  }> {
    await fs.mkdir(this.reportsDir, { recursive: true });
    const safeId = this.assertSafeJobId(jobId);
    const stamp = report.generatedAt.replace(/[:.]/g, '-').slice(0, 19);
    const reportFilename = `report-${safeId}.md`;
    const archiveFilename = `report-${safeId}-${stamp}.md`;
    const seriesReportFilename = `series-${safeId}.md`;
    const seriesArchiveFilename = `series-${safeId}-${stamp}.md`;

    await fs.writeFile(path.join(this.reportsDir, reportFilename), markdown, 'utf8');
    await fs.writeFile(path.join(this.reportsDir, archiveFilename), markdown, 'utf8');
    await fs.writeFile(path.join(this.reportsDir, seriesReportFilename), seriesMarkdown, 'utf8');
    await fs.writeFile(path.join(this.reportsDir, seriesArchiveFilename), seriesMarkdown, 'utf8');

    const { totals } = report;
    const totalSeries = report.seriesAudit.length;
    const flaggedSeries = report.seriesAudit.filter((s) => s.flags.length > 0).length;
    const totalSeriesVolumes = report.seriesAudit.reduce((sum, s) => sum + s.totalCount, 0);
    const totalSeriesCovers = report.seriesAudit.reduce((sum, s) => sum + s.coversCount, 0);

    const summaryLine =
      `Benchmark ${report.inputFilename} vs ${report.groundTruthFilename} : ` +
      `${totals.resolvedRows}/${totals.evaluatedRows} trouvés (${totals.resolvedRatePct}%), ` +
      `${totals.perfectRows} parfaits (${totals.perfectRatePct}%), ` +
      `précision champs ${totals.fieldAccuracyPct}%, ` +
      `séries ${totalSeries} (${flaggedSeries} avec signaux, ${totalSeriesCovers}/${totalSeriesVolumes} couv.) → ${archiveFilename}`;

    this.logRepo.append({
      traceId: jobId,
      channel: 'admin',
      stage: 'benchmark_report',
      step: 'grade_ground_truth',
      status: totals.failedRows === 0 && totals.partialRows === 0 ? 'ok' : 'warn',
      durationMs: totals.avgDurationMs,
      summary: summaryLine,
      payload: {
        reportFilename,
        archiveFilename,
        seriesReportFilename,
        seriesArchiveFilename,
        alignmentMode: report.alignmentMode,
        totals,
        fieldStats: report.fieldStats,
        byCategory: report.byCategory,
        byProfile: report.byProfile,
        seriesAuditSummary: {
          totalSeries,
          flaggedSeries,
          totalVolumes: totalSeriesVolumes,
          totalCovers: totalSeriesCovers
        }
      }
    });

    console.info(`[benchmark_report] ${summaryLine}`);
    return { reportFilename, archiveFilename, seriesReportFilename, seriesArchiveFilename };
  }

  /**
   * Charge un CSV de correction (`reponses_complet_1080.csv` ou unitaire), l'associe au lot d'import,
   * exécute la comparaison automatique champ par champ et génère les rapports Markdown en log.
   */
  async gradeImportBenchmark(
    jobId: string,
    input: { filename: string; contentBase64: string }
  ): Promise<{
    report: AdminBenchmarkGradedReport;
    markdown: string;
    seriesMarkdown: string;
    reportFilename: string;
    archiveFilename: string;
    seriesReportFilename: string;
    seriesArchiveFilename: string;
  }> {
    this.assertSafeJobId(jobId);
    const cleanBase64 =
      input.contentBase64.startsWith('data:') && input.contentBase64.includes(',')
        ? input.contentBase64.slice(input.contentBase64.indexOf(',') + 1)
        : input.contentBase64;
    const buf = Buffer.from(cleanBase64, 'base64');
    if (buf.byteLength === 0) {
      throw new AppError(400, 'GROUND_TRUTH_EMPTY', 'Le fichier de correction est vide.');
    }
    if (buf.byteLength > MAX_GROUND_TRUTH_BYTES) {
      throw new AppError(400, 'GROUND_TRUTH_TOO_LARGE', 'Fichier de correction trop volumineux (max 10 Mo).');
    }

    const rows = parseGroundTruthCsv(buf.toString('utf8'));
    if (rows.length === 0) {
      throw new AppError(
        400,
        'GROUND_TRUTH_INVALID',
        'Aucune ligne exploitable détectée dans le CSV de correction (colonnes attendues : Ligne, Titre_Attendu, Serie_Attendue...).'
      );
    }

    const storedGt: StoredGroundTruthFile = {
      filename: input.filename.trim() || 'correction.csv',
      uploadedAt: new Date().toISOString(),
      rows
    };

    const { report, markdown, seriesMarkdown } = this.computeLiveGradedReport(jobId, storedGt);
    await fs.mkdir(this.reportsDir, { recursive: true });
    await fs.writeFile(this.getGroundTruthPath(jobId), JSON.stringify(storedGt), 'utf8');
    const files = await this.persistReportAndLog(jobId, report, markdown, seriesMarkdown);

    return { report, markdown, seriesMarkdown, ...files };
  }

  /**
   * Relance la notation automatique LIVE à partir du CSV de correction déjà rattaché à ce lot
   * (utile une fois que les déploiements de séries et couvertures différées sont terminés).
   */
  async regradeImportBenchmark(jobId: string): Promise<{
    report: AdminBenchmarkGradedReport;
    markdown: string;
    seriesMarkdown: string;
    reportFilename: string;
    archiveFilename: string;
    seriesReportFilename: string;
    seriesArchiveFilename: string;
  }> {
    const gtPath = this.getGroundTruthPath(jobId);
    let storedGt: StoredGroundTruthFile;
    try {
      storedGt = JSON.parse(await fs.readFile(gtPath, 'utf8')) as StoredGroundTruthFile;
    } catch {
      throw new AppError(
        404,
        'GROUND_TRUTH_NOT_FOUND',
        'Aucun fichier CSV de correction n’est associé à ce lot.'
      );
    }

    const { report, markdown, seriesMarkdown } = this.computeLiveGradedReport(jobId, storedGt);
    const files = await this.persistReportAndLog(jobId, report, markdown, seriesMarkdown);
    return { report, markdown, seriesMarkdown, ...files };
  }

  /**
   * Lecture seule de la notation live si un CSV de correction est déjà rattaché (sans dupliquer de log).
   */
  async getImportBenchmarkGrade(jobId: string): Promise<{
    hasGroundTruth: boolean;
    report?: AdminBenchmarkGradedReport;
    markdown?: string;
    seriesMarkdown?: string;
    reportFilename?: string;
    seriesReportFilename?: string;
  }> {
    const gtPath = this.getGroundTruthPath(jobId);
    let storedGt: StoredGroundTruthFile;
    try {
      storedGt = JSON.parse(await fs.readFile(gtPath, 'utf8')) as StoredGroundTruthFile;
    } catch {
      return { hasGroundTruth: false };
    }
    const { report, markdown, seriesMarkdown } = this.computeLiveGradedReport(jobId, storedGt);
    const safeId = this.assertSafeJobId(jobId);
    return {
      hasGroundTruth: true,
      report,
      markdown,
      seriesMarkdown,
      reportFilename: `report-${safeId}.md`,
      seriesReportFilename: `series-${safeId}.md`
    };
  }

  /**
   * Lit le dernier rapport Markdown généré sur disque (ou le régénère à la volée si le corrigé existe).
   */
  async getBenchmarkMarkdownReport(jobId: string): Promise<{ filename: string; markdown: string } | null> {
    const safeId = this.assertSafeJobId(jobId);
    const repPath = this.getLatestReportPath(safeId);
    try {
      const markdown = await fs.readFile(repPath, 'utf8');
      return { filename: `rapport-benchmark-${safeId}.md`, markdown };
    } catch {
      const live = await this.getImportBenchmarkGrade(safeId);
      if (live.hasGroundTruth && live.markdown) {
        return { filename: `rapport-benchmark-${safeId}.md`, markdown: live.markdown };
      }
      return null;
    }
  }

  /**
   * Lit le rapport Markdown dédié aux extensions de séries (`series-<jobId>.md`).
   */
  async getBenchmarkSeriesMarkdownReport(jobId: string): Promise<{ filename: string; markdown: string } | null> {
    const safeId = this.assertSafeJobId(jobId);
    const repPath = this.getLatestSeriesReportPath(safeId);
    try {
      const markdown = await fs.readFile(repPath, 'utf8');
      return { filename: `rapport-series-${safeId}.md`, markdown };
    } catch {
      const live = await this.getImportBenchmarkGrade(safeId);
      if (live.hasGroundTruth && live.seriesMarkdown) {
        return { filename: `rapport-series-${safeId}.md`, markdown: live.seriesMarkdown };
      }
      return null;
    }
  }

  /**
   * Réinitialise proprement toute la base livres/séries/couvertures entre deux vagues de tests CSV
   * en préservant intégralement les comptes utilisateurs, sessions, foyers et préférences.
   */
  async resetBookCatalogForTests(): Promise<{
    deletedBooks: number;
    deletedSeries: number;
    deletedCoverFiles: number;
    resetAt: string;
  }> {
    const resetAt = new Date().toISOString();
    // Signale immédiatement aux jobs en cours de s'arrêter avant de vider la base
    this.onCatalogReset?.();
    const { deletedBooks, deletedSeries } = this.db.transaction(() =>
      this.adminRepo.clearBookCatalogKeepingAccounts(resetAt)
    );
    const deletedCoverFiles = await this.coverService.deleteAllStoredCoverFiles();
    // Nettoie les fichiers temporaires ground-truth-*.json liés aux anciens jobs tout en préservant les archives report-*.md
    try {
      const entries = await fs.readdir(this.reportsDir);
      for (const name of entries) {
        if (name.startsWith('ground-truth-') && name.endsWith('.json')) {
          await fs.unlink(path.join(this.reportsDir, path.basename(name))).catch(() => undefined);
        }
      }
    } catch {
      // dossier inexistant
    }
    return {
      deletedBooks,
      deletedSeries,
      deletedCoverFiles,
      resetAt
    };
  }
}
