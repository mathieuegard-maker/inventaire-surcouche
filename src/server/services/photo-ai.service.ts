// src/server/services/photo-ai.service.ts
// Service Photo IA 100 % Serveur : quota mensuel, OCR Gemini, résolution BnF, arbitrage persisté, relance BnF serveur & validation lot.

import crypto from 'node:crypto';
import { hammingDistanceHex } from '../../shared/bibliographic/cover-dhash.util';
import { parseIncludedVolumeNumbers } from '../../shared/bibliographic/integral.util';
import { stripGenericRelevanceWords } from '../../shared/bibliographic/search-query.util';
import {
  extractFranchiseBaseName,
  normalizeSeriesNumber,
  normalizeTextKey,
  tokenOverlapRatio
} from '../../shared/bibliographic/text-normalize.util';
import type {
  BackgroundJobView,
  OwnershipStatus,
  PhotoSeriesGroup,
  VoiceSeriesOption,
  VoiceSeriesVolumeOption
} from '../../shared/types/domain.types';
import type { ServerConfig } from '../config';
import type { BibliographicConnectors } from '../connectors/types';
import type { GeminiConnector, GeminiExtractedBookHint } from '../connectors/gemini.connector';
import type { CatalogRepository } from '../repositories/catalog.repo';
import type { BackgroundJobRow, JobRepository } from '../repositories/job.repo';
import type { LibraryRepository } from '../repositories/library.repo';
import type { UserRepository } from '../repositories/user.repo';
import { BookIdentifierService } from './acquisition/book-identifier.service';
import type { SeriesDiscoveryService } from './acquisition/series-discovery.service';
import {
  seriesOptionToCommitContext,
  volumeOptionToCommitTarget,
  type SeriesVolumeCommitService
} from './acquisition/series-volume-commit.service';
import {
  TextBookResolverService,
  type ResolvedBookCandidate,
  type ResolvedBookCoverOption,
  type TextBookQuery
} from './acquisition/text-book-resolver.service';
import { assertSafePublicUrl, type DnsLookupFn } from '../utils/ssrf-guard.util';
import type { CoverService } from './cover.service';
import type { IngestionService } from './acquisition/ingestion.service';
import type { LibraryService } from './library.service';
import { mapJobRowToView, type JobHandlerContext } from '../workers/background-worker';
import { AppError } from '../middleware/error.middleware';

export type PhotoCoverOption = ResolvedBookCoverOption;
export type PhotoCandidateOption = ResolvedBookCandidate;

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
  items: PhotoJobItem[];
  seriesGroups?: PhotoSeriesGroup[];
}

function currentMonthKey(): string {
  return new Date().toISOString().slice(0, 7);
}

function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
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
  private readonly config: ServerConfig;
  private readonly gemini: GeminiConnector;
  private readonly userRepo: UserRepository;
  private readonly catalogRepo: CatalogRepository;
  private readonly libraryRepo: LibraryRepository;
  private readonly jobRepo: JobRepository;
  private readonly coverService: CoverService;
  private readonly ingestionService: IngestionService;
  private readonly libraryService: LibraryService;
  private readonly bookIdentifier: BookIdentifierService;
  private readonly textBookResolver: TextBookResolverService;
  private readonly seriesDiscovery?: SeriesDiscoveryService;
  private readonly seriesVolumeCommit?: SeriesVolumeCommitService;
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
    config: ServerConfig;
    gemini: GeminiConnector;
    connectors: BibliographicConnectors;
    userRepo: UserRepository;
    catalogRepo: CatalogRepository;
    libraryRepo: LibraryRepository;
    jobRepo: JobRepository;
    coverService: CoverService;
    ingestionService: IngestionService;
    libraryService: LibraryService;
    bookIdentifier?: BookIdentifierService;
    textBookResolver?: TextBookResolverService;
    seriesDiscovery?: SeriesDiscoveryService;
    seriesVolumeCommit?: SeriesVolumeCommitService;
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
    this.config = deps.config;
    this.gemini = deps.gemini;
    this.userRepo = deps.userRepo;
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
    this.seriesDiscovery = deps.seriesDiscovery;
    this.seriesVolumeCommit = deps.seriesVolumeCommit;
    this.onJobChanged = deps.onJobChanged;
    this.onNotifyUser = deps.onNotifyUser;
    this.onCreateSeparateIntegral = deps.onCreateSeparateIntegral;
    this.onQuotaBypassAttempt = deps.onQuotaBypassAttempt;
    this.dnsLookup = deps.dnsLookup;
    this.onSsrfBlocked = deps.onSsrfBlocked;
  }

  private assertOwnedJob(jobId: string, _userId: string, libraryId: string): BackgroundJobRow {
    const row = this.jobRepo.findJobById(jobId);
    if (!row || row.type !== 'photo_ocr') {
      throw new AppError(404, 'PHOTO_JOB_NOT_FOUND', 'Lot Photo IA introuvable.');
    }
    if (row.library_id !== libraryId) {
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
          items: Array.isArray(parsed.items) ? parsed.items : [],
          seriesGroups: Array.isArray(parsed.seriesGroups) ? parsed.seriesGroups : []
        };
      } catch {
        // fallback below
      }
    }
    return {
      mode: 'auto',
      previewCoverKey: null,
      previewUrl: null,
      notifyOnComplete: false,
      committedAt: null,
      items: [],
      seriesGroups: []
    };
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
  }): Promise<{ job: BackgroundJobView; quota: { monthKey: string; used: number; limit: number; remaining: number } }> {
    if (!this.gemini.isConfigured()) {
      throw new AppError(503, 'GEMINI_NOT_CONFIGURED', 'Le service Photo IA n’est pas configuré sur le serveur.');
    }

    const monthKey = currentMonthKey();
    const limit = this.config.monthlyAiQuota;
    const now = new Date().toISOString();

    // SEC-03 : réservation atomique du crédit quota AVANT l'écriture disque (anti-TOCTOU)
    const reservation = this.userRepo.consumeAiUsageIfAvailable(
      input.userId,
      monthKey,
      limit,
      input.isAdmin,
      now
    );
    if (!reservation.allowed) {
      throw new AppError(429, 'AI_QUOTA_EXCEEDED', `Quota mensuel Photo IA atteint (${limit}/${limit}).`);
    }

    // SEC-04 : compresse la photo privée Photo IA hors du dossier public /data/covers/ -> /data/photo-previews/
    let previewCoverKey: string;
    try {
      const storedPreview = await this.coverService.storePrivatePhotoPreview(input.imageDataUrl);
      previewCoverKey = storedPreview.previewKey;
    } catch (err) {
      this.userRepo.refundAiUsage(input.userId, monthKey, new Date().toISOString());
      throw err;
    }

    const updatedUsage = reservation.usage;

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
      quota: {
        monthKey,
        used: updatedUsage.month_used,
        limit,
        remaining: Math.max(0, limit - updatedUsage.month_used)
      }
    };
  }

  /**
   * Exécution serveur dans le BackgroundWorker : OCR Gemini -> Résolution BnF -> Statuts Foyer -> Mise à jour SSE.
   */
  async executePhotoOcrJob(ctx: JobHandlerContext): Promise<{ result: PhotoJobResultPayload; total: number }> {
    const mode: 'auto' | 'shelf' | 'cover' =
      ctx.payload.mode === 'cover' ? 'cover' : ctx.payload.mode === 'shelf' ? 'shelf' : 'auto';
    const notifyOnComplete = Boolean(ctx.payload.notifyOnComplete);
    let imageDataUrl = typeof ctx.payload.imageDataUrl === 'string' ? ctx.payload.imageDataUrl : '';
    let mimeType = typeof ctx.payload.mimeType === 'string' ? ctx.payload.mimeType : 'image/webp';
    const previewCoverKey = typeof ctx.payload.previewCoverKey === 'string' ? ctx.payload.previewCoverKey : null;
    const libraryId = ctx.job.library_id ?? '';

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
    let seriesGroups: PhotoSeriesGroup[] = [];

    const mergeSavedArbitrations = () => {
      const latestRow = this.jobRepo.findJobById(ctx.job.id);
      if (!latestRow?.result_json) return;
      const savedParsed = this.parseResult(latestRow);
      const savedItems = savedParsed.items;
      if (savedItems.length > 0) {
        const savedById = new Map(savedItems.map((it) => [it.id, it]));
        for (let idx = 0; idx < items.length; idx++) {
          const persisted = savedById.get(items[idx].id);
          if (persisted) {
            // Conserve les choix déjà enregistrés par l'utilisateur pendant l'analyse en cours (édition choisie, sélection, relance BnF, intégrale)
            items[idx] = { ...items[idx], ...persisted };
          }
        }
      }
      if (seriesGroups.length === 0 && savedParsed.seriesGroups && savedParsed.seriesGroups.length > 0) {
        seriesGroups = savedParsed.seriesGroups;
      }
    };

    const buildPayload = (): PhotoJobResultPayload => {
      mergeSavedArbitrations();
      return {
        mode,
        previewCoverKey,
        previewUrl: previewCoverKey ? `/api/jobs/photo/${encodeURIComponent(ctx.job.id)}/preview` : null,
        notifyOnComplete,
        committedAt: null,
        items: [...items],
        seriesGroups: [...seriesGroups]
      };
    };

    ctx.reportProgress(0, total, buildPayload());

    const useShelfGuard = mode !== 'cover' && hints.length > 1;
    for (let i = 0; i < hints.length; i++) {
      const hint = hints[i];
      const { options, rescuedByNeighborGuard } = useShelfGuard
        ? await this.resolveShelfHintWithNeighborGuard(hints, i)
        : { options: await this.resolveHintOptions(hint), rescuedByNeighborGuard: false };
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

    // Regroupement par série unifié (Étage 1B) : permet de choisir le découpage si plusieurs existent
    // et de pré-sélectionner uniquement les tomes vus sur la photo tout en laissant cocher les autres tomes de la série !
    mergeSavedArbitrations();
    seriesGroups = await this.buildSeriesGroupsForItems(items, libraryId);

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

  private matchPhotoItemToSeriesVolume(
    item: PhotoJobItem,
    option: VoiceSeriesOption
  ): VoiceSeriesVolumeOption | null {
    const chosenOpt =
      item.options.find(
        (o) =>
          o.isbn13 === item.selectedOptionIsbn13 ||
          (item.selectedOptionIsbn13 ? (o.siblingIsbns ?? []).includes(item.selectedOptionIsbn13) : false)
      ) ?? item.options[0];
    if (!chosenOpt) return null;

    // 1. Correspondance directe par bookId ou isbn13
    const byIdOrIsbn = option.volumes.find(
      (v) =>
        (chosenOpt.bookId && v.bookId === chosenOpt.bookId) ||
        (chosenOpt.isbn13 && v.isbn13 === chosenOpt.isbn13) ||
        (item.selectedOptionIsbn13 && v.isbn13 === item.selectedOptionIsbn13)
    );
    if (byIdOrIsbn) return byIdOrIsbn;

    // 2. Correspondance par numéro de tome unitaire
    const targetVol = normalizeSeriesNumber(chosenOpt.volumeNumber || item.hint.volumeNumber);
    if (targetVol) {
      const byVol = option.volumes.find(
        (v) => !v.isIntegral && normalizeSeriesNumber(v.volumeNumber ?? v.volumeLabel) === targetVol
      );
      if (byVol) return byVol;
    }

    // 3. Correspondance par titre distinctif
    const targetTitle = chosenOpt.title || item.hint.title || '';
    const normTarget = normalizeTextKey(targetTitle);
    const normSeries = normalizeTextKey(option.canonicalName);
    if (normTarget.length >= 4 && normTarget !== normSeries) {
      let best: { vol: VoiceSeriesVolumeOption; score: number } | null = null;
      for (const v of option.volumes) {
        if (v.isIntegral) continue;
        const normV = normalizeTextKey(v.title);
        if (!normV) continue;
        const score =
          normV === normTarget
            ? 1
            : normV.includes(normTarget) || normTarget.includes(normV)
              ? 0.85
              : Math.max(tokenOverlapRatio(targetTitle, v.title), tokenOverlapRatio(v.title, targetTitle));
        if (score >= 0.65 && (!best || score > best.score)) {
          best = { vol: v, score };
        }
      }
      if (best) return best.vol;
    }

    return null;
  }

  private async buildSeriesGroupsForItems(
    items: PhotoJobItem[],
    libraryId: string
  ): Promise<PhotoSeriesGroup[]> {
    if (!this.seriesDiscovery) return [];

    // Regrouper par franchise normalisée tous les items non ignorés, non intégrales, ayant une série résolue
    const buckets = new Map<
      string,
      {
        seriesName: string;
        author?: string;
        publisher?: string;
        mediaFamily: 'graphic' | 'prose' | 'neutral';
        items: PhotoJobItem[];
      }
    >();

    for (const item of items) {
      if (item.ignored || item.status === 'unresolved' || item.isIntegral) continue;
      const chosen =
        item.options.find(
          (o) =>
            o.isbn13 === item.selectedOptionIsbn13 ||
            (item.selectedOptionIsbn13 ? (o.siblingIsbns ?? []).includes(item.selectedOptionIsbn13) : false)
        ) ?? item.options[0];
      const rawSeries = chosen?.seriesName?.trim() || '';
      if (!rawSeries) continue;

      const franchise = extractFranchiseBaseName(rawSeries);
      if (!franchise.normalizedKey) continue;

      const cat = chosen?.mainCategory;
      const mediaFamily: 'graphic' | 'prose' | 'neutral' =
        cat === 'BD' || cat === 'Manga' || cat === 'Comics'
          ? 'graphic'
          : cat === 'Roman' || cat === 'Jeunesse' || cat === 'Essai' || cat === 'Poésie / Théâtre'
            ? 'prose'
            : 'neutral';

      const existing = buckets.get(franchise.normalizedKey);
      if (existing) {
        existing.items.push(item);
        if (!existing.author && chosen.authors[0]) existing.author = chosen.authors[0];
        if (!existing.publisher && chosen.publisher) existing.publisher = chosen.publisher;
      } else {
        buckets.set(franchise.normalizedKey, {
          seriesName: franchise.baseName || rawSeries,
          author: chosen.authors[0] || item.hint.author,
          publisher: chosen.publisher || item.hint.publisher,
          mediaFamily,
          items: [item]
        });
      }
    }

    // Jusqu'à 50 séries distinctes par photo, triées par nombre de tomes détectés décroissant
    // afin que toutes les séries détectées sur une grande étagère bénéficient du sélecteur unifié.
    const entries = Array.from(buckets.values())
      .sort((a, b) => b.items.length - a.items.length)
      .slice(0, 50);
    const groups: PhotoSeriesGroup[] = [];

    for (let idx = 0; idx < entries.length; idx += 3) {
      const slice = entries.slice(idx, idx + 3);
      const settled = await Promise.all(
        slice.map(async (bucket): Promise<PhotoSeriesGroup | null> => {
          try {
            const discovery = await this.seriesDiscovery!.discoverSeries({
              seriesName: bucket.seriesName,
              author: bucket.author,
              mediaFamily: bucket.mediaFamily,
              libraryId,
              limit: 6
            });
            if (!discovery.options.some((o) => o.volumes.length >= 2)) {
              return null;
            }
            const primary = discovery.options[0];
            const sourceItemIds: string[] = [];
            const detectedLabels: string[] = [];
            const selectedLabels: string[] = [];
            const seenLabels = new Set<string>();

            for (const item of bucket.items) {
              const matchedVol = this.matchPhotoItemToSeriesVolume(item, primary);
              if (!matchedVol) continue;
              sourceItemIds.push(item.id);
              if (!seenLabels.has(matchedVol.volumeLabel)) {
                seenLabels.add(matchedVol.volumeLabel);
                detectedLabels.push(matchedVol.volumeLabel);
                if (matchedVol.alreadyStatus === 'none' && item.alreadyStatus === 'none') {
                  selectedLabels.push(matchedVol.volumeLabel);
                }
              }
            }

            if (sourceItemIds.length === 0) return null;

            return {
              id: generateId('psg'),
              seriesName: primary.canonicalName || bucket.seriesName,
              sourceItemIds,
              detectedVolumes: detectedLabels,
              seriesOptions: discovery.options,
              selectedSeriesOptionId: primary.id,
              selectedVolumes: selectedLabels,
              ignored: false,
              warningMessage: discovery.warningMessage
            };
          } catch {
            return null;
          }
        })
      );
      for (const g of settled) {
        if (g) groups.push(g);
      }
    }

    return groups;
  }

  /**
   * Persiste l'arbitrage d'un groupe série Photo IA (changement de découpage, tomes cochés, ignorer).
   */
  updateSeriesGroupArbitration(input: {
    userId: string;
    libraryId: string;
    jobId: string;
    groupId: string;
    patch: {
      selectedSeriesOptionId?: string | null;
      selectedVolumes?: string[];
      ignored?: boolean;
    };
  }): BackgroundJobView {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const result = this.parseResult(row);
    const group = (result.seriesGroups ?? []).find((g) => g.id === input.groupId);
    if (!group) {
      throw new AppError(404, 'PHOTO_SERIES_GROUP_NOT_FOUND', 'Série Photo IA introuvable.');
    }

    if (input.patch.ignored !== undefined) {
      group.ignored = input.patch.ignored;
    }

    if (
      input.patch.selectedSeriesOptionId !== undefined &&
      input.patch.selectedSeriesOptionId !== group.selectedSeriesOptionId
    ) {
      const nextOpt = group.seriesOptions.find((o) => o.id === input.patch.selectedSeriesOptionId) ?? null;
      if (nextOpt) {
        group.selectedSeriesOptionId = nextOpt.id;
        group.seriesName = nextOpt.canonicalName;
        const sourceItems = result.items.filter((it) => group.sourceItemIds.includes(it.id));
        const nextDetected: string[] = [];
        const nextSelected: string[] = [];
        const seen = new Set<string>();
        for (const it of sourceItems) {
          const mv = this.matchPhotoItemToSeriesVolume(it, nextOpt);
          if (mv && !seen.has(mv.volumeLabel)) {
            seen.add(mv.volumeLabel);
            nextDetected.push(mv.volumeLabel);
            if (mv.alreadyStatus === 'none') nextSelected.push(mv.volumeLabel);
          }
        }
        group.detectedVolumes = nextDetected;
        if (input.patch.selectedVolumes === undefined) {
          group.selectedVolumes = nextSelected;
        }
      }
    }

    if (input.patch.selectedVolumes !== undefined) {
      const activeOpt =
        group.seriesOptions.find((o) => o.id === group.selectedSeriesOptionId) ?? group.seriesOptions[0] ?? null;
      const validSet = new Set((activeOpt?.volumes ?? []).map((v) => v.volumeLabel));
      group.selectedVolumes = Array.from(new Set(input.patch.selectedVolumes.filter((v) => validSet.has(v))));
    }

    const now = new Date().toISOString();
    this.jobRepo.updateJobProgress(row.id, row.progress_done, row.progress_total, now, result);
    const updated = this.jobRepo.findJobById(row.id)!;
    this.onJobChanged?.(updated);
    return mapJobRowToView(updated);
  }


  private detachItemFromSeriesGroups(result: PhotoJobResultPayload, itemId: string): void {
    if (!result.seriesGroups || result.seriesGroups.length === 0) return;
    const item = result.items.find((it) => it.id === itemId);
    const remaining: PhotoSeriesGroup[] = [];
    for (const group of result.seriesGroups) {
      if (!group.sourceItemIds.includes(itemId)) {
        remaining.push(group);
        continue;
      }
      group.sourceItemIds = group.sourceItemIds.filter((id) => id !== itemId);
      if (group.sourceItemIds.length === 0) {
        continue;
      }
      const activeOpt =
        group.seriesOptions.find((o) => o.id === group.selectedSeriesOptionId) ?? group.seriesOptions[0] ?? null;
      if (item && activeOpt) {
        const matchedVol = this.matchPhotoItemToSeriesVolume(item, activeOpt);
        if (matchedVol) {
          group.detectedVolumes = group.detectedVolumes.filter((v) => v !== matchedVol.volumeLabel);
          group.selectedVolumes = group.selectedVolumes.filter((v) => v !== matchedVol.volumeLabel);
        }
      }
      remaining.push(group);
    }
    result.seriesGroups = remaining;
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
   * Persiste sur le serveur l'arbitrage d'un item (sélection, œuvre/édition choisie, couverture Couche 3, intégrale, ignoré).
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
    };
  }): Promise<BackgroundJobView> {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
    const result = this.parseResult(row);
    const item = result.items.find((it) => it.id === input.itemId);
    if (!item) {
      throw new AppError(404, 'PHOTO_ITEM_NOT_FOUND', 'Élément Photo IA introuvable.');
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

    // Si l'utilisateur personnalise finement cet item (intégrale, couverture Couche 3, édition précise ou ignoré),
    // le détacher d'un éventuel groupe série afin que sa surcharge fine prime au commit sans doublon.
    if (
      item.isIntegral ||
      item.ignored ||
      input.patch.selectedOptionIsbn13 !== undefined ||
      input.patch.selectedCoverKey !== undefined ||
      input.patch.selectedCoverUrl !== undefined
    ) {
      this.detachItemFromSeriesGroups(result, item.id);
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
    this.detachItemFromSeriesGroups(result, item.id);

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

  private collectCommitPlan(
    result: PhotoJobResultPayload,
    explicitItemIds?: string[]
  ): {
    standaloneTargets: PhotoJobItem[];
    seriesGroupTasks: Array<{
      group: PhotoSeriesGroup;
      option: VoiceSeriesOption;
      volumes: VoiceSeriesVolumeOption[];
    }>;
    totalCount: number;
  } {
    const hasExplicitIds = Boolean(explicitItemIds && explicitItemIds.length > 0);
    const seriesGroups = result.seriesGroups ?? [];
    const coveredItemIds = new Set<string>();
    if (!hasExplicitIds) {
      for (const g of seriesGroups) {
        for (const id of g.sourceItemIds) coveredItemIds.add(id);
      }
    }

    const standaloneTargets = result.items.filter((it) => {
      if (it.ignored || !it.selectedOptionIsbn13) return false;
      if (hasExplicitIds) return explicitItemIds!.includes(it.id);
      if (coveredItemIds.has(it.id)) return false;
      return it.selected;
    });

    const seriesGroupTasks: Array<{
      group: PhotoSeriesGroup;
      option: VoiceSeriesOption;
      volumes: VoiceSeriesVolumeOption[];
    }> = [];

    if (!hasExplicitIds) {
      for (const g of seriesGroups) {
        if (g.ignored || g.selectedVolumes.length === 0) continue;
        const opt = g.seriesOptions.find((o) => o.id === g.selectedSeriesOptionId) ?? g.seriesOptions[0];
        if (!opt) continue;
        const selSet = new Set(g.selectedVolumes);
        const vols = opt.volumes.filter((v) => selSet.has(v.volumeLabel));
        if (vols.length > 0) {
          seriesGroupTasks.push({ group: g, option: opt, volumes: vols });
        }
      }
    }

    const seriesCount = seriesGroupTasks.reduce((acc, t) => acc + t.volumes.length, 0);
    return {
      standaloneTargets,
      seriesGroupTasks,
      totalCount: standaloneTargets.length + seriesCount
    };
  }

  /**
   * Valide les items cochés (livres isolés + tomes sélectionnés des séries détectées) du lot Photo IA
   * vers la Collection (`owned`) ou la Wishlist (`wish`).
   * Exécution parallélisée rapide, ou en tâche de fond `photo_commit` pour les gros lots (> 3 livres ou async=true).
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

    const plan = this.collectCommitPlan(result, input.itemIds);

    // Pour les lots > 3 livres (ou demande explicite async), confier au BackgroundWorker existant -> réponse immédiate (< 50 ms, zéro timeout)
    if (plan.totalCount > 0 && (input.async || plan.totalCount > 3)) {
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
          itemIds: input.itemIds && input.itemIds.length > 0 ? input.itemIds : undefined,
          archiveAfterCommit: shouldArchive
        },
        progressTotal: plan.totalCount,
        now
      });
      this.onJobChanged?.(commitRow);
      return {
        committedCount: 0,
        queued: true,
        targetCount: plan.totalCount,
        commitJob: mapJobRowToView(commitRow),
        job: mapJobRowToView(updatedPhotoRow)
      };
    }

    const { committedCount, updatedJob } = await this.commitTargetsWithConcurrency({
      row,
      result,
      targets: plan.standaloneTargets,
      seriesGroupTasks: plan.seriesGroupTasks,
      userId: input.userId,
      libraryId: input.libraryId,
      targetStatus: input.targetStatus,
      archiveAfterCommit: shouldArchive
    });

    return {
      committedCount,
      queued: false,
      targetCount: plan.totalCount,
      job: updatedJob
    };
  }

  /**
   * Handler BackgroundWorker pour `photo_commit` (concurrence 4, progression temps réel SSE).
   */
  async executePhotoCommitJob(ctx: JobHandlerContext): Promise<{ result: { photoJobId: string; committedCount: number }; total: number }> {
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
    const plan = this.collectCommitPlan(result, itemIds.length > 0 ? itemIds : undefined);

    const total = Math.max(1, plan.totalCount);
    ctx.reportProgress(0, total, { photoJobId, committedCount: 0 });

    const { committedCount } = await this.commitTargetsWithConcurrency({
      row,
      result,
      targets: plan.standaloneTargets,
      seriesGroupTasks: plan.seriesGroupTasks,
      userId,
      libraryId,
      targetStatus,
      archiveAfterCommit,
      isCancelled: () => ctx.isCancelled(),
      onItemDone: (done, committed) => {
        ctx.reportProgress(done, total, { photoJobId, committedCount: committed });
      }
    });

    return {
      result: { photoJobId, committedCount },
      total
    };
  }

  private async commitTargetsWithConcurrency(params: {
    row: BackgroundJobRow;
    result: PhotoJobResultPayload;
    targets: PhotoJobItem[];
    seriesGroupTasks?: Array<{
      group: PhotoSeriesGroup;
      option: VoiceSeriesOption;
      volumes: VoiceSeriesVolumeOption[];
    }>;
    userId: string;
    libraryId: string;
    targetStatus: 'owned' | 'wish';
    archiveAfterCommit?: boolean;
    isCancelled?: () => boolean;
    onItemDone?: (doneCount: number, committedCount: number) => void;
  }): Promise<{ committedCount: number; updatedJob: BackgroundJobView }> {
    let committedCount = 0;
    let doneCount = 0;
    const CONCURRENCY = 4;

    for (let i = 0; i < params.targets.length; i += CONCURRENCY) {
      const batch = params.targets.slice(i, i + CONCURRENCY);
      await Promise.all(
        batch.map(async (item) => {
          if (!item.selectedOptionIsbn13) return;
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
              item.integralMode !== 'convert_self' &&
              !chosenOption?.isIntegral &&
              Boolean(this.onCreateSeparateIntegral);

            const resolved = await this.ingestionService.resolveIsbns({
              rawIsbns: [item.selectedOptionIsbn13],
              channel: 'photo_ai',
              action: shouldCreateSeparateIntegral ? 'preview' : params.targetStatus,
              userId: params.userId,
              libraryId: params.libraryId
            });

            const book = resolved.results[0]?.book;
            if (book) {
              // Mode Intégrale non-destructif : crée/associe une œuvre Intégrale distincte dans la série SANS écraser le Tome 1 unitaire !
              if (shouldCreateSeparateIntegral && book.seriesId && this.onCreateSeparateIntegral) {
                const separate = await this.onCreateSeparateIntegral({
                  libraryId: params.libraryId,
                  userId: params.userId,
                  seriesId: book.seriesId,
                  includedVolumes: item.includedVolumes,
                  ownershipStatus: params.targetStatus
                });
                if (item.selectedCoverKey) {
                  this.libraryService.updateBookOverrides(params.libraryId, params.userId, separate.book.id, {
                    coverKey: item.selectedCoverKey
                  });
                }
                item.committedBookId = separate.book.id;
                item.committedAction = params.targetStatus;
                item.alreadyStatus = params.targetStatus;
                item.selected = false;
                committedCount++;
                return;
              }
              // Si le livre n'avait pas de série connue pour créer une intégrale séparée, appliquer le statut normalement
              if (shouldCreateSeparateIntegral && !book.seriesId) {
                this.libraryRepo.upsertLibraryBookStatus({
                  libraryId: params.libraryId,
                  bookId: book.id,
                  status: params.targetStatus,
                  wishedByUserId: params.targetStatus === 'wish' ? params.userId : null,
                  now: new Date().toISOString()
                });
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

              // Résolution de la couverture choisie par l'utilisateur -> Couche 3 Foyer (souveraine)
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
              const overridePatch: {
                isIntegral?: boolean;
                includedVolumes?: string[];
                coverKey?: string;
              } = {};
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
              if (Object.keys(overridePatch).length > 0) {
                this.libraryService.updateBookOverrides(params.libraryId, params.userId, book.id, overridePatch);
              }
              item.committedBookId = book.id;
              item.committedAction = params.targetStatus;
              item.alreadyStatus = params.targetStatus;
              item.selected = false;
              committedCount++;
            }
          } finally {
            doneCount++;
            params.onItemDone?.(doneCount, committedCount);
          }
        })
      );
    }

    // Commit des tomes sélectionnés au sein des groupes séries Photo IA (via SeriesVolumeCommitService partagé)
    if (this.seriesVolumeCommit && params.seriesGroupTasks && params.seriesGroupTasks.length > 0) {
      for (const task of params.seriesGroupTasks) {
        if (params.isCancelled?.()) break;
        const baseDone = doneCount;
        const baseCommitted = committedCount;
        const outcome = await this.seriesVolumeCommit.commitVolumes({
          userId: params.userId,
          libraryId: params.libraryId,
          channel: 'photo_ai',
          targetStatus: params.targetStatus,
          series: seriesOptionToCommitContext(task.option),
          volumes: task.volumes.map(volumeOptionToCommitTarget),
          isCancelled: params.isCancelled,
          onProgress: (subDone, _subTotal, subCommitted) => {
            doneCount = baseDone + subDone;
            committedCount = baseCommitted + subCommitted;
            params.onItemDone?.(doneCount, committedCount);
          }
        });
        doneCount = baseDone + task.volumes.length;
        committedCount = baseCommitted + outcome.committedCount;

        const committedLabels = new Set(Object.keys(outcome.resolvedByVolumeLabel));
        for (const v of task.option.volumes) {
          const info = outcome.resolvedByVolumeLabel[v.volumeLabel];
          if (!info) continue;
          v.bookId = info.bookId;
          if (info.isbn13) v.isbn13 = info.isbn13;
          if (info.coverUrl && !v.coverUrl) v.coverUrl = info.coverUrl;
          v.alreadyStatus = params.targetStatus;
        }
        task.group.selectedVolumes = task.group.selectedVolumes.filter((lbl) => !committedLabels.has(lbl));
        task.group.committedCount = (task.group.committedCount ?? 0) + outcome.committedCount;

        // Synchroniser l'état des tranches sources (pour un historique 30 j exact)
        for (const srcId of task.group.sourceItemIds) {
          const srcItem = params.result.items.find((it) => it.id === srcId);
          if (!srcItem) continue;
          const matchedVol = this.matchPhotoItemToSeriesVolume(srcItem, task.option);
          if (matchedVol && outcome.resolvedByVolumeLabel[matchedVol.volumeLabel]) {
            const info = outcome.resolvedByVolumeLabel[matchedVol.volumeLabel];
            srcItem.committedBookId = info.bookId;
            srcItem.committedAction = params.targetStatus;
            srcItem.alreadyStatus = params.targetStatus;
            srcItem.selected = false;
          }
        }
      }
    }

    const now = new Date().toISOString();
    if (params.archiveAfterCommit !== false) {
      params.result.committedAt = now;
    }
    this.jobRepo.updateJobProgress(params.row.id, params.row.progress_done, params.row.progress_total, now, params.result);
    if (params.archiveAfterCommit !== false) {
      this.jobRepo.archiveJob(params.row.id, now);
    }
    const updated = this.jobRepo.findJobById(params.row.id)!;
    this.onJobChanged?.(updated);

    return { committedCount, updatedJob: mapJobRowToView(updated) };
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
   * SEC-03 : strictement limité aux jobs en statut `error` et plafonné à 3 relances gratuites max.
   */
  retryOcrJob(input: { userId: string; libraryId: string; jobId: string; clientIp?: string }): BackgroundJobView {
    const row = this.assertOwnedJob(input.jobId, input.userId, input.libraryId);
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
