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
  buildImportReportCsv,
  classifyImportReportItem
} from '../../shared/bibliographic/import-report.util';
import {
  cleanSeriesName,
  getLevenshteinDistance,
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
  LibraryBookOverrides
} from '../../shared/types/domain.types';
import { AppError } from '../middleware/error.middleware';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import { mapJobRowToView, type JobHandlerContext } from '../workers/background-worker';
import type { IngestionService } from './acquisition/ingestion.service';
import type { ResolvedBookCandidate, TextBookResolverService } from './acquisition/text-book-resolver.service';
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
  verifiedRowNumbers?: number[];
  unmatched: CollectionImportUnmatchedItem[];
  items?: CollectionImportComparisonItem[];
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
  ): Promise<{ result: CollectionImportResultPayload; total: number }> {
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
      items: []
    };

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

    const IMPORT_TITLE_STOP_WORDS = new Set([
      'le', 'la', 'les', 'de', 'du', 'des', 'un', 'une', 'et', 'ou', 'au', 'aux',
      'en', 'dans', 'sur', 'par', 'pour', 'avec', 'sans', 'sous', 'vers', 'chez',
      'tome', 'volume', 'vol', 'partie', 'premiere', 'deuxieme', 'seconde'
    ]);

    const titlesCompatibleForImport = (inputTitle: string, rowSeries: string, candTitleFull: string): boolean => {
      const normIn = normalizeTextKey(inputTitle);
      const normCand = normalizeTextKey(candTitleFull);
      if (!normIn || !normCand) return false;
      if (normIn === normCand) return true;
      if (normIn.length >= 4 && normCand.length >= 4 && (normCand.includes(normIn) || normIn.includes(normCand))) {
        return true;
      }
      const ov = Math.max(tokenOverlapRatio(inputTitle, candTitleFull), tokenOverlapRatio(candTitleFull, inputTitle));
      if (ov >= 0.45) return true;

      // Tolérance aux fautes de frappe légères (ex. "daimant" <-> "diamant", "milles" <-> "mille")
      // en excluant les mots déjà portés par le nom de série (évite qu'un mauvais album Astérix passe sur le mot "Astérix")
      const seriesTokens = new Set(normalizeTextKey(rowSeries).split(' ').filter((w) => w.length >= 2));
      const allInTokens = normIn.split(' ').filter((w) => w.length >= 3 && !IMPORT_TITLE_STOP_WORDS.has(w));
      const distInTokens = allInTokens.filter(
        (w) => !seriesTokens.has(w) && ![...seriesTokens].some((st) => st.length >= 5 && getLevenshteinDistance(w, st) <= 1)
      );
      const targetTokens = distInTokens.length > 0 ? distInTokens : allInTokens;
      const candTokens = normCand.split(' ').filter((w) => w.length >= 3 && !IMPORT_TITLE_STOP_WORDS.has(w));
      if (targetTokens.length === 0 || candTokens.length === 0) return false;

      let matched = 0;
      for (const t of targetTokens) {
        const ok = candTokens.some((ct) => {
          if (ct === t) return true;
          // Distance 2 réservée aux mots longs (>= 7 car., ex. "daimant" <-> "diamant") pour ne pas confondre
          // deux mots courts différents ("tigre" <-> "terre" ou "anges" <-> "angel").
          if (t.length >= 7 && ct.length >= 7 && getLevenshteinDistance(t, ct) <= 2) return true;
          if (t.length >= 4 && ct.length >= 4 && getLevenshteinDistance(t, ct) <= 1) return true;
          return false;
        });
        if (ok) matched++;
      }
      return matched >= 1 && matched / targetTokens.length >= 0.5;
    };

    const extractAuthorComparisonParts = (raw: string | null | undefined): string[] => {
      if (!raw?.trim()) return [];
      return raw
        .split(/[,;/|&\n]+|\s+et\s+/i)
        .map((p) => p.trim())
        .filter((p) => p.length >= 2);
    };

    const isImportCandidateAcceptable = (row: ImportedBookRow, cand: ResolvedBookCandidate): boolean => {
      if (!cand.isbn13) return false;

      // 1. Rejeter toute édition non francophone (ex. ISBN espagnol 97884* ou anglais 9781* même sans champ language)
      // lors d'une résolution texte FR, sauf si la notice déclare explicitement language=fr/fre/fra.
      const candLang = (cand.language ?? '').trim().toLowerCase();
      const isFrIsbn = cand.isbn13.startsWith('9782') || cand.isbn13.startsWith('97910');
      const isExplicitFrLang = candLang === 'fr' || candLang === 'fre' || candLang === 'fra';
      if (!isFrIsbn && !isExplicitFrLang) {
        return false;
      }
      if (candLang && !isExplicitFrLang && !isFrIsbn) {
        return false;
      }

      const reqVol = normalizeSeriesNumber(row.volumeNumber);
      const candVol = normalizeSeriesNumber(cand.volumeNumber);
      const rowSeries = (row.series ?? '').trim();
      const rowTitle = (row.title ?? '').replace(/\s*\(\d{1,3}\)\s*$/g, '').trim();
      const candTitleFull = `${cand.title} ${cand.subtitle ?? ''}`.trim();
      const candFullText = `${cand.seriesName ?? ''} ${candTitleFull}`.trim();

      const hasDistTitle = Boolean(
        rowTitle &&
          !isGenericVolumeTitle(rowTitle, rowSeries) &&
          !(rowSeries && isCompatibleSeriesName(rowTitle, rowSeries))
      );

      // 2. Si le fichier donne un titre distinctif d'album : exiger une concordance réelle de titre
      // (même si candVol === null ou candVol === reqVol — élimine L53, L111, L154, L191, L194-196, L294, L297)
      // Exception propre : un titre purement générique "<Série> T<N>" (fréquent sur Google Books BD, ex. "L'Ange d'Yeu T1")
      // est accepté UNIQUEMENT si Série + N° de tome + Auteur concordent tous.
      if (hasDistTitle) {
        const titleOk = titlesCompatibleForImport(rowTitle, rowSeries, candTitleFull);
        if (!titleOk) {
          const fullOk = titlesCompatibleForImport(rowTitle, rowSeries, candFullText);
          if (!fullOk) {
            const normCandT = normalizeTextKey(cand.title);
            const candTitleVolMatch = normCandT.match(/\b(?:t|tome|vol|volume|n|numero)?\s*(\d{1,3})\s*$/);
            const candExtractedVol = candVol || (candTitleVolMatch ? normalizeSeriesNumber(candTitleVolMatch[1]) : '');
            const strippedCandTitle = normCandT
              .replace(/\b(?:t|tome|vol|volume|n|numero)?\s*\d{1,3}\s*$/g, '')
              .trim();
            const isGenericSeriesTitle =
              Boolean(rowSeries && strippedCandTitle) &&
              (isCompatibleSeriesName(rowSeries, strippedCandTitle) ||
                tokenOverlapRatio(strippedCandTitle, rowSeries) >= 0.8);
            const rowAuthors = extractAuthorComparisonParts(row.author);
            const authorMatchesGeneric =
              rowAuthors.length === 0 ||
              cand.authors.length === 0 ||
              rowAuthors.some((ra) => cand.authors.some((ca) => matchesAuthorName(ca, ra)));
            const acceptedGenericSeriesVol =
              isGenericSeriesTitle &&
              Boolean(reqVol && candExtractedVol && candExtractedVol === reqVol) &&
              authorMatchesGeneric;
            if (!acceptedGenericSeriesVol) return false;
          }
        }
        // Si le numéro de tome existe des deux côtés et diverge, le titre doit être très solide
        if (reqVol && !row.isIntegral && !cand.isIntegral && candVol && candVol !== reqVol) {
          const strongOv = Math.max(
            tokenOverlapRatio(rowTitle, candTitleFull),
            tokenOverlapRatio(candTitleFull, rowTitle)
          );
          if (strongOv < 0.5 && !titlesCompatibleForImport(rowTitle, rowSeries, candTitleFull)) {
            return false;
          }
        }
      } else if (rowSeries) {
        // 3. Titre générique ("Tome 1") ou absent : exiger série compatible + auteur concordant + numéro de tome exact
        const candSeriesLabel = (cand.seriesName || cand.title || '').trim();
        const seriesOk =
          Boolean(candSeriesLabel) &&
          (isCompatibleSeriesName(rowSeries, candSeriesLabel) ||
            tokenOverlapRatio(candSeriesLabel, rowSeries) >= 0.6);
        if (!seriesOk) return false;

        const rowAuthors = extractAuthorComparisonParts(row.author);
        if (rowAuthors.length > 0 && cand.authors.length > 0) {
          const authorOk = rowAuthors.some((ra) => cand.authors.some((ca) => matchesAuthorName(ca, ra)));
          if (!authorOk) return false;
        }

        if (reqVol && !row.isIntegral && !cand.isIntegral) {
          if (!candVol || candVol !== reqVol) return false;
        }
      }

      return true;
    };

    const persistStep = total > 500 ? 25 : total > 50 ? 10 : 1;
    const reportRowProgress = (done: number) => {
      const shouldPersistFullResult = done % persistStep === 0 || done === total;
      ctx.reportProgress(done, total, shouldPersistFullResult ? { ...result } : undefined);
    };

    for (let i = startIndex; i < total; i++) {
      if (ctx.isCancelled?.()) break;
      const row = rows[i];
      const rowStartedAt = Date.now();
      const targetStatus: 'owned' | 'wish' =
        row.ownershipStatus === 'wish' || row.ownershipStatus === 'owned'
          ? row.ownershipStatus
          : payload.defaultStatus;

      try {
        // Règle absolue : pivot ISBN-13 obligatoire (zéro création sans ISBN).
        let isbn13 = row.isbn ? isbnUtil.normalizeToIsbn13(row.isbn) : null;
        let resolvedViaSearch = false;

        if (!isbn13 && (row.title || row.series)) {
          const resolution = await this.textBookResolver.resolve({
            title: row.title ?? undefined,
            series: row.series ?? undefined,
            volumeNumber: row.volumeNumber ?? undefined,
            author: row.author ?? undefined,
            publisher: row.publisher ?? undefined,
            isIntegral: row.isIntegral ?? undefined,
            mediaHint: row.mainCategory ?? undefined,
            mode: 'fast',
            skipCoverHydration: true
          });
          // Anti-hallucination : ne jamais importer automatiquement un résultat approximatif F4
          // ni un autre tome contradictoire de la même série.
          const acceptedCandidate = resolution.approximateMatch
            ? null
            : (resolution.options.find((c) => isImportCandidateAcceptable(row, c)) ?? null);
          isbn13 = acceptedCandidate?.isbn13 ?? null;
          if (isbn13) resolvedViaSearch = true;
        }

        if (ctx.isCancelled?.()) break;

        if (!isbn13) {
          recordUnmatched(row, 'isbn_not_found', rowStartedAt);
          reportRowProgress(i + 1);
          continue;
        }

        let resolved = await this.ingestionService.resolveIsbns({
          rawIsbns: [isbn13],
          channel: 'import',
          action: targetStatus,
          userId: payload.userId,
          libraryId: payload.libraryId
        });

        if (ctx.isCancelled?.()) break;

        let item = resolved.results[0];

        // Si l'ISBN du fichier n'a rien donné mais qu'un titre/série est présent, tenter de trouver un autre ISBN-13 valide.
        if ((!item?.found || !item.book) && !resolvedViaSearch && (row.title || row.series)) {
          const resolution = await this.textBookResolver.resolve({
            title: row.title ?? undefined,
            series: row.series ?? undefined,
            volumeNumber: row.volumeNumber ?? undefined,
            author: row.author ?? undefined,
            publisher: row.publisher ?? undefined,
            isIntegral: row.isIntegral ?? undefined,
            mediaHint: row.mainCategory ?? undefined,
            mode: 'fast',
            skipCoverHydration: true
          });
          const altIsbn = resolution.approximateMatch
            ? null
            : (resolution.options.find((c) => c.isbn13 !== isbn13 && isImportCandidateAcceptable(row, c))?.isbn13 ?? null);
          if (altIsbn) {
            resolved = await this.ingestionService.resolveIsbns({
              rawIsbns: [altIsbn],
              channel: 'import',
              action: targetStatus,
              userId: payload.userId,
              libraryId: payload.libraryId
            });
            item = resolved.results[0];
            if (item?.found && item.book) {
              resolvedViaSearch = true;
            }
          }
        }

        if (!item?.found || !item.book) {
          recordUnmatched(row, 'catalog_not_found', rowStartedAt);
          reportRowProgress(i + 1);
          continue;
        }

        // Application Couche 3 Foyer (Option 1A) : rôles créateurs, genre principal, sous-genres et intégrale issus du fichier priment pour le foyer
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
          for (const n of item.book.authors) pushAuthor(n);
          if (mergedAuthors.length > 0) overridesPatch.authors = mergedAuthors;
        } else if (row.author && item.book.authors.length === 0) {
          const parsedFallbackAuthors = parseCreatorNames(row.author);
          if (parsedFallbackAuthors.length > 0) overridesPatch.authors = parsedFallbackAuthors;
        }

        const rowMainCat = row.mainCategory ?? null;
        const rowGenres = row.genres ?? [];
        if (rowMainCat) {
          overridesPatch.mainCategory = rowMainCat;
        }
        if (rowMainCat || rowGenres.length > 0) {
          const effectiveCat = rowMainCat ?? item.book.mainCategory;
          const oldMainCatKey = rowMainCat ? normalizeTextKey(item.book.mainCategory) : '';
          const mergedGenres: string[] = [];
          const seenGenreKeys = new Set<string>();
          const pushGenre = (g: string) => {
            const k = normalizeTextKey(g);
            if (!k || seenGenreKeys.has(k)) return;
            seenGenreKeys.add(k);
            mergedGenres.push(g);
          };
          pushGenre(effectiveCat);
          for (const g of item.book.genres) {
            if (oldMainCatKey && normalizeTextKey(g) === oldMainCatKey && normalizeTextKey(effectiveCat) !== oldMainCatKey) {
              continue;
            }
            pushGenre(g);
          }
          for (const g of rowGenres) pushGenre(g);
          overridesPatch.genres = mergedGenres;
        }

        // Héritage Couche 3 Foyer pour notices préliminaires BnF (ex. dépôt légal 938$n=COM sans série ni tome, tel Alix T.45)
        // ou notice sans numéro de tome (ex. Inventaire sans P1545, tel Achille Talon T.9) :
        // uniquement si l'ouvrage trouvé concorde sur le titre et l'auteur avec la ligne du fichier.
        const resolvedBook = item.book;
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
                tokenOverlapRatio(rowTitleClean, resolvedBook.title) >= 0.7);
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

        let effectiveBook = item.book;
        if (Object.keys(overridesPatch).length > 0) {
          effectiveBook = this.libraryService.updateBookOverrides(
            payload.libraryId,
            payload.userId,
            item.book.id,
            overridesPatch,
            { skipIntegralCoverage: true }
          );
        }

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
          snapshot: {
            title: effectiveBook.title,
            seriesId: effectiveBook.seriesId,
            seriesName: effectiveBook.seriesName,
            volumeNumber: effectiveBook.volumeNumber,
            isIntegral: effectiveBook.isIntegral,
            includedVolumes: effectiveBook.includedVolumes,
            authors: effectiveBook.authors,
            publisher: effectiveBook.publisher,
            mainCategory: effectiveBook.mainCategory,
            coverUrl: effectiveBook.coverUrl
          }
        });

        // Restauration optionnelle de la lecture / note / notes personnelles (strictement user_id)
        const hasReadingData =
          (row.readingStatus !== null && row.readingStatus !== 'none') ||
          (row.rating !== null && row.rating > 0) ||
          (row.notes !== null && row.notes.length > 0);

        if (hasReadingData) {
          this.readingService.saveReadingState({
            userId: payload.userId,
            bookId: effectiveBook.id,
            status: row.readingStatus ?? 'none',
            rating: row.rating ?? 0,
            notes: row.notes ?? ''
          });
        }
      } catch {
        recordUnmatched(row, 'catalog_not_found', rowStartedAt);
      }

      reportRowProgress(i + 1);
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

    if (!ctx.isCancelled?.() && this.onImportCompleted) {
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

    return { result, total };
  }

  // ==================== RAPPORT D'IMPORT UTILISATEUR (SUCCÈS CERTAINS / DOUTES / ÉCHECS) ====================

  private findAuthorizedImportJob(_userId: string, libraryId: string, jobId: string): BackgroundJobRow {
    const job = this.jobRepo.findJobById(jobId);
    if (!job || job.type !== 'collection_import' || job.library_id !== libraryId) {
      throw new AppError(404, 'IMPORT_JOB_NOT_FOUND', 'Rapport d’import introuvable.');
    }
    return job;
  }

  private buildLiveSnapshotForItem(
    libraryId: string,
    item: CollectionImportComparisonItem
  ): CollectionImportComparisonSnapshot | null {
    if (item.status === 'unmatched') return null;
    if (item.resolvedBookId && this.catalogRepo) {
      const bookRow = this.catalogRepo.findBookById(item.resolvedBookId);
      if (bookRow) {
        const libRow = this.libraryRepo?.findLibraryBook(libraryId, bookRow.id) ?? null;
        const merged = this.ingestionService.buildMergedBookView(bookRow, libRow);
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
          mainCategory: merged.mainCategory,
          coverUrl: merged.coverUrl
        };
      }
    }
    return item.snapshot;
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

    const evaluated: ImportReportItemView[] = rawItems.map((it) => {
      const effective = this.buildLiveSnapshotForItem(libraryId, it);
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

    const totalRows = parsedResult?.totalRows ?? job.progress_total ?? evaluated.length;

    return {
      filename,
      defaultStatus,
      parsedResult,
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

    // Recalcule les compteurs persistés pour le résumé SSE / historique
    let certainCount = 0;
    let doubtCount = 0;
    for (const it of parsedResult.items) {
      const eff = this.buildLiveSnapshotForItem(input.libraryId, it);
      const cl = classifyImportReportItem(it, eff, { verified: verifiedSet.has(it.rowNumber) });
      if (cl.bucket === 'certain') certainCount++;
      else if (cl.bucket === 'doubt') doubtCount++;
    }
    parsedResult.certainCount = certainCount;
    parsedResult.doubtCount = doubtCount;

    const updatedRow = this.jobRepo.updateJobResult(job.id, parsedResult, new Date().toISOString());
    if (updatedRow) {
      this.onJobChanged?.(updatedRow);
    }

    const { summary } = this.evaluateJobReportItems(updatedRow ?? job, input.libraryId);
    return { summary };
  }
}
