// src/server/services/search.service.ts
// Recherche catalogue centrée "Œuvre abstraite" + découverte série unifiée (Étage 1B) :
// 1. Court-circuit Catalogue Central SQLite d'abord (0 appel réseau si la série/l'œuvre est déjà en base),
// 2. Délégation 100 % DRY à TextBookResolverService (Étage 1A) et SeriesDiscoveryService (Étage 1B),
// 3. Ajout en lot des tomes cochés via SeriesVolumeCommitService (synchrone <= 4 tomes, job SSE au-delà).

import crypto from 'node:crypto';
import { annotateIntegralCoverage } from '../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import { parseSearchIntent } from '../../shared/bibliographic/search-query.util';
import {
  extractFranchiseBaseName,
  isCompatibleSeriesName,
  isGenericVolumeTitle,
  normalizeSeriesNumber,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../shared/bibliographic/text-normalize.util';
import type {
  AcquisitionChannel,
  BackgroundJobView,
  BookView,
  CatalogSearchSeriesDiscovery,
  SeriesView,
  VoiceSeriesOption
} from '../../shared/types/domain.types';
import type { BibliographicConnectors } from '../connectors/types';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { LogRepository } from '../repositories/log.repo';
import { mapJobRowToView, type JobHandlerContext } from '../workers/background-worker';
import { BookIdentifierService } from './acquisition/book-identifier.service';
import type { IngestionService } from './acquisition/ingestion.service';
import type { SeriesDiscoveryService } from './acquisition/series-discovery.service';
import type {
  SeriesCommitContext,
  SeriesCommitVolumeTarget,
  SeriesVolumeCommitService
} from './acquisition/series-volume-commit.service';
import { TextBookResolverService } from './acquisition/text-book-resolver.service';
import { buildActivityItems, type HouseholdActivityService } from './household-activity.service';
import { parseJsonStringArray as parseJsonArray } from '../utils/server-helpers.util';

export interface ExternalSearchHit {
  isbn13: string;
  title: string;
  seriesName: string | null;
  volumeNumber: string | null;
  authors: string[];
  publisher: string | null;
  collectionName: string | null;
  publishYear: string | null;
  coverUrl: string | null;
  source: string;
  isIntegral?: boolean;
  includedVolumes?: string[];
  editionCount?: number;
}

export interface CatalogSearchResponse {
  series: SeriesView[];
  books: BookView[];
  externalBooks: ExternalSearchHit[];
  seriesDiscovery?: CatalogSearchSeriesDiscovery | null;
}

export interface CommitSeriesVolumesInput {
  userId: string;
  libraryId: string;
  seriesName: string;
  authors: string[];
  publisher?: string | null;
  collectionName?: string | null;
  editionSignature?: string | null;
  mediaFamily: 'graphic' | 'prose' | 'neutral';
  targetStatus: 'owned' | 'wish';
  channel: AcquisitionChannel;
  volumes: SeriesCommitVolumeTarget[];
}

export interface CommitSeriesVolumesResponse {
  queued: boolean;
  committedCount: number;
  targetCount: number;
  unresolvedLabels: string[];
  commitJob?: BackgroundJobView;
}

function computePreselectedSearchVolumes(
  primaryOption: VoiceSeriesOption,
  params: {
    requestedVolStr: string;
    cleanTitleIn: string;
    seriesName: string;
    wantsIntegral: boolean;
    topMatchedBook?: { title: string; volumeNumber: string | number | null; isIntegral?: boolean } | null;
  }
): string[] {
  const volumes = primaryOption.volumes;
  if (volumes.length === 0) return [];

  const normReqVol = normalizeSeriesNumber(params.requestedVolStr);

  // 1. Numéro de tome explicitement demandé (champ Tome ou extrait de "Thorgal tome 3")
  if (normReqVol) {
    const exactVol = volumes.find(
      (v) =>
        Boolean(v.isIntegral) === params.wantsIntegral &&
        normalizeSeriesNumber(v.volumeNumber ?? v.volumeLabel) === normReqVol
    );
    if (exactVol) return [exactVol.volumeLabel];

    const anyVol = volumes.find(
      (v) => normalizeSeriesNumber(v.volumeNumber ?? v.volumeLabel) === normReqVol
    );
    if (anyVol) return [anyVol.volumeLabel];
  }

  // 2. Titre d'album distinctif saisi (ex. "La Magicienne trahie" ou "Astérix chez les Bretons")
  const cleanT = params.cleanTitleIn.trim();
  const normT = normalizeTextKey(cleanT);
  const normSeries = normalizeTextKey(params.seriesName);
  const hasDistinctiveQueryTitle =
    Boolean(cleanT) &&
    normT.length >= 4 &&
    normT !== normSeries &&
    !isGenericVolumeTitle(cleanT, params.seriesName) &&
    extractFranchiseBaseName(cleanT).normalizedKey !== extractFranchiseBaseName(params.seriesName).normalizedKey;

  if (hasDistinctiveQueryTitle) {
    let bestMatch: { label: string; score: number } | null = null;
    for (const v of volumes) {
      const normV = normalizeTextKey(v.title);
      if (!normV) continue;
      let score = 0;
      if (normV === normT) score = 1;
      else if (normV.includes(normT) || normT.includes(normV)) score = 0.85;
      else score = Math.max(tokenOverlapRatio(cleanT, v.title), tokenOverlapRatio(v.title, cleanT));
      if (score >= 0.65 && (!bestMatch || score > bestMatch.score)) {
        bestMatch = { label: v.volumeLabel, score };
      }
    }
    if (bestMatch) return [bestMatch.label];

    // Repli sur le numéro de tome du meilleur livre résolu si le titre distinctif concorde avec ce livre
    if (params.topMatchedBook && params.topMatchedBook.volumeNumber !== null && params.topMatchedBook.volumeNumber !== undefined) {
      const topOverlap = Math.max(
        tokenOverlapRatio(cleanT, params.topMatchedBook.title),
        tokenOverlapRatio(params.topMatchedBook.title, cleanT)
      );
      if (topOverlap >= 0.6) {
        const topVolNorm = normalizeSeriesNumber(String(params.topMatchedBook.volumeNumber));
        const byTop = volumes.find((v) => normalizeSeriesNumber(v.volumeNumber ?? v.volumeLabel) === topVolNorm);
        if (byTop) return [byTop.volumeLabel];
      }
    }
  }

  // 3. Recherche d'une série dans son ensemble (aucun tome spécifique saisi) -> aucun tome pré-coché
  return [];
}

export class SearchService {
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly ingestionService: IngestionService;
  private readonly textBookResolver: TextBookResolverService;
  private readonly seriesDiscovery?: SeriesDiscoveryService;
  private readonly seriesVolumeCommit?: SeriesVolumeCommitService;
  private readonly jobRepo?: JobRepository;
  private readonly logRepo?: LogRepository;
  private readonly activityService?: HouseholdActivityService;
  private readonly onJobChanged?: (job: BackgroundJobRow) => void;
  private readonly onJobEnqueued?: () => void;

  constructor(deps: {
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    connectors: BibliographicConnectors;
    ingestionService: IngestionService;
    bookIdentifier?: BookIdentifierService;
    textBookResolver?: TextBookResolverService;
    seriesDiscovery?: SeriesDiscoveryService;
    seriesVolumeCommit?: SeriesVolumeCommitService;
    jobRepo?: JobRepository;
    logRepo?: LogRepository;
    activityService?: HouseholdActivityService;
    onJobChanged?: (job: BackgroundJobRow) => void;
    onJobEnqueued?: () => void;
  }) {
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.ingestionService = deps.ingestionService;
    const bookIdentifier = deps.bookIdentifier ?? new BookIdentifierService({ connectors: deps.connectors });
    this.textBookResolver =
      deps.textBookResolver ??
      new TextBookResolverService({
        connectors: deps.connectors,
        catalogRepo: deps.catalogRepo,
        bookIdentifier
      });
    this.seriesDiscovery = deps.seriesDiscovery;
    this.seriesVolumeCommit = deps.seriesVolumeCommit;
    this.jobRepo = deps.jobRepo;
    this.logRepo = deps.logRepo;
    this.activityService = deps.activityService;
    this.onJobChanged = deps.onJobChanged;
    this.onJobEnqueued = deps.onJobEnqueued;
  }

  private async buildSeriesDiscoveryForSearch(params: {
    libraryId: string;
    inputSeries: string;
    inputTitle: string;
    inputVolume: string;
    inputAuthor: string;
    inputPublisher: string;
    inputCollection: string;
    localSeries: SeriesView[];
    localBooks: BookView[];
    externalBooks: ExternalSearchHit[];
  }): Promise<CatalogSearchSeriesDiscovery | null> {
    if (!this.seriesDiscovery) return null;

    const intent = parseSearchIntent({
      title: params.inputTitle || undefined,
      series: params.inputSeries || undefined,
      volumeNumber: params.inputVolume || undefined,
      author: params.inputAuthor || undefined,
      publisher: params.inputPublisher || undefined
    });

    const effectiveVolStr = normalizeSeriesNumber(params.inputVolume) || intent.volumeNumber || '';
    const mediaFamily: 'graphic' | 'prose' | 'neutral' =
      intent.requestedMedia === 'Roman' ? 'prose' : intent.requestedMedia ? 'graphic' : 'neutral';

    // Identifier le nom de série cible (champ Série explicite, série locale trouvée, ou série du meilleur ouvrage résolu)
    let targetSeriesName = intent.cleanSeries || params.inputSeries;
    let topMatchedBook: { title: string; volumeNumber: string | number | null; isIntegral?: boolean } | null = null;

    if (!targetSeriesName) {
      const topLocalBook = params.localBooks.find((b) => Boolean(b.seriesName)) ?? null;
      const topExtBook = params.externalBooks.find((b) => Boolean(b.seriesName)) ?? null;
      if (params.localSeries.length > 0) {
        const cleanQuery = intent.cleanTitle || params.inputTitle;
        const matchedLocalSer =
          params.localSeries.find(
            (s) =>
              extractFranchiseBaseName(s.canonicalName).normalizedKey ===
              extractFranchiseBaseName(cleanQuery).normalizedKey
          ) ?? params.localSeries[0];
        targetSeriesName = matchedLocalSer.canonicalName;
        if (topLocalBook) {
          topMatchedBook = {
            title: topLocalBook.title,
            volumeNumber: topLocalBook.volumeNumber,
            isIntegral: topLocalBook.isIntegral
          };
        }
      } else if (topLocalBook?.seriesName) {
        targetSeriesName = topLocalBook.seriesName;
        topMatchedBook = {
          title: topLocalBook.title,
          volumeNumber: topLocalBook.volumeNumber,
          isIntegral: topLocalBook.isIntegral
        };
      } else if (topExtBook?.seriesName) {
        targetSeriesName = topExtBook.seriesName;
        topMatchedBook = {
          title: topExtBook.title,
          volumeNumber: topExtBook.volumeNumber,
          isIntegral: topExtBook.isIntegral
        };
      } else if (effectiveVolStr && intent.cleanTitle.length >= 2) {
        targetSeriesName = intent.cleanTitle;
      }
    } else {
      // Si la recherche locale a déjà identifié la série canonique correspondante (ex. pluriel/accent
      // « La caste des meta baron » -> « La caste des Méta-Barons »), utiliser directement son nom canonique
      // pour garantir le court-circuit SQLite et préserver les couvertures + statuts possédés locaux.
      if (params.localSeries.length > 0) {
        const matchedLocalSer =
          params.localSeries.find(
            (s) =>
              extractFranchiseBaseName(s.canonicalName).normalizedKey ===
                extractFranchiseBaseName(targetSeriesName).normalizedKey ||
              isCompatibleSeriesName(targetSeriesName, s.canonicalName)
          ) ?? null;
        if (matchedLocalSer) {
          targetSeriesName = matchedLocalSer.canonicalName;
        }
      }
      const matchedBook =
        params.localBooks.find((b) => b.seriesName) ?? params.externalBooks.find((b) => b.seriesName) ?? null;
      if (matchedBook) {
        topMatchedBook = {
          title: matchedBook.title,
          volumeNumber: matchedBook.volumeNumber,
          isIntegral: matchedBook.isIntegral
        };
      }
    }

    if (!targetSeriesName || targetSeriesName.trim().length < 2) return null;

    try {
      const discovery = await this.seriesDiscovery.discoverSeries({
        seriesName: targetSeriesName,
        author: intent.cleanAuthor || params.inputAuthor || undefined,
        publisher: intent.effectivePublisher || params.inputPublisher || undefined,
        collection: params.inputCollection || undefined,
        mediaFamily,
        wantsIntegral: intent.wantsIntegral,
        libraryId: params.libraryId,
        limit: 6
      });

      // N'exposer le sélecteur de série unifié que lorsqu'un vrai découpage multi-tomes (>= 2 tomes) est trouvé
      const hasMultiVolumeCut = discovery.options.some((o) => o.volumes.length >= 2);
      if (!hasMultiVolumeCut) return null;

      const primary = discovery.options[0];
      const preselectedVolumes = computePreselectedSearchVolumes(primary, {
        requestedVolStr: effectiveVolStr,
        cleanTitleIn: intent.cleanTitle || params.inputTitle,
        seriesName: primary.canonicalName || targetSeriesName,
        wantsIntegral: intent.wantsIntegral,
        topMatchedBook
      });

      return {
        querySeriesName: targetSeriesName,
        options: discovery.options,
        selectedOptionId: primary.id,
        preselectedVolumes,
        warningMessage: discovery.warningMessage
      };
    } catch {
      return null;
    }
  }

  async searchCatalog(input: {
    libraryId: string;
    userId: string;
    title?: string;
    series?: string;
    volumeNumber?: string;
    author?: string;
    collection?: string;
    publisher?: string;
    isbn?: string;
  }): Promise<CatalogSearchResponse> {
    const startedAt = Date.now();
    const traceId = `src_${crypto.randomBytes(6).toString('hex')}`;
    const criteriaSummary: Record<string, string> = {};
    if (input.isbn?.trim()) criteriaSummary.isbn = input.isbn.trim();
    if (input.title?.trim()) criteriaSummary.title = input.title.trim();
    if (input.series?.trim()) criteriaSummary.series = input.series.trim();
    if (input.volumeNumber?.trim()) criteriaSummary.volumeNumber = input.volumeNumber.trim();
    if (input.author?.trim()) criteriaSummary.author = input.author.trim();
    if (input.collection?.trim()) criteriaSummary.collection = input.collection.trim();
    if (input.publisher?.trim()) criteriaSummary.publisher = input.publisher.trim();
    const criteriaLabel = Object.entries(criteriaSummary)
      .map(([k, v]) => `${k}="${v}"`)
      .join(', ');

    // 1. Cas ISBN direct -> résolution complète par le pipeline 3 étages (mode preview)
    if (input.isbn?.trim()) {
      const cleanIsbn = isbnUtil.normalizeToIsbn13(input.isbn.trim());
      if (cleanIsbn) {
        const res = await this.ingestionService.resolveIsbns({
          rawIsbns: [cleanIsbn],
          channel: 'text_search',
          action: 'preview',
          userId: input.userId,
          libraryId: input.libraryId
        });
        const book = res.results[0]?.book;
        return {
          series: [],
          books: book ? [book] : [],
          externalBooks: [],
          seriesDiscovery: null
        };
      }
      this.logRepo?.safeAppend({
        traceId,
        userId: input.userId,
        channel: 'text_search',
        stage: 'catalog_search',
        step: 'invalid_isbn',
        status: 'warn',
        durationMs: Date.now() - startedAt,
        summary: `Recherche catalogue avec ISBN invalide : "${input.isbn.trim()}"`,
        payload: { rawIsbn: input.isbn.trim(), criteria: criteriaSummary }
      });
    }

    const volStr = normalizeSeriesNumber(input.volumeNumber);
    const volNum = /^\d+$/.test(volStr) ? parseInt(volStr, 10) : null;
    const cleanTitleIn = input.title?.trim() || '';
    const cleanSeriesIn = input.series?.trim() || '';
    const cleanAuthorIn = input.author?.trim() || '';
    const normPub = input.publisher?.trim() ? normalizeTextKey(input.publisher) : '';
    const normCol = input.collection?.trim() ? normalizeTextKey(input.collection) : '';

    // 2. Recherche locale SQLite exhaustive (Catalogue Central + Foyer — Œuvres abstraites & Séries)
    const local = this.catalogRepo.searchLocalCatalog({
      titleNorm: cleanTitleIn ? normalizeTextKey(cleanTitleIn) : undefined,
      seriesNorm: cleanSeriesIn ? normalizeTextKey(cleanSeriesIn) : undefined,
      volumeNumber: volNum,
      authorNorm: cleanAuthorIn ? normalizeTextKey(cleanAuthorIn) : undefined,
      collectionNorm: normCol || undefined,
      publisherNorm: normPub || undefined,
      viewerLibraryId: input.libraryId,
      limit: 40
    });

    const rawLocalBooks: BookView[] = local.books.map((bookRow) => {
      const libRow = this.libraryRepo.findLibraryBook(input.libraryId, bookRow.id);
      const merged = this.ingestionService.buildMergedBookView(bookRow, libRow);
      return this.ingestionService.enrichBookOwnershipContext(input.libraryId, bookRow, merged, {
        libBook: libRow
      });
    });

    // Trier : tomes unitaires en première intention, intégrales couvrantes juste après
    const localBooks = annotateIntegralCoverage(rawLocalBooks, rawLocalBooks).sort((a, b) => {
      if (a.isIntegral !== b.isIntegral) return a.isIntegral ? 1 : -1;
      const sa = a.sortOrder ?? a.volumeNumber ?? 999999;
      const sb = b.sortOrder ?? b.volumeNumber ?? 999999;
      if (sa !== sb) return sa - sb;
      return a.title.localeCompare(b.title, 'fr');
    });

    const localSeries: SeriesView[] = local.series.map((sRow) => {
      const seriesBooks = this.catalogRepo.listBooksBySeriesId(sRow.id, input.libraryId);
      const mergedSeriesViews = seriesBooks.map((sb) =>
        this.ingestionService.buildMergedBookView(sb, this.libraryRepo.findLibraryBook(input.libraryId, sb.id))
      );
      const annotatedSeriesViews = annotateIntegralCoverage(mergedSeriesViews, mergedSeriesViews);
      const unitary = annotatedSeriesViews.filter((b) => !b.isIntegral);
      const progressPool = unitary.length > 0 ? unitary : annotatedSeriesViews;
      const ownedCount = progressPool.filter((b) => b.ownershipStatus === 'owned' || Boolean(b.ownedViaIntegral)).length;
      const coverBook =
        annotatedSeriesViews.find((b) => !b.isIntegral && b.ownershipStatus === 'owned' && b.coverUrl) ??
        annotatedSeriesViews.find((b) => !b.isIntegral && b.coverUrl) ??
        annotatedSeriesViews.find((b) => b.coverUrl);

      return {
        id: sRow.id,
        franchiseId: sRow.franchise_id,
        canonicalName: sRow.canonical_name,
        editionSignature: sRow.edition_signature || null,
        aliases: parseJsonArray(sRow.aliases_json),
        primaryAuthors: parseJsonArray(sRow.primary_authors_json),
        wikidataQid: sRow.wikidata_qid,
        isCompleteExpanded: sRow.is_complete_expanded === 1,
        knownVolumesCount: unitary.length > 0 ? unitary.length : Math.max(sRow.known_volumes_count, seriesBooks.length),
        ownedCount,
        coverUrl: coverBook?.coverUrl ?? null,
        updatedAt: sRow.updated_at
      };
    });

    // Court-circuit Catalogue Central local :
    // Si la série ciblée est déjà étendue en base ET que le tome unitaire (ou l'œuvre exacte) est déjà présent localement,
    // inutile de réinterroger internet (sauf si une collection explicite n'a pas encore matché en local) !
    const hasExpandedLocalSeries = localSeries.some((s) => s.isCompleteExpanded);
    const hasLocalExactVolume =
      volNum !== null && localBooks.some((b) => !b.isIntegral && b.volumeNumber === volNum);
    const hasLocalSeriesOnlyMatch =
      !volNum &&
      !normCol &&
      Boolean(cleanSeriesIn || cleanTitleIn) &&
      hasExpandedLocalSeries &&
      localSeries.some(
        (s) =>
          extractFranchiseBaseName(s.canonicalName).normalizedKey ===
          extractFranchiseBaseName(cleanSeriesIn || cleanTitleIn).normalizedKey
      );
    const hasLocalExactTitleMatch =
      Boolean(cleanTitleIn) &&
      !cleanSeriesIn &&
      !volNum &&
      !normCol &&
      localBooks.some((b) => normalizeTextKey(b.title) === normalizeTextKey(cleanTitleIn));

    if (
      (hasExpandedLocalSeries && hasLocalExactVolume) ||
      hasLocalSeriesOnlyMatch ||
      hasLocalExactTitleMatch
    ) {
      const seriesDiscovery = await this.buildSeriesDiscoveryForSearch({
        libraryId: input.libraryId,
        inputSeries: cleanSeriesIn,
        inputTitle: cleanTitleIn,
        inputVolume: volStr,
        inputAuthor: cleanAuthorIn,
        inputPublisher: input.publisher?.trim() || '',
        inputCollection: input.collection?.trim() || '',
        localSeries,
        localBooks,
        externalBooks: []
      });
      this.logRepo?.safeAppend({
        traceId,
        userId: input.userId,
        channel: 'text_search',
        stage: 'catalog_search',
        step: 'local_shortcut',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `Recherche locale (${criteriaLabel || 'vide'}) -> ${localBooks.length} livre(s), ${localSeries.length} série(s)`,
        payload: {
          criteria: criteriaSummary,
          localBooksCount: localBooks.length,
          localSeriesCount: localSeries.length,
          externalBooksCount: 0,
          seriesDiscoveryOptions: seriesDiscovery?.options.length ?? 0,
          topBookIds: localBooks.slice(0, 5).map((b) => b.id)
        }
      });
      return {
        series: localSeries,
        books: localBooks,
        externalBooks: [],
        seriesDiscovery
      };
    }

    // 3. Délégation 100 % DRY à l'Étage 1A unifié (TextBookResolverService)
    const knownIsbns = new Set<string>();
    for (const b of localBooks) {
      for (const isbn of b.knownIsbns) knownIsbns.add(isbn);
    }

    const hasTextCriteria = Boolean(cleanTitleIn || cleanSeriesIn || cleanAuthorIn);
    if (!hasTextCriteria) {
      this.logRepo?.safeAppend({
        traceId,
        userId: input.userId,
        channel: 'text_search',
        stage: 'catalog_search',
        step: 'local_only',
        status: localBooks.length + localSeries.length > 0 ? 'ok' : 'warn',
        durationMs: Date.now() - startedAt,
        summary: `Recherche filtres seuls (${criteriaLabel || 'vide'}) -> ${localBooks.length} livre(s), ${localSeries.length} série(s)`,
        payload: {
          criteria: criteriaSummary,
          localBooksCount: localBooks.length,
          localSeriesCount: localSeries.length,
          externalBooksCount: 0
        }
      });
      return { series: localSeries, books: localBooks, externalBooks: [], seriesDiscovery: null };
    }

    const resolved = await this.textBookResolver.resolve({
      title: cleanTitleIn || undefined,
      series: cleanSeriesIn || undefined,
      volumeNumber: volStr || undefined,
      author: cleanAuthorIn || undefined,
      publisher: input.publisher?.trim() || undefined,
      collection: input.collection?.trim() || undefined,
      skipLocal: true,
      excludeIsbns: knownIsbns,
      includeCoveringIntegrals: true,
      skipCoverHydration: true,
      limit: 20
    });

    const externalBooks: ExternalSearchHit[] = resolved.options
      .filter((opt) => {
        if (normPub && opt.publisher && !normalizeTextKey(opt.publisher).includes(normPub)) return false;
        if (normCol && opt.collectionName && !normalizeTextKey(opt.collectionName).includes(normCol)) return false;
        return true;
      })
      .map((opt) => ({
        isbn13: opt.isbn13,
        title: opt.title,
        seriesName: opt.seriesName ?? null,
        volumeNumber: opt.volumeNumber ?? null,
        authors: opt.authors,
        publisher: opt.publisher ?? null,
        collectionName: opt.collectionName ?? null,
        publishYear: opt.publishYear ?? null,
        coverUrl: opt.coverUrl ?? null,
        source: opt.source,
        isIntegral: Boolean(opt.isIntegral),
        includedVolumes: opt.includedVolumes ?? [],
        editionCount: opt.editionCount ?? 1
      }));

    // Tri final : tome unitaire exact en premier, intégrale couvrante juste après
    externalBooks.sort((a, b) => {
      const rank = (h: ExternalSearchHit): number => {
        if (volStr && !h.isIntegral && normalizeSeriesNumber(h.volumeNumber) === volStr) return 0;
        if (volStr && h.isIntegral && (h.includedVolumes ?? []).includes(volStr)) return 1;
        if (!h.isIntegral) return 2;
        return 3;
      };
      return rank(a) - rank(b);
    });

    const slicedExternal = externalBooks.slice(0, 20);
    const seriesDiscovery = await this.buildSeriesDiscoveryForSearch({
      libraryId: input.libraryId,
      inputSeries: cleanSeriesIn,
      inputTitle: cleanTitleIn,
      inputVolume: volStr,
      inputAuthor: cleanAuthorIn,
      inputPublisher: input.publisher?.trim() || '',
      inputCollection: input.collection?.trim() || '',
      localSeries,
      localBooks,
      externalBooks: slicedExternal
    });

    this.logRepo?.safeAppend({
      traceId,
      userId: input.userId,
      channel: 'text_search',
      stage: 'catalog_search',
      step: 'external_resolved',
      status:
        localBooks.length + localSeries.length + slicedExternal.length + (seriesDiscovery?.options.length ?? 0) > 0
          ? 'ok'
          : 'warn',
      durationMs: Date.now() - startedAt,
      summary: `Recherche catalogue (${criteriaLabel || 'vide'}) -> ${localBooks.length} local(aux), ${slicedExternal.length} externe(s), ${localSeries.length} série(s)`,
      payload: {
        criteria: criteriaSummary,
        localBooksCount: localBooks.length,
        localSeriesCount: localSeries.length,
        externalBooksCount: slicedExternal.length,
        seriesDiscoveryOptions: seriesDiscovery?.options.length ?? 0,
        topBookIds: localBooks.slice(0, 5).map((b) => b.id),
        topExternalIsbns: slicedExternal.slice(0, 5).map((e) => e.isbn13)
      }
    });

    return {
      series: localSeries,
      books: localBooks,
      externalBooks: slicedExternal,
      seriesDiscovery
    };
  }

  /**
   * Ajoute en collection ou wishlist les tomes sélectionnés depuis le sélecteur de série unifié en Recherche textuelle.
   * Synchrone si <= 4 tomes (~1 s), ou délégué à `series_batch_commit` en tâche de fond SSE au-delà.
   */
  async commitSeriesVolumes(input: CommitSeriesVolumesInput): Promise<CommitSeriesVolumesResponse> {
    const startedAt = Date.now();
    const traceId = `scom_${crypto.randomBytes(6).toString('hex')}`;
    const targetCount = input.volumes.length;
    if (targetCount === 0 || !this.seriesVolumeCommit) {
      return { queued: false, committedCount: 0, targetCount: 0, unresolvedLabels: [] };
    }

    const seriesCtx: SeriesCommitContext = {
      canonicalName: input.seriesName,
      authors: input.authors,
      publisher: input.publisher ?? null,
      collectionName: input.collectionName ?? null,
      editionSignature: input.editionSignature ?? null,
      mediaFamily: input.mediaFamily
    };

    if (targetCount > 4 && this.jobRepo) {
      const now = new Date().toISOString();
      const jobRow = this.jobRepo.createJob({
        id: `scom_${crypto.randomBytes(6).toString('hex')}`,
        type: 'series_batch_commit',
        userId: input.userId,
        libraryId: input.libraryId,
        payload: {
          series: seriesCtx,
          volumes: input.volumes,
          targetStatus: input.targetStatus,
          channel: input.channel
        },
        progressTotal: targetCount,
        now
      });
      this.onJobChanged?.(jobRow);
      this.onJobEnqueued?.();
      this.logRepo?.safeAppend({
        traceId,
        userId: input.userId,
        channel: input.channel,
        stage: 'catalog_search',
        step: 'series_commit_queued',
        status: 'ok',
        durationMs: Date.now() - startedAt,
        summary: `Ajout série en file : "${input.seriesName}" (${targetCount} tome(s) -> ${input.targetStatus})`,
        payload: {
          seriesName: input.seriesName,
          targetStatus: input.targetStatus,
          targetCount,
          jobId: jobRow.id
        }
      });
      return {
        queued: true,
        committedCount: 0,
        targetCount,
        unresolvedLabels: [],
        commitJob: mapJobRowToView(jobRow)
      };
    }

    const outcome = await this.seriesVolumeCommit.commitVolumes({
      userId: input.userId,
      libraryId: input.libraryId,
      channel: input.channel,
      targetStatus: input.targetStatus,
      series: seriesCtx,
      volumes: input.volumes
    });

    this.logRepo?.safeAppend({
      traceId,
      userId: input.userId,
      channel: input.channel,
      stage: 'catalog_search',
      step: 'series_commit',
      status: outcome.unresolvedLabels.length > 0 ? 'warn' : 'ok',
      durationMs: Date.now() - startedAt,
      summary: `Ajout série "${input.seriesName}" : ${outcome.committedCount}/${targetCount} tome(s) -> ${input.targetStatus}`,
      payload: {
        seriesName: input.seriesName,
        targetStatus: input.targetStatus,
        targetCount,
        committedCount: outcome.committedCount,
        unresolvedLabels: outcome.unresolvedLabels
      }
    });

    if (outcome.committedCount > 0) {
      const items = buildActivityItems(
        outcome.committedBookIds.slice(0, 16).map((bookId) => {
          const br = this.catalogRepo.findAccessibleBookById(bookId, input.libraryId);
          return { id: bookId, title: br?.title ?? null, kind: 'book' as const };
        })
      );
      const firstBook = outcome.committedBookIds[0]
        ? this.catalogRepo.findAccessibleBookById(outcome.committedBookIds[0], input.libraryId)
        : null;
      this.activityService?.record({
        libraryId: input.libraryId,
        actorUserId: input.userId,
        actionType: 'series_batch_committed',
        category: 'books',
        targetType: firstBook?.series_id ? 'series' : 'batch',
        targetId: firstBook?.series_id ?? null,
        targetLabel: input.seriesName,
        details: {
          count: outcome.committedCount,
          status: input.targetStatus,
          channel: input.channel,
          items
        }
      });
    }

    return {
      queued: false,
      committedCount: outcome.committedCount,
      targetCount,
      unresolvedLabels: outcome.unresolvedLabels
    };
  }

  /**
   * Handler BackgroundWorker pour `series_batch_commit` (suivi temps réel SSE dans le bandeau d'activité).
   */
  async executeSeriesBatchCommitJob(
    ctx: JobHandlerContext
  ): Promise<{ result: { seriesName: string; committedCount: number; unresolvedLabels: string[] }; total: number }> {
    const series = ctx.payload.series as SeriesCommitContext | undefined;
    const volumes = Array.isArray(ctx.payload.volumes)
      ? (ctx.payload.volumes as SeriesCommitVolumeTarget[])
      : [];
    const targetStatus: 'owned' | 'wish' = ctx.payload.targetStatus === 'wish' ? 'wish' : 'owned';
    const channel: AcquisitionChannel = ctx.payload.channel === 'photo_ai' ? 'photo_ai' : 'text_search';
    const userId = ctx.job.user_id ?? '';
    const libraryId = ctx.job.library_id ?? '';

    if (!series || volumes.length === 0 || !this.seriesVolumeCommit) {
      return {
        result: { seriesName: series?.canonicalName ?? '', committedCount: 0, unresolvedLabels: [] },
        total: 0
      };
    }

    const total = volumes.length;
    ctx.reportProgress(0, total, { seriesName: series.canonicalName, committedCount: 0, unresolvedLabels: [] });

    const outcome = await this.seriesVolumeCommit.commitVolumes({
      userId,
      libraryId,
      channel,
      targetStatus,
      series,
      volumes,
      isCancelled: () => ctx.isCancelled(),
      onProgress: (done, tot, committed) => {
        ctx.reportProgress(done, tot, { seriesName: series.canonicalName, committedCount: committed });
      }
    });

    if (outcome.committedCount > 0) {
      const items = buildActivityItems(
        outcome.committedBookIds.slice(0, 16).map((bookId) => {
          const br = this.catalogRepo.findAccessibleBookById(bookId, libraryId);
          return { id: bookId, title: br?.title ?? null, kind: 'book' as const };
        })
      );
      const firstBook = outcome.committedBookIds[0]
        ? this.catalogRepo.findAccessibleBookById(outcome.committedBookIds[0], libraryId)
        : null;
      this.activityService?.record({
        libraryId,
        actorUserId: userId,
        actionType: 'series_batch_committed',
        category: 'books',
        targetType: firstBook?.series_id ? 'series' : 'batch',
        targetId: firstBook?.series_id ?? null,
        targetLabel: series.canonicalName,
        details: {
          count: outcome.committedCount,
          status: targetStatus,
          channel,
          items
        }
      });
    }

    return {
      result: {
        seriesName: series.canonicalName,
        committedCount: outcome.committedCount,
        unresolvedLabels: outcome.unresolvedLabels
      },
      total
    };
  }
}
