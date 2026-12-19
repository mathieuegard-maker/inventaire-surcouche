// src/server/services/library.service.ts
// Service métier Foyer : vues fusionnées (Couche 3 > Couche 2 > Couche 1), actions par lot (avec choix livres prêtés) et genres en lot.

import crypto from 'node:crypto';
import { buildEditionLineage } from '../../shared/bibliographic/edition-lineage.util';
import { annotateIntegralCoverage, parseIncludedVolumeNumbers } from '../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import {
  classifyBookMetadata,
  sanitizeSecondaryGenres
} from '../../shared/bibliographic/category-classifier';
import {
  extractFranchiseBaseName,
  isGenericVolumeTitle,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../shared/bibliographic/text-normalize.util';
import type {
  ActiveLoanView,
  BookMainCategory,
  BookView,
  CoverCandidateEditionMeta,
  CoverCandidateItem,
  LibraryBookOverrides,
  OwnershipStatus,
  SeriesView,
  ShelfItem,
  ShelfLevelLabels,
  UserReadingStateView
} from '../../shared/types/domain.types';
import type { BibliographicConnectors } from '../connectors/types';
import type { DatabaseAdapter } from '../db/database.adapter';
import type { BookRow, CatalogRepository } from '../repositories/catalog.repo';
import type { LibraryBookRow, LibraryRepository } from '../repositories/library.repo';
import type { ShelfRepository } from '../repositories/shelf.repo';
import type { LoanRepository } from '../repositories/loan.repo';
import type { ReadingRepository } from '../repositories/reading.repo';
import type { SocialRepository } from '../repositories/social.repo';
import type { JobRepository } from '../repositories/job.repo';
import type { IngestionService } from './acquisition/ingestion.service';
import type { ComparisonTableService } from './acquisition/comparison-table.service';
import type { SeriesGraphService } from './acquisition/series-graph.service';
import type { CoverService } from './cover.service';
import type { CollectiveService } from './collective.service';
import { buildActivityItems, type HouseholdActivityService } from './household-activity.service';
import { mapLoanRowToView, type LoanContactSuggestion, type LoanService } from './loan.service';
import { AppError } from '../middleware/error.middleware';
import { parseJsonStringArray, parseOverrides } from '../utils/server-helpers.util';
import { parseShelfLevelLabelsJson } from '../../shared/bibliographic/shelf-tree.util';

export interface BookSeriesContext {
  seriesId: string;
  seriesName: string;
  totalVolumes: number;
  ownedCount: number;
  prevBookId: string | null;
  nextBookId: string | null;
}

export interface BookDetailPayload {
  book: BookView;
  seriesContext: BookSeriesContext | null;
}

export type { CoverCandidateItem };

export interface SyncPullPayload {
  serverTime: string;
  isFullSync: boolean;
  books: BookView[];
  totalActiveBooksCount: number;
  series: SeriesView[];
  deletedBookIds: string[];
  loans: ActiveLoanView[];
  contacts: LoanContactSuggestion[];
  unreadAlertsCount: number;
  shelves: ShelfItem[];
  shelfLevelLabels: ShelfLevelLabels;
}

export interface BatchStatusResult {
  updatedIds: string[];
  deletedIds: string[];
  keptLentIds: string[];
  returnedAndDeletedIds: string[];
}

export class LibraryService {
  private readonly db: DatabaseAdapter;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly loanRepo: LoanRepository;
  private readonly readingRepo: ReadingRepository;
  private readonly socialRepo?: SocialRepository;
  private readonly shelfRepo?: ShelfRepository;
  private readonly jobRepo: JobRepository;
  private readonly ingestionService: IngestionService;
  private readonly comparisonService: ComparisonTableService;
  private readonly seriesGraphService: SeriesGraphService;
  private readonly coverService: CoverService;
  private readonly loanService: LoanService;
  private readonly collectiveService?: CollectiveService;
  private readonly activityService?: HouseholdActivityService;
  private readonly connectors?: BibliographicConnectors;
  private readonly onJobEnqueued?: () => void;

  constructor(deps: {
    db: DatabaseAdapter;
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    loanRepo: LoanRepository;
    readingRepo: ReadingRepository;
    socialRepo?: SocialRepository;
    shelfRepo?: ShelfRepository;
    jobRepo: JobRepository;
    ingestionService: IngestionService;
    comparisonService: ComparisonTableService;
    seriesGraphService: SeriesGraphService;
    coverService: CoverService;
    loanService: LoanService;
    collectiveService?: CollectiveService;
    activityService?: HouseholdActivityService;
    connectors?: BibliographicConnectors;
    onJobEnqueued?: () => void;
  }) {
    this.db = deps.db;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.loanRepo = deps.loanRepo;
    this.readingRepo = deps.readingRepo;
    this.socialRepo = deps.socialRepo;
    this.shelfRepo = deps.shelfRepo;
    this.jobRepo = deps.jobRepo;
    this.ingestionService = deps.ingestionService;
    this.comparisonService = deps.comparisonService;
    this.seriesGraphService = deps.seriesGraphService;
    this.coverService = deps.coverService;
    this.loanService = deps.loanService;
    this.collectiveService = deps.collectiveService;
    this.activityService = deps.activityService;
    this.connectors = deps.connectors;
    this.onJobEnqueued = deps.onJobEnqueued;
  }

  /**
   * Construit le payload complet ou incrémental (delta `since`) pour un foyer + utilisateur.
   * Ne retourne JAMAIS `wishlist_reservations` aux membres du foyer (anti-spoiler).
   */
  buildSyncPullPayload(libraryId: string, userId: string, since?: string): SyncPullPayload {
    const serverTime = new Date().toISOString();

    // 1. Récupération des lignes library_books du foyer
    const allActiveLibRows = this.libraryRepo.listLibraryBooks(libraryId);
    const resetRun = this.jobRepo.getCronRun('catalog_reset');
    const resetAfterClientSync = Boolean(since && resetRun?.last_run_at && since < resetRun.last_run_at);
    // Force un snapshot complet (qui purge IndexedDB côté client) si première sync, foyer vide ou reset catalogue serveur
    const isFullSync = !since || allActiveLibRows.length === 0 || resetAfterClientSync;
    const deltaLibRows = !isFullSync && since ? this.libraryRepo.listLibraryBooks(libraryId, since) : allActiveLibRows;

    const libRowByBookId = new Map<string, LibraryBookRow>();
    for (const r of allActiveLibRows) {
      libRowByBookId.set(r.book_id, r);
    }

    const deletedBookIds: string[] = [];
    if (!isFullSync && since) {
      for (const r of deltaLibRows) {
        if (r.deleted_at || r.status === 'none') {
          deletedBookIds.push(r.book_id);
        } else {
          libRowByBookId.set(r.book_id, r);
        }
      }
    }

    // 2. Récupération des prêts actifs et états de lecture individuels (user_id)
    const activeLoans = this.loanRepo.listActiveLoans(libraryId);
    const loanByBookId = new Map<string, ActiveLoanView>();
    for (const l of activeLoans) {
      loanByBookId.set(l.book_id, mapLoanRowToView(l));
    }

    const readingRows = this.readingRepo.listByUser(userId);
    const readingByBookId = new Map<string, UserReadingStateView>();
    for (const r of readingRows) {
      readingByBookId.set(r.book_id, {
        status: r.status,
        rating: r.rating,
        notes: r.notes,
        updatedAt: r.updated_at
      });
    }

    // 3. Résolution des prénoms pour `wished_by_user_id`
    const wisherIds = Array.from(libRowByBookId.values())
      .map((r) => r.wished_by_user_id)
      .filter((id): id is string => Boolean(id));
    const usernameMap = this.libraryRepo.mapUsernamesByIds(wisherIds);

    // 4. Assemblage des BookViews actifs du foyer + calcul de la couverture intégrales bidirectionnelle
    // Préchargement SQL par lots (zéro N+1 sur les foyers volumineux de 2 500+ livres)
    const activeBookIds = Array.from(libRowByBookId.keys());
    const activeBookMap = this.catalogRepo.mapAccessibleBooksByIds(activeBookIds, libraryId);
    const activeBookRows: BookRow[] = [];
    const referencedSeriesIds = new Set<string>();

    for (const bookId of activeBookIds) {
      const bookRow = activeBookMap.get(bookId);
      if (!bookRow) continue;
      activeBookRows.push(bookRow);
      const libRow = libRowByBookId.get(bookRow.id);
      const ov = parseOverrides(libRow?.overrides_json);
      const effectiveSid = ov.oneShotForced ? null : (ov.seriesId !== undefined ? ov.seriesId : bookRow.series_id);
      if (effectiveSid) referencedSeriesIds.add(effectiveSid);
    }

    const overrideLibRows = this.libraryRepo.listLibraryBooksWithOverrides(libraryId);
    const overrideLibRowByBookId = new Map<string, LibraryBookRow>();
    const overrideLibRowsBySeries = new Map<string, LibraryBookRow[]>();
    const extraOverrideBookIds: string[] = [];
    for (const lr of overrideLibRows) {
      overrideLibRowByBookId.set(lr.book_id, lr);
      const ov = parseOverrides(lr.overrides_json);
      if (!ov.oneShotForced && ov.seriesId) {
        const arr = overrideLibRowsBySeries.get(ov.seriesId) ?? [];
        arr.push(lr);
        overrideLibRowsBySeries.set(ov.seriesId, arr);
        if (!activeBookMap.has(lr.book_id)) {
          extraOverrideBookIds.push(lr.book_id);
        }
      }
    }

    const seriesIdList = Array.from(referencedSeriesIds);
    const seriesById = this.catalogRepo.mapSeriesByIds(seriesIdList);
    const booksBySeriesId = this.catalogRepo.mapBooksBySeriesIds(seriesIdList, libraryId);
    const extraOverrideBookMap = this.catalogRepo.mapAccessibleBooksByIds(extraOverrideBookIds, libraryId);

    const allBookIdsForEditions = new Set<string>(activeBookIds);
    for (const rows of booksBySeriesId.values()) {
      for (const b of rows) allBookIdsForEditions.add(b.id);
    }
    for (const id of extraOverrideBookMap.keys()) {
      allBookIdsForEditions.add(id);
    }
    const editionsByBookId = this.catalogRepo.mapEditionsByBookIds(Array.from(allBookIdsForEditions));

    const seriesIds = new Set<string>();
    const coherentBySeriesCache = new Map<string, Map<string, string>>();
    const getCoherentCoverKey = (seriesId: string | null, bookId: string): string | null => {
      if (!seriesId) return null;
      let map = coherentBySeriesCache.get(seriesId);
      if (!map) {
        // Note : computeSeriesCoherentCoverMap ne considère que les livres Catalogue Central (private_library_id IS NULL)
        const publicSeriesBooks = (booksBySeriesId.get(seriesId) ?? []).filter((b) => b.private_library_id === null);
        map = this.ingestionService.computeSeriesCoherentCoverMap(seriesId, libraryId, {
          books: publicSeriesBooks,
          editionsByBookId,
          libRowByBookId
        });
        coherentBySeriesCache.set(seriesId, map);
      }
      return map.get(bookId) ?? null;
    };

    const rawActiveViews: BookView[] = activeBookRows.map((bookRow) => {
      const libRow = libRowByBookId.get(bookRow.id) ?? null;
      const ov = parseOverrides(libRow?.overrides_json);
      const effectiveSid = ov.oneShotForced ? null : (ov.seriesId !== undefined ? ov.seriesId : bookRow.series_id);
      const merged = this.ingestionService.buildMergedBookView(bookRow, libRow, {
        coherentCoverKey: getCoherentCoverKey(effectiveSid, bookRow.id),
        seriesById,
        editionsByBookId
      });
      merged.activeLoan = loanByBookId.get(bookRow.id) ?? null;
      merged.readingState = readingByBookId.get(bookRow.id) ?? null;
      merged.wishedByName = libRow?.wished_by_user_id ? (usernameMap.get(libRow.wished_by_user_id) ?? null) : null;
      if (merged.seriesId) seriesIds.add(merged.seriesId);
      return merged;
    });

    const annotatedActiveViews = annotateIntegralCoverage(rawActiveViews, rawActiveViews);

    const activeViewsBySeriesId = new Map<string, BookView[]>();
    for (const v of annotatedActiveViews) {
      if (!v.seriesId) continue;
      const arr = activeViewsBySeriesId.get(v.seriesId);
      if (arr) arr.push(v);
      else activeViewsBySeriesId.set(v.seriesId, [v]);
    }

    // 5. Construction des SeriesView pour les séries présentes dans le foyer
    // Règle stricte : les intégrales sont exclues du total de tomes unitaires et comptent par les tomes unitaires qu'elles couvrent (ex. Int. 1-3 -> 3 / 6).
    const seriesViews: SeriesView[] = [];
    for (const sId of seriesIds) {
      const sRow = seriesById.get(sId) ?? this.catalogRepo.findSeriesById(sId);
      if (!sRow) continue;

      const catalogSeriesBooks = [...(booksBySeriesId.get(sId) ?? [])];
      const seenBookIds = new Set(catalogSeriesBooks.map((b) => b.id));
      for (const libBook of activeViewsBySeriesId.get(sId) ?? []) {
        if (!seenBookIds.has(libBook.id)) {
          const extraRow = activeBookMap.get(libBook.id) ?? this.catalogRepo.findBookById(libBook.id);
          if (extraRow) {
            catalogSeriesBooks.push(extraRow);
            seenBookIds.add(extraRow.id);
          }
        }
      }
      // Inclut aussi les tomes non possédés rattachés en Couche 3 (ex. fusion de séries sans perte)
      for (const lr of overrideLibRowsBySeries.get(sId) ?? []) {
        if (seenBookIds.has(lr.book_id)) continue;
        const extraRow =
          activeBookMap.get(lr.book_id) ??
          extraOverrideBookMap.get(lr.book_id) ??
          this.catalogRepo.findAccessibleBookById(lr.book_id, libraryId);
        if (extraRow) {
          catalogSeriesBooks.push(extraRow);
          seenBookIds.add(extraRow.id);
        }
      }

      const visibleSeriesViews: BookView[] = [];
      let latestOwnedUpdatedAt: string | null = null;
      let latestActiveUpdatedAt: string | null = null;
      for (const bRow of catalogSeriesBooks) {
        const lr = libRowByBookId.get(bRow.id) ?? overrideLibRowByBookId.get(bRow.id) ?? null;
        const ov = parseOverrides(lr?.overrides_json);
        if (ov.oneShotForced) continue;
        if (ov.seriesId && ov.seriesId !== sId) continue;
        if ((ov.hiddenSeriesIds ?? []).includes(sId)) continue;
        if (lr && !lr.deleted_at) {
          if (!latestActiveUpdatedAt || lr.updated_at > latestActiveUpdatedAt) {
            latestActiveUpdatedAt = lr.updated_at;
          }
          if (lr.status === 'owned' && (!latestOwnedUpdatedAt || lr.updated_at > latestOwnedUpdatedAt)) {
            latestOwnedUpdatedAt = lr.updated_at;
          }
        }
        visibleSeriesViews.push(
          this.ingestionService.buildMergedBookView(bRow, lr, {
            coherentCoverKey: getCoherentCoverKey(sId, bRow.id),
            seriesById,
            editionsByBookId
          })
        );
      }

      const annotatedSeriesViews = annotateIntegralCoverage(visibleSeriesViews, visibleSeriesViews);
      const unitaryViews = annotatedSeriesViews.filter((b) => !b.isIntegral);
      const progressPool = unitaryViews.length > 0 ? unitaryViews : annotatedSeriesViews;
      const coveredOwnedCount = progressPool.filter(
        (b) => b.ownershipStatus === 'owned' || Boolean(b.ownedViaIntegral)
      ).length;
      // Si l'utilisateur possède uniquement une intégrale dont la plage n'est pas encore renseignée (ex. S.O.S. Bonheur),
      // la série reste bien comptée comme possédée afin qu'aucun ouvrage ne disparaisse entre Séries et One-shots.
      const directOwnedCount = annotatedSeriesViews.filter((b) => b.ownershipStatus === 'owned').length;
      const ownedCount = coveredOwnedCount > 0 ? coveredOwnedCount : directOwnedCount;
      const knownVolumesCount =
        unitaryViews.length > 0 ? unitaryViews.length : Math.max(sRow.known_volumes_count, annotatedSeriesViews.length);

      const coverBook =
        unitaryViews.find((b) => b.ownershipStatus === 'owned' && b.coverUrl) ??
        annotatedSeriesViews.find((b) => b.ownershipStatus === 'owned' && b.coverUrl) ??
        unitaryViews.find((b) => b.coverUrl) ??
        annotatedSeriesViews.find((b) => b.coverUrl);

      // Date d'activité côté foyer (pour le tri « Récent » de l'onglet Séries) :
      // reflète le dernier tome possédé/ajouté par le foyer plutôt que la date figée du Catalogue Central.
      const seriesUpdatedAt = latestOwnedUpdatedAt ?? latestActiveUpdatedAt ?? sRow.updated_at;

      seriesViews.push({
        id: sRow.id,
        franchiseId: sRow.franchise_id,
        canonicalName: sRow.canonical_name,
        editionSignature: sRow.edition_signature || null,
        aliases: parseJsonStringArray(sRow.aliases_json),
        primaryAuthors: parseJsonStringArray(sRow.primary_authors_json),
        wikidataQid: sRow.wikidata_qid,
        isCompleteExpanded: sRow.is_complete_expanded === 1,
        knownVolumesCount,
        ownedCount,
        coverUrl: coverBook?.coverUrl ?? null,
        updatedAt: seriesUpdatedAt
      });
    }

    // 6. Filtrage delta si `since` est fourni (sauf reset / fullSync forcé)
    let booksToReturn = annotatedActiveViews;
    if (!isFullSync && since) {
      const changedLoanBookIds = new Set(this.loanRepo.listLoansSince(libraryId, since).map((l) => l.book_id));
      const changedReadingBookIds = new Set(this.readingRepo.listByUser(userId, since).map((r) => r.book_id));
      const changedLibBookIds = new Set(deltaLibRows.map((r) => r.book_id));

      booksToReturn = annotatedActiveViews.filter(
        (b) =>
          changedLibBookIds.has(b.id) ||
          changedLoanBookIds.has(b.id) ||
          changedReadingBookIds.has(b.id) ||
          b.updatedAt > since
      );
    }

    const { loans, contacts } = this.loanService.listLoansAndContacts(libraryId, userId);
    const shelfLevelLabels = this.shelfRepo
      ? parseShelfLevelLabelsJson(this.shelfRepo.getLevelLabelsJson(libraryId))
      : ['Pièce', 'Bibliothèque', 'Étagère'];
    const shelves: ShelfItem[] = this.shelfRepo
      ? this.shelfRepo.listByLibrary(libraryId).map((s) => ({
          id: s.id,
          parentId: s.parent_id,
          level: s.level,
          name: s.name,
          sortOrder: s.sort_order,
          createdAt: s.created_at,
          updatedAt: s.updated_at
        }))
      : [];

    return {
      serverTime,
      isFullSync,
      books: booksToReturn,
      totalActiveBooksCount: annotatedActiveViews.length,
      series: seriesViews,
      deletedBookIds,
      loans,
      contacts,
      unreadAlertsCount: this.libraryRepo.countActiveAlerts(libraryId),
      shelves,
      shelfLevelLabels
    };
  }

  /**
   * Applique un changement de statut en lot (`owned`, `wish`, `none`).
   * Règle UX obligatoire (AGENTS.md) :
   * - Pour `status === 'none'` (suppression), les livres non prêtés sont supprimés immédiatement (après confirmation UI),
   *   et chaque livre prêté suit son choix individuel (`lentDecisions[bookId]`: `'keep'` vs `'return_and_delete'`).
   */
  applyBatchStatus(input: {
    libraryId: string;
    userId: string;
    bookIds: string[];
    status: OwnershipStatus;
    lentDecisions?: Record<string, 'keep' | 'return_and_delete'>;
    now?: string;
    skipActivityLog?: boolean;
  }): BatchStatusResult {
    const now = input.now ?? new Date().toISOString();
    const updatedIds: string[] = [];
    const deletedIds: string[] = [];
    const keptLentIds: string[] = [];
    const returnedAndDeletedIds: string[] = [];

    this.db.transaction(() => {
      for (const bookId of input.bookIds) {
        if (!this.catalogRepo.findAccessibleBookById(bookId, input.libraryId)) {
          continue;
        }
        if (input.status === 'none') {
          const activeLoan = this.loanRepo.findActiveLoanByBook(input.libraryId, bookId);
          if (activeLoan) {
            const decision = input.lentDecisions?.[bookId] ?? 'keep';
            if (decision === 'return_and_delete') {
              this.loanRepo.markReturnedByBook(input.libraryId, bookId, now);
              this.libraryRepo.upsertLibraryBookStatusLww({
                libraryId: input.libraryId,
                bookId,
                status: 'none',
                timestamp: now
              });
              returnedAndDeletedIds.push(bookId);
              deletedIds.push(bookId);
            } else {
              keptLentIds.push(bookId);
            }
          } else {
            this.libraryRepo.upsertLibraryBookStatusLww({
              libraryId: input.libraryId,
              bookId,
              status: 'none',
              timestamp: now
            });
            deletedIds.push(bookId);
          }
        } else {
          this.libraryRepo.upsertLibraryBookStatusLww({
            libraryId: input.libraryId,
            bookId,
            status: input.status,
            wishedByUserId: input.status === 'wish' ? input.userId : null,
            timestamp: now
          });
          updatedIds.push(bookId);
        }
      }
    });

    if (!input.skipActivityLog) {
      const affectedIds = input.status === 'none' ? deletedIds : updatedIds;
      const resolveDisplayTitle = (bookId: string): string | null => {
        const bookRow = this.catalogRepo.findAccessibleBookById(bookId, input.libraryId);
        if (!bookRow) return null;
        const lr = this.libraryRepo.findLibraryBook(input.libraryId, bookId);
        const ov = parseOverrides(lr?.overrides_json);
        return (ov.title?.trim() || bookRow.title || '').trim() || null;
      };
      if (affectedIds.length === 1) {
        const title = resolveDisplayTitle(affectedIds[0]);
        this.activityService?.record({
          libraryId: input.libraryId,
          actorUserId: input.userId,
          actionType:
            input.status === 'owned'
              ? 'book_added_owned'
              : input.status === 'wish'
                ? 'book_added_wish'
                : 'book_removed',
          category: 'books',
          targetType: 'book',
          targetId: affectedIds[0],
          targetLabel: title,
          details: returnedAndDeletedIds.length > 0 ? { returnedLoan: true } : {},
          now
        });
      } else if (affectedIds.length > 1) {
        const items = buildActivityItems(
          affectedIds.slice(0, 16).map((id) => ({ id, title: resolveDisplayTitle(id), kind: 'book' }))
        );
        this.activityService?.record({
          libraryId: input.libraryId,
          actorUserId: input.userId,
          actionType: 'books_batch_status',
          category: 'books',
          targetType: 'batch',
          targetId: null,
          targetLabel: items[0]?.title ?? null,
          details: {
            count: affectedIds.length,
            status: input.status,
            items,
            ...(returnedAndDeletedIds.length > 0 ? { returnedLoansCount: returnedAndDeletedIds.length } : {})
          },
          now
        });
      }
    }

    return { updatedIds, deletedIds, keptLentIds, returnedAndDeletedIds };
  }

  /**
   * Modifie par lot en Couche 3 (`overrides_json`) le Genre principal (`mainCategory`)
   * et/ou les genres secondaires (`genres`, modes 'add' | 'replace' | 'remove') sur une sélection
   * de livres (`bookIds`) et/ou de séries entières (`seriesIds`).
   */
  applyBatchGenres(input: {
    libraryId: string;
    userId?: string;
    bookIds?: string[];
    seriesIds?: string[];
    mainCategory?: BookMainCategory;
    genres?: string[];
    genresMode?: 'add' | 'replace' | 'remove';
    now?: string;
  }): { updatedCount: number } {
    const now = input.now ?? new Date().toISOString();
    const mode = input.genresMode ?? 'add';
    const rawIncoming = (input.genres ?? []).map((g) => g.trim()).filter(Boolean);
    const hasMainCategoryChange = input.mainCategory !== undefined;
    const hasGenresChange = rawIncoming.length > 0 || (mode === 'replace' && input.genres !== undefined);

    if (!hasMainCategoryChange && !hasGenresChange) {
      return { updatedCount: 0 };
    }

    const targetBookIds = new Set<string>(input.bookIds ?? []);
    const targetSeriesSet = new Set<string>((input.seriesIds ?? []).map((s) => s.trim()).filter(Boolean));

    if (targetSeriesSet.size > 0) {
      // 1. Tous les tomes rattachés à ces séries dans le Catalogue Central (hors exclusions/réaffectations Couche 3)
      for (const sid of targetSeriesSet) {
        const seriesBooks = this.catalogRepo.listBooksBySeriesId(sid);
        for (const b of seriesBooks) {
          const libRow = this.libraryRepo.findLibraryBook(input.libraryId, b.id);
          const ov = parseOverrides(libRow?.overrides_json);
          if (ov.oneShotForced) continue;
          if (ov.hiddenSeriesIds?.includes(sid)) continue;
          if (ov.seriesId !== undefined && ov.seriesId !== sid) continue;
          targetBookIds.add(b.id);
        }
      }
      // 2. Tous les tomes rattachés manuellement en Couche 3 à l'une de ces séries dans ce foyer
      const allLibRows = this.libraryRepo.listLibraryBooks(input.libraryId);
      for (const lr of allLibRows) {
        const ov = parseOverrides(lr.overrides_json);
        if (ov.oneShotForced) continue;
        if (ov.seriesId && targetSeriesSet.has(ov.seriesId)) {
          targetBookIds.add(lr.book_id);
        }
      }
    }

    if (targetBookIds.size === 0) {
      return { updatedCount: 0 };
    }

    let updatedCount = 0;
    const updatedGenreItems: Array<{ id: string; title: string; kind: 'book' }> = [];

    this.db.transaction(() => {
      for (const bookId of targetBookIds) {
        const bookRow = this.catalogRepo.findAccessibleBookById(bookId, input.libraryId);
        if (!bookRow) continue;

        const libRow = this.libraryRepo.findLibraryBook(input.libraryId, bookId);
        const overrides = parseOverrides(libRow?.overrides_json);

        const effectiveMainCategory = input.mainCategory ?? overrides.mainCategory ?? bookRow.main_category;
        const currentSecondary = sanitizeSecondaryGenres(
          overrides.genres ?? parseJsonStringArray(bookRow.subgenres_json),
          effectiveMainCategory
        );

        let nextGenres: string[] | undefined = overrides.genres
          ? sanitizeSecondaryGenres(overrides.genres, effectiveMainCategory)
          : undefined;

        if (hasGenresChange) {
          if (mode === 'replace') {
            nextGenres = sanitizeSecondaryGenres(rawIncoming, effectiveMainCategory);
          } else if (mode === 'remove') {
            const removeKeys = new Set(rawIncoming.map((g) => g.toLowerCase()));
            nextGenres = currentSecondary.filter((g) => !removeKeys.has(g.toLowerCase()));
          } else {
            // mode === 'add' (cumulatif)
            nextGenres = sanitizeSecondaryGenres([...currentSecondary, ...rawIncoming], effectiveMainCategory);
          }
        }

        const nextOverrides: LibraryBookOverrides = {
          ...overrides,
          ...(hasMainCategoryChange ? { mainCategory: input.mainCategory } : {}),
          ...(nextGenres !== undefined ? { genres: nextGenres } : {})
        };

        this.libraryRepo.setLibraryBookOverrides(input.libraryId, bookId, nextOverrides, now);
        if (updatedGenreItems.length < 16) {
          updatedGenreItems.push({ id: bookRow.id, title: overrides.title ?? bookRow.title, kind: 'book' });
        }
        updatedCount++;
      }
    });

    if (updatedCount > 0) {
      const items = buildActivityItems(updatedGenreItems);
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId ?? null,
        actionType: 'books_batch_genres',
        category: 'books',
        targetType: updatedCount === 1 ? 'book' : 'batch',
        targetId: updatedCount === 1 ? (items[0]?.id ?? null) : null,
        targetLabel: items[0]?.title ?? null,
        details: {
          count: updatedCount,
          ...(updatedCount > 1 ? { items } : {}),
          ...(input.mainCategory ? { mainCategory: input.mainCategory } : {}),
          ...(rawIncoming.length > 0 ? { genres: rawIncoming.slice(0, 8), genresMode: mode } : {})
        },
        now
      });
    }

    return { updatedCount };
  }

  // ==================== FICHE LIVRE, COUCHES 3, COUVERTURES & CRÉATION MANUELLE (JALON 4) ====================

  private resolveBookRowByIdOrIsbn(bookIdOrIsbn: string, viewerLibraryId?: string | null): BookRow | null {
    const clean = bookIdOrIsbn.trim();
    if (clean.toLowerCase().startsWith('isbn:')) {
      const isbn13 = isbnUtil.normalizeToIsbn13(clean.slice(5));
      return isbn13 ? this.catalogRepo.findBookByIsbn13(isbn13, viewerLibraryId) : null;
    }
    return this.catalogRepo.findBookById(clean);
  }

  private enrichSingleBookView(
    libraryId: string,
    userId: string,
    bookRow: BookRow,
    options?: { skipIntegralCoverage?: boolean }
  ): BookView {
    const libRow = this.libraryRepo.findLibraryBook(libraryId, bookRow.id);
    const ov = parseOverrides(libRow?.overrides_json);
    const effectiveSid = ov.oneShotForced ? null : (ov.seriesId !== undefined ? ov.seriesId : bookRow.series_id);
    const coherentCoverKey = effectiveSid
      ? (this.ingestionService.computeSeriesCoherentCoverMap(effectiveSid, libraryId).get(bookRow.id) ?? null)
      : null;
    const merged = this.ingestionService.buildMergedBookView(bookRow, libRow, { coherentCoverKey });
    const activeLoan = this.loanRepo.findActiveLoanByBook(libraryId, bookRow.id);
    merged.activeLoan = activeLoan ? mapLoanRowToView(activeLoan) : null;

    const readingRow = this.readingRepo.findByUserAndBook(userId, bookRow.id);
    merged.readingState = readingRow
      ? {
          status: readingRow.status,
          rating: readingRow.rating,
          notes: readingRow.notes,
          updatedAt: readingRow.updated_at
        }
      : null;

    if (libRow?.wished_by_user_id) {
      const names = this.libraryRepo.mapUsernamesByIds([libRow.wished_by_user_id]);
      merged.wishedByName = names.get(libRow.wished_by_user_id) ?? null;
    }

    // Enrichissement unifié DRY : couverture intégrale bidirectionnelle + autres éditions/franchises possédées
    this.ingestionService.enrichBookOwnershipContext(libraryId, bookRow, merged, {
      libBook: libRow,
      skipIntegralCoverage: options?.skipIntegralCoverage
    });

    return merged;
  }

  getBookDetail(libraryId: string, userId: string, bookIdOrIsbn: string, isAdmin = false): BookDetailPayload {
    const bookRow = this.resolveBookRowByIdOrIsbn(bookIdOrIsbn, libraryId);
    if (!bookRow) {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'Ouvrage introuvable.');
    }
    if (bookRow.private_library_id && bookRow.private_library_id !== libraryId && !isAdmin) {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'Ouvrage introuvable.');
    }

    const book = this.enrichSingleBookView(libraryId, userId, bookRow);
    let seriesContext: BookSeriesContext | null = null;

    if (book.seriesId && !book.hiddenSeriesIds.includes(book.seriesId)) {
      const seriesRow = this.catalogRepo.findSeriesById(book.seriesId);
      if (seriesRow) {
        const seriesBooks = [...this.catalogRepo.listBooksBySeriesId(seriesRow.id, libraryId)];
        const seenSeriesBookIds = new Set(seriesBooks.map((sb) => sb.id));
        // Inclure aussi les livres rattachés à cette série uniquement en Couche 3 Foyer (`overrides_json.seriesId`, y compris non possédés)
        for (const lr of this.libraryRepo.listLibraryBooksWithOverrides(libraryId)) {
          if (seenSeriesBookIds.has(lr.book_id)) continue;
          const ov = parseOverrides(lr.overrides_json);
          if (!ov.oneShotForced && ov.seriesId === seriesRow.id) {
            const extraBook = this.catalogRepo.findAccessibleBookById(lr.book_id, libraryId);
            if (extraBook) {
              seriesBooks.push(extraBook);
              seenSeriesBookIds.add(extraBook.id);
            }
          }
        }
        const rawVisibleViews: BookView[] = [];
        for (const sb of seriesBooks) {
          const lr = this.libraryRepo.findLibraryBook(libraryId, sb.id);
          const ov = parseOverrides(lr?.overrides_json);
          if (ov.oneShotForced) continue;
          if (ov.seriesId && ov.seriesId !== seriesRow.id) continue;
          if ((ov.hiddenSeriesIds ?? []).includes(seriesRow.id)) continue;
          rawVisibleViews.push(this.ingestionService.buildMergedBookView(sb, lr));
        }

        const annotatedSeries = annotateIntegralCoverage(rawVisibleViews, rawVisibleViews).sort((a, b) => {
          const sa = a.sortOrder ?? a.volumeNumber ?? 999999;
          const sb = b.sortOrder ?? b.volumeNumber ?? 999999;
          if (sa !== sb) return sa - sb;
          return a.title.localeCompare(b.title, 'fr');
        });

        const unitaryInSeries = annotatedSeries.filter((sb) => !sb.isIntegral);
        const progressPool = unitaryInSeries.length > 0 ? unitaryInSeries : annotatedSeries;
        const navPool = book.isIntegral
          ? annotatedSeries.filter((sb) => sb.isIntegral)
          : progressPool;

        const idx = navPool.findIndex((sb) => sb.id === book.id);
        const prevBookId = idx > 0 ? navPool[idx - 1].id : null;
        const nextBookId = idx >= 0 && idx < navPool.length - 1 ? navPool[idx + 1].id : null;

        const coveredOwnedCount = progressPool.filter(
          (sb) => sb.ownershipStatus === 'owned' || Boolean(sb.ownedViaIntegral)
        ).length;
        const directOwnedCount = annotatedSeries.filter((sb) => sb.ownershipStatus === 'owned').length;
        const ownedCount = coveredOwnedCount > 0 ? coveredOwnedCount : directOwnedCount;

        seriesContext = {
          seriesId: seriesRow.id,
          seriesName: seriesRow.canonical_name,
          totalVolumes: progressPool.length,
          ownedCount,
          prevBookId,
          nextBookId
        };
      }
    }

    return { book, seriesContext };
  }

  /**
   * Variante légère utilisée par les publications par lots (ex. fin d'import 2 500+ livres) :
   * écrit les surcharges Couche 3 dans la transaction déjà ouverte sans ouvrir de SAVEPOINT imbriqué
   * ni reconstruire un `BookView` complet jeté immédiatement.
   */
  persistBookOverridesInCurrentTransaction(
    libraryId: string,
    bookId: string,
    patch: LibraryBookOverrides,
    now: string
  ): void {
    const bookRow = this.catalogRepo.findAccessibleBookById(bookId, libraryId);
    if (!bookRow) return;
    const existingLib = this.libraryRepo.findLibraryBook(libraryId, bookId);
    const nextOverrides = this.computeMergedBookOverrides(bookRow, existingLib, patch, now, libraryId, false);
    this.libraryRepo.setLibraryBookOverrides(libraryId, bookId, nextOverrides, now);
  }

  private computeMergedBookOverrides(
    bookRow: BookRow,
    existingLib: LibraryBookRow | null,
    fields: LibraryBookOverrides,
    now: string,
    libraryId?: string,
    isAdmin?: boolean
  ): LibraryBookOverrides {
    const current = parseOverrides(existingLib?.overrides_json);
    const nextOverrides: LibraryBookOverrides = { ...current };

    if (fields.title !== undefined) nextOverrides.title = fields.title.trim();
    if (fields.authors !== undefined) nextOverrides.authors = fields.authors;
    if (fields.scriptwriters !== undefined) nextOverrides.scriptwriters = fields.scriptwriters;
    if (fields.illustrators !== undefined) nextOverrides.illustrators = fields.illustrators;
    if (fields.colorists !== undefined) nextOverrides.colorists = fields.colorists;
    if (fields.oneShotForced !== undefined) {
      nextOverrides.oneShotForced = fields.oneShotForced;
      if (fields.oneShotForced) {
        nextOverrides.seriesId = null;
        nextOverrides.seriesName = null;
      }
    }
    if (!nextOverrides.oneShotForced) {
      if (fields.seriesId !== undefined) nextOverrides.seriesId = fields.seriesId;
      if (fields.seriesName !== undefined) {
        const cleanSer = fields.seriesName?.trim() || null;
        nextOverrides.seriesName = cleanSer;

        // Si l'utilisateur définit un nom de série (ex. via la modale de comparaison d'import sur un tome
        // dont la notice en ligne n'avait pas de seriesId, tel Alix T.45), résoudre ou créer le seriesId
        // correspondant afin que l'ouvrage apparaisse immédiatement dans la série et soit enrichissable.
        if (fields.seriesId === undefined) {
          if (!cleanSer) {
            nextOverrides.seriesId = null;
          } else {
            const { baseName, normalizedKey } = extractFranchiseBaseName(cleanSer);
            const normKey = normalizedKey || normalizeTextKey(cleanSer);
            const existingBookSeries = bookRow.series_id
              ? this.catalogRepo.findSeriesById(bookRow.series_id)
              : null;
            const matchesCurrentBookSeries = Boolean(
              existingBookSeries &&
                (existingBookSeries.normalized_key === normKey ||
                  extractFranchiseBaseName(existingBookSeries.canonical_name).normalizedKey === normKey)
            );

            if (matchesCurrentBookSeries && existingBookSeries) {
              nextOverrides.seriesId = existingBookSeries.id;
            } else if (normKey) {
              const foundByKey =
                this.catalogRepo.findSeriesByKeyAndSignature(normKey, '', libraryId) ??
                this.catalogRepo.findSeriesByAliasOrName(normKey, libraryId)[0] ??
                null;
              if (foundByKey) {
                nextOverrides.seriesId = foundByKey.id;
                nextOverrides.hiddenSeriesIds = (nextOverrides.hiddenSeriesIds ?? []).filter(
                  (id) => id !== foundByKey.id
                );
              } else {
                const seriesAuthors = nextOverrides.authors ?? parseJsonStringArray(bookRow.authors_json);
                const inferredFranchiseId = this.catalogRepo.inferFranchiseIdForSeries({
                  seriesName: baseName || cleanSer,
                  authors: seriesAuthors,
                  sourceFranchiseIds: existingBookSeries?.franchise_id ? [existingBookSeries.franchise_id] : []
                });
                const createdSeries = this.catalogRepo.createSeries({
                  id: `ser_${crypto.randomBytes(6).toString('hex')}`,
                  franchiseId: inferredFranchiseId,
                  canonicalName: baseName || cleanSer,
                  normalizedKey: normKey,
                  editionSignature: '',
                  aliases: cleanSer !== (baseName || cleanSer) ? [cleanSer] : [],
                  primaryAuthors: seriesAuthors,
                  wikidataQid: null,
                  bnfEnsembleIds: [],
                  privateLibraryId: !isAdmin && libraryId ? libraryId : null,
                  now
                });
                nextOverrides.seriesId = createdSeries.id;
              }
            }
          }
        }
      }
    }
    if (fields.volumeNumber !== undefined) nextOverrides.volumeNumber = fields.volumeNumber;
    if (fields.volumeLabel !== undefined) nextOverrides.volumeLabel = fields.volumeLabel;
    if (fields.sortOrder !== undefined) nextOverrides.sortOrder = fields.sortOrder;
    if (fields.isHorsSerie !== undefined) nextOverrides.isHorsSerie = fields.isHorsSerie;
    if (fields.isIntegral !== undefined) {
      nextOverrides.isIntegral = fields.isIntegral;
      if (!fields.isIntegral) {
        nextOverrides.includedVolumes = [];
      }
    }
    if (fields.includedVolumes !== undefined) {
      nextOverrides.includedVolumes = parseIncludedVolumeNumbers(fields.includedVolumes);
    }
    if (fields.publisher !== undefined) nextOverrides.publisher = fields.publisher;
    if (fields.publishYear !== undefined) nextOverrides.publishYear = fields.publishYear;
    if (fields.pageCount !== undefined) nextOverrides.pageCount = fields.pageCount;
    if (fields.mainCategory !== undefined) {
      nextOverrides.mainCategory = fields.mainCategory;
      if (nextOverrides.genres !== undefined) {
        nextOverrides.genres = sanitizeSecondaryGenres(nextOverrides.genres, fields.mainCategory);
      }
    }
    if (fields.genres !== undefined) {
      const targetMain = nextOverrides.mainCategory ?? bookRow.main_category;
      nextOverrides.genres = sanitizeSecondaryGenres(fields.genres, targetMain);
    }
    if (fields.coverKey !== undefined) nextOverrides.coverKey = fields.coverKey;
    if (fields.hiddenSeriesIds !== undefined) {
      nextOverrides.hiddenSeriesIds = Array.from(new Set(fields.hiddenSeriesIds));
    }
    return nextOverrides;
  }

  /**
   * Met à jour les surcharges souveraines Couche 3 du foyer (`library_books.overrides_json`).
   * Si l'appelant est administrateur (`options?.isAdmin === true`) ET a laissé cochée l'option `propagateToCentral`,
   * les SEULS champs bibliographiques factuels effectivement modifiés (hors couverture, sous-genres et `hiddenSeriesIds`,
   * et hors livres privés manuels) sont également promus en Couche 2 (`books.locked_fields_json`), sans jamais toucher
   * aux surcharges Couche 3 des autres foyers.
   */
  updateBookOverrides(
    libraryId: string,
    userId: string,
    bookId: string,
    patch: LibraryBookOverrides & { propagateGenresToSeries?: boolean; propagateToCentral?: boolean },
    options?: { skipIntegralCoverage?: boolean; isAdmin?: boolean; skipActivityLog?: boolean }
  ): BookView {
    const bookRow = this.catalogRepo.findAccessibleBookById(bookId, libraryId);
    if (!bookRow) {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'Ouvrage introuvable.');
    }

    const now = new Date().toISOString();
    const existingLib = this.libraryRepo.findLibraryBook(libraryId, bookId);
    const { propagateGenresToSeries, propagateToCentral, ...fields } = patch;
    const nextOverrides = this.computeMergedBookOverrides(
      bookRow,
      existingLib,
      fields,
      now,
      libraryId,
      options?.isAdmin
    );
    const shouldPropagateToCentral = Boolean(
      options?.isAdmin && propagateToCentral && !bookRow.private_library_id
    );

    // Construit le patch factuel uniquement sur les champs explicitement soumis dans cette requête
    const factualCandidate: Partial<LibraryBookOverrides> = {};
    if (fields.title !== undefined) factualCandidate.title = nextOverrides.title;
    if (fields.authors !== undefined) factualCandidate.authors = nextOverrides.authors;
    if (fields.scriptwriters !== undefined) factualCandidate.scriptwriters = nextOverrides.scriptwriters;
    if (fields.illustrators !== undefined) factualCandidate.illustrators = nextOverrides.illustrators;
    if (fields.colorists !== undefined) factualCandidate.colorists = nextOverrides.colorists;
    if (fields.oneShotForced !== undefined) factualCandidate.oneShotForced = nextOverrides.oneShotForced;
    if (fields.seriesId !== undefined || fields.seriesName !== undefined) {
      factualCandidate.seriesId = nextOverrides.seriesId;
    }
    if (fields.volumeNumber !== undefined) factualCandidate.volumeNumber = nextOverrides.volumeNumber;
    if (fields.volumeLabel !== undefined) factualCandidate.volumeLabel = nextOverrides.volumeLabel;
    if (fields.sortOrder !== undefined) factualCandidate.sortOrder = nextOverrides.sortOrder;
    if (fields.isHorsSerie !== undefined) factualCandidate.isHorsSerie = nextOverrides.isHorsSerie;
    if (fields.isIntegral !== undefined) factualCandidate.isIntegral = nextOverrides.isIntegral;
    if (fields.includedVolumes !== undefined || fields.isIntegral !== undefined) {
      factualCandidate.includedVolumes = nextOverrides.includedVolumes;
    }
    if (fields.publisher !== undefined) factualCandidate.publisher = nextOverrides.publisher;
    if (fields.publishYear !== undefined) factualCandidate.publishYear = nextOverrides.publishYear;
    if (fields.pageCount !== undefined) factualCandidate.pageCount = nextOverrides.pageCount;
    if (fields.mainCategory !== undefined) factualCandidate.mainCategory = nextOverrides.mainCategory;

    this.db.transaction(() => {
      this.libraryRepo.setLibraryBookOverrides(libraryId, bookId, nextOverrides, now);

      if (shouldPropagateToCentral) {
        const diff = this.catalogRepo.computeFactualBookDiff(bookRow, factualCandidate);
        if (diff.changedFields.length > 0) {
          this.catalogRepo.applyLockedBookFields(bookId, 'admin', diff.patch, now);
        }
      }

      // Propagation optionnelle du genre principal et des thèmes Couche 3 aux autres tomes possédés/souhaités de la même série
      if (
        propagateGenresToSeries &&
        (fields.mainCategory !== undefined || (fields.genres && fields.genres.length > 0))
      ) {
        const targetSeriesId = nextOverrides.seriesId ?? bookRow.series_id;
        if (targetSeriesId) {
          const siblingBooks = this.catalogRepo.listBooksBySeriesId(targetSeriesId);
          for (const sib of siblingBooks) {
            if (sib.id === bookId) continue;
            const sibLib = this.libraryRepo.findLibraryBook(libraryId, sib.id);
            if (!sibLib || sibLib.deleted_at) continue;
            const sibOv = parseOverrides(sibLib.overrides_json);
            const sibMain = fields.mainCategory ?? sibOv.mainCategory ?? sib.main_category;
            const sibCurrentGenres = sibOv.genres ?? parseJsonStringArray(sib.subgenres_json);
            const mergedGenres =
              fields.genres && fields.genres.length > 0
                ? sanitizeSecondaryGenres([...sibCurrentGenres, ...fields.genres], sibMain)
                : sibOv.genres !== undefined
                  ? sanitizeSecondaryGenres(sibOv.genres, sibMain)
                  : undefined;
            this.libraryRepo.setLibraryBookOverrides(
              libraryId,
              sib.id,
              {
                ...sibOv,
                ...(fields.mainCategory !== undefined ? { mainCategory: fields.mainCategory } : {}),
                ...(mergedGenres !== undefined ? { genres: mergedGenres } : {})
              },
              now
            );
            // Pour l'Admin uniquement : propager le genre principal factuel (jamais les sous-genres perso)
            if (
              shouldPropagateToCentral &&
              fields.mainCategory !== undefined &&
              !sib.private_library_id &&
              sib.main_category !== fields.mainCategory
            ) {
              this.catalogRepo.applyLockedBookFields(
                sib.id,
                'admin',
                { mainCategory: fields.mainCategory },
                now
              );
            }
          }
        }
      }
    });

    const refreshedBookRow = this.catalogRepo.findAccessibleBookById(bookId, libraryId) ?? bookRow;
    const view = this.enrichSingleBookView(libraryId, userId, refreshedBookRow, options);
    if (!options?.skipActivityLog) {
      const changedFields = Object.keys(fields).filter(
        (key) => fields[key as keyof typeof fields] !== undefined
      );
      if (changedFields.length > 0) {
        this.activityService?.record({
          libraryId,
          actorUserId: userId,
          actionType: 'book_edited',
          category: 'books',
          targetType: 'book',
          targetId: view.id,
          targetLabel: view.title,
          details: { fields: changedFields },
          now
        });
      }
    }
    return view;
  }

  /**
   * Lève toutes les surcharges Couche 3 sur un livre (clic explicite "Réinitialiser avec les données automatiques").
   */
  resetBookOverrides(libraryId: string, userId: string, bookId: string): BookView {
    const bookRow = this.catalogRepo.findAccessibleBookById(bookId, libraryId);
    if (!bookRow) {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'Ouvrage introuvable.');
    }
    const now = new Date().toISOString();
    this.libraryRepo.setLibraryBookOverrides(libraryId, bookId, {}, now);
    this.activityService?.record({
      libraryId,
      actorUserId: userId,
      actionType: 'book_overrides_reset',
      category: 'books',
      targetType: 'book',
      targetId: bookRow.id,
      targetLabel: bookRow.title,
      now
    });
    return this.enrichSingleBookView(libraryId, userId, bookRow);
  }

  /**
   * Galerie dédupliquée des couvertures disponibles pour un livre (Couche 3 + Catalogue + Éditions sœurs + Sources externes)
   * enrichie de la signature éditoriale (`edition`) lorsque la couverture provient d'une édition identifiable.
   */
  async listBookCoverCandidates(
    libraryId: string,
    bookId: string,
    includeExternal = false
  ): Promise<CoverCandidateItem[]> {
    const bookRow = this.catalogRepo.findAccessibleBookById(bookId, libraryId);
    if (!bookRow) {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'Ouvrage introuvable.');
    }

    const toEditionMeta = (input: {
      isbn13?: string | null;
      publisher?: string | null;
      collectionName?: string | null;
      publishYear?: string | null;
    }): CoverCandidateEditionMeta | null => {
      const lineage = buildEditionLineage(input);
      if (!lineage) return null;
      return {
        isbn13: input.isbn13 ?? null,
        publisher: lineage.publisher,
        collectionName: lineage.collectionName,
        publishYear: input.publishYear ?? null,
        lineageKey: lineage.key,
        lineageLabel: lineage.label,
        isbnPrefix: lineage.isbnPrefix
      };
    };

    const candidates: CoverCandidateItem[] = [];
    const seenUrls = new Set<string>();
    const seenExternalUrls = new Set<string>();

    const pushLocal = (
      coverKey: string | null | undefined,
      label: string,
      edition: CoverCandidateEditionMeta | null = null
    ) => {
      if (!coverKey) return;
      const url = `/api/covers/${coverKey}`;
      const existing = candidates.find((c) => c.url === url);
      if (existing) {
        // Enrichit un candidat déjà présent s'il n'avait pas encore de métadonnée d'édition précise
        if (edition && (!existing.edition || (!existing.edition.publisher && edition.publisher))) {
          existing.edition = edition;
        }
        return;
      }
      seenUrls.add(url);
      const covRow = this.catalogRepo.findCoverByKey(coverKey);
      if (covRow?.source_url) seenExternalUrls.add(covRow.source_url);
      candidates.push({ id: coverKey, kind: 'local', coverKey, url, label, edition });
    };

    const libRow = this.libraryRepo.findLibraryBook(libraryId, bookId);
    const overrides = parseOverrides(libRow?.overrides_json);
    const editions = this.catalogRepo.listEditionsByBookId(bookId);

    const editionMetaByCoverKey = new Map<string, CoverCandidateEditionMeta>();
    const editionMetaByIsbn = new Map<string, CoverCandidateEditionMeta>();
    for (const ed of editions) {
      const edPub = ed.publisher ?? (ed.cover_key && ed.cover_key === bookRow.cover_key ? bookRow.publisher : null);
      const edCol =
        ed.collection_name ??
        (!ed.publisher && ed.cover_key && ed.cover_key === bookRow.cover_key ? bookRow.collection_name : null);
      const meta = toEditionMeta({
        isbn13: ed.isbn13,
        publisher: edPub,
        collectionName: edCol,
        publishYear: ed.publish_year
      });
      if (meta) {
        editionMetaByIsbn.set(ed.isbn13, meta);
        if (ed.cover_key && !editionMetaByCoverKey.has(ed.cover_key)) {
          editionMetaByCoverKey.set(ed.cover_key, meta);
        }
      }
    }

    // Couverture personnalisée Foyer : ne porte une édition que si elle correspond à une édition connue du livre
    const overrideEdition = overrides.coverKey ? (editionMetaByCoverKey.get(overrides.coverKey) ?? null) : null;
    pushLocal(
      overrides.coverKey,
      overrideEdition ? `${overrideEdition.lineageLabel} (Foyer)` : 'Couverture personnalisée (Foyer)',
      overrideEdition
    );

    // Couverture principale Catalogue
    const primaryEdition =
      (bookRow.cover_key ? editionMetaByCoverKey.get(bookRow.cover_key) : null) ??
      toEditionMeta({
        isbn13: editions[0]?.isbn13 ?? null,
        publisher: bookRow.publisher,
        collectionName: bookRow.collection_name,
        publishYear: bookRow.publish_year
      });
    pushLocal(
      bookRow.cover_key,
      primaryEdition ? `${primaryEdition.lineageLabel}${primaryEdition.publishYear ? ` (${primaryEdition.publishYear})` : ''}` : 'Couverture principale (Catalogue)',
      primaryEdition
    );

    for (const ed of editions) {
      const meta = editionMetaByIsbn.get(ed.isbn13) ?? null;
      const yearPart = ed.publish_year ? ` (${ed.publish_year})` : '';
      const label = meta ? `${meta.lineageLabel}${yearPart}` : `Édition ${ed.publisher || ed.isbn13}`;
      pushLocal(ed.cover_key, label, meta);
    }

    if (includeExternal) {
      const effectiveTitle = (overrides.title ?? bookRow.title).trim();
      const effectiveSeriesRow = (overrides.seriesId ?? bookRow.series_id)
        ? this.catalogRepo.findSeriesById((overrides.seriesId ?? bookRow.series_id)!)
        : null;
      const effectiveSeriesName = overrides.oneShotForced
        ? null
        : (overrides.seriesName ?? effectiveSeriesRow?.canonical_name ?? null);
      const effectiveAuthors = overrides.authors ?? parseJsonStringArray(bookRow.authors_json);
      const firstAuthor = effectiveAuthors[0];

      const rawExternalQueue: Array<{
        url: string;
        label: string;
        minBytes?: number;
        rejectExactBytes?: number;
        edition?: CoverCandidateEditionMeta | null;
      }> = [];
      const enqueueExt = (
        url: string | null | undefined,
        label: string,
        minBytes?: number,
        rejectExactBytes?: number,
        edition?: CoverCandidateEditionMeta | null
      ) => {
        const clean = (url || '').trim();
        if (!clean || (!clean.startsWith('http://') && !clean.startsWith('https://'))) return;
        if (/\.svg(?:[?#]|$)/i.test(clean) || /(?:wikimedia|wikipedia)\.org/i.test(clean)) return;
        if (seenExternalUrls.has(clean)) return;
        seenExternalUrls.add(clean);
        rawExternalQueue.push({ url: clean, label, minBytes, rejectExactBytes, edition: edition ?? null });
      };

      const isbnsToProbe = new Set<string>(editions.map((e) => e.isbn13).filter(Boolean));
      const externalMetaByIsbn = new Map<string, CoverCandidateEditionMeta>(editionMetaByIsbn);
      const workUri = bookRow.inventaire_uri || (bookRow.wikidata_qid ? `wd:${bookRow.wikidata_qid}` : null);

      const titleIsGeneric = effectiveSeriesName
        ? isGenericVolumeTitle(effectiveTitle, effectiveSeriesName)
        : false;
      const bnfTitleQuery = titleIsGeneric && effectiveSeriesName ? effectiveSeriesName : effectiveTitle;
      const fullSearchTitle =
        effectiveSeriesName && !normalizeTextKey(effectiveTitle).includes(normalizeTextKey(effectiveSeriesName))
          ? `${effectiveSeriesName} ${effectiveTitle}`
          : effectiveTitle;

      const [draftRes, invEdRes, bnfRes, itunesRes] = await Promise.allSettled([
        editions.length > 0 ? this.comparisonService.collectAndArbitrate(editions[0].isbn13) : Promise.resolve(null),
        workUri && this.connectors?.inventaire.fetchWorkEditions
          ? this.connectors.inventaire.fetchWorkEditions(workUri)
          : Promise.resolve({ isbn13s: [], coverUrls: [] }),
        this.connectors?.bnf && bnfTitleQuery
          ? this.connectors.bnf.searchByTitleAndAuthor(bnfTitleQuery, firstAuthor, 10)
          : Promise.resolve([]),
        fullSearchTitle
          ? this.coverService.searchItunesCoverUrls(`${fullSearchTitle} ${firstAuthor ?? ''}`.trim(), 4)
          : Promise.resolve([])
      ]);

      // 1. Couvertures directes Inventaire éditions sœurs P629 (prioritaires sur BD franco-belges)
      if (invEdRes.status === 'fulfilled') {
        for (const u of invEdRes.value.coverUrls) enqueueExt(u, 'Inventaire (édition sœur)');
        for (const isbn of invEdRes.value.isbn13s.slice(0, 4)) {
          isbnsToProbe.add(isbn);
          if (!externalMetaByIsbn.has(isbn)) {
            const meta = toEditionMeta({ isbn13: isbn });
            if (meta) externalMetaByIsbn.set(isbn, meta);
          }
        }
      }

      // 2. Couvertures directes Tableau Comparatif (BnF / Inventaire / Google Books / Open Library)
      if (draftRes.status === 'fulfilled' && draftRes.value) {
        const draftMeta = toEditionMeta({
          isbn13: draftRes.value.isbn13,
          publisher: draftRes.value.publisher,
          collectionName: draftRes.value.collectionName,
          publishYear: draftRes.value.publishYear
        });
        for (const u of draftRes.value.coverCandidates) {
          enqueueExt(u, draftMeta ? `${draftMeta.lineageLabel} (catalogue)` : 'Catalogue externe', undefined, undefined, draftMeta);
        }
      }

      // 3. Résultats BnF par Titre + Auteur (filtrés par proximité titre — enrichis avec éditeur & collection)
      if (bnfRes.status === 'fulfilled') {
        for (const hit of bnfRes.value) {
          const hitText = `${hit.seriesName ?? ''} ${hit.title ?? ''}`.trim();
          const overlap = Math.max(
            tokenOverlapRatio(effectiveTitle, hitText),
            tokenOverlapRatio(fullSearchTitle, hitText)
          );
          if (overlap < 0.45 && !titleIsGeneric) continue;
          const hitMeta = toEditionMeta({
            isbn13: hit.isbn13,
            publisher: hit.publisher,
            collectionName: hit.collectionName,
            publishYear: hit.publishYear
          });
          if (hit.isbn13 && hitMeta) {
            const prev = externalMetaByIsbn.get(hit.isbn13);
            if (!prev || (!prev.publisher && hitMeta.publisher)) {
              externalMetaByIsbn.set(hit.isbn13, hitMeta);
            }
          }
          if (hit.coverUrl) {
            const yr = hit.publishYear ? ` (${hit.publishYear})` : '';
            enqueueExt(
              hit.coverUrl,
              hitMeta ? `${hitMeta.lineageLabel}${yr}` : `BnF (${hit.publisher || hit.isbn13 || 'catalogue'})`,
              undefined,
              undefined,
              hitMeta
            );
          }
          if (hit.isbn13 && isbnsToProbe.size < 6) isbnsToProbe.add(hit.isbn13);
        }
      }

      // 4. CDN Librairies (Amazon EU, Amazon Media, Eyrolles/Dilicom H1400, Open Library) sur tous les ISBNs connus/découverts
      for (const isbn of Array.from(isbnsToProbe).slice(0, 6)) {
        const isbnMeta = externalMetaByIsbn.get(isbn) ?? toEditionMeta({ isbn13: isbn });
        for (const cdn of this.coverService.buildIsbnCdnCandidates(isbn)) {
          const label = isbnMeta?.publisher
            ? `${isbnMeta.lineageLabel}${isbnMeta.publishYear ? ` (${isbnMeta.publishYear})` : ''}`
            : cdn.label;
          enqueueExt(cdn.url, label, cdn.minBytes, cdn.rejectExactBytes, isbnMeta);
        }
      }

      // 5. Apple Books / iTunes FR (gratuit), puis Google Books uniquement en dernier recours si < 3 pistes trouvées
      if (itunesRes.status === 'fulfilled') {
        for (const u of itunesRes.value) enqueueExt(u, 'Apple Books', undefined, undefined, null);
      }
      if (rawExternalQueue.length < 3 && this.connectors?.googleBooks.searchByTitleAndAuthor && fullSearchTitle) {
        const gbHits = await this.connectors.googleBooks
          .searchByTitleAndAuthor(fullSearchTitle, firstAuthor, 5)
          .catch(() => []);
        for (const hit of gbHits) {
          if (hit.coverUrl) {
            const gbMeta = toEditionMeta({
              isbn13: hit.isbn13,
              publisher: hit.publisher,
              publishYear: hit.publishYear
            });
            enqueueExt(
              hit.coverUrl,
              gbMeta ? `${gbMeta.lineageLabel} (Google Books)` : `Google Books (${hit.publisher || 'édition'})`,
              undefined,
              undefined,
              gbMeta
            );
          }
        }
      }

      // Vérification réelle + déduplication visuelle par empreinte perceptuelle dHash (consensus + meilleure résolution)
      const localCoverKeys = candidates
        .filter((c) => c.kind === 'local' && Boolean(c.coverKey))
        .map((c) => c.coverKey!);
      const verified = await this.coverService.deduplicateExternalCandidatesVisually(
        rawExternalQueue.slice(0, 22),
        localCoverKeys,
        12
      );

      for (const item of verified) {
        candidates.push({
          id: `ext_${crypto.createHash('md5').update(item.url).digest('hex').slice(0, 10)}`,
          kind: 'external',
          url: item.url,
          label: item.label,
          edition: item.edition ?? null
        });
      }
    }

    return candidates;
  }

  /**
   * Création manuelle d'un ouvrage inconnu (`source_origin = 'manual'`, zéro dépendance Inventaire.io).
   */
  createManualBook(input: {
    libraryId: string;
    userId: string;
    isAdmin?: boolean;
    isbn13?: string;
    title: string;
    authors: string[];
    scriptwriters?: string[];
    illustrators?: string[];
    colorists?: string[];
    seriesName?: string | null;
    seriesId?: string | null;
    volumeNumber?: number | null;
    volumeLabel?: string | null;
    oneShot: boolean;
    expandSeries: boolean;
    isIntegral: boolean;
    includedVolumes: string[];
    publisher?: string | null;
    publishYear?: string | null;
    pageCount?: number | null;
    mainCategory?: BookMainCategory;
    genres: string[];
    coverKey?: string | null;
    ownershipStatus: OwnershipStatus;
  }): { book: BookView; enqueuedSeriesExpandJobId: string | null } {
    const now = new Date().toISOString();
    const cleanTitle = input.title.trim();
    const normTitle = normalizeTextKey(cleanTitle);
    const cleanIsbn13 = input.isbn13 ? isbnUtil.normalizeToIsbn13(input.isbn13) : null;

    let enqueuedSeriesExpandJobId: string | null = null;
    let savedBookId = '';

    this.db.transaction(() => {
      // Si ISBN déjà présent dans le Catalogue Central (ou dans ce foyer), on le réutilise proprement
      const existingByIsbn = cleanIsbn13 ? this.catalogRepo.findBookByIsbn13(cleanIsbn13, input.libraryId) : null;
      const isPrivateManual = !input.isAdmin;

      let resolvedSeriesId: string | null = null;
      if (!input.oneShot) {
        if (input.seriesId) {
          const foundSeries = this.catalogRepo.findSeriesById(input.seriesId);
          resolvedSeriesId =
            foundSeries && (!foundSeries.private_library_id || foundSeries.private_library_id === input.libraryId)
              ? foundSeries.id
              : null;
        } else if (input.seriesName?.trim()) {
          const cleanSerName = input.seriesName.trim();
          const normSerKey = normalizeTextKey(cleanSerName);
          const existingAccessible = normSerKey
            ? (this.catalogRepo.findSeriesByKeyAndSignature(normSerKey, '', input.libraryId) ??
              this.catalogRepo.findSeriesByAliasOrName(normSerKey, input.libraryId)[0] ??
              null)
            : null;
          if (existingAccessible) {
            resolvedSeriesId = existingAccessible.id;
          } else if (isPrivateManual && normSerKey) {
            const createdPrivSeries = this.catalogRepo.createSeries({
              id: `ser_${crypto.randomBytes(6).toString('hex')}`,
              franchiseId: null,
              canonicalName: cleanSerName,
              normalizedKey: normSerKey,
              editionSignature: '',
              aliases: [],
              primaryAuthors: input.authors.slice(0, 6),
              wikidataQid: null,
              bnfEnsembleIds: [],
              privateLibraryId: input.libraryId,
              now
            });
            resolvedSeriesId = createdPrivSeries.id;
          } else {
            const { series } = this.seriesGraphService.resolveOrCreateSeriesCut({
              seriesName: cleanSerName,
              bookTitle: cleanTitle,
              volumeNumber: input.volumeNumber ?? null,
              isHorsSerie: false,
              isIntegral: input.isIntegral,
              pageCount: input.pageCount ?? null,
              publisher: input.publisher ?? null,
              mainCategory: input.mainCategory ?? null,
              authors: input.authors,
              now
            });
            resolvedSeriesId = series.id;
          }
        }
      }

      const parsedIncluded = input.isIntegral ? parseIncludedVolumeNumbers(input.includedVolumes) : [];
      const classification = classifyBookMetadata({
        title: cleanTitle,
        series: input.seriesName ?? undefined,
        publisher: input.publisher ?? undefined,
        rawSubjects: input.genres
      });

      const effectiveCategory = input.mainCategory ?? classification.mainCategory;
      const effectiveSubgenres = sanitizeSecondaryGenres(input.genres, effectiveCategory);

      const bookRow = existingByIsbn
        ? existingByIsbn
        : this.catalogRepo.upsertBookAutomatic({
            id: `bk_${crypto.randomBytes(6).toString('hex')}`,
            workCanonicalId: isPrivateManual
              ? `manual:priv:${input.libraryId}:${crypto.randomBytes(6).toString('hex')}`
              : cleanIsbn13
                ? `manual:isbn:${cleanIsbn13}`
                : `manual:${crypto.randomBytes(6).toString('hex')}`,
            seriesId: resolvedSeriesId,
            title: cleanTitle,
            normalizedTitle: normTitle,
            volumeNumber: input.volumeNumber ?? null,
            volumeLabel: input.volumeLabel?.trim() || (input.volumeNumber ? String(input.volumeNumber) : null),
            sortOrder: input.volumeNumber ?? null,
            isHorsSerie: false,
            isIntegral: input.isIntegral,
            includedVolumes: parsedIncluded,
            authors: input.authors,
            scriptwriters: input.scriptwriters ?? [],
            illustrators: input.illustrators ?? [],
            colorists: input.colorists ?? [],
            publisher: input.publisher?.trim() || null,
            collectionName: null,
            publishYear: input.publishYear?.trim() || null,
            pageCount: input.pageCount ?? null,
            description: null,
            language: 'fr',
            mainCategory: effectiveCategory,
            subgenres: effectiveSubgenres,
            coverKey: input.coverKey ?? null,
            wikidataQid: null,
            inventaireUri: null,
            sourceOrigin: 'manual',
            privateLibraryId: isPrivateManual ? input.libraryId : null,
            now
          });

      savedBookId = bookRow.id;

      if (cleanIsbn13) {
        this.catalogRepo.upsertBookEdition({
          isbn13: cleanIsbn13,
          bookId: bookRow.id,
          publisher: input.publisher?.trim() || null,
          collectionName: null,
          publishYear: input.publishYear?.trim() || null,
          pageCount: input.pageCount ?? null,
          coverKey: input.coverKey ?? null,
          source: 'manual',
          now
        });
      }

      if (resolvedSeriesId) {
        this.catalogRepo.recountSeriesVolumes(resolvedSeriesId, now);
      }

      if (input.ownershipStatus === 'owned' || input.ownershipStatus === 'wish') {
        this.libraryRepo.upsertLibraryBookStatusLww({
          libraryId: input.libraryId,
          bookId: bookRow.id,
          status: input.ownershipStatus,
          wishedByUserId: input.ownershipStatus === 'wish' ? input.userId : null,
          timestamp: now
        });
      }

      if (input.expandSeries && resolvedSeriesId) {
        const activeJob = this.jobRepo.findActiveJobByTypeAndPayloadKey('series_expand', resolvedSeriesId);
        if (activeJob) {
          enqueuedSeriesExpandJobId = activeJob.id;
        } else {
          const job = this.jobRepo.createJob({
            id: `job_${crypto.randomBytes(6).toString('hex')}`,
            type: 'series_expand',
            userId: input.userId,
            libraryId: input.libraryId,
            payload: { seriesId: resolvedSeriesId },
            progressTotal: 1,
            now
          });
          enqueuedSeriesExpandJobId = job.id;
        }
      }
    });

    if (enqueuedSeriesExpandJobId) {
      this.onJobEnqueued?.();
    }

    const detail = this.getBookDetail(input.libraryId, input.userId, savedBookId);
    this.activityService?.record({
      libraryId: input.libraryId,
      actorUserId: input.userId,
      actionType: 'book_created_manual',
      category: 'books',
      targetType: 'book',
      targetId: detail.book.id,
      targetLabel: detail.book.title,
      details: { status: input.ownershipStatus },
      now
    });
    return { book: detail.book, enqueuedSeriesExpandJobId };
  }

  /**
   * Remplace une fiche erronée ou manuelle dans le Foyer par le bon ouvrage identifié via son ISBN-13
   * ("Ce n'est pas le bon livre" / fusion d'une fiche manuelle retrouvée) :
   * - ne corrompt jamais l'ancien livre du Catalogue Central ;
   * - transfère statut foyer, états de lecture/notes perso de TOUS les membres du foyer,
   *   prêts actifs et réservations cadeaux anti-spoiler vers le nouveau livre ;
   * - applique éventuellement en Couche 3 les champs choisis par l'utilisateur (`overrides`) ;
   * - retire l'ancien livre du foyer et supprime proprement une ancienne fiche manuelle devenue orpheline.
   */
  async replaceBookInLibrary(input: {
    libraryId: string;
    userId: string;
    oldBookId: string;
    targetIsbn13: string;
    overrides?: LibraryBookOverrides;
    deleteOrphanManual?: boolean;
  }): Promise<{ oldBookId: string; book: BookView }> {
    const oldBook = this.catalogRepo.findAccessibleBookById(input.oldBookId, input.libraryId);
    if (!oldBook) {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'Ouvrage d’origine introuvable.');
    }

    const oldLib = this.libraryRepo.findLibraryBook(input.libraryId, input.oldBookId);
    const targetStatus: 'owned' | 'wish' =
      oldLib && !oldLib.deleted_at && oldLib.status === 'wish' ? 'wish' : 'owned';

    const cleanTargetIsbn = isbnUtil.normalizeToIsbn13(input.targetIsbn13);
    if (!cleanTargetIsbn) {
      throw new AppError(400, 'INVALID_ISBN', 'ISBN-13 cible invalide.');
    }

    // Si la fiche manuelle d'origine portait déjà cet ISBN-13 en `book_editions`, on la détache temporairement
    // pour que `resolveIsbns` ingère la véritable fiche du Catalogue Central (et on restaure en cas d'échec).
    const detachedManualEdition =
      oldBook.source_origin === 'manual'
        ? this.catalogRepo.detachManualEdition(cleanTargetIsbn, oldBook.id)
        : null;

    let newBook: BookView | null = null;
    try {
      const resolved = await this.ingestionService.resolveIsbns({
        rawIsbns: [cleanTargetIsbn],
        channel: 'manual_isbn',
        action: targetStatus,
        userId: input.userId,
        libraryId: input.libraryId,
        skipActivityLog: true
      });
      newBook = resolved.results[0]?.book ?? null;
    } catch (err) {
      if (detachedManualEdition) {
        this.catalogRepo.upsertBookEdition({
          isbn13: detachedManualEdition.isbn13,
          bookId: detachedManualEdition.book_id,
          publisher: detachedManualEdition.publisher,
          collectionName: detachedManualEdition.collection_name,
          publishYear: detachedManualEdition.publish_year,
          pageCount: detachedManualEdition.page_count,
          coverKey: detachedManualEdition.cover_key,
          source: detachedManualEdition.source,
          now: detachedManualEdition.created_at
        });
      }
      throw err;
    }

    if (!newBook) {
      if (detachedManualEdition) {
        this.catalogRepo.upsertBookEdition({
          isbn13: detachedManualEdition.isbn13,
          bookId: detachedManualEdition.book_id,
          publisher: detachedManualEdition.publisher,
          collectionName: detachedManualEdition.collection_name,
          publishYear: detachedManualEdition.publish_year,
          pageCount: detachedManualEdition.page_count,
          coverKey: detachedManualEdition.cover_key,
          source: detachedManualEdition.source,
          now: detachedManualEdition.created_at
        });
      }
      throw new AppError(404, 'REPLACEMENT_BOOK_NOT_FOUND', 'Impossible de résoudre le nouvel ISBN sélectionné.');
    }

    if (newBook.id !== input.oldBookId) {
      const now = new Date().toISOString();
      this.db.transaction(() => {
        this.transferBookHouseholdDataInTx({
          libraryId: input.libraryId,
          userId: input.userId,
          fromBookId: input.oldBookId,
          toBookId: newBook!.id,
          targetStatus,
          wishedByUserId: oldLib?.wished_by_user_id ?? null,
          now
        });

        // Supprimer proprement l'ancienne fiche manuelle devenue orpheline (zéro doublon)
        if (oldBook.source_origin === 'manual' && input.deleteOrphanManual !== false) {
          this.catalogRepo.deleteOrphanManualBook(input.oldBookId, now);
        }
      });
    }

    // Appliquer les éventuelles surcharges Couche 3 choisies par l'utilisateur lors de la comparaison/fusion
    if (input.overrides && Object.keys(input.overrides).length > 0) {
      this.updateBookOverrides(input.libraryId, input.userId, newBook.id, input.overrides, {
        skipActivityLog: true
      });
    }

    const detail = this.getBookDetail(input.libraryId, input.userId, newBook.id);
    this.activityService?.record({
      libraryId: input.libraryId,
      actorUserId: input.userId,
      actionType: 'book_replaced',
      category: 'books',
      targetType: 'book',
      targetId: detail.book.id,
      targetLabel: detail.book.title,
      details: { previousTitle: oldBook.title }
    });
    return { oldBookId: input.oldBookId, book: detail.book };
  }

  /**
   * Helper interne DRY exécuté dans une transaction SQLite : transfère prêts, réservation cadeau wishlist
   * et états de lecture de tous les membres du foyer de `fromBookId` vers `toBookId`, puis retire `fromBookId` du foyer.
   */
  private transferBookHouseholdDataInTx(params: {
    libraryId: string;
    userId: string;
    fromBookId: string;
    toBookId: string;
    targetStatus: OwnershipStatus;
    wishedByUserId?: string | null;
    now: string;
  }): void {
    const householdUserIds = new Set<string>([
      params.userId,
      ...this.libraryRepo.listMembers(params.libraryId).map((m) => m.user_id)
    ]);

    if (params.targetStatus !== 'none') {
      this.libraryRepo.upsertLibraryBookStatusLww({
        libraryId: params.libraryId,
        bookId: params.toBookId,
        status: params.targetStatus,
        wishedByUserId: params.targetStatus === 'wish' ? (params.wishedByUserId ?? params.userId) : null,
        timestamp: params.now
      });
    }

    // Transférer un éventuel prêt actif vers le livre conservé
    this.loanRepo.transferActiveLoans(params.libraryId, params.fromBookId, params.toBookId, params.now);

    // Transférer une éventuelle réservation cadeau anti-spoiler sur la wishlist
    if (params.targetStatus === 'wish') {
      this.socialRepo?.transferReservationForBook(params.libraryId, params.fromBookId, params.toBookId);
    }

    // Transférer l'état de lecture individuel de TOUS les membres du foyer (sans écraser un état déjà saisi)
    for (const oldReading of this.readingRepo.listByBook(params.fromBookId)) {
      if (!householdUserIds.has(oldReading.user_id)) continue;
      const existingNewReading = this.readingRepo.findByUserAndBook(oldReading.user_id, params.toBookId);
      const hasOldData =
        oldReading.status !== 'none' || oldReading.rating > 0 || oldReading.notes.trim().length > 0;
      if (!hasOldData) continue;

      if (!existingNewReading) {
        this.readingRepo.upsertReadingState({
          userId: oldReading.user_id,
          bookId: params.toBookId,
          status: oldReading.status,
          rating: oldReading.rating,
          notes: oldReading.notes,
          timestamp: params.now
        });
      } else {
        // Complète les champs vides de la fiche conservée sans jamais écraser les saisies existantes
        const nextStatus = existingNewReading.status !== 'none' ? existingNewReading.status : oldReading.status;
        const nextRating = existingNewReading.rating > 0 ? existingNewReading.rating : oldReading.rating;
        const mergedNotes =
          existingNewReading.notes.trim() && oldReading.notes.trim() && existingNewReading.notes.trim() !== oldReading.notes.trim()
            ? `${existingNewReading.notes.trim()}\n---\n${oldReading.notes.trim()}`
            : existingNewReading.notes.trim() || oldReading.notes.trim();
        if (
          nextStatus !== existingNewReading.status ||
          nextRating !== existingNewReading.rating ||
          mergedNotes !== existingNewReading.notes
        ) {
          this.readingRepo.upsertReadingState({
            userId: oldReading.user_id,
            bookId: params.toBookId,
            status: nextStatus,
            rating: nextRating,
            notes: mergedNotes,
            timestamp: params.now
          });
        }
      }
    }

    // Retirer l'ancien livre du foyer (Couche 3)
    this.libraryRepo.upsertLibraryBookStatusLww({
      libraryId: params.libraryId,
      bookId: params.fromBookId,
      status: 'none',
      timestamp: params.now
    });
  }

  /**
   * Fusionne deux tomes / livres en un seul pour ce foyer (Couche 3 — zéro impact sur le Catalogue Central des autres foyers).
   * - Consolide le statut (`owned` > `wish` > `none`), transfère prêts, réservation cadeau et lectures de tous les membres.
   * - Masque le doublon de sa série pour ce foyer (`hiddenSeriesIds`) et supprime la fiche manuelle si orpheline.
   * - Applique les choix champ par champ de la modale de comparaison en Couche 3 sur la fiche conservée.
   */
  mergeBooksForLibrary(input: {
    libraryId: string;
    userId: string;
    keepBookId: string;
    dropBookId: string;
    overrides?: LibraryBookOverrides;
  }): { keepBookId: string; dropBookId: string; book: BookView } {
    const keepBookId = input.keepBookId.trim();
    const dropBookId = input.dropBookId.trim();
    if (!keepBookId || !dropBookId || keepBookId === dropBookId) {
      throw new AppError(400, 'MERGE_BOOKS_INVALID', 'Sélectionnez deux tomes distincts à fusionner.');
    }

    const keepBook = this.catalogRepo.findAccessibleBookById(keepBookId, input.libraryId);
    const dropBook = this.catalogRepo.findAccessibleBookById(dropBookId, input.libraryId);
    if (!keepBook || !dropBook) {
      throw new AppError(404, 'BOOK_NOT_FOUND', 'L’un des ouvrages à fusionner est introuvable.');
    }

    const keepLib = this.libraryRepo.findLibraryBook(input.libraryId, keepBookId);
    const dropLib = this.libraryRepo.findLibraryBook(input.libraryId, dropBookId);
    const keepOv = parseOverrides(keepLib?.overrides_json);
    const dropOv = parseOverrides(dropLib?.overrides_json);

    const keepStatus: OwnershipStatus = keepLib && !keepLib.deleted_at ? keepLib.status : 'none';
    const dropStatus: OwnershipStatus = dropLib && !dropLib.deleted_at ? dropLib.status : 'none';

    const targetStatus: OwnershipStatus =
      keepStatus === 'owned' || dropStatus === 'owned'
        ? 'owned'
        : keepStatus === 'wish' || dropStatus === 'wish'
          ? 'wish'
          : 'none';
    const wishedByUserId =
      keepStatus === 'wish'
        ? (keepLib?.wished_by_user_id ?? input.userId)
        : dropStatus === 'wish'
          ? (dropLib?.wished_by_user_id ?? input.userId)
          : null;

    const seriesIdsToHide = new Set<string>(dropOv.hiddenSeriesIds ?? []);
    for (const sid of [dropBook.series_id, dropOv.seriesId, keepBook.series_id, keepOv.seriesId, input.overrides?.seriesId]) {
      if (sid && typeof sid === 'string' && sid.trim()) {
        seriesIdsToHide.add(sid.trim());
      }
    }

    const now = new Date().toISOString();
    this.db.transaction(() => {
      this.transferBookHouseholdDataInTx({
        libraryId: input.libraryId,
        userId: input.userId,
        fromBookId: dropBookId,
        toBookId: keepBookId,
        targetStatus,
        wishedByUserId,
        now
      });

      // Masque le doublon des séries concernées pour ce foyer (y compris onglet "Non possédés")
      if (seriesIdsToHide.size > 0) {
        const nextDropOverrides: LibraryBookOverrides = {
          ...dropOv,
          hiddenSeriesIds: Array.from(seriesIdsToHide)
        };
        if (nextDropOverrides.seriesId && seriesIdsToHide.has(nextDropOverrides.seriesId)) {
          delete nextDropOverrides.seriesId;
        }
        this.libraryRepo.setLibraryBookOverrides(input.libraryId, dropBookId, nextDropOverrides, now);
      }

      // S'assurer que le livre conservé n'est pas masqué de sa série cible
      const targetSeriesId = input.overrides?.seriesId ?? keepOv.seriesId ?? keepBook.series_id;
      if (targetSeriesId && (keepOv.hiddenSeriesIds ?? []).includes(targetSeriesId)) {
        this.libraryRepo.setLibraryBookOverrides(
          input.libraryId,
          keepBookId,
          {
            ...keepOv,
            hiddenSeriesIds: (keepOv.hiddenSeriesIds ?? []).filter((id) => id !== targetSeriesId)
          },
          now
        );
      }

      // Si le doublon était une fiche manuelle privée orpheline, la supprimer proprement
      if (dropBook.source_origin === 'manual') {
        this.catalogRepo.deleteOrphanManualBook(dropBookId, now);
      }
    });

    if (input.overrides && Object.keys(input.overrides).length > 0) {
      this.updateBookOverrides(input.libraryId, input.userId, keepBookId, input.overrides, {
        skipActivityLog: true
      });
    }

    // Signal collectif passif pour les doublons publics (toujours soumis au digeste Admin, jamais auto)
    if (!keepBook.private_library_id && !dropBook.private_library_id) {
      this.collectiveService?.recordSignal({
        libraryId: input.libraryId,
        userId: input.userId,
        targetType: 'book',
        targetId: dropBookId,
        actionType: 'merge_books',
        payload: { keepBookId, dropBookId }
      });
    }

    const detail = this.getBookDetail(input.libraryId, input.userId, keepBookId);
    this.activityService?.record({
      libraryId: input.libraryId,
      actorUserId: input.userId,
      actionType: 'book_merged',
      category: 'books',
      targetType: 'book',
      targetId: detail.book.id,
      targetLabel: detail.book.title,
      details: { droppedTitle: dropBook.title },
      now
    });
    return { keepBookId, dropBookId, book: detail.book };
  }
}
