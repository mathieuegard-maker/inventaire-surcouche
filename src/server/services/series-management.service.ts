// src/server/services/series-management.service.ts
// Service métier Séries (Franchise -> Découpages, enrichissement à la demande, rattachement/fusion Couche 3, exclusion) & Profil Auteur.

import crypto from 'node:crypto';
import {
  annotateIntegralCoverage,
  formatIncludedVolumeNumbers,
  formatIntegralRangeLabel,
  parseIncludedVolumeNumbers
} from '../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import {
  cleanSeriesName,
  cleanTitle,
  extractFranchiseBaseName,
  isCompatibleSeriesName,
  isGenericVolumeTitle,
  matchesAuthorName,
  normalizeTextKey
} from '../../shared/bibliographic/text-normalize.util';
import type { BookView, LibraryBookOverrides, SeriesView } from '../../shared/types/domain.types';
import { runWithCacheBypass } from '../connectors/request-priority';
import type { BibliographicConnectors } from '../connectors/types';
import type { DatabaseAdapter } from '../db/database.adapter';
import type { BookRow, CatalogRepository, SeriesRow } from '../repositories/catalog.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { LoanRepository } from '../repositories/loan.repo';
import { NotificationRepository } from '../repositories/notification.repo';
import type { ReadingRepository } from '../repositories/reading.repo';
import type { ComparisonTableService } from './acquisition/comparison-table.service';
import type { IngestionService } from './acquisition/ingestion.service';
import type { SeriesExpansionReport, SeriesGraphService } from './acquisition/series-graph.service';
import type { CollectiveService } from './collective.service';
import { buildActivityItems, type HouseholdActivityService } from './household-activity.service';
import { mapLoanRowToView } from './loan.service';
import { AppError } from '../middleware/error.middleware';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import { parseJsonStringArray as parseJsonArray, parseOverrides } from '../utils/server-helpers.util';

export interface SeriesDetailPayload {
  series: SeriesView;
  franchiseName: string | null;
  siblingCuts: SeriesView[];
  books: BookView[];
}

export interface AuthorExternalSeriesHit {
  seriesName: string;
  normalizedKey: string;
  sampleIsbn13: string;
  volumesCount: number;
  sampleTitles: string[];
  coverUrl: string | null;
  source: string;
}

export interface AuthorExternalBookHit {
  isbn13: string;
  title: string;
  authors: string[];
  publisher: string | null;
  publishYear: string | null;
  coverUrl: string | null;
  source: string;
}

export interface AuthorDetailPayload {
  authorName: string;
  series: SeriesView[];
  books: BookView[];
  externalSeries: AuthorExternalSeriesHit[];
  externalBooks: AuthorExternalBookHit[];
}

export class SeriesManagementService {
  private readonly db: DatabaseAdapter;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly loanRepo: LoanRepository;
  private readonly readingRepo: ReadingRepository;
  private readonly notificationRepo: NotificationRepository;
  private readonly ingestionService: IngestionService;
  private readonly seriesGraphService: SeriesGraphService;
  private readonly comparisonService?: ComparisonTableService;
  private readonly connectors?: BibliographicConnectors;
  private readonly jobRepo?: JobRepository;
  private readonly collectiveService?: CollectiveService;
  private readonly activityService?: HouseholdActivityService;
  private readonly onJobEnqueued?: () => void;
  private readonly onJobChanged?: (row: BackgroundJobRow | null) => void;

  constructor(deps: {
    db: DatabaseAdapter;
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    loanRepo: LoanRepository;
    readingRepo: ReadingRepository;
    notificationRepo?: NotificationRepository;
    ingestionService: IngestionService;
    seriesGraphService: SeriesGraphService;
    comparisonService?: ComparisonTableService;
    connectors?: BibliographicConnectors;
    jobRepo?: JobRepository;
    collectiveService?: CollectiveService;
    activityService?: HouseholdActivityService;
    onJobEnqueued?: () => void;
    onJobChanged?: (row: BackgroundJobRow | null) => void;
  }) {
    this.db = deps.db;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.loanRepo = deps.loanRepo;
    this.readingRepo = deps.readingRepo;
    this.notificationRepo = deps.notificationRepo ?? new NotificationRepository(deps.db);
    this.ingestionService = deps.ingestionService;
    this.seriesGraphService = deps.seriesGraphService;
    this.comparisonService = deps.comparisonService;
    this.connectors = deps.connectors;
    this.jobRepo = deps.jobRepo;
    this.collectiveService = deps.collectiveService;
    this.activityService = deps.activityService;
    this.onJobEnqueued = deps.onJobEnqueued;
    this.onJobChanged = deps.onJobChanged;
  }

  private buildBookViewsForSeries(libraryId: string, userId: string, seriesId: string): BookView[] {
    const catalogBooks = this.catalogRepo.listBooksBySeriesId(seriesId, libraryId);
    const seenIds = new Set(catalogBooks.map((b) => b.id));

    // Inclut aussi les livres rattachés à cette série uniquement en Couche 3 Foyer (`overrides_json.seriesId`,
    // y compris les tomes non possédés `status = 'none'` déplacés lors d'une fusion de séries).
    const overrideLibRows = this.libraryRepo.listLibraryBooksWithOverrides(libraryId);
    for (const lr of overrideLibRows) {
      if (seenIds.has(lr.book_id)) continue;
      const ov = parseOverrides(lr.overrides_json);
      if (!ov.oneShotForced && ov.seriesId === seriesId) {
        const br = this.catalogRepo.findAccessibleBookById(lr.book_id, libraryId);
        if (br) {
          catalogBooks.push(br);
          seenIds.add(br.id);
        }
      }
    }

    const activeLoans = this.loanRepo.listActiveLoans(libraryId);
    const loanByBookId = new Map(activeLoans.map((l) => [l.book_id, mapLoanRowToView(l)]));

    const readingRows = this.readingRepo.listByUser(userId);
    const readingByBookId = new Map(
      readingRows.map((r) => [
        r.book_id,
        { status: r.status, rating: r.rating, notes: r.notes, updatedAt: r.updated_at }
      ])
    );

    const coherentCoverByBookId = this.ingestionService.computeSeriesCoherentCoverMap(seriesId, libraryId);

    const views: BookView[] = [];
    for (const bookRow of catalogBooks) {
      const libRow = this.libraryRepo.findLibraryBook(libraryId, bookRow.id);
      const ov = parseOverrides(libRow?.overrides_json);

      // Exclure si one-shot forcé, rattaché ailleurs en Couche 3, ou explicitement masqué de cette série
      if (ov.oneShotForced) continue;
      if (ov.seriesId && ov.seriesId !== seriesId) continue;
      if ((ov.hiddenSeriesIds ?? []).includes(seriesId)) continue;

      const merged = this.ingestionService.buildMergedBookView(bookRow, libRow, {
        coherentCoverKey: coherentCoverByBookId.get(bookRow.id) ?? null
      });
      merged.activeLoan = loanByBookId.get(bookRow.id) ?? null;
      merged.readingState = readingByBookId.get(bookRow.id) ?? null;
      views.push(merged);
    }

    const annotated = annotateIntegralCoverage(views, views);
    return annotated.sort((a, b) => {
      const sa = a.sortOrder ?? a.volumeNumber ?? 999999;
      const sb = b.sortOrder ?? b.volumeNumber ?? 999999;
      if (sa !== sb) return sa - sb;
      return a.title.localeCompare(b.title, 'fr');
    });
  }

  private buildSeriesSummary(libraryId: string, userId: string, sRow: SeriesRow): {
    view: SeriesView;
    books: BookView[];
  } {
    const books = this.buildBookViewsForSeries(libraryId, userId, sRow.id);
    const unitaryBooks = books.filter((b) => !b.isIntegral);
    const progressPool = unitaryBooks.length > 0 ? unitaryBooks : books;
    const ownedCount = progressPool.filter(
      (b) => b.ownershipStatus === 'owned' || Boolean(b.ownedViaIntegral)
    ).length;
    const coverBook =
      books.find((b) => !b.isIntegral && b.ownershipStatus === 'owned' && b.coverUrl) ??
      books.find((b) => b.ownershipStatus === 'owned' && b.coverUrl) ??
      books.find((b) => !b.isIntegral && b.coverUrl) ??
      books.find((b) => b.coverUrl);

    return {
      view: {
        id: sRow.id,
        franchiseId: sRow.franchise_id,
        canonicalName: sRow.canonical_name,
        editionSignature: sRow.edition_signature || null,
        aliases: parseJsonArray(sRow.aliases_json),
        primaryAuthors: parseJsonArray(sRow.primary_authors_json),
        wikidataQid: sRow.wikidata_qid,
        isCompleteExpanded: sRow.is_complete_expanded === 1,
        knownVolumesCount: unitaryBooks.length > 0 ? unitaryBooks.length : Math.max(sRow.known_volumes_count, books.length),
        ownedCount,
        coverUrl: coverBook?.coverUrl ?? null,
        updatedAt: sRow.updated_at
      },
      books
    };
  }

  getSeriesDetail(libraryId: string, userId: string, seriesId: string): SeriesDetailPayload {
    const sRow = this.catalogRepo.findSeriesById(seriesId);
    if (!sRow || (sRow.private_library_id && sRow.private_library_id !== libraryId)) {
      throw new AppError(404, 'SERIES_NOT_FOUND', 'Série introuvable.');
    }

    const { view, books } = this.buildSeriesSummary(libraryId, userId, sRow);
    const franchise = sRow.franchise_id ? this.catalogRepo.findFranchiseById(sRow.franchise_id) : null;

    const siblingCuts: SeriesView[] = [];
    if (franchise) {
      const cuts = this.catalogRepo.findSeriesByFranchiseId(franchise.id, libraryId);
      for (const cut of cuts) {
        if (cut.id === sRow.id) continue;
        siblingCuts.push(this.buildSeriesSummary(libraryId, userId, cut).view);
      }
    }

    return {
      series: view,
      franchiseName: franchise?.canonical_name ?? null,
      siblingCuts,
      books
    };
  }

  async expandSeriesNow(
    libraryId: string,
    userId: string,
    seriesId: string
  ): Promise<{ report: SeriesExpansionReport; detail: SeriesDetailPayload }> {
    const sRow = this.catalogRepo.findSeriesById(seriesId);
    if (!sRow) {
      throw new AppError(404, 'SERIES_NOT_FOUND', 'Série introuvable.');
    }

    const report = await runWithCacheBypass(async () => {
      const now = new Date().toISOString();
      // 1. Recenser TOUS les livres visibles de cette série pour ce foyer (Catalogue + rattachés Couche 3 après fusion)
      const catalogBooks = this.catalogRepo.listBooksBySeriesId(seriesId, libraryId);
      const bookById = new Map<string, BookRow>(catalogBooks.map((b) => [b.id, b]));
      const activeLibRows = this.libraryRepo.listLibraryBooks(libraryId);
      const overrideLibRows = this.libraryRepo.listLibraryBooksWithOverrides(libraryId);
      const libRowByBookId = new Map(activeLibRows.map((lr) => [lr.book_id, lr]));
      for (const lr of overrideLibRows) libRowByBookId.set(lr.book_id, lr);
      const layer3AttachedBooks: BookRow[] = [];

      for (const lr of overrideLibRows) {
        const ov = parseOverrides(lr.overrides_json);
        if (!ov.oneShotForced && ov.seriesId === seriesId && !(ov.hiddenSeriesIds ?? []).includes(seriesId)) {
          if (!bookById.has(lr.book_id)) {
            const br = this.catalogRepo.findAccessibleBookById(lr.book_id, libraryId);
            if (br) {
              bookById.set(br.id, br);
              layer3AttachedBooks.push(br);
            }
          }
        }
      }

      const activeBooks = Array.from(bookById.values()).filter((b) => {
        const lr = libRowByBookId.get(b.id);
        const ov = parseOverrides(lr?.overrides_json);
        if (ov.oneShotForced) return false;
        if (ov.seriesId && ov.seriesId !== seriesId) return false;
        if ((ov.hiddenSeriesIds ?? []).includes(seriesId)) return false;
        return true;
      });

      // 2. Re-seed Phase 2 depuis jusqu'à 4 ISBN-13 représentatifs (début, milieu, fin + fusion Couche 3)
      //    en contournant le cache SQLite afin de redécouvrir tout ensemble BnF (460$3) ou Q-ID Wikidata manquant.
      if (this.comparisonService && activeBooks.length > 0) {
        const unitaryCandidates = activeBooks
          .filter((b) => b.is_integral === 0)
          .map((b) => {
            const lr = libRowByBookId.get(b.id);
            const isTracked = Boolean(lr && !lr.deleted_at && (lr.status === 'owned' || lr.status === 'wish'));
            const isFromLayer3 = b.series_id !== seriesId;
            const editions = this.catalogRepo.listEditionsByBookId(b.id);
            const isbn13 = editions[0]?.isbn13 ?? null;
            return { book: b, isTracked, isFromLayer3, isbn13 };
          })
          .filter(
            (entry): entry is { book: BookRow; isTracked: boolean; isFromLayer3: boolean; isbn13: string } =>
              Boolean(entry.isbn13)
          );

        const chosenIsbns: string[] = [];
        const seenIsbns = new Set<string>();
        const pushIsbn = (isbn: string) => {
          if (!seenIsbns.has(isbn) && chosenIsbns.length < 4) {
            seenIsbns.add(isbn);
            chosenIsbns.push(isbn);
          }
        };

        const layer3Tracked = unitaryCandidates.filter((c) => c.isFromLayer3 && c.isTracked);
        if (layer3Tracked.length > 0) pushIsbn(layer3Tracked[0].isbn13);

        const trackedSorted = unitaryCandidates
          .filter((c) => c.isTracked)
          .sort((a, b) => (a.book.volume_number ?? 9999) - (b.book.volume_number ?? 9999));
        if (trackedSorted.length > 0) {
          pushIsbn(trackedSorted[0].isbn13);
          if (trackedSorted.length >= 3) {
            pushIsbn(trackedSorted[Math.floor(trackedSorted.length / 2)].isbn13);
          }
          pushIsbn(trackedSorted[trackedSorted.length - 1].isbn13);
        }

        if (chosenIsbns.length < 2) {
          const allSorted = [...unitaryCandidates].sort(
            (a, b) => (a.book.volume_number ?? 9999) - (b.book.volume_number ?? 9999)
          );
          if (allSorted.length > 0) {
            pushIsbn(allSorted[0].isbn13);
            pushIsbn(allSorted[allSorted.length - 1].isbn13);
          }
        }

        for (const isbn13 of chosenIsbns) {
          try {
            const draft = await this.comparisonService.collectAndArbitrate(isbn13);
            if (!draft) continue;
            const seriesMatches = !draft.seriesName || isCompatibleSeriesName(draft.seriesName, sRow.canonical_name);
            if (!seriesMatches) continue;
            if (draft.bnfEnsembleId || draft.wikidataSeriesQid || draft.authors.length > 0) {
              this.catalogRepo.mergeSeriesMetadataAutomatic(seriesId, {
                bnfEnsembleId: draft.bnfEnsembleId ?? null,
                wikidataQid: draft.wikidataSeriesQid ?? null,
                authors: draft.authors,
                now
              });
            }
          } catch {
            // continue sur les autres graines
          }
        }
      }

      // 3. Relance complète Phase 3 (données fraîches, pagination BnF complète, 30 sondages de trous, graines Couche 3 incluses)
      return this.seriesGraphService.expandSeriesByGraph(seriesId, {
        forceRefresh: true,
        extraSeedBooks: layer3AttachedBooks
      });
    });

    if (report.incompleteVolumeCount > 0 && this.jobRepo) {
      const now = new Date().toISOString();
      const existing = this.jobRepo.findActiveJobByTypeAndPayloadKey('series_enrich_volumes', seriesId);
      if (!existing) {
        const created = this.jobRepo.createJob({
          id: `job_${crypto.randomBytes(6).toString('hex')}`,
          type: 'series_enrich_volumes',
          userId,
          libraryId,
          payload: { seriesId, priority: 'high' },
          progressTotal: report.incompleteVolumeCount,
          now
        });
        this.onJobChanged?.(created);
        this.onJobEnqueued?.();
      } else if (existing.status === 'pending') {
        const promoted = this.jobRepo.promotePendingJobPriority(existing.id, now);
        this.onJobChanged?.(promoted);
        this.onJobEnqueued?.();
      }
    }
    const detail = this.getSeriesDetail(libraryId, userId, seriesId);
    return { report, detail };
  }

  /**
   * Crée ou rattache une œuvre Intégrale DISTINCTE dans une série SANS JAMAIS écraser un tome unitaire existant.
   * Vérifie d'abord si une intégrale correspondante existe déjà en base ou à la BnF pour rapatrier son ISBN et sa couverture.
   */
  async createOrLinkIntegralForSeries(input: {
    libraryId: string;
    userId: string;
    isAdmin?: boolean;
    seriesId: string;
    includedVolumes: string[];
    title?: string;
    isbn13?: string;
    ownershipStatus?: 'owned' | 'wish' | 'none';
    skipActivityLog?: boolean;
  }): Promise<{ book: BookView; matchedExisting: boolean; matchedBnfIsbn: string | null }> {
    const series = this.catalogRepo.findSeriesById(input.seriesId);
    if (!series) {
      throw new AppError(404, 'SERIES_NOT_FOUND', 'Série introuvable.');
    }

    const vols = parseIncludedVolumeNumbers(input.includedVolumes);
    if (vols.length === 0) {
      throw new AppError(400, 'INVALID_INCLUDED_VOLUMES', 'Indiquez au moins un numéro de tome inclus (ex. 1-3).');
    }

    const now = new Date().toISOString();
    const targetSig = vols.join(',');
    const cleanInputIsbn = input.isbn13 ? isbnUtil.normalizeToIsbn13(input.isbn13) : null;

    // 1. Chercher une intégrale déjà existante dans cette série (par ISBN ou même plage de tomes)
    const seriesBooks = this.catalogRepo.listBooksBySeriesId(series.id, input.libraryId);
    let targetBook =
      (cleanInputIsbn ? this.catalogRepo.findBookByIsbn13(cleanInputIsbn, input.libraryId) : null) ??
      seriesBooks.find((b) => {
        if (b.is_integral !== 1) return false;
        const existingVols = parseIncludedVolumeNumbers(parseJsonArray(b.included_volumes_json));
        return existingVols.length > 0 && existingVols.join(',') === targetSig;
      }) ??
      null;

    // Garde-fou : ne JAMAIS réutiliser/écraser un tome unitaire !
    if (targetBook && targetBook.is_integral !== 1) {
      targetBook = null;
    }

    const matchedExisting = Boolean(targetBook);
    let matchedBnfIsbn: string | null = cleanInputIsbn;
    let bnfMatchTitle: string | null = null;
    let bnfAuthors: string[] = [];
    let bnfPublisher: string | null = null;
    let bnfYear: string | null = null;
    let bnfPages: number | null = null;

    // 2. Si absente en base, interroger BnF Intégrales pour rapatrier ISBN & métadonnées officielles
    if (!targetBook && !matchedBnfIsbn && this.connectors?.bnf.searchSeriesIntegrals) {
      try {
        const bnfIntegrals = await this.connectors.bnf.searchSeriesIntegrals(series.canonical_name, 20);
        const exactMatch =
          bnfIntegrals.find((it) => (it.includedVolumes ?? []).join(',') === targetSig) ??
          bnfIntegrals.find((it) => {
            const iv = it.includedVolumes ?? [];
            return iv.length > 0 && vols.every((v) => iv.includes(v));
          });
        if (exactMatch) {
          matchedBnfIsbn = exactMatch.isbn13s[0] ?? null;
          bnfMatchTitle = exactMatch.title;
          bnfAuthors = exactMatch.authors;
          bnfPublisher = exactMatch.publisher ?? null;
          bnfYear = exactMatch.publishYear ?? null;
          bnfPages = exactMatch.pageCount ?? null;
        }
      } catch {
        // continue sans BnF
      }
    }

    // 3. Créer la nouvelle fiche œuvre Intégrale distincte si nécessaire
    if (!targetBook) {
      const formattedRange = formatIncludedVolumeNumbers(vols);
      const effectiveTitle =
        input.title?.trim() ||
        bnfMatchTitle ||
        `${series.canonical_name} — Intégrale (${formattedRange})`;
      const primaryAuthors = parseJsonArray(series.primary_authors_json);
      const firstUnitary = seriesBooks.find((b) => b.is_integral === 0);
      const volumeLabel = formatIntegralRangeLabel(vols);

      targetBook = this.catalogRepo.upsertBookAutomatic({
        id: `bk_${crypto.randomBytes(6).toString('hex')}`,
        workCanonicalId: `ser:${series.id}:int:${vols.join('-')}:${crypto.randomBytes(3).toString('hex')}`,
        seriesId: series.id,
        title: effectiveTitle,
        normalizedTitle: normalizeTextKey(effectiveTitle),
        volumeNumber: null,
        volumeLabel,
        sortOrder: 10000 + (parseInt(vols[0], 10) || 999),
        isHorsSerie: false,
        isIntegral: true,
        includedVolumes: vols,
        authors: bnfAuthors.length > 0 ? bnfAuthors : primaryAuthors,
        scriptwriters: [],
        illustrators: [],
        publisher: bnfPublisher,
        collectionName: null,
        publishYear: bnfYear,
        pageCount: bnfPages,
        description: null,
        language: 'fr',
        mainCategory: firstUnitary?.main_category ?? 'BD',
        subgenres: [],
        coverKey: null,
        wikidataQid: null,
        inventaireUri: null,
        sourceOrigin: matchedBnfIsbn ? 'auto' : 'manual',
        privateLibraryId: !matchedBnfIsbn && !input.isAdmin ? input.libraryId : null,
        now
      });
    }

    // 4. Si un ISBN BnF/saisi a été trouvé, enrichir via le moteur Étage 2 unique (couverture + métadonnées)
    if (matchedBnfIsbn) {
      await this.ingestionService.enrichExistingBookByIsbn(targetBook.id, matchedBnfIsbn).catch(() => null);
      targetBook = this.catalogRepo.findBookById(targetBook.id) ?? targetBook;
    }

    // 5. Enregistrer statut Foyer + surcharge Couche 3 des tomes inclus choisis par l'utilisateur
    const status = input.ownershipStatus ?? 'owned';
    if (status === 'owned' || status === 'wish') {
      this.libraryRepo.upsertLibraryBookStatus({
        libraryId: input.libraryId,
        bookId: targetBook.id,
        status,
        wishedByUserId: status === 'wish' ? input.userId : null,
        now
      });
    }
    const existingLib = this.libraryRepo.findLibraryBook(input.libraryId, targetBook.id);
    const existingOv = parseOverrides(existingLib?.overrides_json);
    const updatedLib = this.libraryRepo.setLibraryBookOverrides(
      input.libraryId,
      targetBook.id,
      {
        ...existingOv,
        isIntegral: true,
        includedVolumes: vols,
        volumeLabel: formatIntegralRangeLabel(vols)
      },
      now
    );

    const view = this.ingestionService.buildMergedBookView(targetBook, updatedLib);
    if (!input.skipActivityLog) {
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId,
        actionType: 'integral_created',
        category: 'series',
        targetType: 'book',
        targetId: view.id,
        targetLabel: view.title,
        details: {
          seriesId: series.id,
          seriesName: series.canonical_name,
          includedVolumes: vols
        },
        now
      });
    }
    return { book: view, matchedExisting, matchedBnfIsbn };
  }

  /**
   * Rattache ou fusionne des livres (ou toute une série source) vers une série cible en Couche 3 Foyer.
   * Si l'appelant est administrateur (`isAdmin === true`) avec `propagateToCentral === true` sur un rattachement
   * individuel (hors fusion complète de série, qui reste strictement locale), met aussi à jour la Couche 2.
   */
  attachBooksToSeries(input: {
    libraryId: string;
    userId: string;
    isAdmin?: boolean;
    propagateToCentral?: boolean;
    bookIds: string[];
    targetSeriesId?: string;
    newSeriesName?: string;
    mergeEntireSourceSeriesId?: string;
    volumeType?: 'standard' | 'hors_serie' | 'integrale' | 'unnumbered';
    volumeLabel?: string | null;
    sortOrder?: number | null;
  }): { targetSeriesId: string; updatedCount: number } {
    const now = new Date().toISOString();

    let targetSeries: SeriesRow | null = null;
    if (input.targetSeriesId) {
      const found = this.catalogRepo.findSeriesById(input.targetSeriesId);
      if (found && (!found.private_library_id || found.private_library_id === input.libraryId)) {
        targetSeries = found;
      }
    } else if (input.newSeriesName?.trim()) {
      const norm = normalizeTextKey(input.newSeriesName);
      const existing = this.catalogRepo.findSeriesByKeyAndSignature(norm, '', input.libraryId);
      if (existing) {
        targetSeries = existing;
      } else {
        const sourceFranchises: string[] = [];
        const sourceAuthors: string[] = [];
        if (input.mergeEntireSourceSeriesId) {
          const srcSer = this.catalogRepo.findSeriesById(input.mergeEntireSourceSeriesId);
          if (srcSer && (!srcSer.private_library_id || srcSer.private_library_id === input.libraryId)) {
            if (srcSer.franchise_id) sourceFranchises.push(srcSer.franchise_id);
            sourceAuthors.push(...parseJsonArray(srcSer.primary_authors_json));
          }
        }
        for (const bid of input.bookIds.slice(0, 10)) {
          const b = this.catalogRepo.findAccessibleBookById(bid, input.libraryId);
          if (!b) continue;
          sourceAuthors.push(...parseJsonArray(b.authors_json));
          if (b.series_id) {
            const s = this.catalogRepo.findSeriesById(b.series_id);
            if (s?.franchise_id) sourceFranchises.push(s.franchise_id);
          }
        }
        const inferredFranchiseId = this.catalogRepo.inferFranchiseIdForSeries({
          seriesName: input.newSeriesName.trim(),
          authors: Array.from(new Set(sourceAuthors)),
          sourceFranchiseIds: sourceFranchises
        });
        targetSeries = this.catalogRepo.createSeries({
          id: `ser_${crypto.randomBytes(6).toString('hex')}`,
          franchiseId: inferredFranchiseId,
          canonicalName: input.newSeriesName.trim(),
          normalizedKey: norm,
          editionSignature: '',
          aliases: [],
          primaryAuthors: Array.from(new Set(sourceAuthors)).slice(0, 6),
          wikidataQid: null,
          bnfEnsembleIds: [],
          privateLibraryId: input.isAdmin ? null : input.libraryId,
          now
        });
      }
    }

    if (!targetSeries) {
      throw new AppError(400, 'TARGET_SERIES_REQUIRED', 'Veuillez choisir ou créer une série cible.');
    }

    const bookIdSet = new Set(input.bookIds);
    if (input.mergeEntireSourceSeriesId) {
      const sourceBooks = this.catalogRepo.listBooksBySeriesId(input.mergeEntireSourceSeriesId, input.libraryId);
      for (const b of sourceBooks) bookIdSet.add(b.id);
      // Inclure également les livres rattachés à la série source en Couche 3 (fusions en cascade, y compris non possédés)
      for (const lr of this.libraryRepo.listLibraryBooksWithOverrides(input.libraryId)) {
        const ov = parseOverrides(lr.overrides_json);
        if (!ov.oneShotForced && ov.seriesId === input.mergeEntireSourceSeriesId) {
          bookIdSet.add(lr.book_id);
        }
      }
    }

    let updatedCount = 0;
    const targetId = targetSeries.id;
    const targetName = targetSeries.canonical_name;
    const existingTargetBooks = input.mergeEntireSourceSeriesId
      ? this.catalogRepo.listBooksBySeriesId(targetId, input.libraryId)
      : [];

    this.db.transaction(() => {
      for (const bookId of bookIdSet) {
        const bookRow = this.catalogRepo.findAccessibleBookById(bookId, input.libraryId);
        if (!bookRow) continue;
        const libRow = this.libraryRepo.findLibraryBook(input.libraryId, bookId);
        const current = parseOverrides(libRow?.overrides_json);

        const nextHidden = (current.hiddenSeriesIds ?? []).filter((id) => id !== targetId);
        const nextOverrides: LibraryBookOverrides = {
          ...current,
          oneShotForced: false,
          seriesId: targetId,
          seriesName: targetName,
          hiddenSeriesIds: nextHidden
        };

        // Lors d'une fusion de série entière, si un livre possédé/souhaité de la série source a le même titre qu'un tome
        // non possédé déjà dans la série cible (ex. Tintin en Amérique), masquer le doublon non possédé en Couche 3
        // et reprendre son numéro/position de tri si manquant (Catalogue Central intact).
        const isUserTracked = Boolean(libRow && !libRow.deleted_at && (libRow.status === 'owned' || libRow.status === 'wish'));
        if (input.mergeEntireSourceSeriesId && isUserTracked && !isGenericVolumeTitle(bookRow.title, targetName)) {
          const srcBaseTitle = extractFranchiseBaseName(current.title ?? bookRow.title).normalizedKey;
          if (srcBaseTitle) {
            const unownedDup = existingTargetBooks.find((tb) => {
              if (tb.id === bookRow.id || bookIdSet.has(tb.id)) return false;
              if (Boolean(tb.is_integral) !== Boolean(current.isIntegral ?? bookRow.is_integral === 1)) return false;
              if (isGenericVolumeTitle(tb.title, targetName)) return false;
              const tbLib = this.libraryRepo.findLibraryBook(input.libraryId, tb.id);
              if (tbLib && !tbLib.deleted_at && (tbLib.status === 'owned' || tbLib.status === 'wish')) return false;
              return extractFranchiseBaseName(tb.title).normalizedKey === srcBaseTitle;
            });
            if (unownedDup) {
              const dupLib = this.libraryRepo.findLibraryBook(input.libraryId, unownedDup.id);
              const dupOv = parseOverrides(dupLib?.overrides_json);
              this.libraryRepo.setLibraryBookOverrides(
                input.libraryId,
                unownedDup.id,
                {
                  ...dupOv,
                  hiddenSeriesIds: Array.from(new Set([...(dupOv.hiddenSeriesIds ?? []), targetId]))
                },
                now
              );
              if (current.volumeNumber === undefined && bookRow.volume_number === null && unownedDup.volume_number !== null) {
                nextOverrides.volumeNumber = unownedDup.volume_number;
                nextOverrides.volumeLabel = unownedDup.volume_label ?? String(unownedDup.volume_number);
                nextOverrides.sortOrder = unownedDup.sort_order ?? unownedDup.volume_number;
              }
            }
          }
        }

        // Si un seul livre est rattaché avec des précisions de tome / position (ex. 0.5, HS)
        if (bookIdSet.size === 1) {
          if (input.volumeType === 'hors_serie') {
            nextOverrides.isHorsSerie = true;
            nextOverrides.isIntegral = false;
          } else if (input.volumeType === 'integrale') {
            nextOverrides.isIntegral = true;
            nextOverrides.isHorsSerie = false;
          } else if (input.volumeType === 'standard') {
            nextOverrides.isHorsSerie = false;
            nextOverrides.isIntegral = false;
          } else if (input.volumeType === 'unnumbered') {
            nextOverrides.volumeNumber = null;
            nextOverrides.volumeLabel = null;
          }
          if (input.volumeLabel !== undefined) nextOverrides.volumeLabel = input.volumeLabel;
          if (input.sortOrder !== undefined) nextOverrides.sortOrder = input.sortOrder;
        }

        this.libraryRepo.setLibraryBookOverrides(input.libraryId, bookId, nextOverrides, now);

        // Propagation Admin Couche 2 uniquement pour un rattachement individuel (jamais sur fusion complète de série)
        if (input.isAdmin && input.propagateToCentral && !input.mergeEntireSourceSeriesId && !bookRow.private_library_id) {
          const factualPatch: Partial<LibraryBookOverrides> = { seriesId: targetId };
          if (bookIdSet.size === 1) {
            if (input.volumeType === 'hors_serie') {
              factualPatch.isHorsSerie = true;
              factualPatch.isIntegral = false;
            } else if (input.volumeType === 'integrale') {
              factualPatch.isIntegral = true;
              factualPatch.isHorsSerie = false;
            } else if (input.volumeType === 'standard') {
              factualPatch.isHorsSerie = false;
              factualPatch.isIntegral = false;
            } else if (input.volumeType === 'unnumbered') {
              factualPatch.volumeNumber = null;
              factualPatch.volumeLabel = null;
            }
            if (input.volumeLabel !== undefined) factualPatch.volumeLabel = input.volumeLabel;
            if (input.sortOrder !== undefined) factualPatch.sortOrder = input.sortOrder;
          }
          const diff = this.catalogRepo.computeFactualBookDiff(bookRow, factualPatch);
          if (diff.changedFields.length > 0) {
            this.catalogRepo.applyLockedBookFields(bookId, 'admin', diff.patch, now);
          }
        }
        updatedCount++;
      }
    });

    if (input.mergeEntireSourceSeriesId && input.mergeEntireSourceSeriesId !== targetId) {
      this.collectiveService?.recordSignal({
        libraryId: input.libraryId,
        userId: input.userId,
        targetType: 'series',
        targetId: input.mergeEntireSourceSeriesId,
        actionType: 'merge_series',
        payload: { sourceSeriesId: input.mergeEntireSourceSeriesId, targetSeriesId: targetId }
      });
    }

    if (updatedCount > 0) {
      const items = buildActivityItems(
        Array.from(bookIdSet)
          .slice(0, 16)
          .map((bid) => ({
            id: bid,
            title: this.catalogRepo.findAccessibleBookById(bid, input.libraryId)?.title ?? null,
            kind: 'book' as const
          }))
      );
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId,
        actionType: 'series_attached',
        category: 'series',
        targetType: 'series',
        targetId,
        targetLabel: targetSeries.canonical_name,
        details: { count: updatedCount, items },
        now
      });
    }

    return { targetSeriesId: targetId, updatedCount };
  }

  /**
   * Fusionne plusieurs séries sélectionnées par l'utilisateur en une seule série cible (Couche 3 Foyer).
   * Ne modifie jamais le Catalogue Central des autres utilisateurs (sauf création optionnelle d'un titre personnalisé inexistant).
   */
  mergeSeriesForLibrary(input: {
    libraryId: string;
    userId: string;
    sourceSeriesIds: string[];
    targetSeriesId?: string;
    newSeriesName?: string;
  }): {
    targetSeriesId: string;
    targetSeriesName: string;
    mergedSeriesCount: number;
    movedBooksCount: number;
  } {
    const uniqueSourceIds = Array.from(new Set(input.sourceSeriesIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueSourceIds.length < 2) {
      throw new AppError(400, 'MERGE_MIN_TWO_SERIES', 'Sélectionnez au moins 2 séries à fusionner.');
    }

    const now = new Date().toISOString();
    let targetSeries: SeriesRow | null = null;
    if (input.targetSeriesId) {
      const found = this.catalogRepo.findSeriesById(input.targetSeriesId);
      if (found && (!found.private_library_id || found.private_library_id === input.libraryId)) {
        targetSeries = found;
      }
    } else if (input.newSeriesName?.trim()) {
      const cleanName = input.newSeriesName.trim();
      const norm = normalizeTextKey(cleanName);
      if (!norm) {
        throw new AppError(400, 'TARGET_SERIES_REQUIRED', 'Veuillez saisir un titre valide pour la série.');
      }
      const existing = this.catalogRepo.findSeriesByKeyAndSignature(norm, '', input.libraryId);
      if (existing) {
        targetSeries = existing;
      } else {
        const srcFranchises: string[] = [];
        const srcAuthors: string[] = [];
        for (const sid of uniqueSourceIds) {
          const s = this.catalogRepo.findSeriesById(sid);
          if (!s || (s.private_library_id && s.private_library_id !== input.libraryId)) continue;
          if (s.franchise_id) srcFranchises.push(s.franchise_id);
          srcAuthors.push(...parseJsonArray(s.primary_authors_json));
        }
        const inferredFranchiseId = this.catalogRepo.inferFranchiseIdForSeries({
          seriesName: cleanName,
          authors: Array.from(new Set(srcAuthors)),
          sourceFranchiseIds: srcFranchises
        });
        targetSeries = this.catalogRepo.createSeries({
          id: `ser_${crypto.randomBytes(6).toString('hex')}`,
          franchiseId: inferredFranchiseId,
          canonicalName: cleanName,
          normalizedKey: norm,
          editionSignature: '',
          aliases: [],
          primaryAuthors: Array.from(new Set(srcAuthors)).slice(0, 6),
          wikidataQid: null,
          bnfEnsembleIds: [],
          privateLibraryId: input.libraryId,
          now
        });
      }
    }

    if (!targetSeries) {
      throw new AppError(400, 'TARGET_SERIES_REQUIRED', 'Veuillez choisir la série à conserver ou saisir un titre.');
    }

    const targetId = targetSeries.id;
    const targetName = targetSeries.canonical_name;
    const sourceSet = new Set(uniqueSourceIds.filter((id) => id !== targetId));

    // Recenser TOUS les livres visibles des séries sources pour ce foyer :
    // - possédés/souhaités (toujours conservés et déplacés en priorité)
    // - ET tomes catalogue non possédés (déplacés en Couche 3 s'ils ne font pas doublon avec la série cible, zéro perte !)
    const activeLibRows = this.libraryRepo.listLibraryBooks(input.libraryId);
    const overrideLibRows = this.libraryRepo.listLibraryBooksWithOverrides(input.libraryId);
    const libRowByBookId = new Map(activeLibRows.map((r) => [r.book_id, r]));
    for (const r of overrideLibRows) libRowByBookId.set(r.book_id, r);
    const allLibRows = Array.from(libRowByBookId.values());
    const sourceBookMap = new Map<string, { bookRow: BookRow; isTracked: boolean }>();

    for (const srcId of sourceSet) {
      const catalogSrcBooks = this.catalogRepo.listBooksBySeriesId(srcId, input.libraryId);
      for (const b of catalogSrcBooks) {
        const lr = libRowByBookId.get(b.id);
        const ov = parseOverrides(lr?.overrides_json);
        if (ov.oneShotForced) continue;
        if (ov.seriesId && ov.seriesId !== srcId) continue;
        if ((ov.hiddenSeriesIds ?? []).includes(srcId)) continue;
        const isTracked = Boolean(lr && !lr.deleted_at && (lr.status === 'owned' || lr.status === 'wish'));
        sourceBookMap.set(b.id, { bookRow: b, isTracked });
      }
    }
    for (const lr of allLibRows) {
      const ov = parseOverrides(lr.overrides_json);
      if (!ov.oneShotForced && ov.seriesId && sourceSet.has(ov.seriesId) && !(ov.hiddenSeriesIds ?? []).includes(ov.seriesId)) {
        if (!sourceBookMap.has(lr.book_id)) {
          const br = this.catalogRepo.findAccessibleBookById(lr.book_id, input.libraryId);
          if (br) {
            const isTracked = Boolean(!lr.deleted_at && (lr.status === 'owned' || lr.status === 'wish'));
            sourceBookMap.set(br.id, { bookRow: br, isTracked });
          }
        }
      }
    }

    // Construire l'inventaire des emplacements déjà visibles dans la série cible (catalogue + Couche 3)
    interface TargetSeriesSlot {
      bookId: string;
      isTracked: boolean;
      isIntegral: boolean;
      isHorsSerie: boolean;
      volumeNumber: number | null;
      includedVolsSig: string;
      baseTitleKey: string;
      isGenericTitle: boolean;
      richnessScore: number;
    }

    const buildSlot = (bookRow: BookRow, isTracked: boolean, ov: LibraryBookOverrides): TargetSeriesSlot => {
      const effectiveTitle = ov.title ?? bookRow.title;
      const isIntegral = Boolean(ov.isIntegral ?? bookRow.is_integral === 1);
      const isHorsSerie = Boolean(ov.isHorsSerie ?? bookRow.is_hors_serie === 1);
      const volumeNumber = ov.volumeNumber !== undefined ? ov.volumeNumber : bookRow.volume_number;
      const includedList = ov.includedVolumes ?? parseJsonArray(bookRow.included_volumes_json);
      const includedVolsSig = parseIncludedVolumeNumbers(includedList).join(',');
      const baseTitleKey = extractFranchiseBaseName(effectiveTitle).normalizedKey;
      const isGenericTitle = isGenericVolumeTitle(effectiveTitle, targetName);
      const hasCover = Boolean(ov.coverKey || bookRow.cover_key);
      const hasIsbn = this.catalogRepo.listEditionsByBookId(bookRow.id).length > 0;
      const richnessScore = (isGenericTitle ? 0 : 4) + (hasCover ? 2 : 0) + (hasIsbn ? 1 : 0);
      return {
        bookId: bookRow.id,
        isTracked,
        isIntegral,
        isHorsSerie,
        volumeNumber,
        includedVolsSig,
        baseTitleKey,
        isGenericTitle,
        richnessScore
      };
    };

    const targetCandidateBooks = new Map<string, BookRow>();
    for (const tb of this.catalogRepo.listBooksBySeriesId(targetId, input.libraryId)) {
      targetCandidateBooks.set(tb.id, tb);
    }
    for (const lr of allLibRows) {
      const ov = parseOverrides(lr.overrides_json);
      if (!ov.oneShotForced && ov.seriesId === targetId && !targetCandidateBooks.has(lr.book_id)) {
        const br = this.catalogRepo.findAccessibleBookById(lr.book_id, input.libraryId);
        if (br) targetCandidateBooks.set(br.id, br);
      }
    }

    const targetSlots: TargetSeriesSlot[] = [];
    for (const tb of targetCandidateBooks.values()) {
      if (sourceBookMap.has(tb.id)) continue;
      const tbLib = libRowByBookId.get(tb.id);
      const tbOv = parseOverrides(tbLib?.overrides_json);
      if (tbOv.oneShotForced) continue;
      if (tbOv.seriesId && tbOv.seriesId !== targetId) continue;
      if ((tbOv.hiddenSeriesIds ?? []).includes(targetId)) continue;
      const tbTracked = Boolean(tbLib && !tbLib.deleted_at && (tbLib.status === 'owned' || tbLib.status === 'wish'));
      targetSlots.push(buildSlot(tb, tbTracked, tbOv));
    }

    const findMatchingTargetSlotIndex = (cand: TargetSeriesSlot, allowSameUnownedVolumeMatch: boolean): number => {
      return targetSlots.findIndex((ex) => {
        if (ex.bookId === cand.bookId) return false;
        if (ex.isIntegral !== cand.isIntegral) return false;
        if (ex.isHorsSerie !== cand.isHorsSerie) return false;

        if (cand.isIntegral) {
          if (cand.includedVolsSig && ex.includedVolsSig && cand.includedVolsSig === ex.includedVolsSig) {
            return true;
          }
          if (!cand.isGenericTitle && !ex.isGenericTitle && cand.baseTitleKey && cand.baseTitleKey === ex.baseTitleKey) {
            return true;
          }
          return false;
        }

        if (!cand.isGenericTitle && !ex.isGenericTitle && cand.baseTitleKey && ex.baseTitleKey && cand.baseTitleKey === ex.baseTitleKey) {
          return true;
        }
        if (
          !cand.isHorsSerie &&
          cand.volumeNumber !== null &&
          ex.volumeNumber !== null &&
          ex.volumeNumber === cand.volumeNumber
        ) {
          if (allowSameUnownedVolumeMatch) return true;
          if (cand.isGenericTitle || ex.isGenericTitle) return true;
          if (
            cand.baseTitleKey &&
            ex.baseTitleKey &&
            (cand.baseTitleKey === ex.baseTitleKey ||
              cand.baseTitleKey.includes(ex.baseTitleKey) ||
              ex.baseTitleKey.includes(cand.baseTitleKey))
          ) {
            return true;
          }
        }
        return false;
      });
    };

    // Traiter d'abord les livres possédés/souhaités (priorité absolue), puis les tomes catalogue non possédés (zéro perte)
    const orderedSources = [
      ...Array.from(sourceBookMap.values()).filter((s) => s.isTracked),
      ...Array.from(sourceBookMap.values()).filter((s) => !s.isTracked)
    ];

    let movedBooksCount = 0;

    this.db.transaction(() => {
      for (const { bookRow, isTracked } of orderedSources) {
        const libRow = this.libraryRepo.findLibraryBook(input.libraryId, bookRow.id);
        const current = parseOverrides(libRow?.overrides_json);
        const candSlot = buildSlot(bookRow, isTracked, current);

        const nextHidden = (current.hiddenSeriesIds ?? []).filter((id) => id !== targetId);
        const nextOverrides: LibraryBookOverrides = {
          ...current,
          oneShotForced: false,
          seriesId: targetId,
          seriesName: targetName,
          hiddenSeriesIds: nextHidden
        };

        if (isTracked) {
          // Masquer en Couche 3 un éventuel tome non possédé de la série cible qui ferait doublon
          const dupIdx = findMatchingTargetSlotIndex(candSlot, false);
          if (dupIdx >= 0 && !targetSlots[dupIdx].isTracked) {
            const dupSlot = targetSlots[dupIdx];
            const dupLib = this.libraryRepo.findLibraryBook(input.libraryId, dupSlot.bookId);
            const dupOv = parseOverrides(dupLib?.overrides_json);
            this.libraryRepo.setLibraryBookOverrides(
              input.libraryId,
              dupSlot.bookId,
              {
                ...dupOv,
                hiddenSeriesIds: Array.from(new Set([...(dupOv.hiddenSeriesIds ?? []), targetId]))
              },
              now
            );
            if (current.volumeNumber === undefined && bookRow.volume_number === null && dupSlot.volumeNumber !== null) {
              nextOverrides.volumeNumber = dupSlot.volumeNumber;
              nextOverrides.volumeLabel = String(dupSlot.volumeNumber);
              nextOverrides.sortOrder = dupSlot.volumeNumber;
            }
            targetSlots.splice(dupIdx, 1);
          }

          this.libraryRepo.setLibraryBookOverrides(input.libraryId, bookRow.id, nextOverrides, now);
          targetSlots.push(buildSlot(bookRow, true, nextOverrides));
          movedBooksCount++;
        } else {
          // Tome non possédé de la série source : le transférer en Couche 3 vers la série cible
          // sauf s'il fait doublon avec un tome déjà présent (auquel cas on conserve le plus riche).
          const dupIdx = findMatchingTargetSlotIndex(candSlot, true);
          if (dupIdx >= 0) {
            const dupSlot = targetSlots[dupIdx];
            if (dupSlot.isTracked || candSlot.richnessScore <= dupSlot.richnessScore) {
              continue;
            }
            // Le tome non possédé de la série source est nettement plus riche (ex. vrai titre vs "02") :
            // masquer le doublon pauvre de la cible et déplacer le riche.
            const dupLib = this.libraryRepo.findLibraryBook(input.libraryId, dupSlot.bookId);
            const dupOv = parseOverrides(dupLib?.overrides_json);
            this.libraryRepo.setLibraryBookOverrides(
              input.libraryId,
              dupSlot.bookId,
              {
                ...dupOv,
                hiddenSeriesIds: Array.from(new Set([...(dupOv.hiddenSeriesIds ?? []), targetId]))
              },
              now
            );
            targetSlots.splice(dupIdx, 1);
          }

          this.libraryRepo.setLibraryBookOverrides(input.libraryId, bookRow.id, nextOverrides, now);
          targetSlots.push(buildSlot(bookRow, false, nextOverrides));
          movedBooksCount++;
        }
      }

      // Ré-attacher les éventuelles alertes nouveautés actives des séries sources vers la série conservée
      for (const srcId of sourceSet) {
        this.notificationRepo.reassignActiveAlertsSeries(input.libraryId, srcId, targetId);
      }
    });

    // Signal collectif passif (toujours soumis au digeste Admin, jamais auto)
    for (const srcId of sourceSet) {
      this.collectiveService?.recordSignal({
        libraryId: input.libraryId,
        userId: input.userId,
        targetType: 'series',
        targetId: srcId,
        actionType: 'merge_series',
        payload: { sourceSeriesId: srcId, targetSeriesId: targetId }
      });
    }

    if (uniqueSourceIds.length > 0 || movedBooksCount > 0) {
      const mergedSeriesItems = buildActivityItems(
        uniqueSourceIds
          .filter((sid) => sid !== targetId)
          .slice(0, 12)
          .map((sid) => ({
            id: sid,
            title: this.catalogRepo.findSeriesById(sid)?.canonical_name ?? null,
            kind: 'series' as const
          }))
      );
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId,
        actionType: 'series_merged',
        category: 'series',
        targetType: 'series',
        targetId,
        targetLabel: targetName,
        details: {
          mergedSeriesCount: uniqueSourceIds.length,
          movedBooksCount,
          items: mergedSeriesItems
        },
        now
      });
    }

    return {
      targetSeriesId: targetId,
      targetSeriesName: targetName,
      mergedSeriesCount: uniqueSourceIds.length,
      movedBooksCount
    };
  }

  /**
   * Exclut un ou plusieurs tomes d'une série pour ce foyer (Couche 3 `hiddenSeriesIds`).
   */
  excludeBooksFromSeries(
    libraryId: string,
    seriesId: string,
    bookIds: string[],
    userId?: string
  ): { excludedCount: number } {
    const now = new Date().toISOString();
    let excludedCount = 0;

    this.db.transaction(() => {
      for (const bookId of bookIds) {
        const bookRow = this.catalogRepo.findAccessibleBookById(bookId, libraryId);
        if (!bookRow) continue;
        const libRow = this.libraryRepo.findLibraryBook(libraryId, bookId);
        const current = parseOverrides(libRow?.overrides_json);
        const nextHidden = Array.from(new Set([...(current.hiddenSeriesIds ?? []), seriesId]));

        const nextOverrides: LibraryBookOverrides = {
          ...current,
          hiddenSeriesIds: nextHidden,
          ...(current.seriesId === seriesId ? { seriesId: null, seriesName: null } : {})
        };
        this.libraryRepo.setLibraryBookOverrides(libraryId, bookId, nextOverrides, now);
        excludedCount++;
      }
    });

    if (excludedCount > 0) {
      const seriesRow = this.catalogRepo.findSeriesById(seriesId);
      const items = buildActivityItems(
        bookIds.slice(0, 16).map((bid) => ({
          id: bid,
          title: this.catalogRepo.findAccessibleBookById(bid, libraryId)?.title ?? null,
          kind: 'book' as const
        }))
      );
      this.activityService?.record({
        libraryId,
        actorUserId: userId ?? null,
        actionType: 'series_excluded',
        category: 'series',
        targetType: 'series',
        targetId: seriesId,
        targetLabel: seriesRow?.canonical_name ?? null,
        details: { count: excludedCount, items },
        now
      });
    }

    return { excludedCount };
  }

  /**
   * Profil Auteur : œuvres et séries locales (priorisées possédées/souhaitées) + découverte externe BnF/Inventaire
   * triée en séries puis œuvres indépendantes.
   */
  async getAuthorDetail(libraryId: string, userId: string, authorName: string): Promise<AuthorDetailPayload> {
    const cleanName = authorName.trim();
    const authorNorm = normalizeTextKey(cleanName);
    if (!authorNorm) {
      return { authorName: cleanName, series: [], books: [], externalSeries: [], externalBooks: [] };
    }

    const found = this.catalogRepo.searchLocalCatalog({ authorNorm, viewerLibraryId: libraryId, limit: 200 });
    const activeLoans = this.loanRepo.listActiveLoans(libraryId);
    const loanByBookId = new Map(activeLoans.map((l) => [l.book_id, mapLoanRowToView(l)]));

    const rawBooks = found.books.map((bookRow) => {
      const libRow = this.libraryRepo.findLibraryBook(libraryId, bookRow.id);
      const merged = this.ingestionService.buildMergedBookView(bookRow, libRow);
      merged.activeLoan = loanByBookId.get(bookRow.id) ?? null;
      return merged;
    });

    // Inclure également les séries des livres locaux trouvés (même si primary_authors_json de la série était incomplet)
    const seriesById = new Map<string, SeriesRow>();
    for (const s of found.series) seriesById.set(s.id, s);
    for (const b of rawBooks) {
      if (b.seriesId && !seriesById.has(b.seriesId)) {
        const sRow = this.catalogRepo.findSeriesById(b.seriesId);
        if (sRow) seriesById.set(sRow.id, sRow);
      }
    }

    const seriesViews = Array.from(seriesById.values())
      .map((s) => this.buildSeriesSummary(libraryId, userId, s).view)
      .sort((a, b) => {
        const aOwned = a.ownedCount > 0 ? 1 : 0;
        const bOwned = b.ownedCount > 0 ? 1 : 0;
        if (bOwned !== aOwned) return bOwned - aOwned;
        return a.canonicalName.localeCompare(b.canonicalName, 'fr', { sensitivity: 'base' });
      });

    const annotatedBooks = annotateIntegralCoverage(rawBooks, rawBooks).sort((a, b) => {
      const rank = (s: BookView['ownershipStatus']) => (s === 'owned' ? 2 : s === 'wish' ? 1 : 0);
      const diff = rank(b.ownershipStatus) - rank(a.ownershipStatus);
      if (diff !== 0) return diff;
      return a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' });
    });

    // Découverte externe légère (BnF par auteur + Inventaire) pour montrer les autres séries & œuvres indépendantes
    const externalSeries: AuthorExternalSeriesHit[] = [];
    const externalBooks: AuthorExternalBookHit[] = [];

    if (this.connectors) {
      const knownIsbns = new Set<string>();
      const knownBookTitles = new Set<string>();
      for (const b of annotatedBooks) {
        for (const isbn of b.knownIsbns) knownIsbns.add(isbn);
        knownBookTitles.add(normalizeTextKey(b.title));
      }
      const knownSeriesKeys = new Set<string>();
      for (const s of seriesViews) {
        knownSeriesKeys.add(extractFranchiseBaseName(s.canonicalName).normalizedKey);
        for (const al of s.aliases) knownSeriesKeys.add(extractFranchiseBaseName(al).normalizedKey);
      }

      const [bnfRes, invRes] = await Promise.allSettled([
        this.connectors.bnf.searchByTitleAndAuthor('', cleanName, 30),
        this.connectors.inventaire.searchByText
          ? this.connectors.inventaire.searchByText(cleanName, 15)
          : Promise.resolve([])
      ]);

      const rawExternal = [
        ...(bnfRes.status === 'fulfilled' ? bnfRes.value : []),
        ...(invRes.status === 'fulfilled' ? invRes.value : [])
      ];

      const extSeriesMap = new Map<string, AuthorExternalSeriesHit>();
      const seenExtBookTitles = new Set<string>();

      for (const hit of rawExternal) {
        if (!hit.isbn13 || !hit.title) continue;
        if (knownIsbns.has(hit.isbn13)) continue;
        // Vérifier que cet auteur figure bien parmi les créateurs du livre trouvé
        const allCreators = [...hit.authors, ...hit.scriptwriters, ...hit.illustrators, ...(hit.colorists ?? [])];
        if (allCreators.length > 0 && !allCreators.some((a) => matchesAuthorName(a, cleanName))) {
          continue;
        }

        const isTrueSeries =
          Boolean(hit.seriesName?.trim()) &&
          (hit.seriesLinkKind === 'graph_p179' || hit.seriesLinkKind === 'marc_ensemble_460');

        if (isTrueSeries && hit.seriesName) {
          const cleanedSer = cleanSeriesName(hit.seriesName);
          const serKey = extractFranchiseBaseName(cleanedSer).normalizedKey;
          if (!serKey || knownSeriesKeys.has(serKey)) continue;

          const existing = extSeriesMap.get(serKey);
          const cleanT = cleanTitle(hit.title);
          if (!existing) {
            extSeriesMap.set(serKey, {
              seriesName: cleanedSer,
              normalizedKey: serKey,
              sampleIsbn13: hit.isbn13,
              volumesCount: 1,
              sampleTitles: cleanT ? [cleanT] : [],
              coverUrl: hit.coverUrl && !/\.svg(?:[?#]|$)/i.test(hit.coverUrl) ? hit.coverUrl : null,
              source: hit.source
            });
          } else {
            existing.volumesCount++;
            if (cleanT && !existing.sampleTitles.includes(cleanT) && existing.sampleTitles.length < 3) {
              existing.sampleTitles.push(cleanT);
            }
            if (!existing.coverUrl && hit.coverUrl && !/\.svg(?:[?#]|$)/i.test(hit.coverUrl)) {
              existing.coverUrl = hit.coverUrl;
            }
          }
        } else {
          const cleanT = cleanTitle(hit.title);
          const normT = normalizeTextKey(cleanT);
          if (!normT || knownBookTitles.has(normT) || seenExtBookTitles.has(normT)) continue;
          seenExtBookTitles.add(normT);
          knownIsbns.add(hit.isbn13);

          externalBooks.push({
            isbn13: hit.isbn13,
            title: cleanT,
            authors: hit.authors,
            publisher: hit.publisher ?? null,
            publishYear: hit.publishYear ?? null,
            coverUrl: hit.coverUrl && !/\.svg(?:[?#]|$)/i.test(hit.coverUrl) ? hit.coverUrl : null,
            source: hit.source
          });
        }
      }

      externalSeries.push(
        ...Array.from(extSeriesMap.values()).sort((a, b) =>
          a.seriesName.localeCompare(b.seriesName, 'fr', { sensitivity: 'base' })
        )
      );
      externalBooks.sort((a, b) => a.title.localeCompare(b.title, 'fr', { sensitivity: 'base' }));
    }

    return {
      authorName: cleanName,
      series: seriesViews,
      books: annotatedBooks,
      externalSeries,
      externalBooks
    };
  }
}
