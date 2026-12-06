// src/server/services/photo-ai.service.ts
// Service Photo IA 100 % Serveur : quota mensuel, OCR Gemini, résolution BnF, arbitrage persisté, relance BnF serveur & validation lot.

import { hammingDistanceHex } from '../../shared/bibliographic/cover-dhash.util';
import { parseIncludedVolumeNumbers } from '../../shared/bibliographic/integral.util';
import { isbnUtil } from '../../shared/bibliographic/isbn.util';
import { stripGenericRelevanceWords } from '../../shared/bibliographic/search-query.util';
import {
  normalizeSeriesNumber,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../shared/bibliographic/text-normalize.util';
import type {
  BackgroundJobView,
  BookMainCategory,
  JobCancelMode,
  LibraryBookOverrides,
  OwnershipStatus
} from '../../shared/types/domain.types';
import type { ServerConfig } from '../config';
import type { DatabaseAdapter } from '../db/database.adapter';
import type { BibliographicConnectors } from '../connectors/types';
import type { GeminiConnector, GeminiExtractedBookHint } from '../connectors/gemini.connector';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { AiBudgetRepository } from '../repositories/ai-budget.repo';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { UserRepository } from '../repositories/user.repo';
import { BookIdentifierService } from './acquisition/book-identifier.service';
import {
  TextBookResolverService,
  type ResolvedBookCandidate,
  type ResolvedBookCoverOption,
  type TextBookQuery
} from './acquisition/text-book-resolver.service';
import { assertSafePublicUrl, type DnsLookupFn } from '../utils/ssrf-guard.util';
import { AiQuotaService } from './ai-quota.service';
import type { CoverService } from './cover.service';
import { generateId } from '../utils/server-helpers.util';
import type { IngestionService } from './acquisition/ingestion.service';
import { buildActivityItems, type HouseholdActivityService } from './household-activity.service';
import type { LibraryService } from './library.service';
import { mapJobRowToView, type JobHandlerContext } from '../workers/background-worker';
import { AppError } from '../middleware/error.middleware';

export type PhotoCoverOption = ResolvedBookCoverOption;
export type PhotoCandidateOption = ResolvedBookCandidate;

export interface PhotoItemEditedFields {
  title?: string | null;
  seriesName?: string | null;
  volumeNumber?: number | null;
  oneShot?: boolean;
  authors?: string[];
  scriptwriters?: string[];
  illustrators?: string[];
  colorists?: string[];
  publisher?: string | null;
  publishYear?: string | null;
  pageCount?: number | null;
  mainCategory?: BookMainCategory;
  genres?: string[];
}

export interface PhotoJobItem {
  id: string;
  /** Position visuelle sur l'étagère (1 = le plus à gauche) et nombre total détecté. */
  spineIndex?: number;
  totalSpines?: number;
  hint: GeminiExtractedBookHint;
  status: 'identified' | 'doubt' | 'unresolved';
  options: PhotoCandidateOption[];
  /** Couverture indicative WebP (ex. trouvée par titre/auteur si aucune option ISBN n'a été identifiée). */
  fallbackCoverUrl?: string | null;
  selectedOptionIsbn13: string | null;
  /** Couverture choisie explicitement par l'utilisateur (appliquée en Couche 3 Foyer au commit). */
  selectedCoverKey?: string | null;
  selectedCoverUrl?: string | null;
  /** Retouches rapides de fiche saisies dans Photo IA avant validation (appliquées en Couche 3 Foyer au commit). */
  editedFields?: PhotoItemEditedFields | null;
  selected: boolean;
  ignored: boolean;
  alreadyStatus: OwnershipStatus;
  isIntegral: boolean;
  /** 'create_separate' préserve le tome unitaire intact et crée une intégrale distincte dans la série ; 'convert_self' convertit l'ouvrage sélectionné lui-même. */
  integralMode?: 'create_separate' | 'convert_self';
  includedVolumes: string[];
  committedBookId: string | null;
  committedAction?: 'owned' | 'wish' | null;
  approximateMatch?: boolean;
}

export interface PhotoJobResultPayload {
  mode: 'auto' | 'shelf' | 'cover';
  previewCoverKey: string | null;
  previewUrl: string | null;
  notifyOnComplete?: boolean;
  committedAt?: string | null;
  stoppedEarly?: boolean;
  cancelMode?: JobCancelMode;
  items: PhotoJobItem[];
}

function isTiltedSpineHint(hint: GeminiExtractedBookHint | undefined): boolean {
  if (!hint) return false;
  if (hint.tilt === 'lean_left' || hint.tilt === 'lean_right') return true;
  if (typeof hint.topX === 'number' && typeof hint.bottomX === 'number') {
    return Math.abs(hint.topX - hint.bottomX) >= 35;
  }
  return false;
}

export class PhotoAiService {
  private readonly db?: DatabaseAdapter;
  private readonly gemini: GeminiConnector;
  private readonly quotaService: AiQuotaService;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly jobRepo: JobRepository;
  private readonly coverService: CoverService;
  private readonly ingestionService: IngestionService;
  private readonly libraryService: LibraryService;
  private readonly bookIdentifier: BookIdentifierService;
  private readonly textBookResolver: TextBookResolverService;
  private readonly activityService?: HouseholdActivityService;
  private readonly onJobChanged?: (job: BackgroundJobRow) => void;
  private readonly onNotifyUser?: (params: { userId: string; title: string; body: string; url?: string }) => Promise<void> | void;
  private readonly onCreateSeparateIntegral?: (input: {
    libraryId: string;
    userId: string;
    seriesId: string;
    includedVolumes: string[];
    ownershipStatus: 'owned' | 'wish';
  }) => Promise<{ book: { id: string } }>;
  private readonly onQuotaBypassAttempt?: (info: {
    userId: string;
    jobId: string;
    status: string;
    reason: string;
    clientIp: string;
  }) => void;
  private readonly dnsLookup?: DnsLookupFn;
  private readonly onSsrfBlocked?: (info: {
    userId: string;
    url: string;
    route: string;
    clientIp: string;
  }) => void;

  constructor(deps: {
    db?: DatabaseAdapter;
    config: ServerConfig;
    gemini: GeminiConnector;
    connectors: BibliographicConnectors;
    userRepo: UserRepository;
    aiBudgetRepo?: AiBudgetRepository;
    quotaService?: AiQuotaService;
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    jobRepo: JobRepository;
    coverService: CoverService;
    ingestionService: IngestionService;
    libraryService: LibraryService;
    bookIdentifier?: BookIdentifierService;
    textBookResolver?: TextBookResolverService;
    activityService?: HouseholdActivityService;
    onJobChanged?: (job: BackgroundJobRow) => void;
    onNotifyUser?: (params: { userId: string; title: string; body: string; url?: string }) => Promise<void> | void;
    onCreateSeparateIntegral?: (input: {
      libraryId: string;
      userId: string;
      seriesId: string;
      includedVolumes: string[];
      ownershipStatus: 'owned' | 'wish';
    }) => Promise<{ book: { id: string } }>;
    onQuotaBypassAttempt?: (info: {
      userId: string;
      jobId: string;
      status: string;
      reason: string;
      clientIp: string;
    }) => void;
    dnsLookup?: DnsLookupFn;
    onSsrfBlocked?: (info: {
      userId: string;
      url: string;
      route: string;
      clientIp: string;
    }) => void;
  }) {
    this.db = deps.db;
    this.gemini = deps.gemini;
    this.quotaService =
      deps.quotaService ??
      new AiQuotaService({
        config: deps.config,
        userRepo: deps.userRepo,
        aiBudgetRepo: deps.aiBudgetRepo
      });
    this.catalogRepo = deps.catalogRepo;
    this.libraryRepo = deps.libraryRepo;
    this.jobRepo = deps.jobRepo;
    this.coverService = deps.coverService;
    this.ingestionService = deps.ingestionService;
    this.libraryService = deps.libraryService;
    this.bookIdentifier = deps.bookIdentifier ?? new BookIdentifierService({ connectors: deps.connectors });
    this.textBookResolver =
      deps.textBookResolver ??
      new TextBookResolverService({
        connectors: deps.connectors,
        catalogRepo: deps.catalogRepo,
        coverService: deps.coverService,
        bookIdentifier: this.bookIdentifier
      });
    this.activityService = deps.activityService;
    this.onJobChanged = deps.onJobChanged;
    this.onNotifyUser = deps.onNotifyUser;
    this.onCreateSeparateIntegral = deps.onCreateSeparateIntegral;
    this.onQuotaBypassAttempt = deps.onQuotaBypassAttempt;
    this.dnsLookup = deps.dnsLookup;
    this.onSsrfBlocked = deps.onSsrfBlocked;
  }

  private assertOwnedJob(jobId: string, userId: string, libraryId: string): BackgroundJobRow {
    const row = this.jobRepo.findJobById(jobId);
    if (!row || row.type !== 'photo_ocr') {
      throw new AppError(404, 'PHOTO_JOB_NOT_FOUND', 'Lot Photo IA introuvable.');
    }
    if (row.library_id !== libraryId || row.user_id !== userId) {
      throw new AppError(403, 'FORBIDDEN', 'Accès refusé à ce lot Photo IA.');
    }
    return row;
  }

  private parseResult(row: BackgroundJobRow): PhotoJobResultPayload {
    if (row.result_json) {
      try {
        const parsed = JSON.parse(row.result_json) as Partial<PhotoJobResultPayload>;
        return {
          mode: parsed.mode === 'cover' ? 'cover' : parsed.mode === 'shelf' ? 'shelf' : 'auto',
          previewCoverKey: parsed.previewCoverKey ?? null,
          previewUrl: parsed.previewCoverKey
            ? `/api/jobs/photo/${encodeURIComponent(row.id)}/preview`
            : (parsed.previewUrl ?? null),
          notifyOnComplete: Boolean(parsed.notifyOnComplete),
          committedAt: parsed.committedAt ?? null,
          items: Array.isArray(parsed.items) ? parsed.items : []
        };
      } catch {
        // fallback below
      }
    }
    return { mode: 'auto', previewCoverKey: null, previewUrl: null, notifyOnComplete: false, committedAt: null, items: [] };
  }

  private lookupFoyerOwnershipByIsbn(libraryId: string, isbn13: string): OwnershipStatus {
    const book = this.catalogRepo.findBookByIsbn13(isbn13);
    if (!book) return 'none';
    const lib = this.libraryRepo.findLibraryBook(libraryId, book.id);
    if (!lib || lib.deleted_at) return 'none';
    return lib.status;
  }

  private lookupFoyerOwnershipForOption(
    libraryId: string,
    opt?: PhotoCandidateOption | null,
    fallbackIsbn?: string | null
  ): OwnershipStatus {
    if (!libraryId) return 'none';
    if (opt?.bookId) {
      const lib = this.libraryRepo.findLibraryBook(libraryId, opt.bookId);
      if (lib && !lib.deleted_at) return lib.status;
    }
    const isbns = Array.from(
      new Set([fallbackIsbn, opt?.isbn13, ...(opt?.siblingIsbns ?? [])].filter((x): x is string => Boolean(x)))
    );
    for (const isbn of isbns) {
      const status = this.lookupFoyerOwnershipByIsbn(libraryId, isbn);
      if (status !== 'none') return status;
    }
    return 'none';
  }

  private async resolveHintOptions(hint: TextBookQuery): Promise<PhotoCandidateOption[]> {
    return this.textBookResolver.searchCandidates(hint);
  }

  /**
   * Filet de sécurité post-OCR sur étagères penchées (0 appel IA supplémentaire) :
   * lorsque deux tranches voisines penchées se contaminent (ex. pied de tranche `volumeNumber`/`publisher`,
   * `series` ou `author` emprunté au voisin immédiat), relance une résolution ciblée en neutralisant le champ suspect
   * si la passe normale échoue ou renvoie un candidat hors-sujet.
   */
  private async resolveShelfHintWithNeighborGuard(
    hints: GeminiExtractedBookHint[],
    index: number
  ): Promise<{ options: PhotoCandidateOption[]; rescuedByNeighborGuard: boolean }> {
    const hint = hints[index];
    const initialOptions = await this.resolveHintOptions(hint);

    const neighbors = [hints[index - 1], hints[index + 1]].filter((n): n is GeminiExtractedBookHint => Boolean(n));
    if (neighbors.length === 0) {
      return { options: initialOptions, rescuedByNeighborGuard: false };
    }

    const nearTilt = isTiltedSpineHint(hint) || neighbors.some((n) => isTiltedSpineHint(n));
    const normTitle = normalizeTextKey(hint.title ?? '');
    const normSeries = normalizeTextKey(hint.series ?? '');
    const normPub = normalizeTextKey(hint.publisher ?? '');
    const normVol = normalizeSeriesNumber(hint.volumeNumber);
    const normAuthor = normalizeTextKey(hint.author ?? '');

    const isDifferentBookNeighbor = (n: GeminiExtractedBookHint): boolean => {
      const nTitle = normalizeTextKey(n.title ?? '');
      const nSeries = normalizeTextKey(n.series ?? '');
      if (normSeries && nSeries && normSeries === nSeries) return false;
      if (normTitle && nTitle && normTitle === nTitle) return false;
      return Boolean(nTitle || nSeries);
    };

    const sharedPubWithDiffNeighbor =
      Boolean(normPub) &&
      neighbors.some((n) => normalizeTextKey(n.publisher ?? '') === normPub && isDifferentBookNeighbor(n));
    const sharedVolWithDiffNeighbor =
      Boolean(normVol) &&
      neighbors.some((n) => normalizeSeriesNumber(n.volumeNumber) === normVol && isDifferentBookNeighbor(n));
    const sharedSeriesWithNeighbor =
      Boolean(normSeries) &&
      neighbors.some((n) => normalizeTextKey(n.series ?? '') === normSeries);
    const sharedAuthorWithDiffNeighbor =
      Boolean(normAuthor) &&
      neighbors.some((n) => normalizeTextKey(n.author ?? '') === normAuthor && isDifferentBookNeighbor(n));

    // Cas A : 0 résultat -> relances progressives ciblées sur champs potentiellement contaminés (zéro risque de régression)
    if (initialOptions.length === 0) {
      // Passe N1 : neutraliser volumeNumber et/ou publisher potentiellement empruntés au pied de tranche du voisin
      const dropVolN1 = Boolean(hint.volumeNumber) && (nearTilt || sharedVolWithDiffNeighbor);
      const dropPubN1 = Boolean(hint.publisher) && (nearTilt || sharedPubWithDiffNeighbor);
      if (dropVolN1 || dropPubN1) {
        const sanitizedN1: GeminiExtractedBookHint = {
          ...hint,
          ...(dropVolN1 ? { volumeNumber: undefined } : {}),
          ...(dropPubN1 ? { publisher: undefined } : {})
        };
        const rescuedN1 = await this.resolveHintOptions(sanitizedN1);
        if (rescuedN1.length > 0) {
          return { options: rescuedN1, rescuedByNeighborGuard: true };
        }
      }

      // Passe N2 : neutraliser `series` empruntée au voisin si le `title` de cette tranche est distinctif
      const sigTitle = stripGenericRelevanceWords(hint.title ?? '');
      if (
        hint.series &&
        (nearTilt || sharedSeriesWithNeighbor) &&
        sigTitle.length >= 4 &&
        normTitle !== normSeries
      ) {
        const sanitizedN2: GeminiExtractedBookHint = {
          ...hint,
          series: undefined,
          volumeNumber: nearTilt || sharedVolWithDiffNeighbor ? undefined : hint.volumeNumber,
          publisher: nearTilt || sharedPubWithDiffNeighbor ? undefined : hint.publisher
        };
        const rescuedN2 = await this.resolveHintOptions(sanitizedN2);
        if (rescuedN2.length > 0) {
          return { options: rescuedN2, rescuedByNeighborGuard: true };
        }
      }

      // Passe N3 : neutraliser `author` emprunté à un voisin d'un autre livre
      const sigPrimary = stripGenericRelevanceWords(hint.title || hint.series || '');
      if (hint.author && (nearTilt || sharedAuthorWithDiffNeighbor) && sigPrimary.length >= 4) {
        const sanitizedN3: GeminiExtractedBookHint = {
          ...hint,
          author: undefined,
          publisher: undefined,
          volumeNumber: nearTilt || sharedVolWithDiffNeighbor ? undefined : hint.volumeNumber
        };
        const rescuedN3 = await this.resolveHintOptions(sanitizedN3);
        if (rescuedN3.length > 0) {
          return { options: rescuedN3, rescuedByNeighborGuard: true };
        }
      }

      return { options: [], rescuedByNeighborGuard: false };
    }

    // Cas B : tranche penchée dont le top candidat ne correspond pas au titre lu alors qu'un champ (série/tome/éditeur) est partagé avec un voisin
    const sigTitle = stripGenericRelevanceWords(hint.title ?? '');
    const hasDistinctiveTitle = sigTitle.length >= 4 && normTitle !== normSeries;
    const topOpt = initialOptions[0];
    const topVol = normalizeSeriesNumber(topOpt.volumeNumber);
    const topCandText = `${topOpt.seriesName ?? ''} ${topOpt.title}`.trim();
    const targetText = hasDistinctiveTitle ? sigTitle : stripGenericRelevanceWords(hint.title || hint.series || '');
    const initialOverlap = targetText ? tokenOverlapRatio(targetText, topCandText) : 0;

    // B1 : série contaminée par un voisin penché (ex. Passe B a résolu le tome du voisin "Thorgal T.14" au lieu du titre distinctif "La Marque du diable")
    if (nearTilt && sharedSeriesWithNeighbor && hasDistinctiveTitle && initialOverlap < 0.25) {
      const sanitizedSeriesBleed: GeminiExtractedBookHint = {
        ...hint,
        series: undefined,
        volumeNumber: undefined,
        publisher: undefined,
        ...(sharedAuthorWithDiffNeighbor ? { author: undefined } : {})
      };
      const retrySeriesBleed = await this.resolveHintOptions(sanitizedSeriesBleed);
      if (retrySeriesBleed.length > 0) {
        const retryCandText = `${retrySeriesBleed[0].seriesName ?? ''} ${retrySeriesBleed[0].title}`.trim();
        const retryOverlap = tokenOverlapRatio(sigTitle, retryCandText);
        if (retryOverlap >= 0.45 && retryOverlap > initialOverlap + 0.25) {
          return { options: retrySeriesBleed, rescuedByNeighborGuard: true };
        }
      }
    }

    // B2 : tome ou éditeur contaminé par un voisin d'un autre livre sur tranche penchée
    if (nearTilt && (sharedVolWithDiffNeighbor || sharedPubWithDiffNeighbor)) {
      const volMismatch = Boolean(sharedVolWithDiffNeighbor && normVol && topVol && topVol !== normVol);
      const severeTitleMismatch = targetText.length >= 5 && initialOverlap < 0.25;
      const shouldRetryB =
        severeTitleMismatch || (hint.confidence !== 'high' && (volMismatch || initialOverlap < 0.45));

      if (shouldRetryB) {
        const sanitizedB: GeminiExtractedBookHint = {
          ...hint,
          ...(sharedVolWithDiffNeighbor ? { volumeNumber: undefined } : {}),
          ...(sharedPubWithDiffNeighbor ? { publisher: undefined } : {})
        };
        const retryB = await this.resolveHintOptions(sanitizedB);
        if (retryB.length > 0) {
          const retryCandText = `${retryB[0].seriesName ?? ''} ${retryB[0].title}`.trim();
          const retryOverlap = targetText ? tokenOverlapRatio(targetText, retryCandText) : 0;
          if (retryOverlap > initialOverlap + 0.1 || (volMismatch && retryOverlap >= initialOverlap)) {
            return { options: retryB, rescuedByNeighborGuard: true };
          }
        }
      }
    }

    return { options: initialOptions, rescuedByNeighborGuard: false };
  }

  /**
   * Crée un job Photo IA sur le serveur (vérifie et décrémente le quota mensuel).
   */
  async createPhotoJob(input: {
    userId: string;
    libraryId: string;
    isAdmin: boolean;
    mode?: 'auto' | 'shelf' | 'cover';
    imageDataUrl: string;
    mimeType: string;
    notifyOnComplete?: boolean;
  }): Promise<{
    job: BackgroundJobView;
    quota: { dayKey: string; monthKey: string; used: number; limit: number; remaining: number; monthUsed: number };
  }> {
    if (!this.gemini.isConfigured()) {
      throw new AppError(503, 'GEMINI_NOT_CONFIGURED', 'Le service Photo IA n’est pas configuré sur le serveur.');
    }

    const now = new Date().toISOString();

    // SEC-03 : réservation atomique du crédit quota JOURNALIER + plafond global AVANT l'écriture disque (anti-TOCTOU)
    const { monthKey, quota: updatedQuota } = this.quotaService.reserveCredit({
      userId: input.userId,
      isAdmin: input.isAdmin,
      nowIso: now
    });

    // SEC-04 : compresse la photo privée Photo IA hors du dossier public /data/covers/ -> /data/photo-previews/
    let previewCoverKey: string;
    try {
      const storedPreview = await this.coverService.storePrivatePhotoPreview(input.imageDataUrl);
      previewCoverKey = storedPreview.previewKey;
    } catch (err) {
      this.quotaService.refundCredit(input.userId, monthKey);
      throw err;
    }

    const row = this.jobRepo.createJob({
      id: generateId('pjob'),
      type: 'photo_ocr',
      userId: input.userId,
      libraryId: input.libraryId,
      payload: {
        mode: input.mode ?? 'auto',
        mimeType: 'image/webp',
        previewCoverKey,
        notifyOnComplete: Boolean(input.notifyOnComplete)
      },
      progressTotal: 1,
      now
    });

    this.onJobChanged?.(row);

    return {
      job: mapJobRowToView(row),
      quota: updatedQuota
    };
  }

  /**
   * Exécution serveur dans le BackgroundWorker : OCR Gemini -> Résolution BnF -> Statuts Foyer -> Mise à jour SSE.
   */
  async executePhotoOcrJob(
    ctx: JobHandlerContext
  ): Promise<{ result: PhotoJobResultPayload; total: number; done?: number }> {
    const mode: 'auto' | 'shelf' | 'cover' =
      ctx.payload.mode === 'cover' ? 'cover' : ctx.payload.mode === 'shelf' ? 'shelf' : 'auto';
    const notifyOnComplete = Boolean(ctx.payload.notifyOnComplete);
    let imageDataUrl = typeof ctx.payload.imageDataUrl === 'string' ? ctx.payload.imageDataUrl : '';
    let mimeType = typeof ctx.payload.mimeType === 'string' ? ctx.payload.mimeType : 'image/webp';
    const previewCoverKey = typeof ctx.payload.previewCoverKey === 'string' ? ctx.payload.previewCoverKey : null;
    const libraryId = ctx.job.library_id ?? '';
    const isStopped = (): boolean => Boolean(ctx.isCancelled?.() || ctx.getCancelMode?.());

    if (isStopped()) {
      return {
        result: {
          mode,
          previewCoverKey,
          previewUrl: previewCoverKey ? `/api/jobs/photo/${encodeURIComponent(ctx.job.id)}/preview` : null,
          notifyOnComplete,
          committedAt: null,
          stoppedEarly: true,
          cancelMode: ctx.getCancelMode?.() ?? 'discard',
          items: []
        },
        total: 1,
        done: 0
      };
    }

    if (!imageDataUrl && previewCoverKey) {
      const storedBin = await this.coverService.readPrivatePhotoPreview(previewCoverKey);
      if (!storedBin) {
        throw new AppError(400, 'PHOTO_IMAGE_MISSING', "L'image de cette analyse n'est plus disponible : reprenez une photo.");
      }
      mimeType = storedBin.mimeType;
      imageDataUrl = `data:${storedBin.mimeType};base64,${storedBin.buffer.toString('base64')}`;
    }

    const hints = await this.gemini.extractBooksFromImage({ imageDataUrl, mimeType, mode });
    const total = Math.max(1, hints.length);
    const items: PhotoJobItem[] = [];

    const mergeSavedArbitrations = () => {
      const latestRow = this.jobRepo.findJobById(ctx.job.id);
      if (!latestRow?.result_json) return;
      const savedItems = this.parseResult(latestRow).items;
      if (savedItems.length === 0) return;
      const savedById = new Map(savedItems.map((it) => [it.id, it]));
      for (let idx = 0; idx < items.length; idx++) {
        const persisted = savedById.get(items[idx].id);
        if (persisted) {
          // Conserve les choix déjà enregistrés par l'utilisateur pendant l'analyse en cours (édition choisie, sélection, relance BnF, intégrale)
          items[idx] = { ...items[idx], ...persisted };
        }
      }
    };

    const buildPayload = (extra?: { stoppedEarly?: boolean; cancelMode?: JobCancelMode }): PhotoJobResultPayload => {
      mergeSavedArbitrations();
      return {
        mode,
        previewCoverKey,
        previewUrl: previewCoverKey ? `/api/jobs/photo/${encodeURIComponent(ctx.job.id)}/preview` : null,
        notifyOnComplete,
        committedAt: null,
        ...(extra?.stoppedEarly ? { stoppedEarly: true } : {}),
        ...(extra?.cancelMode ? { cancelMode: extra.cancelMode } : {}),
        items: [...items]
      };
    };

    if (isStopped()) {
      const modeAfterOcr = ctx.getCancelMode?.() ?? 'discard';
      return {
        result: buildPayload({ stoppedEarly: true, cancelMode: modeAfterOcr }),
        total,
        done: 0
      };
    }

    ctx.reportProgress(0, total, buildPayload());

    const useShelfGuard = mode !== 'cover' && hints.length > 1;
    for (let i = 0; i < hints.length; i++) {
      if (isStopped()) break;
      const hint = hints[i];
      const { options, rescuedByNeighborGuard } = useShelfGuard
        ? await this.resolveShelfHintWithNeighborGuard(hints, i)
        : { options: await this.resolveHintOptions(hint), rescuedByNeighborGuard: false };
      if (ctx.isCancelled?.() || ctx.getCancelMode?.() === 'discard') break;
      const bestOpt = options[0] ?? null;
      const bestIsbn = bestOpt?.isbn13 ?? null;
      const alreadyStatus = bestIsbn && libraryId ? this.lookupFoyerOwnershipForOption(libraryId, bestOpt, bestIsbn) : 'none';

      // Vérifie la cohérence minimale titre/série pour distinguer une vraie identification d'une suggestion approximative (F4)
      const hintQuery = stripGenericRelevanceWords(`${hint.series ?? ''} ${hint.title ?? ''}`.trim());
      const bestCandText = bestOpt ? `${bestOpt.seriesName ?? ''} ${bestOpt.title}`.trim() : '';
      const bestOverlap = hintQuery && bestCandText ? tokenOverlapRatio(hintQuery, bestCandText) : 1;
      const isApproximateMatch = Boolean(bestOpt && hintQuery.length >= 4 && bestOverlap < 0.25);
      // Si le numéro de tome lu par l'OCR contredit celui du meilleur candidat retenu, placer en "à vérifier" pour contrôle visuel
      const hintVolNorm = normalizeSeriesNumber(hint.volumeNumber);
      const bestVolNorm = normalizeSeriesNumber(bestOpt?.volumeNumber);
      const hasVolumeConflict = Boolean(hintVolNorm && bestVolNorm && hintVolNorm !== bestVolNorm);

      let status: PhotoJobItem['status'] = 'unresolved';
      if (
        options.length === 1 &&
        hint.confidence === 'high' &&
        !rescuedByNeighborGuard &&
        !isApproximateMatch &&
        !hasVolumeConflict
      ) {
        status = 'identified';
      } else if (options.length >= 1) {
        status =
          hint.confidence === 'high' && !rescuedByNeighborGuard && !isApproximateMatch && !hasVolumeConflict
            ? 'identified'
            : 'doubt';
      }

      // Pour les éléments non identifiés (0 option ISBN), tenter une couverture indicative par titre + auteur
      let fallbackCoverUrl: string | null = null;
      if (options.length === 0 && hint.title) {
        const storedHintCover = await this.coverService.resolveBestCoverFromCascade({
          title: [hint.series, hint.title].filter(Boolean).join(' '),
          author: hint.author
        });
        if (storedHintCover) {
          fallbackCoverUrl = storedHintCover.coverUrl;
        }
      }

      items.push({
        id: generateId('pit'),
        spineIndex: hint.spineIndex ?? i + 1,
        totalSpines: hints.length,
        hint,
        status,
        options,
        fallbackCoverUrl,
        selectedOptionIsbn13: bestIsbn,
        selectedCoverKey: null,
        selectedCoverUrl: null,
        selected: status === 'identified' && alreadyStatus === 'none',
        ignored: false,
        alreadyStatus,
        isIntegral: Boolean(bestOpt?.isIntegral),
        includedVolumes: bestOpt?.isIntegral ? [...(bestOpt.includedVolumes ?? [])] : [],
        committedBookId: null,
        committedAction: null,
        approximateMatch: isApproximateMatch
      });

      ctx.reportProgress(i + 1, total, buildPayload());
    }

    const finalCancelMode = ctx.getCancelMode?.() ?? null;
    if (finalCancelMode === 'discard' || ctx.isCancelled?.()) {
      return {
        result: buildPayload({ stoppedEarly: true, cancelMode: 'discard' }),
        total,
        done: items.length
      };
    }

    if (finalCancelMode === 'keep_processed') {
      return {
        result: buildPayload({ stoppedEarly: true, cancelMode: 'keep_processed' }),
        total,
        done: items.length
      };
    }

    const finalResult = buildPayload();

    if (notifyOnComplete && ctx.job.user_id && this.onNotifyUser) {
      const remainingActive = this.jobRepo.countActivePhotoJobsForUser(ctx.job.user_id);
      // Envoie la notification Push dès que ce lot est terminé (ou qu'il était le dernier actif du lot multi-photos)
      if (remainingActive <= 1) {
        const detectedCount = items.length;
        void Promise.resolve(
          this.onNotifyUser({
            userId: ctx.job.user_id,
            title: 'Analyse Photo IA terminée',
            body:
              detectedCount > 0
                ? `${detectedCount} œuvre(s) détectée(s) — touchez pour vérifier et ajouter.`
                : 'Votre analyse photo est terminée.',
            url: '/scan?tab=photo'
          })
        ).catch(() => undefined);
      }
    }

    return { result: finalResult, total };
  }

  /**
   * Charge à la demande (au clic dans la modale Photo IA) les couvertures multi-éditions visuellement dédupliquées (`dHash`).
   * - Si l'œuvre est déjà dans le Catalogue Central : couvertures locales en 0 ms (+ externes dédupliquées si refresh ou < 2).
   * - Si œuvre nouvelle : consensus multi-éditions `dHash` (max 4 éditions, ~1 s) puis mise en cache sur l'item.
   */
  async listItemCoverOptions(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    itemId: string;
    isbn13?: string;
    refreshExternal?: boolean;
  }): Promise<{ covers: PhotoCoverOption[]; job: BackgroundJobView }> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const result = this.parseResult(row);
    const item = result.items.find((it) => it.id === input.itemId);
    if (!item) {
      throw new AppError(404, 'PHOTO_ITEM_NOT_FOUND', 'Élément Photo IA introuvable.');
    }

    const targetIsbn = input.isbn13 || item.selectedOptionIsbn13;
    const option =
      item.options.find(
        (o) => o.isbn13 === targetIsbn || (targetIsbn ? (o.siblingIsbns ?? []).includes(targetIsbn) : false)
      ) ?? item.options[0];

    if (!option) {
      return { covers: [], job: mapJobRowToView(row) };
    }

    const mergedCovers: PhotoCoverOption[] = [];
    const seenUrls = new Set<string>();
    const seenKeys = new Set<string>();
    const pushCover = (cov: PhotoCoverOption) => {
      if (!cov.coverUrl || seenUrls.has(cov.coverUrl)) return;
      if (cov.coverKey && seenKeys.has(cov.coverKey)) return;
      seenUrls.add(cov.coverUrl);
      if (cov.coverKey) seenKeys.add(cov.coverKey);
      mergedCovers.push(cov);
    };

    for (const existingCov of option.coverOptions ?? []) {
      pushCover(existingCov);
    }
    if (option.coverUrl && option.coverUrl.startsWith('/api/covers/')) {
      pushCover({
        coverKey: option.coverUrl.slice('/api/covers/'.length),
        coverUrl: option.coverUrl,
        label: option.publisher || `Édition ${option.isbn13}`,
        isbn13: option.isbn13
      });
    }

    // Cas 1 : l'œuvre existe déjà dans le Catalogue Central -> utiliser listBookCoverCandidates (local 0 ms + dHash externe)
    const existingBook =
      (option.bookId ? this.catalogRepo.findBookById(option.bookId) : null) ??
      this.catalogRepo.findBookByIsbn13(option.isbn13);

    if (existingBook) {
      option.bookId = existingBook.id;
      const includeExternal = Boolean(input.refreshExternal || mergedCovers.length < 2);
      const candidates = await this.libraryService.listBookCoverCandidates(
        input.libraryId,
        existingBook.id,
        includeExternal
      );
      for (const cand of candidates) {
        pushCover({
          coverKey: cand.kind === 'local' ? (cand.coverKey ?? null) : null,
          coverUrl: cand.url,
          label: cand.label,
          isbn13: option.isbn13
        });
      }
    } else if (input.refreshExternal || mergedCovers.length < 2) {
      // Cas 2 : nouvelle œuvre externe -> consensus multi-éditions dHash (jusqu'à 4 ISBNs)
      const isbnPool = new Set<string>([option.isbn13, ...(option.siblingIsbns ?? [])]);
      if (isbnPool.size < 2 && option.seriesName && option.volumeNumber) {
        const parsedVol = parseInt(normalizeSeriesNumber(option.volumeNumber), 10);
        if (Number.isFinite(parsedVol) && parsedVol > 0) {
          const extraIsbns = await this.bookIdentifier
            .findRankedIsbnsForSeriesVolume(
              {
                seriesName: option.seriesName,
                title: option.title,
                volumeNumber: parsedVol,
                authors: option.authors,
                mediaFamily: 'neutral',
                isIntegral: Boolean(option.isIntegral)
              },
              4
            )
            .catch(() => []);
          for (const extra of extraIsbns) isbnPool.add(extra);
        }
      }

      const allIsbns = Array.from(isbnPool).slice(0, 4);
      option.siblingIsbns = Array.from(new Set([...(option.siblingIsbns ?? []), ...allIsbns]));
      option.editionCount = Math.max(option.editionCount ?? 1, option.siblingIsbns.length);

      const externalUrls = [option.coverUrl, ...(option.coverOptions ?? []).map((c) => c.coverUrl)].filter(
        (u): u is string => Boolean(u && (u.startsWith('http://') || u.startsWith('https://')))
      );

      const consensus = await this.coverService.electBestCoverFromMultiEditions({
        isbn13s: allIsbns,
        candidateUrls: externalUrls,
        maxEditions: 4,
        maxDistinctStored: 4
      });

      // Dédupliquer visuellement contre les couvertures déjà présentes
      const existingHashes: string[] = [];
      for (const cov of mergedCovers) {
        if (!cov.coverKey) continue;
        const bin = await this.coverService.readCoverBinary(cov.coverKey);
        if (!bin) continue;
        const meta = await this.coverService.computeBufferVisualMeta(bin.buffer);
        if (meta) existingHashes.push(meta.hash);
      }

      for (const entry of consensus.distinctCovers) {
        if (seenKeys.has(entry.cover.coverKey)) continue;
        const bin = await this.coverService.readCoverBinary(entry.cover.coverKey);
        if (bin && existingHashes.length > 0) {
          const meta = await this.coverService.computeBufferVisualMeta(bin.buffer);
          if (meta) {
            if (existingHashes.some((h) => hammingDistanceHex(h, meta.hash) <= 8)) {
              continue;
            }
            existingHashes.push(meta.hash);
          }
        }
        pushCover({
          coverKey: entry.cover.coverKey,
          coverUrl: entry.cover.coverUrl,
          label: entry.sourceIsbn ? `Édition ${entry.sourceIsbn}` : 'Édition alternative',
          isbn13: entry.sourceIsbn ?? option.isbn13
        });
      }
    }

    option.coverOptions = mergedCovers.slice(0, 8);
    if (!option.coverUrl && option.coverOptions[0]) {
      option.coverUrl = option.coverOptions[0].coverUrl;
    }

    const now = new Date().toISOString();
    this.jobRepo.updateJobProgress(row.id, row.progress_done, row.progress_total, now, result);
    const updated = this.jobRepo.findJobById(row.id)!;
    this.onJobChanged?.(updated);

    return {
      covers: option.coverOptions,
      job: mapJobRowToView(updated)
    };
  }

  /**
   * Persiste sur le serveur l'arbitrage d'un item (sélection, œuvre/édition choisie, couverture Couche 3, intégrale, ignoré,
   * option choisie via recherche manuelle ou livre créé manuellement depuis la modale Photo IA).
   */
  async updateItemArbitration(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    itemId: string;
    clientIp?: string;
    patch: {
      selected?: boolean;
      ignored?: boolean;
      selectedOptionIsbn13?: string | null;
      selectedCoverKey?: string | null;
      selectedCoverUrl?: string | null;
      isIntegral?: boolean;
      integralMode?: 'create_separate' | 'convert_self';
      includedVolumes?: string[];
      chosenOption?: {
        isbn13: string;
        title: string;
        seriesName?: string | null;
        volumeNumber?: string | null;
        authors?: string[];
        publisher?: string | null;
        publishYear?: string | null;
        coverUrl?: string | null;
        source?: string;
        bookId?: string | null;
        isIntegral?: boolean;
        includedVolumes?: string[];
        siblingIsbns?: string[];
        editionCount?: number;
      };
      createdBook?: {
        bookId: string;
        title: string;
        ownershipStatus: 'owned' | 'wish';
        coverUrl?: string | null;
        primaryIsbn13?: string | null;
        seriesName?: string | null;
        volumeNumber?: number | null;
        authors?: string[];
      };
      editedFields?: PhotoItemEditedFields | null;
    };
  }): Promise<BackgroundJobView> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const result = this.parseResult(row);
    const item = result.items.find((it) => it.id === input.itemId);
    if (!item) {
      throw new AppError(404, 'PHOTO_ITEM_NOT_FOUND', 'Élément Photo IA introuvable.');
    }

    // 1. Remplacement direct par un résultat choisi dans BookLookupModal (mode `pick`)
    if (input.patch.chosenOption) {
      const rawOpt = input.patch.chosenOption;
      const cleanIsbn = isbnUtil.normalizeToIsbn13(rawOpt.isbn13) ?? rawOpt.isbn13.trim();
      let safeCoverUrl: string | null = rawOpt.coverUrl ?? null;
      if (safeCoverUrl && !safeCoverUrl.startsWith('/api/covers/')) {
        try {
          await assertSafePublicUrl(safeCoverUrl, {
            allowHttp: true,
            dnsLookup: this.dnsLookup
          });
        } catch (err) {
          if (err instanceof AppError && err.code === 'SSRF_BLOCKED_URL') {
            this.onSsrfBlocked?.({
              userId: input.userId,
              url: safeCoverUrl,
              route: `/api/jobs/photo/${input.jobId}/items/${input.itemId}`,
              clientIp: input.clientIp ?? 'local'
            });
          }
          safeCoverUrl = null;
        }
      }

      const candidate: PhotoCandidateOption = {
        isbn13: cleanIsbn,
        title: rawOpt.title,
        seriesName: rawOpt.seriesName ?? null,
        volumeNumber: rawOpt.volumeNumber ?? null,
        authors: rawOpt.authors ?? [],
        publisher: rawOpt.publisher ?? null,
        publishYear: rawOpt.publishYear ?? null,
        coverUrl: safeCoverUrl,
        source: rawOpt.source ?? 'lookup',
        bookId: rawOpt.bookId ?? null,
        isIntegral: Boolean(rawOpt.isIntegral),
        includedVolumes: rawOpt.includedVolumes ? parseIncludedVolumeNumbers(rawOpt.includedVolumes) : [],
        siblingIsbns: rawOpt.siblingIsbns ?? [cleanIsbn],
        editionCount: rawOpt.editionCount ?? Math.max(1, (rawOpt.siblingIsbns ?? [cleanIsbn]).length)
      };

      item.options = [
        candidate,
        ...item.options.filter((o) => o.isbn13 !== cleanIsbn && !(o.siblingIsbns ?? []).includes(cleanIsbn))
      ];
      item.selectedOptionIsbn13 = cleanIsbn;
      item.selectedCoverKey = null;
      item.selectedCoverUrl = null;
      item.status = 'identified';
      item.ignored = false;
      item.approximateMatch = false;
      item.alreadyStatus = this.lookupFoyerOwnershipForOption(input.libraryId, candidate, cleanIsbn);
      item.selected = item.alreadyStatus === 'none';
      item.isIntegral = Boolean(candidate.isIntegral);
      item.integralMode = candidate.isIntegral ? 'convert_self' : undefined;
      item.includedVolumes = candidate.isIntegral ? [...(candidate.includedVolumes ?? [])] : [];
    }

    // 2. Rattachement d'un livre créé manuellement en modale par-dessus la session Photo IA (Option A)
    if (input.patch.createdBook) {
      const created = input.patch.createdBook;
      const catalogBook = this.catalogRepo.findBookById(created.bookId);
      const householdRow = this.libraryRepo.findLibraryBook(input.libraryId, created.bookId);
      if (!catalogBook || !householdRow || householdRow.deleted_at) {
        throw new AppError(404, 'BOOK_NOT_FOUND', 'Livre créé introuvable dans votre foyer.');
      }

      item.committedBookId = created.bookId;
      item.committedAction = created.ownershipStatus;
      item.alreadyStatus = created.ownershipStatus;
      item.selected = false;
      item.ignored = false;
      item.status = 'identified';
      item.approximateMatch = false;

      if (created.coverUrl && created.coverUrl.startsWith('/api/covers/')) {
        item.selectedCoverUrl = created.coverUrl;
        item.selectedCoverKey = created.coverUrl.slice('/api/covers/'.length);
      }

      const cleanCreatedIsbn = created.primaryIsbn13
        ? isbnUtil.normalizeToIsbn13(created.primaryIsbn13) ?? created.primaryIsbn13
        : null;
      if (cleanCreatedIsbn) {
        const createdOption: PhotoCandidateOption = {
          isbn13: cleanCreatedIsbn,
          title: created.title,
          seriesName: created.seriesName ?? null,
          volumeNumber: created.volumeNumber != null ? String(created.volumeNumber) : null,
          authors: created.authors ?? [],
          publisher: catalogBook.publisher ?? null,
          publishYear: catalogBook.publish_year ?? null,
          coverUrl: item.selectedCoverUrl ?? (catalogBook.cover_key ? `/api/covers/${catalogBook.cover_key}` : null),
          source: 'manual',
          bookId: created.bookId
        };
        item.options = [createdOption, ...item.options.filter((o) => o.isbn13 !== cleanCreatedIsbn)];
        item.selectedOptionIsbn13 = cleanCreatedIsbn;
      } else {
        item.selectedOptionIsbn13 = null;
        item.hint = {
          ...item.hint,
          title: created.title,
          series: created.seriesName ?? item.hint.series,
          volumeNumber: created.volumeNumber != null ? String(created.volumeNumber) : item.hint.volumeNumber,
          author: created.authors?.length ? created.authors.join(', ') : item.hint.author
        };
      }
    }

    if (input.patch.selected !== undefined) item.selected = input.patch.selected;
    if (input.patch.ignored !== undefined) {
      item.ignored = input.patch.ignored;
      if (item.ignored) item.selected = false;
    }
    if (input.patch.selectedOptionIsbn13 !== undefined) {
      const prevIsbn = item.selectedOptionIsbn13;
      item.selectedOptionIsbn13 = input.patch.selectedOptionIsbn13;
      if (item.selectedOptionIsbn13) {
        // Choix manuel explicite de l'utilisateur -> confirmé en 'identified'
        if (!item.ignored) {
          item.status = 'identified';
        }
        const matchedOpt = item.options.find(
          (o) =>
            o.isbn13 === item.selectedOptionIsbn13 ||
            (o.siblingIsbns ?? []).includes(item.selectedOptionIsbn13!)
        );
        item.alreadyStatus = this.lookupFoyerOwnershipForOption(
          input.libraryId,
          matchedOpt,
          item.selectedOptionIsbn13
        );
        // Si l'appelant sélectionne un ISBN frère précis qui a sa propre couverture dans coverOptions, la pré-sélectionner
        const matchingEditionCov = matchedOpt?.coverOptions?.find((c) => c.isbn13 === item.selectedOptionIsbn13);
        if (
          matchingEditionCov &&
          input.patch.selectedCoverKey === undefined &&
          input.patch.selectedCoverUrl === undefined
        ) {
          item.selectedCoverKey = matchingEditionCov.coverKey;
          item.selectedCoverUrl = matchingEditionCov.coverUrl;
        } else if (
          prevIsbn !== item.selectedOptionIsbn13 &&
          input.patch.selectedCoverKey === undefined &&
          input.patch.selectedCoverUrl === undefined
        ) {
          item.selectedCoverKey = null;
          item.selectedCoverUrl = null;
        }
        if (matchedOpt?.isIntegral && input.patch.isIntegral === undefined) {
          item.isIntegral = true;
          item.integralMode = 'convert_self';
          item.includedVolumes = [...(matchedOpt.includedVolumes ?? [])];
        }
      }
    }
    if (input.patch.selectedCoverKey !== undefined) {
      item.selectedCoverKey = input.patch.selectedCoverKey;
      if (input.patch.selectedCoverKey && input.patch.selectedCoverUrl === undefined) {
        item.selectedCoverUrl = `/api/covers/${input.patch.selectedCoverKey}`;
      }
    }
    if (input.patch.selectedCoverUrl !== undefined) {
      const candidateUrl = input.patch.selectedCoverUrl;
      if (candidateUrl && !candidateUrl.startsWith('/api/covers/')) {
        // BB-06 : toute URL externe fournie sur un item Photo IA passe immédiatement la garde SSRF + alerte admin
        try {
          await assertSafePublicUrl(candidateUrl, {
            allowHttp: true,
            dnsLookup: this.dnsLookup
          });
        } catch (err) {
          if (err instanceof AppError && err.code === 'SSRF_BLOCKED_URL') {
            this.onSsrfBlocked?.({
              userId: input.userId,
              url: candidateUrl,
              route: `/api/jobs/photo/${input.jobId}/items/${input.itemId}`,
              clientIp: input.clientIp ?? 'local'
            });
          }
          throw err;
        }
      }
      item.selectedCoverUrl = candidateUrl;
      if (
        candidateUrl &&
        candidateUrl.startsWith('/api/covers/') &&
        input.patch.selectedCoverKey === undefined
      ) {
        item.selectedCoverKey = candidateUrl.slice('/api/covers/'.length);
      } else if (!candidateUrl && input.patch.selectedCoverKey === undefined) {
        item.selectedCoverKey = null;
      }
    }
    if (input.patch.isIntegral !== undefined) {
      item.isIntegral = input.patch.isIntegral;
      if (!item.isIntegral) {
        item.includedVolumes = [];
        item.integralMode = undefined;
      } else if (!item.integralMode && input.patch.integralMode === undefined) {
        const chosenOpt = item.options.find(
          (o) => o.isbn13 === item.selectedOptionIsbn13 || (o.siblingIsbns ?? []).includes(item.selectedOptionIsbn13 ?? '')
        );
        // Par défaut, si l'œuvre reconnue est un tome unitaire, préserver le tome 1 intact et créer une intégrale séparée !
        item.integralMode = chosenOpt?.isIntegral ? 'convert_self' : 'create_separate';
      }
    }
    if (input.patch.integralMode !== undefined) {
      item.integralMode = input.patch.integralMode;
    }
    if (input.patch.includedVolumes !== undefined) {
      item.includedVolumes = parseIncludedVolumeNumbers(input.patch.includedVolumes);
    }
    if (input.patch.editedFields !== undefined) {
      if (input.patch.editedFields === null) {
        item.editedFields = null;
      } else {
        const cleaned: PhotoItemEditedFields = {};
        if (input.patch.editedFields.title !== undefined && input.patch.editedFields.title !== null && input.patch.editedFields.title.trim()) {
          cleaned.title = input.patch.editedFields.title.trim();
        }
        if (input.patch.editedFields.seriesName !== undefined) {
          cleaned.seriesName = input.patch.editedFields.seriesName?.trim() || null;
        }
        if (input.patch.editedFields.volumeNumber !== undefined) {
          cleaned.volumeNumber = input.patch.editedFields.volumeNumber;
        }
        if (input.patch.editedFields.oneShot !== undefined) {
          cleaned.oneShot = Boolean(input.patch.editedFields.oneShot);
          if (cleaned.oneShot) {
            cleaned.seriesName = null;
            cleaned.volumeNumber = null;
          }
        }
        if (input.patch.editedFields.authors !== undefined) {
          const cleanAuthors = input.patch.editedFields.authors.map((a) => a.trim()).filter(Boolean);
          if (cleanAuthors.length > 0) cleaned.authors = cleanAuthors;
        }
        if (input.patch.editedFields.scriptwriters !== undefined) {
          cleaned.scriptwriters = input.patch.editedFields.scriptwriters.map((a) => a.trim()).filter(Boolean);
        }
        if (input.patch.editedFields.illustrators !== undefined) {
          cleaned.illustrators = input.patch.editedFields.illustrators.map((a) => a.trim()).filter(Boolean);
        }
        if (input.patch.editedFields.colorists !== undefined) {
          cleaned.colorists = input.patch.editedFields.colorists.map((a) => a.trim()).filter(Boolean);
        }
        if (input.patch.editedFields.publisher !== undefined) {
          cleaned.publisher = input.patch.editedFields.publisher?.trim() || null;
        }
        if (input.patch.editedFields.publishYear !== undefined) {
          cleaned.publishYear = input.patch.editedFields.publishYear?.trim() || null;
        }
        if (input.patch.editedFields.pageCount !== undefined) {
          cleaned.pageCount = input.patch.editedFields.pageCount;
        }
        if (input.patch.editedFields.mainCategory !== undefined) {
          cleaned.mainCategory = input.patch.editedFields.mainCategory;
        }
        if (input.patch.editedFields.genres !== undefined) {
          cleaned.genres = Array.from(
            new Set(input.patch.editedFields.genres.map((g) => g.trim()).filter(Boolean))
          );
        }
        item.editedFields = Object.keys(cleaned).length > 0 ? cleaned : null;
      }
    }

    const now = new Date().toISOString();
    this.jobRepo.updateJobProgress(row.id, row.progress_done, row.progress_total, now, result);
    const updated = this.jobRepo.findJobById(row.id)!;
    this.onJobChanged?.(updated);
    return mapJobRowToView(updated);
  }

  /**
   * Relance BnF ciblée 100 % côté serveur à partir des 6 champs manuels de la sous-modale Photo IA.
   */
  async retryItemBnf(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    itemId: string;
    hints: {
      title?: string;
      series?: string;
      volumeNumber?: string;
      author?: string;
      publisher?: string;
      isbn?: string;
    };
  }): Promise<{ job: BackgroundJobView; item: PhotoJobItem }> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const result = this.parseResult(row);
    const item = result.items.find((it) => it.id === input.itemId);
    if (!item) {
      throw new AppError(404, 'PHOTO_ITEM_NOT_FOUND', 'Élément Photo IA introuvable.');
    }

    const options = await this.resolveHintOptions(input.hints);
    const bestOpt = options[0] ?? null;
    item.options = options;
    item.selectedOptionIsbn13 = bestOpt?.isbn13 ?? null;
    item.selectedCoverKey = null;
    item.selectedCoverUrl = null;
    // Recherche manuelle par l'utilisateur -> reste / passe directement en 'identified' (jamais rétrogradé en 'doubt')
    item.status = options.length > 0 ? 'identified' : 'unresolved';
    item.ignored = false;
    item.alreadyStatus = item.selectedOptionIsbn13
      ? this.lookupFoyerOwnershipForOption(input.libraryId, bestOpt, item.selectedOptionIsbn13)
      : 'none';
    item.selected = options.length > 0 && item.alreadyStatus === 'none';
    item.isIntegral = Boolean(bestOpt?.isIntegral);
    item.integralMode = bestOpt?.isIntegral ? 'convert_self' : undefined;
    item.includedVolumes = bestOpt?.isIntegral ? [...(bestOpt.includedVolumes ?? [])] : [];

    const now = new Date().toISOString();
    this.jobRepo.updateJobProgress(row.id, row.progress_done, row.progress_total, now, result);
    const updated = this.jobRepo.findJobById(row.id)!;
    this.onJobChanged?.(updated);
    return { job: mapJobRowToView(updated), item };
  }

  async retryFailedItems(input: { userId: string; libraryId: string; jobId: string }): Promise<BackgroundJobView> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const result = this.parseResult(row);

    const allHints = result.items.map((it) => it.hint);
    for (let idx = 0; idx < result.items.length; idx++) {
      const item = result.items[idx];
      if (item.status !== 'unresolved' || item.ignored) continue;
      const { options, rescuedByNeighborGuard } =
        result.mode === 'shelf'
          ? await this.resolveShelfHintWithNeighborGuard(allHints, idx)
          : { options: await this.resolveHintOptions(item.hint), rescuedByNeighborGuard: false };
      if (options.length > 0) {
        item.options = options;
        item.selectedOptionIsbn13 = options[0].isbn13;
        item.selectedCoverKey = null;
        item.selectedCoverUrl = null;
        item.status = options.length === 1 && !rescuedByNeighborGuard ? 'identified' : 'doubt';
        item.alreadyStatus = this.lookupFoyerOwnershipForOption(input.libraryId, options[0], options[0].isbn13);
        item.selected = item.alreadyStatus === 'none' && !rescuedByNeighborGuard;
        item.isIntegral = Boolean(options[0].isIntegral);
        item.includedVolumes = options[0].isIntegral ? [...(options[0].includedVolumes ?? [])] : [];
      }
    }

    const now = new Date().toISOString();
    this.jobRepo.updateJobProgress(row.id, row.progress_done, row.progress_total, now, result);
    const updated = this.jobRepo.findJobById(row.id)!;
    this.onJobChanged?.(updated);
    return mapJobRowToView(updated);
  }

  /**
   * Recherche publique réutilisable (utilisée par Photo IA et par "Ce n'est pas le bon livre" sur une fiche).
   */
  async searchBookCandidates(hints: {
    title?: string;
    series?: string;
    volumeNumber?: string;
    author?: string;
    publisher?: string;
    isbn?: string;
    isIntegral?: boolean;
  }): Promise<PhotoCandidateOption[]> {
    return this.resolveHintOptions(hints);
  }

  /**
   * Valide les items cochés du lot Photo IA vers la Collection (`owned`) ou la Wishlist (`wish`).
   * Exécution parallélisée par lots de 4 (rapide), ou en tâche de fond `photo_commit` pour les gros lots (> 3 livres ou async=true).
   */
  async commitJobItems(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    targetStatus: 'owned' | 'wish';
    itemIds?: string[];
    async?: boolean;
    archiveAfterCommit?: boolean;
  }): Promise<{
    committedCount: number;
    queued: boolean;
    targetCount: number;
    commitJob?: BackgroundJobView;
    job: BackgroundJobView;
  }> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const result = this.parseResult(row);
    const shouldArchive = input.archiveAfterCommit !== false;

    const targets = result.items.filter((it) => {
      if (it.ignored || !it.selectedOptionIsbn13) return false;
      if (input.itemIds && input.itemIds.length > 0) return input.itemIds.includes(it.id);
      return it.selected;
    });

    // Pour les lots > 3 livres (ou demande explicite async), confier au BackgroundWorker existant -> réponse immédiate (< 50 ms, zéro timeout)
    if (targets.length > 0 && (input.async || targets.length > 3)) {
      const now = new Date().toISOString();
      let updatedPhotoRow = row;
      if (shouldArchive) {
        result.committedAt = now;
        this.jobRepo.updateJobProgress(row.id, row.progress_done, row.progress_total, now, result);
        updatedPhotoRow = this.jobRepo.archiveJob(row.id, now) ?? row;
        this.onJobChanged?.(updatedPhotoRow);
      }
      const commitRow = this.jobRepo.createJob({
        id: generateId('pcom'),
        type: 'photo_commit',
        userId: input.userId,
        libraryId: input.libraryId,
        payload: {
          photoJobId: row.id,
          targetStatus: input.targetStatus,
          itemIds: targets.map((t) => t.id),
          archiveAfterCommit: shouldArchive
        },
        progressTotal: targets.length,
        now
      });
      this.onJobChanged?.(commitRow);
      return {
        committedCount: 0,
        queued: true,
        targetCount: targets.length,
        commitJob: mapJobRowToView(commitRow),
        job: mapJobRowToView(updatedPhotoRow)
      };
    }

    const { committedCount, updatedJob } = await this.commitTargetsWithConcurrency({
      row,
      result,
      targets,
      userId: input.userId,
      libraryId: input.libraryId,
      targetStatus: input.targetStatus,
      archiveAfterCommit: shouldArchive
    });

    return {
      committedCount,
      queued: false,
      targetCount: targets.length,
      job: updatedJob
    };
  }

  /**
   * Restaure la session Photo IA parente si un job `photo_commit` en attente ou en cours est annulé en mode `discard`.
   */
  restorePhotoJobAfterDiscardedCommit(commitJobRow: BackgroundJobRow): void {
    try {
      const payload = JSON.parse(commitJobRow.payload_json || '{}') as { photoJobId?: unknown };
      const photoJobId = typeof payload.photoJobId === 'string' ? payload.photoJobId : '';
      if (!photoJobId) return;
      const photoRow = this.jobRepo.findJobById(photoJobId);
      if (!photoRow || photoRow.type !== 'photo_ocr') return;
      const now = new Date().toISOString();
      const parsed = this.parseResult(photoRow);
      parsed.committedAt = null;
      this.jobRepo.updateJobProgress(photoRow.id, photoRow.progress_done, photoRow.progress_total, now, parsed);
      const restored = this.jobRepo.unarchiveJob(photoRow.id, now) ?? this.jobRepo.findJobById(photoRow.id);
      if (restored) {
        this.onJobChanged?.(restored);
      }
    } catch {
      // best-effort
    }
  }

  /**
   * Handler BackgroundWorker pour `photo_commit` (staging + publication atomique unique + annulation `discard` / `keep_processed`).
   */
  async executePhotoCommitJob(ctx: JobHandlerContext): Promise<{
    result: { photoJobId: string; committedCount: number; stoppedEarly?: boolean; cancelMode?: JobCancelMode };
    total: number;
    done?: number;
  }> {
    const photoJobId = typeof ctx.payload.photoJobId === 'string' ? ctx.payload.photoJobId : '';
    const targetStatus: 'owned' | 'wish' = ctx.payload.targetStatus === 'wish' ? 'wish' : 'owned';
    const archiveAfterCommit = ctx.payload.archiveAfterCommit !== false;
    const itemIds = Array.isArray(ctx.payload.itemIds)
      ? ctx.payload.itemIds.filter((x): x is string => typeof x === 'string')
      : [];
    const userId = ctx.job.user_id ?? '';
    const libraryId = ctx.job.library_id ?? '';

    const row = this.assertOwnedJob(photoJobId, userId, libraryId);
    const result = this.parseResult(row);
    const targets = result.items.filter((it) => {
      if (it.ignored || !it.selectedOptionIsbn13) return false;
      if (itemIds.length > 0) return itemIds.includes(it.id);
      return it.selected;
    });

    const total = Math.max(1, targets.length);
    ctx.reportProgress(0, total, { photoJobId, committedCount: 0 });

    const outcome = await this.commitTargetsWithConcurrency({
      row,
      result,
      targets,
      userId,
      libraryId,
      targetStatus,
      archiveAfterCommit,
      isCancelled: ctx.isCancelled,
      getCancelMode: ctx.getCancelMode,
      onItemDone: (done, stagedCount) => {
        ctx.reportProgress(done, total, { photoJobId, committedCount: stagedCount });
      }
    });

    return {
      result: {
        photoJobId,
        committedCount: outcome.committedCount,
        ...(outcome.stoppedEarly ? { stoppedEarly: true } : {}),
        ...(outcome.cancelMode ? { cancelMode: outcome.cancelMode } : {})
      },
      total,
      done: outcome.stoppedEarly ? outcome.doneCount : total
    };
  }

  private async commitTargetsWithConcurrency(params: {
    row: BackgroundJobRow;
    result: PhotoJobResultPayload;
    targets: PhotoJobItem[];
    userId: string;
    libraryId: string;
    targetStatus: 'owned' | 'wish';
    archiveAfterCommit?: boolean;
    isCancelled?: () => boolean;
    getCancelMode?: () => JobCancelMode | null;
    onItemDone?: (doneCount: number, stagedCount: number) => void;
  }): Promise<{
    committedCount: number;
    doneCount: number;
    stoppedEarly: boolean;
    cancelMode: JobCancelMode | null;
    updatedJob: BackgroundJobView;
  }> {
    let doneCount = 0;
    const CONCURRENCY = 4;
    const isStopped = (): boolean => Boolean(params.isCancelled?.() || params.getCancelMode?.());

    type StagedPhotoEntry =
      | {
          kind: 'separate_integral';
          item: PhotoJobItem;
          seriesId: string;
          includedVolumes: string[];
          selectedCoverKey: string | null;
        }
      | {
          kind: 'book';
          item: PhotoJobItem;
          bookId: string;
          overridePatch: LibraryBookOverrides;
        };

    const staged: StagedPhotoEntry[] = [];

    // Phase 1 : Staging (résolution Catalogue Central `action: 'preview'` + couvertures WebP — ZERO écriture `library_books` !)
    for (let i = 0; i < params.targets.length; i += CONCURRENCY) {
      if (isStopped()) break;
      const batch = params.targets.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (item) => {
          if (!item.selectedOptionIsbn13) return;
          if (params.isCancelled?.() || params.getCancelMode?.() === 'discard') return;
          try {
            const chosenOption =
              item.options.find(
                (o) =>
                  o.isbn13 === item.selectedOptionIsbn13 ||
                  (o.siblingIsbns ?? []).includes(item.selectedOptionIsbn13!)
              ) ?? null;

            const shouldCreateSeparateIntegral =
              item.isIntegral &&
              item.includedVolumes.length > 0 &&
              (item.integralMode === 'create_separate' || (!item.integralMode && !chosenOption?.isIntegral)) &&
              Boolean(this.onCreateSeparateIntegral);

            const resolved = await this.ingestionService.resolveIsbns({
              rawIsbns: [item.selectedOptionIsbn13],
              channel: 'photo_ai',
              action: 'preview',
              userId: params.userId,
              libraryId: params.libraryId
            });

            if (params.isCancelled?.() || params.getCancelMode?.() === 'discard') return;

            const book = resolved.results[0]?.book;
            if (!book) return;

            // Mode Intégrale non-destructif : mis en file de publication pour créer une œuvre Intégrale distincte
            if (shouldCreateSeparateIntegral && book.seriesId && this.onCreateSeparateIntegral) {
              staged.push({
                kind: 'separate_integral',
                item,
                seriesId: book.seriesId,
                includedVolumes: [...item.includedVolumes],
                selectedCoverKey: item.selectedCoverKey ?? null
              });
              return;
            }

            // Enregistre les ISBN frères découverts lors du regroupement d'Œuvre abstraite dans le Catalogue Central
            const nowIso = new Date().toISOString();
            for (const sibIsbn of chosenOption?.siblingIsbns ?? []) {
              if (!sibIsbn || sibIsbn === item.selectedOptionIsbn13) continue;
              if (this.catalogRepo.findEditionByIsbn13(sibIsbn)) continue;
              const sibCov = chosenOption?.coverOptions?.find((c) => c.isbn13 === sibIsbn);
              this.catalogRepo.upsertBookEdition({
                isbn13: sibIsbn,
                bookId: book.id,
                publisher: null,
                collectionName: null,
                publishYear: null,
                pageCount: null,
                coverKey: sibCov?.coverKey ?? null,
                source: chosenOption?.source ?? 'photo_ai',
                now: nowIso
              });
            }

            // Résolution de la couverture choisie par l'utilisateur -> prête avant la transaction SQLite synchrone
            let chosenCoverKey: string | null = null;
            let explicitCoverChoice = false;

            if (item.selectedCoverKey) {
              chosenCoverKey = item.selectedCoverKey;
              explicitCoverChoice = true;
            } else if (item.selectedCoverUrl) {
              if (item.selectedCoverUrl.startsWith('/api/covers/')) {
                chosenCoverKey = item.selectedCoverUrl.slice('/api/covers/'.length);
                explicitCoverChoice = true;
              } else {
                const stored = await this.coverService.ingestFromExternalUrl(item.selectedCoverUrl);
                if (stored) {
                  chosenCoverKey = stored.coverKey;
                  explicitCoverChoice = true;
                }
              }
            }

            if (!chosenCoverKey) {
              const matchedCov = chosenOption?.coverOptions?.find((c) => c.isbn13 === item.selectedOptionIsbn13);
              if (matchedCov?.coverKey) {
                chosenCoverKey = matchedCov.coverKey;
              } else if (chosenOption?.coverUrl?.startsWith('/api/covers/')) {
                chosenCoverKey = chosenOption.coverUrl.slice('/api/covers/'.length);
              } else if (chosenOption?.coverUrl) {
                const stored = await this.coverService.ingestFromExternalUrl(chosenOption.coverUrl);
                if (stored) chosenCoverKey = stored.coverKey;
              } else {
                const edRow = this.catalogRepo.findEditionByIsbn13(item.selectedOptionIsbn13);
                if (edRow?.cover_key) chosenCoverKey = edRow.cover_key;
              }
            }

            const userPickedAlternateEdition =
              Boolean(item.options[0]?.isbn13) && item.selectedOptionIsbn13 !== item.options[0].isbn13;
            const overridePatch: LibraryBookOverrides = {};
            if (item.isIntegral) {
              overridePatch.isIntegral = true;
              overridePatch.includedVolumes = item.includedVolumes;
            }
            if (
              chosenCoverKey &&
              (explicitCoverChoice || (chosenCoverKey !== book.coverKey && (userPickedAlternateEdition || !book.coverKey)))
            ) {
              overridePatch.coverKey = chosenCoverKey;
            }
            if (item.editedFields) {
              if (item.editedFields.title) overridePatch.title = item.editedFields.title;
              if (item.editedFields.oneShot !== undefined) {
                overridePatch.oneShotForced = item.editedFields.oneShot;
              }
              if (item.editedFields.seriesName !== undefined) {
                overridePatch.seriesName = item.editedFields.oneShot ? null : item.editedFields.seriesName;
              }
              if (item.editedFields.volumeNumber !== undefined) {
                const effVol = item.editedFields.oneShot ? null : item.editedFields.volumeNumber;
                overridePatch.volumeNumber = effVol;
                overridePatch.volumeLabel = effVol !== null ? String(effVol) : null;
                overridePatch.sortOrder = effVol;
              }
              if (item.editedFields.authors && item.editedFields.authors.length > 0) {
                overridePatch.authors = item.editedFields.authors;
              }
              if (item.editedFields.scriptwriters !== undefined) {
                overridePatch.scriptwriters = item.editedFields.scriptwriters;
              }
              if (item.editedFields.illustrators !== undefined) {
                overridePatch.illustrators = item.editedFields.illustrators;
              }
              if (item.editedFields.colorists !== undefined) {
                overridePatch.colorists = item.editedFields.colorists;
              }
              if (item.editedFields.publisher !== undefined) overridePatch.publisher = item.editedFields.publisher;
              if (item.editedFields.publishYear !== undefined) overridePatch.publishYear = item.editedFields.publishYear;
              if (item.editedFields.pageCount !== undefined) overridePatch.pageCount = item.editedFields.pageCount;
              if (item.editedFields.mainCategory) overridePatch.mainCategory = item.editedFields.mainCategory;
              if (item.editedFields.genres !== undefined) overridePatch.genres = item.editedFields.genres;
            }

            staged.push({
              kind: 'book',
              item,
              bookId: book.id,
              overridePatch
            });
          } finally {
            doneCount++;
            params.onItemDone?.(doneCount, staged.length);
          }
        })
      );
    }

    const cancelMode = params.getCancelMode?.() ?? null;

    // Annulation totale ('discard') : ZERO livre ajouté au foyer, on restaure la photo IA pour ne rien perdre
    if (cancelMode === 'discard' || params.isCancelled?.()) {
      const now = new Date().toISOString();
      params.result.committedAt = null;
      this.jobRepo.updateJobProgress(params.row.id, params.row.progress_done, params.row.progress_total, now, params.result);
      const restored = this.jobRepo.unarchiveJob(params.row.id, now) ?? this.jobRepo.findJobById(params.row.id)!;
      this.onJobChanged?.(restored);
      return {
        committedCount: 0,
        doneCount,
        stoppedEarly: true,
        cancelMode: 'discard',
        updatedJob: mapJobRowToView(restored)
      };
    }

    // Phase 2 : Publication atomique unique (tout le lot ou uniquement les N déjà préparés si `keep_processed`)
    let committedCount = 0;
    const committedItems: Array<{ id: string; title: string; kind: 'book' }> = [];

    // 2a. Intégrales séparées (opérations async)
    for (const entry of staged) {
      if (entry.kind !== 'separate_integral' || !this.onCreateSeparateIntegral) continue;
      const separate = await this.onCreateSeparateIntegral({
        libraryId: params.libraryId,
        userId: params.userId,
        seriesId: entry.seriesId,
        includedVolumes: entry.includedVolumes,
        ownershipStatus: params.targetStatus
      });
      const sepOverrides: LibraryBookOverrides = {};
      if (entry.selectedCoverKey) sepOverrides.coverKey = entry.selectedCoverKey;
      const ef = entry.item.editedFields;
      if (ef) {
        if (ef.title) sepOverrides.title = ef.title;
        if (ef.seriesName !== undefined) sepOverrides.seriesName = ef.seriesName;
        if (ef.authors && ef.authors.length > 0) sepOverrides.authors = ef.authors;
        if (ef.scriptwriters !== undefined) sepOverrides.scriptwriters = ef.scriptwriters;
        if (ef.illustrators !== undefined) sepOverrides.illustrators = ef.illustrators;
        if (ef.colorists !== undefined) sepOverrides.colorists = ef.colorists;
        if (ef.publisher !== undefined) sepOverrides.publisher = ef.publisher;
        if (ef.publishYear !== undefined) sepOverrides.publishYear = ef.publishYear;
        if (ef.pageCount !== undefined) sepOverrides.pageCount = ef.pageCount;
        if (ef.mainCategory) sepOverrides.mainCategory = ef.mainCategory;
        if (ef.genres !== undefined) sepOverrides.genres = ef.genres;
      }
      if (Object.keys(sepOverrides).length > 0) {
        this.libraryService.updateBookOverrides(params.libraryId, params.userId, separate.book.id, sepOverrides, {
          skipActivityLog: true
        });
      }
      entry.item.committedBookId = separate.book.id;
      entry.item.committedAction = params.targetStatus;
      entry.item.alreadyStatus = params.targetStatus;
      entry.item.selected = false;
      committedCount++;
      if (committedItems.length < 16) {
        const sepTitle =
          sepOverrides.title ||
          this.catalogRepo.findAccessibleBookById(separate.book.id, params.libraryId)?.title ||
          entry.item.hint.title;
        if (sepTitle) committedItems.push({ id: separate.book.id, title: sepTitle, kind: 'book' });
      }
    }

    // 2b. Livres standards dans 1 unique transaction SQLite
    const bookEntries = staged.filter((e): e is Extract<StagedPhotoEntry, { kind: 'book' }> => e.kind === 'book');
    if (bookEntries.length > 0) {
      const publishBooks = () => {
        const nowTx = new Date().toISOString();
        for (const entry of bookEntries) {
          this.libraryRepo.upsertLibraryBookStatus({
            libraryId: params.libraryId,
            bookId: entry.bookId,
            status: params.targetStatus,
            wishedByUserId: params.targetStatus === 'wish' ? params.userId : null,
            now: nowTx
          });
          if (Object.keys(entry.overridePatch).length > 0) {
            this.libraryService.updateBookOverrides(params.libraryId, params.userId, entry.bookId, entry.overridePatch, {
              skipActivityLog: true
            });
          }
          entry.item.committedBookId = entry.bookId;
          entry.item.committedAction = params.targetStatus;
          entry.item.alreadyStatus = params.targetStatus;
          entry.item.selected = false;
          committedCount++;
          if (committedItems.length < 16) {
            const bookTitle =
              entry.overridePatch.title ||
              this.catalogRepo.findAccessibleBookById(entry.bookId, params.libraryId)?.title ||
              entry.item.hint.title;
            if (bookTitle) committedItems.push({ id: entry.bookId, title: bookTitle, kind: 'book' });
          }
        }
      };

      if (this.db) {
        this.db.transaction(publishBooks);
      } else {
        publishBooks();
      }
    }

    const now = new Date().toISOString();
    const hasRemainingUncommitted = params.result.items.some(
      (it) => !it.ignored && !it.committedBookId && Boolean(it.selectedOptionIsbn13)
    );
    const shouldArchiveNow =
      params.archiveAfterCommit !== false && !(cancelMode === 'keep_processed' && hasRemainingUncommitted);

    if (shouldArchiveNow) {
      params.result.committedAt = now;
    } else if (cancelMode === 'keep_processed') {
      params.result.committedAt = null;
    }

    this.jobRepo.updateJobProgress(params.row.id, params.row.progress_done, params.row.progress_total, now, params.result);
    if (shouldArchiveNow) {
      this.jobRepo.archiveJob(params.row.id, now);
    } else if (cancelMode === 'keep_processed') {
      this.jobRepo.unarchiveJob(params.row.id, now);
    }
    const updated = this.jobRepo.findJobById(params.row.id)!;
    this.onJobChanged?.(updated);

    if (committedCount > 0) {
      const items = buildActivityItems(committedItems);
      this.activityService?.record({
        libraryId: params.libraryId,
        actorUserId: params.userId,
        actionType: 'photo_committed',
        category: 'books',
        targetType: committedCount === 1 && items[0]?.id ? 'book' : 'batch',
        targetId: committedCount === 1 ? (items[0]?.id ?? null) : null,
        targetLabel: items[0]?.title ?? null,
        details: {
          count: committedCount,
          status: params.targetStatus,
          items
        },
        now
      });
    }

    return {
      committedCount,
      doneCount,
      stoppedEarly: cancelMode === 'keep_processed',
      cancelMode,
      updatedJob: mapJobRowToView(updated)
    };
  }

  listPhotoHistory(input: { userId: string; libraryId: string; retentionDays?: number }): BackgroundJobView[] {
    const retentionDays = Math.min(90, Math.max(1, input.retentionDays ?? 30));
    const cutoffIso = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const rows = this.jobRepo.listPhotoHistoryForUser(input.userId, input.libraryId, cutoffIso, 100);
    return rows.map(mapJobRowToView);
  }

  archivePhotoJob(input: { userId: string; libraryId: string; jobId: string }): BackgroundJobView {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const now = new Date().toISOString();
    const archived = this.jobRepo.archiveJob(row.id, now) ?? row;
    this.onJobChanged?.(archived);
    return mapJobRowToView(archived);
  }

  /**
   * Lit le binaire WebP privé d'une photo Photo IA (strictement authentifié et scopé au foyer propriétaire).
   */
  async readJobPreviewBinary(input: {
    userId: string;
    libraryId: string;
    jobId: string;
  }): Promise<{ buffer: Buffer; mimeType: string } | null> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    let previewCoverKey: string | null = null;
    try {
      const payload = JSON.parse(row.payload_json || '{}') as { previewCoverKey?: unknown };
      if (typeof payload.previewCoverKey === 'string' && payload.previewCoverKey.length > 0) {
        previewCoverKey = payload.previewCoverKey;
      }
    } catch {
      // ignore
    }
    if (!previewCoverKey) {
      previewCoverKey = this.parseResult(row).previewCoverKey;
    }
    if (!previewCoverKey) return null;
    return this.coverService.readPrivatePhotoPreview(previewCoverKey);
  }

  /**
   * Relance l'analyse OCR Gemini d'un job Photo IA en erreur sans re-décompter le quota utilisateur.
   * SEC-03 : strictement limité aux jobs en statut `error` (idempotent si déjà `pending`/`running` suite à double-clic)
   * et plafonné à 3 relances gratuites max.
   */
  retryOcrJob(input: { userId: string; libraryId: string; jobId: string; clientIp?: string }): BackgroundJobView {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    if (row.status === 'pending' || row.status === 'running') {
      // Idempotence anti-double-clic : le job est déjà en file ou en cours de relance (aucun crédit consommé)
      return mapJobRowToView(row);
    }
    if (row.status !== 'error') {
      this.onQuotaBypassAttempt?.({
        userId: input.userId,
        jobId: row.id,
        status: row.status,
        reason: 'retry_ocr_non_error_status',
        clientIp: input.clientIp ?? 'local'
      });
      throw new AppError(
        409,
        'PHOTO_RETRY_NOT_ALLOWED',
        "Seule une analyse Photo IA en erreur peut être relancée sans consommer de quota."
      );
    }

    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(row.payload_json || '{}') as Record<string, unknown>;
    } catch {
      payload = {};
    }

    const ocrRetryCount = typeof payload.ocrRetryCount === 'number' ? payload.ocrRetryCount : 0;
    if (ocrRetryCount >= 3) {
      this.onQuotaBypassAttempt?.({
        userId: input.userId,
        jobId: row.id,
        status: row.status,
        reason: 'retry_ocr_max_retries_exceeded',
        clientIp: input.clientIp ?? 'local'
      });
      throw new AppError(
        429,
        'PHOTO_RETRY_LIMIT_EXCEEDED',
        'Nombre maximal de relances atteint pour cette photo (3). Veuillez prendre une nouvelle photo.'
      );
    }

    const hasDiskImage = typeof payload.previewCoverKey === 'string' && payload.previewCoverKey.length > 0;
    const hasLegacyInlineImage = typeof payload.imageDataUrl === 'string' && payload.imageDataUrl.length > 0;
    if (!hasDiskImage && !hasLegacyInlineImage) {
      throw new AppError(400, 'PHOTO_IMAGE_MISSING', "L'image de cette analyse n'est plus disponible : reprenez une photo.");
    }

    const nextPayload = { ...payload, ocrRetryCount: ocrRetryCount + 1 };
    const requeued = this.jobRepo.requeueJob(row.id, new Date().toISOString(), nextPayload)!;
    this.onJobChanged?.(requeued);
    return mapJobRowToView(requeued);
  }

  async deletePhotoJob(input: { userId: string; libraryId: string; jobId: string }): Promise<void> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const keysToDelete = new Set<string>();
    for (const rawJson of [row.payload_json, row.result_json]) {
      if (!rawJson) continue;
      try {
        const parsed = JSON.parse(rawJson) as { previewCoverKey?: unknown };
        if (typeof parsed.previewCoverKey === 'string' && parsed.previewCoverKey.startsWith('prv_')) {
          keysToDelete.add(parsed.previewCoverKey);
        }
      } catch {
        // ignore
      }
    }
    for (const key of keysToDelete) {
      await this.coverService.deletePrivatePhotoPreview(key);
    }
    this.jobRepo.deleteJob(row.id);
  }
}
