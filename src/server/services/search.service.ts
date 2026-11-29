// src/server/services/search.service.ts
// Recherche catalogue centrée "Œuvre abstraite" :
// 1. Court-circuit Catalogue Central SQLite d'abord (0 appel réseau si la série/l'œuvre est déjà en base),
// 2. Délégation 100 % DRY à TextBookResolverService (Étage 1A unifié) pour la résolution externe.

import { annotateIntegralCoverage } from '../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import {
  extractFranchiseBaseName,
  normalizeSeriesNumber,
  normalizeTextKey
} from '../../shared/bibliographic/text-normalize.util';
import type { BookView, SeriesView } from '../../shared/types/domain.types';
import type { BibliographicConnectors } from '../connectors/types';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import { BookIdentifierService } from './acquisition/book-identifier.service';
import type { IngestionService } from './acquisition/ingestion.service';
import { TextBookResolverService } from './acquisition/text-book-resolver.service';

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

export class SearchService {
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly ingestionService: IngestionService;
  private readonly textBookResolver: TextBookResolverService;

  constructor(deps: {
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    connectors: BibliographicConnectors;
    ingestionService: IngestionService;
    bookIdentifier?: BookIdentifierService;
    textBookResolver?: TextBookResolverService;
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
          externalBooks: []
        };
      }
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
      return this.ingestionService.buildMergedBookView(bookRow, libRow);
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
      return {
        series: localSeries,
        books: localBooks,
        externalBooks: []
      };
    }

    // 3. Délégation 100 % DRY à l'Étage 1A unifié (TextBookResolverService)
    const knownIsbns = new Set<string>();
    for (const b of localBooks) {
      for (const isbn of b.knownIsbns) knownIsbns.add(isbn);
    }

    const hasTextCriteria = Boolean(cleanTitleIn || cleanSeriesIn || cleanAuthorIn);
    if (!hasTextCriteria) {
      return { series: localSeries, books: localBooks, externalBooks: [] };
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

    return {
      series: localSeries,
      books: localBooks,
      externalBooks: externalBooks.slice(0, 20)
    };
  }
}
