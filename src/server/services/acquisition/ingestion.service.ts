// src/server/services/acquisition/ingestion.service.ts
// Orchestrateur Pipeline 3 Étages : ISBN -> Tableau Comparatif -> Graphe & Couverture WebP -> Catalogue Central -> Liaison Foyer.

import { sanitizeSecondaryGenres } from '../../../shared/bibliographic/category-classifier';
import { extractPartHint } from '../../../shared/bibliographic/candidate-match.util';
import {
  buildEditionLineage,
  electDominantSeriesLineage,
  matchEditionLineageScore,
  selectBestEditionForLineage,
  type EditionLineage
} from '../../../shared/bibliographic/edition-lineage.util';
import {
  annotateIntegralCoverage,
  extractIncludedVolumesFromTitle,
  findOwnedVolumesCoveredByIntegral
} from '../../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../../shared/bibliographic/isbn.util';
import {
  compactAlnumKey,
  extractFranchiseBaseName,
  hasDistinctEditionCutTag,
  isGenericVolumeTitle,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  stripCompilationSeriesPrefix,
  stripEditionCutSuffix,
  tokenOverlapRatio
} from '../../../shared/bibliographic/text-normalize.util';
import type { AcquisitionChannel, BookView } from '../../../shared/types/domain.types';
import type { BibliographicConnectors } from '../../connectors/types';
import type { BookRow, CatalogRepository, SeriesRow } from '../../repositories/catalog.repo';
import type { LibraryBookRow, LibraryRepository } from '../../repositories/library.repo';
import type { LoanRepository } from '../../repositories/loan.repo';
import type { BackgroundJobRow, JobRepository } from '../../repositories/job.repo';
import type { LogRepository } from '../../repositories/log.repo';
import type { CoverService } from '../cover.service';
import { buildActivityItems, type HouseholdActivityService } from '../household-activity.service';
import { mapLoanRowToView } from '../loan.service';
import type { BookIdentifierService, DiscoveredEditionCandidate } from './book-identifier.service';
import type { ComparisonTableService } from './comparison-table.service';
import { compareSameVolumeContent, computeMedianPageCount, type SeriesGraphService } from './series-graph.service';
import { generateId, parseJsonStringArray, parseOverrides } from '../../utils/server-helpers.util';

export interface SeriesVolumeEnrichmentReport {
  seriesId: string;
  processed: number;
  enrichedByIsbn: number;
  coversAdded: number;
  stillMissingIsbn: number;
  rateLimitedCount: number;
}

export interface ResolveIsbnItemResult {
  isbn13: string;
  found: boolean;
  fromCache: boolean;
  book: BookView | null;
  enqueuedSeriesExpandJobId: string | null;
  error?: string;
}

export class IngestionService {
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly loanRepo?: LoanRepository;
  private readonly jobRepo: JobRepository;
  private readonly logRepo: LogRepository;
  private readonly comparisonService: ComparisonTableService;
  private readonly seriesGraphService: SeriesGraphService;
  private readonly coverService: CoverService;
  private readonly bookIdentifier?: BookIdentifierService;
  private readonly connectors?: BibliographicConnectors;
  private readonly activityService?: HouseholdActivityService;
  private readonly onJobEnqueued?: () => void;
  private readonly onJobChanged?: (row: BackgroundJobRow | null) => void;
  /** Mémoire bornée des ISBN d'intégrales vides déjà rafraîchis dans cette session serveur (évite tout appel réseau répétitif). */
  private readonly incompleteIntegralRefreshAttempted = new Set<string>();

  constructor(deps: {
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    loanRepo?: LoanRepository;
    jobRepo: JobRepository;
    logRepo: LogRepository;
    comparisonService: ComparisonTableService;
    seriesGraphService: SeriesGraphService;
    coverService: CoverService;
    bookIdentifier?: BookIdentifierService;
    connectors?: BibliographicConnectors;
    activityService?: HouseholdActivityService;
    onJobEnqueued?: () => void;
    onJobChanged?: (row: BackgroundJobRow | null) => void;
  }) {
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.loanRepo = deps.loanRepo;
    this.jobRepo = deps.jobRepo;
    this.logRepo = deps.logRepo;
    this.comparisonService = deps.comparisonService;
    this.seriesGraphService = deps.seriesGraphService;
    this.coverService = deps.coverService;
    this.bookIdentifier = deps.bookIdentifier;
    this.connectors = deps.connectors;
    this.activityService = deps.activityService;
    this.onJobEnqueued = deps.onJobEnqueued;
    this.onJobChanged = deps.onJobChanged;
  }

  /**
   * Calcule la carte `bookId -> coverKey` cohérente avec l'édition dominante d'une série
   * (en privilégiant l'édition des tomes possédés si `libraryId` est fourni).
   * Retourne uniquement les tomes disposant effectivement d'une édition couverte dans cette lignée.
   */
  computeSeriesCoherentCoverMap(
    seriesId: string,
    libraryId?: string,
    preloaded?: {
      books?: BookRow[];
      editionsByBookId?: Map<string, ReturnType<CatalogRepository['listEditionsByBookId']>>;
      libRowByBookId?: Map<string, LibraryBookRow>;
    }
  ): Map<string, string> {
    const books = preloaded?.books ?? this.catalogRepo.listBooksBySeriesId(seriesId);
    if (books.length < 2) return new Map();

    const editionsByBook = new Map<string, ReturnType<CatalogRepository['listEditionsByBookId']>>();
    const lineageCandidates = books.map((b) => {
      const editions = preloaded?.editionsByBookId
        ? (preloaded.editionsByBookId.get(b.id) ?? [])
        : this.catalogRepo.listEditionsByBookId(b.id);
      editionsByBook.set(b.id, editions);
      const libRow = libraryId
        ? preloaded?.libRowByBookId
          ? (preloaded.libRowByBookId.get(b.id) ?? null)
          : this.libraryRepo.findLibraryBook(libraryId, b.id)
        : null;
      return {
        bookId: b.id,
        isOwned: Boolean(libRow && !libRow.deleted_at && libRow.status === 'owned'),
        isIntegral: b.is_integral === 1,
        defaultCoverKey: b.cover_key,
        editions: editions.map((e) => ({
          isbn13: e.isbn13,
          publisher: e.publisher ?? b.publisher,
          collectionName: e.collection_name ?? (e.publisher ? null : b.collection_name),
          publishYear: e.publish_year,
          coverKey: e.cover_key
        }))
      };
    });

    const dominant = electDominantSeriesLineage(lineageCandidates);
    if (!dominant) return new Map();

    const result = new Map<string, string>();
    for (const b of books) {
      if (b.is_integral === 1) continue;
      const editions = editionsByBook.get(b.id) ?? [];
      const enrichedEditions = editions.map((e) => ({
        isbn13: e.isbn13,
        publisher: e.publisher ?? b.publisher,
        collectionName: e.collection_name ?? (e.publisher ? null : b.collection_name),
        publishYear: e.publish_year,
        coverKey: e.cover_key
      }));
      const matched = selectBestEditionForLineage(enrichedEditions, dominant.lineage, true);
      if (matched?.edition.coverKey) {
        result.set(b.id, matched.edition.coverKey);
      }
    }
    return result;
  }

  /**
   * Aligne en Catalogue Central (`books.cover_key`) la couverture par défaut des tomes déverrouillés
   * d'une série vers l'édition dominante lorsqu'une telle couverture existe dans `book_editions`.
   * Respecte strictement Couche 2 (`locked_fields_json`) et ne touche jamais Couche 3 Foyer.
   */
  harmonizeSeriesDefaultCovers(seriesId: string): number {
    const coherentMap = this.computeSeriesCoherentCoverMap(seriesId);
    if (coherentMap.size === 0) return 0;
    const now = new Date().toISOString();
    let updated = 0;
    for (const [bookId, coverKey] of coherentMap.entries()) {
      if (this.catalogRepo.updateBookCoverAutomaticIfUnlocked(bookId, coverKey, now)) {
        updated++;
      }
    }
    return updated;
  }

  /**
   * Fusionne un livre du Catalogue Central (Couches 1 & 2) avec les surcharges souveraines du Foyer (Couche 3).
   * Règle absolue : Couche 3 > Couche 2 > Couche 1 (avec harmonisation douce d'édition de série en Couche 1).
   */
  buildMergedBookView(
    book: BookRow,
    libBook: LibraryBookRow | null,
    options?: {
      coherentCoverKey?: string | null;
      seriesById?: Map<string, ReturnType<CatalogRepository['findSeriesById']> extends infer S ? Exclude<S, null> : never>;
      editionsByBookId?: Map<string, ReturnType<CatalogRepository['listEditionsByBookId']>>;
      skipEditions?: boolean;
    }
  ): BookView {
    const overrides = parseOverrides(libBook?.overrides_json);
    const hasUserOverrides = Object.keys(overrides).length > 0;

    const effectiveSeriesId = overrides.oneShotForced
      ? null
      : overrides.seriesId !== undefined
        ? overrides.seriesId
        : book.series_id;

    const series = effectiveSeriesId
      ? options?.seriesById
        ? (options.seriesById.get(effectiveSeriesId) ?? null)
        : this.catalogRepo.findSeriesById(effectiveSeriesId)
      : null;
    const editions = options?.skipEditions
      ? []
      : options?.editionsByBookId
        ? (options.editionsByBookId.get(book.id) ?? [])
        : this.catalogRepo.listEditionsByBookId(book.id);
    const lockedFields = parseJsonStringArray(book.locked_fields_json);

    const effectiveCoverKey =
      overrides.coverKey !== undefined
        ? overrides.coverKey
        : lockedFields.includes('coverKey')
          ? book.cover_key
          : (options?.coherentCoverKey ?? book.cover_key);
    const effectiveMainCategory = overrides.mainCategory ?? book.main_category;
    const rawSecondaryGenres = overrides.genres ?? parseJsonStringArray(book.subgenres_json);
    const effectiveSecondaryGenres = sanitizeSecondaryGenres(rawSecondaryGenres, effectiveMainCategory);

    return {
      id: book.id,
      workCanonicalId: book.work_canonical_id,
      title: overrides.title ?? book.title,
      seriesId: effectiveSeriesId,
      seriesName: overrides.oneShotForced
        ? null
        : overrides.seriesName !== undefined
          ? overrides.seriesName
          : series?.canonical_name ?? null,
      franchiseId: series?.franchise_id ?? null,
      volumeNumber: overrides.volumeNumber !== undefined ? overrides.volumeNumber : book.volume_number,
      volumeLabel: overrides.volumeLabel !== undefined ? overrides.volumeLabel : book.volume_label,
      sortOrder: overrides.sortOrder !== undefined ? overrides.sortOrder : book.sort_order,
      isHorsSerie: overrides.isHorsSerie !== undefined ? overrides.isHorsSerie : book.is_hors_serie === 1,
      isIntegral: overrides.isIntegral !== undefined ? overrides.isIntegral : book.is_integral === 1,
      includedVolumes:
        overrides.includedVolumes !== undefined
          ? overrides.includedVolumes
          : parseJsonStringArray(book.included_volumes_json),
      authors: overrides.authors ?? parseJsonStringArray(book.authors_json),
      scriptwriters: overrides.scriptwriters ?? parseJsonStringArray(book.scriptwriters_json),
      illustrators: overrides.illustrators ?? parseJsonStringArray(book.illustrators_json),
      colorists: overrides.colorists ?? parseJsonStringArray(book.colorists_json),
      publisher: overrides.publisher !== undefined ? overrides.publisher : book.publisher,
      collectionName: book.collection_name,
      publishYear: overrides.publishYear !== undefined ? overrides.publishYear : book.publish_year,
      pageCount: overrides.pageCount !== undefined ? overrides.pageCount : book.page_count,
      description: book.description,
      language: book.language,
      mainCategory: effectiveMainCategory,
      genres: effectiveSecondaryGenres,
      coverKey: effectiveCoverKey,
      coverUrl: effectiveCoverKey ? `/api/covers/${effectiveCoverKey}` : null,
      primaryIsbn13: editions[0]?.isbn13 ?? null,
      knownIsbns: editions.map((e) => e.isbn13),
      editions: editions.map((e) => ({
        isbn13: e.isbn13,
        publisher: e.publisher,
        collectionName: e.collection_name,
        publishYear: e.publish_year,
        pageCount: e.page_count,
        coverKey: e.cover_key,
        coverUrl: e.cover_key ? `/api/covers/${e.cover_key}` : null,
        source: e.source
      })),
      ownershipStatus: libBook?.deleted_at ? 'none' : (libBook?.status ?? 'none'),
      wishedByName: null,
      ownedViaIntegral: null,
      relatedOwnership: null,
      activeLoan: null,
      readingState: null,
      hasUserOverrides,
      hiddenSeriesIds: overrides.hiddenSeriesIds ?? [],
      shelfId: libBook?.deleted_at ? null : (libBook?.shelf_id ?? null),
      updatedAt: [book.updated_at, libBook?.updated_at, libBook?.shelf_updated_at]
        .filter((v): v is string => Boolean(v))
        .sort()
        .at(-1) ?? book.updated_at
    };
  }

  /**
   * Enrichit un `BookView` avec son contexte complet de possession du Foyer (DRY partagé entre
   * `resolveIsbns`, `LibraryService.enrichSingleBookView` et `SearchService`) :
   * 1. Prêt actif (`activeLoan`) & demandeur wishlist (`wishedByName`),
   * 2. Sens 1 intégrale : tome unitaire couvert par une intégrale possédée (`ownedViaIntegral`),
   * 3. Sens 2 intégrale : intégrale scannée dont les tomes unitaires sont déjà possédés (`relatedOwnership: integral_volumes_owned`),
   * 4. Même tome déjà possédé sous un autre titre / doublon dans la série ou la franchise (`same_volume_other_edition`),
   * 5. Autre édition / découpage éditorial de la même franchise ou de la même série (`other_edition_in_franchise`).
   */
  enrichBookOwnershipContext(
    libraryId: string,
    bookRow: BookRow,
    view: BookView,
    options?: { libBook?: LibraryBookRow | null; skipIntegralCoverage?: boolean }
  ): BookView {
    const libBook =
      options?.libBook !== undefined ? options.libBook : this.libraryRepo.findLibraryBook(libraryId, bookRow.id);

    if (!view.activeLoan && this.loanRepo) {
      const activeLoan = this.loanRepo.findActiveLoanByBook(libraryId, bookRow.id);
      view.activeLoan = activeLoan ? mapLoanRowToView(activeLoan) : null;
    }

    if (!view.wishedByName && libBook?.wished_by_user_id) {
      const names = this.libraryRepo.mapUsernamesByIds([libBook.wished_by_user_id]);
      view.wishedByName = names.get(libBook.wished_by_user_id) ?? null;
    }

    // Déjà possédé directement -> aucune alerte redondante
    if (view.ownershipStatus === 'owned') {
      view.ownedViaIntegral = null;
      view.relatedOwnership = null;
      return view;
    }

    // 1. Sens 1 intégrale : tome unitaire déjà couvert par une intégrale possédée du foyer
    if (!options?.skipIntegralCoverage && !view.isIntegral && (view.seriesId || view.seriesName)) {
      const integralLibRows = this.libraryRepo.listOwnedIntegralLibraryBooks(libraryId);
      if (integralLibRows.length > 0) {
        const ownedIntegrals: BookView[] = [];
        for (const lr of integralLibRows) {
          const br = this.catalogRepo.findBookById(lr.book_id);
          if (!br) continue;
          const mv = this.buildMergedBookView(br, lr, { skipEditions: true });
          if (mv.isIntegral && mv.includedVolumes.length > 0) {
            ownedIntegrals.push(mv);
          }
        }
        if (ownedIntegrals.length > 0) {
          const [annotated] = annotateIntegralCoverage([view], ownedIntegrals);
          view.ownedViaIntegral = annotated.ownedViaIntegral;
        }
      }
      if (view.ownedViaIntegral) {
        view.relatedOwnership = null;
        return view;
      }
    }

    // 2. Contexte série + franchise pour détection bidirectionnelle intégrales & autres découpages possédés
    const overrides = parseOverrides(libBook?.overrides_json);
    const effectiveSeriesRow = view.seriesId ? this.catalogRepo.findSeriesById(view.seriesId) : null;
    const catalogSeriesRow =
      bookRow.series_id && bookRow.series_id !== view.seriesId
        ? this.catalogRepo.findSeriesById(bookRow.series_id)
        : effectiveSeriesRow;

    const effectiveSeriesLabel =
      view.seriesName ?? effectiveSeriesRow?.canonical_name ?? catalogSeriesRow?.canonical_name ?? '';
    const effectiveFranchiseId =
      view.franchiseId ?? effectiveSeriesRow?.franchise_id ?? catalogSeriesRow?.franchise_id ?? null;

    if (!view.seriesId && !bookRow.series_id && !effectiveSeriesLabel) {
      view.relatedOwnership = null;
      return view;
    }

    const baseCutKey = effectiveSeriesLabel ? stripEditionCutSuffix(effectiveSeriesLabel).normalizedKey : '';
    const baseFranchiseKey = effectiveSeriesLabel ? extractFranchiseBaseName(effectiveSeriesLabel).normalizedKey : '';
    const viewAuthors = view.authors ?? [];

    const ownedSummaries = this.libraryRepo.listOwnedSeriesSummaries(libraryId);
    const matchingSiblingSummaries = ownedSummaries.filter((s) => {
      if (effectiveFranchiseId && s.franchise_id === effectiveFranchiseId) return true;
      if (s.series_id === view.seriesId || s.series_id === bookRow.series_id) return true;
      if (!baseCutKey && !baseFranchiseKey) return false;

      const sCut = stripEditionCutSuffix(s.canonical_name);
      const sBase = extractFranchiseBaseName(s.canonical_name).normalizedKey;
      const sAuthors = parseJsonStringArray(s.primary_authors_json);
      const authorsCompatible =
        viewAuthors.length === 0 ||
        sAuthors.length === 0 ||
        sAuthors.some((sa) => viewAuthors.some((va) => matchesAuthorName(sa, va)));

      if (!authorsCompatible) return false;

      if (baseCutKey && baseCutKey.length >= 3 && (sCut.normalizedKey === baseCutKey || sBase === baseCutKey)) {
        return true;
      }
      if (baseFranchiseKey && baseFranchiseKey.length >= 4) {
        const sUnified = ` ${normalizeTextKey(s.canonical_name.replace(/\s*&\s*/g, ' et '))} `;
        if (sUnified.includes(` ${baseFranchiseKey} `) && viewAuthors.length > 0 && sAuthors.length > 0) {
          return true;
        }
      }
      return false;
    });

    const relatedSeriesIds = new Set<string>();
    if (view.seriesId) relatedSeriesIds.add(view.seriesId);
    if (bookRow.series_id) relatedSeriesIds.add(bookRow.series_id);
    for (const s of matchingSiblingSummaries) relatedSeriesIds.add(s.series_id);

    const ownedLibRows = this.libraryRepo.listOwnedLibraryBooksForSeriesContext(
      libraryId,
      Array.from(relatedSeriesIds),
      effectiveFranchiseId
    );

    const ownedRowsWithCatalog: Array<{ bookRow: BookRow; view: BookView }> = [];
    for (const lr of ownedLibRows) {
      if (lr.book_id === view.id) continue;
      const br = this.catalogRepo.findBookById(lr.book_id);
      if (!br) continue;
      const mv = this.buildMergedBookView(br, lr, { skipEditions: true });
      if (mv.ownershipStatus !== 'owned') continue;
      const inRelated =
        (mv.seriesId && relatedSeriesIds.has(mv.seriesId)) ||
        (br.series_id && relatedSeriesIds.has(br.series_id)) ||
        (effectiveFranchiseId && mv.franchiseId === effectiveFranchiseId);
      if (inRelated) {
        ownedRowsWithCatalog.push({ bookRow: br, view: mv });
      }
    }

    if (ownedRowsWithCatalog.length === 0) {
      view.relatedOwnership = null;
      return view;
    }

    // 3. Priorité 1 — Sens 2 intégrale : intégrale scannée dont les tomes sont déjà possédés dans le foyer
    const hasExplicitIntegralOverride = overrides.isIntegral !== undefined || overrides.includedVolumes !== undefined;
    let effectiveIsIntegral = view.isIntegral;
    let effectiveIncluded = view.includedVolumes;
    if (!hasExplicitIntegralOverride && (!effectiveIsIntegral || effectiveIncluded.length === 0)) {
      const titleRange = extractIncludedVolumesFromTitle(view.title);
      if (
        titleRange.length >= 2 &&
        /\b(int[ée]grale|coffret|omnibus|compendium|tomes?|actes?|vol\.?|volumes?|livres?|albums?)\b/i.test(view.title)
      ) {
        effectiveIsIntegral = true;
        effectiveIncluded = titleRange;
      }
    }

    if (effectiveIsIntegral && effectiveIncluded.length > 0) {
      const directSeriesIds = new Set<string>(
        [view.seriesId, bookRow.series_id].filter((id): id is string => Boolean(id))
      );
      const sameSeriesOwnedViews = ownedRowsWithCatalog
        .filter(({ bookRow: br, view: mv }) => {
          if (mv.seriesId && directSeriesIds.has(mv.seriesId)) return true;
          if (br.series_id && directSeriesIds.has(br.series_id)) return true;
          return Boolean(
            effectiveSeriesLabel &&
              mv.seriesName &&
              normalizeTextKey(mv.seriesName) === normalizeTextKey(effectiveSeriesLabel)
          );
        })
        .map(({ view: mv }) => ({
          ...mv,
          // Aligne temporairement `seriesId` si le livre possédé a été déplacé en Couche 3 mais partage le même `bookRow.series_id`
          seriesId: view.seriesId ?? mv.seriesId
        }));

      const integralCoverage = findOwnedVolumesCoveredByIntegral(
        { ...view, isIntegral: true, includedVolumes: effectiveIncluded },
        sameSeriesOwnedViews
      );
      if (integralCoverage) {
        view.relatedOwnership = integralCoverage;
        return view;
      }
    }

    // 4. Priorité 2 — Même numéro de tome déjà possédé sous une autre fiche / un autre titre (ex. Boule & Bill T.6)
    if (!effectiveIsIntegral && view.volumeNumber !== null) {
      const targetVol = normalizeSeriesNumber(view.volumeNumber);
      if (targetVol) {
        for (const { bookRow: br, view: mv } of ownedRowsWithCatalog) {
          if (mv.isIntegral) continue;
          const candVol = normalizeSeriesNumber(mv.volumeNumber ?? mv.volumeLabel ?? br.volume_number);
          if (candVol !== targetVol) continue;
          const pageRatio =
            view.pageCount && mv.pageCount && view.pageCount > 0 && mv.pageCount > 0
              ? Math.max(view.pageCount, mv.pageCount) / Math.min(view.pageCount, mv.pageCount)
              : 1;
          const sameSeriesOrCompatibleCut =
            pageRatio < 1.65 &&
            !hasDistinctEditionCutTag(mv.seriesName) &&
            !hasDistinctEditionCutTag(view.seriesName);
          if (sameSeriesOrCompatibleCut) {
            view.relatedOwnership = {
              kind: 'same_volume_other_edition',
              matchedBookId: mv.id,
              matchedBookTitle: mv.title,
              matchedVolumeLabel: mv.volumeLabel ?? (mv.volumeNumber !== null ? String(mv.volumeNumber) : null)
            };
            return view;
          }
        }
      }
    }

    // 5. Priorité 3a — Autre découpage éditorial possédé dans une série sœur de la même franchise (ex. Fables Nomad)
    const isGraphicMedia =
      view.mainCategory === 'BD' || view.mainCategory === 'Manga' || view.mainCategory === 'Comics';

    for (const sib of matchingSiblingSummaries) {
      if (sib.series_id === view.seriesId || sib.series_id === bookRow.series_id) continue;
      if (sib.owned_count <= 0) continue;

      const sibOwnedBooks = ownedRowsWithCatalog
        .filter(({ view: mv }) => mv.seriesId === sib.series_id)
        .map(({ view: mv }) => mv);
      const sibMedianPages = computeMedianPageCount(
        sibOwnedBooks.map((b) => ({
          pageCount: b.pageCount,
          isIntegral: b.isIntegral,
          isHorsSerie: b.isHorsSerie
        }))
      );
      const pageRatio =
        isGraphicMedia && view.pageCount && sibMedianPages && view.pageCount > 0 && sibMedianPages > 0
          ? Math.max(view.pageCount, sibMedianPages) / Math.min(view.pageCount, sibMedianPages)
          : 1;
      const hasCutTagDiff =
        hasDistinctEditionCutTag(sib.canonical_name) ||
        hasDistinctEditionCutTag(sib.edition_signature) ||
        hasDistinctEditionCutTag(view.seriesName) ||
        hasDistinctEditionCutTag(view.collectionName);

      if (pageRatio >= 1.55 || hasCutTagDiff) {
        view.relatedOwnership = {
          kind: 'other_edition_in_franchise',
          relatedSeriesId: sib.series_id,
          relatedSeriesName: sib.canonical_name,
          ownedCountInRelatedSeries: sib.owned_count
        };
        return view;
      }
    }

    // 6. Priorité 3b — Même série illustrée (BD/Manga/Comics uniquement — jamais les romans/essais !),
    //    mais autre découpage éditorial par pagination divergente (ex. 3 Adolf 2 vol. 610-732 p. vs 4 vol. 287 p.)
    if (isGraphicMedia && !effectiveIsIntegral && view.pageCount && view.pageCount > 0) {
      const sameSeriesIds = new Set<string>(
        [view.seriesId, bookRow.series_id].filter((id): id is string => Boolean(id))
      );
      const sameSeriesOwnedUnitary = ownedRowsWithCatalog
        .filter(
          ({ bookRow: br, view: mv }) =>
            !mv.isIntegral &&
            ((mv.seriesId && sameSeriesIds.has(mv.seriesId)) || (br.series_id && sameSeriesIds.has(br.series_id)))
        )
        .map(({ view: mv }) => mv);

      const ownedMedianPages = computeMedianPageCount(
        sameSeriesOwnedUnitary.map((b) => ({
          pageCount: b.pageCount,
          isIntegral: b.isIntegral,
          isHorsSerie: b.isHorsSerie
        }))
      );

      if (sameSeriesOwnedUnitary.length > 0 && ownedMedianPages && ownedMedianPages > 0) {
        const pageRatio = Math.max(view.pageCount, ownedMedianPages) / Math.min(view.pageCount, ownedMedianPages);
        const isSubstantialRecutVolume = ownedMedianPages >= 150 || view.pageCount >= 320;
        if (pageRatio >= 1.65 && isSubstantialRecutVolume) {
          view.relatedOwnership = {
            kind: 'other_edition_in_franchise',
            relatedSeriesId: view.seriesId ?? bookRow.series_id ?? undefined,
            relatedSeriesName: effectiveSeriesLabel || undefined,
            ownedCountInRelatedSeries: sameSeriesOwnedUnitary.length
          };
          return view;
        }
      }
    }

    view.relatedOwnership = null;
    return view;
  }

  /**
   * Résout un lot d'ISBNs via les 3 étages et applique éventuellement l'action Foyer (`owned` / `wish`).
   */
  async resolveIsbns(input: {
    rawIsbns: string[];
    channel: AcquisitionChannel;
    action: 'preview' | 'owned' | 'wish';
    userId: string;
    libraryId: string;
    forceRefresh?: boolean;
    skipActivityLog?: boolean;
  }): Promise<{ traceId: string; results: ResolveIsbnItemResult[] }> {
    const traceId = generateId('trc');
    const results: ResolveIsbnItemResult[] = [];

    for (const raw of input.rawIsbns) {
      const startedAt = Date.now();
      const isbn13 = isbnUtil.normalizeToIsbn13(raw);
      if (!isbn13) {
        this.logRepo.safeAppend({
          traceId,
          userId: input.userId,
          channel: input.channel,
          stage: 'stage1_isbn',
          step: 'invalid_isbn',
          status: 'warn',
          durationMs: Date.now() - startedAt,
          summary: `ISBN invalide ignoré : "${raw}"`,
          payload: { rawIsbn: raw, action: input.action }
        });
        results.push({
          isbn13: raw,
          found: false,
          fromCache: false,
          book: null,
          enqueuedSeriesExpandJobId: null,
          error: 'ISBN invalide'
        });
        continue;
      }

      // 1. Recherche O(1) dans le Catalogue Central (sauf forceRefresh ou squelette d'intégrale vide à auto-réparer)
      let bookRow = this.catalogRepo.findBookByIsbn13(isbn13);
      let fromCache = Boolean(bookRow);
      const isIncompleteCachedIntegral = Boolean(
        bookRow &&
          bookRow.is_integral === 1 &&
          parseJsonStringArray(bookRow.included_volumes_json).length === 0 &&
          !parseJsonStringArray(bookRow.locked_fields_json).includes('includedVolumes') &&
          !parseJsonStringArray(bookRow.collective_locked_fields_json).includes('includedVolumes') &&
          !this.incompleteIntegralRefreshAttempted.has(isbn13)
      );
      let enqueuedSeriesExpandJobId: string | null = null;
      let externalLogMeta: {
        matchedExisting: boolean;
        matchReason: string;
        resolvedSeriesId: string | null;
        contributingSources: string[];
        wikidataWorkQid: string | null;
        inventaireWorkUri: string | null;
        seriesGuard?: unknown;
      } | null = null;

      if (!bookRow || input.forceRefresh || isIncompleteCachedIntegral) {
        const prevBookRow = bookRow;
        if (isIncompleteCachedIntegral) {
          if (this.incompleteIntegralRefreshAttempted.size >= 1000) {
            this.incompleteIntegralRefreshAttempted.clear();
          }
          this.incompleteIntegralRefreshAttempted.add(isbn13);
        }
        fromCache = false;
        const draft = await this.comparisonService.collectAndArbitrate(isbn13);

        if (!draft) {
          if (prevBookRow) {
            // Repli sûr sur la fiche locale existante si les API externes sont temporairement indisponibles
            bookRow = prevBookRow;
            fromCache = true;
          } else {
            this.logRepo.safeAppend({
              traceId,
              userId: input.userId,
              channel: input.channel,
              stage: 'stage2_comparison',
              step: 'collect',
              status: 'warn',
              durationMs: Date.now() - startedAt,
              summary: `Aucune notice trouvée pour ISBN ${isbn13}`,
              payload: { isbn13, action: input.action, outcome: 'not_found' }
            });
            results.push({
              isbn13,
              found: false,
              fromCache: false,
              book: null,
              enqueuedSeriesExpandJobId: null
            });
            continue;
          }
        }

        if (draft) {
        const now = new Date().toISOString();

        // 2. Étage 3 : Résolution Franchise -> Découpage Éditorial
        let resolvedSeriesId: string | null = null;
        let shouldEnqueueSeriesExpand = false;
        if (draft.seriesName) {
          const { series, addedNewDiscoverySignal } = this.seriesGraphService.resolveOrCreateSeriesCut({
            seriesName: draft.seriesName,
            wikidataSeriesQid: draft.wikidataSeriesQid,
            bnfEnsembleId: draft.bnfEnsembleId,
            bookTitle: draft.title,
            volumeNumber: draft.volumeNumber,
            isHorsSerie: draft.isHorsSerie,
            isIntegral: draft.isIntegral,
            wikidataWorkQid: draft.wikidataWorkQid,
            pageCount: draft.pageCount,
            collectionName: draft.collectionName,
            publisher: draft.publisher,
            mainCategory: draft.mainCategory,
            authors: draft.authors,
            illustrators: draft.illustrators,
            now
          });
          resolvedSeriesId = series.id;
          // Diffère l'enfilement de `series_expand` APRÈS `upsertBookAutomatic` + `upsertBookEdition`
          // afin que le worker dispose TOUJOURS du 1er livre (catégorie média, éditeur, pagination, dessinateurs)
          // avant d'évaluer les garde-fous média/découpage (élimine la race condition `seriesMediaFamily === 'neutral'`).
          shouldEnqueueSeriesExpand = series.is_complete_expanded === 0 || addedNewDiscoverySignal;
        }

        // 3. Rattachement éventuel à une œuvre déjà existante :
        //    Ordre strict : ISBN -> Q-ID Wikidata (si même tome/nature) -> titre distinctif dans la série -> n° de tome (UNIQUEMENT si contenu compatible)
        const resolvedSeriesRow = resolvedSeriesId ? this.catalogRepo.findSeriesById(resolvedSeriesId) : null;
        const seriesLabelForConflict = resolvedSeriesRow?.canonical_name ?? draft.seriesName ?? '';
        const hasVolumeOrNatureConflict = (candidate: BookRow | null): boolean => {
          if (!candidate) return false;
          if (Boolean(candidate.is_integral) !== Boolean(draft.isIntegral)) return true;
          const candPart = extractPartHint(candidate.title);
          const draftPart = extractPartHint(draft.title);
          if (candPart !== null && draftPart !== null && candPart !== draftPart) {
            return true;
          }
          if (
            candidate.volume_number !== null &&
            draft.volumeNumber !== null &&
            candidate.volume_number !== draft.volumeNumber
          ) {
            // Tolère uniquement une réédition à numérotation décalée du MÊME album au titre distinctif identique
            // (ex. Tintin en Amérique #2 Casterman <-> #3 Wikidata), jamais un titre générique (3 Adolf) ni deux parties distinctes (Naheulbeuk).
            const draftNonGeneric = !isGenericVolumeTitle(draft.title, seriesLabelForConflict);
            const candNonGeneric = !isGenericVolumeTitle(candidate.title, seriesLabelForConflict);
            const draftCompact = compactAlnumKey(draft.title);
            const candCompact = compactAlnumKey(candidate.title);
            const sameDistinctiveTitle =
              draftNonGeneric &&
              candNonGeneric &&
              ((Boolean(draft.normalizedTitle) && candidate.normalized_title === draft.normalizedTitle) ||
                (draftCompact.length >= 8 && draftCompact === candCompact) ||
                (Boolean(extractFranchiseBaseName(draft.title).normalizedKey) &&
                  extractFranchiseBaseName(candidate.title).normalizedKey ===
                    extractFranchiseBaseName(draft.title).normalizedKey) ||
                (tokenOverlapRatio(draft.title, candidate.title) >= 0.8 &&
                  tokenOverlapRatio(candidate.title, draft.title) >= 0.8));
            if (!sameDistinctiveTitle) {
              return true;
            }
          }
          return false;
        };
        const wikidataCandidate = draft.wikidataWorkQid
          ? this.catalogRepo.findBookByWikidataQid(draft.wikidataWorkQid)
          : null;
        let matchReason = 'new_book';
        let existingWork: BookRow | null = null;
        if (bookRow) {
          existingWork = bookRow;
          matchReason = 'existing_isbn_refresh';
        } else if (wikidataCandidate && !hasVolumeOrNatureConflict(wikidataCandidate)) {
          existingWork = wikidataCandidate;
          matchReason = 'wikidata_qid';
        }

        if (!existingWork && resolvedSeriesId) {
          const seriesLabel = resolvedSeriesRow?.canonical_name ?? draft.seriesName ?? '';
          const isGeneric = isGenericVolumeTitle(draft.title, seriesLabel);

          if (!isGeneric && draft.normalizedTitle) {
            const byExact = this.catalogRepo.findBookInSeriesByNormalizedTitle(resolvedSeriesId, draft.normalizedTitle);
            if (byExact && !hasVolumeOrNatureConflict(byExact)) {
              existingWork = byExact;
              matchReason = 'series_exact_title';
            } else {
              const strippedIn = extractFranchiseBaseName(draft.title).normalizedKey;
              const compactIn = compactAlnumKey(draft.title);
              const seriesBooks = this.catalogRepo.listBooksBySeriesId(resolvedSeriesId);
              existingWork =
                seriesBooks.find((b) => {
                  if (hasVolumeOrNatureConflict(b)) return false;
                  if (isGenericVolumeTitle(b.title, seriesLabel)) return false;
                  if (compactIn.length >= 8 && compactAlnumKey(b.title) === compactIn) return true;
                  if (strippedIn && extractFranchiseBaseName(b.title).normalizedKey === strippedIn) return true;
                  return tokenOverlapRatio(draft.title, b.title) >= 0.8 && tokenOverlapRatio(b.title, draft.title) >= 0.8;
                }) ?? null;
              if (existingWork) {
                matchReason = 'series_fuzzy_title';
              }
            }
          }

          if (!existingWork && draft.volumeNumber && !draft.isHorsSerie && !draft.isIntegral) {
            const volCandidate = this.catalogRepo.findBookInSeriesByVolume(resolvedSeriesId, draft.volumeNumber);
            if (volCandidate) {
              // Garde-fou anti-décalage éditorial (ex. France Loisirs T.3 = "Le Tour de Gaule" vs Astérix canonique T.3 = "Astérix et les Goths") :
              // si l'œuvre canonique en base porte un Q-ID Wikidata + titre distinctif et que l'édition entrante porte un titre distinctif
              // incompatible sans le même Q-ID, ne pas écraser l'œuvre canonique !
              const canonicalDistinct =
                Boolean(volCandidate.wikidata_qid) &&
                !isGenericVolumeTitle(volCandidate.title, seriesLabel) &&
                !isGeneric &&
                (!draft.wikidataWorkQid || draft.wikidataWorkQid !== volCandidate.wikidata_qid);
              const titleOverlap = Math.max(
                tokenOverlapRatio(draft.title, volCandidate.title),
                tokenOverlapRatio(volCandidate.title, draft.title)
              );
              if (!canonicalDistinct || titleOverlap >= 0.4) {
                const cmp = compareSameVolumeContent(volCandidate, {
                  title: draft.title,
                  wikidataWorkQid: draft.wikidataWorkQid,
                  pageCount: draft.pageCount,
                  collectionName: draft.collectionName,
                  publisher: draft.publisher,
                  seriesName: seriesLabel,
                  authors: draft.authors,
                  illustrators: draft.illustrators
                });
                // Ne JAMAIS fusionner deux livres distincts dans la même fiche `books` sur le seul motif
                // `same_edition_probable_retranslation` (titres propres totalement divergents sans Q-ID commun :
                // évite qu'une série homonyme ex. Merlin Istin/Demare ou un hors-série n'écrase un album possédé).
                if (cmp.sameContent && cmp.reason !== 'same_edition_probable_retranslation') {
                  existingWork = volCandidate;
                  matchReason = `series_volume:${cmp.reason}`;
                }
              }
            }
          }
        }

        // 4. Téléchargement & compression WebP via cascade multi-éditions avant iTunes (disque /data/covers/)
        let coverKey: string | null = bookRow?.cover_key ?? existingWork?.cover_key ?? null;
        if (!coverKey) {
          // Niveau 1 : Candidats API directs + CDN librairies sur l'ISBN scanné (sans iTunes)
          const storedCdn = await this.coverService.resolveBestCoverFromCascade({
            isbn13,
            candidateUrls: draft.coverCandidates,
            skipTitleFallback: true
          });
          if (storedCdn) {
            coverKey = storedCdn.coverKey;
          }
        }
        if (!coverKey) {
          // Niveau 2a (0 ms) : Réutilisation locale d'une couverture de la même franchise / même album
          coverKey = this.findLocalReusableCover({
            franchiseId: resolvedSeriesRow?.franchise_id ?? null,
            seriesName: resolvedSeriesRow?.canonical_name ?? draft.seriesName ?? '',
            title: draft.title,
            normalizedTitle: draft.normalizedTitle,
            authors: draft.authors,
            isIntegral: draft.isIntegral,
            excludeBookId: existingWork?.id
          });
        }
        if (!coverKey && this.connectors?.inventaire.fetchWorkEditions && (draft.wikidataWorkQid || draft.inventaireWorkUri)) {
          // Niveau 2b (multi-éditions Graphe avant iTunes) : éditions sœurs Inventaire.io P629
          const workUri = draft.wikidataWorkQid ? `wd:${draft.wikidataWorkQid}` : draft.inventaireWorkUri!;
          const workEd = await this.connectors.inventaire
            .fetchWorkEditions(workUri)
            .catch(() => ({ isbn13s: [] as string[], coverUrls: [] as string[] }));
          const siblingIsbns = workEd.isbn13s.filter((sib) => sib !== isbn13).slice(0, 4);
          if (siblingIsbns.length > 0 || workEd.coverUrls.length > 0) {
            const consensus = await this.coverService.electBestCoverFromMultiEditions({
              isbn13s: siblingIsbns,
              candidateUrls: workEd.coverUrls,
              maxEditions: 4,
              maxDistinctStored: 4
            });
            if (consensus.winner) {
              coverKey = consensus.winner.coverKey;
            }
          }
        }
        if (!coverKey) {
          // Niveau 3 (dernier recours régulé) : Apple Books / iTunes FR
          const storedItunes = await this.coverService.resolveBestCoverFromCascade({
            isbn13: null,
            candidateUrls: [],
            title: draft.title,
            author: draft.authors[0],
            skipTitleFallback: false
          });
          if (storedItunes) {
            coverKey = storedItunes.coverKey;
          }
        }

        const baseCanonicalId = draft.wikidataWorkQid
          ? `wd:${draft.wikidataWorkQid}`
          : draft.inventaireWorkUri
            ? `inv:${draft.inventaireWorkUri}`
            : `isbn:${isbn13}`;
        const existingByBaseCanonical = !existingWork ? this.catalogRepo.findBookByWorkCanonicalId(baseCanonicalId) : null;
        const canonicalSharedWithOtherVolume =
          Boolean(existingByBaseCanonical && hasVolumeOrNatureConflict(existingByBaseCanonical)) ||
          Boolean(wikidataCandidate && hasVolumeOrNatureConflict(wikidataCandidate));
        const workCanonicalId =
          existingWork?.work_canonical_id ??
          (canonicalSharedWithOtherVolume
            ? `${baseCanonicalId}:vol:${draft.volumeNumber ?? isbn13}`
            : baseCanonicalId);
        const effectiveWikidataWorkQid = canonicalSharedWithOtherVolume ? null : draft.wikidataWorkQid;

        // Si l'œuvre canonique existe déjà avec un n° de tome établi (Q-ID Wikidata ou correspondance
        // par titre distinctif dans la même série), une réédition à ancienne numérotation (ex. Dupuis 1974
        // ou Tintin Casterman vs Wikidata) ne doit jamais écraser son n° de tome canonique.
        const preserveCanonicalVol = Boolean(
          existingWork &&
            existingWork.volume_number !== null &&
            ((existingWork.wikidata_qid && !draft.wikidataWorkQid) ||
              matchReason === 'series_exact_title' ||
              matchReason === 'series_fuzzy_title')
        );

        // Secours Étage 3 : si une intégrale BnF liste les titres des albums réunis (`748$a` / `300$a Réunit : "Marie" ; "Serge" ; "Les hommes"`)
        // sans numéros directs (ex. si Inventaire.io n'a pas répondu), résoudre les numéros de tomes depuis les œuvres de la série.
        let effectiveIncludedVolumes = draft.includedVolumes;
        if (
          draft.isIntegral &&
          effectiveIncludedVolumes.length < 2 &&
          (draft.includedWorkTitles?.length ?? 0) >= 2 &&
          resolvedSeriesId
        ) {
          const seriesBooksForTitles = this.catalogRepo.listBooksBySeriesId(resolvedSeriesId);
          const matchedVols = new Set<string>();
          for (const wt of draft.includedWorkTitles!) {
            const normWt = normalizeTextKey(wt);
            if (!normWt) continue;
            const found = seriesBooksForTitles.find(
              (sb) =>
                sb.is_integral === 0 &&
                sb.volume_number !== null &&
                (sb.normalized_title === normWt ||
                  (tokenOverlapRatio(wt, sb.title) >= 0.85 && tokenOverlapRatio(sb.title, wt) >= 0.85))
            );
            if (found?.volume_number !== null && found?.volume_number !== undefined) {
              matchedVols.add(String(found.volume_number));
            }
          }
          if (matchedVols.size >= 2) {
            effectiveIncludedVolumes = Array.from(matchedVols).sort((a, b) => parseFloat(a) - parseFloat(b));
          }
        }

        // Écriture Catalogue Central (Couche 1) en respectant STRICTEMENT locked_fields_json (Couche 2 Admin)
        const proposedBookId = existingWork?.id ?? generateId('bk');
        bookRow = this.catalogRepo.upsertBookAutomatic({
          id: proposedBookId,
          workCanonicalId,
          seriesId: resolvedSeriesId,
          title: draft.title,
          normalizedTitle: draft.normalizedTitle,
          volumeNumber: preserveCanonicalVol ? existingWork!.volume_number : draft.volumeNumber,
          volumeLabel: preserveCanonicalVol ? existingWork!.volume_label : draft.volumeLabel,
          sortOrder: preserveCanonicalVol ? existingWork!.sort_order : draft.sortOrder,
          isHorsSerie: draft.isHorsSerie,
          isIntegral: draft.isIntegral,
          includedVolumes: effectiveIncludedVolumes,
          authors: draft.authors,
          scriptwriters: draft.scriptwriters,
          illustrators: draft.illustrators,
          colorists: draft.colorists,
          publisher: draft.publisher,
          collectionName: draft.collectionName,
          publishYear: draft.publishYear,
          pageCount: draft.pageCount,
          description: draft.description,
          language: draft.language,
          mainCategory: draft.mainCategory,
          subgenres: draft.subgenres,
          coverKey,
          wikidataQid: effectiveWikidataWorkQid,
          inventaireUri: draft.inventaireWorkUri,
          sourceOrigin: 'auto',
          now
        });

        this.catalogRepo.upsertBookEdition({
          isbn13,
          bookId: bookRow.id,
          publisher: draft.publisher,
          collectionName: draft.collectionName,
          publishYear: draft.publishYear,
          pageCount: draft.pageCount,
          coverKey,
          source: draft.contributingSources[0] ?? 'auto',
          now
        });

        if (resolvedSeriesId) {
          this.catalogRepo.recountSeriesVolumes(resolvedSeriesId, now);
          if (shouldEnqueueSeriesExpand) {
            const activeJob = this.jobRepo.findActiveJobByTypeAndPayloadKey('series_expand', resolvedSeriesId);
            if (!activeJob) {
              const job = this.jobRepo.createJob({
                id: generateId('job'),
                type: 'series_expand',
                userId: input.userId,
                libraryId: input.libraryId,
                payload: { seriesId: resolvedSeriesId },
                progressTotal: 1,
                now
              });
              enqueuedSeriesExpandJobId = job.id;
              this.onJobChanged?.(job);
              this.onJobEnqueued?.();
            } else {
              enqueuedSeriesExpandJobId = activeJob.id;
            }
          }
        }

        const matchedExisting = Boolean(existingWork) || bookRow.id !== proposedBookId;
        const finalMatchReason =
          matchReason !== 'new_book'
            ? matchReason
            : bookRow.id !== proposedBookId
              ? 'canonical_id'
              : 'new_book';

        externalLogMeta = {
          matchedExisting,
          matchReason: finalMatchReason,
          resolvedSeriesId,
          contributingSources: draft.contributingSources,
          wikidataWorkQid: draft.wikidataWorkQid,
          inventaireWorkUri: draft.inventaireWorkUri,
          seriesGuard: draft.seriesGuardVerdict
        };
        }
      }

      if (!bookRow) continue;

      // 5. Liaison Foyer (si action === 'owned' | 'wish') SANS JAMAIS écraser overrides_json (Couche 3)
      let libBook = this.libraryRepo.findLibraryBook(input.libraryId, bookRow.id);
      if (input.action === 'owned' || input.action === 'wish') {
        libBook = this.libraryRepo.upsertLibraryBookStatus({
          libraryId: input.libraryId,
          bookId: bookRow.id,
          status: input.action,
          wishedByUserId: input.action === 'wish' ? input.userId : null,
          now: new Date().toISOString()
        });
      }

      const mergedView = this.enrichBookOwnershipContext(
        input.libraryId,
        bookRow,
        this.buildMergedBookView(bookRow, libBook),
        { libBook }
      );

      if (fromCache) {
        this.logRepo.safeAppend({
          traceId,
          userId: input.userId,
          channel: input.channel,
          stage: 'stage1_isbn',
          step: 'cache_hit',
          status: 'ok',
          durationMs: Date.now() - startedAt,
          summary: `ISBN ${isbn13} -> cache catalogue "${mergedView.title}" [statut: ${mergedView.ownershipStatus}${mergedView.ownedViaIntegral ? ', via intégrale' : ''}${mergedView.relatedOwnership ? `, lien: ${mergedView.relatedOwnership.kind}` : ''}, action: ${input.action}]`,
          payload: {
            isbn13,
            bookId: bookRow.id,
            title: mergedView.title,
            seriesId: bookRow.series_id,
            volumeNumber: bookRow.volume_number,
            isIntegral: bookRow.is_integral === 1,
            workCanonicalId: bookRow.work_canonical_id,
            wikidataQid: bookRow.wikidata_qid,
            ownershipStatus: mergedView.ownershipStatus,
            ownedViaIntegral: mergedView.ownedViaIntegral?.integralBookId ?? null,
            relatedOwnership: mergedView.relatedOwnership ?? null,
            action: input.action,
            fromCache: true,
            knownIsbnsCount: mergedView.knownIsbns.length
          }
        });
      } else if (externalLogMeta) {
        this.logRepo.safeAppend({
          traceId,
          userId: input.userId,
          channel: input.channel,
          stage: 'stage3_ingestion',
          step: 'upsert_catalog',
          status: 'ok',
          durationMs: Date.now() - startedAt,
          summary: `ISBN ${isbn13} résolu (${externalLogMeta.matchedExisting ? 'fusionné' : 'nouveau'}) -> "${bookRow.title}" [statut: ${mergedView.ownershipStatus}${mergedView.ownedViaIntegral ? ', via intégrale' : ''}${mergedView.relatedOwnership ? `, lien: ${mergedView.relatedOwnership.kind}` : ''}] (${externalLogMeta.contributingSources.join(', ')})`,
          payload: {
            isbn13,
            bookId: bookRow.id,
            seriesId: externalLogMeta.resolvedSeriesId,
            volumeNumber: bookRow.volume_number,
            isIntegral: bookRow.is_integral === 1,
            workCanonicalId: bookRow.work_canonical_id,
            wikidataWorkQid: externalLogMeta.wikidataWorkQid,
            inventaireWorkUri: externalLogMeta.inventaireWorkUri,
            outcome: externalLogMeta.matchedExisting ? 'merged_existing_book' : 'created_new_book',
            matchReason: externalLogMeta.matchReason,
            ownershipStatus: mergedView.ownershipStatus,
            ownedViaIntegral: mergedView.ownedViaIntegral?.integralBookId ?? null,
            relatedOwnership: mergedView.relatedOwnership ?? null,
            action: input.action,
            knownIsbnsCount: mergedView.knownIsbns.length,
            contributingSources: externalLogMeta.contributingSources,
            seriesGuard: externalLogMeta.seriesGuard
          }
        });
      }

      results.push({
        isbn13,
        found: true,
        fromCache,
        book: mergedView,
        enqueuedSeriesExpandJobId
      });
    }

    if (!input.skipActivityLog && (input.action === 'owned' || input.action === 'wish')) {
      const addedBooks = results
        .filter((r): r is ResolveIsbnItemResult & { book: BookView } => r.found && Boolean(r.book))
        .map((r) => r.book);
      if (addedBooks.length === 1) {
        this.activityService?.record({
          libraryId: input.libraryId,
          actorUserId: input.userId,
          actionType: input.action === 'owned' ? 'book_added_owned' : 'book_added_wish',
          category: 'books',
          targetType: 'book',
          targetId: addedBooks[0].id,
          targetLabel: addedBooks[0].title,
          details: { channel: input.channel }
        });
      } else if (addedBooks.length > 1) {
        const items = buildActivityItems(
          addedBooks.map((b) => ({ id: b.id, title: b.title, kind: 'book' }))
        );
        this.activityService?.record({
          libraryId: input.libraryId,
          actorUserId: input.userId,
          actionType: 'books_batch_status',
          category: 'books',
          targetType: 'batch',
          targetId: null,
          targetLabel: addedBooks[0].title,
          details: {
            count: addedBooks.length,
            status: input.action,
            channel: input.channel,
            items
          }
        });
      }
    }

    return { traceId, results };
  }

  /**
   * Phase 3C — Enrichit une fiche tome déjà existante d'une série à partir d'un ISBN-13 résolu
   * en réutilisant EXACTEMENT le moteur Étage 2 (Tableau Comparatif + Cascade couvertures WebP) :
   * - Zéro boucle infinie (ne relance JAMAIS series_expand),
   * - Zéro déplacement hors de la série et préservation du numéro canonique déjà établi,
   * - Zéro collision ISBN avec un autre tome de la base,
   * - Respect strict de Couche 2 (`locked_fields_json`) et Couche 3 (`overrides_json`).
   */
  async enrichExistingBookByIsbn(
    bookId: string,
    rawIsbn: string,
    siblingIsbns: string[] = [],
    siblingEditionsMeta?: Map<string, Partial<DiscoveredEditionCandidate>>,
    preferredLineage?: EditionLineage | null
  ): Promise<{ enriched: boolean; coverAdded: boolean }> {
    const existing = this.catalogRepo.findBookById(bookId);
    const isbn13 = isbnUtil.normalizeToIsbn13(rawIsbn);
    if (!existing || !isbn13) return { enriched: false, coverAdded: false };

    // Garde-fou anti-collision : ne jamais rattacher un ISBN qui appartient déjà à un autre livre du catalogue
    const ownerOfIsbn = this.catalogRepo.findBookByIsbn13(isbn13);
    if (ownerOfIsbn && ownerOfIsbn.id !== existing.id) {
      return { enriched: false, coverAdded: false };
    }

    const draft = await this.comparisonService.collectAndArbitrate(isbn13);
    if (!draft) return { enriched: false, coverAdded: false };

    const safeSiblingIsbns = Array.from(
      new Set(
        [isbn13, ...siblingIsbns]
          .map((x) => isbnUtil.normalizeToIsbn13(x))
          .filter((x): x is string => {
            if (!x) return false;
            const owner = this.catalogRepo.findBookByIsbn13(x);
            return !owner || owner.id === existing.id;
          })
      )
    ).slice(0, 4);

    const hadCover = Boolean(existing.cover_key);
    let coverKey: string | null = existing.cover_key ?? null;
    const coverByIsbn = new Map<string, string>();
    const seriesRow = existing.series_id ? this.catalogRepo.findSeriesById(existing.series_id) : null;
    const seriesLabel = seriesRow?.canonical_name ?? draft.seriesName ?? '';
    const existingAuthors = parseJsonStringArray(existing.authors_json);
    const effectiveAuthors = draft.authors.length > 0 ? draft.authors : existingAuthors;

    const preferredIsbns: string[] = [];
    if (preferredLineage) {
      for (const candidateIsbn of safeSiblingIsbns) {
        const meta = siblingEditionsMeta?.get(candidateIsbn);
        const lin = buildEditionLineage({
          isbn13: candidateIsbn,
          publisher: candidateIsbn === isbn13 ? (draft.publisher ?? meta?.publisher) : meta?.publisher,
          collectionName:
            candidateIsbn === isbn13 ? (draft.collectionName ?? meta?.collectionName) : meta?.collectionName
        });
        if (matchEditionLineageScore(preferredLineage, lin) >= 60) {
          preferredIsbns.push(candidateIsbn);
        }
      }
    }

    if (!coverKey && safeSiblingIsbns.length >= 2) {
      // Niveau 1 (multi-éditions) : consensus visuel dHash CDN sans iTunes, avec préférence d'édition de série
      const consensus = await this.coverService.electBestCoverFromMultiEditions({
        isbn13s: safeSiblingIsbns,
        candidateUrls: draft.coverCandidates,
        preferredIsbns,
        maxEditions: 4,
        maxDistinctStored: 4
      });
      if (consensus.winner) {
        coverKey = consensus.winner.coverKey;
      }
      for (const entry of consensus.distinctCovers) {
        const mappedIsbns = entry.sourceIsbns.length > 0 ? entry.sourceIsbns : entry.sourceIsbn ? [entry.sourceIsbn] : [];
        for (const srcIsbn of mappedIsbns) {
          if (!coverByIsbn.has(srcIsbn)) {
            coverByIsbn.set(srcIsbn, entry.cover.coverKey);
          }
        }
      }
    }

    if (!coverKey) {
      // Niveau 1 (single ISBN) : candidats directs API + CDN librairies sans iTunes
      const storedCdn = await this.coverService.resolveBestCoverFromCascade({
        isbn13,
        candidateUrls: draft.coverCandidates,
        skipTitleFallback: true
      });
      if (storedCdn) coverKey = storedCdn.coverKey;
    }

    if (!coverKey) {
      // Niveau 2a (0 ms local) : réutilisation depuis une autre édition/découpage de la même franchise ou du même album
      coverKey = this.findLocalReusableCover({
        franchiseId: seriesRow?.franchise_id ?? null,
        seriesName: seriesLabel,
        title: existing.title || draft.title,
        normalizedTitle: existing.normalized_title || draft.normalizedTitle,
        authors: effectiveAuthors,
        isIntegral: existing.is_integral === 1,
        excludeBookId: existing.id
      });
    }

    if (!coverKey) {
      // Niveau 3 (dernier recours régulé) : Apple Books / iTunes FR
      const storedItunes = await this.coverService.resolveBestCoverFromCascade({
        isbn13: null,
        candidateUrls: [],
        title: existing.title || draft.title,
        author: effectiveAuthors[0],
        skipTitleFallback: false
      });
      if (storedItunes) coverKey = storedItunes.coverKey;
    }

    const now = new Date().toISOString();
    const isOfficialFrenchCatalogDraft =
      (draft.contributingSources.includes('bnf') || draft.contributingSources.includes('sudoc')) &&
      (!draft.language || draft.language === 'fr' || draft.language === 'fre') &&
      Boolean(draft.title?.trim()) &&
      !isGenericVolumeTitle(draft.title, seriesLabel);
    const sameProvenWikidataWork = Boolean(
      existing.wikidata_qid && draft.wikidataWorkQid && existing.wikidata_qid === draft.wikidataWorkQid
    );
    const keepExistingTitle =
      Boolean(existing.title?.trim()) &&
      !isGenericVolumeTitle(existing.title, seriesLabel) &&
      !(sameProvenWikidataWork && isOfficialFrenchCatalogDraft);
    const effectiveTitle = keepExistingTitle ? existing.title : draft.title;
    const effectiveNormTitle = keepExistingTitle ? existing.normalized_title : draft.normalizedTitle;

    const existingScriptwriters = parseJsonStringArray(existing.scriptwriters_json);
    const existingIllustrators = parseJsonStringArray(existing.illustrators_json);
    const existingColorists = parseJsonStringArray(existing.colorists_json);
    const existingSubgenres = parseJsonStringArray(existing.subgenres_json);
    const existingIncluded = parseJsonStringArray(existing.included_volumes_json);

    this.catalogRepo.upsertBookAutomatic({
      id: existing.id,
      workCanonicalId: existing.work_canonical_id,
      seriesId: existing.series_id,
      title: effectiveTitle,
      normalizedTitle: effectiveNormTitle,
      volumeNumber: existing.volume_number !== null ? existing.volume_number : draft.volumeNumber,
      volumeLabel: existing.volume_label ?? draft.volumeLabel,
      sortOrder: existing.sort_order !== null ? existing.sort_order : draft.sortOrder,
      isHorsSerie: existing.is_hors_serie === 1,
      isIntegral: existing.is_integral === 1,
      includedVolumes: existingIncluded.length > 0 ? existingIncluded : draft.includedVolumes,
      authors: effectiveAuthors,
      scriptwriters: draft.scriptwriters.length > 0 ? draft.scriptwriters : existingScriptwriters,
      illustrators: draft.illustrators.length > 0 ? draft.illustrators : existingIllustrators,
      colorists: draft.colorists.length > 0 ? draft.colorists : existingColorists,
      publisher: draft.publisher ?? existing.publisher,
      collectionName: draft.collectionName ?? existing.collection_name,
      publishYear: draft.publishYear ?? existing.publish_year,
      pageCount: draft.pageCount ?? existing.page_count,
      description: draft.description ?? existing.description,
      language: draft.language || existing.language || 'fr',
      mainCategory:
        draft.mainCategory !== 'Autre' &&
        (existing.main_category === 'Autre' || draft.categoryConfidence === 'explicit')
          ? draft.mainCategory
          : existing.main_category,
      subgenres: draft.subgenres.length > 0 ? draft.subgenres : existingSubgenres,
      coverKey,
      wikidataQid: existing.wikidata_qid ?? draft.wikidataWorkQid,
      inventaireUri: existing.inventaire_uri ?? draft.inventaireWorkUri,
      sourceOrigin: existing.source_origin,
      now
    });

    this.catalogRepo.upsertBookEdition({
      isbn13,
      bookId: existing.id,
      publisher: draft.publisher,
      collectionName: draft.collectionName,
      publishYear: draft.publishYear,
      pageCount: draft.pageCount,
      coverKey: coverByIsbn.get(isbn13) ?? coverKey,
      source: draft.contributingSources[0] ?? 'auto',
      now
    });

    // Enregistre également les éditions sœurs découvertes (avec leurs métadonnées propres & couvertures) dans l'Œuvre abstraite
    for (const sibIsbn of safeSiblingIsbns) {
      if (sibIsbn === isbn13) continue;
      const meta = siblingEditionsMeta?.get(sibIsbn);
      this.catalogRepo.upsertBookEdition({
        isbn13: sibIsbn,
        bookId: existing.id,
        publisher: meta?.publisher ?? null,
        collectionName: meta?.collectionName ?? null,
        publishYear: meta?.publishYear ?? null,
        pageCount: meta?.pageCount ?? null,
        coverKey: coverByIsbn.get(sibIsbn) ?? null,
        source: meta?.source ?? 'bnf',
        now
      });
    }

    return {
      enriched: true,
      coverAdded: !hadCover && Boolean(coverKey)
    };
  }

  /**
   * Niveau 2a (0 ms local) : cherche une couverture WebP déjà présente dans le Catalogue Central
   * sur un autre découpage de la même franchise (ex. "Spirou et Fantasio en albums" pour un tome
   * de "La collection Spirou et Fantasio") ou un autre ouvrage portant exactement le même titre distinctif
   * avec auteur ou série compatible.
   */
  private findLocalReusableCover(input: {
    franchiseId?: string | null;
    seriesName: string;
    title: string;
    normalizedTitle: string;
    authors: string[];
    isIntegral: boolean;
    excludeBookId?: string;
  }): string | null {
    if (!input.normalizedTitle || isGenericVolumeTitle(input.title, input.seriesName)) {
      return null;
    }

    // 1. Même franchise (exact puis fuzzy)
    if (input.franchiseId) {
      const exact = this.catalogRepo.findFranchiseCoverByNormalizedTitle(
        input.franchiseId,
        input.normalizedTitle,
        input.isIntegral,
        input.excludeBookId
      );
      if (exact) return exact;

      const strippedIn = extractFranchiseBaseName(input.title).normalizedKey;
      const franchiseBooks = this.catalogRepo.listCoveredBooksInFranchise(input.franchiseId);
      for (const cand of franchiseBooks) {
        if (input.excludeBookId && cand.id === input.excludeBookId) continue;
        if (Boolean(cand.is_integral) !== input.isIntegral) continue;
        if (isGenericVolumeTitle(cand.title, input.seriesName)) continue;
        if (strippedIn && extractFranchiseBaseName(cand.title).normalizedKey === strippedIn) {
          return cand.cover_key;
        }
        if (tokenOverlapRatio(input.title, cand.title) >= 0.8 && tokenOverlapRatio(cand.title, input.title) >= 0.8) {
          return cand.cover_key;
        }
      }
    }

    // 2. Même titre normalisé distinctif (>= 4 car.) dans le catalogue local avec auteur ou série compatible
    if (input.normalizedTitle.length >= 4) {
      const sameTitleBooks = this.catalogRepo.listCoveredBooksByNormalizedTitle(
        input.normalizedTitle,
        input.isIntegral,
        input.excludeBookId
      );
      const strippedSelfSeries = input.seriesName ? stripCompilationSeriesPrefix(input.seriesName) : '';

      for (const cand of sameTitleBooks) {
        const candAuthors = parseJsonStringArray(cand.authors_json);
        const authorMatches =
          input.authors.length > 0 &&
          candAuthors.some((ca) => input.authors.some((ia) => matchesAuthorName(ca, ia)));
        if (authorMatches) return cand.cover_key;

        if (cand.series_id && strippedSelfSeries) {
          const candSeries = this.catalogRepo.findSeriesById(cand.series_id);
          if (candSeries) {
            const strippedCandSeries = stripCompilationSeriesPrefix(candSeries.canonical_name);
            const overlap = Math.max(
              tokenOverlapRatio(strippedSelfSeries, strippedCandSeries),
              tokenOverlapRatio(strippedCandSeries, strippedSelfSeries)
            );
            if (overlap >= 0.6) return cand.cover_key;
          }
        }
      }
    }

    return null;
  }

  /**
   * Niveau 2b (Multi-éditions avant iTunes) : cherche des ISBNs / couvertures d'éditions sœurs
   * (Graphe Inventaire.io P629 + BookIdentifierService BnF/Inventaire) afin d'obtenir une couverture
   * sur les CDN librairies (Amazon, Eyrolles, OpenLibrary) sans solliciter Apple iTunes.
   */
  private async discoverSiblingEditionCover(input: {
    book: BookRow;
    knownIsbns: string[];
    series: SeriesRow | null;
    authors: string[];
    mediaFamily: 'graphic' | 'prose' | 'neutral';
    preferredLineage?: EditionLineage | null;
  }): Promise<{
    coverKey: string;
    newEditions: Array<{
      isbn13: string;
      publisher?: string | null;
      collectionName?: string | null;
      publishYear?: string | null;
      pageCount?: number | null;
      coverKey: string | null;
      source: string;
    }>;
  } | null> {
    const knownSet = new Set(input.knownIsbns);
    const siblingIsbns: string[] = [];
    const editionMetaByIsbn = new Map<string, Partial<DiscoveredEditionCandidate>>();
    const candidateCoverUrls: string[] = [];

    const pushSiblingIsbn = (raw: string, meta?: Partial<DiscoveredEditionCandidate>) => {
      const norm = isbnUtil.normalizeToIsbn13(raw);
      if (norm && !knownSet.has(norm) && !siblingIsbns.includes(norm)) {
        siblingIsbns.push(norm);
      }
      if (norm && meta) {
        const prev = editionMetaByIsbn.get(norm);
        editionMetaByIsbn.set(norm, {
          ...prev,
          ...meta,
          publisher: meta.publisher ?? prev?.publisher ?? null,
          collectionName: meta.collectionName ?? prev?.collectionName ?? null,
          publishYear: meta.publishYear ?? prev?.publishYear ?? null,
          pageCount: meta.pageCount ?? prev?.pageCount ?? null,
          source: meta.source ?? prev?.source
        });
      }
    };

    // 1. Graphe Inventaire.io (éditions sœurs P629) si Q-ID Wikidata ou URI Inventaire disponible
    if (this.connectors?.inventaire.fetchWorkEditions && (input.book.wikidata_qid || input.book.inventaire_uri)) {
      const workUri = input.book.wikidata_qid ? `wd:${input.book.wikidata_qid}` : input.book.inventaire_uri!;
      const workEd = await this.connectors.inventaire
        .fetchWorkEditions(workUri)
        .catch(() => ({ isbn13s: [] as string[], coverUrls: [] as string[] }));
      for (const isbn of workEd.isbn13s) pushSiblingIsbn(isbn, { source: 'inventaire' });
      for (const url of workEd.coverUrls) {
        if (url && !candidateCoverUrls.includes(url)) candidateCoverUrls.push(url);
      }
    }

    // 2. Recherche catalogue multi-éditions (BnF -> Inventaire) en retirant un éventuel préfixe kiosque/collection
    //    UNIQUEMENT lorsque le titre est distinctif (évite les faux positifs sur les titres génériques "Tome N").
    if (this.bookIdentifier && siblingIsbns.length < 4) {
      const rawSeriesName = input.series?.canonical_name ?? '';
      const isGeneric = isGenericVolumeTitle(input.book.title, rawSeriesName);
      const strippedSeriesName =
        !isGeneric && rawSeriesName ? stripCompilationSeriesPrefix(rawSeriesName) : rawSeriesName;
      const strippedChanged = Boolean(rawSeriesName && strippedSeriesName !== rawSeriesName);

      const discovered = await this.bookIdentifier
        .findRankedEditionsForSeriesVolume(
          {
            seriesName: strippedSeriesName,
            title: input.book.title,
            volumeNumber: strippedChanged ? null : input.book.volume_number,
            authors: input.authors,
            mediaFamily: input.mediaFamily,
            isIntegral: input.book.is_integral === 1,
            preferredEdition: input.preferredLineage ?? null
          },
          4
        )
        .catch(() => []);
      for (const ed of discovered) {
        pushSiblingIsbn(ed.isbn13, ed);
        if (ed.coverUrl && !candidateCoverUrls.includes(ed.coverUrl)) {
          candidateCoverUrls.push(ed.coverUrl);
        }
      }
    }

    if (siblingIsbns.length === 0 && candidateCoverUrls.length === 0) {
      return null;
    }

    // 3. Vérification des propriétaires locaux d'ISBN :
    //    - ISBN déjà possédé par un autre livre compatible ayant une couverture -> réutilisation instantanée (0 ms) sans voler l'ISBN !
    //    - ISBN libre -> peut être sondé ET enregistré dans `book_editions`.
    const freeSiblingIsbns: string[] = [];
    const borrowedProbeIsbns: string[] = [];

    for (const sib of siblingIsbns) {
      const owner = this.catalogRepo.findBookByIsbn13(sib);
      if (!owner || owner.id === input.book.id) {
        freeSiblingIsbns.push(sib);
      } else {
        const compatibleTitle =
          owner.is_integral === input.book.is_integral &&
          (owner.normalized_title === input.book.normalized_title ||
            Math.max(tokenOverlapRatio(input.book.title, owner.title), tokenOverlapRatio(owner.title, input.book.title)) >=
              0.65);
        if (compatibleTitle) {
          if (owner.cover_key) {
            return { coverKey: owner.cover_key, newEditions: [] };
          }
          borrowedProbeIsbns.push(sib);
        }
      }
    }

    const probeIsbns = [...freeSiblingIsbns, ...borrowedProbeIsbns].slice(0, 4);
    if (probeIsbns.length === 0 && candidateCoverUrls.length === 0) {
      return null;
    }

    const preferredIsbns: string[] = [];
    if (input.preferredLineage) {
      for (const isbn of probeIsbns) {
        const meta = editionMetaByIsbn.get(isbn);
        const lin = buildEditionLineage({
          isbn13: isbn,
          publisher: meta?.publisher ?? null,
          collectionName: meta?.collectionName ?? null
        });
        if (matchEditionLineageScore(input.preferredLineage, lin) >= 60) {
          preferredIsbns.push(isbn);
        }
      }
    }

    // 4. Consensus visuel dHash CDN (Amazon, Eyrolles, OpenLibrary, Inventaire) — ZÉRO iTunes
    const consensus = await this.coverService.electBestCoverFromMultiEditions({
      isbn13s: probeIsbns,
      candidateUrls: candidateCoverUrls,
      preferredIsbns,
      maxEditions: 4,
      maxDistinctStored: 4
    });

    if (!consensus.winner) {
      return null;
    }

    const coverByIsbn = new Map<string, string>();
    for (const entry of consensus.distinctCovers) {
      const mappedIsbns = entry.sourceIsbns.length > 0 ? entry.sourceIsbns : entry.sourceIsbn ? [entry.sourceIsbn] : [];
      for (const srcIsbn of mappedIsbns) {
        if (!coverByIsbn.has(srcIsbn)) {
          coverByIsbn.set(srcIsbn, entry.cover.coverKey);
        }
      }
    }

    return {
      coverKey: consensus.winner.coverKey,
      newEditions: freeSiblingIsbns.slice(0, 4).map((isbn13) => {
        const meta = editionMetaByIsbn.get(isbn13);
        return {
          isbn13,
          publisher: meta?.publisher ?? null,
          collectionName: meta?.collectionName ?? null,
          publishYear: meta?.publishYear ?? null,
          pageCount: meta?.pageCount ?? null,
          coverKey: coverByIsbn.get(isbn13) ?? null,
          source: meta?.source ?? 'auto'
        };
      })
    };
  }

  private persistBookCoverAndEditions(
    book: BookRow,
    coverKey: string,
    newEditions: Array<{
      isbn13: string;
      publisher?: string | null;
      collectionName?: string | null;
      publishYear?: string | null;
      pageCount?: number | null;
      coverKey: string | null;
      source: string;
    }> = []
  ): void {
    const now = new Date().toISOString();
    this.catalogRepo.upsertBookAutomatic({
      id: book.id,
      workCanonicalId: book.work_canonical_id,
      seriesId: book.series_id,
      title: book.title,
      normalizedTitle: book.normalized_title,
      volumeNumber: book.volume_number,
      volumeLabel: book.volume_label,
      sortOrder: book.sort_order,
      isHorsSerie: book.is_hors_serie === 1,
      isIntegral: book.is_integral === 1,
      includedVolumes: parseJsonStringArray(book.included_volumes_json),
      authors: parseJsonStringArray(book.authors_json),
      scriptwriters: parseJsonStringArray(book.scriptwriters_json),
      illustrators: parseJsonStringArray(book.illustrators_json),
      colorists: parseJsonStringArray(book.colorists_json),
      publisher: book.publisher,
      collectionName: book.collection_name,
      publishYear: book.publish_year,
      pageCount: book.page_count,
      description: book.description,
      language: book.language,
      mainCategory: book.main_category,
      subgenres: parseJsonStringArray(book.subgenres_json),
      coverKey,
      wikidataQid: book.wikidata_qid,
      inventaireUri: book.inventaire_uri,
      sourceOrigin: book.source_origin,
      now
    });

    for (const ed of newEditions) {
      const owner = this.catalogRepo.findBookByIsbn13(ed.isbn13);
      if (owner && owner.id !== book.id) continue;
      this.catalogRepo.upsertBookEdition({
        isbn13: ed.isbn13,
        bookId: book.id,
        publisher: ed.publisher ?? null,
        collectionName: ed.collectionName ?? null,
        publishYear: ed.publishYear ?? null,
        pageCount: ed.pageCount ?? null,
        coverKey: ed.coverKey,
        source: ed.source,
        now
      });
    }
  }

  /**
   * Cascade couvertures complète en 3 niveaux pour un tome dépourvu de couverture :
   * - Niveau 1 : CDN directs sur les ISBNs déjà connus (sans iTunes)
   * - Niveau 2a (0 ms) : réutilisation locale depuis la même franchise / même album
   * - Niveau 2b : recherche d'éditions sœurs (Graphe Inventaire + BnF/Inventaire) sur CDN (sans iTunes)
   * - Niveau 3 : dernier recours Apple Books / iTunes FR régulé (1 req / 3,2 s, HIGH > LOW).
   */
  private async resolveCoverWithMultiEditionCascade(input: {
    book: BookRow;
    knownIsbns: string[];
    series: SeriesRow;
    authors: string[];
    mediaFamily: 'graphic' | 'prose' | 'neutral';
    preferredLineage?: EditionLineage | null;
    skipKnownIsbnsCdn?: boolean;
  }): Promise<{ coverAdded: boolean; rateLimited: boolean }> {
    const startedAt = Date.now();
    let coverKey: string | null = null;
    let newEditions: Array<{
      isbn13: string;
      publisher?: string | null;
      collectionName?: string | null;
      publishYear?: string | null;
      pageCount?: number | null;
      coverKey: string | null;
      source: string;
    }> = [];

    // Niveau 1 : CDN directs sur les ISBNs déjà connus (sans iTunes)
    if (!input.skipKnownIsbnsCdn && input.knownIsbns.length > 0) {
      const knownEdRows = this.catalogRepo.listEditionsByBookId(input.book.id);
      const preferredIsbns: string[] = [];
      if (input.preferredLineage) {
        for (const ed of knownEdRows) {
          const lin = buildEditionLineage({
            isbn13: ed.isbn13,
            publisher: ed.publisher ?? input.book.publisher,
            collectionName: ed.collection_name ?? (ed.publisher ? null : input.book.collection_name)
          });
          if (matchEditionLineageScore(input.preferredLineage, lin) >= 60) {
            preferredIsbns.push(ed.isbn13);
          }
        }
      }
      if (input.knownIsbns.length >= 2) {
        const consensus = await this.coverService.electBestCoverFromMultiEditions({
          isbn13s: input.knownIsbns,
          preferredIsbns,
          maxEditions: 4,
          maxDistinctStored: 4
        });
        if (consensus.winner) coverKey = consensus.winner.coverKey;
        // Persister également les couvertures WebP distinctes par ISBN sur les éditions déjà connues
        const nowEd = new Date().toISOString();
        for (const entry of consensus.distinctCovers) {
          const mappedIsbns =
            entry.sourceIsbns.length > 0 ? entry.sourceIsbns : entry.sourceIsbn ? [entry.sourceIsbn] : [];
          for (const srcIsbn of mappedIsbns) {
            const existingEd = knownEdRows.find((e) => e.isbn13 === srcIsbn);
            if (existingEd && !existingEd.cover_key) {
              this.catalogRepo.upsertBookEdition({
                isbn13: existingEd.isbn13,
                bookId: input.book.id,
                publisher: existingEd.publisher,
                collectionName: existingEd.collection_name,
                publishYear: existingEd.publish_year,
                pageCount: existingEd.page_count,
                coverKey: entry.cover.coverKey,
                source: existingEd.source,
                now: nowEd
              });
            }
          }
        }
      } else {
        const stored = await this.coverService.resolveBestCoverFromCascade({
          isbn13: input.knownIsbns[0],
          candidateUrls: [],
          skipTitleFallback: true
        });
        if (stored) {
          coverKey = stored.coverKey;
          const existingEd = knownEdRows.find((e) => e.isbn13 === input.knownIsbns[0]);
          if (existingEd && !existingEd.cover_key) {
            this.catalogRepo.upsertBookEdition({
              isbn13: existingEd.isbn13,
              bookId: input.book.id,
              publisher: existingEd.publisher,
              collectionName: existingEd.collection_name,
              publishYear: existingEd.publish_year,
              pageCount: existingEd.page_count,
              coverKey: stored.coverKey,
              source: existingEd.source,
              now: new Date().toISOString()
            });
          }
        }
      }
    }

    // Niveau 2a (0 ms) : réutilisation locale même franchise / même album
    if (!coverKey) {
      coverKey = this.findLocalReusableCover({
        franchiseId: input.series.franchise_id,
        seriesName: input.series.canonical_name,
        title: input.book.title,
        normalizedTitle: input.book.normalized_title,
        authors: input.authors,
        isIntegral: input.book.is_integral === 1,
        excludeBookId: input.book.id
      });
    }

    // Niveau 2b : recherche d'éditions sœurs multi-éditions avant iTunes
    if (!coverKey) {
      const siblingResult = await this.discoverSiblingEditionCover({
        book: input.book,
        knownIsbns: input.knownIsbns,
        series: input.series,
        authors: input.authors,
        mediaFamily: input.mediaFamily,
        preferredLineage: input.preferredLineage ?? null
      });
      if (siblingResult) {
        coverKey = siblingResult.coverKey;
        newEditions = siblingResult.newEditions;
      }
    }

    // Niveau 3 : dernier recours Apple Books / iTunes FR régulé
    if (!coverKey) {
      const baseSeries = stripCompilationSeriesPrefix(input.series.canonical_name) || input.series.canonical_name;
      const isGeneric = isGenericVolumeTitle(input.book.title, input.series.canonical_name);
      const titleQuery = isGeneric
        ? `${baseSeries} ${input.book.volume_number ?? ''}`.trim()
        : `${baseSeries} ${input.book.title}`.trim();
      const stored = await this.coverService.resolveBestCoverFromCascade({
        isbn13: null,
        candidateUrls: [],
        title: titleQuery,
        expectedTitle: isGeneric ? undefined : input.book.title,
        author: input.authors[0],
        skipTitleFallback: false
      });
      if (stored) coverKey = stored.coverKey;
    }

    if (coverKey) {
      this.persistBookCoverAndEditions(input.book, coverKey, newEditions);
      return { coverAdded: true, rateLimited: false };
    }

    return {
      coverAdded: false,
      rateLimited: this.coverService.wasItunesRateLimitedSince(startedAt)
    };
  }

  /**
   * Phases 3B + 3C — Complète en tâche de fond tous les tomes d'une série encore dépourvus d'ISBN ou de couverture :
   * 1. Si ISBN déjà présent sans couverture -> cascade multi-éditions (CDN -> Franchise locale -> Éditions sœurs -> iTunes régulé) ;
   * 2. Si aucun ISBN -> BookIdentifierService (Étage 1) puis enrichExistingBookByIsbn (Étage 2) ;
   * 3. Si introuvable ou sans couverture -> cascade multi-éditions (Franchise locale -> Éditions sœurs -> iTunes régulé) ;
   * 4. Harmonisation douce des couvertures par défaut vers l'édition dominante de la série.
   */
  async enrichIncompleteSeriesVolumes(
    seriesId: string,
    onProgress?: (done: number, total: number) => void,
    isCancelled?: () => boolean
  ): Promise<SeriesVolumeEnrichmentReport> {
    const series = this.catalogRepo.findSeriesById(seriesId);
    if (!series) {
      return { seriesId, processed: 0, enrichedByIsbn: 0, coversAdded: 0, stillMissingIsbn: 0, rateLimitedCount: 0 };
    }

    const allBooks = this.catalogRepo.listBooksBySeriesId(series.id);
    let graphicCount = 0;
    let proseCount = 0;
    for (const b of allBooks) {
      if (b.main_category === 'BD' || b.main_category === 'Manga' || b.main_category === 'Comics') graphicCount++;
      else if (b.main_category === 'Roman' || b.main_category === 'Essai' || b.main_category === 'Poésie / Théâtre') {
        proseCount++;
      }
    }
    const mediaFamily: 'graphic' | 'prose' | 'neutral' =
      graphicCount > 0 && graphicCount >= proseCount
        ? 'graphic'
        : proseCount > 0 && proseCount > graphicCount
          ? 'prose'
          : 'neutral';

    // Détecte la lignée éditoriale déjà présente sur les tomes existants/graines de la série
    const existingLineageCandidates = allBooks.map((book) => {
      const editions = this.catalogRepo.listEditionsByBookId(book.id);
      return {
        bookId: book.id,
        isIntegral: book.is_integral === 1,
        defaultCoverKey: book.cover_key,
        editions: editions.map((e) => ({
          isbn13: e.isbn13,
          publisher: e.publisher ?? book.publisher,
          collectionName: e.collection_name ?? (e.publisher ? null : book.collection_name),
          publishYear: e.publish_year,
          coverKey: e.cover_key ?? book.cover_key
        }))
      };
    });
    const seriesDominant = electDominantSeriesLineage(existingLineageCandidates);
    const seedFallbackBook = allBooks.find((b) => b.is_integral === 0 && (b.publisher || b.collection_name));
    const seedFallbackEd = seedFallbackBook ? this.catalogRepo.listEditionsByBookId(seedFallbackBook.id)[0] : null;
    const preferredLineage =
      seriesDominant?.lineage ??
      (seedFallbackBook
        ? buildEditionLineage({
            isbn13: seedFallbackEd?.isbn13 ?? null,
            publisher: seedFallbackBook.publisher,
            collectionName: seedFallbackBook.collection_name
          })
        : null);

    const incomplete = allBooks
      .map((book) => ({ book, editions: this.catalogRepo.listEditionsByBookId(book.id) }))
      .filter(({ book, editions }) => editions.length === 0 || !book.cover_key);

    const total = incomplete.length;
    onProgress?.(0, Math.max(1, total));
    if (total === 0) {
      this.harmonizeSeriesDefaultCovers(series.id);
      return { seriesId, processed: 0, enrichedByIsbn: 0, coversAdded: 0, stillMissingIsbn: 0, rateLimitedCount: 0 };
    }

    let processed = 0;
    let enrichedByIsbn = 0;
    let coversAdded = 0;
    let stillMissingIsbn = 0;
    let rateLimitedCount = 0;

    for (const { book, editions } of incomplete) {
      if (isCancelled?.() || !this.catalogRepo.findSeriesById(series.id)) {
        break;
      }
      const authors = parseJsonStringArray(book.authors_json);

      try {
        if (editions.length > 0 && !book.cover_key) {
          const outcome = await this.resolveCoverWithMultiEditionCascade({
            book,
            knownIsbns: editions.map((e) => e.isbn13),
            series,
            authors,
            mediaFamily,
            preferredLineage
          });
          if (outcome.coverAdded) coversAdded++;
          if (outcome.rateLimited) rateLimitedCount++;
        } else if (editions.length === 0) {
          // Aucun ISBN -> Phase 3B (Étage 1 multi-éditions) puis Phase 3C (Étage 2 + consensus visuel dHash)
          const bookStartedAt = Date.now();
          const resolvedEditions = this.bookIdentifier
            ? await this.bookIdentifier.findRankedEditionsForSeriesVolume(
                {
                  seriesName: series.canonical_name,
                  title: book.title,
                  volumeNumber: book.volume_number,
                  authors,
                  mediaFamily,
                  isIntegral: book.is_integral === 1,
                  preferredEdition: preferredLineage
                },
                4
              )
            : [];

          if (resolvedEditions.length > 0) {
            const edMetaMap = new Map<string, Partial<DiscoveredEditionCandidate>>(
              resolvedEditions.map((e) => [e.isbn13, e])
            );
            const res = await this.enrichExistingBookByIsbn(
              book.id,
              resolvedEditions[0].isbn13,
              resolvedEditions.slice(1).map((e) => e.isbn13),
              edMetaMap,
              preferredLineage
            );
            if (res.enriched) enrichedByIsbn++;
            if (res.coverAdded) {
              coversAdded++;
            } else if (!book.cover_key) {
              const refreshed = this.catalogRepo.findBookById(book.id);
              if (!refreshed?.cover_key) {
                if (!res.enriched) {
                  // ISBN trouvé appartient déjà à un autre livre (ex. autre découpage) -> récupérer la couverture quand même !
                  const outcome = await this.resolveCoverWithMultiEditionCascade({
                    book,
                    knownIsbns: [],
                    series,
                    authors,
                    mediaFamily,
                    preferredLineage,
                    skipKnownIsbnsCdn: true
                  });
                  if (outcome.coverAdded) coversAdded++;
                  if (outcome.rateLimited) rateLimitedCount++;
                } else if (this.coverService.wasItunesRateLimitedSince(bookStartedAt)) {
                  rateLimitedCount++;
                }
              }
            }
          } else {
            stillMissingIsbn++;
            // Aucun ISBN sur le nom de série exact : cascade multi-éditions (Franchise locale -> Éditions sœurs -> iTunes)
            if (!book.cover_key) {
              const outcome = await this.resolveCoverWithMultiEditionCascade({
                book,
                knownIsbns: [],
                series,
                authors,
                mediaFamily,
                preferredLineage,
                skipKnownIsbnsCdn: true
              });
              if (outcome.coverAdded) coversAdded++;
              if (outcome.rateLimited) rateLimitedCount++;
            }
          }
        }
      } catch {
        // Un tome en échec n'interrompt jamais le reste de la série
      }

      processed++;
      onProgress?.(processed, total);
    }

    // Passe finale d'harmonisation douce : aligne les couvertures par défaut non verrouillées vers l'édition dominante
    if (!isCancelled?.() && this.catalogRepo.findSeriesById(series.id)) {
      this.harmonizeSeriesDefaultCovers(series.id);
    }

    return { seriesId, processed, enrichedByIsbn, coversAdded, stillMissingIsbn, rateLimitedCount };
  }
}
