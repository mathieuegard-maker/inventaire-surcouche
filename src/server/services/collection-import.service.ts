// src/server/services/collection-import.service.ts
// Service d'import utilisateur CSV / JSON / Excel (.xlsx) 100 % serveur.
// Règle stricte : l'ISBN-13 est le pivot unique de toute ingestion (zéro création sans ISBN).

import crypto from 'node:crypto';
import { readSheet } from 'read-excel-file/node';
import {
  describeImportInputProfile,
  inspectJsonForImport,
  inspectMatrixForImport,
  parseCreatorNames,
  parseCsvToMatrix,
  parseImportJson,
  parseImportRowsFromMatrix,
  type ImportColumnMapping,
  type ImportFilePreview,
  type ImportedBookRow
} from '../../shared/bibliographic/collection-import.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import {
  extractAuthorComparisonParts,
  hasStrongBidirectionalTitleMatchForVolumeShift,
  isCandidateMatchAcceptable,
  isSpinOffSeriesExtension,
  titlesCompatibleForMatch
} from '../../shared/bibliographic/candidate-match.util';
import {
  buildImportReportCsv,
  classifyImportReportItem
} from '../../shared/bibliographic/import-report.util';
import {
  cleanSeriesName,
  isCompatibleSeriesName,
  isGenericVolumeTitle,
  matchesAuthorName,
  normalizeSeriesNumber,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../shared/bibliographic/text-normalize.util';
import type {
  BackgroundJobView,
  CollectionImportComparisonItem,
  CollectionImportComparisonSnapshot,
  CollectionImportResolutionChannel,
  ImportHistoryEntry,
  ImportReportBucket,
  ImportReportItemView,
  ImportReportPayload,
  ImportReportSummary,
  JobCancelMode,
  LibraryBookOverrides,
  ReadingStatus
} from '../../shared/types/domain.types';
import type { DatabaseAdapter } from '../db/database.adapter';
import { AppError } from '../middleware/error.middleware';
import type { BookRow, CatalogRepository } from '../repositories/catalog.repo';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import { mapJobRowToView, type JobHandlerContext } from '../workers/background-worker';
import type { IngestionService } from './acquisition/ingestion.service';
import type { TextBookResolverService } from './acquisition/text-book-resolver.service';
import type { LibraryService } from './library.service';
import type { ReadingService } from './reading.service';

const MAX_IMPORT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_XLSX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_XLSX_ZIP_ENTRIES = 500;
const MAX_IMPORT_ROWS = 5000;

/**
 * Inspecte le Central Directory (ou les Local File Headers) d'une archive ZIP `.xlsx`
 * avant décompression afin de bloquer toute bombe ZIP (> 50 Mo décompressés ou > 500 entrées — BB-04).
 */
function assertSafeXlsxZipBuffer(buffer: Buffer): void {
  if (buffer.byteLength < 4 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new AppError(400, 'IMPORT_INVALID_FILE', 'Fichier Excel (.xlsx) invalide.');
  }

  // Localise la signature End of Central Directory (0x06054b50) dans les 65 Ko finaux
  const searchStart = Math.max(0, buffer.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = buffer.byteLength - 22; i >= searchStart; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return;

  const entryCount = buffer.readUInt16LE(eocdOffset + 10);
  if (entryCount > MAX_XLSX_ZIP_ENTRIES) {
    throw new AppError(413, 'IMPORT_TOO_LARGE', 'Archive Excel trop complexe (nombre maximal d’entrées dépassé).');
  }

  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > buffer.byteLength) return;

  let pos = cdOffset;
  let totalUncompressed = 0;
  let parsedEntries = 0;
  while (pos + 46 <= cdOffset + cdSize && buffer.readUInt32LE(pos) === 0x02014b50) {
    const uncompressedSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);

    // 0xFFFFFFFF indique ZIP64 -> rejette par précaution pour un fichier tableur utilisateur
    if (uncompressedSize === 0xffffffff) {
      throw new AppError(413, 'IMPORT_TOO_LARGE', 'Archive Excel surdimensionnée (ZIP64 non pris en charge).');
    }
    totalUncompressed += uncompressedSize;
    parsedEntries++;
    if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES || parsedEntries > MAX_XLSX_ZIP_ENTRIES) {
      throw new AppError(
        413,
        'IMPORT_TOO_LARGE',
        'Archive Excel trop volumineuse après décompression (maximum 50 Mo).'
      );
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
}

export interface CollectionImportUnmatchedItem {
  rowNumber: number;
  isbn: string | null;
  title: string | null;
  series: string | null;
  author: string | null;
  reason: 'isbn_not_found' | 'catalog_not_found';
}

export interface StagedImportBookEntry {
  rowNumber: number;
  bookId: string;
  targetStatus: 'owned' | 'wish';
  overridesPatch: LibraryBookOverrides;
  reading: {
    status: ReadingStatus;
    rating: number;
    notes: string;
  } | null;
}

export interface CollectionImportResultPayload {
  filename: string;
  totalRows: number;
  importedCount: number;
  certainCount?: number;
  doubtCount?: number;
  resolvedByIsbnCount: number;
  resolvedBySearchCount: number;
  skippedCount: number;
  unmatchedCount: number;
  stoppedEarly?: boolean;
  cancelMode?: JobCancelMode;
  verifiedRowNumbers?: number[];
  unmatched: CollectionImportUnmatchedItem[];
  items?: CollectionImportComparisonItem[];
  stagedEntries?: StagedImportBookEntry[];
}

interface CollectionImportJobPayload {
  userId: string;
  libraryId: string;
  filename: string;
  defaultStatus: 'owned' | 'wish';
  skippedNoneCount: number;
  rows: ImportedBookRow[];
}

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

function excelCellToString(cell: unknown): string {
  if (cell === null || cell === undefined) return '';
  if (cell instanceof Date) return cell.toISOString().slice(0, 10);
  if (typeof cell === 'boolean') return cell ? 'Oui' : 'Non';
  if (typeof cell === 'number') return Number.isFinite(cell) ? String(cell) : '';
  return String(cell);
}

export class CollectionImportService {
  private readonly db?: DatabaseAdapter;
  private readonly jobRepo: JobRepository;
  private readonly catalogRepo?: CatalogRepository;
  private readonly libraryRepo?: LibraryRepository;
  private readonly ingestionService: IngestionService;
  private readonly textBookResolver: TextBookResolverService;
  private readonly libraryService: LibraryService;
  private readonly readingService: ReadingService;
  private readonly onJobEnqueued?: () => void;
  private readonly onJobChanged?: (job: BackgroundJobRow) => void;
  private readonly onImportCompleted?: (info: {
    userId: string;
    libraryId: string;
    jobId: string;
    filename: string;
    certainCount: number;
    doubtCount: number;
    failedCount: number;
  }) => Promise<void> | void;

  constructor(deps: {
    db?: DatabaseAdapter;
    jobRepo: JobRepository;
    catalogRepo?: CatalogRepository;
    libraryRepo?: LibraryRepository;
    ingestionService: IngestionService;
    textBookResolver: TextBookResolverService;
    libraryService: LibraryService;
    readingService: ReadingService;
    onJobEnqueued?: () => void;
    onJobChanged?: (job: BackgroundJobRow) => void;
    onImportCompleted?: (info: {
      userId: string;
      libraryId: string;
      jobId: string;
      filename: string;
      certainCount: number;
      doubtCount: number;
      failedCount: number;
    }) => Promise<void> | void;
  }) {
    this.db = deps.db;
    this.jobRepo = deps.jobRepo;
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.ingestionService = deps.ingestionService;
    this.textBookResolver = deps.textBookResolver;
    this.libraryService = deps.libraryService;
    this.readingService = deps.readingService;
    this.onJobEnqueued = deps.onJobEnqueued;
    this.onJobChanged = deps.onJobChanged;
    this.onImportCompleted = deps.onImportCompleted;
  }

  private async decodeUploadedSource(
    filename: string,
    contentBase64: string
  ): Promise<
    | { format: 'json'; rawText: string }
    | { format: 'csv' | 'xlsx'; matrix: string[][] }
  > {
    const cleanBase64 =
      contentBase64.startsWith('data:') && contentBase64.includes(',')
        ? contentBase64.slice(contentBase64.indexOf(',') + 1)
        : contentBase64;

    const buffer = Buffer.from(cleanBase64, 'base64');
    if (buffer.byteLength === 0) {
      throw new AppError(400, 'IMPORT_EMPTY', 'Le fichier fourni est vide.');
    }
    if (buffer.byteLength > MAX_IMPORT_FILE_BYTES) {
      throw new AppError(400, 'IMPORT_TOO_LARGE', 'Fichier trop volumineux (maximum 10 Mo).');
    }

    const lower = filename.trim().toLowerCase();

    if (lower.endsWith('.json')) {
      return { format: 'json', rawText: buffer.toString('utf8') };
    }
    if (lower.endsWith('.csv') || lower.endsWith('.tsv') || lower.endsWith('.txt')) {
      return { format: 'csv', matrix: parseCsvToMatrix(buffer.toString('utf8')) };
    }
    if (lower.endsWith('.xlsx')) {
      assertSafeXlsxZipBuffer(buffer);
      try {
        const sheetRows = await readSheet(buffer);
        return { format: 'xlsx', matrix: sheetRows.map((r) => r.map(excelCellToString)) };
      } catch (err) {
        if (err instanceof AppError) throw err;
        throw new AppError(
          400,
          'IMPORT_INVALID_FILE',
          'Impossible de lire ce fichier Excel (.xlsx). Vérifiez qu’il est au format .xlsx valide.'
        );
      }
    }

    throw new AppError(
      400,
      'IMPORT_UNSUPPORTED_FORMAT',
      'Format non supporté. Utilisez un fichier CSV, JSON ou Excel (.xlsx).'
    );
  }

  /**
   * Analyse un fichier CSV, JSON ou Excel (.xlsx) avant import afin de présenter à l'utilisateur
   * les colonnes détectées, un aperçu des 3 premières valeurs et la bijection pré-proposée.
   */
  async previewUploadedFile(input: {
    filename: string;
    contentBase64: string;
    hasHeaderRow?: boolean;
  }): Promise<ImportFilePreview> {
    const decoded = await this.decodeUploadedSource(input.filename, input.contentBase64);
    let preview: ImportFilePreview;

    if (decoded.format === 'json') {
      try {
        preview = inspectJsonForImport(decoded.rawText);
      } catch {
        throw new AppError(400, 'IMPORT_INVALID_FILE', 'Fichier JSON invalide.');
      }
    } else {
      preview = inspectMatrixForImport(decoded.matrix, {
        format: decoded.format,
        hasHeaderRow: input.hasHeaderRow
      });
    }

    if (preview.totalDataRows === 0 || preview.columns.length === 0) {
      throw new AppError(
        400,
        'IMPORT_EMPTY',
        'Aucune ligne exploitable détectée dans ce fichier.'
      );
    }
    if (preview.totalDataRows > MAX_IMPORT_ROWS) {
      throw new AppError(
        400,
        'IMPORT_TOO_MANY_ROWS',
        `Trop de lignes dans le fichier (${preview.totalDataRows} — maximum ${MAX_IMPORT_ROWS} par import).`
      );
    }

    return preview;
  }

  async parseUploadedFile(
    filename: string,
    contentBase64: string,
    options?: { hasHeaderRow?: boolean; columnMapping?: ImportColumnMapping }
  ): Promise<ImportedBookRow[]> {
    const decoded = await this.decodeUploadedSource(filename, contentBase64);
    let rows: ImportedBookRow[] = [];

    if (decoded.format === 'json') {
      try {
        rows = parseImportJson(decoded.rawText, { columnMapping: options?.columnMapping });
      } catch {
        throw new AppError(400, 'IMPORT_INVALID_FILE', 'Fichier JSON invalide.');
      }
    } else {
      rows = parseImportRowsFromMatrix(decoded.matrix, {
        hasHeaderRow: options?.hasHeaderRow,
        columnMapping: options?.columnMapping
      });
    }

    if (rows.length === 0) {
      throw new AppError(
        400,
        'IMPORT_EMPTY',
        'Aucune ligne exploitable détectée (attendu : colonnes ISBN, Titre ou Série).'
      );
    }
    if (rows.length > MAX_IMPORT_ROWS) {
      throw new AppError(
        400,
        'IMPORT_TOO_MANY_ROWS',
        `Trop de lignes dans le fichier (${rows.length} — maximum ${MAX_IMPORT_ROWS} par import).`
      );
    }

    return rows;
  }

  async enqueueImportJob(input: {
    userId: string;
    libraryId: string;
    filename: string;
    contentBase64: string;
    defaultStatus: 'owned' | 'wish';
    hasHeaderRow?: boolean;
    columnMapping?: ImportColumnMapping;
  }): Promise<{ job: BackgroundJobView; totalRows: number; skippedCount: number }> {
    if (this.jobRepo.countActiveCollectionImportsForUser(input.userId) >= 1) {
      throw new AppError(
        409,
        'IMPORT_ALREADY_RUNNING',
        'Un import est déjà en cours pour votre compte. Attendez sa fin avant d’en lancer un autre.'
      );
    }

    const parsedRows = await this.parseUploadedFile(input.filename, input.contentBase64, {
      hasHeaderRow: input.hasHeaderRow,
      columnMapping: input.columnMapping
    });
    const importableRows = parsedRows.filter((r) => r.ownershipStatus !== 'none');
    const skippedNoneCount = parsedRows.length - importableRows.length;

    if (importableRows.length === 0) {
      throw new AppError(
        400,
        'IMPORT_EMPTY',
        'Aucune ligne à importer (toutes les lignes ont un statut non possédé).'
      );
    }

    const now = new Date().toISOString();
    const jobRow = this.jobRepo.createJob({
      id: generateId('imp'),
      type: 'collection_import',
      userId: input.userId,
      libraryId: input.libraryId,
      progressTotal: importableRows.length,
      payload: {
        userId: input.userId,
        libraryId: input.libraryId,
        filename: input.filename,
        defaultStatus: input.defaultStatus,
        skippedNoneCount,
        rows: importableRows
      } satisfies CollectionImportJobPayload,
      now
    });

    this.onJobChanged?.(jobRow);
    this.onJobEnqueued?.();

    return {
      job: mapJobRowToView(jobRow),
      totalRows: importableRows.length,
      skippedCount: skippedNoneCount
    };
  }

  async executeCollectionImportJob(
    ctx: JobHandlerContext
  ): Promise<{ result: CollectionImportResultPayload; total: number; done?: number }> {
    const payload = ctx.payload as unknown as CollectionImportJobPayload;
    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    const total = rows.length;

    const result: CollectionImportResultPayload = {
      filename: payload.filename || 'import',
      totalRows: total,
      importedCount: 0,
      resolvedByIsbnCount: 0,
      resolvedBySearchCount: 0,
      skippedCount: payload.skippedNoneCount ?? 0,
      unmatchedCount: 0,
      unmatched: [],
      items: [],
      stagedEntries: []
    };

    const isStopped = (): boolean => Boolean(ctx.isCancelled?.() || ctx.getCancelMode?.());

    // Reprise automatique sur point d'arrêt (checkpoint) si le job a été interrompu puis remis en file
    let startIndex = 0;
    if (ctx.job.result_json) {
      try {
        const prev = JSON.parse(ctx.job.result_json) as Partial<CollectionImportResultPayload>;
        if (prev && Array.isArray(prev.items) && prev.items.length > 0 && prev.items.length <= total) {
          result.importedCount = typeof prev.importedCount === 'number' ? prev.importedCount : 0;
          result.resolvedByIsbnCount = typeof prev.resolvedByIsbnCount === 'number' ? prev.resolvedByIsbnCount : 0;
          result.resolvedBySearchCount =
            typeof prev.resolvedBySearchCount === 'number' ? prev.resolvedBySearchCount : 0;
          result.unmatched = Array.isArray(prev.unmatched) ? [...prev.unmatched] : [];
          result.unmatchedCount = result.unmatched.length;
          result.items = [...prev.items];
          result.stagedEntries = Array.isArray(prev.stagedEntries) ? [...prev.stagedEntries] : [];
          startIndex = result.items.length;
        }
      } catch {
        startIndex = 0;
      }
    }

    const buildInputTrace = (row: ImportedBookRow): CollectionImportComparisonItem['input'] => ({
      isbn: row.isbn,
      title: row.title,
      series: row.series,
      volumeNumber: row.volumeNumber,
      author: row.author,
      publisher: row.publisher,
      publishYear: row.publishYear ?? null,
      isIntegral: row.isIntegral,
      includedVolumes: row.includedVolumes,
      testCategory: row.testCategory ?? null,
      notes: row.notes,
      inputProfile: describeImportInputProfile(row)
    });

    const recordUnmatched = (
      row: ImportedBookRow,
      reason: 'isbn_not_found' | 'catalog_not_found',
      startedAtMs: number
    ) => {
      result.unmatched.push({
        rowNumber: row.rowNumber,
        isbn: row.isbn,
        title: row.title,
        series: row.series,
        author: row.author,
        reason
      });
      result.unmatchedCount = result.unmatched.length;
      result.items?.push({
        rowNumber: row.rowNumber,
        input: buildInputTrace(row),
        status: 'unmatched',
        resolutionChannel: 'unmatched',
        unmatchedReason: reason,
        durationMs: Math.max(0, Date.now() - startedAtMs),
        resolvedBookId: null,
        resolvedIsbn13: null,
        snapshot: null
      });
    };

    // Suivi anti-collision intra-import : empêche 2 lignes distinctes (ex. Tome 1 vs Tome 2 ou Saison 1 vs Saison 2)
    // de pointer silencieusement sur le même bookId et d'écraser leurs surcharges Couche 3 mutuelles.
    const rowSignature = (r: { title?: string | null; volumeNumber?: string | null }) => ({
      titleKey: normalizeTextKey((r.title ?? '').replace(/\s*\(\d{1,3}\)\s*$/g, '')),
      volKey: normalizeSeriesNumber(r.volumeNumber ?? '')
    });
    const claimedBooks = new Map<string, { titleKey: string; volKey: string }>();
    for (const prev of result.items ?? []) {
      if (prev.status === 'matched' && prev.resolvedBookId) {
        claimedBooks.set(prev.resolvedBookId, rowSignature(prev.input));
      }
    }
    const isCollisionWithEarlierRow = (bookId: string, row: ImportedBookRow): boolean => {
      const prev = claimedBooks.get(bookId);
      if (!prev) return false;
      const cur = rowSignature(row);
      const sameTitle = Boolean(prev.titleKey && cur.titleKey && prev.titleKey === cur.titleKey);
      const sameVol = Boolean(prev.volKey && cur.volKey && prev.volKey === cur.volKey);
      const bothEmptyVol = !prev.volKey && !cur.volKey;
      // Doublon exact volontaire dans le fichier (y compris 1 ligne sans titre + 1 ligne titrée du même tome) -> autorisé ;
      // titres ou tomes distincts -> collision à rejeter !
      if (sameTitle && (sameVol || bothEmptyVol)) return false;
      if (sameVol && (!prev.titleKey || !cur.titleKey)) return false;
      return true;
    };

    const resolveViaTextSearchWithValidation = async (
      row: ImportedBookRow,
      initialExcludedIsbns: Set<string>
    ): Promise<{ isbn13: string; item: Awaited<ReturnType<IngestionService['resolveIsbns']>>['results'][0] } | null> => {
      const excluded = new Set<string>(initialExcludedIsbns);

      for (let attempt = 0; attempt < 2; attempt++) {
        const resolution = await this.textBookResolver.resolve({
          title: row.title ?? undefined,
          series: row.series ?? undefined,
          volumeNumber: row.volumeNumber ?? undefined,
          author: row.author ?? undefined,
          publisher: row.publisher ?? undefined,
          isIntegral: row.isIntegral ?? undefined,
          mediaHint: row.mainCategory ?? undefined,
          mode: 'fast',
          skipCoverHydration: true,
          excludeIsbns: excluded.size > 0 ? excluded : undefined
        });

        if (isStopped()) return null;
        if (resolution.approximateMatch) return null;

        const acceptedCandidates = resolution.options.filter(
          (c) => !excluded.has(c.isbn13) && isCandidateMatchAcceptable(row, c)
        );
        if (acceptedCandidates.length === 0) return null;

        let retryNeeded = false;
        for (const cand of acceptedCandidates.slice(0, 2)) {
          if (isStopped()) return null;
          const previewRes = await this.ingestionService.resolveIsbns({
            rawIsbns: [cand.isbn13],
            channel: 'import',
            action: 'preview',
            userId: payload.userId,
            libraryId: payload.libraryId
          });
          const previewItem = previewRes.results[0];
          if (!previewItem?.found || !previewItem.book) {
            excluded.add(cand.isbn13);
            continue;
          }

          // Re-validation post-ingestion sur le VRAI titre catalogue (ex. candidat générique "Insiders 1"
          // révélé être "Narco business" alors que le fichier demande "Guérilla Tchétchène") + anti-collision intra-import.
          const postOk = isCandidateMatchAcceptable(
            row,
            {
              isbn13: previewItem.book.primaryIsbn13 ?? previewItem.isbn13 ?? cand.isbn13,
              title: previewItem.book.title,
              seriesName: previewItem.book.seriesName,
              volumeNumber: previewItem.book.volumeNumber,
              authors: previewItem.book.authors,
              isIntegral: previewItem.book.isIntegral,
              language: previewItem.book.language,
              mainCategory: previewItem.book.mainCategory,
              pageCount: previewItem.book.pageCount
            },
            { allowGenericSeriesVolumeTitle: true }
          );
          const collides = isCollisionWithEarlierRow(previewItem.book.id, row);
          if (postOk && !collides) {
            return { isbn13: cand.isbn13, item: previewItem };
          }

          excluded.add(cand.isbn13);
          if (previewItem.book.primaryIsbn13) excluded.add(previewItem.book.primaryIsbn13);
          for (const sib of cand.siblingIsbns ?? []) excluded.add(sib);
          retryNeeded = true;
        }

        if (!retryNeeded) break;
      }

      return null;
    };

    // Helper DRY partagé entre la boucle principale et la passe locale de rattrapage sur le graphe officiel :
    // calcule en mémoire les surcharges Couche 3 Foyer et les états de lecture sans muter `library_books`
    // (publication atomique unique à la fin du traitement ou sur arrêt `keep_processed`).
    const prepareStagedRow = (
      row: ImportedBookRow,
      resolvedBook: ReturnType<IngestionService['buildMergedBookView']>,
      targetStatus: 'owned' | 'wish'
    ): {
      stagedEntry: StagedImportBookEntry;
      effectiveBook: ReturnType<IngestionService['buildMergedBookView']>;
    } => {
      const overridesPatch: LibraryBookOverrides = {};
      if (row.isIntegral === true || row.includedVolumes.length > 0) {
        overridesPatch.isIntegral = true;
        overridesPatch.includedVolumes = row.includedVolumes;
      }

      const rowScriptwriters = row.scriptwriters ?? [];
      const rowIllustrators = row.illustrators ?? [];
      const rowColorists = row.colorists ?? [];
      const hasDetailedRoles =
        rowScriptwriters.length > 0 || rowIllustrators.length > 0 || rowColorists.length > 0;
      if (rowScriptwriters.length > 0) overridesPatch.scriptwriters = rowScriptwriters;
      if (rowIllustrators.length > 0) overridesPatch.illustrators = rowIllustrators;
      if (rowColorists.length > 0) overridesPatch.colorists = rowColorists;

      if (hasDetailedRoles) {
        const mergedAuthors: string[] = [];
        const seenAuthorKeys = new Set<string>();
        const pushAuthor = (name: string) => {
          const k = normalizeTextKey(name);
          if (!k || seenAuthorKeys.has(k)) return;
          seenAuthorKeys.add(k);
          mergedAuthors.push(name);
        };
        for (const n of rowScriptwriters) pushAuthor(n);
        for (const n of rowIllustrators) pushAuthor(n);
        for (const n of rowColorists) pushAuthor(n);
        for (const n of resolvedBook.authors) pushAuthor(n);
        if (mergedAuthors.length > 0) overridesPatch.authors = mergedAuthors;
      } else if (row.author && resolvedBook.authors.length === 0) {
        const parsedFallbackAuthors = parseCreatorNames(row.author);
        if (parsedFallbackAuthors.length > 0) overridesPatch.authors = parsedFallbackAuthors;
      }

      if (row.publishYear && !resolvedBook.publishYear) {
        overridesPatch.publishYear = row.publishYear;
      }

      const rowMainCat = row.mainCategory ?? null;
      const rowGenres = row.genres ?? [];
      if (rowMainCat) {
        overridesPatch.mainCategory = rowMainCat;
      }
      if (rowMainCat || rowGenres.length > 0) {
        const effectiveCat = rowMainCat ?? resolvedBook.mainCategory;
        const oldMainCatKey = rowMainCat ? normalizeTextKey(resolvedBook.mainCategory) : '';
        const mergedGenres: string[] = [];
        const seenGenreKeys = new Set<string>();
        const pushGenre = (g: string) => {
          const k = normalizeTextKey(g);
          if (!k || seenGenreKeys.has(k)) return;
          seenGenreKeys.add(k);
          mergedGenres.push(g);
        };
        pushGenre(effectiveCat);
        for (const g of resolvedBook.genres) {
          if (oldMainCatKey && normalizeTextKey(g) === oldMainCatKey && normalizeTextKey(effectiveCat) !== oldMainCatKey) {
            continue;
          }
          pushGenre(g);
        }
        for (const g of rowGenres) pushGenre(g);
        overridesPatch.genres = mergedGenres;
      }

      // Préservation Couche 3 Foyer du titre réel du fichier quand la notice catalogue n'a qu'un titre générique
      // purement numérique (ex. Rahan Soleil "01", "02" -> conserve "La jeunesse de Rahan..." pour ce foyer sans muter le Catalogue Central).
      if (!row.isIntegral && !resolvedBook.isIntegral && row.title?.trim()) {
        const effectiveSeriesLabel = resolvedBook.seriesName ?? row.series ?? '';
        const rowTitleClean = row.title.replace(/\s*\(\d{1,3}\)\s*$/g, '').trim();
        if (
          rowTitleClean &&
          isGenericVolumeTitle(resolvedBook.title, effectiveSeriesLabel) &&
          !isGenericVolumeTitle(rowTitleClean, effectiveSeriesLabel) &&
          !(effectiveSeriesLabel && isCompatibleSeriesName(rowTitleClean, effectiveSeriesLabel))
        ) {
          overridesPatch.title = rowTitleClean;
        }
      }

      // Héritage Couche 3 Foyer pour notices préliminaires BnF (ex. dépôt légal 938$n=COM sans série ni tome, tel Alix T.45)
      // ou notice sans numéro de tome (ex. Inventaire/Wikidata sans P1545, tel Achille Talon T.9 ou Luc Orient pré-1975) :
      // uniquement si l'ouvrage trouvé concorde sur le titre et l'auteur avec la ligne du fichier.
      if (row.series?.trim() && !row.isIntegral && !resolvedBook.isIntegral) {
        const isBarePreliminaryBook =
          !resolvedBook.seriesId && !resolvedBook.seriesName && resolvedBook.volumeNumber === null;
        const isSameSeriesMissingVolume =
          Boolean(resolvedBook.seriesId && resolvedBook.seriesName) &&
          resolvedBook.volumeNumber === null &&
          isCompatibleSeriesName(row.series.trim(), resolvedBook.seriesName!);

        if (isBarePreliminaryBook || isSameSeriesMissingVolume) {
          const rowTitleClean = (row.title ?? '').replace(/\s*\(\d{1,3}\)\s*$/g, '').trim();
          const titleConfirmed =
            Boolean(rowTitleClean) &&
            !isGenericVolumeTitle(rowTitleClean, row.series) &&
            (normalizeTextKey(rowTitleClean) === normalizeTextKey(resolvedBook.title) ||
              tokenOverlapRatio(rowTitleClean, resolvedBook.title) >= 0.7 ||
              hasStrongBidirectionalTitleMatchForVolumeShift(rowTitleClean, row.series, resolvedBook.title));
          const rowAuthorsParsed = extractAuthorComparisonParts(row.author);
          const authorConfirmed =
            rowAuthorsParsed.length === 0 ||
            resolvedBook.authors.length === 0 ||
            rowAuthorsParsed.some((ra) => resolvedBook.authors.some((ba) => matchesAuthorName(ba, ra)));

          if (titleConfirmed && authorConfirmed) {
            if (isBarePreliminaryBook) {
              overridesPatch.seriesName = cleanSeriesName(row.series.trim()) || row.series.trim();
            }
            const normVol = normalizeSeriesNumber(row.volumeNumber);
            if (normVol && /^\d+$/.test(normVol)) {
              const parsedVol = parseInt(normVol, 10);
              if (Number.isFinite(parsedVol) && parsedVol > 0) {
                overridesPatch.volumeNumber = parsedVol;
                overridesPatch.volumeLabel = String(parsedVol);
                overridesPatch.sortOrder = parsedVol;
              }
            }
          }
        }
      }

      const effectiveBook: ReturnType<IngestionService['buildMergedBookView']> = {
        ...resolvedBook,
        title: overridesPatch.title ?? resolvedBook.title,
        seriesName: overridesPatch.seriesName !== undefined ? overridesPatch.seriesName : resolvedBook.seriesName,
        volumeNumber: overridesPatch.volumeNumber !== undefined ? overridesPatch.volumeNumber : resolvedBook.volumeNumber,
        volumeLabel: overridesPatch.volumeLabel !== undefined ? overridesPatch.volumeLabel : resolvedBook.volumeLabel,
        sortOrder: overridesPatch.sortOrder !== undefined ? overridesPatch.sortOrder : resolvedBook.sortOrder,
        isIntegral: overridesPatch.isIntegral !== undefined ? overridesPatch.isIntegral : resolvedBook.isIntegral,
        includedVolumes:
          overridesPatch.includedVolumes !== undefined ? overridesPatch.includedVolumes : resolvedBook.includedVolumes,
        authors: overridesPatch.authors ?? resolvedBook.authors,
        scriptwriters: overridesPatch.scriptwriters ?? resolvedBook.scriptwriters,
        illustrators: overridesPatch.illustrators ?? resolvedBook.illustrators,
        colorists: overridesPatch.colorists ?? resolvedBook.colorists,
        publishYear: overridesPatch.publishYear ?? resolvedBook.publishYear,
        mainCategory: overridesPatch.mainCategory ?? resolvedBook.mainCategory,
        genres: overridesPatch.genres ?? resolvedBook.genres
      };

      const hasReadingData =
        (row.readingStatus !== null && row.readingStatus !== 'none') ||
        (row.rating !== null && row.rating > 0) ||
        (row.notes !== null && row.notes.length > 0);

      const stagedEntry: StagedImportBookEntry = {
        rowNumber: row.rowNumber,
        bookId: resolvedBook.id,
        targetStatus,
        overridesPatch,
        reading: hasReadingData
          ? {
              status: row.readingStatus ?? 'none',
              rating: row.rating ?? 0,
              notes: row.notes ?? ''
            }
          : null
      };

      return { stagedEntry, effectiveBook };
    };

    const publishStagedEntriesAtomically = (entries: StagedImportBookEntry[]): void => {
      if (entries.length === 0) return;
      const runPublish = () => {
        const now = new Date().toISOString();
        for (const entry of entries) {
          if (this.libraryRepo) {
            this.libraryRepo.upsertLibraryBookStatus({
              libraryId: payload.libraryId,
              bookId: entry.bookId,
              status: entry.targetStatus,
              wishedByUserId: entry.targetStatus === 'wish' ? payload.userId : null,
              now
            });
          } else {
            this.libraryService.applyBatchStatus({
              libraryId: payload.libraryId,
              userId: payload.userId,
              bookIds: [entry.bookId],
              status: entry.targetStatus
            });
          }
          if (Object.keys(entry.overridesPatch).length > 0) {
            this.libraryService.persistBookOverridesInCurrentTransaction(
              payload.libraryId,
              entry.bookId,
              entry.overridesPatch,
              now
            );
          }
          if (entry.reading) {
            this.readingService.saveReadingState({
              userId: payload.userId,
              bookId: entry.bookId,
              status: entry.reading.status,
              rating: entry.reading.rating,
              notes: entry.reading.notes
            });
          }
        }
      };

      if (this.db) {
        this.db.transaction(runPublish);
      } else {
        runPublish();
      }
    };

    const buildComparisonSnapshot = (
      effectiveBook: ReturnType<IngestionService['buildMergedBookView']>
    ): CollectionImportComparisonSnapshot => ({
      title: effectiveBook.title,
      seriesId: effectiveBook.seriesId,
      seriesName: effectiveBook.seriesName,
      volumeNumber: effectiveBook.volumeNumber,
      isIntegral: effectiveBook.isIntegral,
      includedVolumes: effectiveBook.includedVolumes,
      authors: effectiveBook.authors,
      publisher: effectiveBook.publisher,
      publishYear: effectiveBook.publishYear,
      mainCategory: effectiveBook.mainCategory,
      coverUrl: effectiveBook.coverUrl
    });

    const parseStoredAuthors = (raw: string | null | undefined): string[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
      } catch {
        return [];
      }
    };

    /**
     * Recherche strictement locale (0 appel réseau) d'une œuvre officielle du Catalogue Central
     * (`private_library_id IS NULL`, `source_origin = 'auto'`) déjà peuplée par l'expansion de série
     * (ex. albums pré-1975 sans ISBN comme Luc Orient T.2/3/5/6, ou tome 1 découvert par `series_expand`
     * lancé par les tomes suivants comme Les Maîtres cartographes T.1).
     */
    let cachedCatchupSeries: Array<{ row: ReturnType<CatalogRepository['listAllSeries']>[number]; aliases: string[] }> | null = null;
    const findOfficialGraphCatalogMatchForRow = (row: ImportedBookRow): BookRow | null => {
      if (!this.catalogRepo) return null;
      const rowSeries = (row.series ?? '').trim();
      const rowTitle = (row.title ?? '').replace(/\s*\(\d{1,3}\)\s*$/g, '').trim();
      if (!rowSeries || !rowTitle) return null;
      if (row.isIntegral === true || /\b(?:integrale|omnibus|coffret|compilation)\b/i.test(normalizeTextKey(`${rowSeries} ${rowTitle}`))) {
        return null;
      }
      if (isGenericVolumeTitle(rowTitle, rowSeries) || isCompatibleSeriesName(rowTitle, rowSeries)) {
        return null;
      }

      if (!cachedCatchupSeries) {
        cachedCatchupSeries = this.catalogRepo.listAllSeries().map((s) => ({
          row: s,
          aliases: parseStoredAuthors(s.aliases_json)
        }));
      }

      const matchingSeries = cachedCatchupSeries
        .filter(({ row: s, aliases }) => {
          if (isSpinOffSeriesExtension(rowSeries, s.canonical_name)) return false;
          if (isCompatibleSeriesName(rowSeries, s.canonical_name)) return true;
          return aliases.some((al) => !isSpinOffSeriesExtension(rowSeries, al) && isCompatibleSeriesName(rowSeries, al));
        })
        .map((entry) => entry.row);
      if (matchingSeries.length === 0) return null;

      const reqVol = normalizeSeriesNumber(row.volumeNumber ?? '');
      const rowAuthors = extractAuthorComparisonParts(row.author);
      const rowIsGraphic =
        row.mainCategory === 'BD' || row.mainCategory === 'Manga' || row.mainCategory === 'Comics';
      let bestBook: BookRow | null = null;
      let bestScore = -1;

      for (const ser of matchingSeries) {
        const books = this.catalogRepo.listBooksBySeriesId(ser.id);
        for (const b of books) {
          if (b.private_library_id !== null && b.private_library_id !== undefined) continue;
          if (b.source_origin !== 'auto') continue;
          if (b.is_integral === 1) continue;
          if (isCollisionWithEarlierRow(b.id, row)) continue;
          if (rowIsGraphic && b.main_category === 'Art / Beau livre') continue;
          if (
            rowIsGraphic &&
            (b.main_category === 'Roman' || b.main_category === 'Essai' || b.main_category === 'Poésie / Théâtre') &&
            (b.page_count == null || b.page_count > 80)
          ) {
            continue;
          }

          const bookAuthors = parseStoredAuthors(b.authors_json);
          const authorOk =
            rowAuthors.length === 0 ||
            (bookAuthors.length > 0 && rowAuthors.some((ra) => bookAuthors.some((ba) => matchesAuthorName(ba, ra))));
          if (rowAuthors.length > 0 && bookAuthors.length > 0 && !authorOk) continue;

          const candVol = normalizeSeriesNumber(b.volume_number != null ? String(b.volume_number) : '');
          const isGenericCatalogTitle = isGenericVolumeTitle(b.title, ser.canonical_name);

          if (isGenericCatalogTitle) {
            // Notice BnF purement numérotée ("02", "Tome 2", ex. Rahan Soleil) :
            // autoriser uniquement si le n° de tome concorde exactement ET l'auteur est vérifié.
            if (!reqVol || !candVol || candVol !== reqVol) continue;
            if (rowAuthors.length > 0 && (bookAuthors.length === 0 || !authorOk)) continue;
            const editions = this.catalogRepo.listEditionsByBookId(b.id);
            const score = 80 + (editions.length > 0 ? 15 : 0);
            if (score > bestScore) {
              bestScore = score;
              bestBook = b;
            }
            continue;
          }

          if (!titlesCompatibleForMatch(rowTitle, rowSeries, b.title)) continue;

          const volMismatch = Boolean(reqVol && candVol && candVol !== reqVol);
          if (!hasStrongBidirectionalTitleMatchForVolumeShift(rowTitle, rowSeries, b.title)) {
            continue;
          }

          const editions = this.catalogRepo.listEditionsByBookId(b.id);
          let score = 100;
          if (reqVol && candVol && candVol === reqVol) score += 30;
          else if (volMismatch) score -= 10;
          if (editions.length > 0) score += 15;
          if (normalizeTextKey(rowTitle) === normalizeTextKey(b.title)) score += 20;

          if (score > bestScore) {
            bestScore = score;
            bestBook = b;
          }
        }
      }

      return bestBook;
    };

    const persistStep = total > 500 ? 25 : total > 50 ? 10 : 1;
    const reportRowProgress = (done: number) => {
      const shouldPersistFullResult = done % persistStep === 0 || done === total;
      ctx.reportProgress(done, total, shouldPersistFullResult ? { ...result } : undefined);
    };

    for (let i = startIndex; i < total; i++) {
      if (isStopped()) break;
      const row = rows[i];
      const rowStartedAt = Date.now();
      const targetStatus: 'owned' | 'wish' =
        row.ownershipStatus === 'wish' || row.ownershipStatus === 'owned'
          ? row.ownershipStatus
          : payload.defaultStatus;

      try {
        // Règle absolue : pivot ISBN-13 obligatoire (zéro création sans ISBN).
        // Staging serveur : résolution en mode `preview` (Catalogue Central uniquement — aucune écriture
        // `library_books` tant que l'import n'est pas terminé ou validé en mode `keep_processed`).
        let isbn13 = row.isbn ? isbnUtil.normalizeToIsbn13(row.isbn) : null;
        let resolvedViaSearch = false;
        let item: Awaited<ReturnType<IngestionService['resolveIsbns']>>['results'][0] | undefined;

        if (!isbn13 && (row.title || row.series)) {
          const searchMatch = await resolveViaTextSearchWithValidation(row, new Set());
          if (isStopped()) break;
          if (!searchMatch) {
            recordUnmatched(row, 'isbn_not_found', rowStartedAt);
            reportRowProgress(i + 1);
            continue;
          }
          isbn13 = searchMatch.isbn13;
          resolvedViaSearch = true;
          item = searchMatch.item;
        } else {
          if (!isbn13) {
            recordUnmatched(row, 'isbn_not_found', rowStartedAt);
            reportRowProgress(i + 1);
            continue;
          }

          const resolved = await this.ingestionService.resolveIsbns({
            rawIsbns: [isbn13],
            channel: 'import',
            action: 'preview',
            userId: payload.userId,
            libraryId: payload.libraryId
          });

          if (isStopped()) break;

          item = resolved.results[0];

          // Si l'ISBN du fichier n'a rien donné mais qu'un titre/série est présent, tenter de trouver un autre ISBN-13 valide.
          if ((!item?.found || !item.book) && (row.title || row.series)) {
            const altMatch = await resolveViaTextSearchWithValidation(row, new Set([isbn13]));
            if (isStopped()) break;
            if (altMatch) {
              isbn13 = altMatch.isbn13;
              item = altMatch.item;
              if (item?.found && item.book) {
                resolvedViaSearch = true;
              }
            }
          }
        }

        if (isStopped()) break;

        if (!item?.found || !item.book) {
          recordUnmatched(row, 'catalog_not_found', rowStartedAt);
          reportRowProgress(i + 1);
          continue;
        }

        claimedBooks.set(item.book.id, rowSignature(row));
        const { stagedEntry, effectiveBook } = prepareStagedRow(row, item.book, targetStatus);
        result.stagedEntries!.push(stagedEntry);

        result.importedCount++;
        if (resolvedViaSearch) result.resolvedBySearchCount++;
        else result.resolvedByIsbnCount++;

        const resolutionChannel: CollectionImportResolutionChannel = resolvedViaSearch
          ? 'search_to_isbn'
          : item.fromCache
            ? 'cache'
            : 'isbn_direct';

        result.items?.push({
          rowNumber: row.rowNumber,
          input: buildInputTrace(row),
          status: 'matched',
          resolutionChannel,
          unmatchedReason: null,
          durationMs: Math.max(0, Date.now() - rowStartedAt),
          resolvedBookId: effectiveBook.id,
          resolvedIsbn13: effectiveBook.primaryIsbn13 ?? item.isbn13 ?? isbn13,
          snapshot: buildComparisonSnapshot(effectiveBook)
        });
      } catch {
        recordUnmatched(row, 'catalog_not_found', rowStartedAt);
      }

      reportRowProgress(i + 1);
    }

    const cancelMode = ctx.getCancelMode?.() ?? null;
    const processedRows = result.items?.length ?? 0;

    // Annulation totale ('discard') ou purge catalogue : ZERO livre publié dans le foyer !
    if (cancelMode === 'discard' || ctx.isCancelled?.()) {
      result.importedCount = 0;
      result.stoppedEarly = true;
      result.cancelMode = 'discard';
      delete result.stagedEntries;
      return { result, total, done: processedRows };
    }

    // Passe locale de rattrapage en fin d'import (uniquement si l'import n'a pas été arrêté en avance) :
    // 0 appel réseau si œuvre officielle sans ISBN ; sinon résolution de l'ISBN découvert par `series_expand`.
    if (
      cancelMode !== 'keep_processed' &&
      !isStopped() &&
      this.catalogRepo &&
      result.unmatched.length > 0 &&
      Array.isArray(result.items)
    ) {
      const rowByNumber = new Map(rows.map((r) => [r.rowNumber, r]));
      const recoveredRowNumbers = new Set<number>();

      for (let idx = 0; idx < result.items.length; idx++) {
        if (isStopped()) break;
        const entry = result.items[idx];
        if (entry.status !== 'unmatched') continue;
        const row = rowByNumber.get(entry.rowNumber);
        if (!row) continue;

        const graphBook = findOfficialGraphCatalogMatchForRow(row);
        if (!graphBook) continue;

        const targetStatus: 'owned' | 'wish' =
          row.ownershipStatus === 'wish' || row.ownershipStatus === 'owned'
            ? row.ownershipStatus
            : payload.defaultStatus;
        const catchupStartedAt = Date.now();

        try {
          const editions = this.catalogRepo.listEditionsByBookId(graphBook.id);
          const bestEdition =
            editions.find((e) => e.isbn13.startsWith('9782') || e.isbn13.startsWith('97910')) ?? editions[0] ?? null;

          let resolvedBook: ReturnType<IngestionService['buildMergedBookView']> | null = null;
          let resolvedIsbn13: string | null = null;

          if (bestEdition) {
            const committed = await this.ingestionService.resolveIsbns({
              rawIsbns: [bestEdition.isbn13],
              channel: 'import',
              action: 'preview',
              userId: payload.userId,
              libraryId: payload.libraryId
            });
            const committedItem = committed.results[0];
            if (committedItem?.found && committedItem.book && !isCollisionWithEarlierRow(committedItem.book.id, row)) {
              resolvedBook = committedItem.book;
              resolvedIsbn13 = committedItem.book.primaryIsbn13 ?? committedItem.isbn13 ?? bestEdition.isbn13;
            }
          } else {
            // Œuvre officielle du graphe sans ISBN (ex. album BD classique pré-1975) :
            // préparée pour la publication atomique sans créer de fiche manuelle parasite.
            const libRow = this.libraryRepo?.findLibraryBook(payload.libraryId, graphBook.id) ?? null;
            resolvedBook = this.ingestionService.buildMergedBookView(graphBook, libRow);
            resolvedIsbn13 = resolvedBook.primaryIsbn13 ?? null;
          }

          if (!resolvedBook) continue;

          claimedBooks.set(resolvedBook.id, rowSignature(row));
          const { stagedEntry, effectiveBook } = prepareStagedRow(row, resolvedBook, targetStatus);
          result.stagedEntries!.push(stagedEntry);

          result.items[idx] = {
            rowNumber: row.rowNumber,
            input: buildInputTrace(row),
            status: 'matched',
            resolutionChannel: 'cache',
            unmatchedReason: null,
            durationMs: entry.durationMs + Math.max(0, Date.now() - catchupStartedAt),
            resolvedBookId: effectiveBook.id,
            resolvedIsbn13: effectiveBook.primaryIsbn13 ?? resolvedIsbn13,
            snapshot: buildComparisonSnapshot(effectiveBook)
          };
          recoveredRowNumbers.add(row.rowNumber);
          result.importedCount++;
          result.resolvedBySearchCount++;
        } catch {
          // Best-effort : laisser en échec si le rattachement échoue
        }
      }

      if (recoveredRowNumbers.size > 0) {
        result.unmatched = result.unmatched.filter((u) => !recoveredRowNumbers.has(u.rowNumber));
        result.unmatchedCount = result.unmatched.length;
      }
    }

    // Re-vérifie juste avant la publication atomique si un `discard` est arrivé pendant le rattrapage
    const postCatchupCancel = ctx.getCancelMode?.() ?? null;
    if (postCatchupCancel === 'discard' || ctx.isCancelled?.()) {
      result.importedCount = 0;
      result.stoppedEarly = true;
      result.cancelMode = 'discard';
      delete result.stagedEntries;
      return { result, total, done: processedRows };
    }

    // Publication atomique unique dans la bibliothèque du foyer (tout le lot ou les N déjà traités si `keep_processed`)
    publishStagedEntriesAtomically(result.stagedEntries ?? []);
    delete result.stagedEntries;

    if (postCatchupCancel === 'keep_processed') {
      result.stoppedEarly = true;
      result.cancelMode = 'keep_processed';
    }

    // Calcule le résumé final Succès certains / Doutes / Échecs pour affichage immédiat dans le bandeau & notification push
    const verifiedSet = new Set(result.verifiedRowNumbers ?? []);
    let certainCount = 0;
    let doubtCount = 0;
    for (const item of result.items ?? []) {
      const classified = classifyImportReportItem(item, item.snapshot, { verified: verifiedSet.has(item.rowNumber) });
      if (classified.bucket === 'certain') certainCount++;
      else if (classified.bucket === 'doubt') doubtCount++;
    }
    result.certainCount = certainCount;
    result.doubtCount = doubtCount;

    if (!postCatchupCancel && !ctx.isCancelled?.() && this.onImportCompleted) {
      try {
        await this.onImportCompleted({
          userId: payload.userId,
          libraryId: payload.libraryId,
          jobId: ctx.job.id,
          filename: result.filename,
          certainCount,
          doubtCount,
          failedCount: result.unmatchedCount
        });
      } catch {
        // Notification push best-effort : ne jamais faire échouer l'import
      }
    }

    return { result, total, done: postCatchupCancel === 'keep_processed' ? processedRows : total };
  }

  // ==================== RAPPORT D'IMPORT UTILISATEUR (SUCCÈS CERTAINS / DOUTES / ÉCHECS) ====================

  private findAuthorizedImportJob(_userId: string, libraryId: string, jobId: string): BackgroundJobRow {
    const job = this.jobRepo.findJobById(jobId);
    if (!job || job.type !== 'collection_import' || job.library_id !== libraryId) {
      throw new AppError(404, 'IMPORT_JOB_NOT_FOUND', 'Rapport d’import introuvable.');
    }
    return job;
  }

  private buildBatchLiveSnapshotLookup(
    libraryId: string,
    rawItems: CollectionImportComparisonItem[]
  ): {
    booksById: Map<string, BookRow>;
    libRowsByBookId: Map<string, ReturnType<LibraryRepository['listLibraryBooks']>[number]>;
    seriesById: Map<string, ReturnType<CatalogRepository['findSeriesById']> extends infer S ? Exclude<S, null> : never>;
  } {
    const booksById = new Map<string, BookRow>();
    const libRowsByBookId = new Map<string, ReturnType<LibraryRepository['listLibraryBooks']>[number]>();
    const seriesIds = new Set<string>();

    if (this.catalogRepo) {
      const bookIds = rawItems
        .filter((it) => it.status !== 'unmatched' && Boolean(it.resolvedBookId))
        .map((it) => it.resolvedBookId!);
      if (bookIds.length > 0) {
        const fetched = this.catalogRepo.mapAccessibleBooksByIds(bookIds, libraryId, true);
        for (const [id, row] of fetched.entries()) {
          booksById.set(id, row);
          if (row.series_id) seriesIds.add(row.series_id);
        }
      }
    }

    if (this.libraryRepo && booksById.size > 0) {
      const registerLibRow = (lr: ReturnType<LibraryRepository['listLibraryBooks']>[number]) => {
        libRowsByBookId.set(lr.book_id, lr);
        if (lr.overrides_json && lr.overrides_json !== '{}') {
          try {
            const ov = JSON.parse(lr.overrides_json) as { seriesId?: unknown };
            if (typeof ov?.seriesId === 'string' && ov.seriesId) {
              seriesIds.add(ov.seriesId);
            }
          } catch {
            // ignore
          }
        }
      };
      for (const lr of this.libraryRepo.listLibraryBooksWithOverrides(libraryId)) {
        registerLibRow(lr);
      }
      for (const lr of this.libraryRepo.listLibraryBooks(libraryId)) {
        registerLibRow(lr);
      }
    }

    const seriesById = this.catalogRepo
      ? this.catalogRepo.mapSeriesByIds(Array.from(seriesIds))
      : new Map<string, ReturnType<CatalogRepository['findSeriesById']> extends infer S ? Exclude<S, null> : never>();

    return { booksById, libRowsByBookId, seriesById };
  }

  private buildLiveSnapshotForItem(
    libraryId: string,
    item: CollectionImportComparisonItem,
    preloaded?: {
      booksById: Map<string, BookRow>;
      libRowsByBookId: Map<string, ReturnType<LibraryRepository['listLibraryBooks']>[number]>;
      seriesById: Map<string, ReturnType<CatalogRepository['findSeriesById']> extends infer S ? Exclude<S, null> : never>;
    }
  ): CollectionImportComparisonSnapshot | null {
    if (item.status === 'unmatched') return null;
    if (item.resolvedBookId && this.catalogRepo) {
      const bookRow = preloaded ? (preloaded.booksById.get(item.resolvedBookId) ?? null) : this.catalogRepo.findBookById(item.resolvedBookId);
      if (bookRow) {
        const libRow = preloaded
          ? (preloaded.libRowsByBookId.get(bookRow.id) ?? null)
          : (this.libraryRepo?.findLibraryBook(libraryId, bookRow.id) ?? null);
        const merged = this.ingestionService.buildMergedBookView(bookRow, libRow, {
          seriesById: preloaded?.seriesById,
          skipEditions: true
        });
        const allCreators = Array.from(
          new Set([...merged.authors, ...merged.scriptwriters, ...merged.illustrators, ...merged.colorists])
        );
        return {
          title: merged.title,
          seriesId: merged.seriesId,
          seriesName: merged.seriesName,
          volumeNumber: merged.volumeNumber,
          isIntegral: merged.isIntegral,
          includedVolumes: merged.includedVolumes,
          authors: allCreators,
          publisher: merged.publisher,
          publishYear: merged.publishYear,
          mainCategory: merged.mainCategory,
          coverUrl: merged.coverUrl
        };
      }
    }
    return item.snapshot;
  }

  private evaluateItemsWithBatchLookup(
    libraryId: string,
    rawItems: CollectionImportComparisonItem[],
    verifiedSet: Set<number>,
    totalRows: number,
    skippedCount: number
  ): { items: ImportReportItemView[]; summary: ImportReportSummary } {
    const preloaded = this.buildBatchLiveSnapshotLookup(libraryId, rawItems);
    const evaluated: ImportReportItemView[] = rawItems.map((it) => {
      const effective = this.buildLiveSnapshotForItem(libraryId, it, preloaded);
      return classifyImportReportItem(it, effective, { verified: verifiedSet.has(it.rowNumber) });
    });

    let certainCount = 0;
    let doubtCount = 0;
    let failedCount = 0;
    let verifiedCount = 0;
    let missingCoverCount = 0;
    for (const it of evaluated) {
      if (it.bucket === 'certain') certainCount++;
      else if (it.bucket === 'doubt') doubtCount++;
      else failedCount++;
      if (it.verified) verifiedCount++;
      if (it.missingCover) missingCoverCount++;
    }

    return {
      items: evaluated,
      summary: {
        totalRows,
        certainCount,
        doubtCount,
        failedCount,
        skippedCount,
        verifiedCount,
        missingCoverCount
      }
    };
  }

  private evaluateJobReportItems(
    job: BackgroundJobRow,
    libraryId: string
  ): {
    filename: string;
    defaultStatus: 'owned' | 'wish';
    parsedResult: CollectionImportResultPayload | null;
    items: ImportReportItemView[];
    summary: ImportReportSummary;
  } {
    let parsedPayload: Partial<CollectionImportJobPayload> | null = null;
    let parsedResult: CollectionImportResultPayload | null = null;
    try {
      if (job.payload_json) parsedPayload = JSON.parse(job.payload_json) as Partial<CollectionImportJobPayload>;
    } catch {
      parsedPayload = null;
    }
    try {
      if (job.result_json) parsedResult = JSON.parse(job.result_json) as CollectionImportResultPayload;
    } catch {
      parsedResult = null;
    }

    const filename = parsedResult?.filename || parsedPayload?.filename || 'import';
    const defaultStatus: 'owned' | 'wish' = parsedPayload?.defaultStatus === 'wish' ? 'wish' : 'owned';
    const skippedCount = parsedResult?.skippedCount ?? parsedPayload?.skippedNoneCount ?? 0;
    const verifiedSet = new Set<number>(
      Array.isArray(parsedResult?.verifiedRowNumbers) ? parsedResult!.verifiedRowNumbers : []
    );

    let rawItems: CollectionImportComparisonItem[] = Array.isArray(parsedResult?.items) ? parsedResult!.items : [];
    // Compatibilité avec d'éventuels anciens jobs sans `items` mais avec `unmatched`
    if (rawItems.length === 0 && Array.isArray(parsedResult?.unmatched) && parsedResult!.unmatched.length > 0) {
      rawItems = parsedResult!.unmatched.map((u) => ({
        rowNumber: u.rowNumber,
        input: {
          isbn: u.isbn,
          title: u.title,
          series: u.series,
          volumeNumber: null,
          author: u.author,
          publisher: null,
          publishYear: null,
          isIntegral: null,
          includedVolumes: [],
          testCategory: null,
          notes: null,
          inputProfile: 'other'
        },
        status: 'unmatched',
        resolutionChannel: 'unmatched',
        unmatchedReason: u.reason,
        durationMs: 0,
        resolvedBookId: null,
        resolvedIsbn13: null,
        snapshot: null
      }));
    }

    const totalRows = parsedResult?.totalRows ?? job.progress_total ?? rawItems.length;
    const { items: evaluated, summary } = this.evaluateItemsWithBatchLookup(
      libraryId,
      rawItems,
      verifiedSet,
      totalRows,
      skippedCount
    );

    return {
      filename,
      defaultStatus,
      parsedResult,
      items: evaluated,
      summary
    };
  }

  listUserImportJobs(userId: string, libraryId: string, limit = 10): ImportHistoryEntry[] {
    const safeLimit = Math.min(25, Math.max(1, limit));
    const rows = this.jobRepo.listCollectionImportJobsForUser(userId, libraryId, safeLimit);
    return rows.map((row) => {
      const { filename, summary } = this.evaluateJobReportItems(row, libraryId);
      return {
        jobId: row.id,
        filename,
        status: row.status,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        summary
      };
    });
  }

  getUserImportReport(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    bucket?: ImportReportBucket | 'all';
    search?: string;
    page?: number;
    pageSize?: number;
  }): ImportReportPayload {
    const job = this.findAuthorizedImportJob(input.userId, input.libraryId, input.jobId);
    const { filename, defaultStatus, items, summary } = this.evaluateJobReportItems(job, input.libraryId);

    const bucket: ImportReportBucket | 'all' =
      input.bucket === 'certain' || input.bucket === 'doubt' || input.bucket === 'failed' || input.bucket === 'all'
        ? input.bucket
        : 'all';

    let filtered = bucket === 'all' ? items : items.filter((it) => it.bucket === bucket);

    const needle = normalizeTextKey(input.search ?? '');
    if (needle) {
      filtered = filtered.filter((it) => {
        const hay = normalizeTextKey(
          [
            String(it.rowNumber),
            it.input.isbn,
            it.input.title,
            it.input.series,
            it.input.author,
            it.input.publisher,
            it.resolvedIsbn13,
            it.matched?.title,
            it.matched?.seriesName,
            ...(it.matched?.authors ?? [])
          ]
            .filter(Boolean)
            .join(' ')
        );
        return hay.includes(needle);
      });
    }

    const pageSize = Math.min(100, Math.max(10, input.pageSize ?? 20));
    const totalFiltered = filtered.length;
    const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
    const page = Math.min(totalPages, Math.max(1, input.page ?? 1));
    const start = (page - 1) * pageSize;

    return {
      jobId: job.id,
      filename,
      status: job.status,
      defaultStatus,
      createdAt: job.created_at,
      updatedAt: job.updated_at,
      summary,
      bucket,
      totalFiltered,
      page,
      pageSize,
      items: filtered.slice(start, start + pageSize)
    };
  }

  exportUserImportReportCsv(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    scope?: 'issues' | 'all';
  }): { filename: string; contentType: string; body: string } {
    const job = this.findAuthorizedImportJob(input.userId, input.libraryId, input.jobId);
    const { filename, items } = this.evaluateJobReportItems(job, input.libraryId);
    const scope = input.scope === 'all' ? 'all' : 'issues';
    const baseName = filename.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 60) || 'import';
    const suffix = scope === 'all' ? 'complet' : 'doutes-echecs';
    return {
      filename: `rapport-${baseName}-${suffix}.csv`,
      contentType: 'text/csv; charset=utf-8',
      body: buildImportReportCsv(items, scope)
    };
  }

  updateImportReportRow(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    rowNumber: number;
    action: 'verify' | 'unverify' | 'resolve';
    resolvedBookId?: string;
    resolvedIsbn13?: string;
  }): { summary: ImportReportSummary } {
    const job = this.findAuthorizedImportJob(input.userId, input.libraryId, input.jobId);
    let parsedResult: CollectionImportResultPayload | null = null;
    try {
      if (job.result_json) parsedResult = JSON.parse(job.result_json) as CollectionImportResultPayload;
    } catch {
      parsedResult = null;
    }
    if (!parsedResult || !Array.isArray(parsedResult.items)) {
      throw new AppError(400, 'IMPORT_REPORT_EMPTY', 'Aucun détail exploitable pour cet import.');
    }

    const item = parsedResult.items.find((it) => it.rowNumber === input.rowNumber);
    if (!item) {
      throw new AppError(404, 'IMPORT_ROW_NOT_FOUND', 'Ligne introuvable dans ce rapport d’import.');
    }

    const verifiedSet = new Set<number>(
      Array.isArray(parsedResult.verifiedRowNumbers) ? parsedResult.verifiedRowNumbers : []
    );

    if (input.action === 'verify') {
      verifiedSet.add(input.rowNumber);
    } else if (input.action === 'unverify') {
      verifiedSet.delete(input.rowNumber);
    } else if (input.action === 'resolve') {
      if (!input.resolvedBookId) {
        throw new AppError(400, 'RESOLVED_BOOK_REQUIRED', 'Identifiant du livre résolu manquant.');
      }
      const wasUnmatched = item.status === 'unmatched';
      item.status = 'matched';
      item.unmatchedReason = null;
      item.resolvedBookId = input.resolvedBookId;
      if (input.resolvedIsbn13) item.resolvedIsbn13 = input.resolvedIsbn13;
      const refreshedSnap = this.buildLiveSnapshotForItem(input.libraryId, item);
      if (refreshedSnap) item.snapshot = refreshedSnap;
      if (wasUnmatched) {
        parsedResult.importedCount = (parsedResult.importedCount ?? 0) + 1;
        parsedResult.unmatched = (parsedResult.unmatched ?? []).filter((u) => u.rowNumber !== input.rowNumber);
        parsedResult.unmatchedCount = parsedResult.unmatched.length;
      }
      verifiedSet.add(input.rowNumber);
    }

    parsedResult.verifiedRowNumbers = Array.from(verifiedSet).sort((a, b) => a - b);

    // Un seul passage batché (zéro N+1 et zéro double-parse 2 Mo) pour recalculer le résumé et le retourner
    const totalRows = parsedResult.totalRows ?? job.progress_total ?? parsedResult.items.length;
    const skippedCount = parsedResult.skippedCount ?? 0;
    const { summary } = this.evaluateItemsWithBatchLookup(
      input.libraryId,
      parsedResult.items,
      verifiedSet,
      totalRows,
      skippedCount
    );
    parsedResult.certainCount = summary.certainCount;
    parsedResult.doubtCount = summary.doubtCount;

    const updatedRow = this.jobRepo.updateJobResult(job.id, parsedResult, new Date().toISOString());
    if (updatedRow) {
      this.onJobChanged?.(updatedRow);
    }

    return { summary };
  }
}
